// Fill with AI (Sign a Document: Add Text to PDF, and Request Signature).
import * as pdfjsLib from "pdfjs-dist";

// Fill with AI: the PDF's printed words and fillable boxes, with where they
// sit, read in the browser (the PDF itself isn't sent). Units are PDF points
// at scale 1, top-left origin; `baseline` is the text's baseline.
export type LayoutItem = { id: string; page: number; text: string; left: number; baseline: number; width: number; height: number; pageW: number; pageH: number; field?: boolean };
const AI_FILL_MAX_PAGES = 10;
const AI_FILL_MAX_ITEMS = 1200;

export async function readLayout(pdf: any): Promise<LayoutItem[]> {
  const out: LayoutItem[] = [];
  for (let p = 1; p <= Math.min(pdf.numPages, AI_FILL_MAX_PAGES); p++) {
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    content.items.forEach((it: any, i: number) => {
      const text = String(it.str || "");
      if (!text.trim()) return;
      const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
      const height = Math.hypot(tx[2], tx[3]) || it.height || 10;
      out.push({ id: `${p}.${i}`, page: p, text, left: tx[4], baseline: tx[5], width: it.width || text.length * height * 0.5, height, pageW: vp.width, pageH: vp.height });
    });
    // Fillable text boxes (AcroForm), if the PDF has them.
    const annots = await page.getAnnotations().catch(() => []);
    annots.forEach((a: any, i: number) => {
      if (a.subtype !== "Widget" || a.fieldType !== "Tx" || !Array.isArray(a.rect)) return;
      const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
      const top = Math.min(y1, y2), bottom = Math.max(y1, y2);
      out.push({ id: `f${p}.${i}`, page: p, text: a.alternativeText || a.fieldName || "box", left: Math.min(x1, x2), baseline: bottom, width: Math.abs(x2 - x1), height: bottom - top, pageW: vp.width, pageH: vp.height, field: true });
    });
  }
  return out.sort((a, b) => a.page - b.page || a.baseline - b.baseline || a.left - b.left).slice(0, AI_FILL_MAX_ITEMS);
}

export type AiPlacement = { pageNumber: number; xPct: number; yPct: number; text: string; fontSize: number };

// Where a value goes, from the label (or blank line / box) the AI picked.
export function placeFill(item: LayoutItem, value: string, where?: string): AiPlacement {
  const clamp = (n: number) => Math.min(Math.max(n, 0), 1);
  let x: number, baseline: number;
  // At least 10 pt - readable on a printed form; resize in the list if needed.
  let size = Math.min(Math.max(Math.round(item.height), 10), 14);
  if (item.field) {
    size = Math.min(Math.max(Math.round(item.height * 0.6), 9), 12);
    x = item.left + 3;
    baseline = item.baseline - item.height * 0.28;
  } else {
    const run = item.text.search(/_{3,}|\.{4,}/);
    if ((where === "blank" || where === "after") && run >= 0) {
      x = item.left + item.width * (run / item.text.length) + 2;
      baseline = item.baseline - 1;
    } else if (where === "below") {
      x = item.left;
      baseline = item.baseline + item.height * 1.5;
    } else {
      x = item.left + item.width + 4;
      baseline = item.baseline;
    }
  }
  // The printed text's top sits one font size above its baseline (textAnnotate.ts).
  return { pageNumber: item.page, xPct: clamp(x / item.pageW), yPct: clamp((baseline - size) / item.pageH), text: value, fontSize: size };
}


// The whole round trip: read the PDF once (cached in `cache`), ask the AI,
// return where each value goes plus the AI's note.
// model: try this one first (Fill with AI's Model list); signal: stop waiting.
export async function aiFillPlacements(
  pdf: any, prompt: string, cache: { current: LayoutItem[] | null },
  model?: { service: string; model: string } | null, signal?: AbortSignal
): Promise<{ placements: AiPlacement[]; note: string; model: string; service: string; ms: number }> {
  if (!cache.current) cache.current = await readLayout(pdf);
  const layout = cache.current;
  if (!layout.length) throw new Error("This PDF has no readable text (it may be a scan), so the AI can't tell where things go - add the text yourself.");
  const { api } = await import("../api");
  const r = await api.pdfAiFill({
    prompt: prompt.trim(),
    items: layout.map((i) => ({ id: i.id, page: i.page, text: i.text.slice(0, 120), x: Math.round((i.left / i.pageW) * 1000) / 10, y: Math.round(((i.baseline - i.height) / i.pageH) * 1000) / 10, ...(i.field ? { field: true } : {}) })),
    ...(model ? { model } : {})
  }, signal);
  const byId = new Map(layout.map((i) => [i.id, i]));
  const placements = r.fills.flatMap((f) => {
    const item = byId.get(f.id);
    return item ? [placeFill(item, f.value, f.where)] : [];
  });
  return { placements, note: r.note || "", model: r.model, service: r.service, ms: r.ms };
}
