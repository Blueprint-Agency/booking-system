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

test("nothing in the page's settings can end the script element", () => {
  assert.ok(!earlyReadsScript({ apiBaseUrl: "https://x/</script>", slug: "a" }).includes("</script>"));
});
