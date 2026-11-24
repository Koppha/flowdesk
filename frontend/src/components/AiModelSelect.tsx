import React, { useEffect, useRef, useState } from "react";
import { api } from "../api";

// Fill with AI: which model to try first. "Automatic" = the admin's order
// (Settings > AI Assistant). Only shown when the admin lets people choose.
// The choice is remembered in this browser.

export type AiModelPick = { service: string; model: string };
type Choice = AiModelPick & { label: string };

const STORE = "flowdesk.aiFillModel";
let loaded: Promise<{ canChoose: boolean; models: Choice[] }> | null = null;

function readStored(): AiModelPick | null {
  try { const v = JSON.parse(localStorage.getItem(STORE) || "null"); return v && v.service && v.model ? v : null; } catch { return null; }
}
function writeStored(p: AiModelPick | null) {
  try { if (p) localStorage.setItem(STORE, JSON.stringify(p)); else localStorage.removeItem(STORE); } catch { /* private window */ }
}
const same = (a: AiModelPick | null, b: AiModelPick | null) => !!a && !!b && a.service === b.service && a.model === b.model;
/** "nvidia/nemotron-3-ultra-550b-a55b:free (OpenRouter)" -> "nemotron-3-ultra-550b-a55b (OpenRouter)" */
const shortLabel = (c: Choice) => c.label.replace(/^[^/(]+\//, "").replace(/:free\b/, "");

export function useAiFillModel() {
  const [models, setModels] = useState<Choice[]>([]);
  const [canChoose, setCanChoose] = useState(false);
  const [pick, setPickState] = useState<AiModelPick | null>(readStored);

  useEffect(() => {
    loaded ??= api.pdfAiModels().catch(() => ({ canChoose: false, models: [] }));
    let live = true;
    loaded.then((r) => {
      if (!live) return;
      setCanChoose(r.canChoose);
      setModels(r.models);
      // A remembered model the admin has since removed: back to automatic.
      if (pick && !r.models.some((m) => same(m, pick))) { writeStored(null); setPickState(null); }
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setPick = (p: AiModelPick | null) => { writeStored(p); setPickState(p); };
  /** The next model after the one that just answered or failed (wraps round). */
  const next = (after: AiModelPick | null): AiModelPick | null => {
    if (!models.length) return null;
    const from = after ?? pick;
    const i = from ? models.findIndex((m) => same(m, from)) : -1;
    const n = models[(i + 1) % models.length];
    return { service: n.service, model: n.model };
  };
  const labelOf = (p: { service?: string; model: string } | null) => {
    if (!p) return "";
    const c = models.find((m) => m.model === p.model && (!p.service || m.service === p.service));
    return c ? shortLabel(c) : p.model.replace(/^[^/]+\//, "").replace(/:free\b/, "");
  };
  return { models, canChoose: canChoose && models.length > 1, pick, setPick, next, labelOf };
}

export function AiModelSelect({ state, disabled }: { state: ReturnType<typeof useAiFillModel>; disabled?: boolean }) {
  if (!state.canChoose) return null;
  const value = state.pick ? `${state.pick.service}|${state.pick.model}` : "";
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--muted)" }}>
      Model
      <select value={value} disabled={disabled}
        onChange={(e) => {
          const [service, ...rest] = e.target.value.split("|");
          state.setPick(e.target.value ? { service, model: rest.join("|") } : null);
        }}
        style={{ flex: 1, minWidth: 0, padding: "4px 6px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text)", fontSize: 11.5, minHeight: 0 }}>
        <option value="">Automatic (admin's order)</option>
        {state.models.map((m) => <option key={`${m.service}|${m.model}`} value={`${m.service}|${m.model}`}>{shortLabel(m)}</option>)}
      </select>
    </label>
  );
}

// Runs one Fill with AI request with the chosen model, and lets the person
// give up on a slow one: after a few seconds "Taking long? Try <next>" stops
// waiting and asks the next model; after an answer or a failure, "Try
// another model" does the same.
type RunResult = { model: string; service: string; ms: number };
// retry = true when it re-asks with another model: the caller replaces the
// previous answer instead of adding to it.
export function useAiFillRunner(run: (model: AiModelPick | null, signal: AbortSignal, retry: boolean) => Promise<RunResult>) {
  const m = useAiFillModel();
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [last, setLast] = useState<RunResult | null>(null);
  const [tried, setTried] = useState<AiModelPick | null>(null);
  const [error, setError] = useState("");
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!busy) return;
    const started = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(t);
  }, [busy, tried]);
  useEffect(() => () => ctrl.current?.abort(), []);

  async function go(override?: AiModelPick | null, retry = false) {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const use = override !== undefined ? override : m.pick;
    setTried(use ?? (m.models[0] ? { service: m.models[0].service, model: m.models[0].model } : null));
    setBusy(true); setError(""); setLast(null);
    try {
      const r = await run(use, c.signal, retry);
      if (!c.signal.aborted) setLast(r);
    } catch (e: any) {
      if (!c.signal.aborted) setError(e?.message || "The AI couldn't fill the form right now.");
    } finally {
      if (ctrl.current === c) setBusy(false);
    }
  }
  function tryAnother() {
    const n = m.next(last ? { service: last.service, model: last.model } : tried);
    if (!n) return;
    m.setPick(n);
    void go(n, true);
  }
  const nextLabel = m.labelOf(m.next(last ? { service: last.service, model: last.model } : tried));
  return { model: m, busy, elapsed, last, tried, error, go, tryAnother, nextLabel, clearError: () => setError("") };
}

export function AiRunStatus({ runner }: { runner: ReturnType<typeof useAiFillRunner> }) {
  const { model: m, busy, elapsed, last, tried, error, tryAnother, nextLabel } = runner;
  const link: React.CSSProperties = { border: "none", background: "none", padding: 0, color: "#6d28d9", cursor: "pointer", fontSize: 11.5, fontWeight: 600, textDecoration: "underline" };
  if (busy) {
    return (
      <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
        Asking {tried ? m.labelOf(tried) : "the AI"}… {elapsed} s
        {m.canChoose && elapsed >= 8 && <> · <button type="button" style={link} onClick={tryAnother}>Taking long? Try {nextLabel}</button></>}
      </div>
    );
  }
  if (error) {
    return (
      <div style={{ fontSize: 11.5, color: "#b91c1c" }}>
        {error}
        {m.canChoose && <> <button type="button" style={link} onClick={tryAnother}>Try {nextLabel}</button></>}
      </div>
    );
  }
  if (last) {
    return (
      <div style={{ fontSize: 11, color: "var(--muted)" }}>
        Answered by {m.labelOf(last)} in {Math.max(1, Math.round(last.ms / 1000))} s
        {m.canChoose && <> · <button type="button" style={link} onClick={tryAnother}>Try another model</button></>}
      </div>
    );
  }
  return null;
}
