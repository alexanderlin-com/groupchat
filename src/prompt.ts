/**
 * SillyTavern-lite prompt builder (docs/decisions/0001-prompt-engine.md).
 * Pure: string in, string out.
 */
import type { OwnerPersona, Persona, Pronouns } from "./cast";
import type { ClockInfo } from "./clock";
import { trimIncomplete } from "./output";

/** Placeholder the model writes to ping the owner; replaced with the real mention at post time. */
export const OWNER_MENTION = "<@OWNER>";

const SECTION_SEPARATOR = "\n***\n";

/** How far from the end of the chat log the Author's Note is inserted. */
const AUTHORS_NOTE_DEPTH = 3;

/** Sections rendered first, in this order. Any other section the card has follows after them. */
const CARD_FIELDS: ReadonlyArray<[section: string, label: string]> = [
  ["voice", "Voice"],
  ["worldview", "Worldview"],
  ["dynamics", "Dynamics"],
  ["toward the user", "Toward the User"],
  ["life", "Life"],
  ["schedule", "Schedule"],
  ["texting style", "Texting style"]
];

/**
 * Sections never rendered as plain card text:
 * - "relationships": rendered by relationshipLines(), filtered to characters actually in the cast.
 * - "example dialogue": rendered last, as examples.
 * - "channels": only the entry for the current channel is sent (channelNote()).
 * - "appearance": lore, sent only when the recent chat is about looks (appearanceRelevant()).
 * Every other section, including ones not listed anywhere, is sent under its own heading,
 * so nothing an author writes is silently dropped.
 */
const SPECIAL_SECTIONS = new Set([
  "relationships",
  "example dialogue",
  "channels",
  "appearance"
]);

/**
 * Words that make a character's # Appearance relevant. Appearance is lore: it is only sent
 * when the recent chat is about looks, so characters don't narrate their own descriptions.
 */
const APPEARANCE_TRIGGERS =
  /(?<![\p{L}])(look|looks|looking|looked|wear|wearing|wore|outfit|outfits|clothes|dress|dressed|hair|haircut|eyes|tattoo|tattoos|piercing|piercings|makeup|nails|pic|pics|photo|photos|selfie|selfies|picture|pictures|cute|pretty|hot|gorgeous|tall|short|height|muscles|abs|body|cosplay|costume|style|fashion|glasses|heels|boots|jacket|hoodie|freckles|scar|scars)(?![\p{L}])/iu;

/** Lines checked for appearance triggers: the end of what the model sees. */
const APPEARANCE_WINDOW = 6;

export function appearanceRelevant(recent: string[]): boolean {
  return recent.slice(-APPEARANCE_WINDOW).some((line) => APPEARANCE_TRIGGERS.test(line.replace(/^[^:\n]{1,40}:\s*/, "")));
}

export interface PromptInput {
  speaker: Persona;
  cast: Persona[];
  owner: OwnerPersona;
  /** The owner's current display name (server nickname); their label in the chat log. */
  ownerName: string;
  /** Another name the owner goes by (their Discord display name), if different. */
  ownerAka?: string;
  transcript: string[];
  clock: ClockInfo;
  /** Extra steering for this turn, e.g. a scene shift after a long gap. */
  sceneNote?: string;
  /** Whether to offer the [react:EMOJI] tag (only when the output can actually react). */
  allowReactions: boolean;
  /** The Discord server's name (pack.md `server_name:`). Left out of the prompt if unset. */
  serverName?: string;
  /** The speaker's generated "what's going on today" line (daily agenda). */
  agenda?: string;
  /** Names of cast members who are not around right now (from schedules). */
  away?: string[];
  /** The channel this conversation is in. Defaults to #general. */
  channel?: ChannelContext;
}

export interface ChannelContext {
  /** Discord channel name, without "#". */
  name: string;
  /** The channel file's description (all its sections). */
  brief?: string;
  /** The channel's Discord topic, if set. */
  topic?: string;
  /** One-line vibe for the Author's Note (the channel file's first sentence). */
  vibe?: string;
}

