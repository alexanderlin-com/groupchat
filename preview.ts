/**
 * Local sandbox for prompt and voice testing. Never posts to Discord.
 *
 *   npx tsx preview.ts --dry-run [--speaker otto] [--say "text"]
 *       Print the fully assembled prompt and stop sequences. No API calls.
 *
 *   npx tsx preview.ts [--turns 6] [--say "text"] [--agenda]
 *       Generate a short conversation with NovelAI (needs NAI_TOKEN in .env) and print it,
 *       using the same speaker logic as production (addressing, double-texts, schedules).
 *
 *   --content dir        The content pack to use. Default: CONTENT_DIR (from .env), then examples/.
 *   --say "text"         Add a message from the owner to the end of the seed chat. Naming a
 *                        character ("hey otto") makes them answer first, as in production.
 *   --owner-name "X"     The owner's server nickname (default: the user.md fallback). In
 *                        production it is read from Discord.
 *   --aka "X"            Another name the owner goes by (their Discord display name), if any.
 *   --agenda             Generate today's agendas first (one NovelAI call per character that
 *                        has a # Life or # Schedule section).
 *   --hour 14            Pretend it is this hour in the pack's time zone (tests schedules / time of day).
 *   --channel name       Which channel (a channels/*.md name, default general).
 */
import "dotenv/config";
import { localClock } from "./src/clock";
import { complete } from "./src/novelai";
import { cleanReply, pickMaxTokens } from "./src/output";
import { loadPack } from "./src/pack";
import {
  AGENDA_STOPS,
  buildAgendaPrompt,
  buildPrompt,
  canGenerateAgenda,
  cleanAgenda,
  offHoursNote,
  sanitizeSpeakerName,
  stopSequences
} from "./src/prompt";
import { detectAddressed, isOnline, pickTurn, type TurnState } from "./src/speakers";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CONTENT_DIR = arg("content") || process.env.CONTENT_DIR || "examples";
const { cast: CAST, channels: CHANNELS, owner: OWNER, settings: SETTINGS } = readPack(CONTENT_DIR);

