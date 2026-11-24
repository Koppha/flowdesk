// Staff Chat (2026-11-24): 1-to-1 and group conversations between FlowDesk
// users, with files. Policy chosen by the business:
//  - Private: only the people in a conversation can read it in the app.
//  - Messages are kept. An admin can export ONE conversation's transcript,
//    only with a written reason, and every export is recorded in audit_log.
//  - Alerts: unread count in the app, a push per message on FlowDesk Mobile,
//    and one email when messages have sat unread for an hour.
// Clients poll (no WebSockets): works unchanged behind every PROD node's
// nginx / the PROD1 ingress and with DNS round-robin across servers.
// Switched on/off under Process > Built-in Processes (chat_module_enabled).
import { Router, type Response } from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { z } from "zod";
import { query, pool } from "../../lib/db.js";
import { requireAuth, type AuthedRequest } from "../../lib/auth.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import { getBooleanSystemSetting, SYSTEM_SETTING_KEYS } from "../../lib/systemSettings.js";
import { persistentDiskStorage, ensureLocalFile } from "../../lib/fileStore.js";
import { sendPushToUser } from "../../lib/push.js";
import { notifyChatUnread } from "../../lib/notifications.js";
import { logger, serializeError } from "../../lib/logger.js";
import { env } from "../../config/env.js";

export const chatRouter = Router();
chatRouter.use(requireAuth);

const MAX_BODY = 4000;
const MAX_FILES = 5;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_GROUP_MEMBERS = 200;
const UNREAD_EMAIL_AFTER_MINUTES = 60;

export async function ensureChatSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind            text NOT NULL CHECK (kind IN ('DIRECT','GROUP')),
      title           text,
      direct_key      text UNIQUE,
      created_by_id   uuid REFERENCES users(id) ON DELETE SET NULL,
      created_at      timestamptz NOT NULL DEFAULT now(),
      last_message_at timestamptz NOT NULL DEFAULT now()
    )`);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_members (
      conversation_id   uuid NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role              text NOT NULL DEFAULT 'MEMBER',
      joined_at         timestamptz NOT NULL DEFAULT now(),
      left_at           timestamptz,
      last_read_at      timestamptz NOT NULL DEFAULT now(),
      muted             boolean NOT NULL DEFAULT false,
      email_notified_at timestamptz,
      PRIMARY KEY (conversation_id, user_id)
    )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_chat_members_user ON chat_members (user_id) WHERE left_at IS NULL`);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id uuid NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
      sender_id       uuid REFERENCES users(id) ON DELETE SET NULL,
      kind            text NOT NULL DEFAULT 'TEXT',
      body            text NOT NULL DEFAULT '',
      created_at      timestamptz NOT NULL DEFAULT now(),
      deleted_at      timestamptz
    )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_chat_messages_conv_time ON chat_messages (conversation_id, created_at)`);
  await query(`
    CREATE TABLE IF NOT EXISTS chat_attachments (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      message_id    uuid NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
      file_path     text NOT NULL,
      original_name text NOT NULL,
      mime_type     text,
      size_bytes    integer NOT NULL DEFAULT 0
    )`);
  await query(`CREATE INDEX IF NOT EXISTS idx_chat_attachments_message ON chat_attachments (message_id)`);
}

const isEnabled = () => getBooleanSystemSetting(SYSTEM_SETTING_KEYS.chatModuleEnabled, false);

chatRouter.use(async (_req, _res, next) => {
  try {
    if (!(await isEnabled())) throw notFound("Chat is not currently enabled");
    return next();
  } catch (err) {
    return next(err);
  }
});

const uploadDir = path.join(process.env.UPLOAD_DIR || "uploads", "chat");
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: persistentDiskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-80);
      cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safe}`);
    }
  }),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES }
});

type Member = { role: string; left_at: string | null };

async function membership(conversationId: string, userId: string): Promise<Member | null> {
  const rows = await query<Member>(
    `SELECT role, left_at FROM chat_members WHERE conversation_id = $1 AND user_id = $2`,
    [conversationId, userId]
  );
  return rows[0] ?? null;
}

async function requireActiveMember(conversationId: string, userId: string) {
  if (!z.string().uuid().safeParse(conversationId).success) throw notFound();
  const m = await membership(conversationId, userId);
  if (!m || m.left_at) throw notFound("Conversation not found");
  return m;
}

