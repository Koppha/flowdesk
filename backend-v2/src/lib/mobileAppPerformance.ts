import { query } from "./db.js";
import { ensureMobileAppEventsSchema } from "./mobileAppEvents.js";
import { ensureMobileUsageSchema } from "./mobileAppUsage.js";

// Mobile App Configuration > Analytics > Platforms & adoption (administrators):
// iPhone vs Android, who has the app by Company, Division, Department or
// person, use over time and app versions - the mobile counterpart of
// Chat > Performance (modules/chat/chat.performance.ts).
//
// A person's platform is the phone they last used the app on
// (mobile_app_devices.os, recorded for every app version), else the platform
// their app last reported when opened (mobile_app_events metadata).
// "Has the app" = used it at least once; "active" = signed in, opened it or
// made a request that day (the same definition as the rest of Analytics).

const TZ = "Africa/Maseru";

export type Platform = "IOS" | "ANDROID" | "UNKNOWN";
export type PerfLevel = "company" | "division" | "department" | "person";

type UserRow = { id: string; full_name: string | null; email: string; company: string | null; division: string | null; department: string | null };

const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : null);
const toPlatform = (v: string | null | undefined): Platform | null => {
  const s = (v || "").toLowerCase();
  if (s.startsWith("ios")) return "IOS";
  if (s.startsWith("android")) return "ANDROID";
  return null;
};

type Acc = {
  key: string; label: string;
  people: number; withApp: number; iphone: number; android: number; activePeople: number;
  activeDays: number; lastActive: number | null;
};
const blank = (key: string, label: string): Acc => ({ key, label, people: 0, withApp: 0, iphone: 0, android: 0, activePeople: 0, activeDays: 0, lastActive: null });
const finish = (a: Acc) => ({
  ...a,
  adoptionRate: pct(a.withApp, a.people),
  activeRate: pct(a.activePeople, a.people),
  avgActiveDays: a.activePeople ? Math.round((a.activeDays / a.activePeople) * 10) / 10 : null,
  lastActive: a.lastActive ? new Date(a.lastActive).toISOString() : null
});

