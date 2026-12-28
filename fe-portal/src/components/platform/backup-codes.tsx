"use client";

import { useState } from "react";
import { Copy, Download } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui";

export async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch {
    toast.error("Couldn’t copy. Select the text and copy it instead.");
  }
}

function saveAsFile(codes: string[]) {
  const url = URL.createObjectURL(new Blob([`${codes.join("\n")}\n`], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "super-portal-backup-codes.txt";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Released on the next tick: at once, some browsers have not read it yet.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Backup codes, the one time they are shown. The way on stays shut until the
 * operator says they have kept them, since nothing can show them again.
 */
export function BackupCodes({ codes, onSaved, done }: { codes: string[]; onSaved: () => void; done: string }) {
  const [saved, setSaved] = useState(false);
  return (
    <>
      <p className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-ink">
        Save these now. They won’t be shown again.
      </p>
      <p className="mt-3 text-sm text-muted">
        If you lose your phone, a backup code signs you in instead. Each one works once. Keep them somewhere other than
        that phone, such as a password manager.
      </p>
      <ul aria-label="Backup codes" className="mt-4 grid grid-cols-2 gap-2 font-mono text-sm text-ink">
        {codes.map(code => (
          <li key={code} className="rounded-md border border-border bg-paper px-3 py-2 text-center">
            {code}
          </li>
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => void copyText(codes.join("\n"), "Backup codes copied.")}>
          <Copy className="h-4 w-4" />
          Copy
        </Button>
        <Button variant="secondary" size="sm" onClick={() => saveAsFile(codes)}>
          <Download className="h-4 w-4" />
          Download
        </Button>
      </div>
      <label className="mt-5 flex items-center gap-2 text-sm text-ink">
        <input
          type="checkbox"
          checked={saved}
          onChange={ev => setSaved(ev.target.checked)}
          className="h-4 w-4 accent-accent"
        />
        I’ve saved my backup codes
      </label>
      <Button className="mt-4 w-full" disabled={!saved} onClick={onSaved}>
        {done}
      </Button>
    </>
  );
}
