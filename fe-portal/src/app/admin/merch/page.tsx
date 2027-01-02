"use client";
import { useRef, useState } from "react";
import { ShoppingBag } from "lucide-react";
import { toast } from "sonner";
import {
  ActionsHead,
  Button,
  Cell,
  ColumnHead,
  Dialog,
  DialogFooter,
  PageHeader,
  Input,
  Label,
  TableHead,
  TableRow,
  Textarea,
} from "@/components/ui";
import { StagedActions, StagedList, type Stage } from "@/components/packages/staged-list";
import { formatSgd } from "@/lib/formatters";
import { useBusy, useRowBusy } from "@/lib/use-busy";
import { useList } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";

interface ApiMerch {
  id: string;
  title: string;
  description: string | null;
  price_sgd: string;
  image_url: string | null;
  archived_at: string | null;
}

type Merch = ApiMerch & { status: Stage };

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: string; message?: string } | null;
    return body?.message ?? body?.error ?? `${fallback} (HTTP ${err.status}).`;
  }
  return `${fallback}.`;
}

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_7rem_13.5rem]";

export default function MerchPage() {
  const { api } = useWorkspace();
  const list = useList(
    "merch",
    async (api) => {
      const { merch } = await api.get<{ merch: ApiMerch[] }>("/portal/admin/merch", { include_archived: "true" });
      return merch.map((m): Merch => ({ ...m, status: m.archived_at ? "archived" : "active" }));
    },
    { scope: "merch" },
  );
  const [dialog, setDialog] = useState<{ item: Merch | null } | null>(null);
  const { run } = useRowBusy();

  async function toggleArchive(item: Merch) {
    if (!api) return;
    const archive = item.status === "active";
    try {
      await api.patch(`/portal/admin/merch/${item.id}`, { archived: archive });
      await list.reload();
      toast.success(archive ? "Item archived." : "Item restored.");
    } catch (err) {
      toast.error(errorMessage(err, archive ? "Archive failed" : "Restore failed"));
    }
  }

  async function handleDelete(item: Merch) {
    if (!api) return;
    try {
      await api.del(`/portal/admin/merch/${item.id}`);
      await list.reload();
      toast.success("Item deleted.");
    } catch (err) {
      toast.error(errorMessage(err, "Delete failed"));
    }
  }

  return (
    <div>
      <PageHeader title="Merch" actions={<Button onClick={() => setDialog({ item: null })}>Add item</Button>} overTabs />
      <StagedList label="Merch" noun="items" list={list}>
        {(items) => (
          <>
            <TableHead columns={COLUMNS}>
              <ColumnHead>Item</ColumnHead>
              <ColumnHead end>Price</ColumnHead>
              <ActionsHead />
            </TableHead>
            {items.map((item) => (
              <TableRow key={item.id} columns={COLUMNS} className="@[640px]:items-center">
                <Cell className="flex items-start gap-3 @[640px]:items-center">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-paper">
                    {item.image_url ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={item.image_url} alt={item.title} className="h-full w-full object-cover" />
                    ) : (
                      <ShoppingBag aria-hidden className="h-5 w-5 text-muted" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="font-semibold">{item.title}</p>
                    {item.description && <p className="line-clamp-2 text-xs text-muted">{item.description}</p>}
                  </div>
                </Cell>
                <Cell end className="whitespace-nowrap font-semibold">
                  {formatSgd(Number(item.price_sgd))}
                </Cell>
                <StagedActions
                  name={item.title}
                  status={item.status}
                  onEdit={() => setDialog({ item })}
                  onArchive={() => void run(item.id, () => toggleArchive(item))}
                  onRestore={() => void run(item.id, () => toggleArchive(item))}
                  onDelete={() =>
                    void run(item.id, () => handleDelete(item), {
                      title: `Delete ${item.title}?`,
                      body: "This can’t be undone.",
                      action: "Delete item",
                    })
                  }
                />
              </TableRow>
            ))}
          </>
        )}
      </StagedList>

      {dialog && (
        <MerchFormDialog
          item={dialog.item}
          onDone={async () => {
            setDialog(null);
            await list.reload();
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function MerchFormDialog({
  item,
  onDone,
  onClose,
}: {
  item: Merch | null;
  onDone: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { api } = useWorkspace();
  const [title, setTitle] = useState(item?.title ?? "");
  const [description, setDescription] = useState(item?.description ?? "");
  const [price, setPrice] = useState(item?.price_sgd ?? "");
  const [saving, run] = useBusy();
  const imageInput = useRef<HTMLInputElement>(null);

  async function save() {
    if (!api) return;
    const body = {
      title: title.trim(),
      description: description.trim() || null,
      price_sgd: price,
    };
    try {
      const saved = item
        ? await api.patch<ApiMerch>(`/portal/admin/merch/${item.id}`, body)
        : await api.post<ApiMerch>("/portal/admin/merch", body);

      // The photo is its own call, so a file that is refused (wrong type, too
      // big) never costs the item that was already saved.
      const file = imageInput.current?.files?.[0];
      if (file) {
        const form = new FormData();
        form.append("file", file);
        try {
          await api.post(`/portal/admin/merch/${saved.id}/image`, form);
        } catch (err) {
          toast.error(errorMessage(err, "Item saved, but the photo didn't upload"));
          await onDone();
          return;
        }
      }
      toast.success(item ? "Item saved." : "Item added.");
      await onDone();
    } catch (err) {
      toast.error(errorMessage(err, "Save failed"));
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={item ? "Edit item" : "Add item"} busy={saving}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void run(save);
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="merch-title">Title</Label>
          <Input
            id="merch-title"
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="merch-description">Description</Label>
          <Textarea
            id="merch-description"
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="merch-price">Price (SGD)</Label>
          <Input
            id="merch-price"
            required
            type="number"
            min="0"
            step="0.01"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="merch-image">Photo</Label>
          <Input
            id="merch-image"
            ref={imageInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="h-auto py-2 text-sm file:mr-3 file:rounded-md file:border-0 file:bg-warm file:px-2.5 file:py-1 file:text-xs file:text-ink"
          />
          <p className="text-xs text-muted">
            JPG, PNG or WebP, up to 5MB.{" "}
            {item?.image_url ? "Uploading replaces the current photo." : ""}
          </p>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Saving…" : item ? "Save" : "Add"}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
