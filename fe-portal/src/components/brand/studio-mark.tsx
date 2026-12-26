"use client";

/**
 * The studio's identity in the portal chrome: its logo, or its initials and
 * name when it has uploaded none, in the four places staff see it — both navs,
 * the sign-in screen and the sign-up screen.
 *
 * One component rather than four copies, because the failure it exists to
 * prevent is a *partial* rebrand: three surfaces resolving the Tenant and the
 * fourth still saying the name it was written with. There is one place that
 * can be wrong, and it is wrong for everyone at once.
 *
 * The mark falls back to initials derived from the name, so a studio that has
 * uploaded no logo still gets its own letters and never another studio's.
 */
import { useBrand } from "@/components/brand/brand-provider";

/** An initial per word, capped at three — the mark is a square, not a label. */
export function studioInitials(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase())
    .join("");
  return letters.slice(0, 3) || "·";
}

export function StudioMark({
  /** Where the mark links to, or nothing when it is not a link. */
  size = "nav",
  /** The pill after the name — "Staff" on the auth screens. */
  badge,
}: {
  size?: "nav" | "auth";
  badge?: string;
}) {
  const brand = useBrand();
  const box = size === "auth" ? "h-10 w-10 text-base" : "h-8 w-8 text-[11px]";
  const gradient =
    size === "auth"
      ? "bg-accent shadow-soft"
      : "bg-gradient-to-br from-accent to-accent-deep shadow-sm transition-transform group-hover:scale-105";

  const pill = badge ? (
    <span className="rounded-full bg-card px-2 py-0.5 text-xs font-semibold uppercase tracking-wider text-muted">
      {badge}
    </span>
  ) : null;

  // A logo says the studio's name itself, so the name is not written beside it.
  if (brand.logoUrl) {
    return (
      <>
        {/* Whole, at its own shape: a wordmark cropped to a square says nothing. */}
        <span className={size === "auth" ? "flex basis-full justify-center" : "shrink-0"}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={brand.logoUrl}
            alt={brand.name}
            className={`w-auto object-contain ${size === "auth" ? "h-16 max-w-60" : "h-10 max-w-44 object-left"}`}
          />
        </span>
        {pill}
      </>
    );
  }

  return (
    <>
      <span className={`grid shrink-0 place-items-center rounded-lg font-bold text-white ${box} ${gradient}`}>
        {studioInitials(brand.name)}
      </span>
      {size === "auth" ? (
        <div className="flex items-center gap-2 text-lg font-semibold tracking-tight text-ink">
          {brand.name}
          {pill}
        </div>
      ) : (
        <span className="group-hover:text-accent">{brand.name}</span>
      )}
    </>
  );
}
