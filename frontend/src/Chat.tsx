// Staff Chat: 1-to-1 and group conversations with files (backend modules/chat).
// Polls for new messages (every 3 s in the open chat, 5 s for the list) while
// the tab is visible. Admins also get "Chat records": a logged, reasoned
// transcript export of one conversation - they never browse messages here.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, BellOff, Bell, Download, FileText, LogOut, MessageSquarePlus, Paperclip, Pencil, Search, Send, Trash2, UserPlus, Users, X, ShieldCheck } from "lucide-react";
import Swal from "sweetalert2";
import { api, type ChatConversation, type ChatMessage, type ChatFile } from "./api";

type Me = { userId: string; role: string; fullName: string };
type Person = { id: string; full_name: string | null; email: string | null; title?: string | null; department?: string | null };

const MAX_FILES = 5;
const MAX_FILE_MB = 25;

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
  if (c.kind === "GROUP") return `${c.members.length} people`;
  return c.members.find((m) => m.id !== me)?.title || "";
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
  if (m.deleted) return "Message deleted";
  const who = m.kind === "SYSTEM" ? "" : m.sender_id === me ? "You: " : c.kind === "GROUP" && m.sender_name ? `${m.sender_name.split(" ")[0]}: ` : "";
  return `${who}${m.body || (m.files ? `📎 ${m.files} file${m.files === 1 ? "" : "s"}` : "")}`;
}

