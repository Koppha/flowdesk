import { Router } from "express";
import { AuthedRequest, hasFeatureAccess, requireAuth } from "../../lib/auth.js";
import { query } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";

export const searchRouter = Router();
searchRouter.use(requireAuth);

// Quick Search (header and Dashboard): one live search across what this
// person can already see in FlowDesk - people, advances, clearances and
// claims, custom-process requests (Change Requests, Computer Requests...),
// maintenance requests and documents to sign. It never widens access:
// someone who can run the Advances report finds everyone's advances and
// clearances; everyone else finds their own and the ones they are on the
// route of. Reference numbers work as shown in FlowDesk (ADV-2026-05459,
// CL-/CLM-…, CHG-…, maintenance numbers, verification codes).
const PER_GROUP = 6;

// "ADV-2026-05459" -> the id's last 5 digits + year (requestNumber() in the app).
function parseRef(term: string) {
  const m = term.replace(/\s+/g, "").match(/^(ADV|CLM|CL|CLR)-?(\d{4})?-?(\d{1,5})$/i);
  if (!m) return null;
  return { kind: m[1].toUpperCase(), year: m[2] ? Number(m[2]) : null, digits: m[3].padStart(5, "0") };
}

// On the route: a step assigned to this person, alone or among several.
const onRoute = (col: string, p: string) =>
  `EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(${col}, '[]'::jsonb)) e
            WHERE e->>'approver_id' = ${p}::text OR e->'approvers' @> jsonb_build_array(jsonb_build_object('id', ${p}::text)))`;