// Conversation list for one user: title, people, last message, unread count.
async function listConversations(userId: string, onlyId?: string) {
  return query<any>(
    `SELECT c.id, c.kind, c.title, c.created_at, c.last_message_at, m.muted, m.role AS my_role,
            (SELECT json_agg(json_build_object('id', u.id, 'full_name', u.full_name, 'email', u.email, 'title', u.title, 'role', cm.role)
                       ORDER BY u.full_name)
               FROM chat_members cm JOIN users u ON u.id = cm.user_id
              WHERE cm.conversation_id = c.id AND cm.left_at IS NULL) AS members,
            (SELECT json_build_object('body', CASE WHEN lm.deleted_at IS NOT NULL THEN '' ELSE left(lm.body, 140) END,
                                      'deleted', lm.deleted_at IS NOT NULL, 'kind', lm.kind,
                                      'sender_id', lm.sender_id, 'sender_name', su.full_name, 'created_at', lm.created_at,
                                      'files', (SELECT count(*) FROM chat_attachments a WHERE a.message_id = lm.id))
               FROM chat_messages lm LEFT JOIN users su ON su.id = lm.sender_id
              WHERE lm.conversation_id = c.id ORDER BY lm.created_at DESC LIMIT 1) AS last_message,
            (SELECT count(*)::int FROM chat_messages um
              WHERE um.conversation_id = c.id AND um.created_at > m.last_read_at
                AND um.sender_id IS DISTINCT FROM $1 AND um.deleted_at IS NULL AND um.kind = 'TEXT') AS unread
       FROM chat_members m JOIN chat_conversations c ON c.id = m.conversation_id
      WHERE m.user_id = $1 AND m.left_at IS NULL ${onlyId ? "AND c.id = $2" : ""}
      ORDER BY c.last_message_at DESC`,
    onlyId ? [userId, onlyId] : [userId]
  );
}

async function loadMessages(conversationId: string, opts: { after?: string; before?: string; limit: number }) {
  const params: unknown[] = [conversationId];
  let where = "";
  if (opts.after) { params.push(opts.after); where += ` AND m.created_at > $${params.length}::timestamptz`; }
  if (opts.before) { params.push(opts.before); where += ` AND m.created_at < $${params.length}::timestamptz`; }
  params.push(opts.limit);
  const order = opts.after ? "ASC" : "DESC";
  const rows = await query<any>(
    `SELECT m.id, m.sender_id, u.full_name AS sender_name, m.kind, m.created_at,
            CASE WHEN m.deleted_at IS NOT NULL THEN '' ELSE m.body END AS body,
            m.deleted_at IS NOT NULL AS deleted,
            CASE WHEN m.deleted_at IS NOT NULL THEN '[]'::json ELSE COALESCE(
              (SELECT json_agg(json_build_object('id', a.id, 'name', a.original_name, 'mime', a.mime_type, 'size', a.size_bytes))
                 FROM chat_attachments a WHERE a.message_id = m.id), '[]'::json) END AS files
       FROM chat_messages m LEFT JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = $1 ${where}
      ORDER BY m.created_at ${order}
      LIMIT $${params.length}`,
    params
  );
  return opts.after ? rows : rows.reverse();
}

async function systemMessage(conversationId: string, actorId: string, body: string) {
  await query(
    `INSERT INTO chat_messages (conversation_id, sender_id, kind, body) VALUES ($1, $2, 'SYSTEM', $3)`,
    [conversationId, actorId, body.slice(0, MAX_BODY)]
  );
  await query(`UPDATE chat_conversations SET last_message_at = now() WHERE id = $1`, [conversationId]);
}

async function activeUsers(ids: string[]) {
  if (!ids.length) return [];
  return query<{ id: string; full_name: string | null }>(
    `SELECT id, full_name FROM users WHERE id = ANY($1::uuid[]) AND is_active = true`,
    [ids]
  );
}

// ── Conversations ───────────────────────────────────────────────────────────

chatRouter.get("/conversations", async (req: AuthedRequest, res, next) => {
  try {
    return res.json(await listConversations(req.user!.userId));
  } catch (err) { return next(err); }
});

