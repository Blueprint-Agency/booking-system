"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import Link from "next/link";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Search, Plus, Loader2, KeyRound } from "lucide-react";
import { toast } from "sonner";
import PhoneInput, { isValidPhoneNumber } from "react-phone-number-input";
import "react-phone-number-input/style.css";
import {
  Avatar,
  Badge,
  Button,
  Dialog,
  DialogFooter,
  DEFAULT_PAGE_SIZE,
  Input,
  isPageSize,
  Label,
  PageHeader,
  Pagination,
  Select,
} from "@/components/ui";
import type { ClientGender } from "@/components/clients/edit-profile-dialog";
import { runsStudio } from "@/lib/staff-role";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
import { addCustomerError } from "@/lib/add-customer";
import { formatDate } from "@/lib/formatters";
import {
  CUSTOMER_FILTER_LABEL,
  EMAIL_PROBLEM_LABEL,
  customerEntityFor,
  parseCustomerFilter,
  showCustomerEntityFilter,
  trialFunnelCopy,
  type CustomerFilter,
} from "@/lib/customer-filter";
import { useEntities } from "@/lib/use-entities";

type StatusFilter = CustomerFilter;
type SortKey = "joined" | "name";

/** Wait this long after the last keystroke before searching the whole studio. */
const SEARCH_DEBOUNCE_MS = 300;

/**
 * Bring the chosen filter chip into its row: a link to `?filter=bouncing` (the
 * bell's) picks the last one, which a phone starts with off the edge.
 */
function showChip(chip: HTMLButtonElement | null) {
  const row = chip?.parentElement;
  if (chip && row) row.scrollLeft = chip.offsetLeft - row.offsetLeft - (row.clientWidth - chip.offsetWidth) / 2;
}

/** Nothing outside the Trials filter has a trial date, so nothing else asks. */
function trialStarted(timezone: string, c: ApiClient): string {
  return c.trial_started_at ? formatDate(timezone, c.trial_started_at) : "—";
}

interface ApiClient {
  id: string;
  name: string;
  email: string;
  phone: string;
  photo_url: string | null;
  joined_at: string;
  /** Set = blocked. Only returned when the caller asked to include them. */
  deleted_at: string | null;
  /** First trial purchase. Null = never bought a trial. */
  trial_started_at: string | null;
  /** Classes turned up to ON the trial — not attendance overall. Zero is the follow-up signal. */
  attended: number;
  /** Paid for something that isn't another trial. A comped grant doesn't count. */
  converted: boolean;
  /** Why email isn't reaching them, and since when. Only under the Bouncing filter. */
  email_problem: { status: keyof typeof EMAIL_PROBLEM_LABEL; at: string } | null;
}

/** The Trial Funnel over every member the Trials filter matches, counted by the backend. */
interface ApiFunnel {
  trials: number;
  attended: number;
  converted: number;
}

interface ApiClientPage {
  clients: ApiClient[];
  /** Matching members across every page. */
  total: number;
  page: number;
  page_size: number;
  funnel: ApiFunnel | null;
}

/**
 * The list's position — filter, search, sort, page — kept in the address bar,
 * so opening a customer and pressing Back lands on the same page of the same
 * search rather than page one of everybody.
 */
interface ListState {
  q: string;
  status: StatusFilter;
  /** An Entity id, under Trials only; "" is every Entity. */
  entity: string;
  sort: SortKey;
  page: number;
  pageSize: number;
}

function readState(search: string): ListState {
  const p = new URLSearchParams(search);
  const status = parseCustomerFilter(p.get("filter"));
  const sort = p.get("sort");
  const page = Number(p.get("page"));
  const size = Number(p.get("size"));
  return {
    q: p.get("q") ?? "",
    status,
    entity: customerEntityFor(status, p.get("entity")),
    sort: sort === "name" ? "name" : "joined",
    page: Number.isInteger(page) && page > 0 ? page : 1,
    pageSize: isPageSize(size) ? size : DEFAULT_PAGE_SIZE,
  };
}

function writeState(s: ListState) {
  const p = new URLSearchParams();
  if (s.q) p.set("q", s.q);
  if (s.status !== "all") p.set("filter", s.status);
  const entity = customerEntityFor(s.status, s.entity);
  if (entity) p.set("entity", entity);
  if (s.sort !== "joined") p.set("sort", s.sort);
  if (s.page !== 1) p.set("page", String(s.page));
  if (s.pageSize !== DEFAULT_PAGE_SIZE) p.set("size", String(s.pageSize));
  const qs = p.toString();
  window.history.replaceState(null, "", qs ? `?${qs}` : window.location.pathname);
}

