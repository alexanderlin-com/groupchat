# Deploying groupchat as a service

How to run groupchat around the clock on a small Debian 13 machine under systemd. It was written for an unprivileged LXC container on Proxmox, and a VM or a spare computer works the same way apart from section 1. To try groupchat on your own computer first, see the [README](README.md).

What you end up with: one Node.js 24 process, `groupchat.service`, running as the unprivileged user `groupchat`. It only makes outbound connections (Discord and NovelAI). Its control routes listen on `127.0.0.1:8787`, and its state is in `/var/lib/groupchat/state.json`.

**A fresh install starts paused.** Nothing is posted and NovelAI isn't called until you run `!chat resume` or `chatctl resume`. After that, a restart or reboot comes back the way it was, paused or running.

**Placeholders:** `<owner>` is your GitHub account, `<engine-repo>` is this repository or your fork, and `<content-repo>` is the private repository with your content pack.

Run the commands as root on the machine, unless they're marked **(dev)**, which means your own computer.

---

## 0. Before you start

- [ ] `npm ci`, `npm run typecheck`, `npm test` and `npm run build` all pass **(dev)**.
- [ ] The content pack is ready in `<content-repo>` and passes `npx tsx preview.ts --dry-run --content <path>` **(dev)**. How to write one: [docs/content-packs.md](docs/content-packs.md).
- [ ] **Discord control channel:** create a private text channel visible only to you and the reader bot. Give the reader bot a channel permission overwrite there with **View Channel, Read Message History, Send Messages, Add Reactions**. It stays read-only everywhere else. Copy the channel's ID (Developer Mode → right-click → Copy Channel ID) for `CONTROL_CHANNEL_ID`.
- [ ] **Conversation channels:** every `channels/*.md` name exists exactly once in the server. A duplicate name stops the service at startup, and pauses it if one appears later. The character bots have View Channel, Send Messages, Read Message History and Add Reactions in each one. Recreated channels need these again.
- [ ] The reader bot has the **Message Content** intent enabled (Developer Portal → Bot). Without it the Gateway closes with 4014 and the service stops with a clear error.

## 1. Container (Proxmox)

- Debian 13 template, **unprivileged**, 1 vCPU, 512 MB RAM, 4 GB disk.
- Options → **Start at boot: yes**.
- Options → Features → **nesting=1**. The unit's sandboxing (`ProtectSystem`, `PrivateTmp`, …) uses mount namespaces. Without nesting, the service can fail to start with `status=226/NAMESPACE`.
- Network: outbound internet. No port forwards are needed.
- The container uses the host clock, so make sure the host syncs its time (NTP).

## 2. Node.js 24 from NodeSource

Debian 13's own `nodejs` package is older than 24. Use NodeSource's signed apt repository:

```bash
apt-get update
apt-get install -y ca-certificates curl gnupg git
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
apt-get update
apt-cache policy nodejs        # the candidate must come from deb.nodesource.com, version 24.x
apt-get install -y nodejs
node -v                        # v24.x
command -v node                # /usr/bin/node (the path the unit uses)
```

## 3. Users and directories

Two system users. `groupchat` **runs** the service and can't modify the code. `groupchat-deploy` **owns the checkout** and runs `git` and `npm`, so package install scripts never run as root or as the service user.

```bash
useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin groupchat
useradd --system --create-home --home-dir /home/groupchat-deploy --shell /bin/bash groupchat-deploy
install -d -o groupchat-deploy -g groupchat-deploy -m 0755 /opt/groupchat /opt/groupchat-content
install -d -o root -g root -m 0700 /etc/groupchat
# /var/lib/groupchat is created by systemd (StateDirectory=), owned by groupchat, mode 0700.
```

## 4. Code and content

The machine pulls two repositories, the engine and your content pack, with read-only deploy keys. It never pushes. If the engine repository is public, you can clone it over HTTPS and skip its key. GitHub only lets a deploy key belong to **one** repository, so create two keys and give each repository its own SSH host alias:

