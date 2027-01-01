import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface EmptyStateProps {
  icon?: LucideIcon;
  title: string;
  description?: string;
  cta?: { href: string; label: string } | ReactNode;
  /** Inside a card already, so it draws none of its own. */
  bare?: boolean;
}

export function EmptyState({ icon: Icon, title, description, cta, bare }: EmptyStateProps) {
  const isLinkCta = cta && typeof cta === "object" && "href" in (cta as object);
  const ctaNode = isLinkCta ? (
    <Link
      href={(cta as { href: string }).href}
      className="inline-flex min-h-[40px] pointer-coarse:min-h-tap items-center justify-center rounded-lg bg-accent px-5 py-2 text-sm font-medium text-white hover:bg-accent-deep"
    >
      {(cta as { label: string }).label}
    </Link>
  ) : (
    (cta as ReactNode)
  );
  return (
    <div className={cn("px-6 py-12 text-center", !bare && "rounded-xl border border-border bg-card shadow-soft")}>
      {Icon && (
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-warm">
          <Icon className="h-6 w-6 text-muted" />
        </div>
      )}
      <h3 className="text-base font-semibold text-ink">{title}</h3>
      {description && <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{description}</p>}
      {ctaNode && <div className="mt-6">{ctaNode}</div>}
    </div>
  );
}
