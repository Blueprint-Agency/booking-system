"use client";
import { useMemo, useRef, useState } from "react";
import { Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button, Dialog, DialogFooter, Input, Label, Select } from "@/components/ui";
import type { Api } from "@/lib/api";
import { canCreateStudio, createStudioProblem } from "@/lib/create-tenant-form";
import {
  SLUG_REASONS,
  TERM_MONTHS,
  createTenant,
  formatTermDate,
  type PlatformTenant,
  type TermMonths,
} from "@/lib/platform";
import { ArchiveFileError, readStudioArchive, type StudioArchiveInfo } from "@/lib/studio-archive";
import { currentZoneName, studioZoneChoices } from "@/lib/studio-time-zones";
import { useSlugCheck } from "@/lib/use-slug-check";
import { StudioZoneField } from "./studio-zone-field";

/**
 * A new studio, made from an archive.
 *
 * Creating an empty studio and restoring into it are two steps with three ways
 * to get the first one wrong: a first admin, another time zone, or (for an
 * archive built outside the platform) another address each make the import
 * refuse. The archive knows all three, so this reads them out of the file,
 * offers what may be changed, and creates the studio the import will accept.
 *
 * The dialog ends when the studio exists. The restore is the page's, so it
 * shows in the studio's row with the same progress panel as any other, and a
 * restore that fails is tried again from there.
 */
export interface CreateFromArchiveDialogProps {
  api: Api;
  onOpenChange: (open: boolean) => void;
  onCreated: (tenant: PlatformTenant, file: File) => void;
}

/** The first Term's length unless the operator picks another. */
const DEFAULT_TERM = "12";

/** A field the archive decides: readable and focusable, but plainly not for typing in. */
const FIXED_FIELD = "bg-paper text-muted";

