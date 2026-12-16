/**
 * Self-hosted entry point (docs/decisions/0003): one Node.js process under systemd.
 *
 *   content pack    CONTENT_DIR: cast, channels, owner profile; read once at startup
 *   Director        groupchat's core logic (src/director.ts)
 *   FileStore       STATE_DIR/state.json, atomic writes
 *   run loop        runs due alarms; steps and control commands never overlap
 *   Gateway         reader bot; owner messages wake the loop; REST catch-up after reconnects
 *   control         `!chat pause|resume|status` in CONTROL_CHANNEL_ID, and HTTP on 127.0.0.1
 *
 * A fresh install (no state file) starts PAUSED. Resume with `!chat resume` or POST /resume.
 * Exit codes: 0 clean stop, 1 crash or stall (systemd restarts), 78 configuration error
 * (systemd does not restart; see RestartPreventExitStatus in deploy/groupchat.service).
 */
import { AmbiguousChannelError, Director, type ChatEnv, restMessageSource } from "../director";
import { type ContentPack, loadPack } from "../pack";
import { parseChatCommand, handleChatCommand, readerReplies } from "./control";
import { acquirePidLock, FileStore } from "./file-store";
import { createGateway, type Gateway } from "./gateway";
import { CONTROL_HOST, createControlServer } from "./http";
import { GatewayInbox } from "./inbox";
import { LoopAlarms, type LoopStats, runLoop, Serial } from "./loop";

const EX_CONFIG = 78;
/** A step running longer than this is considered hung; exit so systemd restarts us. */
const STALL_MS = 15 * 60_000;
const WATCHDOG_INTERVAL_MS = 60_000;
/** Per-request timeout for every outbound fetch (Discord REST, NovelAI). */
const FETCH_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 20_000;

type InputMode = "gateway" | "poll";

interface Config {
  env: ChatEnv;
  contentDir: string;
  stateDir: string;
  port: number;
  inputMode: InputMode;
}

function fatal(message: string, code = EX_CONFIG): never {
  console.error(`Fatal: ${message}`);
  process.exit(code);
}

