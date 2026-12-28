import test from "node:test";
import assert from "node:assert/strict";
import {
  TENANT_URL_PLACEHOLDER,
  redactTenantUrls,
  redactTenantUrlsDeep,
  tenantUrlRedactor,
} from "./telemetry-redaction.ts";
import { isTenantLabel } from "./tenant-host.ts";

const LOCAL = "localhost:3000";
const STAGING = "dev.reservetoday.app";
const PROD = "reservetoday.app";

test("a slug hostname is rewritten to the placeholder", () => {
  assert.equal(
    redactTenantUrls("https://northwind.reservetoday.app/classes", PROD),
    `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/classes`,
  );
  assert.equal(
    redactTenantUrls("https://acme.dev.reservetoday.app/", STAGING),
    `https://${TENANT_URL_PLACEHOLDER}.dev.reservetoday.app/`,
  );
});

test("the local root domain's port survives the rewrite", () => {
  assert.equal(
    redactTenantUrls("http://acme.localhost:3000/book", LOCAL),
    `http://${TENANT_URL_PLACEHOLDER}.localhost:3000/book`,
  );
});

test("casing cannot smuggle a slug past the rewrite", () => {
  assert.equal(
    redactTenantUrls("https://Northwind.ReserveToday.app/x", PROD),
    `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/x`,
  );
});

test("a reserved label is not rewritten", () => {
  // The super portal and the API have to stay recognisable in an error report.
  for (const host of ["www", "api", "admin", "portal", "app", "assets"]) {
    const url = `https://${host}.reservetoday.app/x`;
    assert.equal(redactTenantUrls(url, PROD), url);
  }
});

test("a reserved label in front of the Tenant's own is still not a Tenant", () => {
  assert.equal(
    redactTenantUrls("https://admin.portal.reservetoday.app/studios", PROD),
    "https://admin.portal.reservetoday.app/studios",
  );
});

test("the leading label is the Tenant even when other labels follow it", () => {
  assert.equal(
    redactTenantUrls("https://acme.portal.reservetoday.app/schedule", PROD),
    `https://${TENANT_URL_PLACEHOLDER}.portal.reservetoday.app/schedule`,
  );
});

test("a URL with no Tenant label is untouched", () => {
  assert.equal(redactTenantUrls("https://reservetoday.app/", PROD), "https://reservetoday.app/");
  assert.equal(
    redactTenantUrls("https://cdn.example.com/logo.png", PROD),
    "https://cdn.example.com/logo.png",
  );
  // A hostname that merely starts with the root domain is a different domain.
  assert.equal(
    redactTenantUrls("https://acme.reservetoday.apple/x", PROD),
    "https://acme.reservetoday.apple/x",
  );
});

test("paths, queries and uuids are untouched", () => {
  // A Tenant's uuid in a path is allowed — the rule is about names.
  const url = "https://acme.reservetoday.app/studio/acme/3f2b1c0e-0000-4000-8000-000000000000?from=acme";
  assert.equal(
    redactTenantUrls(url, PROD),
    `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/studio/acme/3f2b1c0e-0000-4000-8000-000000000000?from=acme`,
  );
});

test("a Tenant host nested in a query string is rewritten too", () => {
  // Including when it arrives percent-encoded, as a `next=` parameter does.
  assert.equal(
    redactTenantUrls("https://api.reservetoday.app/v1/x?next=https%3A%2F%2Facme.reservetoday.app%2Fy", PROD),
    `https://api.reservetoday.app/v1/x?next=https%3A%2F%2F${TENANT_URL_PLACEHOLDER}.reservetoday.app%2Fy`,
  );
  assert.equal(
    redactTenantUrls("https://api.reservetoday.app/v1/x?next=https://acme.reservetoday.app/y", PROD),
    `https://api.reservetoday.app/v1/x?next=https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/y`,
  );
});

test("two Tenant hosts in one string are both rewritten", () => {
  assert.equal(
    redactTenantUrls("from https://acme.reservetoday.app/a to https://northwind.reservetoday.app/b", PROD),
    `from https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/a to https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/b`,
  );
});

test("the deep walk rewrites every string, whatever it is nested in", () => {
  const item = {
    meta: {
      page: { url: "https://acme.reservetoday.app/classes", attributes: { referrer: "https://acme.reservetoday.app/" } },
      session: { id: "s1", attributes: { entryUrl: "https://acme.reservetoday.app/" } },
      view: { name: "default" },
      user: { id: "u1", attributes: { tenantId: "3f2b1c0e-0000-4000-8000-000000000000" } },
    },
    payload: {
      name: "faro.performance.navigation",
      attributes: { url: "https://acme.reservetoday.app/book", referrer: "https://acme.reservetoday.app/" },
      stacktrace: { frames: [{ filename: "https://acme.reservetoday.app/_next/static/chunk.js" }] },
    },
  };

  const out = redactTenantUrlsDeep(item, PROD) as typeof item;

  assert.equal(out.meta.page.url, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/classes`);
  assert.equal(out.meta.page.attributes.referrer, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/`);
  assert.equal(out.meta.session.attributes.entryUrl, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/`);
  assert.equal(out.payload.attributes.url, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/book`);
  assert.equal(out.payload.attributes.referrer, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/`);
  assert.equal(
    out.payload.stacktrace.frames[0]!.filename,
    `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/_next/static/chunk.js`,
  );
  // The Tenant is still on the event, by uuid.
  assert.equal(out.meta.user.attributes.tenantId, "3f2b1c0e-0000-4000-8000-000000000000");
  assert.equal(out.meta.view.name, "default");
});

test("the deep walk leaves non-strings alone and survives a cycle", () => {
  const cyclic: Record<string, unknown> = { url: "https://acme.reservetoday.app/", n: 1, ok: true, nothing: null };
  cyclic.self = cyclic;

  const out = redactTenantUrlsDeep(cyclic, PROD) as Record<string, unknown>;

  assert.equal(out.url, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/`);
  assert.equal(out.n, 1);
  assert.equal(out.ok, true);
  assert.equal(out.nothing, null);
});

