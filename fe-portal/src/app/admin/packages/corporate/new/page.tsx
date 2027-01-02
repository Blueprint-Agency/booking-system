"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Link } from "@/components/ui/link";
import {
  Button,
  buttonStyles,
  FieldGrid,
  FormActions,
  FormSection,
  Input,
  Label,
  Notice,
  PageHeader,
  Textarea,
} from "@/components/ui";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { EntityPicker } from "@/components/packages/entity-picker";
import { entityRefusal } from "@/lib/entities";
import { useBusy } from "@/lib/use-busy";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";

const LIST_HREF = "/admin/packages/corporate";

export default function NewCorporatePackagePage() {
  const router = useRouter();
  const { api } = useWorkspace();

  // The Entity it is sold under; a new package starts in the studio's first.
  const [entityId, setEntityId] = useState("");
  const [entityReady, setEntityReady] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [priceSgd, setPriceSgd] = useState("");
  // Stays true once it is made, until the list has opened.
  const [added, setAdded] = useState(false);
  const [saving, run] = useBusy();
  const [error, setError] = useState<string | null>(null);

  // The first Entity is the picker's own choice, not an edit.
  const [firstEntityId, setFirstEntityId] = useState("");
  const pickEntity = (picked: string) => {
    setEntityId(picked);
    setFirstEntityId((first) => first || picked);
  };
  const unsaved = useUnsavedChanges(
    name !== "" || description !== "" || priceSgd !== "" || entityId !== firstEntityId,
  );

  async function save() {
    if (!api || added) return;
    setError(null);
    try {
      await api.post("/portal/admin/corporate-packages", {
        name: name.trim(),
        entity_id: entityId,
        description: description.trim() ? description.trim() : null,
        price_sgd: priceSgd,
      });
      setAdded(true);
      unsaved.saved();
      router.push(LIST_HREF);
    } catch (err) {
      setError(err instanceof ApiError ? entityRefusal(err, `Failed (HTTP ${err.status})`) : "Network error");
    }
  }

  return (
    <div>
      <PageHeader title="Add corporate package" back={{ href: LIST_HREF, label: "Corporate packages" }} />

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(save);
        }}
        className="space-y-part md:space-y-6"
      >
        <FormSection title="Package">
          <FieldGrid>
            <EntityPicker value={entityId} onChange={pickEntity} onReady={setEntityReady} />

            <div className="space-y-1.5">
              <Label htmlFor="cp-name">Name</Label>
              <Input
                id="cp-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={200}
                required
                placeholder="e.g. Acme Corp, monthly"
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
                placeholder="0.00"
              />
            </div>

            <div className="col-span-full space-y-1.5">
              <Label htmlFor="cp-description">Description</Label>
              <Textarea
                id="cp-description"
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Optional internal notes about this offering."
              />
            </div>
          </FieldGrid>
        </FormSection>

        {error && <Notice tone="red">{error}</Notice>}

        <FormActions className="items-center">
          <Link href={LIST_HREF} className={buttonStyles({ variant: "ghost" })}>
            Cancel
          </Link>
          <Button type="submit" disabled={saving || added || !name.trim() || !priceSgd || !entityReady}>
            {saving ? "Adding…" : "Add package"}
          </Button>
        </FormActions>
      </form>
      {unsaved.dialog}
    </div>
  );
}
