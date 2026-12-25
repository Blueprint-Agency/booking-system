"use client";
import { useRef, useState } from "react";
import { MapPin, Check, Plus, Settings, ChevronDown } from "lucide-react";
import { useDismiss } from "@/lib/use-dismiss";
import { useWorkspace } from "@/lib/workspace-context";
import { cn } from "@/lib/utils";
import { LocationFormDialog } from "@/components/locations/location-form-dialog";
import { ManageLocationsDialog } from "./manage-locations-dialog";
import { useRailTip, useSidebar } from "./sidebar";

const ROW = "flex w-full items-center gap-2 rounded-md px-3 py-2.5 text-left text-sm text-ink hover:bg-paper lg:py-2";

/**
 * The admin's location switcher. In the sidebar it sits on top of the pages it
 * filters, which is what says so; below `lg` the sidebar is a drawer, so it is
 * in the top bar instead, on those pages only (`followsLocation`).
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
  useDismiss(ref, open, () => setOpen(false));

  const { collapsed: rail, hideTip } = useSidebar();
  const name = activeLocation?.name ?? "No location";
  const tip = useRailTip(name);
  const inSidebar = placement === "sidebar";

  return (
    // In the top bar on a phone the panel anchors to the sticky bar, not to the
    // button, so it spans the screen rather than hanging off its edge.
    <div className={cn("min-w-0", inSidebar ? "relative" : "sm:relative")} ref={ref}>
      <button
        type="button"
        onClick={() => {
          hideTip();
          setOpen((o) => !o);
        }}
        aria-expanded={open}
        {...(open ? {} : tip)}
        className={cn(
          "inline-flex h-9 max-w-full items-center gap-2 rounded-md border border-border bg-paper text-sm text-ink hover:border-accent/40",
          inSidebar && "w-full",
          rail ? "justify-center" : "px-3"
        )}
      >
        <MapPin className="h-4 w-4 shrink-0 text-muted" />
        <span className={rail ? "sr-only" : "min-w-0 flex-1 truncate text-left font-medium"}>{name}</span>
        {!rail && (
          <ChevronDown
            className={cn("h-3.5 w-3.5 shrink-0 text-muted transition-transform", open && "rotate-180")}
          />
        )}
      </button>

      {open && (
        <div
          className={cn(
            "absolute z-40 max-h-[calc(100dvh-7rem)] overflow-y-auto rounded-lg border border-border bg-card shadow-modal",
            !inSidebar
              ? "inset-x-3 top-full mt-1 sm:inset-x-auto sm:left-0 sm:w-64"
              : rail
                ? "left-full top-0 ml-2.5 w-64"
                : "inset-x-0 top-full mt-1"
          )}
        >
          <div className="p-1">
            {accessibleLocations.length === 0 && (
              <div className="px-3 py-2 text-xs text-muted">No locations yet.</div>
            )}
            {accessibleLocations.map((loc) => (
              <button
                key={loc.id}
                type="button"
                onClick={() => {
                  setActiveLocationId(loc.id);
                  setOpen(false);
                }}
                className={ROW}
              >
                <span className="flex-1 truncate">{loc.name}</span>
                {activeLocation?.id === loc.id && <Check className="h-4 w-4 text-accent" />}
              </button>
            ))}
          </div>
          <div className="border-t border-border p-1">
            <button
              type="button"
              onClick={() => {
                setShowCreate(true);
                setOpen(false);
              }}
              className={ROW}
            >
              <Plus className="h-4 w-4 text-muted" /> Add location
            </button>
            <button
              type="button"
              onClick={() => {
                setShowManage(true);
                setOpen(false);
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
