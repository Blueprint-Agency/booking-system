"use client";
/**
 * The desktop sidebar frame both staff shells sit in: pinned to the viewport,
 * scrolling on its own, and collapsible to an icon rail.
 *
 * Pinned because the nav is how staff move between pages, and a long page (a
 * month of schedule, a customer's history) would carry it off the top of the
 * screen. It is `sticky` to the viewport with its own scroll area, so the page
 * and the nav never move each other.
 *
 * The rail is a per-browser preference, kept in localStorage — it is about
 * this screen's width, not about the person, so it does not follow them to
 * another device.
 */
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ChevronDown, PanelLeftClose, PanelLeftOpen, type LucideIcon } from "lucide-react";
import { Link } from "@/components/ui/link";
import { useDismiss } from "@/lib/use-dismiss";
import { useStoredSetting } from "@/lib/use-stored-setting";
import { cn } from "@/lib/utils";

type RailTip = { label: string; top: number; left: number } | null;

const SidebarContext = createContext<{
  /** True inside the desktop rail. The mobile drawer never is — it has the room. */
  collapsed: boolean;
  showTip: (label: string, el: HTMLElement) => void;
  hideTip: () => void;
}>({ collapsed: false, showTip: () => {}, hideTip: () => {} });

export function useSidebar() {
  return useContext(SidebarContext);
}

/**
 * Props for anything in the rail that has only an icon to show: the label comes
 * back as a tooltip on hover and on keyboard focus. Spread onto the element.
 */
export function useRailTip(label: string) {
  const { collapsed, showTip, hideTip } = useSidebar();
  if (!collapsed) return {};
  return {
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => showTip(label, e.currentTarget),
    onMouseLeave: hideTip,
    // Only the keyboard's: a dialog closed with the mouse puts focus back here too.
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      if (e.currentTarget.matches(":focus-visible")) showTip(label, e.currentTarget);
    },
    onBlur: hideTip,
  };
}

/** How many things wait behind a row. The rail has no width for a number, so it is a dot there. */
function WaitingCount({ count, active }: { count: number; active: boolean }) {
  const { collapsed } = useSidebar();
  if (count <= 0) return null;
  if (collapsed) {
    return (
      <span
        aria-label={`${count} pending`}
        className="absolute right-2 top-1.5 h-2 w-2 rounded-full bg-warning ring-2 ring-card"
      />
    );
  }
  return (
    <span
      className={cn(
        "inline-flex min-w-[20px] justify-center rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums",
        active ? "bg-accent/15 text-accent" : "bg-warning/20 text-warning-ink"
      )}
    >
      {count}
    </span>
  );
}

/** One nav row. In the rail it is the icon alone, with the label as its tooltip. */
export function SidebarLink({
  href,
  label,
  icon: Icon,
  active,
  badge = 0,
  onNavigate,
}: {
  href: string;
  label: string;
  /** Left out inside a `SidebarGroup`, whose own icon stands for the group. */
  icon?: LucideIcon;
  active: boolean;
  badge?: number;
  onNavigate?: () => void;
}) {
  const { collapsed } = useSidebar();
  const tip = useRailTip(badge ? `${label} · ${badge}` : label);
  return (
    <Link
      href={href}
      onSight
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      {...tip}
      className={cn(
        "group relative flex items-center rounded-lg text-sm transition-all duration-150",
        collapsed ? "h-9 justify-center" : "gap-3 px-3 py-2",
        // The rows of the phone's drawer, and of a tablet's rail.
        "pointer-coarse:min-h-tap",
        active
          ? "bg-accent/10 font-medium text-accent"
          : "text-ink/90 hover:bg-warm/70 hover:text-ink"
      )}
    >
      {active && (
        <span
          aria-hidden="true"
          className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-accent"
        />
      )}
      {Icon && (
        <Icon
          className={cn(
            "h-[18px] w-[18px] shrink-0 transition-colors",
            active ? "text-accent" : "text-muted group-hover:text-ink"
          )}
        />
      )}
      <span className={collapsed ? "sr-only" : "flex-1 truncate"}>{label}</span>
      <WaitingCount count={badge} active={active} />
    </Link>
  );
}

