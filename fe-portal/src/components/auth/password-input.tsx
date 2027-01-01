"use client";

import { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui";

type PasswordInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, "type">;

/**
 * Password field with a show/hide toggle, built on the shared `Input` so it
 * matches every other field in the portal. The toggle is removed from the tab
 * order so it doesn't sit between the field and the submit button.
 */
export function PasswordInput({ className, ...props }: PasswordInputProps) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <Input
        {...props}
        type={show ? "text" : "password"}
        className={`pr-10 pointer-coarse:pr-13 ${className ?? ""}`}
      />
      <button
        type="button"
        tabIndex={-1}
        onClick={() => setShow((s) => !s)}
        aria-label={show ? "Hide password" : "Show password"}
        aria-pressed={show}
        // p-2 makes the eye a 32px target rather than its bare 16px glyph, and a
        // touch screen makes it 44px; the field's padding keeps what is typed clear of both.
        className="absolute right-1 top-1/2 inline-flex -translate-y-1/2 items-center justify-center rounded p-2 text-muted transition-colors hover:text-ink"
      >
        {show ? (
          <EyeOff className="h-4 w-4" aria-hidden />
        ) : (
          <Eye className="h-4 w-4" aria-hidden />
        )}
      </button>
    </div>
  );
}
