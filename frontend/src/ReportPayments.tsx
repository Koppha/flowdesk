// Payments report (Finance > Reports): everything Finance has paid out or
// received, with who did it and when - for the Treasury Manager, the HOD over
// Treasury and the CFO. Server: backend modules/treasury/payments-report.routes.ts.
import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, Download, Filter } from "lucide-react";
import { api } from "./api";
import { formatMoney } from "./constants";

type Kind = "payments" | "refunds" | "paybacks";
type Row = {
  source: string; id: string; reference_no: number | null; item_type: string; category: string;
  person: string | null; employee_no: string | null; company: string | null; division: string | null; department: string | null;
  paid_for_external: string | null; currency: string; amount: number | string; done_at: string; payment_reference: string | null;
  payment_method: string | null; done_by: string | null;
};

const KIND_LABEL: Record<Kind, { tab: string; title: string; doneBy: string; doneAt: string; empty: string }> = {
  payments: { tab: "Payments", title: "Advances and accommodation paid", doneBy: "Paid by", doneAt: "Paid on", empty: "Nothing was paid in this period." },
  refunds: { tab: "Refunds paid", title: "Refunds paid to staff (spent more than their advance, or trip claims)", doneBy: "Processed by", doneAt: "Paid on", empty: "No refunds were paid in this period." },
  paybacks: { tab: "Paybacks received", title: "Money paid back by staff (payback proofs verified, salary deductions recorded)", doneBy: "Recorded by", doneAt: "Recorded on", empty: "No paybacks were recorded in this period." }
};

