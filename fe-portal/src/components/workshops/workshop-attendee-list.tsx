"use client";
// Who is coming to a workshop, on the Admin's workshop page and the
// Instructor's. Nothing is marked here: workshops are not checked in.

import { useEffect } from "react";
import {
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  EmptyState,
  LIST_TOP,
  LoadFailure,
  NARROW,
  PRESSED,
  Pagination,
  RowLink,
  Section,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  WIDE,
  useSectionPaged,
} from "@/components/ui";
import { Avatar } from "@/components/ui/avatar";
import { useList } from "@/lib/use-list";
import { attendeeLine, fetchWorkshopAttendees, type WorkshopAttendee } from "@/lib/workshop-attendees";

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem]";

export function WorkshopAttendeeList({
  role,
  attending,
  attendees,
}: {
  role: "admin" | "instructor";
  attending: number;
  attendees: WorkshopAttendee[];
}) {
  const { visible, top, pagination } = useSectionPaged(attendees);
  return (
    // Those listed without a place are not attending, so the figure is said and not left to be counted.
    <Section title="Attendees" aside={<span className="text-sm text-muted">{attending} attending</span>}>
      <div ref={top} className={LIST_TOP} />
      {attendees.length === 0 ? (
        <EmptyState title="No bookings yet." />
      ) : (
        <TableCard>
          <DataTable label="Attendees">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Name</ColumnHead>
              <ColumnHead>Ticket</ColumnHead>
              <ColumnHead>Payment</ColumnHead>
            </TableHead>
            {visible.map((a) => (
              <TableRow
                key={a.client.id}
                columns={COLUMNS}
                className={role === "admin" ? `${PRESSED} items-center` : "items-center"}
              >
                <Cell className="flex items-center gap-3">
                  <Avatar name={a.client.name} src={a.client.photo_url} size={32} />
                  <div className="min-w-0">
                    {role === "admin" ? (
                      <RowLink href={`/admin/customers/${a.client.id}`}>{a.client.name}</RowLink>
                    ) : (
                      <p className="font-semibold">{a.client.name}</p>
                    )}
                    <p className={`${NARROW} text-xs text-muted`}>{attendeeLine(a)}</p>
                  </div>
                </Cell>
                <Cell className={WIDE}>{attendeeLine(a)}</Cell>
                <Cell>
                  <StatusTag status={a.payment} />
                </Cell>
              </TableRow>
            ))}
          </DataTable>
          <Pagination {...pagination} noun="attendees" />
        </TableCard>
      )}
    </Section>
  );
}

/** The Admin's, which reads itself: the workshop page is an edit form, and must open whether or not this does. */
export function AdminWorkshopAttendees({
  workshopId,
  onShown,
}: {
  workshopId: string;
  /** Called once the list, or its failure, has taken its place and moved what is below it. */
  onShown?: () => void;
}) {
  const { data, failed, reload } = useList(
    `workshop-attendees-${workshopId}`,
    (api) => fetchWorkshopAttendees(api, "admin", workshopId),
    { scope: "workshop-attendees" },
  );

  const shown = failed !== null || data !== null;
  useEffect(() => {
    if (shown) onShown?.();
  }, [shown, onShown]);

  if (data) return <WorkshopAttendeeList role="admin" attending={data.attending} attendees={data.attendees} />;
  return (
    <Section title="Attendees">
      {failed ? (
        <TableCard>
          <LoadFailure what="who is coming" onRetry={reload} />
        </TableCard>
      ) : (
        <ContentLoading label="Loading the attendees" className="min-h-24" />
      )}
    </Section>
  );
}
