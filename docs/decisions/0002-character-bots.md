# 0002: One Discord bot per character

- **Date:** 2026-11-28
- **Status:** Accepted

## Context

Webhooks are the easy way to post under several names, but a webhook isn't a member of the server. It can't react, show a typing indicator or be @-mentioned, and it is tied to one channel.

A bot usually means a permanent Gateway connection. That connection is only needed to *receive* events and to show as online. Everything else works over Discord's REST API with just the token.

| | Webhook | Bot over REST | Bot with Gateway |
|---|---|---|---|
| Post in any channel it can see | No | Yes | Yes |
| Reactions, typing indicator | No | Yes | Yes |
| Can be @-mentioned, has a profile | No | Yes | Yes |
| Shows as online | No | No | Yes |
| Receives messages in real time | No | No | Yes |

## Decision

- **Each character is its own bot**, and posts over REST only.
- **One separate reader bot** receives messages. It is the only one with the Message Content intent and the only one with a Gateway connection.
- **Minimum permissions** for character bots: View Channel, Send Messages, Read Message History and Add Reactions (`68672`). No moderation permissions, and no Mention Everyone.
- **Every post is mention-safe.** `allowed_mentions` is `{ parse: [], users: [<owner>] }`, with `replied_user: false` on replies. A character can ping the owner on purpose, and nobody else at all.
- **Reactions cost nothing extra.** The model writes a tag such as `[react:💀]` in its message, and the engine turns it into a real reaction.
- **Bot user IDs are looked up from the tokens** at runtime, so they aren't configured anywhere.

## Consequences

- Characters have profiles, can be mentioned and replied to, and show "is typing...".
- A leaked character token can post as that character, but can't moderate the server.
- There is one token per character to look after.
- Character bots show as offline. Showing them online would take a Gateway connection for each one.
