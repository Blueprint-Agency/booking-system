/**
 * What unticking a member's attendance says. The check-in desk shows `body`
 * beside its armed "Undo?" (admin-restructure §11). Unticking only removes the
 * attendance mark; the credit it spent stays spent until the booking is cancelled.
 */
export function untickConfirmCopy(name: string) {
  return {
    title: `Unmark ${name} as attended?`,
    body: "Their attendance is removed. The credit stays spent — to return it, cancel the booking afterwards.",
    keep: "Keep attended",
    confirm: "Unmark",
  };
}
