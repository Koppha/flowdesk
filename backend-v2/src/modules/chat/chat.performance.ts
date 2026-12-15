import { query } from "../../lib/db.js";

// Chat > Performance (administrators): a matrix of how Staff Chat is used and
// how quickly people answer, by Company, Division, Department or person.
// Counts and times only - never message text.
//
// Replies are measured in one-to-one chats, where "waiting for an answer" is
// clear: a message (or run of messages) from A starts a turn, and B's next
// message answers it. Group chats count towards volume, not reply times.
// Unread "now" is one-to-one messages still unread - automatic Division /
// Department groups would swamp it.

const HOUR = 3_600_000;
const TZ = "Africa/Maseru";
/** A turn older than this with no answer counts as unanswered. */
const UNANSWERED_AFTER_H = 24;

export type ChatPerfLevel = "company" | "division" | "department" | "person";

type UserRow = { id: string; full_name: string | null; email: string; company: string | null; division: string | null; department: string | null; last_seen_at: Date | null };
type SentRow = { user_id: string; sent: number; direct: number; grp: number; chats: number; urgent: number; files: number };
type TurnRow = { responder_id: string; started_at: Date; replied_at: Date | null };
type UnreadRow = { user_id: string; unread: number; oldest: Date | null };

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : null);

type Acc = {
  key: string; label: string; people: number; activePeople: number;
  sent: number; direct: number; group: number; urgent: number; files: number;
  toAnswer: number; answered: number; within1h: number; unanswered: number; replyHours: number[];
  unreadNow: number; oldestUnreadHours: number | null; lastSeen: number | null;
};
const blank = (key: string, label: string): Acc => ({
  key, label, people: 0, activePeople: 0, sent: 0, direct: 0, group: 0, urgent: 0, files: 0,
  toAnswer: 0, answered: 0, within1h: 0, unanswered: 0, replyHours: [], unreadNow: 0, oldestUnreadHours: null, lastSeen: null
});

function finish(a: Acc) {
  const { replyHours, ...rest } = a;
  return {
    ...rest,
    activeRate: pct(a.activePeople, a.people),
    answerRate: pct(a.answered, a.answered + a.unanswered),
    within1hRate: pct(a.within1h, a.answered),
    medianReplyHours: round1(median(replyHours)),
    lastSeen: a.lastSeen ? new Date(a.lastSeen).toISOString() : null
  };
}