// Badge: total unread across conversations (cheap; polled by the app shell).
chatRouter.get("/unread", async (req: AuthedRequest, res, next) => {
  try {
    const rows = await query<{ total: number }>(
      `SELECT count(*)::int AS total
         FROM chat_members m JOIN chat_messages um ON um.conversation_id = m.conversation_id
        WHERE m.user_id = $1 AND m.left_at IS NULL AND m.muted = false
          AND um.created_at > m.last_read_at AND um.sender_id IS DISTINCT FROM $1
          AND um.deleted_at IS NULL AND um.kind = 'TEXT'`,
      [req.user!.userId]
    );
    return res.json({ total: rows[0]?.total ?? 0 });
  } catch (err) { return next(err); }
});

// Get-or-create the one direct conversation between me and someone else.
chatRouter.post("/direct", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = z.object({ userId: z.string().uuid() }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Choose who to chat with");
    const me = req.user!.userId;
    const other = parsed.data.userId;
    if (other === me) throw badRequest("You can't start a chat with yourself");
    if (!(await activeUsers([other])).length) throw badRequest("That person isn't an active FlowDesk user");
    const key = [me, other].sort().join(":");
    const client = await pool.connect();
    let id: string;
    try {
      await client.query("BEGIN");
      const created = await client.query<{ id: string }>(
        `INSERT INTO chat_conversations (kind, direct_key, created_by_id) VALUES ('DIRECT', $1, $2)
         ON CONFLICT (direct_key) DO NOTHING RETURNING id`,
        [key, me]
      );
      id = created.rows[0]?.id ?? (await client.query<{ id: string }>(`SELECT id FROM chat_conversations WHERE direct_key = $1`, [key])).rows[0].id;
      // Both are (back) in it - someone who left a direct chat rejoins when either side writes.
      await client.query(
        `INSERT INTO chat_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)
         ON CONFLICT (conversation_id, user_id) DO UPDATE SET left_at = NULL
         WHERE chat_members.user_id = $2`,
        [id, me, other]
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    return res.json((await listConversations(me, id))[0]);
  } catch (err) { return next(err); }
});

chatRouter.post("/groups", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = z.object({
      title: z.string().trim().min(1).max(80),
      memberIds: z.array(z.string().uuid()).min(1).max(MAX_GROUP_MEMBERS)
    }).safeParse(req.body);
    if (!parsed.success) throw badRequest("A group needs a name and at least one other person");
    const me = req.user!.userId;
    const others = (await activeUsers([...new Set(parsed.data.memberIds)].filter((id) => id !== me)));
    if (!others.length) throw badRequest("Add at least one other active FlowDesk user");
    const created = await query<{ id: string }>(
      `INSERT INTO chat_conversations (kind, title, created_by_id) VALUES ('GROUP', $1, $2) RETURNING id`,
      [parsed.data.title, me]
    );
    const id = created[0].id;
    await query(
      `INSERT INTO chat_members (conversation_id, user_id, role)
       SELECT $1, u, CASE WHEN u = $2 THEN 'OWNER' ELSE 'MEMBER' END FROM unnest($3::uuid[]) AS u`,
      [id, me, [me, ...others.map((o) => o.id)]]
    );
    await systemMessage(id, me, `${req.user!.fullName || "Someone"} created the group "${parsed.data.title}"`);
    return res.status(201).json((await listConversations(me, id))[0]);
  } catch (err) { return next(err); }
});

