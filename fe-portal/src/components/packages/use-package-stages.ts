"use client";
import { toast } from "sonner";
import { ApiError, type Api } from "@/lib/api";
import type { ConfirmQuestion } from "@/lib/confirm-store";
import { entityRefusal } from "@/lib/entities";
import { useRowBusy } from "@/lib/use-busy";
import type { ListRead } from "@/lib/use-list";
import { useWorkspace } from "@/lib/workspace-context";

function failure(err: unknown, verb: string): string {
  if (!(err instanceof ApiError)) return `${verb} failed.`;
  const code = (err.body as { error?: string } | null)?.error;
  return entityRefusal(err, code ?? `${verb} failed (HTTP ${err.status}).`);
}

/** Archives, restores and deletes a class or a private session package. One change at a time to each: a second press on it does nothing. */
export function usePackageStages<T extends { id: string; name: string }>(
  path: string,
  { reload, setData }: Pick<ListRead<T[]>, "reload" | "setData">,
) {
  const { api } = useWorkspace();
  const { run } = useRowBusy();

  const act = (pkg: T, verb: string, done: string, work: (api: Api) => Promise<void>, question?: ConfirmQuestion) =>
    void run(
      pkg.id,
      async () => {
        if (!api) return;
        try {
          await work(api);
          toast.success(done);
        } catch (err) {
          toast.error(failure(err, verb));
        }
      },
      question,
    );

  return {
    archive: (pkg: T) =>
      act(pkg, "Archive", "Package archived.", async (api) => {
        await api.post(`${path}/${pkg.id}/archive`);
        await reload();
      }),
    restore: (pkg: T) =>
      act(pkg, "Restore", "Package restored.", async (api) => {
        await api.post(`${path}/${pkg.id}/unarchive`);
        await reload();
      }),
    remove: (pkg: T) =>
      act(
        pkg,
        "Delete",
        "Package deleted.",
        async (api) => {
          await api.del(`${path}/${pkg.id}`);
          setData((prev) => prev && prev.filter((p) => p.id !== pkg.id));
        },
        {
          title: `Delete ${pkg.name}?`,
          body: "It will be removed from the portal and can’t be restored.",
          action: "Delete package",
        },
      ),
  };
}
