import crypto from "crypto";
import { query } from "../../lib/db.js";
import { env } from "../../config/env.js";
import { logger, serializeError } from "../../lib/logger.js";
import { getStringSystemSetting, setStringSystemSetting } from "../../lib/systemSettings.js";
import { renderChangeRequestFormPdf } from "../../lib/pdf/changeRequestFormPdf.js";
import type { PdfLetterhead } from "../../lib/pdf/genericPdfRenderer.js";
import { loadChangeRequestFormData } from "../custom-requests/change-form-pdf.js";
import { changeRequestReference } from "../custom-requests/change-collab.service.js";

// ---------------------------------------------------------------------
// Change Request archive (Settings > Document storage).
//
// 1. Every Change Request that reaches a chosen stage (default: Closed -
//    completed CRs only; Approved, Rejected, Cancelled can be ticked in
//    Settings) gets a fixed copy of its PDF, as it reads at that moment,
//    kept in FlowDesk's own database (cr_pdf_archive + stored_files) - so
//    the record exists even before, or without, SharePoint.
// 2. When SharePoint is connected, each copy is uploaded to a document
//    library: <folder>/<year>/<CR ref> - <title> - <Stage> <date>.pdf
//    (default site DT, Shared Documents, PMO/CR/FlowDesk - asked for by DT).
//
// The SharePoint account is either the admin's own Microsoft sign-in (a
// stop-gap, "user": FlowDesk keeps a refresh token, never a password) or an
// app account from IT ("app": client credentials, Sites.Selected). Switching
// is a settings change only.
//
// A worker (index.ts) runs every few minutes on both PROD servers: archive
// rows are unique per CR + stage, and uploads are claimed with SKIP LOCKED,
// so the two never do the same work twice.
// ---------------------------------------------------------------------

export const ARCHIVE_STAGES = ["APPROVED", "CLOSED", "REJECTED", "CANCELLED"] as const;
export type ArchiveStage = (typeof ARCHIVE_STAGES)[number];

const SETTINGS_KEY = "sharepoint_settings";
const OAUTH_STATE_KEY = "sharepoint_oauth_state";
const GRAPH = "https://graph.microsoft.com/v1.0";
const USER_SCOPES = "offline_access openid profile User.Read https://graph.microsoft.com/Sites.ReadWrite.All";
const MAX_ATTEMPTS = 8;

export type SharePointMode = "user" | "app";
type StoredSettings = {
  enabled: boolean;
  mode: SharePointMode;
  tenantId: string;
  clientId: string;
  clientSecretEnc: string | null;
  siteUrl: string;
  library: string;
  folder: string;
  stages: ArchiveStage[];
  user: { refreshTokenEnc: string; name: string | null; email: string | null; connectedAt: string } | null;
  siteId: string | null;
  driveId: string | null;
  driveWebUrl: string | null;
  lastTest: { ok: boolean; at: string; message: string } | null;
  updatedAt: string | null;
  updatedBy: string | null;
};

const DEFAULTS: StoredSettings = {
  enabled: false, mode: "user", tenantId: "", clientId: "", clientSecretEnc: null,
  siteUrl: "https://etlcols.sharepoint.com/sites/DT", library: "Documents", folder: "PMO/CR/FlowDesk", stages: ["CLOSED"],
  user: null, siteId: null, driveId: null, driveWebUrl: null, lastTest: null, updatedAt: null, updatedBy: null
};

