/** What a content pack changes in the prompts: server name, pronouns, time zone, names. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCast, loreProperNouns, type Persona } from "../src/cast";
import { inHours, localClock } from "../src/clock";
import { cleanReply } from "../src/output";
import { loadPack } from "../src/pack";
import { buildAgendaPrompt, buildPrompt, offHoursNote, type PromptInput } from "../src/prompt";

const pack = loadPack("test/fixtures/pack");
const noon = new Date("2026-06-01T12:00:00Z");

const promptFor = (speaker: Persona, extra: Partial<PromptInput> = {}) =>
  buildPrompt({
    speaker,
    cast: pack.cast,
    owner: pack.owner,
    ownerName: pack.owner.name,
    transcript: ["Rowan: hello"],
    clock: localClock("UTC", noon),
    allowReactions: false,
    ...extra
  });

/** A one-character cast with the given `pronouns:` line. */
const character = (pronouns?: string) =>
  buildCast({ sam: `---\nname: Sam\narchetype: Test\nverbosity: 0.9\n${pronouns ? `pronouns: ${pronouns}\n` : ""}---\n# Voice\nPlain.\n# Life\nQuiet.\n` })[0];

test("the server name comes from the pack and is optional", () => {
  assert.match(promptFor(pack.cast[0], { serverName: pack.settings.serverName }), /^\[Test Server Discord server, #general: /);
  assert.match(promptFor(pack.cast[0]), /^\[A Discord server, #general: /);
});

test("every sentence about a character uses their pronouns", () => {
  const cases: Array<[string | undefined, string, string]> = [
    ["she/her", "her", "she keeps"],
    ["he/him", "his", "he keeps"],
    ["they/them", "their", "they keep"],
    [undefined, "their", "they keep"]
  ];
  for (const [pronouns, possessive, keeps] of cases) {
    const sam = character(pronouns);
    const prompt = promptFor(sam);
    assert.ok(prompt.includes(`next message, in ${possessive} own voice.`), possessive);
    assert.ok(prompt.includes(`Sam writes long, detailed messages: ${possessive} posts`), possessive);
    assert.equal(offHoursNote(sam), `Sam isn't usually around at this hour, so ${keeps} it brief.`);
    const agenda = buildAgendaPrompt(sam, localClock("UTC", noon));
    assert.ok(agenda.includes(`on ${possessive} plate`) && agenda.includes(`consistent with ${possessive} life`), possessive);
  }
  assert.throws(() => character("xe/xem"), /characters\/sam\.md: "pronouns" must be one of he\/him, she\/her, they\/them/);
});

test("the clock follows the pack's time zone", () => {
  const at = (zone: string, iso: string) => {
    const c = localClock(zone, new Date(iso));
    return [c.isoDate, c.hour, c.time, c.zone];
  };
  // One moment, three calendars: the daily reset follows the pack too.
  assert.deepEqual(at("America/Los_Angeles", "2026-06-02T05:30:00Z"), ["2026-06-01", 22, "10:30 PM", "Pacific"]);
  assert.deepEqual(at("UTC", "2026-06-02T05:30:00Z"), ["2026-06-02", 5, "5:30 AM", "GMT"]);
  assert.deepEqual(at("Europe/Paris", "2026-06-02T05:30:00Z"), ["2026-06-02", 7, "7:30 AM", "Central European Time"]);
  assert.match(promptFor(pack.cast[0]), /It is Monday, June 1, 12:00 PM GMT \(afternoon\)\./);
});

test("hour ranges include the start, exclude the end, and wrap past midnight", () => {
  assert.deepEqual([1, 2, 7, 8].map((h) => inHours(h, [[2, 8]])), [false, true, true, false]);
  assert.deepEqual([22, 23, 0, 5, 6].map((h) => inHours(h, [[23, 6]])), [false, true, true, true, false]);
  assert.equal(inHours(3, []), false);
});

test("accented names work as lore keywords and speaker labels", () => {
  assert.deepEqual(loreProperNouns("Her sister Inés lives near the Café Élan."), ["inés", "café élan"]);
  assert.equal(cleanReply("sure thing.\nÉlodie: me too", "Sam", [])?.text, "sure thing.");
});
