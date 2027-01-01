"use client";
// One line of text in a table cell, cut with an ellipsis where the column is
// too narrow for it. The whole of it stays in the document, which is what a
// screen reader reads, and shows under the cell on hover, on focus and on a tap.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export function CutText({
  text,
  wrap,
  className,
}: {
  text: string;
  /**
   * The control the text is in, when it is one: a link, or a button. It takes
   * the focus. Plain text takes it itself, and only while it is cut short.
   */
  wrap?: (line: ReactNode) => ReactNode;
  /** On the line: its colour and weight, and where it may wrap instead. */
  className?: string;
}) {
  const line = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  const [asked, setAsked] = useState(false);

  useEffect(() => {
    const el = line.current;
    if (!el) return;
    const measure = () => setCut(el.scrollWidth > el.clientWidth);
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, [text]);

  const inner = (
    <span
      ref={line}
      tabIndex={cut && !wrap ? 0 : undefined}
      className={cn(
        "block truncate rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        className,
      )}
    >
      {text}
    </span>
  );
  return (
    <span
      className="relative block min-w-0"
      onMouseEnter={() => setAsked(true)}
      onMouseLeave={() => setAsked(false)}
      onFocus={() => setAsked(true)}
      onBlur={() => setAsked(false)}
      onKeyDown={(e) => e.key === "Escape" && setAsked(false)}
    >
      {wrap ? wrap(inner) : inner}
      {cut && asked && (
        // Hidden from a screen reader, which has just read the same words.
        <span
          aria-hidden
          data-testid="cut-text-full"
          className="absolute left-0 top-full z-20 w-max max-w-[280px] whitespace-normal break-words rounded-md border border-border bg-card px-2.5 py-1.5 text-sm font-normal text-ink shadow-modal"
        >
          {text}
        </span>
      )}
    </span>
  );
}
