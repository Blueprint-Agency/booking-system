"use client";
import { toast } from "sonner";
import { confirmAction } from "@/components/ui";
import { ApiError, type Api } from "@/lib/api";
import { entityRefusal } from "@/lib/entities";
import { useBusy } from "@/lib/use-busy";
import type { ListRead } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";

function failure(err: unknown, verb: string): string {
  if (!(err instanceof ApiError)) return `${verb} failed.`;
  const code = (err.body as { error?: string } | null)?.error;
  return entityRefusal(err, code ?? `${verb} failed (HTTP ${err.status}).`);
}

/** Archives, restores and deletes a class or a private session package. One change at a time: a second press does nothing. */
export function usePackageStages<T extends { id: string; name: string }>(
  path: string,
  { reload, setData }: Pick<ListRead<T[]>, "reload" | "setData">,
) {
  const { api } = useWorkspace();
  const [, run] = useBusy();

  const act = (verb: string, done: string, work: (api: Api) => Promise<void>) =>
    void run(async () => {
      if (!api) return;
      try {
        await work(api);
        toast.success(done);
      } catch (err) {
        toast.error(failure(err, verb));
      }
    });

  return {
    archive: (pkg: T) =>
      act("Archive", "Package archived.", async (api) => {
        await api.post(`${path}/${pkg.id}/archive`);
        await reload();
      }),
    restore: (pkg: T) =>
      act("Restore", "Package restored.", async (api) => {
        await api.post(`${path}/${pkg.id}/unarchive`);
        await reload();
      }),
    remove: (pkg: T) =>
      void run(async () => {
        if (!api) return;
        const agreed = await confirmAction({
          title: `Delete ${pkg.name}?`,
          body: "It will be removed from the portal and can’t be restored.",
          action: "Delete package",
        });
        if (!agreed) return;
        try {
          await api.del(`${path}/${pkg.id}`);
          setData((prev) => prev && prev.filter((p) => p.id !== pkg.id));
          toast.success("Package deleted.");
        } catch (err) {
          toast.error(failure(err, "Delete"));
        }
      }),
  };
}
