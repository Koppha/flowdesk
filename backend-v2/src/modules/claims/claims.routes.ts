import { seesAllClearances } from "../../lib/financeListScope.js";
import { Router } from "express";
import { z } from "zod";
import fs from "fs";
import path from "path";
import multer from "multer";
import { AuthedRequest, hasFeatureAccess, requireAuth, requireFinance, requireRole } from "../../lib/auth.js";
import { isCompensationFinanceSection } from "../../lib/financeAuthority.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import { query, withTransaction } from "../../lib/db.js";
import { getBooleanSystemSetting, SYSTEM_SETTING_KEYS } from "../../lib/systemSettings.js";
import { assertUserCanRequest } from "../../lib/userProfile.js";
import { notifyClaimTask, notifyPaybackProofRejected, notifyTreasuryQueueItem, sendDirectMail } from "../../lib/notifications.js";
import { adminAlertEmails } from "../../lib/permissionHealth.js";
import { logger, serializeError } from "../../lib/logger.js";
import { sanitizeUploadFilename, fileExtensionFilter } from "../../lib/uploads.js";
import { getDelegatedManagerIds } from "../../lib/delegations.js";
import { isTravelAdvanceType } from "../../lib/travel.js";
import { canApproveStep, getPendingGroup, isRoundRobinCandidate, resolveWorkflowChain, type ChainStep } from "../../lib/workflowEngine.js";
import { getManagerChainIds } from "../reporting-lines/reporting-lines.routes.js";
import { getUserGroups } from "../../lib/permissionGroups.js";
import { canAccessPdf } from "../../lib/pdf/pdfPermissions.js";
import { resolveClaimPdfData, getFieldCatalogFor } from "../../lib/pdf/pdfFieldCatalog.js";
import { renderPdfTemplate, type PdfLetterhead } from "../../lib/pdf/genericPdfRenderer.js";
import { persistentDiskStorage, ensureLocalFile } from "../../lib/fileStore.js";
import {
  type ClaimStatus,
  type FinanceDecision,
  nextClaimStatus,
  nextStatusForFinanceDecision,
  chainStepToClaimStatus,
  getClaimById,
  advanceClaimWorkflowStep
} from "./claims.service.js";

const TREASURY_INTERNAL_FIELDS = [
  "treasury_posting_reference",
  "treasury_reconciliation_date",
  "treasury_comment",
  "treasury_return_reason",
  "settled_reference"
] as const;

// Every status a claim can sit at once its own approval_chain has already
// fully completed - legacy (FINANCE_VERIFIED/PAYMENT_PROCESSING/SETTLED/
// CLOSED) and the new trip-completion outcome statuses alike. Shared by
// canViewClaim, the rollback route's Finance-correction bypass, and the
// cancel route below - anywhere that needs "is there no active workflow
// step left to gate against."
const POST_CHAIN_STATUSES = [
  "FINANCE_VERIFIED", "PAYMENT_PROCESSING", "SETTLED", "CLOSED",
  "REFUND_DUE", "PAYBACK_DUE", "PAYBACK_PROOF_SUBMITTED", "PAYBACK_PROOF_REJECTED",
  "FINANCE_TREASURY_REVIEW", "COMPLETED"
];

// Every status-changing action on a claim writes here — the module had no
// audit trail at all before the trip-completion outcome feature (unlike
// advances/accommodation, which already had writeAdvanceAudit/
// writeAccommodationAudit). Same two-line INSERT pattern as those.
export async function writeClaimAudit(args: {
  actorId: string;
  claimId: string;
  action: string;
  before?: unknown;
  after?: unknown;
}) {
  await query(
    `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, before_json, after_json)
     VALUES ($1,$2,'clearance_claims',$3,$4,$5)`,
    [args.actorId, args.action, args.claimId, args.before ? JSON.stringify(args.before) : null, args.after ? JSON.stringify(args.after) : null]
  );
}

export { nextClaimStatus };

export const claimsRouter = Router();
claimsRouter.use(requireAuth);

const ActionCommentSchema = z.object({
  comments: z.string().trim().min(1, "comments are required")
});

