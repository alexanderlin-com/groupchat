import { type Card, checkFields, parseCard } from "./cards";
import type { HourRange } from "./clock";

/**
 * Cast plumbing. Every characters/<id>.md card is a character (see docs/content-packs.md);
 * this file validates the cards and derives each character's settings and secret names.
 * Adding a character needs no code change here.
 */

export interface Schedule {
  /** Every day, unless `weekend` overrides it. Undefined = always online. */
  daily?: HourRange[];
  /** Saturday and Sunday. Undefined = same as `daily`. */
  weekend?: HourRange[];
}

export interface Persona {
  id: string;
  name: string;
  archetype: string;
  pronouns: Pronouns;
  /** Pet names this character sometimes uses for the user (`pet_names:`). */
  petNames: string[];
  /** Lowercase names they answer to: full name, first name, and `aliases:` from the card. */
  aliases: string[];
  /**
   * Lowercase lore words that point to them and nobody else: proper nouns from the # Life
   * section (people, places, pets) plus `keywords:` from the card. Words shared with
   * another character are dropped, so a keyword is never ambiguous.
   */
  keywords: string[];
  /** 0..1: how likely they are to chime in when not addressed. */
  talkativeness: number;
  /** 0..1: chance they send another message right after their own. */
  doubleText: number;
  /** 0..1: how long their messages run. High = long, detailed messages. */
  verbosity: number;
  schedule: Schedule;
  botTokenEnvKey: string;
  card: Card;
}

export interface Pronouns {
  subject: string; // he
  object: string; // him
  possessive: string; // his
  /** Takes plural verbs: "they keep", not "they keeps". */
  plural?: boolean;
}

export interface OwnerPersona {
  /**
   * The user's name. If user.md sets a literal `name:` (e.g. "Sam"), it is used everywhere and
   * `fixedName` is true; with `name: {{user}}` the live Discord nickname is used instead and this
   * is only the fallback.
   */
  name: string;
  fixedName: boolean;
  pronouns: Pronouns;
  /** Every section of user.md (lowercased headings), rendered as the user's persona. */
  sections: Record<string, string>;
}

const DEFAULT_TALKATIVENESS = 0.5;
const DEFAULT_DOUBLE_TEXT = 0.15;

/** Front matter fields, documented in docs/content-packs.md. */
const CHARACTER_FIELDS = [
  "id", "name", "archetype", "pronouns", "aliases", "keywords", "pet_names", "talkativeness",
  "double_text", "verbosity", "online", "online_weekend", "enabled", "bot_token"
];
const OWNER_FIELDS = ["name", "pronouns"];

/**
 * Builds the cast from card sources keyed by character id (the card's file name). Benched
 * cards (`enabled: false`) are left out. Throws on an invalid card, so a bad card stops
 * startup instead of a conversation.
 */
export function buildCast(sources: Record<string, string>): Persona[] {
  const cast: Persona[] = [];
  for (const [id, source] of Object.entries(sources)) {
    const file = `characters/${id}.md`;
    const card = parseCard(source, file);
    checkFields(card, CHARACTER_FIELDS, file);
    const meta = card.meta;
    if (meta.id && meta.id !== id) {
      throw new Error(`${file}: front matter id "${meta.id}" does not match the file name "${id}"`);
    }
    if (!parseFlag(meta.enabled, true, file, "enabled")) continue;
    for (const field of ["name", "archetype"]) {
      if (!meta[field]) throw new Error(`${file}: missing front matter field "${field}"`);
    }
    if (!card.sections.voice) throw new Error(`${file}: missing required section "# Voice"`);

    const name = meta.name;
    if (cast.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`${file}: another card already uses the name "${name}"`);
    }
    const aliases = [name, name.split(/\s+/)[0], ...(meta.aliases ?? "").split(",")]
      .map((a) => a.trim().toLowerCase())
      .filter((a, i, all) => a.length >= 2 && all.indexOf(a) === i);
    const envSuffix = id.toUpperCase();

    cast.push({
      id,
      name,
      archetype: meta.archetype,
      pronouns: parsePronouns(meta.pronouns, file),
      petNames: (meta.pet_names ?? "")
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean),
      aliases,
      keywords: [
        ...loreProperNouns(card.sections.life ?? ""),
        ...(meta.keywords ?? "").split(",").map((k) => k.trim().toLowerCase())
      ].filter((k, i, all) => k.length >= 3 && all.indexOf(k) === i),
      talkativeness: parseFraction(meta.talkativeness, DEFAULT_TALKATIVENESS, file, "talkativeness"),
      doubleText: parseFraction(meta.double_text, DEFAULT_DOUBLE_TEXT, file, "double_text"),
      verbosity: parseFraction(meta.verbosity, 0, file, "verbosity"),
      schedule: {
        daily: meta.online ? parseHourRanges(meta.online, file, "online") : undefined,
        weekend: meta.online_weekend ? parseHourRanges(meta.online_weekend, file, "online_weekend") : undefined
      },
      botTokenEnvKey: meta.bot_token || `BOT_TOKEN_${envSuffix}`,
      card
    });
  }
  if (cast.length === 0) throw new Error("No enabled characters: every card in characters/ is benched or missing");

  // Keywords must point to exactly one character, and never be someone's name.
  const names = new Set(cast.flatMap((c) => c.aliases));
  const owners = new Map<string, number>();
  for (const c of cast) for (const k of c.keywords) owners.set(k, (owners.get(k) ?? 0) + 1);
  for (const c of cast) c.keywords = c.keywords.filter((k) => owners.get(k) === 1 && !names.has(k));
  return cast;
}

