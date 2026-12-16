/**
 * The Director against a fake Discord and a mock NovelAI, with the fixture pack. No network.
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { AmbiguousChannelError, Director, type DiscordMessage, type ChatEnv, type MessageSource } from "../src/director";
import { LoopAlarms } from "../src/node/loop";
import { loadPack } from "../src/pack";
import { CONTROL_ID, type FakeDiscord, GUILD_ID, installFakeDiscord, MemoryStore, mockNovelAi, OWNER_ID } from "./support/fakes";

const pack = loadPack("test/fixtures/pack");

const env: ChatEnv & Record<string, string> = {
  NAI_TOKEN: "test-nai",
  TRIGGER_SECRET: "test-secret",
  READER_BOT_TOKEN: "test-reader",
  GUILD_ID,
  OWNER_DISCORD_ID: OWNER_ID,
  CONTROL_CHANNEL_ID: CONTROL_ID,
  ...Object.fromEntries(pack.cast.map((c) => [c.botTokenEnvKey, `test-token-${c.id}`]))
};

/** One fake Discord channel per channel file (ids 4000…). */
const conversationChannels = () =>
  pack.channels.map(({ name }, i) => ({
    id: String(400000000000000000n + BigInt(i)),
    name,
    latest: String(600000000000000000n + BigInt(i))
  }));

/** A message source that hands out queued messages once. */
function queuedSource(): MessageSource & { queue: Map<string, DiscordMessage[]> } {
  const queue = new Map<string, DiscordMessage[]>();
  return {
    queue,
    async fetchNew(channelId) {
      const msgs = queue.get(channelId) ?? [];
      queue.delete(channelId);
      return msgs;
    }
  };
}

let discord: FakeDiscord | undefined;
afterEach(() => discord?.restore());

describe("channel resolution", () => {
  test("refuses ambiguous channel names instead of picking one", async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord([...channels, { id: "499999999999999999", name: channels[0].name }]);
    const director = new Director({ env, pack, store: new MemoryStore(), alarms: new LoopAlarms(), complete: mockNovelAi().complete });
    await assert.rejects(director.verifyChannels(), (err: unknown) => {
      assert.ok(err instanceof AmbiguousChannelError);
      assert.match(err.message, new RegExp(`#${channels[0].name}`));
      return true;
    });
  });

  test("excludes the control channel by ID even when its name matches a channel file", async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord([...channels, { id: CONTROL_ID, name: channels[0].name }]);
    const store = new MemoryStore();
    const director = new Director({ env, pack, store, alarms: new LoopAlarms(), complete: mockNovelAi().complete });
    const names = await director.verifyChannels();
    assert.equal(names.length, channels.length);
    const state = (await store.get<{ live: { list: Array<{ id: string }> } }>("state"))!;
    assert.ok(!state.live.list.some((l) => l.id === CONTROL_ID));
    assert.ok(state.live.list.some((l) => l.id === channels[0].id));
  });

  test("a step that finds ambiguous names pauses the Director, schedules nothing, and says why in the control channel", async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord([...channels, { id: "499999999999999999", name: channels[0].name }]);
    const store = new MemoryStore();
    const alarms = new LoopAlarms();
    const novelAi = mockNovelAi();
    const director = new Director({ env, pack, store, alarms, complete: novelAi.complete });
    await director.alarm();
    assert.equal(await director.isPaused(), true);
    assert.equal(await store.get("paused"), true, "the pause is persisted");
    assert.equal(await alarms.get(), null);
    assert.equal(novelAi.calls.length, 0);
    // Exactly one post: the one-line notice, as the reader bot, in the control channel.
    assert.equal(discord.posts.length, 1);
    const notice = discord.posts[0];
    assert.equal(notice.channelId, CONTROL_ID);
    assert.equal(notice.token, env.READER_BOT_TOKEN);
    assert.match(notice.body.content, new RegExp(`paused itself: .*#${channels[0].name}`));
    assert.doesNotMatch(notice.body.content, /\n/);
    assert.deepEqual((notice.body.allowed_mentions as { parse: string[] }).parse, []);
  });

  test("the self-pause notice is skipped quietly when no control channel is configured", async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord([...channels, { id: "499999999999999999", name: channels[0].name }]);
    const director = new Director({
      env: { ...env, CONTROL_CHANNEL_ID: undefined },
      pack,
      store: new MemoryStore(),
      alarms: new LoopAlarms(),
      complete: mockNovelAi().complete
    });
    await director.alarm();
    assert.equal(await director.isPaused(), true);
    assert.equal(discord.posts.length, 0);
  });

  test("resume stays paused and throws when names are ambiguous", async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord([...channels, { id: "499999999999999999", name: channels[0].name }]);
    const store = new MemoryStore();
    await store.put("paused", true);
    const director = new Director({ env, pack, store, alarms: new LoopAlarms(), complete: mockNovelAi().complete });
    await assert.rejects(director.resume(), AmbiguousChannelError);
    assert.equal(await director.isPaused(), true);
  });
});

