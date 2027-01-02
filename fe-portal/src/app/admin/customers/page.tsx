"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  ActionsHead,
  Avatar,
  Button,
  Cell,
  ColumnHead,
  ContentLoading,
  DataTable,
  DEFAULT_PAGE_SIZE,
  Figures,
  FilterBar,
  FilterSelect,
  isPageSize,
  ListCount,
  LoadFailure,
  namedOptions,
  NARROW,
  PageHeader,
  Pagination,
  PRESSED,
  RowAction,
  RowActions,
  RowLink,
  SearchField,
  StatusTag,
  TableCard,
  TableHead,
  TableRow,
  WIDE,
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
import { answeredElsewhere } from "@/lib/failed-read";
import { reportError } from "@/lib/report-error";
import { useBusy } from "@/lib/use-busy";
import { useEntities } from "@/lib/use-entities";
import { cn } from "@/lib/utils";

const loadAddClientDialog = () => import("@/components/clients/add-client-dialog").then((m) => m.AddClientDialog);
/** Ahead of the press. One that fails is nobody's business yet: the press asks again, and says so. */
const fetchAddClientDialog = () => void loadAddClientDialog().catch(() => {});

type SortKey = "joined" | "name";

const SORT_OPTIONS = [
  { value: "joined", label: "Newest first" },
  { value: "name", label: "Name A to Z" },
];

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
  status: CustomerFilter;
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
    <Suspense fallback={<ContentLoading label="Loading the customers" />}>
      <CustomersList />
    </Suspense>
  );
}

