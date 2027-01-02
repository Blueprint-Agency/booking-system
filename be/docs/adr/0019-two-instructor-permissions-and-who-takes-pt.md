# An Instructor has two permissions, and one of them says who PT may be given to

**Status**: accepted (2027-01-03, studio owner). Supersedes the three-switch list in
`0012-instructor-permissions.md`, and what it says of `manage_rosters`. The rest of 0012 stands: the
two roles, a fixed list in code, Admins never gated, permissions resolved on every request, and the
refusal order.

## Context

0012 gave an Admin three switches per Instructor. Two things came of using them.

**Manage rosters was never turned off for a reason anybody could name.** An Instructor who leads a
class and cannot add the person standing in front of them only sends them to the front desk. The
ownership check already keeps an Instructor to the classes they lead.

**Nothing said who a private session may be with.** A member buying an Instructor-Bound PT package
picked from every active Instructor, and so did an Admin scheduling one, whether or not the studio
meant that Instructor to teach PT. An Admin who had once been an Instructor was on the members' list
too, though no session can be given to them. The switch nearest the question, Take PT bookings,
decided only whether an Instructor might work the PT queue themselves.

The switches also sat in every row of the Staff list and saved at a touch.

## Decision

Two switches, each an Admin's to set per Instructor:

| Key | Label | Says |
|---|---|---|
| `schedule_classes` | Schedule classes | They may create classes and Class Series, and cancel a class they lead |
| `take_pt_bookings` | Manage PT sessions | They may work the PT Request queue and their own private sessions, **and PT may be given to them** |

**PT may be given only to an active Instructor with Manage PT sessions on.** One rule for everybody
who chooses: a member at checkout, an Admin selling or rebinding an Instructor-Bound package, and an
Admin putting an Instructor on a private session, from a request, by hand, or as the main or a
supporting instructor on an edit. Someone invited who has not joined is not active, so is not
offered. Classes, workshops and corporate sessions still take every Instructor who is not archived.

**What was given stays given.** A package already paid for, or whose payment is in progress when the
switch goes off, is granted bound to the Instructor the member picked. A bound package stays bound. A
private session keeps its Instructors, and every other edit of it saves. An Admin may put a bound
member's session with somebody else, as before.

**A new Instructor starts with Manage PT sessions off**, and Schedule classes on. Now that the switch
puts a name in front of members, it is an Admin's yes, not something to remember to take away. It is
the column's default (`DEFAULT_INSTRUCTOR_PERMISSIONS`), so it holds wherever an Instructor is made:
an invitation that states nothing, an Admin made an Instructor for the first time, an import that
names none. Someone who has a profile row keeps what it holds. 0012's default was everything.

**Working a roster is role membership.** Every Instructor may search for, book, cancel and bring back
members, and work the Waitlist, on a class they lead. On anyone else's it is `403 not_your_session`,
as it was.

**`manage_rosters` stays as a value.** It is in the enum, in stored rows and in the contract, and
means nothing new: `services/auth/instructor-permissions.ts` adds it to whatever a row or a request
holds, on reading and on writing. So a portal tab from before still shows its roster buttons, a
request that still sends it is accepted, and the release before this one, which gates on the stored
value, lets every Instructor whose permissions have been saved since keep the roster. Nobody is told
of it as a change.

**The switches are changed in one place**, a pop-up opened from the Instructor's row on the Staff
page, and on Save, not at a touch. The invitation states them too. The Info dialog only shows them.

## Consequences

- **The studio-wide member search** (`GET /portal/instructor/clients`) was Manage rosters', and
  serves only seating a member on a private session. It is now Manage PT sessions', rather than open
  to every Instructor. A class's Add member has its own search.
- **Turning Manage PT sessions off takes an Instructor off members' checkout.** With nobody on, an
  Instructor-Bound package cannot be bought, and the checkout and the portal's pickers say why.
- **API contract.** `GET /portal/admin/instructors` rows gain `for_pt`. Giving PT to somebody else is
  `400 instructor_not_for_pt` with a sentence on a session, and `instructor_not_active` on a package.
  `GET /public/instructors` lists only who may be given PT.
- **No stored grant changes.** The migration moves the column's default alone. An Instructor whose Take
  PT bookings was on is offered from the day this ships, and one whose was off is not.
- **An archive from before the permissions column** restores its Instructors with every permission, as
  they had then and as migration 0097 gave those in the database: `upgradeArchiveRows` says so, since
  the default no longer does. An archive that carries the column is restored as it is.
