"use client";
import { useRef, useState } from "react";
import { ImageUp, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button, FormSection, LoadFailure } from "@/components/ui";
import { refusalMessage } from "@/lib/refusal-message";
import { getStudioLogo, LOGO_ACCEPT, removeStudioLogo, uploadStudioLogo, type StudioLogo } from "@/lib/studio-logo";
import { useRead } from "@/lib/use-read";
import { useWorkspace } from "@/lib/workspace-context";
import { useBrand, useShowLogo } from "./brand-provider";
import { studioInitials } from "./studio-mark";

/**
 * The studio's logo, saved the moment it is picked. Every place the studio is
 * shown draws it: both apps and their sign-in pages, its emails and Receipts.
 */
export function StudioLogoField() {
  const { api } = useWorkspace();
  const brand = useBrand();
  const showLogo = useShowLogo();
  const { read, retry } = useRead("studio-logo", getStudioLogo, { scope: "studio-logo" });
  // What an upload or a removal answered, over what was read before it.
  const [changed, setChanged] = useState<StudioLogo | null>(null);
  const [busy, setBusy] = useState<"upload" | "remove" | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const logo = changed ?? (read.status === "loaded" ? read.data : null);

  async function change(what: "upload" | "remove", work: () => Promise<StudioLogo>, done: string, failed: string) {
    if (busy) return;
    setBusy(what);
    try {
      const next = await work();
      setChanged(next);
      showLogo(next.logo_url);
      toast.success(done);
    } catch (err) {
      toast.error(refusalMessage(err, failed));
    } finally {
      setBusy(null);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <FormSection title="Logo">
      {read.status === "failed" && !logo ? (
        <LoadFailure what="the logo" variant="inline" onRetry={retry} />
      ) : (
        <div className="flex flex-wrap items-center gap-4">
          <div className="grid h-24 w-40 shrink-0 place-items-center overflow-hidden rounded-lg border border-border bg-card p-3">
            {!logo ? (
              <Loader2 className="h-5 w-5 animate-spin text-muted" />
            ) : logo.logo_url ? (
              // eslint-disable-next-line @next/next/no-img-element -- the studio's own upload, any size
              <img src={logo.logo_url} alt="Your studio’s logo" className="max-h-full max-w-full object-contain" />
            ) : (
              <span aria-hidden className="grid h-12 w-12 place-items-center rounded-lg bg-accent font-bold text-white">
                {studioInitials(brand.name)}
              </span>
            )}
          </div>
          <div className="space-y-2">
            <input
              ref={input}
              type="file"
              accept={LOGO_ACCEPT}
              aria-label="Logo file"
              tabIndex={-1}
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file || !api) return;
                void change(
                  "upload",
                  () => uploadStudioLogo(api, file),
                  "Logo saved. Customers see it within a minute.",
                  "The logo didn’t upload. Try again.",
                );
              }}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={!logo || busy !== null}
                onClick={() => input.current?.click()}
              >
                {busy === "upload" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImageUp className="h-4 w-4" />}
                {logo?.logo_url ? "Replace logo" : "Upload logo"}
              </Button>
              {logo?.logo_url && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    api &&
                    void change(
                      "remove",
                      () => removeStudioLogo(api),
                      "Logo removed.",
                      "The logo wasn’t removed. Try again.",
                    )
                  }
                >
                  {busy === "remove" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                  Remove
                </Button>
              )}
            </div>
            <p className="text-xs text-muted">PNG or JPG, up to 2MB.</p>
          </div>
        </div>
      )}
    </FormSection>
  );
}