function readPack(dir: string) {
  try {
    return loadPack(dir);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

const OWNER_NAME = sanitizeSpeakerName(arg("owner-name"), CAST, OWNER.name);
const transcript: string[] = [
  `${CAST[0].name}: Finally finished the thing I've been putting off all week. What did I miss?`
];
// Outside #general, start empty like a fresh channel in production (with the same opening nudge).
const freshChannel = Boolean(arg("channel")) && arg("channel")!.replace(/^#/, "") !== "general";
if (freshChannel) transcript.length = 0;
const say = arg("say");
if (say) transcript.push(`${OWNER_NAME}: ${say}`);

function clockNow() {
  const clock = localClock(SETTINGS.timeZone);
  const hour = arg("hour");
  return hour === undefined ? clock : { ...clock, hour: Number(hour), time: `${hour}:00 (simulated)` };
}

function channelContext() {
  const wanted = (arg("channel") ?? "general").replace(/^#/, "");
  const cfg = CHANNELS.find((c) => c.name === wanted || c.key === wanted);
  if (!cfg) throw new Error(`Unknown --channel "${wanted}". Channels: ${CHANNELS.map((c) => c.name).join(", ")}`);
  const vibe = cfg.brief.replace(/^[A-Z][a-z]+:\s*/, "").split(/[.!?](\s|$)/)[0];
  return { name: cfg.name, brief: cfg.brief, vibe };
}

async function main() {
  const clock = clockNow();
  const channel = channelContext();
  const stops = stopSequences(CAST, OWNER, OWNER_NAME, transcript);
  const online = new Set(CAST.filter((c) => isOnline(c, clock)).map((c) => c.id));
  const away = CAST.filter((c) => !online.has(c.id)).map((c) => c.name);
  console.log(`--- content pack: ${CONTENT_DIR} ---`);
  console.log(`--- #${channel.name} | ${clock.weekday} ${clock.time} ${clock.zone} | online: ${[...online].join(", ") || "nobody"} ---`);

  if (flag("dry-run")) {
    const id = arg("speaker");
    const speaker = id ? CAST.find((c) => c.id === id) : CAST[Math.floor(Math.random() * CAST.length)];
    if (!speaker) throw new Error(`Unknown --speaker "${id}". Ids: ${CAST.map((c) => c.id).join(", ")}`);
    const prompt = buildPrompt({
      speaker,
      cast: CAST,
      owner: OWNER,
      ownerName: OWNER_NAME,
      ownerAka: arg("aka"),
      transcript,
      clock,
      allowReactions: true,
      serverName: SETTINGS.serverName,
      away: away.filter((n) => n !== speaker.name),
      channel
    });
    console.log(prompt);
    console.log(`\n--- stop sequences ---\n${JSON.stringify(stops)}`);
    console.log(`--- ~${Math.round(prompt.length / 4)} tokens (chars/4 estimate) ---`);
    return;
  }

  const token = process.env.NAI_TOKEN;
  if (!token) throw new Error("Missing NAI_TOKEN in .env");
  let lastCall = 0;
  const generate = async (prompt: string, stop: string[], maxTokens: number) => {
    const wait = lastCall + 1500 - Date.now(); // NovelAI single-concurrency pacing (hard rule #1)
    if (wait > 0) await sleep(wait);
    try {
      return await complete(token, prompt, stop, maxTokens);
    } finally {
      lastCall = Date.now();
    }
  };

  const agendas: Record<string, string> = {};
  if (flag("agenda")) {
    for (const c of CAST.filter(canGenerateAgenda)) {
      const agenda = cleanAgenda((await generate(buildAgendaPrompt(c, clock, OWNER_NAME), AGENDA_STOPS, 80)).text);
      if (agenda) agendas[c.id] = agenda;
      console.log(`  [agenda] ${c.name}: ${agenda ?? "(none)"}`);
    }
    if (Object.keys(agendas).length === 0) console.log("  [agenda] none: no card has a # Life or # Schedule section yet");
  }

  const queue = say ? detectAddressed({ content: say, mentionIds: [] }, CAST, {}) : [];
  const state: TurnState = { queue, lastSpeakerId: say ? "human" : CAST[0].id, consecutiveDoubles: 0, online };
  if (queue.length > 0) console.log(`  [addressed] ${queue.join(", ")}`);
  if (transcript.length > 0) console.log(transcript.join("\n"));

  const turns = Number(arg("turns") ?? 6);
  for (let i = 0; i < turns; i++) {
    const pick = pickTurn(CAST, state);
    if (!pick) {
      console.log("  (nobody online to talk)");
      break;
    }
    const { speaker, reason } = pick;
    state.consecutiveDoubles = reason === "double-text" ? state.consecutiveDoubles + 1 : 0;

    const maxTokens = pickMaxTokens(Math.random, speaker.verbosity);
    const prompt = buildPrompt({
      speaker,
      cast: CAST,
      owner: OWNER,
      ownerName: OWNER_NAME,
      ownerAka: arg("aka"),
      transcript,
      clock,
      allowReactions: true,
      serverName: SETTINGS.serverName,
      channel,
      agenda: agendas[speaker.id],
      away: away.filter((n) => n !== speaker.name),
      sceneNote:
        [
          i === 0 && freshChannel && !say
            ? `The channel has been quiet. Someone starts a new conversation that fits this channel (${channel.vibe}).`
            : undefined,
          online.has(speaker.id) ? undefined : offHoursNote(speaker)
        ]
          .filter(Boolean)
          .join(" ") || undefined
    });
    const completion = await generate(prompt, stops, maxTokens);
    const reply = cleanReply(completion.text, speaker.name, transcript, completion.truncated);

    if (!reply) {
      console.log(`  (${speaker.name}: empty or filtered; raw ${JSON.stringify(completion.text)})`);
      continue;
    }
    const tags = [reason, `max_tokens ${maxTokens}`];
    if (completion.truncated) tags.push("truncated");
    if (reply.reaction) tags.push(`reacts ${reply.reaction}`);
    if (reply.duplicate) tags.push("DUPLICATE, would regenerate");
    if (reply.text) {
      transcript.push(`${speaker.name}: ${reply.text}`);
      if (transcript.length > 16) transcript.shift();
    }
    console.log(`${speaker.name}: ${reply.text || "(reaction only)"}    [${tags.join(", ")}]`);
    state.lastSpeakerId = speaker.id;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
