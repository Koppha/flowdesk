import { useEffect, useState, type CSSProperties } from "react";
import { Smartphone } from "lucide-react";
import { api, type PhonePromptConfig } from "../api";

// Settings > Phone number prompt (admins): switch the "Add your phone number"
// pop-up on or off and write what it says. People who already have a number
// never see it.

const input: CSSProperties = { width: "100%", boxSizing: "border-box", padding: "8px 10px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", font: "inherit", fontSize: 13 };

export default function PhonePromptSettings() {
  const [cfg, setCfg] = useState<PhonePromptConfig | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const load = (c: PhonePromptConfig) => { setCfg(c); setEnabled(c.enabled); setTitle(c.title); setMessage(c.message); };
  useEffect(() => { api.phonePromptConfig().then(load).catch((e) => setNote({ ok: false, text: e.message })); }, []);

  if (!cfg) return <div style={{ fontSize: 12.5, color: note ? "#b91c1c" : "var(--muted)" }}>{note?.text || "Loading…"}</div>;
  const dirty = enabled !== cfg.enabled || title.trim() !== cfg.title || message.trim() !== cfg.message;

  async function save(next?: { enabled: boolean }) {
    setSaving(true); setNote(null);
    try {
      const c = await api.savePhonePromptConfig({ enabled: next?.enabled ?? enabled, title: title.trim(), message: message.trim() });
      load(c);
      setNote({ ok: true, text: c.enabled ? "Saved - people without a phone number see this at their next login." : "Saved - the prompt is off; nobody sees it." });
    } catch (e: any) {
      setNote({ ok: false, text: e.message });
    } finally { setSaving(false); }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, marginBottom: 18 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", border: "1px solid var(--border)", borderRadius: 9, background: enabled ? "#ecfdf5" : "var(--surface-soft)", cursor: "pointer" }}>
        <input type="checkbox" checked={enabled} disabled={saving} style={{ width: 16, height: 16, minHeight: 0 }}
          onChange={(e) => { setEnabled(e.target.checked); void save({ enabled: e.target.checked }); }} />
        <span style={{ fontSize: 13 }}>
          <b>Ask people to add their phone number</b>
          <span style={{ display: "block", fontSize: 11.5, color: "var(--muted)" }}>
            {enabled ? "On - everyone with no phone number on their profile sees the pop-up at login (\"Later\" hides it until the next login)." : "Off - nobody sees the pop-up."}
          </span>
        </span>
      </label>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(260px, 380px)", gap: 16, alignItems: "start" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <label style={{ display: "grid", gap: 4, fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>
            Title
            <input style={input} value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label style={{ display: "grid", gap: 4, fontSize: 12, fontWeight: 600, color: "var(--muted)" }}>
            <span style={{ display: "flex", justifyContent: "space-between" }}>Message <span style={{ fontWeight: 400 }}>{message.length}/600</span></span>
            <textarea style={{ ...input, minHeight: 110, resize: "vertical" }} value={message} maxLength={600} onChange={(e) => setMessage(e.target.value)} />
          </label>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" className="ep-btn" disabled={!dirty || saving || !title.trim() || !message.trim()} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
            <button type="button" className="ep-btn-outline" disabled={saving}
              onClick={() => { setTitle(cfg.defaults.title); setMessage(cfg.defaults.message); }}>Use the original wording</button>
            {cfg.updated_at && <span style={{ fontSize: 11.5, color: "var(--muted)" }}>Last changed {new Date(cfg.updated_at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}{cfg.updated_by ? ` by ${cfg.updated_by}` : ""}</span>}
          </div>
          {note && <div style={{ fontSize: 12.5, color: note.ok ? "#047857" : "#b91c1c" }}>{note.text}</div>}
        </div>

        {/* What people will see */}
        <div style={{ border: "1px solid var(--border)", borderRadius: 12, padding: 16, background: "var(--surface)", opacity: enabled ? 1 : 0.55 }}>
          <div style={{ fontSize: 10.5, fontWeight: 700, color: "var(--muted)", textTransform: "uppercase", marginBottom: 10 }}>Preview</div>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
            <span style={{ width: 36, height: 36, borderRadius: 10, background: "#eaf2ff", color: "#1d4ed8", display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}><Smartphone size={18} /></span>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 14.5 }}>{title.trim() || "…"}</div>
              <div style={{ fontSize: 12.5, color: "var(--muted)", marginTop: 4, whiteSpace: "pre-line", overflowWrap: "anywhere" }}>{message.trim() || "…"}</div>
            </div>
          </div>
          <div style={{ marginTop: 12, padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12, color: "var(--muted)" }}>+266 &nbsp;6222 7247</div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 10 }}>
            <span style={{ fontSize: 11.5, padding: "5px 10px", border: "1px solid var(--border)", borderRadius: 7 }}>Later</span>
            <span style={{ fontSize: 11.5, padding: "5px 10px", borderRadius: 7, background: "#1d4ed8", color: "#fff" }}>Save my number</span>
          </div>
        </div>
      </div>
    </div>
  );
}