const uploadDir = process.env.UPLOAD_DIR || "uploads";
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const storage = persistentDiskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${sanitizeUploadFilename(file.originalname)}`)
});
const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: fileExtensionFilter(["pdf", "jpg", "jpeg", "png"])
});

// Delegations for clearances or for claims both cover both (the Approval
// Inbox already lists every delegated item whatever its type).
const CLEARANCE_DELEGATION_TYPES = ["CLEARANCE_REQUEST", "CLAIM_REQUEST"];

export async function getClaimNotificationContext(claimId: string) {
  return (
    await query<{ full_name: string | null; email: string | null; department: string | null; claim_total: string; status: ClaimStatus; claim_type: string | null; currency: string | null; kind: string }>(
      `SELECT u.full_name, u.email, u.department, c.claim_total, c.status, COALESCE(ar.type, c.travel_type) AS claim_type, c.currency, c.kind
         FROM clearance_claims c
         JOIN users u ON u.id = c.claimant_id
         LEFT JOIN advance_requests ar ON ar.id = c.linked_advance_id
        WHERE c.id = $1`,
      [claimId]
    )
  )[0] ?? null;
}

async function getLinkedAdvance(linkedAdvanceId: string, claimantId: string, excludeClaimId?: string) {
  const adv = (await query<{ id: string; requester_id: string; type: string; status: string; approved_total: string; currency: string | null; extra_cost_amount: string; extra_cost_description: string | null }>(
    `SELECT ar.id, ar.requester_id, ar.type, ar.status, ar.approved_total, tt.currency,
            ar.extra_cost_amount, ar.extra_cost_description
       FROM advance_requests ar
       LEFT JOIN travel_types tt ON tt.code = ar.type
      WHERE ar.id=$1`,
    [linkedAdvanceId]
  ))[0];

  if (!adv) throw badRequest("Linked advance not found");
  if (adv.requester_id !== claimantId) throw forbidden("You can only clear your own advance");
  if (!(await isTravelAdvanceType(adv.type))) throw badRequest("Only travel advances can be cleared here");
  if (adv.status !== "PAID") throw badRequest("Linked advance must be finance-approved before clearance");

  const existing = await query<{ id: string }>(
    `SELECT id FROM clearance_claims WHERE linked_advance_id=$1 AND status != 'REJECTED'`
      + (excludeClaimId ? ` AND id != $2` : ``),
    excludeClaimId ? [linkedAdvanceId, excludeClaimId] : [linkedAdvanceId]
  );
  if (existing.length > 0) throw badRequest("A clearance has already been submitted for this advance");

  // A clearance always sticks with the currency the linked advance was
  // requested in — never a separate/default currency.
  return {
    approvedTotal: Number(adv.approved_total),
    currency: adv.currency || "LSL",
    // The advance's own extra cost is already baked into approved_total (and
    // so into this claim's advance_amount) - carry it over as the claim's
    // starting extra_cost_amount too, so claim_total accounts for it from
    // the start instead of the employee needing to notice and re-declare an
    // amount the company already paid them, which would otherwise show up
    // as a false "you owe the company" balance for money they were given
    // and (per what they asked for) already spent.
    extraCostAmount: Number(adv.extra_cost_amount || 0),
    extraCostDescription: adv.extra_cost_description || null
  };
}

// A trip outside Lesotho (CMA and further - any travel type whose lines are
// country/city rather than district): the extra cost approved on the advance
// counts as cleared in full, with no proof needed - the clearance's extra
// cost can't go below it (more is fine, with proof, e.g. Uber on top of an
// approved breakfast top-up). Local trips keep it fully editable. null = n/a.
async function lockedAdvanceExtraCost(claimId: string): Promise<{ amount: number; description: string } | null> {
  const row = (await query<{ extra_cost_amount: string | null; extra_cost_description: string | null; location_mode: string | null; kind: string | null }>(
    `SELECT ar.extra_cost_amount, ar.extra_cost_description, tt.location_mode, c.kind
       FROM clearance_claims c
       JOIN advance_requests ar ON ar.id = c.linked_advance_id
       LEFT JOIN travel_types tt ON tt.code = ar.type
      WHERE c.id = $1`,
    [claimId]
  ))[0];
  if (!row || row.kind === "CLAIM" || row.location_mode !== "COUNTRY_CITY") return null;
  const amount = Number(row.extra_cost_amount || 0);
  if (amount <= 0) return null;
  return { amount, description: row.extra_cost_description?.trim() || "Extra cost approved on the advance" };
}

// Process > Claims switch: off = no new claims and no submitting drafts
// (claims already in approval carry on).
async function assertClaimsOn() {
  if (!(await getBooleanSystemSetting(SYSTEM_SETTING_KEYS.claimsModuleEnabled, false))) {
    throw badRequest("Claims are switched off. Please ask the system administrator.");
  }
}

// Claims (kind CLAIM): a trip already taken with no advance - the person
// picks the travel type, which sets the currency (and the route, rates).
async function claimTravelType(code: string | null | undefined) {
  if (!code) throw badRequest("Choose the type of travel for this claim");
  const tt = (await query<{ code: string; currency: string | null; active: boolean }>(
    `SELECT code, currency, active FROM travel_types WHERE code = $1`, [code]
  ))[0];
  if (!tt || tt.active === false || !(await isTravelAdvanceType(tt.code))) throw badRequest("Choose a valid type of travel for this claim");
  return { code: tt.code, currency: tt.currency || "LSL" };
}

async function syncClaimTripsFromAdvance(claimId: string, linkedAdvanceId: string) {
  // Breakfast too: a first-day line is breakfast + lunch + dinner. Leaving
  // it out turned a M450 day into M300 and the employee "owed" M150 back
  // (Dec 2026, a SEFS Maseru -> Butha-Buthe clearance).
  const advanceLines = await query<{ line_date: string; location: string | null; breakfast: string | null; lunch: string; dinner: string; meals_count: string | null }>(
    `SELECT line_date, location, breakfast, lunch, dinner, meals_count
       FROM advance_lines
      WHERE advance_request_id=$1
      ORDER BY line_date`,
    [linkedAdvanceId]
  );
  const travelTypeRow = (await query<{ rate_kind: string }>(
    `SELECT tt.rate_kind FROM advance_requests ar LEFT JOIN travel_types tt ON tt.code = ar.type WHERE ar.id=$1`,
    [linkedAdvanceId]
  ))[0];
  const isDailyRateAdvance = travelTypeRow?.rate_kind === "DAILY";

  // "Apply for Other" advances have no day-by-day lines, only one amount for
  // a period. Copy that amount (less the extra cost, which the clearance
  // carries separately) as one trip, or the clearance starts at 0 and can
  // never be submitted (Dec 2026, a Fleet & Logistics clearance).
  if (advanceLines.length === 0) {
    const adv = (await query<{ approved_total: string; extra_cost_amount: string; external_start_date: string | null; purpose: string | null; beneficiary: string | null }>(
      `SELECT ar.approved_total, ar.extra_cost_amount, ar.external_start_date, ar.purpose, ep.full_name AS beneficiary
         FROM advance_requests ar
         LEFT JOIN external_payees ep ON ep.id = ar.external_beneficiary_id
        WHERE ar.id=$1`,
      [linkedAdvanceId]
    ))[0];
    const lumpSum = Number((Number(adv?.approved_total || 0) - Number(adv?.extra_cost_amount || 0)).toFixed(2));
    await withTransaction(async (client) => {
      await client.query(`DELETE FROM claim_trips WHERE clearance_claim_id=$1`, [claimId]);
      if (lumpSum > 0) {
        await client.query(
          `INSERT INTO claim_trips
           (clearance_claim_id, trip_date, from_place, to_place, depart_time, arrive_time, km_travelled, petrol_allowance,
            breakfast, lunch, dinner, other_expenses, purpose, line_total)
           VALUES ($1, COALESCE($2::date, CURRENT_DATE), null, null, null, null, 0, 0, 0, $3, 0, 0, $4, $3)`,
          [claimId, adv?.external_start_date ?? null, lumpSum, adv?.beneficiary ? `For ${adv.beneficiary}` : (adv?.purpose ?? null)]
        );
      }
    });
    return { claimTotal: Math.max(0, lumpSum) };
  }

  // Delete + per-line insert run in one transaction — previously separate
  // unwrapped calls, so a crash/restart mid-loop could leave the claim with
  // only some of its trip lines while claim_total (computed below from the
  // full set) is written as if all of them were persisted.
  await withTransaction(async (client) => {
    await client.query(`DELETE FROM claim_trips WHERE clearance_claim_id=$1`, [claimId]);

    for (const line of advanceLines) {
      // A DAILY-rate line (CMA/international per diem) can cover several
      // days on one line_date - expand it into one clearance trip per day
      // so settlement keeps the same per-day breakdown as before, instead
      // of collapsing a multi-day trip into a single dated line.
      const dayCount = isDailyRateAdvance ? Math.max(1, Number(line.meals_count) || 1) : 1;
      const perDayBreakfast = Number(line.breakfast || 0) / dayCount;
      const perDayLunch = Number(line.lunch || 0) / dayCount;
      const perDayDinner = Number(line.dinner || 0) / dayCount;
      const perDayTotal = perDayBreakfast + perDayLunch + perDayDinner;
      for (let day = 0; day < dayCount; day++) {
        const tripDate = day === 0 ? line.line_date : new Date(new Date(line.line_date).getTime() + day * 86400000).toISOString().slice(0, 10);
        await client.query(
          `INSERT INTO claim_trips
           (clearance_claim_id, trip_date, from_place, to_place, depart_time, arrive_time, km_travelled, petrol_allowance,
            breakfast, lunch, dinner, other_expenses, purpose, line_total)
           VALUES ($1,$2,$3,null,null,null,0,0,$4,$5,$6,0,null,$7)`,
          [
            claimId,
            tripDate,
            line.location ?? null,
            perDayBreakfast,
            perDayLunch,
            perDayDinner,
            perDayTotal
          ]
        );
      }
    }
  });

  const claimTotal = Number(
    advanceLines.reduce((sum, line) => sum + Number(line.breakfast || 0) + Number(line.lunch || 0) + Number(line.dinner || 0), 0).toFixed(2)
  );
  return { claimTotal };
}

// The HR Operations step that reviews a payback proof / refund: the chain's
// DEPT_CLOSE step. Found by type rather than position - "View" steps are
// appended after it when a clearance closes.
export function paybackReviewStep(chain: ChainStep[]): ChainStep {
  for (let i = chain.length - 1; i >= 0; i--) if (chain[i].action_type === "DEPT_CLOSE") return chain[i];
  for (let i = chain.length - 1; i >= 0; i--) if (chain[i].action_type !== "DEPT_REPORTS") return chain[i];
  return chain[chain.length - 1];
}

export async function canViewClaim(args: { role: string; sectionId?: string | null; status?: string; claimantId: string; userId: string; approvalChain?: ChainStep[] | null; workflowStepOrder?: number | null; managerChainIds?: string[]; delegatedManagerIds?: string[] | null }) {
  if (args.role === "ADMIN") return true;
  if (args.claimantId === args.userId) return true;
  // "Clearances: see every clearance (view only)" - e.g. Treasury & Financial Accounting.
  if (args.status !== "DRAFT" && (await seesAllClearances(args.userId, args.role))) return true;

  // Anyone in the workflow's resolved approval chain can view — but only
  // once the chain has actually reached them, same "reached, not future"
  // cutoff as canViewAdvance (advances.routes.ts) and for the same reason:
  // without it, an approver named several stages ahead could open the
  // claim's full detail before anyone earlier in the chain had acted.
  if (args.approvalChain?.length) {
    const chain = args.approvalChain;
    const group = getPendingGroup(chain, args.workflowStepOrder ?? 0);
    const maxReachedIdx = group.indices.length ? Math.max(...group.indices) : chain.length - 1;
    const reached = chain.slice(0, maxReachedIdx + 1);
    if (reached.some(s => s.approver_id === args.userId)) return true;
    // A delegate can view any reached step whose assigned approver(s)
    // delegated to them - same match rule as canApproveStep, so a delegate
    // never gets a "forbidden" screen for the exact claim they're standing
    // in for their manager on.
    if (args.delegatedManagerIds?.length) {
      const isDelegatedStep = reached.some(s => {
        const assignedIds = s.approver_ids?.length ? s.approver_ids : [s.approver_id];
        return args.delegatedManagerIds!.some(id => assignedIds.includes(id));
      });
      if (isDelegatedStep) return true;
    }
    // "Team: X" (ANY_ONE) steps list the department HOD as approver_id for
    // routing purposes, but any member of that permission group is a real
    // participant in the chain and should be able to track the request —
    // once reached, same cutoff as above.
    if (reached.some(s => s.approval_group_name)) {
      const groups = await getUserGroups(args.userId);
      if (reached.some(s => s.approval_group_name && groups.includes(s.approval_group_name))) return true;
    }
  }

  // FINANCE_VERIFIED/PAYMENT_PROCESSING/CLOSED (legacy) and the new trip-
  // completion outcome statuses have all left the active workflow chain and
  // now sit with Finance/HR/EXCO/Managers awaiting (or having completed)
  // settlement — those are the same roles allowedInboxForRole lists this
  // status for, so let them view it.
  if (POST_CHAIN_STATUSES.includes(args.status || "") && ((await isCompensationFinanceSection(args.sectionId, args.userId)) || ["MANAGER", "EXCO"].includes(args.role))) {
    return true;
  }
  // HR Operations retains view access to a claim they closed (and so may
  // still need to review a payback proof on) even once it's past the chain -
  // reuse the same "am I eligible on the DEPT_CLOSE step" check the payback-
  // proof routes use, rather than a separate permission axis.
  if (POST_CHAIN_STATUSES.includes(args.status || "") && args.approvalChain?.length) {
    if (await isRoundRobinCandidate(paybackReviewStep(args.approvalChain), args.userId, args.role)) return true;
  }

  // NOTE: this used to also grant view access to anyone in the claimant's
  // management chain (org structure), unconditionally - removed for the
  // same reason as canViewAdvance's equivalent grant: it let a department's
  // EXCO/HOD see a subordinate's claim before the workflow had reached
  // them. managerChainIds is kept as a parameter (now unused here) rather
  // than removed from every call site.

  return false;
}

claimsRouter.get("/", async (req: AuthedRequest, res, next) => {
  try {
    const mine = req.query.mine === "true";
    if (mine) {
      const rows = await query(
        `SELECT cc.*, u.full_name AS requester_name, u.full_name AS claimant_name, u.department AS department
           FROM clearance_claims cc
           JOIN users u ON u.id = cc.claimant_id
          WHERE cc.claimant_id=$1
          ORDER BY cc.created_at DESC`,
        [req.user!.userId]
      );
      return res.json(rows);
    }
    const allowed = await hasFeatureAccess(req.user!.userId, req.user!.role, "report_advances", ["ADMIN"]);
    if (!allowed) throw forbidden("Not authorized to list all claims");
    const rows = await query(
      `SELECT cc.*, u.full_name AS requester_name, u.full_name AS claimant_name, u.department AS department
         FROM clearance_claims cc
         JOIN users u ON u.id = cc.claimant_id
        ORDER BY cc.created_at DESC`
    );
    return res.json(rows);
  } catch (err) {
    return next(err);
  }
});

// HR Operations' review queue - every claim currently waiting on an HR
// Operations action: a payback proof to verify/reject (submitted or
// rejected-and-awaiting-resubmission), or a refund that just needs
// forwarding to Finance Treasury (no proof involved - see
// POST /:id/send-to-treasury). Scoped to whoever this user is the
// round-robin-assigned reviewer for (or ADMIN, who sees all of them).
// Distinct from the generic GET / above, which is feature-gated on
// report_advances and not scoped to "am I the assigned reviewer."
claimsRouter.get("/payback-review-queue", async (req: AuthedRequest, res, next) => {
  try {
    const allowed = await hasFeatureAccess(
      req.user!.userId,
      req.user!.role,
      "hr_operations_review",
      ["ADMIN", "Section: Human Resources Operations"]
    );
    if (!allowed) throw forbidden("Not authorized to view HR Operations Review");
    const rows = await query<any>(
      `SELECT c.id, c.claimant_id, u.full_name AS employee_name, u.employee_no, u.department,
              c.duty_station AS destination, c.balance_amount, c.status, c.approval_chain,
              COALESCE(c.currency, 'LSL') AS currency,
              (SELECT count(*) FROM clearance_payback_proofs p WHERE p.clearance_claim_id = c.id) AS submission_count,
              p.id AS proof_id, p.amount_paid, p.payment_date, p.reference, p.comment AS proof_comment,
              p.file_path, p.submitted_at, p.status AS proof_status, p.rejection_reason,
              p.query_reason, p.queried_at, (SELECT q.full_name FROM users q WHERE q.id = p.queried_by_id) AS queried_by_name,
              c.treasury_return_reason, c.treasury_returned_at
         FROM clearance_claims c
         JOIN users u ON u.id = c.claimant_id
         LEFT JOIN LATERAL (
           SELECT * FROM clearance_payback_proofs
            WHERE clearance_claim_id = c.id
            ORDER BY version DESC LIMIT 1
         ) p ON true
        WHERE c.status IN ('PAYBACK_PROOF_SUBMITTED', 'PAYBACK_PROOF_REJECTED', 'REFUND_DUE')
        ORDER BY p.submitted_at DESC NULLS LAST`
    );
    const items = [];
    for (const r of rows) {
      if (req.user!.role !== "ADMIN") {
        const chain = r.approval_chain as ChainStep[] | null;
        const lastStep = chain?.length ? paybackReviewStep(chain) : null;
        if (!lastStep || !(await isRoundRobinCandidate(lastStep, req.user!.userId, req.user!.role))) continue;
      }
      const { approval_chain, ...rest } = r;
      items.push(rest);
    }
    return res.json({ items });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/", async (req: AuthedRequest, res, next) => {
  try {
    await assertUserCanRequest(req.user!.userId);
    const parsed = z
      .object({
        month: z.string().optional(),
        duty_station: z.string().optional(),
        project_number: z.string().optional(),
        vehicle_reg: z.string().optional(),
        vehicle_type: z.string().optional(),
        engine_cc: z.string().optional(),
        vehicle_rate: z.number().optional(),
        linked_advance_id: z.string().uuid().optional(),
        settlement_method_requested: z.string().optional(),
        settlement_ecocash_number: z.string().optional(),
        settlement_bank_name: z.string().optional(),
        settlement_bank_account_number: z.string().optional(),
        settlement_bank_branch: z.string().optional(),
        reason_for_overspend: z.string().optional(),
        // CLAIM = a trip already taken with no advance (amount paid 0).
        kind: z.enum(["CLEARANCE", "CLAIM"]).optional().default("CLEARANCE"),
        travel_type: z.string().optional()
      })
      .safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());
    const isClaim = parsed.data.kind === "CLAIM";
    if (isClaim) await assertClaimsOn();
    if (isClaim && parsed.data.linked_advance_id) throw badRequest("A claim is for a trip with no advance - use a clearance to clear an advance");

    let advanceAmount = 0;
    let claimTotal = 0;
    let currency: string | null = null;
    let extraCostAmount = 0;
    let extraCostDescription: string | null = null;
    let travelType: string | null = null;
    if (isClaim) {
      const tt = await claimTravelType(parsed.data.travel_type);
      travelType = tt.code;
      currency = tt.currency;
    } else if (parsed.data.linked_advance_id) {
      const linkedAdvance = await getLinkedAdvance(parsed.data.linked_advance_id, req.user!.userId);
      advanceAmount = linkedAdvance.approvedTotal;
      currency = linkedAdvance.currency;
      extraCostAmount = linkedAdvance.extraCostAmount;
      extraCostDescription = linkedAdvance.extraCostDescription;
    }

    const rows = await query<{ id: string }>(
      `INSERT INTO clearance_claims
        (claimant_id, month, duty_station, project_number, vehicle_reg, vehicle_type, engine_cc, vehicle_rate, linked_advance_id, advance_amount, claim_total, balance_amount, currency, settlement_method_requested, settlement_ecocash_number, settlement_bank_name, settlement_bank_account_number, settlement_bank_branch, reason_for_overspend, extra_cost_amount, extra_cost_description, kind, travel_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       RETURNING id`,
      [
        req.user!.userId,
        parsed.data.month ?? null,
        parsed.data.duty_station ?? null,
        parsed.data.project_number ?? null,
        parsed.data.vehicle_reg ?? null,
        parsed.data.vehicle_type ?? null,
        parsed.data.engine_cc ?? null,
        parsed.data.vehicle_rate ?? null,
        parsed.data.linked_advance_id ?? null,
        advanceAmount,
        claimTotal,
        Number((advanceAmount - claimTotal).toFixed(2)),
        currency,
        parsed.data.settlement_method_requested ?? null,
        parsed.data.settlement_ecocash_number ?? null,
        parsed.data.settlement_bank_name ?? null,
        parsed.data.settlement_bank_account_number ?? null,
        parsed.data.settlement_bank_branch ?? null,
        parsed.data.reason_for_overspend ?? null,
        extraCostAmount,
        extraCostDescription,
        isClaim ? "CLAIM" : "CLEARANCE",
        travelType
      ]
    );

    if (!isClaim && parsed.data.linked_advance_id) {
      const synced = await syncClaimTripsFromAdvance(rows[0].id, parsed.data.linked_advance_id);
      claimTotal = Number((synced.claimTotal + extraCostAmount).toFixed(2));
      await query(
        `UPDATE clearance_claims
            SET claim_total=$2,
                balance_amount=$3,
                updated_at=now()
          WHERE id=$1`,
        [rows[0].id, claimTotal, Number((advanceAmount - claimTotal).toFixed(2))]
      );
    }

    // The extra cost carried over from the advance, so the form shows it and
    // sends it back with the items instead of saving 0 over it (a new
    // clearance once lost an approved M1,000 that way and showed it as owed).
    return res.status(201).json({ id: rows[0].id, extra_cost_amount: extraCostAmount, extra_cost_description: extraCostDescription, extra_cost_cleared_amount: (await lockedAdvanceExtraCost(rows[0].id))?.amount ?? 0 });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.get("/:id", async (req: AuthedRequest, res, next) => {
  try {
    const claim = (
      await query<any>(
        `SELECT c.*, ar.payment_method AS advance_payment_method, ar.payment_account AS advance_payment_account,
                COALESCE(ar.type, c.travel_type) AS travel_type_code, tt.rate_kind AS travel_rate_kind,
                CASE WHEN c.kind IS DISTINCT FROM 'CLAIM' AND tt.location_mode = 'COUNTRY_CITY'
                     THEN COALESCE(ar.extra_cost_amount, 0) ELSE 0 END AS extra_cost_cleared_amount
           FROM clearance_claims c
           LEFT JOIN advance_requests ar ON ar.id = c.linked_advance_id
           LEFT JOIN travel_types tt ON tt.code = COALESCE(ar.type, c.travel_type)
          WHERE c.id=$1`,
        [req.params.id]
      )
    )[0];
    if (!claim) throw notFound();
    const managerChainIds = await getManagerChainIds(claim.claimant_id);
    const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, CLEARANCE_DELEGATION_TYPES);
    if (!(await canViewClaim({ role: req.user!.role, sectionId: req.user!.sectionId, status: claim.status, claimantId: claim.claimant_id, userId: req.user!.userId, approvalChain: claim.approval_chain, workflowStepOrder: claim.workflow_step_order, managerChainIds, delegatedManagerIds }))) {
      throw forbidden();
    }

    const trips = await query<any>(`SELECT * FROM claim_trips WHERE clearance_claim_id=$1 ORDER BY trip_date`, [req.params.id]);
    const receiptRows = await query<any>(`SELECT * FROM receipts WHERE clearance_claim_id=$1 ORDER BY uploaded_at`, [req.params.id]);
    const receipts = receiptRows.map((r) => {
      let size_bytes: number | null = null;
      try {
        size_bytes = fs.statSync(r.file_path).size;
      } catch {
        size_bytes = null;
      }
      return { ...r, file_name: path.basename(r.file_path).replace(/^\d+-/, ""), size_bytes };
    });
    const isOwner = claim.claimant_id === req.user!.userId;
    const can_view_pdf = await canAccessPdf({ requestType: "CLEARANCE_CLAIM", userId: req.user!.userId, role: req.user!.role, isOwner, action: "view" });
    const payback_proofs = await query<any>(
      `SELECT * FROM clearance_payback_proofs WHERE clearance_claim_id=$1 ORDER BY version DESC`,
      [req.params.id]
    );

    // Internal Treasury posting/reconciliation/reference fields are hidden
    // from the claimant (per spec: employees see their own status but not
    // internal journal/bank/reconciliation detail) and from anyone else with
    // no real stake in the claim. Finance/Admin always sees it; HR Operations
    // may view Treasury *progress* for a clearance they closed (spec section
    // 7) even though they can't act on it - same eligibility check as
    // requirePaybackReviewer/canViewClaim's HR-ops branch above.
    const lastChainStep = (claim.approval_chain as ChainStep[] | null)?.[(claim.approval_chain?.length ?? 1) - 1];
    const canSeeTreasuryDetail =
      req.user!.role === "ADMIN" ||
      (await isCompensationFinanceSection(req.user!.sectionId, req.user!.userId)) ||
      (lastChainStep ? await isRoundRobinCandidate(lastChainStep, req.user!.userId, req.user!.role) : false);
    const shaped: any = { ...claim };
    if (!canSeeTreasuryDetail) {
      for (const field of TREASURY_INTERNAL_FIELDS) delete shaped[field];
    }

    return res.json({ ...shaped, trips, receipts, payback_proofs, can_view_pdf });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.get("/:id/receipts/:receiptId/file", async (req: AuthedRequest, res, next) => {
  try {
    const claim = (await query<any>(`SELECT * FROM clearance_claims WHERE id=$1`, [req.params.id]))[0];
    if (!claim) throw notFound();
    const managerChainIds = await getManagerChainIds(claim.claimant_id);
    const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, CLEARANCE_DELEGATION_TYPES);
    if (!(await canViewClaim({ role: req.user!.role, sectionId: req.user!.sectionId, status: claim.status, claimantId: claim.claimant_id, userId: req.user!.userId, approvalChain: claim.approval_chain, workflowStepOrder: claim.workflow_step_order, managerChainIds, delegatedManagerIds }))) {
      throw forbidden();
    }
    const receipt = (await query<any>(`SELECT * FROM receipts WHERE id=$1 AND clearance_claim_id=$2`, [req.params.receiptId, req.params.id]))[0];
    if (!receipt) throw notFound();
    const localPath = await ensureLocalFile(receipt.file_path);
    if (!localPath) throw notFound("This receipt's file is missing");

    const ext = path.extname(receipt.file_path).toLowerCase();
    const contentTypes: Record<string, string> = {
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".doc": "application/msword",
      ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    };
    const fileName = path.basename(receipt.file_path).replace(/^\d+-/, "");
    const disposition = req.query.download === "1" ? "attachment" : "inline";
    res.setHeader("Content-Type", contentTypes[ext] || "application/octet-stream");
    res.setHeader("Content-Disposition", `${disposition}; filename="${fileName}"`);
    fs.createReadStream(localPath).pipe(res);
  } catch (err) {
    return next(err);
  }
});

claimsRouter.get("/:id/payback-proof/:proofId/file", async (req: AuthedRequest, res, next) => {
  try {
    const claim = (await query<any>(`SELECT * FROM clearance_claims WHERE id=$1`, [req.params.id]))[0];
    if (!claim) throw notFound();
    const managerChainIds = await getManagerChainIds(claim.claimant_id);
    const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, CLEARANCE_DELEGATION_TYPES);
    if (!(await canViewClaim({ role: req.user!.role, sectionId: req.user!.sectionId, status: claim.status, claimantId: claim.claimant_id, userId: req.user!.userId, approvalChain: claim.approval_chain, workflowStepOrder: claim.workflow_step_order, managerChainIds, delegatedManagerIds }))) {
      throw forbidden();
    }
    const proof = (await query<any>(`SELECT * FROM clearance_payback_proofs WHERE id=$1 AND clearance_claim_id=$2`, [req.params.proofId, req.params.id]))[0];
    if (!proof) throw notFound();
    const localPath = await ensureLocalFile(proof.file_path);
    if (!localPath) throw notFound("This proof's file is missing");

    const ext = path.extname(proof.file_path).toLowerCase();
    const contentTypes: Record<string, string> = {
      ".pdf": "application/pdf",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg"
    };
    const fileName = path.basename(proof.file_path).replace(/^\d+-/, "");
    const disposition = req.query.download === "1" ? "attachment" : "inline";
    res.setHeader("Content-Type", contentTypes[ext] || "application/octet-stream");
    res.setHeader("Content-Disposition", `${disposition}; filename="${fileName}"`);
    fs.createReadStream(localPath).pipe(res);
  } catch (err) {
    return next(err);
  }
});

claimsRouter.get("/:id/pdf", async (req: AuthedRequest, res, next) => {
  try {
    const claim = (await query<any>(`SELECT * FROM clearance_claims WHERE id=$1`, [req.params.id]))[0];
    if (!claim) throw notFound();
    const managerChainIds = await getManagerChainIds(claim.claimant_id);
    const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, CLEARANCE_DELEGATION_TYPES);
    if (!(await canViewClaim({ role: req.user!.role, sectionId: req.user!.sectionId, status: claim.status, claimantId: claim.claimant_id, userId: req.user!.userId, approvalChain: claim.approval_chain, workflowStepOrder: claim.workflow_step_order, managerChainIds, delegatedManagerIds }))) {
      throw forbidden();
    }
    const isOwner = claim.claimant_id === req.user!.userId;
    if (!(await canAccessPdf({ requestType: "CLEARANCE_CLAIM", userId: req.user!.userId, role: req.user!.role, isOwner, action: "view" }))) {
      throw forbidden();
    }

    const template = (await query<any>(`SELECT * FROM pdf_templates WHERE request_type = 'CLEARANCE_CLAIM' AND status = 'ACTIVE' LIMIT 1`))[0];
    if (!template) throw badRequest("No PDF template configured for clearance claims yet.");

    const data = await resolveClaimPdfData(req.params.id);
    let catalog = await getFieldCatalogFor("CLEARANCE_CLAIM");
    let printTemplate = template;
    // A claim (no advance) prints on the clearance template, in its own words.
    const isClaim = claim.kind === "CLAIM";
    if (isClaim) {
      catalog = catalog.map((f) => (f.key === "advance_amount" ? { ...f, label: "Amount Paid (no advance)" } : f));
      const title = String(template.header_title || "");
      printTemplate = {
        ...template,
        header_title: /clearance/i.test(title)
          ? title.replace(/travel advance clearance/gi, (m: string) => (m === m.toUpperCase() ? "TRAVEL CLAIM" : "Travel Claim")).replace(/clearance/gi, (m: string) => (m === m.toUpperCase() ? "CLAIM" : "Claim"))
          : title || "Travel Claim"
      };
    }
    const letterhead = (await query<PdfLetterhead>(`SELECT logo_path, logo_data, company_name, address_lines, contact_line, footer_confidentiality_text FROM pdf_letterhead_settings LIMIT 1`))[0] || {
      logo_path: null, logo_data: null, company_name: null, address_lines: [], contact_line: null, footer_confidentiality_text: null
    };
    const doc = renderPdfTemplate(printTemplate, letterhead, data, catalog);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${isClaim ? "claim" : "clearance"}-${req.params.id}.pdf"`);
    doc.pipe(res);
    doc.end();
  } catch (err) {
    return next(err);
  }
});

