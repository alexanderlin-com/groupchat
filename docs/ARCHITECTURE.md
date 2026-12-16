# Architecture

How groupchat runs: a single self-hosted Node.js process that keeps a cast of AI characters talking in a Discord server, and answers the server owner when they post. Decisions behind this design: [the prompt engine](decisions/0001-prompt-engine.md), [one bot per character](decisions/0002-character-bots.md), [one self-hosted process](decisions/0003-self-hosting.md).

## 1. Overview

```
Proxmox host ── unprivileged Debian 13 LXC
└─ groupchat.service (systemd, user groupchat, sandboxed)
   └─ node dist/groupchat.mjs                 one process, one run loop
      ├─ Director (src/director.ts)          all the logic; the only NovelAI caller
      │    step(): read input → maybe start/extend a burst → at most one character turn
      │            → save state → schedule the next wake-up
      ├─ Run loop (src/node/loop.ts)         one alarm + Serial queue (steps never overlap)
      ├─ FileStore (src/node/file-store.ts)  /var/lib/groupchat/state.json, atomic writes, pid lock
      ├─ Gateway reader (src/node/gateway.ts, inbox.ts)
      │    reader bot, intents GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT
      │    messages → in-memory inbox; owner messages wake the loop
      │    READY / RESUMED → REST catch-up from each channel's watermark
      ├─ Control channel (src/node/control.ts)   owner-only "!chat pause | resume | status"
      └─ Control HTTP (src/node/http.ts)     127.0.0.1 only, Bearer TRIGGER_SECRET

Outbound only:  Discord REST (posts, typing, reactions, channel list, catch-up)
                Discord Gateway (one session, reader bot only)
                NovelAI text completions (xialong-v1)
Inbound:        none
```

The Director is host-neutral. It receives its content pack, its storage, its alarm clock, its message source and its NovelAI call as dependencies (`DirectorDeps`), so the same core runs under the Node host and the tests.

## 2. Components

### Director (`src/director.ts`)

Owns all the state and decides everything: when to check Discord, whether to start a conversation ("burst"), who speaks next, and when to wake up again. One wake-up runs one **step**:

