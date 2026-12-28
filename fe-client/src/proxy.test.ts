import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { stubModules } from "./lib/test-modules.ts";

// `next/server` is CommonJS that Node's own import cannot find by that name.
stubModules({
  "next/server": `import { createRequire } from "node:module";
    export const { NextResponse } = createRequire(${JSON.stringify(import.meta.url)})("next/server.js");`,
});
process.env.NEXT_PUBLIC_API_URL = "https://api.test";
process.env.NEXT_PUBLIC_ROOT_DOMAIN = "example.test";
const { NextRequest } = createRequire(import.meta.url)("next/server.js") as typeof import("next/server");
const { default: proxy } = await import("./proxy.ts");

const REPORT_ONLY = "content-security-policy-report-only";
const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (async (url: string) =>
    String(url).endsWith("/by-slug/northwind")
      ? Response.json({ tenant: { id: "t1", slug: "northwind", name: "Northwind", timezone: "UTC", status: "active" } })
      : new Response("{}", { status: 404 })) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const visit = (url: string, headers: Record<string, string> = {}) =>
  proxy(new NextRequest(url, { headers: { host: new URL(url).host, ...headers } }));

/** A header as the app will read it, after what the proxy changed. */
const forwarded = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);
const nonceIn = (policy: string | null) => /script-src [^;]*'nonce-([A-Za-z0-9+/_-]+={0,2})'/.exec(policy ?? "")?.[1];

test("every page view is given a nonce of its own, the same one in the policy and to the app", async () => {
  const [one, two] = await Promise.all([
    visit("https://northwind.example.test/"),
    visit("https://northwind.example.test/"),
  ]);
  const nonce = nonceIn(one.headers.get(REPORT_ONLY));
  assert.ok(nonce);
  assert.equal(forwarded(one, "x-nonce"), nonce);
  // Next puts the nonce on its own scripts from the policy on the request.
  assert.equal(forwarded(one, REPORT_ONLY), one.headers.get(REPORT_ONLY));
  assert.notEqual(nonceIn(two.headers.get(REPORT_ONLY)), nonce);
});

test("the nonce policy admits no inline script without it, and is not the enforced one", async () => {
  const res = await visit("https://northwind.example.test/");
  const scripts = /script-src ([^;]*)/.exec(res.headers.get(REPORT_ONLY)!)![1]!;
  assert.doesNotMatch(scripts, /unsafe-inline/);
  assert.equal(res.headers.get("content-security-policy"), null);
});

test("a caller cannot choose the nonce", async () => {
  const res = await visit("https://northwind.example.test/", {
    "x-nonce": "chosen",
    "content-security-policy": "script-src 'nonce-chosen'",
    [REPORT_ONLY]: "script-src 'nonce-chosen'",
  });
  assert.notEqual(forwarded(res, "x-nonce"), "chosen");
  assert.equal(forwarded(res, "content-security-policy"), null);
  assert.doesNotMatch(forwarded(res, REPORT_ONLY)!, /chosen/);
  assert.doesNotMatch(res.headers.get(REPORT_ONLY)!, /chosen/);
});

test("the studio is still the hostname's, and never the caller's to name", async () => {
  const res = await visit("https://northwind.example.test/", { "x-tenant-slug": "acme", "x-tenant-other": "1" });
  assert.equal(forwarded(res, "x-tenant-slug"), "northwind");
  assert.equal(forwarded(res, "x-tenant-id"), "t1");
  assert.equal(forwarded(res, "x-tenant-other"), null);

  const unknown = await visit("https://nobody.example.test/");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get("cache-control"), "no-store");
});

test("the platform's own address still serves the product page, with a nonce", async () => {
  const site = await visit("https://example.test/");
  assert.match(site.headers.get("x-middleware-rewrite")!, /\/platform-site$/);
  assert.ok(nonceIn(site.headers.get(REPORT_ONLY)));
  assert.equal((await visit("https://example.test/packages")).headers.get("location"), "https://example.test/");
});

test("the proxy adds no caching rule of its own", async () => {
  assert.equal((await visit("https://northwind.example.test/")).headers.get("cache-control"), null);
});
