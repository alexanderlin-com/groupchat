/**
 * Director: the single coordinator that runs the group chat (docs/decisions/0003).
 *
 * Host-neutral. It owns all state (through an injected `Store`) and schedules its own next
 * wake-up (through injected `Alarms`). The host is src/node/main.ts: a JSON state file and a
 * single run loop. Tests drive it with in-memory fakes.
 *
 * Each alarm does one small step: check every configured channel for new messages, maybe
 * start a burst, maybe post one line. Only alarm() ever calls NovelAI, and the host runs one
 * alarm at a time, so NovelAI calls can never overlap (CLAUDE.md hard rule #1); `generate`
 * also enforces the 1500 ms gap. The NovelAI call itself is injectable (`complete`) so tests
 * use a mock.
 *
 * Channels (channels/*.md) are matched to Discord channels by name. Each channel has its own
 * transcript, watermark and topic counters; bursts happen in one channel at a time. When the
 * owner posts, the cast answers in that channel. Unprompted conversations pick a channel by
 * `weight:`.
 *
 * Pacing:
 *   chatting  (a burst is running)          next turn in TURN_GAP
 *   engaged   (the owner posted recently) check every ENGAGED_GAP
 *   idle                                    check every IDLE_GAP, roll to start a conversation
 *   asleep    (the pack's sleep hours)         check every ASLEEP_GAP
 */
import type { Persona } from "./cast";
import type { ChannelConfig } from "./channels";
import { type ClockInfo, inHours, localClock } from "./clock";
import { addReaction, getBotUserId, postViaBot, sendTyping } from "./discord";
import { complete, type Completion } from "./novelai";
import { cleanReply, pickMaxTokens, splitMessage } from "./output";
import type { ContentPack } from "./pack";
import {
  ADDRESSEE_STOPS,
  addressName,
  AGENDA_STOPS,
  buildAddresseePrompt,
  buildAgendaPrompt,
  buildPrompt,
  canGenerateAgenda,
  type ChannelContext,
  cleanAgenda,
  offHoursNote,
  OWNER_MENTION,
  parseAddressee,
  SCENE_BREAK,
  sanitizeSpeakerName,
  stopSequences,
  visibleTranscript
} from "./prompt";
import {
  continueChance,
  detectAddressed,
  detectByKeywords,
  dominantWord,
  humanizeMentions,
  isGroupAddress,
  isOnline,
  pickTurn,
  type TurnReason
} from "./speakers";

// ---- Host interfaces ------------------------------------------------------------------

/** Configuration and secrets, by name: plain strings from process.env. */
export interface ChatEnv {
  NAI_TOKEN: string;
  /** "true" = read Discord and call NovelAI, but only log what would be posted. */
  DRY_RUN?: string;
  // Plus one BOT_TOKEN_<ID> (or the card's `bot_token:` name) per character card, read by name.
  TRIGGER_SECRET: string;
  READER_BOT_TOKEN: string;
  /** The Discord server (guild) id. Channels are found inside it by name (channels/*.md). */
  GUILD_ID: string;
  OWNER_DISCORD_ID: string;
  /** Owner control channel (`!chat ...`). Never treated as a conversation channel. */
  CONTROL_CHANNEL_ID?: string;
}

/** Key-value storage for groupchat's state. */
export interface Store {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<unknown>;
}

/** One pending wake-up time (epoch ms). */
export interface Alarms {
  get(): Promise<number | null>;
  set(at: number): Promise<void>;
  clear(): Promise<void>;
}

/** Where new channel messages come from: REST polling (default) or the Gateway inbox. */
export interface MessageSource {
  /** Messages in `channelId` newer than `after`, any author. `undefined` means the read failed. */
  fetchNew(channelId: string, after: string | undefined, label: string): Promise<DiscordMessage[] | undefined>;
}

/** The NovelAI completion call (src/novelai.ts `complete`), injectable for tests. */
export type CompleteFn = (token: string, prompt: string, stop: string[], maxTokens: number) => Promise<Completion>;

export interface DirectorDeps {
  env: ChatEnv;
  /** The cast, channels, owner profile and settings (src/pack.ts). Fixed while running. */
  pack: ContentPack;
  store: Store;
  alarms: Alarms;
  complete?: CompleteFn;
  source?: MessageSource;
}

/** Two Discord channels share a name a channel file refers to. Configuration error; never guess. */
export class AmbiguousChannelError extends Error {
  constructor(readonly channelName: string, readonly count: number) {
    super(
      `${count} Discord channels are named #${channelName} (referenced by channels/*.md). ` +
        `Rename or delete the extras so the name is unique; groupchat will not pick one.`
    );
    this.name = "AmbiguousChannelError";
  }
}

// ---- Tunables -------------------------------------------------------------------------

const TRANSCRIPT_CAP = 16;
const NOVELAI_MIN_GAP_MS = 1500;
/** Hard daily ceiling on NovelAI calls (a day in the pack's time zone). Generation stops; checking continues. */
const DAILY_NOVELAI_CAP = 600;
/** New Discord messages fetched per channel per check (`after` the channel's watermark). */
export const MESSAGE_FETCH_LIMIT = 50;
/** How often the channel list is re-read from Discord (picks up renames and new channels). */
const CHANNEL_REFRESH_MS = 60 * 60_000;
/** Most turns in one burst (addressed characters included). Bursts usually end sooner: see continueChance. */
const MAX_BURST_TURNS = 10;
const MAX_BURST_TURNS_ENGAGED = 14;
/** Ask NovelAI who an ambiguous owner message is for (addressee layer 3). Set false to disable. */
const GUESS_ADDRESSEE = true;
/** How long after the owner's last message groupchat stays "engaged" (fast checks). */
const ENGAGED_MS = 5 * 60_000;
/** Quiet gap after which the next burst in a channel starts a new subject. */
const SCENE_GAP_MS = 60 * 60_000;
/** A topic "runs its course" after this many cast lines. */
const THREAD_LIMIT: [number, number] = [10, 14];
const AGENDA_MAX_TOKENS = 100;

