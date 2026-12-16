/**
 * The reader bot's Discord Gateway session (docs/decisions/0003). Outbound WebSocket only.
 *
 * Intents: GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT (privileged; enabled for the reader bot).
 * Heartbeats, identify, resume and reconnects are handled by @discordjs/ws. Authentication and
 * intent errors are fatal (no reconnect loop that burns the daily session-start limit).
 */
import { REST } from "@discordjs/rest";
import { WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import { GatewayDispatchEvents, GatewayIntentBits } from "discord-api-types/v10";
import type { ControlMessage } from "./control";

export const READER_INTENTS =
  GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.MessageContent;

/** Close codes that mean "fix the configuration", never "retry". */
const FATAL_CLOSE_CODES: Record<number, string> = {
  4004: "authentication failed (check READER_BOT_TOKEN)",
  4010: "invalid shard",
  4011: "sharding required",
  4012: "invalid API version",
  4013: "invalid intents",
  4014: "disallowed intents (enable the Message Content intent for the reader bot in the Developer Portal)"
};

export interface GatewayStats {
  connected: boolean;
  /** READY/RESUMED count after the first READY. */
  reconnects: number;
  lastEventAt?: number;
}

export interface GatewayHandlers {
  /** A message was created in `guildId` (any channel, any author). */
  onMessage(message: ControlMessage): void;
  /** Connected or resumed: anything missed must be caught up over REST. */
  onConnected(kind: "ready" | "resumed"): void;
  /** Configuration error: stop the process without restarting. */
  onFatal(reason: string): void;
}

export interface Gateway {
  readonly stats: GatewayStats;
  connect(): Promise<void>;
  destroy(): Promise<void>;
}

export function createGateway(token: string, guildId: string, handlers: GatewayHandlers): Gateway {
  const rest = new REST({ version: "10" }).setToken(token);
  const manager = new WebSocketManager({ token, intents: READER_INTENTS, rest });
  const stats: GatewayStats = { connected: false, reconnects: 0 };
  let readyOnce = false;

  const connected = (kind: "ready" | "resumed") => {
    if (readyOnce) stats.reconnects++;
    readyOnce = true;
    stats.connected = true;
    stats.lastEventAt = Date.now();
    console.log(kind === "ready" ? "Gateway ready" : "Gateway resumed");
    handlers.onConnected(kind);
  };

  manager.on(WebSocketShardEvents.Ready, () => connected("ready"));
  manager.on(WebSocketShardEvents.Resumed, () => connected("resumed"));
  manager.on(WebSocketShardEvents.Closed, (code) => {
    stats.connected = false;
    const fatal = FATAL_CLOSE_CODES[code];
    if (fatal) handlers.onFatal(`Gateway closed (${code}): ${fatal}`);
    else console.warn(`Gateway closed (code ${code}); reconnecting`);
  });
  manager.on(WebSocketShardEvents.Error, (error) => console.error(`Gateway error: ${error.message}`));
  manager.on(WebSocketShardEvents.SocketError, (error) => console.warn(`Gateway socket error: ${error.message}`));
  manager.on(WebSocketShardEvents.Dispatch, (payload) => {
    stats.lastEventAt = Date.now();
    if (payload.t !== GatewayDispatchEvents.MessageCreate) return;
    const m = payload.d;
    if (m.guild_id !== guildId) return;
    handlers.onMessage({
      id: m.id,
      channel_id: m.channel_id,
      content: m.content ?? "",
      webhook_id: m.webhook_id,
      mentions: m.mentions.map((u) => ({ id: u.id })),
      referenced_message: m.referenced_message ? { author: { id: m.referenced_message.author.id } } : null,
      author: { id: m.author.id, bot: m.author.bot }
    });
  });

  return {
    stats,
    connect: () => manager.connect(),
    destroy: async () => {
      stats.connected = false;
      await manager.destroy({ code: 1000, reason: "shutdown" });
    }
  };
}
