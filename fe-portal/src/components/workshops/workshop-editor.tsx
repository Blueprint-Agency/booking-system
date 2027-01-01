"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Save, Ban, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button, FormSection, Input, Label, LoadFailure, PageHeader, StatusBadge } from "@/components/ui";
import { answeredElsewhere } from "@/lib/failed-read";
import { WorkshopDaysEditor, newDay } from "./workshop-days-editor";
import { WorkshopTiersEditor } from "./workshop-tiers-editor";
import { AdminWorkshopAttendees } from "./workshop-attendee-list";
import { PromotionsEditor } from "@/components/packages/promotions-editor";
import { useWorkspace } from "@/lib/workspace-context";
import { ApiError, type Api } from "@/lib/api";
import {
  fetchActiveInstructors,
  fetchActiveLocations,
  fetchActiveRooms,
  type CatalogInstructor,
  type CatalogLocation,
  type CatalogRoom,
} from "@/lib/catalog";
import { useStudioZone } from "@/components/brand/brand-provider";
import { refusalMessage } from "@/lib/refusal-message";
import { dayFromApi, dayTimesOk, dayToApi, inferMode, PRICING_ANCHOR, workshopEnded } from "@/lib/workshop-form";
import type { Slot } from "@/lib/schedule";
import { workshopSaveError } from "@/lib/workshop-save-error";
import { defaultWorkshopLocationId } from "@/lib/workshop-location";
import { InstructorOption, useInstructorsOnLeaveOver } from "@/components/schedule/instructor-leave";
import { PayInput } from "@/components/schedule/pay-input";
import { payOrNull, payProblem, rosterEdit, type RosterDraft } from "@/lib/pay";
import { WORKSHOP_CANCEL_CONFIRM } from "@/lib/workshop-cancel";
import { sameValue } from "@/lib/unsaved-changes";
import { useBusy } from "@/lib/use-busy";
import { useUnsavedChanges } from "@/lib/use-unsaved-changes";
import {
  hasPromotionOverlap,
  promotionFromApi,
  promotionToApiPayload,
  type ApiPromotion,
} from "@/lib/promotions";
import type { Workshop, WorkshopDay, WorkshopTier, Promotion } from "@/types";

type Mode = "range" | "individual";

interface Catalog {
  locations: CatalogLocation[];
  instructors: CatalogInstructor[];
  rooms: CatalogRoom[];
}

interface ApiWorkshopDetail {
  id: string;
  name: string;
  location_id: string;
  description_html: string | null;
  cover_r2_key: string | null;
  lifecycle: "active" | "cancelled";
  days: Array<{
    id: string;
    ord: number;
    room_id: string | null;
    starts_at: string;
    ends_at: string;
    capacity_online: number;
    capacity_waitlist: number;
    capacity_buffer: number;
  }>;
  tiers: Array<{
    id: string;
    name: string;
    description: string | null;
    regular_price_sgd: string;
    early_bird_price_sgd: string | null;
    early_bird_quota: number | null;
    early_bird_cutoff_at: string | null;
    ord: number;
    day_ids: string[];
  }>;
  main_instructor_id: string | null;
  main_instructor_pay_sgd?: number | null;
  supporting_instructor_ids: string[];
  supporting_instructors?: Array<{ instructor_id: string; pay_sgd: number | null }>;
  /** Back-compat: `[main, ...supporting]`. */
  instructor_ids: string[];
  promotions?: ApiPromotion[];
}

/** The form's instructors and their pay, as `rosterEdit` compares them. */
const rosterOf = (form: { mainInstructorId: string; mainPay: string; supporting: { id: string; pay: string }[] }): RosterDraft => ({
  mainInstructorId: form.mainInstructorId,
  mainPay: form.mainPay,
  supporting: form.supporting.map((s) => ({ instructorId: s.id, pay: s.pay })),
});

