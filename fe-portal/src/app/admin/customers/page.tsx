"use client";
import { LoadFailure } from "@/components/ui/load-failure";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Search, Plus, Loader2, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { Link } from "@/components/ui/link";
import {
  Avatar,
  Badge,
  Button,
  DEFAULT_PAGE_SIZE,
  Input,
  isPageSize,
  PageHeader,
  Pagination,
  Select,
} from "@/components/ui";
import { runsStudio } from "@/lib/staff-role";
import { useStudioZone } from "@/components/brand/brand-provider";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError } from "@/lib/api";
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
import { reportError } from "@/lib/report-error";
import { useBusy } from "@/lib/use-busy";
import { useEntities } from "@/lib/use-entities";

const loadAddClientDialog = () => import("@/components/clients/add-client-dialog").then((m) => m.AddClientDialog);
/** Ahead of the press. One that fails is nobody's business yet: the press asks again, and says so. */
const fetchAddClientDialog = () => void loadAddClientDialog().catch(() => {});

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
  // Moved on to empty the search box: a new box starts from `state.q`.
  const [searchBox, setSearchBox] = useState(0);
  const [result, setResult] = useState<ApiClientPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The Add customer dialog, once its script is here, and whether it is open.
  const [AddClientDialog, setAddClientDialog] = useState<Awaited<ReturnType<typeof loadAddClientDialog>> | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [openingAdd, openAdd] = useBusy();
  const addButton = useRef<HTMLButtonElement>(null);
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

  const search = useCallback((q: string) => update({ q }), [update]);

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

  // Opened only once its script has arrived, so a failure costs a toast and not
  // the page. The next press fetches it afresh.
  const openAddClientDialog = () =>
    openAdd(async () => {
      try {
        const dialog = await loadAddClientDialog();
        setAddClientDialog(() => dialog);
        setAddOpen(true);
      } catch (err) {
        reportError(err, { scope: "add-customer-dialog" });
        // The toast lies over the button, so it carries the next try itself. The
        // button takes the focus first, for the dialog to give back on closing.
        toast.error("The form didn’t open. Check your connection and try again.", {
          action: {
            label: "Try again",
            onClick: () => {
              addButton.current?.focus();
              void openAddClientDialog();
            },
          },
        });
      }
    });

  const { status, page, pageSize } = state;
  const showTrials = status === "trials";
  const rows = result?.clients ?? [];
  const total = result?.total ?? 0;

  return (
    <div>
      <PageHeader
        title="Customers"
        actions={
          <Button
            ref={addButton}
            onClick={() => void openAddClientDialog()}
            // Not `disabled`, which would take the focus the dialog gives back
            // on closing; `useBusy` ignores a second press.
            aria-busy={openingAdd}
            // About to be pressed: have the dialog here by the time it is.
            onPointerEnter={fetchAddClientDialog}
            onFocus={fetchAddClientDialog}
          >
            {openingAdd ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Customer
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <SearchBox key={searchBox} q={state.q} onSearch={search} />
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
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="min-w-0 break-words font-medium text-ink">{c.name}</span>
                        <span className="shrink-0">
                          <StatusCell client={c} showTrials={showTrials} />
                        </span>
                      </div>
                      <div className="break-words text-xs text-muted">{c.email}</div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
                        <span className="tabular-nums">{c.phone || "—"}</span>
                        {showTrials && (
                          <span className={c.attended === 0 ? "text-warning-ink" : undefined}>
                            {c.attended} attended
                          </span>
                        )}
                        <span>
                          {/* Its column says which date it is; here the line has to. */}
                          {showTrials
                            ? `Trial ${trialStarted(timezone, c)}`
                            : `Joined ${formatDate(timezone, c.joined_at, "d MMM yyyy")}`}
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
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted">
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
                          className="flex min-w-0 max-w-[22rem] items-center gap-3 2xl:max-w-[36rem] rounded-md hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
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
                        setSearchBox((n) => n + 1);
                        update({ q: "", status: "all" });
                      }}
                    >
                      Clear search and filter
                    </Button>
                  </>
                ) : (
                  "No customers yet."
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

      {addOpen && AddClientDialog && (
        <AddClientDialog
          open
          onOpenChange={setAddOpen}
          onCreated={() => {
            setAddOpen(false);
            void load();
          }}
        />
      )}
    </div>
  );
}

/**
 * What is typed, ahead of the debounced `q` the backend is asked for. It holds
 * the typing itself, so a keystroke draws this box and not the whole list.
 */
function SearchBox({ q, onSearch }: { q: string; onSearch: (q: string) => void }) {
  const [query, setQuery] = useState(q);
  useEffect(() => {
    if (query.trim() === q) return;
    const t = setTimeout(() => onSearch(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query, q, onSearch]);
  return (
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

