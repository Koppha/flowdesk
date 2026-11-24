import { Router } from "express";
import { z } from "zod";
import { type AuthedRequest, requireAuth, requireRole } from "../../lib/auth.js";
import { badRequest, notFound } from "../../lib/errors.js";
import { env } from "../../config/env.js";
import {
  loadSettings, publicSettings, updateSettings, disconnectUser, startUserConnect, finishUserConnect,
  testConnection, listArchive, archiveFile, retryArchive, runArchiveCycle, ARCHIVE_STAGES
} from "./sharepoint.service.js";

// Settings > Document storage (SharePoint) - admins only. See
// sharepoint.service.ts for what is stored and where.

// Microsoft sends the browser back here after "Connect with my Microsoft
// account" - no FlowDesk session on that hop, so it's outside requireAuth;
// the one-time state value ties it to the admin who pressed Connect.
export const sharepointCallbackRouter = Router();
sharepointCallbackRouter.get("/", async (req, res) => {
  try {
    const next = await finishUserConnect({
      code: typeof req.query.code === "string" ? req.query.code : undefined,
      state: typeof req.query.state === "string" ? req.query.state : undefined,
      error: typeof req.query.error === "string" ? req.query.error : undefined,
      errorDescription: typeof req.query.error_description === "string" ? req.query.error_description : undefined
    });
    return res.redirect(302, next);
  } catch {
    const u = new URL(env.APP_URL);
    u.searchParams.set("sharepoint", "error");
    return res.redirect(302, u.toString());
  }
});

export const sharepointRouter = Router();
sharepointRouter.use(requireAuth, requireRole(["ADMIN"]));

const actor = (req: AuthedRequest) => req.user!.fullName || req.user!.userId;

sharepointRouter.get("/settings", async (_req, res, next) => {
  try { return res.json(publicSettings(await loadSettings())); } catch (err) { return next(err); }
});

const SettingsSchema = z.object({
  enabled: z.boolean().optional(),
  mode: z.enum(["user", "app"]).optional(),
  tenantId: z.string().max(100).optional(),
  clientId: z.string().max(100).optional(),
  // null clears it; omitted keeps the saved one.
  clientSecret: z.string().max(400).nullable().optional(),
  siteUrl: z.string().max(1000).optional(),
  library: z.string().max(200).optional(),
  folder: z.string().max(300).optional(),
  stages: z.array(z.enum(ARCHIVE_STAGES)).optional()
});
sharepointRouter.put("/settings", async (req: AuthedRequest, res, next) => {
  try {
    const body = SettingsSchema.parse(req.body);
    if (body.siteUrl && !/^https:\/\/[^/]+\.sharepoint\.com(\/|$)/i.test(body.siteUrl.trim())) {
      throw badRequest("The site should be a SharePoint address, like https://etlcols.sharepoint.com/sites/DT");
    }
    return res.json(await updateSettings(body, actor(req)));
  } catch (err) { return next(err); }
});

// Step 1 of "Connect with my Microsoft account". The browser passes the
// address Microsoft should come back to (it differs between UAT and PROD).
sharepointRouter.post("/connect", async (req: AuthedRequest, res, next) => {
  try {
    const { redirectUri, returnTo } = z.object({ redirectUri: z.string().url(), returnTo: z.string().url() }).parse(req.body);
    // Only back to the address this request came from - never elsewhere.
    if (new URL(redirectUri).host !== new URL(returnTo).host) throw badRequest("Return address mismatch.");
    return res.json({ url: await startUserConnect({ redirectUri, returnTo, userId: req.user!.userId }) });
  } catch (err: any) {
    if (err instanceof Error && !("status" in err) && !("issues" in err)) return next(badRequest(err.message));
    return next(err);
  }
});

sharepointRouter.post("/disconnect", async (req: AuthedRequest, res, next) => {
  try { return res.json(await disconnectUser(actor(req))); } catch (err) { return next(err); }
});

sharepointRouter.post("/test", async (_req, res, next) => {
  try { return res.json(await testConnection()); } catch (err) { return next(err); }
});

// Make copies / upload now instead of waiting for the next run.
sharepointRouter.post("/run", async (_req, res, next) => {
  try { await runArchiveCycle(); return res.json({ ok: true }); } catch (err) { return next(err); }
});

sharepointRouter.get("/archive", async (req, res, next) => {
  try {
    const status = String(req.query.status || "all");
    return res.json(await listArchive({
      q: String(req.query.q || "").slice(0, 100),
      status: ["all", "PENDING", "UPLOADED", "FAILED"].includes(status) ? status : "all",
      page: Math.max(Number(req.query.page) || 1, 1),
      pageSize: Math.min(Math.max(Number(req.query.pageSize) || 10, 5), 100)
    }));
  } catch (err) { return next(err); }
});

sharepointRouter.get("/archive/:id/file", async (req, res, next) => {
  try {
    const f = await archiveFile(req.params.id);
    if (!f) throw notFound();
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(f.name)}"`);
    return res.send(f.bytes);
  } catch (err) { return next(err); }
});

sharepointRouter.post("/archive/retry", async (req, res, next) => {
  try {
    const { ids } = z.object({ ids: z.union([z.array(z.string().uuid()).max(200), z.literal("failed")]) }).parse(req.body);
    return res.json({ queued: await retryArchive(ids) });
  } catch (err) { return next(err); }
});
