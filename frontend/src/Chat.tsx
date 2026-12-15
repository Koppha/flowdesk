// Staff Chat: 1-to-1 and group conversations with files (backend modules/chat).
// Polls for new messages (every 3 s in the open chat, 5 s for the list) while
// the tab is visible. Admins also get "Chat records": a logged, reasoned
// transcript export of one conversation - they never browse messages here.
// Added 2026-12-14: read receipts ("2 unread" / who has
// read), urgent messages (push + email now, reminders until read), replies,
// @mentions, recall within 24 h, reactions, pinned chats, an org directory
// with online dots, and automatic Division/Department/Section groups.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, BellOff, Bell, BellRing, Building2, ChevronDown, ChevronRight, Download, FileText, Gauge, Languages, LogOut, MessageSquarePlus, Paperclip, Pencil, Pin, PinOff, Reply, Search, Send, Settings, Smile, Sparkles, Undo2, UserPlus, Users, X, ShieldCheck } from "lucide-react";
import AiAssistant from "./components/AiAssistant";
import { useAvatarSrc } from "./shared/useAvatar";
import ChatPerformance from "./ChatPerformance";
import Swal from "sweetalert2";
import { api, type ChatConversation, type ChatMessage, type ChatFile, type ChatRead, type ChatDirectoryPerson } from "./api";

type Me = { userId: string; role: string; fullName: string };
type Person = { id: string; full_name: string | null; email: string | null; title?: string | null; department?: string | null };

const MAX_FILES = 5;
const MAX_FILE_MB = 25;
const RECALL_HOURS = 24;
const REACTIONS = ["👍", "❤️", "😂", "✅", "🙏", "👀"];
const EVERYONE = "Everyone";
const ASSISTANT = "Assistant";
// The private assistant chat isn't a stored conversation - it shows the AI Assistant.
const AI_ID = "__assistant__";

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function initials(name: string | null | undefined) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}
function convName(c: ChatConversation, me: string) {
  if (c.kind === "GROUP") return c.title || "Group";
  const other = c.members.find((m) => m.id !== me);
  return other?.full_name || other?.email || "Chat";
}
function convSub(c: ChatConversation, me: string) {
  if (c.kind === "GROUP") return `${c.members.length} people${c.is_org ? " · automatic group" : ""}`;
  const other = c.members.find((m) => m.id !== me);
  return [other?.online ? "Online" : "", other?.title || ""].filter(Boolean).join(" · ");
}
function shortTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}
function dayLabel(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "Today";
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}
function fileSize(n: number) {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function preview(c: ChatConversation, me: string) {
  const m = c.last_message;
  if (!m) return "No messages yet";
  if (m.deleted) return m.sender_id === me ? "You recalled a message" : `${m.sender_name?.split(" ")[0] || "Someone"} recalled a message`;
  const who = m.kind === "SYSTEM" ? "" : m.sender_id === me ? "You: " : c.kind === "GROUP" && m.sender_name ? `${m.sender_name.split(" ")[0]}: ` : "";
  return `${who}${m.body || (m.files ? `📎 ${m.files} file${m.files === 1 ? "" : "s"}` : "")}`;
}

function Avatar({ name, group, org, online, size = 38, userId, avatarV }: { name: string | null; group?: boolean; org?: boolean; online?: boolean; size?: number; userId?: string | null; avatarV?: number | null }) {
  // A person's profile picture when they have one, otherwise their initials.
  const photo = useAvatarSrc(group || org ? null : userId, avatarV);
  return (
    <div style={{ position: "relative", width: size, height: size, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: org ? "#fef3c7" : group ? "#ecfdf5" : "#eff6ff", color: org ? "#b45309" : group ? "#047857" : "#1d4ed8", fontWeight: 700, fontSize: size * 0.36 }}>
      {org ? <Building2 size={size * 0.45} /> : group ? <Users size={size * 0.45} /> : photo ? <img src={photo} alt="" style={{ width: size, height: size, borderRadius: "50%", objectFit: "cover" }} /> : initials(name)}
      {online && <span title="Online" style={{ position: "absolute", right: 0, bottom: 0, width: Math.max(8, size * 0.26), height: Math.max(8, size * 0.26), borderRadius: "50%", background: "#22c55e", border: "2px solid var(--surface)" }} />}
    </div>
  );
}

function Tag({ color, children }: { color: string; children: ReactNode }) {
  return <span style={{ fontSize: 10.5, fontWeight: 700, color, border: `1px solid ${color}`, borderRadius: 6, padding: "0 5px", flexShrink: 0 }}>{children}</span>;
}

function Modal({ title, onClose, children, width = 420 }: { title: string; onClose: () => void; children: ReactNode; width?: number }) {
  return (
    <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "var(--surface)", color: "var(--text)", borderRadius: 12, width: "100%", maxWidth: width, maxHeight: "85vh", display: "flex", flexDirection: "column", boxShadow: "0 20px 50px rgba(0,0,0,.25)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 16px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ fontWeight: 700, fontSize: 15 }}>{title}</div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--muted)" }}><X size={18} /></button>
        </div>
        <div style={{ padding: 14, overflowY: "auto" }}>{children}</div>
      </div>
    </div>
  );
}

// Who in the chat has / hasn't read one of my messages.
type Receipt = { readers: string[]; unread: string[] };
function receiptFor(m: ChatMessage, conv: ChatConversation, reads: ChatRead[], me: string): Receipt {
  const byId = new Map(conv.members.map((x) => [x.id, x.full_name || x.email || "Someone"]));
  const readers: string[] = [];
  const unread: string[] = [];
  for (const r of reads) {
    if (r.user_id === me) continue;
    if (r.joined_at && r.joined_at > m.created_at) continue;
    const name = byId.get(r.user_id) || "Someone";
    if (r.last_read_at >= m.created_at) readers.push(name); else unread.push(name);
  }
  return { readers: readers.sort(), unread: unread.sort() };
}

// Message text with @mentions highlighted (mine more strongly).
function MessageText({ body, names, myName, mine }: { body: string; names: string[]; myName: string; mine: boolean }) {
  const parts = useMemo(() => {
    const list = [...new Set([EVERYONE, ...names.filter(Boolean)])].sort((a, b) => b.length - a.length);
    if (!body.includes("@")) return [body];
    const re = new RegExp(`(@(?:${list.map(escapeRegExp).join("|")}))`, "g");
    return body.split(re);
  }, [body, names]);
  return (
    <>
      {parts.map((p, i) => {
        if (i % 2 === 0 || !p.startsWith("@")) return <span key={i}>{p}</span>;
        const isMe = p === `@${myName}` || p === `@${EVERYONE}`;
        return (
          <span key={i} style={{ fontWeight: 700, borderRadius: 4, padding: "0 2px",
            background: isMe && !mine ? "#fde68a" : "transparent", color: mine ? "#fff" : isMe ? "#92400e" : "#1d4ed8" }}>{p}</span>
        );
      })}
    </>
  );
}

