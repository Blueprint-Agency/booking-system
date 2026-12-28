import test, { after, afterEach, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import type proxyFn from "./proxy";

const REPORT_ONLY = "content-security-policy-report-only";
const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
let proxy: typeof proxyFn;

before(async () => {
  process.env.NEXT_PUBLIC_API_URL = "https://api.test";
  process.env.NEXT_PUBLIC_ROOT_DOMAIN = "portal.example.test";
  // Read when the modules load, so after the environment is set.
  ({ default: proxy } = await import("./proxy"));
});
after(() => {
  process.env = realEnv;
});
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

test("every page view is given a nonce of its own, the same one to the browser and to Next", async () => {
  const urls = ["https://northwind.portal.example.test/login", "https://admin.portal.example.test/platform"];
  const [one, two] = await Promise.all(urls.map((url) => visit(url)));
  const nonce = nonceIn(one!.headers.get(REPORT_ONLY));
  assert.ok(nonce);
  assert.equal(forwarded(one!, REPORT_ONLY), one!.headers.get(REPORT_ONLY));
  assert.ok(nonceIn(two!.headers.get(REPORT_ONLY)));
  assert.notEqual(nonceIn(two!.headers.get(REPORT_ONLY)), nonce);
});

test("the nonce policy admits no inline script without it, and is not the enforced one", async () => {
  const res = await visit("https://northwind.portal.example.test/login");
  const scripts = /script-src ([^;]*)/.exec(res.headers.get(REPORT_ONLY)!)![1]!;
  assert.doesNotMatch(scripts, /unsafe-inline/);
  assert.equal(res.headers.get("content-security-policy"), null);
});

test("a caller cannot choose the nonce", async () => {
  const res = await visit("https://northwind.portal.example.test/login", {
    "content-security-policy": "script-src 'nonce-chosen'",
    [REPORT_ONLY]: "script-src 'nonce-chosen'",
  });
  assert.equal(forwarded(res, "content-security-policy"), null);
  assert.doesNotMatch(forwarded(res, REPORT_ONLY)!, /chosen/);
  assert.doesNotMatch(res.headers.get(REPORT_ONLY)!, /chosen/);
});

test("the studio is still the hostname's, and never the caller's to name", async () => {
  const res = await visit("https://northwind.portal.example.test/admin", { "x-tenant-slug": "acme" });
  assert.equal(forwarded(res, "x-tenant-slug"), "northwind");
  assert.equal(forwarded(res, "x-tenant-id"), "t1");
  assert.equal(res.headers.get("cache-control"), null);

  const unknown = await visit("https://nobody.portal.example.test/");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get("cache-control"), "no-store");
});

test("the two products keep to their own hostnames", async () => {
  assert.equal((await visit("https://northwind.portal.example.test/platform")).status, 404);
  const wrongTurn = await visit("https://admin.portal.example.test/admin/schedule");
  assert.equal(wrongTurn.headers.get("location"), "https://admin.portal.example.test/platform");
});
