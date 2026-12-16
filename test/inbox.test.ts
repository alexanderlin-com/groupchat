import assert from "node:assert/strict";
import { test } from "node:test";
import { type DiscordMessage, MESSAGE_FETCH_LIMIT, type MessageSource } from "../src/director";
import { GatewayInbox } from "../src/node/inbox";

const msg = (id: number | bigint): DiscordMessage => ({ id: String(BigInt(id)), content: `m${id}`, author: { id: "1" } });
const ids = (list: DiscordMessage[] | undefined) => (list ?? []).map((m) => m.id).sort();

/** A REST source stub: returns `pages` in order and counts calls. */
function restStub(pages: Array<DiscordMessage[] | undefined>) {
  const calls: Array<string | undefined> = [];
  const source: MessageSource = {
    async fetchNew(_channel, after) {
      calls.push(after);
      // `undefined` in `pages` means "the REST read failed"; running out of pages means "nothing new".
      return pages.length > 0 ? pages.shift() : [];
    }
  };
  return { source, calls };
}

test("the first read catches up over REST and merges live messages without duplicates", async () => {
  const rest = restStub([[msg(11), msg(12)]]);
  const inbox = new GatewayInbox(rest.source);
  inbox.push("c", msg(12)); // arrived live too
  inbox.push("c", msg(13));
  assert.deepEqual(ids(await inbox.fetchNew("c", "10", "c")), ["11", "12", "13"]);
  assert.deepEqual(rest.calls, ["10"], "catch-up starts at the saved watermark");
});

test("after catching up, reads come from the live buffer only", async () => {
  const rest = restStub([[]]);
  const inbox = new GatewayInbox(rest.source);
  await inbox.fetchNew("c", "10", "c");
  inbox.push("c", msg(20));
  assert.deepEqual(ids(await inbox.fetchNew("c", "10", "c")), ["20"]);
  assert.deepEqual(ids(await inbox.fetchNew("c", "20", "c")), [], "drained");
  assert.equal(rest.calls.length, 1);
});

test("a reconnect triggers a new catch-up from the watermark", async () => {
  const rest = restStub([[], [msg(31)]]);
  const inbox = new GatewayInbox(rest.source);
  await inbox.fetchNew("c", "30", "c");
  inbox.reconnected();
  assert.deepEqual(ids(await inbox.fetchNew("c", "30", "c")), ["31"]);
  assert.deepEqual(rest.calls, ["30", "30"]);
});

test("messages at or before the watermark are never returned", async () => {
  const inbox = new GatewayInbox(restStub([[msg(5), msg(6)]]).source);
  inbox.push("c", msg(4));
  assert.deepEqual(ids(await inbox.fetchNew("c", "5", "c")), ["6"]);
});

test("a failed catch-up returns undefined and keeps live messages for the retry", async () => {
  const rest = restStub([undefined, []]);
  const inbox = new GatewayInbox(rest.source);
  inbox.push("c", msg(41));
  assert.equal(await inbox.fetchNew("c", "40", "c"), undefined);
  assert.deepEqual(ids(await inbox.fetchNew("c", "40", "c")), ["41"]);
  assert.equal(rest.calls.length, 2);
});

test("a full catch-up page holds live messages back so the watermark can't skip a gap", async () => {
  const page = Array.from({ length: MESSAGE_FETCH_LIMIT }, (_, i) => msg(100 + i));
  const rest = restStub([page, [msg(200)]]);
  const inbox = new GatewayInbox(rest.source);
  inbox.push("c", msg(300)); // live, newer than the unfetched gap
  const first = await inbox.fetchNew("c", "99", "c");
  assert.equal(first!.length, MESSAGE_FETCH_LIMIT);
  assert.ok(!ids(first).includes("300"));
  const watermark = first!.at(-1)!.id;
  assert.deepEqual(ids(await inbox.fetchNew("c", watermark, "c")), ["200", "300"]);
});

test("clear() drops buffered messages (rebaseline)", async () => {
  const inbox = new GatewayInbox(restStub([[]]).source);
  await inbox.fetchNew("c", "1", "c");
  inbox.push("c", msg(2));
  inbox.clear();
  assert.deepEqual(ids(await inbox.fetchNew("c", "1", "c")), []);
});
