// "Where do I sign?" (2026-11-24). When it's someone's turn on a routing
// document, FlowDesk suggests the box their signature belongs in, so they
// don't have to find it (a CTIO once signed on page 3 instead of the "Approved
// by: CTIO" box on page 4).
//
// The AI only READS: from the page's words (with positions, extracted in the
// browser) and what FlowDesk knows about the signer (name, job title,
// division, role, their step on the route, who else is on it and who has
// already signed where), it names the words that mark this person's place -
// their row/label and the "Signature" column or line. The box itself is then
// measured from those words' positions here, never guessed as coordinates by
// the model. The signer still sees it and presses Sign (or moves it).
import { z } from "zod";
import { query } from "../../lib/db.js";
import { aiComplete } from "../../lib/aiCowriter.js";
import { logger, serializeError } from "../../lib/logger.js";

export const SuggestPlacementSchema = z.object({
  items: z.array(z.object({
    id: z.string().max(20),
    page: z.number().int().min(1).max(500),
    text: z.string().max(200),
    x: z.number().min(0).max(100), // % of page width, left edge
    y: z.number().min(0).max(100), // % of page height, top edge
    w: z.number().min(0).max(100),
    h: z.number().min(0).max(100)
  })).min(1).max(1500),
  // width / height of each page (points), so a mark keeps its 2.6:1 shape.
  pages: z.array(z.object({ page: z.number().int().min(1), aspect: z.number().positive().max(10) })).min(1).max(500)
});
type Item = z.infer<typeof SuggestPlacementSchema>["items"][number];

const AiAnswer = z.object({
  page: z.number().int().min(1),
  label: z.string().min(1),
  column: z.string().nullable().optional(),
  how: z.enum(["table", "after", "below"]),
  confidence: z.number().min(0).max(1).optional(),
  why: z.string().max(300).optional()
});

export type PlacementSuggestion = {
  pageNumber: number; xPct: number; yPct: number; widthPct: number;
  labelText: string; why: string; confidence: number;
};

const MARK_RATIO = 2.6; // stamp width : height (signatureStamp.ts)