claimsRouter.put("/:id", async (req: AuthedRequest, res, next) => {
  try {
    await assertUserCanRequest(req.user!.userId);
    const claim = (await query<{ claimant_id: string; status: ClaimStatus; claim_total: string; extra_cost_amount: string; kind: string; travel_type: string | null }>(
      `SELECT claimant_id, status, claim_total, extra_cost_amount, kind, travel_type FROM clearance_claims WHERE id=$1`,
      [req.params.id]
    ))[0];
    if (!claim) throw notFound();
    if (claim.claimant_id !== req.user!.userId) throw forbidden("Only claimant can edit");
    if (claim.status !== "DRAFT") throw badRequest("Cannot edit after submit");
    const isClaim = claim.kind === "CLAIM";

    const parsed = z
      .object({
        month: z.string().optional(),
        duty_station: z.string().optional(),
        project_number: z.string().optional(),
        vehicle_reg: z.string().optional(),
        vehicle_type: z.string().optional(),
        engine_cc: z.string().optional(),
        vehicle_rate: z.number().optional(),
        linked_advance_id: z.string().uuid().optional(),
        settlement_method_requested: z.string().optional(),
        settlement_ecocash_number: z.string().optional(),
        settlement_bank_name: z.string().optional(),
        settlement_bank_account_number: z.string().optional(),
        settlement_bank_branch: z.string().optional(),
        reason_for_overspend: z.string().optional(),
        travel_type: z.string().optional()
      })
      .safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());

    let advanceAmount = 0;
    let claimTotal = 0;
    let currency: string | null = null;
    let travelType: string | null = claim.travel_type ?? null;
    if (isClaim) {
      // A claim keeps its own trip lines (saved by PUT /:id/trips); only its
      // travel type (and so its currency) changes here. Amount paid stays 0.
      if (parsed.data.linked_advance_id) throw badRequest("A claim is for a trip with no advance");
      const tt = await claimTravelType(parsed.data.travel_type ?? claim.travel_type);
      travelType = tt.code;
      currency = tt.currency;
      claimTotal = Number(claim.claim_total || 0) - Number(claim.extra_cost_amount || 0);
    } else if (parsed.data.linked_advance_id) {
      const linkedAdvance = await getLinkedAdvance(parsed.data.linked_advance_id, req.user!.userId, req.params.id);
      advanceAmount = linkedAdvance.approvedTotal;
      currency = linkedAdvance.currency;
      const synced = await syncClaimTripsFromAdvance(req.params.id, parsed.data.linked_advance_id);
      claimTotal = synced.claimTotal;
    } else {
      claimTotal = 0;
      await query(`DELETE FROM claim_trips WHERE clearance_claim_id=$1`, [req.params.id]);
    }

    // Preserve any extra cost already recorded via PUT /:id/trips - changing
    // the linked advance here shouldn't silently drop it from the total.
    claimTotal = Number((claimTotal + Number(claim.extra_cost_amount || 0)).toFixed(2));
    const balanceAmount = Number((advanceAmount - claimTotal).toFixed(2));
    await query(
      `UPDATE clearance_claims
          SET month=$2,
              duty_station=$3,
              project_number=$4,
              vehicle_reg=$5,
              vehicle_type=$6,
              engine_cc=$7,
              vehicle_rate=$8,
              linked_advance_id=$9,
              advance_amount=$10,
              balance_amount=$11,
              currency=$12,
              settlement_method_requested=$13,
              settlement_ecocash_number=$14,
              settlement_bank_name=$15,
              settlement_bank_account_number=$16,
              settlement_bank_branch=$17,
              reason_for_overspend=$18,
              claim_total=$19,
              travel_type=$20,
              updated_at=now()
        WHERE id=$1`,
      [
        req.params.id,
        parsed.data.month ?? null,
        parsed.data.duty_station ?? null,
        parsed.data.project_number ?? null,
        parsed.data.vehicle_reg ?? null,
        parsed.data.vehicle_type ?? null,
        parsed.data.engine_cc ?? null,
        parsed.data.vehicle_rate ?? null,
        parsed.data.linked_advance_id ?? null,
        advanceAmount,
        balanceAmount,
        currency,
        parsed.data.settlement_method_requested ?? null,
        parsed.data.settlement_ecocash_number ?? null,
        parsed.data.settlement_bank_name ?? null,
        parsed.data.settlement_bank_account_number ?? null,
        parsed.data.settlement_bank_branch ?? null,
        parsed.data.reason_for_overspend ?? null,
        claimTotal,
        isClaim ? travelType : null
      ]
    );

    return res.json({ ok: true, advance_amount: advanceAmount, balance_amount: balanceAmount });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.put("/:id/trips", async (req: AuthedRequest, res, next) => {
  try {
    await assertUserCanRequest(req.user!.userId);
    const claim = (await query<{ claimant_id: string; status: ClaimStatus; advance_amount: string }>(
      `SELECT claimant_id, status, advance_amount FROM clearance_claims WHERE id=$1`,
      [req.params.id]
    ))[0];
    if (!claim) throw notFound();
    if (claim.claimant_id !== req.user!.userId) throw forbidden("Only claimant can edit");
    if (claim.status !== "DRAFT") throw badRequest("Cannot edit after submit");

    const parsed = z
      .object({
        trips: z.array(
          z.object({
            trip_date: z.string(),
            from_place: z.string().optional(),
            to_place: z.string().optional(),
            depart_time: z.string().optional(),
            arrive_time: z.string().optional(),
            km_travelled: z.number().nonnegative().default(0),
            petrol_allowance: z.number().nonnegative().default(0),
            breakfast: z.number().nonnegative().default(0),
            lunch: z.number().nonnegative().default(0),
            dinner: z.number().nonnegative().default(0),
            other_expenses: z.number().nonnegative().default(0),
            purpose: z.string().optional()
          })
        ),
        extra_cost_amount: z.number().nonnegative().default(0),
        extra_cost_description: z.string().optional()
      })
      .safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());
    const lockedExtra = await lockedAdvanceExtraCost(req.params.id);
    if (lockedExtra && parsed.data.extra_cost_amount < lockedExtra.amount) {
      parsed.data.extra_cost_amount = lockedExtra.amount;
      parsed.data.extra_cost_description = parsed.data.extra_cost_description?.trim() || lockedExtra.description;
    }
    if (parsed.data.extra_cost_amount > 0 && !parsed.data.extra_cost_description?.trim()) {
      throw badRequest("A justification is required for an extra cost");
    }

    await query(`DELETE FROM claim_trips WHERE clearance_claim_id=$1`, [req.params.id]);

    for (const trip of parsed.data.trips) {
      const lineTotal =
        (trip.petrol_allowance || 0) +
        (trip.breakfast || 0) +
        (trip.lunch || 0) +
        (trip.dinner || 0) +
        (trip.other_expenses || 0);

      await query(
        `INSERT INTO claim_trips
         (clearance_claim_id, trip_date, from_place, to_place, depart_time, arrive_time, km_travelled, petrol_allowance,
          breakfast, lunch, dinner, other_expenses, purpose, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          req.params.id,
          trip.trip_date,
          trip.from_place ?? null,
          trip.to_place ?? null,
          trip.depart_time ?? null,
          trip.arrive_time ?? null,
          trip.km_travelled,
          trip.petrol_allowance,
          trip.breakfast,
          trip.lunch,
          trip.dinner,
          trip.other_expenses,
          trip.purpose ?? null,
          lineTotal
        ]
      );
    }

    const itemizedTotal = parsed.data.trips.reduce(
      (sum, trip) =>
        sum +
        (trip.petrol_allowance || 0) +
        (trip.breakfast || 0) +
        (trip.lunch || 0) +
        (trip.dinner || 0) +
        (trip.other_expenses || 0),
      0
    );
    const extraCostAmount = parsed.data.extra_cost_amount;
    const claimTotal = Number((itemizedTotal + extraCostAmount).toFixed(2));
    const advanceAmount = Number(claim.advance_amount || 0);
    const balanceAmount = Number((advanceAmount - claimTotal).toFixed(2));

    await query(
      `UPDATE clearance_claims
          SET claim_total=$2,
              balance_amount=$3,
              extra_cost_amount=$4,
              extra_cost_description=$5,
              updated_at=now()
        WHERE id=$1`,
      [req.params.id, claimTotal, balanceAmount, extraCostAmount, parsed.data.extra_cost_description?.trim() || null]
    );

    return res.json({ ok: true, claim_total: claimTotal, balance_amount: balanceAmount });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/:id/upload-receipt", upload.single("file"), async (req: AuthedRequest, res, next) => {
  try {
    const claim = (await query<{ claimant_id: string; status: ClaimStatus }>(
      `SELECT claimant_id, status FROM clearance_claims WHERE id=$1`,
      [req.params.id]
    ))[0];
    if (!claim) throw notFound();
    if (claim.claimant_id !== req.user!.userId) throw forbidden("Only claimant can upload");
    if (claim.status !== "DRAFT") throw badRequest("Cannot upload after submit");
    if (!req.file) throw badRequest("Missing file");

    const meta = z
      .object({
        category: z.string().optional(),
        amount: z.coerce.number().optional(),
        notes: z.string().optional()
      })
      .safeParse(req.body);

    const rows = await query<any>(
      `INSERT INTO receipts (clearance_claim_id, file_path, category, amount, notes)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      [
        req.params.id,
        req.file.path,
        meta.success ? meta.data.category ?? null : null,
        meta.success ? meta.data.amount ?? null : null,
        meta.success ? meta.data.notes ?? null : null
      ]
    );

    return res.json({ ok: true, receipt: rows[0] });
  } catch (err) {
    return next(err);
  }
});

// Lets the claimant remove a wrongly-attached file while the claim is still
// a DRAFT — mirrors the upload route's same ownership/status gate.
claimsRouter.delete("/:id/receipts/:receiptId", async (req: AuthedRequest, res, next) => {
  try {
    const claim = (await query<{ claimant_id: string; status: ClaimStatus }>(
      `SELECT claimant_id, status FROM clearance_claims WHERE id=$1`,
      [req.params.id]
    ))[0];
    if (!claim) throw notFound();
    if (claim.claimant_id !== req.user!.userId) throw forbidden("Only claimant can remove a receipt");
    if (claim.status !== "DRAFT") throw badRequest("Cannot remove a receipt after submit");

    const rows = await query<{ file_path: string }>(
      `DELETE FROM receipts WHERE id=$1 AND clearance_claim_id=$2 RETURNING file_path`,
      [req.params.receiptId, req.params.id]
    );
    if (!rows[0]) throw notFound();

    fs.unlink(rows[0].file_path, () => {
      // best-effort — the DB row is already gone either way
    });

    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/:id/submit", async (req: AuthedRequest, res, next) => {
  try {
    await assertUserCanRequest(req.user!.userId);
    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    if (claim.claimant_id !== req.user!.userId) throw forbidden("Only claimant can submit");
    if (claim.status !== "DRAFT") throw badRequest("Already submitted");
    const isClaim = claim.kind === "CLAIM";
    if (!isClaim && !claim.linked_advance_id) throw badRequest("Select the approved advance being cleared");
    if (Number(claim.claim_total) <= 0) throw badRequest(isClaim ? "Add the trip and what you spent before submitting" : "Clearance total must be > 0");
    // balance_amount < 0 means actual expenditure exceeded the advance (the
    // company owes the employee) — require an explanation before submitting.
    // A claim has no advance, so the whole amount is owed by design.
    if (!isClaim && Number(claim.balance_amount || 0) < 0 && !String(claim.reason_for_overspend || "").trim()) {
      throw badRequest("Please provide a reason for the overspend before submitting.");
    }
    if (isClaim) {
      await assertClaimsOn();
      if (!claim.travel_type) throw badRequest("Choose the type of travel for this claim");
      // Same time limit as a clearance: within clearance_duration_days of the
      // trip's last day (Travel Setup > advance recovery settings).
      const limit = (await query<{ days: number | null; last_day: string | null; ok: boolean | null }>(
        `SELECT s.days, t.last_day::text AS last_day,
                (t.last_day IS NULL OR s.days IS NULL OR t.last_day + s.days >= (now() AT TIME ZONE 'Africa/Maseru')::date) AS ok
           FROM (SELECT max(trip_date) AS last_day FROM claim_trips WHERE clearance_claim_id = $1) t
           LEFT JOIN LATERAL (SELECT clearance_duration_days AS days FROM advance_recovery_settings ORDER BY 1 LIMIT 1) s ON true`,
        [req.params.id]
      ))[0];
      if (limit && limit.ok === false) {
        throw badRequest(`Claims must be submitted within ${limit.days} days of the trip's last day (${limit.last_day}).`);
      }
    }

    // Resolve the workflow for clearance requests in the claimant's department/section.
    // A clearance always sticks with the linked advance's travel type — passed
    // through as advanceSubType so a workflow scoped to a specific travel type
    // (e.g. an "International Clearance" workflow for TRAVEL_TO_EUROPE/USA/etc.)
    // outranks the generic "TRAVEL" clearance bucket, mirroring how advance
    // requests themselves are routed.
    const linkedAdvance = claim.linked_advance_id ? (await query<{ type: string }>(
      `SELECT type FROM advance_requests WHERE id = $1`,
      [claim.linked_advance_id]
    ))[0] : undefined;
    const routeFor = (requestType: string) => resolveWorkflowChain({
      requestType,
      department: claim.claimant_department || "",
      division: claim.claimant_division || "",
      section: claim.claimant_section || "",
      team: claim.claimant_team || "",
      advanceSubType: isClaim ? claim.travel_type ?? undefined : linkedAdvance?.type,
      requesterRole: claim.claimant_role || "",
      requesterId: claim.claimant_id
    });
    // A claim uses its own route (Workflow Builder > Claim Request); until
    // one is set up it follows the clearance route.
    let workflowResult = isClaim ? await routeFor("CLAIM_REQUEST") : null;
    if (!workflowResult || !workflowResult.chain.length) workflowResult = await routeFor("CLEARANCE_REQUEST");

    let status: ClaimStatus = "SUBMITTED";
    let firstStepApprovers: Array<{ id: string | null; name: string | null; email: string | null; title: string | null }> = [];
    if (workflowResult && workflowResult.chain.length > 0) {
      const { workflowId, chain } = workflowResult;
      status = chainStepToClaimStatus(chain, 0);
      await query(
        `UPDATE clearance_claims SET
           status=$2, submitted_at=now(), updated_at=now(),
           workflow_id=$3, workflow_step_order=$4, approval_chain=$5
         WHERE id=$1`,
        [req.params.id, status, workflowId, 0, JSON.stringify(chain)]
      );
      // A step can have more than one assigned person — notify every one of
      // them, not just the first, so whoever's free can act first (mirrors
      // the advance-submit path in advances.routes.ts).
      firstStepApprovers = chain[0]?.approvers?.length
        ? chain[0].approvers.map((a) => ({ id: a.id, name: a.name, email: a.email, title: a.title || chain[0].position_name }))
        : chain[0]
        ? [{ id: chain[0].approver_id, name: chain[0].approver_name, email: chain[0].approver_email, title: chain[0].approver_title || chain[0].position_name }]
        : [];
    } else {
      // No workflow matches this person: refuse rather than mark it submitted
      // with no approver - two EXCO clearances sat in nobody's inbox for six
      // days that way (Dec 2026). It stays a draft; admins are told at once.
      void alertNoClearanceRoute(claim, isClaim, linkedAdvance?.type ?? claim.travel_type ?? null);
      throw badRequest(`No approval route is set up for your ${isClaim ? "claim" : "clearance"} yet, so it can't be submitted. Your FlowDesk administrators have been told - it is saved as a draft; please submit it again once they confirm it's fixed.`);
    }

    const notificationContext = await getClaimNotificationContext(req.params.id);
    if (notificationContext) {
      // Passing nextApprover ties the email to the specific step-0 approver
      // from the resolved chain - without it, notifyClaimTask falls back to
      // a broad legacy role-based lookup (e.g. every MANAGER in the
      // department) instead of the one person the workflow actually assigned.
      await notifyClaimTask({
        claimId: req.params.id,
        status,
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type,
        nextApprover: firstStepApprovers[0] ?? null,
        stepOrder: 0
      });
      for (const extra of firstStepApprovers.slice(1)) {
        if (!extra.email) continue;
        await notifyClaimTask({
          claimId: req.params.id,
          status,
          claimantName: notificationContext.full_name,
          claimantEmail: notificationContext.email,
          department: notificationContext.department,
          claimTotal: Number(notificationContext.claim_total),
          currency: notificationContext.currency,
          claimType: notificationContext.claim_type,
          nextApprover: extra,
          stepOrder: 0
        });
      }
    }
    return res.json({ ok: true, status });
  } catch (err) {
    return next(err);
  }
});

// Email the admin alert list when a clearance/claim can't be submitted because
// no workflow covers the person. At most once per person per 6 hours per
// server, so retries don't flood the mailbox.
const noRouteAlertedAt = new Map<string, number>();
async function alertNoClearanceRoute(claim: any, isClaim: boolean, travelType: string | null) {
  try {
    const last = noRouteAlertedAt.get(claim.claimant_id) || 0;
    if (Date.now() - last < 6 * 3600_000) return;
    noRouteAlertedAt.set(claim.claimant_id, Date.now());
    const who = (await query<{ full_name: string | null; email: string | null; role: string; department: string | null; company: string | null; section: string | null; team: string | null }>(
      `SELECT u.full_name, u.email, u.role::text AS role, u.department, d.name AS company, s.name AS section, t.name AS team
         FROM users u LEFT JOIN divisions d ON d.id = u.division_id LEFT JOIN sections s ON s.id = u.section_id LEFT JOIN teams t ON t.id = u.team_id
        WHERE u.id = $1`,
      [claim.claimant_id]
    ))[0];
    const kind = isClaim ? "travel claim" : "travel clearance";
    const text = [
      `${who?.full_name || "Someone"} tried to submit a ${kind} in FlowDesk, but no workflow covers them, so it was refused and kept as a draft.`,
      ``,
      `- Person: ${who?.full_name || "-"} (${who?.email || "no email"})`,
      `- Role: ${who?.role || "-"}`,
      `- Company: ${who?.company || "-"} / Division: ${who?.department || "-"} / Department: ${who?.section || "-"} / Section: ${who?.team || "-"}`,
      `- Travel type: ${travelType || "-"}`,
      `- Amount: ${Number(claim.claim_total || 0).toFixed(2)}`,
      ``,
      `Fix: in Workflow Builder add a ${isClaim ? "Claim Request or Clearance Request" : "Clearance Request"} workflow that covers this person's role and division, then ask them to submit again.`
    ].join("\n");
    for (const to of await adminAlertEmails()) {
      await sendDirectMail({ to, subject: `FlowDesk: ${who?.full_name || "someone"} can't submit a ${kind} - no workflow covers them`, text });
    }
    logger.warn("claim_no_route", { claim_id: claim.id, claimant_id: claim.claimant_id, role: who?.role, division: who?.department });
  } catch (error) {
    logger.warn("claim_no_route_alert_failed", { claim_id: claim?.id, error: serializeError(error) });
  }
}

// Generic workflow-driven approve/reject — used by clearances that follow a
// dynamic workflow (e.g. "Travel Clearance DT") configured in the Workflow
// Builder. Mirrors POST /advances/:id/approve and /:id/reject.
// Shared by POST /:id/approve and the email-approval flow (email-actions.routes.ts).
export async function performClaimApprove(
  claimId: string,
  actor: { userId: string; role: string; sectionId: string | null }
): Promise<{ status: string }> {
  const claim = await getClaimById(claimId);
  if (!claim) throw notFound();
  if (!claim.approval_chain?.length) {
    throw badRequest("This clearance does not follow a dynamic approval workflow.");
  }

  const { role, userId, sectionId } = actor;
  const delegatedManagerIds = await getDelegatedManagerIds(userId, CLEARANCE_DELEGATION_TYPES);

  const result = await advanceClaimWorkflowStep({
    claim,
    userId,
    role,
    delegatedManagerIds,
    userSectionId: sectionId
  });

  const notificationContext = await getClaimNotificationContext(claim.id);
  if (notificationContext) {
    await notifyClaimTask({
      claimId: claim.id,
      status: result.nextStatus,
      claimantName: notificationContext.full_name,
      claimantEmail: notificationContext.email,
      department: notificationContext.department,
      claimTotal: Number(notificationContext.claim_total),
      currency: notificationContext.currency,
      claimType: notificationContext.claim_type,
      nextApprover: result.nextApprover,
      stepOrder: result.newStepOrder
    });
    // A step can have more than one assigned person — notify the rest of
    // the pending stage too, not just the first (mirrors performAdvanceApprove).
    for (const extra of result.nextApprovers.slice(1)) {
      if (!extra.email) continue;
      await notifyClaimTask({
        claimId: claim.id,
        status: result.nextStatus,
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type,
        nextApprover: extra,
        stepOrder: result.newStepOrder
      });
    }
  }

  if (result.financialOutcome) {
    await writeClaimAudit({
      actorId: userId,
      claimId: claim.id,
      action: "CLEARANCE_OUTCOME_DETERMINED",
      before: { status: claim.status },
      after: { status: result.nextStatus, financial_outcome: result.financialOutcome, balance_amount: claim.balance_amount }
    });
    // A BALANCED outcome skips straight past HR Operations (nothing to
    // verify) and goes directly to Treasury - notify them now. REFUND_DUE/
    // PAYBACK_DUE only reach Treasury later (refundable.routes.ts's
    // /:id/refunded, or payback-proof verification below), where they're
    // notified at that point instead.
    if (result.financialOutcome === "BALANCED" && notificationContext) {
      await notifyTreasuryQueueItem({
        claimId: claim.id,
        claimantName: notificationContext.full_name,
        department: notificationContext.department,
        financialOutcome: "BALANCED",
        amount: Number(notificationContext.claim_total),
        currency: notificationContext.currency
      });
    }
  }
  return { status: result.nextStatus };
}

claimsRouter.post("/:id/approve", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const result = await performClaimApprove(req.params.id, {
      userId: req.user!.userId, role: req.user!.role, sectionId: req.user!.sectionId ?? null
    });
    return res.json({ ok: true, status: result.status });
  } catch (err) {
    return next(err);
  }
});

// Shared by POST /:id/reject and the email-approval flow (email-actions.routes.ts).
export async function performClaimReject(
  claimId: string,
  actor: { userId: string; role: string; sectionId: string | null },
  comments: string
): Promise<{ status: string }> {
  const claim = await getClaimById(claimId);
  if (!claim) throw notFound();
  if (!claim.approval_chain?.length) {
    throw badRequest("This clearance does not follow a dynamic approval workflow.");
  }

  const chain = claim.approval_chain as ChainStep[];
  const stepIdx = claim.workflow_step_order ?? 0;
  const group = getPendingGroup(chain, stepIdx);
  if (!group.indices.length) throw badRequest("No active workflow step to reject");

  const { role, userId, sectionId } = actor;
  const delegatedManagerIds = await getDelegatedManagerIds(userId, CLEARANCE_DELEGATION_TYPES);
  if (role !== "ADMIN") {
    let currentStep: ChainStep | undefined;
    for (const idx of group.indices) {
      if (await canApproveStep(chain[idx], userId, role, delegatedManagerIds, sectionId)) { currentStep = chain[idx]; break; }
    }
    if (!currentStep) throw forbidden(`You are not the assigned approver for step: ${chain[group.indices[0]].position_name}`);
  }

  await query(`UPDATE clearance_claims SET status='REJECTED', updated_at=now() WHERE id=$1`, [claim.id]);
  const notificationContext = await getClaimNotificationContext(claim.id);
  if (notificationContext) {
    await notifyClaimTask({
      claimId: claim.id,
      status: "REJECTED",
      claimantName: notificationContext.full_name,
      claimantEmail: notificationContext.email,
      department: notificationContext.department,
      claimTotal: Number(notificationContext.claim_total),
      currency: notificationContext.currency,
      claimType: notificationContext.claim_type
    });
  }
  return { status: "REJECTED" };
}

// POST /claims/:id/remind — claimant nudges the current pending approver(s).
// Mirrors POST /advances/:id/remind.
claimsRouter.post("/:id/remind", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();

    const userId = req.user!.userId;
    if (req.user!.role !== "ADMIN" && claim.claimant_id !== userId) {
      throw forbidden("Only the claimant can send a reminder");
    }

    const pendingStatuses = ["SUBMITTED", "MANAGER_APPROVED", "EXCO_APPROVED", "HR_OFFICER", "FINANCE_VERIFIED", "PAYMENT_PROCESSING"];
    if (!pendingStatuses.includes(claim.status)) {
      throw badRequest("No pending approver to remind for this claim");
    }
    if (!claim.approval_chain?.length) {
      throw badRequest("This claim does not have an active approval workflow.");
    }

    const chain = claim.approval_chain as ChainStep[];
    const stepIdx = claim.workflow_step_order ?? 0;
    const group = getPendingGroup(chain, stepIdx);
    const approvers: { id: string | null; name: string | null; email: string | null; title: string | null }[] = [];
    for (const idx of group.indices) {
      const step = chain[idx];
      if (step?.approvers?.length) {
        for (const a of step.approvers) {
          if (a.email) approvers.push({ id: a.id ?? null, name: a.name ?? null, email: a.email, title: a.title || step.position_name });
        }
      } else if (step?.approver_email) {
        approvers.push({ id: step.approver_id ?? null, name: step.approver_name ?? null, email: step.approver_email, title: (step as any).approver_title ?? step.position_name ?? null });
      }
    }
    if (!approvers.length) throw badRequest("Could not determine the current approver's email");

    const notificationContext = await getClaimNotificationContext(claim.id);
    for (const approver of approvers) {
      void notifyClaimTask({
        claimId: claim.id,
        status: claim.status,
        claimantName: notificationContext?.full_name ?? null,
        department: notificationContext?.department ?? null,
        claimTotal: Number(claim.claim_total),
        currency: notificationContext?.currency,
        claimType: notificationContext?.claim_type,
        nextApprover: approver,
        stepOrder: stepIdx,
        isReminder: true
      });
    }

    return res.json({ ok: true, remindedCount: approvers.length });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/:id/reject", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = z.object({ comments: z.string().min(1, "Comments are required") }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Comments are required for reject", parsed.error.flatten());
    const result = await performClaimReject(
      req.params.id,
      { userId: req.user!.userId, role: req.user!.role, sectionId: req.user!.sectionId ?? null },
      parsed.data.comments
    );
    return res.json({ ok: true, status: result.status });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/:id/rollback", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Comments are required for rollback", parsed.error.flatten());

    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();

    const role = req.user!.role;
    const userId = req.user!.userId;

    // Finance "Request Correction": once the claim has left the dynamic
    // workflow chain (any POST_CHAIN_STATUSES value - including PAID-
    // equivalent ones like SETTLED/CLOSED/COMPLETED) there's no pending
    // chain step left to gate against — Finance/Admin can still send it
    // straight back to DRAFT from here, same as canViewClaim's Finance
    // access. Deliberately not limited to pre-settlement statuses: a
    // claim settled/completed in error still needs a way back to draft.
    const isFinanceCorrection = POST_CHAIN_STATUSES.includes(claim.status) && (role === "ADMIN" || (await isCompensationFinanceSection(req.user!.sectionId, req.user!.userId)));

    if (!isFinanceCorrection) {
      if (!claim.approval_chain?.length) {
        throw badRequest("This clearance does not follow a dynamic approval workflow.");
      }

      const chain = claim.approval_chain as ChainStep[];
      const stepIdx = claim.workflow_step_order ?? 0;
      const group = getPendingGroup(chain, stepIdx);
      if (!group.indices.length) throw badRequest("No active workflow step to roll back");

      const delegatedManagerIds = await getDelegatedManagerIds(userId, CLEARANCE_DELEGATION_TYPES);
      if (role !== "ADMIN") {
        let currentStep: ChainStep | undefined;
        for (const idx of group.indices) {
          if (await canApproveStep(chain[idx], userId, role, delegatedManagerIds, req.user!.sectionId)) { currentStep = chain[idx]; break; }
        }
        if (!currentStep) throw forbidden(`You are not the assigned approver for step: ${chain[group.indices[0]].position_name}`);
      }
    }

    await query(
      `UPDATE clearance_claims SET
         status='DRAFT', workflow_id=NULL, workflow_step_order=NULL, approval_chain=NULL, updated_at=now()
       WHERE id=$1`,
      [claim.id]
    );

    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyClaimTask({
        claimId: claim.id,
        status: "DRAFT",
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type
      });
    }
    return res.json({ ok: true, status: "DRAFT" });
  } catch (err) {
    return next(err);
  }
});