test("the deep walk does not reach inside a class instance", () => {
  // Faro can carry the original Error on the item; rebuilding it is not ours to do.
  const error = new Error("boom at https://acme.reservetoday.app/");
  const out = redactTenantUrlsDeep({ originalError: error }, PROD) as { originalError: Error };
  assert.equal(out.originalError, error);
});

test("the before-send hook redacts the item and passes it on", () => {
  const redact = tenantUrlRedactor(PROD);
  const item = {
    type: "exception",
    meta: { page: { url: "https://acme.reservetoday.app/checkout" } },
    payload: { type: "Error", value: "boom" },
  };

  const out = redact(item as never) as unknown as typeof item;

  assert.ok(out);
  assert.equal(out.meta.page.url, `https://${TENANT_URL_PLACEHOLDER}.reservetoday.app/checkout`);
  assert.equal(out.payload.value, "boom");
});

/** What the hook sends for one string on an event. */
const sent = (url: string) =>
  (tenantUrlRedactor(PROD)({ payload: { url } } as never) as unknown as { payload: { url: string } }).payload.url;

test("a credential in a query or a fragment never leaves the browser", () => {
  const cases: [string, string][] = [
    ["https://api.reservetoday.app/set-password?token=S3cret", "https://api.reservetoday.app/set-password?token=_redacted"],
    ["/signup?a=1&invite_token=S3cret&b=2", "/signup?a=1&invite_token=_redacted&b=2"],
    ["/impersonate#token=S3cret&grant=S3cret.S3cret-S_3cret", "/impersonate#token=_redacted&grant=_redacted"],
    ["/x?code=S3cret#top", "/x?code=_redacted#top"],
    ["/x?access_token=S3cret&clientSecret=S3cret&otp=S3cret", "/x?access_token=_redacted&clientSecret=_redacted&otp=_redacted"],
    // A value with escapes of its own goes whole.
    ["/x?TOKEN=S3cret%2FS3cret%26S3cret%3D&b=2", "/x?TOKEN=_redacted&b=2"],
    ["?token=S3cret", "?token=_redacted"],
    ['failed to load "https://api.reservetoday.app/x?token=S3cret" twice', 'failed to load "https://api.reservetoday.app/x?token=_redacted" twice'],
  ];
  for (const [url, expected] of cases) assert.equal(sent(url), expected);
});

test("a credential nested in another parameter is found however often it is encoded", () => {
  const inner = "/set-password?token=S3cret%2F1&tab=2";
  let url = inner;
  for (let depth = 0; depth < 4; depth++) {
    url = `/login?next=${encodeURIComponent(url)}&z=1`;
    const out = sent(url);
    assert.doesNotMatch(out, /S3cret/, url);
    assert.match(out, /&z=1$/);
    // Everything around the credential is still there to read.
    let read = out;
    for (let i = 0; i <= depth; i++) read = new URLSearchParams(read.slice(read.indexOf("?"))).get("next")!;
    assert.equal(read, "/set-password?token=_redacted&tab=2");
  }
});

test("a reset link's token in the path never leaves the browser", () => {
  assert.equal(
    sent("https://api.reservetoday.app/api/v1/auth/client/reset-password/S3cret?callbackURL=%2Fset-password"),
    "https://api.reservetoday.app/api/v1/auth/client/reset-password/_redacted?callbackURL=%2Fset-password",
  );
  assert.equal(sent("/x?to=%2Freset-password%2FS3cret%3Fa%3D1"), "/x?to=%2Freset-password%2F_redacted%3Fa%3D1");
  // The call that spends one carries it in the body.
  assert.equal(sent("/api/v1/auth/client/reset-password"), "/api/v1/auth/client/reset-password");
});

test("what is not a credential is left readable", () => {
  for (const text of [
    "/account/classes?tab=past&token=",
    "/checkout?package=3f2b1c0e-0000-4000-8000-000000000000&kind=class",
    "Client API returned 500, error code=7",
    "/tokens?page=2",
  ]) {
    assert.equal(sent(text), text);
  }
});

test("the page URL, the referrer and a captured fetch are all covered", () => {
  const url = "https://acme.reservetoday.app/set-password?token=S3cret";
  const item = {
    meta: { page: { url, attributes: { referrer: url } }, session: { attributes: { entryUrl: url } } },
    payload: { name: "faro.performance.resource", attributes: { name: url } },
  };
  const out = JSON.stringify(tenantUrlRedactor(PROD)(item as never));
  assert.doesNotMatch(out, /S3cret|acme/);
  // And sending it again changes nothing.
  assert.equal(JSON.stringify(tenantUrlRedactor(PROD)(JSON.parse(out) as never)), out);
});

test("the placeholder can never be a real slug", () => {
  // If it could, a redacted host would be indistinguishable from a real one.
  assert.equal(isTenantLabel(TENANT_URL_PLACEHOLDER), false);
  // And redacting twice is a no-op, so a re-sent event does not grow a second one.
  const once = redactTenantUrls("https://acme.reservetoday.app/x", PROD);
  assert.equal(redactTenantUrls(once, PROD), once);
});
