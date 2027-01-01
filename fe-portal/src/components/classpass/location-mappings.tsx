"use client";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  Input,
  Label,
  LoadFailure,
  namedOptions,
  RowAction,
  RowActions,
  Section,
  SelectMenu,
  TableCard,
  TableHead,
  TableRow,
} from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { ERROR_CODES } from "@/lib/error-codes";
import {
  addClassPassLocationMapping,
  changeClassPassLocationMapping,
  listClassPassLocationMappings,
  mappableLocations,
  removeClassPassLocationMapping,
  type ClassPassLocationMapping,
} from "@/lib/classpass";
import { useBusy } from "@/lib/use-busy";

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_16rem_6rem]";

function refusal(err: unknown): string {
  const code = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : undefined;
  switch (code) {
    case ERROR_CODES.classpass_mapping_exists:
      return "That ClassPass name is already mapped. Change its Location instead.";
    case ERROR_CODES.location_archived:
      return "That Location is archived. Choose a live one.";
    case ERROR_CODES.location_not_found:
      return "That Location no longer exists.";
    case ERROR_CODES.classpass_mapping_not_found:
      return "That mapping was already removed.";
    default:
      return err instanceof ApiError ? `That didn’t work (HTTP ${err.status}).` : "That didn’t work.";
  }
}

/**
 * ClassPass location mappings: which of the studio's Locations each
 * name ClassPass writes in its emails means. ClassPass spells a name in more
 * than one way, so the backend stores it normalised (lower case, single
 * spaces, every dash the same), and two spellings are one mapping.
 */
export function ClassPassLocationMappings({
  api,
  locations,
  revision,
  onChanged,
}: {
  api: Api;
  locations: { id: string; name: string; archivedAt: string | null }[];
  /** Bumped by the page when something elsewhere on it (mapping from a review item) may have changed the list. */
  revision: number;
  /** A mapping was added, changed or removed: the review items it re-ran, and the page's counts, are stale. */
  onChanged?: () => void;
}) {
  const [mappings, setMappings] = useState<ClassPassLocationMapping[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, runOnce] = useBusy();
  const [name, setName] = useState("");
  const [locationId, setLocationId] = useState("");
  const options = useMemo(() => mappableLocations(locations), [locations]);

  // Bumped to read the list again (after a write, or by Try again).
  const [version, setVersion] = useState(0);
  const load = useCallback(() => setVersion((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    listClassPassLocationMappings(api).then(
      (rows) => {
        if (cancelled) return;
        setMappings(rows);
        setFailed(false);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, version, revision]);

  const run = (work: () => Promise<unknown>, done: string, after?: () => void) =>
    void runOnce(async () => {
      try {
        await work();
        toast.success(done);
        after?.();
        onChanged?.();
      } catch (err) {
        toast.error(refusal(err));
      } finally {
        load();
      }
    });

  function add(e: FormEvent) {
    e.preventDefault();
    if (!name.trim() || !locationId) return;
    run(
      () => addClassPassLocationMapping(api, { location_name: name, location_id: locationId }),
      "Mapping added.",
      () => {
        setName("");
        setLocationId("");
      },
    );
  }

  return (
    <Section title="Location names">
      {failed && mappings && (
        <LoadFailure
          what="the location mappings"
          variant="inline"
          detail="Showing what loaded earlier."
          onRetry={load}
          className="mb-4"
        />
      )}
      <TableCard>
        {mappings === null ? (
          failed ? (
            <LoadFailure what="the location mappings" onRetry={load} />
          ) : (
            <ContentLoading label="Loading the location mappings" className="min-h-28" />
          )
        ) : mappings.length === 0 ? (
          <EmptyState bare title="No locations mapped yet." />
        ) : (
          <DataTable label="Location names">
            <TableHead columns={COLUMNS}>
              <ColumnHead>ClassPass name</ColumnHead>
              <ColumnHead>Location</ColumnHead>
              <ActionsHead />
            </TableHead>
            {mappings.map((m) => (
              <TableRow key={m.id} columns={COLUMNS} className="items-center gap-y-2">
                <Cell className="col-span-full font-semibold @[640px]:col-span-1">
                  {m.location_name}
                  {m.location.archived_at && (
                    <p className="mt-0.5 text-xs font-normal text-warning-ink">
                      {m.location.name} is archived. Choose a live Location.
                    </p>
                  )}
                </Cell>
                <Cell className="col-span-full @[640px]:col-span-1">
                  <SelectMenu
                    ariaLabel={`Location for ${m.location_name}`}
                    value={m.location_id}
                    disabled={busy}
                    onChange={(location_id) =>
                      run(() => changeClassPassLocationMapping(api, m.id, { location_id }), "Mapping changed.")
                    }
                    options={[
                      ...(options.some((o) => o.id === m.location_id)
                        ? []
                        : [{ value: m.location_id, label: `${m.location.name} (archived)`, disabled: true }]),
                      ...namedOptions(options),
                    ]}
                  />
                </Cell>
                <RowActions>
                  <RowAction
                    danger
                    disabled={busy}
                    aria-label={`Remove ${m.location_name}`}
                    onClick={() => run(() => removeClassPassLocationMapping(api, m.id), "Mapping removed.")}
                  >
                    Remove
                  </RowAction>
                </RowActions>
              </TableRow>
            ))}
          </DataTable>
        )}

        <form
          onSubmit={add}
          className="grid gap-x-4 gap-y-3 border-t border-border p-4 @[640px]:grid-cols-[minmax(0,1fr)_16rem_6rem] @[640px]:items-end @[640px]:px-6"
        >
          <div className="space-y-1.5">
            <Label htmlFor="classpass-location-name">ClassPass name</Label>
            <Input
              id="classpass-location-name"
              value={name}
              maxLength={200}
              onChange={(e) => setName(e.target.value)}
              placeholder="As written in ClassPass’s emails"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="classpass-location-id">Location</Label>
            <SelectMenu
              id="classpass-location-id"
              value={locationId}
              onChange={setLocationId}
              placeholder="Choose a Location"
              options={namedOptions(options)}
            />
          </div>
          <Button type="submit" variant="secondary" className="px-3" disabled={busy || !name.trim() || !locationId}>
            Add name
          </Button>
        </form>
      </TableCard>
    </Section>
  );
}