// Rename a group (any member).
chatRouter.put("/conversations/:id", async (req: AuthedRequest, res, next) => {
  try {
    await requireActiveMember(req.params.id, req.user!.userId);
    const parsed = z.object({ title: z.string().trim().min(1).max(80) }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Give the group a name");
    const upd = await query(`UPDATE chat_conversations SET title = $2 WHERE id = $1 AND kind = 'GROUP' RETURNING id`, [req.params.id, parsed.data.title]);
    if (!upd.length) throw badRequest("Only groups can be renamed");
    await systemMessage(req.params.id, req.user!.userId, `${req.user!.fullName || "Someone"} renamed the group to "${parsed.data.title}"`);
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

// Add people to a group (any member).
chatRouter.post("/conversations/:id/members", async (req: AuthedRequest, res, next) => {
  try {
    await requireActiveMember(req.params.id, req.user!.userId);
    const conv = (await query<{ kind: string }>(`SELECT kind FROM chat_conversations WHERE id = $1`, [req.params.id]))[0];
    if (conv?.kind !== "GROUP") throw badRequest("People can only be added to a group");
    const parsed = z.object({ userIds: z.array(z.string().uuid()).min(1).max(MAX_GROUP_MEMBERS) }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Choose who to add");
    const count = (await query<{ n: number }>(`SELECT count(*)::int AS n FROM chat_members WHERE conversation_id = $1 AND left_at IS NULL`, [req.params.id]))[0].n;
    const users = await activeUsers([...new Set(parsed.data.userIds)]);
    if (count + users.length > MAX_GROUP_MEMBERS) throw badRequest(`A group can have at most ${MAX_GROUP_MEMBERS} people`);
    const added: string[] = [];
    for (const u of users) {
      const r = await query(
        `INSERT INTO chat_members (conversation_id, user_id) VALUES ($1, $2)
         ON CONFLICT (conversation_id, user_id) DO UPDATE SET left_at = NULL, joined_at = now(), last_read_at = now()
         WHERE chat_members.left_at IS NOT NULL
         RETURNING user_id`,
        [req.params.id, u.id]
      );
      if (r.length) added.push(u.full_name || "someone");
    }
    if (added.length) await systemMessage(req.params.id, req.user!.userId, `${req.user!.fullName || "Someone"} added ${added.join(", ")}`);
    return res.json((await listConversations(req.user!.userId, req.params.id))[0]);
  } catch (err) { return next(err); }
});

// Leave (yourself), or remove someone else from a group (group owner only).
chatRouter.delete("/conversations/:id/members/:userId", async (req: AuthedRequest, res, next) => {
  try {
    const me = req.user!.userId;
    const mine = await requireActiveMember(req.params.id, me);
    const target = req.params.userId;
    const conv = (await query<{ kind: string }>(`SELECT kind FROM chat_conversations WHERE id = $1`, [req.params.id]))[0];
    if (target !== me && (conv?.kind !== "GROUP" || mine.role !== "OWNER")) throw forbidden("Only the group's owner can remove people");
    const name = (await query<{ full_name: string | null }>(`SELECT full_name FROM users WHERE id = $1`, [target]))[0]?.full_name || "Someone";
    const r = await query(`UPDATE chat_members SET left_at = now() WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL RETURNING user_id`, [req.params.id, target]);
    if (r.length && conv?.kind === "GROUP") {
      await systemMessage(req.params.id, me, target === me ? `${name} left the group` : `${req.user!.fullName || "Someone"} removed ${name}`);
      // A group never loses its last owner: the longest-standing member takes over.
      await query(
        `UPDATE chat_members SET role = 'OWNER'
          WHERE conversation_id = $1 AND user_id = (
            SELECT user_id FROM chat_members WHERE conversation_id = $1 AND left_at IS NULL ORDER BY joined_at LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM chat_members WHERE conversation_id = $1 AND left_at IS NULL AND role = 'OWNER')`,
        [req.params.id]
      );
    }
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

chatRouter.put("/conversations/:id/mute", async (req: AuthedRequest, res, next) => {
  try {
    await requireActiveMember(req.params.id, req.user!.userId);
    const muted = z.object({ muted: z.boolean() }).parse(req.body).muted;
    await query(`UPDATE chat_members SET muted = $3 WHERE conversation_id = $1 AND user_id = $2`, [req.params.id, req.user!.userId, muted]);
    return res.json({ ok: true, muted });
  } catch (err) { return next(err); }
});

// ── Messages ────────────────────────────────────────────────────────────────

chatRouter.get("/conversations/:id/messages", async (req: AuthedRequest, res, next) => {
  try {
    await requireActiveMember(req.params.id, req.user!.userId);
    const after = typeof req.query.after === "string" && !Number.isNaN(Date.parse(req.query.after)) ? req.query.after : undefined;
    const before = typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before)) ? req.query.before : undefined;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const messages = await loadMessages(req.params.id, { after, before, limit });
    // Read receipts for 1-to-1: when the other person last read.
    const reads = await query<{ user_id: string; last_read_at: string }>(
      `SELECT user_id, last_read_at FROM chat_members WHERE conversation_id = $1 AND left_at IS NULL AND user_id <> $2`,
      [req.params.id, req.user!.userId]
    );
    return res.json({ messages, reads });
  } catch (err) { return next(err); }
});

chatRouter.post("/conversations/:id/messages", upload.array("files", MAX_FILES), async (req: AuthedRequest, res, next) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  try {
    await requireActiveMember(req.params.id, req.user!.userId);
    const body = String(req.body?.body ?? "").replace(/\r\n/g, "\n").trim();
    if (!body && !files.length) throw badRequest("Write a message or attach a file");
    if (body.length > MAX_BODY) throw badRequest(`A message can be at most ${MAX_BODY} characters`);
    const me = req.user!.userId;
    const msg = (await query<{ id: string; created_at: string }>(
      `INSERT INTO chat_messages (conversation_id, sender_id, body) VALUES ($1, $2, $3) RETURNING id, created_at`,
      [req.params.id, me, body]
    ))[0];
    for (const f of files) {
      await query(
        `INSERT INTO chat_attachments (message_id, file_path, original_name, mime_type, size_bytes) VALUES ($1, $2, $3, $4, $5)`,
        [msg.id, f.path, f.originalname.slice(0, 200), f.mimetype || null, f.size]
      );
    }
    await query(`UPDATE chat_conversations SET last_message_at = $2 WHERE id = $1`, [req.params.id, msg.created_at]);
    await query(`UPDATE chat_members SET last_read_at = $3 WHERE conversation_id = $1 AND user_id = $2`, [req.params.id, me, msg.created_at]);
    void pushToOthers(req.params.id, me, req.user!.fullName || "A colleague", body, files.length);
    const sent = (await loadMessages(req.params.id, { after: new Date(new Date(msg.created_at).getTime() - 1).toISOString(), limit: 5 })).find((m) => m.id === msg.id);
    return res.status(201).json(sent);
  } catch (err) {
    for (const f of files) fs.promises.unlink(f.path).catch(() => undefined);
    return next(err);
  }
});

async function pushToOthers(conversationId: string, senderId: string, senderName: string, body: string, fileCount: number) {
  try {
    const conv = (await query<{ kind: string; title: string | null }>(`SELECT kind, title FROM chat_conversations WHERE id = $1`, [conversationId]))[0];
    const recipients = await query<{ user_id: string }>(
      `SELECT user_id FROM chat_members WHERE conversation_id = $1 AND user_id <> $2 AND left_at IS NULL AND muted = false`,
      [conversationId, senderId]
    );
    const preview = body ? (body.length > 120 ? `${body.slice(0, 119)}…` : body) : `📎 ${fileCount} file${fileCount === 1 ? "" : "s"}`;
    const title = conv?.kind === "GROUP" ? `${senderName} in ${conv.title || "a group"}` : senderName;
    for (const r of recipients) {
      void sendPushToUser(r.user_id, { title, body: preview, data: { type: "chat", conversationId } });
    }
  } catch (error) {
    logger.warn("chat_push_failed", { conversation_id: conversationId, error: serializeError(error) });
  }
}

chatRouter.post("/conversations/:id/read", async (req: AuthedRequest, res, next) => {
  try {
    await requireActiveMember(req.params.id, req.user!.userId);
    await query(
      `UPDATE chat_members SET last_read_at = GREATEST(last_read_at, now()) WHERE conversation_id = $1 AND user_id = $2`,
      [req.params.id, req.user!.userId]
    );
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

// Delete your own message: its text and files are hidden from everyone in the
// chat. The record stays for the logged admin export (policy above).
chatRouter.delete("/messages/:id", async (req: AuthedRequest, res, next) => {
  try {
    if (!z.string().uuid().safeParse(req.params.id).success) throw notFound();
    const r = await query(
      `UPDATE chat_messages SET deleted_at = now()
        WHERE id = $1 AND sender_id = $2 AND kind = 'TEXT' AND deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM chat_members m WHERE m.conversation_id = chat_messages.conversation_id AND m.user_id = $2 AND m.left_at IS NULL)
        RETURNING id`,
      [req.params.id, req.user!.userId]
    );
    if (!r.length) throw notFound("Message not found");
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

// Files: members only. Images/PDFs open inline; anything else (and SVG/HTML,
// which a browser could run) downloads.
chatRouter.get("/attachments/:id", async (req: AuthedRequest, res: Response, next) => {
  try {
    if (!z.string().uuid().safeParse(req.params.id).success) throw notFound();
    const row = (await query<any>(
      `SELECT a.file_path, a.original_name, a.mime_type, m.conversation_id, m.deleted_at
         FROM chat_attachments a JOIN chat_messages m ON m.id = a.message_id WHERE a.id = $1`,
      [req.params.id]
    ))[0];
    if (!row || row.deleted_at) throw notFound();
    await requireActiveMember(row.conversation_id, req.user!.userId);
    const local = await ensureLocalFile(row.file_path);
    if (!local) throw notFound("This file is no longer available");
    const mime = String(row.mime_type || "application/octet-stream");
    const inline = /^(image\/(png|jpe?g|gif|webp)|application\/pdf)$/i.test(mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", inline ? mime : "application/octet-stream");
    res.setHeader("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.original_name)}`);
    return res.sendFile(path.resolve(local));
  } catch (err) { return next(err); }
});

// ── Admin: logged export of one conversation (HR/legal requests) ────────────
// Admins never browse messages in the app. They can find a person's
// conversations (who, when, how many - no content) and export one transcript
// with a written reason; each export goes to audit_log.

function requireAdmin(req: AuthedRequest) {
  if (req.user!.role !== "ADMIN") throw forbidden("Only an administrator can do this");
}

chatRouter.get("/admin/conversations", async (req: AuthedRequest, res, next) => {
  try {
    requireAdmin(req);
    const userId = String(req.query.userId || "");
    if (!z.string().uuid().safeParse(userId).success) throw badRequest("Choose a person");
    const rows = await query<any>(
      `SELECT c.id, c.kind, c.title, c.created_at, c.last_message_at,
              (SELECT count(*)::int FROM chat_messages x WHERE x.conversation_id = c.id AND x.kind = 'TEXT') AS message_count,
              (SELECT string_agg(COALESCE(u.full_name, u.email), ', ' ORDER BY u.full_name)
                 FROM chat_members cm JOIN users u ON u.id = cm.user_id WHERE cm.conversation_id = c.id) AS people
         FROM chat_conversations c
        WHERE EXISTS (SELECT 1 FROM chat_members m WHERE m.conversation_id = c.id AND m.user_id = $1)
        ORDER BY c.last_message_at DESC`,
      [userId]
    );
    return res.json(rows);
  } catch (err) { return next(err); }
});

chatRouter.post("/admin/conversations/:id/export", async (req: AuthedRequest, res, next) => {
  try {
    requireAdmin(req);
    if (!z.string().uuid().safeParse(req.params.id).success) throw notFound();
    const parsed = z.object({ reason: z.string().trim().min(10).max(1000) }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Give the reason for this export (at least 10 characters) - it is recorded");
    const conv = (await query<any>(`SELECT id, kind, title, created_at FROM chat_conversations WHERE id = $1`, [req.params.id]))[0];
    if (!conv) throw notFound();
    const people = await query<{ full_name: string | null; email: string | null; joined_at: string; left_at: string | null }>(
      `SELECT u.full_name, u.email, m.joined_at, m.left_at FROM chat_members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = $1 ORDER BY m.joined_at`,
      [conv.id]
    );
    const messages = await query<any>(
      `SELECT m.created_at, m.kind, m.body, m.deleted_at, COALESCE(u.full_name, u.email, 'Unknown') AS sender,
              (SELECT string_agg(a.original_name, ', ') FROM chat_attachments a WHERE a.message_id = m.id) AS files
         FROM chat_messages m LEFT JOIN users u ON u.id = m.sender_id
        WHERE m.conversation_id = $1 ORDER BY m.created_at`,
      [conv.id]
    );
    await query(
      `INSERT INTO audit_log (actor_id, action, entity_type, entity_id, after_json) VALUES ($1, 'CHAT_EXPORTED', 'CHAT_CONVERSATION', $2, $3)`,
      [req.user!.userId, conv.id, JSON.stringify({ reason: parsed.data.reason, messages: messages.length })]
    );
    logger.info("chat_exported", { by: req.user!.userId, conversation_id: conv.id, messages: messages.length });
    const ts = (v: string) => new Date(v).toLocaleString("en-GB", { timeZone: "Africa/Maseru" });
    const lines = [
      `FlowDesk Chat transcript`,
      `Conversation: ${conv.kind === "GROUP" ? `group "${conv.title}"` : "direct (1-to-1)"}, started ${ts(conv.created_at)}`,
      `People: ${people.map((p) => `${p.full_name || p.email}${p.left_at ? ` (left ${ts(p.left_at)})` : ""}`).join("; ")}`,
      `Exported ${ts(new Date().toISOString())} by ${req.user!.fullName || "an administrator"}. Reason: ${parsed.data.reason}`,
      `Messages deleted by their sender are included and marked [deleted].`,
      ``,
      ...messages.map((m) => `[${ts(m.created_at)}] ${m.kind === "SYSTEM" ? "* " : `${m.sender}: `}${m.deleted_at ? "[deleted] " : ""}${m.body}${m.files ? ` [files: ${m.files}]` : ""}`)
    ];
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="chat-transcript-${conv.id.slice(0, 8)}.txt"`);
    return res.send(lines.join("\r\n"));
  } catch (err) { return next(err); }
});

// ── Unread email worker ─────────────────────────────────────────────────────
// One email per person once a message has been unread for an hour, then not
// again until something newer arrives. Each server runs this; the single
// UPDATE ... RETURNING claims a person's email atomically, so with several
// servers it still goes out once.
export async function runChatUnreadEmails() {
  if (!(await isEnabled())) return;
  const claimed = await query<{ user_id: string }>(
    `WITH due AS (
       SELECT m.conversation_id, m.user_id, min(x.created_at) AS oldest
         FROM chat_members m
         JOIN chat_messages x ON x.conversation_id = m.conversation_id
        WHERE m.left_at IS NULL AND m.muted = false
          AND x.created_at > m.last_read_at AND x.sender_id IS DISTINCT FROM m.user_id
          AND x.deleted_at IS NULL AND x.kind = 'TEXT'
        GROUP BY m.conversation_id, m.user_id
       HAVING min(x.created_at) < now() - make_interval(mins => $1)
     )
     UPDATE chat_members m SET email_notified_at = now()
       FROM due
      WHERE m.conversation_id = due.conversation_id AND m.user_id = due.user_id
        AND (m.email_notified_at IS NULL OR m.email_notified_at < due.oldest)
     RETURNING m.user_id`,
    [UNREAD_EMAIL_AFTER_MINUTES]
  );
  const userIds = [...new Set(claimed.map((c) => c.user_id))];
  for (const userId of userIds) {
    const summary = (await query<{ email: string | null; full_name: string | null; total: number; senders: string[] }>(
      `SELECT u.email, u.full_name,
              count(x.id)::int AS total,
              array_remove(array_agg(DISTINCT su.full_name), NULL) AS senders
         FROM users u
         JOIN chat_members m ON m.user_id = u.id AND m.left_at IS NULL AND m.muted = false
         JOIN chat_messages x ON x.conversation_id = m.conversation_id AND x.created_at > m.last_read_at
              AND x.sender_id IS DISTINCT FROM u.id AND x.deleted_at IS NULL AND x.kind = 'TEXT'
         LEFT JOIN users su ON su.id = x.sender_id
        WHERE u.id = $1 AND u.is_active = true
        GROUP BY u.email, u.full_name`,
      [userId]
    ))[0];
    if (!summary?.email || !summary.total) continue;
    await notifyChatUnread({
      email: summary.email, name: summary.full_name, total: summary.total, fromNames: summary.senders,
      chatUrl: `${env.APP_URL.replace(/\/$/, "")}/?chat=1`
    });
  }
  if (userIds.length) logger.info("chat_unread_emails_sent", { people: userIds.length });
}

export function startChatUnreadEmailWorker() {
  const tick = () => runChatUnreadEmails().catch((err) => logger.warn("chat_unread_email_cycle_failed", { error: serializeError(err) }));
  setTimeout(tick, 90_000);
  setInterval(tick, 5 * 60_000);
}