// `useSearchParams` needs a Suspense boundary above it, or the build bails out
// of prerendering the whole route.
export default function CustomersPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading customers…
        </div>
      }
    >
      <CustomersList />
    </Suspense>
  );
}

function CustomersList() {
  const { api, currentStaff } = useWorkspace();
  const timezone = useStudioZone();
  const { entities } = useEntities();
  const isAdmin = runsStudio(currentStaff?.role);
  const searchParams = useSearchParams();
  // Read once: afterwards the list owns its position and writes it back.
  const [state, setState] = useState<ListState>(() => readState(searchParams.toString()));
  // What is typed, ahead of the debounced `state.q` the backend is asked for.
  const [query, setQuery] = useState(state.q);
  const [result, setResult] = useState<ApiClientPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  // Only the newest request may paint: a slow page-3 response must not land on
  // top of the page-4 one the admin has already moved to.
  const requestSeq = useRef(0);

  // Anything but a page move starts again at page one — page 12 of a search
  // that now has two pages is an empty screen.
  const update = useCallback((patch: Partial<ListState>) => {
    setState((s) => ({ ...s, ...patch, page: patch.page ?? 1 }));
  }, []);

  // Mirror the position into the address bar after commit, not inside the
  // updater: Next patches `replaceState` to update its Router, and updaters
  // run during render.
  useEffect(() => {
    writeState(state);
  }, [state]);

  // Debounce the search box into the list state.
  useEffect(() => {
    if (query.trim() === state.q) return;
    const t = setTimeout(() => update({ q: query.trim() }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query, state, update]);

  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<ApiClientPage>("/portal/admin/clients", {
        q: state.q || undefined,
        filter: state.status === "all" ? undefined : state.status,
        entity: customerEntityFor(state.status, state.entity) || undefined,
        sort: state.sort,
        page: state.page,
        page_size: state.pageSize,
        // Blocked clients are filtered out server-side unless asked for.
        include_deleted: isAdmin ? "true" : undefined,
      });
      if (seq !== requestSeq.current) return;
      setResult(res);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setError(err instanceof ApiError ? `HTTP ${err.status}` : "Network error");
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [api, state, isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  async function accessAsClient(clientId: string) {
    if (!api) return;
    try {
      const res = await api.post<{
        token: string;
        grant: string;
        fe_client_url: string;
      }>(`/portal/admin/clients/${clientId}/impersonate`, {});
      window.open(res.fe_client_url, "_blank", "noopener");
    } catch (err) {
      const reason = err instanceof ApiError ? (err.body as { error?: string } | null)?.error : undefined;
      if (reason === "client_blocked") {
        toast.error("This customer is blocked. Restore them to impersonate.");
      } else if (err instanceof ApiError && err.status === 422) {
        toast.error("This customer hasn't activated their account yet.");
      } else if (err instanceof ApiError && err.status === 403) {
        toast.error("Only admins can impersonate.");
      } else {
        toast.error("Failed to start impersonation.");
      }
    }
  }

  const { status, page, pageSize } = state;
  const showTrials = status === "trials";
  const rows = result?.clients ?? [];
  const total = result?.total ?? 0;

  return (
    <div>
      <PageHeader
        title="Customers"
        description="Members who self-registered via the customer app, were added here, or were imported. Open one to see their packages, bookings and payments."
        actions={
          <Button onClick={() => setAddOpen(true)}>
            <Plus className="h-4 w-4" /> Customer
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="relative w-full sm:max-w-md sm:flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <Input
            type="search"
            placeholder="Search by name, email or phone…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="pl-9"
            aria-label="Search customers"
          />
        </div>
        {/* A thumb-sized row on a phone: scrolls sideways rather than wrapping
            one chip onto a line of its own. */}
        <div
          role="group"
          aria-label="Filter customers"
          className="-mx-1 flex max-w-full gap-1.5 overflow-x-auto px-1 text-xs [scrollbar-width:none]"
        >
          {((isAdmin
            ? ["all", "active", "trials", "blocked", "no_email", "bouncing"]
            : ["all", "active", "trials"]) as StatusFilter[]).map((s) => (
            <button
              key={s}
              ref={status === s ? showChip : undefined}
              type="button"
              aria-pressed={status === s}
              onClick={() => update({ status: s, entity: customerEntityFor(s, state.entity) })}
              className={`h-9 shrink-0 rounded-full border px-3.5 font-medium capitalize transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:h-8 ${
                status === s
                  ? "border-accent bg-accent text-white"
                  : "border-border bg-card text-muted hover:bg-paper hover:text-ink"
              }`}
            >
              {CUSTOMER_FILTER_LABEL[s]}
            </button>
          ))}
        </div>
        {showCustomerEntityFilter(status, entities.length) && (
          <Select
            value={entities.some((e) => e.id === state.entity) ? state.entity : ""}
            onChange={(e) => update({ entity: e.target.value })}
            className="h-9 w-auto py-1 text-xs sm:h-8"
            aria-label="Filter trials by entity"
          >
            <option value="">All entities</option>
            {entities.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </Select>
        )}
        <div className="flex w-full items-center gap-3 sm:ml-auto sm:w-auto">
          <Select
            value={state.sort}
            onChange={(e) => update({ sort: e.target.value as SortKey })}
            className="h-9 w-auto py-1 text-xs sm:h-8"
            aria-label="Sort customers"
          >
            <option value="joined">Newest first</option>
            <option value="name">Name A–Z</option>
          </Select>
          <span className="ml-auto text-xs tabular-nums text-muted" aria-live="polite">
            {result ? `${total.toLocaleString()} customer${total === 1 ? "" : "s"}` : ""}
          </span>
        </div>
      </div>

      {showTrials && result?.funnel && !error && (
        <TrialFunnel
          funnel={result.funnel}
          entityName={
            showCustomerEntityFilter(status, entities.length)
              ? (entities.find((e) => e.id === state.entity)?.name ?? null)
              : null
          }
        />
      )}

      <div className="rounded-xl border border-border bg-card shadow-soft">
        {loading && !result ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading customers…
          </div>
        ) : error ? (
          <LoadFailure what="the customers" onRetry={load} className="py-12" />
        ) : (
          // Dimmed rather than blanked while the next page loads, so the pager
          // does not jump under the admin's cursor.
          <div className={loading ? "opacity-60 transition-opacity" : "transition-opacity"}>
            {/* Mobile cards */}
            <ul className="divide-y divide-border sm:hidden">
              {rows.map((c) => (
                <li key={c.id} className="flex items-center gap-2 pr-3 hover:bg-paper">
                  <Link
                    href={`/admin/customers/${c.id}`}
                    className="flex min-w-0 flex-1 items-start gap-3 py-3.5 pl-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                  >
                    <Avatar name={c.name} src={c.photo_url} size={36} />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-ink">{c.name}</span>
                        <span className="shrink-0">
                          <StatusCell client={c} showTrials={showTrials} />
                        </span>
                      </div>
                      <div className="truncate text-xs text-muted">{c.email}</div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
                        <span className="tabular-nums">{c.phone || "—"}</span>
                        {showTrials && (
                          <span className={c.attended === 0 ? "text-warning-ink" : undefined}>
                            {c.attended} attended
                          </span>
                        )}
                        <span>
                          {showTrials ? trialStarted(timezone, c) : formatDate(timezone, c.joined_at, "d MMM yyyy")}
                        </span>
                      </div>
                    </div>
                  </Link>
                  {isAdmin && !c.deleted_at && (
                    <Button
                      variant="secondary"
                      size="icon"
                      onClick={() => void accessAsClient(c.id)}
                      aria-label={`Access as ${c.name}`}
                      title="Access as this customer"
                    >
                      <KeyRound className="h-4 w-4" />
                    </Button>
                  )}
                </li>
              ))}
            </ul>

            {/* Desktop table */}
            <div className="hidden overflow-x-auto sm:block">
              {/* Tablet width still needs the scroll: min-w gives the wrapper
                  something to scroll rather than crushing the columns. */}
              <table className="w-full min-w-[720px]">
                <thead className="bg-paper">
                  <tr className="text-left text-xs uppercase tracking-wider text-muted">
                    <th className="px-5 py-3 font-medium">Customer</th>
                    <th className="px-5 py-3 font-medium">Phone</th>
                    <th className="px-5 py-3 font-medium">
                      {showTrials ? "Trial started" : "Joined"}
                    </th>
                    {showTrials && <th className="px-5 py-3 font-medium">Attended</th>}
                    <th className="px-5 py-3 font-medium">Status</th>
                    {isAdmin && <th className="px-5 py-3 font-medium" />}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((c) => (
                    <tr key={c.id} className="hover:bg-paper">
                      <td className="px-5 py-3">
                        <Link
                          href={`/admin/customers/${c.id}`}
                          className="flex min-w-0 max-w-[22rem] items-center gap-3 rounded-md hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <Avatar name={c.name} src={c.photo_url} size={32} />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-ink">{c.name}</div>
                            <div className="truncate text-xs text-muted" title={c.email}>
                              {c.email}
                            </div>
                          </div>
                        </Link>
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 text-sm tabular-nums text-muted">
                        {c.phone || "—"}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 text-sm text-muted">
                        {showTrials ? trialStarted(timezone, c) : formatDate(timezone, c.joined_at, "d MMM yyyy")}
                      </td>
                      {showTrials && (
                        <td
                          className={`px-5 py-3 text-sm tabular-nums ${
                            c.attended === 0 ? "text-warning-ink" : "text-ink"
                          }`}
                        >
                          {c.attended}
                        </td>
                      )}
                      <td className="px-5 py-3">
                        <StatusCell client={c} showTrials={showTrials} />
                      </td>
                      {isAdmin && (
                        <td className="px-5 py-3 text-right">
                          {!c.deleted_at && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                void accessAsClient(c.id);
                              }}
                              className="ml-auto"
                            >
                              <KeyRound className="h-3.5 w-3.5" /> Access
                            </Button>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {rows.length === 0 && (
              <div className="px-4 py-12 text-center text-sm text-muted">
                {total > 0 ? (
                  "Nothing on this page."
                ) : state.q || status !== "all" ? (
                  <>
                    No customers match.
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-1"
                      onClick={() => {
                        setQuery("");
                        update({ q: "", status: "all" });
                      }}
                    >
                      Clear search and filter
                    </Button>
                  </>
                ) : (
                  "No customers yet. Add one, or they appear here when they sign up."
                )}
              </div>
            )}

            <Pagination
              page={page}
              pageSize={pageSize}
              total={total}
              loading={loading}
              noun="customers"
              onPageChange={(n) => update({ page: n })}
              onPageSizeChange={(n) => update({ pageSize: n })}
            />
          </div>
        )}
      </div>

      <AddClientDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        onCreated={() => {
          setAddOpen(false);
          void load();
        }}
      />
    </div>
  );
}

function StatusCell({ client: c, showTrials }: { client: ApiClient; showTrials: boolean }) {
  const timezone = useStudioZone();
  if (c.deleted_at) return <Badge tone="error">Blocked</Badge>;
  if (c.email_problem) {
    return (
      <Badge tone="warning">
        {EMAIL_PROBLEM_LABEL[c.email_problem.status]} {formatDate(timezone, c.email_problem.at, "d MMM")}
      </Badge>
    );
  }
  if (showTrials) {
    return (
      <Badge tone={c.converted ? "sage" : "warning"}>
        {c.converted ? "Converted" : "Follow up"}
      </Badge>
    );
  }
  return <Badge tone="sage">Active</Badge>;
}

/**
 * The trial funnel over every member the Trials filter matches — bought,
 * turned up, converted. Counted by the backend across all pages, so a number
 * here never depends on how many rows are on screen.
 */
function TrialFunnel({ funnel, entityName }: { funnel: ApiFunnel; entityName: string | null }) {
  const copy = trialFunnelCopy(entityName);
  const steps = [
    { label: "Bought a trial", value: funnel.trials },
    { label: "Attended their trial", value: funnel.attended },
    { label: "Converted", value: funnel.converted, hint: copy.convertedHint },
  ];
  return (
    <div className="mb-4">
      {copy.heading && <h2 className="mb-2 text-sm font-medium text-ink">{copy.heading}</h2>}
      <div className="grid gap-2 sm:grid-cols-3">
      {steps.map((s) => (
        <div key={s.label} className="rounded-xl border border-border bg-card p-3 shadow-soft">
          <div className="text-xs text-muted">{s.label}</div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="text-lg font-semibold tabular-nums text-ink">
              {s.value.toLocaleString()}
            </span>
            {/* Share of trials, not of the previous step — an owner asks "how
                many of the people who tried", never "how many of the ones who
                turned up". */}
            {funnel.trials > 0 && s.value !== funnel.trials && (
              <span className="text-xs text-muted tabular-nums">
                {Math.round((s.value / funnel.trials) * 100)}%
              </span>
            )}
          </div>
          {s.hint && <div className="mt-0.5 text-xs leading-tight text-muted">{s.hint}</div>}
        </div>
      ))}
      </div>
    </div>
  );
}

type Gender = Exclude<ClientGender, "non_binary">;

/** The backend's cap on a member's name (`POST /portal/admin/clients`). */
const NAME_MAX = 160;

/** The member's own sign-up asks these three, so a member added here is asked the same. */
const GENDERS: { value: Gender; label: string }[] = [
  { value: "female", label: "Female" },
  { value: "male", label: "Male" },
  { value: "prefer_not_to_say", label: "Prefer not to say" },
];

/**
 * Add a member with the details sign-up asks for. "Email them an invite" is on
 * by default; off, the studio tells the member itself, and their first sign-in
 * mails them the set-password link all the same.
 */
function AddClientDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const { api } = useWorkspace();
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState<string | undefined>(undefined);
  const [gender, setGender] = useState<Gender | "">("");
  const [sendInvite, setSendInvite] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset fields whenever the dialog opens.
  useEffect(() => {
    if (open) {
      setFirstName("");
      setLastName("");
      setEmail("");
      setPhone(undefined);
      setGender("");
      setSendInvite(true);
      setError(null);
    }
  }, [open]);

  async function handleSubmit() {
    if (!api) return;
    if (!firstName.trim() || !lastName.trim()) return setError("First and last name are required.");
    const name = `${firstName.trim()} ${lastName.trim()}`;
    if (name.length > NAME_MAX) return setError(`The full name can be at most ${NAME_MAX} characters.`);
    if (!email.trim()) return setError("Email is required.");
    if (!phone || !isValidPhoneNumber(phone)) return setError("Enter a valid phone number.");
    if (!gender) return setError("Choose a gender, or “Prefer not to say”.");
    setError(null);
    setSaving(true);
    try {
      await api.post("/portal/admin/clients", {
        name,
        email: email.trim(),
        phone,
        gender,
        send_invite: sendInvite,
      });
      toast.success(
        sendInvite ? "Customer created — an invite email has been sent." : "Customer created — no email sent.",
      );
      onCreated();
    } catch (err) {
      const msg = addCustomerError(err);
      setError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add customer"
      busy={saving}
      description="Creates the member's account. They set their own password the first time they sign in."
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="client-first-name">First name</Label>
            <Input
              id="client-first-name"
              autoComplete="off"
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              placeholder="e.g. Aisha"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="client-last-name">Last name</Label>
            <Input
              id="client-last-name"
              autoComplete="off"
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              placeholder="e.g. Tan"
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="client-email">Email</Label>
          <Input
            id="client-email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="e.g. aisha@example.com"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="client-phone">Phone</Label>
          <PhoneInput
            id="client-phone"
            international
            defaultCountry="SG"
            value={phone}
            onChange={setPhone}
            inputComponent={Input}
            className="flex items-center gap-2"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="client-gender">Gender</Label>
          <Select
            id="client-gender"
            value={gender}
            onChange={(e) => setGender(e.target.value as Gender | "")}
          >
            <option value="" disabled>
              Choose…
            </option>
            {GENDERS.map((g) => (
              <option key={g.value} value={g.value}>
                {g.label}
              </option>
            ))}
          </Select>
        </div>
        <label className="flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={sendInvite}
            onChange={(e) => setSendInvite(e.target.checked)}
          />
          <span>
            <span className="font-medium text-ink">Email them an invite</span>
            <span className="block text-xs text-muted">
              {sendInvite
                ? "They get a welcome email with a link to sign in."
                : "Nothing is emailed. When they sign in with this email, we'll send them a link to set a password."}
            </span>
          </span>
        </label>
        {error && (
          <div className="rounded-md border border-error/30 bg-error/10 px-3 py-2 text-sm text-error">
            {error}
          </div>
        )}
      </div>

      <DialogFooter>
        <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
          Cancel
        </Button>
        <Button onClick={handleSubmit} disabled={saving}>
          {saving ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> Creating…
            </>
          ) : (
            <>
              <Plus className="h-4 w-4" /> Add customer
            </>
          )}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