const PRONOUNS: Record<string, Pronouns> = {
  "he/him": { subject: "he", object: "him", possessive: "his" },
  "she/her": { subject: "she", object: "her", possessive: "her" },
  "they/them": { subject: "they", object: "them", possessive: "their", plural: true }
};

/** `pronouns:` from a card or user.md. Defaults to they/them. */
function parsePronouns(raw: string | undefined, file: string): Pronouns {
  const pronouns = PRONOUNS[(raw || "they/them").trim().toLowerCase()];
  if (!pronouns) throw new Error(`${file}: "pronouns" must be one of ${Object.keys(PRONOUNS).join(", ")}`);
  return pronouns;
}

export function buildOwner(source: string): OwnerPersona {
  const file = "user.md";
  const card = parseCard(source, file);
  checkFields(card, OWNER_FIELDS, file);
  const raw = card.meta.name?.trim();
  const fixedName = Boolean(raw && !raw.includes("{{"));
  const pronouns = parsePronouns(card.meta.pronouns, file);
  return { name: fixedName ? (raw as string) : "Owner", fixedName, pronouns, sections: card.sections };
}

const NOT_LORE = new Set(
  ("she he her his hers they them their the and but for not with this that these those its our your you " +
    "monday tuesday wednesday thursday friday saturday sunday january february march april may june july " +
    "august september october november december christmas thanksgiving halloween discord pacific today " +
    "tonight ongoing also some most more none every each league").split(" ")
);

/**
 * Proper nouns from a # Life section, as lowercase keywords. Multi-word names stay together
 * ("Lantern Ride" -> "lantern ride", "Cedar Point" -> "cedar point"), with the first word
 * kept on its own only if it is distinctive (5+ letters: "lantern"). Single words need 4+
 * letters. Capitalized words that only start a sentence are skipped, except list labels
 * ("- Purser:") and names after Mr./Mrs./Ms./Dr.
 */
export function loreProperNouns(text: string): string[] {
  const found: string[] = [];
  const re = /\p{Lu}[\p{L}\p{M}'’-]+(?:[ \t]+\p{Lu}[\p{L}\p{M}'’-]+)*/gu;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const words = m[0].replace(/['’]s\b/g, "").split(/\s+/);
    const before = text.slice(Math.max(0, m.index - 6), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 1);
    const sentenceStart = m.index === 0 || /([.!?:]\s+|\n\s*|^\s*[-*]\s*|\n\s*[-*]\s*)$/.test(before);
    const honorific = /\b(Mr|Mrs|Ms|Dr)\.\s$/.test(before);
    const listLabel = /(^|\n)\s*[-*]\s*$/.test(before) && after === ":";
    // At a sentence start, drop the first word (probably just capitalized) unless it's a name.
    const kept = sentenceStart && !honorific && !listLabel ? words.slice(1) : words;
    const lower = kept.map((w) => w.toLowerCase()).filter((w) => !NOT_LORE.has(w));
    if (lower.length === 0) continue;
    if (lower.length === 1) {
      if (lower[0].length >= 4) found.push(lower[0]);
    } else {
      found.push(lower.join(" "));
      if (lower[0].length >= 5) found.push(lower[0]);
    }
  }
  return found;
}

function parseFlag(raw: string | undefined, fallback: boolean, file: string, field: string): boolean {
  if (raw === undefined || raw === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["true", "yes", "on"].includes(v)) return true;
  if (["false", "no", "off"].includes(v)) return false;
  throw new Error(`${file}: "${field}" must be true or false, got "${raw}"`);
}

function parseFraction(raw: string | undefined, fallback: number, file: string, field: string): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${file}: "${field}" must be a number from 0 to 1, got "${raw}"`);
  }
  return value;
}

/** "6-9, 17-24", "22-2" (wraps midnight), "always", or "never". Hours are local to the pack, 0-24. */
export function parseHourRanges(raw: string, file: string, field: string): HourRange[] {
  const text = raw.trim().toLowerCase();
  if (text === "always") return [[0, 24]];
  if (text === "never") return [];
  return text.split(",").map((part) => {
    const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(part.trim());
    const start = m ? Number(m[1]) : NaN;
    const end = m ? Number(m[2]) : NaN;
    if (!m || start > 24 || end > 24 || start === end) {
      throw new Error(`${file}: "${field}" has an invalid hour range "${part.trim()}" (expected e.g. "6-9, 17-24")`);
    }
    return [start % 24, end] as HourRange;
  });
}
