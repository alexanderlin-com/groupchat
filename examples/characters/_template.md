---
name: Firstname
pronouns: they/them
archetype: One-line role and age (e.g. Lighthouse Keeper, Mid 50s)
talkativeness: 0.5
double_text: 0.15
---

<!--
CHARACTER TEMPLATE. Files whose names start with "_" are skipped.

  1. Copy this file to characters/<id>.md in your content pack. The file name is the
     character's id: lowercase letters, digits and "_" (luna.md, mei_ling.md).
  2. Fill it in. Delete sections you don't need; empty ones are left out of the prompt.
  3. Create their Discord bot (permissions 68672, Message Content intent OFF) and add its token
     to groupchat's environment as BOT_TOKEN_<ID> (BOT_TOKEN_LUNA).
  4. Restart groupchat.

More front matter (optional, add between the --- lines above):
  aliases: lu, lulu          extra names they answer to (full and first name always work)
  keywords: telescope, tides words that point to them and nobody else; names of people and
                             places in # Life are picked up automatically
  pet_names: pal, chief      pet names they sometimes use for {{user}}
  online: 7-9, 18-24         hours they're around (default: always); "22-2" wraps midnight
  online_weekend: 10-2       Saturday and Sunday, if different
  verbosity: 0.3             0-1: how long their messages run (default 0, mostly short)
  enabled: false             bench them without deleting the card
  bot_token: BOT_TOKEN_X     only if the token isn't named BOT_TOKEN_<ID>

{{user}} is the server owner and {{char}} is this character. Use them instead of names, so the
card stays correct if a name changes.

Characters are adults, and cards are PG-13. Never put Discord IDs or tokens in a card.
-->

# Voice
<!-- Required. How they talk: rhythm, vocabulary, signature phrases. The other characters are
     shown only the first sentence, so make it work on its own. -->

# Worldview
<!-- What they believe and value, what they can't stand, and their blind spots. -->

# Dynamics
<!-- How they act in a group, in general. Specific people go under # Relationships. -->

# Relationships
<!-- One "## Name" per character they have real history with. Entries for characters who aren't
     in the cast are left out automatically. -->

# Toward the User
<!-- How they treat {{user}}. -->

# Appearance
<!-- Only sent when the chat is about looks, so they don't describe themselves unprompted. -->

# Life
<!-- Job, home, running storylines, with concrete names. This feeds their daily "Today:" note
     and gives them something to talk about. -->

# Schedule
<!-- Their routine, for flavor. `online:` above decides whether they're actually around. -->

# Texting style
<!-- How they type: length, punctuation, capitals, emoji. -->

# Channels
<!-- Optional. One "## #channel-name" per channel where they act differently. -->

# Example dialogue
<!-- The most important section: the model copies these lengths and this style. Write 6-10 lines
     as "{{char}}: message", mixing very short ones with longer ones. -->
