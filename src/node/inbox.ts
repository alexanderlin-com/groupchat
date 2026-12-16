/**
 * Gateway message source (docs/decisions/0003).
 *
 * The Gateway handler pushes every MESSAGE_CREATE from the guild's channels (any author, so
 * the watermark keeps up with the cast's own posts) into a small per-channel buffer. The
 * Director drains it on each step through `fetchNew`, exactly like a REST poll.
 *
 * Correctness across disconnects: after startup and after every READY/RESUMED the inbox
 * starts a new "epoch", and the next read of each channel also does a REST catch-up from the
 * saved watermark. Results are merged with the buffer and de-duplicated by message ID, so a
 * message is ingested exactly once whether it arrived live, by catch-up, or both.
 */
import { type DiscordMessage, MESSAGE_FETCH_LIMIT, type MessageSource } from "../director";

/** Messages kept per channel between steps. Older ones are dropped (the catch-up covers gaps). */
const BUFFER_CAP = 100;

const newer = (a: string, b: string | undefined) => b === undefined || BigInt(a) > BigInt(b);

export class GatewayInbox implements MessageSource {
  private readonly buffers = new Map<string, DiscordMessage[]>();
  private epoch = 1;
  private readonly caughtUp = new Map<string, number>();
  /** Channels that dropped buffered messages; they get a REST catch-up too. */
  private readonly overflowed = new Set<string>();

  constructor(private readonly rest: MessageSource) {}

  push(channelId: string, message: DiscordMessage): void {
    const buffer = this.buffers.get(channelId) ?? [];
    buffer.push(message);
    if (buffer.length > BUFFER_CAP) {
      buffer.splice(0, buffer.length - BUFFER_CAP);
      this.overflowed.add(channelId);
    }
    this.buffers.set(channelId, buffer);
  }

  /** The Gateway (re)connected: every channel gets a REST catch-up on its next read. */
  reconnected(): void {
    this.epoch++;
  }

  /** Drops everything buffered (after a rebaseline the old messages are not wanted). */
  clear(): void {
    this.buffers.clear();
  }

  async fetchNew(channelId: string, after: string | undefined, label: string): Promise<DiscordMessage[] | undefined> {
    const buffered = this.buffers.get(channelId) ?? [];
    this.buffers.delete(channelId);

    const byId = new Map<string, DiscordMessage>();
    const needsCatchUp = this.caughtUp.get(channelId) !== this.epoch || this.overflowed.has(channelId);
    if (needsCatchUp) {
      const epoch = this.epoch;
      const fetched = await this.rest.fetchNew(channelId, after, label);
      if (fetched === undefined) {
        // Keep what we had; try the catch-up again next step.
        this.buffers.set(channelId, [...buffered, ...(this.buffers.get(channelId) ?? [])]);
        return undefined;
      }
      for (const m of fetched) byId.set(m.id, m);
      if (fetched.length >= MESSAGE_FETCH_LIMIT) {
        // A full page means there may be more between this page and the live messages. Return
        // only the page (so the watermark stops at its end), keep the live ones buffered, and
        // stay in catch-up for the next read.
        this.buffers.set(channelId, [...buffered, ...(this.buffers.get(channelId) ?? [])]);
        return [...byId.values()].filter((m) => newer(m.id, after));
      }
      this.caughtUp.set(channelId, epoch);
      this.overflowed.delete(channelId);
    }
    for (const m of buffered) if (newer(m.id, after)) byId.set(m.id, m);
    return [...byId.values()].filter((m) => newer(m.id, after));
  }
}
