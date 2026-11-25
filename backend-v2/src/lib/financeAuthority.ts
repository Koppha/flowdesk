import type { AuthedRequest } from "./auth.js";
import { query } from "./db.js";
import { getUserGroups } from "./permissionGroups.js";

// Which Departments (the `sections` table — see the Company/Division/
// Department/Section -> divisions/departments/sections/teams mapping used
// throughout Standby/Overtime) have compensation-claim Finance authority —
// admin-assigned, org-structure-driven, shared by both Standby and Overtime
// so there is one Finance authority list and one Compensation Queue instead
// of a separate flag/queue per module. No fallback to the legacy free-text
// "Finance" department string: a user only has authority if their
// users.section_id points at a Department an admin has flagged.
export async function ensureFinanceAuthoritySchema() {
  await query(`ALTER TABLE sections ADD COLUMN IF NOT EXISTS is_compensation_finance boolean NOT NULL DEFAULT false`);
  // One-time backfill from the old Standby-only flag (added earlier this
  // session, before Finance authority became shared with Overtime). Left in
  // place afterwards as unused dead weight rather than dropped.
  await query(`
    UPDATE sections SET is_compensation_finance = true
     WHERE is_standby_finance = true AND is_compensation_finance = false
  `);
}

// Lower-level check for call sites that only have a sectionId on hand
// (e.g. view-permission helpers built from a plain args object rather than
// a full request) - ADMIN bypass is the caller's responsibility there, since
// those helpers typically already special-case role === "ADMIN" themselves.
//
// Pass the userId too wherever it's known: MNO's central finance team as set
// up in Workflow Builder (isMnoAdvanceFinanceStaff - today Team: Treasury &
// Financial Accounting) has the same authority. Since Treasury moved from a
// Section to a Team on PROD, no section carries the flag there, so without
// this only admins could do Finance's work (hotels, refunds, deductions,
// overtime/standby finance, ...).
export async function isCompensationFinanceSection(sectionId?: string | null, userId?: string | null): Promise<boolean> {
  if (sectionId) {
    const row = (await query<{ is_compensation_finance: boolean }>(
      `SELECT is_compensation_finance FROM sections WHERE id=$1`,
      [sectionId]
    ))[0];
    if (row?.is_compensation_finance) return true;
  }
  return userId ? isMnoAdvanceFinanceStaff(userId) : false;
}

export async function isCompensationFinanceUser(req: AuthedRequest): Promise<boolean> {
  if (req.user!.role === "ADMIN") return true;
  return isCompensationFinanceSection(req.user!.sectionId, req.user!.userId);
}

// "Finance" as set up in Workflow Builder, whatever the company (MNO, SEFS,
// or any added later): anyone on a Capture step of an Advance workflow, or on
// a Mark Paid (payment officer) step of any workflow - named directly on the
// step, or a member of the step's group ("Section: X", "Department: X",
// "Team: X", ...). Only steps of ACTIVE, unexpired workflows count.
// Capture steps on other request types are left out on purpose: e.g. the
// Travel Clearance workflow's Capture step is HR's ("Team: Human Resource").
export async function isWorkflowFinanceStaff(userId: string): Promise<boolean> {
  const steps = await query<{ assigned_user_id: string | null; assigned_user_ids: string[] | null; approval_group_name: string | null }>(
    `SELECT ws.assigned_user_id, ws.assigned_user_ids, ws.approval_group_name
       FROM workflow_steps ws
       JOIN workflows w ON w.id = ws.workflow_id
      WHERE ws.is_active = true
        AND w.status = 'ACTIVE'
        AND (w.valid_until IS NULL OR w.valid_until > now())
        AND (ws.action_type = 'MARK_PAID'
             OR (ws.action_type IN ('CAPTURE', 'DEPT_CAPTURE') AND w.request_type = 'ADVANCE_REQUEST'))`
  );
  if (steps.some((s) => s.assigned_user_id === userId || (s.assigned_user_ids || []).includes(userId))) return true;
  const stepGroups = steps.map((s) => s.approval_group_name).filter((g): g is string => Boolean(g));
  if (!stepGroups.length) return false;
  const userGroups = await getUserGroups(userId);
  return stepGroups.some((g) => userGroups.includes(g));
}

// MNO's central finance team, as set up in Workflow Builder: an MNO person on
// a Capture or Mark Paid step of an active Advance workflow (named on it or in
// its group) - today Team: Treasury & Financial Accounting. MNO captures and
// pays hotels and salary advances for every company (MNO, SEFS, HigherLife).
// Taken from the workflows, not a section flag or group name, so an org
// change can't silently leave nobody (sections.is_compensation_finance is
// set on no section on PROD since Treasury became a Team).
// Cached per user for a minute: it's checked on most Finance requests and the
// shared PROD database is short of connections.
const mnoFinanceCache = new Map<string, { value: boolean; at: number }>();
export async function isMnoAdvanceFinanceStaff(userId: string): Promise<boolean> {
  const hit = mnoFinanceCache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const value = await computeMnoAdvanceFinanceStaff(userId);
  mnoFinanceCache.set(userId, { value, at: Date.now() });
  return value;
}

async function computeMnoAdvanceFinanceStaff(userId: string): Promise<boolean> {
  const me = (await query<{ division: string | null }>(
    `SELECT dv.name AS division FROM users u LEFT JOIN divisions dv ON dv.id = u.division_id WHERE u.id = $1`,
    [userId]
  ))[0];
  if (me?.division !== "MNO") return false;
  const steps = await query<{ assigned_user_id: string | null; assigned_user_ids: string[] | null; approval_group_name: string | null }>(
    `SELECT ws.assigned_user_id, ws.assigned_user_ids, ws.approval_group_name, ws.approval_mode, ws.action_type, ws.position_name
       FROM workflow_steps ws JOIN workflows w ON w.id = ws.workflow_id
      WHERE ws.is_active AND w.status = 'ACTIVE' AND (w.valid_until IS NULL OR w.valid_until > now())
        AND w.request_type = 'ADVANCE_REQUEST'
        AND ws.action_type IN ('MARK_PAID', 'CAPTURE', 'DEPT_CAPTURE')`
  );
  if (steps.some((s) => s.assigned_user_id === userId || (s.assigned_user_ids || []).includes(userId))) return true;
  const groups = await getUserGroups(userId);
  return steps.some((s) => !!s.approval_group_name && groups.includes(s.approval_group_name));
}
