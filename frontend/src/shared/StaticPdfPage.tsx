// One page of a PDF drawn read-only, for the top-down scrolling viewer in
// Sign a Document: the page being worked on is the viewer's own interactive
// canvas; every other page is one of these. Draws only once it scrolls near
// view, and reports clicks (as % of the page) so that page can become active.
import { useEffect, useRef, useState } from "react";
import { renderPdfPage, type RenderTaskRef } from "./pdfRender";

export default function StaticPdfPage({ pdf, page, width, onPick, cursor }: {
  pdf: any; page: number; width: number; cursor: string;
  onPick: (page: number, xPct: number, yPct: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const taskRef: RenderTaskRef = useRef(null);
  const [aspect, setAspect] = useState(792 / 612);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) setVisible(true); }, { rootMargin: "600px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!pdf || !width) return;
      const p = await pdf.getPage(page);
      const unscaled = p.getViewport({ scale: 1 });
      if (cancelled) return;
      setAspect(unscaled.height / unscaled.width);
      if (!visible || !canvasRef.current) return;
      await renderPdfPage(p, canvasRef.current, p.getViewport({ scale: width / unscaled.width }), taskRef).catch(() => undefined);
    })();
    return () => { cancelled = true; };
  }, [pdf, page, width, visible]);

  return (
    <div ref={boxRef} data-page={page} style={{ position: "relative", width, minHeight: width * aspect, background: "#fff", boxShadow: "0 1px 4px rgba(0,0,0,.35)" }}>
      <canvas
        ref={canvasRef}
        style={{ display: "block", cursor }}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          if (!r.width || !r.height) return;
          onPick(page, Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1), Math.min(Math.max((e.clientY - r.top) / r.height, 0), 1));
        }}
      />
    </div>
  );
}
