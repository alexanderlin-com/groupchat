import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { loadPack, parsePackSettings } from "../src/pack";

const FIXTURE = join("test", "fixtures", "pack");

/** A throwaway copy of the fixture pack that a test can break. */
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "groupchat-pack-"));
  cpSync(FIXTURE, dir, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
const remove = (file: string) => rmSync(join(dir, file), { recursive: true });
const settings = (line: string) => parsePackSettings(`---\n${line}\n---\n`);

test("loads a complete pack", () => {
  const pack = loadPack(FIXTURE);
  assert.deepEqual(pack.settings, { serverName: "Test Server", timeZone: "UTC", sleepHours: [[1, 5]] });
  assert.deepEqual(pack.cast.map((c) => c.id), ["ash", "birch"], "sorted by id, benched card left out");
  assert.deepEqual(pack.channels.map((c) => [c.key, c.name, c.weight]), [["general", "general", 3], ["side", "side-room", 1]]);
  assert.equal(pack.owner.name, "Rowan");
  assert.equal(pack.owner.pronouns.object, "them");
});

test("derives character settings from the cards", () => {
  const [ash, birch] = loadPack(FIXTURE).cast;
  assert.deepEqual(ash.aliases, ["ash finch", "ash", "ashy"]);
  assert.equal(ash.botTokenEnvKey, "BOT_TOKEN_ASH");
  assert.deepEqual(birch.schedule, { daily: [[22, 2]], weekend: [[0, 24]] });
  assert.ok(ash.keywords.includes("quillon library"));
  assert.ok(birch.keywords.includes("tansy greenhouse"));
  assert.ok(![...ash.keywords, ...birch.keywords].includes("marlow cafe"), "shared lore points to nobody");
});

test("pack.md and channels/ are optional", () => {
  remove("pack.md");
  remove("channels");
  const pack = loadPack(dir);
  assert.deepEqual(pack.settings, { serverName: undefined, timeZone: "America/Los_Angeles", sleepHours: [[2, 8]] });
  assert.deepEqual(pack.channels, []);
});

test("skips README.md, templates and hidden files", () => {
  for (const name of ["README.md", "_template.md", "._ash.md", "notes.txt"]) {
    write(`characters/${name}`, "not a card");
    write(`channels/${name}`, "not a channel");
  }
  const pack = loadPack(dir);
  assert.equal(pack.cast.length, 2);
  assert.equal(pack.channels.length, 2);
});

test("settings fall back one by one", () => {
  assert.deepEqual(settings("time_zone: Europe/Paris"), { serverName: undefined, timeZone: "Europe/Paris", sleepHours: [[2, 8]] });
  assert.deepEqual(settings("sleep_hours: 23-6").sleepHours, [[23, 6]]);
  assert.deepEqual(settings("sleep_hours: never").sleepHours, []);
});

test("rejects bad settings", () => {
  assert.throws(() => settings("time_zone: Mars/Olympus"), /pack\.md: "time_zone" must be an IANA time zone.*Mars\/Olympus/);
  assert.throws(() => settings("sleep_hours: late"), /pack\.md: "sleep_hours" has an invalid hour range/);
  assert.throws(() => settings("timezone: UTC"), /pack\.md: unknown field "timezone"/);
});

test("a broken pack names the pack and the file", () => {
  const broken: Array<[string, () => void, RegExp]> = [
    ["no user.md", () => remove("user.md"), /user\.md is missing/],
    ["profile in the wrong folder", () => write("characters/user.md", "x"), /characters\/user\.md: .*move it to user\.md/],
    ["no characters", () => remove("characters"), /No enabled characters/],
    ["bad card file name", () => write("characters/Bad-Name.md", "x"), /characters\/Bad-Name\.md: the file name must look like/],
    ["bad channel file name", () => write("channels/Bad Name.md", "x"), /channels\/Bad Name\.md: the file name must look like/],
    ["invalid card", () => write("characters/ash.md", "---\nname: Ash\n---\n"), /characters\/ash\.md: missing front matter field "archetype"/],
    ["misspelled card field", () => write("characters/ash.md", "---\nname: Ash\narchetype: Test\ntalkativenes: 1\n---\n# Voice\nPlain.\n"), /characters\/ash\.md: unknown field "talkativenes"/],
    ["misspelled channel field", () => write("channels/side.md", "---\nwieght: 2\n---\n"), /channels\/side\.md: unknown field "wieght"/],
    ["misspelled profile field", () => write("user.md", "---\npronoun: he/him\n---\n"), /: user\.md: unknown field "pronoun"/],
    ["missing colon", () => write("channels/side.md", "---\nweight 2\n---\n"), /channels\/side\.md: front matter line "weight 2" is not "field: value"/],
    ["invalid profile", () => write("user.md", "---\npronouns: nope\n---\n"), /: user\.md: "pronouns" must be one of/]
  ];
  for (const [label, breakIt, message] of broken) {
    rmSync(dir, { recursive: true });
    cpSync(FIXTURE, dir, { recursive: true });
    breakIt();
    assert.throws(
      () => loadPack(dir),
      (err: Error) => err.message.startsWith(`Content pack ${dir}: `) && message.test(err.message),
      label
    );
  }
});

test("a missing directory is a clear error", () => {
  assert.throws(() => loadPack(join(dir, "nope")), /Content pack .*nope: the directory does not exist/);
  assert.throws(() => loadPack(join(dir, "user.md")), /not a directory/);
});
