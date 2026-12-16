import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPack } from "../src/pack";

// The demo pack people copy from. Loading it here keeps it valid as the engine changes.
const pack = loadPack("examples");

test("the demo pack loads", () => {
  assert.equal(pack.cast.length, 3);
  assert.equal(pack.channels.length, 2);
  assert.equal(pack.owner.fixedName, false, "uses the owner's live nickname");
});

test("every card shows the features that matter most", () => {
  for (const c of pack.cast) {
    for (const section of ["voice", "toward the user", "life", "example dialogue"]) {
      assert.ok(c.card.sections[section], `${c.id}: no "# ${section}" section`);
    }
    assert.ok(c.keywords.length > 0, `${c.id}: no lore keywords`);
    for (const line of c.card.sections["example dialogue"].split("\n")) {
      assert.match(line, /^\{\{char\}\}: \S/, `${c.id}: example dialogue line`);
    }
  }
});

test("cards only refer to characters and channels that exist", () => {
  const names = pack.cast.map((c) => c.name);
  const channels = pack.channels.map((c) => `#${c.name}`);
  const headings = (text = "") => [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1]);
  for (const c of pack.cast) {
    for (const name of headings(c.card.sections.relationships)) assert.ok(names.includes(name), `${c.id}: no character "${name}"`);
    for (const name of headings(c.card.sections.channels)) assert.ok(channels.includes(name), `${c.id}: no channel "${name}"`);
  }
});
