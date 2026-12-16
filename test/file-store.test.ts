import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { acquirePidLock, FileStore } from "../src/node/file-store";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a new directory is a fresh start", () => {
  assert.equal(new FileStore(dir).fresh, true);
});

test("put persists atomically and survives a restart", async () => {
  const store = new FileStore(dir);
  await store.put("state", { energy: 42, channels: { a: { transcript: ["x"] } } });
  await store.put("paused", true);
  assert.deepEqual(readdirSync(dir).sort(), ["state.json"], "no temp file is left behind");

  const reopened = new FileStore(dir);
  assert.equal(reopened.fresh, false);
  assert.deepEqual(await reopened.get("state"), { energy: 42, channels: { a: { transcript: ["x"] } } });
  assert.equal(await reopened.get("paused"), true);
});

test("delete persists", async () => {
  const store = new FileStore(dir);
  await store.put("poke", "general");
  assert.equal(await store.delete("poke"), true);
  assert.equal(await new FileStore(dir).get("poke"), undefined);
});

test("values are copies, so callers can't change stored state by accident", async () => {
  const store = new FileStore(dir);
  const state = { energy: 1 };
  await store.put("state", state);
  state.energy = 99;
  const loaded = (await store.get<{ energy: number }>("state"))!;
  assert.equal(loaded.energy, 1);
  loaded.energy = 77;
  assert.equal((await store.get<{ energy: number }>("state"))!.energy, 1);
});

test("concurrent writes are serialized and the last one wins", async () => {
  const store = new FileStore(dir);
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.put("n", i)));
  assert.equal(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).n, 19);
});

test("a corrupt state file is an error, never silently replaced", () => {
  writeFileSync(join(dir, "state.json"), "{ not json");
  assert.throws(() => new FileStore(dir));
});

test("the pid lock takes over a stale lock and refuses a live one", () => {
  const lockFile = join(dir, "groupchat.pid");
  writeFileSync(lockFile, "2147483646\n"); // not a running pid
  const release = acquirePidLock(dir);
  assert.equal(readFileSync(lockFile, "utf8").trim(), String(process.pid));
  release();
  assert.equal(existsSync(lockFile), false);

  writeFileSync(lockFile, `${process.ppid}\n`); // the test runner's parent: alive
  assert.throws(() => acquirePidLock(dir), /another groupchat process/);
});
