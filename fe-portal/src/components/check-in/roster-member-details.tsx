"use client";
// A member on an attendance roster, all but the buttons: who they are, the
// package that paid and what is left on it and, for an Admin, how to reach
// them. Shared by the class page (class-roster.tsx) and the check-in desk
// (roster-row.tsx).
//
// Sized by the list it sits in (an `@container`), not the screen: on a tablet
// the desk's roster shares the width with the class list. Under 560px it is the
// name over one line, with the code and the email icon from 400px (wider than
// any phone upright); from 560px columns, the same on every row so the eye runs
// down them; from 800px the phone number in full.

import type { ReactNode } from "react";
import { Mail, Phone } from "lucide-react";
import { useStudioZone } from "@/components/brand/brand-provider";
import { Avatar, Badge } from "@/components/ui";
import { Link } from "@/components/ui/link";
import { seatTag, sourceBadge, type BookingSeat, type BookingSource } from "@/lib/class-seats";
import {
  rosterPackageText,
  telHref,
  type RosterContact,
  type RosterLine,
  type RosterPackage,
} from "@/lib/roster-package";
import { cn } from "@/lib/utils";

export interface RosterMember {
  name: string;
  photoUrl: string | null;
  code: string;
  /** Undefined from a server not yet redeployed: the row then says nothing of it. */
  pkg: RosterPackage | null | undefined;
  /** A private session's: the member whose package paid for this seat too. */
  coveredBy?: string | null;
  source: BookingSource | undefined;
  /** Absent on an Instructor's read. */
  contact: RosterContact | undefined;
  /** Null on a private session. */
  seat?: BookingSeat | null;
  promoted?: boolean;
  noShow: boolean;
}

/** Where a member's name leads. An Admin's only. */
export interface ProfileLink {
  href: string;
  newTab: boolean;
}

export function RosterMemberDetails({
  member: m,
  profile,
}: {
  member: RosterMember;
  /** With none, the booking code shows on a phone too: an Instructor has nowhere else to read it. */
  profile: ProfileLink | null;
}) {
  const seat = m.seat ? seatTag(m.seat) : null;
  const source = m.source ? sourceBadge(m.source) : null;
  return (
    <>
      {/* The basis is the least it takes before a wrapping row sends its buttons to a line of their own. */}
      <div className="flex min-w-0 flex-[1_1_130px] flex-col gap-y-0.5 @[560px]:flex-row @[560px]:items-center @[560px]:gap-x-3">
        <div className="flex min-w-0 items-center gap-2.5 @[560px]:flex-1">
          <span aria-hidden className="hidden shrink-0 @[560px]:flex">
            <Avatar name={m.name} src={m.photoUrl} size={38} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <Name name={m.name} profile={profile} />
              {m.noShow && <Tag tone="error">No-show</Tag>}
              {source && <Tag>{source}</Tag>}
              {m.promoted && <Tag>Promoted from waitlist</Tag>}
              {seat && <Tag tone={m.seat === "overbook" ? "warning" : "neutral"}>{seat}</Tag>}
            </div>
            <div className={cn("whitespace-nowrap font-mono text-xs text-muted", profile && "hidden @[400px]:block")}>
              {m.code}
            </div>
          </div>
        </div>
        <PackageText member={m} />
      </div>
      {m.contact && <Contact name={m.name} contact={m.contact} />}
    </>
  );
}

function Tag({ tone = "neutral", children }: { tone?: "neutral" | "warning" | "error"; children: ReactNode }) {
  return (
    <Badge tone={tone} className="px-1.5 py-0 text-[11px]">
      {children}
    </Badge>
  );
}

/** Two lines at most. Linked, its tap area runs past the words to a thumb's height. */
function Name({ name, profile }: { name: string; profile: ProfileLink | null }) {
  const text = "line-clamp-2 min-w-0 break-words text-[15px] font-semibold leading-snug text-ink";
  if (!profile) return <span className={text}>{name}</span>;
  const link =
    "group relative min-w-0 rounded-sm after:absolute after:inset-x-0 after:-inset-y-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent lg:after:inset-y-0";
  const words = <span className={cn(text, "group-hover:text-accent group-hover:underline")}>{name}</span>;
  if (!profile.newTab) {
    return (
      <Link href={profile.href} className={link}>
        {words}
      </Link>
    );
  }
  return (
    <a
      href={profile.href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${name} — open profile in a new tab`}
      data-testid="check-in-member-link"
      className={link}
    >
      {words}
    </a>
  );
}

function PackageText({ member: m }: { member: RosterMember }) {
  const timezone = useStudioZone();
  // Still a column when there is nothing to say, so the ones after it stay in line.
  if (m.pkg === undefined) return <div className="hidden flex-[1.2] @[560px]:block" />;
  const { name, detail, short } = rosterPackageText(timezone, m.source, m.pkg, { coveredBy: m.coveredBy });
  return (
    <div className="min-w-0 text-sm @[560px]:flex-[1.2]" data-testid="roster-member-details">
      <RosterLineText line={short} className="@[560px]:hidden" />
      <div className="hidden @[560px]:block">
        <div className="break-words text-ink">{name}</div>
        {detail && <RosterLineText line={detail} />}
      </div>
    </div>
  );
}

/** Plain, or, for what needs action, set apart by weight and a filled shape as well as colour. */
export function RosterLineText({ line, className }: { line: RosterLine; className?: string }) {
  return (
    <div className={cn("text-muted", className)}>
      {line.warn ? (
        <span className="inline-block rounded-sm bg-warning/20 px-1.5 font-semibold text-warning-ink">{line.text}</span>
      ) : (
        line.text
      )}
    </div>
  );
}

const CONTACT_LINK =
  "h-[44px] min-w-[44px] items-center justify-center rounded-md text-sm text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** Call and write. On a phone there is room for the call alone; the email is on the profile. */
function Contact({ name, contact: { phone, email } }: { name: string; contact: RosterContact }) {
  return (
    <div className="flex shrink-0 items-center @[560px]:w-[88px] @[800px]:w-[164px]">
      {phone && (
        <a href={telHref(phone)} aria-label={`Call ${name}, ${phone}`} className={cn(CONTACT_LINK, "flex")}>
          <Phone aria-hidden className="h-[18px] w-[18px] @[800px]:hidden" />
          <span className="hidden whitespace-nowrap tabular-nums @[800px]:inline">{phone}</span>
        </a>
      )}
      {email && (
        <a
          href={`mailto:${email}`}
          aria-label={`Email ${name}`}
          title={email}
          className={cn(CONTACT_LINK, "ml-auto hidden @[400px]:flex")}
        >
          <Mail aria-hidden className="h-[18px] w-[18px]" />
        </a>
      )}
    </div>
  );
}
