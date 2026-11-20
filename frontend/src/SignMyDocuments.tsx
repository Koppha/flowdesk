import { useEffect, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight, Eye, ExternalLink, FileSignature, Search, Send, CheckCircle2, Clock, XCircle } from "lucide-react";
import { api, openBlobInNewTab } from "./api";

// Sign a Document > "Signed by me" and "Sent for signing": the person's own
// documents, filtered by Complete / Waiting / Rejected, searchable and
// paginated. Data from GET /signatures/my-documents (signatures.service.ts
// listMyDocuments).

type Signer = { name: string; status: "PENDING" | "SIGNED" | "REJECTED"; actedAt: string | null };
type Item = {
  kind: "QUICK" | "ROUTED";
  id: string;
  title: string;
  verificationCode: string;
  fileName: string | null;
  state: "complete" | "pending" | "rejected";
  status: string;
  createdByName: string | null;
  createdByMe: boolean;
  sentAt: string | null;
  mySignedAt: string | null;
  finishedAt: string | null;
  steps: number;
  signedSteps: number;
  signers: Signer[];
  waitingOn: string | null;
  waitingSince: string | null;
  isMyTurn: boolean;
  rejectedBy: string | null;
  rejectReason: string | null;
};
type Page = { items: Item[]; total: number; page: number; pageSize: number; counts: { all: number; complete: number; pending: number; rejected: number } };
type State = "all" | "complete" | "pending" | "rejected";

const PAGE_SIZES = [10, 25, 50];

const th: CSSProperties = { padding: "10px 12px", fontWeight: 600, fontSize: 11.5, color: "var(--muted)", textTransform: "uppercase", letterSpacing: 0.3, borderBottom: "1px solid var(--border)", whiteSpace: "nowrap", textAlign: "left", background: "var(--surface-soft)" };
const td: CSSProperties = { padding: "11px 12px", borderBottom: "1px solid var(--border)", verticalAlign: "middle", fontSize: 12.5 };
const iconBtn: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--surface)", color: "var(--text)", cursor: "pointer", fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" };

function when(iso: string | null) {
  if (!iso) return "–";
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) + ", " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
function ago(iso: string | null) {
  if (!iso) return "";
  const h = (Date.now() - Date.parse(iso)) / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

function StatusBadge({ item }: { item: Item }) {
  const look = item.state === "complete"
    ? { bg: "#ecfdf5", fg: "#047857", border: "#a7f3d0", icon: <CheckCircle2 size={12} />, text: item.kind === "QUICK" ? "Signed" : "Fully signed" }
    : item.state === "rejected"
    ? { bg: "#fef2f2", fg: "#b91c1c", border: "#fecaca", icon: <XCircle size={12} />, text: "Rejected" }
    : item.isMyTurn
    ? { bg: "#eff6ff", fg: "#1d4ed8", border: "#bfdbfe", icon: <FileSignature size={12} />, text: "Your turn" }
    : { bg: "#fffbeb", fg: "#b45309", border: "#fde68a", icon: <Clock size={12} />, text: "In progress" };
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 9px", borderRadius: 999, fontSize: 11.5, fontWeight: 600, background: look.bg, color: look.fg, border: `1px solid ${look.border}`, whiteSpace: "nowrap" }}>
      {look.icon} {look.text}
    </span>
  );
}

// One dot per signer on the route, in order: green signed, red rejected,
// amber the one it's waiting on, grey still to come.
function Progress({ item }: { item: Item }) {
  if (item.kind === "QUICK") return <span style={{ color: "var(--muted)" }}>Only you</span>;
  if (!item.steps) {
    return <span style={{ color: "var(--muted)" }}>{item.state === "complete" ? "Finished by sender" : "Open - anyone with the link"}</span>;
  }
  const waitingIndex = item.signers.findIndex((s) => s.status === "PENDING");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 150 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        {item.signers.map((s, i) => {
          const color = s.status === "SIGNED" ? "#10b981" : s.status === "REJECTED" ? "#ef4444" : item.state === "pending" && i === waitingIndex ? "#f59e0b" : "var(--border)";
          const label = `${i + 1}. ${s.name} - ${s.status === "SIGNED" ? `signed ${when(s.actedAt)}` : s.status === "REJECTED" ? `rejected ${when(s.actedAt)}` : item.state === "pending" && i === waitingIndex ? "waiting" : "to sign"}`;
          return <span key={i} title={label} style={{ width: 22, height: 6, borderRadius: 3, background: color }} />;
        })}
        <span style={{ marginLeft: 6, fontSize: 11.5, color: "var(--muted)", whiteSpace: "nowrap" }}>{item.signedSteps} of {item.steps}</span>
      </div>
      {item.state === "pending" && item.waitingOn && (
        <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
          Waiting on <b style={{ color: "var(--text)" }}>{item.isMyTurn ? "you" : item.waitingOn}</b>{item.waitingSince ? ` · ${ago(item.waitingSince)}` : ""}
        </div>
      )}
      {item.state === "rejected" && item.rejectedBy && (
        <div style={{ fontSize: 11.5, color: "#b91c1c" }} title={item.rejectReason || undefined}>
          Rejected by {item.rejectedBy}{item.rejectReason ? `: ${item.rejectReason.length > 40 ? item.rejectReason.slice(0, 40) + "…" : item.rejectReason}` : ""}
        </div>
      )}
    </div>
  );
}