interface SidebarGroupProps {
  label: string;
  icon: LucideIcon;
  /** Whether the page in front is one of its links. */
  active: boolean;
  /** Everything waiting inside, shown while the links that carry it are not. */
  waiting: number;
  open: boolean;
  onToggle: () => void;
  /** The group's `SidebarLink`s. */
  children: ReactNode;
}

/** Links folded under one row. In the rail they open in a panel beside the icon. */
export function SidebarGroup(props: SidebarGroupProps) {
  const { collapsed } = useSidebar();
  return collapsed ? <RailGroup {...props} /> : <FoldingGroup {...props} />;
}

function FoldingGroup({ label, icon: Icon, active, waiting, open, onToggle, children }: SidebarGroupProps) {
  const listId = useId();
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={listId}
        className={cn(
          "group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors duration-150 hover:bg-warm/70 hover:text-ink",
          active ? "font-medium text-ink" : "text-ink/90"
        )}
      >
        <Icon
          className={cn(
            "h-[18px] w-[18px] shrink-0 transition-colors",
            active ? "text-accent" : "text-muted group-hover:text-ink"
          )}
        />
        <span className="flex-1 truncate">{label}</span>
        {!open && <WaitingCount count={waiting} active={false} />}
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-muted transition-transform duration-200 motion-reduce:transition-none",
            !open && "-rotate-90"
          )}
        />
      </button>
      {/* A row growing from 0fr to 1fr slides to the list's own height, whatever
          that is. Closed, the links are `invisible`: out of the tab order and of
          a screen reader's way, but only once they have slid shut. */}
      <div
        id={listId}
        className={cn(
          "grid transition-[grid-template-rows,opacity,visibility] duration-200 ease-out motion-reduce:transition-none",
          open ? "visible grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0"
        )}
      >
        {/* Clips the slide; the extra on the right leaves the focus ring whole. */}
        <div className="-mr-1.5 min-h-0 overflow-hidden pr-1.5">
          <div className="mb-1 ml-[21px] mt-0.5 border-l border-border/70 pl-2">{children}</div>
        </div>
      </div>
    </div>
  );
}

const IN_PANEL = { collapsed: false, showTip: () => {}, hideTip: () => {} };

function RailGroup({ label, icon: Icon, active, waiting, children }: SidebarGroupProps) {
  const { hideTip } = useSidebar();
  const tip = useRailTip(waiting ? `${label} · ${waiting}` : label);
  const wrap = useRef<HTMLDivElement>(null);
  // Where the panel goes, or null while it is closed. `fixed`, because the
  // scroll area clips anything that pokes out sideways.
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const close = () => setPlace(null);
  useDismiss(wrap, place !== null, close);

  const toggle = (e: React.MouseEvent<HTMLElement>) => {
    hideTip();
    if (place) return close();
    const r = e.currentTarget.getBoundingClientRect();
    const left = r.right + 10;
    // From the lower half of the screen it grows upwards, so it never runs off the bottom.
    setPlace(r.top > window.innerHeight / 2 ? { left, bottom: window.innerHeight - r.bottom } : { left, top: r.top });
  };

  return (
    <div ref={wrap}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={place !== null}
        {...(place ? {} : tip)}
        className={cn(
          "group relative flex h-9 w-full items-center justify-center rounded-lg transition-colors duration-150",
          active ? "bg-accent/10 text-accent" : "text-muted hover:bg-warm/70 hover:text-ink"
        )}
      >
        <Icon className="h-[18px] w-[18px] shrink-0" />
        <span className="sr-only">{label}</span>
        <WaitingCount count={waiting} active={active} />
      </button>
      {place && (
        <div
          style={place}
          className="fixed z-50 w-56 rounded-lg border border-border bg-card p-1.5 shadow-modal animate-fade-in"
          // Following a link is done with the panel.
          onClick={(e) => {
            if ((e.target as Element).closest("a")) close();
          }}
        >
          <div className="px-3 pb-1.5 pt-1 text-xs font-semibold text-muted">{label}</div>
          <SidebarContext.Provider value={IN_PANEL}>{children}</SidebarContext.Provider>
        </div>
      )}
    </div>
  );
}

