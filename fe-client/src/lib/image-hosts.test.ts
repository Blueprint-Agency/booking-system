import test from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-modules.ts";

stubModules({});
// The config as Vercel builds it, without the local-only workspace root.
process.env.VERCEL = "1";
const { default: config } = await import("../../next.config.ts");
const { default: matcher } = await import("next/dist/shared/lib/match-remote-pattern.js");
const { imageIsOptimized } = await import("./image-hosts.ts");
const { img } = await import("../data/images.ts");

/** Whether the image optimizer would fetch `url`: Next's own answer for this config. */
const optimizerFetches = (url: string) => matcher.hasRemoteMatch([], config.images!.remotePatterns!, new URL(url));

const STOCK = img("hero-yoga-01").unsplash;
const UPLOADED = "https://cdn.reservetoday.app/tenants/t1/logo.png";

test("the optimizer fetches from the platform's CDN and the stock photos, and no other host", () => {
  assert.equal(optimizerFetches(UPLOADED), true);
  assert.equal(optimizerFetches(STOCK), true);
  for (const url of [
    "https://i0.wp.com/any-site.test/wp-content/uploads/a.jpg",
    "https://placehold.co/600x400",
    "https://placeholder.co/600x400",
    "https://cdn.reservetoday.app.any-site.test/a.jpg",
    "http://cdn.reservetoday.app/a.jpg",
  ]) {
    assert.equal(optimizerFetches(url), false, url);
  }
});

test("a page asks the optimizer only for what it would fetch; the browser loads the rest itself", () => {
  assert.equal(imageIsOptimized(UPLOADED), true);
  assert.equal(imageIsOptimized(STOCK), true);
  assert.equal(imageIsOptimized("https://i0.wp.com/studio.test/wp-content/uploads/front-desk.jpg"), false);
  assert.equal(imageIsOptimized("https://studio.test/front-desk.jpg"), false);
  assert.equal(imageIsOptimized("not a url"), false);
});

test("responses do not name the framework", () => {
  assert.equal(config.poweredByHeader, false);
});
