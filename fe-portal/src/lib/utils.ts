import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The theme's own sizes (`globals.css`). Not told of them, it takes `text-label`
// for a colour, and drops it beside one. Nor does it know the measures of a page.
const twMerge = extendTailwindMerge({ extend: { theme: { text: ["title", "label"], spacing: ["gutter", "part", "tool"] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
