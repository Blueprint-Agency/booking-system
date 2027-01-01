"use client";
import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Avatar, Button } from "@/components/ui";
import { matchRange, memberRow, phoneMatchRange, type ClassMemberMatch, type MatchRange } from "@/lib/member-search";

/**
 * One member Add member's search found: who they are, why they matched, and
 * what would pay for the class or why nothing can. Add is offered only where a
 * booking could be paid for.
 */
export function MatchRow({
  member: m,
  term,
  busy,
  locked,
  onAdd,
  children,
}: {
  member: ClassMemberMatch;
  term: string;
  busy: boolean;
  locked: boolean;
  /** Null while staff choose which package pays. */
  onAdd: (() => void) | null;
  /** That choice. */
  children: ReactNode;
}) {
  const { action, line, matchedBy } = memberRow(m, useStudioZone());
  return (
    <li className="relative px-2 py-2 max-sm:has-[button:active]:bg-paper" data-testid="member-match">
      <div className="flex min-h-[44px] items-center gap-3">
        <span aria-hidden className="flex shrink-0">
          <Avatar name={m.name} src={m.photo_url} size={38} />
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <div className="break-words text-[15px] font-semibold leading-snug text-ink">
            <Highlight text={m.name} range={matchRange(m.name, term)} />
          </div>
          {(m.phone || matchedBy) && (
            <div className="flex flex-wrap gap-x-1.5 tabular-nums text-muted">
              {m.phone && (
                <span className="whitespace-nowrap">
                  <Highlight text={m.phone} range={phoneMatchRange(m.phone, term)} />
                </span>
              )}
              {m.phone && matchedBy && (
                <span aria-hidden className="max-sm:hidden">
                  ·
                </span>
              )}
              {matchedBy && <span className="max-sm:basis-full">{matchedBy}</span>}
            </div>
          )}
          {line && (
            <div className="break-words text-muted">
              {/* What needs action is set apart by weight and a filled shape as well as colour. */}
              {line.warn ? (
                <span className="inline-block rounded-sm bg-warning/20 px-1.5 font-semibold text-warning-ink">{line.text}</span>
              ) : (
                line.text
              )}
            </div>
          )}
        </div>
        {action.kind === "on_class" && <span className="shrink-0 px-2 text-sm font-semibold text-muted">{action.label}</span>}
        {action.kind === "add" && onAdd && (
          <Button
            type="button"
            variant="outline"
            // On a phone the button's tap area is the whole row.
            className="h-[44px] min-w-[64px] font-semibold max-sm:after:absolute max-sm:after:inset-0 lg:h-9"
            disabled={locked}
            onClick={onAdd}
            aria-label={`Add ${m.name}`}
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}
          </Button>
        )}
      </div>
      {children}
    </li>
  );
}

/** The letters that matched, by weight and an underline as well as a tint. */
function Highlight({ text, range }: { text: string; range: MatchRange | null }) {
  if (!range) return text;
  return (
    <>
      {text.slice(0, range[0])}
      <mark className="bg-accent/10 font-extrabold text-ink underline decoration-accent decoration-2 underline-offset-2">
        {text.slice(...range)}
      </mark>
      {text.slice(range[1])}
    </>
  );
}
