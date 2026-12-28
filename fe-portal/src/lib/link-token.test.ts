import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { forgetLinkToken, hideLinkToken, takeLinkToken } from "./link-token";

/** One browser tab: its address, its history, and storage that outlives a reload. */
let stored: Map<string, string>;
let blocked: boolean;
const scope = globalThis as unknown as { window: unknown };

function open(address: string, how: "navigate" | "reload" | "back_forward" = "navigate"): void {
  const location = new URL(address, "https://northwind.portal.example.test");
  mock.method(performance, "getEntriesByType", () => [{ type: how }] as unknown as PerformanceEntryList);
  scope.window = {
    location,
    history: { replaceState: (_: unknown, __: string, to: string) => void (location.href = new URL(to, location).href) },
    get sessionStorage() {
      if (blocked) throw new Error("storage is blocked");
      return {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
      };
    },
  };
}
const address = () => {
  const { pathname, search, hash } = (scope.window as { location: URL }).location;
  return pathname + search + hash;
};

beforeEach(() => {
  stored = new Map();
  blocked = false;
});

test("an invitation's token leaves the address bar and survives a reload of the tab", () => {
  open("/signup?invite_email=x%40example.test&invite_token=abc%2B1#top");
  assert.equal(takeLinkToken("invite_token"), "abc+1");
  hideLinkToken("invite_token");
  assert.equal(address(), "/signup?invite_email=x%40example.test#top");

  open(address(), "reload");
  assert.equal(takeLinkToken("invite_token"), "abc+1");
});

test("a newer link replaces the one before it", () => {
  open("/confirm-email?token=old");
  takeLinkToken("token");
  open("/confirm-email?token=new");
  assert.equal(takeLinkToken("token"), "new");
  open("/confirm-email");
  assert.equal(takeLinkToken("token"), "new");
});

test("a spent token, and one the backend turned away, are gone", () => {
  open("/confirm-email?token=abc");
  takeLinkToken("token");
  hideLinkToken("token");
  forgetLinkToken("token");
  assert.equal(takeLinkToken("token"), null);

  open("/login?token=abc");
  takeLinkToken("token");
  open("/login?error=INVALID_TOKEN", "reload");
  assert.equal(takeLinkToken("token"), null);
});

test("the sign-in page finds a reset token after a reload, and not when opened afresh", () => {
  open("/login?token=abc");
  takeLinkToken("token", { onlyOnReload: true });
  hideLinkToken("token");
  open("/login", "reload");
  assert.equal(takeLinkToken("token", { onlyOnReload: true }), "abc");

  open("/login");
  assert.equal(takeLinkToken("token", { onlyOnReload: true }), null);
  open("/login", "reload");
  assert.equal(takeLinkToken("token", { onlyOnReload: true }), null);
});

test("the sign-in page finds a reset token when the browser restores a tab it dropped in the background", () => {
  open("/login?token=abc");
  takeLinkToken("token", { onlyOnReload: true });
  hideLinkToken("token");
  open("/login", "back_forward");
  assert.equal(takeLinkToken("token", { onlyOnReload: true }), "abc");
});

test("a token can be dropped after its page has been left", () => {
  open("/login?token=abc");
  takeLinkToken("token");
  open("/admin");
  forgetLinkToken("token", "/login");
  open("/login", "reload");
  assert.equal(takeLinkToken("token"), null);
});

test("with storage blocked the address keeps the token, so a reload still works", () => {
  blocked = true;
  open("/signup?invite_token=abc");
  assert.equal(takeLinkToken("invite_token"), "abc");
  hideLinkToken("invite_token");
  assert.equal(address(), "/signup?invite_token=abc");
  forgetLinkToken("invite_token");
});
