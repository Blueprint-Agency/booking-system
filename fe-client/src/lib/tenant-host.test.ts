import test from "node:test";
import assert from "node:assert/strict";
import {
  isPlatformHost,
  platformSiteRoute,
  renamedTenantUrl,
  tenantSlugFromHost,
} from "./tenant-host.ts";

const LOCAL = "localhost:3000";
const STAGING = "dev.reservetoday.app";
const PROD = "reservetoday.app";

test("TEN-145 local host with a port yields the slug", () => {
  assert.equal(tenantSlugFromHost("northwind.localhost:3000", LOCAL), "northwind");
  assert.equal(tenantSlugFromHost("acme.localhost:3000", LOCAL), "acme");
});

test("TEN-145 the port is irrelevant on both sides", () => {
  // A dev server moved to another port must not stop resolving tenants.
  assert.equal(tenantSlugFromHost("acme.localhost:3005", LOCAL), "acme");
  assert.equal(tenantSlugFromHost("acme.localhost", LOCAL), "acme");
});

test("TEN-145 staging host yields the slug", () => {
  assert.equal(tenantSlugFromHost("northwind.dev.reservetoday.app", STAGING), "northwind");
});

test("TEN-145 production host yields the slug", () => {
  assert.equal(tenantSlugFromHost("northwind.reservetoday.app", PROD), "northwind");
});

test("TEN-145 the bare root domain has no slug", () => {
  assert.equal(tenantSlugFromHost("localhost:3000", LOCAL), null);
  assert.equal(tenantSlugFromHost("dev.reservetoday.app", STAGING), null);
  assert.equal(tenantSlugFromHost("reservetoday.app", PROD), null);
});

test("TEN-145 www is not a tenant", () => {
  assert.equal(tenantSlugFromHost("www.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("WWW.reservetoday.app", PROD), null);
});

test("TEN-145 a reserved label is not a tenant", () => {
  // Mirrors the backend's reserved-slug list, so a hostname something else
  // already answers on can never be read as a studio. `portal` is the one that
  // bites: `portal.reservetoday.app` is the whole other app.
  assert.equal(tenantSlugFromHost("portal.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("admin.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("api.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("dev.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("assets.reservetoday.app", PROD), null);
});

test("TEN-145 an unknown slug still extracts — existence is the resolver's job", () => {
  assert.equal(tenantSlugFromHost("nosuchstudio.reservetoday.app", PROD), "nosuchstudio");
});

test("TEN-145 a multi-level host under the root domain is not a tenant", () => {
  // A slug is one DNS label. `a.b.reservetoday.app` leaves `a.b`, which is not
  // one, and must not be forwarded to the backend as if it were.
  assert.equal(tenantSlugFromHost("a.b.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("acme.portal.localhost:3000", LOCAL), null);
});

test("TEN-145 a host outside the root domain has no slug", () => {
  // Vercel preview URLs, and anything else that isn't ours.
  assert.equal(tenantSlugFromHost("fe-client-git-abc.vercel.app", PROD), null);
  assert.equal(tenantSlugFromHost("evilreservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("reservetoday.app.evil.com", PROD), null);
});

test("TEN-145 hostnames are matched case-insensitively and without the root dot", () => {
  assert.equal(tenantSlugFromHost("ACME.ReserveToday.App", PROD), "acme");
  assert.equal(tenantSlugFromHost("acme.reservetoday.app.", PROD), "acme");
});

test("TEN-145 a malformed label is not a slug", () => {
  assert.equal(tenantSlugFromHost("-acme.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost("acme_two.reservetoday.app", PROD), null);
  assert.equal(tenantSlugFromHost(`${"a".repeat(64)}.reservetoday.app`, PROD), null);
});

test("TEN-145 a missing host or root domain yields no slug", () => {
  assert.equal(tenantSlugFromHost(null, PROD), null);
  assert.equal(tenantSlugFromHost("acme.reservetoday.app", ""), null);
});

test("CAT-30 the bare root domain and www are the platform's own address", () => {
  assert.equal(isPlatformHost("reservetoday.app", PROD), true);
  assert.equal(isPlatformHost("WWW.ReserveToday.app.", PROD), true);
  assert.equal(isPlatformHost("dev.reservetoday.app", STAGING), true);
  assert.equal(isPlatformHost("localhost:3005", LOCAL), true);
});

test("CAT-30 no other host is the platform's own address", () => {
  assert.equal(isPlatformHost("acme.reservetoday.app", PROD), false);
  assert.equal(isPlatformHost("portal.reservetoday.app", PROD), false);
  assert.equal(isPlatformHost("www.acme.reservetoday.app", PROD), false);
  assert.equal(isPlatformHost("fe-client-git-abc.vercel.app", PROD), false);
  assert.equal(isPlatformHost(null, PROD), false);
});

test("CAT-30 the platform's address shows the product page and sends other pages to it", () => {
  assert.equal(platformSiteRoute("reservetoday.app", "/", PROD), "site");
  assert.equal(platformSiteRoute("reservetoday.app", "/login", PROD), "home");
  assert.equal(platformSiteRoute("reservetoday.app", "/platform-site", PROD), "home");
  assert.equal(platformSiteRoute("reservetoday.app", "/robots.txt", PROD), null);
});

test("CAT-30 a studio's own pages are never the product page", () => {
  assert.equal(platformSiteRoute("acme.reservetoday.app", "/", PROD), null);
  assert.equal(platformSiteRoute("acme.reservetoday.app", "/login", PROD), null);
});

test("TEN-146 a renamed studio's old address moves to the same page on the new one", () => {
  const url = { protocol: "https:", pathname: "/classes/42", search: "?day=mon&x=1" };
  assert.equal(
    renamedTenantUrl({ ...url, host: "old-name.reservetoday.app" }, "new-name"),
    "https://new-name.reservetoday.app/classes/42?day=mon&x=1",
  );
});

test("TEN-146 the rename keeps the port and ignores host casing", () => {
  assert.equal(
    renamedTenantUrl(
      { protocol: "http:", host: "Old-Name.localhost:3000", pathname: "/", search: "" },
      "new-name",
    ),
    "http://new-name.localhost:3000/",
  );
});
