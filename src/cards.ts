/**
 * Parser for markdown character cards (see docs/content-packs.md).
 * Pure: no I/O, so it runs identically in the service and in preview.ts.
 */

export interface Card {
  /** Front-matter fields, keys lowercased. */
  meta: Record<string, string>;
  /** Non-empty sections keyed by lowercased heading, e.g. "voice", "example dialogue". */
  sections: Record<string, string>;
}

export function parseCard(source: string, file: string): Card {
  const text = source.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");

  const frontMatter = /^\s*---\n([\s\S]*?)\n---\n/.exec(text);
  if (!frontMatter) {
    throw new Error(`${file}: missing front matter block (--- ... ---) at the top`);
  }

  const meta: Record<string, string> = {};
  for (const line of frontMatter[1].split("\n")) {
    const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (m) meta[m[1].toLowerCase()] = m[2];
    else if (line.trim()) throw new Error(`${file}: front matter line "${line.trim()}" is not "field: value"`);
  }

  const sections: Record<string, string> = {};
  let current: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (current === null) return;
    const value = buffer.join("\n").trim();
    if (value) sections[current] = value;
  };

  for (const line of text.slice(frontMatter[0].length).split("\n")) {
    const heading = /^#\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      // Headings may use macros, so "# Toward {{user}}" is the same section as "# Toward the User".
      current = normalizeHeading(heading[1]);
      buffer = [];
    } else {
      buffer.push(line);
    }
  }
  flush();

  return { meta, sections };
}

/**
 * Throws on a front matter field that isn't in `known`. A misspelled field would otherwise be
 * ignored, and its setting would silently stay at the default.
 */
export function checkFields(card: Card, known: string[], file: string): void {
  for (const field of Object.keys(card.meta)) {
    if (!known.includes(field)) throw new Error(`${file}: unknown field "${field}" (expected ${known.join(", ")})`);
  }
}

/** Spellings of the section about the owner (the user), all treated as "toward the user". */
const TOWARD_OWNER = /^toward (the owner|owner|the user|user|you)$/;

/**
 * Section key for a heading: lowercased, macros resolved ("# Toward {{user}}" is the same
 * section as "# Toward the User"), and known alternate spellings unified.
 */
export function normalizeHeading(heading: string): string {
  const key = heading
    .toLowerCase()
    .replace(/\{\{\s*user\s*\}\}/g, "the user")
    .replace(/\s+/g, " ")
    .trim();
  return TOWARD_OWNER.test(key) ? "toward the user" : key;
}
