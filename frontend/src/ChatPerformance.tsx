import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { api } from "./api";
import { PERIODS, Picker, Stat, dur, pctText, sectionLabel, td, th } from "./SignPerformance";

// Chat > Performance (administrators): the chat performance matrix - how
// much Staff Chat is used and how quickly people answer, by Company,
// Division, Department or person. Counts and times only, never message text.
// Data from GET /chat/admin/performance (backend chat.performance.ts).

type Level = "company" | "division" | "department" | "person";
type Row = {
  key: string; label: string; people: number; activePeople: number; activeRate: number | null;
  sent: number; direct: number; group: number; urgent: number; files: number;
  toAnswer: number; answered: number; within1h: number; unanswered: number;
  answerRate: number | null; within1hRate: number | null; medianReplyHours: number | null;
  unreadNow: number; oldestUnreadHours: number | null; lastSeen: string | null;
};
type Perf = { days: number; level: Level; unansweredAfterHours: number; summary: Row; series: { day: string; messages: number; senders: number }[]; rows: Row[] };

const LEVELS: { value: Level; label: string }[] = [
  { value: "company", label: "Company" },
  { value: "division", label: "Division" },
  { value: "department", label: "Department" },
  { value: "person", label: "Person" }
];

type SortKey = "label" | "sent" | "activeRate" | "answerRate" | "within1hRate" | "medianReplyHours" | "unanswered" | "unreadNow";

// Cell colour: green good, amber middling, red poor - so the matrix reads at a glance.
function tone(kind: "rate" | "reply" | "count", v: number | null): CSSProperties {
  if (v === null) return {};
  let level: 0 | 1 | 2;
  if (kind === "rate") level = v >= 80 ? 0 : v >= 50 ? 1 : 2;
  else if (kind === "reply") level = v <= 1 ? 0 : v <= 4 ? 1 : 2;
  else level = v === 0 ? 0 : v <= 5 ? 1 : 2;
  const bg = ["rgba(15,157,88,.12)", "rgba(234,179,8,.16)", "rgba(220,38,38,.12)"][level];
  const fg = ["#0f9d58", "#a16207", "#dc2626"][level];
  return { background: bg, color: fg, fontWeight: 600 };
}

const since = (iso: string | null) => {
  if (!iso) return "–";
  const h = (Date.now() - Date.parse(iso)) / 3_600_000;
  return h < 0.1 ? "Online" : `${dur(h)} ago`;
};

function Bars({ series }: { series: Perf["series"] }) {
  const max = Math.max(1, ...series.map((d) => d.messages));
  if (!series.length) return <div style={{ fontSize: 13, color: "var(--muted)" }}>No messages in this period.</div>;
  return (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 90 }}>
      {series.map((d) => (
        <div key={d.day} title={`${d.day}: ${d.messages} messages from ${d.senders} people`}
          style={{ flex: 1, minWidth: 3, height: `${Math.max(3, (d.messages / max) * 100)}%`, background: "#2563eb", borderRadius: "3px 3px 0 0", opacity: 0.85 }} />
      ))}
    </div>
  );
}

