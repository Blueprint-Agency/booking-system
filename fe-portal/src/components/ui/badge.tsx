import type { HTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeStyles = cva(
  "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-2 py-0.5 text-label font-medium [&_svg]:shrink-0",
  {
    variants: {
      tone: {
        neutral: "bg-warm text-ink",
        accent: "bg-accent/10 text-accent",
        sage: "bg-sage/15 text-sage",
        warning: "bg-warning/15 text-warning-ink",
        error: "bg-error/15 text-error",
        cyan: "bg-cyan/15 text-cyan-ink",
      },
    },
    defaultVariants: { tone: "neutral" },
  }
);

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeStyles> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeStyles({ tone }), className)} {...props} />;
}
