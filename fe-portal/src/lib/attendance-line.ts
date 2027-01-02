const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** How a customer turns up, in a line: each part, and whether it is one to notice. */
export function attendanceLine(a: { attended: number; no_shows: number; late_cancels: number }) {
  return {
    value: a.attended > 0 ? `${a.attended} attended` : "No visits yet",
    parts:
      a.no_shows + a.late_cancels === 0
        ? [{ text: "No no-shows or late cancels", warn: false }]
        : [
            { text: plural(a.no_shows, "no-show"), warn: a.no_shows > 0 },
            { text: plural(a.late_cancels, "late cancel"), warn: a.late_cancels > 0 },
          ],
  };
}
