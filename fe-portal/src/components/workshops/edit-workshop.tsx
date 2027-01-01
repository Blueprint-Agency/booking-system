"use client";
import { useParams, useRouter } from "next/navigation";
import { WorkshopEditor, fromApiWorkshop, type ApiWorkshopDetail } from "@/components/workshops/workshop-editor";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ContentLoading, EmptyState, LoadFailure, PageHeader, TableCard } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { useRead } from "@/lib/use-read";

/** The `[id]` workshop in its editor. Saving or leaving goes to `back`: the page it was opened from. */
export function EditWorkshop({ back }: { back: { href: string; label: string } }) {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const timezone = useStudioZone();
  const { read, retry } = useRead(
    `workshop-${id}-${timezone}`,
    async (api) => {
      try {
        return fromApiWorkshop(await api.get<ApiWorkshopDetail>(`/portal/admin/workshops/${id}`), timezone);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    { scope: "workshop" },
  );

  if (read.status === "loaded" && read.data) {
    return (
      <WorkshopEditor
        initial={read.data}
        back={back}
        onCancel={() => router.push(back.href)}
        onSave={() => router.push(back.href)}
      />
    );
  }
  return (
    <div>
      <PageHeader title="Edit workshop" back={back} />
      {read.status === "loaded" ? (
        <EmptyState title="Workshop not found." />
      ) : read.status === "failed" ? (
        <TableCard>
          <LoadFailure what="the workshop" onRetry={retry} />
        </TableCard>
      ) : (
        <ContentLoading label="Loading the workshop" />
      )}
    </div>
  );
}
