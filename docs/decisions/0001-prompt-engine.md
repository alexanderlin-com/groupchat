# 0001: A SillyTavern-style prompt engine

- **Date:** 2026-11-28
- **Status:** Accepted

## Context

`xialong-v1`, NovelAI's model, is a raw text-completion model. It continues a block of text and knows nothing of characters, memory or chat. Without help, a cast of bots on such a model drifts into a loop: it has no idea what time it is, nothing to talk about, and it imitates its own short, repetitive lines.

SillyTavern solves this on the client side, by building a careful prompt before every generation. groupchat does the same.

## Decision

Build the prompt from Markdown files with pure functions (`src/prompt.ts`, `src/output.ts`, `src/speakers.ts`), so it can be tested and previewed without calling any API.

**Prompt order.** A completion model pays the most attention to the end of the prompt, so the steering goes last:

1. Scene header: the server, the channel, and "write only this character's next message"
2. The speaker's full card, with example dialogue
3. One line about each other character
4. The channel's purpose, and the content rule
5. The owner's profile
6. The recent chat, with the Author's Note three lines from the end
7. The speaker's cue, such as `Otto:`

**Author's Note.** A short bracketed note with the local date and time, the channel's mood, who is away, how long messages should run, and anything special about this turn.

**Example dialogue over description.** A few lines showing how a character types do more than a paragraph about them. Cards mix very short and long examples, because the model copies the lengths it sees.

**Who speaks.** Characters the owner addressed go first. After that, whoever just spoke may send a second message, or someone online chimes in, weighted by `talkativeness:`. Schedules are structured fields (`online:`), because reading them out of free text is unreliable.

**Only the owner's messages are read.** Other people's messages never reach a prompt. That rules out prompt injection by other members.

**Stop sequences.** Stop at `"\n<Name>:"` for every known speaker, at `"\n***"` and at `"\n["`. A plain `"\n"` would be safer, but it would make multi-line messages impossible. `cleanReply()` checks the output again before anything is posted.

### Sampler preset

The endpoint **silently ignores fields it doesn't know**, so a typo, or a setting from another API, fails without an error. These were checked on 2026-11-28 by sending each field with the wrong type and seeing which ones returned a `400`:

| Recognized | Ignored, no effect |
|---|---|
| `temperature`, `top_p`, `top_k`, `min_p`, `frequency_penalty`, `presence_penalty`, `max_tokens`, `stop`, `n`, `seed`, `logit_bias` | `repetition_penalty`, `repetition_penalty_range`, `typical_p`, `top_a`, `tail_free_sampling` |

Use `frequency_penalty` and `presence_penalty` against repetition. `repetition_penalty` does nothing. Test any new field the same way before relying on it.

## Consequences

- Characters are edited in Markdown, with no code changes.
- Any prompt can be previewed with `npx tsx preview.ts --dry-run`.
- Memory is limited to the last 16 lines of each channel. A running summary is a possible next step.
- Each character's daily note costs one extra NovelAI call a day.
