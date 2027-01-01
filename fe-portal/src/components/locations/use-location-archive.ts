"use client";
import { toast } from "sonner";
import { ApiError } from "@/lib/api";
import { useBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";
import type { Location } from "@/types";

/**
 * Archives a location, or brings an archived one back, and says how it went.
 * For the Locations page and the Manage locations dialog alike. One at a time:
 * a second press while it is out does nothing.
 */
export function useLocationArchive(): (loc: Location) => void {
  const { archiveLocation, restoreLocation } = useWorkspace();
  const [, run] = useBusy();

  return (loc) =>
    void run(async () => {
      try {
        if (loc.archivedAt) {
          await restoreLocation(loc.id);
          toast.success("Location restored.");
        } else if (await archiveLocation(loc.id)) {
          toast.success("Location archived.");
        }
      } catch (err) {
        if (!loc.archivedAt && err instanceof ApiError && err.status === 409) {
          toast.error("Cannot archive: location is referenced by active sessions.");
        } else {
          toast.error(`${loc.archivedAt ? "Restore" : "Archive"} failed.`);
        }
      }
    });
}