searchRouter.get("/", async (req: AuthedRequest, res, next) => {
  try {
    const term = String(req.query.q || "").trim().slice(0, 100);
    const empty = { advances: [], claims: [], requests: [], maintenance: [], documents: [], people: [] };
    if (term.length < 2) return res.json(empty);

    const me = req.user!.userId;
    const isAdmin = req.user!.role === "ADMIN";
    const canSearchAll = await hasFeatureAccess(me, req.user!.role, "report_advances", ["ADMIN"]);
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const ref = parseRef(term);
    const refDigits = ref?.digits ?? (/^\d{3,5}$/.test(term) ? term.padStart(5, "0") : null);
    const refYear = ref?.year ?? null;
    // Params: $1 like, $2 me, $3 ref digits (or null), $4 ref year (or null)
    const params = [like, me, refDigits, refYear];
    const idRef = (alias: string) =>
      `($3::text IS NOT NULL AND right(regexp_replace(${alias}.id::text, '\\D', '', 'g'), 5) = $3 AND ($4::int IS NULL OR extract(year FROM ${alias}.created_at)::int = $4))`;

    // One group failing must not empty the whole search - but say so in the log.
    // Every group gets the same four values, typed once up front: a group that
    // doesn't use one (or uses $2 both as a uuid and as text) would otherwise
    // be refused by Postgres ("could not determine data type", "bind message
    // supplies 4 parameters").
    const typed = (sql: string) => `WITH _params AS (SELECT $1::text AS q, $2::uuid AS me, $3::text AS ref_digits, $4::int AS ref_year) ${sql}`;
    const run = <T>(sql: string, p: unknown[] = params) => query<T>(p === params ? typed(sql) : sql, p).catch((err) => {
      logger.warn("quick_search_group_failed", { error: String((err as Error)?.message ?? err) });
      return [] as T[];
    });

    const wantAdv = !ref || ref.kind === "ADV";
    const wantClaim = !ref || ref.kind !== "ADV";

    const [advances, claims, requests, maintenance, documents, people] = await Promise.all([
      wantAdv ? run<any>(
        `SELECT ar.id, ar.status, ar.type, ar.workflow_step_order, ar.approval_chain, ar.created_at, ar.requester_id,
                u.full_name AS requester_name, left(ar.purpose, 120) AS purpose,
                (SELECT string_agg(DISTINCT l.location, ', ') FROM advance_lines l WHERE l.advance_request_id = ar.id) AS places
           FROM advance_requests ar
           JOIN users u ON u.id = ar.requester_id
           LEFT JOIN travel_types tt ON tt.code = ar.type
          WHERE (${canSearchAll ? "true" : `ar.requester_id = $2 OR ${onRoute("ar.approval_chain", "$2")}`})
            AND (${idRef("ar")} OR u.full_name ILIKE $1 OR ar.purpose ILIKE $1 OR ar.type ILIKE $1 OR tt.name ILIKE $1
                 OR replace(ar.status::text, '_', ' ') ILIKE $1
                 OR EXISTS (SELECT 1 FROM advance_lines l WHERE l.advance_request_id = ar.id AND l.location ILIKE $1))
          ORDER BY ${idRef("ar")} DESC, ar.created_at DESC
          LIMIT ${PER_GROUP}`) : [],
      wantClaim ? run<any>(
        `SELECT cc.id, cc.status, cc.kind, cc.created_at, cc.claimant_id, cc.claim_total, cc.currency,
                COALESCE(ar.type, cc.travel_type) AS type, u.full_name AS requester_name
           FROM clearance_claims cc
           JOIN users u ON u.id = cc.claimant_id
           LEFT JOIN advance_requests ar ON ar.id = cc.linked_advance_id
           LEFT JOIN travel_types tt ON tt.code = COALESCE(ar.type, cc.travel_type)
          WHERE (${canSearchAll ? "true" : `cc.claimant_id = $2 OR ${onRoute("cc.approval_chain", "$2")}`})
            AND (${idRef("cc")} OR u.full_name ILIKE $1 OR tt.name ILIKE $1 OR cc.duty_station ILIKE $1 OR ar.purpose ILIKE $1
                 OR replace(cc.status::text, '_', ' ') ILIKE $1 OR (cc.kind = 'CLAIM' AND 'claim' ILIKE $1)
                 OR EXISTS (SELECT 1 FROM claim_trips t WHERE t.clearance_claim_id = cc.id AND (t.from_place ILIKE $1 OR t.to_place ILIKE $1 OR t.purpose ILIKE $1)))
          ORDER BY ${idRef("cc")} DESC, cc.created_at DESC
          LIMIT ${PER_GROUP}`) : [],
      ref ? [] : run<any>(
        `SELECT s.id, s.status, s.created_at, s.requester_id, t.name AS type_name, t.code AS type_code, t.id AS type_id,
                u.full_name AS requester_name,
                left(coalesce(s.data->>'description_of_change', s.data->>'title', s.data->>'subject', s.data->>'description', ''), 120) AS summary
           FROM custom_request_submissions s
           JOIN custom_request_types t ON t.id = s.request_type_id
           JOIN users u ON u.id = s.requester_id
          WHERE (${isAdmin ? "true" : `s.requester_id = $2 OR ${onRoute("s.approval_chain", "$2")} OR $2::text = ANY(coalesce(s.owner_user_ids::text[], '{}')) OR s.data::text LIKE '%' || $2::text || '%'`})
            AND s.status <> 'DELETED'
            AND (u.full_name ILIKE $1 OR t.name ILIKE $1 OR replace(s.status::text, '_', ' ') ILIKE $1
                 OR ('CHG-' || upper(left(s.id::text, 8))) ILIKE $1
                 OR EXISTS (SELECT 1 FROM jsonb_each_text(s.data) d WHERE d.value ILIKE $1))
          ORDER BY s.created_at DESC
          LIMIT ${PER_GROUP}`),
      ref ? [] : run<any>(
        `SELECT m.id, m.request_no, m.status, m.site_name, m.category, left(m.description, 120) AS description, m.created_at,
                u.full_name AS requester_name
           FROM maintenance_requests m
           JOIN users u ON u.id = m.requester_id
          WHERE (${isAdmin ? "true" : `m.requester_id = $2 OR ${onRoute("m.approval_chain", "$2")}`})
            AND (m.request_no ILIKE $1 OR m.description ILIKE $1 OR m.site_name ILIKE $1 OR m.location ILIKE $1 OR m.category ILIKE $1
                 OR u.full_name ILIKE $1 OR replace(m.status, '_', ' ') ILIKE $1)
          ORDER BY m.created_at DESC
          LIMIT ${PER_GROUP}`),
      ref ? [] : run<any>(
        `SELECT d.id, d.title, d.status, d.verification_code, d.created_at, u.full_name AS created_by_name
           FROM signable_documents d
           JOIN users u ON u.id = d.created_by_id
          WHERE d.status <> 'DELETED' AND d.deleted_at IS NULL
            AND (${isAdmin ? "true" : `d.created_by_id = $2 OR ${onRoute("d.approval_chain", "$2")}
                 OR EXISTS (SELECT 1 FROM document_signature_placements p WHERE p.document_id = d.id AND p.signer_id = $2)`})
            AND (d.title ILIKE $1 OR d.verification_code ILIKE $1 OR u.full_name ILIKE $1)
          ORDER BY d.updated_at DESC
          LIMIT ${PER_GROUP}`),
      // The staff directory everyone already sees when picking approvers.
      ref ? [] : run<any>(
        `SELECT u.id, u.full_name, u.title, u.department AS division, u.email, u.employee_no
           FROM users u
          WHERE u.is_active AND (u.full_name ILIKE $1 OR u.email ILIKE $1 OR u.employee_no ILIKE $1 OR u.title ILIKE $1)
          ORDER BY u.full_name
          LIMIT ${PER_GROUP}`, [like])
    ]);

    return res.json({ advances, claims, requests, maintenance, documents, people });
  } catch (err) {
    return next(err);
  }
});
