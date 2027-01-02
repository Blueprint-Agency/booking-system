"use client";
import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import {
  Button,
  ContentLoading,
  FieldGrid,
  FormActions,
  FormSection,
  Input,
  Label,
  LoadFailure,
  Notice,
  PageHeader,
  StatusTag,
  TableCard,
  Textarea,
} from "@/components/ui";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { EntityPicker } from "@/components/packages/entity-picker";
import { entityRefusal } from "@/lib/entities";
import { useBusy } from "@/lib/use-busy";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";

const LIST_HREF = "/admin/packages/corporate";

interface ApiCorporatePackage {
  id: string;
  // Optional: an API that predates Entities does not send them.
  entity_id?: string | null;
  entity?: { id: string; name: string; slug: string } | null;
  name: string;
  description: string | null;
  price_sgd: string;
  status: "active" | "archived";
  archived_at: string | null;
  created_at: string;
}

function failure(err: unknown): string {
  return err instanceof ApiError ? entityRefusal(err, `Failed (HTTP ${err.status})`) : "Network error";
}

export default function EditCorporatePackagePage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const { api } = useWorkspace();

  const [row, setRow] = useState<ApiCorporatePackage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [entityId, setEntityId] = useState("");
  const [entityReady, setEntityReady] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [priceSgd, setPriceSgd] = useState("");

  // One change at a time, whichever button it came from.
  const [busy, run] = useBusy();
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // A package with no Entity stored is given the first by the picker: not an edit.
  const [firstEntityId, setFirstEntityId] = useState("");
  const pickEntity = (picked: string) => {
    setEntityId(picked);
    setFirstEntityId((first) => first || picked);
  };
  // Compared as a save would send it, so a trailing space or "10" for "10.00" is not an edit.
  const dirty =
    row !== null &&
    !loading &&
    !loadError &&
    (name.trim() !== row.name.trim() ||
      description.trim() !== (row.description ?? "").trim() ||
      priceSgd === "" ||
      Number(priceSgd) !== Number(row.price_sgd) ||
      entityId !== (row.entity_id || firstEntityId));
  const unsaved = useUnsavedChanges(dirty);

  const load = useCallback(async () => {
    if (!api || !id) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.get<{ corporatePackage: ApiCorporatePackage }>(
        `/portal/admin/corporate-packages/${id}`,
      );
      setRow(res.corporatePackage);
      setEntityId(res.corporatePackage.entity_id ?? "");
      setName(res.corporatePackage.name);
      setDescription(res.corporatePackage.description ?? "");
      setPriceSgd(res.corporatePackage.price_sgd);
    } catch (err) {
      setLoadError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
    } finally {
      setLoading(false);
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!api || !row) return;
    setSaveError(null);
    setSaved(false);
    try {
      const res = await api.patch<{ corporatePackage: ApiCorporatePackage }>(
        `/portal/admin/corporate-packages/${row.id}`,
        {
          name: name.trim(),
          entity_id: entityId,
          description: description.trim() ? description.trim() : null,
          price_sgd: priceSgd,
        },
      );
      setRow(res.corporatePackage);
      setSaved(true);
    } catch (err) {
      setSaveError(failure(err));
    }
  }

  async function toggleArchive() {
    if (!api || !row) return;
    setActionError(null);
    try {
      // The API has no `/archive` for these: a package is archived by its status.
      const res = await api.patch<{ corporatePackage: ApiCorporatePackage }>(
        `/portal/admin/corporate-packages/${row.id}`,
        { status: row.status === "archived" ? "active" : "archived" },
      );
      setRow(res.corporatePackage);
    } catch (err) {
      setActionError(failure(err));
    }
  }

  async function remove() {
    if (!api || !row) return;
    setActionError(null);
    try {
      await api.del(`/portal/admin/corporate-packages/${row.id}`);
      unsaved.saved();
      router.push(`${LIST_HREF}?view=archived`);
    } catch (err) {
      setActionError(
        err instanceof ApiError
          ? entityRefusal(err, (err.body as { error?: string } | null)?.error ?? `Failed (HTTP ${err.status})`)
          : "Network error",
      );
    }
  }

  const archived = row?.status === "archived";
  const ready = !!row && !loading && !loadError;

  return (
    <div>
      <PageHeader
        title="Edit corporate package"
        // To the tab it is on.
        back={{ href: archived ? `${LIST_HREF}?view=archived` : LIST_HREF, label: "Corporate packages" }}
        tag={ready && archived && <StatusTag status="archived" />}
        actions={
          ready && (
            <>
              {archived && (
                <Button
                  type="button"
                  variant="secondary"
                  className="text-error"
                  disabled={busy}
                  onClick={() =>
                    void run(remove, {
                      title: `Delete ${row.name}?`,
                      body: "It will be removed from the portal and can’t be restored.",
                      action: "Delete package",
                    })
                  }
                >
                  Delete package
                </Button>
              )}
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void run(toggleArchive)}>
                {archived ? "Restore package" : "Archive package"}
              </Button>
            </>
          )
        }
      />

      {loading ? (
        <ContentLoading label="Loading the corporate package" />
      ) : !ready ? (
        <TableCard>
          <LoadFailure what="the corporate package" detail={loadError ?? undefined} onRetry={load} />
        </TableCard>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(save);
          }}
          className="space-y-part md:space-y-6"
        >
          {actionError && <Notice tone="red">{actionError}</Notice>}

          <FormSection title="Package">
            <FieldGrid>
              <EntityPicker
                value={entityId}
                onChange={pickEntity}
                saved={row.entity_id ? { id: row.entity_id, name: row.entity?.name ?? null } : null}
                previewPath={`/portal/admin/corporate-packages/${row.id}/entity-preview`}
                onReady={setEntityReady}
              />

              <div className="space-y-1.5">
                <Label htmlFor="cp-name">Name</Label>
                <Input
                  id="cp-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={200}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="cp-price">Price (SGD)</Label>
                <Input
                  id="cp-price"
                  type="number"
                  step="0.01"
                  min="0"
                  value={priceSgd}
                  onChange={(e) => setPriceSgd(e.target.value)}
                  required
                />
              </div>

              <div className="col-span-full space-y-1.5">
                <Label htmlFor="cp-description">Description</Label>
                <Textarea
                  id="cp-description"
                  rows={4}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </FieldGrid>
          </FormSection>

          {saveError && <Notice tone="red">{saveError}</Notice>}

          <FormActions className="items-center">
            {saved && !busy && !dirty && (
              <span role="status" className="mr-2 text-sm text-sage">
                Saved
              </span>
            )}
            <Button type="submit" disabled={busy || !name.trim() || !priceSgd || !entityReady}>
              Save package
            </Button>
          </FormActions>
        </form>
      )}
      {unsaved.dialog}
    </div>
  );
}
