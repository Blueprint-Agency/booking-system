/** What `confirmAction` (`components/ui/confirm-dialog.tsx`) asks. */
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
