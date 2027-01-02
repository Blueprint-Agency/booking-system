import type { ReactNode } from "react";
import { Button, DialogFooter, type ButtonProps } from "@/components/ui";

/**
 * The foot of a dialog that shows one thing: what gives it back or cancels it at
 * the left, Close at the right. Always in view, however long what is over it.
 */
export function DetailFooter({ danger, children, onClose }: { danger?: ReactNode; children?: ReactNode; onClose: () => void }) {
  return (
    <DialogFooter className="flex-row flex-wrap items-center md:sticky md:-bottom-6 md:z-10 md:-mx-6 md:-mb-6 md:rounded-b-xl md:border-t md:border-border md:bg-card md:px-6 md:py-3 [&>*]:w-auto">
      {danger}
      <div className="ml-auto flex gap-2">
        <Button type="button" variant="secondary" onClick={onClose}>
          Close
        </Button>
        {children}
      </div>
    </DialogFooter>
  );
}

/** It refunds, cancels or removes what the dialog shows, after a form that says so. */
export function DangerAction(props: Omit<ButtonProps, "variant">) {
  return <Button type="button" variant="ghost" className="-ml-4 text-error hover:bg-error/10 hover:text-error" aria-haspopup="dialog" {...props} />;
}