// Pick one or several people from the company directory.
function PeoplePicker({ title, multi, exclude, withGroupName, onClose, onDone }: {
  title: string; multi: boolean; exclude: string[]; withGroupName?: boolean;
  onClose: () => void; onDone: (ids: string[], groupName: string) => Promise<void>;
}) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [groupName, setGroupName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.companyDirectory().then((rows: any) => setPeople(Array.isArray(rows) ? rows : [])).catch(() => setPeople([]));
  }, []);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (people || []).filter((p) => !exclude.includes(p.id))
      .filter((p) => !t || [p.full_name, p.email, p.title, p.department].some((v) => String(v || "").toLowerCase().includes(t)))
      .slice(0, 60);
  }, [people, q, exclude]);
  const byId = useMemo(() => new Map((people || []).map((p) => [p.id, p])), [people]);
  async function finish(ids: string[]) {
    setBusy(true); setError(null);
    try { await onDone(ids, groupName.trim()); } catch (e: any) { setError(e?.message || "Something went wrong"); setBusy(false); }
  }
  return (
    <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }} onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "var(--surface)", color: "var(--text)", borderRadius: 12, width: "100%", maxWidth: 460, maxHeight: "85vh", display: "flex", flexDirection: "column", boxShadow: "0 20px 50px rgba(0,0,0,.25)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 16px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ fontWeight: 700, fontSize: 15 }}>{title}</div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--muted)" }}><X size={18} /></button>
        </div>
        <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10, minHeight: 0, flex: 1 }}>
          {withGroupName && (
            <input value={groupName} onChange={(e) => setGroupName(e.target.value)} maxLength={80} placeholder="Group name, e.g. FlowDesk project team"
              style={{ padding: "9px 11px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", fontSize: 13 }} />
          )}
          <div style={{ position: "relative" }}>
            <Search size={14} style={{ position: "absolute", left: 10, top: 11, color: "var(--muted)" }} />
            <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, email, job title or department"
              style={{ width: "100%", boxSizing: "border-box", padding: "9px 11px 9px 30px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", fontSize: 13 }} />
          </div>
          {multi && picked.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {picked.map((id) => (
                <span key={id} style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "#eff6ff", color: "#1d4ed8", borderRadius: 14, padding: "3px 6px 3px 10px", fontSize: 12 }}>
                  {byId.get(id)?.full_name || byId.get(id)?.email}
                  <button type="button" onClick={() => setPicked(picked.filter((x) => x !== id))} aria-label="Remove" style={{ border: "none", background: "transparent", cursor: "pointer", color: "#1d4ed8", padding: 0, display: "flex" }}><X size={12} /></button>
                </span>
              ))}
            </div>
          )}
          <div style={{ overflowY: "auto", flex: 1, minHeight: 160, border: "1px solid var(--border)", borderRadius: 8 }}>
            {people === null ? <div style={{ padding: 14, fontSize: 13, color: "var(--muted)" }}>Loading people…</div>
              : !shown.length ? <div style={{ padding: 14, fontSize: 13, color: "var(--muted)" }}>Nobody matches.</div>
              : shown.map((p) => {
                const on = picked.includes(p.id);
                return (
                  <button key={p.id} type="button" disabled={busy}
                    onClick={() => (multi ? setPicked(on ? picked.filter((x) => x !== p.id) : [...picked, p.id]) : void finish([p.id]))}
                    style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", padding: "8px 12px", border: "none", borderBottom: "1px solid var(--border)", background: on ? "#eff6ff" : "transparent", color: "var(--text)", cursor: "pointer" }}>
                    <Avatar name={p.full_name || p.email} size={30} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.full_name || p.email}</div>
                      <div style={{ fontSize: 11.5, color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{[p.title, p.department].filter(Boolean).join(" · ") || p.email}</div>
                    </div>
                    {multi && <input type="checkbox" readOnly checked={on} tabIndex={-1} />}
                  </button>
                );
              })}
          </div>
          {error && <div style={{ fontSize: 12.5, color: "#b91c1c" }}>{error}</div>}
        </div>
        {multi && (
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "12px 16px", borderTop: "1px solid var(--border)" }}>
            <button type="button" className="ep-btn-outline" onClick={onClose}>Cancel</button>
            <button type="button" className="button button-primary" disabled={busy || !picked.length || (withGroupName && !groupName.trim())} onClick={() => void finish(picked)}>
              {busy ? "Saving…" : withGroupName ? "Create group" : `Add ${picked.length || ""}`.trim()}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Attachment({ f, mine }: { f: ChatFile; mine: boolean }) {
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    try {
      const blob = await api.chatAttachmentBlob(f.id);
      const url = URL.createObjectURL(blob);
      const viewable = /^(image\/(png|jpe?g|gif|webp)|application\/pdf)$/i.test(f.mime || "");
      if (viewable) window.open(url, "_blank", "noopener");
      else { const a = document.createElement("a"); a.href = url; a.download = f.name; a.click(); }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e: any) {
      void Swal.fire({ icon: "error", title: "Couldn't open the file", text: e?.message || "" });
    } finally { setBusy(false); }
  }
  return (
    <button type="button" onClick={() => void open()} disabled={busy}
      style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, padding: "7px 10px", borderRadius: 8, cursor: "pointer", textAlign: "left", width: "100%",
        border: mine ? "1px solid rgba(255,255,255,.35)" : "1px solid var(--border)", background: mine ? "rgba(255,255,255,.12)" : "var(--surface)", color: mine ? "#fff" : "var(--text)" }}>
      <FileText size={16} style={{ flexShrink: 0 }} />
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 12.5, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</span>
        <span style={{ display: "block", fontSize: 11, opacity: 0.8 }}>{busy ? "Opening…" : fileSize(f.size)}</span>
      </span>
      <Download size={14} style={{ flexShrink: 0 }} />
    </button>
  );
}

