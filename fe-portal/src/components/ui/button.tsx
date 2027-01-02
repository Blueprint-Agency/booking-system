import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/** A button's classes, for a link that looks like one. */
export const buttonStyles = cva(
  // shrink-0 + whitespace-nowrap: in a narrow row a button must keep its own
  // width and push the row to wrap, never let its label collapse to one word
  // per line while the text beside it gets crushed to nothing.
  // On a phone one wider than the screen wraps, as with its text enlarged.
  // min-h-tap is for a link that looks like one: `globals.css` floors the buttons.
  "pointer-coarse:min-h-tap inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap max-md:max-w-full max-md:whitespace-normal max-md:py-1 rounded-lg text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 disabled:opacity-50 disabled:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        primary: "bg-accent text-white hover:bg-accent-deep",
        secondary: "bg-card text-ink border border-border hover:bg-paper",
        // Beside a page's filled button, or over a list: an action of its own, but not the page's.
        quiet: "bg-accent/[0.08] text-accent hover:bg-accent/[0.14]",
        // For an action on every row of a list, where a filled button each would be a wall.
        outline: "bg-card text-accent border border-accent hover:bg-accent hover:text-white",
        ghost: "bg-transparent text-ink hover:bg-paper",
        danger: "bg-error text-white hover:opacity-90",
      },
      size: {
        // One height on a phone, a little lower than it is pressed (`globals.css`).
        sm: "press-area max-md:min-h-tool px-3 md:h-8",
        md: "press-area max-md:min-h-tool px-4 md:h-10",
        lg: "h-12 px-6",
        icon: "press-area max-md:min-h-tool w-11 md:h-9 md:w-9",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  }
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonStyles> {}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, ...props }, ref) => (
    <button ref={ref} className={cn(buttonStyles({ variant, size }), className)} {...props} />
  )
);
Button.displayName = "Button";
