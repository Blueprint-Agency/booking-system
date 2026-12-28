"use client";

import Image from "next/image";
import { img } from "@/data/images";
import { useBrand } from "@/components/brand/brand-provider";
import { PAGE_FILL } from "@/components/ui/styles";
import { imageIsOptimized } from "@/lib/image-hosts";
import { cn } from "@/lib/utils";

type AuthSplitShellProps = {
  imageKey: string;
  quote?: string;
  children: React.ReactNode;
};

export function AuthSplitShell({
  imageKey,
  quote,
  children,
}: AuthSplitShellProps) {
  const brand = useBrand();
  const image = img(imageKey);
  // The studio's own photography when it has supplied any; the neutral stock
  // image otherwise. Never another studio's premises.
  const src = brand.ogImageUrl ?? image.unsplash;
  const alt = brand.ogImageUrl ? brand.name : image.alt;
  // A photo on the studio's own site comes from there, at its full size: not
  // preloaded, so a phone, which never shows this column, does not fetch it.
  const optimized = imageIsOptimized(src);

  return (
    <div className={cn("grid grid-cols-1 lg:grid-cols-2", PAGE_FILL)}>
      <div className="relative hidden lg:block">
        <Image
          src={src}
          alt={alt}
          fill
          priority={optimized}
          unoptimized={!optimized}
          sizes="(min-width: 1024px) 50vw, 0vw"
          className="object-cover photo-warm"
        />
        <div className="absolute inset-0 bg-ink/30" />
        {/* No logo or name here: the top bar above already carries it. */}
        <div className="absolute inset-0 flex flex-col justify-end p-12 text-paper">
          {quote ? (
            <blockquote className="max-w-md text-2xl font-serif leading-snug">
              &ldquo;{quote}&rdquo;
            </blockquote>
          ) : null}
        </div>
      </div>

      {/* The form sits centred in that space at every width; one taller than
          the space (registration) starts at the top and scrolls. */}
      <div className="flex items-center justify-center bg-paper px-4 py-6 sm:px-6 sm:py-12 lg:px-16">
        <div className="w-full max-w-md rounded-3xl border border-ink/5 bg-card p-6 shadow-soft sm:p-8 lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none">
          {children}
        </div>
      </div>
    </div>
  );
}