function Pager({ page, pageSize, total, onPage, onPageSize }: { page: number; pageSize: number; total: number; onPage: (p: number) => void; onPageSize: (n: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total ? (page - 1) * pageSize + 1 : 0;
  const to = Math.min(total, page * pageSize);
  // First, last, and two either side of the current page.
  const nums: (number | "…")[] = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 1) nums.push(p);
    else if (nums[nums.length - 1] !== "…") nums.push("…");
  }
  const btn = (active: boolean): CSSProperties => ({ minWidth: 30, height: 30, padding: "0 8px", border: active ? "1px solid #3b82f6" : "1px solid var(--border)", borderRadius: 6, background: active ? "#eff6ff" : "var(--surface)", color: active ? "#1d4ed8" : "var(--text)", cursor: "pointer", fontSize: 12, fontWeight: 600, display: "inline-flex", alignItems: "center", justifyContent: "center" });
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "12px 4px 0" }}>
      <span style={{ fontSize: 12, color: "var(--muted)" }}>Showing {from}–{to} of {total}</span>
      <label style={{ fontSize: 12, color: "var(--muted)", display: "flex", alignItems: "center", gap: 6 }}>
        Rows
        <select value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))} style={{ padding: "4px 6px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", fontSize: 12, minHeight: 0 }}>
          {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <div style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
        <button type="button" aria-label="Previous page" style={{ ...btn(false), opacity: page <= 1 ? 0.45 : 1 }} disabled={page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft size={14} /></button>
        {nums.map((n, i) => n === "…"
          ? <span key={`g${i}`} style={{ alignSelf: "center", color: "var(--muted)", fontSize: 12, padding: "0 2px" }}>…</span>
          : <button key={n} type="button" style={btn(n === page)} onClick={() => onPage(n)}>{n}</button>)}
        <button type="button" aria-label="Next page" style={{ ...btn(false), opacity: page >= pages ? 0.45 : 1 }} disabled={page >= pages} onClick={() => onPage(page + 1)}><ChevronRight size={14} /></button>
      </div>
    </div>
  );
}

