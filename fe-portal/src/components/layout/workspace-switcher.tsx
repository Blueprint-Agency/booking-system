"use client";
import { useRef, useState } from "react";
import { MapPin, Check, Plus, Settings, ChevronDown } from "lucide-react";
import { useDismiss } from "@/lib/use-dismiss";
import { useWorkspace } from "@/lib/workspace-context";
import { cn } from "@/lib/utils";
import { LocationFormDialog } from "@/components/locations/location-form-dialog";
import { ManageLocationsDialog } from "./manage-locations-dialog";
import { useRailTip, useSidebar } from "./sidebar";

// 44px to the touch below `lg`, in px: the root text size makes `h-11` under 40.
const ROW =
  "flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-ink hover:bg-paper max-lg:min-h-[44px]";

/**
 * The admin's location switcher. In the sidebar, and in the drawer that stands
 * in for it below `lg`, it sits on top of the pages it filters, which is what
 * says so. The drawer is closed most of the time, so below `lg` it is in the top
 * bar too, on those pages only (`followsLocation`).
 *
 * An instructor has none: their schedule, check-in and requests cover every
 * location at once.
 */
export function WorkspaceSwitcher({ placement }: { placement: "sidebar" | "topbar" }) {
  const { accessibleLocations, activeLocation, setActiveLocationId, addLocation } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [showManage, setShowManage] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useDismiss(ref, open, () => setOpen(false));
  // The row pressed goes with the list. Focus is back on the button first, so it
  // is not lost, and a dialog the row opens returns here when it closes.
  const closeList = () => {
    button.current?.focus();
    setOpen(false);
  };

  const { collapsed: rail, hideTip } = useSidebar();
  const name = activeLocation?.name ?? "No location";
  const tip = useRailTip(name);
  const inSidebar = placement === "sidebar";

  return (
    // In the top bar on a phone the panel anchors to the sticky bar, not to the
    // button, so it spans the screen rather than hanging off its edge.
    <div className={cn("min-w-0", inSidebar ? "relative" : "sm:relative")} ref={ref}>
      <button
        ref={button}
        type="button"
        aria-label={activeLocation ? `Location: ${name}` : name}
        onClick={() => {
          hideTip();
          setOpen((o) => !o);
        }}
        aria-expanded={open}
        {...(open ? {} : tip)}
        className={cn(
          "inline-flex h-9 max-w-full items-center gap-2 rounded-md border border-border bg-paper text-sm text-ink hover:border-accent/40",
          // In a phone's top bar it is the words and no box. Wider it is as tall as the
          // bell beside it, and answers a touch 4px either side.
          inSidebar
            ? "w-full max-lg:h-[44px]"
            : "relative max-lg:h-10 max-md:h-11 max-md:border-0 max-md:bg-transparent max-md:px-0 after:absolute after:inset-x-0 after:-inset-y-[5px]",
          rail ? "justify-center" : inSidebar ? "px-3" : "md:px-3"
        )}
      >
        <MapPin className={cn("h-4 w-4 shrink-0 text-muted", !inSidebar && "max-md:h-5 max-md:w-5")} />
        <span className={rail ? "sr-only" : "min-w-0 flex-1 truncate text-left font-medium max-md:font-semibold"}>{name}</span>
        {!rail && (
          <ChevronDown
            className={cn("h-4 w-4 shrink-0 text-muted transition-transform", open && "rotate-180")}
          />
        )}
      </button>

      {open && (
        <div
          role="group"
          aria-label="Locations"
          className={cn(
            "absolute z-40 max-h-[calc(100dvh-9rem)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-card shadow-modal lg:max-h-[calc(100dvh-7rem)]",
            !inSidebar
              ? "inset-x-4 top-full mt-1 sm:inset-x-auto sm:left-0 sm:w-64"
              : rail
                ? "left-full top-0 ml-2.5 w-64"
                : "inset-x-0 top-full mt-1"
          )}
        >
          <div className="p-1">
            {accessibleLocations.length === 0 && (
              <div className="px-3 py-2 text-xs text-muted">No locations yet.</div>
            )}
            {accessibleLocations.map((loc) => {
              const current = activeLocation?.id === loc.id;
              return (
                <button
                  key={loc.id}
                  type="button"
                  aria-current={current || undefined}
                  onClick={() => {
                    setActiveLocationId(loc.id);
                    closeList();
                  }}
                  className={cn(ROW, current && "max-lg:bg-accent/10 max-lg:font-medium max-lg:text-accent")}
                >
                  {/* Whole on a phone, where the button above has cut it short. */}
                  <span className="min-w-0 flex-1 break-words lg:truncate">{loc.name}</span>
                  {current && <Check className="h-4 w-4 shrink-0 text-accent" />}
                </button>
              );
            })}
          </div>
          <div className="border-t border-border p-1">
            <button
              type="button"
              onClick={() => {
                closeList();
                setShowCreate(true);
              }}
              className={ROW}
            >
              <Plus className="h-4 w-4 text-muted" /> Add location
            </button>
            <button
              type="button"
              onClick={() => {
                closeList();
                setShowManage(true);
              }}
              className={ROW}
            >
              <Settings className="h-4 w-4 text-muted" /> Manage locations
            </button>
          </div>
        </div>
      )}

      {showCreate && (
        <LocationFormDialog
          location={null}
          onClose={() => setShowCreate(false)}
          onSave={async (loc) => {
            await addLocation(loc);
            setShowCreate(false);
          }}
        />
      )}
      {showManage && <ManageLocationsDialog onClose={() => setShowManage(false)} />}
    </div>
  );
}
