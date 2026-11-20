import { useEffect, useState, type CSSProperties } from "react";
import { api } from "./api";
import { Stat, SeriesBars, Picker, dur, pctText, sectionLabel, th, td, PERIODS, SLAS } from "./SignPerformance";

// Sign a Document > My performance: the signed-in person's own signing
// figures - what they signed, how fast they act when a document waits on
// them (against the company median), what waits on them now, and how the
// documents they sent are doing. Data from GET /signatures/my-performance.

type Waiting = { id: string; title: string; step: number; steps: number; waitingHours: number; overdue: boolean };
type MyPerf = {
  days: number;
  slaHours: number;
  bucket: "day" | "week";
  signing: { signatures: number; quickSigns: number; routedSigns: number; documents: number; channels: { web: number; mobile: number; unknown: number } };
  responding: {
    stepsActed: number; signed: number; rejected: number;
    medianHours: number | null; avgHours: number | null; fastestHours: number | null; slowestHours: number | null;
    withinSla: number | null; companyMedianHours: number | null; companyWithinSla: number | null;
  };
  waitingOnMe: { count: number; overdue: number; oldestHours: number | null; items: (Waiting & { sentBy: string | null })[] };
  sent: {
    sent: number; completed: number; rejected: number; open: number; completionRate: number | null;
    turnaroundMedianHours: number | null; turnaroundAvgHours: number | null;
    waitingOnOthers: (Waiting & { approverName: string })[];
  };
  series: { day: string; signatures: number; sent: number; completed: number }[];
};

const card: CSSProperties = { border: "1px solid var(--border)", borderRadius: 10, padding: 14, flex: "1 1 320px" };

// "You vs company" on one measure, lower is better for time, higher for %.
function Compare({ label, mine, company, format, betterWhen }: { label: string; mine: number | null; company: number | null; format: (n: number | null) => string; betterWhen: "lower" | "higher" }) {
  const max = Math.max(mine ?? 0, company ?? 0, 0.0001);
  const good = mine !== null && company !== null && (betterWhen === "lower" ? mine <= company : mine >= company);
  const bar = (v: number | null, color: string) => (
    <div style={{ flex: 1, height: 8, borderRadius: 999, background: "var(--surface-soft)", overflow: "hidden" }}>
      <div style={{ width: `${v === null ? 0 : Math.max((v / max) * 100, v ? 3 : 0)}%`, height: "100%", background: color, borderRadius: 999 }} />
    </div>
  );
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{label}</div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, marginBottom: 4 }}>
        <span style={{ width: 70, color: "var(--muted)" }}>You</span>
        {bar(mine, mine === null ? "var(--border)" : good ? "#10b981" : "#f59e0b")}
        <b style={{ width: 70, textAlign: "right" }}>{format(mine)}</b>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
        <span style={{ width: 70, color: "var(--muted)" }}>Company</span>
        {bar(company, "#94a3b8")}
        <span style={{ width: 70, textAlign: "right", color: "var(--muted)" }}>{format(company)}</span>
      </div>
    </div>
  );
}

