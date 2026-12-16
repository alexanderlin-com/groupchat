import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type ControlMessage, type ControlReplies, formatStatus, handleChatCommand, parseChatCommand, USAGE } from "../src/node/control";
import { CONTROL_ID, OWNER_ID } from "./support/fakes";

const message = (content: string, over: Partial<ControlMessage> = {}): ControlMessage => ({
  id: "800000000000000001",
  channel_id: CONTROL_ID,
  content,
  author: { id: OWNER_ID },
  ...over
});
const parse = (m: ControlMessage) => parseChatCommand(m, CONTROL_ID, OWNER_ID);

describe("parseChatCommand", () => {
  test("accepts the three commands from the owner in the control channel", () => {
    assert.equal(parse(message("!chat pause")), "pause");
    assert.equal(parse(message("!chat resume")), "resume");
    assert.equal(parse(message("!chat status")), "status");
    assert.equal(parse(message("!chat   STATUS please")), "status");
  });

  test("an unknown or missing subcommand from the owner is 'unknown' (usage reply)", () => {
    assert.equal(parse(message("!chat")), "unknown");
    assert.equal(parse(message("!chat explode")), "unknown");
  });

  test("only messages that start exactly with '!chat' count", () => {
    for (const text of [" !chat pause", "!chatter pause", "!CHAT pause", "hey !chat pause", "chat pause", ""]) {
      assert.equal(parse(message(text)), undefined, JSON.stringify(text));
    }
  });

  test("ignores everyone but the owner, bots, webhooks, and other channels", () => {
    assert.equal(parse(message("!chat pause", { author: { id: "999999999999999999" } })), undefined);
    assert.equal(parse(message("!chat pause", { author: { id: OWNER_ID, bot: true } })), undefined);
    assert.equal(parse(message("!chat pause", { webhook_id: "1" })), undefined);
    assert.equal(parse(message("!chat pause", { channel_id: "400000000000000000" })), undefined);
  });

  test("does nothing when the control channel or owner is not configured", () => {
    assert.equal(parseChatCommand(message("!chat pause"), undefined, OWNER_ID), undefined);
    assert.equal(parseChatCommand(message("!chat pause"), CONTROL_ID, undefined), undefined);
  });
});

function recorder() {
  const log: string[] = [];
  const replies: ControlReplies = {
    react: async (_c, id, emoji) => void log.push(`react ${id} ${emoji}`),
    reply: async (_c, id, text) => void log.push(`reply ${id} ${text}`)
  };
  return { log, replies };
}

const status = { paused: false, mode: "idle", nextAlarmInSec: 40, energy: 70, novelAiCallsToday: 3, dailyCap: 600, channels: [] };

describe("handleChatCommand", () => {
  const actions = { pause: async () => "paused", resume: async () => "resumed", status: async () => status };

  test("pause and resume are acknowledged with a ✅ reaction only", async () => {
    for (const cmd of ["pause", "resume"] as const) {
      const { log, replies } = recorder();
      await handleChatCommand(cmd, message(`!chat ${cmd}`), actions, replies);
      assert.deepEqual(log, ["react 800000000000000001 ✅"]);
    }
  });

  test("a failure replies with a one-line text error and no reaction", async () => {
    const { log, replies } = recorder();
    const failing = { ...actions, resume: async () => Promise.reject(new Error("2 Discord channels are named #general\nmore detail")) };
    await handleChatCommand("resume", message("!chat resume"), failing, replies);
    assert.equal(log.length, 1);
    assert.match(log[0], /^reply 800000000000000001 !chat resume failed: 2 Discord channels are named #general$/);
  });

  test("status replies with text; unknown replies with usage", async () => {
    let r = recorder();
    await handleChatCommand("status", message("!chat status"), actions, r.replies);
    assert.match(r.log[0], /^reply .*idle.*NovelAI today: 3\/600/s);
    r = recorder();
    await handleChatCommand("unknown", message("!chat x"), actions, r.replies);
    assert.deepEqual(r.log, [`reply 800000000000000001 ${USAGE}`]);
  });

  test("formatStatus contains no IDs", () => {
    const text = formatStatus({ ...status, channels: [{ channel: "#general", lines: 2 }] });
    assert.doesNotMatch(text, /\d{15,}/);
  });
});
