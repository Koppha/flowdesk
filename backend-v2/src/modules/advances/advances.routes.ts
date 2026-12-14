import { seesAllAdvances } from "../../lib/financeListScope.js";
import { Router } from "express";
import { z } from "zod";
import { destinationProblem, travelRegionOf } from "../../lib/travelRegions.js";
import { tripDetailsForAdvances } from "../../lib/clearanceTrip.js";
import { clearanceDueSql, isUnclearedSql, TODAY_SQL } from "../../lib/clearanceDue.js";
import { assertNoRunningSalaryAdvance } from "../../lib/salaryAdvances.js";
import fs from "fs";
import path from "path";
import multer from "multer";
import type { PoolClient } from "pg";
import { sanitizeUploadFilename, fileExtensionFilter } from "../../lib/uploads.js";
import { AuthedRequest, hasFeatureAccess, requireAuth, requireFeatureAccess } from "../../lib/auth.js";
import { isCompensationFinanceSection, isCompensationFinanceUser } from "../../lib/financeAuthority.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import { query, withTransaction } from "../../lib/db.js";
import { advanceWorkflowStep, createAdvance, getAdvanceById, nextStatusOrThrow, setAdvanceStatus } from "./advances.service.js";
import { canCreateAdvanceOnBehalf, getUserAccountState, isPermanentEmployee, isProfileComplete } from "../../lib/userProfile.js";
import type { AdvanceStatus } from "./advances.types.js";
import { notifyAdvanceCancelled, notifyAdvancePaid, notifyAdvancePaymentDeclined, notifyAdvancePaymentRecalled, notifyAdvanceReminder, notifyAdvanceTask } from "../../lib/notifications.js";
import { getDelegatedManagerIds } from "../../lib/delegations.js";
import { assertAdvanceTypeAllowed, assertPaybackMonthsAllowed, assertSalaryMonthWindowAllowed, getTravelRateForCode, getTravelTypeByCode, isReservedAdvanceType, isTravelAdvanceType } from "../../lib/travel.js";
import { getDepartmentLeadership } from "../../lib/departments.js";
import { buildAdHocChain, canApproveStep, chainStepToStatus, getPendingGroup, hoursBetween, resolveWorkflowChain, type ChainStep } from "../../lib/workflowEngine.js";
import { isCaptureActionType } from "../inbox/inbox.routes.js";
import { getUserGroups } from "../../lib/permissionGroups.js";
import { getViewerDivisionScope, scopeCompanyFor } from "../../lib/divisionScope.js";
import { SYSTEM_SETTING_KEYS, getNumericSystemSetting } from "../../lib/systemSettings.js";
import { DEFAULT_ADVANCE_BACKDATING_GRACE_DAYS } from "../travel/travel.routes.js";
import { getManagerChainIds } from "../reporting-lines/reporting-lines.routes.js";
import { buildAdvanceRequestPdf } from "../../lib/pdf/advanceFormPdf.js";
import { canAccessPdf } from "../../lib/pdf/pdfPermissions.js";
import { resolveAdvancePdfData, getFieldCatalogFor } from "../../lib/pdf/pdfFieldCatalog.js";
import { renderPdfTemplate, type PdfLetterhead } from "../../lib/pdf/genericPdfRenderer.js";
import { buildAdvancePdfFilename, formatPaymentReference } from "../../lib/pdf/pdfHelpers.js";
import { persistentDiskStorage, ensureLocalFile } from "../../lib/fileStore.js";
import { logger } from "../../lib/logger.js";

const ECOCASH_NUMBER_MESSAGE = "Invalid EcoCash number format. Use 7-15 digits, with optional + country code.";

// Lets an employee file a request for a trip they already took (requested
// late instead of in advance) without opening the door to arbitrarily old
// backdating - a trip/departure date is allowed up to this many days in the
// past, never further back than that. The allowed number of days is an
// admin-configurable Travel Setup value (system_state), not a fixed
// constant - see DEFAULT_ADVANCE_BACKDATING_GRACE_DAYS in travel.routes.ts.
function earliestAllowedTripDate(graceDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() - graceDays);
  return d.toISOString().slice(0, 10);
}

function normalizeEcoCashNumber(value: string | undefined) {
  return String(value || "").trim().replace(/[\s-]/g, "");
}

function validateEcoCashNumber(data: { ecocash_number?: string; payment_account?: string }, ctx: z.RefinementCtx) {
  const num = normalizeEcoCashNumber(data.ecocash_number || data.payment_account);
  if (!num) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ecocash_number"], message: "EcoCash number is required" });
  } else if (!/^\+?\d{7,15}$/.test(num)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ecocash_number"], message: ECOCASH_NUMBER_MESSAGE });
  }
}

const CreateAdvanceSchema = z.object({
  type: z.string().trim().min(1, "type is required"),
  purpose: z.string().trim().min(1, "purpose is required"),
  project_number: z.string().optional(),
  payment_method: z.enum(["ECOCASH", "BANK"]).default("ECOCASH"),
  payment_account: z.string().optional(),
  ecocash_number: z.string().optional(),
  bank_name: z.string().optional(),
  bank_account_number: z.string().optional(),
  bank_branch: z.string().optional(),
  requested_total: z.coerce.number().nonnegative(),
  payback_months: z.coerce.number().int().positive().optional(),
  // SALARY only - which month (YYYY-MM) the advance is needed for. Missing
  // from this schema until now, so Zod's default unknown-key stripping
  // silently dropped it from every create request before it ever reached
  // createAdvance's INSERT - the column-list fix there alone was never
  // enough, since the value never survived this far.
  salary_month: z.string().optional(),
  extra_cost_amount: z.coerce.number().nonnegative().optional(),
  extra_cost_description: z.string().trim().optional(),
  beneficiary_user_id: z.string().uuid().optional(),
  external_beneficiary_id: z.string().uuid().optional(),
  external_start_date: z.string().optional(),
  external_end_date: z.string().optional(),
  travel_origin_iata: z.string().trim().optional(),
  // Typed starting place ("Traveling by road? Enter manually").
  travel_origin_text: z.string().trim().max(200).optional(),
  travel_destination_iata: z.string().trim().optional(),
  travel_return_date: z.string().optional(),
  override_chain: z.array(z.object({
    label: z.string().trim().min(1),
    user_id: z.string().uuid(),
    user_name: z.string()
  })).optional()
}).superRefine((data, ctx) => {
  if (data.payment_method === "ECOCASH") {
    validateEcoCashNumber(data, ctx);
  }
  if (data.payment_method === "BANK") {
    if (!String(data.bank_name || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bank_name"], message: "Bank is required" });
    }
    if (!String(data.bank_account_number || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bank_account_number"], message: "Bank account number is required" });
    }
    if (!String(data.bank_branch || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bank_branch"], message: "Bank branch is required" });
    }
  }
  if ((data.extra_cost_amount ?? 0) > 0 && !String(data.extra_cost_description || "").trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["extra_cost_description"], message: "Please justify the extra cost" });
  }
  if (data.external_beneficiary_id && data.beneficiary_user_id) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["beneficiary_user_id"], message: "\"Apply for Other\" cannot also be on behalf of another employee" });
  }
  if (data.external_beneficiary_id) {
    if (!data.external_start_date) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["external_start_date"], message: "Start date is required" });
    }
    if (!data.external_end_date) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["external_end_date"], message: "Finish date is required" });
    }
    if (data.external_start_date && data.external_end_date && data.external_end_date < data.external_start_date) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["external_end_date"], message: "Finish date cannot be before the start date" });
    }
  }
  // "Plan Your Trip" (COUNTRY_CITY travel types). Departure date isn't on
  // this payload at all - it's submitted separately via PUT /:id/lines as
  // the synthesized row's own date - so "return can't be before departure"
  // stays a client-side check (also enforced by the date picker's own `min`)
  // rather than reaching across two endpoints' schemas to cross-validate it.
  // Backdating-grace-window checks for external_start_date/travel_return_date
  // live in the POST /:id handler below, not here - the allowed grace period
  // is an admin-configurable Travel Setup value (system_state), which a
  // synchronous zod refinement can't look up.
});

const UpdateAdvanceSchema = z.object({
  type: z.string().trim().min(1, "type cannot be empty").optional(),
  purpose: z.string().trim().min(1, "purpose cannot be empty").optional(),
  project_number: z.string().optional(),
  payment_method: z.enum(["ECOCASH", "BANK"]).optional(),
  payment_account: z.string().optional(),
  ecocash_number: z.string().optional(),
  bank_name: z.string().optional(),
  bank_account_number: z.string().optional(),
  bank_branch: z.string().optional(),
  requested_total: z.coerce.number().nonnegative().optional(),
  payback_months: z.coerce.number().int().positive().optional(),
  extra_cost_amount: z.coerce.number().nonnegative().optional(),
  extra_cost_description: z.string().trim().optional(),
  external_beneficiary_id: z.string().uuid().optional(),
  external_start_date: z.string().optional(),
  external_end_date: z.string().optional(),
  travel_origin_iata: z.string().trim().optional(),
  // Typed starting place ("Traveling by road? Enter manually").
  travel_origin_text: z.string().trim().max(200).optional(),
  travel_destination_iata: z.string().trim().optional(),
  travel_return_date: z.string().optional(),
  salary_month: z.string().optional()
}).superRefine((data, ctx) => {
  if (data.payment_method === "ECOCASH") {
    validateEcoCashNumber(data, ctx);
  }
  if (data.payment_method === "BANK") {
    if (!String(data.bank_name || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bank_name"], message: "Bank is required" });
    }
    if (!String(data.bank_account_number || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bank_account_number"], message: "Bank account number is required" });
    }
    if (!String(data.bank_branch || "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bank_branch"], message: "Bank branch is required" });
    }
  }
  if ((data.extra_cost_amount ?? 0) > 0 && !String(data.extra_cost_description || "").trim()) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["extra_cost_description"], message: "Please justify the extra cost" });
  }
  if (data.external_start_date && data.external_end_date && data.external_end_date < data.external_start_date) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["external_end_date"], message: "Finish date cannot be before the start date" });
  }
});

// A regional travel type's destination must be in its region (CMA vs Rest
// of Africa) - checked for the destination airport and every trip line.
async function assertDestinationMatchesType(typeCode: string, destinationIata: string | null | undefined) {
  if (!destinationIata || !travelRegionOf(typeCode)) return;
  const airport = (await query<{ country: string | null; city: string | null }>(
    `SELECT country, city FROM airports WHERE upper(iata_code) = upper($1)`, [destinationIata]
  ))[0];
  const problem = destinationProblem(typeCode, airport?.country);
  if (problem) throw badRequest(`${airport?.city ? airport.city + ": " : ""}${problem}`);
}

const LinesSchema = z.object({
  lines: z
    .array(
      z.object({
        line_date: z.string(),
        location: z.string().optional(),
        travel_meta: z.record(z.unknown()).optional(),
        meals_count: z.coerce.number().int().nonnegative().max(180, "Days can't exceed 180").optional(),
        meal_value: z.coerce.number().nonnegative().optional(),
        breakfast: z.coerce.number().nonnegative().default(0),
        lunch: z.coerce.number().nonnegative().default(0),
        dinner: z.coerce.number().nonnegative().default(0)
      })
    )
    .min(1, "At least one table entry is required")
});

const ApproveSchema = z.object({ approved_total: z.coerce.number().positive() });
const ActionCommentSchema = z.object({
  comments: z.string().trim().min(1, "comments are required")
});

export const advancesRouter = Router();
advancesRouter.use(requireAuth);

// Supporting documents (quotations, invoices, medical notes, etc.) — most
// useful for Salary/Loan advances, which have no travel line items of
// their own to justify the amount requested, but available for any
// advance type. One row per uploaded file, same shape as claims' receipts
// / custom-requests' attachments elsewhere in this codebase.
const advanceUploadDir = process.env.UPLOAD_DIR || "uploads";
if (!fs.existsSync(advanceUploadDir)) fs.mkdirSync(advanceUploadDir, { recursive: true });
const advanceAttachmentStorage = persistentDiskStorage({
  destination: (_req, _file, cb) => cb(null, advanceUploadDir),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${sanitizeUploadFilename(file.originalname)}`)
});
const uploadAdvanceAttachment = multer({
  storage: advanceAttachmentStorage,
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: fileExtensionFilter(["pdf", "jpg", "jpeg", "png", "doc", "docx"])
});
async function ensureAdvanceAttachmentsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS advance_attachments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      advance_request_id uuid NOT NULL REFERENCES advance_requests(id) ON DELETE CASCADE,
      file_path text NOT NULL,
      original_name text NOT NULL,
      content_type text,
      size_bytes bigint,
      uploaded_by_id uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

// External payees ("Apply for Other") — a reusable, lightweight directory of
// non-Econet beneficiaries (contractors, vendors, guests). No login, no
// `users` row; the requester who names one still receives the funds
// themselves and stays accountable (see resolveAdvanceRequester's
// isExternalBeneficiaryAdvanceType branch). Restricted to permanent
// employees, the same population allowed to use the feature at all, plus
// ADMIN for oversight. Must be registered before GET /:id, otherwise
// Express matches "/external-payees" as id="external-payees".
async function requireExternalPayeeAccess(req: AuthedRequest) {
  if (req.user!.role === "ADMIN") return;
  const actor = await getUserAccountState(req.user!.userId);
  if (!isPermanentEmployee(actor)) {
    throw forbidden("Only permanent employees can manage external payees");
  }
}

advancesRouter.get("/external-payees", async (req: AuthedRequest, res, next) => {
  try {
    await requireExternalPayeeAccess(req);
    // The "Apply for Other" advance-request picker only ever wants active
    // payees. The Admin management page (External Payees) needs the
    // inactive/deactivated ones too, plus a per-payee usage count, so it can
    // show history and let an admin reactivate one - gated to ADMIN so a
    // regular permanent employee's picker never accidentally includes a
    // deactivated payee.
    const includeInactive = req.query.include_inactive === "true" && req.user!.role === "ADMIN";
    const rows = await query<any>(
      `SELECT ep.*, u.full_name AS created_by_name,
              (SELECT count(*) FROM advance_requests ar WHERE ar.external_beneficiary_id = ep.id) AS usage_count
         FROM external_payees ep
         LEFT JOIN users u ON u.id = ep.created_by_id
        WHERE ep.active = true OR $1
        ORDER BY ep.full_name`,
      [includeInactive]
    );
    return res.json(rows);
  } catch (err) {
    return next(err);
  }
});

advancesRouter.post("/external-payees", async (req: AuthedRequest, res, next) => {
  try {
    await requireExternalPayeeAccess(req);
    const parsed = z
      .object({
        full_name: z.string().trim().min(1, "Name is required"),
        id_number: z.string().trim().optional(),
        category: z.string().trim().optional(),
        organisation: z.string().trim().optional(),
        phone: z.string().trim().optional(),
        email: z.string().trim().optional(),
        bank_name: z.string().trim().optional(),
        bank_account_number: z.string().trim().optional(),
        bank_branch: z.string().trim().optional()
      })
      .safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payee payload", parsed.error.flatten());
    const rows = await query<{ id: string }>(
      `INSERT INTO external_payees (full_name, id_number, category, organisation, phone, email, bank_name, bank_account_number, bank_branch, created_by_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        parsed.data.full_name, parsed.data.id_number || null, parsed.data.category || null, parsed.data.organisation || null,
        parsed.data.phone || null, parsed.data.email || null, parsed.data.bank_name || null, parsed.data.bank_account_number || null,
        parsed.data.bank_branch || null, req.user!.userId
      ]
    );
    return res.status(201).json({ id: rows[0].id });
  } catch (err) {
    return next(err);
  }
});