function WaitingTable({ rows, who, onOpen }: { rows: (Waiting & { sentBy?: string | null; approverName?: string })[]; who: "sentBy" | "approverName"; onOpen: (id: string) => void }) {
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 10, overflow: "auto", maxHeight: 300 }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
        <thead>
          <tr style={{ textAlign: "left", color: "var(--muted)", position: "sticky", top: 0, background: "var(--surface, #fff)" }}>
            {["Document", who === "sentBy" ? "Sent by" : "Waiting on", "Step", "Waiting for", ""].map((h) => <th key={h} style={th}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={5} style={{ padding: 12, color: "var(--muted)" }}>Nothing is waiting</td></tr>}
          {rows.map((w) => (
            <tr key={w.id} style={{ borderTop: "1px solid var(--border)" }}>
              <td style={{ ...td, whiteSpace: "normal", minWidth: 160 }}>{w.title}</td>
              <td style={td}>{(who === "sentBy" ? w.sentBy : w.approverName) || "–"}</td>
              <td style={td}>{w.step} of {w.steps}</td>
              <td style={{ ...td, fontWeight: w.overdue ? 700 : undefined, color: w.overdue ? "#dc2626" : undefined }}>{dur(w.waitingHours)}</td>
              <td style={{ ...td, textAlign: "right" }}>
                <button type="button" onClick={() => onOpen(w.id)} style={{ padding: "4px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--surface)", color: "var(--text)", cursor: "pointer", fontSize: 12, fontWeight: 600 }}>
                  {who === "sentBy" ? "Sign" : "Open"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function MySignPerformance({ onOpen }: { onOpen: (id: string) => void }) {
  const [days, setDays] = useState(30);
  const [slaHours, setSlaHours] = useState(48);
  const [data, setData] = useState<MyPerf | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    setError("");
    api.mySigningPerformance(days, slaHours)
      .then((r: MyPerf) => live && setData(r))
      .catch((e: any) => live && setError(e?.message || "Couldn't load your performance."));
    return () => { live = false; };
  }, [days, slaHours]);

  const sg = data?.signing;
  const r = data?.responding;
  const w = data?.waitingOnMe;
  const s = data?.sent;
  const period = days === 365 ? "year" : `${days} days`;

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 6 }}>
        <div style={{ fontSize: 15, fontWeight: 700, flex: 1 }}>My performance</div>
        <Picker value={days} options={PERIODS} onChange={setDays} format={(d) => (d === 365 ? "1 year" : `${d} days`)} />
        <span style={{ fontSize: 12, color: "var(--muted)" }}>Target</span>
        <Picker value={slaHours} options={SLAS} onChange={setSlaHours} format={(h) => `${h} h`} />
      </div>
      <p style={{ margin: "0 0 16px", fontSize: 12.5, color: "var(--muted)" }}>
        Your own signing over the last {period}, in the portal and the mobile app. "Target" is how long you should take to sign or reject a document once it's waiting on you.
      </p>

      {error && <p style={{ fontSize: 13, color: "#dc2626" }}>{error}</p>}
      {!data || !sg || !r || !w || !s ? (
        !error && <p style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</p>
      ) : (
        <>
          <div style={sectionLabel}>Right now</div>
          <div style={{ display: "flex", gap: 10, marginBottom: 14, flexWrap: "wrap" }}>
            <Stat value={w.count} label="Waiting on me" hint="Documents whose route is waiting for your signature" tone={w.count ? undefined : "good"} />
            <Stat value={w.overdue} label={`Over ${data.slaHours} h`} tone={w.overdue ? "bad" : "good"} />
            <Stat value={dur(w.oldestHours)} label="Oldest waiting on me" tone={w.oldestHours !== null && w.oldestHours > data.slaHours ? "bad" : undefined} />
            <Stat value={s.waitingOnOthers.length} label="My documents waiting on others" />
          </div>

          <div style={sectionLabel}>My signing</div>
          <div style={{ display: "flex", gap: 10, marginBottom: 14, flexWrap: "wrap" }}>
            <Stat value={sg.signatures} label="Signatures" hint={`${sg.quickSigns} quick signs, ${sg.routedSigns} on documents sent for signing`} />
            <Stat value={sg.documents} label="Documents signed" />
            <Stat value={r.stepsActed} label="Turns acted on" hint={`${r.signed} signed, ${r.rejected} rejected`} />
            <Stat value={dur(r.medianHours)} label="Time to act (median)" hint={`Average ${dur(r.avgHours)} · fastest ${dur(r.fastestHours)} · slowest ${dur(r.slowestHours)}`} />
            <Stat value={pctText(r.withinSla)} label={`Within ${data.slaHours} h`} tone={r.withinSla !== null && r.withinSla < 80 ? "bad" : r.withinSla !== null ? "good" : undefined} />
          </div>

          <div style={sectionLabel}>Documents I sent</div>
          <div style={{ display: "flex", gap: 10, marginBottom: 18, flexWrap: "wrap" }}>
            <Stat value={s.sent} label="Sent" hint={`${s.open} still open`} />
            <Stat value={s.completed} label="Fully signed" />
            <Stat value={s.rejected} label="Rejected" tone={s.rejected ? "bad" : undefined} />
            <Stat value={pctText(s.completionRate)} label="Completion rate" />
            <Stat value={dur(s.turnaroundMedianHours)} label="Sent → fully signed (median)" hint={`Average ${dur(s.turnaroundAvgHours)}`} />
          </div>

          <div style={{ display: "flex", gap: 14, flexWrap: "wrap", marginBottom: 18 }}>
            <div style={card}>
              <div style={sectionLabel}>Me compared with the company</div>
              <Compare label="Time to act on a document (median)" mine={r.medianHours} company={r.companyMedianHours} format={dur} betterWhen="lower" />
              <Compare label={`Acted within ${data.slaHours} h`} mine={r.withinSla} company={r.companyWithinSla} format={pctText} betterWhen="higher" />
              {r.stepsActed === 0 && <div style={{ fontSize: 12, color: "var(--muted)" }}>No document waited on you in this period.</div>}
            </div>
            <div style={card}>
              <div style={sectionLabel}>My signatures per {data.bucket}</div>
              <SeriesBars series={data.series} bucket={data.bucket} />
              {(sg.channels.web + sg.channels.mobile) > 0 && (
                <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 10 }}>
                  Web portal <b style={{ color: "var(--text)" }}>{sg.channels.web}</b> · Mobile app <b style={{ color: "var(--text)" }}>{sg.channels.mobile}</b>
                  {sg.channels.unknown > 0 ? ` · not recorded ${sg.channels.unknown}` : ""}
                </div>
              )}
            </div>
          </div>

          <div style={{ marginBottom: 18 }}>
            <div style={sectionLabel}>Waiting on me ({w.count})</div>
            <WaitingTable rows={w.items} who="sentBy" onOpen={onOpen} />
          </div>
          <div>
            <div style={sectionLabel}>My documents waiting on others ({s.waitingOnOthers.length})</div>
            <WaitingTable rows={s.waitingOnOthers} who="approverName" onOpen={onOpen} />
          </div>
        </>
      )}
    </div>
  );
}