export function CreateFromArchiveDialog({ api, onOpenChange, onCreated }: CreateFromArchiveDialogProps) {
  // Mounted by the parent only while it is open, so each opening starts empty.
  const [file, setFile] = useState<File | null>(null);
  const [archive, setArchive] = useState<StudioArchiveInfo | null>(null);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [timezone, setTimezone] = useState("");
  const [termMonths, setTermMonths] = useState(DEFAULT_TERM);
  const [submitting, setSubmitting] = useState(false);
  /** The latest file chosen: an earlier one still being read must not fill the form. */
  const latest = useRef<File | null>(null);
  const { verdict, checking, unchecked, usable } = useSlugCheck(api, true, slug);
  /** Only for an archive that names no zone. */
  const zoneChoices = useMemo(() => studioZoneChoices(""), []);

  async function choose(chosen: File) {
    latest.current = chosen;
    setFile(chosen);
    setArchive(null);
    setFileProblem(null);
    try {
      const info = await readStudioArchive(chosen);
      if (latest.current !== chosen) return;
      setArchive(info);
      setName(info.name);
      setSlug(info.slug);
      setTimezone(currentZoneName(info.timezone));
    } catch (err) {
      if (latest.current !== chosen) return;
      setFileProblem(err instanceof ArchiveFileError ? err.message : "That file could not be read.");
    }
  }

  const slugProblem = verdict && !verdict.available ? verdict.reason : undefined;
  const canSubmit =
    archive !== null &&
    canCreateStudio({
      submitting,
      name,
      slug,
      timezone,
      slugAvailable: usable,
      prefixError: null,
    });

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit || !file || !archive) return;
    setSubmitting(true);
    try {
      // No first admin: the archive brings the staff, and the import refuses a
      // studio that already has any.
      const { tenant } = await createTenant(api, {
        slug,
        name: name.trim(),
        timezone: timezone.trim(),
        ...(termMonths ? { term_months: Number(termMonths) as TermMonths } : {}),
      });
      onCreated(tenant, file);
    } catch (err) {
      toast.error(createStudioProblem(err, timezone.trim(), !archive.timezone && zoneChoices.freeText));
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title="New studio from archive"
      busy={submitting}
      description="Creates the studio an archive describes, and restores the archive into it."
    >
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="archive-file">Archive</Label>
          <label
            htmlFor="archive-file"
            className="flex cursor-pointer items-center gap-2 rounded-md border border-border bg-white px-3 py-2 text-sm text-ink hover:bg-paper focus-within:ring-2 focus-within:ring-accent"
          >
            <Upload className="h-4 w-4 shrink-0 text-muted" aria-hidden />
            <span className="min-w-0 wrap-anywhere">{file ? file.name : "Choose a .zip file"}</span>
            <input
              id="archive-file"
              type="file"
              accept=".zip,application/zip"
              className="sr-only"
              disabled={submitting}
              aria-describedby="archive-file-help"
              onChange={event => {
                const chosen = event.target.files?.[0];
                event.target.value = "";
                if (chosen) void choose(chosen);
              }}
            />
          </label>
          <p id="archive-file-help" className="text-xs text-muted" aria-live="polite">
            {fileProblem ? (
              <span className="text-error">{fileProblem}</span>
            ) : archive ? (
              [
                `${archive.members.toLocaleString()} members`,
                `${archive.staff.toLocaleString()} staff`,
                ...(archive.exportedAt ? [`taken ${formatTermDate(archive.exportedAt.slice(0, 10))}`] : []),
              ].join(" · ")
            ) : file ? (
              "Reading the archive…"
            ) : (
              "An archive exported from a studio here, or built by an import."
            )}
          </p>
        </div>

        {archive && (
          <>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="archive-name">Domain name</Label>
              <Input
                id="archive-name"
                maxLength={200}
                value={name}
                onChange={e => setName(e.target.value)}
                required
              />
              <p className="text-xs text-muted">
                The platform’s own label for the studio. The names members see come from the archive.
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="archive-slug">Address</Label>
              <Input
                id="archive-slug"
                value={slug}
                onChange={e => setSlug(e.target.value.trim().toLowerCase())}
                readOnly={archive.slugFixed}
                className={archive.slugFixed ? FIXED_FIELD : undefined}
                required
                aria-invalid={Boolean(slugProblem)}
                aria-describedby="archive-slug-help"
              />
              <p id="archive-slug-help" className="text-xs text-muted">
                {checking ? (
                  "Checking…"
                ) : slugProblem ? (
                  <span className="text-error">{SLUG_REASONS[slugProblem] ?? "Not usable."}</span>
                ) : unchecked ? (
                  "Could not check this address. It is checked again when you create the studio."
                ) : archive.slugFixed ? (
                  "Fixed by the archive: the links in its emails name this address."
                ) : verdict?.available ? (
                  <span className="text-sage">“{slug}” is free.</span>
                ) : (
                  "Becomes the studio’s two hostnames."
                )}
              </p>
            </div>

            {archive.timezone ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="archive-timezone">Time zone</Label>
                <Input
                  id="archive-timezone"
                  value={timezone}
                  readOnly
                  className={FIXED_FIELD}
                  aria-describedby="archive-timezone-help"
                />
                <p id="archive-timezone-help" className="text-xs text-muted">
                  Fixed by the archive: its classes and leave days were written on this clock.
                </p>
              </div>
            ) : (
              <StudioZoneField zone={timezone} onChange={setTimezone} choices={zoneChoices} />
            )}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="archive-term">Term</Label>
              <Select id="archive-term" value={termMonths} onChange={e => setTermMonths(e.target.value)}>
                {TERM_MONTHS.map(months => (
                  <option key={months} value={String(months)}>
                    {months} months from today
                  </option>
                ))}
                <option value="">No end date</option>
              </Select>
              <p className="text-xs text-muted">
                The studio opens when the restore finishes, and is suspended on the day its term ends.
              </p>
            </div>
          </>
        )}

        <DialogFooter>
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" disabled={!canSubmit}>
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            Create and restore
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