// Voids the clearance outright - distinct from Roll Back to Draft (which
// re-opens it for editing/resubmission): Cancel is a terminal marker, the
// approval_chain/workflow position are left untouched as historical
// record. Available even once the claim has already settled/completed
// (a settled-in-error claim still needs a way to be voided) -
// Finance/Treasury authority (or ADMIN) only, reason required. Cancelling
// an already-settled claim does not itself reverse any payment - that
// recovery is handled outside this system, same as Roll Back's
// post-settlement path above.
claimsRouter.post("/:id/cancel", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("A reason is required to cancel this clearance", parsed.error.flatten());

    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    if (["CANCELLED", "REJECTED"].includes(claim.status)) throw badRequest(`This clearance is already ${String(claim.status).toLowerCase()}.`);

    const role = req.user!.role;
    if (role !== "ADMIN" && !(await isCompensationFinanceSection(req.user!.sectionId, req.user!.userId))) {
      throw forbidden("Only Finance/Treasury or ADMIN can cancel a clearance.");
    }

    await query(`UPDATE clearance_claims SET status='CANCELLED', updated_at=now() WHERE id=$1`, [claim.id]);
    await writeClaimAudit({
      actorId: req.user!.userId,
      claimId: claim.id,
      action: "CLEARANCE_CANCELLED",
      before: { status: claim.status },
      after: { status: "CANCELLED", comments: parsed.data.comments }
    });

    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyClaimTask({
        claimId: claim.id,
        status: "CANCELLED",
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type
      });
    }

    return res.json({ ok: true, status: "CANCELLED" });
  } catch (err) {
    return next(err);
  }
});

