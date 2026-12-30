"use client";
import { useId, useState, type InputHTMLAttributes } from "react";
import { Input } from "@/components/ui";
import { payProblem } from "@/lib/pay";
import { cn } from "@/lib/utils";

/**
 * An instructor's pay in a scheduling form. A text field, not a number one: a
 * number field reads "8-0" back as empty, and an empty pay clears the amount
 * (`lib/pay-box.ts`). Text that is not an amount says so under the field once it
 * is left; the form refuses to save it (`payProblem`).
 */
export function PayInput({
  value,
  onChange,
  className,
  wrapperClassName,
  "aria-describedby": describedBy,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange" | "onFocus" | "onBlur"> & {
  value: string;
  onChange: (text: string) => void;
  wrapperClassName?: string;
}) {
  const problemId = useId();
  const [typing, setTyping] = useState(false);
  const problem = typing ? null : payProblem([value]);
  return (
    <div className={cn("w-full min-w-0", wrapperClassName)}>
      <Input
        {...props}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setTyping(true)}
        onBlur={() => setTyping(false)}
        aria-invalid={problem !== null}
        aria-describedby={cn(problem && problemId, describedBy) || undefined}
        className={cn(problem && "border-error bg-error/5", className)}
      />
      {problem && (
        <p id={problemId} role="alert" className="mt-1 text-xs text-error">
          {problem}
        </p>
      )}
    </div>
  );
}