// Editing an existing payee's details, or deactivating/reactivating one, is
// an Admin-only management action (distinct from the permanent-employee-level
// "look one up / add one while requesting" access above) - this directory is
// shared across every requester, so changing a record everyone else relies on
// needs central oversight. Must also be registered before GET /:id.
const ExternalPayeeUpdateSchema = z.object({
  full_name: z.string().trim().min(1, "Name is required").optional(),
  id_number: z.string().trim().optional(),
  category: z.string().trim().optional(),
  organisation: z.string().trim().optional(),
  phone: z.string().trim().optional(),
  email: z.string().trim().optional(),
  bank_name: z.string().trim().optional(),
  bank_account_number: z.string().trim().optional(),
  bank_branch: z.string().trim().optional(),
  active: z.boolean().optional()
});

advancesRouter.put("/external-payees/:id", async (req: AuthedRequest, res, next) => {
  try {
    if (req.user!.role !== "ADMIN") throw forbidden("Only an administrator can edit an external payee");
    const parsed = ExternalPayeeUpdateSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payee payload", parsed.error.flatten());
    const fields = Object.entries(parsed.data).filter(([, v]) => v !== undefined);
    if (!fields.length) throw badRequest("No fields to update");
    const setClause = fields.map(([key], idx) => `${key} = $${idx + 2}`).join(", ");
    const values = fields.map(([, v]) => v);
    const rows = await query<{ id: string }>(
      `UPDATE external_payees SET ${setClause} WHERE id = $1 RETURNING id`,
      [req.params.id, ...values]
    );
    if (!rows.length) throw notFound("External payee not found");
    return res.json({ id: rows[0].id });
  } catch (err) {
    return next(err);
  }
});

function toPaymentAccount(args: {
  payment_method: "ECOCASH" | "BANK";
  payment_account?: string;
  ecocash_number?: string;
  bank_name?: string;
  bank_account_number?: string;
  bank_branch?: string;
}) {
  if (args.payment_method === "BANK") {
    const bank = String(args.bank_name || "").trim();
    const account = String(args.bank_account_number || "").trim();
    const branch = String(args.bank_branch || "").trim();
    return `BANK:${bank};ACCOUNT:${account};BRANCH:${branch}`;
  }
  return normalizeEcoCashNumber(args.ecocash_number || args.payment_account);
}

function toMoney(value: number) {
  return Number(value.toFixed(2));
}

export async function writeAdvanceAudit(args: {
  actorId: string;
  advanceId: string;
  action: string;
  before?: unknown;
  after?: unknown;
}) {
  await query(
    `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, before_json, after_json)
     VALUES ($1,$2,'advance_requests',$3,$4,$5)`,
    [args.actorId, args.action, args.advanceId, args.before ? JSON.stringify(args.before) : null, args.after ? JSON.stringify(args.after) : null]
  );
}

// Every requester (permanent, intern, or temporary) may have at most a
// capped number of travel advances outstanding at a time. An advance stops
// counting as "outstanding" as soon as the requester has INITIATED its
// clearance (submitted it - left DRAFT) - it does not need to have reached a
// terminal/paid state. A clearance that was REJECTED or CANCELLED never
// went anywhere, so it does not count as having been initiated (same
// convention already used by claims.routes.ts's own "does a live clearance
// exist for this advance" check). This also incidentally fixes an
// unnoticed staleness: new-style clearances now terminate at COMPLETED, not
// the legacy CLOSED, which the old `cc.status = 'CLOSED'` check here never
// recognized. SALARY/LOAN advances are administrative, not travel, so they
// neither count against this limit nor are restricted by it.
async function countOutstandingTravelAdvances(requesterId: string, client?: PoolClient): Promise<number> {
  const sql = `SELECT count(*)::text AS count
       FROM advance_requests ar
      WHERE ar.requester_id = $1
        AND ar.type NOT IN ('SALARY','LOAN')
        -- unsent drafts don't count (the limit is checked again at submit)
        AND ar.status NOT IN ('REJECTED','CANCELLED','DRAFT')
        AND NOT EXISTS (
          SELECT 1 FROM clearance_claims cc
           WHERE cc.linked_advance_id = ar.id AND cc.status NOT IN ('DRAFT','REJECTED','CANCELLED')
        )`;
  const rows = client
    ? (await client.query<{ count: string }>(sql, [requesterId])).rows
    : await query<{ count: string }>(sql, [requesterId]);
  return Number(rows[0]?.count || 0);
}

// Takes an optional locked transaction client so the count-check and the
// subsequent INSERT (in the POST / handler) can be serialized per-requester
// via pg_advisory_xact_lock — otherwise two concurrent requests from the
// same requester near the cap could both read a count under the limit and
// both insert, exceeding it.
// Permanent employees may carry more outstanding travel advances at once
// than interns/temporary staff - reflects that permanent staff travel more
// frequently and PROD's earlier "at most one" cap was blocking legitimate
// back-to-back travel for them.
function travelAdvanceCap(requester: { employment_type?: string | null }): number {
  return isPermanentEmployee({ employment_type: requester.employment_type ?? null }) ? 5 : 3;
}

async function assertSingleOutstandingTravelAdvance(requester: { id: string; employment_type?: string | null }, type: string, client?: PoolClient, excludeId?: string) {
  // Salary advances: one at a time, until it's repaid (lib/salaryAdvances.ts).
  if (type === "SALARY") return assertNoRunningSalaryAdvance(requester.id, client, excludeId);
  if (isReservedAdvanceType(type)) return;
  const cap = travelAdvanceCap(requester);
  const outstanding = await countOutstandingTravelAdvances(requester.id, client);
  if (outstanding >= cap) {
    throw badRequest(`You already have ${cap} travel advance(s) outstanding - submit a clearance for one before requesting another`);
  }
}

async function resolveAdvanceRequester(actorId: string, beneficiaryUserId: string | undefined, type: string, client?: PoolClient) {
  const actor = await getUserAccountState(actorId);
  if (!isProfileComplete(actor)) {
    throw badRequest("Complete your profile before requesting an advance");
  }

  const beneficiaryId = String(beneficiaryUserId || "").trim();
  if (beneficiaryId && beneficiaryId !== actor.id && isReservedAdvanceType(type)) {
    throw badRequest("Salary and loan advances can only be requested for yourself, never on behalf of someone else");
  }
  if (!beneficiaryId || beneficiaryId === actor.id) {
    if (!isPermanentEmployee(actor) && !["INTERN", "TEMPORARY"].includes(String(actor.employment_type || "").trim().toUpperCase())) {
      throw forbidden("Only permanent employees, interns, and temporary employees can request advances for themselves");
    }
    await assertSingleOutstandingTravelAdvance(actor, type, client);
    return { actor, requester: actor };
  }

  // A PA (personal assistant) explicitly assigned to this principal (see
  // pa-assignments.routes.ts) can submit for them regardless of employment
  // type or department - that assignment is its own authorization, unlike
  // the intern/temp path below which relies on same-department proximity
  // instead of an explicit relationship.
  const paRows = await query<{ id: string }>(
    `SELECT id FROM pa_assignments WHERE pa_user_id=$1 AND principal_user_id=$2 AND is_active=true LIMIT 1`,
    [actor.id, beneficiaryId]
  );
  const isAssignedPa = paRows.length > 0;

  if (!isAssignedPa && !canCreateAdvanceOnBehalf(actor)) {
    throw forbidden("You are not allowed to create advances on behalf of other employees");
  }

  const requester = await getUserAccountState(beneficiaryId);
  if (!requester.is_active) {
    throw badRequest("The selected employee is inactive");
  }
  if (!isProfileComplete(requester)) {
    throw badRequest("The selected employee must complete their profile before an advance can be created");
  }

  if (!isAssignedPa) {
    if (!["INTERN", "TEMPORARY"].includes(String(requester.employment_type || "").trim().toUpperCase())) {
      throw badRequest("On-behalf advances are only available for interns and temporary employees, or for an assigned PA");
    }
    const actorDepartment = String(actor.department || "").trim();
    const requesterDepartment = String(requester.department || "").trim();
    if (!actorDepartment || !requesterDepartment || actorDepartment !== requesterDepartment) {
      throw forbidden("On-behalf advances must stay within the same division");
    }
  }

  await assertSingleOutstandingTravelAdvance(requester, type, client);
  return { actor, requester };
}

export async function getAdvanceNotificationContext(advanceId: string) {
  return (
    await query<{ full_name: string | null; email: string | null; department: string | null; requested_total: string; approved_total: string; type: string; status: string; paid_reference: string | null; currency: string | null; extra_cost_amount: string; extra_cost_description: string | null }>(
      `SELECT u.full_name, u.email, u.department, ar.requested_total, ar.approved_total, ar.type, ar.status, ar.paid_reference, tt.currency, ar.extra_cost_amount, ar.extra_cost_description
         FROM advance_requests ar
         JOIN users u ON u.id = ar.requester_id
         LEFT JOIN travel_types tt ON tt.code = ar.type
        WHERE ar.id = $1`,
      [advanceId]
    )
  )[0] ?? null;
}

// Who an advance still in progress is waiting with, and since when (the
// previous step's sign-off, else when it was submitted) - for the Advance
// Requests report, so a stuck step (e.g. an unused Book Accommodation step)
// stands out.
const STEP_KIND: Record<string, string> = {
  DEPT_CAPTURE: "Capture", DEPT_ACCOMODATION: "Book accommodation", MARK_PAID: "Mark paid",
  COUNTER_SIGN: "Countersign", APPROVE: "Approve"
};
function waitingWith(r: any): { waiting_with: string | null; waiting_step: string | null; waiting_since: string | null } {
  const none = { waiting_with: null, waiting_step: null, waiting_since: null };
  if (["DRAFT", "REJECTED", "CANCELLED", "PAID", "CLOSED"].includes(String(r.status))) return none;
  const chain = Array.isArray(r.approval_chain) ? r.approval_chain : [];
  const i = Number(r.workflow_step_order);
  const step = Number.isInteger(i) ? chain[i] : null;
  if (!step) return none;
  const who = (Array.isArray(step.approvers) && step.approvers.length ? step.approvers.map((a: any) => a.name).filter(Boolean).join(", ") : null)
    || step.approver_name || step.approval_group_name || step.position_name || null;
  const prev = [...chain.slice(0, i)].reverse().find((s: any) => s.approved_at);
  return {
    waiting_with: who,
    waiting_step: STEP_KIND[String(step.action_type || "APPROVE")] || step.position_name || null,
    waiting_since: prev?.approved_at || r.submitted_at || r.created_at || null
  };
}

export async function canViewAdvance(args: {
  role: string; requesterId: string; createdById: string; userId: string;
  approvalChain?: ChainStep[] | null; workflowStepOrder?: number | null; managerChainIds?: string[];
  delegatedManagerIds?: string[] | null;
}) {
  if (args.role === "ADMIN") return true;
  if (args.requesterId === args.userId) return true;
  if (args.createdById === args.userId) return true;
  // "Advances: see every advance (view only)".
  if (await seesAllAdvances(args.userId, args.role)) return true;

  // Anyone in the workflow's resolved approval chain can view — but only
  // once the chain has actually reached them. Without this cutoff, every
  // approver named anywhere in the chain (including steps several stages
  // in the future, not yet reached) could open the request the moment it's
  // submitted - e.g. an EXCO member three steps out could see a travel
  // advance's full detail before the requester's own manager has even
  // acted on it. maxReachedIdx mirrors the same "reached, not future" cutoff
  // used for inbox tracking visibility (see loadWorkflowAdvancesForUser's
  // isChainParticipant loop in inbox.routes.ts).
  if (args.approvalChain?.length) {
    const chain = args.approvalChain;
    const group = getPendingGroup(chain, args.workflowStepOrder ?? 0);
    const maxReachedIdx = group.indices.length ? Math.max(...group.indices) : chain.length - 1;
    const reached = chain.slice(0, maxReachedIdx + 1);
    if (reached.some(s => s.approver_id === args.userId)) return true;
    // A delegate can view any reached step whose assigned approver(s)
    // delegated to them - same match rule as canApproveStep, so a delegate
    // never gets a "forbidden" screen for the exact request they're
    // standing in for their manager on.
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

  // NOTE: this used to also grant view access to anyone in the requester's
  // management chain (org structure), unconditionally - regardless of
  // whether the workflow had reached them yet. Removed: a department's
  // EXCO/HOD could see (and open the full detail of) a subordinate's
  // request the moment it was submitted, before even the requester's own
  // manager had acted, which is exactly the premature-visibility problem
  // the "reached" cutoff above exists to prevent. managerChainIds is kept
  // as a parameter (now unused here) rather than removed from every call
  // site, so it's a one-line change to restore if a legitimate "manager
  // can always track their team's requests" need shows up later.

  return false;
}

// ── SLA Report ──────────────────────────────────────────────────────────────
const SLA_TARGETS = { submission_hours: 48, approval_hours: 72, payment_hours: 48 };

advancesRouter.get("/sla-report", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const isAdmin = req.user!.role === "ADMIN";
    const periodDays = Number(req.query.period_days || 90);

    const rows = await query<any>(
      `SELECT ar.id, ar.type, ar.status, ar.requested_total, ar.approved_total,
              ar.created_at, ar.submitted_at, ar.approved_at, ar.paid_at,
              u.full_name AS requester_name, u.department, u.division_id,
              dv.name AS division_name
         FROM advance_requests ar
         JOIN users u ON u.id = ar.requester_id
         LEFT JOIN divisions dv ON dv.id = u.division_id
        WHERE ar.created_at >= now() - ($1 || ' days')::interval
          ${!isAdmin ? "AND (ar.requester_id = $2 OR ar.created_by_id = $2)" : ""}
        ORDER BY ar.created_at DESC`,
      isAdmin ? [periodDays] : [periodDays, req.user!.userId]
    );

    // Compute per-request metrics
    const requests = rows.map((r: any) => {
      const submissionHrs = hoursBetween(r.created_at, r.submitted_at);
      const approvalHrs   = hoursBetween(r.submitted_at, r.approved_at);
      const paymentHrs    = hoursBetween(r.approved_at, r.paid_at);
      const totalHrs      = r.status === "CANCELLED"
        ? null
        : hoursBetween(r.created_at, r.paid_at ?? new Date().toISOString());

      // At-risk = still pending and approaching SLA limit (> 75%)
      const nowMs = Date.now();
      let slaStatus: "on_time" | "breached" | "at_risk" | "pending" = "pending";

      if (r.status === "CANCELLED") {
        slaStatus = "pending";
      } else if (r.status === "PAID") {
        const sub = submissionHrs ?? 0;
        const apr = approvalHrs ?? 0;
        const pay = paymentHrs ?? 0;
        slaStatus = sub <= SLA_TARGETS.submission_hours && apr <= SLA_TARGETS.approval_hours && pay <= SLA_TARGETS.payment_hours
          ? "on_time" : "breached";
      } else {
        // In-flight: check if we're overdue yet
        const pendingHrs = (nowMs - new Date(r.created_at).getTime()) / 3_600_000;
        const totalTarget = SLA_TARGETS.submission_hours + SLA_TARGETS.approval_hours + SLA_TARGETS.payment_hours;
        if (pendingHrs > totalTarget) slaStatus = "breached";
        else if (pendingHrs > totalTarget * 0.75) slaStatus = "at_risk";
      }

      return {
        id: r.id,
        type: r.type,
        status: r.status,
        requester_name: r.requester_name,
        department: r.department,
        division_name: r.division_name,
        requested_total: r.requested_total,
        approved_total: r.approved_total,
        created_at: r.created_at,
        submitted_at: r.submitted_at,
        approved_at: r.approved_at,
        paid_at: r.paid_at,
        submission_hours: submissionHrs,
        approval_hours: approvalHrs,
        payment_hours: paymentHrs,
        total_hours: totalHrs,
        sla_status: slaStatus,
      };
    });

    // Aggregations
    const summary = {
      total:    requests.length,
      on_time:  requests.filter((r: any) => r.sla_status === "on_time").length,
      at_risk:  requests.filter((r: any) => r.sla_status === "at_risk").length,
      breached: requests.filter((r: any) => r.sla_status === "breached").length,
      pending:  requests.filter((r: any) => r.sla_status === "pending").length,
    };

    const avgHrs = (arr: number[]) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length * 10) / 10 : null;
    const avgMetrics = {
      avg_submission_hours: avgHrs(requests.map((r: any) => r.submission_hours).filter((v: any) => v != null)),
      avg_approval_hours:   avgHrs(requests.map((r: any) => r.approval_hours).filter((v: any) => v != null)),
      avg_payment_hours:    avgHrs(requests.map((r: any) => r.payment_hours).filter((v: any) => v != null)),
    };

    const byDept: Record<string, { total: number; on_time: number; breached: number; at_risk: number }> = {};
    requests.forEach((r: any) => {
      const k = r.department || "Unassigned";
      if (!byDept[k]) byDept[k] = { total: 0, on_time: 0, breached: 0, at_risk: 0 };
      byDept[k].total++;
      if (r.sla_status === "on_time")  byDept[k].on_time++;
      if (r.sla_status === "breached") byDept[k].breached++;
      if (r.sla_status === "at_risk")  byDept[k].at_risk++;
    });

    const byType: Record<string, { total: number; on_time: number; breached: number; avg_total_hours: number | null }> = {};
    requests.forEach((r: any) => {
      const k = r.type || "Unknown";
      if (!byType[k]) byType[k] = { total: 0, on_time: 0, breached: 0, avg_total_hours: null };
      byType[k].total++;
      if (r.sla_status === "on_time") byType[k].on_time++;
      if (r.sla_status === "breached") byType[k].breached++;
    });
    Object.keys(byType).forEach((k) => {
      const hrs = requests.filter((r: any) => r.type === k && r.total_hours != null).map((r: any) => r.total_hours as number);
      byType[k].avg_total_hours = avgHrs(hrs);
    });

    return res.json({ sla_targets: SLA_TARGETS, summary, avg_metrics: avgMetrics, by_department: byDept, by_type: byType, requests });
  } catch (err) {
    return next(err);
  }
});

