// Profile pictures. Each person can set (or remove) their own photo from the
// portal or FlowDesk Mobile; anyone signed in can see it (chat, directory).
//
// Stored in the database, not the uploads folder: a 256x256 JPEG is ~15-30 KB,
// and both PROD servers then serve the same picture with no shared disk.
// Clients load GET /avatars/:userId?v=<avatar_v> - avatar_v (the photo's
// last-change time in ms, or null for none) comes with the person in /auth/me
// and in chat members, so a changed photo gets a new URL and old copies can
// be cached for a long time.
import { Router } from "express";
import multer from "multer";
import sharp from "sharp";
import { z } from "zod";
import { query } from "../../lib/db.js";
import { requireAuth, type AuthedRequest } from "../../lib/auth.js";
import { badRequest, notFound } from "../../lib/errors.js";

const SIZE = 256;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export async function ensureAvatarSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      image      bytea NOT NULL,
      mime       text NOT NULL DEFAULT 'image/jpeg',
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
}

/** SQL for a person's avatar_v, given the users table alias (e.g. avatarVersionSql("u")). */
export function avatarVersionSql(userAlias: string) {
  return `(SELECT floor(extract(epoch FROM ua.updated_at) * 1000)::bigint FROM user_avatars ua WHERE ua.user_id = ${userAlias}.id)`;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, /^image\//.test(file.mimetype))
});

export const avatarsRouter = Router();
avatarsRouter.use(requireAuth);

// Set my photo (multipart, field "photo"): cropped to a square, resized, re-encoded as JPEG.
avatarsRouter.put("/me", upload.single("photo"), async (req: AuthedRequest, res, next) => {
  try {
    if (!req.file) throw badRequest("Choose a photo (JPEG, PNG, WebP or HEIC, up to 10 MB)");
    let image: Buffer;
    try {
      image = await sharp(req.file.buffer, { failOn: "error" })
        .rotate() // follow the camera's orientation
        .resize(SIZE, SIZE, { fit: "cover", position: "attention" })
        .jpeg({ quality: 82, mozjpeg: true })
        .toBuffer();
    } catch {
      throw badRequest("That file isn't a photo FlowDesk can read. Try a JPEG or PNG.");
    }
    const row = (
      await query<{ v: string }>(
        `INSERT INTO user_avatars (user_id, image, mime, updated_at) VALUES ($1, $2, 'image/jpeg', now())
         ON CONFLICT (user_id) DO UPDATE SET image = EXCLUDED.image, mime = EXCLUDED.mime, updated_at = now()
         RETURNING floor(extract(epoch FROM updated_at) * 1000)::bigint AS v`,
        [req.user!.userId, image]
      )
    )[0];
    return res.json({ avatar_v: Number(row.v) });
  } catch (err) {
    return next(err);
  }
});

avatarsRouter.delete("/me", async (req: AuthedRequest, res, next) => {
  try {
    await query(`DELETE FROM user_avatars WHERE user_id = $1`, [req.user!.userId]);
    return res.json({ avatar_v: null });
  } catch (err) {
    return next(err);
  }
});

avatarsRouter.get("/:userId", async (req, res, next) => {
  try {
    if (!z.string().uuid().safeParse(req.params.userId).success) throw notFound();
    const row = (
      await query<{ image: Buffer; mime: string; v: string }>(
        `SELECT image, mime, floor(extract(epoch FROM updated_at) * 1000)::bigint AS v FROM user_avatars WHERE user_id = $1`,
        [req.params.userId]
      )
    )[0];
    if (!row) throw notFound("No photo");
    const etag = `"av-${row.v}"`;
    res.setHeader("ETag", etag);
    // The URL carries ?v=<avatar_v>, so a cached copy is never stale for long.
    res.setHeader("Cache-Control", req.query.v ? "private, max-age=604800, immutable" : "private, max-age=300");
    if (req.headers["if-none-match"] === etag) return res.status(304).end();
    res.type(row.mime);
    return res.send(row.image);
  } catch (err) {
    return next(err);
  }
});
