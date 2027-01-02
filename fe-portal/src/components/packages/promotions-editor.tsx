"use client";
import { Trash2 } from "lucide-react";
import { Button, Input, Label, Notice, RadioGroup } from "@/components/ui";
import { LATEST_DATE, todayIso } from "@/lib/formatters";
import { localDay, localDayRange } from "@/lib/local-day";
import { overlappingPromotionIds } from "@/lib/promotions";
import { addDays } from "@/lib/studio-time";
import { useStudioZone } from "@/components/brand/brand-provider";
import type { Promotion } from "@/types";

const QUICK_PERCENTS = [10, 25, 50];

// A promotion runs for whole studio days: from the studio's midnight on its
// first day through the last instant of its last day.
const startsOn = (timezone: string, day: string) => localDayRange(timezone, day).start.toISOString();
const endsOn = (timezone: string, day: string) => localDayRange(timezone, day).end.toISOString();

export function PromotionsEditor({
  basePriceSgd,
  value,
  onChange,
  titled = true,
}: {
  basePriceSgd: number;
  value: Promotion[];
  onChange: (next: Promotion[]) => void;
  /** False in a section already headed "Promotions". */
  titled?: boolean;
}) {
  const timezone = useStudioZone();
  function add() {
    const start = todayIso(timezone);
    const end = addDays(start, 14);
    onChange([
      ...value,
      {
        id: `promo-${Date.now().toString(36)}`,
        label: "",
        mode: "percent",
        percent: 10,
        priceSgd: null,
        startsAt: startsOn(timezone, start),
        endsAt: endsOn(timezone, end),
      },
    ]);
  }
  function update(id: string, patch: Partial<Promotion>) {
    onChange(value.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }
  function remove(id: string) {
    onChange(value.filter((p) => p.id !== id));
  }
  function preview(p: Promotion): number {
    if (p.mode === "percent" && p.percent !== null)
      return Math.round(basePriceSgd * (1 - p.percent / 100));
    if (p.mode === "price" && p.priceSgd !== null) return p.priceSgd;
    return basePriceSgd;
  }

  const conflicts = overlappingPromotionIds(value);

  return (
    <div className="space-y-3">
      {titled && <div className="text-sm font-semibold text-ink">Promotions</div>}
      {value.length === 0 && (
        <div className="text-xs text-muted">No promotions.</div>
      )}
      {conflicts.size > 0 && (
        <Notice tone="red">
          Each day can have only one promotion. Change the dates of the highlighted ones so they don’t overlap.
        </Notice>
      )}
      {value.map((p) => (
        <div
          key={p.id}
          className={`space-y-3 rounded-lg border bg-paper p-3 ${
            conflicts.has(p.id) ? "border-error/60" : "border-border"
          }`}
        >
          <div className="flex gap-2">
            <Input
              required
              maxLength={160}
              aria-label="Promotion label"
              value={p.label}
              onChange={(e) => update(p.id, { label: e.target.value })}
              placeholder="e.g. CNY Promo"
              className="min-w-0 flex-1"
            />
            <button
              type="button"
              onClick={() => remove(p.id)}
              className="inline-flex shrink-0 items-center justify-center rounded p-2.5 text-muted hover:text-error"
              aria-label="Remove promotion"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          </div>
          <RadioGroup
            label="How the promotion lowers the price"
            value={p.mode}
            onValueChange={(mode) =>
              update(p.id, {
                mode,
                percent: mode === "percent" ? (p.percent ?? 10) : null,
                priceSgd: mode === "price" ? (p.priceSgd ?? 0) : null,
              })
            }
            options={[
              { value: "percent", label: "Percentage" },
              { value: "price", label: "Special price" },
            ]}
            className="grid gap-2 space-y-0 min-[340px]:grid-cols-2"
          />
          {p.mode === "percent" ? (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="number"
                min={1}
                max={99}
                aria-label="Percent off"
                value={p.percent ?? 0}
                onChange={(e) =>
                  update(p.id, {
                    percent: Math.max(1, Math.min(99, Number(e.target.value) || 0)),
                  })
                }
                className="w-20"
              />
              <span className="mr-2 text-sm text-muted">% off</span>
              {QUICK_PERCENTS.map((qp) => (
                <Button key={qp} type="button" size="sm" variant="secondary" onClick={() => update(p.id, { percent: qp })}>
                  {qp}%
                </Button>
              ))}
            </div>
          ) : (
            <Input
              type="number"
              min={0}
              aria-label="Special price (S$)"
              value={p.priceSgd ?? 0}
              onChange={(e) =>
                update(p.id, { priceSgd: Math.max(0, Number(e.target.value) || 0) })
              }
              placeholder="Special price SGD"
              className="w-40"
            />
          )}
          {/* Stacked on a phone: two native date pickers side by side inside a
              dialog clip their own text at that width. */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${p.id}-starts`}>
                Starts
              </Label>
              <Input
                id={`${p.id}-starts`}
                type="date"
                min={todayIso(timezone)}
                max={LATEST_DATE}
                value={localDay(timezone, p.startsAt)}
                onChange={(e) => {
                  const start = e.target.value;
                  if (!start) return; // cleared field — keep the last valid day
                  const patch: Partial<Promotion> = { startsAt: startsOn(timezone, start) };
                  // Keep end on/after start.
                  if (localDay(timezone, p.endsAt) < start) patch.endsAt = endsOn(timezone, start);
                  update(p.id, patch);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${p.id}-ends`}>
                Ends
              </Label>
              <Input
                id={`${p.id}-ends`}
                type="date"
                min={localDay(timezone, p.startsAt) || todayIso(timezone)}
                max={LATEST_DATE}
                value={localDay(timezone, p.endsAt)}
                onChange={(e) =>
                  e.target.value && update(p.id, { endsAt: endsOn(timezone, e.target.value) })
                }
              />
            </div>
          </div>
          <div className="text-xs text-muted">
            S${basePriceSgd} → <span className="font-semibold text-ink">S${preview(p)}</span>
          </div>
        </div>
      ))}
      <Button type="button" size="sm" variant="secondary" onClick={add}>
        Add promotion
      </Button>
    </div>
  );
}