function loadConfig(): Config {
  const env = process.env as unknown as ChatEnv & Record<string, string | undefined>;
  const inputMode = (env.INPUT_MODE || "gateway") as InputMode;
  if (inputMode !== "gateway" && inputMode !== "poll") fatal(`INPUT_MODE must be "gateway" or "poll", not "${inputMode}"`);

  const required = ["NAI_TOKEN", "READER_BOT_TOKEN", "GUILD_ID", "OWNER_DISCORD_ID", "TRIGGER_SECRET", "CONTENT_DIR"];
  if (inputMode === "gateway") required.push("CONTROL_CHANNEL_ID");
  const missing = required.filter((k) => !env[k]);
  if (missing.length > 0) fatal(`missing environment variables: ${missing.join(", ")} (see .env.example)`);
  for (const k of ["GUILD_ID", "OWNER_DISCORD_ID", "CONTROL_CHANNEL_ID"]) {
    if (env[k] && !/^\d{15,22}$/.test(env[k]!)) fatal(`${k} must be a Discord ID (digits only)`);
  }

  // systemd's StateDirectory= sets STATE_DIRECTORY; STATE_DIR overrides it.
  const stateDir = env.STATE_DIR || env.STATE_DIRECTORY;
  if (!stateDir) fatal("STATE_DIR is not set");
  const port = Number(env.CONTROL_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fatal("CONTROL_PORT must be a port number");
  return { env, contentDir: env.CONTENT_DIR!, stateDir, port, inputMode };
}

/** Every outbound fetch gets a timeout, so a hung connection can't stall the loop forever. */
function installFetchTimeout(): void {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return original(input, { ...init, signal });
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { env } = config;

  // Before anything touches the saved state or Discord: a bad pack must not get that far.
  let pack: ContentPack;
  try {
    pack = loadPack(config.contentDir);
  } catch (err) {
    fatal(err instanceof Error ? err.message : String(err));
  }
  console.log(`Content pack ${config.contentDir}: ${pack.cast.map((c) => c.name).join(", ")} | ${pack.channels.map((c) => `#${c.name}`).join(", ") || "no channel files"}`);

  installFetchTimeout();
  process.on("unhandledRejection", (err) => {
    console.error(`Unhandled rejection: ${err instanceof Error ? err.stack : err}`);
    process.exit(1);
  });

  let releaseLock: () => void;
  let store: FileStore;
  try {
    store = new FileStore(config.stateDir);
    releaseLock = acquirePidLock(config.stateDir);
  } catch (err) {
    fatal(`state directory ${config.stateDir}: ${err instanceof Error ? err.message : err}`);
  }
  if (store.fresh) {
    await store.put("paused", true);
    console.log(`No state file in ${config.stateDir}: fresh start, PAUSED. Resume with "!chat resume" or POST /resume.`);
  }

  const alarms = new LoopAlarms();
  const serial = new Serial();
  const stats: LoopStats = { steps: 0 };
  const rest = restMessageSource(env.READER_BOT_TOKEN);
  const inbox = config.inputMode === "gateway" ? new GatewayInbox(rest) : undefined;
  const director = new Director({ env, pack, store, alarms, source: inbox ?? rest });
  const startedAt = Date.now();
  let gateway: Gateway | undefined;

  // Control actions shared by HTTP and `!chat`. Everything that touches state runs serially
  // with the steps. A pause first interrupts the running step so it posts nothing more.
  const pause = () => {
    director.interrupt();
    return serial.run(() => director.pause());
  };
  const resume = () => serial.run(() => director.resume());
  const status = async () => ({
    ...(await director.status()),
    inputMode: config.inputMode,
    gateway: gateway ? { ...gateway.stats } : null,
    stepRunning: stats.stepStartedAt !== undefined,
    lastStepAgoSec: stats.lastStepAt === undefined ? null : Math.round((Date.now() - stats.lastStepAt) / 1000),
    uptimeSec: Math.round((Date.now() - startedAt) / 1000),
    dryRun: env.DRY_RUN === "true"
  });

  // Refuse to start on ambiguous channel names; anything else (Discord down) only warns.
  try {
    const channels = await director.verifyChannels();
    console.log(`Startup channel check: ${channels.join(", ") || "none"}`);
  } catch (err) {
    if (err instanceof AmbiguousChannelError) {
      await director.notifyControl(`⚠️ The group chat refused to start: ${err.message}`);
      fatal(err.message);
    }
    console.warn(`Startup channel check failed (continuing): ${err instanceof Error ? err.message : err}`);
  }

  const server = createControlServer(
    {
      trigger: (channel) => serial.run(() => director.poke(channel)),
      status,
      pause,
      resume,
      reset: () => serial.run(() => director.reset()),
      rebaseline: () =>
        serial.run(() => {
          inbox?.clear();
          return director.rebaseline();
        })
    },
    env.TRIGGER_SECRET
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, CONTROL_HOST, () => resolve());
  }).catch((err) => fatal(`control server on ${CONTROL_HOST}:${config.port}: ${err.message}`));
  console.log(`Control routes on http://${CONTROL_HOST}:${config.port}`);

  let stopping = false;
  let watchdog: NodeJS.Timeout | undefined;
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    console.log(`Shutting down (${code === 0 ? "signal" : `exit ${code}`})`);
    director.interrupt();
    alarms.interrupt();
    clearInterval(watchdog);
    server.close();
    const grace = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref());
    await Promise.race([serial.idle(), grace]);
    await gateway?.destroy().catch((err) => console.warn(`Gateway close failed: ${err}`));
    await store.flush().catch(() => undefined);
    releaseLock();
    process.exit(code);
  };
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  if (inbox) {
    const replies = readerReplies(env.READER_BOT_TOKEN, env.OWNER_DISCORD_ID);
    gateway = createGateway(env.READER_BOT_TOKEN, env.GUILD_ID, {
      onMessage(message) {
        if (message.channel_id === env.CONTROL_CHANNEL_ID) {
          const command = parseChatCommand(message, env.CONTROL_CHANNEL_ID, env.OWNER_DISCORD_ID);
          if (command) void handleChatCommand(command, message, { pause, resume, status }, replies);
          return; // never part of the conversation
        }
        inbox.push(message.channel_id, message);
        if (message.author.id === env.OWNER_DISCORD_ID && !message.author.bot && !message.webhook_id) {
          void director.nudge().catch((err) => console.warn(`Nudge failed: ${err}`));
        }
      },
      onConnected: () => inbox.reconnected(),
      onFatal: (reason) => {
        console.error(`Fatal: ${reason}`);
        void shutdown(EX_CONFIG);
      }
    });
    await gateway.connect().catch((err) => fatal(`Gateway connect failed: ${err instanceof Error ? err.message : err}`, 1));
  }

  // Watchdog: restart a missing alarm, exit if a step hangs.
  watchdog = setInterval(() => {
    if (stats.stepStartedAt !== undefined) {
      if (Date.now() - stats.stepStartedAt > STALL_MS) {
        console.error(`Fatal: a step has been running for over ${STALL_MS / 60_000} minutes; exiting so systemd restarts the service`);
        process.exit(1);
      }
      return;
    }
    void director
      .ensureAlarm()
      .then((result) => {
        if (result.startsWith("alarm was missing")) console.warn(`Watchdog: ${result}`);
      })
      .catch((err) => console.error(`Watchdog failed: ${err}`));
  }, WATCHDOG_INTERVAL_MS);

  const paused = await director.isPaused();
  if (!paused) console.log(`Director: ${await director.ensureAlarm()}`);
  else console.log('Director is PAUSED. Resume with "!chat resume" or POST /resume.');
  console.log(
    `groupchat running (input: ${config.inputMode}${env.DRY_RUN === "true" ? ", DRY RUN: nothing is posted" : ""}, state: ${store.file})`
  );

  await runLoop(alarms, serial, () => director.alarm(), stats, () => stopping);
}

main().catch((err) => fatal(`startup failed: ${err instanceof Error ? err.stack : err}`, 1));
