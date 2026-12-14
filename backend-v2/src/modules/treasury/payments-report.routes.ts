// Payments report (Finance > Reports): everything Finance has paid out or
// received, with who did it and when - for the Treasury Manager, the HOD over
// Treasury and the CFO (Dec 2026). View only; every company.
//  - payments: advances (travel, salary, loan) and accommodation marked paid,
//    with the person who marked each one paid (audit log) and the reference.
//  - refunds:  refunds Treasury completed to staff who spent more than their
//    advance (or trip claims paid in full).
//  - paybacks: money staff paid back - verified payback proofs, salary
//    deductions recorded, and Treasury reconciliations.
// Dates are Lesotho dates; the range is inclusive.
import { Router } from "express";
import { z } from "zod";
import { type AuthedRequest, requireAuth, requireFeatureAccess } from "../../lib/auth.js";
import { query } from "../../lib/db.js";
import { badRequest } from "../../lib/errors.js";

export const PAYMENTS_REPORT_FEATURE = "payments_report";
export const PAYMENTS_REPORT_DEFAULTS = ["ADMIN", "Treasury Management"];

export const paymentsReportRouter = Router();
paymentsReportRouter.use(requireAuth);
paymentsReportRouter.use(requireFeatureAccess(PAYMENTS_REPORT_FEATURE, PAYMENTS_REPORT_DEFAULTS));

const RangeInput = z.object({
  kind: z.enum(["payments", "refunds", "paybacks"]),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
});

const ORG = `dv.name AS company, nullif(trim(u.department), '') AS division,
  (SELECT s.name FROM sections s WHERE s.id = coalesce(u.section_id, (SELECT t.section_id FROM teams t WHERE t.id = u.team_id))) AS department`;
const LOCAL_DAY = (col: string) => `(${col} AT TIME ZONE 'Africa/Maseru')::date`;

