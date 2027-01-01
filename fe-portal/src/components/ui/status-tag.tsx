import { STATUS, type StatusKey } from "@/lib/status";
import { Tag } from "./tag";

/** A `Tag` in the one word and colour its state has (`lib/status.ts`). `label` only says more of the same state. */
export function StatusTag({ status, label }: { status: StatusKey; label?: string }) {
  const { label: word, tone } = STATUS[status];
  return <Tag tone={tone}>{label ?? word}</Tag>;
}
