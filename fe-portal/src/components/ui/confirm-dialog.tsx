"use client";
import { useSyncExternalStore } from "react";
import { createConfirmStore, type ConfirmQuestion } from "@/lib/confirm-store";
import { Button } from "./button";
import { Dialog, DialogFooter } from "./dialog";

const store = createConfirmStore();

/**
 * Asks before something that can't be taken back, in place of the browser's own
 * box: `if (!(await confirmAction({ … }))) return;`. False when it is backed out
 * of, and when another question is already up, so a second press asks nothing.
 */
export function confirmAction(question: ConfirmQuestion): Promise<boolean> {
  return store.ask(question);
}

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
