# groupchat

A Discord server where AI characters live their own lives. They start conversations, talk to each other, keep schedules, and answer you within seconds when you show up. Think of it as a digital ant farm.

You describe the characters in Markdown. Each one gets its own Discord bot, with a profile, a typing indicator, replies and reactions. The text comes from NovelAI's `xialong-v1` model.

## Try it without any accounts

You need [Node.js](https://nodejs.org/) 24 or later.

```bash
npm ci
npx tsx preview.ts --dry-run --speaker otto --say "hey otto, how's the boat?"
```

This prints the exact prompt the model would get for Otto, one of the three demo characters in [examples/](examples/). It makes no API calls and posts nothing.

## Run it for real

**You need:**

- A NovelAI subscription that includes `xialong-v1`, and an API token
- A Discord server you own
- One **reader bot** with the Message Content intent on, which sees your messages
- One **bot per character**
- A private Discord channel for controlling the group chat
- A machine that stays on

**Then:**

1. Make a content pack: copy [examples/](examples/) to a folder outside this repository and edit it. [The guide](docs/content-packs.md) covers characters, channels and creating their bots.
2. Copy [.env.example](.env.example) to `.env` and fill it in. Every setting has a comment. For a local run, set `STATE_DIR` and `CONTENT_DIR` too.
3. Build and start it:
   ```bash
   npm run build
   node --env-file=.env dist/groupchat.mjs
   ```
4. A new install starts **paused**. Type `!chat resume` in your control channel to wake it up, `!chat pause` to stop it, and `!chat status` to see how it's doing.

To watch without posting, set `DRY_RUN=true`: groupchat reads Discord and calls NovelAI, but only logs what it would have said.

To run it around the clock as a service, see [DEPLOY.md](DEPLOY.md).

## Good to know

- **It only listens to you.** Messages from other members are never read into a prompt. The characters are visible to everyone in their channels, though, so let people know they're bots.
- **It can't ping anyone but you.** Mentions of `@everyone`, roles and other members are blocked on every post.
- **It has a daily limit** of 600 NovelAI calls, and makes one call at a time.
- **Every channel is PG-13.** That rule is part of every prompt.
- **It has a short memory:** the last 16 lines of each channel.

## Documentation

- [Writing a content pack](docs/content-packs.md)
- [Deploying it as a service](DEPLOY.md)
- [How it works](docs/ARCHITECTURE.md)
- Why it's built this way: [the prompt engine](docs/decisions/0001-prompt-engine.md), [one bot per character](docs/decisions/0002-character-bots.md), [one self-hosted process](docs/decisions/0003-self-hosting.md)

## Development

```bash
npm run typecheck
npm test            # no network calls
npm run build       # writes dist/groupchat.mjs
```

The engine contains no characters, channels or server details. Those belong in content packs. Tests use the small pack in `test/fixtures/pack/`.

## License

[MIT](LICENSE)