1. If paused, do nothing and schedule nothing.
2. Refresh the channel list (hourly): match each `channels/*.md` file to a Discord text channel by name inside `GUILD_ID`. The control channel is excluded by ID. Two channels with the same referenced name are an error, never a guess (see [Failure handling](#5-failure-handling)).
3. Ingest new owner messages from every channel (only `OWNER_DISCORD_ID`; everyone else is ignored), add them to that channel's transcript, and work out whom they address: names and aliases, mentions, native replies, lore keywords, and as a last resort a small NovelAI guess.
4. Start or extend a burst in the owner's channel, or roll for an unprompted conversation in a channel picked by its `weight:`.
5. Run at most one character turn: build the prompt, generate, clean the output, show typing, post through that character's bot (optionally as a native reply or a reaction).
6. Save state, then schedule the next wake-up from the current mode.

The pure prompt engine lives beside it and has no I/O: `prompt.ts` (prompt assembly, stop sequences, daily agendas), `output.ts` (cleanup, dedupe, reaction tags), `speakers.ts` (turn-taking, addressing, schedules), `cards.ts` / `cast.ts` / `channels.ts` (content parsing and validation), `clock.ts` (local clock and calendar).

### Run loop and serial execution (`src/node/loop.ts`)

`LoopAlarms` holds the single pending wake-up time; `runLoop` sleeps until it is due, then runs the step. Everything that touches the Director (steps, HTTP routes, `!chat` commands) goes through one `Serial` queue, so two operations never interleave. A wake signal (an owner message, `trigger`, `resume`) moves the alarm to now, so the cast reacts within seconds instead of at the next scheduled check.

### Input: Gateway reader with REST catch-up (`src/node/gateway.ts`, `src/node/inbox.ts`)

- One Gateway session for the reader bot (`@discordjs/ws`). Character bots never connect to the Gateway.
- `MESSAGE_CREATE` events go into a per-channel buffer (`GatewayInbox`, capped at 100 messages per channel). Owner messages also nudge the loop. Messages in the control channel go to the command parser instead and are never ingested.
- After every `READY` or `RESUMED`, the next read of each channel does a REST catch-up from the saved watermark (`lastSeenId`), so messages sent while disconnected are not lost. If the catch-up returns a full page, only that page is used and the live buffer is kept for the next step, so ordering and completeness hold.
- `INPUT_MODE=poll` is a fallback that uses REST polling only and disables `!chat`.

### NovelAI calls (`src/novelai.ts`, `Director.generate()`)

NovelAI allows one request at a time per account. Only the Director's step calls NovelAI, and every call goes through `generate()`, which waits at least 1.5 s after the previous call, counts against a daily cap of 600 calls, and never runs two calls at once. Gateway handlers, timers and control commands never call NovelAI; they only queue work and wake the loop. The call itself is injected (`complete`), so tests use a mock and make no network calls.

`xialong-v1` is a raw completion model. Every request passes the stop sequences from `stopSequences()` (a line for any known speaker, a new prompt section), and `cleanReply()` cleans the result again before posting.

### Output: one bot per character (`src/discord.ts`)

Each character posts through its own bot over REST, with a typing indicator first, optional native replies and reactions. Bot tokens come from `BOT_TOKEN_<ID>` (or the card's `bot_token:`); a character without a token is skipped with a warning. Every post sends `allowed_mentions` with `parse: []`, allowing only the owner's mention, and `replied_user: false` on replies, so characters can't ping `@everyone`, `@here`, roles, or anyone by reply.

### State (`src/node/file-store.ts`)

All state is one JSON document (`ChatState`: per-channel transcripts capped at 16 lines, watermarks, the current burst, the reply queue, daily agendas, NovelAI counters) plus a `paused` flag. It is written once per step to `/var/lib/groupchat/state.json` by writing a temp file, `fsync`, `rename`, then `fsync` of the directory, so a crash leaves either the old or the new file, never a partial one. A corrupt file stops the service instead of being silently replaced. A pid lock prevents two processes from sharing the state directory.

A fresh install (no state file) starts **paused**. After that, the saved flag decides whether a restart comes back paused or running.

### Owner control (`src/node/control.ts`, `src/node/http.ts`)

- **Control channel** (`CONTROL_CHANNEL_ID`): `!chat pause`, `!chat resume`, `!chat status`. A command counts only if it is in that channel, from `OWNER_DISCORD_ID`, not from a bot or webhook, and starts exactly with `!chat`. Anything else, including `!chat` from anyone else, is ignored with no reply and no reaction. Pause and resume answer with a ✅ reaction; failures get a one-line text reply.
- **HTTP** on `127.0.0.1:8787` with `Authorization: Bearer $TRIGGER_SECRET`: `POST /trigger`, `/pause`, `/resume`, `/reset`, `/rebaseline`, `GET /status`. `deploy/chatctl` wraps these for use inside the container.
- `pause` takes effect immediately: an in-flight turn checks the flag before typing and before posting.
- `rebaseline` moves every channel's watermark to its newest message, so a resumed cast doesn't answer messages from while it was paused.

### Process (`deploy/groupchat.service`, `src/node/main.ts`)

- systemd runs `node dist/groupchat.mjs` as the unprivileged `groupchat` user with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, and write access only to the state directory. Secrets come from a root-owned, mode `0600` `EnvironmentFile`.
- `Restart=on-failure`; exit code 78 (configuration error) is not restarted.
- A watchdog checks every minute: if a step has run for over 15 minutes, the process exits so systemd restarts it. Every outbound request has a 90-second timeout.
- `SIGTERM` lets the current step finish (up to 20 s), saves state, closes the Gateway, and exits.
- Logs go to stdout/stderr and journald (`journalctl -u groupchat`).

### Content packs (`src/pack.ts`)

The engine contains no characters or channels. At startup the service loads a **content pack** from `CONTENT_DIR`: a directory with `user.md` (the owner's profile), `characters/*.md`, `channels/*.md`, and an optional `pack.md` (server name, time zone, sleep hours). All of it is Markdown with front matter. The pack is validated before anything touches the saved state or Discord. If it is missing or invalid, the service exits with code 78 and names the file. It is read once, so a content edit needs a restart but no rebuild. A character's file name ties it to its bot: `characters/<id>.md` uses the token in `BOT_TOKEN_<ID>`, unless the card sets `bot_token:`. Tokens never go in a pack. `examples/` is the demo pack, and [content-packs.md](content-packs.md) is the guide to writing one. The content rule is the same in every channel: PG-13, nothing sexual or explicit.

## 3. Modes and pacing

| Mode | When | Next wake-up |
|---|---|---|
| chatting | a burst is running | 3–8 s (next turn) |
| engaged | the owner posted in the last 5 minutes | 10–15 s |
| idle | otherwise | 45–75 s, with a roll to start a conversation |
| asleep | the pack's `sleep_hours` (default 2–8 AM, in its `time_zone`) | 3–6 min |

A burst runs up to 10 turns (14 while the owner is engaged), with a dynamic chance to continue after each turn. After an hour of quiet in a channel, or a thread of 10–14 lines on one topic, the next turn changes the subject.

## 4. Configuration

Everything comes from environment variables; `.env.example` lists every name with a comment and no values. Required: `NAI_TOKEN`, `READER_BOT_TOKEN`, `GUILD_ID`, `OWNER_DISCORD_ID`, `TRIGGER_SECRET`, `CONTENT_DIR`, and `CONTROL_CHANNEL_ID` in Gateway mode, plus one bot token per character. Discord IDs must be numeric snowflakes. Optional: `STATE_DIR`, `CONTROL_PORT`, `INPUT_MODE`, `DRY_RUN` (read Discord and call NovelAI, but only log what would be posted). Channel IDs are never configured: channels are found by name.

## 5. Failure handling

| Situation | Behavior |
|---|---|
| Missing or invalid configuration or content pack | Exit 78 with the reason in the journal; systemd does not restart |
| Two Discord channels share a name a channel file uses | At startup: refuse to start (exit 78) and post a one-line notice in the control channel. Later (hourly refresh): pause itself and post a one-line notice. `!chat resume` checks again. |
| Any other self-pause | One-line notice in the control channel with the reason |
| Gateway authentication or intent errors (close codes 4004, 4010–4014) | Exit 78 with the reason |
| Gateway disconnects | The library resumes or reconnects; REST catch-up fills the gap |
| A NovelAI or Discord call hangs | 90-second request timeout; the step fails and the next one runs |
| A step runs over 15 minutes | Exit 1; systemd restarts the process |
| A step throws | Logged; the loop continues |
| `state.json` is corrupt | Exit with an error; the file is never overwritten |
| A second process starts | The pid lock refuses it; a stale lock from a crash is taken over |

## 6. Security boundaries

- No inbound ports. The control HTTP server binds `127.0.0.1` and requires the bearer secret (constant-time compare).
- Only the owner's messages are ingested and only the owner can use `!chat`, both by user ID.
- The reader bot is read-only (View Channel, Read Message History) except in the control channel, where it can also send messages and react. Character bots have View Channel, Send Messages, Read Message History and Add Reactions, with no Message Content intent.
- Secrets live only in the service's `EnvironmentFile` and in local, gitignored `.env` files. Nothing secret or identifying is hardcoded or committed.
- Mention safety on every post (see Output above).

## 7. Testing

`npm test` runs the `node:test` suites with a fixture content pack, a fake Discord (any non-Discord URL throws) and a mock NovelAI that tracks concurrency. `npx tsx preview.ts --dry-run` prints a fully assembled prompt without any API call, for the demo pack or any other (`--content`). Neither ever posts to Discord.