const DEFAULT_CHANNEL: ChannelContext = { name: "general" };

export function buildPrompt(input: PromptInput): string {
  const { speaker, cast, owner, ownerName, ownerAka, transcript, clock, sceneNote, allowReactions, agenda, away, serverName } = input;
  const channel = input.channel ?? DEFAULT_CHANNEL;
  const address = addressName(ownerName);

  const header =
    `[${serverName ?? "A"} Discord server, #${channel.name}: a casual group chat between close friends. ` +
    `Each message is written by the named speaker. Write only ${speaker.name}'s next message, in ${speaker.pronouns.possessive} own voice. ` +
    `Never write messages for anyone else. To ping ${address}, write ${OWNER_MENTION}.` +
    (allowReactions
      ? ` To react to the previous message with an emoji, include [react:EMOJI], for example [react:💀]. ` +
        `A message can be only a reaction.`
      : "") +
    `]`;

  const others = cast
    .filter((c) => c.id !== speaker.id)
    .map((c) => `- ${c.name} (${c.archetype}): ${applyMacros(firstSentence(c.card.sections.voice ?? ""), c.name, address)}`)
    .join("\n");

  const chat = visibleTranscript(transcript);
  chat.splice(Math.max(0, chat.length - AUTHORS_NOTE_DEPTH), 0, authorsNote(clock, sceneNote, away, channel, lengthHint(speaker)));

  return (
    [
      header,
      applyMacros(speakerCard(speaker, ownerName, ownerAka, cast, visibleTranscript(transcript), channel, owner.pronouns, agenda), speaker.name, address),
      `[Also in the chat]\n${others}`,
      channelSection(channel),
      personaSection(owner, ownerName, ownerAka, address)
    ].join(
      SECTION_SEPARATOR
    ) +
    SECTION_SEPARATOR +
    chat.join("\n") +
    `\n${speaker.name}:`
  );
}

/**
 * Stop sequences (CLAUDE.md hard rule #3): stop when the model starts a line for any
 * speaker (including the current one, since double-texts are separate generations) or
 * starts a new prompt section.
 */
export function stopSequences(
  cast: Persona[],
  owner: OwnerPersona,
  ownerName: string,
  transcript: string[] = []
): string[] {
  // Every name that could start a line: the cast, the owner's live and fallback names, and
  // any speaker already in the transcript (benched characters, old nicknames).
  const names = new Set([...cast.map((c) => c.name), ownerName, owner.name, ...transcriptSpeakers(transcript)]);
  return [...[...names].map((n) => `\n${n}:`), "\n***", "\n["];
}