function scheduleBody(
  timezone: string,
  stored: { days: WorkshopDay[]; tiers: WorkshopTier[] },
  days: WorkshopDay[],
  tiers: WorkshopTier[],
) {
  const storedDayIds = new Set(stored.days.map((d) => d.id));
  const storedTierIds = new Set(stored.tiers.map((t) => t.id));
  return {
    days: [...days]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        id: storedDayIds.has(d.id) ? d.id : undefined,
        ref: d.id,
        room_id: d.roomId,
        ...dayToApi(timezone, d),
        capacity_online: d.capacity.onlineBooking,
        capacity_waitlist: d.capacity.waitlist,
        capacity_buffer: d.capacity.buffer,
      })),
    tiers: tiers.map((t) => ({
      id: storedTierIds.has(t.id) ? t.id : undefined,
      name: t.name,
      description: t.description || null,
      regular_price_sgd: String(t.priceSgd),
      early_bird_price_sgd: t.earlyBirdPriceSgd != null ? String(t.earlyBirdPriceSgd) : null,
      early_bird_quota: null,
      early_bird_cutoff_at: t.earlyBirdCutoffAt,
      day_refs: t.dayIds,
    })),
  };
}

function fromApiWorkshop(d: ApiWorkshopDetail, timezone: string): Workshop {
  const mainInstructorId = d.main_instructor_id ?? d.instructor_ids[0] ?? "";
  const supportingInstructorIds =
    d.supporting_instructor_ids ??
    d.instructor_ids.filter((id) => id !== mainInstructorId);
  const supportingInstructorPay: Record<string, number | null> = {};
  for (const s of d.supporting_instructors ?? []) {
    supportingInstructorPay[s.instructor_id] = s.pay_sgd;
  }
  return {
    id: d.id,
    name: d.name,
    locationId: d.location_id,
    mainInstructorId,
    supportingInstructorIds,
    instructorIds: mainInstructorId
      ? [mainInstructorId, ...supportingInstructorIds]
      : supportingInstructorIds,
    mainInstructorPaySgd: d.main_instructor_pay_sgd ?? null,
    supportingInstructorPay,
    descriptionHtml: d.description_html ?? "",
    days: d.days
      .slice()
      .sort((a, b) => a.ord - b.ord)
      .map((day) => {
        // `dayToApi` writes wall-clock time as the studio's, so it is read
        // back on the studio's clock too, whatever zone this browser is in.
        return {
          id: day.id,
          ...dayFromApi(timezone, day.starts_at, day.ends_at),
          roomId: day.room_id ?? "",
          capacity: {
            waitlist: day.capacity_waitlist,
            onlineBooking: day.capacity_online,
            buffer: day.capacity_buffer,
          },
          stored: { startsAt: day.starts_at, endsAt: day.ends_at },
        } satisfies WorkshopDay;
      }),
    tiers: d.tiers
      .slice()
      .sort((a, b) => a.ord - b.ord)
      .map((tier) => ({
        id: tier.id,
        workshopId: d.id,
        name: tier.name,
        description: tier.description ?? "",
        dayIds: tier.day_ids,
        priceSgd: Number(tier.regular_price_sgd),
        earlyBirdPriceSgd:
          tier.early_bird_price_sgd != null ? Number(tier.early_bird_price_sgd) : null,
        earlyBirdCutoffAt: tier.early_bird_cutoff_at,
      })),
    promotions: (d.promotions ?? []).map(promotionFromApi),
    lifecycle: d.lifecycle,
    cancelledAt: null,
    cancelledByStaffId: null,
  };
}

async function createWorkshop(
  api: Api,
  timezone: string,
  args: {
    name: string;
    locationId: string;
    descriptionHtml: string;
    mainInstructorId: string;
    /** null = Unpriced, priced later from Finance's Needs pay filter. */
    mainInstructorPaySgd: number | null;
    supportingInstructors: { instructor_id: string; pay_sgd: number | null }[];
    days: WorkshopDay[];
    tiers: WorkshopTier[];
    promotions: Promotion[];
  },
) {
  const created = await api.post<{ id: string }>("/portal/admin/workshops", {
    name: args.name,
    location_id: args.locationId,
    description_html: args.descriptionHtml || null,
    main_instructor_id: args.mainInstructorId,
    main_instructor_pay_sgd: args.mainInstructorPaySgd,
    supporting_instructors: args.supportingInstructors,
    image_r2_keys: [],
    ...scheduleBody(timezone, { days: [], tiers: [] }, args.days, args.tiers),
    promotions: args.promotions.map(promotionToApiPayload),
  });
  return created.id;
}