// ── Advance Clearance Recovery Policy ────────────────────────────────────────
// Admin-configurable clearance window + recovery period. This only computes
// and displays a figure for Finance/HR to act on manually — it never touches
// payroll or auto-deducts anything.
const RECOVERY_FEATURE_KEY = "advance_recovery_settings";

advancesRouter.get("/recovery-settings", requireAuth, requireFeatureAccess(RECOVERY_FEATURE_KEY, ["ADMIN", "FINANCE"]), async (_req: AuthedRequest, res, next) => {
  try {
    const row = (await query<any>(`SELECT clearance_duration_days, recovery_months, updated_at FROM advance_recovery_settings LIMIT 1`))[0];
    return res.json(row);
  } catch (err) {
    return next(err);
  }
});

const RecoverySettingsSchema = z.object({
  clearance_duration_days: z.coerce.number().int().min(1),
  recovery_months: z.coerce.number().int().min(1)
});

advancesRouter.put("/recovery-settings", requireAuth, requireFeatureAccess(RECOVERY_FEATURE_KEY, ["ADMIN", "FINANCE"]), async (req: AuthedRequest, res, next) => {
  try {
    const parsed = RecoverySettingsSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid settings payload", parsed.error.flatten());
    await query(
      `UPDATE advance_recovery_settings SET clearance_duration_days=$1, recovery_months=$2, updated_by_id=$3, updated_at=now()`,
      [parsed.data.clearance_duration_days, parsed.data.recovery_months, req.user!.userId]
    );
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

// Finance/HR/Admin confirms a paid, overdue advance will never be cleared —
// calculates (and stores) the monthly deduction figure it would be recovered
// over. Requires the advance to actually be overdue, and only once.
advancesRouter.post("/:id/confirm-not-cleared", requireAuth, requireFeatureAccess(RECOVERY_FEATURE_KEY, ["ADMIN", "FINANCE"]), async (req: AuthedRequest, res, next) => {
  try {
    const adv = (await query<any>(
      `SELECT ar.*, ${OVERDUE_SELECT}
         FROM advance_requests ar
         CROSS JOIN advance_recovery_settings ars
        WHERE ar.id=$1`,
      [req.params.id]
    ))[0];
    if (!adv) throw notFound();
    if (adv.not_cleared_confirmed_at) throw badRequest("Already confirmed as not cleared");
    if (!adv.is_overdue) throw badRequest("This advance is not overdue for clearance yet");

    const settings = (await query<{ recovery_months: number }>(`SELECT recovery_months FROM advance_recovery_settings LIMIT 1`))[0];
    const months = settings.recovery_months;
    const amount = Number((Number(adv.approved_total || adv.requested_total || 0) / months).toFixed(2));

    await query(
      `UPDATE advance_requests SET not_cleared_confirmed_at=now(), not_cleared_confirmed_by_id=$2,
         recovery_deduction_amount=$3, recovery_months_at_confirmation=$4
       WHERE id=$1`,
      [req.params.id, req.user!.userId, amount, months]
    );
    return res.json({ ok: true, recovery_deduction_amount: amount, recovery_months: months });
  } catch (err) {
    return next(err);
  }
});

// ── Finance Reconciliation Report ───────────────────────────────────────────
advancesRouter.get("/reconciliation-report", requireAuth, requireFeatureAccess("report_reconciliation", ["ADMIN", "FINANCE"]), async (req: AuthedRequest, res, next) => {
  try {
    const now = new Date();
    const defaultFrom = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
    const defaultTo = now.toISOString().slice(0, 10);
    const from = typeof req.query.from === "string" && req.query.from ? req.query.from : defaultFrom;
    const to = typeof req.query.to === "string" && req.query.to ? req.query.to : defaultTo;
    if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
      throw badRequest("from/to must be valid dates (YYYY-MM-DD)");
    }

    // Each user gets one row per currency they actually transacted in
    // (rather than blending e.g. LSL and USD amounts into a single number
    // under one arbitrary currency label) — advances and claims are
    // aggregated separately by (user, currency) and then combined with a
    // FULL OUTER JOIN so a currency present in only one side isn't dropped.
    const rows = await query<any>(
      `WITH adv AS (
         SELECT ar.requester_id AS user_id,
                COALESCE(tt.currency, 'LSL') AS currency,
                SUM(CASE WHEN status = 'PAID' AND paid_at < $1 THEN approved_total ELSE 0 END) AS paid_before,
                SUM(CASE WHEN status = 'PAID' AND paid_at >= $1 AND paid_at <= $2 THEN approved_total ELSE 0 END) AS paid_in_period,
                SUM(CASE WHEN ar.created_at >= $1 AND ar.created_at <= $2 THEN requested_total ELSE 0 END) AS requested_in_period
           FROM advance_requests ar
           LEFT JOIN travel_types tt ON tt.code = ar.type
          GROUP BY ar.requester_id, COALESCE(tt.currency, 'LSL')
       ),
       clm AS (
         SELECT claimant_id AS user_id,
                COALESCE(currency, 'LSL') AS currency,
                SUM(CASE WHEN status = 'SETTLED' AND settled_at < $1 THEN claim_total ELSE 0 END) AS settled_before,
                SUM(CASE WHEN status = 'SETTLED' AND settled_at >= $1 AND settled_at <= $2 THEN claim_total ELSE 0 END) AS settled_in_period
           FROM clearance_claims
          GROUP BY claimant_id, COALESCE(currency, 'LSL')
       ),
       combined AS (
         SELECT COALESCE(adv.user_id, clm.user_id) AS user_id,
                COALESCE(adv.currency, clm.currency) AS currency,
                adv.paid_before, adv.paid_in_period, adv.requested_in_period,
                clm.settled_before, clm.settled_in_period
           FROM adv
           FULL OUTER JOIN clm ON clm.user_id = adv.user_id AND clm.currency = adv.currency
       )
       SELECT u.id AS requester_id, u.full_name AS requester_name, u.department,
              (SELECT s.name FROM sections s WHERE s.id = coalesce(u.section_id, (SELECT t.section_id FROM teams t WHERE t.id = u.team_id))) AS department_name,
              c.currency,
              COALESCE(c.paid_before, 0) - COALESCE(c.settled_before, 0) AS opening_balance,
              COALESCE(c.requested_in_period, 0) AS total_requested,
              COALESCE(c.paid_in_period, 0) AS total_paid,
              COALESCE(c.settled_in_period, 0) AS total_settled,
              (COALESCE(c.paid_before, 0) - COALESCE(c.settled_before, 0))
                + COALESCE(c.paid_in_period, 0) - COALESCE(c.settled_in_period, 0) AS closing_balance
         FROM combined c
         JOIN users u ON u.id = c.user_id
        WHERE COALESCE(c.paid_before, 0) <> 0 OR COALESCE(c.settled_before, 0) <> 0
           OR COALESCE(c.requested_in_period, 0) <> 0 OR COALESCE(c.paid_in_period, 0) <> 0
           OR COALESCE(c.settled_in_period, 0) <> 0
        ORDER BY u.full_name, c.currency`,
      [from + "T00:00:00", to + "T23:59:59"]
    );

    return res.json({ from, to, rows });
  } catch (err) {
    return next(err);
  }
});

// A paid advance is "Overdue" (uncleared) once it's past the clearance window
// after the traveller returned, with no clearance submitted - see
// lib/clearanceDue.ts. Purely a derived display flag (not a stored status),
// so changing the setting immediately reflects on every advance rather than
// needing a backfill/migration.
const OVERDUE_SELECT = `
  (ar.not_cleared_confirmed_at IS NULL AND ${isUnclearedSql("ar")}) AS is_overdue`;

// ── Clearance Status Report (Human Resource / Financial Accounts) ─────────
// Every paid travel advance, classified into exactly one of:
//  - COMPLETE:      the linked clearance claim reached SETTLED or CLOSED
//  - NOT_CLEARED:   no non-rejected claim exists and the advance is overdue
//                    (past the admin-configured clearance window) or has
//                    already been manually confirmed as not-cleared
//  - NOT_COMPLETE:  everything else - a claim is still in progress, or one
//                    hasn't been submitted yet but the window hasn't lapsed
// Mirrors the same "overdue" definition already used for the recovery
// workflow (OVERDUE_SELECT) so the two stay consistent.
export const CLEARANCE_STATUS_REPORT_DEFAULT_ROLES = [
  "ADMIN", "Department: Finance", "Section: Treasury & Financial Accounting", "Team: Treasury & Financial Accounting",
  "Department: Human Resource", "Department: Human Resources", "Section: Human Resources Operations"
];
const CLAIM_DONE = ["SETTLED", "CLOSED", "COMPLETED"];
const CLAIM_NOT_SUBMITTED = ["DRAFT", "REJECTED", "CANCELLED"];
async function loadClearanceStatusReport(requesterId?: string) {
  const rows = await query<any>(
    `WITH latest_claim AS (
       SELECT DISTINCT ON (linked_advance_id)
              linked_advance_id, id, status, claim_total, balance_amount, duty_station, submitted_at, closed_at, settled_at
         FROM clearance_claims
        WHERE linked_advance_id IS NOT NULL
        ORDER BY linked_advance_id, created_at DESC
     )
     SELECT ar.id AS advance_id, ar.type, ar.approved_total, ar.requested_total, ar.paid_at,
            COALESCE(tt.name, ar.type) AS type_name, ar.purpose, ar.project_number, ar.payment_method::text AS payment_method,
            ar.paid_reference, ar.submitted_at AS advance_submitted_at,
            ar.approved_at AS vr_date, -- VR Date: when the advance was approved (as on Deductions/Refundable)
            to_char(${clearanceDueSql("ar")}, 'YYYY-MM-DD') AS clearance_due_at,
            (${TODAY_SQL} - ${clearanceDueSql("ar")})::int AS days_past_due,
            ar.recovery_deduction_amount, ar.recovery_months_at_confirmation,
            COALESCE(tt.currency, 'LSL') AS currency,
            u.id AS requester_id, u.full_name AS requester_name, u.employee_no, u.email AS requester_email, u.department,
            -- u.department is the Division; department_name the Department (section).
            (SELECT s.name FROM sections s WHERE s.id = coalesce(u.section_id, (SELECT t.section_id FROM teams t WHERE t.id = u.team_id))) AS department_name,
            lc.id AS claim_id, lc.status AS claim_status, lc.claim_total, lc.balance_amount, lc.duty_station,
            lc.submitted_at, lc.closed_at, lc.settled_at,
            ${OVERDUE_SELECT},
            ar.not_cleared_confirmed_at
       FROM advance_requests ar
       JOIN users u ON u.id = ar.requester_id
       JOIN travel_types tt ON tt.code = ar.type
       CROSS JOIN advance_recovery_settings ars
       LEFT JOIN latest_claim lc ON lc.linked_advance_id = ar.id
      WHERE ar.status = 'PAID'${requesterId ? " AND ar.requester_id = $1" : ""}
      ORDER BY ar.paid_at DESC`,
    requesterId ? [requesterId] : []
  );
  // Where and when each trip went (destination, departure, return).
  const trips = await tripDetailsForAdvances(rows.map((r: any) => r.advance_id));
  const num = (v: unknown) => (v == null ? null : Number(v));

  return rows.map((r) => {
    let status: "COMPLETE" | "NOT_COMPLETE" | "NOT_CLEARED";
    // COMPLETED is "Fully Cleared" - most finished clearances end there, not
    // in SETTLED/CLOSED (on PROD, 365 of 366 did; they all showed Not Complete).
    const claimDone = r.claim_status && CLAIM_DONE.includes(r.claim_status);
    // A draft or a rejected/cancelled clearance isn't in progress: nothing
    // has been submitted.
    const claimInProgress = r.claim_status && !CLAIM_DONE.includes(r.claim_status) && !CLAIM_NOT_SUBMITTED.includes(r.claim_status);
    if (claimDone) status = "COMPLETE";
    else if (claimInProgress) status = "NOT_COMPLETE";
    else if (r.is_overdue || r.not_cleared_confirmed_at) status = "NOT_CLEARED";
    else status = "NOT_COMPLETE";

    const trip = trips.get(r.advance_id);
    return {
      advance_id: r.advance_id,
      type: r.type,
      type_name: r.type_name,
      purpose: r.purpose,
      project_number: r.project_number,
      payment_method: r.payment_method,
      paid_reference: r.paid_reference,
      requester_id: r.requester_id,
      requester_name: r.requester_name,
      employee_no: r.employee_no,
      requester_email: r.requester_email,
      department: r.department,
      department_name: r.department_name,
      origin: trip?.origin ?? null,
      destination: trip?.destination ?? null,
      departure_date: trip?.departure_date ?? null,
      return_date: trip?.return_date ?? null,
      requested_total: num(r.requested_total),
      approved_total: Number(r.approved_total ?? r.requested_total ?? 0),
      currency: r.currency,
      advance_submitted_at: r.advance_submitted_at,
      vr_date: r.vr_date,
      paid_at: r.paid_at,
      clearance_due_at: r.clearance_due_at,
      // Whole days past the clearance deadline, for advances that are Not Cleared.
      days_overdue: status === "NOT_CLEARED" && Number(r.days_past_due) > 0 ? Number(r.days_past_due) : null,
      claim_id: r.claim_id,
      claim_status: r.claim_status,
      claim_total: num(r.claim_total),
      claim_balance: num(r.balance_amount),
      duty_station: r.duty_station,
      submitted_at: r.submitted_at,
      closed_at: r.closed_at,
      settled_at: r.settled_at,
      not_cleared_confirmed_at: r.not_cleared_confirmed_at,
      recovery_deduction_amount: num(r.recovery_deduction_amount),
      recovery_months: r.recovery_months_at_confirmation ?? null,
      status
    };
  });
}

advancesRouter.get("/clearance-status-report", requireAuth, requireFeatureAccess("clearance_status_report", CLEARANCE_STATUS_REPORT_DEFAULT_ROLES), async (req: AuthedRequest, res, next) => {
  try {
    const items = await loadClearanceStatusReport();
    return res.json({ items });
  } catch (err) {
    return next(err);
  }
});

// Personal version of the same report - every employee can see their own
// paid-advance-to-clearance status without the Finance/HR feature access
// the company-wide report above requires; scoped to the caller's own
// requester_id so no gate beyond being logged in is needed.
advancesRouter.get("/my-clearance-status-report", async (req: AuthedRequest, res, next) => {
  try {
    const items = await loadClearanceStatusReport(req.user!.userId);
    return res.json({ items });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.get("/", async (req: AuthedRequest, res, next) => {
  try {
    const mine = req.query.mine === "true";
    if (mine) {
      const rows = await query(
        `SELECT ar.*, u.full_name AS requester_name, u.department AS department, ep.full_name AS external_beneficiary_name, ${OVERDUE_SELECT}
           FROM advance_requests ar
           JOIN users u ON u.id = ar.requester_id
           LEFT JOIN external_payees ep ON ep.id = ar.external_beneficiary_id
           CROSS JOIN advance_recovery_settings ars
          WHERE ar.requester_id=$1 OR ar.created_by_id=$1
          ORDER BY ar.created_at DESC`,
        [req.user!.userId]
      );
      return res.json(rows);
    }

    const allowed = (await hasFeatureAccess(req.user!.userId, req.user!.role, "report_advances", ["ADMIN"]))
      || (await seesAllAdvances(req.user!.userId, req.user!.role));
    if (!allowed) throw forbidden("Not authorized to list all advances");
    const rows = await query(
      `SELECT ar.*, u.full_name AS requester_name, u.department AS department,
              (SELECT s.name FROM sections s WHERE s.id = coalesce(u.section_id, (SELECT t.section_id FROM teams t WHERE t.id = u.team_id))) AS department_name,
              ep.full_name AS external_beneficiary_name, ${OVERDUE_SELECT}
         FROM advance_requests ar
         JOIN users u ON u.id = ar.requester_id
         LEFT JOIN external_payees ep ON ep.id = ar.external_beneficiary_id
         CROSS JOIN advance_recovery_settings ars
        ORDER BY ar.created_at DESC`
    );
    // The Advances report shows where and when each trip went.
    const trips = await tripDetailsForAdvances(rows.map((r: any) => r.id));
    return res.json(rows.map((r: any) => ({ ...r, ...waitingWith(r), ...(trips.get(r.id) ?? { origin: null, destination: null, departure_date: null, return_date: null }) })));
  } catch (err) {
    return next(err);
  }
});

// Lightweight, always-200 check the frontend uses to decide whether to show
// the Payments nav item at all - mirrors Deductions' /access endpoint.
advancesRouter.get("/payments/access", async (req: AuthedRequest, res, next) => {
  try {
    // Admin-configured group grant (e.g. for HR view-only access) OR anyone
    // with real Finance authority (is_compensation_finance), regardless of
    // which company's naming their finance unit uses.
    const allowed = (await hasFeatureAccess(req.user!.userId, req.user!.role, "payments", ["ADMIN", "Department: Finance"]))
      || (await isCompensationFinanceUser(req));
    return res.json({ allowed });
  } catch (err) {
    return next(err);
  }
});

// Must be registered before GET /:id, otherwise Express matches "/payments" as id="payments".
advancesRouter.get("/payments", async (req: AuthedRequest, res, next) => {
  try {
    const role = req.user!.role;
    const isCentralFinance = await isCompensationFinanceUser(req);
    const allowed = (await hasFeatureAccess(req.user!.userId, role, "payments", ["ADMIN", "Department: Finance"]))
      || isCentralFinance;
    if (!allowed) throw forbidden();
    // Non-admin viewers only work their own company's queue - see
    // getViewerDivisionScope for the MNO/HigherLife pairing.
    const allowedDivisions = await getViewerDivisionScope(req.user!.userId, role === "ADMIN");

    const statusParam = String(req.query.status || "all") as "pending" | "paid" | "all";
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    // Payments' own detail drawer reads straight off this row (no separate
    // per-request fetch), so the trip/beneficiary fields it shows have to be
    // selected here explicitly - a payment officer previously had no way to
    // see where/when someone travelled, or who an "Apply for Other" request
    // was actually for, before releasing payment.
    const rows = await query<any>(
      `SELECT ar.id, ar.status, ar.type, ar.requested_total, ar.approved_total, ar.purpose,
              ar.workflow_step_order, ar.approval_chain, ar.paid_at, ar.paid_reference,
              ar.created_at, ar.sequence_no, COALESCE(tt.currency, 'LSL') AS currency,
              u.full_name AS requester_name, u.employee_no AS requester_employee_no, u.department,
              dv.name AS division,
              ar.travel_origin_iata, ar.travel_destination_iata, ar.travel_return_date,
              ar.external_beneficiary_id, ar.external_start_date, ar.external_end_date,
              ep.full_name AS external_beneficiary_name, ep.organisation AS external_beneficiary_organisation,
              (SELECT MIN(al.line_date) FROM advance_lines al WHERE al.advance_request_id = ar.id) AS trip_departure_date,
              (SELECT string_agg(DISTINCT al.location, ', ') FROM advance_lines al WHERE al.advance_request_id = ar.id) AS trip_destination
         FROM advance_requests ar
         JOIN users u ON u.id = ar.requester_id
         LEFT JOIN travel_types tt ON tt.code = ar.type
         LEFT JOIN divisions dv ON dv.id = u.division_id
         LEFT JOIN external_payees ep ON ep.id = ar.external_beneficiary_id
        WHERE ar.status NOT IN ('DRAFT','REJECTED','CANCELLED')
          -- Salary advances included: since Nov 2026 they go through Finance
          -- like travel (workflow Capture step -> Capture Inbox -> Payments),
          -- no longer paid from Salaries.
        ORDER BY ar.created_at DESC`
    );

    const classified: any[] = [];
    for (const a of rows) {
      const scopeCompany = scopeCompanyFor(a.division, a.type);
      if (allowedDivisions && !(scopeCompany && allowedDivisions.includes(scopeCompany))) continue;
      let paymentStatus: "PENDING" | "PAID" | null = null;
      if (a.status === "PAID") {
        paymentStatus = "PAID";
      } else {
        const chain = (a.approval_chain as ChainStep[] | null) || [];
        if (chain.length) {
          const group = getPendingGroup(chain, a.workflow_step_order ?? 0);
          const hasPendingMarkPaid = group.steps.some((s) => !s.approved && s.action_type === "MARK_PAID");
          const hasMarkPaidStep = chain.some((s) => s.action_type === "MARK_PAID");
          if (hasPendingMarkPaid || (!hasMarkPaidStep && ["HR_OFFICER", "APPROVED"].includes(a.status))) {
            paymentStatus = "PENDING";
          }
        } else if (["HR_OFFICER", "APPROVED"].includes(a.status)) {
          paymentStatus = "PENDING";
        }
      }
      if (!paymentStatus) continue;

      let approvedByName: string | null = null;
      const chain = (a.approval_chain as ChainStep[] | null) || [];
      for (let i = chain.length - 1; i >= 0; i--) {
        if (chain[i]?.approved) { approvedByName = chain[i].position_name || null; break; }
      }

      classified.push({
        doc_type: "ADVANCE",
        id: a.id,
        status: a.status,
        payment_status: paymentStatus,
        type: a.type,
        currency: a.currency,
        requested_total: Number(a.requested_total),
        approved_total: Number(a.approved_total),
        purpose: a.purpose,
        requester_name: a.requester_name,
        department: a.department,
        division: a.division ?? null,
        created_at: a.created_at,
        paid_at: a.paid_at,
        paid_reference: a.paid_reference,
        approved_by_name: approvedByName,
        pdf_filename: buildAdvancePdfFilename(a.requester_name, a.requester_employee_no, a.sequence_no)
      });
    }

    // ADVANCE endpoint returns only advance documents.
    // Accommodation bookings are accessed via their own separate endpoint (/accommodation/payments).
    classified.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    const filtered = statusParam === "all" ? classified : classified.filter((r) => r.payment_status === statusParam.toUpperCase());
    const total = filtered.length;
    const items = filtered.slice(offset, offset + limit);
    return res.json({ items, total, limit, offset });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.get("/:id", async (req: AuthedRequest, res, next) => {
  try {
    const adv = (
      await query<any>(
        `SELECT ar.*,
                u.full_name AS requester_name,
                u.employee_no AS requester_employee_no,
                u.department AS department,
                creator.full_name AS created_by_name,
                et.name AS traveller_type,
                tt.id AS travel_type_id,
                tt.name AS travel_type_name,
                tt.location_mode AS travel_location_mode,
                tt.rate_kind AS travel_rate_kind,
                tt.currency AS travel_currency,
                tt.rate_general_staff AS travel_rate_general_staff,
                tt.rate_exco AS travel_rate_exco,
                tt.rate_ceo AS travel_rate_ceo,
                (tt.id IS NOT NULL AND tt.active = true) AS is_travel_type,
                ep.full_name AS external_beneficiary_name,
                ep.category AS external_beneficiary_category,
                ep.organisation AS external_beneficiary_organisation,
                ${OVERDUE_SELECT}
         FROM advance_requests ar
         JOIN users u ON u.id = ar.requester_id
         JOIN users creator ON creator.id = ar.created_by_id
         LEFT JOIN travel_types tt ON tt.code = ar.type
         LEFT JOIN employment_types et ON et.code = u.employment_type
         LEFT JOIN external_payees ep ON ep.id = ar.external_beneficiary_id
         CROSS JOIN advance_recovery_settings ars
         WHERE ar.id=$1`,
        [req.params.id]
      )
    )[0];
    if (!adv) throw notFound();
    // Finance dept users need to view APPROVED advances to mark them paid.
    // MANAGER/HOD/EXCO users who are actually in this request's approval
    // chain or the requester's management chain are covered by
    // canViewAdvance below — a bare role match here would let any
    // manager/HOD/EXCO view every advance company-wide, so it isn't used.
    const canViewDueToRole = (await isCompensationFinanceSection(req.user!.sectionId, req.user!.userId)) && adv.status === "APPROVED";
    if (!canViewDueToRole) {
      const managerChainIds = await getManagerChainIds(adv.requester_id);
      const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, "ADVANCE_REQUEST");
      if (!(await canViewAdvance({ role: req.user!.role, requesterId: adv.requester_id, createdById: adv.created_by_id, userId: req.user!.userId, approvalChain: (adv as any).approval_chain, workflowStepOrder: (adv as any).workflow_step_order, managerChainIds, delegatedManagerIds }))) {
        throw forbidden();
      }
    }

    const lines = await query<any>(`SELECT * FROM advance_lines WHERE advance_request_id=$1 ORDER BY line_date`, [req.params.id]);
    const accommodation_requests = await query<any>(
      `SELECT acc.*, creator.full_name AS created_by_name
         FROM accommodation_requests acc
         JOIN users creator ON creator.id = acc.created_by_id
        WHERE acc.advance_request_id=$1
        ORDER BY acc.created_at DESC`,
      [req.params.id]
    );
    await ensureAdvanceAttachmentsTable();
    const attachments = await query<any>(
      `SELECT id, original_name, content_type, size_bytes, created_at
         FROM advance_attachments WHERE advance_request_id=$1 ORDER BY created_at`,
      [req.params.id]
    );
    return res.json({ ...adv, lines, accommodation_requests, attachments });
  } catch (err) {
    return next(err);
  }
});

// Supporting documents can be attached any time before the request reaches
// a terminal state - same editability window PUT /:id already allows,
// rather than the DRAFT-only window claims' receipts use, since an advance
// has no separate draft stage of its own (it's live/routing from the
// moment it's created).
const ADVANCE_TERMINAL_STATUSES = ["APPROVED", "PAID", "REJECTED", "CANCELLED"];

advancesRouter.post("/:id/attachments", uploadAdvanceAttachment.single("file"), async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.created_by_id !== req.user!.userId && adv.requester_id !== req.user!.userId) throw forbidden("Only the requester can attach documents");
    if (ADVANCE_TERMINAL_STATUSES.includes(adv.status)) throw badRequest("Cannot attach documents once the request has reached a final status");
    if (!req.file) throw badRequest("Missing file");

    await ensureAdvanceAttachmentsTable();
    const rows = await query<any>(
      `INSERT INTO advance_attachments (advance_request_id, file_path, original_name, content_type, size_bytes, uploaded_by_id)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING id, original_name, content_type, size_bytes, created_at`,
      [req.params.id, req.file.path, req.file.originalname, req.file.mimetype, req.file.size, req.user!.userId]
    );
    return res.status(201).json({ ok: true, attachment: rows[0] });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.get("/:id/attachments/:attachmentId/file", async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    const managerChainIds = await getManagerChainIds(adv.requester_id);
    const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, "ADVANCE_REQUEST");
    if (!(await canViewAdvance({ role: req.user!.role, requesterId: adv.requester_id, createdById: adv.created_by_id, userId: req.user!.userId, approvalChain: adv.approval_chain, workflowStepOrder: adv.workflow_step_order, managerChainIds, delegatedManagerIds }))) {
      throw forbidden();
    }

    await ensureAdvanceAttachmentsTable();
    const attachment = (await query<any>(
      `SELECT * FROM advance_attachments WHERE id=$1 AND advance_request_id=$2`,
      [req.params.attachmentId, req.params.id]
    ))[0];
    if (!attachment) throw notFound();
    const localPath = await ensureLocalFile(attachment.file_path);
    if (!localPath) throw notFound("This attachment's file is missing");

    const disposition = req.query.download === "1" ? "attachment" : "inline";
    res.setHeader("Content-Type", attachment.content_type || "application/octet-stream");
    res.setHeader("Content-Disposition", `${disposition}; filename="${encodeURIComponent(attachment.original_name)}"`);
    return res.sendFile(path.resolve(localPath));
  } catch (err) {
    return next(err);
  }
});

advancesRouter.delete("/:id/attachments/:attachmentId", async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.created_by_id !== req.user!.userId && adv.requester_id !== req.user!.userId) throw forbidden("Only the requester can remove a document");
    if (ADVANCE_TERMINAL_STATUSES.includes(adv.status)) throw badRequest("Cannot remove documents once the request has reached a final status");

    await ensureAdvanceAttachmentsTable();
    const rows = await query<{ file_path: string }>(
      `DELETE FROM advance_attachments WHERE id=$1 AND advance_request_id=$2 RETURNING file_path`,
      [req.params.attachmentId, req.params.id]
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

advancesRouter.get("/:id/history", async (req: AuthedRequest, res, next) => {
  try {
    const adv = (
      await query<{ id: string; requester_id: string; created_by_id: string }>(
        `SELECT id, requester_id, created_by_id FROM advance_requests WHERE id=$1`,
        [req.params.id]
      )
    )[0];
    if (!adv) throw notFound();
    if (req.user!.role !== "ADMIN" && adv.requester_id !== req.user!.userId && adv.created_by_id !== req.user!.userId) throw forbidden();

    const rows = await query<any>(
      `SELECT al.id, al.action, al.before_json, al.after_json, al.created_at, u.full_name AS actor_name, u.role AS actor_role
       FROM audit_log al
       LEFT JOIN users u ON u.id = al.actor_id
       WHERE al.entity_type='advance_requests' AND al.entity_id=$1
       ORDER BY al.created_at ASC`,
      [req.params.id]
    );
    return res.json(rows);
  } catch (err) {
    return next(err);
  }
});

advancesRouter.get("/:id/pdf", async (req: AuthedRequest, res, next) => {
  try {
    const adv = (
      await query<any>(
        `SELECT ar.*,
                u.full_name AS requester_name,
                u.employee_no AS requester_employee_no,
                u.department AS department,
                creator.full_name AS created_by_name,
                tt.currency AS currency
         FROM advance_requests ar
         JOIN users u ON u.id = ar.requester_id
         JOIN users creator ON creator.id = ar.created_by_id
         LEFT JOIN travel_types tt ON tt.code = ar.type
         WHERE ar.id=$1`,
        [req.params.id]
      )
    )[0];
    if (!adv) throw notFound();
    const pdfFilename = buildAdvancePdfFilename(adv.requester_name, adv.requester_employee_no, adv.sequence_no);
    const managerChainIds = await getManagerChainIds(adv.requester_id);
    const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, "ADVANCE_REQUEST");
    const isOwner = adv.requester_id === req.user!.userId || adv.created_by_id === req.user!.userId;
    if (!(await canViewAdvance({ role: req.user!.role, requesterId: adv.requester_id, createdById: adv.created_by_id, userId: req.user!.userId, approvalChain: adv.approval_chain, workflowStepOrder: adv.workflow_step_order, managerChainIds, delegatedManagerIds }))) {
      throw forbidden();
    }
    if (!(await canAccessPdf({ requestType: "ADVANCE_REQUEST", userId: req.user!.userId, role: req.user!.role, isOwner, action: "view" }))) {
      throw forbidden();
    }

    const template = (await query<any>(`SELECT * FROM pdf_templates WHERE request_type = 'ADVANCE_REQUEST' AND status = 'ACTIVE' LIMIT 1`))[0];
    if (template) {
      const data = await resolveAdvancePdfData(req.params.id);
      const catalog = await getFieldCatalogFor("ADVANCE_REQUEST");
      const letterhead = (await query<PdfLetterhead>(`SELECT logo_path, logo_data, company_name, address_lines, contact_line, footer_confidentiality_text FROM pdf_letterhead_settings LIMIT 1`))[0] || {
        logo_path: null, logo_data: null, company_name: null, address_lines: [], contact_line: null, footer_confidentiality_text: null
      };
      const doc = renderPdfTemplate(template, letterhead, data, catalog);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${pdfFilename}"`);
      doc.pipe(res);
      doc.end();
      return;
    }

    const lines = await query<any>(`SELECT line_date, location FROM advance_lines WHERE advance_request_id=$1 ORDER BY line_date`, [req.params.id]);
    const doc = buildAdvanceRequestPdf(adv, lines);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="advance-${req.params.id}.pdf"`);
    doc.pipe(res);
    doc.end();
  } catch (err) {
    return next(err);
  }
});

advancesRouter.post("/", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = CreateAdvanceSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());

    // Backdating grace window is an admin-configurable Travel Setup value,
    // not a fixed constant - see earliestAllowedTripDate above. Only checked
    // at creation (not on PUT /:id), same reasoning as the other date checks
    // this replaced: an in-flight request can legitimately sit through
    // approval long enough for its own start date to lapse past the grace
    // window, and an unrelated later edit shouldn't be blocked by that.
    const graceDays = await getNumericSystemSetting(SYSTEM_SETTING_KEYS.advanceBackdatingGraceDays, DEFAULT_ADVANCE_BACKDATING_GRACE_DAYS);
    const earliestTripDate = earliestAllowedTripDate(graceDays);
    if (parsed.data.external_beneficiary_id && parsed.data.external_start_date && parsed.data.external_start_date < earliestTripDate) {
      throw badRequest(`Start date cannot be more than ${graceDays} days in the past`);
    }
    if (parsed.data.travel_return_date && parsed.data.travel_return_date < earliestTripDate) {
      throw badRequest(`Return date cannot be more than ${graceDays} days in the past`);
    }

    const type = await assertAdvanceTypeAllowed(parsed.data.type);
    await assertDestinationMatchesType(type, parsed.data.travel_destination_iata);
    await assertPaybackMonthsAllowed(type, parsed.data.payback_months);
    await assertSalaryMonthWindowAllowed(type, parsed.data.salary_month);

    // The cap check (assertSingleOutstandingTravelAdvance, inside
    // resolveAdvanceRequester) and this INSERT run in one transaction,
    // serialized per-requester via an advisory lock keyed on their id — two
    // concurrent requests from the same requester near the cap previously
    // could both read a count under the limit and both insert.
    const targetUserId = String(parsed.data.beneficiary_user_id || "").trim() || req.user!.userId;
    const id = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [targetUserId]);
      const { requester } = await resolveAdvanceRequester(req.user!.userId, parsed.data.beneficiary_user_id, type, client);

      // Salary Advance recovers from the requester's own future salary -
      // only makes sense for someone with an ongoing salary, i.e. a
      // permanent employee (interns/temps/contractors are excluded).
      if (type === "SALARY" && !isPermanentEmployee(requester)) {
        throw forbidden("Only permanent employees can request a Salary Advance");
      }

      if (parsed.data.external_beneficiary_id) {
        // "Apply for Other" (an advance for an external, non-Econet
        // beneficiary) - restricted to permanent employees, same
        // authorization axis as creating an advance on behalf of another
        // (internal) employee. Schema validation already rejects this
        // alongside beneficiary_user_id, so `requester` here is always the
        // actor themselves.
        if (!isPermanentEmployee(requester)) {
          throw forbidden("Only permanent employees can apply for an advance on behalf of someone outside Econet");
        }
        // Admin opts specific travel types in (e.g. Local, CAM) via Travel
        // Setup's "Allow Apply for Other" checkbox - SALARY/LOAN (not a
        // travel_types row) and any type not flagged are rejected.
        const eligibleType = await getTravelTypeByCode(type);
        if (!eligibleType?.allow_external_beneficiary) {
          throw badRequest("This advance type is not enabled for \"Apply for Other\" - ask an admin to enable it in Travel Setup");
        }
        const payeeRows = await client.query<{ id: string }>(
          `SELECT id FROM external_payees WHERE id=$1 AND active=true`,
          [parsed.data.external_beneficiary_id]
        );
        if (!payeeRows.rows[0]) throw badRequest("Select an active external payee");
      }

      return createAdvance(
        {
          requesterId: requester.id,
          createdById: req.user!.userId,
          ...parsed.data,
          type,
          payment_account: toPaymentAccount(parsed.data),
          override_chain: parsed.data.override_chain ?? null
        },
        client
      );
    });

    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: id,
      action: "ADVANCE_CREATE",
      after: { status: "DRAFT", requested_total: parsed.data.requested_total }
    });

    return res.status(201).json({ id });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.put("/:id", async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.created_by_id !== req.user!.userId) throw forbidden("Only the creator can edit");
    // Editable at any stage up until it's actually been approved - only the
    // fields are updated in place here, the approval chain/status/current
    // step are untouched, so an in-flight request keeps its progress.
    if (["APPROVED", "PAID", "REJECTED", "CANCELLED"].includes(adv.status)) throw badRequest("Cannot edit after approval");

    const parsed = UpdateAdvanceSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());

    const updates: string[] = [];
    const params: unknown[] = [];

    const parsedData: Record<string, unknown> = { ...parsed.data };
    if (typeof parsedData.type === "string") {
      parsedData.type = await assertAdvanceTypeAllowed(parsedData.type);
      if (adv.requester_id !== adv.created_by_id && isReservedAdvanceType(parsedData.type as string)) {
        throw badRequest("Salary and loan advances can only be requested for yourself, never on behalf of someone else");
      }
      if (parsedData.type === "SALARY") {
        const requesterAccount = await getUserAccountState(adv.requester_id);
        if (!isPermanentEmployee(requesterAccount)) {
          throw forbidden("Only permanent employees can request a Salary Advance");
        }
      }
    }
    if (parsedData.travel_destination_iata !== undefined || parsedData.type !== undefined) {
      await assertDestinationMatchesType(
        (parsedData.type as string | undefined) ?? adv.type,
        (parsedData.travel_destination_iata as string | undefined) ??
          (await query<{ iata: string | null }>(`SELECT travel_destination_iata AS iata FROM advance_requests WHERE id = $1`, [adv.id]))[0]?.iata
      );
    }
    if (parsedData.payback_months !== undefined) {
      await assertPaybackMonthsAllowed((parsedData.type as string | undefined) ?? adv.type, parsedData.payback_months as number);
    }
    if (parsedData.salary_month !== undefined) {
      await assertSalaryMonthWindowAllowed((parsedData.type as string | undefined) ?? adv.type, parsedData.salary_month as string);
    }
    if (parsedData.payment_method) {
      parsedData.payment_account = toPaymentAccount(parsed.data as any);
    }
    if (parsedData.external_beneficiary_id) {
      const actor = await getUserAccountState(req.user!.userId);
      if (!isPermanentEmployee(actor)) {
        throw forbidden("Only permanent employees can apply for an advance on behalf of someone outside Econet");
      }
      const eligibleType = await getTravelTypeByCode((parsedData.type as string | undefined) ?? adv.type);
      if (!eligibleType?.allow_external_beneficiary) {
        throw badRequest("This advance type is not enabled for \"Apply for Other\" - ask an admin to enable it in Travel Setup");
      }
      const payeeRows = await query<{ id: string }>(
        `SELECT id FROM external_payees WHERE id=$1 AND active=true`,
        [parsedData.external_beneficiary_id]
      );
      if (!payeeRows[0]) throw badRequest("Select an active external payee");
    }
    delete parsedData.ecocash_number;
    delete parsedData.bank_name;
    delete parsedData.bank_account_number;
    delete parsedData.bank_branch;

    const allowedEntries = Object.entries(parsedData);
    for (const [key, value] of allowedEntries) {
      if (value === undefined) continue;
      params.push(value);
      updates.push(`${key}=$${params.length}`);
    }

    if (updates.length > 0) {
      params.push(req.params.id);
      await query(`UPDATE advance_requests SET ${updates.join(",")}, updated_at=now() WHERE id=$${params.length}`, params);
      await writeAdvanceAudit({
        actorId: req.user!.userId,
        advanceId: req.params.id,
        action: "ADVANCE_UPDATE",
        after: parsed.data
      });
    }

    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.put("/:id/lines", async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.created_by_id !== req.user!.userId) throw forbidden("Only the creator can edit lines");
    if (["APPROVED", "PAID", "REJECTED", "CANCELLED"].includes(adv.status)) throw badRequest("Cannot edit lines after approval");

    const parsed = LinesSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());

    const travelType = await getTravelTypeByCode(adv.type);
    if (!travelType?.active) throw badRequest("Travel lines can only be added for travel advances");
    for (const line of parsed.data.lines) {
      const problem = destinationProblem(adv.type, (line.travel_meta as any)?.country);
      if (problem) throw badRequest(problem);
    }
    const configuredMealValue = await getTravelRateForCode(adv.type, adv.requester_role);

    // Delete + per-line insert + total recompute all run in one transaction —
    // previously a mid-loop validation error (e.g. missing rate on a later
    // line) could leave the old lines already deleted and only some of the
    // replacement lines inserted, with requested_total never recomputed.
    const requestedTotal = await withTransaction(async (client) => {
      await client.query(`DELETE FROM advance_lines WHERE advance_request_id=$1`, [req.params.id]);

      let runningTotal = 0;
      for (const line of parsed.data.lines) {
        const hasMealCount = line.meals_count !== undefined;
        const mealsCount = hasMealCount ? Number(line.meals_count) : 0;
        if (hasMealCount && mealsCount > 0 && configuredMealValue <= 0) {
          throw badRequest("HR must set a rate for this travel type before requests can be submitted");
        }
        const mealValue = hasMealCount ? configuredMealValue : Number(line.meal_value || 0);
        // 1 meal/day = lunch only, 2 = lunch+dinner, 3 = breakfast+lunch+dinner.
        // Each applicable slot costs the full configured rate, so the sum still
        // equals mealsCount * configuredMealValue exactly as before. Only
        // applies to MEAL-rate-kind types (capped at 3/day by the frontend) —
        // for DAILY-rate-kind types, meals_count is actually a day count (can
        // exceed 3) multiplying a flat per-diem rate, not a meal tally, so keep
        // dumping the whole amount into "lunch" as before.
        const isMealBased = hasMealCount && travelType.rate_kind === "MEAL";
        const breakfastAmount = isMealBased
          ? (mealsCount >= 3 ? toMoney(configuredMealValue) : 0)
          : hasMealCount ? 0 : Number(line.breakfast || 0);
        const lunchAmount = isMealBased
          ? (mealsCount >= 1 ? toMoney(configuredMealValue) : 0)
          : hasMealCount ? toMoney(mealsCount * configuredMealValue) : Number(line.lunch || 0);
        const dinnerAmount = isMealBased
          ? (mealsCount >= 2 ? toMoney(configuredMealValue) : 0)
          : hasMealCount ? 0 : Number(line.dinner || 0);
        const total = toMoney(breakfastAmount + lunchAmount + dinnerAmount);
        await client.query(
          `INSERT INTO advance_lines (advance_request_id, line_date, location, travel_meta, meals_count, meal_value, breakfast, lunch, dinner, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            req.params.id,
            line.line_date,
            line.location ?? null,
            JSON.stringify(line.travel_meta || {}),
            mealsCount,
            mealValue,
            breakfastAmount,
            lunchAmount,
            dinnerAmount,
            total
          ]
        );
        // Sum the same capped per-line total that was just inserted, rather
        // than recomputing mealsCount * configuredMealValue uncapped — a
        // MEAL-kind line only ever bills up to 3 slots (breakfast/lunch/
        // dinner), so an uncapped recompute could leave requested_total
        // overstating the sum of the advance's own line items.
        runningTotal += total;
      }

      // Same as /submit's recompute - lines-only would silently drop any
      // extra cost the requester already added on the request itself.
      const totalWithExtra = runningTotal + Number(adv.extra_cost_amount || 0);
      await client.query(`UPDATE advance_requests SET requested_total=$2, updated_at=now() WHERE id=$1`, [req.params.id, totalWithExtra]);
      return totalWithExtra;
    });

    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: req.params.id,
      action: "ADVANCE_LINES_UPDATE",
      after: { requested_total: toMoney(requestedTotal), meal_value: configuredMealValue }
    });

    return res.json({ ok: true, requested_total: toMoney(requestedTotal), meal_value: configuredMealValue });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.post("/:id/submit", async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.created_by_id !== req.user!.userId) throw forbidden("Only the creator can submit");
    if (!String(adv.purpose || "").trim()) throw badRequest("purpose is required");
    // Drafts don't count towards the outstanding-advance limit, so it's
    // checked here, when a draft would become a live request.
    if (adv.status === "DRAFT" && !adv.external_beneficiary_id) {
      const owner = await getUserAccountState(adv.requester_id);
      await assertSingleOutstandingTravelAdvance(owner, adv.type, undefined, adv.id);
    }
    if (!String(adv.payment_account || "").trim()) throw badRequest("payment_account is required");
    let needsAccommodation = false;
    if (adv.external_beneficiary_id) {
      // "Apply for Other" never uses the day-by-day travel table, even for a
      // travel-type advance (e.g. Local Business Travel Allowance) - the
      // amount is entered manually and already stored in requested_total at
      // creation/update time (see the external_beneficiary_id branch in
      // POST / and PUT /:id). Requiring advance_lines here would demand a
      // table the requester was never shown and can never fill in.
      if (Number(adv.requested_total) <= 0) throw badRequest("requested_total must be > 0");
    } else if (await isTravelAdvanceType(adv.type)) {
      // DAILY-rate types (CMA/international per diem) let one row cover
      // several days via meals_count, so "how many travel days" is the sum
      // of each row's day count, not the row count - MEAL-rate types (local
      // travel) still store exactly one row per day, so row count is still
      // correct there.
      const row = (await query<{ count: string }>(
        adv.travel_rate_kind === "DAILY"
          ? `SELECT COALESCE(SUM(GREATEST(meals_count, 1)), 0)::text AS count FROM advance_lines WHERE advance_request_id=$1`
          : `SELECT count(*)::text AS count FROM advance_lines WHERE advance_request_id=$1`,
        [adv.id]
      ))[0];
      if (!row || Number(row.count) < 1) throw badRequest("At least one travel table entry is required");
      // More than one travel day implies an overnight stay requiring accommodation.
      needsAccommodation = Number(row.count) > 1;
      const lines = await query<{ breakfast: string; lunch: string; dinner: string; line_total: string }>(`SELECT breakfast, lunch, dinner, line_total FROM advance_lines WHERE advance_request_id=$1`, [adv.id]);
      const linesTotal = lines.reduce((sum, line) => {
        const storedTotal = Number(line.line_total || 0);
        return sum + (storedTotal > 0 ? storedTotal : Number(line.breakfast || 0) + Number(line.lunch || 0) + Number(line.dinner || 0));
      }, 0);
      // Recomputing purely from travel lines silently dropped any extra
      // cost the requester added (e.g. a driver's separate travel
      // allowance) - the frontend includes it in its own total, but this
      // recompute must too or the stored total falls back to lines-only.
      const total = linesTotal + Number(adv.extra_cost_amount || 0);
      await query(`UPDATE advance_requests SET requested_total=$2 WHERE id=$1`, [adv.id, total]);
      if (total <= 0) throw badRequest("Total must be > 0");
    } else {
      if (Number(adv.requested_total) <= 0) throw badRequest("requested_total must be > 0");
    }

    if (adv.status !== "DRAFT") {
      throw badRequest("Only draft advances can be submitted");
    }

    const requester = (await query<{ role: string; section_id: string | null; department: string | null; division: string | null; team: string | null }>(
      `SELECT u.role, u.section_id, u.department, d.name AS division, t.name AS team
         FROM users u LEFT JOIN divisions d ON d.id = u.division_id LEFT JOIN teams t ON t.id = u.team_id
        WHERE u.id=$1`,
      [adv.requester_id]
    ))[0];
    if (!requester) throw badRequest("Requester not found");

    // A requester-chosen countersigner/approver (override_chain) is only
    // honored for travel advances. Which validation applies depends on
    // whether a real workflow exists for this department/section: if one
    // does, only CEO/EXCO/MANAGER may override who fills its existing
    // Counter-Sign/Approve step (the long-standing behavior). If none does,
    // the "Custom Approval Chain" fallback lets *any* role build an ad-hoc
    // 4-step chain from scratch — otherwise nobody in an unconfigured
    // department could ever submit a travel advance at all. Named approvers
    // are re-validated server-side either way, never trusting the
    // frontend's pool filtering.
    const overrideChainInput = adv.override_chain?.length && (await isTravelAdvanceType(adv.type)) ? adv.override_chain : undefined;
    const overrideUsers = overrideChainInput
      ? await query<{ id: string; role: string; section_id: string | null; department: string | null }>(
          `SELECT id, role, section_id, department FROM users WHERE id = ANY($1)`,
          [overrideChainInput.map((o) => o.user_id)]
        )
      : [];

    // Probe first (no override applied yet) purely to learn whether a real
    // workflow exists for this department/section - selection never depends
    // on override_chain content, only on which validation branch to take.
    const probeResult = await resolveWorkflowChain({
      requestType: "ADVANCE_REQUEST",
      department: adv.requester_department || "",
      division: requester.division || "",
      section: adv.requester_section || "",
      team: requester.team || "",
      advanceSubType: adv.type,
      needsAccommodation,
      requesterRole: requester.role,
      requesterId: adv.requester_id
    });

    let workflowId: string | null;
    let chain: ChainStep[];

    if (probeResult) {
      // A real workflow exists - only CEO/EXCO/MANAGER may override its
      // Counter-Sign/Approve step, from a role-appropriate pool.
      let overrideChain: { label: string; user_id: string; user_name?: string }[] | undefined;
      // An employee's form only offers approver picking when it couldn't find
      // their workflow (it looks up less than this does - e.g. no reporting
      // line). The real workflow wins: use it instead of refusing the request,
      // which used to leave each retry behind as a draft (Oct 2026).
      if (overrideChainInput && !["CEO", "EXCO", "MANAGER"].includes(requester.role)) {
        logger.info("advance_override_ignored_workflow_found", { advance_id: adv.id, requester_id: adv.requester_id });
      } else if (overrideChainInput) {
        const isEligible = (u: { id: string; role: string; section_id: string | null; department: string | null } | undefined) => {
          if (!u) return false;
          if (u.id === adv.requester_id) return false;
          if (requester.role === "CEO" || requester.role === "EXCO") return u.role === "EXCO";
          if (requester.role === "MANAGER") {
            return (
              u.role === "EXCO" ||
              (!!requester.section_id && u.section_id === requester.section_id) ||
              (!!requester.department && u.department === requester.department)
            );
          }
          return false;
        };
        for (const o of overrideChainInput) {
          const u = overrideUsers.find((x) => x.id === o.user_id);
          if (!isEligible(u)) throw badRequest(`Selected approver for "${o.label}" is not eligible for this role`);
        }
        overrideChain = overrideChainInput;
      }
      const resolved = overrideChain
        ? await resolveWorkflowChain({
            requestType: "ADVANCE_REQUEST",
            department: adv.requester_department || "",
            division: requester.division || "",
            section: adv.requester_section || "",
            team: requester.team || "",
            advanceSubType: adv.type,
            needsAccommodation,
            overrideChain,
            requesterRole: requester.role,
            requesterId: adv.requester_id
          })
        : probeResult;
      workflowId = resolved!.workflowId;
      chain = resolved!.chain;
    } else {
      // No real workflow - build an ad-hoc chain from the requester's own
      // custom picks, ending in the same Treasury capture/mark-paid group
      // steps every real workflow uses. Named approvers must hold
      // Manager/HOD/EXCO standing in the requester's own section or
      // department (or be EXCO) - the same pool the picker itself offers.
      // Employees don't pick their own approvers (the form no longer offers
      // it) - without a workflow there's nothing to route through.
      if (!["CEO", "EXCO", "MANAGER"].includes(requester.role)) {
        throw badRequest(
          "No approval route is set up for your Division and Department yet, so this can't be submitted. " +
          "Ask HR or the FlowDesk admin to check your Division/Department and the advance workflow for it."
        );
      }
      if (!overrideChainInput || overrideChainInput.length !== 2) {
        throw badRequest(
          "No active approval workflow is configured for this request type and department. " +
          "Define a Counter Signer and Approver below to submit anyway."
        );
      }
      const isEligibleForAdHoc = (u: { id: string; role: string; section_id: string | null; department: string | null } | undefined) => {
        if (!u) return false;
        if (u.id === adv.requester_id) return false;
        if (!["MANAGER", "HOD", "EXCO"].includes(u.role)) return false;
        // An account with no department/section on record yet (freshly
        // invited by email via /auth/resolve-or-invite-approver, or simply
        // never onboarded) has nothing to org-chart-match against - trust
        // the self-declared role + the audit_log entry already written when
        // they were invited, same as an existing employee is trusted once
        // their real role/section is confirmed to match.
        if (!u.department && !u.section_id) return true;
        return (
          (!!requester.section_id && u.section_id === requester.section_id) ||
          (!!requester.department && u.department === requester.department)
        );
      };
      for (const o of overrideChainInput) {
        const u = overrideUsers.find((x) => x.id === o.user_id);
        if (!isEligibleForAdHoc(u)) throw badRequest(`Selected approver for "${o.label}" is not eligible for this role`);
      }
      const adHoc = await buildAdHocChain(overrideChainInput);
      workflowId = null;
      chain = adHoc;
    }

    if (!chain.length) {
      throw badRequest(
        "No active approval workflow is configured for this request type and department. " +
        "Please contact your administrator to set up an approval workflow in the Workflow Builder."
      );
    }
    const firstStatus = chainStepToStatus(chain, 0);

    await query(
      `UPDATE advance_requests SET
         status=$2, submitted_at=now(), updated_at=now(),
         workflow_id=$3, workflow_step_order=$4, approval_chain=$5
       WHERE id=$1`,
      [adv.id, firstStatus, workflowId, 0, JSON.stringify(chain)]
    );

    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: adv.id,
      action: "ADVANCE_SUBMIT",
      before: { status: adv.status },
      after: { status: firstStatus, workflow_id: workflowId, workflow_step: 0, step_name: chain[0]?.position_name }
    });
    const notificationContext = await getAdvanceNotificationContext(adv.id);
    if (notificationContext) {
      // A step can have more than one assigned person — notify every one of
      // them, not just the first, so whoever's free can act first.
      const firstStepApprovers = chain[0]?.approvers?.length
        ? chain[0].approvers.map((a) => ({ id: a.id, name: a.name, email: a.email, title: a.title || chain[0].position_name }))
        : chain[0]
        ? [{ id: chain[0].approver_id, name: chain[0].approver_name, email: chain[0].approver_email, title: chain[0].approver_title || chain[0].position_name }]
        : [];
      await notifyAdvanceTask({
        advanceId: adv.id,
        status: firstStatus,
        advanceType: notificationContext.type,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        requestedTotal: Number(notificationContext.requested_total),
        currency: notificationContext.currency,
        extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
        extraCostDescription: notificationContext.extra_cost_description,
        nextApprover: firstStepApprovers[0] ?? null,
        stepOrder: 0
      });
      for (const extra of firstStepApprovers.slice(1)) {
        if (!extra.email) continue;
        await notifyAdvanceTask({
          advanceId: adv.id,
          status: firstStatus,
          advanceType: notificationContext.type,
          requesterName: notificationContext.full_name,
          requesterEmail: null, // the requester hears once, not once per approver
          department: notificationContext.department,
          requestedTotal: Number(notificationContext.requested_total),
          currency: notificationContext.currency,
          extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
          extraCostDescription: notificationContext.extra_cost_description,
          nextApprover: extra,
          stepOrder: 0
        });
      }
    }
    return res.json({ ok: true, status: firstStatus });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.post("/:id/rollback", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Comments are required for rollback", parsed.error.flatten());

    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();

    const role = req.user!.role;
    const userId = req.user!.userId;

    if (!adv.approval_chain?.length) {
      throw badRequest("This advance does not have an active approval workflow to roll back.");
    }
    // Workflow-driven: only the current step's approver (or ADMIN) can roll back
    const chain = adv.approval_chain as ChainStep[];
    const stepIdx = adv.workflow_step_order ?? 0;
    const group = getPendingGroup(chain, stepIdx);
    let currentStep: ChainStep | undefined = group.indices.length ? chain[group.indices[0]] : undefined;
    if (!group.indices.length) {
      // The chain has already fully completed (e.g. the advance is PAID) -
      // there's no "current step" left to gate against. Capture/Payments
      // staff still need a way to send a paid-in-error advance all the way
      // back to draft, so Finance/Treasury authority (or ADMIN) can do this
      // from here even post-payment - a deliberate, reason-required action,
      // not something the requester or an ordinary approver can trigger.
      if (role !== "ADMIN" && !(await isCompensationFinanceUser(req))) {
        throw forbidden("Only Finance/Treasury or ADMIN can roll back a completed advance.");
      }
    } else if (role !== "ADMIN") {
      currentStep = undefined;
      const delegatedManagerIds = await getDelegatedManagerIds(userId, "ADVANCE_REQUEST");
      for (const idx of group.indices) {
        if (await canApproveStep(chain[idx], userId, role, delegatedManagerIds, req.user!.sectionId)) { currentStep = chain[idx]; break; }
      }
      if (!currentStep) throw forbidden(`You are not the assigned approver for step: ${chain[group.indices[0]].position_name}`);
      if (currentStep.can_rollback === false) throw forbidden("This step does not allow rolling back to draft");
    }
    // Reset to DRAFT — requester can edit and re-submit, chain re-resolved on next submit
    await query(
      `UPDATE advance_requests SET
         status='DRAFT', workflow_id=NULL, workflow_step_order=NULL, approval_chain=NULL, updated_at=now()
       WHERE id=$1`,
      [adv.id]
    );
    await writeAdvanceAudit({
      actorId: userId,
      advanceId: adv.id,
      action: "ADVANCE_ROLLBACK",
      before: { status: adv.status, workflow_step: stepIdx, step_name: currentStep?.position_name ?? "(chain already complete)" },
      after: { status: "DRAFT", comments: parsed.data.comments }
    });

    const notificationContext = await getAdvanceNotificationContext(adv.id);
    if (notificationContext) {
      await notifyAdvanceTask({
        advanceId: adv.id,
        status: "DRAFT",
        advanceType: notificationContext.type,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        requestedTotal: Number(notificationContext.requested_total),
        currency: notificationContext.currency,
        extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
        extraCostDescription: notificationContext.extra_cost_description,
        comments: parsed.data.comments
      });
    }
    return res.json({ ok: true, status: "DRAFT" });
  } catch (err) {
    return next(err);
  }
});

