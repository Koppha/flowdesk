import { useEffect, useState, type CSSProperties } from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, CloudUpload, ExternalLink, Eye, Link2, Loader2, LogOut, RefreshCw, XCircle } from "lucide-react";
import { API, api, openBlobInNewTab } from "../api";

// Settings > Document storage (SharePoint), admins only: where completed
// Change Request PDFs are kept, which Microsoft account FlowDesk uses, and
// every stored copy. Backend: modules/sharepoint.

type Settings = {
  enabled: boolean; mode: "user" | "app"; tenantId: string; clientId: string; hasClientSecret: boolean;
  siteUrl: string; library: string; folder: string; stages: string[];
  connectedUser: { name: string | null; email: string | null; connectedAt: string } | null;
  driveWebUrl: string | null; lastTest: { ok: boolean; at: string; message: string } | null; updatedAt: string | null; ready: boolean;
};
type Row = {
  id: string; reference: string; title: string | null; stage: string; stage_at: string | null; size_bytes: number; created_at: string;
  sp_status: "PENDING" | "UPLOADING" | "UPLOADED" | "FAILED"; sp_path: string | null; sp_web_url: string | null; sp_account: string | null;
  sp_attempts: number; sp_last_error: string | null; sp_uploaded_at: string | null; sha256: string;
};
type ArchivePage = { items: Row[]; total: number; page: number; pageSize: number; counts: Record<string, number> };

const STAGES = [
  { key: "CLOSED", label: "Closed (completed)" },
  { key: "APPROVED", label: "Approved" },
  { key: "REJECTED", label: "Rejected" },
  { key: "CANCELLED", label: "Cancelled" }
];

const label: CSSProperties = { fontSize: 11.5, fontWeight: 600, color: "var(--muted)", marginBottom: 4, display: "block" };
const input: CSSProperties = { width: "100%", boxSizing: "border-box", padding: "7px 10px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", fontSize: 12.5 };
const btn: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 12px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", cursor: "pointer", fontSize: 12, fontWeight: 600 };
const primary: CSSProperties = { ...btn, background: "#1d4ed8", color: "#fff", border: "1px solid #1d4ed8" };
const th: CSSProperties = { padding: "8px 10px", fontSize: 11, fontWeight: 600, color: "var(--muted)", textTransform: "uppercase", textAlign: "left", borderBottom: "1px solid var(--border)", background: "var(--surface-soft)", whiteSpace: "nowrap" };
const td: CSSProperties = { padding: "8px 10px", fontSize: 12.5, borderBottom: "1px solid var(--border)", verticalAlign: "top" };
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "–");

// Read when the app loads - other parts of the app tidy the address bar
// before this section is opened.
// The note about how the sign-in went stays until the admin does something
// else here (the section can be rebuilt while the page loads).
const returnParams = new URLSearchParams(window.location.search);
/** True when this page load is Microsoft sending the admin back (App opens Settings). */
export const cameBackFromSharePoint = returnParams.has("sharepoint");
let returnNote: { ok: boolean; text: string } | null = (() => {
  const back = returnParams.get("sharepoint");
  if (!back) return null;
  const u = new URL(window.location.href);
  u.searchParams.delete("sharepoint"); u.searchParams.delete("sharepoint_message");
  window.history.replaceState(window.history.state, "", u);
  return back === "connected"
    ? { ok: true, text: "Microsoft account connected. Press Test connection to check FlowDesk can write to the folder." }
    : { ok: false, text: returnParams.get("sharepoint_message") || "The Microsoft sign-in didn't finish." };
})();

// Where Microsoft sends the browser back after sign-in, as this browser reaches the API.
const callbackUrl = () => new URL(`${API}/sharepoint/callback`, window.location.origin).toString();

