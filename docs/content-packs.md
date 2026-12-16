# Content packs

A content pack is a folder that tells groupchat who lives in it: the characters, the channels they talk in, and the person they talk to. The engine contains none of this. It reads the folder named by `CONTENT_DIR` once, when it starts.

[examples/](../examples/) is a complete pack. To make your own, copy it to a folder outside this repository and edit it.

```
my-pack/
  pack.md               server name, time zone, sleep hours (optional)
  user.md               you, the server owner
  characters/
    otto.md             one file per character
  channels/
    general.md          one file per Discord channel (optional)
```

`README.md` files and files whose names start with `_` or `.` are skipped, so templates and notes can live next to the real files.

**Never put tokens or Discord IDs in a pack.** Those go in groupchat's environment (see [.env.example](../.env.example)), so a pack is safe to keep in its own git repository.

## How to

### Add a character

1. **Write the card.** Copy [examples/characters/_template.md](../examples/characters/_template.md) to `characters/<id>.md`. The file name is the character's id: lowercase letters, digits and `_`, such as `otto.md` or `mei_ling.md`.
2. **Create the bot** in the [Discord Developer Portal](https://discord.com/developers/applications). Give it the character's name and avatar, and leave the Message Content intent **off**. Invite it with permissions `68672` (View Channel, Send Messages, Read Message History, Add Reactions) and nothing more.
3. **Add its token** to groupchat's environment. The file name gives the variable name: `otto.md` uses `BOT_TOKEN_OTTO`, and `mei_ling.md` uses `BOT_TOKEN_MEI_LING`.
4. **Check the card**, then restart groupchat:
   ```bash
   npx tsx preview.ts --dry-run --content path/to/my-pack --speaker otto
   ```
   This prints the exact prompt the model would get, or names the file that needs fixing. It makes no API calls.

Nothing else needs to know about the bot: groupchat learns its Discord user ID from the token. If the token is missing, groupchat logs `Otto skipped: bot token BOT_TOKEN_OTTO is not set in the environment` and everyone else carries on.

### Edit, bench or remove a character

- **Edit:** change the card, then restart groupchat. There is no rebuild, and the conversation and pause state survive the restart.
- **Bench:** add `enabled: false` to the front matter. The character stops talking and disappears from everyone's prompts. Their bot stays in the server.
- **Remove:** delete the card. Their token can then be removed from the environment.
- **Rename the file:** the token variable follows the file name, so rename it too, or set `bot_token:` in the card to the old name.

### Add a channel

1. Create the channel in Discord. Its name must be unique in the server.
2. Copy [examples/channels/_template.md](../examples/channels/_template.md) to `channels/<name>.md`.
3. Give every character bot View Channel, Send Messages, Read Message History and Add Reactions there. The reader bot needs View Channel and Read Message History.
4. Restart groupchat.

## How files are written

Every file is Markdown with a front matter block of `key: value` lines at the top:

```markdown
---
name: Otto
archetype: Retired Ferry Captain (Late 60s)
---

# Voice
Dry, unhurried, and allergic to exclamation marks.
```

- Don't put comments on front matter lines: they become part of the value.
- A misspelled or unknown field stops groupchat at startup and names the file, so a typo can't silently leave you on a default.
- A section starts with a single `#`. Order doesn't matter, and empty sections are left out.
- `<!-- HTML comments -->` are removed, so use them for notes to yourself.
- **`{{user}}`** is replaced with the owner's name and **`{{char}}`** with the character's own name. Use them instead of typing the names, so cards stay correct if a name changes. A leading "The" is dropped when someone is addressed: "The Boss" becomes "Boss".

## pack.md

Optional, and so is every field. Text below the front matter is for people and isn't sent to the model.

| Field | Default | Meaning |
|---|---|---|
| `server_name` | not mentioned | The Discord server's name, as the characters know it |
| `time_zone` | `America/Los_Angeles` | IANA time zone for the clock, `online:` hours, sleep hours and the daily reset |
| `sleep_hours` | `2-8` | When groupchat slows down: `2-8`, `23-6`, `0-6, 13-14`, or `never` |

## user.md

The owner: the only person whose messages the characters see and answer. Required.

| Field | Default | Meaning |
|---|---|---|
| `name` | `{{user}}` | A name to use everywhere, or `{{user}}` for your live Discord server nickname |
| `pronouns` | `they/them` | `he/him`, `she/her` or `they/them` |

Every section is sent to the model with every message, so write it as how the cast sees you and leave out anything you don't want in a prompt. `# Description` is the usual main section.

## Character cards

### Front matter

| Field | Default | Meaning |
|---|---|---|
| `name` | required | Display name, also the label in the chat log |
| `id` | the file name | Optional; if set, it must match the file name |
| `archetype` | required | One-line role and age. The other characters see it too |
| `pronouns` | `they/them` | `he/him`, `she/her` or `they/them` |
| `aliases` | none | More names they answer to, comma-separated. Their full and first names always work |
| `keywords` | none | Words that point to this character and nobody else ("how's the dinghy?") |
| `pet_names` | none | What they sometimes call the owner |
| `talkativeness` | `0.5` | 0–1: how often they join in without being addressed |
| `double_text` | `0.15` | 0–1: chance of sending a second message right after their own |
| `verbosity` | `0` | 0–1: message length. 0 is mostly short lines, 0.9 is mostly long, multi-paragraph messages |
| `online` | always | Hours they're around, such as `7-9, 18-24`. The end isn't included, and `22-2` wraps past midnight |
| `online_weekend` | same as `online` | Hours for Saturday and Sunday |
| `enabled` | `true` | `false` benches them |
| `bot_token` | `BOT_TOKEN_<ID>` | The **name** of the variable holding their token, if it isn't the default. Never the token itself |

Invalid values stop groupchat at startup too, with the file and field named.

Choose aliases and keywords that don't turn up in ordinary chat. "cap" would summon someone every time you type "no cap".

### Sections

Every section is sent to the model under its own heading, including any you invent. These have a special role:

| Section | What it does |
|---|---|
| `# Voice` | **Required.** How they talk. The other characters are shown only its first sentence, so make that one work on its own |
| `# Example dialogue` | **The most important section:** the model copies these lengths and this style. Write 6–10 lines as `{{char}}: message`, mixing very short with longer |
| `# Toward the User` | How they treat the owner. What they *call* the owner is added automatically from the owner's name and `pet_names:` |
| `# Life` | Job, home, running storylines, with concrete names. Feeds their daily note (below), and its proper nouns become keywords automatically |
| `# Schedule` | Their routine, for flavor. `online:` is what decides whether they're around, so keep the two consistent |
| `# Relationships` | One `## Name` per character they have real history with. Left out while that character is benched or missing |
| `# Channels` | One `## #channel-name` per channel where they act differently. Only the current channel's entry is sent |
| `# Appearance` | Sent only when the chat is about looks, so they don't describe themselves unprompted |

`# Worldview`, `# Dynamics` and `# Texting style` are the other usual ones. Keep `# Dynamics` about groups in general, and name people only under `# Relationships`.

A card is sent with every message that character writes, so shorter is better.

## Channel files

| Field | Default | Meaning |
|---|---|---|
| `name` | the file name | The Discord channel's name, without `#` |
| `weight` | `1` | How often the cast starts conversations here on its own, compared with other channels. `0` is never, but they still answer if you post there |

Every section is sent to the model. `# Purpose` and `# Rules` are the usual two. What a channel is *for* goes here; how one character behaves in it goes in their card, under `# Channels`.

Channels are matched to Discord **by name**. If a file has no matching channel, groupchat logs a warning and skips it. If two Discord channels share a name a file uses, groupchat refuses to start, because it would have to guess. With no channel files at all, the cast uses `#general`.

Every channel is PG-13. The engine adds that rule to every prompt, so a channel's rules can be stricter but not looser.

## How groupchat uses a pack

- **Who answers you.** In order: anyone you name, @-mention or reply to; then whoever owns a keyword you used; then, unless you're clearly talking to everyone ("guys", "anyone"), a quick guess by the model. An offline character still answers when addressed, but briefly.
- **The cast addresses each other by name.** If Otto's line names Marisol and she's online, she's next in line to answer. Keywords only work for the owner's messages.
- **Daily note.** Once a day, the model writes a sentence or two for each character from `# Life`, `# Schedule` and `# Worldview` ("Today: ..."), and it stays in their prompt until the next day. A card with neither `# Life` nor `# Schedule` doesn't get one.

## When something's wrong

| You see | Fix |
|---|---|
| `Fatal: Content pack ...: <file>: ...` and exit code 78 | Fix the named file and restart. The service doesn't retry on its own |
| `Fatal: missing environment variables: CONTENT_DIR` | Set it to the pack's full path. `~` isn't expanded |
| `<Name> skipped: bot token ... is not set` | Add the token under that variable name, then restart |
| `Channel #x (channels/x.md) not found in Discord` | Create or rename the channel, or fix `name:` in the file |
| An edit has no effect | Restart groupchat. Packs are read only at startup |
