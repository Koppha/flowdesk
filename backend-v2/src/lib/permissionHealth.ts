import { RETIRED_SECTION_ALIAS_SQL } from "./permissionGroups.js";
// Permissions and workflow steps that name a group nobody is in.
//
// Access in FlowDesk is granted to org groups by name ("Section: X",
// "Team: X", "Department: X", "Division: X") - in Roles & Permissions and on
// Workflow Builder steps. When the org structure changes, a name can stop
// matching anyone and the grant silently reaches no one. That happened on
// PROD in 2026: Treasury moved from "Section: Treasury & Financial
// Accounting" to "Team: Treasury & Financial Accounting", the old section
// was retired, and the Accommodation, Treasury Processing and Payback Query
// permissions still named it - so no Treasury officer could pay a hotel or
// open the Treasury page, and nobody noticed for months.
//
// This finds every such reference, so it can be shown to admins (Roles &
// Permissions) and emailed once a day while any exist.
import { query } from "./db.js";
import { logger, serializeError } from "./logger.js";
import { sendDirectMail } from "./notifications.js";
import { getBooleanSystemSetting, getStringSystemSetting } from "./systemSettings.js";

export const PERMISSION_HEALTH_ALERTS_KEY = "permission_health_alerts_enabled";
export const PERMISSION_HEALTH_EMAILS_KEY = "permission_health_alert_emails";
const DEFAULT_ALERT_EMAILS = "digital_transformation@etl.co.ls";

export type EmptyGroupReference = { group: string; kind: "permission" | "workflow_step"; where: string };

// Active users' group memberships - the same derivation as getUserGroups()
// (permissionGroups.ts), for everyone at once.
const MEMBER_GROUPS_SQL = `
  SELECT 'Division: ' || dv.name AS g FROM users u JOIN divisions dv ON dv.id = u.division_id WHERE u.is_active
  UNION SELECT 'Department: ' || u.department FROM users u WHERE u.is_active AND coalesce(u.department, '') <> ''
  UNION SELECT 'Section: ' || s.name FROM users u LEFT JOIN teams t ON t.id = u.team_id
          JOIN sections s ON s.id = COALESCE(u.section_id, t.section_id) WHERE u.is_active
  UNION SELECT 'Team: ' || t.name FROM users u JOIN teams t ON t.id = u.team_id WHERE u.is_active
  UNION SELECT 'Section: ' || t.name FROM users u JOIN teams t ON t.id = u.team_id WHERE u.is_active AND ${RETIRED_SECTION_ALIAS_SQL("t.name")}
  UNION SELECT g.group_name FROM user_permission_groups g JOIN users u ON u.id = g.user_id WHERE u.is_active`;

/** Org groups ("Prefix: Name") named by a permission or an active workflow step that no active user belongs to. */
export async function findEmptyGroupReferences(): Promise<EmptyGroupReference[]> {
  return query<EmptyGroupReference>(
    `WITH members AS (${MEMBER_GROUPS_SQL})
     SELECT x.g AS "group", 'permission' AS kind, p.feature_key AS "where"
       FROM admin_feature_permissions p, unnest(p.allowed_roles) AS x(g)
      WHERE x.g ~ '^(Division|Department|Section|Team): '
        AND NOT EXISTS (SELECT 1 FROM members m WHERE m.g = x.g)
     UNION ALL
     SELECT ws.approval_group_name, 'workflow_step', w.name || ' - step ' || ws.step_order || ' (' || coalesce(ws.position_name, ws.action_type, '') || ')'
       FROM workflows w JOIN workflow_steps ws ON ws.workflow_id = w.id
      WHERE w.status = 'ACTIVE' AND (w.valid_until IS NULL OR w.valid_until > now()) AND ws.is_active
        AND ws.approval_group_name ~ '^(Division|Department|Section|Team): '
        AND ws.assigned_user_id IS NULL AND coalesce(cardinality(ws.assigned_user_ids), 0) = 0
        AND NOT EXISTS (SELECT 1 FROM members m WHERE m.g = ws.approval_group_name)
      ORDER BY 1, 2, 3`
  );
}

