import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { api } from "./api";
import { PERIODS, Picker, Stat, pctText, sectionLabel, td, th } from "./SignPerformance";

// Mobile App Configuration > Analytics > Platforms & adoption (administrators):
// iPhone vs Android, who has the app by Company, Division, Department or
// person, active people per day by platform, and app versions per platform.
// Data from GET /mobile-app/analytics/performance (lib/mobileAppPerformance.ts).

type Level = "company" | "division" | "department" | "person";
type Platform = "IOS" | "ANDROID" | "UNKNOWN";
type Row = {
  key: string; label: string; people: number; withApp: number; iphone: number; android: number;
  activePeople: number; activeDays: number; adoptionRate: number | null; activeRate: number | null;
  avgActiveDays: number | null; lastActive: string | null;
};
type Person = {
  key: string; label: string; company: string | null; department: string | null; platform: Platform; version: string | null;
  device: string | null; firstUsed: string | null; activeDays: number; lastActive: string | null;
};
type PlatformTotals = { people: number; activeInPeriod: number; activeToday: number; downloads?: { total: number; inPeriod: number; people: number } };
type Perf = {
  days: number; level: Level;
  platforms: Record<Platform, PlatformTotals>;
  series: { day: string; ios: number; android: number; unknown: number }[];
  versions: { platform: Platform; version: string; people: number }[];
  summary: Row; rows: Row[]; people: Person[];
};

const LEVELS: { value: Level; label: string }[] = [
  { value: "company", label: "Company" },
  { value: "division", label: "Division" },
  { value: "department", label: "Department" },
  { value: "person", label: "Person" }
];
const PLATFORM_LABEL: Record<Platform, string> = { IOS: "iPhone", ANDROID: "Android", UNKNOWN: "Not known" };
const COLORS = { ios: "#111827", android: "#16a34a", unknown: "#9ca3af" };

function tone(v: number | null): CSSProperties {
  if (v === null) return {};
  const level = v >= 80 ? 0 : v >= 50 ? 1 : 2;
  return {
    background: ["rgba(15,157,88,.12)", "rgba(234,179,8,.16)", "rgba(220,38,38,.12)"][level],
    color: ["#0f9d58", "#a16207", "#dc2626"][level],
    fontWeight: 600
  };
}

const ago = (iso: string | null) => {
  if (!iso) return "–";
  const h = (Date.now() - Date.parse(iso)) / 3_600_000;
  if (h < 1) return "Within the hour";
  if (h < 24) return `${Math.round(h)} h ago`;
  return `${Math.round(h / 24)} d ago`;
};

