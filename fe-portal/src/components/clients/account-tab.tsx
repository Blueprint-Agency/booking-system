"use client";
import { SendSetPasswordButton } from "@/components/access/send-set-password-button";
import { SessionsSummary } from "@/components/access/sessions-panel";
import { useStudioZone } from "@/components/brand/brand-provider";
import { banEnd } from "@/components/clients/booking-ban-dialog";
import { Button, FactAction, FactRows, Section, TableCard } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { attendanceLine } from "@/lib/attendance-line";
import type { ApiProfile } from "@/lib/customer-profile";
import { formatDate } from "@/lib/formatters";

const GENDER_LABEL: Record<NonNullable<ApiProfile["gender"]>, string> = {
  female: "Female",
  male: "Male",
  non_binary: "Non-binary",
  prefer_not_to_say: "Prefer not to say",
};

/** Attendance over every booking ever: the backend counts, not the lists on the page. */
function Attendance({ attendance }: { attendance: ApiProfile["attendance"] }) {
  const { value, parts } = attendanceLine(attendance);
  return (
    <>
      {value}
      {parts.map(
        (p) =>
          p.warn && (
            <span key={p.text}>
              , <span className="text-warning-ink">{p.text}</span>
            </span>
          ),
      )}
    </>
  );
}

export type AccountAction = "profile" | "email" | "ban" | "block" | "delete";

/** Who they are, how they sign in, and what stops them: what the front desk seldom needs. */
export function AccountTab({
  profile,
  canEdit,
  onAction,
  exporting,
  onDownload,
}: {
  profile: ApiProfile;
  canEdit: boolean;
  onAction: (action: AccountAction) => void;
  exporting: boolean;
  onDownload: () => void;
}) {
  const timezone = useStudioZone();
  const day = (iso: string) => formatDate(timezone, iso, "d MMM yyyy");
  const blocked = Boolean(profile.deleted_at);
  const mayChange = canEdit && !blocked;
  const { first_attended_at: first, last_attended_at: last } = profile.attendance;

  return (
    <div className="grid gap-part pt-3 md:gap-6 md:pt-4 lg:grid-cols-2 lg:items-start">
      <Section
        title="Profile"
        aside={
          mayChange && (
            <Button size="sm" variant="secondary" onClick={() => onAction("profile")}>
              Edit profile
            </Button>
          )
        }
      >
        <TableCard>
          <FactRows
            className="px-gutter py-1 @[640px]:px-6 md:px-6"
            rows={[
              { label: "Name", value: profile.name },
              { label: "Phone", value: profile.phone || "Not given" },
              // "Prefer not to say" is an answer: left out, it would read as never asked.
              profile.gender && { label: "Gender", value: GENDER_LABEL[profile.gender] },
              profile.dob && { label: "Born", value: day(profile.dob) },
              { label: "Joined", value: day(profile.joined_at) },
              first && { label: "First visit", value: day(first) },
              last && { label: "Last visit", value: day(last) },
              { label: "Attendance", value: <Attendance attendance={profile.attendance} /> },
              profile.referred_by && {
                label: "Referred by",
                value: (
                  <Link
                    href={`/admin/customers/${profile.referred_by.id}`}
                    className="tap-area font-semibold text-accent underline-offset-2 hover:underline"
                  >
                    {profile.referred_by.name}
                  </Link>
                ),
              },
            ]}
          />
        </TableCard>
      </Section>

      <div className="space-y-part md:space-y-6">
        <Section title="Sign-in">
          <TableCard>
            <FactRows
              className="px-gutter py-1 @[640px]:px-6 md:px-6"
              rows={[
                {
                  label: "Email",
                  value: profile.email,
                  action: mayChange && (
                    <FactAction aria-label="Change email" onClick={() => onAction("email")}>
                      Change
                    </FactAction>
                  ),
                },
                mayChange && {
                  label: "Password",
                  value: "Email a link to set one",
                  action: <SendSetPasswordButton clientId={profile.id} email={profile.email} />,
                },
                {
                  label: "Signed in",
                  // Read again when the block state changes: blocking ends their sessions too.
                  value: (
                    <SessionsSummary
                      path={`/portal/admin/clients/${profile.id}`}
                      canRevoke={canEdit}
                      refreshKey={profile.deleted_at}
                    />
                  ),
                },
                canEdit && {
                  label: "Their data",
                  value: "Everything held about them",
                  action: (
                    <FactAction disabled={exporting} aria-label="Download data" onClick={onDownload}>
                      {exporting ? "Downloading…" : "Download"}
                    </FactAction>
                  ),
                },
              ]}
            />
          </TableCard>
        </Section>

        {canEdit && (
          <Section title="Restrict or remove">
            <TableCard>
              <FactRows
                className="px-gutter py-1 @[640px]:px-6 md:px-6"
                rows={[
                  !blocked && {
                    label: "Booking",
                    value: profile.booking_ban ? `Banned until ${banEnd(timezone, profile.booking_ban.until)}` : "Can book",
                    action: (
                      <FactAction
                        aria-label={profile.booking_ban ? "Change booking ban" : "Ban from booking"}
                        onClick={() => onAction("ban")}
                      >
                        {profile.booking_ban ? "Change" : "Ban"}
                      </FactAction>
                    ),
                  },
                  !blocked && {
                    label: "Sign-in",
                    value: "Can sign in",
                    action: (
                      <FactAction danger aria-label="Block customer" onClick={() => onAction("block")}>
                        Block
                      </FactAction>
                    ),
                  },
                  {
                    label: "Account",
                    value: "Delete it for good",
                    action: (
                      <FactAction danger aria-label="Delete permanently" onClick={() => onAction("delete")}>
                        Delete
                      </FactAction>
                    ),
                  },
                ]}
              />
            </TableCard>
          </Section>
        )}
      </div>
    </div>
  );
}
