import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { FileText, Loader2, Search, User, Wrench, PenLine, ClipboardList, CheckCircle2, Compass, X } from "lucide-react";
import { api } from "../api";

// Quick Search (header and Dashboard card): searches what this person can see
// in FlowDesk as they type - pages, people, advances, clearances and claims,
// custom-process requests, maintenance and documents (backend GET /search).
// Each box has its own results; only the newest answer is shown (a slow,
// older reply never replaces a newer one); the list closes on Escape, on a
// click outside or after choosing, and the browser's own suggestion list is
// switched off so nothing else covers the page.

export type SearchPage = { key: string; label: string; onSelect: () => void };
export type SearchHandlers = {
  pages: SearchPage[];
  typeLabel: (code: string | null | undefined) => string;
  advanceRef: (a: any) => string;
  advanceStage: (a: any) => string;
  myId: string | null;
  openAdvance: (id: string) => void;
  openClearance: (id: string) => void;
  openRequest: (typeId: string) => void;
  openMaintenance: () => void;
  openDocuments: () => void;
};

// refine: a "Did you mean" suggestion - choosing it searches for that text.
type Item = { key: string; group: string; icon: React.ReactNode; title: string; detail: string; onSelect: () => void; refine?: string };
export type GlobalSearchHandle = { focus: () => void };

const GROUPS = ["Pages", "Advances", "Clearances & claims", "Requests", "Maintenance", "Documents", "People", "Did you mean"];
const yearOf = (d: string) => (d ? new Date(d).getFullYear() : new Date().getFullYear());
const refDigits = (id: string) => (String(id).replace(/\D/g, "").slice(-5) || "0").padStart(5, "0");
const pretty = (s: string) => String(s || "").replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

