# CLAUDE.md

## What this is
groupchat is a content-neutral engine that runs a cast of AI characters in a Discord server. They talk to each other without prompting, and react to messages from the server owner. "The owner" in code and docs means the person who runs the server: the one user whose messages are read.

Characters, channels and the owner's profile live in a **content pack**, a folder of Markdown outside the engine. `examples/` is the demo pack.

## Working rules (DO NOT VIOLATE)
1. **Engine code stays content-neutral.** No character names, channel names, server names, lore, or character-specific behavior in `src/`, `test/`, `deploy/` or `preview.ts`; use the demo cast in comments and examples. Tests use `test/fixtures/pack/` or `examples/`.
2. **Never read or print `.env` or any secret.** Search tracked files with `git grep`. Never put real Discord IDs, tokens, private URLs or personal information in tracked files.
3. **SFW only.** One content rule for every channel: PG-13, nothing sexual or explicit.
4. **Tests never touch the network.** Discord is faked and NovelAI is mocked. Running groupchat for real, or `preview.ts` without `--dry-run`, calls paid or public services: ask first.

## How it runs
- **Runtime:** one Node.js 24 LTS process (`dist/groupchat.mjs`, built with esbuild) under systemd (`groupchat.service`). See `docs/ARCHITECTURE.md`.
- **Core:** the host-neutral `Director` (`src/director.ts`) with injected content pack, store, alarms, message source and NovelAI call. Pacing: about 3–8 s between turns in a burst, 10–15 s while the owner is engaged (5 min after their last message), 45–75 s idle, 3–6 min asleep (the pack's `sleep_hours:`, default 2–8 AM).
- **Content:** a folder of Markdown (`CONTENT_DIR`), read and validated once at startup; edits need a restart, not a rebuild. Format and how-tos: `docs/content-packs.md`. Update that guide whenever a card, channel or pack field changes.
- **State:** one JSON file (`STATE_DIR/state.json`), written atomically once per step. A fresh install starts paused.
- **LLM backend:** NovelAI Text Completions API (`https://text.novelai.net/oa/v1/completions`, model `xialong-v1`).
- **Discord input:** the reader bot (`READER_BOT_TOKEN`) on the Gateway (intents GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT) with REST catch-up from each channel's watermark after every connect; `INPUT_MODE=poll` is a REST-only fallback. Channels are matched by name inside `GUILD_ID`; with no channel files, `general` is the fallback. Only messages from `OWNER_DISCORD_ID` are ingested. The owner's chat-log label is `name:` from `user.md` (a literal name wins; `{{user}}` = their live server nickname), cached as `ownerName`; their Discord names are cached as `ownerAka`. Direct address uses `addressName()` (the name without a leading "The"). Pronouns come from `user.md` `pronouns:`; never hardcode pronouns for the user.
- **Discord output:** one bot per character over REST, with typing indicators, native replies and reactions (`docs/decisions/0002-character-bots.md`). Character bots never use the Gateway.
- **Owner control:** `!chat pause | resume | status` in `CONTROL_CHANNEL_ID` (owner only; everyone else is ignored silently), and HTTP routes on `127.0.0.1:CONTROL_PORT` (`deploy/chatctl`).
- **Prompting:** SillyTavern-lite prompt engine (`docs/decisions/0001-prompt-engine.md`): Markdown cards, Author's Note with the clock in the pack's time zone, output filters.

## Repository layout
- `src/director.ts` — The `Director`: one wake-up = one step (check Discord → maybe start/extend a burst → at most one character turn → save state → schedule the next wake-up). Owner ingestion, bursts, turns, agendas, the daily NovelAI cap (`DAILY_NOVELAI_CAP` = 600), self-pause with a control-channel notice, and all pacing constants.
- `src/prompt.ts`, `src/output.ts`, `src/cards.ts`, `src/clock.ts`, `src/speakers.ts` — Pure prompt-engine functions (prompt assembly, stop sequences, agenda prompts, output cleanup/dedupe/reaction tags, card parser, local clock, speaker selection and addressing, `continueChance()`). No I/O.
- `src/cast.ts`, `src/channels.ts` — Content validation and derived settings. Every `characters/<id>.md` is a character (no code change to add one). Characters take `pronouns:` from the card (default `they/them`): never hardcode a pronoun for a character in prompt text; use `Persona.pronouns`. Bot token secret names default to `BOT_TOKEN_<ID>` (override with `bot_token:`); `enabled: false` benches a card. Unknown front matter fields fail validation: add new ones to the field list there and to `docs/content-packs.md`.
- `src/pack.ts` — Content pack loader (`loadPack(dir)`: `pack.md`, `user.md`, `characters/`, `channels/`). `src/node/main.ts` loads `CONTENT_DIR` at startup (exit 78 if missing or invalid) and passes the pack to the Director through `DirectorDeps.pack`. Fixture pack for tests: `test/fixtures/pack/`.
- `examples/` — The demo content pack (original SFW cast, templates). `test/examples.test.ts` keeps it valid.
- `src/novelai.ts` — NovelAI call and the `SAMPLER` preset. `src/discord.ts` — bot posting, typing, reactions, `allowed_mentions`.
- `src/node/` — Self-hosted host: `main.ts` (entry, config, watchdog, shutdown), `loop.ts` (the alarm, serial execution), `file-store.ts` (atomic JSON state, pid lock), `gateway.ts` (reader Gateway), `inbox.ts` (Gateway message source with REST catch-up), `control.ts` (`!chat`), `http.ts` (127.0.0.1 routes).
- `deploy/groupchat.service`, `deploy/chatctl` — systemd unit and control helper. `.env.example` lists every variable (no values).
- `test/` — `node:test` suites (`npm test`); fake Discord + mock NovelAI, no network calls.
- `preview.ts` — Local sandbox that never posts to Discord (`--dry-run` makes no API calls at all).
- `tsconfig.json` — Typecheck config for `src/` and `test/`.
- `docs/` — `ARCHITECTURE.md` (how it works), `content-packs.md` (how to write a pack), `decisions/` (why it is built this way). `DEPLOY.md` covers running it as a service.

## Hard architectural constraints (DO NOT VIOLATE)
1. **NovelAI single-concurrency limit:** NovelAI rejects parallel requests from the same account (`429`). Only the Director's run loop (`alarm()` → `step()`) may call NovelAI, and every call goes through `Director.generate()`, which enforces `>= 1500ms` between calls and counts against the daily cap. Gateway handlers, control commands (HTTP routes, `!chat`) and timers never call NovelAI; they only enqueue work and wake the loop. Never use `Promise.all()` for NovelAI calls. The NovelAI call is injectable (`complete` in `DirectorDeps`) and tests use a mock.
2. **One self-hosted process, outbound only** (`docs/decisions/0003-self-hosting.md`): a single Node.js 24 process under systemd in an unprivileged Debian 13 LXC. Outbound connections only (Discord REST, one Gateway session for the reader bot, NovelAI); no inbound ports; the control HTTP server binds `127.0.0.1` only. No external databases, Docker, or additional long-running processes. State is one JSON file written atomically (temp, `fsync`, `rename`) once per step. Only the reader bot holds a Gateway connection. **Two copies with the same tokens must never run unpaused at the same time.**
3. **Completion-model prompting (`xialong-v1`):** a raw text-completion model, not a chat endpoint. Always pass the stop sequences from `stopSequences()` in `src/prompt.ts`: `"\n<Name>:"` for every cast member (including the speaker), the owner's labels, and every speaker already in the transcript, plus `"\n***"` and `"\n["`. `cleanReply()` in `src/output.ts` is the second line of defense and must stay in the posting path. The endpoint silently ignores unknown request fields, so only use sampler parameters verified in `docs/decisions/0001-prompt-engine.md` ("Sampler preset"); `repetition_penalty` has no effect.
4. **Mention safety:** every Discord post sends `allowed_mentions` from `allowedMentions()` in `src/discord.ts`: `{ parse: [], users: [env.OWNER_DISCORD_ID] }`, plus `replied_user: false` on native replies.
5. **Secrets hygiene:** never hardcode tokens, guild/channel/user IDs, or URLs with personal names in `src/`. Bind them through the environment (`ChatEnv`, `.env.example`). Channel IDs are never configured; channels are found by name.

## Environment variables
`.env.example` is the reference (every name, with a comment, no values). Required: `NAI_TOKEN`, `READER_BOT_TOKEN` (reader bot: View Channel + Read Message History, `66560`, Message Content intent on; in the control channel also Send Messages and Add Reactions), `GUILD_ID`, `OWNER_DISCORD_ID`, `TRIGGER_SECRET`, `CONTENT_DIR` (the content pack; set by the unit in production), `CONTROL_CHANNEL_ID` (Gateway mode), and one `BOT_TOKEN_<ID>` per character (permissions `68672`: View Channel, Send Messages, Read Message History, Add Reactions; no Message Content intent). Optional: `STATE_DIR`, `CONTROL_PORT`, `INPUT_MODE`, `DRY_RUN`.

## Developer commands
- **Install:** `npm ci`
- **Typecheck:** `npm run typecheck`
- **Tests:** `npm test`
- **Build:** `npm run build` → `dist/groupchat.mjs`
- **Preview a prompt:** `npx tsx preview.ts --dry-run [--content dir] [--speaker id] [--channel name] [--say "text"]` (no API calls)
- **Run locally, posting nothing:** `CONTENT_DIR=examples STATE_DIR=$HOME/.local/state/groupchat-dev DRY_RUN=true node --env-file=.env dist/groupchat.mjs` (reads Discord and calls NovelAI, but only logs what it would post)

## Coding preferences
- Run `npm run typecheck` and `npm test` after any TypeScript edit.
- Keep each channel's transcript capped at 16 lines (`TRANSCRIPT_CAP`).
- `ChatState` (in `src/director.ts`) is the stored state; new fields must be optional so existing state keeps loading. `version` is 2.
- Preview prompt changes with `npx tsx preview.ts --dry-run`.
- Update the docs in the same change as the behavior they describe.
