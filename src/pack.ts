/**
 * Content packs: everything the engine needs to know about a specific cast and server, in one
 * directory outside the engine.
 *
 *   pack.md               optional settings: server_name, time_zone, sleep_hours
 *   user.md               the owner's profile
 *   characters/<id>.md    one card per character
 *   channels/<name>.md    optional, one file per Discord channel
 *
 * README.md and files starting with "_" or "." are skipped. `loadPack` reads the directory;
 * `buildPack` and `parsePackSettings` are pure. Everything throws on invalid content, with the
 * file name in the message, so a bad pack stops groupchat at startup instead of mid-conversation.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkFields, parseCard } from "./cards";
import { buildCast, buildOwner, type OwnerPersona, parseHourRanges, type Persona } from "./cast";
import { buildChannels, type ChannelConfig } from "./channels";
import type { HourRange } from "./clock";

export interface PackSettings {
  /** The Discord server's name as the characters know it. Undefined = not mentioned. */
  serverName?: string;
  /** IANA time zone for the clock, schedules and the daily reset. */
  timeZone: string;
  /** Hours (in `timeZone`) when groupchat slows down. Empty = never. */
  sleepHours: HourRange[];
}

export interface ContentPack {
  settings: PackSettings;
  cast: Persona[];
  channels: ChannelConfig[];
  owner: OwnerPersona;
}

/** Raw file contents. Characters and channels are keyed by file name without ".md". */
export interface PackSources {
  settings?: string;
  user: string;
  characters: Record<string, string>;
  channels: Record<string, string>;
}

const DEFAULT_TIME_ZONE = "America/Los_Angeles";
const DEFAULT_SLEEP_HOURS = "2-8";
const SETTINGS_FIELDS = ["server_name", "time_zone", "sleep_hours"];

/** Parses pack.md. Only its front matter counts; text below it is notes for people. */
export function parsePackSettings(source: string | undefined, file = "pack.md"): PackSettings {
  const card = source === undefined ? { meta: {}, sections: {} } : parseCard(source, file);
  checkFields(card, SETTINGS_FIELDS, file);
  const meta: Record<string, string> = card.meta;
  const timeZone = meta.time_zone || DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`${file}: "time_zone" must be an IANA time zone such as "Europe/Paris", got "${timeZone}"`);
  }
  return {
    serverName: meta.server_name || undefined,
    timeZone,
    sleepHours: parseHourRanges(meta.sleep_hours || DEFAULT_SLEEP_HOURS, file, "sleep_hours")
  };
}

/** Validates a pack's files and builds everything the engine uses from them. */
export function buildPack(sources: PackSources): ContentPack {
  return {
    settings: parsePackSettings(sources.settings),
    cast: buildCast(sources.characters),
    channels: buildChannels(sources.channels),
    owner: buildOwner(sources.user)
  };
}

/** Reads and validates the content pack in `dir`. */
export function loadPack(dir: string): ContentPack {
  try {
    if (!existsSync(dir)) throw new Error("the directory does not exist");
    if (!statSync(dir).isDirectory()) throw new Error("not a directory");
    if (existsSync(join(dir, "characters", "user.md"))) {
      throw new Error("characters/user.md: the owner's profile belongs at the top of the pack; move it to user.md");
    }
    const user = readOptional(join(dir, "user.md"));
    if (user === undefined) throw new Error("user.md is missing (the owner's profile)");
    return buildPack({
      settings: readOptional(join(dir, "pack.md")),
      user,
      characters: readFolder(dir, "characters", /^[a-z][a-z0-9_]*$/, "mei_ling.md (lowercase letters, digits, _)"),
      channels: readFolder(dir, "channels", /^[a-z0-9][a-z0-9_-]*$/, "off-topic.md (lowercase letters, digits, _ or -)")
    });
  } catch (err) {
    throw new Error(`Content pack ${dir}: ${err instanceof Error ? err.message : err}`, { cause: err });
  }
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** Reads `<dir>/<folder>/*.md` keyed by file name without ".md", in a stable order. */
function readFolder(dir: string, folder: string, idPattern: RegExp, example: string): Record<string, string> {
  const path = join(dir, folder);
  if (!existsSync(path)) return {};
  const sources: Record<string, string> = {};
  for (const name of readdirSync(path).sort()) {
    if (!name.endsWith(".md") || name === "README.md" || /^[_.]/.test(name)) continue;
    const id = name.slice(0, -3);
    if (!idPattern.test(id)) throw new Error(`${folder}/${name}: the file name must look like ${example}`);
    sources[id] = readFileSync(join(path, name), "utf8");
  }
  return sources;
}