const GlobalSearch = forwardRef<GlobalSearchHandle, { variant: "header" | "card"; placeholder: string; h: SearchHandlers }>(function GlobalSearch({ variant, placeholder, h }, ref) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<any>(null);
  const [active, setActive] = useState(0);
  const seq = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }));

  // Live search: 250 ms after the last key; stale answers are dropped.
  useEffect(() => {
    const term = q.trim();
    const mine = ++seq.current;
    if (term.length < 2) { setData(null); setLoading(false); return; }
    setLoading(true);
    const t = window.setTimeout(() => {
      api.dashboardSearch(term)
        .then((r: any) => { if (mine === seq.current) setData(r); })
        .catch(() => { if (mine === seq.current) setData(null); })
        .finally(() => { if (mine === seq.current) setLoading(false); });
    }, 250);
    return () => window.clearTimeout(t);
  }, [q]);

  useEffect(() => {
    function onDown(e: MouseEvent) { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  const items = useMemo<Item[]>(() => {
    const term = q.trim().toLowerCase();
    if (!term) return [];
    const out: Item[] = [];
    const words = term.split(/\s+/);
    for (const p of h.pages) {
      if (words.every((w) => p.label.toLowerCase().includes(w))) out.push({ key: `page-${p.key}`, group: "Pages", icon: <Compass size={15} />, title: p.label, detail: "Open page", onSelect: p.onSelect });
    }
    const d = data || {};
    for (const a of d.advances || []) out.push({
      key: `adv-${a.id}`, group: "Advances", icon: <FileText size={15} />,
      title: `${h.advanceRef(a)} · ${a.requester_name || "—"}`,
      detail: [h.typeLabel(a.type), h.advanceStage(a), a.places, a.purpose].filter(Boolean).join(" · "),
      onSelect: () => h.openAdvance(a.id)
    });
    for (const c of d.claims || []) out.push({
      key: `clr-${c.id}`, group: "Clearances & claims", icon: <CheckCircle2 size={15} />,
      title: `${c.kind === "CLAIM" ? "CLM" : "CL"}-${yearOf(c.created_at)}-${refDigits(c.id)} · ${c.requester_name || "—"}`,
      detail: [c.kind === "CLAIM" ? "Claim (no advance)" : "Clearance", h.typeLabel(c.type), pretty(c.status)].filter(Boolean).join(" · "),
      onSelect: () => h.openClearance(c.id)
    });
    for (const r of d.requests || []) out.push({
      key: `req-${r.id}`, group: "Requests", icon: <ClipboardList size={15} />,
      title: `${r.type_name}${r.type_code === "CHANGE_REQUEST" ? ` · CHG-${String(r.id).slice(0, 8).toUpperCase()}` : ""} · ${r.requester_name || "—"}`,
      detail: [pretty(r.status), r.summary].filter(Boolean).join(" · "),
      onSelect: () => h.openRequest(r.type_id)
    });
    for (const m of d.maintenance || []) out.push({
      key: `mnt-${m.id}`, group: "Maintenance", icon: <Wrench size={15} />,
      title: `${m.request_no || "Maintenance"} · ${m.site_name || "—"}`,
      detail: [pretty(m.status), m.category, m.description].filter(Boolean).join(" · "),
      onSelect: h.openMaintenance
    });
    for (const doc of d.documents || []) out.push({
      key: `doc-${doc.id}`, group: "Documents", icon: <PenLine size={15} />,
      title: doc.title || "Document",
      detail: [pretty(doc.status), doc.verification_code, doc.created_by_name ? `from ${doc.created_by_name}` : ""].filter(Boolean).join(" · "),
      onSelect: h.openDocuments
    });
    for (const u of d.people || []) out.push({
      key: `user-${u.id}`, group: "People", icon: <User size={15} />,
      title: u.full_name,
      detail: [u.title, u.division, u.email].filter(Boolean).join(" · "),
      onSelect: () => { if (u.email) window.location.href = `mailto:${u.email}`; }
    });
    // No person by that name: the closest names (typos, partial words).
    for (const name of d.suggestions || []) out.push({
      key: `suggest-${name}`, group: "Did you mean", icon: <Search size={15} />,
      title: name, detail: "Search for this name", onSelect: () => {}, refine: name
    });
    return out.sort((x, y) => GROUPS.indexOf(x.group) - GROUPS.indexOf(y.group));
  }, [q, data, h]);

  useEffect(() => { setActive(0); }, [items.length, q]);

  function choose(it: Item) {
    if (it.refine) { setQ(it.refine); setOpen(true); input.current?.focus(); return; }
    setOpen(false); setQ(""); it.onSelect();
  }
  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") { setOpen(false); (e.target as HTMLInputElement).blur(); return; }
    if (!items.length) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, items.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); const it = items[active]; if (it) choose(it); }
  }

  const showList = open && q.trim().length > 0;
  const listId = `quick-search-${variant}`;
  let lastGroup = "";
  return (
    <div ref={box} className={`gsearch gsearch-${variant}`}>
      <div className="gsearch-field">
        <Search size={15} aria-hidden className="gsearch-icon" />
        <input
          ref={input}
          type="search"
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          placeholder={placeholder}
          autoComplete="off" autoCorrect="off" spellCheck={false}
          role="combobox" aria-expanded={showList} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={showList && items[active] ? `${listId}-${active}` : undefined}
        />
        {q ? (
          <button type="button" className="gsearch-clear" aria-label="Clear the search" onClick={() => { setQ(""); input.current?.focus(); }}><X size={14} /></button>
        ) : variant === "header" ? <kbd>Ctrl + K</kbd> : null}
      </div>
      {showList && (
        <div className="gsearch-list" role="listbox" id={listId}>
          {q.trim().length < 2 && !items.length ? <div className="gsearch-empty">Keep typing…</div>
            : !items.length && loading ? <div className="gsearch-empty"><Loader2 size={14} className="spin" /> Searching…</div>
            : !items.length ? <div className="gsearch-empty">Nothing found for “{q.trim()}”.</div>
            : (items.every((it) => it.refine) && !loading ? [<div key="none" className="gsearch-empty">Nothing found for “{q.trim()}”.</div>] : []).concat(items.map((it, i) => {
              const header = it.group !== lastGroup ? (lastGroup = it.group) : null;
              return (
                <React.Fragment key={it.key}>
                  {header && <div className="gsearch-group">{header}</div>}
                  <div id={`${listId}-${i}`} role="option" aria-selected={i === active}
                    className={`gsearch-item${i === active ? " is-active" : ""}`}
                    onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(it)}>
                    <span className="gsearch-item-icon" aria-hidden>{it.icon}</span>
                    <span className="gsearch-item-text">
                      <span className="gsearch-item-title">{it.title}</span>
                      {it.detail && <span className="gsearch-item-detail">{it.detail}</span>}
                    </span>
                  </div>
                </React.Fragment>
              );
            }))}
          {loading && items.length > 0 && <div className="gsearch-empty gsearch-more"><Loader2 size={13} className="spin" /> Looking for more…</div>}
        </div>
      )}
    </div>
  );
});

export default GlobalSearch;