// ---- secrets ----------------------------------------------------------
function cipherKey() {
  return crypto.createHash("sha256").update(`flowdesk-sharepoint:${env.JWT_SECRET}`).digest();
}
function encrypt(plain: string) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", cipherKey(), iv);
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}
function decrypt(stored: string | null | undefined): string | null {
  if (!stored) return null;
  try {
    const [v, iv, tag, data] = stored.split(":");
    if (v !== "v1") return null;
    const d = crypto.createDecipheriv("aes-256-gcm", cipherKey(), Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
  } catch {
    logger.warn("sharepoint_secret_unreadable");
    return null;
  }
}

// ---- settings ---------------------------------------------------------
export async function loadSettings(): Promise<StoredSettings> {
  const raw = await getStringSystemSetting(SETTINGS_KEY, null);
  if (!raw) return { ...DEFAULTS };
  try { return { ...DEFAULTS, ...JSON.parse(raw) }; } catch { return { ...DEFAULTS }; }
}
async function saveSettings(s: StoredSettings) {
  await setStringSystemSetting(SETTINGS_KEY, JSON.stringify(s));
  tokenCache = null;
}

/** What the admin screen sees - never a secret or token. */
export function publicSettings(s: StoredSettings) {
  const ready = !!(s.siteUrl && s.clientId && (s.mode === "app" ? s.tenantId && s.clientSecretEnc : s.user));
  return {
    enabled: s.enabled, mode: s.mode, tenantId: s.tenantId, clientId: s.clientId,
    hasClientSecret: !!s.clientSecretEnc, siteUrl: s.siteUrl, library: s.library, folder: s.folder, stages: s.stages,
    connectedUser: s.user ? { name: s.user.name, email: s.user.email, connectedAt: s.user.connectedAt } : null,
    driveWebUrl: s.driveWebUrl, lastTest: s.lastTest, updatedAt: s.updatedAt, ready
  };
}

export async function updateSettings(input: {
  enabled?: boolean; mode?: SharePointMode; tenantId?: string; clientId?: string; clientSecret?: string | null;
  siteUrl?: string; library?: string; folder?: string; stages?: string[];
}, actorName: string) {
  const s = await loadSettings();
  const before = JSON.stringify([s.mode, s.tenantId, s.clientId, s.siteUrl, s.library]);
  if (input.mode) s.mode = input.mode;
  if (input.tenantId !== undefined) s.tenantId = input.tenantId.trim();
  if (input.clientId !== undefined) s.clientId = input.clientId.trim();
  if (input.clientSecret !== undefined) s.clientSecretEnc = input.clientSecret ? encrypt(input.clientSecret.trim()) : null;
  if (input.library !== undefined) s.library = input.library.trim() || "Documents";
  if (input.folder !== undefined) s.folder = cleanFolder(input.folder) || "PMO/CR/FlowDesk";
  if (input.siteUrl !== undefined) {
    // A link copied from the browser while looking at the folder works too:
    // it gives the site, the library and the folder.
    const parsed = parseSharePointLink(input.siteUrl);
    s.siteUrl = parsed.siteUrl;
    if (parsed.library) s.library = parsed.library;
    if (parsed.folder) s.folder = cleanFolder(`${parsed.folder}/FlowDesk`);
  }
  if (input.stages) {
    const st = input.stages.filter((x): x is ArchiveStage => (ARCHIVE_STAGES as readonly string[]).includes(x));
    s.stages = st.length ? st : ["CLOSED"];
  }
  if (input.enabled !== undefined) s.enabled = input.enabled;
  // A different account, app or site: look the site and library up again.
  if (JSON.stringify([s.mode, s.tenantId, s.clientId, s.siteUrl, s.library]) !== before) {
    s.siteId = null; s.driveId = null; s.driveWebUrl = null; s.lastTest = null;
  }
  s.updatedAt = new Date().toISOString();
  s.updatedBy = actorName;
  await saveSettings(s);
  logger.info("sharepoint_settings_changed", { by: actorName, enabled: s.enabled, mode: s.mode, site: s.siteUrl });
  return publicSettings(s);
}

/** https://x.sharepoint.com/sites/DT/Shared%20Documents/Forms/AllItems.aspx?id=/sites/DT/Shared Documents/PMO/CR
 *  -> site https://x.sharepoint.com/sites/DT, library "Documents", folder "PMO/CR". */
export function parseSharePointLink(raw: string): { siteUrl: string; library: string | null; folder: string | null } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { siteUrl: raw.trim().replace(/\/+$/, ""), library: null, folder: null }; }
  const full = decodeURIComponent(u.searchParams.get("id") || u.searchParams.get("RootFolder") || u.pathname);
  const m = /^(\/(?:sites|teams)\/[^/]+)(?:\/([^/]+))?(?:\/(.*))?$/i.exec(full);
  if (!m) return { siteUrl: `${u.origin}${u.pathname.replace(/\/+$/, "")}`, library: null, folder: null };
  const site = `${u.origin}${m[1]}`;
  const libSeg = m[2] && !/\.aspx$/i.test(m[2]) ? m[2] : null;
  const library = libSeg ? (/^shared documents$/i.test(libSeg) ? "Documents" : libSeg) : null;
  const folder = (m[3] || "").replace(/^Forms(\/.*)?$/i, "").replace(/\/[^/]*\.aspx$/i, "").replace(/\/+$/, "") || null;
  return { siteUrl: site, library, folder };
}