describe("the content pack", () => {
  test("the Director runs whichever pack it is given", async () => {
    const demo = loadPack("examples");
    discord = installFakeDiscord(demo.channels.map(({ name }, i) => ({ id: String(400000000000000000n + BigInt(i)), name })));
    const director = new Director({ env, pack: demo, store: new MemoryStore(), alarms: new LoopAlarms(), complete: mockNovelAi().complete });
    assert.deepEqual((await director.verifyChannels()).sort(), demo.channels.map((c) => `#${c.name}`).sort());
  });

  test("without channel files, the cast uses #general", async () => {
    discord = installFakeDiscord([{ id: "400000000000000000", name: "general" }, { id: "400000000000000001", name: "other" }]);
    const director = new Director({ env, pack: { ...pack, channels: [] }, store: new MemoryStore(), alarms: new LoopAlarms(), complete: mockNovelAi().complete });
    assert.deepEqual(await director.verifyChannels(), ["#general"]);
  });
});

describe("sleep hours", () => {
  // The fixture pack sleeps 1-5 in UTC. In the default zone these would be evening hours.
  for (const [time, mode] of [["00:59", "idle"], ["01:00", "asleep"], ["04:59", "asleep"], ["05:00", "idle"]]) {
    test(`${time} in the pack's time zone is ${mode}`, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(`2026-06-02T${time}:00Z`) });
      discord = installFakeDiscord(conversationChannels());
      const director = new Director({ env, pack, store: new MemoryStore(), alarms: new LoopAlarms(), complete: mockNovelAi().complete });
      assert.equal((await director.status()).mode, mode);
    });
  }
});

describe("pause, rebaseline, interrupt", () => {
  test("a paused Director does nothing on alarm", async () => {
    discord = installFakeDiscord(conversationChannels());
    const store = new MemoryStore();
    await store.put("paused", true);
    const novelAi = mockNovelAi();
    const director = new Director({ env, pack, store, alarms: new LoopAlarms(), complete: novelAi.complete });
    await director.alarm();
    assert.equal(discord.requests.length, 0);
    assert.equal(novelAi.calls.length, 0);
  });

  test("rebaseline moves every watermark to the newest message", async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord(channels);
    const store = new MemoryStore();
    await store.put("state", {
      version: 2,
      energy: 50,
      channels: Object.fromEntries(channels.map((c) => [c.id, { transcript: [], lastSeenId: "1" }]))
    });
    const director = new Director({ env, pack, store, alarms: new LoopAlarms(), complete: mockNovelAi().complete });
    await director.rebaseline();
    const state = (await store.get<{ channels: Record<string, { lastSeenId?: string }> }>("state"))!;
    for (const c of channels) assert.equal(state.channels[c.id].lastSeenId, c.latest);
  });
});

describe("a step with an owner message", () => {
  test("generates through the mock, one call at a time, and posts mention-safely", { timeout: 60_000 }, async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord(channels);
    const target = pack.cast[0];
    const source = queuedSource();
    const novelAi = mockNovelAi();
    const store = new MemoryStore();
    const alarms = new LoopAlarms();
    const director = new Director({ env, pack, store, alarms, complete: novelAi.complete, source });

    await director.verifyChannels(); // baselines watermarks
    source.queue.set(channels[0].id, [
      { id: "700000000000000001", content: `hey ${target.name}, how was your day?`, author: { id: OWNER_ID } }
    ]);
    await director.alarm();

    assert.ok(novelAi.calls.length >= 1, "NovelAI (mock) was called");
    assert.equal(novelAi.maxInFlight(), 1, "NovelAI calls never overlap");
    const post = discord.posts.find((p) => p.channelId === channels[0].id);
    assert.ok(post, "the addressed character posted in the owner's channel");
    assert.equal(post.token, `test-token-${target.id}`);
    assert.equal(post.body.content, "sounds good to me.");
    assert.deepEqual((post.body.allowed_mentions as { parse: string[] }).parse, []);
    // The next step is scheduled (a burst is running).
    assert.notEqual(await alarms.get(), null);
  });

  test("interrupt() during generation posts nothing and ends the burst", { timeout: 60_000 }, async () => {
    const channels = conversationChannels();
    discord = installFakeDiscord(channels);
    const source = queuedSource();
    let director: Director | undefined;
    // Interrupt while the turn's reply is being generated (agenda prompts don't end in "Name:").
    const novelAi = mockNovelAi((prompt) => {
      if (prompt.trimEnd().endsWith(`${pack.cast[0].name}:`)) director!.interrupt();
      return "this should never be posted.";
    });
    const store = new MemoryStore();
    director = new Director({ env, pack, store, alarms: new LoopAlarms(), complete: novelAi.complete, source });
    await director.verifyChannels();
    source.queue.set(channels[0].id, [{ id: "700000000000000002", content: `${pack.cast[0].name}?`, author: { id: OWNER_ID } }]);
    await director.alarm();
    assert.equal(discord.posts.filter((p) => p.body.content.includes("never be posted")).length, 0);
    const state = (await store.get<{ burst?: unknown }>("state"))!;
    assert.equal(state.burst, undefined);
  });
});