function CustomersList() {
  const { api, currentStaff } = useWorkspace();
  const isAdmin = runsStudio(currentStaff?.role);
  const searchParams = useSearchParams();
  // Read at first, and again when something else changes it: Back, or a link to
  // this page followed on it. Otherwise the list owns its position and writes it back.
  const [state, setState] = useState<ListState>(() => readState(searchParams.toString()));
  // Only Trials is narrowed by Entity.
  const { entities } = useEntities("admin", { enabled: state.status === "trials" });
  /** What was last read, and the request it answers. */
  const [result, setResult] = useState<{ asked: string; page: ApiClientPage } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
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
  const written = useRef<string | null>(null);
  useEffect(() => {
    writeState(state);
    written.current = window.location.search;
  }, [state]);
  // Our own writes come back round as `searchParams`, some after the next: the
  // address bar is what says whether anybody else has written since.
  useEffect(() => {
    const search = window.location.search;
    if (written.current === null || search === written.current) return;
    setState(readState(search));
  }, [searchParams]);

  const search = useCallback((q: string) => update({ q }), [update]);

  const query = {
    q: state.q.trim() || undefined,
    filter: state.status === "all" ? undefined : state.status,
    entity: customerEntityFor(state.status, state.entity) || undefined,
    sort: state.sort,
    page: state.page,
    page_size: state.pageSize,
    // Blocked clients are filtered out server-side unless asked for.
    include_deleted: isAdmin ? "true" : undefined,
  };
  const asked = JSON.stringify(query);

  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setFailed(false);
    try {
      const page = await api.get<ApiClientPage>("/portal/admin/clients", JSON.parse(asked));
      if (seq !== requestSeq.current) return;
      setResult({ asked, page });
      setLoading(false);
    } catch (err) {
      if (seq !== requestSeq.current || answeredElsewhere(err)) return;
      setFailed(true);
      setLoading(false);
    }
  }, [api, asked]);

  useEffect(() => {
    void load();
  }, [load]);

  const [openingApp, openApp] = useBusy();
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
        toast.error("This customer is blocked. Unblock them to open their app.");
      } else if (err instanceof ApiError && err.status === 422) {
        toast.error("This customer hasn't activated their account yet.");
      } else if (err instanceof ApiError && err.status === 403) {
        toast.error("Only admins can open a customer's app.");
      } else {
        toast.error("Their app didn't open. Try again.");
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
  const showEntity = showCustomerEntityFilter(status, entities.length);
  // A failure leaves only what answers this same request standing.
  const shown = result && (!failed || result.asked === asked) ? result.page : null;
  const rows = shown?.clients ?? [];
  const total = shown?.total ?? 0;
  const filtered = state.q.trim() !== "" || status !== "all";
  const filters: CustomerFilter[] = isAdmin
    ? ["all", "active", "trials", "blocked", "no_email", "bouncing"]
    : ["all", "active", "trials"];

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
            Add customer
          </Button>
        }
      />

      <FilterBar
        on={(status !== "all" ? 1 : 0) + (showEntity && state.entity ? 1 : 0)}
        search={
          <SearchField label="Search customers" placeholder="Search name, email or phone" value={state.q} onSearch={search} />
        }
      >
        <FilterSelect
          label="Filter customers"
          rest="all"
          value={status}
          onChange={(s) => update({ status: s as CustomerFilter, entity: customerEntityFor(s as CustomerFilter, state.entity) })}
          options={filters.map((s) => ({ value: s, label: CUSTOMER_FILTER_LABEL[s] }))}
        />
        {showEntity ? (
          <FilterSelect
            label="Filter trials by entity"
            value={entities.some((e) => e.id === state.entity) ? state.entity : ""}
            onChange={(entity) => update({ entity })}
            options={[{ value: "", label: "All entities" }, ...namedOptions(entities)]}
          />
        ) : null}
        {/* The headings sort, where there are headings and one for each order. */}
        <div className={showTrials ? undefined : "md:hidden"}>
          <FilterSelect
            label="Sort customers"
            rest={state.sort}
            value={state.sort}
            onChange={(sort) => update({ sort: sort as SortKey })}
            options={SORT_OPTIONS}
          />
        </div>
      </FilterBar>
      <div className="my-2">
        <ListCount onClear={filtered ? () => update({ q: "", status: "all", entity: "" }) : undefined}>
          {shown && <span>{total === 1 ? "1 customer" : `${total.toLocaleString()} customers`}</span>}
        </ListCount>
      </div>

      {showTrials && shown?.funnel && (
        <TrialFunnel
          funnel={shown.funnel}
          entityName={showEntity ? (entities.find((e) => e.id === state.entity)?.name ?? null) : null}
        />
      )}

      {failed && shown && (
        <LoadFailure what="the customers" variant="inline" detail="Showing what loaded earlier." onRetry={load} className="mb-4" />
      )}
      {!shown ? (
        failed ? (
          <TableCard>
            <LoadFailure what="the customers" onRetry={load} />
          </TableCard>
        ) : (
          <ContentLoading label="Loading the customers" />
        )
      ) : (
        <TableCard>
          {/* Dimmed rather than blanked while the next page loads, so the pager
              does not jump under the admin's cursor. */}
          <div className={cn("transition-opacity", loading && "opacity-60")}>
            {rows.length === 0 ? (
              <p className="px-6 py-6 text-center md:py-10 text-sm text-muted">
                {total > 0 ? "Nothing on this page." : filtered ? "Nothing matches these filters." : "No customers yet."}
              </p>
            ) : (
              <CustomerTable
                rows={rows}
                trials={showTrials}
                sort={state.sort}
                onSort={(sort) => update({ sort })}
                onOpenApp={isAdmin ? (c) => void openApp(() => accessAsClient(c.id)) : undefined}
                openingApp={openingApp}
              />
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
        </TableCard>
      )}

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

const COLUMNS = {
  all: {
    admin: "@[640px]:grid-cols-[minmax(0,1fr)_8.5rem_7rem_8rem]",
    other: "@[640px]:grid-cols-[minmax(0,1fr)_8.5rem_7rem]",
  },
  trials: {
    admin:
      "@[640px]:grid-cols-[minmax(0,1fr)_6rem_4.5rem_6rem_8rem] @[900px]:grid-cols-[minmax(0,1fr)_8.5rem_7rem_5rem_7rem_8rem]",
    other: "@[640px]:grid-cols-[minmax(0,1fr)_6rem_4.5rem_6rem] @[900px]:grid-cols-[minmax(0,1fr)_8.5rem_7rem_5rem_7rem]",
  },
};

function CustomerTable({
  rows,
  trials,
  sort,
  onSort,
  onOpenApp,
  openingApp,
}: {
  rows: ApiClient[];
  /** The Trials filter is on: when each trial started, and what came of it. */
  trials: boolean;
  sort: SortKey;
  onSort: (sort: SortKey) => void;
  /** Left out for staff who may not. */
  onOpenApp?: (c: ApiClient) => void;
  openingApp: boolean;
}) {
  const timezone = useStudioZone();
  const day = (iso: string | null) => (iso ? formatDate(timezone, iso, "d MMM yyyy") : "–");
  const columns = COLUMNS[trials ? "trials" : "all"][onOpenApp ? "admin" : "other"];
  // Trials has more columns, so a tablet reads the phone under the email.
  const phoneColumn = trials ? "hidden @[900px]:block" : WIDE;
  const phoneLine = trials ? "@[900px]:hidden" : NARROW;
  return (
    <DataTable label="Customers">
      <TableHead columns={columns}>
        <ColumnHead sorted={sort === "name" ? "ascending" : "none"} onSort={() => onSort("name")}>
          Customer
        </ColumnHead>
        <ColumnHead className={trials ? "hidden @[900px]:flex" : undefined}>Phone</ColumnHead>
        {trials ? (
          <>
            <ColumnHead>Trial started</ColumnHead>
            <ColumnHead end>Attended</ColumnHead>
            <ColumnHead>Status</ColumnHead>
          </>
        ) : (
          <ColumnHead sorted={sort === "joined" ? "descending" : "none"} onSort={() => onSort("joined")}>
            Joined
          </ColumnHead>
        )}
        {onOpenApp && <ActionsHead />}
      </TableHead>
      {rows.map((c) => (
        <TableRow key={c.id} columns={columns} className={cn(PRESSED, "items-center")}>
          <Cell className="flex items-center gap-3">
            <Avatar name={c.name} src={c.photo_url} size={36} className="max-md:self-start" />
            <div className="min-w-0">
              <RowLink href={`/admin/customers/${c.id}`} className="block">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="min-w-0 break-words">{c.name}</span>
                  <Exception client={c} />
                </span>
                <span className="block break-words text-xs font-normal text-muted">{c.email}</span>
              </RowLink>
              {c.phone && <p className={cn(phoneLine, "text-xs tabular-nums text-muted")}>{c.phone}</p>}
              <p className={cn(NARROW, "text-xs text-muted")}>
                {trials ? (
                  <>
                    <span className={c.attended === 0 ? "text-warning-ink" : undefined}>{c.attended} attended</span>, trial{" "}
                    {day(c.trial_started_at)}
                  </>
                ) : (
                  `Joined ${day(c.joined_at)}`
                )}
              </p>
            </div>
          </Cell>
          <Cell className={cn(phoneColumn, "tabular-nums text-muted")}>{c.phone || "–"}</Cell>
          <Cell className={cn(WIDE, "text-muted")}>{day(trials ? c.trial_started_at : c.joined_at)}</Cell>
          {trials && (
            <>
              <Cell end className={cn(WIDE, c.attended === 0 && "text-warning-ink")}>
                {c.attended}
              </Cell>
              {/* One that is blocked has nobody to follow up. */}
              <Cell className="max-md:self-start">
                {c.deleted_at ? <span className={WIDE}>–</span> : <StatusTag status={c.converted ? "converted" : "followUp"} />}
              </Cell>
            </>
          )}
          {onOpenApp &&
            (c.deleted_at ? (
              <Cell className={WIDE} />
            ) : (
              <RowActions>
                <RowAction
                  disabled={openingApp}
                  onClick={() => onOpenApp(c)}
                  aria-label={`Open their app, as ${c.name}`}
                  title="Opens the member app, signed in as this customer"
                >
                  Open their app
                </RowAction>
              </RowActions>
            ))}
        </TableRow>
      ))}
    </DataTable>
  );
}

/** What sets this customer apart from the rest, beside their name. */
function Exception({ client: c }: { client: ApiClient }) {
  const timezone = useStudioZone();
  if (c.deleted_at) return <StatusTag status="blocked" />;
  if (!c.email_problem) return null;
  return (
    <StatusTag
      status="emailBouncing"
      label={`${EMAIL_PROBLEM_LABEL[c.email_problem.status]} ${formatDate(timezone, c.email_problem.at, "d MMM")}`}
    />
  );
}

/**
 * The trial funnel over every member the Trials filter matches — bought,
 * turned up, converted. Counted by the backend across all pages, so a number
 * here never depends on how many rows are on screen.
 */
function TrialFunnel({ funnel, entityName }: { funnel: ApiFunnel; entityName: string | null }) {
  const copy = trialFunnelCopy(entityName);
  // Share of trials, not of the previous step — an owner asks "how many of the
  // people who tried", never "how many of the ones who turned up".
  const withShare = (n: number) =>
    funnel.trials > 0 && n !== funnel.trials
      ? `${n.toLocaleString()} (${Math.round((n / funnel.trials) * 100)}%)`
      : n.toLocaleString();
  return (
    <section aria-label="Trials" className="mb-4 md:mb-5">
      {copy.heading && <h2 className="mb-2 text-sm font-semibold text-ink">{copy.heading}</h2>}
      <Figures
        items={[
          { label: "Bought a trial", value: funnel.trials.toLocaleString() },
          { label: "Attended their trial", value: withShare(funnel.attended) },
          { label: "Converted", value: withShare(funnel.converted) },
        ]}
      />
      <p className="mt-1 text-xs text-muted">
        Converted: {copy.convertedHint[0].toLowerCase()}
        {copy.convertedHint.slice(1)}
      </p>
    </section>
  );
}