export async function suggestPlacement(args: {
  userId: string;
  doc: { id: string; title: string; created_by_id: string; approval_chain: any; current_step_order: number };
  items: Item[];
  pages: { page: number; aspect: number }[];
}): Promise<PlacementSuggestion | null> {
  const { doc, items } = args;
  const chain: Array<{ approver_id: string; approver_name: string | null; status: string }> = Array.isArray(doc.approval_chain) ? doc.approval_chain : [];
  const ids = [...new Set([args.userId, doc.created_by_id, ...chain.map((s) => s.approver_id)])];
  const people = new Map((await query<{ id: string; full_name: string | null; title: string | null; department: string | null; role: string }>(
    `SELECT id, full_name, title, department, role::text AS role FROM users WHERE id = ANY($1::uuid[])`, [ids]
  )).map((u) => [u.id, u]));
  const me = people.get(args.userId);
  if (!me) return null;
  const describe = (id: string) => {
    const u = people.get(id);
    return u ? `${u.full_name || "?"} (job title: ${u.title || "-"}; division: ${u.department || "-"}; system role: ${u.role})` : "unknown";
  };
  const creator = people.get(doc.created_by_id);
  const isCreatorsManager = (await query(
    `SELECT 1 FROM reporting_lines WHERE employee_id = $1 AND manager_id = $2 AND is_active = true
        AND (effective_to IS NULL OR effective_to >= current_date) LIMIT 1`, [doc.created_by_id, args.userId]
  ).catch(() => [])).length > 0;
  const myStep = chain.findIndex((s) => s.approver_id === args.userId && s.status === "PENDING");
  const placed = await query<{ full_name: string | null; page_number: number; x_pct: number; y_pct: number }>(
    `SELECT u.full_name, p.page_number, p.x_pct, p.y_pct FROM document_signature_placements p JOIN users u ON u.id = p.signer_id
      WHERE p.document_id = $1 AND p.page_number IS NOT NULL ORDER BY p.signed_at`, [doc.id]
  );

  const layout = items
    .map((i) => `${i.id} | p${i.page} | x${Math.round(i.x)} y${Math.round(i.y)} | ${i.text.replace(/\s+/g, " ").slice(0, 80)}`)
    .join("\n");
  const system = [
    "You help staff of Econet Telecom Lesotho sign documents in FlowDesk. You get a document's printed text items (id | page | position as % of the page from the top-left | text) and the person who is about to sign.",
    "Find the place on the document where THIS person's signature belongs. Typical layouts: an approvals table (rows like 'Prepared by / Checked by / Approved by', or a designation such as 'HOD' or 'CTIO', a Name column and a 'Signature' column); or form lines such as 'Supervisor signature: ____' or 'Signature' with a blank space under it.",
    "First look for the person's own name anywhere in the document: if it appears next to a role (e.g. 'Manager / Supervisor: Tumelo Lilele' in the requester details), sign in the block for THAT role (e.g. 'Requester Manager' / 'Supervisor approval'), not in a block for a different job (e.g. 'IT Manager' is someone in IT). Then match the person by their name (also initials + surname like 'M. Tlelima'), else by their job title or role (e.g. 'Chief Technology & Information Officer' = 'CTIO'; 'Head of Department' = 'HOD'; the system role EXCO / HOD / MANAGER / EMPLOYEE), else by their position on the signing route (the document's creator usually 'Prepared by'/'Requested by', then the route's people in order: 'Checked by', 'Recommended by', 'Approved by'). Never choose a place where someone else on the route has already signed or that names someone else.",
    "Answer with JSON only:",
    '{"page":<page number>,"label":"<item id of the text that marks this person\'s row or line (their name, designation or label)>","column":"<item id of the Signature column header for a table, or of the \'Signature\' label on a form line, or empty>","how":"table|after|below","confidence":<0..1>,"why":"<one short sentence>"}',
    "how: \"table\" = sign in the Signature column of the label's row; \"after\" = sign right after the column/label item on the same line (e.g. 'Signature: ____'); \"below\" = sign in the empty space under the column/label item.",
    "If you can't find a place for this person, answer {\"page\":1,\"label\":\"none\",\"how\":\"after\",\"confidence\":0,\"why\":\"...\"}."
  ].join("\n");
  const user = [
    `Document: "${doc.title}". Pages: ${args.pages.length}.`,
    `About to sign: ${describe(args.userId)}${myStep >= 0 ? `, step ${myStep + 1} of ${chain.length} on the route` : ""}.`,
    `Created/prepared by: ${creator ? describe(doc.created_by_id) : "-"}.`,
    isCreatorsManager ? `The person about to sign is the creator's line manager (supervisor).` : `The person about to sign is not recorded as the creator's line manager.`,
    chain.length ? `Signing route in order: ${chain.map((s, i) => `${i + 1}. ${describe(s.approver_id)} [${s.status}]`).join("; ")}.` : "No fixed route.",
    placed.length ? `Already signed on this document: ${placed.map((p) => `${p.full_name} on page ${p.page_number} at x${Math.round(p.x_pct * 100)} y${Math.round(p.y_pct * 100)}`).join("; ")}.` : "Nobody has signed yet.",
    "",
    "Text items:",
    layout
  ].join("\n");

  let answer: z.infer<typeof AiAnswer> | null = null;
  try {
    const res = await aiComplete(args.userId, system, user, 1200, 30_000, { totalMs: 45_000, localLast: true, quickReasoning: true });
    const raw = res.text.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const parsed = AiAnswer.safeParse(JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)));
    if (parsed.success) answer = parsed.data;
    logger.info("signature_placement_ai", { document_id: doc.id, model: res.model, ok: parsed.success, label: parsed.success ? parsed.data.label : null, confidence: parsed.success ? parsed.data.confidence : null });
  } catch (error) {
    logger.warn("signature_placement_ai_failed", { document_id: doc.id, error: serializeError(error) });
  }
  if (!answer || answer.label === "none" || (answer.confidence ?? 1) < 0.35) return null;
  const byId = new Map(items.map((i) => [i.id, i]));
  const label = byId.get(answer.label);
  const column = answer.column ? byId.get(answer.column) : undefined;
  if (!label) return null;
  const page = label.page;
  const aspect = args.pages.find((p) => p.page === page)?.aspect ?? 612 / 792;
  const box = measureBox(items.filter((i) => i.page === page), label, column && column.page === page ? column : undefined, answer.how, aspect);
  if (!box) return null;
  return {
    pageNumber: page, ...box,
    labelText: `${label.text.length > 60 ? `${label.text.slice(0, 58).trim()}…` : label.text}${column && column.id !== label.id ? ` → ${column.text.trim()}` : ""}`.slice(0, 120),
    why: answer.why || "", confidence: answer.confidence ?? 0.6
  };
}

