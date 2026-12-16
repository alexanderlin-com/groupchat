/**
 * The service refuses to start without a valid content pack: exit 78 (systemd doesn't retry)
 * and a one-line reason, before it touches the saved state or the network.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-startup-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Starts the real entry point with fake settings only (nothing inherited but PATH). */
function start(contentDir?: string) {
  const stateDir = join(dir, "state");
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/node/main.ts"], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      NAI_TOKEN: "test",
      READER_BOT_TOKEN: "test",
      TRIGGER_SECRET: "test",
      GUILD_ID: "100000000000000001",
      OWNER_DISCORD_ID: "200000000000000002",
      CONTROL_CHANNEL_ID: "300000000000000003",
      STATE_DIR: stateDir,
      ...(contentDir === undefined ? {} : { CONTENT_DIR: contentDir })
    }
  });
  return { ...result, touchedState: existsSync(stateDir) };
}

test("CONTENT_DIR is required", () => {
  const run = start();
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /^Fatal: missing environment variables: CONTENT_DIR/);
  assert.equal(run.touchedState, false);
});

test("a missing content directory is a configuration error", () => {
  const run = start(join(dir, "nope"));
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /^Fatal: Content pack .*nope: the directory does not exist/);
  assert.equal(run.touchedState, false);
});

test("a broken pack is a configuration error that names the file", () => {
  const broken = join(dir, "pack");
  cpSync(join("test", "fixtures", "pack"), broken, { recursive: true });
  writeFileSync(join(broken, "characters", "ash.md"), "no front matter");
  const run = start(broken);
  assert.equal(run.status, 78, run.stderr);
  assert.match(run.stderr, /^Fatal: Content pack .*: characters\/ash\.md: missing front matter/);
  assert.equal(run.touchedState, false);
});