// Undoes an already-completed Capture step without discarding everything
// that happened before it (Manager/HOD/EXCO/CEO approvals) the way the
// full /:id/rollback-to-DRAFT above would - a correction to what was
// captured shouldn't force the advance back through the entire approval
// chain again. Only the person who captured it (or ADMIN) can undo it, and
// only before payment has actually gone out - once status is PAID, real
// money has moved and a correction needs a different, more deliberate
// process than a self-service undo button.
advancesRouter.post("/:id/undo-capture", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("A reason is required to undo capture", parsed.error.flatten());

    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (!adv.approval_chain?.length) throw badRequest("This advance does not have an active approval workflow.");
    if (adv.status === "PAID") throw badRequest("This advance has already been paid - capture can no longer be undone here.");

    const chain = adv.approval_chain as ChainStep[];
    const captureIdx = chain.findIndex((s) => isCaptureActionType(s.action_type) && s.approved);
    if (captureIdx === -1) throw badRequest("There is no completed capture step to undo.");
    const captureStep = chain[captureIdx];

    const role = req.user!.role;
    if (role !== "ADMIN") {
      const delegatedManagerIds = await getDelegatedManagerIds(req.user!.userId, "ADVANCE_REQUEST");
      const eligible = await canApproveStep(captureStep, req.user!.userId, role, delegatedManagerIds, req.user!.sectionId);
      if (!eligible) throw forbidden("You are not eligible to undo this capture.");
    }

    const newChain = chain.map((s, i) => (i === captureIdx ? { ...s, approved: false, approved_at: undefined } : s));
    // Pull the pointer back to the capture step so it becomes the pending
    // step again, same "reopen without discarding what came after it was
    // reached" approach used for late accommodation bookings - any other
    // step that had already independently completed (e.g. a parallel
    // accommodation booking) is left exactly as it was.
    const newStepOrder = Math.min(adv.workflow_step_order ?? 0, captureIdx);
    await query(
      `UPDATE advance_requests SET workflow_step_order=$2, approval_chain=$3, updated_at=now() WHERE id=$1`,
      [adv.id, newStepOrder, JSON.stringify(newChain)]
    );
    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: adv.id,
      action: "ADVANCE_CAPTURE_UNDONE",
      before: { workflow_step_order: adv.workflow_step_order, captured_by: captureStep.approver_name },
      after: { workflow_step_order: newStepOrder, comments: parsed.data.comments }
    });

    const notificationContext = await getAdvanceNotificationContext(adv.id);
    if (notificationContext) {
      await notifyAdvanceTask({
        advanceId: adv.id,
        status: adv.status,
        advanceType: notificationContext.type,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        requestedTotal: Number(notificationContext.requested_total),
        currency: notificationContext.currency,
        extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
        extraCostDescription: notificationContext.extra_cost_description,
        nextApprover: captureStep.approver_id
          ? { id: captureStep.approver_id, name: captureStep.approver_name, email: captureStep.approver_email, title: captureStep.approver_title || captureStep.position_name }
          : null,
        stepOrder: newStepOrder,
        comments: parsed.data.comments
      });
    }

    return res.json({ ok: true, status: adv.status, workflow_step_order: newStepOrder });
  } catch (err) {
    return next(err);
  }
});

