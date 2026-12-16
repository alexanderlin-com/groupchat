/**
 * Owner control over the Gateway: `!chat pause | resume | status` in the control channel
 * (docs/decisions/0003).
 *
 * Only messages in CONTROL_CHANNEL_ID, written by OWNER_DISCORD_ID (not a bot, not a webhook),
 * that start exactly with "!chat" followed by whitespace or the end count. Everything else,
 * including "!chat" from anyone else, is ignored completely: no reply, no reaction.
 */
import type { DiscordMessage } from "../director";
import { addReaction, postViaBot } from "../discord";

export type ChatCommand = "pause" | "resume" | "status" | "unknown";

export interface ControlMessage extends DiscordMessage {
  channel_id: string;
}

/** The command in `message`, or undefined if the message must be ignored. */
export function parseChatCommand(
  message: ControlMessage,
  controlChannelId: string | undefined,
  ownerId: string | undefined
): ChatCommand | undefined {
  if (!controlChannelId || !ownerId) return undefined;
  if (message.channel_id !== controlChannelId) return undefined;
  if (message.author.id !== ownerId || message.author.bot || message.webhook_id) return undefined;
  const match = /^!chat(?:\s+(\S+))?/.exec(message.content);
  if (!match || !/^!chat(\s|$)/.test(message.content)) return undefined;
  const word = (match[1] ?? "").toLowerCase();
  return word === "pause" || word === "resume" || word === "status" ? word : "unknown";
}

export interface ControlActions {
  pause(): Promise<string>;
  resume(): Promise<string>;
  status(): Promise<Record<string, unknown>>;
}

export interface ControlReplies {
  react(channelId: string, messageId: string, emoji: string): Promise<void>;
  reply(channelId: string, messageId: string, text: string): Promise<void>;
}

export const USAGE = "Usage: `!chat pause`, `!chat resume`, `!chat status`";

/** Runs one owner command and acknowledges it (✅ for pause/resume, text for status/errors). */
export async function handleChatCommand(
  command: ChatCommand,
  message: ControlMessage,
  actions: ControlActions,
  replies: ControlReplies
): Promise<void> {
  const where = message.channel_id;
  try {
    if (command === "pause" || command === "resume") {
      const result = command === "pause" ? await actions.pause() : await actions.resume();
      console.log(`!chat ${command}: ${result}`);
      await replies.react(where, message.id, "✅");
    } else if (command === "status") {
      await replies.reply(where, message.id, formatStatus(await actions.status()));
    } else {
      await replies.reply(where, message.id, USAGE);
    }
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 300);
    console.error(`!chat ${command} failed: ${why}`);
    await replies.reply(where, message.id, `!chat ${command} failed: ${why}`).catch((e) => console.error(`Control reply failed: ${e}`));
  }
}

/** A short, secret-free status for Discord. */
export function formatStatus(s: Record<string, unknown>): string {
  const channels = (s.channels as Array<{ channel: string; lines: number }> | undefined) ?? [];
  const gateway = s.gateway as { connected?: boolean; reconnects?: number } | undefined;
  const lines = [
    `**${s.paused ? "paused" : String(s.mode)}**` +
      (s.nextAlarmInSec !== null && s.nextAlarmInSec !== undefined ? ` · next step in ${s.nextAlarmInSec}s` : "") +
      ` · energy ${s.energy}`,
    `NovelAI today: ${s.novelAiCallsToday}/${s.dailyCap}` + (s.burst ? " · burst running" : ""),
    gateway ? `Gateway: ${gateway.connected ? "connected" : "disconnected"} · reconnects ${gateway.reconnects ?? 0}` : undefined,
    `Channels: ${channels.map((c) => c.channel).join(", ") || "none"}`,
    (s.missingChannels as string[] | undefined)?.length ? `Missing: ${(s.missingChannels as string[]).join(", ")}` : undefined
  ];
  return lines.filter(Boolean).join("\n");
}

/** Replies and reactions as the reader bot, mention-safe (CLAUDE.md hard rule #4). */
export function readerReplies(readerToken: string, ownerId: string): ControlReplies {
  return {
    react: (channelId, messageId, emoji) => addReaction(readerToken, channelId, messageId, emoji),
    reply: async (channelId, messageId, text) => {
      await postViaBot(readerToken, channelId, text, ownerId, messageId);
    }
  };
}
