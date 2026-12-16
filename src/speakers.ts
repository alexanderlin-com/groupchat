/**
 * Group-chat speaker selection (docs/decisions/0001-prompt-engine.md), adapted from SillyTavern's "natural order":
 * addressed characters first, then double-texts, then weighted chime-ins from whoever is
 * online. Pure: randomness is injectable for testing.
 */
import type { Persona } from "./cast";
import { type ClockInfo, inHours } from "./clock";

export function isOnline(p: Persona, clock: ClockInfo): boolean {
  const weekend = clock.weekday === "Saturday" || clock.weekday === "Sunday";
  const windows = (weekend ? p.schedule.weekend : undefined) ?? p.schedule.daily;
  if (!windows) return true; // no schedule = always around
  return inHours(clock.hour, windows);
}

export interface AddressInput {
  /** Raw message content, including Discord mention syntax. */
  content: string;
  /** User IDs the message @-mentions. */
  mentionIds: string[];
  /** Author of the message this one replies to, if it is a Discord reply. */
  replyToAuthorId?: string;
}

/**
 * Which characters a message addresses, in order: a Discord reply to their message first,
 * then @-mentions and names/aliases in the order they appear in the text.
 */
export function detectAddressed(
  msg: AddressInput,
  cast: Persona[],
  botUserIds: Record<string, string>
): string[] {
  const byUserId = new Map(Object.entries(botUserIds).map(([charId, userId]) => [userId, charId]));
  const hits: Array<{ id: string; at: number }> = [];

  const replied = msg.replyToAuthorId ? byUserId.get(msg.replyToAuthorId) : undefined;
  if (replied) hits.push({ id: replied, at: -1 });

  for (const userId of msg.mentionIds) {
    const charId = byUserId.get(userId);
    if (!charId) continue;
    const at = msg.content.search(new RegExp(`<@!?${userId}>`));
    hits.push({ id: charId, at: at === -1 ? Number.MAX_SAFE_INTEGER : at });
  }

  const lower = msg.content.toLowerCase();
  for (const c of cast) {
    for (const alias of c.aliases) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(alias)}(?![\\p{L}\\p{N}])`, "u");
      const at = lower.search(re);
      if (at !== -1) hits.push({ id: c.id, at });
    }
  }

  hits.sort((a, b) => a.at - b.at);
  return [...new Set(hits.map((h) => h.id))];
}

export interface TurnState {
  /** Characters still owed an answer, in order. Consumed by pickTurn. */
  queue: string[];
  lastSpeakerId: string;
  /** Consecutive double-texts so far by the last speaker. */
  consecutiveDoubles: number;
  online: Set<string>;
}

export type TurnReason = "addressed" | "double-text" | "chime-in";

export const MAX_CONSECUTIVE_DOUBLES = 2;

/** Picks the next speaker, or null if nobody should talk. Mutates `state.queue`. */
export function pickTurn(
  cast: Persona[],
  state: TurnState,
  rand: () => number = Math.random
): { speaker: Persona; reason: TurnReason } | null {
  while (state.queue.length > 0) {
    // Take the id off the queue once, before searching. (Calling shift() inside find()'s
    // callback consumed one queued id per cast member compared, silently skipping people.)
    const id = state.queue.shift();
    const speaker = cast.find((c) => c.id === id);
    if (speaker) return { speaker, reason: "addressed" };
  }

  const last = cast.find((c) => c.id === state.lastSpeakerId);
  if (last && state.consecutiveDoubles < MAX_CONSECUTIVE_DOUBLES && rand() < last.doubleText) {
    return { speaker: last, reason: "double-text" };
  }

  const candidates = cast.filter((c) => c.id !== state.lastSpeakerId && state.online.has(c.id));
  const total = candidates.reduce((sum, c) => sum + c.talkativeness, 0);
  if (candidates.length === 0 || total <= 0) return null;

  let roll = rand() * total;
  for (const c of candidates) {
    roll -= c.talkativeness;
    if (roll < 0) return { speaker: c, reason: "chime-in" };
  }
  return { speaker: candidates[candidates.length - 1], reason: "chime-in" };
}

/**
 * Replaces Discord mention syntax with readable names so no IDs reach the prompt:
 * the owner -> @<their name>, a character bot -> @<character>, anything else -> @someone,
 * roles -> @role, channels -> #channel.
 */
export function humanizeMentions(
  content: string,
  cast: Persona[],
  botUserIds: Record<string, string>,
  ownerId: string | undefined,
  ownerName: string,
  /** Discord channel id -> channel name, so "<#id>" becomes "#name". */
  channelNames: Record<string, string> = {}
): string {
  const byUserId = new Map(Object.entries(botUserIds).map(([charId, userId]) => [userId, charId]));
  return content
    .replace(/<@!?(\d+)>/g, (_m, id: string) => {
      if (ownerId && id === ownerId) return `@${ownerName}`;
      const charId = byUserId.get(id);
      const persona = charId ? cast.find((c) => c.id === charId) : undefined;
      return persona ? `@${persona.name}` : "@someone";
    })
    .replace(/<@&\d+>/g, "@role")
    .replace(/<#(\d+)>/g, (_m, id: string) => `#${channelNames[id] ?? "channel"}`);
}

