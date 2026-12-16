/**
 * Discord output: character bots over REST (docs/decisions/0002).
 * No gateway connection. Every post enforces mention safety (CLAUDE.md hard rule #4).
 */

const API = "https://discord.com/api/v10";
const USER_AGENT = "DiscordBot (https://github.com, 1.0)";
/** Longest Discord-requested retry we wait out inline; longer ones fail the call. */
const MAX_INLINE_RETRY_MS = 5000;

/**
 * parse: [] blocks @everyone, @here and role pings. Only the owner can be pinged.
 * replied_user is false so native replies do not ping the owner by default.
 */
export function allowedMentions(ownerId: string | undefined, isReply: boolean) {
  const base = { parse: [] as string[], users: ownerId ? [ownerId] : [] };
  return isReply ? { ...base, replied_user: false } : base;
}

async function discordFetch(url: string, init: RequestInit, label: string): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, init);
    if (res.status === 429 && attempt === 0) {
      const body = (await res.json().catch(() => ({}))) as { retry_after?: number };
      const waitMs = Math.ceil((body.retry_after ?? 1) * 1000);
      if (waitMs > MAX_INLINE_RETRY_MS) throw new Error(`${label} rate limited (retry_after ${waitMs} ms)`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (!res.ok) throw new Error(`${label} failed (${res.status}): ${await res.text()}`);
    return res;
  }
  throw new Error(`${label} rate limited twice`);
}

function botHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bot ${token}`,
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT
  };
}

/** Posts as a character bot, optionally as a native reply. Returns the new message's ID. */
export async function postViaBot(
  token: string,
  channelId: string,
  content: string,
  ownerId?: string,
  replyToMessageId?: string
): Promise<string | undefined> {
  const body: Record<string, unknown> = {
    content,
    allowed_mentions: allowedMentions(ownerId, Boolean(replyToMessageId))
  };
  if (replyToMessageId) {
    body.message_reference = { message_id: replyToMessageId, fail_if_not_exists: false };
  }
  const res = await discordFetch(
    `${API}/channels/${channelId}/messages`,
    { method: "POST", headers: botHeaders(token), body: JSON.stringify(body) },
    "Discord bot post"
  );
  const message = (await res.json()) as { id?: string };
  return message.id;
}

/** The bot's own user ID, used to recognize @-mentions of it and replies to it. */
export async function getBotUserId(token: string): Promise<string | undefined> {
  const res = await discordFetch(`${API}/users/@me`, { headers: botHeaders(token) }, "Discord bot identity");
  return ((await res.json()) as { id?: string }).id;
}

/** Shows "<bot> is typing…" for ~10 s or until the bot posts. */
export async function sendTyping(token: string, channelId: string): Promise<void> {
  await discordFetch(`${API}/channels/${channelId}/typing`, { method: "POST", headers: botHeaders(token) }, "Discord typing");
}

export async function addReaction(token: string, channelId: string, messageId: string, emoji: string): Promise<void> {
  await discordFetch(
    `${API}/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
    { method: "PUT", headers: botHeaders(token) },
    "Discord reaction"
  );
}
