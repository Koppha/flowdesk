import React, { useRef, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { aiFillPlacements, type AiPlacement, type LayoutItem } from "../shared/aiPdfFill";
import { AiModelSelect, AiRunStatus, useAiFillRunner } from "./AiModelSelect";

// "Fill with AI" for Quick Sign and Request Signature: type what should go
// on the form, the AI says where each value goes, and the person ticks the
// ones to add before anything is written to the document.
export default function AiFillBox({ getPdf, docKey, onApply, applyLabel = "Add to the document" }: {
  getPdf: () => Promise<any>;
  // Changes when another document is opened, so its text is read afresh.
  docKey: string;
  onApply: (placements: AiPlacement[]) => Promise<void>;
  applyLabel?: string;
}) {
  const [prompt, setPrompt] = useState("");
  const [applying, setApplying] = useState(false);
  const [found, setFound] = useState<Array<AiPlacement & { keep: boolean }> | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const cache = useRef<{ key: string; current: LayoutItem[] | null }>({ key: "", current: null });

  // The model to try first, and "try another" when one is slow or fails;
  // a new answer replaces the tick list.
  const ai = useAiFillRunner(async (model, signal) => {
    if (cache.current.key !== docKey) cache.current = { key: docKey, current: null };
    const pdf = await getPdf();
    const r = await aiFillPlacements(pdf, prompt, cache.current, model, signal);
    if (signal.aborted) return r;
    setFound(r.placements.map((p) => ({ ...p, keep: true })));
    setNote(r.placements.length ? r.note : r.note || "The AI couldn't match anything to this form - say what goes next to which label.");
    return r;
  });
  const busy = ai.busy;
  function ask() {
    setError(""); setNote(""); setFound(null);
    void ai.go();
  }

  async function apply() {
    if (!found) return;
    const chosen = found.filter((f) => f.keep).map(({ keep, ...p }) => p);
    if (!chosen.length) return;
    setApplying(true); setError("");
    try {
      await onApply(chosen);
      setFound(null);
      setNote(`Added ${chosen.length} value${chosen.length === 1 ? "" : "s"} - check them on the page.`);
    } catch (e: any) {
      setError(e?.message || "Couldn't add the text.");
    } finally {
      setApplying(false);
    }
  }

  const box: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 10, padding: 12, display: "flex", flexDirection: "column", gap: 8, background: "var(--surface)" };
  return (
    <div style={box}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}><Sparkles size={14} color="#7c3aed" /> Fill with AI</div>
      <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3}
        placeholder={"What should go on the form? e.g.\nName: my name, Date: today, Amount: M1,200"}
        style={{ font: "inherit", fontSize: 12.5, padding: "8px 10px", border: "1px solid var(--border)", borderRadius: 7, background: "var(--surface-soft)", color: "var(--text)", resize: "vertical", width: "100%", boxSizing: "border-box" }} />
      <AiModelSelect state={ai.model} disabled={busy} />
      <button type="button" onClick={() => ask()} disabled={busy || applying || !prompt.trim()}
        style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6, padding: "7px 12px", border: "none", borderRadius: 7, background: "#7c3aed", color: "#fff", cursor: "pointer", fontSize: 12, fontWeight: 600, opacity: busy || !prompt.trim() ? 0.6 : 1 }}>
        {busy ? <><Loader2 size={13} className="spin" /> Reading the form…</> : <><Sparkles size={13} /> Fill the form</>}
      </button>
      {found && found.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>Tick what to add ({found.filter((f) => f.keep).length} of {found.length})</div>
          {found.map((f, i) => (
            <label key={i} style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, cursor: "pointer" }}>
              <input type="checkbox" checked={f.keep} onChange={(e) => setFound((all) => all!.map((x, j) => (j === i ? { ...x, keep: e.target.checked } : x)))} style={{ marginTop: 2, minHeight: 0 }} />
              <span><b>{f.text}</b> <span style={{ color: "var(--muted)" }}>· page {f.pageNumber}</span></span>
            </label>
          ))}
          <button type="button" onClick={() => void apply()} disabled={applying || !found.some((f) => f.keep)}
            style={{ marginTop: 4, padding: "7px 12px", border: "none", borderRadius: 7, background: "#1d4ed8", color: "#fff", cursor: "pointer", fontSize: 12, fontWeight: 600, opacity: applying ? 0.7 : 1 }}>
            {applying ? "Adding…" : applyLabel}
          </button>
        </div>
      )}
      <AiRunStatus runner={ai} />
      {note && <div style={{ fontSize: 12, color: "var(--text)" }}>{note}</div>}
      {error && <div style={{ fontSize: 12, color: "#dc2626" }}>{error}</div>}
      <div style={{ fontSize: 11, color: "var(--muted)" }}>The form's text and your instruction go to the AI service set up for FlowDesk. Check every value.</div>
    </div>
  );
}