export async function getChatPerformance(days: number, level: ChatPerfLevel) {
  const now = Date.now();
  const since = new Date(now - days * 24 * HOUR);

  const [users, sent, turns, unread, daily] = await Promise.all([
    query<UserRow>(
      `SELECT u.id, u.full_name, u.email, d.name AS company, NULLIF(trim(u.department), '') AS division, s.name AS department, p.last_seen_at
         FROM users u
         LEFT JOIN divisions d ON d.id = u.division_id
         LEFT JOIN sections s ON s.id = u.section_id
         LEFT JOIN chat_presence p ON p.user_id = u.id
        WHERE u.is_active = true`
    ),
    query<SentRow>(
      `SELECT m.sender_id AS user_id, count(*)::int AS sent,
              count(*) FILTER (WHERE c.kind = 'DIRECT')::int AS direct,
              count(*) FILTER (WHERE c.kind = 'GROUP')::int AS grp,
              count(DISTINCT m.conversation_id)::int AS chats,
              count(*) FILTER (WHERE m.urgent)::int AS urgent,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM chat_attachments a WHERE a.message_id = m.id))::int AS files
         FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id
        WHERE m.created_at >= $1 AND m.kind = 'TEXT' AND NOT m.ai AND m.sender_id IS NOT NULL
        GROUP BY m.sender_id`,
      [since]
    ),
    // Turns in one-to-one chats: the first of a run of messages from one
    // person; the next turn (necessarily the other person's) is the answer.
    // The extra week before the period only finds where runs begin.
    query<TurnRow>(
      `WITH msgs AS (
         SELECT m.conversation_id, m.sender_id, m.created_at,
                lag(m.sender_id) OVER (PARTITION BY m.conversation_id ORDER BY m.created_at) AS prev_sender
           FROM chat_messages m JOIN chat_conversations c ON c.id = m.conversation_id
          WHERE c.kind = 'DIRECT' AND m.kind = 'TEXT' AND NOT m.ai AND m.sender_id IS NOT NULL
            AND m.created_at >= $1::timestamptz - interval '7 days'
       ), turns AS (
         SELECT conversation_id, sender_id, created_at,
                lead(created_at) OVER (PARTITION BY conversation_id ORDER BY created_at) AS next_at
           FROM msgs WHERE prev_sender IS DISTINCT FROM sender_id
       )
       SELECT cm.user_id AS responder_id, t.created_at AS started_at, t.next_at AS replied_at
         FROM turns t
         JOIN chat_members cm ON cm.conversation_id = t.conversation_id AND cm.user_id <> t.sender_id
        WHERE t.created_at >= $1`,
      [since]
    ),
    query<UnreadRow>(
      `SELECT cm.user_id, count(*)::int AS unread, min(m.created_at) AS oldest
         FROM chat_members cm
         JOIN chat_conversations c ON c.id = cm.conversation_id AND c.kind = 'DIRECT'
         JOIN chat_messages m ON m.conversation_id = cm.conversation_id
              AND m.created_at > cm.last_read_at AND m.sender_id IS DISTINCT FROM cm.user_id
              AND m.kind = 'TEXT' AND m.deleted_at IS NULL
        WHERE cm.left_at IS NULL
        GROUP BY cm.user_id`
    ),
    query<{ day: string; messages: number; senders: number }>(
      `SELECT to_char(m.created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS day, count(*)::int AS messages, count(DISTINCT m.sender_id)::int AS senders
         FROM chat_messages m
        WHERE m.created_at >= $1 AND m.kind = 'TEXT' AND NOT m.ai AND m.sender_id IS NOT NULL
        GROUP BY 1 ORDER BY 1`,
      [since]
    )
  ]);

  const sentBy = new Map(sent.map((r) => [r.user_id, r]));
  const unreadBy = new Map(unread.map((r) => [r.user_id, r]));
  const turnsBy = new Map<string, TurnRow[]>();
  for (const t of turns) {
    const list = turnsBy.get(t.responder_id) || [];
    list.push(t);
    turnsBy.set(t.responder_id, list);
  }

  const keyOf = (u: UserRow): [string, string] => {
    if (level === "person") return [u.id, u.full_name || u.email];
    const v = u[level];
    return v ? [v, v] : ["—", "Not set"];
  };

  const groups = new Map<string, Acc>();
  const total = blank("all", "Everyone");
  const replyAll: number[] = [];

  for (const u of users) {
    const [key, label] = keyOf(u);
    const g = groups.get(key) || blank(key, label);
    groups.set(key, g);
    const s = sentBy.get(u.id);
    const un = unreadBy.get(u.id);
    const mine = turnsBy.get(u.id) || [];
    for (const a of [g, total]) {
      a.people += 1;
      if (s) a.activePeople += 1;
      a.sent += s?.sent || 0;
      a.direct += s?.direct || 0;
      a.group += s?.grp || 0;
      a.urgent += s?.urgent || 0;
      a.files += s?.files || 0;
      a.unreadNow += un?.unread || 0;
      if (un?.oldest) {
        const h = (now - un.oldest.getTime()) / HOUR;
        a.oldestUnreadHours = Math.max(a.oldestUnreadHours ?? 0, round1(h)!);
      }
      if (u.last_seen_at) a.lastSeen = Math.max(a.lastSeen ?? 0, u.last_seen_at.getTime());
    }
    for (const t of mine) {
      const startedMs = t.started_at.getTime();
      for (const a of [g, total]) a.toAnswer += 1;
      if (t.replied_at) {
        const h = (t.replied_at.getTime() - startedMs) / HOUR;
        g.replyHours.push(h);
        replyAll.push(h);
        for (const a of [g, total]) {
          a.answered += 1;
          if (h <= 1) a.within1h += 1;
        }
      } else if (now - startedMs > UNANSWERED_AFTER_H * HOUR) {
        for (const a of [g, total]) a.unanswered += 1;
      }
    }
  }
  total.replyHours = replyAll;

  const rows = [...groups.values()]
    .filter((g) => level !== "person" || g.sent > 0 || g.toAnswer > 0 || g.unreadNow > 0)
    .map(finish)
    .sort((a, b) => b.sent - a.sent || a.label.localeCompare(b.label));

  return { days, level, unansweredAfterHours: UNANSWERED_AFTER_H, summary: finish(total), series: daily, rows };
}
