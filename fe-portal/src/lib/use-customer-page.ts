"use client";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CustomerAction } from "@/components/clients/customer-action-dialogs";
import { ApiError } from "./api";
import { purchaseParam } from "./attention";
import { asksForCreditHistory, customerSearch, findPurchase, parseCustomerView, type CustomerView, type Opened } from "./customer-page";
import type { ApiProfile } from "./customer-profile";
import { answeredElsewhere } from "./failed-read";
import { useWorkspace } from "./workspace-context";
import { bookingParam } from "./workshop-places";

/** The `id` of the warning that the page could not be read again. */
export const STALE_WARNING = "customer-stale";

/** What a link asked for: a purchase by its id, or a package's credit history. */
type Link = { purchase: string } | "credit_history";

/**
 * One customer's page: who they are as last read, which tab and list it shows,
 * and what is open on it. The view is kept with the address, so Back from a
 * receipt returns to Payments.
 *
 * A link may name a purchase (`?purchase=`, or `?booking=` for a workshop place
 * imported with none). It is opened where it is, once, with its row under it
 * marked and in view: a later refresh or a tab picked since must not drag the
 * page back.
 */
export function useCustomerPage(id: string) {
  const { api } = useWorkspace();
  const searchParams = useSearchParams();
  const [profile, setProfile] = useState<ApiProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<CustomerView>(() => parseCustomerView(""));
  const [opened, setOpened] = useState<Opened | null>(null);
  const [action, setAction] = useState<CustomerAction | null>(null);

  // Only the newest read may land: one from before a save must not undo it.
  const latest = useRef(0);
  /** The newest read that has answered, or failed. */
  const [answered, setAnswered] = useState(0);
  const load = useCallback(async () => {
    if (!api) return;
    const seq = ++latest.current;
    try {
      const res = await api.get<ApiProfile>(`/portal/admin/clients/${id}`);
      if (seq !== latest.current) return;
      setProfile(res);
      // Only now: until a read answers, what is on screen may be from before a save.
      setError(null);
      setAnswered(seq);
    } catch (err) {
      if (seq !== latest.current || answeredElsewhere(err)) return;
      setAnswered(seq);
      // The warning is on the page, and a dialog over it would go on showing the old figures.
      setOpened(null);
      setAction(null);
      requestAnimationFrame(() => document.getElementById(STALE_WARNING)?.scrollIntoView({ block: "center" }));
      setError(
        err instanceof ApiError && err.status === 404
          ? "Customer not found."
          : err instanceof ApiError
            ? `HTTP ${err.status}`
            : "Network error",
      );
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const [link, setLink] = useState<Link | null>(null);
  /** The read that will hold it: before that one answers, where it is can't be told from the profile on screen. */
  const [linkFrom, setLinkFrom] = useState(0);
  const followed = useRef(false);
  /** Where the link leads, until the page has drawn it. */
  const [target, setTarget] = useState<{ open: Opened | null } | null>(null);
  /** The address as last read, or as written here. */
  const address = useRef<string | null>(null);

  // Read at first, and again when something else changes it: Back, or a link
  // from the bell followed on this page.
  useEffect(() => {
    const search = window.location.search;
    if (search === address.current) return;
    const first = address.current === null;
    address.current = search;
    const purchase = purchaseParam(search) ?? bookingParam(search);
    followed.current = false;
    setLink(purchase ? { purchase } : asksForCreditHistory(search) ? "credit_history" : null);
    setView(parseCustomerView(search));
    setOpened(null);
    setAction(null);
    // It may have been bought since this page was read.
    if (!first && purchase) {
      void load();
      setLinkFrom(latest.current);
    }
  }, [searchParams, load]);

  useEffect(() => {
    if (!profile || !link || answered < linkFrom || followed.current) return;
    followed.current = true;
    if (link === "credit_history") {
      const held = profile.packages[0] ?? profile.past_packages[0];
      if (held) setTarget({ open: { kind: "package", id: held.id } });
      return;
    }
    const found = findPurchase(profile, link.purchase);
    if (!found) return;
    setView((v) => ({ ...v, ...found.view }));
    setTarget({ open: found.open });
  }, [profile, link, answered, linkFrom]);

  const wanted = link && link !== "credit_history" ? link.purchase : null;
  useEffect(() => {
    if (!target) return;
    const row = wanted ? document.getElementById(`purchase-${wanted}`) : null;
    (row ?? document.getElementById("customer-tabs"))?.scrollIntoView({ block: row ? "center" : "start" });
    // So that closing the dialog comes back to the row.
    row?.querySelector("button")?.focus({ preventScroll: true });
    setOpened(target.open);
    setTarget(null);
  }, [target, wanted]);

  function show(change: Partial<CustomerView>) {
    const next = { ...view, ...change };
    setView(next);
    address.current = customerSearch(window.location.search, next);
    window.history.replaceState(null, "", address.current || window.location.pathname);
  }

  function closeOpened() {
    setOpened(null);
    // Out of the address too, so the same link followed again opens it again.
    if (link) show({});
  }

  return { profile, error, load, view, show, opened, open: setOpened, closeOpened, action, setAction, wanted };
}