export default function ChatPerformance() {
  const [days, setDays] = useState(30);
  const [level, setLevel] = useState<Level>("department");
  const [data, setData] = useState<Perf | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "sent", desc: true });

  useEffect(() => {
    setLoading(true);
    setError("");
    api.chatAdminPerformance(days, level)
      .then((d) => setData(d as Perf))
      .catch((e: any) => setError(e.message || "Couldn't load chat performance"))
      .finally(() => setLoading(false));
  }, [days, level]);

  const rows = useMemo(() => {
    const list = [...(data?.rows || [])];
    const { key, desc } = sort;
    list.sort((a, b) => {
      const av = a[key], bv = b[key];
      if (av === bv) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      const c = typeof av === "string" ? av.localeCompare(bv as string) : (av as number) - (bv as number);
      return desc ? -c : c;
    });
    return list;
  }, [data, sort]);

  const s = data?.summary;
  const head = (key: SortKey, label: string, hint?: string) => (
    <th style={{ ...th, cursor: "pointer", textAlign: key === "label" ? "left" : "right" }} title={hint}
      onClick={() => setSort((cur) => ({ key, desc: cur.key === key ? !cur.desc : key !== "label" && key !== "medianReplyHours" }))}>
      {label}{sort.key === key ? (sort.desc ? " ▾" : " ▴") : ""}
    </th>
  );

  function exportCsv() {
    if (!data) return;
    const cols = ["Name", "People", "Active people", "Active %", "Messages", "One-to-one", "Group", "Urgent", "With files", "Answered", "Answer %", "Within 1 h %", "Median reply (h)", `Unanswered (> ${data.unansweredAfterHours} h)`, "Unread now", "Oldest unread (h)", "Last seen"];
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [cols.map(esc).join(","), ...rows.map((r) => [r.label, r.people, r.activePeople, r.activeRate, r.sent, r.direct, r.group, r.urgent, r.files, r.answered, r.answerRate, r.within1hRate, r.medianReplyHours, r.unanswered, r.unreadNow, r.oldestUnreadHours, r.lastSeen].map(esc).join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `chat-performance-${level}-${days}d.csv`;
    a.click();
  }

  return (
    <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 16, overflow: "auto" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
        <div style={{ fontWeight: 700, fontSize: 16, flex: 1 }}>Chat performance</div>
        <Picker value={days} options={PERIODS} onChange={setDays} format={(d) => `${d} days`} />
        <div style={{ display: "flex", gap: 4 }}>
          {LEVELS.map((l) => (
            <button key={l.value} type="button" className={level === l.value ? "ep-btn" : "ep-btn-outline"} style={{ fontSize: 12, padding: "4px 10px" }} onClick={() => setLevel(l.value)}>{l.label}</button>
          ))}
        </div>
        <button type="button" className="ep-btn-outline" style={{ fontSize: 12, padding: "4px 10px" }} disabled={!rows.length} onClick={exportCsv}>Export CSV</button>
      </div>
      <div style={{ fontSize: 12, color: "var(--muted)" }}>
        Counts and times only - message text is never read. Reply times are measured in one-to-one chats: how long a person takes to answer when a colleague writes to them. Group chats count towards messages only.
      </div>

      {error ? <div style={{ color: "#dc2626", fontSize: 13 }}>{error}</div> : loading && !data ? <div style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</div> : s && data && (
        <>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, opacity: loading ? 0.6 : 1 }}>
            <Stat value={s.sent} label="Messages sent" hint={`${s.direct} one-to-one, ${s.group} in groups`} />
            <Stat value={`${s.activePeople} / ${s.people}`} label={`People who chatted (${pctText(s.activeRate)})`} />
            <Stat value={dur(s.medianReplyHours)} label="Median reply time" hint="One-to-one chats" />
            <Stat value={pctText(s.within1hRate)} label="Answered within 1 hour" tone={s.within1hRate !== null && s.within1hRate >= 80 ? "good" : undefined} />
            <Stat value={pctText(s.answerRate)} label="Messages answered" />
            <Stat value={s.unanswered} label={`Unanswered after ${data.unansweredAfterHours} h`} tone={s.unanswered ? "bad" : "good"} />
            <Stat value={s.unreadNow} label="Unread right now" hint={s.oldestUnreadHours !== null ? `Oldest waiting ${dur(s.oldestUnreadHours)}` : undefined} tone={s.unreadNow ? "bad" : undefined} />
          </div>

          <div>
            <div style={sectionLabel}>Messages per day</div>
            <Bars series={data.series} />
          </div>

          <div>
            <div style={sectionLabel}>Matrix by {LEVELS.find((l) => l.value === level)!.label.toLowerCase()}</div>
            {!rows.length ? <div style={{ fontSize: 13, color: "var(--muted)" }}>Nobody used Chat in this period.</div> : (
              <div style={{ overflowX: "auto", border: "1px solid var(--border)", borderRadius: 10 }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                  <thead style={{ background: "var(--surface-soft)" }}>
                    <tr>
                      {head("label", LEVELS.find((l) => l.value === level)!.label)}
                      {level !== "person" && head("activeRate", "Active", "People who sent at least one message")}
                      {head("sent", "Messages")}
                      {head("answerRate", "Answered", "Share of one-to-one messages that got a reply")}
                      {head("within1hRate", "Within 1 h", "Share of replies sent within an hour")}
                      {head("medianReplyHours", "Median reply")}
                      {head("unanswered", "Unanswered", `No reply after ${data.unansweredAfterHours} hours`)}
                      {head("unreadNow", "Unread now", "One-to-one messages not opened yet")}
                      <th style={{ ...th, textAlign: "right" }}>{level === "person" ? "Last seen" : "Last active"}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.key} style={{ borderTop: "1px solid var(--border)" }}>
                        <td style={{ ...td, fontWeight: 600 }}>{r.label}</td>
                        {level !== "person" && <td style={{ ...td, textAlign: "right", ...tone("rate", r.activeRate) }} title={`${r.activePeople} of ${r.people} people`}>{pctText(r.activeRate)} <span style={{ fontWeight: 400, opacity: 0.7 }}>({r.activePeople}/{r.people})</span></td>}
                        <td style={{ ...td, textAlign: "right" }} title={`${r.direct} one-to-one, ${r.group} in groups, ${r.urgent} urgent, ${r.files} with files`}>{r.sent}</td>
                        <td style={{ ...td, textAlign: "right", ...tone("rate", r.answerRate) }} title={`${r.answered} answered`}>{pctText(r.answerRate)}</td>
                        <td style={{ ...td, textAlign: "right", ...tone("rate", r.within1hRate) }}>{pctText(r.within1hRate)}</td>
                        <td style={{ ...td, textAlign: "right", ...tone("reply", r.medianReplyHours) }}>{dur(r.medianReplyHours)}</td>
                        <td style={{ ...td, textAlign: "right", ...tone("count", r.unanswered) }}>{r.unanswered}</td>
                        <td style={{ ...td, textAlign: "right", ...tone("count", r.unreadNow) }} title={r.oldestUnreadHours !== null ? `Oldest waiting ${dur(r.oldestUnreadHours)}` : undefined}>{r.unreadNow}</td>
                        <td style={{ ...td, textAlign: "right", color: "var(--muted)" }}>{since(r.lastSeen)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6 }}>
              Green: at least 80% / within 1 hour / none waiting. Amber: 50-79% / within 4 hours / up to 5. Red: below that. Click a column to sort.
            </div>
          </div>
        </>
      )}
    </div>
  );
}
