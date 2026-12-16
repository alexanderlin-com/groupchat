/** Cleanup and filtering of raw model output before it is posted. Pure. */

const MAX_LINES = 30;
/** Longest reply kept. Longer than one Discord message on purpose: splitMessage() posts it in parts. */
const MAX_CHARS = 3800;
/** Discord's limit is 2000 characters per message; leave headroom. */
export const DISCORD_CHUNK = 1900;
const DEDUPE_WINDOW = 8;

/** A line that looks like the start of someone else's message ("Name: ..."). */
const SPEAKER_LABEL = /^\s*\p{Lu}[\p{L}\p{M}\p{N}_ .'-]{0,30}:\s/u;
const REACT_TAG = /\[react:\s*([^\]]{1,16}?)\s*\]/gi;
/** Unicode emoji only (no custom emoji, no text). */
const EMOJI = /^(?=.*\p{Extended_Pictographic})[\p{Extended_Pictographic}\p{Emoji_Modifier}‍️]{1,16}$/u;

export interface CleanReply {
  /** Message text to post; may be empty when the turn is a reaction only. */
  text: string;
  /** Unicode emoji to react to the previous message with. */
  reaction?: string;
  /** True when `text` repeats a recent line; the caller should regenerate or drop the text. */
  duplicate: boolean;
}

/**
 * Varied message length. `verbosity` (0..1, from the card) shifts the odds toward long
 * messages and makes "long" longer: at 0 it's mostly short (60% ~30 words, 10% ~160 words);
 * at 0.9 it's mostly long, multi-paragraph messages (~60% up to ~400+ words).
 */
export function pickMaxTokens(rand: () => number = Math.random, verbosity = 0): number {
  const v = Math.min(1, Math.max(0, verbosity));
  const long = 0.1 + 0.55 * v;
  const medium = 0.3;
  const r = rand();
  if (r < long) return Math.round(220 + 380 * v);
  if (r < long + medium) return Math.round(100 + 60 * v);
  return 40;
}

/**
 * Splits a long message into Discord-sized parts (<= DISCORD_CHUNK chars), breaking at
 * paragraph, then sentence, then word boundaries. Short messages come back as one part.
 */
export function splitMessage(text: string, limit = DISCORD_CHUNK): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit * 0.4) cut = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "), window.lastIndexOf("\n")) + 1;
    if (cut < limit * 0.4) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * @param truncated true when generation stopped at max_tokens (finish_reason "length"),
 *   so the last sentence may be cut off mid-way.
 * @returns null when there is nothing to post or react with.
 */
export function cleanReply(
  raw: string,
  speakerName: string,
  recent: string[],
  truncated = false
): CleanReply | null {
  let text = raw.replace(/\r\n?/g, "\n");

  // The model sometimes repeats the speaker cue.
  text = text.replace(new RegExp(`^\\s*${escapeRegExp(speakerName)}:\\s*`, "i"), "");

  // Stop at anything that looks like another speaker's line or a new prompt section.
  const kept: string[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (i > 0 && (SPEAKER_LABEL.test(line) || /^\s*(\[|\*\*\*)/.test(line))) break;
    kept.push(line);
  }

  let reaction: string | undefined;
  text = kept.join("\n").replace(REACT_TAG, (_tag, emoji: string) => {
    const candidate = emoji.trim();
    if (!reaction && EMOJI.test(candidate)) reaction = candidate;
    return "";
  });

  // Drop roleplay system lines ("*Otto has logged on*") and bracketed meta text.
  const lines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => !/^\s*\*[^*]+\*\s*$/.test(l) && !/^\s*\[.*\]\s*$/.test(l));

  text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (truncated && text) text = trimIncomplete(text);
  text = text.split("\n").slice(0, MAX_LINES).join("\n").slice(0, MAX_CHARS).trim();
  text = text.replace(/[ \t]{2,}/g, " ");

  if (!text && !reaction) return null;
  return { text, reaction, duplicate: text ? isNearDuplicate(text, recent) : false };
}

/** Cuts a max_tokens-truncated message back to its last complete sentence (or word). */
export function trimIncomplete(text: string): string {
  const s = text.trimEnd();
  const boundary = /[.!?…~][)"'\]]*(?=\s|$)|\n/g;
  let last = -1;
  for (let m = boundary.exec(s); m; m = boundary.exec(s)) last = m.index + m[0].length;
  if (last >= s.length * 0.3) return s.slice(0, last).trimEnd();
  const space = s.lastIndexOf(" ");
  return space > 0 ? s.slice(0, space) : s;
}

export function isNearDuplicate(text: string, recent: string[]): boolean {
  const a = words(text);
  if (a.length === 0) return false;
  for (const line of recent.slice(-DEDUPE_WINDOW)) {
    const b = words(line.replace(/^[^:\n]{1,40}:\s*/, ""));
    if (a.join(" ") === b.join(" ")) return true;
    if (a.length >= 3 && b.length >= 3 && jaccard(a, b) >= 0.8) return true;
  }
  return false;
}

function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function jaccard(a: string[], b: string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared++;
  return shared / (sa.size + sb.size - shared);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
