import { Router } from "express";
import fs from "fs";
import path from "path";
import multer from "multer";
import { z } from "zod";
import { type AuthedRequest, requireAuth, requireFeatureAccess } from "../../lib/auth.js";
import { AI_COWRITER_FEATURE, AI_COWRITER_ROLES, aiComplete } from "../../lib/aiCowriter.js";
import { query } from "../../lib/db.js";
import { badRequest } from "../../lib/errors.js";
import { sanitizeUploadFilename, fileExtensionFilter } from "../../lib/uploads.js";
import { stampTextAnnotations } from "../../lib/pdf/textAnnotate.js";

// Deliberately its own tiny module, not folded into signatures/ - this is a
// stateless "add text, get the PDF back" utility with no audit trail, no
// verification code, nothing kept beyond the request. Nothing is persisted
// to the database at all.

const uploadDir = path.join(process.env.UPLOAD_DIR || "uploads", "pdf-edit");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${sanitizeUploadFilename(file.originalname)}`)
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: fileExtensionFilter(["pdf"])
});

export const pdfEditRouter = Router();
pdfEditRouter.use(requireAuth);

const AnnotationSchema = z.object({
  pageNumber: z.coerce.number().int().min(1),
  xPct: z.coerce.number().min(0).max(1),
  yPct: z.coerce.number().min(0).max(1),
  text: z.string().trim().min(1).max(500),
  fontSize: z.coerce.number().min(6).max(72).default(14),
  color: z.string().regex(/^#[0-9a-fA-F]{3,6}$/).default("#111827")
});

pdfEditRouter.post("/annotate", upload.single("file"), async (req: AuthedRequest, res, next) => {
  const tempPath = req.file?.path;
  try {
    if (!req.file) throw badRequest("A PDF file is required");

    let raw: unknown;
    try { raw = JSON.parse(String(req.body.annotations || "[]")); } catch { throw badRequest("Invalid annotations"); }
    const parsed = z.array(AnnotationSchema).min(1, "Add at least one piece of text").max(200).safeParse(raw);
    if (!parsed.success) throw badRequest("Invalid annotations", parsed.error.flatten());

    const originalBuffer = fs.readFileSync(req.file.path);
    const buffer = await stampTextAnnotations(originalBuffer, parsed.data);

    const downloadName = `${req.file.originalname.replace(/\.pdf$/i, "").replace(/[^a-zA-Z0-9 _-]/g, "").trim() || "document"}-edited.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(downloadName)}"`);
    return res.send(buffer);
  } catch (err) {
    return next(err);
  } finally {
    if (tempPath) { try { fs.unlinkSync(tempPath); } catch { /* best effort */ } }
  }
});

// ── Fill with AI (Sign a Document > Add text) ────────────────────────────────
// The browser reads the PDF's printed words and form boxes (with positions)
// and sends them with the person's instruction - the PDF itself never leaves
// the browser here. The AI only decides which label / blank line each value
// belongs to; the browser places the text from the PDF's own coordinates and
// the person checks it before downloading. Values come only from the
// instruction (and the person's own profile / today's date when asked).
const AiFillSchema = z.object({
  prompt: z.string().trim().min(2).max(4000),
  items: z.array(z.object({
    id: z.string().max(20),
    page: z.number().int().min(1).max(200),
    text: z.string().max(200),
    x: z.number().min(0).max(100),
    y: z.number().min(0).max(100),
    field: z.boolean().optional()
  })).min(1).max(1500)
});
const AiFillAnswer = z.object({
  fills: z.array(z.object({ id: z.string(), value: z.string().max(500), where: z.enum(["after", "blank", "below", "inside"]).optional() })).max(200),
  note: z.string().max(400).optional()
});

pdfEditRouter.post("/ai-fill", requireFeatureAccess(AI_COWRITER_FEATURE, AI_COWRITER_ROLES), async (req: AuthedRequest, res, next) => {
  try {
    const parsed = AiFillSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid request", parsed.error.flatten());
    const me = (await query<{ full_name: string | null; title: string | null; department: string | null; employee_no: string | null; email: string | null; phone: string | null }>(
      `SELECT full_name, title, department, employee_no, email, phone FROM users WHERE id = $1`, [req.user!.userId]
    ))[0];
    const today = new Date().toLocaleDateString("en-GB", { timeZone: "Africa/Maseru", day: "2-digit", month: "long", year: "numeric" });
    const layout = parsed.data.items
      .map((i) => `${i.id} | p${i.page} | x${Math.round(i.x)} y${Math.round(i.y)} | ${i.field ? "[fillable box] " : ""}${i.text.replace(/\s+/g, " ").slice(0, 80)}`)
      .join("\n");
    const system = [
      "You fill in PDF forms for staff of Econet Telecom Lesotho. You get the form's printed text items (id | page | position as % of the page from the top-left | text) and the person's instruction.",
      "Decide which value goes on which label or blank line. Answer with JSON only, no other text:",
      '{"fills":[{"id":"<item id>","value":"<text to write>","where":"after|blank|below|inside"}],"note":"<one short sentence about anything you could not place, or empty>"}',
      "where: \"after\" = right after a label such as \"Name:\"; \"blank\" = on the blank line (underscores or dots) inside or after the item; \"below\" = under a heading or box title; \"inside\" = into a [fillable box].",
      "Rules: use only values from the instruction, or from the signed-in person's details below when the instruction asks for their own details, or today's date when asked. Never invent values (ID numbers, amounts, addresses, signatures). Write the actual value, never a placeholder such as \"my name\" or \"today\" - e.g. the person\'s real name from their details below. Pick the item id of the label (or its blank line / fillable box) on the right page. One fill per field. Write dates as dd Month yyyy unless the instruction says otherwise."
    ].join("\n");
    const user = [
      `Signed-in person: ${me?.full_name || "-"}; title ${me?.title || "-"}; division ${me?.department || "-"}; employee no ${me?.employee_no || "-"}; email ${me?.email || "-"}; phone ${me?.phone || "-"}. Today is ${today}.`,
      "",
      "Instruction:",
      parsed.data.prompt,
      "",
      "Form text items:",
      layout
    ].join("\n");
    const answer = await aiComplete(req.user!.userId, system, user, 3000, 45_000);
    const raw = answer.text.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    let json: unknown = null;
    try { json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { /* handled below */ }
    const out = AiFillAnswer.safeParse(json);
    if (!out.success) throw badRequest("The AI's answer couldn't be read - try again, or say more simply what goes where.");
    const known = new Set(parsed.data.items.map((i) => i.id));
    // Weaker models sometimes copy "my name" / "today" literally - put in the real value.
    const own: Record<string, string | null | undefined> = {
      "my name": me?.full_name, "my full name": me?.full_name, "my employee number": me?.employee_no, "my employee no": me?.employee_no,
      "my department": me?.department, "my division": me?.department, "my title": me?.title, "my email": me?.email, "my phone": me?.phone,
      "today": today, "today's date": today, "todays date": today
    };
    const fills = out.data.fills
      .map((f) => {
        const key = f.value.trim().toLowerCase().replace(/[.\s]+$/, "");
        return key in own && own[key] ? { ...f, value: String(own[key]) } : f;
      })
      .filter((f) => known.has(f.id) && f.value.trim() && !(f.value.trim().toLowerCase() in own));
    return res.json({ fills, note: out.data.note || "", model: answer.model });
  } catch (err) {
    return next(err);
  }
});