/** Delays between alarms, [min, max] ms. Short turn gaps keep a burst feeling live. */
const TURN_GAP: [number, number] = [3_000, 8_000];
const ENGAGED_GAP: [number, number] = [10_000, 15_000];
const IDLE_GAP: [number, number] = [45_000, 75_000];
const ASLEEP_GAP: [number, number] = [180_000, 360_000];

/**
 * The energy model's odds and recharge are expressed per 15 minutes. Idle checks are far more
 * frequent, so both are scaled by (time since last check / 15 min).
 * The rate of unprompted conversation is limited by energy RECHARGE, not by the wake odds
 * (lower odds just let energy build higher before someone wakes), so RECHARGE_SCALE is the
 * real "how chatty when the owner is quiet" knob. Tuned for roughly 40-50
 * unprompted messages a day, across all channels.
 */
const BASELINE_MS = 15 * 60_000;
const IDLE_RATE_SCALE = 0.5;
const RECHARGE_SCALE = 0.4;

// ---- State ----------------------------------------------------------------------------

interface Burst {
  /** Discord channel id the burst happens in. */
  channelId: string;
  turns: number;
  /** Text of the last line posted in this burst ("" for a reaction-only turn). */
  lastText?: string;
  /** Set when nobody can talk; the burst ends after this step. */
  done?: boolean;
  consecutiveDoubles: number;
  /** Steering for the burst's first turn (subject change, quiet chat). */
  sceneNote?: string;
  /** Steering for every turn (respond to what the owner just said). */
  focusNote?: string;
}

/** Per-channel conversation state. */
interface ChannelState {
  transcript: string[];
  /** Newest Discord message id already seen in this channel. */
  lastSeenId?: string;
  /** Most recent message in the conversation; target for reactions. */
  lastMessageId?: string;
  lastSpeakerId?: string;
  threadLength?: number;
  lastActiveAt?: number;
}

/** A channel file matched to a real Discord channel. */
interface LiveChannel {
  key: string;
  name: string;
  id: string;
  topic?: string;
}

export interface ChatState {
  version?: number;
  energy: number;
  ownerName?: string;
  ownerAka?: string;
  guildId?: string;
  botUserIds?: Record<string, string>;
  agendas?: { day: string; byCharacter: Record<string, string> };
  /** Discord channel id -> its conversation. */
  channels?: Record<string, ChannelState>;
  live?: { checkedAt: number; list: LiveChannel[] };
  lastOwnerAt?: number;
  /** The owner message (in the burst's channel) the first unaddressed speaker replies to. */
  lastOwnerMsgId?: string;
  pendingFocus?: { channelId: string; note: string };
  burst?: Burst;
  /** Characters addressed by the owner (or each other) and still owed an answer, in order. */
  queue?: string[];
  /** Character id -> the owner message they should natively reply to. */
  replyFor?: Record<string, string>;
  lastNovelAiCallAt?: number;
  novelAi?: { day: string; calls: number };
  lastCheckAt?: number;
}

const DEFAULT_STATE: ChatState = { version: 2, energy: 80 };

export interface DiscordMessage {
  id: string;
  content: string;
  webhook_id?: string;
  mentions?: Array<{ id: string }>;
  referenced_message?: { author?: { id: string } } | null;
  author: { id: string; bot?: boolean };
}

/** Default message source: REST polling `after` the watermark with the reader bot. */
export function restMessageSource(readerToken: string): MessageSource {
  return {
    async fetchNew(channelId, after, label) {
      const query = after ? `&after=${after}` : "";
      const res = await fetch(`${API}/channels/${channelId}/messages?limit=${MESSAGE_FETCH_LIMIT}${query}`, {
        headers: { Authorization: `Bot ${readerToken}` }
      });
      if (!res.ok) {
        console.error(`Discord fetch messages failed in #${label} (${res.status}): ${await res.text()}`);
        return undefined;
      }
      return (await res.json()) as DiscordMessage[];
    }
  };
}

// ---- Helpers ----------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const between = ([min, max]: [number, number]) => min + Math.floor(Math.random() * (max - min + 1));
const API = "https://discord.com/api/v10";