// ─── Payback-proof submission / HR Operations verification ─────────────────
// The employee's active proof-of-repayment cycle for a PAYBACK_DUE clearance.
// Entirely separate from the approval_chain/workflow_step_order machinery
// above (which already finished by the time a claim reaches PAYBACK_DUE) -
// operates purely on clearance_claims.status plus the versioned
// clearance_payback_proofs table, so a rejection/resubmission never touches
// or re-walks the approval chain.

const PaybackProofSchema = z.object({
  amount_paid: z.coerce.number().positive("Amount paid is required"),
  payment_date: z.string().trim().min(1, "Payment date is required"),
  reference: z.string().trim().optional(),
  comment: z.string().trim().optional()
});

// Who may review this claim's payback proof: whoever the claim's own
// DEPT_CLOSE step round-robin-assigned (see workflowEngine.ts's
// pickRoundRobinAssignee) — the same person who closed the clearance owns
// its payback verification. Falls back to any live candidate on that step
// (isRoundRobinCandidate) for view-only callers.
async function requirePaybackReviewer(claim: NonNullable<Awaited<ReturnType<typeof getClaimById>>>, req: AuthedRequest) {
  if (req.user!.role === "ADMIN") return;
  if (!claim.approval_chain?.length) throw forbidden("This clearance has no configured approval workflow.");
  const lastStep = paybackReviewStep(claim.approval_chain as ChainStep[]);
  const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, CLEARANCE_DELEGATION_TYPES);
  const eligible = await canApproveStep(lastStep, req.user!.userId, req.user!.role, delegatedManagerIds, req.user!.sectionId);
  if (!eligible) throw forbidden("You are not the assigned HR Operations reviewer for this clearance.");
}

