"use client";
// Who is coming to a workshop, on the Admin's workshop page and the
// Instructor's. Nothing is marked here: workshops are not checked in.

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
import { useStudioZone } from "@/components/brand/brand-provider";
import { useList, type ListRead } from "@/lib/use-list";
import {
  attendeeLine,
  fetchWorkshopAttendees,
  purchasedOn,
  ticketsDiffer,
  type WorkshopAttendee,
  type WorkshopAttendees,
} from "@/lib/workshop-attendees";

const COLUMNS = "@[640px]:grid-cols-[minmax(0,1fr)_8rem_7rem]";

function AttendeeTable({ role, attendees }: { role: "admin" | "instructor"; attendees: WorkshopAttendee[] }) {
  const timezone = useStudioZone();
  const { visible, top, pagination } = useSectionPaged(attendees);
  // Asked of everyone and not of the page shown, so turning it changes nothing.
  const showTicket = ticketsDiffer(attendees);
  return (
    <>
      <div ref={top} className={LIST_TOP} />
      {attendees.length === 0 ? (
        <EmptyState title="No bookings yet." />
      ) : (
        <TableCard>
          <DataTable label="Attendees">
            <TableHead columns={COLUMNS}>
              <ColumnHead>Name</ColumnHead>
              <ColumnHead>Purchased</ColumnHead>
              <ColumnHead>Payment</ColumnHead>
            </TableHead>
            {visible.map((a) => {
              const line = attendeeLine(a, showTicket);
              const purchased = purchasedOn(timezone, a);
              return (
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
                      <p className={`${NARROW} text-xs text-muted`}>{[purchased, line].filter(Boolean).join(", ")}</p>
                      {line && <p className={`${WIDE} text-xs text-muted`}>{line}</p>}
                    </div>
                  </Cell>
                  <Cell className={WIDE}>{purchased}</Cell>
                  <Cell>
                    <StatusTag status={a.payment} />
                  </Cell>
                </TableRow>
              );
            })}
          </DataTable>
          <Pagination {...pagination} noun="attendees" />
        </TableCard>
      )}
    </>
  );
}

/** The Instructor's: a part of a longer page, under its own heading. */
export function WorkshopAttendeeList({ attending, attendees }: { attending: number; attendees: WorkshopAttendee[] }) {
  return (
    // Those listed without a place are not attending, so the figure is said and not left to be counted.
    <Section title="Attendees" aside={<span className="text-sm text-muted">{attending} attending</span>}>
      <AttendeeTable role="instructor" attendees={attendees} />
    </Section>
  );
}

/** The Admin's read, apart from the workshop's own: the form must open whether or not this does. None for a workshop not added yet. */
export function useWorkshopAttendees(workshopId: string | undefined): ListRead<WorkshopAttendees | null> {
  return useList(
    `workshop-attendees-${workshopId ?? "new"}`,
    async (api) => (workshopId ? fetchWorkshopAttendees(api, "admin", workshopId) : null),
    { scope: "workshop-attendees" },
  );
}

/** The Admin's: a tab of the workshop's page, which names it and counts who is attending. */
export function AdminWorkshopAttendees({ read: { data, failed, reload } }: { read: ListRead<WorkshopAttendees | null> }) {
  if (data) return <AttendeeTable role="admin" attendees={data.attendees} />;
  return failed ? (
    <TableCard>
      <LoadFailure what="who is coming" onRetry={reload} />
    </TableCard>
  ) : (
    <ContentLoading label="Loading the attendees" className="min-h-24" />
  );
}