paymentsReportRouter.get("/", async (req: AuthedRequest, res, next) => {
  try {
    const p = RangeInput.safeParse(req.query);
    if (!p.success) throw badRequest("Choose a report and a valid date range");
    const from = p.data.from || "2000-01-01";
    const to = p.data.to || "2999-12-31";
    if (from > to) throw badRequest("The From date is after the To date");

    if (p.data.kind === "payments") {
      const advances = await query<any>(
        `SELECT 'ADVANCE' AS source, ar.id, ar.sequence_no AS reference_no,
                CASE WHEN ar.type = 'SALARY' THEN 'Salary advance' WHEN ar.type = 'LOAN' THEN 'Loan' ELSE coalesce(tt.name, ar.type) END AS item_type,
                CASE WHEN ar.type IN ('SALARY','LOAN') THEN 'Salary / loan' ELSE 'Travel advance' END AS category,
                u.full_name AS person, u.employee_no, ${ORG},
                ep.full_name AS paid_for_external,
                CASE WHEN ar.type IN ('SALARY','LOAN') THEN 'LSL' ELSE coalesce(tt.currency, 'LSL') END AS currency,
                ar.approved_total AS amount, ar.paid_at AS done_at, ar.paid_reference AS payment_reference,
                ar.payment_method::text AS payment_method,
                (SELECT au.full_name FROM audit_log a JOIN users au ON au.id = a.actor_id
                  WHERE a.entity_id = ar.id AND a.action = 'ADVANCE_MARK_PAID' ORDER BY a.created_at DESC LIMIT 1) AS done_by
           FROM advance_requests ar
           JOIN users u ON u.id = ar.requester_id
           LEFT JOIN divisions dv ON dv.id = u.division_id
           LEFT JOIN travel_types tt ON tt.code = ar.type
           LEFT JOIN external_payees ep ON ep.id = ar.external_beneficiary_id
          WHERE ar.paid_at IS NOT NULL AND ar.status::text NOT IN ('DRAFT','REJECTED','CANCELLED')
            AND ${LOCAL_DAY("ar.paid_at")} BETWEEN $1::date AND $2::date
          ORDER BY ar.paid_at DESC`,
        [from, to]
      );
      const accommodation = await query<any>(
        `SELECT 'ACCOMMODATION' AS source, a.id, NULL::int AS reference_no,
                'Accommodation' AS item_type, 'Accommodation' AS category,
                u.full_name AS person, u.employee_no, ${ORG},
                NULL::text AS paid_for_external, 'LSL' AS currency,
                a.amount, a.paid_at AS done_at, a.paid_reference AS payment_reference, NULL::text AS payment_method,
                (SELECT au.full_name FROM audit_log l JOIN users au ON au.id = l.actor_id
                  WHERE l.entity_id = a.id AND l.action = 'ACCOMMODATION_MARK_PAID' ORDER BY l.created_at DESC LIMIT 1) AS done_by
           FROM accommodation_requests a
           JOIN users u ON u.id = a.requester_id
           LEFT JOIN divisions dv ON dv.id = u.division_id
          WHERE a.paid_at IS NOT NULL AND ${LOCAL_DAY("a.paid_at")} BETWEEN $1::date AND $2::date
          ORDER BY a.paid_at DESC`,
        [from, to]
      ).catch(() => []);
      const items = [...advances, ...accommodation].sort((x, y) => String(y.done_at).localeCompare(String(x.done_at)));
      return res.json({ kind: "payments", from, to, items });
    }

    if (p.data.kind === "refunds") {
      const items = await query<any>(
        `SELECT 'REFUND' AS source, c.id, (SELECT sequence_no FROM advance_requests WHERE id = c.linked_advance_id) AS reference_no,
                CASE WHEN c.kind = 'CLAIM' THEN 'Trip claim (no advance)' ELSE 'Clearance refund' END AS item_type,
                CASE WHEN c.kind = 'CLAIM' THEN 'Trip claim' ELSE 'Refund' END AS category,
                u.full_name AS person, u.employee_no, ${ORG},
                NULL::text AS paid_for_external, coalesce(c.currency, 'LSL') AS currency,
                coalesce(c.settlement_amount, -c.balance_amount) AS amount,
                coalesce(c.refunded_at, c.settled_at, c.treasury_completed_at) AS done_at,
                coalesce(c.settled_reference, c.treasury_posting_reference) AS payment_reference,
                c.settled_method AS payment_method,
                coalesce(rb.full_name, tof.full_name) AS done_by
           FROM clearance_claims c
           JOIN users u ON u.id = c.claimant_id
           LEFT JOIN divisions dv ON dv.id = u.division_id
           LEFT JOIN users rb ON rb.id = c.refunded_by_id
           LEFT JOIN users tof ON tof.id = c.treasury_officer_id
          WHERE c.financial_outcome = 'REFUND_DUE'
            AND coalesce(c.refunded_at, c.settled_at, c.treasury_completed_at) IS NOT NULL
            AND ${LOCAL_DAY("coalesce(c.refunded_at, c.settled_at, c.treasury_completed_at)")} BETWEEN $1::date AND $2::date
          ORDER BY done_at DESC`,
        [from, to]
      );
      return res.json({ kind: "refunds", from, to, items });
    }

    // paybacks
    const items = await query<any>(
      `SELECT * FROM (
         SELECT 'PAYBACK_PROOF' AS source, c.id, (SELECT sequence_no FROM advance_requests WHERE id = c.linked_advance_id) AS reference_no,
                'Payback proof verified' AS item_type, 'Payback' AS category,
                u.full_name AS person, u.employee_no, ${ORG},
                NULL::text AS paid_for_external, coalesce(c.currency, 'LSL') AS currency,
                pp.amount_paid AS amount, c.payback_verified_at AS done_at, pp.reference AS payment_reference,
                NULL::text AS payment_method, vb.full_name AS done_by
           FROM clearance_claims c
           JOIN users u ON u.id = c.claimant_id
           LEFT JOIN divisions dv ON dv.id = u.division_id
           LEFT JOIN users vb ON vb.id = c.payback_verified_by_id
           LEFT JOIN LATERAL (SELECT p.amount_paid, p.reference FROM clearance_payback_proofs p
                               WHERE p.clearance_claim_id = c.id AND p.status = 'VERIFIED' ORDER BY p.version DESC LIMIT 1) pp ON true
          WHERE c.payback_verified_at IS NOT NULL
         UNION ALL
         SELECT 'SALARY_DEDUCTION', c.id, (SELECT sequence_no FROM advance_requests WHERE id = c.linked_advance_id),
                'Salary deduction recorded', 'Payback',
                u.full_name, u.employee_no, ${ORG},
                NULL::text, coalesce(c.currency, 'LSL'),
                c.balance_amount, c.deducted_at, NULL::text, 'Salary deduction', db.full_name
           FROM clearance_claims c
           JOIN users u ON u.id = c.claimant_id
           LEFT JOIN divisions dv ON dv.id = u.division_id
           LEFT JOIN users db ON db.id = c.deducted_by_id
          WHERE c.deducted_at IS NOT NULL
       ) x
       WHERE ${LOCAL_DAY("x.done_at")} BETWEEN $1::date AND $2::date
       ORDER BY x.done_at DESC`,
      [from, to]
    );
    return res.json({ kind: "paybacks", from, to, items });
  } catch (err) { return next(err); }
});