const STOPWORDS = new Set(
  ("the and that this with have just like what your you are was were for but not all out get got can " +
    "will would could should about they them their there then than when been being from into gonna wanna " +
    "really okay yeah omg lol lmao honey darling darlin reckon y'all yall right well know think going " +
    "make some more much very also maybe even still only over here something anything").split(" ")
);

/**
 * A word that keeps coming up in the recent chat (e.g. "compost" when nobody can
 * stop talking about it), or undefined. Counts how many of the last `window` lines contain
 * each word, ignoring stopwords, short words, and cast/owner names.
 */
export function dominantWord(transcript: string[], names: string[], window = 10, minLines = 4): string | undefined {
  const ignore = new Set(names.flatMap((n) => n.toLowerCase().split(/\s+/)));
  const counts = new Map<string, number>();
  for (const line of transcript.slice(-window)) {
    const body = line.replace(/^[^:\n]{1,40}:\s*/, "").toLowerCase();
    const words = new Set(body.match(/[\p{L}']{4,}/gu) ?? []);
    for (const w of words) {
      if (STOPWORDS.has(w) || ignore.has(w)) continue;
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  }
  let best: string | undefined;
  let bestCount = minLines - 1;
  for (const [w, n] of counts) {
    if (n > bestCount) {
      best = w;
      bestCount = n;
    }
  }
  return best;
}

/**
 * Lore hints (layer 2): characters whose unique lore keywords appear in the text, in order of
 * appearance ("how's the halcyon" -> Otto).
 */
export function detectByKeywords(content: string, cast: Persona[]): string[] {
  const lower = content.toLowerCase();
  const hits: Array<{ id: string; at: number }> = [];
  for (const c of cast) {
    for (const k of c.keywords) {
      const at = lower.search(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(k)}(?![\\p{L}\\p{N}])`, "u"));
      if (at !== -1) hits.push({ id: c.id, at });
    }
  }
  hits.sort((a, b) => a.at - b.at);
  return [...new Set(hits.map((h) => h.id))];
}

/** "What's everyone doing tonight?" is for the whole chat: don't guess an addressee. */
export function isGroupAddress(content: string): boolean {
  return /(?<![\p{L}])(everyone|everybody|y'?all|ya'?ll|you guys|guys|anyone|anybody|ladies|girls|chat|all of you)(?![\p{L}])/iu.test(content);
}

export interface ContinueInput {
  /** Turns already played in this burst. */
  turns: number;
  /** Text of the last line posted (empty for a reaction-only turn). */
  lastText: string;
  engaged: boolean;
  lateNight: boolean;
}

/**
 * Chance the conversation keeps going after a turn (0.05..0.95), so bursts have a natural
 * length instead of a fixed count: questions invite answers, short closers ("lol", "fair")
 * tend to end things, threads tire out, and nights are quieter.
 */
export function continueChance({ turns, lastText, engaged, lateNight }: ContinueInput): number {
  const text = lastText.trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  // An opener always gets at least one reply (except late at night): nobody wants to post
  // into a dead chat every time.
  if (turns === 1 && !lateNight && text) return 1;
  let p = 0.86;
  if (/\?\s*(\p{Extended_Pictographic}|\s)*$/u.test(text)) p += 0.12;
  if (engaged) p += 0.12;
  if (text && words <= 3 && !text.includes("?")) p -= 0.25;
  if (!text) p -= 0.15; // reaction only
  if (lateNight) p -= 0.35;
  p -= 0.035 * turns;
  return Math.min(0.97, Math.max(0.05, p));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