// A REFUND_DUE clearance has no proof to verify - the same HR Operations
// reviewer that would have verified a payback instead just acknowledges it
// and forwards it to Finance Treasury (spec: "After HR Operations completes
// its review, the clearance is sent to Finance Treasury", and the canonical
// transition list's "HR_OPERATIONS_REVIEW → REFUND_DUE → FINANCE_TREASURY_REVIEW").
claimsRouter.post("/:id/send-to-treasury", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    await requirePaybackReviewer(claim, req);
    if (claim.status !== "REFUND_DUE") throw badRequest("Only a clearance awaiting a refund decision can be sent to Treasury this way");

    await query(
      `UPDATE clearance_claims SET status='FINANCE_TREASURY_REVIEW', sent_to_treasury_at=now(), sent_to_treasury_by_id=$2, updated_at=now() WHERE id=$1`,
      [claim.id, req.user!.userId]
    );
    await writeClaimAudit({
      actorId: req.user!.userId, claimId: claim.id, action: "SENT_TO_TREASURY",
      before: { status: "REFUND_DUE" }, after: { status: "FINANCE_TREASURY_REVIEW" }
    });

    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyTreasuryQueueItem({
        claimId: claim.id, claimantName: notificationContext.full_name, department: notificationContext.department,
        financialOutcome: "REFUND_DUE", amount: Number(claim.balance_amount), currency: notificationContext.currency
      });
    }
    return res.json({ ok: true, status: "FINANCE_TREASURY_REVIEW" });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/:id/payback-proof", upload.single("file"), async (req: AuthedRequest, res, next) => {
  try {
    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    if (claim.claimant_id !== req.user!.userId) throw forbidden("Only the claimant can submit payback proof");
    if (!["PAYBACK_DUE", "PAYBACK_PROOF_REJECTED"].includes(claim.status)) {
      throw badRequest("Payback proof can only be submitted while a payback is due or a prior proof was rejected");
    }
    if (!req.file) throw badRequest("A proof attachment is required");

    const parsed = PaybackProofSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payback proof payload", parsed.error.flatten());

    const requiredAmount = Number(claim.balance_amount);
    if (Number(parsed.data.amount_paid.toFixed(2)) !== Number(requiredAmount.toFixed(2))) {
      throw badRequest(`Amount paid must match the required payback amount (${requiredAmount.toFixed(2)})`);
    }

    const beforeStatus = claim.status;
    const versionRow = (await query<{ next_version: string }>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next_version FROM clearance_payback_proofs WHERE clearance_claim_id=$1`,
      [claim.id]
    ))[0];
    const proofRows = await query<{ id: string }>(
      `INSERT INTO clearance_payback_proofs
        (clearance_claim_id, version, amount_paid, payment_date, reference, comment, file_path, submitted_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id`,
      [
        claim.id,
        Number(versionRow.next_version),
        parsed.data.amount_paid,
        parsed.data.payment_date,
        parsed.data.reference ?? null,
        parsed.data.comment ?? null,
        req.file.path,
        req.user!.userId
      ]
    );
    await query(`UPDATE clearance_claims SET status='PAYBACK_PROOF_SUBMITTED', updated_at=now() WHERE id=$1`, [claim.id]);

    await writeClaimAudit({
      actorId: req.user!.userId,
      claimId: claim.id,
      action: "PAYBACK_PROOF_SUBMITTED",
      before: { status: beforeStatus },
      after: { status: "PAYBACK_PROOF_SUBMITTED", proof_id: proofRows[0].id, amount_paid: parsed.data.amount_paid, version: Number(versionRow.next_version) }
    });

    // Notify the specific round-robin-assigned HR Operations reviewer (see
    // requirePaybackReviewer) - the last chain step's `approvers` snapshot
    // already carries their contact details.
    const notificationContext = await getClaimNotificationContext(claim.id);
    const lastStep = (claim.approval_chain as ChainStep[] | null)?.[(claim.approval_chain?.length ?? 1) - 1];
    const reviewer = lastStep?.approvers?.find((a) => a.id === lastStep.assigned_user_id) ?? null;
    if (notificationContext) {
      await notifyClaimTask({
        claimId: claim.id,
        status: "PAYBACK_PROOF_SUBMITTED",
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type,
        nextApprover: reviewer ? { id: reviewer.id, name: reviewer.name, email: reviewer.email, title: reviewer.title || "HR Operations" } : null,
        stepOrder: claim.approval_chain ? claim.approval_chain.length - 1 : undefined
      });
    }

    return res.status(201).json({ ok: true, status: "PAYBACK_PROOF_SUBMITTED", proof_id: proofRows[0].id });
  } catch (err) {
    return next(err);
  }
});

claimsRouter.post("/:id/payback-proof/:proofId/verify", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    await requirePaybackReviewer(claim, req);
    if (claim.status !== "PAYBACK_PROOF_SUBMITTED") throw badRequest("This clearance is not awaiting payback-proof verification");

    const proof = (await query<{ id: string; status: string; version: number }>(
      `SELECT id, status, version FROM clearance_payback_proofs
        WHERE clearance_claim_id=$1
        ORDER BY version DESC LIMIT 1`,
      [claim.id]
    ))[0];
    if (!proof || proof.id !== req.params.proofId) {
      throw badRequest("Only the current (latest) payback proof can be verified");
    }
    // VERIFIED here means Treasury returned an already-verified payback to
    // HR Operations (treasury.routes.ts POST /:id/return-to-hr puts the
    // claim back to PAYBACK_PROOF_SUBMITTED but keeps the proof's VERIFIED
    // record) - HR must be able to re-verify or reject it, or it's stuck.
    // The claim-status check above already rules out a double verify.
    if (!["SUBMITTED", "VERIFIED"].includes(proof.status)) throw badRequest("This proof has already been reviewed");

    const now = new Date();
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE clearance_payback_proofs SET status='VERIFIED', reviewed_by_id=$2, reviewed_at=$3 WHERE id=$1`,
        [proof.id, req.user!.userId, now]
      );
      await client.query(
        `UPDATE clearance_claims SET
           status='FINANCE_TREASURY_REVIEW',
           employee_clearance_status='FULLY_CLEARED',
           payback_verified_by_id=$2, payback_verified_at=$3,
           updated_at=now()
         WHERE id=$1`,
        [claim.id, req.user!.userId, now]
      );
    });

    await writeClaimAudit({
      actorId: req.user!.userId,
      claimId: claim.id,
      action: "PAYBACK_PROOF_VERIFIED",
      before: { status: "PAYBACK_PROOF_SUBMITTED" },
      after: { status: "FINANCE_TREASURY_REVIEW", proof_id: proof.id }
    });

    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyClaimTask({
        claimId: claim.id,
        status: "FINANCE_TREASURY_REVIEW",
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type
      });
      await notifyTreasuryQueueItem({
        claimId: claim.id,
        claimantName: notificationContext.full_name,
        department: notificationContext.department,
        financialOutcome: "PAYBACK_DUE",
        amount: Number(claim.balance_amount),
        currency: notificationContext.currency
      });
    }

    return res.json({ ok: true, status: "FINANCE_TREASURY_REVIEW" });
  } catch (err) {
    return next(err);
  }
});