function Avatar({ name, group, size = 38 }: { name: string | null; group?: boolean; size?: number }) {
  return (
    <div style={{ width: size, height: size, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: group ? "#ecfdf5" : "#eff6ff", color: group ? "#047857" : "#1d4ed8", fontWeight: 700, fontSize: size * 0.36 }}>
      {group ? <Users size={size * 0.45} /> : initials(name)}
    </div>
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

export default function Chat({ me, onUnreadChange }: { me: Me; onUnreadChange?: (n: number) => void }) {
  const [tab, setTab] = useState<"CHATS" | "RECORDS">("CHATS");
  const [convs, setConvs] = useState<ChatConversation[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [reads, setReads] = useState<{ user_id: string; last_read_at: string }[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [draft, setDraft] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [filter, setFilter] = useState("");
  const [picker, setPicker] = useState<null | "DIRECT" | "GROUP" | "ADD">(null);
  const [showPeople, setShowPeople] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth < 760);
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<string | null>(null);
  activeRef.current = activeId;
  const lastAtRef = useRef<string | null>(null);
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
      onUnreadChange?.(rows.filter((c) => !c.muted).reduce((s, c) => s + (c.unread || 0), 0));
    } catch { setConvs((prev) => prev ?? []); }
  }, [onUnreadChange]);

  useEffect(() => {
    void loadConvs();
    const t = setInterval(() => { if (document.visibilityState === "visible") void loadConvs(); }, 5000);
    return () => clearInterval(t);
  }, [loadConvs]);

  const active = useMemo(() => convs?.find((c) => c.id === activeId) ?? null, [convs, activeId]);

  const scrollToBottom = () => requestAnimationFrame(() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; });

  // Open a conversation: last 50 messages, then poll for newer ones.
  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    setMessages([]); setReads([]); setHasOlder(false); setLoadingMsgs(true); lastAtRef.current = null; stickToBottom.current = true;
    (async () => {
      try {
        const r = await api.chatMessages(activeId, { limit: 50 });
        if (cancelled) return;
        setMessages(r.messages); setReads(r.reads); setHasOlder(r.messages.length === 50);
        lastAtRef.current = r.messages.length ? r.messages[r.messages.length - 1].created_at : new Date(0).toISOString();
        scrollToBottom();
        void api.chatMarkRead(activeId).then(loadConvs);
      } catch (e: any) {
        if (!cancelled) void Swal.fire({ icon: "error", title: "Couldn't open the chat", text: e?.message || "" });
      } finally { if (!cancelled) setLoadingMsgs(false); }
    })();
    const t = setInterval(async () => {
      if (document.visibilityState !== "visible" || activeRef.current !== activeId || !lastAtRef.current) return;
      try {
        const r = await api.chatMessages(activeId, { after: lastAtRef.current, limit: 100 });
        if (activeRef.current !== activeId) return;
        setReads(r.reads);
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

  async function send() {
    if (!activeId || sending || (!draft.trim() && !files.length)) return;
    setSending(true);
    try {
      const msg = await api.chatSend(activeId, draft.trim(), files);
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      lastAtRef.current = msg.created_at;
      setDraft(""); setFiles([]); stickToBottom.current = true; scrollToBottom();
      void loadConvs();
    } catch (e: any) {
      void Swal.fire({ icon: "error", title: "Not sent", text: e?.message || "" });
    } finally { setSending(false); }
  }

  async function deleteMessage(m: ChatMessage) {
    const ok = await Swal.fire({ icon: "warning", title: "Delete this message?", text: "It disappears for everyone in this chat.", showCancelButton: true, confirmButtonText: "Delete", confirmButtonColor: "#dc2626" });
    if (!ok.isConfirmed) return;
    try { await api.chatDeleteMessage(m.id); setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, deleted: true, body: "", files: [] } : x))); void loadConvs(); }
    catch (e: any) { void Swal.fire({ icon: "error", title: "Couldn't delete", text: e?.message || "" }); }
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

  const shownConvs = useMemo(() => {
    const t = filter.trim().toLowerCase();
    return (convs || []).filter((c) => !t || convName(c, me.userId).toLowerCase().includes(t) || c.members.some((m) => String(m.full_name || "").toLowerCase().includes(t)));
  }, [convs, filter, me.userId]);

  // Seen by the other person (1-to-1): their last read time covers my last message.
  const otherReadAt = active?.kind === "DIRECT" ? reads[0]?.last_read_at : undefined;
  const myLast = [...messages].reverse().find((m) => m.sender_id === me.userId && m.kind === "TEXT");

  const showList = !narrow || !activeId;
  const showThread = !narrow || !!activeId;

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
        {convs === null ? <div style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>Loading…</div>
          : !shownConvs.length ? <div style={{ padding: 16, fontSize: 13, color: "var(--muted)" }}>{convs.length ? "No chats match." : "No chats yet. Start one with New chat."}</div>
          : shownConvs.map((c) => (
            <button key={c.id} type="button" onClick={() => setActiveId(c.id)}
              style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", padding: "10px 12px", border: "none", borderBottom: "1px solid var(--border)", cursor: "pointer",
                background: c.id === activeId ? "var(--surface-soft)" : "transparent", color: "var(--text)" }}>
              <Avatar name={convName(c, me.userId)} group={c.kind === "GROUP"} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                  <span style={{ fontWeight: c.unread ? 700 : 600, fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{convName(c, me.userId)}</span>
                  <span style={{ fontSize: 11, color: c.unread ? "#1d4ed8" : "var(--muted)", flexShrink: 0 }}>{c.last_message ? shortTime(c.last_message.created_at) : ""}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginTop: 2 }}>
                  <span style={{ fontSize: 12.5, color: c.unread ? "var(--text)" : "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{preview(c, me.userId)}</span>
                  <span style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    {c.muted && <BellOff size={12} color="var(--muted)" />}
                    {c.unread > 0 && <span style={{ background: c.muted ? "#94a3b8" : "#1d4ed8", color: "#fff", borderRadius: 10, fontSize: 10.5, fontWeight: 700, padding: "1px 7px" }}>{c.unread > 99 ? "99+" : c.unread}</span>}
                  </span>
                </div>
              </div>
            </button>
          ))}
      </div>
    </div>
  );

  let lastDay = "";
  const thread = !active ? (
    <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--muted)", fontSize: 13, padding: 24, textAlign: "center" }}>
      Choose a chat, or start a new one.<br />Chats are private to the people in them.
    </div>
  ) : (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
        {narrow && <button type="button" onClick={() => setActiveId(null)} aria-label="Back" style={{ border: "none", background: "transparent", cursor: "pointer", color: "var(--text)", display: "flex" }}><ArrowLeft size={18} /></button>}
        <Avatar name={convName(active, me.userId)} group={active.kind === "GROUP"} size={34} />
        <button type="button" onClick={() => setShowPeople(!showPeople)} style={{ flex: 1, minWidth: 0, textAlign: "left", border: "none", background: "transparent", cursor: "pointer", color: "var(--text)", padding: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{convName(active, me.userId)}</div>
          <div style={{ fontSize: 12, color: "var(--muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{convSub(active, me.userId)}{active.kind === "GROUP" ? " · see who" : ""}</div>
        </button>
        <button type="button" title={active.muted ? "Turn alerts back on" : "Mute: no push, email or badge for this chat"} onClick={() => void toggleMute()} className="ep-btn-outline" style={{ padding: "5px 8px" }}>{active.muted ? <BellOff size={14} /> : <Bell size={14} />}</button>
        {active.kind === "GROUP" && <button type="button" title="Add people" onClick={() => setPicker("ADD")} className="ep-btn-outline" style={{ padding: "5px 8px" }}><UserPlus size={14} /></button>}
        {active.kind === "GROUP" && <button type="button" title="Rename group" onClick={() => void rename()} className="ep-btn-outline" style={{ padding: "5px 8px" }}><Pencil size={14} /></button>}
        <button type="button" title={active.kind === "GROUP" ? "Leave group" : "Remove from my list"} onClick={() => void leave()} className="ep-btn-outline" style={{ padding: "5px 8px" }}><LogOut size={14} /></button>
      </div>
      {showPeople && (
        <div style={{ padding: "8px 14px", borderBottom: "1px solid var(--border)", background: "var(--surface-soft)", display: "flex", flexWrap: "wrap", gap: 6 }}>
          {active.members.map((m) => (
            <span key={m.id} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 14, padding: "3px 10px" }}>
              {m.full_name || m.email}{m.id === me.userId ? " (you)" : ""}{m.role === "OWNER" && active.kind === "GROUP" ? " · owner" : ""}
              {active.kind === "GROUP" && active.my_role === "OWNER" && m.id !== me.userId && (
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
          if (m.kind === "SYSTEM") return [sep, <div key={m.id} style={{ alignSelf: "center", fontSize: 11.5, color: "var(--muted)", margin: "4px 0" }}>{m.body}</div>];
          const mine = m.sender_id === me.userId;
          return [sep, (
            <div key={m.id} style={{ display: "flex", flexDirection: "column", alignItems: mine ? "flex-end" : "flex-start", marginTop: 2 }}>
              {!mine && active.kind === "GROUP" && <div style={{ fontSize: 11, color: "var(--muted)", margin: "4px 0 2px 4px" }}>{m.sender_name || "Former user"}</div>}
              <div className="chat-bubble" style={{ position: "relative", maxWidth: "min(75%, 560px)", padding: "8px 11px", borderRadius: 12, borderBottomRightRadius: mine ? 4 : 12, borderBottomLeftRadius: mine ? 12 : 4,
                background: m.deleted ? "transparent" : mine ? "#1d4ed8" : "var(--surface)", color: m.deleted ? "var(--muted)" : mine ? "#fff" : "var(--text)",
                border: m.deleted ? "1px dashed var(--border)" : mine ? "none" : "1px solid var(--border)", fontSize: 13.5, lineHeight: 1.4, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {m.deleted ? <em>Message deleted</em> : <>
                  {m.body}
                  {m.files.map((f) => <Attachment key={f.id} f={f} mine={mine} />)}
                </>}
                <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 6, fontSize: 10.5, opacity: 0.75, marginTop: 3 }}>
                  {new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  {mine && !m.deleted && myLast?.id === m.id && otherReadAt && otherReadAt >= m.created_at && <span>· Seen</span>}
                  {mine && !m.deleted && (
                    <button type="button" onClick={() => void deleteMessage(m)} title="Delete for everyone" style={{ border: "none", background: "transparent", cursor: "pointer", color: "inherit", padding: 0, display: "flex" }}><Trash2 size={11} /></button>
                  )}
                </div>
              </div>
            </div>
          )];
        })}
      </div>
      <div style={{ borderTop: "1px solid var(--border)", padding: 10 }}
        onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); addFiles(e.dataTransfer.files); }}>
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
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
          <input ref={fileRef} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
          <button type="button" className="ep-btn-outline" title={`Attach files (up to ${MAX_FILES}, ${MAX_FILE_MB} MB each)`} onClick={() => fileRef.current?.click()} style={{ padding: "8px 10px" }}><Paperclip size={16} /></button>
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={1} maxLength={4000}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
            onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files); } }}
            placeholder="Write a message. Enter sends, Shift+Enter for a new line"
            style={{ flex: 1, resize: "none", minHeight: 38, maxHeight: 140, padding: "9px 11px", border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", fontSize: 13.5, fontFamily: "inherit" }} />
          <button type="button" className="button button-primary" onClick={() => void send()} disabled={sending || (!draft.trim() && !files.length)} style={{ padding: "8px 14px", display: "flex", alignItems: "center", gap: 6 }}>
            <Send size={15} /> {sending ? "Sending…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="ep-page">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
        <div>
          <h2 style={{ margin: 0 }}>Chat</h2>
          <div style={{ fontSize: 12.5, color: "var(--muted)" }}>Message colleagues one-to-one or in groups. Only the people in a chat can read it.</div>
        </div>
        {me.role === "ADMIN" && (
          <div className="ep-tabs" style={{ margin: 0 }}>
            <a href="#" className={`ep-tab ${tab === "CHATS" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("CHATS"); }}><MessageSquarePlus size={14} /> My chats</a>
            <a href="#" className={`ep-tab ${tab === "RECORDS" ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setTab("RECORDS"); }}><ShieldCheck size={14} /> Chat records</a>
          </div>
        )}
      </div>
      {tab === "RECORDS" && me.role === "ADMIN" ? <ChatRecords /> : (
        <div style={{ display: "flex", height: "calc(100vh - 190px)", minHeight: 420, border: "1px solid var(--border)", borderRadius: 12, overflow: "hidden", background: "var(--surface)" }}>
          {showList && list}
          {showThread && thread}
        </div>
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
