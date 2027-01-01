"use client";
import { use } from "react";
import { PageHeader, StatusTag } from "@/components/ui";
import {
  DetailField,
  DetailSection,
  ErrorDetail,
  LoadingDetail,
  stateLabel,
  type DetailBack,
} from "@/components/schedule/event-detail";
import { WorkshopAttendeeList } from "@/components/workshops/workshop-attendee-list";
import { useStudioZone } from "@/components/brand/brand-provider";
import { ApiError, type Api } from "@/lib/api";
import { computeEventState } from "@/lib/event-state";
import { formatDate, formatTime } from "@/lib/formatters";
import { useSessionDetail } from "@/lib/use-session-detail";
import { fetchWorkshopAttendees } from "@/lib/workshop-attendees";

const BACK: DetailBack = { href: "/instructor/schedule", label: "Schedule" };

const readWorkshop = (api: Api, id: string) => fetchWorkshopAttendees(api, "instructor", id);

function workshopError(err: unknown): string {
  if (!(err instanceof ApiError)) return "Network error";
  if (err.status === 403) return "This workshop is not one you are teaching.";
  return err.status === 404 ? "Workshop not found." : `HTTP ${err.status}`;
}

/**
 * A workshop the instructor teaches, leading it or supporting: when and where
 * each day is, and who is coming. No amounts, no pay and no editing: those are
 * the admin's.
 */
export default function InstructorWorkshopPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const timezone = useStudioZone();
  const { data, firstLoad, error } = useSessionDetail({ id, read: readWorkshop, describeError: workshopError });

  if (firstLoad) return <LoadingDetail back={BACK} title="Workshop" />;
  if (error || !data) return <ErrorDetail back={BACK} title="Workshop" message={error ?? "Workshop not found."} />;

  const first = data.days.at(0);
  const last = data.days.at(-1);
  const state =
    first && last
      ? computeEventState({ startsAt: first.starts_at, endsAt: last.ends_at, lifecycle: data.lifecycle })
      : data.lifecycle === "cancelled"
        ? "cancelled"
        : "scheduled";
  const facts = ["Workshop", first && formatDate(timezone, first.starts_at), data.days.length > 1 && `${data.days.length} days`];
  return (
    <div>
      <PageHeader
        back={BACK}
        title={data.name}
        tag={state === "cancelled" && <StatusTag status="cancelled" />}
        facts={facts.filter(Boolean).join(", ")}
      />
      <DetailSection>
        <DetailField label="Status" value={stateLabel(state)} />
        <DetailField label="Location" value={data.location ?? "–"} />
        {data.days.map((d, i) => (
          <DetailField
            key={d.starts_at}
            label={data.days.length > 1 ? `Day ${i + 1}` : "Date"}
            value={`${formatDate(timezone, d.starts_at)}, ${formatTime(timezone, d.starts_at)} – ${formatTime(timezone, d.ends_at)}`}
            sub={d.room ?? undefined}
          />
        ))}
      </DetailSection>
      <WorkshopAttendeeList role="instructor" attending={data.attending} attendees={data.attendees} />
    </div>
  );
}