export default function SignMyDocuments({ view, onOpen }: { view: "signed" | "sent"; onOpen: (id: string) => void }) {
  const [state, setState] = useState<State>("all");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [data, setData] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Type, pause, then search - and back to page 1.
  useEffect(() => {
    const t = setTimeout(() => { setQ(search.trim()); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    api.myDocuments({ view, state, q, page, pageSize })
      .then((r: Page) => {
        if (!live) return;
        // Deleted or finished documents can shrink the list under the current page.
        const last = Math.max(1, Math.ceil(r.total / r.pageSize));
        if (page > last) { setPage(last); return; }
        setData(r);
      })
      .catch((e: any) => live && setError(e?.message || "Couldn't load your documents."))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [view, state, q, page, pageSize]);

  const counts = data?.counts ?? { all: 0, complete: 0, pending: 0, rejected: 0 };
  const chips: { key: State; label: string; n: number }[] = [
    { key: "all", label: "All", n: counts.all },
    { key: "complete", label: view === "signed" ? "Complete" : "Fully signed", n: counts.complete },
    { key: "pending", label: "Not yet complete", n: counts.pending },
    { key: "rejected", label: "Rejected", n: counts.rejected }
  ];

  const viewPdf = (item: Item) => void openBlobInNewTab(() => (item.kind === "QUICK" ? api.signatureFileBlob(item.id) : api.signableDocumentFileBlob(item.id))).catch((e: any) => alert(e?.message || "Couldn't open the PDF."));

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {chips.map((c) => (
            <button key={c.key} type="button" onClick={() => { setState(c.key); setPage(1); }}
              style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 12px", borderRadius: 999, fontSize: 12, fontWeight: 600, cursor: "pointer",
                border: state === c.key ? "1px solid #3b82f6" : "1px solid var(--border)", background: state === c.key ? "#eff6ff" : "var(--surface)", color: state === c.key ? "#1d4ed8" : "var(--text)" }}>
              {c.label}
              <span style={{ padding: "0 7px", borderRadius: 999, fontSize: 11, background: state === c.key ? "#dbeafe" : "var(--surface-soft)", color: state === c.key ? "#1d4ed8" : "var(--muted)" }}>{c.n}</span>
            </button>
          ))}
        </div>
        <div style={{ marginLeft: "auto", position: "relative", flex: "0 1 280px" }}>
          <Search size={14} style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--muted)" }} />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={view === "signed" ? "Search title, code or sender" : "Search title or code"}
            style={{ width: "100%", boxSizing: "border-box", padding: "7px 10px 7px 30px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", fontSize: 12.5 }} />
        </div>
      </div>

      <div style={{ border: "1px solid var(--border)", borderRadius: 10, overflowX: "auto", background: "var(--surface)" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={th}>Document</th>
              {view === "signed" ? <th style={th}>From</th> : null}
              <th style={th}>{view === "signed" ? "I signed" : "Sent"}</th>
              <th style={th}>Signers</th>
              <th style={th}>Status</th>
              <th style={th}>{view === "signed" ? "Completed" : "Finished"}</th>
              <th style={{ ...th, textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody style={{ opacity: loading && data ? 0.55 : 1, transition: "opacity .15s" }}>
            {data?.items.map((item) => (
              <tr key={`${item.kind}-${item.id}`}>
                <td style={{ ...td, maxWidth: 320 }}>
                  <div style={{ fontWeight: 600, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={item.title}>{item.title}</div>
                  <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    <span style={{ fontFamily: "ui-monospace, monospace" }}>{item.verificationCode}</span>
                    {item.fileName ? ` · ${item.fileName}` : ""}
                  </div>
                </td>
                {view === "signed" ? (
                  <td style={{ ...td, whiteSpace: "nowrap" }}>
                    {item.kind === "QUICK"
                      ? <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><FileSignature size={13} color="#3b82f6" /> Quick Sign</span>
                      : <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><Send size={12} color="#7c3aed" /> {item.createdByMe ? "You" : item.createdByName}</span>}
                  </td>
                ) : null}
                <td style={{ ...td, whiteSpace: "nowrap" }}>{when(view === "signed" ? item.mySignedAt : item.sentAt)}</td>
                <td style={td}><Progress item={item} /></td>
                <td style={td}><StatusBadge item={item} /></td>
                <td style={{ ...td, whiteSpace: "nowrap", color: item.finishedAt ? "var(--text)" : "var(--muted)" }}>{item.state === "complete" ? when(item.finishedAt) : "–"}</td>
                <td style={{ ...td, textAlign: "right" }}>
                  <div style={{ display: "inline-flex", gap: 6 }}>
                    <button type="button" style={iconBtn} onClick={() => viewPdf(item)} title="Open the PDF in a new tab"><Eye size={13} /> PDF</button>
                    {item.kind === "ROUTED" && (
                      <button type="button" style={{ ...iconBtn, ...(item.isMyTurn ? { background: "#1d4ed8", color: "#fff", border: "1px solid #1d4ed8" } : {}) }} onClick={() => onOpen(item.id)} title="Open it in Request Signature">
                        <ExternalLink size={13} /> {item.isMyTurn ? "Sign" : "Open"}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {data && data.items.length === 0 && !loading && (
              <tr>
                <td style={{ ...td, textAlign: "center", padding: 36, color: "var(--muted)" }} colSpan={view === "signed" ? 7 : 6}>
                  {q ? `Nothing matches "${q}".`
                    : view === "signed"
                    ? (state === "all" ? "You haven't signed any documents yet." : "No documents here.")
                    : (state === "all" ? "You haven't sent any documents for signing yet." : "No documents here.")}
                </td>
              </tr>
            )}
            {!data && (
              <tr><td style={{ ...td, textAlign: "center", padding: 36, color: "var(--muted)" }} colSpan={7}>{error || "Loading…"}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {error && data && <p style={{ fontSize: 12.5, color: "#dc2626" }}>{error}</p>}
      {data && data.total > 0 && (
        <Pager page={page} pageSize={pageSize} total={data.total} onPage={setPage} onPageSize={(n) => { setPageSize(n); setPage(1); }} />
      )}
    </div>
  );
}
