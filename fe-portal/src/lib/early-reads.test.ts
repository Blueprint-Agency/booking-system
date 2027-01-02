import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  SCHEDULE_SCOPE_KEY,
  STAFF_TOKEN_KEY,
  STORAGE_KEY_LOC,
  STORAGE_KEY_SEVERAL,
  dropEarlyReads,
  earlyReadsScript,
  fetchFromApi,
  sendEarlyReads,
  takeEarlyRead,
  type EarlyUrl,
} from "./early-reads";

const API = "https://api.test/api/v1";
const LOCATION = "11111111-1111-4111-8111-111111111111";
const real = { now: Date.now, fetch: globalThis.fetch };
const scope = globalThis as { window?: unknown };

type Sent = { url: string; headers: Record<string, string>; credentials: string };
let sent: Sent[] = [];

interface Browser {
  token?: string | null;
  local?: Record<string, string>;
  session?: Record<string, string>;
  phone?: boolean;
}

/** Open `path` in a browser holding this, running the document's script as it would. */
function open(path: string, page: EarlyUrl[], { token = "tok", local = {}, session = {}, phone = false }: Browser = {}) {
  sent = [];
  const storage = (kept: Record<string, string>) => ({ getItem: (key: string) => kept[key] ?? null });
  const location = { pathname: path };
  const window = {
    location,
    localStorage: storage({ ...(token ? { [STAFF_TOKEN_KEY]: token } : {}), ...local }),
    sessionStorage: storage(session),
    matchMedia: () => ({ matches: phone }),
  };
  const fetch = (url: string, init: Sent) => {
    sent.push({ ...init, url });
    return Promise.resolve(new Response(`early ${url.replace(API, "")}`));
  };
  const script = earlyReadsScript({ apiBaseUrl: API, slug: "northwind", shell: ["/portal/auth/me"], page });
  new Function("window", "location", "fetch", script)(window, location, fetch);
  scope.window = window;
  return window;
}

const paths = () => sent.map((s) => s.url.replace(API, ""));
const auth = { headers: { Authorization: "Bearer tok" } };
const ask = async (path: string, init: RequestInit = auth) => (await fetchFromApi(API + path, init)).text();

beforeEach(() => {
  globalThis.fetch = (async (url: string) => new Response(`page's own ${String(url).replace(API, "")}`)) as typeof fetch;
});
afterEach(() => {
  delete scope.window;
  Date.now = real.now;
  globalThis.fetch = real.fetch;
});

test("a page's reads go out with the session token and the studio's slug, and no cookie", () => {
  open("/admin/receipts", ["/portal/admin/receipts"]);
  assert.deepEqual(paths(), ["/portal/auth/me", "/portal/admin/receipts"]);
  for (const { headers, credentials } of sent) {
    assert.equal(headers.Authorization, "Bearer tok");
    assert.equal(headers["X-Tenant-Slug"], "northwind");
    assert.equal(credentials, "omit");
  }
});

test("a signed-out browser sends nothing", () => {
  open("/admin/receipts", ["/portal/admin/receipts"], { token: null });
  assert.deepEqual(sent, []);
});

test("the active location is the one this browser remembers, and a read that needs one waits for the page without it", () => {
  const page = ["/portal/admin/rooms?location_id={location}"];
  open("/admin/rooms", page, { local: { [STORAGE_KEY_LOC]: LOCATION } });
  assert.deepEqual(paths(), ["/portal/auth/me", `/portal/admin/rooms?location_id=${LOCATION}`]);
  open("/admin/rooms", page);
  assert.deepEqual(paths(), ["/portal/auth/me"]);
});

test("attendance names the location only where the studio has several", () => {
  const page = ["/portal/admin/check-in?location_id={several}"];
  const at = (several?: string) => {
    open("/admin/check-in", page, { local: { [STORAGE_KEY_LOC]: LOCATION, ...(several && { [STORAGE_KEY_SEVERAL]: several }) } });
    return paths().slice(1);
  };
  assert.deepEqual(at("1"), [`/portal/admin/check-in?location_id=${LOCATION}`]);
  assert.deepEqual(at("0"), ["/portal/admin/check-in"]);
  assert.deepEqual(at(), []);
});

test("a timetable opens on the day on a phone and the week elsewhere, unless the tab remembers where it was", () => {
  const page: EarlyUrl[] = [["position", "/day", "/week"]];
  open("/admin/schedule", page, { phone: true });
  assert.deepEqual(paths().slice(1), ["/day"]);
  open("/admin/schedule", page);
  assert.deepEqual(paths().slice(1), ["/week"]);
  open("/admin/schedule", page, { session: { position: "{}" } });
  assert.deepEqual(paths().slice(1), []);
});