export function WorkshopEditor({
  initial,
  slot,
  back,
  onSave,
  onCancel,
}: {
  initial: Workshop | null;
  /** Slot picked off the timetable grid — seeds the workshop's first day. */
  slot?: Slot;
  /** The link above the title: where the page was opened from. */
  back: { href: string; label: string };
  onSave: (id: string) => void;
  onCancel: () => void;
}) {
  const { api, activeLocationId } = useWorkspace();
  const timezone = useStudioZone();
  const [catalog, setCatalog] = useState<Catalog>({
    locations: [],
    instructors: [],
    rooms: [],
  });

  const [name, setName] = useState(initial?.name ?? "");
  const [locationId, setLocationId] = useState(initial?.locationId ?? "");
  const [mainInstructorId, setMainInstructorId] = useState<string>(
    initial?.mainInstructorId ?? "",
  );
  const [supportingInstructorIds, setSupportingInstructorIds] = useState<string[]>(
    initial?.supportingInstructorIds ?? [],
  );
  const [mainPay, setMainPay] = useState(
    initial?.mainInstructorPaySgd == null ? "" : String(initial.mainInstructorPaySgd),
  );
  const [supportingPay, setSupportingPay] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const id of initial?.supportingInstructorIds ?? []) {
      const v = initial?.supportingInstructorPay?.[id];
      map[id] = v == null ? "" : String(v);
    }
    return map;
  });
  const [descriptionHtml, setDescriptionHtml] = useState(initial?.descriptionHtml ?? "");
  const [days, setDays] = useState<WorkshopDay[]>(
    initial?.days ??
      (slot
        ? [{ ...newDay(slot.date), startTime: slot.start, endTime: slot.end }]
        : []),
  );
  const [tiers, setTiers] = useState<WorkshopTier[]>(initial?.tiers ?? []);
  const [promotions, setPromotions] = useState<Promotion[]>(initial?.promotions ?? []);
  const [mode, setMode] = useState<Mode>(initial ? inferMode(initial.days) : "range");
  const [rangeStart, setRangeStart] = useState(
    initial?.days[0]?.date ?? slot?.date ?? "",
  );
  const [rangeEnd, setRangeEnd] = useState(
    initial?.days[initial.days.length - 1]?.date ?? slot?.date ?? "",
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [cancelling, runCancel] = useBusy();

  // The location the form picked for itself, once the locations had loaded.
  const [defaultLocationId, setDefaultLocationId] = useState("");
  const entered = {
    name,
    locationId,
    mainInstructorId,
    supporting: supportingInstructorIds.map((id) => ({ id, pay: supportingPay[id] ?? "" })),
    mainPay,
    descriptionHtml,
    days,
    rangeStart,
    rangeEnd,
    tiers,
    promotions,
  };
  const [opened] = useState(entered);
  const unsaved = useUnsavedChanges(
    !sameValue(entered, { ...opened, locationId: opened.locationId || defaultLocationId }),
  );

  const isEdit = !!initial;

  // Opened at its prices ("Edit prices"). The browser looked for the section
  // before the workshop had loaded, so it is brought into view here, and again
  // once the attendees above it have, unless the admin is already moving about.
  const pricing = useRef<HTMLDivElement>(null);
  const moving = useRef(false);
  const showPricing = useCallback(() => {
    if (!moving.current && window.location.hash === `#${PRICING_ANCHOR}`) pricing.current?.scrollIntoView();
  }, []);
  useEffect(() => {
    showPricing();
    const moved = () => (moving.current = true);
    const signs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    signs.forEach((sign) => window.addEventListener(sign, moved, { passive: true }));
    return () => signs.forEach((sign) => window.removeEventListener(sign, moved));
  }, [showPricing]);

  // The locations, instructors or rooms could not be read: the form says so
  // instead of drawing empty selects, "Unknown" coaches and "No rooms".
  const [catalogFailed, setCatalogFailed] = useState(false);
  // True once the catalog has been read, false again while a retry is in flight:
  // a workshop is not saved against locations, coaches and rooms it hasn't seen.
  const [catalogLoaded, setCatalogLoaded] = useState(false);

  const loadCatalog = useCallback(async () => {
    if (!api) return;
    setCatalogFailed(false);
    setCatalogLoaded(false);
    try {
      const [loc, ins, rm] = await Promise.all([
        fetchActiveLocations(api),
        fetchActiveInstructors(api),
        fetchActiveRooms(api),
      ]);
      setCatalog({ locations: loc, instructors: ins, rooms: rm });
      setCatalogLoaded(true);
      if (!locationId) {
        const own = defaultWorkshopLocationId(loc, activeLocationId);
        setLocationId(own);
        setDefaultLocationId(own);
      }
    } catch (err) {
      if (!answeredElsewhere(err)) setCatalogFailed(true);
    }
  }, [api, locationId, activeLocationId]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const availableForSupporting = useMemo(
    () =>
      catalog.instructors.filter(
        (i) => i.id !== mainInstructorId && !supportingInstructorIds.includes(i.id),
      ),
    [catalog.instructors, mainInstructorId, supportingInstructorIds],
  );

  // Who taught a day that has started is a fact, whatever their leave says.
  const daysToCome = useMemo(
    () => days.filter((d) => !d.stored || Date.parse(d.stored.startsAt) > Date.now()),
    [days],
  );
  const onLeave = useInstructorsOnLeaveOver(daysToCome);

  // If the chosen main overlaps a supporting one, drop the dup.
  useEffect(() => {
    if (!mainInstructorId) return;
    setSupportingInstructorIds((prev) => prev.filter((id) => id !== mainInstructorId));
  }, [mainInstructorId]);

  function removeSupporting(iid: string) {
    setSupportingInstructorIds((prev) => prev.filter((x) => x !== iid));
  }

  async function handleSave() {
    if (!api) return;
    if (!name.trim()) return setError("Name is required.");
    if (!locationId) return setError("Location is required.");
    if (!mainInstructorId) return setError("Main instructor is required.");
    const badPay = payProblem([mainPay, ...entered.supporting.map((s) => s.pay)]);
    if (badPay) return setError(badPay);
    if (days.length === 0) return setError("Add at least one day.");
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const label = `Day ${i + 1}`;
      if (!d.roomId) return setError(`${label}: pick a room.`);
      if (!d.date) return setError(`${label}: date is required.`);
      if (!d.startTime || !d.endTime)
        return setError(`${label}: start and end time are required.`);
      if (!dayTimesOk(timezone, d))
        return setError(`${label}: end time must be after start time.`);
      if (d.capacity.onlineBooking < 1)
        return setError(`${label}: online booking capacity must be at least 1.`);
    }
    if (tiers.length === 0) return setError("Add at least one pricing tier.");
    // Drop references to days that have since been removed from the form —
    // otherwise a tier can look non-empty locally but map to zero valid days.
    const currentDayIdSet = new Set(days.map((d) => d.id));
    const prunedTiers = tiers.map((t) => ({
      ...t,
      dayIds: t.dayIds.filter((id) => currentDayIdSet.has(id)),
    }));
    for (const t of prunedTiers) {
      if (!t.name.trim()) return setError("Every tier needs a name.");
      if (t.dayIds.length === 0) return setError(`Tier "${t.name}" needs at least one day.`);
      if (t.priceSgd < 0) return setError(`Tier "${t.name}": price cannot be negative.`);
      if (t.earlyBirdPriceSgd !== null) {
        if (t.earlyBirdPriceSgd >= t.priceSgd) {
          return setError(`Tier "${t.name}": early-bird price must be lower than tier price.`);
        }
        if (!t.earlyBirdCutoffAt) {
          return setError(`Tier "${t.name}": set an early-bird cutoff so the discount expires.`);
        }
      }
    }
    if (hasPromotionOverlap(promotions)) {
      return setError("Promotions overlap in time — each day can have at most one active promotion.");
    }
    setError(null);
    setSaving(true);
    try {
      if (isEdit && initial) {
        // Who and their pay only where edited here: pay may have been set in
        // Finance while this form was open.
        const roster = rosterEdit(rosterOf(entered), rosterOf(opened));
        // One request: the API saves every part together or none of them.
        await api.patch(`/portal/admin/workshops/${initial.id}`, {
          name: name.trim(),
          location_id: locationId,
          description_html: descriptionHtml || null,
          main_instructor_id: roster.main,
          main_instructor_pay_sgd: roster.mainPay,
          supporting_instructors: roster.supporting,
          ...scheduleBody(timezone, initial, days, prunedTiers),
          promotions: promotions.map(promotionToApiPayload),
        });
        toast.success("Workshop saved.");
        unsaved.saved();
        onSave(initial.id);
      } else {
        const id = await createWorkshop(api, timezone, {
          name: name.trim(),
          locationId,
          descriptionHtml,
          mainInstructorId,
          mainInstructorPaySgd: payOrNull(mainPay),
          supportingInstructors: supportingInstructorIds.map((iid) => ({
            instructor_id: iid,
            pay_sgd: payOrNull(supportingPay[iid] ?? ""),
          })),
          days,
          tiers: prunedTiers,
          promotions,
        });
        toast.success("Workshop created.");
        unsaved.saved();
        onSave(id);
      }
    } catch (err) {
      const msg = workshopSaveError(err, timezone);
      setError(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  }

  async function handleCancelWorkshop() {
    if (!api || !initial) return;
    if (!confirm(WORKSHOP_CANCEL_CONFIRM)) return;
    try {
      await api.post(`/portal/admin/workshops/${initial.id}/cancel`);
      toast.success("Workshop cancelled.");
      unsaved.saved();
      onSave(initial.id);
    } catch (err) {
      toast.error(refusalMessage(err, err instanceof ApiError ? `Cancel failed (HTTP ${err.status}).` : "Cancel failed."));
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <Link
          href={back.href}
          className="mb-2 inline-flex items-center gap-1 text-sm text-muted hover:text-ink pointer-coarse:mb-0 pointer-coarse:min-h-tap"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> {back.label}
        </Link>
        <PageHeader
          title={initial ? "Edit workshop" : "New workshop"}
          actions={
            !initial ? undefined : initial.lifecycle === "active" ? (
              // One that has ended can't be cancelled, as an ended class can't.
              workshopEnded(initial.days) ? undefined : (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={cancelling}
                  onClick={() => void runCancel(handleCancelWorkshop)}
                >
                  {cancelling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />} Cancel workshop
                </Button>
              )
            ) : (
              // A workshop has no page of its own, so the editor is where a cancelled workshop says so.
              <StatusBadge status="cancelled" />
            )
          }
        />
      </div>

      {initial && <AdminWorkshopAttendees workshopId={initial.id} onShown={showPricing} />}

      <Section title="Basics" step="1">
        {catalogFailed && (
          <LoadFailure
            what="the locations, instructors and rooms"
            className="rounded-md border border-error/30 bg-error/5 py-3"
            onRetry={loadCatalog}
          />
        )}
        <div className="space-y-1.5">
          <Label htmlFor="ws-name">Name</Label>
          <Input
            id="ws-name"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Weekend Aerial Intensive"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ws-location">Location</Label>
          <select
            id="ws-location"
            value={locationId}
            onChange={(e) => {
              const next = e.target.value;
              setLocationId(next);
              if (next !== locationId) {
                // Rooms are scoped per location — clear stale picks so the BE
                // can't reject the save with room_location_mismatch.
                setDays((cur) => cur.map((d) => ({ ...d, roomId: "" })));
              }
            }}
            className="h-10 w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          >
            <option value="">— select —</option>
            {catalog.locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="ws-main-instructor">Main instructor</Label>
            <select
              id="ws-main-instructor"
              value={mainInstructorId}
              onChange={(e) => setMainInstructorId(e.target.value)}
              className="flex h-10 w-full rounded-lg border border-border bg-card px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <option value="">— select —</option>
              {catalog.instructors.map((i) => (
                <InstructorOption key={i.id} instructor={i} onLeave={onLeave} />
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ws-main-pay">Main instructor pay (S$) · optional</Label>
            <PayInput
              id="ws-main-pay"
              placeholder="Set later in Finance"
              value={mainPay}
              onChange={setMainPay}
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ws-add-supporting">Supporting instructors</Label>
          <div className="space-y-2">
            {supportingInstructorIds.map((sid) => {
              const ins = catalog.instructors.find((i) => i.id === sid);
              return (
                <div
                  key={sid}
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-paper px-3 py-2"
                >
                  <span className="min-w-0 flex-1 break-words text-sm text-ink">
                    {ins?.name ?? (catalogLoaded ? "Unknown" : catalogFailed ? "Couldn't load this instructor" : "Loading…")}
                  </span>
                  <PayInput
                    placeholder="Pay (S$) · optional"
                    aria-label={`${ins?.name ?? "Instructor"} pay (S$) · optional`}
                    value={supportingPay[sid] ?? ""}
                    onChange={(pay) => setSupportingPay((prev) => ({ ...prev, [sid]: pay }))}
                    wrapperClassName="w-32"
                  />
                  <button
                    type="button"
                    onClick={() => removeSupporting(sid)}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded text-lg leading-none text-muted hover:bg-warm hover:text-ink"
                    aria-label={`Remove ${ins?.name ?? "instructor"}`}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            {availableForSupporting.length > 0 && (
              <select
                id="ws-add-supporting"
                value=""
                onChange={(e) => {
                  const v = e.target.value;
                  if (v) setSupportingInstructorIds((prev) => [...prev, v]);
                }}
                className="flex h-10 w-full rounded-lg border border-border bg-card px-2 py-1 text-xs focus-visible:outline-none sm:h-9 sm:w-auto focus-visible:ring-2 focus-visible:ring-accent"
              >
                <option value="">
                  {supportingInstructorIds.length === 0
                    ? "+ Add supporting instructor"
                    : "+ Add another"}
                </option>
                {availableForSupporting.map((i) => (
                  <InstructorOption key={i.id} instructor={i} onLeave={onLeave} />
                ))}
              </select>
            )}
            {supportingInstructorIds.length === 0 && availableForSupporting.length === 0 && (
              <span className="text-xs text-muted">
                No additional instructors available.
              </span>
            )}
          </div>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ws-desc">Description (HTML)</Label>
          <textarea
            id="ws-desc"
            rows={4}
            value={descriptionHtml}
            onChange={(e) => setDescriptionHtml(e.target.value)}
            placeholder="<p>What customers will experience…</p>"
            className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm"
          />
        </div>
      </Section>

      <Section title="Days" step="2">
        <WorkshopDaysEditor
          mode={mode}
          onModeChange={setMode}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          onRangeChange={(s, e) => {
            setRangeStart(s);
            setRangeEnd(e);
          }}
          days={days}
          onChange={setDays}
          rooms={catalog.rooms
            .filter((r) => r.location_id === locationId)
            .map((r) => ({ id: r.id, name: r.name }))}
          locationChosen={!!locationId}
          roomsUnknown={!catalogLoaded}
        />
      </Section>

      {/* The margin clears the sticky top bar. */}
      <div id={PRICING_ANCHOR} ref={pricing} className="scroll-mt-20">
        <Section title="Pricing tiers" step="3">
          <WorkshopTiersEditor
            workshopId={initial?.id ?? "new"}
            days={days}
            tiers={tiers}
            onChange={setTiers}
          />
        </Section>
      </div>

      <Section title="Promotions" step="4">
        <PromotionsEditor
          titled={false}
          basePriceSgd={Math.max(0, ...tiers.map((t) => t.priceSgd))}
          value={promotions}
          onChange={setPromotions}
        />
      </Section>

      {error && (
        <div className="rounded-md border border-error/30 bg-error/10 px-3 py-2 text-sm text-error">
          {error}
        </div>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => unsaved.leave(onCancel)}>
          Cancel
        </Button>
        <Button onClick={handleSave} disabled={saving || !catalogLoaded}>
          {saving ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" /> Saving…
            </>
          ) : (
            <>
              <Save className="h-4 w-4" /> Save workshop
            </>
          )}
        </Button>
      </div>
      {unsaved.dialog}
    </div>
  );
}

function Section({
  title,
  step,
  children,
}: {
  title: string;
  step: string;
  children: React.ReactNode;
}) {
  return (
    <FormSection title={`${step}. ${title}`}>{children}</FormSection>
  );
}

// Re-export for legacy callers that imported from this module.
export { fromApiWorkshop };