function envString(env: ChatEnv, key: string): string | undefined {
  const value = (env as unknown as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : undefined;
}

function pushLine(ch: ChannelState, line: string): void {
  ch.transcript.push(line);
  while (ch.transcript.length > TRANSCRIPT_CAP) ch.transcript.shift();
}

/** "Purpose: Memes and bad takes. Anything..." -> "Memes and bad takes" (first sentence, label dropped). */
function firstSentenceOf(text: string): string {
  const body = text.replace(/^[A-Z][a-z]+:\s*/, "");
  const end = body.search(/[.!?](\s|$)/);
  return (end === -1 ? body : body.slice(0, end)).trim();
}

// ---- The Director -----------------------------------------------------------------------

export class Director {
  private readonly env: ChatEnv;
  private readonly pack: ContentPack;
  private readonly store: Store;
  private readonly alarms: Alarms;
  private readonly completeFn: CompleteFn;
  private readonly source: MessageSource;
  /** Set by interrupt() (a pause is waiting): the current step posts nothing more. */
  private interrupted = false;
  /** Set by nudge() while a step runs: schedule the next step immediately. */
  private nudged = false;

  constructor(deps: DirectorDeps) {
    this.env = deps.env;
    this.pack = deps.pack;
    this.store = deps.store;
    this.alarms = deps.alarms;
    this.completeFn = deps.complete ?? complete;
    this.source = deps.source ?? restMessageSource(deps.env.READER_BOT_TOKEN);
  }

  /** Watchdog: restart the alarm loop if it ever stopped (unless paused on purpose). */
  async ensureAlarm(): Promise<string> {
    if (await this.store.get<boolean>("paused")) return "paused";
    const alarm = await this.alarms.get();
    if (alarm === null) {
      await this.alarms.set(Date.now() + 1_000);
      return "alarm was missing; restarted";
    }
    return `next alarm in ${Math.round((alarm - Date.now()) / 1000)}s`;
  }

  async isPaused(): Promise<boolean> {
    return Boolean(await this.store.get<boolean>("paused"));
  }

  /** Kill switch. Stops all checking and posting until resume; the watchdog won't restart it. */
  async pause(): Promise<string> {
    await this.store.put("paused", true);
    await this.alarms.clear();
    console.log("Director paused");
    return "paused: no checks, no posts, no NovelAI calls until resume";
  }

  /**
   * Undo pause and wake up now. Re-reads the channel list first: if a channel name is
   * ambiguous, stays paused and throws AmbiguousChannelError.
   */
  async resume(): Promise<string> {
    await this.verifyChannels();
    await this.store.delete("paused");
    await this.alarms.set(Date.now());
    console.log("Director resumed");
    return "resumed: next step runs now";
  }

  /**
   * The Director pauses itself because of an error: persist the pause (it survives restarts,
   * like a manual pause), stop the alarm loop, and tell the owner in the control channel.
   * Every self-pause goes through here.
   */
  private async selfPause(reason: string): Promise<void> {
    console.error(`Director paused itself: ${reason}`);
    await this.store.put("paused", true);
    await this.alarms.clear();
    await this.notifyControl(`⚠️ The group chat paused itself: ${reason} Fix it, then \`!chat resume\`.`);
  }

  /**
   * One-line notice in the control channel as the reader bot (mention-safe). Best effort: a
   * failure is logged, never thrown. Posts even in DRY_RUN (it is an operator message, not
   * cast output).
   */
  async notifyControl(text: string): Promise<void> {
    const { CONTROL_CHANNEL_ID: channel, READER_BOT_TOKEN: token, OWNER_DISCORD_ID: owner } = this.env;
    if (!channel || !token) return;
    const line = text.replace(/\s*\n\s*/g, " ").slice(0, 1900);
    await postViaBot(token, channel, line, owner).catch((err) => console.error(`Control channel notice failed: ${err}`));
  }

  /** Ask the running step to stop posting (a pause is about to be applied). */
  interrupt(): void {
    this.interrupted = true;
  }

  /** The owner posted (Gateway): run the next step now instead of after the current gap. */
  async nudge(): Promise<void> {
    if (await this.isPaused()) return;
    const alarm = await this.alarms.get();
    if (alarm === null) this.nudged = true; // a step is running; reschedule immediately after it
    else if (alarm > Date.now()) await this.alarms.set(Date.now());
  }

  /**
   * Re-reads the channel list from Discord now (ignoring the hourly cache) and saves it.
   * Throws AmbiguousChannelError on duplicate names; other failures only log.
   */
  async verifyChannels(): Promise<string[]> {
    const state = await this.load();
    state.live = undefined;
    const live = await this.resolveChannels(state);
    await this.store.put("state", state);
    return live.map((l) => `#${l.name}`);
  }

  /**
   * Sets every channel's watermark to its newest message, so a resumed Director does not
   * answer messages posted while it was paused (docs/decisions/0003).
   */
  async rebaseline(): Promise<string> {
    const state = await this.load();
    state.live = undefined;
    const live = await this.resolveChannels(state);
    const done: string[] = [];
    for (const l of live) {
      const latest = await this.latestMessageId(l.id);
      if (latest === undefined) {
        console.warn(`Rebaseline: could not read the newest message in #${l.name}; watermark unchanged`);
        continue;
      }
      (state.channels![l.id] ??= { transcript: [] }).lastSeenId = latest;
      done.push(`#${l.name}`);
    }
    await this.store.put("state", state);
    console.log(`Rebaselined watermarks: ${done.join(", ") || "none"}`);
    return `rebaselined: ${done.join(", ") || "no channels"}; older messages will not be answered`;
  }

  /**
   * POST /reset: clear every channel's conversation, the burst, queue, topic counters and
   * agendas, while keeping each channel's Discord watermark, cached names and bot IDs, and
   * the NovelAI counter. Old Discord messages are not re-read.
   */
  async reset(): Promise<string> {
    const state = await this.load();
    for (const ch of Object.values(state.channels ?? {})) {
      ch.transcript = [];
      ch.lastSpeakerId = "";
      ch.threadLength = 0;
    }
    state.burst = undefined;
    state.queue = [];
    state.replyFor = {};
    state.pendingFocus = undefined;
    state.agendas = undefined;
    await this.store.put("state", state);
    console.log("Director state reset (conversations cleared; watermarks kept)");
    return "reset: all channel conversations cleared; Discord watermarks, names and counters kept";
  }

  /** POST /trigger[?channel=name]: start a burst on the next step (now). Refused while paused. */
  async poke(channel?: string): Promise<string> {
    if (await this.store.get<boolean>("paused")) return "paused: resume first";
    const wanted = channel?.replace(/^#/, "").trim().toLowerCase() ?? "";
    if (wanted && !this.pack.channels.some((c) => c.name.toLowerCase() === wanted)) {
      return `no channel file for #${wanted}; configured: ${this.pack.channels.map((c) => `#${c.name}`).join(", ") || "none"}`;
    }
    await this.store.put("poke", wanted);
    const alarm = await this.alarms.get();
    if (alarm === null || alarm > Date.now()) await this.alarms.set(Date.now());
    return `poked: a burst starts on the next step${wanted ? ` in #${wanted}` : ""}. Watch it in the logs.`;
  }

  /** GET /status: a small, secret-free snapshot for debugging. */
  async status(): Promise<Record<string, unknown>> {
    const state = await this.load();
    const alarm = await this.alarms.get();
    const clock = this.clock();
    const live = state.live?.list ?? [];
    const burstChannel = live.find((l) => l.id === state.burst?.channelId);
    return {
      paused: Boolean(await this.store.get<boolean>("paused")),
      mode: this.mode(state, Date.now(), clock),
      nextAlarmInSec: alarm === null ? null : Math.round((alarm - Date.now()) / 1000),
      energy: Math.round(state.energy),
      burst: state.burst ? { ...state.burst, channel: burstChannel ? `#${burstChannel.name}` : state.burst.channelId } : null,
      queue: state.queue ?? [],
      novelAiCallsToday: state.novelAi?.day === clock.isoDate ? state.novelAi.calls : 0,
      dailyCap: DAILY_NOVELAI_CAP,
      ownerName: state.ownerName ?? null,
      agendasFor: state.agendas?.day ?? null,
      channels: live.map((l) => {
        const ch = state.channels?.[l.id];
        return {
          channel: `#${l.name}`,
          lines: ch?.transcript.length ?? 0,
          threadLength: ch?.threadLength ?? 0,
          lastLine: ch?.transcript[ch.transcript.length - 1] ?? null
        };
      }),
      missingChannels: this.pack.channels.filter((c) => !live.some((l) => l.key === c.key)).map((c) => `#${c.name}`)
    };
  }

  async alarm(): Promise<void> {
    // A pause that raced with an already-scheduled alarm: do nothing, schedule nothing.
    if (await this.store.get<boolean>("paused")) return;
    this.interrupted = false;
    this.nudged = false;
    const state = await this.load();
    let next = IDLE_GAP[1];
    try {
      next = await this.step(state);
    } catch (err) {
      if (err instanceof AmbiguousChannelError) {
        // Configuration error: never guess which channel is meant. Stop until fixed + resumed.
        await this.selfPause(err.message);
      } else {
        console.error(`Director step failed: ${err instanceof Error ? err.stack : err}`);
      }
      // Don't hot-loop a failing burst; drop it and try again on a normal idle schedule.
      state.burst = undefined;
      state.queue = [];
    } finally {
      await this.store.put("state", state);
      // A poke (or an owner message) that arrived while this step ran should not wait for
      // the computed delay.
      const pokedDuringStep = (await this.store.get<string>("poke")) !== undefined || this.nudged;
      // Always reschedule, even after an error, so the loop cannot silently die
      // (unless someone paused it while this step was running).
      if (!(await this.store.get<boolean>("paused"))) {
        await this.alarms.set(Date.now() + (pokedDuringStep ? 0 : next));
      }
    }
  }

  // ---- One step ------------------------------------------------------------------------

  private async step(state: ChatState): Promise<number> {
    const env = this.env;
    const now = Date.now();
    const clock = this.clock();
    const cast = this.pack.cast.filter((c) => envString(env, c.botTokenEnvKey));

    const poke = await this.store.get<string>("poke");
    if (poke !== undefined) await this.store.delete("poke");

    if (state.novelAi?.day !== clock.isoDate) state.novelAi = { day: clock.isoDate, calls: 0 };
    const sinceCheck = Math.min(now - (state.lastCheckAt ?? now - IDLE_GAP[0]), BASELINE_MS);
    state.lastCheckAt = now;

    const live = await this.resolveChannels(state);
    if (live.length === 0) {
      console.warn("No channels resolved; nothing to watch. Check channels/*.md names against Discord.");
      return between(IDLE_GAP);
    }

    // 1. Read new messages in every channel; ingest the owner's.
    const ownerChannelId = await this.ingest(state, live, cast);

    // 2. Start, switch, or extend a burst.
    if (ownerChannelId) {
      if (state.burst && state.burst.channelId !== ownerChannelId) {
        console.log("The owner posted in another channel; moving the conversation there");
        this.endBurst(state);
      }
      if (state.burst) {
        state.burst.focusNote = state.pendingFocus?.note;
        state.pendingFocus = undefined;
      } else {
        await this.startBurst(state, clock, cast, live, ownerChannelId, "the owner posted");
      }
    } else if (!state.burst && poke !== undefined) {
      const target = live.find((l) => l.name.toLowerCase() === poke) ?? this.pickChannel(live);
      await this.startBurst(state, clock, cast, live, target.id, "poked");
    } else if (!state.burst && !this.isEngaged(state, now)) {
      const scale = sinceCheck / BASELINE_MS;
      const chance = (state.energy / 100) * this.timeMultiplier(clock) * scale * IDLE_RATE_SCALE;
      if (Math.random() < chance) await this.startBurst(state, clock, cast, live, this.pickChannel(live).id, "woke up");
      else state.energy = Math.min(100, state.energy + 15 * scale * RECHARGE_SCALE);
    }

    // 3. One turn.
    if (state.burst) {
      const calls = state.novelAi?.calls ?? 0;
      if (calls >= DAILY_NOVELAI_CAP) {
        console.warn(`Daily NovelAI cap reached (${calls}/${DAILY_NOVELAI_CAP}); ending burst until tomorrow.`);
        this.endBurst(state);
      } else {
        await this.takeTurn(state, clock, cast, live);
        const burst = state.burst as Burst | undefined;
        if (burst) {
          const engaged = this.isEngaged(state, Date.now());
          const cap = engaged ? MAX_BURST_TURNS_ENGAGED : MAX_BURST_TURNS;
          const owed = (state.queue?.length ?? 0) > 0;
          const chance = continueChance({ turns: burst.turns, lastText: burst.lastText ?? "", engaged, lateNight: this.asleep(clock) });
          // Someone who was addressed always gets their turn (up to the cap); otherwise roll.
          if (burst.done || burst.turns >= cap || (!owed && Math.random() >= chance)) this.endBurst(state);
        }
      }
    }

    return this.nextDelay(state, Date.now(), clock);
  }

  // ---- Channels ------------------------------------------------------------------------

  /**
   * Matches channels/*.md to real Discord channels by name (refreshed hourly). Without any
   * channel files, falls back to the channel named "general". New channels get their watermark
   * set to their latest message, so old history is never ingested. The control channel
   * (CONTROL_CHANNEL_ID) is never a conversation channel, whatever its name. Two channels with
   * a referenced name throw AmbiguousChannelError instead of picking one.
   */
  private async resolveChannels(state: ChatState): Promise<LiveChannel[]> {
    const env = this.env;
    if (state.live && Date.now() - state.live.checkedAt < CHANNEL_REFRESH_MS) return state.live.list;
    const headers = { Authorization: `Bot ${env.READER_BOT_TOKEN}` };
    try {
      const guildId = await this.ensureGuildId(state);
      const res = await fetch(`${API}/guilds/${guildId}/channels`, { headers });
      if (!res.ok) throw new Error(`channel list ${res.status}`);
      const all = (await res.json()) as Array<{ id: string; name: string; type: number; topic?: string | null }>;
      const text = all.filter((c) => c.type === 0 && c.id !== env.CONTROL_CHANNEL_ID);
      const named = (name: string) => {
        const matches = text.filter((c) => c.name.toLowerCase() === name.toLowerCase());
        if (matches.length > 1) throw new AmbiguousChannelError(name, matches.length);
        return matches[0];
      };
      let list: LiveChannel[];
      if (this.pack.channels.length === 0) {
        const general = named("general");
        list = general ? [{ key: "general", name: general.name, id: general.id, topic: general.topic ?? undefined }] : [];
      } else {
        list = [];
        for (const cfg of this.pack.channels) {
          const match = named(cfg.name);
          if (!match) {
            console.warn(`Channel #${cfg.name} (channels/${cfg.key}.md) not found in Discord; skipping it`);
            continue;
          }
          list.push({ key: cfg.key, name: match.name, id: match.id, topic: match.topic ?? undefined });
        }
      }
      state.channels ??= {};
      for (const l of list) {
        const ch = (state.channels[l.id] ??= { transcript: [] });
        if (!ch.lastSeenId) ch.lastSeenId = await this.latestMessageId(l.id);
      }
      state.live = { checkedAt: Date.now(), list };
      console.log(`Channels: ${list.map((l) => `#${l.name}`).join(", ") || "none"}`);
      return list;
    } catch (err) {
      if (err instanceof AmbiguousChannelError) throw err;
      console.warn(`Channel refresh failed: ${err}`);
      return state.live?.list ?? [];
    }
  }

  private async latestMessageId(channelId: string): Promise<string | undefined> {
    const res = await fetch(`${API}/channels/${channelId}/messages?limit=1`, {
      headers: { Authorization: `Bot ${this.env.READER_BOT_TOKEN}` }
    });
    if (!res.ok) return undefined;
    return ((await res.json()) as Array<{ id: string }>)[0]?.id;
  }

  /** Weighted pick for an unprompted conversation (channel files' `weight:`). */
  private pickChannel(live: LiveChannel[]): LiveChannel {
    const weighted = live.map((l) => ({ l, w: this.configFor(l)?.weight ?? 1 }));
    const total = weighted.reduce((sum, x) => sum + x.w, 0);
    if (total <= 0) return live[0];
    let roll = Math.random() * total;
    for (const x of weighted) {
      roll -= x.w;
      if (roll < 0) return x.l;
    }
    return live[live.length - 1];
  }

  private channelContext(current: LiveChannel): ChannelContext {
    return {
      name: current.name,
      brief: this.configFor(current)?.brief,
      topic: current.topic,
      vibe: this.configFor(current)?.brief ? firstSentenceOf(this.configFor(current)!.brief) : undefined
    };
  }

  // ---- Ingestion -----------------------------------------------------------------------

  /**
   * Reads new messages in every channel and ingests the owner's into that channel's
   * transcript. Returns the channel of their newest message, or undefined if they said nothing.
   * Addressing, focus and the reply queue are computed for that channel.
   */
  private async ingest(state: ChatState, live: LiveChannel[], cast: Persona[]): Promise<string | undefined> {
    const env = this.env;
    if (!env.READER_BOT_TOKEN) return undefined;
    state.channels ??= {};

    const byChannel: Array<{ live: LiveChannel; msgs: DiscordMessage[] }> = [];
    for (const l of live) {
      const ch = (state.channels[l.id] ??= { transcript: [] });
      const fetched = await this.source.fetchNew(l.id, ch.lastSeenId, l.name);
      if (fetched === undefined) continue;
      const fresh = [...fetched].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      // Advance past every fetched message so cast posts can never pin the watermark.
      if (fresh.length > 0) ch.lastSeenId = fresh[fresh.length - 1].id;
      // Owner-only ingestion; fails closed if OWNER_DISCORD_ID is unset.
      const mine = fresh
        .filter(
          (m) =>
            Boolean(env.OWNER_DISCORD_ID) &&
            m.author.id === env.OWNER_DISCORD_ID &&
            !m.webhook_id &&
            !m.author.bot &&
            m.content.trim().length > 0
        )
        .slice(-TRANSCRIPT_CAP);
      if (mine.length > 0) byChannel.push({ live: l, msgs: mine });
    }
    if (byChannel.length === 0) return undefined;

    const ownerName = await this.resolveOwnerName(state);
    const botUserIds = await this.ensureBotUserIds(state);
    const channelNames = Object.fromEntries(live.map((l) => [l.id, l.name]));
    const humanize = (m: DiscordMessage) =>
      humanizeMentions(m.content, this.pack.cast, botUserIds, env.OWNER_DISCORD_ID, ownerName, channelNames).replace(/\s*\n\s*/g, " ").trim();

    // Everything they said goes into its channel's transcript.
    for (const { live: l, msgs } of byChannel) {
      const ch = state.channels[l.id];
      for (const m of msgs) pushLine(ch, `${ownerName}: ${humanize(m)}`);
      ch.lastSpeakerId = "human";
      ch.lastMessageId = msgs[msgs.length - 1].id;
      ch.threadLength = 0; // they set the topic now
    }

    // The conversation follows their newest message.
    const newest = byChannel.reduce((a, b) =>
      BigInt(a.msgs[a.msgs.length - 1].id) > BigInt(b.msgs[b.msgs.length - 1].id) ? a : b
    );
    const target = newest.live;
    const ch = state.channels[target.id];
    const last = newest.msgs[newest.msgs.length - 1];
    const lastText = humanize(last);

    if (state.burst && state.burst.channelId !== target.id) {
      state.queue = [];
      state.replyFor = {};
    }
    state.queue ??= [];
    state.replyFor ??= {};
    const queuedBefore = state.queue.length;
    let source = "";
    for (const msg of newest.msgs) {
      const addressed = detectAddressed(
        { content: msg.content, mentionIds: (msg.mentions ?? []).map((m) => m.id), replyToAuthorId: msg.referenced_message?.author?.id },
        cast,
        botUserIds
      );
      for (const id of addressed) {
        if (!state.queue.includes(id)) state.queue.push(id);
        state.replyFor[id] = msg.id;
      }
      if (addressed.length > 0) source = "by name, @-mention, or reply";
    }
    // Nobody named, mentioned or replied to: try lore keywords, then (if still ambiguous and
    // not obviously for the whole chat) ask NovelAI. "Everyone" leaves the queue empty.
    if (state.queue.length === queuedBefore) {
      const byLore = detectByKeywords(lastText, cast);
      if (byLore.length > 0) {
        source = "lore keyword";
        for (const id of byLore) if (!state.queue.includes(id)) state.queue.push(id);
        state.replyFor[byLore[0]] = last.id;
      } else if (isGroupAddress(lastText)) {
        source = "the whole chat";
      } else if (GUESS_ADDRESSEE && (state.novelAi?.calls ?? 0) < DAILY_NOVELAI_CAP) {
        try {
          const out = await this.generate(state, buildAddresseePrompt(ch.transcript, ownerName, cast, this.pack.owner.pronouns), ADDRESSEE_STOPS, 6);
          const guess = parseAddressee(out.text, cast);
          source = `guessed (${JSON.stringify(out.text.trim().slice(0, 20))})`;
          if (guess) {
            state.queue.push(guess);
            state.replyFor[guess] = last.id;
          }
        } catch (err) {
          console.warn(`Addressee guess failed: ${err}`);
        }
      }
    }

    state.lastOwnerMsgId = last.id;
    state.lastOwnerAt = Date.now();
    state.energy = Math.min(100, state.energy + 40);
    const quoted = lastText.length > 200 ? `${lastText.slice(0, 200)}...` : lastText;
    state.pendingFocus = {
      channelId: target.id,
      note: `${ownerName} just said: "${quoted.replace(/"/g, "'")}". Respond to that, not to the earlier topic.`
    };
    const total = byChannel.reduce((sum, x) => sum + x.msgs.length, 0);
    console.log(
      `Ingested ${total} message(s) from ${ownerName} (${byChannel.map((x) => `#${x.live.name}`).join(", ")}); ` +
        `answering in #${target.name}; addressed: ${state.queue.join(", ") || "everyone"}${source ? ` (${source})` : ""}`
    );
    return target.id;
  }

  // ---- Bursts --------------------------------------------------------------------------

  private async startBurst(
    state: ChatState,
    clock: ClockInfo,
    cast: Persona[],
    live: LiveChannel[],
    channelId: string,
    reason: string
  ): Promise<void> {
    for (const c of this.pack.cast) {
      if (!cast.includes(c)) console.warn(`${c.name} skipped: bot token ${c.botTokenEnvKey} is not set in the environment`);
    }
    const ownerName = await this.resolveOwnerName(state);
    await this.ensureAgendas(state, clock, ownerName, cast);
    const ch = (state.channels![channelId] ??= { transcript: [] });
    const channel = live.find((l) => l.id === channelId);

    const focus = state.pendingFocus?.channelId === channelId ? state.pendingFocus.note : undefined;
    let sceneNote: string | undefined;
    const changeSubject =
      "The current topic has run its course. The next message changes the subject to something new from the " +
      "speaker's own life (what they are doing today, a plan, a complaint, a random thought) and does not bring up the old topic.";
    if (!focus) {
      const purpose = channel ? this.configFor(channel)?.brief : undefined;
      const fits = purpose ? `that fits this channel (${firstSentenceOf(purpose)})` : "that fits this channel";
      if (ch.transcript.length === 0) {
        sceneNote = `The channel has been quiet. Someone starts a new conversation ${fits}.`;
      } else if ((ch.lastActiveAt ?? 0) > 0 && Date.now() - (ch.lastActiveAt ?? 0) > SCENE_GAP_MS) {
        sceneNote = `A while has passed since the last message here. ${changeSubject} Keep it ${fits}.`;
      } else if (
        (ch.threadLength ?? 0) >= between(THREAD_LIMIT) ||
        dominantWord(visibleTranscript(ch.transcript), [...this.pack.cast.map((c) => c.name), ownerName]) !== undefined
      ) {
        sceneNote = changeSubject;
      }
    }
    if (sceneNote) {
      ch.threadLength = 0;
      // A scene break (NovelAI's convention) tells the model the old thread is over.
      if (ch.transcript.length > 0 && ch.transcript[ch.transcript.length - 1] !== SCENE_BREAK) pushLine(ch, SCENE_BREAK);
    }

    state.burst = { channelId, turns: 0, consecutiveDoubles: 0, sceneNote, focusNote: focus };
    state.pendingFocus = undefined;
    state.energy = Math.max(15, state.energy - 35);
    console.log(
      `Burst start in #${channel?.name ?? channelId} (${reason})${sceneNote ? ", subject change" : ""}; energy now ${Math.round(state.energy)}`
    );
  }

  private endBurst(state: ChatState): void {
    const ch = state.burst ? state.channels?.[state.burst.channelId] : undefined;
    if (ch) ch.lastActiveAt = Date.now();
    console.log(`Burst end after ${state.burst?.turns ?? 0} turn(s)`);
    state.burst = undefined;
    state.queue = [];
    state.replyFor = {};
    state.lastOwnerMsgId = undefined;
  }

  /** One character turn: typing, generation (with retries), reaction, post. */
  private async takeTurn(state: ChatState, clock: ClockInfo, cast: Persona[], live: LiveChannel[]): Promise<void> {
    const env = this.env;
    const burst = state.burst as Burst;
    const channel = live.find((l) => l.id === burst.channelId);
    if (!channel) {
      console.warn("Burst channel is no longer configured; ending burst");
      burst.done = true;
      return;
    }
    const ch = (state.channels![channel.id] ??= { transcript: [] });
    const ownerName = this.pack.owner.fixedName ? this.pack.owner.name : (state.ownerName ?? this.pack.owner.name);
    const online = new Set(cast.filter((c) => isOnline(c, clock)).map((c) => c.id));

    const pick = pickTurn(cast, {
      queue: (state.queue ??= []),
      lastSpeakerId: ch.lastSpeakerId ?? "",
      consecutiveDoubles: burst.consecutiveDoubles,
      online
    });
    if (!pick) {
      console.log("Nobody available to talk; ending burst");
      burst.done = true;
      return;
    }
    const { speaker, reason } = pick;
    burst.turns++;
    burst.lastText = "";
    burst.consecutiveDoubles = reason === "double-text" ? burst.consecutiveDoubles + 1 : 0;

    const botToken = envString(env, speaker.botTokenEnvKey);
    const dryRun = env.DRY_RUN === "true";
    if (botToken && !dryRun && !this.interrupted) {
      // Typing indicator while NovelAI generates. Cosmetic, so failures are only logged.
      await sendTyping(botToken, channel.id).catch((err) => console.warn(`Typing failed: ${err}`));
    }

    const notes = [
      burst.turns === 1 ? burst.sceneNote : burst.sceneNote ? "Stay on the new subject; do not go back to the earlier topic." : undefined,
      burst.focusNote,
      online.has(speaker.id) ? undefined : offHoursNote(speaker)
    ];
    const prompt = buildPrompt({
      speaker,
      cast,
      owner: this.pack.owner,
      ownerName,
      ownerAka: state.ownerAka,
      transcript: ch.transcript,
      clock,
      sceneNote: notes.filter(Boolean).join(" ") || undefined,
      allowReactions: true,
      serverName: this.pack.settings.serverName,
      agenda: state.agendas?.byCharacter[speaker.id],
      away: cast.filter((c) => !online.has(c.id) && c.id !== speaker.id).map((c) => c.name),
      channel: this.channelContext(channel)
    });
    const stops = stopSequences(this.pack.cast, this.pack.owner, ownerName, ch.transcript);

    // Generate, regenerating once for a duplicate, and once more if an addressed character
    // came back empty: if the owner talks to someone, they should answer.
    let completion = await this.generate(state, prompt, stops, pickMaxTokens(Math.random, speaker.verbosity));
    let reply = cleanReply(completion.text, speaker.name, ch.transcript, completion.truncated);
    for (let retry = 0; retry < 2 && (reply?.duplicate || (!reply && reason === "addressed")); retry++) {
      if ((state.novelAi?.calls ?? 0) >= DAILY_NOVELAI_CAP) break;
      completion = await this.generate(state, prompt, stops, pickMaxTokens(Math.random, speaker.verbosity));
      reply = cleanReply(completion.text, speaker.name, ch.transcript, completion.truncated);
    }
    if (!reply) {
      this.logSkip(speaker, reason, "empty or filtered", completion);
      return;
    }
    if (this.interrupted) {
      // A pause arrived while NovelAI was generating: post nothing, end the burst.
      this.logSkip(speaker, reason, "pause requested, not posting", completion);
      burst.done = true;
      return;
    }
    const text = reply.duplicate ? "" : reply.text;
    if (reply.duplicate) this.logSkip(speaker, reason, "duplicate text dropped", completion);

    // React to the previous message first, then (optionally) write.
    if (reply.reaction && botToken && ch.lastMessageId && !dryRun) {
      await addReaction(botToken, channel.id, ch.lastMessageId, reply.reaction).catch((err) => console.warn(`Reaction failed: ${err}`));
    }

    if (text) {
      const ownerMention = env.OWNER_DISCORD_ID ? `<@${env.OWNER_DISCORD_ID}>` : addressName(ownerName);
      const content = text.replaceAll(OWNER_MENTION, ownerMention);
      // Addressed characters reply to the message that addressed them; otherwise the first
      // speaker after an unaddressed owner message replies to it.
      const replyFor = (state.replyFor ??= {});
      const replyTo =
        replyFor[speaker.id] ?? (burst.turns === 1 && Object.keys(replyFor).length === 0 ? state.lastOwnerMsgId : undefined);
      delete replyFor[speaker.id];
      // Long messages go out as consecutive Discord messages (2000-char limit); only the
      // first part is a native reply.
      let messageId: string | undefined;
      const parts = splitMessage(content);
      for (const [i, part] of parts.entries()) {
        if (dryRun) break;
        if (i > 0) {
          if (botToken) await sendTyping(botToken, channel.id).catch(() => undefined);
          await sleep(1_200);
        }
        messageId = botToken
          ? await postViaBot(botToken, channel.id, part, env.OWNER_DISCORD_ID, i === 0 ? replyTo : undefined)
          : undefined;
      }

      // The transcript keeps the <@OWNER> placeholder, so no IDs end up in prompts.
      pushLine(ch, `${speaker.name}: ${text}`);
      if (messageId) ch.lastMessageId = messageId;
      ch.threadLength = (ch.threadLength ?? 0) + 1;
      burst.lastText = text;

      // The cast addresses each other too: "mari, is this yours?" queues Marisol to answer.
      for (const id of detectAddressed({ content: text, mentionIds: [] }, cast, {})) {
        if (id !== speaker.id && online.has(id) && !state.queue.includes(id)) state.queue.push(id);
      }
    }

    if (text || reply.reaction) ch.lastSpeakerId = speaker.id;
    console.log(
      `${dryRun ? "[dry run] " : ""}#${channel.name} ${speaker.name}(${reason})${reply.reaction ? ` ${reply.reaction}` : ""}` +
        `${text.length > 200 ? ` [${text.length} chars]` : ""}: ` +
        `${(dryRun ? text : text.slice(0, 80)) || "(reaction only)"}`
    );
  }

  private logSkip(speaker: Persona, reason: TurnReason, why: string, completion: Completion): void {
    console.log(`${speaker.name}(${reason}) skipped: ${why}; raw ${JSON.stringify(completion.text.slice(0, 80))}`);
  }

  /** Every NovelAI call goes through here: sequential, >= 1500 ms apart, counted against the cap. */
  private async generate(state: ChatState, prompt: string, stop: string[], maxTokens: number): Promise<Completion> {
    const wait = (state.lastNovelAiCallAt ?? 0) + NOVELAI_MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    state.novelAi = { day: state.novelAi?.day ?? this.clock().isoDate, calls: (state.novelAi?.calls ?? 0) + 1 };
    try {
      return await this.completeFn(this.env.NAI_TOKEN, prompt, stop, maxTokens);
    } finally {
      state.lastNovelAiCallAt = Date.now();
    }
  }

  // ---- Scheduling ------------------------------------------------------------------------

  /** Now, in the pack's time zone. */
  private clock(): ClockInfo {
    return localClock(this.pack.settings.timeZone);
  }

  private asleep(clock: ClockInfo): boolean {
    return inHours(clock.hour, this.pack.settings.sleepHours);
  }

  /** How likely an unprompted conversation is: low while asleep, highest in the evening. */
  private timeMultiplier(clock: ClockInfo): number {
    if (this.asleep(clock)) return 0.35;
    return clock.hour >= 18 || clock.hour < 1 ? 1.25 : 1;
  }

  private isEngaged(state: ChatState, now: number): boolean {
    return state.lastOwnerAt !== undefined && now - state.lastOwnerAt < ENGAGED_MS;
  }

  private mode(state: ChatState, now: number, clock: ClockInfo): "chatting" | "engaged" | "asleep" | "idle" {
    if (state.burst) return "chatting";
    if (this.isEngaged(state, now)) return "engaged";
    return this.asleep(clock) ? "asleep" : "idle";
  }

  private nextDelay(state: ChatState, now: number, clock: ClockInfo): number {
    switch (this.mode(state, now, clock)) {
      case "chatting":
        return between(TURN_GAP);
      case "engaged":
        return between(ENGAGED_GAP);
      case "asleep":
        return between(ASLEEP_GAP);
      default:
        return between(IDLE_GAP);
    }
  }

  // ---- State and lookups ---------------------------------------------------------------

  /** Loads state from the store, or starts fresh on the first run. */
  private async load(): Promise<ChatState> {
    let state = await this.store.get<ChatState>("state");
    if (!state) {
      console.log("Director: fresh state");
      state = structuredClone(DEFAULT_STATE);
    }
    state.channels ??= {};
    return state;
  }

  /** The channel file behind a live Discord channel. */
  private configFor(live: LiveChannel): ChannelConfig | undefined {
    return this.pack.channels.find((c) => c.key === live.key);
  }

  /** The server everything is found in. */
  private async ensureGuildId(state: ChatState): Promise<string> {
    if (!this.env.GUILD_ID) throw new Error("GUILD_ID is not set");
    return (state.guildId = this.env.GUILD_ID);
  }

  /** Server nickname (chat-log label) and Discord display name ("also goes by"). */
  private async resolveOwnerName(state: ChatState): Promise<string> {
    const env = this.env;
    const fallback = this.pack.owner.fixedName ? this.pack.owner.name : (state.ownerName ?? this.pack.owner.name);
    if (!env.READER_BOT_TOKEN || !env.GUILD_ID || !env.OWNER_DISCORD_ID) return fallback;
    try {
      const guildId = await this.ensureGuildId(state);
      const res = await fetch(`${API}/guilds/${guildId}/members/${env.OWNER_DISCORD_ID}`, {
        headers: { Authorization: `Bot ${env.READER_BOT_TOKEN}` }
      });
      if (!res.ok) throw new Error(`member lookup ${res.status}`);
      const member = (await res.json()) as { nick?: string | null; user?: { global_name?: string | null; username?: string } };
      // A literal `name:` in user.md wins; their Discord names become "also goes by".
      const discordName = sanitizeSpeakerName(member.nick || member.user?.global_name || member.user?.username, this.pack.cast, fallback);
      const name = this.pack.owner.fixedName ? this.pack.owner.name : discordName;
      const aka = this.pack.owner.fixedName
        ? addressName(discordName)
        : sanitizeSpeakerName(member.user?.global_name || member.user?.username, this.pack.cast, "");
      const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      state.ownerName = name;
      state.ownerAka = aka && !same(aka, name) && !same(aka, addressName(name)) ? aka : undefined;
      return name;
    } catch (err) {
      console.warn(`Owner name lookup failed, using "${fallback}": ${err}`);
      return fallback;
    }
  }

  /** Each character bot's own user ID (for @-mention and reply detection), cached. */
  private async ensureBotUserIds(state: ChatState): Promise<Record<string, string>> {
    const ids = (state.botUserIds ??= {});
    // Forget characters that no longer exist (e.g. a bot account reused for a new character).
    for (const id of Object.keys(ids)) if (!this.pack.cast.some((c) => c.id === id)) delete ids[id];
    for (const c of this.pack.cast) {
      if (ids[c.id]) continue;
      const token = envString(this.env, c.botTokenEnvKey);
      if (!token) continue;
      try {
        const id = await getBotUserId(token);
        if (id) ids[c.id] = id;
      } catch (err) {
        console.warn(`Bot identity lookup failed for ${c.name}: ${err}`);
      }
    }
    return ids;
  }

  /** Daily "what's going on today" lines, generated on the first burst of each day (pack time zone). */
  private async ensureAgendas(state: ChatState, clock: ClockInfo, ownerName: string, cast: Persona[]): Promise<void> {
    if (state.agendas?.day === clock.isoDate) return;
    const byCharacter: Record<string, string> = {};
    for (const c of cast.filter(canGenerateAgenda)) {
      if ((state.novelAi?.calls ?? 0) >= DAILY_NOVELAI_CAP) break;
      try {
        const out = await this.generate(state, buildAgendaPrompt(c, clock, ownerName), AGENDA_STOPS, AGENDA_MAX_TOKENS);
        const agenda = cleanAgenda(out.text);
        if (agenda) byCharacter[c.id] = agenda;
      } catch (err) {
        console.warn(`Agenda generation failed for ${c.name}: ${err}`);
      }
    }
    state.agendas = { day: clock.isoDate, byCharacter };
    console.log(`Agendas for ${clock.isoDate}: ${Object.keys(byCharacter).join(", ") || "none"}`);
  }
}