// Voids the advance outright - distinct from Roll Back to Draft (which
// re-opens it for editing/resubmission): Cancel is a terminal marker, the
// approval_chain/workflow position are left completely untouched as
// historical record (unlike rollback, which wipes them). Available from
// Capture and Payments even after the advance is PAID, since a paid-in-
// error advance still needs a way to be voided - Finance/Treasury
// authority (or ADMIN) only, reason required either way. Cancelling a
// PAID advance does not itself reverse the payment or touch any ledger -
// that recovery is handled the same way "Confirm Not Cleared" already
// hands off outside this system, not by this action.
advancesRouter.post("/:id/cancel", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("A reason is required to cancel this advance", parsed.error.flatten());

    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (["CANCELLED", "REJECTED"].includes(adv.status)) throw badRequest(`This advance is already ${adv.status.toLowerCase()}.`);

    const role = req.user!.role;
    if (role !== "ADMIN" && !(await isCompensationFinanceUser(req))) {
      throw forbidden("Only Finance/Treasury or ADMIN can cancel an advance.");
    }

    await query(`UPDATE advance_requests SET status='CANCELLED', updated_at=now() WHERE id=$1`, [adv.id]);
    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: adv.id,
      action: "ADVANCE_CANCELLED",
      before: { status: adv.status },
      after: { status: "CANCELLED", comments: parsed.data.comments }
    });

    const notificationContext = await getAdvanceNotificationContext(adv.id);
    if (notificationContext) {
      await notifyAdvanceCancelled({
        advanceId: adv.id,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        advanceType: notificationContext.type,
        requestedTotal: Number(notificationContext.requested_total),
        currency: notificationContext.currency
      });
    }

    return res.json({ ok: true, status: "CANCELLED" });
  } catch (err) {
    return next(err);
  }
});