const featureLabel = (key: string) => key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export function describeEmptyGroups(refs: EmptyGroupReference[]): string[] {
  const byGroup = new Map<string, EmptyGroupReference[]>();
  for (const r of refs) byGroup.set(r.group, [...(byGroup.get(r.group) || []), r]);
  return Array.from(byGroup.entries()).map(([group, list]) => {
    const uses = list.map((r) => (r.kind === "permission" ? `Roles & Permissions: ${featureLabel(r.where)}` : `Workflow: ${r.where}`));
    return `"${group}" has nobody in it - used by ${uses.join("; ")}`;
  });
}

// ---- Daily email while any exist -------------------------------------------

const TICK_MS = 60 * 60 * 1000;
let started = false;

async function ensureSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS permission_health_log (
      day         date PRIMARY KEY,
      fingerprint text NOT NULL,
      emailed     boolean NOT NULL DEFAULT false,
      created_at  timestamptz NOT NULL DEFAULT now()
    )`);
}

/** Emails the alert list when empty-group references exist: when the list changes, else weekly. Once per day across all servers. */
export async function runPermissionHealthCheck(opts: { force?: boolean } = {}) {
  if (!(await getBooleanSystemSetting(PERMISSION_HEALTH_ALERTS_KEY, true))) return { emailed: false, refs: 0 };
  if (!opts.force) {
    const now = new Date();
    const hour = Number(now.toLocaleString("en-GB", { hour: "2-digit", hour12: false, timeZone: "Africa/Maseru" }));
    if (hour < 8 || hour >= 17) return { emailed: false, refs: 0 };
  }
  const refs = await findEmptyGroupReferences();
  const fingerprint = refs.map((r) => `${r.kind}|${r.where}|${r.group}`).join("\n");
  const last = (await query<{ fingerprint: string; day: string }>(
    `SELECT fingerprint, day::text FROM permission_health_log WHERE emailed ORDER BY day DESC LIMIT 1`
  ))[0];
  const changed = !last || last.fingerprint !== fingerprint;
  const weekOld = last && (Date.now() - new Date(last.day).getTime()) >= 7 * 86_400_000;
  const due = refs.length > 0 && (changed || weekOld);
  // Claim today's row first so only one server (PROD has several) sends.
  const claimed = await query<{ day: string }>(
    `INSERT INTO permission_health_log (day, fingerprint, emailed)
     VALUES ((now() AT TIME ZONE 'Africa/Maseru')::date, $1, $2)
     ON CONFLICT (day) DO NOTHING RETURNING day`,
    [fingerprint, due]
  );
  if (!claimed.length || !due) return { emailed: false, refs: refs.length };

  const to = ((await getStringSystemSetting(PERMISSION_HEALTH_EMAILS_KEY, DEFAULT_ALERT_EMAILS)) || DEFAULT_ALERT_EMAILS)
    .split(/[,;\s]+/).map((e) => e.trim()).filter(Boolean);
  const lines = describeEmptyGroups(refs);
  const text = [
    "Some FlowDesk permissions or workflow steps are given to a group that nobody is in, so they reach no one.",
    "This usually follows an org-structure change (a section or team renamed, moved or retired).",
    "",
    ...lines.map((l) => `- ${l}`),
    "",
    "Fix: in Roles & Permissions or Workflow Builder, replace the empty group with the one those people are in now.",
    "This email repeats weekly while any remain, and as soon as the list changes."
  ].join("\n");
  for (const address of to) {
    await sendDirectMail({ to: address, subject: `FlowDesk: ${refs.length} permission${refs.length === 1 ? "" : "s"} reach no one`, text });
  }
  logger.warn("permission_health_emailed", { refs: refs.length, to });
  return { emailed: true, refs: refs.length };
}

// The admin alert list (Settings: permission health alert emails), shared by
// other "something reaches no one" alerts such as a request with no route.
export async function adminAlertEmails(): Promise<string[]> {
  return ((await getStringSystemSetting(PERMISSION_HEALTH_EMAILS_KEY, DEFAULT_ALERT_EMAILS)) || DEFAULT_ALERT_EMAILS)
    .split(/[,;\s]+/).map((e) => e.trim()).filter(Boolean);
}

export function startPermissionHealthCheck() {
  if (started) return;
  started = true;
  const tick = async () => {
    try {
      await ensureSchema();
      await runPermissionHealthCheck();
    } catch (err) {
      logger.error("permission_health_check_failed", { error: serializeError(err) });
    }
  };
  setTimeout(() => void tick(), 90_000).unref?.();
  setInterval(() => void tick(), TICK_MS).unref?.();
}