// The signature box from the chosen words' positions (all in % of the page).
export function measureBox(pageItems: Item[], label: Item, column: Item | undefined, how: "table" | "after" | "below", aspect: number) {
  const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
  const heightPctFor = (wPct: number) => (wPct * aspect) / MARK_RATIO; // mark height as % of page height
  // A "Signature" item level with or below the label is a form line
  // ("Signature: ____"), not a table header - whatever the AI called it.
  if (how === "table" && column && column.y + column.h * 0.5 > label.y) how = "after";
  if (how === "table" && column) {
    // Column: from the header's left edge to the next header to its right.
    const sameRow = pageItems.filter((i) => Math.abs(i.y - column.y) < 1.2 && i.x > column.x + column.w);
    const left = column.x - 1;
    // Last column: the table ends at the page's text margin.
    const margin = Math.max(...pageItems.map((i) => i.x + i.w));
    const right = sameRow.length ? Math.min(...sameRow.map((i) => i.x)) - 1 : Math.min(Math.max(margin, column.x + column.w + 8), 97);
    // Row: ends where the next row's entry starts in the label's own column
    // (a wrapped first-column cell like "Checked by: HOD, Digital /
    // Transformation" doesn't end it); the last row gets about two lines.
    // A new row has entries in more than one column on its line; a line
    // with only the wrapped rest of a cell does not start one.
    const startsRow = (i: Item) => pageItems.some((o) => o.id !== i.id && Math.abs(o.y - i.y) < 0.6 && Math.abs(o.x - i.x) > 8);
    const nextInColumn = pageItems
      .filter((i) => i.id !== label.id && i.y > label.y + label.h * 0.9 && Math.abs(i.x - label.x) < 3 && startsRow(i))
      .sort((a, b) => a.y - b.y)[0];
    const rowBottom = Math.min(nextInColumn ? nextInColumn.y - 0.4 : label.y + label.h * 1.7, label.y + label.h * 4.5);
    const above = pageItems.filter((i) => i.y + i.h < label.y + 0.2 && i.id !== label.id);
    const rowTop = Math.max(column.y + column.h + 0.4, above.length ? Math.max(...above.map((i) => i.y + i.h)) + 0.2 : label.y - 1);
    const rowH = Math.max(rowBottom - rowTop, label.h * 1.6);
    let wPct = Math.min((right - left) * 0.85, 14) / 100;
    const maxW = ((rowH * 0.98) / 100) * MARK_RATIO / aspect;
    wPct = clamp(Math.min(wPct, maxW), 0.05, 0.3);
    const hPct = heightPctFor(wPct) * 100;
    const x = left + ((right - left) - wPct * 100) / 2;
    const y = clamp(rowTop + (rowH - hPct) / 2, rowTop - 0.5, 100 - hPct);
    return { xPct: clamp(x / 100, 0, 1 - wPct), yPct: clamp(y / 100, 0, 1), widthPct: wPct };
  }
  const anchor = column ?? label;
  const wPct = 0.16;
  const hPct = heightPctFor(wPct) * 100;
  if (how === "below") {
    return { xPct: clamp(anchor.x / 100, 0, 1 - wPct), yPct: clamp((anchor.y + anchor.h + 0.5) / 100, 0, 1 - hPct / 100), widthPct: wPct };
  }
  // after: start of a blank line (____ / ....) inside the item, else right after it; sits on the line.
  const run = anchor.text.search(/_{3,}|\.{4,}/);
  const x = run >= 0 ? anchor.x + anchor.w * (run / Math.max(anchor.text.length, 1)) : anchor.x + anchor.w + 1;
  const y = anchor.y + anchor.h - hPct * 0.85;
  return { xPct: clamp(x / 100, 0, 1 - wPct), yPct: clamp(y / 100, 0, 1 - hPct / 100), widthPct: wPct };
}