/** The studio mark at the top; its name hides in the rail. */
export function SidebarBrand({ href, children }: { href: string; children: ReactNode }) {
  const { collapsed } = useSidebar();
  return (
    <Link
      href={href}
      onSight
      className={cn(
        "group flex items-center gap-2.5 py-4 text-sm font-semibold tracking-tight text-ink",
        // StudioMark renders the mark then the name; the rail keeps the mark, no wider than itself.
        collapsed ? "justify-center px-0 [&>span+span]:sr-only [&_img]:max-w-12" : "px-4"
      )}
    >
      {children}
    </Link>
  );
}

export function SidebarFrame({
  brand,
  top,
  children,
}: {
  brand: ReactNode;
  /** Kept in view above the links, which scroll under it. */
  top?: ReactNode;
  children: ReactNode;
}) {
  // Server and first client render agree on "expanded", then the stored choice
  // applies — no hydration mismatch.
  const [stored, store] = useStoredSetting("portal.sidebar.collapsed", "local");
  const collapsed = stored === "1";
  const [tip, setTip] = useState<RailTip>(null);

  // The tooltip is drawn `fixed` from here rather than inside each link: the
  // scroll area clips anything that pokes out sideways.
  const showTip = useCallback((label: string, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    setTip({ label, top: r.top + r.height / 2, left: r.right + 10 });
  }, []);
  const hideTip = useCallback(() => setTip(null), []);

  const toggle = () => {
    setTip(null);
    store(collapsed ? "0" : "1");
  };

  return (
    <SidebarContext.Provider value={{ collapsed, showTip, hideTip }}>
      <nav
        aria-label="Main"
        className={cn(
          // z-40: a panel opened from it lies over the page and its top bar (z-30).
          "sticky top-0 z-40 hidden h-dvh shrink-0 self-start flex-col border-r border-border bg-card transition-[width] duration-200 ease-out motion-reduce:transition-none lg:flex",
          collapsed ? "w-[68px]" : "w-68"
        )}
      >
        <div className="shrink-0">{brand}</div>
        {top && <div className="shrink-0 px-2.5 pb-2">{top}</div>}

        <div
          className="sidebar-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
          onScroll={hideTip}
        >
          {children}
        </div>

        <div className="shrink-0 border-t border-border p-2.5">
          <button
            type="button"
            onClick={toggle}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            {...(collapsed
              ? {
                  onMouseEnter: (e: React.MouseEvent<HTMLElement>) => showTip("Expand sidebar", e.currentTarget),
                  onMouseLeave: hideTip,
                }
              : {})}
            className={cn(
              "flex h-9 w-full items-center gap-3 rounded-lg text-sm text-muted transition-colors hover:bg-warm/70 hover:text-ink",
              collapsed ? "justify-center" : "px-3"
            )}
          >
            {collapsed ? (
              <PanelLeftOpen className="h-[18px] w-[18px] shrink-0" />
            ) : (
              <>
                <PanelLeftClose className="h-[18px] w-[18px] shrink-0" />
                <span>Collapse</span>
              </>
            )}
          </button>
        </div>
      </nav>

      {collapsed && tip && (
        <div
          role="tooltip"
          className="pointer-events-none fixed z-50 -translate-y-1/2 whitespace-nowrap rounded-md bg-ink px-2 py-1 text-xs font-medium text-white shadow-soft animate-fade-in"
          style={{ top: tip.top, left: tip.left }}
        >
          {tip.label}
        </div>
      )}
    </SidebarContext.Provider>
  );
}
