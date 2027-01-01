/** What `confirmAction` asks, in the dialog `components/ui/confirm-dialog.tsx` draws. */
export interface ConfirmQuestion {
  /** The question, naming the thing: "Delete Studio Two?" */
  title: string;
  /** What happens when they agree, when the title doesn't say it all. */
  body?: string;
  /** The button that does it: "Delete". */
  action: string;
  /** It destroys or ends something, so the button is red. The default. */
  danger?: boolean;
}

/** One question at a time: one asked while another is up is answered no. */
export function createConfirmStore() {
  let asked: (ConfirmQuestion & { settle: (agreed: boolean) => void }) | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  return {
    ask(question: ConfirmQuestion): Promise<boolean> {
      if (asked) return Promise.resolve(false);
      return new Promise((settle) => {
        asked = { ...question, settle };
        emit();
      });
    },
    /** Answers the question up, once: a second press finds none. */
    answer(agreed: boolean) {
      const was = asked;
      if (!was) return;
      asked = null;
      emit();
      was.settle(agreed);
    },
    current: (): ConfirmQuestion | null => asked,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The portal's own, asked by `ConfirmHost`. */
export const confirmStore = createConfirmStore();

/**
 * Asks before something that can't be taken back, in place of the browser's own
 * box: `if (!(await confirmAction({ … }))) return;`. False when it is backed out
 * of, and when another question is already up, so a second press asks nothing.
 */
export const confirmAction = (question: ConfirmQuestion): Promise<boolean> => confirmStore.ask(question);

/** A warning that ends on its question, "… overlaps this class. Book anyway?": the question leads, and its words are the button's. */
export function goOnQuestion(message: string): ConfirmQuestion {
  const at = message.lastIndexOf(". ");
  const title = message.slice(at < 0 ? 0 : at + 2);
  return { title, body: at < 0 ? undefined : message.slice(0, at + 1), action: title.replace(/\?$/, ""), danger: false };
}

/** `confirmAction` for such a warning. */
export const askToGoOn = (message: string): Promise<boolean> => confirmAction(goOnQuestion(message));