export async function disconnectUser(actorName: string) {
  const s = await loadSettings();
  s.user = null;
  s.updatedAt = new Date().toISOString();
  s.updatedBy = actorName;
  await saveSettings(s);
  logger.info("sharepoint_user_disconnected", { by: actorName });
  return publicSettings(s);
}

// ---- Microsoft sign-in ------------------------------------------------
const authority = (tenant: string) => `https://login.microsoftonline.com/${encodeURIComponent(tenant || "organizations")}/oauth2/v2.0`;

/** Step 1 of "Connect with my Microsoft account": the URL to send the admin to. */
export async function startUserConnect(input: { redirectUri: string; returnTo: string; userId: string }) {
  const s = await loadSettings();
  if (!s.clientId) throw new Error("Enter the Application (client) ID first and save.");
  const state = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  await setStringSystemSetting(OAUTH_STATE_KEY, JSON.stringify({
    state, verifier, redirectUri: input.redirectUri, returnTo: input.returnTo, userId: input.userId,
    expires: Date.now() + 15 * 60_000
  }));
  const q = new URLSearchParams({
    client_id: s.clientId, response_type: "code", redirect_uri: input.redirectUri, response_mode: "query",
    scope: USER_SCOPES, state, code_challenge: challenge, code_challenge_method: "S256", prompt: "select_account"
  });
  return `${authority(s.tenantId)}/authorize?${q}`;
}