// Shared by POST /:id/reject and the email-approval flow (email-actions.routes.ts)
// so rejecting via an email link runs through the exact same eligibility checks
// and notification side-effects as rejecting from the Inbox.
export async function performAdvanceReject(
  advanceId: string,
  actor: { userId: string; role: string; sectionId: string | null },
  comments: string
): Promise<{ status: AdvanceStatus }> {
  const adv = await getAdvanceById(advanceId);
  if (!adv) throw notFound();

  const { role, userId, sectionId } = actor;

  if (!adv.approval_chain?.length) {
    throw badRequest("This advance does not have an active approval workflow to reject.");
  }
  // Workflow-driven: only the current step's approver (or ADMIN) can reject
  const chain = adv.approval_chain as ChainStep[];
  const stepIdx = adv.workflow_step_order ?? 0;
  const group = getPendingGroup(chain, stepIdx);
  if (!group.indices.length) throw badRequest("No active workflow step to reject");
  const delegatedManagerIds = await getDelegatedManagerIds(userId, "ADVANCE_REQUEST");
  let currentStep: ChainStep | undefined = chain[group.indices[0]];
  if (role !== "ADMIN") {
    currentStep = undefined;
    for (const idx of group.indices) {
      if (await canApproveStep(chain[idx], userId, role, delegatedManagerIds, sectionId)) { currentStep = chain[idx]; break; }
    }
    if (!currentStep) throw forbidden(`You are not the assigned approver for step: ${chain[group.indices[0]].position_name}`);
    if (currentStep.can_reject === false) throw forbidden("This step does not allow rejection");
  }

  const status: AdvanceStatus = "REJECTED";
  await query(
    `UPDATE advance_requests SET status=$2, updated_at=now() WHERE id=$1`,
    [adv.id, status]
  );
  await writeAdvanceAudit({
    actorId: userId,
    advanceId: adv.id,
    action: "ADVANCE_REJECT",
    before: { status: adv.status, workflow_step: adv.workflow_step_order },
    after: { status, comments }
  });
  const notificationContext = await getAdvanceNotificationContext(adv.id);
  if (notificationContext) {
    await notifyAdvanceTask({
      advanceId: adv.id,
      status,
      advanceType: notificationContext.type,
      requesterName: notificationContext.full_name,
      requesterEmail: notificationContext.email,
      department: notificationContext.department,
      requestedTotal: Number(notificationContext.requested_total),
      currency: notificationContext.currency,
      extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
      extraCostDescription: notificationContext.extra_cost_description,
      comments
    });

    // A decline at the Payment step means the requester isn't the only one
    // who needs to know - whoever captured this request's details, and
    // whoever booked its accommodation, both did work that may need
    // redoing, so they're notified too instead of only finding out
    // indirectly (or not at all).
    if (currentStep?.action_type === "MARK_PAID") {
      const recipients: Array<{ name: string | null; email: string | null; role: "Capture" | "Accommodation" }> = [];
      const captureStep = chain.find((s) => (s.action_type === "CAPTURE" || s.action_type === "DEPT_CAPTURE") && s.approved);
      if (captureStep?.approver_email) recipients.push({ name: captureStep.approver_name, email: captureStep.approver_email, role: "Capture" });
      const accommodationBookers = await query<{ full_name: string | null; email: string | null }>(
        `SELECT DISTINCT u.full_name, u.email
           FROM accommodation_requests acc
           JOIN users u ON u.id = acc.created_by_id
          WHERE acc.advance_request_id = $1`,
        [adv.id]
      );
      for (const b of accommodationBookers) recipients.push({ name: b.full_name, email: b.email, role: "Accommodation" });
      if (recipients.length) {
        await notifyAdvancePaymentDeclined({
          advanceId: adv.id,
          advanceType: notificationContext.type,
          requesterName: notificationContext.full_name,
          department: notificationContext.department,
          requestedTotal: Number(notificationContext.requested_total),
          currency: notificationContext.currency,
          comments,
          recipients
        });
      }
    }
  }
  return { status };
}

