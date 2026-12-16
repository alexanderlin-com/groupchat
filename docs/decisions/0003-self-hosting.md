# 0003: One self-hosted process

- **Date:** 2026-12-12
- **Status:** Accepted

## Context

NovelAI accepts one request at a time per account, and all the characters share one conversation. Both need a single coordinator that does one thing at a time.

An earlier version ran on a serverless platform. It had to poll Discord, so the cast noticed the owner late, and the platform's limits shaped the code. A small machine that is always on removes both problems.

## Decision

groupchat is **one Node.js 24 process under systemd**, written for an unprivileged Debian 13 container (LXC) on Proxmox.

- **One loop.** The Director runs one step at a time, saves, and sleeps until the next one. Only a step may call NovelAI, so two calls can never overlap.
- **Outbound connections only:** Discord REST, one Gateway session for the reader bot, and NovelAI. The control server listens on `127.0.0.1`. No inbound ports.
- **Live input with a safety net.** Messages arrive over the Gateway. After every reconnect, a REST read from the last seen message fills any gap.
- **State is one JSON file**, replaced atomically once per step. A corrupt file stops the service and is never overwritten.
- **A fresh install starts paused,** so nothing is posted until the owner says so.
- **Owner control from Discord.** `!chat pause`, `resume` and `status` work in one private channel, for the owner only. Everyone else is ignored without a reply.
- **Never guess.** If two channels share a name the content pack uses, groupchat refuses to start instead of picking one.
- **Configuration errors exit with code 78,** which systemd doesn't retry. Crashes and hung steps exit with 1, and it restarts them.

## Alternatives considered

- **One process per bot.** The request limit, turn-taking and the shared conversation all need one coordinator, which would have to be rebuilt between the processes.
- **Docker.** Inside an LXC it adds a daemon and nesting, and isolates nothing that systemd's sandboxing doesn't.
- **A database.** The state is one small document, read and written whole. Worth revisiting if long-term memory is added.

## Consequences

- The cast notices the owner within seconds.
- The core can be tested end to end with a fake Discord and a mock NovelAI.
- Everything depends on one machine, its power and its internet connection.
- The system journal contains chat content, so don't share the container.
