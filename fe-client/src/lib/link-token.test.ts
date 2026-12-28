import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { forgetLinkToken, hideLinkToken, takeLinkToken } from "./link-token.ts";

/** One browser tab: its address, its history, and storage that outlives a reload. */
let stored: Map<string, string>;
let blocked: boolean;
const scope = globalThis as unknown as { window: unknown };

function open(address: string): void {
  const location = new URL(address, "https://northwind.example.test");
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

test("a mailed link's token leaves the address bar and survives a reload of the tab", () => {
  open("/set-password?token=abc%2B1&from=mail#top");
  assert.equal(takeLinkToken("token"), "abc+1");
  hideLinkToken("token");
  assert.equal(address(), "/set-password?from=mail#top");

  open(address());
  assert.equal(takeLinkToken("token"), "abc+1");
});

test("a newer link replaces the one before it", () => {
  open("/set-password?token=old");
  takeLinkToken("token");
  open("/set-password?token=new");
  assert.equal(takeLinkToken("token"), "new");
  open("/set-password");
  assert.equal(takeLinkToken("token"), "new");
});

test("a spent token, and one the backend turned away, are gone", () => {
  open("/set-password?token=abc");
  takeLinkToken("token");
  hideLinkToken("token");
  forgetLinkToken("token");
  assert.equal(takeLinkToken("token"), null);

  open("/set-password?token=abc");
  takeLinkToken("token");
  open("/set-password?error=INVALID_TOKEN");
  assert.equal(takeLinkToken("token"), null);
  open("/set-password");
  assert.equal(takeLinkToken("token"), null);
});

test("a token belongs to the page its link opened", () => {
  open("/set-password?token=abc");
  takeLinkToken("token");
  open("/login");
  assert.equal(takeLinkToken("token"), null);
});

test("with storage blocked the address keeps the token, so a reload still works", () => {
  blocked = true;
  open("/set-password?token=abc");
  assert.equal(takeLinkToken("token"), "abc");
  hideLinkToken("token");
  assert.equal(address(), "/set-password?token=abc");
  forgetLinkToken("token");
});
