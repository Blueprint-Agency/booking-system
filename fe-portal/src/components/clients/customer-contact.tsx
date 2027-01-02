import type { ApiProfile } from "@/lib/customer-profile";
import { telHref } from "@/lib/roster-package";
import { cn } from "@/lib/utils";

const LINK = "inline-flex min-w-0 items-center hover:text-ink hover:underline pointer-coarse:min-h-tap";

/** How to reach them, under their name. */
export function CustomerContact({ profile, onAddPhone }: { profile: ApiProfile; onAddPhone?: () => void }) {
  return (
    <span className="flex flex-wrap gap-x-4">
      <a href={`mailto:${profile.email}`} className={cn(LINK, "break-all")}>
        {profile.email}
      </a>
      {profile.phone ? (
        <a href={telHref(profile.phone)} className={cn(LINK, "whitespace-nowrap tabular-nums")}>
          {profile.phone}
        </a>
      ) : (
        onAddPhone && (
          <button type="button" onClick={onAddPhone} className="w-fit rounded font-semibold text-accent hover:underline">
            Add phone
          </button>
        )
      )}
    </span>
  );
}