test("an instructor on the Full studio schedule is not read their own", () => {
  open("/instructor/schedule", ["/portal/instructor/schedule?from=a&to=b"], { session: { [SCHEDULE_SCOPE_KEY]: "studio" } });
  assert.deepEqual(paths(), ["/portal/auth/me"]);
});

test("an answer is handed out once: the next read of the same thing asks the backend", async () => {
  open("/admin/receipts", ["/portal/admin/receipts"]);
  assert.equal(await ask("/portal/admin/receipts"), "early /portal/admin/receipts");
  assert.equal(await ask("/portal/admin/receipts"), "page's own /portal/admin/receipts");
});

test("an answer goes only to the page it was asked for, and the shell's to any", async () => {
  const window = open("/admin/receipts", ["/portal/admin/entities"]);
  window.location.pathname = "/admin/classes";
  assert.equal(await ask("/portal/admin/entities"), "page's own /portal/admin/entities");
  assert.equal(await ask("/portal/auth/me"), "early /portal/auth/me");
});

test("an answer is never handed to another session, nor after 15 seconds", async () => {
  const page = ["/portal/admin/clients/1"];
  open("/admin/customers/1", page);
  assert.equal(takeEarlyRead(`${API}/portal/admin/clients/1`, { headers: { Authorization: "Bearer other" } }), null);
  open("/admin/customers/1", page);
  Date.now = () => real.now() + 60_000;
  assert.equal(await ask("/portal/admin/clients/1"), "page's own /portal/admin/clients/1");
});

test("a sign-out or a change of location (`dropEarlyReads`) forgets every answer left", async () => {
  open("/admin/check-in", ["/portal/admin/check-in"]);
  dropEarlyReads();
  assert.equal(await ask("/portal/admin/check-in"), "page's own /portal/admin/check-in");
  assert.equal(await ask("/portal/auth/me"), "page's own /portal/auth/me");
});

test("a write forgets every answer from before it, as it is sent and as it answers", async () => {
  open("/admin/check-in", ["/portal/admin/check-in"]);
  let saved = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") await new Promise<void>((resolve) => (saved = resolve));
    return new Response(`page's own ${String(url).replace(API, "")}`);
  }) as typeof fetch;
  const write = fetchFromApi(`${API}/portal/admin/check-in`, { method: "POST" });
  assert.equal(await ask("/portal/admin/check-in"), "page's own /portal/admin/check-in");

  // A link followed while the write is under way sends nothing: it could be answered from before it.
  sent = [];
  sendEarlyReads(["/portal/admin/check-in"], "/admin/check-in");
  assert.deepEqual(sent, []);
  saved();
  await write;
  sendEarlyReads(["/portal/admin/check-in"], "/admin/check-in");
  assert.deepEqual(paths(), ["/portal/admin/check-in"]);
});

test("following a link drops what the last page left unread", async () => {
  const window = open("/admin/receipts", ["/portal/admin/receipts"]);
  sendEarlyReads(["/portal/admin/clients/1"], "/admin/customers/1");
  assert.equal(await ask("/portal/admin/receipts"), "page's own /portal/admin/receipts");
  window.location.pathname = "/admin/customers/1";
  assert.equal(await ask("/portal/admin/clients/1"), "early /portal/admin/clients/1");
});

test("an early read lost to the network is sent again, and an error status is an answer", async () => {
  const window = open("/admin/receipts", []) as unknown as Window;
  const hold = (response: Promise<Response>) => {
    response.catch(() => {});
    window.__earlyReads!.reads[`${API}/x`] = { auth: "Bearer tok", at: Date.now(), page: null, response };
  };
  hold(Promise.reject(new TypeError("Load failed")));
  assert.equal(await ask("/x"), "page's own /x");
  hold(Promise.resolve(new Response("no", { status: 403 })));
  assert.equal((await fetchFromApi(`${API}/x`, auth)).status, 403);
});

test("without the script (the super portal, or a browser that refused it) every read is the page's own", async () => {
  scope.window = { location: { pathname: "/platform" } };
  sendEarlyReads(["/x"], "/platform");
  dropEarlyReads();
  assert.equal(await ask("/x"), "page's own /x");
});

test("nothing in the page's settings can end the script element", () => {
  const script = earlyReadsScript({ apiBaseUrl: "https://x/</script>", slug: "a", shell: [], page: ["/</script>"] });
  assert.ok(!script.includes("</script>"));
});