// Admin: find a person's conversations (no content) and export one, with a reason.
function ChatRecords() {
  const [person, setPerson] = useState<Person | null>(null);
  const [picking, setPicking] = useState(false);
  const [rows, setRows] = useState<any[] | null>(null);
  const [people, setPeople] = useState<Map<string, Person>>(new Map());
  useEffect(() => {
    api.companyDirectory().then((r: any) => setPeople(new Map((Array.isArray(r) ? r : []).map((p: Person) => [p.id, p])))).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!person) return;
    setRows(null);
    api.chatAdminConversations(person.id).then(setRows).catch(() => setRows([]));
  }, [person]);
  async function exportOne(c: any) {
    const { value: reason } = await Swal.fire({
      title: "Export this conversation",
      html: `<div style="font-size:13px;text-align:left">The full transcript (${c.message_count} messages, people: ${String(c.people || "").replace(/</g, "&lt;")}) will download as a text file.<br><br>Your name, the time and your reason are recorded in the audit log.</div>`,
      input: "textarea", inputPlaceholder: "Reason, e.g. HR case reference and who asked for it",
      inputValidator: (v) => (String(v || "").trim().length < 10 ? "Give a reason of at least 10 characters" : undefined),
      showCancelButton: true, confirmButtonText: "Export"
    });
    if (!reason) return;
    try {
      const blob = await api.chatAdminExport(c.id, String(reason).trim());
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = `chat-transcript-${c.id.slice(0, 8)}.txt`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e: any) {
      void Swal.fire({ icon: "error", title: "Export failed", text: e?.message || "" });
    }
  }
  return (
    <div className="ep-panel">
      <div className="ep-panel-head">
        <div className="ep-panel-title">Chat records</div>
        <div className="ep-panel-sub">Chats are private. For an HR or legal request you can export one conversation's transcript; each export is recorded with your reason. Messages can't be browsed here.</div>
      </div>
      <div className="ep-panel-body">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
          <button type="button" className="ep-btn-outline" onClick={() => setPicking(true)}><Search size={14} /> {person ? "Choose another person" : "Choose a person"}</button>
          {person && <span style={{ fontSize: 13 }}>Conversations of <strong>{person.full_name || person.email}</strong></span>}
        </div>
        {person && (rows === null ? <div style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</div>
          : !rows.length ? <div style={{ fontSize: 13, color: "var(--muted)" }}>This person has no chats.</div>
          : (
            <div style={{ border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden" }}>
              {rows.map((c) => (
                <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", borderBottom: "1px solid var(--border)", flexWrap: "wrap" }}>
                  <Avatar name={c.people} group={c.kind === "GROUP"} size={32} />
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{c.kind === "GROUP" ? c.title : "Direct chat"}</div>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{c.people} · {c.message_count} messages · last {shortTime(c.last_message_at)}</div>
                  </div>
                  <button type="button" className="ep-btn-outline" style={{ fontSize: 12 }} onClick={() => void exportOne(c)}><Download size={13} /> Export…</button>
                </div>
              ))}
            </div>
          ))}
      </div>
      {picking && (
        <PeoplePicker title="Whose chats?" multi={false} exclude={[]} onClose={() => setPicking(false)}
          onDone={async (ids) => { setPerson(people.get(ids[0]) || { id: ids[0], full_name: null, email: null }); setPicking(false); }} />
      )}
    </div>
  );
}

// Everyone, by Company > Division > Department > Section (the Edit User
// names), with online dots. Tap a person to chat.
function Directory({ me, onOpen }: { me: string; onOpen: (userId: string) => Promise<void> }) {
  const [people, setPeople] = useState<ChatDirectoryPerson[] | null>(null);
  const [q, setQ] = useState("");
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    const load = () => api.chatDirectory().then(setPeople).catch(() => setPeople((p) => p ?? []));
    void load();
    const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 60_000);
    return () => clearInterval(t);
  }, []);
  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (people || []).filter((p) => p.id !== me && (!onlineOnly || p.online))
      .filter((p) => !t || [p.full_name, p.email, p.title, p.company, p.division, p.department, p.section].some((v) => String(v || "").toLowerCase().includes(t)));
  }, [people, q, onlineOnly, me]);
  // company > division > department > section > people
  const tree = useMemo(() => {
    const root = new Map<string, Map<string, Map<string, Map<string, ChatDirectoryPerson[]>>>>();
    for (const p of filtered) {
      const c = p.company || "No company"; const d = p.division || "No division"; const dp = p.department || ""; const sc = p.section || "";
      if (!root.has(c)) root.set(c, new Map());
      const cm = root.get(c)!; if (!cm.has(d)) cm.set(d, new Map());
      const dm = cm.get(d)!; if (!dm.has(dp)) dm.set(dp, new Map());
      const sm = dm.get(dp)!; if (!sm.has(sc)) sm.set(sc, []);
      sm.get(sc)!.push(p);
    }
    const sorted = <T,>(m: Map<string, T>) => [...m.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
    return { root, sorted };
  }, [filtered]);
  const searching = q.trim().length > 0 || onlineOnly;
  const isOpen = (key: string) => searching || open.has(key);
  const toggle = (key: string) => setOpen((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const count = (list: ChatDirectoryPerson[]) => `${list.length}${list.some((p) => p.online) ? ` · ${list.filter((p) => p.online).length} online` : ""}`;
  const flat = (m: Map<string, any>): ChatDirectoryPerson[] => [...m.values()].flatMap((v) => (Array.isArray(v) ? v : flat(v)));
  const person = (p: ChatDirectoryPerson, indent: number) => (
    <button key={p.id} type="button" disabled={busy === p.id} onClick={async () => { setBusy(p.id); try { await onOpen(p.id); } finally { setBusy(null); } }}
      style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", padding: `7px 12px 7px ${indent}px`, border: "none", borderBottom: "1px solid var(--border)", background: "transparent", color: "var(--text)", cursor: "pointer" }}>
      <Avatar name={p.full_name || p.email} online={p.online} size={30} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.full_name || p.email}</div>
        <div style={{ fontSize: 11.5, color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {searching ? [p.title, p.section || p.department || p.division].filter(Boolean).join(" · ") : p.title || p.email}
        </div>
      </div>
      <MessageSquarePlus size={14} color="var(--muted)" />
    </button>
  );
  const branch = (key: string, label: string, sub: string, indent: number, bold: boolean, children: () => ReactNode) => (
    <div key={key}>
      <button type="button" onClick={() => toggle(key)}
        style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left", padding: `8px 12px 8px ${indent}px`, border: "none", borderBottom: "1px solid var(--border)", background: bold ? "var(--surface-soft)" : "transparent", color: "var(--text)", cursor: "pointer" }}>
        {isOpen(key) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span style={{ fontSize: 13, fontWeight: bold ? 700 : 600, flex: 1 }}>{label}</span>
        <span style={{ fontSize: 11.5, color: "var(--muted)" }}>{sub}</span>
      </button>
      {isOpen(key) && children()}
    </div>
  );
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden", background: "var(--surface)", display: "flex", flexDirection: "column", height: "calc(100vh - 190px)", minHeight: 420 }}>
      <div style={{ padding: 12, borderBottom: "1px solid var(--border)", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ position: "relative", flex: 1, minWidth: 220 }}>
          <Search size={14} style={{ position: "absolute", left: 10, top: 11, color: "var(--muted)" }} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people, job titles, divisions, departments, sections"
            style={{ width: "100%", boxSizing: "border-box", padding: "9px 11px 9px 30px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", fontSize: 13 }} />
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
          <input type="checkbox" checked={onlineOnly} onChange={(e) => setOnlineOnly(e.target.checked)} /> Online now
        </label>
      </div>
      <div style={{ overflowY: "auto", flex: 1 }}>
        {people === null ? <div style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>Loading…</div>
          : !filtered.length ? <div style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>Nobody matches.</div>
          : tree.sorted(tree.root).map(([company, divisions]) =>
            branch(`c:${company}`, company, count(flat(divisions)), 12, true, () =>
              tree.sorted(divisions).map(([division, departments]) =>
                branch(`d:${company}:${division}`, division, count(flat(departments)), 26, false, () =>
                  tree.sorted(departments).map(([department, sections]) => {
                    const deptBody = () => tree.sorted(sections).map(([section, list]) =>
                      section
                        ? branch(`s:${company}:${division}:${department}:${section}`, section, count(list), department ? 54 : 40, false, () => list.map((p) => person(p, department ? 68 : 54)))
                        : list.map((p) => person(p, department ? 54 : 40)));
                    return department
                      ? branch(`p:${company}:${division}:${department}`, department, count(flat(sections)), 40, false, deptBody)
                      : <div key={`p:${company}:${division}:-`}>{deptBody()}</div>;
                  })))))}
      </div>
    </div>
  );
}

// Admin: which automatic group chats exist.
function ChatSettings() {
  const [levels, setLevels] = useState<string[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState(false);
  const [aiRead, setAiRead] = useState(false);
  const load = useCallback(() => api.chatAdminSettings().then((r) => { setLevels(r.autoGroups); setCounts(r.groupCounts || {}); setAiRead(r.aiReadMessages === true); }).catch(() => setLevels([])), []);
  async function toggleAiRead(next: boolean) {
    if (next) {
      const ok = await Swal.fire({ icon: "warning", title: "Let the AI read chat messages?",
        html: `<div style="font-size:13px;text-align:left">When someone in a chat asks (@Assistant, Summarise, Suggest a reply, Translate), the AI reads that chat's recent messages to answer.<br><br>Those messages are sent to the AI service set under Settings &gt; AI Assistant. Free AI services may keep or learn from what they are sent.</div>`,
        showCancelButton: true, confirmButtonText: "Allow" });
      if (!ok.isConfirmed) return;
    }
    try { await api.chatAdminAiRead(next); setAiRead(next); } catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't save", text: e?.message || "" }); }
  }
  useEffect(() => { void load(); }, [load]);
  const options: { key: string; label: string; help: string }[] = [
    { key: "DIVISION", label: "Division groups", help: "One group per Division (e.g. Finance, Technical) in each company." },
    { key: "DEPARTMENT", label: "Department groups", help: "One group per Department (e.g. Treasury & Financial Accounting)." },
    { key: "SECTION", label: "Section groups", help: "One group per Section (e.g. Applications, Fleet & Logistics)." }
  ];
  async function save() {
    if (!levels) return;
    setSaving(true);
    try {
      const r = await api.chatAdminSaveSettings(levels);
      await load();
      void Swal.fire({ icon: "success", title: "Saved", text: r.result ? `${r.result.groups} automatic group${r.result.groups === 1 ? "" : "s"} now in place.` : "Saved. The groups update within a few minutes." });
    } catch (e: any) {
      void Swal.fire({ icon: "error", title: "Couldn't save", text: e?.message || "" });
    } finally { setSaving(false); }
  }
  return (
    <div className="ep-panel">
      <div className="ep-panel-head">
        <div className="ep-panel-title">Automatic group chats</div>
        <div className="ep-panel-sub">Every unit with at least two active people gets its own group chat. People are added and removed automatically when they join or leave the unit (checked every 10 minutes), and nobody can leave these groups by hand - they can mute them. Switching a level off turns its groups into ordinary groups and keeps their messages.</div>
      </div>
      <div className="ep-panel-body">
        {levels === null ? <div style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</div> : (
          <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 560 }}>
            {options.map((o) => (
              <label key={o.key} style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer" }}>
                <input type="checkbox" style={{ marginTop: 3 }} checked={levels.includes(o.key)}
                  onChange={(e) => setLevels(e.target.checked ? [...levels, o.key] : levels.filter((l) => l !== o.key))} />
                <span>
                  <span style={{ fontWeight: 600, fontSize: 13.5 }}>{o.label}</span>
                  {counts[o.key] ? <span style={{ fontSize: 12, color: "var(--muted)" }}> · {counts[o.key]} now</span> : null}
                  <span style={{ display: "block", fontSize: 12.5, color: "var(--muted)" }}>{o.help}</span>
                </span>
              </label>
            ))}
            <div><button type="button" className="button button-primary" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button></div>
          </div>
        )}
        <div style={{ borderTop: "1px solid var(--border)", marginTop: 18, paddingTop: 14, maxWidth: 560 }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>AI in Chat</div>
          <div style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 10 }}>
            Everyone with the AI Assistant has a private FlowDesk Assistant chat, and can type @Assistant in a chat for general FlowDesk answers (never anyone's personal records). Reading a chat's messages - for @Assistant context and the Summarise, Suggest a reply and Translate helpers - needs this switch.
          </div>
          <label style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: "pointer" }}>
            <input type="checkbox" style={{ marginTop: 3 }} checked={aiRead} onChange={(e) => void toggleAiRead(e.target.checked)} />
            <span>
              <span style={{ fontWeight: 600, fontSize: 13.5 }}>Let the AI read a chat's messages when someone in it asks</span>
              <span style={{ display: "block", fontSize: 12.5, color: "var(--muted)" }}>Off by default. Messages are sent to the AI service only at that moment, for that chat.</span>
            </span>
          </label>
        </div>
      </div>
    </div>
  );
}

