import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-modules.ts";

/**
 * Which session this browser holds, and that an impersonation grant never
 * outlives the session it came with (`member-auth.ts`).
 */
stubModules({
  react: "export const useSyncExternalStore = () => true;",
  "better-auth/client/plugins": "export const emailOTPClient = () => ({});",
  "better-auth/react": `export const createAuthClient = (options) => {
    globalThis.__authOptions = options.fetchOptions;
    return { $store: { notify() {} }, signOut: async () => {} };
  };`,
});

const store = new Map<string, string>();
const jar = new Map<string, string>();
const scope = globalThis as unknown as {
  window?: unknown;
  document: unknown;
  __authOptions: {
    onResponse(context: { response: Response }): void;
    onSuccess(context: { data: unknown; request: { url: string; headers: Headers } }): void;
  };
};
process.env.NEXT_PUBLIC_API_URL = "https://api.test";
scope.window = {
  location: { host: "northwind.localhost:3000", protocol: "https:" },
  addEventListener() {},
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  },
};
/** A cookie jar as the browser keeps one: `max-age=0` removes. */
scope.document = {
  addEventListener() {},
  get cookie() {
    return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  },
  set cookie(assignment: string) {
    const [pair, ...attributes] = assignment.split(";").map((part) => part.trim());
    const [name, value] = pair!.split("=") as [string, string];
    if (attributes.includes("max-age=0")) jar.delete(name);
    else jar.set(name, value);
  },
};

const { adoptImpersonation, adoptMemberSession, handleExpiredSession, readMemberToken, signOutMember } = await import(
  "./member-auth.ts"
);
const { currentImpersonationGrant } = await import("./impersonation-handoff.ts");

const realFetch = globalThis.fetch;
let asked: { url: string; headers: Headers }[] = [];

/**
 * The backend's rule for `/me` (`be/src/middleware/client-impersonation.ts`):
 * an impersonation session needs its own grant, and a grant on any other
 * session is refused.
 */
beforeEach(() => {
  asked = [];
  adoptMemberSession("member-session");
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    asked.push({ url: String(url), headers });
    const paired =
      headers.get("authorization") === "Bearer acting-session" && headers.get("x-impersonation-grant") === "its-grant";
    return Response.json(paired ? { id: "c1" } : { error: "impersonation_grant_mismatch" }, {
      status: paired ? 200 : 401,
    });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const impersonate = async () =>
  assert.equal(await adoptImpersonation({ token: "acting-session", grant: "its-grant" }), true);

/** Better Auth handing the browser a session token, as a sign-in or a refresh does. */
const handToken = (token: string) =>
  scope.__authOptions.onResponse({ response: new Response(null, { headers: { "set-auth-token": token } }) });

test("a token and grant the backend accepts together become this browser's session", async () => {
  await impersonate();
  assert.equal(readMemberToken(), "acting-session");
  assert.equal(currentImpersonationGrant(), "its-grant");
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.url, "https://api.test/api/v1/me");
  assert.equal(asked[0]!.headers.get("x-tenant-slug"), "northwind");
});

test("a pair the backend refuses leaves the session already here alone", async () => {
  for (const pair of [
    { token: "an-ordinary-session", grant: "its-grant" },
    { token: "acting-session", grant: "another-grant" },
  ]) {
    assert.equal(await adoptImpersonation(pair), false);
    assert.equal(readMemberToken(), "member-session");
    assert.equal(currentImpersonationGrant(), null);
  }
});

test("no answer, and a value no header can carry, leave the session already here alone", async () => {
  assert.equal(await adoptImpersonation({ token: "acting-session", grant: "gr\u2603nt" }), false);
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  assert.equal(await adoptImpersonation({ token: "acting-session", grant: "its-grant" }), false);
  assert.equal(readMemberToken(), "member-session");
});

test("signing in drops the grant, by password and by a session handed over", async () => {
  await impersonate();
  handToken("next-member.signature");
  assert.equal(currentImpersonationGrant(), null);

  await impersonate();
  adoptMemberSession("next-member");
  assert.equal(currentImpersonationGrant(), null);
});

test("signing out and an expired session drop the grant", async () => {
  await impersonate();
  await signOutMember();
  assert.equal(currentImpersonationGrant(), null);
  assert.equal(readMemberToken(), null);

  await impersonate();
  handleExpiredSession("acting-session");
  assert.equal(currentImpersonationGrant(), null);
  assert.equal(readMemberToken(), null);
});

test("the backend saying nobody is signed in drops the grant, unless it was asked about another session", async () => {
  /** Better Auth's session read, answered `data` for the token it was sent with. */
  const sessionRead = (sent: string, data: unknown) =>
    scope.__authOptions.onSuccess({
      data,
      request: {
        url: "https://api.test/api/v1/auth/client/get-session",
        headers: new Headers({ Authorization: `Bearer ${sent}` }),
      },
    });

  await impersonate();
  sessionRead("acting-session", { session: { id: "s1" }, user: { id: "u1" } });
  sessionRead("member-session", null);
  assert.equal(currentImpersonationGrant(), "its-grant");

  sessionRead("acting-session", null);
  assert.equal(currentImpersonationGrant(), null);
});

test("a refreshed token for the same impersonation session keeps its grant", async () => {
  await impersonate();
  // The refresh hands the same session back signed, and percent-encoded.
  handToken("acting-session.c2ln%3D");
  assert.equal(currentImpersonationGrant(), "its-grant");
  assert.equal(readMemberToken(), "acting-session.c2ln%3D");
});
