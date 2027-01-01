"use client";
import { useState } from "react";
import {
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  Figures,
  LoadFailure,
  NARROW,
  Notice,
  PageHeader,
  Pagination,
  PeriodControl,
  TableCard,
  TableHead,
  TableRow,
  usePaged,
  WIDE,
} from "@/components/ui";
import { useStudioZone } from "@/components/brand/brand-provider";
import { presetRange, type DateRange } from "@/lib/date-range";
import { formatDate, formatDuration, formatSgd } from "@/lib/formatters";
import {
  fetchInstructorPayroll,
  type ApiInstructorPayrollResponse,
  type ApiPayrollRow,
} from "@/lib/payroll";
import { useList } from "@/lib/use-list";
import { cn } from "@/lib/utils";

export default function InstructorPayrollPage() {
  const timezone = useStudioZone();
  const [range, setRange] = useState<DateRange>(() => presetRange(timezone, "month"));
  const { data, failed, reload } = useList(
    `teaching-log-${range ? `${range.from}:${range.to}` : "all"}`,
    (api) => fetchInstructorPayroll(api, timezone, range),
    { scope: "teaching-log" },
  );

  return (
    <div>
      <PageHeader title="Teaching log" />
      <div className="mb-4 md:mb-5">
        <PeriodControl value={range} onChange={setRange} />
      </div>

      {/* A log that failed to load is never drawn as "No completed sessions". */}
      {data ? (
        <Log data={data} />
      ) : failed ? (
        <TableCard>
          <LoadFailure what="your teaching log" detail={failed.detail} onRetry={reload} />
        </TableCard>
      ) : (
        <ContentLoading label="Loading your teaching log" />
      )}
    </div>
  );
}

const COLUMNS =
  "@[640px]:grid-cols-[minmax(0,1.6fr)_7rem_minmax(0,1fr)_6rem] @[900px]:grid-cols-[minmax(0,2fr)_9rem_minmax(0,1fr)_8rem]";

function Log({ data }: { data: ApiInstructorPayrollResponse }) {
  const timezone = useStudioZone();
  const { visible, pagination } = usePaged(data.rows);
  // A Manual Entry is pay for no session, so it is counted apart rather than as one more taught.
  const sessions = data.rows.filter((r) => r.kind !== "manual").length;
  const entries = data.rows.length - sessions;

  return (
    <>
      <div className="mb-4 md:mb-5">
        <Figures
          items={[
            { label: "Completed sessions", value: sessions.toLocaleString() },
            ...(entries > 0 ? [{ label: "Manual entries", value: entries.toLocaleString() }] : []),
            { label: "Pay", value: formatSgd(data.total_sgd) },
          ]}
        />
      </div>

      {data.unpriced_count > 0 && (
        <Notice tone="amber" className="mb-4">
          {data.unpriced_count} {data.unpriced_count === 1 ? "session has" : "sessions have"} no pay set yet, so the
          total leaves {data.unpriced_count === 1 ? "it" : "them"} out until an admin fills{" "}
          {data.unpriced_count === 1 ? "it" : "them"} in.
        </Notice>
      )}

      {data.rows.length === 0 ? (
        <EmptyState title="No completed sessions." />
      ) : (
        <TableCard>
          <DataTable label="Teaching log">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Class taught</ColumnHead>
              <ColumnHead>Date</ColumnHead>
              <ColumnHead>Duration</ColumnHead>
              <ColumnHead end>Pay</ColumnHead>
            </TableHead>
            {visible.map((row) => {
              const date = formatDate(timezone, row.starts_at);
              const duration = rowDuration(timezone, row);
              const kind = rowKind(row);
              return (
                <TableRow key={`${row.kind}:${row.id}`} columns={COLUMNS}>
                  <Cell>
                    <p className="font-semibold">{row.label}</p>
                    {kind && <p className="text-xs text-muted">{kind}</p>}
                    <p className={cn(NARROW, "text-xs text-muted")}>
                      {/* A workshop's span starts with its date. */}
                      {row.kind === "workshop" ? duration : [date, duration].filter(Boolean).join(", ")}
                    </p>
                  </Cell>
                  <Cell className={WIDE}>{date}</Cell>
                  <Cell className={WIDE}>{duration ?? "–"}</Cell>
                  <Cell end className="font-semibold">
                    {row.instructor_pay_sgd == null ? "–" : formatSgd(row.instructor_pay_sgd)}
                  </Cell>
                </TableRow>
              );
            })}
          </DataTable>
          <Pagination {...pagination} noun="sessions" />
        </TableCard>
      )}
    </>
  );
}

function rowKind(row: ApiPayrollRow): string | null {
  if (row.kind === "pt") return `Private, ${row.session_type === "2on1" ? "2-on-1" : "1-on-1"}`;
  return row.kind === "manual" ? "Manual entry" : null;
}

/** A workshop's is its span of dates, not a length of time; a Manual Entry, a dated amount, has none. */
function rowDuration(timezone: string, row: ApiPayrollRow): string | null {
  if (row.kind === "manual") return null;
  if (row.kind === "workshop") return `${formatDate(timezone, row.starts_at)} to ${formatDate(timezone, row.ends_at)}`;
  return formatDuration(row.starts_at, row.ends_at);
}
