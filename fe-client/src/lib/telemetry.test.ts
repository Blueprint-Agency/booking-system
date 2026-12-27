import test from "node:test";
import assert from "node:assert/strict";
import { stubModules } from "./test-modules.ts";

process.env.NEXT_PUBLIC_FARO_COLLECTOR_URL = "https://collector.test/x";
stubModules({ "./telemetry-faro.ts": "export const initFaro = () => globalThis.__faro;" });

const calls: string[] = [];
Object.assign(globalThis, {
  __faro: {
    api: {
      pushError: (error: Error) => calls.push(`error ${error.message}`),
      setUser: (user: { id: string }) => calls.push(`user ${user.id}`),
      resetUser: () => calls.push("no user"),
    },
  },
  window: { addEventListener() {}, removeEventListener() {} },
  document: { readyState: "loading" },
});
const { startTelemetry, pushTelemetryError, setTelemetryUser, clearTelemetryUser } = await import("./telemetry.ts");

test("a burst of errors before the SDK arrives never leaves later ones under the wrong member", async () => {
  startTelemetry();
  setTelemetryUser("member-a", null);
  for (let i = 0; i < 60; i++) pushTelemetryError(new Error(`loop ${i}`));
  clearTelemetryUser();
  setTelemetryUser("member-b", null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  pushTelemetryError(new Error("later"));

  // Those kept are still the first member's, and the error after them is the second's.
  assert.deepEqual(calls.slice(0, 2), ["user member-a", "error loop 0"]);
  assert.deepEqual(calls.slice(-2), ["user member-b", "error later"]);
  assert.equal(calls.filter((call) => call.startsWith("user")).length, 2);
});
