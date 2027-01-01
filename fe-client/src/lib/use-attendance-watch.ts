"use client";

/**
 * Watches one booking while its QR, or the result of the desk's scan of it, is
 * on screen. Mount it only with the QR view: closing it is what stops the asking,
 * and opening it again starts afresh. The rules are in `qr-attendance.ts`.
 *
 * Nothing is asked while the page is hidden or the phone is offline, and a read
 * that fails changes nothing on screen: the QR stays up and scannable.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, useApi } from "@/lib/api";
import {
  outcomeAfter,
  POLL,
  pollDelay,
  sinceOpened,
  worthAskingAgain,
  type AttendanceRead,
  type QrOutcome,
} from "@/lib/qr-attendance";

/** Lists behind an open QR, to be read again once its booking is marked attended. */
const onAttended = new Set<() => void>();

/** Runs `read` when a QR view that showed Attended closes. */
export function useOnAttended(read: () => void): void {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    const listener = () => latest.current();
    onAttended.add(listener);
    return () => {
      onAttended.delete(listener);
    };
  }, []);
}

export function useAttendanceWatch(bookingId: string | null): {
  /** Null while the QR should be up. */
  outcome: QrOutcome | null;
  /** From "Not marked" back to the QR; only a later refusal shows after this. */
  showQrAgain: () => void;
} {
  const api = useApi();
  const [outcome, setOutcome] = useState<QrOutcome | null>(null);
  const [round, setRound] = useState(0);
  // A refusal counts only after this: the QR opening, then the last one shown.
  const since = useRef<string | null>(null);
  const sawWaiting = useRef(false);
  const attended = useRef(false);

  useEffect(() => {
    if (!bookingId) return;
    const openedAt = performance.now();
    let watchedFrom = openedAt;
    let timer: number | undefined;
    let failures = 0;
    let reading = false;
    let over = false;
    let shown: QrOutcome | null = null;

    const again = (rateLimited = false) => {
      window.clearTimeout(timer);
      const wait = pollDelay(performance.now() - watchedFrom, failures, rateLimited, shown?.kind === "attended");
      if (wait !== null) timer = window.setTimeout(() => void read(), wait);
    };

    async function read() {
      window.clearTimeout(timer);
      // Hidden or offline, nothing is asked: the events below start it again.
      if (over || reading || document.visibilityState !== "visible" || !navigator.onLine) return;
      reading = true;
      try {
        const res = await api.get<AttendanceRead>(
          `/me/bookings/${bookingId}/attendance`,
          since.current ? { since: since.current } : undefined,
          AbortSignal.timeout(POLL.readDeadlineMs),
        );
        if (over) return;
        failures = 0;
        since.current ??= sinceOpened(res.now, performance.now() - openedAt);
        const next = outcomeAfter(shown, res);
        if (next !== shown) {
          shown = next;
          // Told once: a mark taken back does not bring an earlier refusal with it.
          if (next) since.current = next.kind === "refused" ? next.at : res.now;
          attended.current ||= next?.kind === "attended";
          // A buzz for news that arrived, not for a QR opened already attended.
          if (next?.kind === "refused" || (next && sawWaiting.current)) {
            navigator.vibrate?.(next.kind === "attended" ? 120 : [80, 60, 80]);
          }
          setOutcome(next);
        }
        if (next?.kind !== "attended") sawWaiting.current = true;
        again();
      } catch (err) {
        if (over) return;
        const status = err instanceof ApiError ? err.status : null;
        if (!worthAskingAgain(status)) return;
        failures += 1;
        again(status === 429);
      } finally {
        reading = false;
      }
    }

    // Back in view, or back on the network: ask at once, and count from now.
    const resume = () => {
      watchedFrom = performance.now();
      failures = 0;
      void read();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") resume();
      else window.clearTimeout(timer);
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", resume);
    void read();

    return () => {
      over = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", resume);
    };
  }, [api, bookingId, round]);

  // Told on the way out, not on arrival: a list read again may move the card
  // this view opened from, and take the view with it.
  useEffect(
    () => () => {
      if (attended.current) onAttended.forEach((listener) => listener());
    },
    [],
  );

  const showQrAgain = useCallback(() => {
    setOutcome(null);
    setRound((r) => r + 1);
  }, []);

  return { outcome, showQrAgain };
}
