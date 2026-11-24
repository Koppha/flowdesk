import { query } from "./db.js";
import { logger, serializeError } from "./logger.js";
import { isPushEnabled } from "./pushTokens.js";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

// Sends to every device FlowDesk Mobile has registered for this user (see
// POST /auth/push-token, backend-v2/src/modules/auth/auth.routes.ts) via
// Expo's push service - the same delivery path notifications.ts's existing
// notify*() functions call alongside sendMail()/sendTeamsCard(), never
// instead of them. Best-effort: a push failure is logged, never thrown, so
// it can't break the email/Teams side a caller already depends on.
// When each user last got a push - pushForEmail skips anyone a notify*()
// already pushed (with its own deep link) for the same event.
const lastPushAt = new Map<string, number>();

export async function sendPushToUser(userId: string, message: { title: string; body: string; data?: Record<string, unknown> }) {
  lastPushAt.set(userId, Date.now());
  try {
    // User switched push notifications off (FlowDesk Mobile > Profile).
    if (!(await isPushEnabled(userId))) return;
    const rows = await query<{ id: string; expo_push_token: string }>(
      `SELECT id, expo_push_token FROM mobile_push_tokens WHERE user_id = $1`,
      [userId]
    );
    if (!rows.length) return;

    const res = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(
        rows.map((r) => ({ to: r.expo_push_token, title: message.title, body: message.body, data: message.data || {}, sound: "default" }))
      )
    });
    const json: any = await res.json().catch(() => null);
    const tickets: any[] = Array.isArray(json?.data) ? json.data : [];

    // A device that uninstalled the app (or reinstalled, minting a new
    // token) reports DeviceNotRegistered - the token is permanently dead,
    // so drop it rather than retrying it forever on every future send.
    const deadTokenIds = tickets
      .map((ticket, i) => (ticket?.status === "error" && ticket?.details?.error === "DeviceNotRegistered" ? rows[i]?.id : null))
      .filter((id): id is string => Boolean(id));
    if (deadTokenIds.length) {
      await query(`DELETE FROM mobile_push_tokens WHERE id = ANY($1::uuid[])`, [deadTokenIds]);
    }
  } catch (error) {
    logger.warn("push_send_failed", { user_id: userId, error: serializeError(error) });
  }
}

// ── Every notification email also as a push ──────────────────────────────────
// notifications.ts sendMail() calls this for each email, the same way it calls
// smsForEmail, so anyone with FlowDesk Mobile gets every notification on their
// phone - not only the ones whose notify*() pushes itself. Those keep their own
// (deep-linked) push: this waits a moment and skips anyone pushed since.
const PUSH_FOR_EMAIL_DELAY_MS = 15_000;
const recentEmailPushes = new Map<string, number>();

function pushBodyFromEmail(subject: string, text: string) {
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const line = lines.find(
    (l) => !/^(dear|hello|hi|good (morning|afternoon|evening|day))\b/i.test(l) && l !== subject && !/^-+$/.test(l)
  );
  const body = line || "Open FlowDesk for the details.";
  return body.length > 160 ? `${body.slice(0, 157)}…` : body;
}

export async function pushForEmail(emails: string[], subject: string, text: string) {
  try {
    if (!emails.length) return;
    const started = Date.now();
    await new Promise((resolve) => setTimeout(resolve, PUSH_FOR_EMAIL_DELAY_MS));
    const people = await query<{ id: string }>(
      `SELECT DISTINCT u.id FROM users u JOIN mobile_push_tokens t ON t.user_id = u.id
        WHERE lower(u.email) = ANY($1::text[]) AND u.is_active`,
      [emails.map((e) => e.toLowerCase())]
    );
    if (!people.length) return;
    const title = subject.replace(/\s+/g, " ").trim().slice(0, 120);
    const body = pushBodyFromEmail(title, text);
    // Something to act on opens the Inbox; anything else just opens the app.
    const data = /action required|reminder|awaiting|approv|sign|assigned/i.test(title) ? { url: "/inbox" } : {};
    const now = Date.now();
    for (const [k, t] of recentEmailPushes) if (now - t > 600_000) recentEmailPushes.delete(k);
    for (const p of people) {
      if ((lastPushAt.get(p.id) ?? 0) >= started - 5_000) continue;
      const key = `${p.id}|${title}`;
      if (recentEmailPushes.has(key)) continue;
      recentEmailPushes.set(key, now);
      await sendPushToUser(p.id, { title, body, data });
    }
  } catch (error) {
    logger.warn("push_for_email_failed", { error: serializeError(error) });
  }
}
