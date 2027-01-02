"use client";
import { useRef } from "react";
import { toast } from "sonner";
import { ApiError } from "@/lib/api";
import { useRowBusy } from "@/lib/use-busy";
import { useWorkspace } from "@/lib/workspace-context";
import type { Location } from "@/types";

/**
 * Archives a location, or brings an archived one back, and says how it went.
 * For the Locations page and the Manage locations dialog alike. A second press
 * on one still out does nothing; on another, it waits its turn: each may ask a
 * question once its members are counted, and two can't be asked at once.
 */
export function useLocationArchive(): (loc: Location) => void {
  const { archiveLocation, restoreLocation } = useWorkspace();
  const { run } = useRowBusy();
  const turn = useRef(Promise.resolve());

  async function toggle(loc: Location) {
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
  }

  return (loc) =>
    void run(loc.id, () => {
      turn.current = turn.current.then(() => toggle(loc));
      return turn.current;
    });
}
