"use client";
import { useState, useRef, useEffect } from "react";
import { MapPin, Check, Plus, Settings, ChevronDown, Info } from "lucide-react";
import { runsStudio } from "@/lib/staff-role";
import { useWorkspace } from "@/lib/workspace-context";
import { LocationFormDialog } from "@/components/locations/location-form-dialog";
import { ManageLocationsDialog } from "./manage-locations-dialog";

/** Surfaces whose data re-scopes with the active location — the `workspaceScoped`
 * nav items shown in the sidebar's "This location" zone. Keep in sync with nav-items.ts. */
const SCOPED_SURFACES = ["Schedule", "Check-in", "PT Requests", "ClassPass", "Rooms"];

/**
 * Small "(i)" affordance next to the switcher that explains what a location
 * switch actually affects — most surfaces (packages, clients, staff, payroll,
 * policies) are shared, so it's easy to assume switching changes more than it
 * does. Opens on hover (desktop), tap (mobile), or keyboard activation; the
 * description is also wired via aria-describedby so screen readers get it on focus.
 */
function LocationScopeInfo() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    // Relative from sm up only: on a phone the panel anchors to the sticky top
    // bar instead, so it spans the screen rather than hanging off its edge.
    <div
      ref={ref}
      className="sm:relative"
      // Hover opens it for a mouse only. A tap fires pointerenter too, and the
      // click that follows would toggle it straight back shut.
      onPointerEnter={(e) => e.pointerType === "mouse" && setOpen(true)}
      onPointerLeave={(e) => e.pointerType === "mouse" && setOpen(false)}
    >
      <button
        type="button"
        aria-label="What changes when you switch location"
        aria-expanded={open}
        aria-describedby="location-scope-info"
        onClick={() => setOpen((o) => !o)}
        onBlur={() => setOpen(false)}
        className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted transition-colors hover:text-ink focus-visible:text-ink focus-visible:outline-none sm:w-7"
      >
        <Info className="h-4 w-4" />
      </button>

      {open && (
        <div
          id="location-scope-info"
          role="tooltip"
          className="absolute inset-x-3 top-full z-50 mt-2 rounded-lg border border-border bg-card p-3.5 text-left shadow-modal sm:inset-x-auto sm:right-0 sm:w-72"
        >
          <p className="mb-2 text-[11px] font-bold uppercase tracking-[0.12em] text-muted">
            Switching location affects
          </p>
          <div className="mb-3 flex flex-wrap gap-1.5">
            {SCOPED_SURFACES.map((label) => (
              <span
                key={label}
                className="inline-flex items-center rounded-md bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent"
              >
                {label}
              </span>
            ))}
          </div>
          <div className="border-t border-border" />
          <p className="mt-2.5 text-xs leading-relaxed text-muted">
            Everything else — packages, customers, staff, finance &amp; policies — is{" "}
            <span className="font-medium text-ink">shared across all locations</span>.
          </p>
        </div>
      )}
    </div>
  );
}

export function WorkspaceSwitcher() {
  const {
    role,
    accessibleLocations,
    activeLocation,
    setActiveLocationId,
    addLocation,
  } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [showManage, setShowManage] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="flex min-w-0 items-center gap-1">
      {/* The switcher sits at the left of the top bar, so a panel anchored to
          its right edge opened off-screen on a phone and nothing in it could be
          tapped. Below sm it anchors to the sticky bar and spans the screen. */}
      <div className="min-w-0 sm:relative" ref={ref}>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="inline-flex h-9 max-w-full items-center gap-2 rounded-md border border-border bg-paper px-3 text-sm text-ink hover:border-accent/40"
        >
          <MapPin className="h-4 w-4 shrink-0 text-muted" />
          <span className="truncate font-medium">{activeLocation?.name ?? "No workspace"}</span>
          <ChevronDown
            className={`h-3.5 w-3.5 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`}
          />
        </button>

        {open && (
          <div className="absolute inset-x-3 top-full z-40 mt-1 max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-lg border border-border bg-card shadow-modal sm:inset-x-auto sm:left-0 sm:w-64">
            <div className="p-1">
              {accessibleLocations.length === 0 && (
                <div className="px-3 py-2 text-xs text-muted">No accessible locations.</div>
              )}
              {accessibleLocations.map((loc) => (
                <button
                  key={loc.id}
                  type="button"
                  onClick={() => {
                    setActiveLocationId(loc.id);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-3 py-2.5 text-left text-sm hover:bg-paper sm:py-2"
                >
                  <span className="flex-1 truncate">{loc.name}</span>
                  {activeLocation?.id === loc.id && <Check className="h-4 w-4 text-accent" />}
                </button>
              ))}
            </div>

            {runsStudio(role) && (
              <>
                <div className="border-t border-border" />
                <div className="p-1">
                  <button
                    type="button"
                    onClick={() => {
                      setShowCreate(true);
                      setOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-3 py-2.5 text-left text-sm text-ink hover:bg-paper sm:py-2"
                  >
                    <Plus className="h-4 w-4 text-muted" /> Add location
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowManage(true);
                      setOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-3 py-2.5 text-left text-sm text-ink hover:bg-paper sm:py-2"
                  >
                    <Settings className="h-4 w-4 text-muted" /> Manage locations
                  </button>
                </div>
              </>
            )}
            {role && !runsStudio(role) && (
              <>
                <div className="border-t border-border" />
                <p className="px-3 py-2 text-[11px] text-muted">
                  Contact an admin to request more workspace access.
                </p>
              </>
            )}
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

      <LocationScopeInfo />
    </div>
  );
}
