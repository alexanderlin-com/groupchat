import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopAlarms, type LoopStats, runLoop, Serial } from "../src/node/loop";

test("Serial runs tasks one at a time, in order, and survives failures", async () => {
  const serial = new Serial();
  const order: string[] = [];
  let running = 0;
  const task = (name: string, ms: number, fail = false) => () =>
    new Promise<string>((resolve, reject) => {
      running++;
      assert.equal(running, 1, "never two tasks at once");
      setTimeout(() => {
        order.push(name);
        running--;
        fail ? reject(new Error(name)) : resolve(name);
      }, ms);
    });
  const results = await Promise.allSettled([serial.run(task("a", 20)), serial.run(task("b", 1, true)), serial.run(task("c", 5))]);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(results[1].status, "rejected");
  assert.equal(results[2].status, "fulfilled");
});

test("the loop runs a due alarm, sleeps while none is set, and wakes when one is set", async () => {
  const alarms = new LoopAlarms();
  const serial = new Serial();
  const stats: LoopStats = { steps: 0 };
  let stop = false;
  let steps = 0;
  await alarms.set(Date.now());
  const loop = runLoop(
    alarms,
    serial,
    async () => {
      steps++;
    },
    stats,
    () => stop
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(steps, 1, "ran the due alarm once; no alarm set afterwards");
  await alarms.set(Date.now() + 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(steps, 2);
  stop = true;
  alarms.interrupt();
  await loop;
  assert.equal(stats.steps, 2);
});

test("a failing step is logged, not fatal", async () => {
  const alarms = new LoopAlarms();
  let stop = false;
  await alarms.set(Date.now());
  const loop = runLoop(alarms, new Serial(), async () => Promise.reject(new Error("boom")), { steps: 0 }, () => stop);
  await new Promise((r) => setTimeout(r, 10));
  stop = true;
  alarms.interrupt();
  await loop;
});