export default function Chat({ me, onUnreadChange, onAiDraftSaved, onAiOpenDraft }: {
  me: Me; onUnreadChange?: (n: number) => void;
  /** Passed to the private assistant chat (the AI Assistant can save drafts). */
  onAiDraftSaved?: () => void; onAiOpenDraft?: (kind: string, id: string) => void;
}) {
  const [tab, setTab] = useState<"CHATS" | "DIRECTORY" | "RECORDS" | "SETTINGS" | "PERFORMANCE">("CHATS");
  const [convs, setConvs] = useState<ChatConversation[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [reads, setReads] = useState<ChatRead[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [filter, setFilter] = useState("");
  const [picker, setPicker] = useState<null | "DIRECT" | "GROUP" | "ADD">(null);
  const [showPeople, setShowPeople] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 760);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [urgent, setUrgent] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [readersFor, setReadersFor] = useState<ChatMessage | null>(null);
  const [reactFor, setReactFor] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<{ available: boolean; readsMessages: boolean }>({ available: false, readsMessages: false });
  const [aiPendingSince, setAiPendingSince] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiResult, setAiResult] = useState<{ title: string; text: string } | null>(null);
  const [unreadAtOpen, setUnreadAtOpen] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeId;
  const lastAtRef = useRef<string | null>(null);
  // The server's clock at the last poll: asks for messages changed since then
  // (recalls, reactions) - never this computer's clock.
  const serverNowRef = useRef<string | null>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < 760);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const loadConvs = useCallback(async () => {
    try {
      const rows = await api.chatConversations();
      setConvs(rows);
      onUnreadChange?.(rows.filter((c) => !c.muted || c.mentioned || c.urgent_unread).reduce((s, c) => s + (c.unread || 0), 0));
    } catch { setConvs((prev) => prev ?? []); }
  }, [onUnreadChange]);

  useEffect(() => {
    void loadConvs();
    const t = setInterval(() => { if (document.visibilityState === "visible") void loadConvs(); }, 5000);
    return () => clearInterval(t);
  }, [loadConvs]);

  useEffect(() => {
    api.chatAiStatus().then(setAiStatus).catch(() => setAiStatus({ available: false, readsMessages: false }));
  }, []);

  const active = useMemo(() => convs?.find((c) => c.id === activeId) ?? null, [convs, activeId]);
  const memberNames = useMemo(() => [...(active?.members || []).map((m) => m.full_name || "").filter(Boolean), ...(aiStatus.available ? [ASSISTANT] : [])], [active, aiStatus.available]);

  // "FlowDesk Assistant is answering…" until its reply arrives (or 90 s pass).
  const aiAnswered = !!aiPendingSince && messages.some((m) => m.ai && m.created_at >= aiPendingSince);
  useEffect(() => {
    if (!aiPendingSince) return;
    if (aiAnswered) { setAiPendingSince(null); return; }
    const t = setTimeout(() => setAiPendingSince(null), 90_000);
    return () => clearTimeout(t);
  }, [aiPendingSince, aiAnswered]);

  const scrollToBottom = () => requestAnimationFrame(() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; });

  const mergeChanged = (changed: ChatMessage[] | undefined) => {
    if (!changed?.length) return;
    const byId = new Map(changed.map((m) => [m.id, m]));
    setMessages((prev) => prev.map((m) => byId.get(m.id) ?? m));
  };

  // Open a conversation: last 50 messages, then poll for newer ones.
  useEffect(() => {
    if (!activeId || activeId === AI_ID) return;
    let cancelled = false;
    setMessages([]); setReads([]); setHasOlder(false); setLoadingMsgs(true); lastAtRef.current = null; serverNowRef.current = null; stickToBottom.current = true;
    setReplyTo(null); setUrgent(false); setMentionQuery(null); setReactFor(null);
    (async () => {
      try {
        const r = await api.chatMessages(activeId, { limit: 50 });
        if (cancelled) return;
        setMessages(r.messages); setReads(r.reads); setHasOlder(r.messages.length === 50);
        lastAtRef.current = r.messages.length ? r.messages[r.messages.length - 1].created_at : new Date(0).toISOString();
        serverNowRef.current = r.serverNow || null;
        scrollToBottom();
        void api.chatMarkRead(activeId).then(loadConvs);
      } catch (e: any) {
        if (!cancelled) void Swal.fire({ icon: "error", title: "Couldn't open the chat", text: e?.message || "" });
      } finally { if (!cancelled) setLoadingMsgs(false); }
    })();
    const t = setInterval(async () => {
      if (document.visibilityState !== "visible" || activeRef.current !== activeId || !lastAtRef.current) return;
      try {
        const r = await api.chatMessages(activeId, { after: lastAtRef.current, limit: 100, changedSince: serverNowRef.current || undefined });
        if (activeRef.current !== activeId) return;
        setReads(r.reads);
        if (r.serverNow) serverNowRef.current = r.serverNow;
        mergeChanged(r.changed);
        if (r.messages.length) {
          setMessages((prev) => { const ids = new Set(prev.map((m) => m.id)); return [...prev, ...r.messages.filter((m) => !ids.has(m.id))]; });
          lastAtRef.current = r.messages[r.messages.length - 1].created_at;
          if (stickToBottom.current) scrollToBottom();
          void api.chatMarkRead(activeId).then(loadConvs);
        }
      } catch { /* next tick retries */ }
    }, 3000);
    return () => { cancelled = true; clearInterval(t); };
  }, [activeId, loadConvs]);

  async function loadOlder() {
    if (!activeId || !messages.length) return;
    const el = scrollRef.current; const before = el ? el.scrollHeight : 0;
    const r = await api.chatMessages(activeId, { before: messages[0].created_at, limit: 50 });
    setMessages((prev) => [...r.messages, ...prev]); setHasOlder(r.messages.length === 50);
    requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - before; });
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    const next = [...files];
    for (const f of Array.from(list)) {
      if (f.size > MAX_FILE_MB * 1024 * 1024) { void Swal.fire({ icon: "warning", title: "File too large", text: `${f.name} is over ${MAX_FILE_MB} MB.` }); continue; }
      if (next.length >= MAX_FILES) { void Swal.fire({ icon: "warning", title: `At most ${MAX_FILES} files per message` }); break; }
      next.push(f);
    }
    setFiles(next);
  }

  // @mentions: the people whose "@Full Name" is in the text when it's sent.
  const mentionCandidates = useMemo(() => {
    if (!active || mentionQuery === null) return [];
    const t = mentionQuery.toLowerCase();
    const assistant = aiStatus.available && (!t || ASSISTANT.toLowerCase().startsWith(t)) ? [{ id: "ai", name: ASSISTANT }] : [];
    if (active.kind !== "GROUP") return assistant;
    const people = active.members.filter((m) => m.id !== me.userId && m.full_name)
      .filter((m) => !t || String(m.full_name).toLowerCase().split(/\s+/).some((w) => w.startsWith(t)) || String(m.full_name).toLowerCase().startsWith(t))
      .slice(0, 8).map((m) => ({ id: m.id, name: m.full_name as string }));
    return [...assistant, ...(!t || EVERYONE.toLowerCase().startsWith(t) ? [{ id: "*", name: EVERYONE }] : []), ...people];
  }, [active, mentionQuery, me.userId, aiStatus.available]);

  function onDraftChange(value: string, caret: number | null) {
    setDraft(value);
    const before = value.slice(0, caret ?? value.length);
    const m = /(?:^|\s)@([^\s@]{0,30})$/.exec(before);
    setMentionQuery(m && (active?.kind === "GROUP" || aiStatus.available) ? m[1] : null);
    setMentionIndex(0);
  }

  function pickMention(name: string) {
    const el = draftRef.current;
    const caret = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, caret).replace(/@([^\s@]{0,30})$/, `@${name} `);
    const next = before + draft.slice(caret);
    setDraft(next); setMentionQuery(null);
    requestAnimationFrame(() => { if (el) { el.focus(); el.selectionStart = el.selectionEnd = before.length; } });
  }

  async function send() {
    if (!activeId || !active || sending || (!draft.trim() && !files.length)) return;
    if (urgent && !draft.trim()) { void Swal.fire({ icon: "warning", title: "An urgent message needs some text" }); return; }
    const text = draft.trim();
    const mentions = active.kind === "GROUP"
      ? active.members.filter((m) => m.id !== me.userId && m.full_name && text.includes(`@${m.full_name}`)).map((m) => m.id)
      : [];
    const mentionAll = active.kind === "GROUP" && text.includes(`@${EVERYONE}`);
    if (urgent) {
      const others = active.members.filter((m) => m.id !== me.userId).length;
      const ok = await Swal.fire({ icon: "warning", title: "Send as urgent?",
        text: `${others === 1 ? "They get" : `All ${others} people get`} a push and an email now - even if they muted this chat - and reminders every 15 minutes (up to 3) until they read it.`,
        showCancelButton: true, confirmButtonText: "Send urgent", confirmButtonColor: "#dc2626" });
      if (!ok.isConfirmed) return;
    }
    setSending(true);
    try {
      const msg = await api.chatSend(activeId, text, files, { urgent, replyToId: replyTo?.id, mentions, mentionAll });
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      lastAtRef.current = msg.created_at;
      if (aiStatus.available && /@assistant\b/i.test(text)) setAiPendingSince(msg.created_at);
      setDraft(""); setFiles([]); setReplyTo(null); setUrgent(false); setMentionQuery(null); stickToBottom.current = true; scrollToBottom();
      void loadConvs();
    } catch (e: any) {
      void Swal.fire({ icon: "error", title: "Not sent", text: e?.message || "" });
    } finally { setSending(false); }
  }

  async function recallMessage(m: ChatMessage) {
    const ok = await Swal.fire({ icon: "warning", title: "Recall this message?", text: "It disappears for everyone in this chat, who will see that you recalled a message.", showCancelButton: true, confirmButtonText: "Recall", confirmButtonColor: "#dc2626" });
    if (!ok.isConfirmed) return;
    try { await api.chatDeleteMessage(m.id); setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, deleted: true, body: "", files: [], reactions: [] } : x))); void loadConvs(); }
    catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't recall", text: e?.message || "" }); }
  }

  async function react(m: ChatMessage, emoji: string) {
    setReactFor(null);
    try { const updated = await api.chatReact(m.id, emoji); setMessages((prev) => prev.map((x) => (x.id === m.id ? updated : x))); }
    catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't react", text: e?.message || "" }); }
  }

  async function runAiHelper(action: "summarize" | "suggest_reply" | "translate", m?: ChatMessage) {
    if (!active || aiBusy) return;
    let language: "English" | "Sesotho" | undefined;
    if (action === "translate") {
      const { value } = await Swal.fire({ title: "Translate into", input: "select", inputOptions: { English: "English", Sesotho: "Sesotho" }, inputValue: "English", showCancelButton: true, confirmButtonText: "Translate" });
      if (!value) return;
      language = value;
    }
    setAiBusy(true);
    try {
      const r = await api.chatAiHelper(active.id, { action, count: action === "summarize" ? Math.max(unreadAtOpen, 20) : undefined, messageId: m?.id, language });
      if (action === "suggest_reply") { setDraft(r.text); requestAnimationFrame(() => draftRef.current?.focus()); }
      else setAiResult({ title: action === "summarize" ? "Summary of recent messages" : `Translation (${language})`, text: r.text });
    } catch (e: any) {
      void Swal.fire({ icon: "error", title: "The AI couldn't do that", text: e?.message || "" });
    } finally { setAiBusy(false); }
  }

  function jumpTo(id: string) {
    const el = document.getElementById(`chat-msg-${id}`);
    if (!el) { void Swal.fire({ icon: "info", title: "That message is further back", text: "Use \"Load earlier messages\" to find it." }); return; }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.animate([{ background: "rgba(250,204,21,.45)" }, { background: "transparent" }], { duration: 1600 });
  }

  async function rename() {
    if (!active) return;
    const { value } = await Swal.fire({ title: "Rename group", input: "text", inputValue: active.title || "", inputAttributes: { maxlength: "80" }, showCancelButton: true, confirmButtonText: "Save",
      inputValidator: (v) => (!String(v || "").trim() ? "Give the group a name" : undefined) });
    if (!value) return;
    try { await api.chatRename(active.id, String(value).trim()); void loadConvs(); } catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't rename", text: e?.message || "" }); }
  }

  async function leave() {
    if (!active) return;
    const ok = await Swal.fire({ icon: "question", title: active.kind === "GROUP" ? "Leave this group?" : "Remove this chat from your list?",
      text: active.kind === "GROUP" ? "You'll stop getting its messages. Someone in the group can add you back." : "It comes back if either of you writes again.",
      showCancelButton: true, confirmButtonText: active.kind === "GROUP" ? "Leave" : "Remove" });
    if (!ok.isConfirmed) return;
    try { await api.chatRemoveMember(active.id, me.userId); setActiveId(null); void loadConvs(); } catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't leave", text: e?.message || "" }); }
  }

  async function removePerson(userId: string, name: string) {
    if (!active) return;
    const ok = await Swal.fire({ icon: "question", title: `Remove ${name} from the group?`, showCancelButton: true, confirmButtonText: "Remove" });
    if (!ok.isConfirmed) return;
    try { await api.chatRemoveMember(active.id, userId); void loadConvs(); } catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't remove", text: e?.message || "" }); }
  }

  async function toggleMute() {
    if (!active) return;
    try { await api.chatMute(active.id, !active.muted); void loadConvs(); } catch { /* ignore */ }
  }

  async function togglePin(c: ChatConversation) {
    try { await api.chatPin(c.id, !c.pinned_at); void loadConvs(); } catch { /* ignore */ }
  }

  async function openDirect(userId: string) {
    const c = await api.chatOpenDirect(userId);
    await loadConvs(); setTab("CHATS"); setActiveId(c.id);
  }

  const shownConvs = useMemo(() => {
    const t = filter.trim().toLowerCase();
    return (convs || []).filter((c) => !t || convName(c, me.userId).toLowerCase().includes(t) || c.members.some((m) => String(m.full_name || "").toLowerCase().includes(t)));
  }, [convs, filter, me.userId]);

  const showList = !narrow || !activeId;
  const showThread = !narrow || !!activeId;
  const iconBtn = { padding: "5px 8px" } as const;
  const metaBtn = { border: "none", background: "transparent", cursor: "pointer", color: "inherit", padding: 0, display: "flex" } as const;

  const list = (
    <div style={{ width: narrow ? "100%" : 320, flexShrink: 0, borderRight: narrow ? "none" : "1px solid var(--border)", display: "flex", flexDirection: "column", minHeight: 0 }}>
      <div style={{ padding: 12, display: "flex", gap: 8, borderBottom: "1px solid var(--border)" }}>
        <button type="button" className="button button-primary" style={{ flex: 1, fontSize: 12.5, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }} onClick={() => setPicker("DIRECT")}><MessageSquarePlus size={14} /> New chat</button>
        <button type="button" className="ep-btn-outline" style={{ flex: 1, fontSize: 12.5, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }} onClick={() => setPicker("GROUP")}><Users size={14} /> New group</button>
      </div>
      <div style={{ padding: "10px 12px", borderBottom: "1px solid var(--border)", position: "relative" }}>
        <Search size={13} style={{ position: "absolute", left: 22, top: 21, color: "var(--muted)" }} />
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search chats"
          style={{ width: "100%", boxSizing: "border-box", padding: "8px 10px 8px 28px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", fontSize: 13 }} />
      </div>
      <div style={{ overflowY: "auto", flex: 1 }}>
        {aiStatus.available && (!filter.trim() || "flowdesk assistant ai".includes(filter.trim().toLowerCase())) && (
          <button type="button" onClick={() => setActiveId(AI_ID)}
            style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", padding: "10px 12px", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer",
              background: activeId === AI_ID ? "var(--surface-soft)" : "rgba(124,58,237,.05)", color: "var(--text)" }}>
            <div style={{ width: 38, height: 38, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "linear-gradient(135deg,#7c3aed,#db2777)", color: "#fff" }}><Sparkles size={18} /></div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 5 }}><Pin size={11} color="var(--muted)" /><span style={{ fontWeight: 600, fontSize: 13.5 }}>FlowDesk Assistant</span></div>
              <div style={{ fontSize: 12.5, color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Ask about FlowDesk or your own requests - only you see this chat</div>
            </div>
          </button>
        )}
        {convs === null ? <div style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>Loading…</div>
          : !shownConvs.length ? <div style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>{convs.length ? "No chats match." : "No chats yet. Start one with New chat, or find someone under Directory."}</div>
          : shownConvs.map((c) => {
            const other = c.kind === "DIRECT" ? c.members.find((m) => m.id !== me.userId) : undefined;
            return (
              <button key={c.id} type="button" onClick={() => { setUnreadAtOpen(c.unread || 0); setActiveId(c.id); }}
                style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", padding: "10px 12px", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer",
                  background: c.id === activeId ? "var(--surface-soft)" : c.pinned_at ? "rgba(148,163,184,.08)" : "transparent", color: "var(--text)" }}>
                <Avatar name={convName(c, me.userId)} group={c.kind === "GROUP"} org={c.is_org} online={other?.online} userId={other?.id} avatarV={other?.avatar_v} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, alignItems: "center" }}>
                    <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                      {c.pinned_at && <Pin size={11} color="var(--muted)" style={{ flexShrink: 0 }} />}
                      <span style={{ fontWeight: c.unread ? 700 : 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{convName(c, me.userId)}</span>
                    </span>
                    <span style={{ fontSize: 11, color: c.unread ? "#1d4ed8" : "var(--muted)", flexShrink: 0 }}>{c.last_message ? shortTime(c.last_message.created_at) : ""}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginTop: 2, alignItems: "center" }}>
                    <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                      {c.urgent_unread && <Tag color="#dc2626">Urgent</Tag>}
                      {c.mentioned && <Tag color="#b45309">@you</Tag>}
                      <span style={{ fontSize: 12.5, color: c.unread ? "var(--text)" : "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{preview(c, me.userId)}</span>
                    </span>
                    <span style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      {c.muted && <BellOff size={12} color="var(--muted)" />}
                      {c.unread > 0 && <span style={{ background: c.urgent_unread ? "#dc2626" : c.muted && !c.mentioned ? "#94a3b8" : "#1d4ed8", color: "#fff", borderRadius: 10, fontSize: 10.5, fontWeight: 700, padding: "1px 7px" }}>{c.unread > 99 ? "99+" : c.unread}</span>}
                    </span>
                  </div>
                </div>
              </button>
            );
          })}
      </div>
    </div>
  );

  let lastDay = "";
  const thread = activeId === AI_ID ? (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
      {narrow && (
        <div style={{ padding: "8px 12px", borderBottom: "1px solid var(--border)" }}>
          <button type="button" onClick={() => setActiveId(null)} style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--text)", display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}><ArrowLeft size={16} /> Chats</button>
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0 }}>
        <AiAssistant embedded open onClose={() => setActiveId(null)} onDraftSaved={() => onAiDraftSaved?.()} onOpenDraft={(kind, id) => onAiOpenDraft?.(kind, id)} />
      </div>
    </div>
  ) : !active ? (
    <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)", fontSize: 13, padding: 24, textAlign: "center" }}>
      Choose a chat, or start a new one.<br />Chats are private to the people in them.
    </div>
  ) : (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
        {narrow && <button type="button" onClick={() => setActiveId(null)} aria-label="Back" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--text)", display: "flex" }}><ArrowLeft size={18} /></button>}
        {(() => {
          const other = active.kind === "DIRECT" ? active.members.find((m) => m.id !== me.userId) : undefined;
          return <Avatar name={convName(active, me.userId)} group={active.kind === "GROUP"} org={active.is_org} online={other?.online} userId={other?.id} avatarV={other?.avatar_v} size={34} />;
        })()}
        <button type="button" onClick={() => setShowPeople(!showPeople)} style={{ flex: 1, minWidth: 0, textAlign: "left", border: "none", background: "transparent", cursor: "pointer", color: "var(--text)", padding: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{convName(active, me.userId)}</div>
          <div style={{ fontSize: 12, color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{convSub(active, me.userId)}{active.kind === "GROUP" ? " · see who" : ""}</div>
        </button>
        {aiStatus.readsMessages && (
          <>
            <button type="button" title="Summarise recent messages (only you see it)" disabled={aiBusy} onClick={() => void runAiHelper("summarize")} className="ep-btn-outline" style={{ ...iconBtn, color: "#7c3aed" }}><Sparkles size={14} /></button>
            <button type="button" title="Suggest a reply (goes into your message box)" disabled={aiBusy} onClick={() => void runAiHelper("suggest_reply")} className="ep-btn-outline" style={{ ...iconBtn, color: "#7c3aed", fontSize: 11.5, fontWeight: 700 }}>{aiBusy ? "…" : "Reply"}</button>
          </>
        )}
        <button type="button" title={active.pinned_at ? "Unpin" : "Pin to the top of your chats"} onClick={() => void togglePin(active)} className="ep-btn-outline" style={iconBtn}>{active.pinned_at ? <PinOff size={14} /> : <Pin size={14} />}</button>
        <button type="button" title={active.muted ? "Turn alerts back on" : "Mute: no push, email or badge for this chat (except @mentions and urgent messages)"} onClick={() => void toggleMute()} className="ep-btn-outline" style={iconBtn}>{active.muted ? <BellOff size={14} /> : <Bell size={14} />}</button>
        {active.kind === "GROUP" && !active.is_org && <button type="button" title="Add people" onClick={() => setPicker("ADD")} className="ep-btn-outline" style={iconBtn}><UserPlus size={14} /></button>}
        {active.kind === "GROUP" && !active.is_org && <button type="button" title="Rename group" onClick={() => void rename()} className="ep-btn-outline" style={iconBtn}><Pencil size={14} /></button>}
        {!active.is_org && <button type="button" title={active.kind === "GROUP" ? "Leave group" : "Remove from my list"} onClick={() => void leave()} className="ep-btn-outline" style={iconBtn}><LogOut size={14} /></button>}
      </div>
      {showPeople && (
        <div style={{ padding: "8px 14px", borderBottom: "1px solid var(--border)", background: "var(--surface-soft)", display: "flex", flexWrap: "wrap", gap: 6, maxHeight: 160, overflowY: "auto" }}>
          {active.is_org && <div style={{ width: "100%", fontSize: 12, color: "var(--muted)" }}>Automatic group: people are added and removed as they join or leave the unit.</div>}
          {active.members.map((m) => (
            <span key={m.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 14, padding: "3px 10px" }}>
              {m.online && <span style={{ width: 7, height: 7, borderRadius: "50%", background: "#22c55e" }} />}
              {m.full_name || m.email}{m.id === me.userId ? " (you)" : ""}{m.role === "OWNER" && active.kind === "GROUP" ? " · owner" : ""}
              {active.kind === "GROUP" && !active.is_org && active.my_role === "OWNER" && m.id !== me.userId && (
                <button type="button" onClick={() => void removePerson(m.id, m.full_name || "this person")} aria-label="Remove" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--muted)", padding: 0, display: "flex" }}><X size={12} /></button>
              )}
            </span>
          ))}
        </div>
      )}
      <div ref={scrollRef} onScroll={(e) => { const el = e.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
        style={{ flex: 1, overflowY: "auto", padding: "12px 14px", display: "flex", flexDirection: "column", gap: 4, background: "var(--surface-soft)" }}>
        {hasOlder && <button type="button" className="ep-btn-outline" style={{ alignSelf: "center", fontSize: 12, marginBottom: 8 }} onClick={() => void loadOlder()}>Load earlier messages</button>}
        {loadingMsgs && <div style={{ textAlign: "center", fontSize: 12, color: "var(--muted)" }}>Loading…</div>}
        {!loadingMsgs && !messages.length && <div style={{ textAlign: "center", fontSize: 12.5, color: "var(--muted)", marginTop: 20 }}>Say hello 👋</div>}
        {messages.map((m) => {
          const day = dayLabel(m.created_at);
          const sep = day !== lastDay ? (lastDay = day, <div key={`d-${m.id}`} style={{ alignSelf: "center", fontSize: 11, color: "var(--muted)", background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 10, padding: "2px 10px", margin: "8px 0" }}>{day}</div>) : null;
          if (m.kind === "SYSTEM") return [sep, <div key={m.id} style={{ alignSelf: "center", fontSize: 11.5, color: "var(--muted)", margin: "4px 0", textAlign: "center" }}>{m.body}</div>];
          const mine = m.sender_id === me.userId;
          if (m.deleted) {
            return [sep, <div key={m.id} id={`chat-msg-${m.id}`} style={{ alignSelf: "center", fontSize: 11.5, color: "var(--muted)", margin: "4px 0" }}>{mine ? "You" : m.sender_name || "Someone"} recalled a message</div>];
          }
          const receipt = mine ? receiptFor(m, active, reads, me.userId) : null;
          const recipients = receipt ? receipt.readers.length + receipt.unread.length : 0;
          const canRecall = mine && Date.now() - new Date(m.created_at).getTime() < RECALL_HOURS * 3600_000;
          const mentionsMe = !mine && (m.mention_all || (m.mentions || []).includes(me.userId));
          return [sep, (
            <div key={m.id} id={`chat-msg-${m.id}`} style={{ display: "flex", flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start", marginTop: 2, borderRadius: 8 }}>
              {m.ai ? <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "#7c3aed", fontWeight: 700, margin: "4px 0 2px 4px" }}><Sparkles size={11} /> FlowDesk Assistant</div>
                : !mine && active.kind === "GROUP" && <div style={{ fontSize: 11, color: "var(--muted)", margin: "4px 0 2px 4px" }}>{m.sender_name || "Former user"}</div>}
              <div className="chat-bubble" style={{ position: "relative", maxWidth: "min(75%, 560px)", padding: "8px 11px", borderRadius: 12, borderBottomRightRadius: mine ? 4 : 12, borderBottomLeftRadius: mine ? 12 : 4,
                background: mine ? (m.urgent ? "#b91c1c" : "#1d4ed8") : "var(--surface)", color: mine ? "#fff" : "var(--text)",
                border: mine ? "none" : m.urgent ? "2px solid #dc2626" : mentionsMe ? "2px solid #f59e0b" : m.ai ? "1px solid #c4b5fd" : "1px solid var(--border)",
                fontSize: 13.5, lineHeight: 1.4, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {m.urgent && <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 700, marginBottom: 3, color: mine ? "#fecaca" : "#dc2626" }}><BellRing size={12} /> URGENT</div>}
                {m.reply_to && (
                  <button type="button" onClick={() => jumpTo(m.reply_to!.id)}
                    style={{ display: "block", width: "100%", textAlign: "left", border: "none", cursor: "pointer", marginBottom: 5, padding: "4px 8px", borderRadius: 6, fontSize: 12,
                      borderLeft: `3px solid ${mine ? "rgba(255,255,255,.7)" : "#1d4ed8"}`, background: mine ? "rgba(255,255,255,.14)" : "var(--surface-soft)", color: "inherit" }}>
                    <div style={{ fontWeight: 700, fontSize: 11.5 }}>{m.reply_to.sender_name || "Someone"}</div>
                    <div style={{ opacity: 0.85, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {m.reply_to.deleted ? "Recalled message" : m.reply_to.body || (m.reply_to.files ? `📎 ${m.reply_to.files} file${m.reply_to.files === 1 ? "" : "s"}` : "")}
                    </div>
                  </button>
                )}
                <MessageText body={m.body} names={memberNames} myName={me.fullName} mine={mine} />
                {m.files.map((f) => <Attachment key={f.id} f={f} mine={mine} />)}
                <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, fontSize: 10.5, opacity: 0.8, marginTop: 3 }}>
                  <button type="button" onClick={() => { setReplyTo(m); draftRef.current?.focus(); }} title="Reply" style={metaBtn}><Reply size={12} /></button>
                  <button type="button" onClick={() => setReactFor(reactFor === m.id ? null : m.id)} title="React" style={metaBtn}><Smile size={12} /></button>
                  {aiStatus.readsMessages && !mine && m.body && <button type="button" onClick={() => void runAiHelper("translate", m)} disabled={aiBusy} title="Translate (only you see it)" style={metaBtn}><Languages size={12} /></button>}
                  {canRecall && <button type="button" onClick={() => void recallMessage(m)} title={`Recall (within ${RECALL_HOURS} hours)`} style={metaBtn}><Undo2 size={12} /></button>}
                  <span>{new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                  {receipt && recipients > 0 && (
                    <button type="button" onClick={() => setReadersFor(m)} title="See who has read it" style={{ ...metaBtn, fontWeight: 700, textDecoration: "underline dotted" }}>
                      {active.kind === "DIRECT" ? (receipt.unread.length ? "Unread" : "Read") : receipt.unread.length ? `${receipt.unread.length} unread` : "All read"}
                    </button>
                  )}
                </div>
                {reactFor === m.id && (
                  <div style={{ position: "absolute", zIndex: 5, [mine ? "right" : "left"]: 0, bottom: "100%", marginBottom: 4, display: "flex", gap: 2, padding: 4, background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 20, boxShadow: "0 6px 18px rgba(0,0,0,.15)" }}>
                    {REACTIONS.map((e) => (
                      <button key={e} type="button" onClick={() => void react(m, e)} style={{ border: "none", background: "transparent", cursor: "pointer", fontSize: 18, padding: "2px 4px" }}>{e}</button>
                    ))}
                  </div>
                )}
              </div>
              {(m.reactions || []).length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 3, justifyContent: mine ? "flex-end" : "flex-start" }}>
                  {(m.reactions || []).map((r) => {
                    const minePick = r.user_ids.includes(me.userId);
                    return (
                      <button key={r.emoji} type="button" onClick={() => void react(m, r.emoji)} title={r.names.join(", ")}
                        style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 12, padding: "1px 7px", borderRadius: 12, cursor: "pointer",
                          border: `1px solid ${minePick ? "#1d4ed8" : "var(--border)"}`, background: minePick ? "#eff6ff" : "var(--surface)", color: "var(--text)" }}>
                        <span>{r.emoji}</span><span>{r.user_ids.length}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )];
        })}
        {aiPendingSince && !aiAnswered && (
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#7c3aed", margin: "6px 4px" }}><Sparkles size={12} /> FlowDesk Assistant is answering…</div>
        )}
      </div>
      <div style={{ borderTop: "1px solid var(--border)", padding: 10, position: "relative" }}
        onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); addFiles(e.dataTransfer.files); }}>
        {replyTo && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, padding: "6px 10px", borderLeft: "3px solid #1d4ed8", background: "var(--surface-soft)", borderRadius: 6, fontSize: 12 }}>
            <Reply size={13} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700 }}>Replying to {replyTo.sender_id === me.userId ? "yourself" : replyTo.sender_name || "Someone"}</div>
              <div style={{ color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{replyTo.body || (replyTo.files.length ? `📎 ${replyTo.files.length} file(s)` : "")}</div>
            </div>
            <button type="button" onClick={() => setReplyTo(null)} aria-label="Cancel reply" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--muted)", display: "flex" }}><X size={14} /></button>
          </div>
        )}
        {urgent && (
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, padding: "6px 10px", background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", borderRadius: 6, fontSize: 12 }}>
            <BellRing size={13} /> Urgent: a push and an email go out now, even to people who muted this chat, then reminders every 15 minutes until they read it.
          </div>
        )}
        {files.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
            {files.map((f, i) => (
              <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, background: "var(--surface-soft)", border: "1px solid var(--border)", borderRadius: 14, padding: "3px 8px 3px 10px" }}>
                <Paperclip size={11} /> {f.name} <span style={{ color: "var(--muted)" }}>{fileSize(f.size)}</span>
                <button type="button" onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label="Remove file" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--muted)", padding: 0, display: "flex" }}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        {mentionCandidates.length > 0 && (
          <div style={{ position: "absolute", left: 60, bottom: "100%", marginBottom: -4, width: 280, maxHeight: 240, overflowY: "auto", background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, boxShadow: "0 10px 30px rgba(0,0,0,.15)", zIndex: 6 }}>
            {mentionCandidates.map((c, i) => (
              <button key={c.id} type="button" onMouseDown={(e) => { e.preventDefault(); pickMention(c.name); }}
                style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", padding: "7px 10px", border: "none", background: i === mentionIndex ? "var(--surface-soft)" : "transparent", color: "var(--text)", cursor: "pointer", fontSize: 13 }}>
                {c.id === "*" ? <Users size={14} /> : c.id === "ai" ? <Sparkles size={14} color="#7c3aed" /> : <Avatar name={c.name} size={22} />}
                <span>{c.id === "*" ? "Everyone in this group" : c.id === "ai" ? "Assistant - ask FlowDesk a general question here" : c.name}</span>
              </button>
            ))}
          </div>
        )}
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
          <input ref={fileRef} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
          <button type="button" className="ep-btn-outline" title={`Attach files (up to ${MAX_FILES}, ${MAX_FILE_MB} MB each)`} onClick={() => fileRef.current?.click()} style={{ padding: "8px 10px" }}><Paperclip size={16} /></button>
          <button type="button" className="ep-btn-outline" title="Send as urgent (DING): push + email now, reminders until read" onClick={() => setUrgent(!urgent)}
            style={{ padding: "8px 10px", ...(urgent ? { background: "#dc2626", color: "#fff", borderColor: "#dc2626" } : {}) }}><BellRing size={16} /></button>
          <textarea ref={draftRef} value={draft} rows={1} maxLength={4000}
            onChange={(e) => onDraftChange(e.target.value, e.target.selectionStart)}
            onKeyDown={(e) => {
              if (mentionCandidates.length) {
                if (e.key === "ArrowDown") { e.preventDefault(); setMentionIndex((mentionIndex + 1) % mentionCandidates.length); return; }
                if (e.key === "ArrowUp") { e.preventDefault(); setMentionIndex((mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length); return; }
                if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pickMention(mentionCandidates[mentionIndex].name); return; }
                if (e.key === "Escape") { setMentionQuery(null); return; }
              }
              if (e.key === "Escape" && replyTo) { setReplyTo(null); return; }
              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
            }}
            onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
            placeholder={active.kind === "GROUP" ? `Write a message. @ to mention someone${aiStatus.available ? " or @Assistant" : ""}. Enter sends, Shift+Enter for a new line` : `Write a message${aiStatus.available ? " (@Assistant for a FlowDesk question)" : ""}. Enter sends, Shift+Enter for a new line`}
            style={{ flex: 1, resize: "none", minHeight: 38, maxHeight: 140, padding: "9px 11px", border: `1px solid ${urgent ? "#dc2626" : "var(--border)"}`, borderRadius: 8, background: "var(--surface)", color: "var(--text)", fontSize: 13.5, fontFamily: "inherit" }} />
          <button type="button" className="button button-primary" onClick={() => void send()} disabled={sending || (!draft.trim() && !files.length)}
            style={{ padding: "8px 14px", display: "flex", alignItems: "center", gap: 6, ...(urgent ? { background: "#dc2626", borderColor: "#dc2626" } : {}) }}>
            <Send size={15} /> {sending ? "Sending…" : urgent ? "Send urgent" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );

  const readers = readersFor && active ? receiptFor(readersFor, active, reads, me.userId) : null;

  return (
    <div className="ep-page">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0 }}>Chat</h2>
          <div style={{ fontSize: 12.5, color: "var(--muted)" }}>Message colleagues one-to-one or in groups. Only the people in a chat can read it.</div>
        </div>
        <div className="ep-tabs" style={{ margin: 0 }}>
          <a href="#" className={`ep-tab ${tab === "CHATS" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("CHATS"); }}><MessageSquarePlus size={14} /> My chats</a>
          <a href="#" className={`ep-tab ${tab === "DIRECTORY" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("DIRECTORY"); }}><Building2 size={14} /> Directory</a>
          {me.role === "ADMIN" && <a href="#" className={`ep-tab ${tab === "PERFORMANCE" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("PERFORMANCE"); }}><Gauge size={14} /> Performance</a>}
          {me.role === "ADMIN" && <a href="#" className={`ep-tab ${tab === "SETTINGS" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("SETTINGS"); }}><Settings size={14} /> Chat settings</a>}
          {me.role === "ADMIN" && <a href="#" className={`ep-tab ${tab === "RECORDS" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("RECORDS"); }}><ShieldCheck size={14} /> Chat records</a>}
        </div>
      </div>
      {tab === "PERFORMANCE" && me.role === "ADMIN" ? <ChatPerformance />
        : tab === "RECORDS" && me.role === "ADMIN" ? <ChatRecords />
        : tab === "SETTINGS" && me.role === "ADMIN" ? <ChatSettings />
        : tab === "DIRECTORY" ? <Directory me={me.userId} onOpen={openDirect} />
        : (
          <div style={{ display: "flex", height: "calc(100vh - 190px)", minHeight: 420, border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden", background: "var(--surface)" }}>
            {showList && list}
            {showThread && thread}
          </div>
        )}
      {readersFor && readers && (
        <Modal title="Read receipts" onClose={() => setReadersFor(null)}>
          <div style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 10, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>"{readersFor.body.length > 120 ? `${readersFor.body.slice(0, 119)}…` : readersFor.body || "📎 file"}"</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 14 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: "#b91c1c" }}>Unread ({readers.unread.length})</div>
              {readers.unread.length ? readers.unread.map((n) => <div key={n} style={{ fontSize: 13, padding: "3px 0" }}>{n}</div>) : <div style={{ fontSize: 12.5, color: "var(--muted)" }}>Nobody</div>}
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6, color: "#047857" }}>Read ({readers.readers.length})</div>
              {readers.readers.length ? readers.readers.map((n) => <div key={n} style={{ fontSize: 13, padding: "3px 0" }}>{n}</div>) : <div style={{ fontSize: 12.5, color: "var(--muted)" }}>Nobody yet</div>}
            </div>
          </div>
        </Modal>
      )}
      {aiResult && (
        <Modal title={aiResult.title} onClose={() => setAiResult(null)} width={520}>
          <div style={{ fontSize: 13.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 }}>{aiResult.text}</div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 12, gap: 8 }}>
            <span style={{ fontSize: 11.5, color: "var(--muted)" }}><Sparkles size={11} /> Written by AI - only you see this. Check it before relying on it.</span>
            <button type="button" className="ep-btn-outline" onClick={() => void navigator.clipboard?.writeText(aiResult.text)}>Copy</button>
          </div>
        </Modal>
      )}
      {picker === "DIRECT" && (
        <PeoplePicker title="New chat" multi={false} exclude={[me.userId]} onClose={() => setPicker(null)}
          onDone={async (ids) => { const c = await api.chatOpenDirect(ids[0]); setPicker(null); await loadConvs(); setActiveId(c.id); }} />
      )}
      {picker === "GROUP" && (
        <PeoplePicker title="New group" multi withGroupName exclude={[me.userId]} onClose={() => setPicker(null)}
          onDone={async (ids, name) => { const c = await api.chatCreateGroup(name, ids); setPicker(null); await loadConvs(); setActiveId(c.id); }} />
      )}
      {picker === "ADD" && active && (
        <PeoplePicker title={`Add people to ${active.title || "the group"}`} multi exclude={active.members.map((m) => m.id)} onClose={() => setPicker(null)}
          onDone={async (ids) => { await api.chatAddMembers(active.id, ids); setPicker(null); await loadConvs(); }} />
      )}
    </div>
  );
}
