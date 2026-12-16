/**
 * Channel configs (channels/*.md). Pure: parsing and validation only. Matching a config to a
 * real Discord channel happens in the Director (by name, at runtime).
 */
import { checkFields, parseCard } from "./cards";

export interface ChannelConfig {
  /** File name without .md (e.g. "off-topic"). */
  key: string;
  /** Discord channel name, without "#". Defaults to the key. */
  name: string;
  /** Relative chance that a conversation the cast starts on its own happens here. */
  weight: number;
  /** Description sent to the model: every section of the file, flattened. */
  brief: string;
}

export function buildChannels(sources: Record<string, string>): ChannelConfig[] {
  const channels: ChannelConfig[] = [];
  for (const [key, source] of Object.entries(sources)) {
    const file = `channels/${key}.md`;
    const card = parseCard(source, file);
    checkFields(card, ["name", "weight"], file);
    const name = (card.meta.name || key).replace(/^#/, "").trim();
    if (channels.some((c) => c.name === name)) throw new Error(`${file}: another channel file already uses #${name}`);
    const weight = card.meta.weight === undefined || card.meta.weight === "" ? 1 : Number(card.meta.weight);
    if (!Number.isFinite(weight) || weight < 0) throw new Error(`${file}: "weight" must be a number >= 0`);
    const brief = Object.entries(card.sections)
      .map(([heading, text]) => `${heading[0].toUpperCase()}${heading.slice(1)}: ${text.replace(/\s*\n\s*/g, " ").trim()}`)
      .join(" ");
    channels.push({ key, name, weight, brief });
  }
  return channels;
}