advancesRouter.post("/:id/reject", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Comments are required for reject", parsed.error.flatten());
    const result = await performAdvanceReject(
      req.params.id,
      { userId: req.user!.userId, role: req.user!.role, sectionId: req.user!.sectionId ?? null },
      parsed.data.comments
    );
    return res.json({ ok: true, status: result.status });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.post("/:id/approve", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ApproveSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());

    const result = await performAdvanceApprove(
      req.params.id,
      { userId: req.user!.userId, role: req.user!.role, sectionId: req.user!.sectionId ?? null },
      parsed.data.approved_total
    );
    return res.json({ ok: true, status: result.status });
  } catch (err) {
    return next(err);
  }
});

// Shared by POST /:id/approve and the email-approval flow (email-actions.routes.ts).
export async function performAdvanceApprove(
  advanceId: string,
  actor: { userId: string; role: string; sectionId: string | null },
  approvedTotal: number
): Promise<{ status: AdvanceStatus }> {
  const adv = await getAdvanceById(advanceId);
  if (!adv) throw notFound();

  if (["APPROVED", "PAID", "REJECTED", "CANCELLED"].includes(adv.status)) {
    throw badRequest("This advance cannot be approved in its current state");
  }

  const { role, userId, sectionId } = actor;
  const delegatedManagerIds = await getDelegatedManagerIds(userId, "ADVANCE_REQUEST");

  let nextStatus: AdvanceStatus;
  let auditAfter: Record<string, unknown>;
  let nextApprover: { id?: string | null; name: string | null; email: string | null; title: string | null } | null = null;
  let extraApprovers: Array<{ id?: string | null; name: string | null; email: string | null; title: string | null }> = [];
  let newStepOrder: number | undefined;

  if (adv.approval_chain?.length) {
    // ── Workflow-driven path ──────────────────────────────────────────────
    const result = await advanceWorkflowStep({
      adv,
      userId,
      role,
      delegatedManagerIds,
      userSectionId: sectionId,
      approvedTotal
    });
    nextStatus = result.nextStatus;
    nextApprover = result.nextApprover;
    extraApprovers = result.nextApprovers.slice(1);
    newStepOrder = result.newStepOrder;
    auditAfter = {
      status: nextStatus,
      approved_total: approvedTotal,
      workflow_step: result.newStepOrder,
      step_name: result.stillPending
        ? result.currentStep.position_name
        : result.hasMore ? (adv.approval_chain as ChainStep[])[result.newStepOrder].position_name : "Complete"
    };
  } else {
    throw forbidden("This advance does not have an active approval workflow. Please configure a workflow in the Workflow Builder.");
  }

  await writeAdvanceAudit({
    actorId: userId,
    advanceId: adv.id,
    action: "ADVANCE_APPROVE",
    before: { status: adv.status, approved_total: Number(adv.approved_total || 0) },
    after: auditAfter
  });
  const notificationContext = await getAdvanceNotificationContext(adv.id);
  if (notificationContext) {
    await notifyAdvanceTask({
      advanceId: adv.id,
      status: nextStatus,
      advanceType: notificationContext.type,
      requesterName: notificationContext.full_name,
      requesterEmail: notificationContext.email,
      department: notificationContext.department,
      requestedTotal: Number(notificationContext.requested_total),
      currency: notificationContext.currency,
      extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
      extraCostDescription: notificationContext.extra_cost_description,
      nextApprover,
      stepOrder: newStepOrder
    });
    for (const extra of extraApprovers) {
      if (extra.email) {
        await notifyAdvanceTask({
          advanceId: adv.id,
          status: nextStatus,
          advanceType: notificationContext.type,
          requesterName: notificationContext.full_name,
          requesterEmail: null, // the requester hears once, not once per approver
          department: notificationContext.department,
          stepOrder: newStepOrder,
          requestedTotal: Number(notificationContext.requested_total),
          currency: notificationContext.currency,
          extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
          extraCostDescription: notificationContext.extra_cost_description,
          nextApprover: extra
        });
      }
    }
    // Finance completing the final approval also marks the advance as paid
    // in the same action — send the "paid" notification too.
    if (nextStatus === "PAID") {
      await notifyAdvancePaid({
        advanceId: adv.id,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        advanceType: notificationContext.type,
        approvedTotal,
        currency: notificationContext.currency,
        paidReference: notificationContext.paid_reference
      });
    }
  }
  return { status: nextStatus };
}

const MarkPaidSchema = z.object({});

advancesRouter.post("/:id/mark-paid", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = MarkPaidSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid payload", parsed.error.flatten());

    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();

    // Normally only the Finance department/ADMIN can mark an advance as paid.
    // Workflow-driven advances may instead name a specific person/team as the
    // MARK_PAID step — that person also needs to be able to mark the advance
    // paid once their step has completed, even if they're not in Finance.
    const role = req.user!.role;

    // Locks the row (SELECT ... FOR UPDATE) inside a transaction so two
    // concurrent "Mark as Paid" clicks on the same advance can't both pass
    // the status check and each generate their own payment_ref_seq value —
    // the second waits for the first's transaction to commit, then sees the
    // already-PAID status and is rejected by nextStatusOrThrow/precondition
    // checks below instead of silently overwriting the first reference.
    const { status, paidReference, priorStatus } = await withTransaction(async (client) => {
      const lockedRows = await client.query<{ status: AdvanceStatus; workflow_step_order: number | null; approval_chain: ChainStep[] | null }>(
        `SELECT status, workflow_step_order, approval_chain FROM advance_requests WHERE id=$1 FOR UPDATE`,
        [adv.id]
      );
      const locked = lockedRows.rows[0];
      if (!locked) throw notFound();
      const chain = (locked.approval_chain as ChainStep[] | null) || [];
      // The MARK_PAID step isn't necessarily exactly at workflow_step_order — it
      // may be one member of a "both must approve" parallel stage alongside
      // other (non-payment) steps, so look for it within the current pending
      // group rather than indexing workflow_step_order directly.
      const group = chain.length ? getPendingGroup(chain, locked.workflow_step_order ?? 0) : { indices: [], steps: [] };
      const markPaidIdx = group.indices.find((idx) => chain[idx]?.action_type === "MARK_PAID" && !chain[idx]?.approved);
      const markPaidStep = markPaidIdx != null ? chain[markPaidIdx] : null;

      let status: AdvanceStatus;
      let newChain: ChainStep[] | undefined;
      let newWorkflowStepOrder: number | undefined;

      if (markPaidStep) {
        // ADMIN can mark paid too, same oversight stance as recall-payment
        // below and as reject/performAdvanceReject already takes - Admin
        // isn't limited to view-only here.
        const isAuthorized = role === "ADMIN" || (await canApproveStep(markPaidStep, req.user!.userId, role, undefined, req.user!.sectionId));
        if (!isAuthorized) throw forbidden("You are not the assigned payer for this step");

        newChain = chain.map((s, i) => (i === markPaidIdx ? { ...s, approved: true, approved_at: new Date().toISOString() } : s));
        const stillPending = group.indices.some((idx) => !newChain![idx].approved);
        if (stillPending) {
          // Other (non-payment) members of this parallel stage haven't finished yet —
          // record this step's completion but the advance isn't fully PAID until they do.
          status = locked.status;
          newWorkflowStepOrder = locked.workflow_step_order ?? 0;
        } else {
          const nextIdx = group.indices[group.indices.length - 1] + 1;
          const hasMore = nextIdx < newChain.length;
          status = hasMore ? chainStepToStatus(newChain, nextIdx) : "PAID";
          newWorkflowStepOrder = hasMore ? nextIdx : newChain.length;
        }
      } else {
        // No pending MARK_PAID step right now — either this is a legacy/no-workflow
        // advance, or the chain never had an explicit MARK_PAID step and instead
        // relies on the named final-step approver once status reaches APPROVED.
        let isFinalStepAuthorized = false;
        if (chain.length && !chain.some((s) => s.action_type === "MARK_PAID")) {
          const finalStep = chain[chain.length - 1];
          if (finalStep?.approver_id === req.user!.userId) isFinalStepAuthorized = true;
        }
        if (role !== "ADMIN" && !(await isCompensationFinanceSection(req.user!.sectionId, req.user!.userId)) && !isFinalStepAuthorized) {
          throw forbidden("Only Finance can mark an advance as paid");
        }
        status = nextStatusOrThrow(locked.status, "MARK_PAID");
      }

      const isNowPaid = status === "PAID";
      let paidReference: string | null = null;
      // Exact pre-payment state, so a mistaken Mark Paid can be recalled by
      // restoring precisely this rather than re-deriving a guess later.
      const preSnapshot = isNowPaid
        ? JSON.stringify({ status: locked.status, workflow_step_order: locked.workflow_step_order, approval_chain: locked.approval_chain })
        : null;
      if (isNowPaid) {
        const seqRows = await client.query<{ seq: string }>(`SELECT nextval('payment_ref_seq') AS seq`);
        paidReference = formatPaymentReference(Number(seqRows.rows[0].seq));
      }
      if (newChain) {
        await client.query(
          `UPDATE advance_requests SET status=$2, workflow_step_order=$3, approval_chain=$4, paid_reference=$5,
                  paid_at = CASE WHEN $6 THEN now() ELSE paid_at END,
                  pre_paid_snapshot = CASE WHEN $6 THEN $7::jsonb ELSE pre_paid_snapshot END, updated_at=now() WHERE id=$1`,
          [adv.id, status, newWorkflowStepOrder, JSON.stringify(newChain), paidReference, isNowPaid, preSnapshot]
        );
      } else {
        await client.query(
          `UPDATE advance_requests SET status=$2, paid_reference=$3,
                  paid_at = CASE WHEN $4 THEN now() ELSE paid_at END,
                  pre_paid_snapshot = CASE WHEN $4 THEN $5::jsonb ELSE pre_paid_snapshot END, updated_at=now() WHERE id=$1`,
          [adv.id, status, paidReference, isNowPaid, preSnapshot]
        );
      }
      if (isNowPaid) {
        // Any accommodation booking HR sent to Finance for this advance follows
        // the advance's own capture/payment flow rather than needing its own
        // separate "mark paid" action - paying the advance pays it too, with
        // the same reference. Updated in the same transaction so a crash
        // between the two can't leave the advance PAID with its
        // accommodation booking stuck SUBMITTED forever.
        await client.query(
          `UPDATE accommodation_requests SET status='PAID', paid_reference=$2, paid_at=now(), updated_at=now()
            WHERE advance_request_id=$1 AND status='SUBMITTED'`,
          [adv.id, paidReference]
        );
      }
      return { status, paidReference, priorStatus: locked.status };
    });

    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: adv.id,
      action: "ADVANCE_MARK_PAID",
      before: { status: priorStatus },
      after: { status, paid_reference: paidReference }
    });
    if (status === "PAID") {
      const paidCtx = await getAdvanceNotificationContext(adv.id);
      if (paidCtx) {
        await notifyAdvancePaid({
          advanceId: adv.id,
          requesterName: paidCtx.full_name,
          requesterEmail: paidCtx.email,
          department: paidCtx.department,
          advanceType: paidCtx.type,
          approvedTotal: Number(paidCtx.approved_total || paidCtx.requested_total),
          currency: paidCtx.currency,
          paidReference: paidCtx.paid_reference
        });
      }
    }
    return res.json({ ok: true, status });
  } catch (err) {
    return next(err);
  }
});

