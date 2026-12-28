import test from "node:test";
import assert from "node:assert/strict";
import { safeNextPath, signedInRedirectTarget } from "./auth-redirect";

/** The rule as the login form asks it, from a path with its query string. */
const target = (path: string, superPortal: boolean) => {
  const url = new URL(path, "http://localhost:3001");
  return signedInRedirectTarget(url.pathname, url.searchParams, superPortal);
};

test("signed-in user on a studio's /login is sent to /admin", () => {
  assert.equal(target("/login", false), "/admin");
});

test("on the super portal the fallback is /platform, not /admin", () => {
  // `/admin` is a studio route with no Tenant to render here, so `portalRouting`
  // bounces it — a signed-in operator sent there never arrives.
  assert.equal(target("/login", true), "/platform");
});

test("the super portal still honours an explicit next", () => {
  assert.equal(target("/login?next=/platform", true), "/platform");
});

test("an unsafe next on the super portal falls back to /platform", () => {
  assert.equal(target("/login?next=https://evil.com", true), "/platform");
  assert.equal(target("/login?next=/login", true), "/platform");
});

test("honours a safe internal next", () => {
  assert.equal(target("/login?next=/instructor/schedule", false), "/instructor/schedule");
  assert.equal(target("/login?next=/admin/staff", false), "/admin/staff");
});

test("rejects external, protocol-relative, and looping next", () => {
  assert.equal(target("/login?next=https://evil.com", false), "/admin");
  assert.equal(target("/login?next=//evil.com", false), "/admin");
  assert.equal(target("/login?next=/login", false), "/admin");
});

test("other pages pass through", () => {
  assert.equal(target("/admin", false), null);
  assert.equal(target("/loginfoo", false), null);
  assert.equal(target("/platform", true), null);
});

test("a studio's set-password page is not a sign-in form, so it is left alone", () => {
  // An invitee who is already signed in as someone else must still be able to
  // open their link; the page itself decides what to do about the session.
  assert.equal(target("/signup?invite_token=t", false), null);
});

/** What the browser would open for a `next` this app agreed to follow. */
const opened = (next: string) => {
  const path = safeNextPath(new URLSearchParams({ next }));
  return path === null ? null : new URL(path, "http://acme.portal.localhost:3001").href;
};

test("a next never leaves this origin, however its slashes are written", () => {
  for (const next of [
    "/\\elsewhere.test",
    "/\t/elsewhere.test",
    "/\n/elsewhere.test",
    "/\r\\elsewhere.test",
    "\t//elsewhere.test",
    "/.//elsewhere.test",
    "/admin/..//elsewhere.test",
    "javascript:alert(1)",
    "admin",
  ]) {
    assert.equal(opened(next), null, JSON.stringify(next));
  }
});

test("the login page is refused as a next however it is spelled", () => {
  for (const next of ["/./login", "/admin/../login?x=1", "/%6cogin", "/lo\tgin", "/login/#x", "/%"]) {
    assert.equal(opened(next), null, JSON.stringify(next));
  }
});

test("a next keeps its query and its fragment", () => {
  assert.equal(
    safeNextPath(new URLSearchParams({ next: "/admin/schedule?view=week&q=a%26b#today" })),
    "/admin/schedule?view=week&q=a%26b#today",
  );
  // An address inside the query is data, not a destination.
  assert.equal(safeNextPath(new URLSearchParams({ next: "/admin/staff?from=//x.test" })), "/admin/staff?from=//x.test");
});

test("the next sanitiser", () => {
  assert.equal(safeNextPath(new URLSearchParams("next=/admin/staff")), "/admin/staff");
  assert.equal(safeNextPath(new URLSearchParams("next=https://evil.com")), null);
  assert.equal(safeNextPath(new URLSearchParams("next=//evil.com")), null);
  // A `next` back to the login page is a self-replace, so it is refused.
  assert.equal(safeNextPath(new URLSearchParams("next=/login")), null);
  assert.equal(safeNextPath(new URLSearchParams()), null);
});