/** Step 2: Microsoft sends the admin back with a code. Returns where to send the browser next. */
export async function finishUserConnect(params: { code?: string; state?: string; error?: string; errorDescription?: string }) {
  const pending = JSON.parse((await getStringSystemSetting(OAUTH_STATE_KEY, null)) || "null");
  const back = (status: string, message?: string) => {
    const base = pending?.returnTo || env.APP_URL;
    const u = new URL(base);
    u.searchParams.set("sharepoint", status);
    if (message) u.searchParams.set("sharepoint_message", message.slice(0, 300));
    return u.toString();
  };
  if (!pending || !params.state || params.state !== pending.state || Date.now() > pending.expires) {
    return back("error", "The sign-in link expired or was already used - press Connect again.");
  }
  await setStringSystemSetting(OAUTH_STATE_KEY, null);
  if (params.error || !params.code) return back("error", params.errorDescription || params.error || "Microsoft didn't return a sign-in code.");

  const s = await loadSettings();
  const secret = decrypt(s.clientSecretEnc);
  const body = new URLSearchParams({
    client_id: s.clientId, grant_type: "authorization_code", code: params.code, redirect_uri: pending.redirectUri,
    code_verifier: pending.verifier, scope: USER_SCOPES, ...(secret ? { client_secret: secret } : {})
  });
  const r = await fetch(`${authority(s.tenantId)}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(20_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.refresh_token) {
    logger.warn("sharepoint_connect_failed", { status: r.status, error: j.error, description: String(j.error_description || "").slice(0, 300) });
    return back("error", microsoftError(j) || `Microsoft refused the sign-in (${r.status}).`);
  }
  const me: any = await fetch(`${GRAPH}/me?$select=displayName,mail,userPrincipalName`, { headers: { Authorization: `Bearer ${j.access_token}` }, signal: AbortSignal.timeout(15_000) })
    .then((x) => x.json()).catch(() => ({}));
  s.user = { refreshTokenEnc: encrypt(j.refresh_token), name: me.displayName ?? null, email: me.mail || me.userPrincipalName || null, connectedAt: new Date().toISOString() };
  s.mode = "user";
  s.siteId = null; s.driveId = null; s.driveWebUrl = null;
  await saveSettings(s);
  tokenCache = { token: j.access_token, expires: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 120_000 };
  logger.info("sharepoint_user_connected", { account: s.user.email });
  return back("connected");
}

function microsoftError(j: any): string {
  const code = String(j?.error_codes?.[0] ?? "");
  const d = String(j?.error_description || j?.error?.message || "").split("\r\n")[0];
  if (code === "7000215" || code === "7000218") return "The client secret is wrong or missing - paste the secret's Value (not its ID).";
  if (code === "50011" || code === "500113") return "The redirect URI isn't registered on the app - add the one shown in FlowDesk exactly.";
  if (code === "65001") return "Your organisation needs an admin to approve this app (consent).";
  if (code === "700016") return "Microsoft doesn't know that Application (client) ID in this tenant.";
  return d;
}

let tokenCache: { token: string; expires: number } | null = null;

async function accessToken(s: StoredSettings): Promise<string> {
  if (tokenCache && tokenCache.expires > Date.now()) return tokenCache.token;
  const secret = decrypt(s.clientSecretEnc);
  let body: URLSearchParams;
  if (s.mode === "app") {
    if (!s.tenantId || !s.clientId || !secret) throw new Error("The app account needs a tenant ID, client ID and client secret.");
    body = new URLSearchParams({ client_id: s.clientId, client_secret: secret, grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
  } else {
    const refresh = decrypt(s.user?.refreshTokenEnc);
    if (!refresh) throw new Error("No Microsoft account is connected - press Connect.");
    body = new URLSearchParams({ client_id: s.clientId, grant_type: "refresh_token", refresh_token: refresh, scope: USER_SCOPES, ...(secret ? { client_secret: secret } : {}) });
  }
  const r = await fetch(`${authority(s.tenantId)}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(20_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(microsoftError(j) || `Microsoft sign-in failed (${r.status}).`);
  // Microsoft hands out a new refresh token each time - keep the newest.
  if (s.mode === "user" && j.refresh_token && s.user) {
    const fresh = await loadSettings();
    if (fresh.user) { fresh.user.refreshTokenEnc = encrypt(j.refresh_token); await setStringSystemSetting(SETTINGS_KEY, JSON.stringify(fresh)); }
  }
  tokenCache = { token: j.access_token, expires: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 120_000 };
  return j.access_token;
}

async function graph(token: string, path: string, init: RequestInit = {}, timeoutMs = 30_000) {
  const r = await fetch(path.startsWith("http") ? path : `${GRAPH}${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs)
  });
  if (r.status === 204) return null;
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = j?.error?.message || `SharePoint answered ${r.status}`;
    const e: any = new Error(r.status === 403 ? `No permission on that SharePoint site (${msg}).` : r.status === 404 ? `Not found on SharePoint (${msg}).` : msg);
    e.status = r.status;
    throw e;
  }
  return j;
}

/** The site and document library from the settings, looked up once and remembered. */
async function resolveDrive(s: StoredSettings, token: string) {
  if (s.siteId && s.driveId) return { siteId: s.siteId, driveId: s.driveId, webUrl: s.driveWebUrl };
  let u: URL;
  try { u = new URL(s.siteUrl); } catch { throw new Error("The site URL should look like https://etl.sharepoint.com/sites/YourSite"); }
  const sitePath = u.pathname.replace(/\/+$/, "").replace(/\/(Shared%20Documents|Shared Documents|Forms)(\/.*)?$/i, "");
  const site = await graph(token, `/sites/${u.hostname}${sitePath && sitePath !== "/" ? `:${sitePath}` : ""}?$select=id,webUrl,displayName`);
  const drives = (await graph(token, `/sites/${site.id}/drives?$select=id,name,webUrl`))?.value || [];
  const want = s.library.trim().toLowerCase();
  const drive = drives.find((d: any) => d.name.toLowerCase() === want)
    || (["documents", "shared documents"].includes(want) ? drives.find((d: any) => /^(documents|shared documents)$/i.test(d.name)) : null);
  if (!drive) throw new Error(`No library called "${s.library}" on that site. Libraries there: ${drives.map((d: any) => d.name).join(", ") || "none"}.`);
  const fresh = await loadSettings();
  fresh.siteId = site.id; fresh.driveId = drive.id; fresh.driveWebUrl = drive.webUrl;
  await setStringSystemSetting(SETTINGS_KEY, JSON.stringify(fresh));
  return { siteId: site.id as string, driveId: drive.id as string, webUrl: drive.webUrl as string };
}

const encodePath = (p: string) => p.split("/").filter(Boolean).map(encodeURIComponent).join("/");

async function uploadFile(token: string, driveId: string, path: string, bytes: Buffer) {
  if (bytes.length <= 4 * 1024 * 1024) {
    return graph(token, `/drives/${driveId}/root:/${encodePath(path)}:/content?@microsoft.graph.conflictBehavior=replace`, {
      method: "PUT", headers: { "Content-Type": "application/pdf" }, body: new Uint8Array(bytes)
    }, 60_000);
  }
  const session = await graph(token, `/drives/${driveId}/root:/${encodePath(path)}:/createUploadSession`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } })
  });
  const chunk = 320 * 1024 * 30; // multiples of 320 KiB
  let last: any = null;
  for (let start = 0; start < bytes.length; start += chunk) {
    const part = bytes.subarray(start, Math.min(start + chunk, bytes.length));
    const r = await fetch(session.uploadUrl, {
      method: "PUT", headers: { "Content-Length": String(part.length), "Content-Range": `bytes ${start}-${start + part.length - 1}/${bytes.length}` },
      body: new Uint8Array(part), signal: AbortSignal.timeout(120_000)
    });
    if (!r.ok && r.status !== 202) throw new Error(`SharePoint upload failed (${r.status})`);
    last = await r.json().catch(() => null);
  }
  return last;
}

/** Settings > Test connection: sign in, find the site and library, write and remove a small file. */
export async function testConnection() {
  const s = await loadSettings();
  let result: { ok: boolean; message: string };
  try {
    tokenCache = null;
    const token = await accessToken(s);
    const fresh = await loadSettings();
    fresh.siteId = null; fresh.driveId = null;
    const { driveId, webUrl } = await resolveDrive(fresh, token);
    const testPath = `${cleanFolder(s.folder) || "PMO/CR/FlowDesk"}/FlowDesk connection test.txt`;
    const item = await graph(token, `/drives/${driveId}/root:/${encodePath(testPath)}:/content?@microsoft.graph.conflictBehavior=replace`, {
      method: "PUT", headers: { "Content-Type": "text/plain" }, body: `FlowDesk wrote this file at ${new Date().toISOString()} to check it can store documents here. It is removed straight away.`
    });
    await graph(token, `/drives/${driveId}/items/${item.id}`, { method: "DELETE" }).catch(() => {});
    result = { ok: true, message: `Connected. FlowDesk can write to ${webUrl}/${cleanFolder(s.folder)}.` };
  } catch (e: any) {
    result = { ok: false, message: String(e?.message || e).slice(0, 400) };
  }
  const after = await loadSettings();
  after.lastTest = { ...result, at: new Date().toISOString() };
  await setStringSystemSetting(SETTINGS_KEY, JSON.stringify(after));
  return { ...result, settings: publicSettings(after) };
}

// ---- archive ----------------------------------------------------------
export async function ensureArchiveSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS cr_pdf_archive (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      submission_id   uuid NOT NULL,
      reference       text NOT NULL,
      title           text,
      stage           text NOT NULL,
      stage_at        timestamptz,
      file_key        text NOT NULL,
      size_bytes      integer NOT NULL,
      sha256          text NOT NULL,
      created_at      timestamptz NOT NULL DEFAULT now(),
      sp_status       text NOT NULL DEFAULT 'PENDING',
      sp_path         text,
      sp_web_url      text,
      sp_item_id      text,
      sp_account      text,
      sp_attempts     integer NOT NULL DEFAULT 0,
      sp_next_try_at  timestamptz NOT NULL DEFAULT now(),
      sp_last_error   text,
      sp_uploaded_at  timestamptz,
      UNIQUE (submission_id, stage)
    )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_cr_pdf_archive_sp ON cr_pdf_archive (sp_status, sp_next_try_at)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_cr_pdf_archive_created ON cr_pdf_archive (created_at DESC)`);
}

function cleanFolder(f: string) {
  return String(f || "").split("/").map((p) => safeName(p)).filter(Boolean).join("/");
}
/** SharePoint refuses " * : < > ? / \ | and names ending in a dot or space. */
function safeName(s: string, max = 80) {
  return String(s || "").replace(/["*:<>?/\\|#%~&{}]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).replace(/[.\s]+$/, "");
}
const stageLabel = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

async function renderCrPdf(submissionId: string): Promise<Buffer> {
  const letterhead = (await query<PdfLetterhead>(`SELECT logo_path, logo_data, company_name, address_lines, contact_line, footer_confidentiality_text FROM pdf_letterhead_settings LIMIT 1`))[0] || {
    logo_path: null, logo_data: null, company_name: null, address_lines: [], contact_line: null, footer_confidentiality_text: null
  };
  const doc = renderChangeRequestFormPdf(letterhead, await loadChangeRequestFormData(submissionId));
  return new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    doc.on("data", (c: Buffer) => parts.push(c));
    doc.on("end", () => resolve(Buffer.concat(parts)));
    doc.on("error", reject);
    doc.end();
  });
}

/** Make the fixed copies for CRs that reached a stage with no copy yet. */
export async function archiveNewStages(limit = 25) {
  const stages = (await loadSettings()).stages;
  const due = await query<{ id: string; status: string; title: string | null; updated_at: Date }>(
    `SELECT s.id, s.status,
            NULLIF(left(regexp_replace(COALESCE(s.data->>'description_of_change', ''), '[[:space:]]+', ' ', 'g'), 60), '') AS title,
            COALESCE(CASE s.status WHEN 'CLOSED' THEN s.closed_at WHEN 'CANCELLED' THEN s.cancelled_at END, s.updated_at) AS updated_at
       FROM custom_request_submissions s
       JOIN custom_request_types t ON t.id = s.request_type_id AND t.code = 'CHANGE_REQUEST'
      WHERE s.status = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM cr_pdf_archive a WHERE a.submission_id = s.id AND a.stage = s.status)
      ORDER BY s.updated_at
      LIMIT $2`,
    [stages, limit]
  );
  let made = 0;
  for (const cr of due) {
    try {
      const bytes = await renderCrPdf(cr.id);
      const ref = changeRequestReference(cr.id);
      const sha = crypto.createHash("sha256").update(bytes).digest("hex");
      const key = `uploads/cr-archive/${ref}-${cr.status}-${sha.slice(0, 12)}.pdf`;
      await query(`INSERT INTO stored_files (key, bytes, size) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`, [key, bytes, bytes.length]);
      const inserted = await query(
        `INSERT INTO cr_pdf_archive (submission_id, reference, title, stage, stage_at, file_key, size_bytes, sha256)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (submission_id, stage) DO NOTHING RETURNING id`,
        [cr.id, ref, cr.title, cr.status, cr.updated_at, key, bytes.length, sha]
      );
      if (inserted.length) made++;
    } catch (err) {
      logger.warn("cr_archive_pdf_failed", { submission_id: cr.id, stage: cr.status, error: serializeError(err) });
    }
  }
  return made;
}

/** Upload stored copies that aren't on SharePoint yet (when it's switched on). */
export async function uploadPending(limit = 15) {
  const s = await loadSettings();
  if (!s.enabled || !publicSettings(s).ready) return { uploaded: 0, failed: 0, skipped: true };
  // Claim rows so the other server doesn't upload the same ones.
  const rows = await query<any>(
    `UPDATE cr_pdf_archive a SET sp_status = 'UPLOADING', sp_next_try_at = now() + interval '10 minutes'
      WHERE a.id IN (SELECT id FROM cr_pdf_archive
                      WHERE sp_status IN ('PENDING','FAILED') AND sp_next_try_at <= now() AND sp_attempts < $1
                      ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING a.*, (SELECT created_at FROM custom_request_submissions WHERE id = a.submission_id) AS cr_created_at`,
    [MAX_ATTEMPTS, limit]
  );
  if (!rows.length) return { uploaded: 0, failed: 0, skipped: false };
  let uploaded = 0, failed = 0;
  let token: string, driveId: string;
  try {
    token = await accessToken(s);
    driveId = (await resolveDrive(s, token)).driveId;
  } catch (err: any) {
    await query(`UPDATE cr_pdf_archive SET sp_status = 'FAILED', sp_last_error = $2, sp_next_try_at = now() + interval '30 minutes' WHERE id = ANY($1::uuid[])`,
      [rows.map((r) => r.id), String(err?.message || err).slice(0, 500)]);
    logger.warn("cr_archive_sharepoint_unavailable", { error: serializeError(err) });
    return { uploaded: 0, failed: rows.length, skipped: false };
  }
  const account = s.mode === "app" ? `app ${s.clientId}` : s.user?.email || "user";
  for (const row of rows) {
    try {
      const file = (await query<{ bytes: Buffer }>(`SELECT bytes FROM stored_files WHERE key = $1`, [row.file_key]))[0];
      if (!file) throw new Error("The stored copy is missing from the database.");
      const year = new Date(row.cr_created_at || row.created_at).getFullYear();
      const day = new Date(row.stage_at || row.created_at).toISOString().slice(0, 10);
      const name = safeName(`${row.reference}${row.title ? ` - ${row.title}` : ""}`, 110);
      const path = `${cleanFolder(s.folder)}/${year}/${name} - ${stageLabel(row.stage)} ${day}.pdf`;
      const item = await uploadFile(token, driveId, path, file.bytes);
      await query(
        `UPDATE cr_pdf_archive SET sp_status = 'UPLOADED', sp_path = $2, sp_web_url = $3, sp_item_id = $4, sp_account = $5,
                sp_uploaded_at = now(), sp_last_error = NULL, sp_attempts = sp_attempts + 1 WHERE id = $1`,
        [row.id, path, item?.webUrl ?? null, item?.id ?? null, account]
      );
      uploaded++;
    } catch (err: any) {
      failed++;
      // Back off: 5 min, 20 min, 1 h, 3 h ... then stop and show it as failed.
      const wait = [5, 20, 60, 180, 360, 720, 1440, 2880][Math.min(row.sp_attempts, 7)];
      await query(
        `UPDATE cr_pdf_archive SET sp_status = 'FAILED', sp_attempts = sp_attempts + 1, sp_last_error = $2,
                sp_next_try_at = now() + ($3 || ' minutes')::interval WHERE id = $1`,
        [row.id, String(err?.message || err).slice(0, 500), String(wait)]
      );
      if (err?.status === 401) tokenCache = null;
      logger.warn("cr_archive_upload_failed", { archive_id: row.id, reference: row.reference, error: serializeError(err) });
    }
  }
  if (uploaded || failed) logger.info("cr_archive_upload_cycle", { uploaded, failed });
  return { uploaded, failed, skipped: false };
}

let running = false;
export async function runArchiveCycle() {
  if (running) return;
  running = true;
  try {
    const made = await archiveNewStages();
    if (made) logger.info("cr_archive_copies_made", { made });
    await uploadPending();
  } catch (err) {
    logger.warn("cr_archive_cycle_failed", { error: serializeError(err) });
  } finally {
    running = false;
  }
}

// ---- admin list -------------------------------------------------------
export async function listArchive(input: { q: string; status: string; page: number; pageSize: number }) {
  const params = [input.q.trim(), input.status, input.pageSize, (input.page - 1) * input.pageSize];
  const where = `WITH _p AS (SELECT $1::text AS q, $2::text AS st, $3::int AS lim, $4::int AS off),
    f AS (SELECT a.* FROM cr_pdf_archive a, _p
           WHERE (_p.q = '' OR a.reference ILIKE '%' || _p.q || '%' OR a.title ILIKE '%' || _p.q || '%')
             AND (_p.st = 'all' OR a.sp_status = _p.st OR (_p.st = 'PENDING' AND a.sp_status = 'UPLOADING')))`;
  const [rows, totals, counts] = await Promise.all([
    query<any>(`${where} SELECT id, submission_id, reference, title, stage, stage_at, size_bytes, sha256, created_at,
                       sp_status, sp_path, sp_web_url, sp_account, sp_attempts, sp_last_error, sp_uploaded_at
                  FROM f ORDER BY created_at DESC, id LIMIT (SELECT lim FROM _p) OFFSET (SELECT off FROM _p)`, params),
    query<{ n: number }>(`${where} SELECT count(*)::int AS n FROM f`, params),
    query<{ sp_status: string; n: number }>(`SELECT sp_status, count(*)::int AS n FROM cr_pdf_archive GROUP BY sp_status`)
  ]);
  const c: Record<string, number> = { all: 0, PENDING: 0, UPLOADED: 0, FAILED: 0 };
  for (const r of counts) { const k = r.sp_status === "UPLOADING" ? "PENDING" : r.sp_status; c[k] = (c[k] || 0) + Number(r.n); c.all += Number(r.n); }
  return { items: rows, total: totals[0]?.n ?? 0, page: input.page, pageSize: input.pageSize, counts: c };
}

export async function archiveFile(id: string) {
  const row = (await query<any>(`SELECT a.reference, a.stage, a.file_key, f.bytes FROM cr_pdf_archive a JOIN stored_files f ON f.key = a.file_key WHERE a.id = $1`, [id]))[0];
  return row ? { name: `${row.reference} - ${stageLabel(row.stage)}.pdf`, bytes: row.bytes as Buffer } : null;
}

export async function retryArchive(ids: string[] | "failed") {
  const rows = ids === "failed"
    ? await query(`UPDATE cr_pdf_archive SET sp_status = 'PENDING', sp_attempts = 0, sp_next_try_at = now() WHERE sp_status = 'FAILED' RETURNING id`)
    : await query(`UPDATE cr_pdf_archive SET sp_status = 'PENDING', sp_attempts = 0, sp_next_try_at = now() WHERE id = ANY($1::uuid[]) AND sp_status <> 'UPLOADING' RETURNING id`, [ids]);
  return rows.length;
}