function StatusPill({ s }: { s: Row["sp_status"] }) {
  const look = s === "UPLOADED" ? ["#ecfdf5", "#047857", "On SharePoint"] : s === "FAILED" ? ["#fef2f2", "#b91c1c", "Failed"] : ["#fffbeb", "#b45309", s === "UPLOADING" ? "Uploading" : "Waiting"];
  return <span style={{ padding: "2px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600, background: look[0], color: look[1], whiteSpace: "nowrap" }}>{look[2]}</span>;
}

export default function SharePointStorageCard() {
  const [s, setS] = useState<Settings | null>(null);
  const [form, setForm] = useState<Partial<Settings> & { clientSecret?: string }>({});
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [msg, setMsgRaw] = useState<{ ok: boolean; text: string } | null>(returnNote);
  const setMsg = (m: { ok: boolean; text: string } | null) => { returnNote = null; setMsgRaw(m); };

  const [arch, setArch] = useState<ArchivePage | null>(null);
  const [status, setStatus] = useState("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [running, setRunning] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    api.sharepointSettings().then((r: Settings) => { setS(r); setForm({}); }).catch((e: any) => setMsg({ ok: false, text: e.message }));
  }, []);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api.sharepointArchive({ q, status, page, pageSize: 10 }).then((r: ArchivePage) => live && setArch(r)).catch(() => {});
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q, status, page, reload]);

  if (!s) return <div style={{ fontSize: 12.5, color: msg ? "#dc2626" : "var(--muted)" }}>{msg?.text || "Loading…"}</div>;
  const v = { ...s, ...form } as Settings & { clientSecret?: string };
  const dirty = Object.keys(form).length > 0;
  const set = (patch: Partial<Settings> & { clientSecret?: string }) => setForm((f) => ({ ...f, ...patch }));

  async function save(extra: Partial<Settings> = {}) {
    setSaving(true); setMsg(null);
    try {
      const body: any = { ...form, ...extra };
      if (body.clientSecret === "") delete body.clientSecret;
      const r = await api.saveSharepointSettings(body);
      setS(r); setForm({});
      setMsg({ ok: true, text: "Saved." });
      return r as Settings;
    } catch (e: any) {
      setMsg({ ok: false, text: e.message }); return null;
    } finally { setSaving(false); }
  }
  async function connect() {
    if (dirty && !(await save())) return;
    try {
      const { url } = await api.sharepointConnect({ redirectUri: callbackUrl(), returnTo: window.location.origin + window.location.pathname });
      window.location.href = url;
    } catch (e: any) { setMsg({ ok: false, text: e.message }); }
  }
  async function test() {
    if (dirty && !(await save())) return;
    setTesting(true); setMsg(null);
    try {
      const r = await api.sharepointTest();
      setS(r.settings);
      setMsg({ ok: r.ok, text: r.message });
    } catch (e: any) { setMsg({ ok: false, text: e.message }); } finally { setTesting(false); }
  }
  async function runNow() {
    setRunning(true);
    try { await api.sharepointRun(); setReload((n) => n + 1); } catch (e: any) { setMsg({ ok: false, text: e.message }); } finally { setRunning(false); }
  }

  const counts = arch?.counts ?? {};
  const pages = arch ? Math.max(1, Math.ceil(arch.total / arch.pageSize)) : 1;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ fontSize: 12.5, color: "var(--muted)", lineHeight: 1.5 }}>
        When a Change Request is completed, FlowDesk keeps a fixed copy of its PDF, as it reads at that moment, in its own database.
        When SharePoint is switched on, each copy is also uploaded to <b style={{ color: "var(--text)" }}>{v.siteUrl || "the site"}</b> › {v.library === "Documents" ? "Shared Documents" : v.library} › <b style={{ color: "var(--text)" }}>{v.folder}</b> › year.
      </div>

      {/* Switch */}
      <label style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 9, background: s.enabled ? "#ecfdf5" : "var(--surface-soft)", cursor: s.ready ? "pointer" : "not-allowed" }}>
        <input type="checkbox" checked={s.enabled} disabled={!s.ready || saving} onChange={(e) => void save({ enabled: e.target.checked })} style={{ width: 16, height: 16, minHeight: 0 }} />
        <span style={{ fontSize: 13 }}>
          <b>Upload to SharePoint</b>
          <span style={{ display: "block", fontSize: 11.5, color: "var(--muted)" }}>
            {s.ready ? (s.enabled ? "On - new copies are uploaded within 5 minutes." : "Off - copies are kept in FlowDesk only.") : "Set up the account and site below first."}
          </span>
        </span>
      </label>

      {/* Account */}
      <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ fontWeight: 700, fontSize: 13 }}>Microsoft account FlowDesk uses</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {([["user", "My Microsoft sign-in (for now)"], ["app", "App account from IT"]] as const).map(([k, l]) => (
            <button key={k} type="button" onClick={() => set({ mode: k })}
              style={{ ...btn, ...(v.mode === k ? { background: "#eff6ff", color: "#1d4ed8", border: "1px solid #3b82f6" } : {}) }}>{l}</button>
          ))}
        </div>
        <div style={{ fontSize: 11.5, color: "var(--muted)", lineHeight: 1.5 }}>
          {v.mode === "user"
            ? <>You sign in on Microsoft's own page; FlowDesk never sees your password, only a token that can read and write SharePoint. Files show as created by you. Needs an app registration (Entra ID › App registrations) with platform <b>Web</b>, redirect URI <code style={{ userSelect: "all" }}>{callbackUrl()}</code>, a client secret, and the delegated permission <b>Sites.ReadWrite.All</b>.</>
            : <>IT's app registration with the application permission <b>Sites.Selected</b> (admin consent) and write access granted on the site. Nobody's personal account is involved; files show as created by the app.</>}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
          <div><span style={label}>Directory (tenant) ID{v.mode === "user" ? " - optional" : ""}</span><input style={input} value={v.tenantId} onChange={(e) => set({ tenantId: e.target.value })} placeholder="xxxxxxxx-xxxx-…" /></div>
          <div><span style={label}>Application (client) ID</span><input style={input} value={v.clientId} onChange={(e) => set({ clientId: e.target.value })} placeholder="xxxxxxxx-xxxx-…" /></div>
          <div>
            <span style={label}>Client secret (the Value){s.hasClientSecret ? " - saved" : ""}</span>
            <input style={input} type="password" autoComplete="new-password" value={form.clientSecret ?? ""} onChange={(e) => set({ clientSecret: e.target.value })} placeholder={s.hasClientSecret ? "•••••••• (leave empty to keep)" : "Paste the secret's Value"} />
          </div>
        </div>
        {v.mode === "user" && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            {s.connectedUser ? (
              <>
                <span style={{ fontSize: 12.5, display: "inline-flex", alignItems: "center", gap: 6 }}><CheckCircle2 size={14} color="#059669" /> Connected as <b>{s.connectedUser.name || s.connectedUser.email}</b> {s.connectedUser.email ? `(${s.connectedUser.email})` : ""} since {when(s.connectedUser.connectedAt)}</span>
                <button type="button" style={btn} onClick={() => void connect()}><Link2 size={13} /> Reconnect</button>
                <button type="button" style={{ ...btn, color: "#b91c1c" }} onClick={() => void api.sharepointDisconnect().then((r: Settings) => { setS(r); setMsg({ ok: true, text: "Disconnected - uploads stop until an account is connected again." }); })}><LogOut size={13} /> Disconnect</button>
              </>
            ) : (
              <button type="button" style={primary} disabled={!v.clientId} onClick={() => void connect()}><Link2 size={13} /> Connect with my Microsoft account</button>
            )}
          </div>
        )}
      </div>

      {/* Where */}
      <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 14, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ fontWeight: 700, fontSize: 13 }}>Where and what</div>
        <div><span style={label}>SharePoint site (or paste the link of the folder from your browser)</span><input style={input} value={v.siteUrl} onChange={(e) => set({ siteUrl: e.target.value })} placeholder="https://etlcols.sharepoint.com/sites/DT" /></div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
          <div><span style={label}>Library</span><input style={input} value={v.library} onChange={(e) => set({ library: e.target.value })} placeholder="Documents" /></div>
          <div><span style={label}>Folder</span><input style={input} value={v.folder} onChange={(e) => set({ folder: e.target.value })} placeholder="PMO/CR/FlowDesk" /></div>
        </div>
        <div>
          <span style={label}>Keep a copy when a Change Request is</span>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
            {STAGES.map((st) => (
              <label key={st.key} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, cursor: "pointer" }}>
                <input type="checkbox" style={{ minHeight: 0 }} checked={v.stages.includes(st.key)}
                  onChange={(e) => set({ stages: e.target.checked ? [...v.stages, st.key] : v.stages.filter((x) => x !== st.key) })} />
                {st.label}
              </label>
            ))}
          </div>
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button type="button" style={{ ...primary, opacity: dirty ? 1 : 0.55 }} disabled={!dirty || saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
        <button type="button" style={btn} disabled={testing} onClick={() => void test()}>{testing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Test connection</button>
        {s.driveWebUrl && <a href={s.driveWebUrl} target="_blank" rel="noreferrer" style={{ ...btn, textDecoration: "none" }}><ExternalLink size={13} /> Open the library</a>}
        {s.lastTest && <span style={{ fontSize: 11.5, color: s.lastTest.ok ? "#047857" : "#b91c1c" }}>Last test {when(s.lastTest.at)}: {s.lastTest.ok ? "OK" : "failed"}</span>}
      </div>
      {msg && (
        <div style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12.5, padding: "9px 12px", borderRadius: 8, background: msg.ok ? "#ecfdf5" : "#fef2f2", color: msg.ok ? "#065f46" : "#991b1b", border: `1px solid ${msg.ok ? "#a7f3d0" : "#fecaca"}` }}>
          {msg.ok ? <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: 1 }} /> : <XCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />} {msg.text}
        </div>
      )}

      {/* Stored copies */}
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
          <div style={{ fontWeight: 700, fontSize: 13, marginRight: 6 }}>Stored copies</div>
          {[["all", "All"], ["UPLOADED", "On SharePoint"], ["PENDING", "Waiting"], ["FAILED", "Failed"]].map(([k, l]) => (
            <button key={k} type="button" onClick={() => { setStatus(k); setPage(1); }}
              style={{ ...btn, padding: "4px 10px", borderRadius: 999, ...(status === k ? { background: "#eff6ff", color: "#1d4ed8", border: "1px solid #3b82f6" } : {}) }}>
              {l} <span style={{ color: "var(--muted)", fontWeight: 500 }}>{counts[k] ?? 0}</span>
            </button>
          ))}
          <input style={{ ...input, width: 200, marginLeft: "auto" }} value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Search CHG- or title" />
          <button type="button" style={btn} disabled={running} onClick={() => void runNow()} title="Make copies and upload now instead of waiting up to 5 minutes">
            {running ? <Loader2 size={13} className="spin" /> : <CloudUpload size={13} />} Run now
          </button>
          {(counts.FAILED ?? 0) > 0 && <button type="button" style={btn} onClick={() => void api.sharepointRetry("failed").then(() => setReload((n) => n + 1))}><RefreshCw size={13} /> Retry failed</button>}
        </div>
        <div style={{ border: "1px solid var(--border)", borderRadius: 10, overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>{["Change Request", "Stage", "Copy made", "SharePoint", ""].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
            <tbody>
              {arch?.items.map((r) => (
                <tr key={r.id}>
                  <td style={{ ...td, maxWidth: 320 }}>
                    <div style={{ fontWeight: 600 }}>{r.reference}</div>
                    <div style={{ fontSize: 11.5, color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.title || "–"}</div>
                  </td>
                  <td style={td}>{r.stage.charAt(0) + r.stage.slice(1).toLowerCase()}<div style={{ fontSize: 11.5, color: "var(--muted)" }}>{when(r.stage_at)}</div></td>
                  <td style={td}>{when(r.created_at)}<div style={{ fontSize: 11, color: "var(--muted)" }} title={`SHA-256 ${r.sha256}`}>{Math.round(r.size_bytes / 1024)} KB · {r.sha256.slice(0, 10)}…</div></td>
                  <td style={{ ...td, maxWidth: 320 }}>
                    <StatusPill s={r.sp_status} />
                    {r.sp_status === "UPLOADED" && <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 3 }}>{when(r.sp_uploaded_at)} by {r.sp_account}</div>}
                    {r.sp_status === "FAILED" && <div style={{ fontSize: 11, color: "#b91c1c", marginTop: 3 }}>{r.sp_last_error} (tried {r.sp_attempts}×)</div>}
                  </td>
                  <td style={{ ...td, textAlign: "right", whiteSpace: "nowrap" }}>
                    <button type="button" style={{ ...btn, padding: "4px 9px" }} onClick={() => void openBlobInNewTab(() => api.sharepointArchiveFile(r.id))}><Eye size={12} /> PDF</button>
                    {r.sp_web_url && <a href={r.sp_web_url} target="_blank" rel="noreferrer" style={{ ...btn, padding: "4px 9px", marginLeft: 6, textDecoration: "none" }}><ExternalLink size={12} /> SharePoint</a>}
                    {r.sp_status === "FAILED" && <button type="button" style={{ ...btn, padding: "4px 9px", marginLeft: 6 }} onClick={() => void api.sharepointRetry([r.id]).then(() => setReload((n) => n + 1))}>Retry</button>}
                  </td>
                </tr>
              ))}
              {arch && arch.items.length === 0 && (
                <tr><td colSpan={5} style={{ ...td, textAlign: "center", color: "var(--muted)", padding: 24 }}>
                  {q || status !== "all" ? "Nothing here." : "No copies yet - one is made within 5 minutes of a Change Request being completed."}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
        {arch && arch.total > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, fontSize: 12, color: "var(--muted)" }}>
            Showing {(arch.page - 1) * arch.pageSize + 1}–{Math.min(arch.total, arch.page * arch.pageSize)} of {arch.total}
            <span style={{ marginLeft: "auto", display: "inline-flex", gap: 4, alignItems: "center" }}>
              <button type="button" style={{ ...btn, padding: "4px 8px" }} disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft size={13} /></button>
              Page {page} of {pages}
              <button type="button" style={{ ...btn, padding: "4px 8px" }} disabled={page >= pages} onClick={() => setPage(page + 1)}><ChevronRight size={13} /></button>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
