"use client";

/**
 * A Receipt as the backend draws it: the `html` on a Receipt, the one design
 * the PDF, the email and the studio portal's Receipt page share. Nothing here
 * lays a Receipt out, so this page cannot drift from the others.
 *
 * It is a sheet of A4 at every width: where the page is narrower than the
 * sheet, the whole sheet is scaled down to fit, as a PDF preview is. Printing
 * the page prints the sheet alone, on one A4 page.
 *
 * Shown in a frame that runs no script (`sandbox` without `allow-scripts`),
 * sized to what it holds. `allow-same-origin` only lets this page measure it.
 */
import { useCallback, useEffect, useRef } from "react";

/** A4's height over its width. */
const A4 = 297 / 210;

/**
 * On screen, the window always keeps its scroll bar. Where one takes up room,
 * it would otherwise narrow the page, so shrink the sheet, so no longer be
 * needed and go, over and over. On `body`, not `html`, so that a dialog can
 * still stop the page scrolling behind it.
 *
 * Printed, everything but the frame and what it sits in is left out, and what
 * it sits in takes no space of its own. A hair under the page's height, so that
 * rounding never adds a blank second page.
 */
const STYLES = `
@media screen { body { overflow-y: scroll; } }
@page { size: A4; margin: 0; }
@media print {
  html, body, body :has([data-receipt-frame]) { display: block !important; position: static !important; width: auto !important; max-width: none !important; height: auto !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; border: 0 !important; overflow: visible !important; background: none !important; }
  body :not([data-receipt-frame], :has([data-receipt-frame])) { display: none !important; }
  body [data-receipt-box][data-receipt-box] { width: 210mm !important; height: 296mm !important; overflow: hidden !important; }
  [data-receipt-frame] { transform: scale(var(--print-scale, 1)) !important; transform-origin: top !important; }
}`;

export function ReceiptDocument({ html, title }: { html: string; title: string }) {
  const ruler = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);

  const fit = useCallback(() => {
    const body = frame.current?.contentDocument?.body;
    if (!body || !ruler.current || !box.current || !frame.current) return;
    const room = ruler.current.getBoundingClientRect().width;
    // None while it is printed: the sheet keeps the size it had.
    if (!room) return;
    // Marked before it is measured: only then is the html the whole sheet, on
    // screen and printed from here.
    body.dataset.framed = "";
    // The sheet says how wide it is. Html that says nothing takes the room there is.
    const sheet = parseFloat(getComputedStyle(body).minWidth) || 0;
    const width = Math.max(room, sheet);
    const scale = room / width;
    const style = frame.current.style;
    style.width = `${width}px`;
    style.transform = scale < 1 ? `scale(${scale})` : "";
    // The body, not the document element: the document is never shorter than
    // the frame, so measuring it would let the frame grow but never shrink.
    const height = body.scrollHeight;
    style.height = `${height}px`;
    // Whole pixels, or the sheet's bottom edge is cut off.
    box.current.style.height = `${Math.ceil(height * scale)}px`;
    // A Receipt longer than a page is printed smaller, whole.
    style.setProperty("--print-scale", `${Math.min(1, ((sheet || width) * A4) / height)}`);
  }, []);

  // A turned phone or an opened menu changes the room there is. The ruler is
  // watched, not the box: `fit` sets the box's height, which would call it again.
  useEffect(() => {
    if (!ruler.current) return;
    const resized = new ResizeObserver(fit);
    resized.observe(ruler.current);
    return () => resized.disconnect();
  }, [fit]);

  return (
    <div>
      <style>{STYLES}</style>
      <div ref={ruler} />
      <div ref={box} data-receipt-box className="overflow-hidden">
        <iframe
          ref={frame}
          data-receipt-frame
          title={title}
          srcDoc={html}
          sandbox="allow-same-origin"
          onLoad={fit}
          className="block h-[720px] w-full max-w-none origin-top-left border-0 bg-transparent"
        />
      </div>
    </div>
  );
}
