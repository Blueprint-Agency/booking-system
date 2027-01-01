"use client";
import { useRef, useState } from "react";
import { confirmAction, type ConfirmQuestion } from "@/lib/confirm-store";
import { keepFocus } from "@/lib/use-modal-focus";

type Work = () => Promise<void>;

const NONE: ReadonlySet<string> = new Set();

/**
 * The saves on their way in a list, by row. `run` ignores a second press on a
 * row while its first is out, and lets every other row's through: a press that
 * did nothing and said nothing would read as done.
 *
 * With a `question` it asks first, and the row is busy only after a yes: a
 * button switched off while the question is up could not take focus back. Once
 * the work settles, focus it took with it (the row is gone) is put nearby.
 */
export function useRowBusy(): {
  isBusy: (id: string) => boolean;
  run: (id: string, work: Work, question?: ConfirmQuestion) => Promise<void>;
} {
  const [busy, setBusy] = useState(NONE);
  const running = useRef(new Set<string>());
  const show = () => setBusy(new Set(running.current));
  async function run(id: string, work: Work, question?: ConfirmQuestion) {
    if (running.current.has(id)) return;
    const restoreFocus = keepFocus();
    if (question && !(await confirmAction(question))) return;
    // Another press may have got in while the question was up.
    if (running.current.has(id)) return;
    running.current.add(id);
    show();
    try {
      await work();
    } finally {
      running.current.delete(id);
      show();
      restoreFocus();
    }
  }
  return { isBusy: (id) => busy.has(id), run };
}

/**
 * The same for one thing, such as a form: whether its save is on its way, and
 * what runs one. In a list, `useRowBusy`: this would drop a press on another row.
 */
export function useBusy(): [busy: boolean, run: (work: Work, question?: ConfirmQuestion) => Promise<void>] {
  const { isBusy, run } = useRowBusy();
  return [isBusy(""), (work, question) => run("", work, question)];
}