function StackedBars({ series }: { series: Perf["series"] }) {
  const max = Math.max(1, ...series.map((d) => d.ios + d.android + d.unknown));
  return (
    <div>
      <div style={{ display: "flex", alignItems: "flex-end", gap: series.length > 120 ? 0 : 2, height: 100 }}>
        {series.map((d) => {
          const total = d.ios + d.android + d.unknown;
          return (
            <div key={d.day} title={`${d.day}: ${total} people (${d.ios} iPhone, ${d.android} Android${d.unknown ? `, ${d.unknown} not known` : ""})`}
              style={{ flex: 1, minWidth: 1, height: `${(total / max) * 100}%`, display: "flex", flexDirection: "column-reverse", borderRadius: "3px 3px 0 0", overflow: "hidden" }}>
              <div style={{ flex: d.android, background: COLORS.android }} />
              <div style={{ flex: d.ios, background: COLORS.ios }} />
              <div style={{ flex: d.unknown, background: COLORS.unknown }} />
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", gap: 14, marginTop: 6, fontSize: 11.5, color: "var(--muted)" }}>
        {(["ios", "android", "unknown"] as const).map((k) => (
          <span key={k} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <span style={{ width: 9, height: 9, borderRadius: 2, background: COLORS[k] }} />
            {k === "ios" ? "iPhone" : k === "android" ? "Android" : "Not known"}
          </span>
        ))}
      </div>
    </div>
  );
}

function PlatformCard({ name, color, t, days }: { name: string; color: string; t: PlatformTotals; days: number }) {
  return (
    <div style={{ flex: "1 1 240px", border: "1px solid var(--border)", borderRadius: 10, padding: 14, borderTop: `3px solid ${color}` }}>
      <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 10 }}>{name}</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px 14px" }}>
        <div><div style={{ fontSize: 20, fontWeight: 700 }}>{t.people}</div><div style={{ fontSize: 11.5, color: "var(--muted)" }}>People using the app</div></div>
        <div><div style={{ fontSize: 20, fontWeight: 700 }}>{t.activeInPeriod}</div><div style={{ fontSize: 11.5, color: "var(--muted)" }}>Active, last {days} days</div></div>
        <div><div style={{ fontSize: 20, fontWeight: 700 }}>{t.activeToday}</div><div style={{ fontSize: 11.5, color: "var(--muted)" }}>Active today</div></div>
        {t.downloads && (
          <div title={`${t.downloads.total} in total, by ${t.downloads.people} people`}>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{t.downloads.inPeriod} <span style={{ fontSize: 12, fontWeight: 500, color: "var(--muted)" }}>/ {t.downloads.total}</span></div>
            <div style={{ fontSize: 11.5, color: "var(--muted)" }}>{name === "iPhone" ? "Install link taps" : "APK downloads"}, last {days} days / all time</div>
          </div>
        )}
      </div>
    </div>
  );
}

export default function MobileAppPerformance() {
  const [days, setDays] = useState(30);
  const [level, setLevel] = useState<Level>("department");
  const [data, setData] = useState<Perf | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    setError("");
    api.mobileAppPerformance(days, level)
      .then((d) => setData(d as Perf))
      .catch((e: any) => setError(e.message || "Couldn't load platform figures"))
      .finally(() => setLoading(false));
  }, [days, level]);

  const versionsBy = useMemo(() => {
    const m: Record<Platform, Perf["versions"]> = { IOS: [], ANDROID: [], UNKNOWN: [] };
    for (const v of data?.versions || []) m[v.platform].push(v);
    return m;
  }, [data]);

  function exportCsv() {
    if (!data) return;
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = level === "person"
      ? [["Name", "Company", "Department", "Platform", "App version", "Phone", "First used", `Active days (last ${days})`, "Last active"].map(esc).join(","),
        ...data.people.map((p) => [p.label, p.company, p.department, PLATFORM_LABEL[p.platform], p.version, p.device, p.firstUsed, p.activeDays, p.lastActive].map(esc).join(","))]
      : [["Name", "Staff", "Have the app", "Have the app %", "iPhone", "Android", `Active (last ${days} days)`, "Active %", "Avg active days", "Last active"].map(esc).join(","),
        ...data.rows.map((r) => [r.label, r.people, r.withApp, r.adoptionRate, r.iphone, r.android, r.activePeople, r.activeRate, r.avgActiveDays, r.lastActive].map(esc).join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `mobile-app-${level}-${days}d.csv`;
    a.click();
  }

  const s = data?.summary;
  const levelLabel = LEVELS.find((l) => l.value === level)!.label;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, marginBottom: 26, paddingBottom: 22, borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
        <div style={{ fontWeight: 700, fontSize: 14, flex: 1 }}>Platforms &amp; adoption</div>
        <Picker value={days} options={PERIODS} onChange={setDays} format={(d) => `${d} days`} />
        <div style={{ display: "flex", gap: 4 }}>
          {LEVELS.map((l) => (
            <button key={l.value} type="button" className={level === l.value ? "ep-btn" : "ep-btn-outline"} style={{ fontSize: 12, padding: "4px 10px" }} onClick={() => setLevel(l.value)}>{l.label}</button>
          ))}
        </div>
        <button type="button" className="ep-btn-outline" style={{ fontSize: 12, padding: "4px 10px" }} disabled={!data} onClick={exportCsv}>Export CSV</button>
      </div>

      {error ? <div style={{ color: "#dc2626", fontSize: 13 }}>{error}</div> : loading && !data ? <div style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</div> : data && s && (
        <div style={{ display: "flex", flexDirection: "column", gap: 18, opacity: loading ? 0.6 : 1 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            <PlatformCard name="iPhone" color={COLORS.ios} t={data.platforms.IOS} days={days} />
            <PlatformCard name="Android" color={COLORS.android} t={data.platforms.ANDROID} days={days} />
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            <Stat value={`${s.withApp} / ${s.people}`} label={`Staff with the app (${pctText(s.adoptionRate)})`} hint="Used it at least once" />
            <Stat value={`${s.activePeople} / ${s.people}`} label={`Active in the last ${days} days (${pctText(s.activeRate)})`} />
            <Stat value={s.avgActiveDays ?? "–"} label="Days active per active person" hint={`Out of ${days}`} />
          </div>
          {data.platforms.UNKNOWN.people > 0 && (
            <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: -8 }}>
              {data.platforms.UNKNOWN.people} {data.platforms.UNKNOWN.people === 1 ? "person's" : "people's"} phone isn't known yet: their app hasn't reported it since it was updated.
            </div>
          )}

          <div>
            <div style={sectionLabel}>Active people per day · last {days} days</div>
            <StackedBars series={data.series} />
          </div>

          <div>
            <div style={sectionLabel}>App versions in use</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {(["IOS", "ANDROID", "UNKNOWN"] as Platform[]).filter((p) => versionsBy[p].length).map((p) => (
                <div key={p} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ width: 70, fontSize: 12, fontWeight: 600 }}>{PLATFORM_LABEL[p]}</span>
                  {versionsBy[p].map((v) => (
                    <span key={v.version} style={{ border: "1px solid var(--border)", borderRadius: 999, padding: "3px 10px", fontSize: 12 }}>
                      {v.version.startsWith("Older") ? v.version : `v${v.version}`} · <b>{v.people}</b>
                    </span>
                  ))}
                </div>
              ))}
              {!data.versions.length && <div style={{ fontSize: 13, color: "var(--muted)" }}>Nobody has used the app yet.</div>}
            </div>
          </div>

          <div>
            <div style={sectionLabel}>Adoption by {levelLabel.toLowerCase()}</div>
            <div style={{ overflowX: "auto", border: "1px solid var(--border)", borderRadius: 10 }}>
              {level === "person" ? (
                !data.people.length ? <div style={{ padding: 12, fontSize: 13, color: "var(--muted)" }}>Nobody has used the app yet.</div> : (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                    <thead style={{ background: "var(--surface-soft)" }}>
                      <tr>
                        <th style={{ ...th, textAlign: "left" }}>Person</th>
                        <th style={{ ...th, textAlign: "left" }}>Department</th>
                        <th style={{ ...th, textAlign: "left" }}>Phone</th>
                        <th style={{ ...th, textAlign: "left" }}>Version</th>
                        <th style={{ ...th, textAlign: "right" }}>First used</th>
                        <th style={{ ...th, textAlign: "right" }} title={`Days with any use in the last ${days} days`}>Active days</th>
                        <th style={{ ...th, textAlign: "right" }}>Last active</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.people.map((p) => (
                        <tr key={p.key} style={{ borderTop: "1px solid var(--border)" }}>
                          <td style={{ ...td, fontWeight: 600 }}>{p.label}</td>
                          <td style={{ ...td, color: "var(--muted)" }}>{p.department || "–"}</td>
                          <td style={td} title={p.device || undefined}>
                            <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 2, marginRight: 6, background: p.platform === "IOS" ? COLORS.ios : p.platform === "ANDROID" ? COLORS.android : COLORS.unknown }} />
                            {PLATFORM_LABEL[p.platform]}
                          </td>
                          <td style={td}>{p.version ? `v${p.version}` : "–"}</td>
                          <td style={{ ...td, textAlign: "right", color: "var(--muted)" }}>{p.firstUsed || "–"}</td>
                          <td style={{ ...td, textAlign: "right" }}>{p.activeDays}</td>
                          <td style={{ ...td, textAlign: "right", color: "var(--muted)" }}>{ago(p.lastActive)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              ) : (
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                  <thead style={{ background: "var(--surface-soft)" }}>
                    <tr>
                      <th style={{ ...th, textAlign: "left" }}>{levelLabel}</th>
                      <th style={{ ...th, textAlign: "right" }} title="Used the app at least once">Have the app</th>
                      <th style={{ ...th, textAlign: "right" }}>iPhone</th>
                      <th style={{ ...th, textAlign: "right" }}>Android</th>
                      <th style={{ ...th, textAlign: "right" }} title={`Used it in the last ${days} days`}>Active</th>
                      <th style={{ ...th, textAlign: "right" }} title={`Average days with any use, out of ${days}`}>Days active</th>
                      <th style={{ ...th, textAlign: "right" }}>Last active</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((r) => (
                      <tr key={r.key} style={{ borderTop: "1px solid var(--border)" }}>
                        <td style={{ ...td, fontWeight: 600 }}>{r.label}</td>
                        <td style={{ ...td, textAlign: "right", ...tone(r.adoptionRate) }}>{pctText(r.adoptionRate)} <span style={{ fontWeight: 400, opacity: 0.7 }}>({r.withApp}/{r.people})</span></td>
                        <td style={{ ...td, textAlign: "right" }}>{r.iphone}</td>
                        <td style={{ ...td, textAlign: "right" }}>{r.android}</td>
                        <td style={{ ...td, textAlign: "right", ...tone(r.activeRate) }}>{pctText(r.activeRate)} <span style={{ fontWeight: 400, opacity: 0.7 }}>({r.activePeople}/{r.people})</span></td>
                        <td style={{ ...td, textAlign: "right" }}>{r.avgActiveDays ?? "–"}</td>
                        <td style={{ ...td, textAlign: "right", color: "var(--muted)" }}>{ago(r.lastActive)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6 }}>
              Percentages are of active staff in each {level === "person" ? "group" : levelLabel.toLowerCase()}. Green: at least 80%. Amber: 50-79%. Red: below 50%. A person&apos;s phone is the one they last used the app on.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