const PaybackRejectSchema = z.object({ reason: z.string().trim().min(1, "A rejection reason is required") });

claimsRouter.post("/:id/payback-proof/:proofId/reject", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = PaybackRejectSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("A rejection reason is required", parsed.error.flatten());

    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    await requirePaybackReviewer(claim, req);
    if (claim.status !== "PAYBACK_PROOF_SUBMITTED") throw badRequest("This clearance is not awaiting payback-proof verification");

    const proof = (await query<{ id: string; status: string }>(
      `SELECT id, status FROM clearance_payback_proofs
        WHERE clearance_claim_id=$1
        ORDER BY version DESC LIMIT 1`,
      [claim.id]
    ))[0];
    if (!proof || proof.id !== req.params.proofId) {
      throw badRequest("Only the current (latest) payback proof can be rejected");
    }
    // VERIFIED = returned by Treasury; see the same check in /verify above.
    if (!["SUBMITTED", "VERIFIED"].includes(proof.status)) throw badRequest("This proof has already been reviewed");

    const now = new Date();
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE clearance_payback_proofs SET status='REJECTED', reviewed_by_id=$2, reviewed_at=$3, rejection_reason=$4 WHERE id=$1`,
        [proof.id, req.user!.userId, now, parsed.data.reason]
      );
      // Undo an earlier verification's "fully cleared" (only set when a
      // Treasury-returned proof is now rejected) - the payback is owed again.
      await client.query(
        `UPDATE clearance_claims SET status='PAYBACK_PROOF_REJECTED',
           employee_clearance_status='NOT_CLEARED', payback_verified_by_id=NULL, payback_verified_at=NULL,
           updated_at=now()
         WHERE id=$1`,
        [claim.id]
      );
    });

    await writeClaimAudit({
      actorId: req.user!.userId,
      claimId: claim.id,
      action: "PAYBACK_PROOF_REJECTED",
      before: { status: "PAYBACK_PROOF_SUBMITTED" },
      after: { status: "PAYBACK_PROOF_REJECTED", proof_id: proof.id, rejection_reason: parsed.data.reason }
    });

    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyPaybackProofRejected({
        claimId: claim.id,
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        reason: parsed.data.reason
      });
    }

    return res.json({ ok: true, status: "PAYBACK_PROOF_REJECTED" });
  } catch (err) {
    return next(err);
  }
});

const FinanceDecisionSchema = z.object({
  finance_decision: z.enum(["ACCEPTED", "REFUND_FROM_EMPLOYEE", "REIMBURSE_EMPLOYEE"]),
  finance_comments: z.string().trim().min(1, "Finance comments are required"),
  settlement_amount: z.number().optional(),
  settled_method: z.enum(["PAYROLL", "ECOCASH", "BANK", "CASH", "OTHER"]).optional(),
  settled_reference: z.string().optional(),
  assignee_user_id: z.string().uuid().optional(),
  assignee_group_name: z.string().optional(),
  expected_payment_date: z.string().optional()
});

// Finance's decision on a FINANCE_VERIFIED clearance. "ACCEPTED" (no money
// owed either way) closes the claim immediately; the two settlement
// decisions move it into PAYMENT_PROCESSING, where /:id/mark-settled later
// closes it once payment has actually been made.
claimsRouter.post("/:id/settle", requireFinance, async (req: AuthedRequest, res, next) => {
  try {
    const body = FinanceDecisionSchema.safeParse(req.body);
    if (!body.success) throw badRequest("Invalid payload", body.error.flatten());

    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    if (claim.status !== "FINANCE_VERIFIED") throw badRequest(`Cannot record a finance decision from status ${claim.status}`);

    const decision: FinanceDecision = body.data.finance_decision;
    if (decision !== "ACCEPTED" && !body.data.settled_reference) {
      throw badRequest("Payment reference is required for this decision");
    }
    // Settlement method isn't a Finance choice - a refund from the employee
    // can only be handed over as cash, and a reimbursement to the employee
    // goes out the same way their original advance was paid (whatever the
    // client sent is ignored so this can't be overridden from the UI).
    let settledMethod: string | null = null;
    if (decision === "REFUND_FROM_EMPLOYEE") {
      settledMethod = "CASH";
    } else if (decision === "REIMBURSE_EMPLOYEE") {
      const linkedAdvance = claim.linked_advance_id
        ? (await query<{ payment_method: string }>(`SELECT payment_method FROM advance_requests WHERE id=$1`, [claim.linked_advance_id]))[0]
        : null;
      settledMethod = linkedAdvance?.payment_method ?? "CASH";
    }
    const status = nextStatusForFinanceDecision(decision);

    await query(
      `UPDATE clearance_claims
       SET status=$2, finance_decision=$3, finance_comments=$4, settlement_amount=$5,
           settled_method=$6, settled_reference=$7, settled_at=CASE WHEN $6 IS NOT NULL THEN now() ELSE settled_at END,
           assignee_user_id=$8, assignee_group_name=$9, expected_payment_date=$10,
           closed_at=CASE WHEN $2='CLOSED' THEN now() ELSE closed_at END,
           updated_at=now()
       WHERE id=$1`,
      [
        claim.id, status, decision, body.data.finance_comments, body.data.settlement_amount ?? null,
        settledMethod, body.data.settled_reference ?? null,
        body.data.assignee_user_id ?? null, body.data.assignee_group_name ?? null, body.data.expected_payment_date ?? null
      ]
    );
    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyClaimTask({
        claimId: claim.id,
        status,
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type
      });
    }
    return res.json({ ok: true, status });
  } catch (err) {
    return next(err);
  }
});

// Finance confirms payment has actually been made for a PAYMENT_PROCESSING
// clearance, closing it out. Mirrors "Mark Advance Paid" for advances.
claimsRouter.post("/:id/mark-settled", requireFinance, async (req: AuthedRequest, res, next) => {
  try {
    const body = z.object({
      settled_reference: z.string().optional()
    }).safeParse(req.body);
    if (!body.success) throw badRequest("Invalid payload", body.error.flatten());

    const claim = await getClaimById(req.params.id);
    if (!claim) throw notFound();
    const status = nextClaimStatus(claim.status, "MARK_SETTLED");

    // settled_method was already locked in by the finance decision (cash for
    // a refund from the employee, the original advance's payment method for
    // a reimbursement) - it isn't a choice to make again at this stage.
    await query(
      `UPDATE clearance_claims
       SET status=$2,
           settled_reference=COALESCE($3, settled_reference),
           settled_at=COALESCE(settled_at, now()),
           closed_at=now(),
           updated_at=now()
       WHERE id=$1`,
      [claim.id, status, body.data.settled_reference ?? null]
    );
    const notificationContext = await getClaimNotificationContext(claim.id);
    if (notificationContext) {
      await notifyClaimTask({
        claimId: claim.id,
        status,
        claimantName: notificationContext.full_name,
        claimantEmail: notificationContext.email,
        department: notificationContext.department,
        claimTotal: Number(notificationContext.claim_total),
        currency: notificationContext.currency,
        claimType: notificationContext.claim_type
      });
    }
    return res.json({ ok: true, status });
  } catch (err) {
    return next(err);
  }
});
