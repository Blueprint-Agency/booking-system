"use client";
import { useSyncExternalStore } from "react";
import { confirmStore as store } from "@/lib/confirm-store";
import { Button } from "./button";
import { Dialog, DialogFooter } from "./dialog";

export { confirmAction } from "@/lib/confirm-store";

/** Where `confirmAction` is asked. Once, in the root layout. */
export function ConfirmHost() {
  const asked = useSyncExternalStore(store.subscribe, store.current, () => null);
  if (!asked) return null;
  const { title, body, action, danger = true } = asked;
  return (
    <Dialog open onOpenChange={(open) => !open && store.answer(false)} title={title} description={body} dirty={false} className="max-w-md">
      <DialogFooter className="mt-0">
        <Button type="button" variant="ghost" onClick={() => store.answer(false)} autoFocus>
          {/* Two buttons reading Cancel would leave it a guess which one cancels the class. */}
          {/^Cancel\b/.test(action) ? "Go back" : "Cancel"}
        </Button>
        <Button type="button" variant={danger ? "danger" : "primary"} onClick={() => store.answer(true)}>
          {action}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