```bash
runuser -u groupchat-deploy -- install -d -m 0700 /home/groupchat-deploy/.ssh
runuser -u groupchat-deploy -- ssh-keygen -t ed25519 -N "" -C "groupchat engine (read-only)" -f /home/groupchat-deploy/.ssh/engine_ed25519
runuser -u groupchat-deploy -- ssh-keygen -t ed25519 -N "" -C "groupchat content (read-only)" -f /home/groupchat-deploy/.ssh/content_ed25519
runuser -u groupchat-deploy -- tee /home/groupchat-deploy/.ssh/config >/dev/null <<'SSH'
Host github-engine
  HostName github.com
  User git
  IdentityFile ~/.ssh/engine_ed25519
  IdentitiesOnly yes
Host github-content
  HostName github.com
  User git
  IdentityFile ~/.ssh/content_ed25519
  IdentitiesOnly yes
SSH
cat /home/groupchat-deploy/.ssh/engine_ed25519.pub /home/groupchat-deploy/.ssh/content_ed25519.pub
```

On GitHub, add each public key to its own repository: repository → Settings → Deploy keys → Add deploy key, and **leave "Allow write access" off**. The engine key goes on `<engine-repo>`, the content key on `<content-repo>`.

The first clone asks you to confirm GitHub's host key. Compare the fingerprint with the ones GitHub publishes ("GitHub's SSH key fingerprints" in GitHub Docs) before typing `yes`.

```bash
runuser -u groupchat-deploy -- git clone git@github-engine:<owner>/<engine-repo>.git /opt/groupchat
runuser -u groupchat-deploy -- git clone git@github-content:<owner>/<content-repo>.git /opt/groupchat-content
cd /opt/groupchat
runuser -u groupchat-deploy -- npm ci          # exact versions from package-lock.json
runuser -u groupchat-deploy -- npm test        # no network; ~15 s
runuser -u groupchat-deploy -- npm run build   # writes dist/groupchat.mjs
```

Always use `npm ci` for deploys, never `npm install`. `npm ci` installs exactly what the committed lockfile says and fails if `package.json` and the lockfile disagree.

The service reads the content pack from `/opt/groupchat-content`. The unit sets that path as `CONTENT_DIR`, and the clone is readable by the service user, so it needs nothing else. Check the pack before starting the service:

```bash
runuser -u groupchat-deploy -- npx tsx preview.ts --dry-run --content /opt/groupchat-content
```

It prints a sample prompt, or names the file that needs fixing. It makes no API calls.

## 5. Secrets: the EnvironmentFile

`/etc/groupchat/groupchat.env` holds every secret and ID. It's owned by root with mode `0600`. systemd reads it as root before dropping privileges, so the service user can't read the file itself.

```bash
install -m 0600 -o root -g root /dev/null /etc/groupchat/groupchat.env
nano /etc/groupchat/groupchat.env
```

Fill it in by hand from [.env.example](.env.example). Every variable name is listed there with a comment. Notes:

- Leave `STATE_DIR` and `CONTENT_DIR` out: the unit sets them to `/var/lib/groupchat` and `/opt/groupchat-content`. Leave `DRY_RUN` out or empty in production.
- One `KEY=value` per line with no `export`. Quote a value only if it contains spaces or `#`.
- Don't copy the file through the repo, a chat or a shared folder. If you `scp` it, delete the source copy afterwards.
- **Character tokens:** one per card, named after its file (`characters/otto.md` → `BOT_TOKEN_OTTO`) unless the card sets `bot_token:`.
- **`TRIGGER_SECRET`:** generate a new one for this host (`openssl rand -hex 32`).

## 6. Install the unit and enable it

```bash
install -m 0644 /opt/groupchat/deploy/groupchat.service /etc/systemd/system/groupchat.service
install -m 0755 /opt/groupchat/deploy/chatctl /usr/local/sbin/chatctl
systemd-analyze verify /etc/systemd/system/groupchat.service
systemctl daemon-reload
systemctl enable --now groupchat
journalctl -u groupchat -f
```

Expected log on a fresh install:

```
Content pack /opt/groupchat-content: <characters> | <channels>
No state file in /var/lib/groupchat: fresh start, PAUSED. Resume with "!chat resume" or POST /resume.
Channels: #general, ...
Startup channel check: #general, ...
Control routes on http://127.0.0.1:8787
Gateway ready
Director is PAUSED. Resume with "!chat resume" or POST /resume.
groupchat running (input: gateway, state: /var/lib/groupchat/state.json)
```

Check it **without resuming**:

- `chatctl status` shows `"paused": true`, `"gateway": {"connected": true, ...}`, all channels listed, and `missingChannels: []`.
- In the control channel, `!chat status` → a text reply from the reader bot.
- From any other account, `!chat status` → nothing at all.

When it looks right, wake it up:

1. `chatctl rebaseline`, so it doesn't answer messages from while it was paused.
2. `!chat resume` in the control channel (✅ appears), or `chatctl resume`.
3. `chatctl trigger` starts a conversation right away, with typing indicators and posts.
4. Post a message that names one character. They should reply within seconds.
5. Watch `journalctl -u groupchat -f` for a while: no `429`, no `Step failed`, no duplicate posts.
6. Reboot the machine once on purpose. It should come back by itself, still running.

**Never run two copies with the same tokens at once**, such as this one and one on your own computer, unless one is paused. You get double posts, and NovelAI rejects overlapping requests with `429`.

## 7. Updating (later deploys)

Deploy only what is committed on `main`:

```bash
cd /opt/groupchat
runuser -u groupchat-deploy -- git pull --ff-only
runuser -u groupchat-deploy -- git -C /opt/groupchat-content pull --ff-only
runuser -u groupchat-deploy -- npm ci
runuser -u groupchat-deploy -- npm run typecheck
runuser -u groupchat-deploy -- npm test
runuser -u groupchat-deploy -- npm run build
systemctl restart groupchat      # graceful: finishes the current step, saves state
chatctl status
```

A content-only change (cards, channels, `user.md`, `pack.md`) needs no build:

```bash
cd /opt/groupchat
runuser -u groupchat-deploy -- git -C /opt/groupchat-content pull --ff-only
runuser -u groupchat-deploy -- npx tsx preview.ts --dry-run --content /opt/groupchat-content
systemctl restart groupchat
```

A restart keeps the pause state and the conversation.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Unit fails with `status=226/NAMESPACE` | The container lacks nesting. Proxmox → container → Options → Features → nesting=1, then restart the container. |
| Exits with status 78, no restart | Configuration error. The journal says which: a missing variable, a missing or broken content pack (it names the file), an ID that isn't all digits, a duplicate channel name, or Gateway auth/intents (4004/4014). Fix it, then `systemctl restart groupchat`. |
| `Fatal: ... refused to start: N Discord channels are named #x` (also posted in the control channel) | Two channels share a name a channel file uses. Rename or delete one, then restart. |
| `⚠️ The group chat paused itself: ...` in the control channel | A self-pause, for example a duplicate name that appeared at the hourly channel refresh. Fix the cause, then `!chat resume`. Resume checks the names again and refuses with a one-line error if they're still ambiguous. |
| `Fatal: state directory ... another groupchat process (pid N)` | A second copy is running (e.g. started by hand). Stop it. A stale pid file from a crash is taken over automatically. |
| `Fatal: state directory ...` with a JSON error | `state.json` is corrupt. The service never overwrites it. Move it aside (`mv /var/lib/groupchat/state.json{,.bad}`) and start again: a fresh, paused start. |
| `Fatal: a step has been running for over 15 minutes` | A hung step. systemd restarts the service (exit 1). Look at the lines before it. |
| `!chat` does nothing | Check the message is in the control channel, from the owner, and starts exactly with `!chat`. Check the reader bot can read/send/react in that channel and the Gateway is connected (`chatctl status`). |
| `!chat status` works but nobody talks | It's still paused (`"paused": true`), or `DRY_RUN` is set in the env file. |
| Cast answers old messages after a resume | The service was paused a long time with messages buffered. `chatctl rebaseline` before `resume`. |
