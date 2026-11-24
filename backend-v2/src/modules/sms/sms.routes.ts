import { Router } from "express";
import { z } from "zod";
import { type AuthedRequest, requireAuth, requireRole } from "../../lib/auth.js";
import { badRequest } from "../../lib/errors.js";
import { DEFAULT_PROMPT_CONFIG, PROMPT_EVENTS, getPromptConfig, getSmsSettings, savePromptConfig, normalizeMsisdn, promptReport, recordPromptEvent, saveSmsSettings, sendSms, smsStats } from "../../lib/sms.js";

// Admin: SMS gateway settings, a test SMS, how many people can get SMS, and
// the phone-number prompt report. Everyone: the prompt reports what they did.
export const smsRouter = Router();
smsRouter.use(requireAuth);
const admin = requireRole(["ADMIN"]);

smsRouter.post("/prompt-event", async (req: AuthedRequest, res, next) => {
  try {
    const parsed = z.object({ event: z.enum(PROMPT_EVENTS) }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid event");
    await recordPromptEvent(req.user!.userId, parsed.data.event);
    return res.json({ ok: true });
  } catch (err) { return next(err); }
});

// The phone-number pop-up's switch and wording - everyone reads it (the
// pop-up needs it), only admins change it.
smsRouter.get("/prompt-config", async (_req, res, next) => {
  try {
    const c = await getPromptConfig();
    return res.json({ enabled: c.enabled, title: c.title, message: c.message, updated_at: c.updated_at ?? null, updated_by: c.updated_by ?? null, defaults: DEFAULT_PROMPT_CONFIG });
  } catch (err) { return next(err); }
});
smsRouter.put("/prompt-config", admin, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = z.object({
      enabled: z.boolean(),
      title: z.string().trim().min(1, "Write a title").max(80),
      message: z.string().trim().min(1, "Write the message").max(600)
    }).safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message || "Invalid prompt settings");
    const by = req.user!.fullName || req.user!.userId;
    const c = await savePromptConfig(parsed.data, by);
    return res.json({ enabled: c.enabled, title: c.title, message: c.message, updated_at: c.updated_at, updated_by: c.updated_by, defaults: DEFAULT_PROMPT_CONFIG });
  } catch (err) { return next(err); }
});

smsRouter.get("/prompt-report", admin, async (_req, res, next) => {
  try { return res.json(await promptReport()); } catch (err) { return next(err); }
});

const view = (s: Awaited<ReturnType<typeof getSmsSettings>>) => ({
  enabled: s.enabled, notify: s.notify, url: s.url, sender: s.sender, username: s.username, has_password: Boolean(s.password)
});

smsRouter.get("/settings", admin, async (_req, res, next) => {
  try { return res.json({ ...view(await getSmsSettings(true)), stats: await smsStats() }); } catch (err) { return next(err); }
});

const SettingsSchema = z.object({
  enabled: z.boolean().optional(),
  notify: z.boolean().optional(),
  url: z.string().trim().url().max(500).optional(),
  sender: z.string().trim().min(1).max(11).optional(),
  username: z.string().trim().max(100).optional(),
  password: z.string().max(200).optional()
});
smsRouter.put("/settings", admin, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = SettingsSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message || "Invalid SMS settings");
    const p = { ...parsed.data };
    if (p.password === "") delete p.password; // blank = keep the saved one
    return res.json(view(await saveSmsSettings(p, req.user!.userId)));
  } catch (err) { return next(err); }
});

smsRouter.post("/test", admin, async (req: AuthedRequest, res, next) => {
  try {
    const parsed = z.object({ msisdn: z.string().trim().min(8).max(20), msg: z.string().trim().max(160).optional() }).safeParse(req.body);
    if (!parsed.success) throw badRequest("Give a phone number to send the test to");
    if (!normalizeMsisdn(parsed.data.msisdn)) throw badRequest("That isn't a Lesotho mobile number (8 digits, or 266 and 8 digits)");
    const r = await sendSms(parsed.data.msisdn, parsed.data.msg || "FlowDesk test SMS. Notifications will reach you here.", { kind: "TEST", userId: req.user!.userId });
    return res.json(r);
  } catch (err) { return next(err); }
});
