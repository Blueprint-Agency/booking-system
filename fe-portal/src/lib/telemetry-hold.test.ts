import test from "node:test";
import assert from "node:assert/strict";
import { telemetryHold } from "./telemetry-hold";

/** A stand-in SDK that notes each error with the user it would go out under. */
function setup(starts: ("ok" | "throws")[], most = 50) {
  const sent: string[] = [];
  const heard: string[] = [];
  let as: string | null = null;
  const sdk = { push: (error: string) => sent.push(`${error} as ${as}`) };
  const hold = telemetryHold<typeof sdk, string>({
    start: async () => {
      if (starts.shift() === "throws") throw new Error("no start");
      return sdk;
    },
    onStarted: () => heard.push("started"),
    onFailed: () => heard.push("failed"),
    tag: (_sdk, user) => {
      as = user;
    },
    most,
  });
  const push = (error: string) => hold.send((s) => s.push(error));
  return { hold, push, sent, heard };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("an early error goes out once the SDK starts, and a later one at once", async () => {
  const { push, sent, heard } = setup(["ok"]);
  push("early");
  assert.deepEqual(sent, []);
  await settled();
  push("late");
  assert.deepEqual(sent, ["early as null", "late as null"]);
  assert.deepEqual(heard, ["started"]);
});

test("a start that throws does not count as started, loses nothing, and is tried again at the next error", async () => {
  const { push, sent, heard } = setup(["throws", "ok"]);
  push("first");
  await settled();
  assert.deepEqual(heard, ["failed"]);
  assert.deepEqual(sent, []);
  push("second");
  await settled();
  assert.deepEqual(heard, ["failed", "started"]);
  assert.deepEqual(sent, ["first as null", "second as null"]);
});

test("each held error goes out under whoever was signed in when it happened", async () => {
  const { hold, push, sent } = setup(["ok"]);
  hold.setUser("ana");
  push("ana's");
  hold.setUser(null);
  push("nobody's");
  hold.setUser("ben");
  push("ben's");
  await settled();
  push("after");
  assert.deepEqual(sent, ["ana's as ana", "nobody's as null", "ben's as ben", "after as ben"]);
});

test("a full hold drops errors past its limit but never a change of user", async () => {
  const { hold, push, sent } = setup(["ok"], 2);
  hold.setUser("ana");
  for (const error of ["1", "2", "3"]) push(error);
  hold.setUser("ben");
  await settled();
  push("after");
  assert.deepEqual(sent, ["1 as ana", "2 as ana", "after as ben"]);
});

test("one held error that cannot be sent does not lose the ones behind it", async () => {
  const { hold, push, sent, heard } = setup(["ok"]);
  hold.send(() => {
    throw new Error("bad");
  });
  push("next");
  await settled();
  assert.deepEqual(sent, ["next as null"]);
  assert.deepEqual(heard, ["started", "failed"]);
});
