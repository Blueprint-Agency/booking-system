import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_KEY, earlyReadsScript, takeEarlyRead } from "./early-reads.ts";

const API = "https://api.test/api/v1";
const realNow = Date.now;
const scope = globalThis as { window?: unknown };
afterEach(() => {
  delete scope.window;
  Date.now = realNow;
});

type Sent = { url: string; headers: Record<string, string>; credentials: string };

/** Run the head script as a browser opening `address` would, and return what it sent. */
function open(address: string, { token = null, cookie = "" }: { token?: string | null; cookie?: string } = {}) {
  const sent: Sent[] = [];
  const window: { __earlyReads?: Record<string, unknown> } = {};
  const { pathname, search } = new URL(address, "https://northwind.test");
  new Function("window", "location", "document", "localStorage", "fetch", earlyReadsScript({ apiBaseUrl: API, slug: "northwind" }))(
    window,
    { pathname, search },
    { cookie },
    { getItem: (key: string) => (key === TOKEN_KEY ? token : null) },
    (url: string, init: Sent) => {
      sent.push({ ...init, url });
      return Promise.resolve(new Response(url));
    },
  );
  scope.window = window;
  return sent;
}

const paths = (sent: Sent[]) => sent.map((s) => s.url.replace(API, ""));

test("a signed-out visitor's page sends only public reads, naming its studio and no session", () => {
  const sent = open("/");
  assert.deepEqual(paths(sent), ["/public/entities", "/public/locations", "/public/cancellation-policy"]);
  for (const { headers, credentials } of sent) {
    assert.equal(headers["X-Tenant-Slug"], "northwind");
    assert.equal(headers.Authorization, undefined);
    assert.equal(credentials, "omit");
  }
});

test("a member's page sends their own reads with their token, and the public ones without it", () => {
  for (const { url, headers } of open("/account?cancelled=1", { token: "tok" })) {
    assert.equal(headers.Authorization, url.includes("/public/") ? undefined : "Bearer tok", url);
  }
});

test("no read is sent twice", () => {
  for (const address of ["/", "/packages/yoga", "/checkout?kind=class&package=1", "/account", "/account/bookings"]) {
    const sent = paths(open(address, { token: "tok" }));
    assert.deepEqual(sent, [...new Set(sent)], address);
  }
});

test("the payment return and the sign-in pages send nothing of the member's but the session", () => {
  for (const address of ["/booking/confirmation?session_id=1", "/login", "/register", "/set-password"]) {
    assert.deepEqual(paths(open(address, { token: "tok" })), ["/auth/client/get-session", "/public/entities"], address);
  }
});

test("an impersonated session is left to the clients that send its grant", () => {
  assert.deepEqual(open("/account", { token: "tok", cookie: "a=1; __imp_grant=g" }), []);
  assert.deepEqual(open("/impersonate"), []);
});

test("an answer is handed out once, to the same read", async () => {
  open("/", { token: "tok" });
  const url = `${API}/me/packages`;
  const init = { headers: { Authorization: "Bearer tok" } };
  assert.equal(await (await takeEarlyRead(url, init)!).text(), url);
  assert.equal(takeEarlyRead(url, init), null);
  assert.equal(takeEarlyRead(`${API}/public/classes`), null);
});

test("an answer is never handed to another session, or to a call that is not a read", () => {
  open("/", { token: "tok" });
  assert.equal(takeEarlyRead(`${API}/me/packages`, { headers: { Authorization: "Bearer other" } }), null);
  assert.equal(takeEarlyRead(`${API}/me`), null);
  assert.equal(takeEarlyRead(`${API}/public/entities`, { method: "POST" }), null);
});

test("an old answer is dropped", () => {
  open("/");
  Date.now = () => realNow() + 60_000;
  assert.equal(takeEarlyRead(`${API}/public/entities`), null);
});

test("an answer cut off halfway is a failed read, and an error status is an answer", async () => {
  const run = async (response: Response) => {
    const window: { __earlyReads?: Record<string, { response: Promise<Response> }> } = {};
    new Function("window", "location", "document", "localStorage", "fetch", earlyReadsScript({ apiBaseUrl: API, slug: "northwind" }))(
      window,
      { pathname: "/login", search: "" },
      { cookie: "" },
      { getItem: () => null },
      () => Promise.resolve(response),
    );
    return window.__earlyReads![`${API}/public/entities`]!.response;
  };
  const cut = new ReadableStream({
    start(body) {
      body.enqueue(new TextEncoder().encode('{"entities":['));
      body.error(new TypeError("network error"));
    },
  });
  await assert.rejects(run(new Response(cut)));

  const refused = await run(new Response('{"error":"maintenance"}', { status: 503, headers: { "content-type": "application/json" } }));
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: "maintenance" });
});

test("in development, reads no page picked up are named 15 seconds after the load; in production nothing is", () => {
  const warned: unknown[][] = [];
  const later: { run: () => void; ms: number }[] = [];
  const visit = (warnUnread: boolean) => {
    let loaded = () => {};
    const window = { __earlyReads: {} as Record<string, unknown>, addEventListener: (_: string, f: () => void) => (loaded = f) };
    new Function(
      "window",
      "location",
      "document",
      "localStorage",
      "fetch",
      "setTimeout",
      "console",
      earlyReadsScript({ apiBaseUrl: API, slug: "northwind", warnUnread }),
    )(
      window,
      { pathname: "/packages", search: "" },
      { cookie: "" },
      { getItem: () => null },
      () => Promise.resolve(new Response("")),
      (run: () => void, ms: number) => later.push({ run, ms }),
      { warn: (...args: unknown[]) => warned.push(args) },
    );
    loaded();
    delete window.__earlyReads[`${API}/public/entities`];
    for (const { run } of later) run();
  };
  visit(false);
  assert.deepEqual([later, warned], [[], []]);
  visit(true);
  assert.equal(later[0]!.ms, 15_000);
  assert.deepEqual(warned.map(([, urls]) => urls), [[`${API}/public/online-payments`]]);
});

test("nothing in the page's settings can end the script element", () => {
  assert.ok(!earlyReadsScript({ apiBaseUrl: "https://x/</script>", slug: "a" }).includes("</script>"));
});