export async function getMobileAppPerformance(days: number, level: PerfLevel) {
  await Promise.all([ensureMobileAppEventsSchema(), ensureMobileUsageSchema()]);
  const today = `(now() AT TIME ZONE '${TZ}')::date`;
  // Every day each person used the app, from both sources.
  const activity = `(
    SELECT user_id, (created_at AT TIME ZONE '${TZ}')::date AS day FROM mobile_app_events
     WHERE event_type IN ('LOGIN', 'OPEN') AND user_id IS NOT NULL
    UNION SELECT user_id, day FROM mobile_app_usage)`;

  const [users, devicePlatform, eventInfo, firstLast, periodDays, downloads] = await Promise.all([
    query<UserRow>(
      `SELECT u.id, u.full_name, u.email, d.name AS company, NULLIF(trim(u.department), '') AS division, s.name AS department
         FROM users u
         LEFT JOIN divisions d ON d.id = u.division_id
         LEFT JOIN sections s ON s.id = u.section_id
        WHERE u.is_active = true`
    ),
    query<{ user_id: string; os: string | null; model: string; brand: string | null }>(
      `SELECT DISTINCT ON (user_id) user_id, os, model, brand FROM mobile_app_devices ORDER BY user_id, last_seen DESC`
    ),
    query<{ user_id: string; platform: string | null; version: string | null }>(
      `SELECT user_id,
              (array_agg(metadata->>'platform' ORDER BY created_at DESC) FILTER (WHERE metadata->>'platform' IS NOT NULL))[1] AS platform,
              (array_agg(metadata->>'version' ORDER BY created_at DESC) FILTER (WHERE metadata->>'version' IS NOT NULL))[1] AS version
         FROM mobile_app_events WHERE event_type IN ('LOGIN', 'OPEN') AND user_id IS NOT NULL
        GROUP BY user_id`
    ),
    query<{ user_id: string; first_day: string; last_seen: Date | null }>(
      `SELECT a.user_id, to_char(min(a.day), 'YYYY-MM-DD') AS first_day,
              greatest(
                (SELECT max(last_seen) FROM mobile_app_usage x WHERE x.user_id = a.user_id),
                (SELECT max(created_at) FROM mobile_app_events e WHERE e.user_id = a.user_id AND e.event_type IN ('LOGIN', 'OPEN'))
              ) AS last_seen
         FROM ${activity} a GROUP BY a.user_id`
    ),
    query<{ user_id: string; day: string }>(
      `SELECT DISTINCT user_id, to_char(day, 'YYYY-MM-DD') AS day FROM ${activity} a WHERE day > ${today} - $1::int`,
      [days]
    ),
    // Downloads before iPhone support carried no platform: they were all the APK.
    query<{ platform: string; total: number; in_period: number; people: number }>(
      `SELECT upper(coalesce(metadata->>'platform', 'ANDROID')) AS platform,
              count(*)::int AS total,
              count(*) FILTER (WHERE created_at > now() - make_interval(days => $1::int))::int AS in_period,
              count(DISTINCT user_id)::int AS people
         FROM mobile_app_events WHERE event_type = 'DOWNLOAD'
        GROUP BY 1`,
      [days]
    )
  ]);

  const deviceBy = new Map(devicePlatform.map((d) => [d.user_id, d]));
  const eventBy = new Map(eventInfo.map((e) => [e.user_id, e]));
  const firstLastBy = new Map(firstLast.map((f) => [f.user_id, f]));
  const daysBy = new Map<string, Set<string>>();
  for (const r of periodDays) {
    const set = daysBy.get(r.user_id) || new Set<string>();
    set.add(r.day);
    daysBy.set(r.user_id, set);
  }
  const platformOf = (userId: string): Platform =>
    toPlatform(deviceBy.get(userId)?.os) ?? toPlatform(eventBy.get(userId)?.platform) ?? "UNKNOWN";

  // ── Totals per platform ────────────────────────────────────────────────
  const todayKey = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const platforms: Record<Platform, { people: number; activeInPeriod: number; activeToday: number }> = {
    IOS: { people: 0, activeInPeriod: 0, activeToday: 0 },
    ANDROID: { people: 0, activeInPeriod: 0, activeToday: 0 },
    UNKNOWN: { people: 0, activeInPeriod: 0, activeToday: 0 }
  };
  const activeUsers = new Set(users.map((u) => u.id));
  for (const [userId] of firstLastBy) {
    if (!activeUsers.has(userId)) continue;
    const p = platforms[platformOf(userId)];
    p.people += 1;
    const d = daysBy.get(userId);
    if (d?.size) p.activeInPeriod += 1;
    if (d?.has(todayKey)) p.activeToday += 1;
  }
  const dl = (p: "IOS" | "ANDROID") => {
    const r = downloads.find((x) => x.platform === p);
    return { total: r?.total ?? 0, inPeriod: r?.in_period ?? 0, people: r?.people ?? 0 };
  };

  // ── Active people per day, by platform ─────────────────────────────────
  const series: { day: string; ios: number; android: number; unknown: number }[] = [];
  const perDay = new Map<string, { ios: number; android: number; unknown: number }>();
  for (const [userId, set] of daysBy) {
    if (!activeUsers.has(userId)) continue;
    const p = platformOf(userId);
    for (const day of set) {
      const c = perDay.get(day) || { ios: 0, android: 0, unknown: 0 };
      if (p === "IOS") c.ios += 1; else if (p === "ANDROID") c.android += 1; else c.unknown += 1;
      perDay.set(day, c);
    }
  }
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86_400_000).toLocaleDateString("en-CA", { timeZone: TZ });
    series.push({ day, ...(perDay.get(day) || { ios: 0, android: 0, unknown: 0 }) });
  }

  // ── App versions per platform (each person's latest) ───────────────────
  const versionCounts = new Map<string, { platform: Platform; version: string; people: number }>();
  for (const [userId] of firstLastBy) {
    if (!activeUsers.has(userId)) continue;
    const platform = platformOf(userId);
    const version = eventBy.get(userId)?.version || "Older than 1.0.7";
    const key = `${platform}|${version}`;
    const c = versionCounts.get(key) || { platform, version, people: 0 };
    c.people += 1;
    versionCounts.set(key, c);
  }

  // ── Adoption matrix ────────────────────────────────────────────────────
  const keyOf = (u: UserRow): [string, string] => {
    if (level === "person") return [u.id, u.full_name || u.email];
    const v = u[level];
    return v ? [v, v] : ["—", "Not set"];
  };
  const groups = new Map<string, Acc>();
  const total = blank("all", "Everyone");
  const people: {
    key: string; label: string; company: string | null; department: string | null; platform: Platform; version: string | null;
    device: string | null; firstUsed: string | null; activeDays: number; lastActive: string | null;
  }[] = [];

  for (const u of users) {
    const [key, label] = keyOf(u);
    const g = groups.get(key) || blank(key, label);
    groups.set(key, g);
    const fl = firstLastBy.get(u.id);
    const platform = fl ? platformOf(u.id) : null;
    const activeDays = daysBy.get(u.id)?.size || 0;
    const last = fl?.last_seen ? new Date(fl.last_seen).getTime() : null;
    for (const a of [g, total]) {
      a.people += 1;
      if (fl) a.withApp += 1;
      if (platform === "IOS") a.iphone += 1;
      if (platform === "ANDROID") a.android += 1;
      if (activeDays) { a.activePeople += 1; a.activeDays += activeDays; }
      if (last) a.lastActive = Math.max(a.lastActive ?? 0, last);
    }
    if (level === "person" && fl) {
      const dev = deviceBy.get(u.id);
      people.push({
        key: u.id, label, company: u.company, department: u.department, platform: platform!,
        version: eventBy.get(u.id)?.version || null,
        device: dev ? [[dev.brand, dev.model].filter(Boolean).join(" "), dev.os].filter(Boolean).join(" · ") : null,
        firstUsed: fl.first_day, activeDays, lastActive: last ? new Date(last).toISOString() : null
      });
    }
  }

  const rows = [...groups.values()]
    .filter((g) => level !== "person" || g.withApp > 0)
    .map(finish)
    .sort((a, b) => b.withApp - a.withApp || a.label.localeCompare(b.label));

  return {
    days,
    level,
    platforms: {
      IOS: { ...platforms.IOS, downloads: dl("IOS") },
      ANDROID: { ...platforms.ANDROID, downloads: dl("ANDROID") },
      UNKNOWN: platforms.UNKNOWN
    },
    series,
    versions: [...versionCounts.values()].sort((a, b) => a.platform.localeCompare(b.platform) || b.people - a.people),
    summary: finish(total),
    rows,
    people: people.sort((a, b) => (b.lastActive || "").localeCompare(a.lastActive || ""))
  };
}
