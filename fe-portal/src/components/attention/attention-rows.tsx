"use client";
import type { ReactNode } from "react";
import { Link } from "@/components/ui/link";
import { ChevronRight } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { formatDateTime } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { rowAge, seeAllText, type AttentionGroup, type AttentionItem, type AttentionUpdate } from "@/lib/attention";

/** What a row can do: follow its link, open the list it stands for, or be dismissed. */
export interface RowActions {
  onFollow: (href: string | null) => void;
  onOpenLines: (item: AttentionItem) => void;
  onDismiss: (item: AttentionItem) => void;
}

const ROW =
  "block min-w-0 flex-1 px-4 py-3 text-left transition-colors hover:bg-paper focus-visible:bg-paper focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent";

/** How long ago, with the exact time on hover. */
function Age({ iso }: { iso: string }) {
  const timezone = useStudioZone();
  return (
    <time dateTime={iso} title={formatDateTime(timezone, iso)}>
      {rowAge(timezone, iso)}
    </time>
  );
}

/** The one fact under a title. A popover row keeps it to one line; a phone has no hover to read the rest by. */
function Detail({ children }: { children: string }) {
  return (
    <span title={children} className="mt-0.5 line-clamp-2 break-words text-xs text-muted lg:line-clamp-1">
      {children}
    </span>
  );
}

export function ToDoGroup({
  group,
  showLocation,
  ...actions
}: { group: AttentionGroup; showLocation: boolean } & RowActions) {
  return (
    <section aria-label={group.label} data-group={group.key} className="border-b border-border last:border-b-0">
      <h3
        className={cn(
          "flex items-center justify-between px-4 pb-1 pt-3 text-xs font-bold uppercase tracking-[0.12em]",
          group.key === "today" ? "text-error" : "text-muted",
        )}
      >
        <span>{group.label}</span>
        <span className="tabular-nums">{group.count}</span>
      </h3>
      <ul>
        {group.items.map((item) => (
          <ToDoRow key={item.id} item={item} showLocation={showLocation} {...actions} />
        ))}
      </ul>
      {group.see_all.map((link) => (
        <Link
          key={link.href}
          href={link.href}
          onClick={() => actions.onFollow(link.href)}
          className="flex min-h-11 pointer-coarse:min-h-tap items-center px-4 text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
        >
          {seeAllText(link, group.see_all.length)}
        </Link>
      ))}
    </section>
  );
}

export function ToDoRow({
  item,
  showLocation,
  onFollow,
  onOpenLines,
  onDismiss,
}: { item: AttentionItem; showLocation: boolean } & RowActions) {
  const location = showLocation ? item.location : null;
  const body = (
    <>
      <span className="block break-words text-sm font-semibold text-ink">{item.title}</span>
      {item.detail && <Detail>{item.detail}</Detail>}
      {(location || item.shows_age) && (
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
          {location && (
            <span className="rounded-full bg-paper px-2 py-0.5 ring-1 ring-inset ring-border">{location.name}</span>
          )}
          {item.shows_age && <Age iso={item.occurred_at} />}
        </span>
      )}
    </>
  );

  let main: ReactNode;
  if (item.lines) {
    main = (
      <button type="button" onClick={() => onOpenLines(item)} className={cn(ROW, "flex items-center gap-2")}>
        <span className="min-w-0 flex-1">{body}</span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
      </button>
    );
  } else if (item.href) {
    main = (
      <Link href={item.href} onClick={() => onFollow(item.href)} className={ROW}>
        {body}
      </Link>
    );
  } else {
    main = <div className="min-w-0 flex-1 px-4 py-3">{body}</div>;
  }

  return (
    <li className="flex items-stretch">
      {main}
      {item.dismiss_label && (
        <button
          type="button"
          onClick={() => onDismiss(item)}
          aria-label={`${item.dismiss_label}: ${item.title}, ${item.detail}`}
          className="min-h-11 shrink-0 px-4 text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
        >
          {item.dismiss_label}
        </button>
      )}
    </li>
  );
}

export function UpdateRow({
  update,
  onOpen,
}: {
  update: AttentionUpdate;
  onOpen: (update: AttentionUpdate) => void;
}) {
  const unread = update.read_at === null;
  const body = (
    <span className="flex items-start gap-2">
      <span
        aria-hidden="true"
        className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", unread ? "bg-accent" : "bg-transparent")}
      />
      <span className="min-w-0">
        <span className={cn("block break-words text-sm text-ink", unread ? "font-semibold" : "font-normal")}>
          {update.title}
          {unread && <span className="sr-only"> (unread)</span>}
        </span>
        {update.detail && <Detail>{update.detail}</Detail>}
        <span className="mt-1 block text-xs text-muted">
          <Age iso={update.created_at} />
        </span>
      </span>
    </span>
  );
  return (
    <li className="flex">
      {update.href ? (
        <Link href={update.href} onClick={() => onOpen(update)} className={ROW}>
          {body}
        </Link>
      ) : (
        <button type="button" onClick={() => onOpen(update)} className={ROW}>
          {body}
        </button>
      )}
    </li>
  );
}