/** Speaker labels used in the transcript ("Otto: hi" -> "Otto"). */
export function transcriptSpeakers(transcript: string[]): string[] {
  const names = new Set<string>();
  for (const line of transcript) {
    const m = /^([^:\n\[*]{1,40}):\s/.exec(line);
    if (m) names.add(m[1].trim());
  }
  return [...names];
}

/**
 * Makes a Discord display name safe to use as a chat-log speaker label: no characters that
 * could fake a new line, speaker, section or mention, at most 32 characters, and never a
 * cast member's name. Returns `fallback` if nothing usable is left.
 */
export function sanitizeSpeakerName(raw: string | null | undefined, cast: Persona[], fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/[:[\]*<>@#`\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32)
    .trim();
  if (!cleaned || cast.some((c) => c.name.toLowerCase() === cleaned.toLowerCase())) return fallback;
  return cleaned;
}

/**
 * SillyTavern-style macros in card text: {{user}} -> the owner's current name,
 * {{char}} -> the card's own character. Case-insensitive.
 */
export function applyMacros(text: string, charName: string, userName: string): string {
  return text.replace(/\{\{\s*user\s*\}\}/gi, userName).replace(/\{\{\s*char\s*\}\}/gi, charName);
}

/**
 * The card's "# Relationships" section, split on "## <Name>" sub-headings and filtered to
 * characters who are in the current cast. Benched or absent characters' entries are left out,
 * so a card never makes the model talk about someone who isn't there. Text before the first
 * sub-heading is kept as general relationship notes.
 */
export function relationshipLines(p: Persona, cast: Persona[]): string[] {
  const section = p.card.sections.relationships;
  if (!section) return [];
  const lines: string[] = [];
  const parts = section.split(/^##\s+/m);
  const general = flatten(parts[0] ?? "");
  if (general) lines.push(`Relationships: ${general}`);
  for (const part of parts.slice(1)) {
    const newline = part.indexOf("\n");
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim();
    const body = flatten(newline === -1 ? "" : part.slice(newline + 1));
    const target = cast.find(
      (c) => c.id !== p.id && (c.name.toLowerCase() === heading.toLowerCase() || c.id === heading.toLowerCase())
    );
    if (target && body) lines.push(`With ${target.name}: ${body}`);
  }
  return lines;
}

/**
 * How the cast addresses the owner directly: the name without a leading "The"
 * ("The Boss" -> "Boss"), so "Morning, Boss" reads naturally.
 * The chat-log label keeps the full name.
 */
export function addressName(name: string): string {
  return name.replace(/^the\s+/i, "").trim() || name;
}

function addressLine(p: Persona, ownerName: string, ownerAka: string | undefined, pronouns: Pronouns): string {
  const names = [addressName(ownerName), ownerAka].filter((n): n is string => Boolean(n));
  const quoted = names.map((n) => `"${n}"`).join(" or ");
  const pets = p.petNames.length > 0 ? `, and now and then pet names like ${p.petNames.map((n) => `"${n}"`).join(" or ")}` : "";
  return `${p.name} calls ${pronouns.object} ${quoted}${pets}.`;
}

/** Transcript line marking a scene break (a subject change). */
export const SCENE_BREAK = "***";

/** Lines from before the last scene break that stay visible, for continuity. */
const LINES_BEFORE_BREAK = 2;

/**
 * What the model sees of the transcript: everything after the last scene break, plus a couple
 * of lines from before it. Without this, a long old thread outweighs the new subject and the
 * cast drifts back to it. The full transcript is still kept in state.
 */
export function visibleTranscript(transcript: string[]): string[] {
  const brk = transcript.lastIndexOf(SCENE_BREAK);
  if (brk === -1) return [...transcript];
  return transcript.slice(Math.max(0, brk - LINES_BEFORE_BREAK));
}

/**
 * Addressee check (layer 3): a tiny completion asking who the owner's last message is for.
 * Used only when names, mentions, replies and lore keywords found nobody.
 */
export function buildAddresseePrompt(transcript: string[], ownerName: string, cast: Persona[], pronouns?: Pronouns): string {
  const { subject, possessive } = pronouns ?? { subject: "they", possessive: "their" };
  const recent = visibleTranscript(transcript).filter((l) => l !== SCENE_BREAK).slice(-8);
  const options = [...cast.map((c) => c.name), "everyone"].join(", ");
  return [
    "[A Discord group chat. Read the conversation, then say who the last message is meant for.]",
    ...recent,
    "***",
    `[Who is ${ownerName} talking to in ${possessive} last message? Choose one: ${options}. ` +
      `If ${subject} ${subject === "they" ? "are" : "is"} talking to the whole chat or to nobody in particular, choose everyone.]`,
    "Answer:"
  ].join("\n");
}

export const ADDRESSEE_STOPS = ["\n", "."];

/** A character id, or undefined for "everyone" or anything unrecognized (safe default). */
export function parseAddressee(raw: string, cast: Persona[]): string | undefined {
  const answer = raw.trim().toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
  if (!answer || answer.startsWith("everyone")) return undefined;
  const match = cast.find((c) => c.aliases.some((a) => answer === a || answer.startsWith(`${a} `)));
  return match?.id;
}

/** True when a card has enough material to generate a daily agenda from. */
export function canGenerateAgenda(p: Persona): boolean {
  return Boolean(p.card.sections.life || p.card.sections.schedule);
}

/** Prompt for one character's daily agenda: a short "what's going on today" note. */
export function buildAgendaPrompt(p: Persona, clock: ClockInfo, ownerName = "Owner"): string {
  const lines = [`[${p.name} | ${p.archetype}]`];
  for (const section of ["life", "schedule", "worldview"]) {
    const value = p.card.sections[section];
    if (value) lines.push(`${section[0].toUpperCase()}${section.slice(1)}: ${flatten(value)}`);
  }
  const day = `${clock.weekday}, ${clock.monthDay}${clock.occasion ? ` (${clock.occasion})` : ""}`;
  lines.push(
    "***",
    `[It is ${day}, ${clock.time} ${clock.zone} (${clock.partOfDay}). Write one or two short sentences, in third person, ` +
      `about what ${p.name} has been doing so far today and what is on ${p.pronouns.possessive} plate for the rest of it. ` +
      `Only what fits the time of day; nothing that hasn't happened yet. Concrete and specific, consistent with ${p.pronouns.possessive} life. No dialogue.]`,
    "Today:"
  );
  return applyMacros(lines.join("\n"), p.name, addressName(ownerName));
}

export const AGENDA_STOPS = ["\n"];

/** Longest agenda kept; anything past this is cut back to the last complete sentence. */
const AGENDA_MAX_CHARS = 320;

export function cleanAgenda(raw: string): string | undefined {
  let text = raw.split("\n")[0].replace(/^["'\s]+|["'\s]+$/g, "");
  // Drop trailing metadata the model sometimes appends ("... Emotion: excited", "Mood: tired").
  text = text.replace(/\s+[A-Z][a-z]+:\s*[\w ,'-]{1,30}$/, "").trim();
  // Never end mid-sentence: cut back to the last complete sentence.
  if (text.length > AGENDA_MAX_CHARS || !/[.!?…]["')\]]*$/.test(text)) {
    text = trimIncomplete(text.slice(0, AGENDA_MAX_CHARS));
    if (!/[.!?…]["')\]]*$/.test(text)) return undefined;
  }
  return text.length >= 10 ? text : undefined;
}

/**
 * The channel block: what this channel is for, plus the content rule. Every channel is
 * PG-13; when someone pushes past it, the others shut it down in character.
 */
function channelSection(channel: ChannelContext): string {
  const parts = [`[Channel: #${channel.name}.`];
  if (channel.brief) parts.push(flatten(channel.brief));
  if (channel.topic) parts.push(`Channel topic: ${flatten(channel.topic)}.`);
  parts.push(
    "Content rule: keep it PG-13, nothing sexual or explicit. " +
      "If someone pushes it, the others shut it down in character and change the subject."
  );
  return `${parts.join(" ")}]`;
}

/**
 * Who the user is to the cast: every section of user.md, with pronouns stated so the cast
 * gets them right.
 */
function personaSection(owner: OwnerPersona, ownerName: string, ownerAka: string | undefined, address: string): string {
  const { subject, object, possessive } = owner.pronouns;
  const lines = [`[${ownerName}${ownerAka ? ` (also goes by ${ownerAka})` : ""}, ${subject}/${object}]`];
  for (const [heading, text] of Object.entries(owner.sections)) {
    const label = heading === "description" ? "" : `${heading[0].toUpperCase()}${heading.slice(1)}: `;
    lines.push(`${label}${applyMacros(flatten(text), address, address)}`);
  }
  if (lines.length === 1) lines.push(`The owner of the server. Refer to ${object} with ${subject}/${object}/${possessive}.`);
  return lines.join("\n");
}

/** The card's "# Channels" entry for this channel ("## #general"), if any. */
export function channelNote(p: Persona, channelName: string): string | undefined {
  const section = p.card.sections.channels;
  if (!section) return undefined;
  for (const part of section.split(/^##\s+/m).slice(1)) {
    const newline = part.indexOf("\n");
    const heading = (newline === -1 ? part : part.slice(0, newline)).trim().replace(/^#/, "").toLowerCase();
    const body = flatten(newline === -1 ? "" : part.slice(newline + 1));
    if (heading === channelName.toLowerCase() && body) return body;
  }
  return undefined;
}

function speakerCard(
  p: Persona,
  ownerName: string,
  ownerAka: string | undefined,
  cast: Persona[],
  recent: string[],
  channel: ChannelContext,
  pronouns: Pronouns,
  agenda?: string
): string {
  const lines = [`[${p.name} | ${p.archetype}]`];
  if (agenda) lines.push(`Today: ${agenda}`);
  const appearance = p.card.sections.appearance;
  // Appearance is lore: sent only when looks come up.
  if (appearance && appearanceRelevant(recent)) {
    lines.push(`Appearance (background; mention only if it comes up naturally): ${flatten(appearance)}`);
  }
  for (const [section, label] of CARD_FIELDS) {
    const value = p.card.sections[section];
    if (section === "toward the user") {
      lines.push(`Toward ${ownerName}: ${[value ? flatten(value) : "", addressLine(p, ownerName, ownerAka, pronouns)].filter(Boolean).join(" ")}`);
    } else if (value) {
      lines.push(`${label}: ${flatten(value)}`);
    }
  }
  const known = new Set(CARD_FIELDS.map(([section]) => section));
  for (const [section, value] of Object.entries(p.card.sections)) {
    if (known.has(section) || SPECIAL_SECTIONS.has(section)) continue;
    lines.push(`${section[0].toUpperCase()}${section.slice(1)}: ${flatten(value)}`);
  }
  lines.push(...relationshipLines(p, cast));
  const note = channelNote(p, channel.name);
  if (note) lines.push(`In #${channel.name}: ${note}`);
  const examples = p.card.sections["example dialogue"];
  if (examples) lines.push(`[Example messages from ${p.name}]`, examples);
  return lines.join("\n");
}

/** Steering for a character who was addressed outside their usual hours. */
export function offHoursNote(p: Persona): string {
  const { subject, plural } = p.pronouns;
  return `${p.name} isn't usually around at this hour, so ${subject} ${plural ? "keep" : "keeps"} it brief.`;
}

/** Per-speaker length steering, from the card's `verbosity:`. */
function lengthHint(p: Persona): string {
  if (p.verbosity >= 0.6) {
    return `${p.name} writes long, detailed messages: ${p.pronouns.possessive} posts often run to several paragraphs, with the occasional short one.`;
  }
  return "Natural Discord chat: vary message length, from a few words to a few sentences.";
}

/**
 * The Author's Note sits a few lines from the end of the prompt, the position a completion
 * model weighs most, so it carries the clock, the channel's vibe and this turn's steering.
 */
function authorsNote(
  clock: ClockInfo,
  sceneNote?: string,
  away?: string[],
  channel?: ChannelContext,
  length = "Natural Discord chat: vary message length, from a few words to a few sentences."
): string {
  const parts = [`It is ${clock.weekday}, ${clock.monthDay}, ${clock.time} ${clock.zone} (${clock.partOfDay}).`];
  if (clock.occasion) parts.push(`It's ${clock.occasion}.`);
  if (channel?.vibe) parts.push(`This is #${channel.name}: ${channel.vibe}.`);
  if (away && away.length > 0) parts.push(`Not around right now: ${away.join(", ")}.`);
  if (sceneNote) parts.push(sceneNote);
  parts.push(`${length} No greetings or goodbyes unless someone is actually arriving or leaving.`);
  return `[Note: ${parts.join(" ")}]`;
}

function flatten(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").trim();
}

function firstSentence(text: string): string {
  const flat = flatten(text);
  const end = flat.search(/[.!?](\s|$)/);
  return end === -1 ? flat : flat.slice(0, end + 1);
}