const iso = (d: Date) => d.toISOString().slice(0, 10);
function fmtDate(s: string | null | undefined) {
  if (!s) return "—";
  return new Date(s).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

export default function ReportPayments({ onBack }: { onBack: () => void }) {
  const now = new Date();
  const [kind, setKind] = useState<Kind>("payments");
  const [from, setFrom] = useState(iso(new Date(now.getFullYear(), now.getMonth(), 1)));
  const [to, setTo] = useState(iso(now));
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [company, setCompany] = useState("");
  const [doneBy, setDoneBy] = useState("");
  const [category, setCategory] = useState("");
  const [search, setSearch] = useState("");

  async function load() {
    setLoading(true); setError(null);
    try {
      const r = await api.paymentsReport(kind, from, to);
      setRows(Array.isArray(r?.items) ? r.items : []);
    } catch (e: any) {
      setError(e?.message || "Couldn't load the report"); setRows([]);
    } finally { setLoading(false); }
  }
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [kind]);

  const companies = useMemo(() => [...new Set(rows.map((r) => r.company).filter(Boolean))].sort() as string[], [rows]);
  const people = useMemo(() => [...new Set(rows.map((r) => r.done_by || "Not recorded"))].sort(), [rows]);
  const categories = useMemo(() => [...new Set(rows.map((r) => r.category))].sort(), [rows]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => (!company || r.company === company)
      && (!doneBy || (r.done_by || "Not recorded") === doneBy)
      && (!category || r.category === category)
      && (!q || [r.person, r.employee_no, r.payment_reference, r.item_type, r.paid_for_external, r.reference_no ? `#${r.reference_no}` : ""].some((v) => String(v || "").toLowerCase().includes(q))));
  }, [rows, company, doneBy, category, search]);

  // Totals per currency, and per person who did it (never adding currencies together).
  const totals = useMemo(() => {
    const byCurrency = new Map<string, { n: number; sum: number }>();
    const byPerson = new Map<string, Map<string, { n: number; sum: number }>>();
    for (const r of shown) {
      const amt = Number(r.amount) || 0;
      const c = byCurrency.get(r.currency) || { n: 0, sum: 0 }; c.n++; c.sum += amt; byCurrency.set(r.currency, c);
      const who = r.done_by || "Not recorded";
      const pm = byPerson.get(who) || new Map(); const pc = pm.get(r.currency) || { n: 0, sum: 0 }; pc.n++; pc.sum += amt; pm.set(r.currency, pc); byPerson.set(who, pm);
    }
    return { byCurrency: [...byCurrency.entries()], byPerson: [...byPerson.entries()].sort((a, b) => a[0].localeCompare(b[0])) };
  }, [shown]);

  function exportCsv() {
    const L = KIND_LABEL[kind];
    const head = ["Reference", "Type", "Employee", "Employee No", "Company", "Division", "Department", "For (external)", "Currency", "Amount", L.doneAt, L.doneBy, "Payment reference", "Method"];
    const esc = (v: unknown) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [head.map(esc).join(",")].concat(shown.map((r) => [
      r.reference_no ? `#${r.reference_no}` : "", r.item_type, r.person, r.employee_no, r.company, r.division, r.department, r.paid_for_external,
      r.currency, (Number(r.amount) || 0).toFixed(2), r.done_at ? new Date(r.done_at).toISOString().slice(0, 10) : "", r.done_by || "Not recorded", r.payment_reference, r.payment_method
    ].map(esc).join(",")));
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${kind}-report-${from}-to-${to}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }

  const L = KIND_LABEL[kind];
  return (
    <div className="ep-page">
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
        <button type="button" className="ep-btn-outline" onClick={onBack}><ArrowLeft size={14} /> Reports</button>
        <div style={{ flex: 1, minWidth: 220 }}>
          <h2 style={{ margin: 0 }}>Payments report</h2>
          <div style={{ fontSize: 12.5, color: "var(--muted)" }}>Everything Finance has paid out or received - who did it, when, and the payment reference. All companies.</div>
        </div>
        <button type="button" className="ep-btn" onClick={exportCsv} disabled={!shown.length}><Download size={14} /> Export CSV</button>
      </div>

      <div className="ep-tabs" style={{ marginBottom: 12 }}>
        {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
          <a key={k} href="#" className={`ep-tab ${kind === k ? "active" : ""}`} onClick={(e) => { e.preventDefault(); setKind(k); setDoneBy(""); setCategory(""); }}>{KIND_LABEL[k].tab}</a>
        ))}
      </div>

      <div className="ep-panel" style={{ marginBottom: 12 }}>
        <div className="ep-panel-body" style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
          <Filter size={14} style={{ marginBottom: 10 }} />
          <div><label style={{ display: "block", fontSize: 12 }}>From</label><input className="ep-form-input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div><label style={{ display: "block", fontSize: 12 }}>To</label><input className="ep-form-input" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <button type="button" className="ep-btn" onClick={() => void load()} disabled={loading}>{loading ? "Loading…" : "Run report"}</button>
          <div><label style={{ display: "block", fontSize: 12 }}>Company</label>
            <select className="ep-select" value={company} onChange={(e) => setCompany(e.target.value)}><option value="">All</option>{companies.map((c) => <option key={c}>{c}</option>)}</select></div>
          <div><label style={{ display: "block", fontSize: 12 }}>{L.doneBy}</label>
            <select className="ep-select" value={doneBy} onChange={(e) => setDoneBy(e.target.value)}><option value="">Everyone</option>{people.map((p) => <option key={p}>{p}</option>)}</select></div>
          {categories.length > 1 && <div><label style={{ display: "block", fontSize: 12 }}>Type</label>
            <select className="ep-select" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">All</option>{categories.map((c) => <option key={c}>{c}</option>)}</select></div>}
          <div style={{ flex: 1, minWidth: 180 }}><label style={{ display: "block", fontSize: 12 }}>Search</label>
            <input className="ep-form-input" style={{ width: "100%" }} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, employee no, reference, #number" /></div>
        </div>
      </div>

      {error && <div style={{ color: "#b91c1c", fontSize: 13, marginBottom: 10 }}>{error}</div>}

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <div className="ep-panel" style={{ flex: "1 1 260px" }}>
          <div className="ep-panel-body">
            <div style={{ fontSize: 12, color: "var(--muted)" }}>{L.title} · {fmtDate(from)} – {fmtDate(to)}</div>
            {totals.byCurrency.length ? totals.byCurrency.map(([cur, t]) => (
              <div key={cur} style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{formatMoney(t.sum, cur)} <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--muted)" }}>· {t.n} item{t.n === 1 ? "" : "s"}</span></div>
            )) : <div style={{ fontSize: 14, marginTop: 4 }}>{loading ? "Loading…" : L.empty}</div>}
          </div>
        </div>
        {totals.byPerson.length > 0 && (
          <div className="ep-panel" style={{ flex: "1 1 320px" }}>
            <div className="ep-panel-body">
              <div style={{ fontSize: 12, color: "var(--muted)", marginBottom: 4 }}>By {L.doneBy.toLowerCase()}</div>
              {totals.byPerson.map(([who, m]) => (
                <div key={who} style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 13, padding: "3px 0" }}>
                  <a href="#" onClick={(e) => { e.preventDefault(); setDoneBy(doneBy === who ? "" : who); }} style={{ fontWeight: doneBy === who ? 700 : 500 }}>{who}</a>
                  <span>{[...m.entries()].map(([cur, t]) => `${formatMoney(t.sum, cur)} (${t.n})`).join(" + ")}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="ep-panel">
        <div style={{ overflowX: "auto" }}>
          <table className="table" style={{ width: "100%" }}>
            <thead>
              <tr>
                <th>{L.doneAt}</th><th>Reference</th><th>Type</th><th>Employee</th><th>Company</th><th>Division</th>
                <th style={{ textAlign: "right" }}>Amount</th><th>{L.doneBy}</th><th>Payment reference</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={`${r.source}-${r.id}`}>
                  <td>{fmtDate(r.done_at)}</td>
                  <td>{r.reference_no ? `#${r.reference_no}` : "—"}</td>
                  <td>{r.item_type}</td>
                  <td>{r.person || "—"}{r.paid_for_external ? <div style={{ fontSize: 11.5, color: "var(--muted)" }}>for {r.paid_for_external}</div> : null}</td>
                  <td>{r.company || "—"}</td>
                  <td>{r.division || "—"}</td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>{formatMoney(Number(r.amount) || 0, r.currency)}</td>
                  <td>{r.done_by || <span style={{ color: "var(--muted)" }}>Not recorded</span>}</td>
                  <td>{r.payment_reference || "—"}</td>
                </tr>
              ))}
              {!shown.length && !loading && <tr><td colSpan={9} style={{ textAlign: "center", color: "var(--muted)", padding: 18 }}>{rows.length ? "Nothing matches the filters." : L.empty}</td></tr>}
            </tbody>
          </table>
        </div>
        {shown.length > 0 && <div style={{ fontSize: 12, color: "var(--muted)", padding: "8px 12px" }}>{shown.length} of {rows.length} shown</div>}
      </div>
    </div>
  );
}
