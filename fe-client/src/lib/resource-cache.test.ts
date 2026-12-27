import test from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-modules.ts";

/** React, as far as one component's hooks go: state and refs by position, effects after each render. */
stubModules({
  react: `
    export const run = { slots: [], at: 0, effects: [], hydrating: false };
    const slot = (make) => (run.slots[run.at++] ??= { v: make() });
    export const useRef = (v) => slot(() => ({ current: v })).v;
    export const useState = (v) => {
      const s = slot(typeof v === "function" ? v : () => v);
      return [s.v, (n) => { s.v = typeof n === "function" ? n(s.v) : n; }];
    };
    export const useCallback = (f) => slot(() => f).v;
    export const useSyncExternalStore = (_, get, server) => (run.hydrating ? server() : get());
    export const useEffect = (f, deps) => {
      const s = slot(() => null);
      if (!s.v || deps.some((d, i) => d !== s.v[i])) run.effects.push(f);
      s.v = deps;
    };`,
});
const { run } = (await import("react")) as unknown as {
  run: { slots: unknown[]; at: number; effects: (() => void)[]; hydrating: boolean };
};
const { useCachedResource } = await import("./resource-cache.ts");

/** One mounted component reading `key`; `draw` renders it again and returns what it was given. */
function mount(fetcher: () => Promise<string>, { hydrating }: { hydrating: boolean }) {
  const slots: unknown[] = [];
  const draw = (key: string | null, inHydration = false) => {
    Object.assign(run, { slots, at: 0, effects: [], hydrating: inHydration });
    const { data, loading } = useCachedResource(key, fetcher);
    for (const effect of run.effects) effect();
    return { data, loading };
  };
  return { first: (key: string | null) => draw(key, hydrating), draw };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A backend read that counts how often it is sent. */
function counted(answer: string) {
  const fetcher = () => {
    fetcher.sent++;
    return Promise.resolve(answer);
  };
  fetcher.sent = 0;
  return fetcher;
}

test("a page hydrating after the frame has read the same thing uses that read, and a later page reads it again", async () => {
  const fetcher = counted("entities");
  mount(fetcher, { hydrating: true }).first("public:entities");
  await settle();
  assert.equal(fetcher.sent, 1);

  const page = mount(fetcher, { hydrating: true });
  assert.deepEqual(page.first("public:entities"), { data: null, loading: true });
  assert.deepEqual(page.draw("public:entities"), { data: "entities", loading: false });
  await settle();
  assert.equal(fetcher.sent, 1);

  mount(fetcher, { hydrating: false }).first("public:entities");
  await settle();
  assert.equal(fetcher.sent, 2);
});

test("a hydrated page that goes back to a filter it has read before still reads it again", async () => {
  const fetcher = counted("classes");
  const page = mount(fetcher, { hydrating: true });
  page.first("classes:a");
  await settle();
  page.draw("classes:b");
  await settle();
  page.draw("classes:a");
  await settle();
  assert.equal(fetcher.sent, 3);
});