// Recalls a mistaken Mark Paid - the payment-officer-side counterpart to
// undo-capture above, for when the mistake was caught one step later. Only
// available while status is still PAID (once a clearance claim exists
// against this advance, the payment is no longer just an internal bookkeeping
// entry - reject/resolve that claim first) and restores the exact pre-payment
// snapshot taken at the moment Mark Paid ran, rather than re-deriving a guess.
advancesRouter.post("/:id/recall-payment", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = ActionCommentSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("A reason is required to recall a payment", parsed.error.flatten());

    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.status !== "PAID") throw badRequest("Only a paid advance can have its payment recalled.");

    // A clearance claim merely in progress (submitted, under review, even
    // sitting with Treasury) doesn't block a recall - only an actually
    // CLEARED one does, since at that point the employee has been told, in
    // writing, that this money is settled. status='COMPLETED' is the
    // current system's terminal marker across all three outcome paths
    // (balanced/refund/payback); CLOSED/SETTLED cover claims that finished
    // under the older, pre-outcome-tracking flow.
    const clearedClaim = await query<{ id: string }>(
      `SELECT id FROM clearance_claims
        WHERE linked_advance_id=$1
          AND (status IN ('COMPLETED','CLOSED','SETTLED') OR employee_clearance_status='FULLY_CLEARED')
        LIMIT 1`,
      [adv.id]
    );
    if (clearedClaim.length) {
      throw badRequest("This advance has already been cleared - its payment can no longer be recalled.");
    }

    const role = req.user!.role;
    const chain = (adv.approval_chain as ChainStep[] | null) || [];
    const markPaidIdx = chain.findIndex((s) => s.action_type === "MARK_PAID" && s.approved);
    const markPaidStep = markPaidIdx !== -1 ? chain[markPaidIdx] : null;

    // Same authority as who could have marked it paid in the first place -
    // ADMIN is intentionally allowed here (unlike mark-paid itself) since this
    // is a corrective action, matching undo-capture's admin-can-always-fix-it
    // stance rather than mark-paid's payer-only stance.
    if (role !== "ADMIN") {
      const eligible = markPaidStep
        ? await canApproveStep(markPaidStep, req.user!.userId, role, undefined, req.user!.sectionId)
        : await isCompensationFinanceSection(req.user!.sectionId, req.user!.userId);
      if (!eligible) throw forbidden("You are not eligible to recall this payment.");
    }

    const { restoredStatus, priorPaidReference } = await withTransaction(async (client) => {
      const lockedRows = await client.query<{ status: AdvanceStatus; pre_paid_snapshot: { status: AdvanceStatus; workflow_step_order: number | null; approval_chain: ChainStep[] | null } | null; paid_reference: string | null }>(
        `SELECT status, pre_paid_snapshot, paid_reference FROM advance_requests WHERE id=$1 FOR UPDATE`,
        [adv.id]
      );
      const locked = lockedRows.rows[0];
      if (!locked) throw notFound();
      if (locked.status !== "PAID") throw badRequest("Only a paid advance can have its payment recalled.");

      let restoredStatus: AdvanceStatus;
      let restoredStepOrder: number | null;
      let restoredChain: ChainStep[] | null;

      if (locked.pre_paid_snapshot) {
        restoredStatus = locked.pre_paid_snapshot.status;
        restoredStepOrder = locked.pre_paid_snapshot.workflow_step_order;
        restoredChain = locked.pre_paid_snapshot.approval_chain;
      } else {
        // Best-effort fallback for an advance paid before payment-recall
        // snapshots existed (pre_paid_snapshot is only populated going
        // forward): flip the last approved MARK_PAID step back to pending
        // and point at it directly. This ignores any parallel sibling
        // steps' exact original position - a reasonable approximation for
        // pre-existing data, unlike the snapshot-backed path above which is
        // exact.
        if (markPaidIdx !== -1) {
          restoredChain = chain.map((s, i) => (i === markPaidIdx ? { ...s, approved: false } : s));
          restoredStepOrder = markPaidIdx;
          restoredStatus = chainStepToStatus(restoredChain, markPaidIdx);
        } else {
          restoredChain = chain.length ? chain : null;
          restoredStepOrder = adv.workflow_step_order ?? null;
          restoredStatus = "APPROVED";
        }
      }

      await client.query(
        `UPDATE advance_requests
            SET status=$2, workflow_step_order=$3, approval_chain=$4::jsonb, paid_reference=NULL, paid_at=NULL,
                pre_paid_snapshot=NULL, updated_at=now()
          WHERE id=$1`,
        [adv.id, restoredStatus, restoredStepOrder, restoredChain ? JSON.stringify(restoredChain) : null]
      );

      // Reverse the accommodation side-effect this payment triggered, if any -
      // matched on the exact paid_reference being recalled so an unrelated,
      // independently-paid accommodation booking is never touched.
      if (locked.paid_reference) {
        await client.query(
          `UPDATE accommodation_requests SET status='SUBMITTED', paid_reference=NULL, paid_at=NULL, updated_at=now()
            WHERE advance_request_id=$1 AND status='PAID' AND paid_reference=$2`,
          [adv.id, locked.paid_reference]
        );
      }

      return { restoredStatus, priorPaidReference: locked.paid_reference };
    });

    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: adv.id,
      action: "ADVANCE_PAYMENT_RECALLED",
      before: { status: "PAID", paid_reference: priorPaidReference },
      after: { status: restoredStatus, comments: parsed.data.comments }
    });

    const notificationContext = await getAdvanceNotificationContext(adv.id);
    if (notificationContext) {
      // The requester is the one who needs to know their payment didn't
      // actually go through, in plain terms - separate from the Finance-
      // facing "action required" task notification below, which just says
      // the request is back in the queue.
      await notifyAdvancePaymentRecalled({
        advanceId: adv.id,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        advanceType: notificationContext.type,
        approvedTotal: Number(notificationContext.approved_total || notificationContext.requested_total),
        currency: notificationContext.currency,
        priorPaidReference,
        comments: parsed.data.comments
      });
      await notifyAdvanceTask({
        advanceId: adv.id,
        status: restoredStatus,
        advanceType: notificationContext.type,
        requesterName: notificationContext.full_name,
        requesterEmail: notificationContext.email,
        department: notificationContext.department,
        requestedTotal: Number(notificationContext.requested_total),
        currency: notificationContext.currency,
        extraCostAmount: Number(notificationContext.extra_cost_amount || 0),
        extraCostDescription: notificationContext.extra_cost_description,
        comments: parsed.data.comments
      });
    }

    return res.json({ ok: true, status: restoredStatus });
  } catch (err) {
    return next(err);
  }
});

advancesRouter.post("/:id/revoke", async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();
    if (adv.created_by_id !== req.user!.userId) throw forbidden("Only the creator can revoke");

    // "Cancel any time before Capture" isn't the same as "any time before
    // status reaches APPROVED" - Capture can complete before the named
    // status gets there, depending on the workflow's step order (e.g. a
    // parallel Capture step alongside Accommodation). Check the live chain
    // directly rather than trusting the status label alone.
    const chain = (adv.approval_chain as ChainStep[] | null) || [];
    if (chain.some((s) => isCaptureActionType(s.action_type) && s.approved)) {
      throw badRequest("This request has already been captured and can no longer be cancelled here - contact Finance/Treasury.");
    }

    const status = nextStatusOrThrow(adv.status, "CANCEL");
    await setAdvanceStatus(adv.id, status);
    await writeAdvanceAudit({
      actorId: req.user!.userId,
      advanceId: adv.id,
      action: "ADVANCE_REVOKE",
      before: { status: adv.status },
      after: { status }
    });
    const cancelCtx = await getAdvanceNotificationContext(adv.id);
    if (cancelCtx) {
      await notifyAdvanceCancelled({
        advanceId: adv.id,
        requesterName: cancelCtx.full_name,
        requesterEmail: cancelCtx.email,
        department: cancelCtx.department,
        advanceType: cancelCtx.type,
        requestedTotal: Number(cancelCtx.requested_total),
        currency: cancelCtx.currency
      });
    }
    return res.json({ ok: true, status });
  } catch (err) {
    return next(err);
  }
});

// POST /advances/:id/remind — requester nudges the current pending approver
advancesRouter.post("/:id/remind", requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const adv = await getAdvanceById(req.params.id);
    if (!adv) throw notFound();

    // Only the requester, creator, or ADMIN can send a reminder
    const userId = req.user!.userId;
    if (req.user!.role !== "ADMIN" && adv.requester_id !== userId && adv.created_by_id !== userId) {
      throw forbidden("Only the requester can send a reminder");
    }

    // Advance must be in a pending-approval state
    const pendingStatuses = ["SUBMITTED", "COUNTERSIGNED", "HR_OFFICER", "APPROVED"];
    if (!pendingStatuses.includes(adv.status)) {
      throw badRequest("No pending approver to remind for this request");
    }

    // Determine the current approver(s) from the workflow chain (every
    // parallel step in the pending group, not just the first) or legacy role
    let stepOrder: number | undefined;
    const approvers: { id: string | null; name: string | null; email: string; title: string | null }[] = [];

    if (adv.approval_chain?.length) {
      const chain = adv.approval_chain as ChainStep[];
      const stepIdx = adv.workflow_step_order ?? 0;
      stepOrder = stepIdx;
      const group = getPendingGroup(chain, stepIdx);
      for (const idx of group.indices) {
        const step = chain[idx];
        if (step?.approver_email) {
          approvers.push({
            id: step.approver_id ?? null,
            name: step.approver_name ?? null,
            email: step.approver_email,
            title: (step as any).approver_title ?? step.position_name ?? null
          });
        }
      }
    } else {
      // Legacy: look up by role
      let role: string | null = null;
      if (adv.status === "SUBMITTED")         role = "MANAGER";
      if (adv.status === "COUNTERSIGNED")     role = "HOD";
      if (adv.status === "HR_OFFICER")        role = "FINANCE";
      if (adv.status === "APPROVED")          role = "FINANCE";
      if (role) {
        const approverRows = await query<{ id: string; full_name: string | null; email: string }>(
          `SELECT id, full_name, email FROM users WHERE role=$1 AND is_active=true AND lower(trim(department))=lower(trim($2)) LIMIT 1`,
          [role, adv.requester_department ?? ""]
        );
        if (approverRows[0]) {
          approvers.push({
            id: approverRows[0].id,
            name: approverRows[0].full_name,
            email: approverRows[0].email,
            title: role.replace(/_/g, " ")
          });
        }
      }
    }

    if (!approvers.length) throw badRequest("Could not determine the current approver's email");

    // Fetch requester + sender details
    const [requesterRows, senderRows] = await Promise.all([
      query<{ full_name: string | null; email: string }>(
        `SELECT full_name, email FROM users WHERE id=$1`,
        [adv.requester_id]
      ),
      query<{ full_name: string | null; email: string }>(
        `SELECT full_name, email FROM users WHERE id=$1`,
        [userId]
      )
    ]);
    const requester = requesterRows[0];
    const sender    = senderRows[0];

    for (const approver of approvers) {
      void notifyAdvanceTask({
        advanceId:      adv.id,
        status:         adv.status,
        advanceType:    adv.type,
        requesterName:  requester?.full_name ?? null,
        department:     adv.requester_department ?? null,
        requestedTotal: Number(adv.requested_total),
        currency:       adv.currency,
        extraCostAmount: Number(adv.extra_cost_amount || 0),
        extraCostDescription: adv.extra_cost_description,
        nextApprover:   approver,
        stepOrder,
        isReminder:     true
      });
    }

    // Confirm to the sender only — the approver email above already carries
    // the real one-click action link.
    void notifyAdvanceReminder({
      advanceId:      adv.id,
      advanceType:    adv.type,
      requesterName:  requester?.full_name ?? null,
      department:     adv.requester_department ?? null,
      requestedTotal: Number(adv.requested_total),
      currency:       adv.currency,
      status:         adv.status,
      approverName:   approvers.map((a) => a.name).filter(Boolean).join(", ") || null,
      approverEmail:  null,
      approverTitle:  null,
      senderName:     sender?.full_name ?? null,
      senderEmail:    sender?.email ?? null
    });

    return res.json({ ok: true, approverName: approvers.map((a) => a.name).filter(Boolean).join(", ") || null });
  } catch (err) {
    return next(err);
  }
});
