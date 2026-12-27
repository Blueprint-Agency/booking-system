import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-modules.ts";

/**
 * The three API clients on a page whose head script has already sent its reads
 * (`early-reads.ts`): `api-request.ts`, `api-url.ts` and the auth client.
 */
stubModules({
  react: "export const useSyncExternalStore = () => true;",
  "better-auth/client/plugins": "export const emailOTPClient = () => ({});",
  "better-auth/react": `export const createAuthClient = (options) => {
    globalThis.__authFetch = options.fetchOptions.customFetchImpl;
    return { $store: { notify() {} }, signOut: async () => {} };
  };`,
});

const API = "https://api.test/api/v1";
process.env.NEXT_PUBLIC_API_URL = "https://api.test";
const scope = globalThis as unknown as {
  window?: { location: { host: string }; addEventListener(): void; __earlyReads?: Record<string, unknown> };
  document: unknown;
  __authFetch: typeof fetch;
};
const page = () => ({ location: { host: "northwind.test" }, addEventListener() {} });
scope.window = page();
scope.document = { cookie: "", addEventListener() {} };
const { sendApiRequest } = await import("./api-request.ts");
const { fetchApi } = await import("./api-url.ts");
const { adoptMemberSession, signOutMember } = await import("./member-auth.ts");

const auth = { Authorization: "Bearer tok" };
const clients: Record<string, (path: string, init?: RequestInit) => Promise<string>> = {
  "api-request": async (path, init) =>
    String((await sendApiRequest(API + path, { ...init, headers: auth }, { report() {}, label: "Client API" })).body),
  "api-url": async (path, init) => (await fetchApi(path, { ...init, headers: auth })).text(),
  "member-auth": async (path, init) => (await scope.__authFetch(API + path, { ...init, headers: auth })).text(),
};

const real = { fetch: globalThis.fetch, timeout: AbortSignal.timeout };
let sent: { url: string; init?: RequestInit }[] = [];
let answer: (init?: RequestInit) => Promise<Response>;

beforeEach(() => {
  sent = [];
  scope.window = page();
  answer = async () => new Response("from the backend");
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), init });
    return answer(init);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = real.fetch;
  AbortSignal.timeout = real.timeout;
});

function early(path: string, response: Promise<Response>) {
  response.catch(() => {});
  (scope.window!.__earlyReads ??= {})[API + path] = { auth: auth.Authorization, at: Date.now(), response };
}

/** Never answers, and gives up as `fetch` does when its signal says so. It keeps the process up, as a socket would. */
const hang = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const socket = setInterval(() => {}, 1_000);
    init!.signal!.addEventListener("abort", () => {
      clearInterval(socket);
      reject(init!.signal!.reason);
    });
  });

for (const [name, read] of Object.entries(clients)) {
  test(`${name}: an early read lost to the network is sent again, and only then`, async () => {
    early("/me", Promise.reject(new TypeError("Load failed")));
    assert.equal(await read("/me"), "from the backend");
    assert.equal(sent.length, 1);

    early("/me", new Promise((resolve) => setTimeout(() => resolve(new Response("early")), 10)));
    assert.equal(await read("/me"), "early");
    assert.equal(sent.length, 1);
  });

  test(`${name}: an early refusal is the answer`, async () => {
    early("/me", Promise.resolve(new Response("refused", { status: 503 })));
    assert.equal(await read("/me"), "refused");
    assert.equal(sent.length, 0);
  });

  test(`${name}: a caller giving up while the early read is out is not sent for`, async () => {
    early("/me", new Promise(() => {}));
    const caller = new AbortController();
    const reading = read("/me", { signal: caller.signal });
    caller.abort(new Error("gave up"));
    await assert.rejects(reading, /gave up/);
    assert.equal(sent.length, 0);
  });

  test(`${name}: a write drops the answers from before it`, async () => {
    early("/me/waitlist", Promise.resolve(new Response("before")));
    await read("/me/waitlist", { method: "POST" });
    assert.equal(await read("/me/waitlist"), "from the backend");
  });
}

test("a caller that asks late still has its whole deadline", async () => {
  // 15 s is 150 ms here.
  AbortSignal.timeout = (ms) => real.timeout.call(AbortSignal, ms / 100);
  answer = hang;
  early("/me", hang({ signal: AbortSignal.timeout(15_000) }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  const asked = performance.now();
  await assert.rejects(clients["api-request"]!("/me"), { name: "TimeoutError" });
  assert.ok(performance.now() - asked >= 145, "gave up before 15 s of its own");
});

test("signing in and signing out drop what was read before", async () => {
  early("/me", Promise.resolve(new Response("the last member")));
  adoptMemberSession("new");
  assert.equal(scope.window!.__earlyReads, undefined);

  early("/me", Promise.resolve(new Response("the last member")));
  await signOutMember();
  assert.equal(scope.window!.__earlyReads, undefined);
});
