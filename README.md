# chatgpt-rpc

Discord Rich Presence for **ChatGPT** — the desktop app (ChatGPT.exe) and the Codex CLI.
While ChatGPT is thinking, working through a tool or sitting idle, your Discord profile shows
**"Playing ChatGPT"** with the live model, project, tool, context fill, tokens and plan usage —
with ChatGPT icons instead of the claude-rpc crab.

It is a small, dependency-free port of [rar-file/claude-rpc](https://github.com/rar-file/claude-rpc):
same idea, same zero-dependency Discord IPC client, but driven by the session files ChatGPT and
Codex already write under `~/.codex/sessions` instead of Claude Code hooks.

## What you get

On Discord, a card that follows what ChatGPT is doing:

| Status | Line 1 | Line 2 | Icon |
| --- | --- | --- | --- |
| Thinking | `Thinking in ROBLOX` | `GPT-6.3 Astra · xhigh reasoning` | dark tile, blossom + typing dots (animated) |
| Working | `Working in ROBLOX` | `GPT-6.3 Astra · Roblox_Studio · multi_edit` | green tile, blossom pulsing (animated) |
| Idle | rotates every 12 s: `Idle in <project>` → `Usage · 4% of 5h left` → `This chat · 424.1M tokens` | model / weekly limits / context fill | dark tile, muted blossom |

- The timer counts from the start of the current turn (`Working for 4:12`), so it reads as "this turn".
- The hover text on the icon carries the rest: effort, `% context`, tokens in this chat, plan limits.
- When no session has written anything for `staleMin` minutes (default 10), the card clears itself.
- A subagent or guardian-review thread never replaces your own chat on the card.

## Requirements

- Node.js 18 or newer (no dependencies to install)
- The Discord **desktop** app (the browser version cannot show Rich Presence)
- ChatGPT desktop app (Store package `OpenAI.Codex`, runs as `ChatGPT.exe`) and/or the Codex CLI —
  they write the same session files

## Install

One command:

```bash
npx chatgpt-rpc@latest setup
```

That is the whole install, the same way `npx claude-rpc@latest setup` works: it promotes itself to a
global `npm install -g chatgpt-rpc` (so nothing points into npx's evictable cache), writes
`~/.chatgpt-rpc/config.json`, adds an autostart entry (Windows `Run` key, macOS LaunchAgent, Linux
systemd user unit), registers the **`chatgpt-rpc` MCP server with Codex**
(`codex mcp add chatgpt-rpc -- node …/bin/chatgpt-rpc.js mcp`), and starts the background daemon. Then open
ChatGPT. After that the card and the MCP tools are just there.

| Other ways | |
| --- | --- |
| Already global | `npm install -g chatgpt-rpc && chatgpt-rpc setup` |
| From this checkout | `node bin/chatgpt-rpc.js setup` |
| No autostart | `npx chatgpt-rpc@latest setup --no-autostart` |

```bash
chatgpt-rpc start | stop | restart | status
```

## Commands

| Command | What it does |
| --- | --- |
| `setup [--no-autostart]` | Install (globally when run via npx), write config, add autostart, register the Codex MCP server, start the daemon |
| `start` / `stop` / `restart` | Control the background daemon (`stop` clears the Discord card) |
| `status` | Daemon, Discord connection, live session and the exact card text |
| `preview` | Print the activity JSON that would be sent right now |
| `private [on\|off]` | Hide project folder names on the card |
| `mcp` | Run the MCP server on stdio (Codex launches this for you) |
| `doctor` | Check Node, config, `~/.codex`, Discord IPC, daemon, autostart, MCP registration |
| `uninstall [--purge]` | Stop the daemon, remove autostart and the Codex MCP entry; `--purge` also deletes `~/.chatgpt-rpc` |

State, logs and config live in `~/.chatgpt-rpc/` (`config.json`, `daemon.log`, `state.json`).
Set `CHATGPT_RPC_HOME` to use a different folder, `CODEX_HOME` if your Codex data is elsewhere.

## MCP server

`setup` adds a stdio MCP server named `chatgpt-rpc` to Codex, so inside a ChatGPT/Codex chat you can
just ask things like *"how much of my 5h limit is left?"* or *"what did I work on today?"*:

```bash
codex mcp list                 # chatgpt-rpc should be listed
codex mcp remove chatgpt-rpc   # to unregister by hand (uninstall does it too)
```

It reads only local files (`~/.codex/sessions`, `session_index.jsonl`, `state_5.sqlite`):

| Tool | Answers |
| --- | --- |
| `get_current_session` | What the Discord card shows right now: status, model, effort, project, tool, context fill, tokens, plan limits |
| `get_plan_usage` | Latest 5-hour and weekly used %, reset times, plan type, and how fresh the snapshot is |
| `get_recent_threads` | Recent thread names and when they were last updated (`limit` arg) |
| `get_lifetime_stats` | All-time threads, tokens, active days, today / last 7 days, top projects and model split (needs Node 22.5+ for `node:sqlite`) |

Run it by hand with `chatgpt-rpc mcp` (newline-delimited JSON-RPC over stdin/stdout).

## Configuration — `~/.chatgpt-rpc/config.json`

Everything is optional; missing keys fall back to the defaults (`config.example.json`).

| Key | Default | Meaning |
| --- | --- | --- |
| `clientId` | `1586851435625320598` | Discord application ID for the local RPC handshake — the `chatgpt-rpc` app, whose icon is the ChatGPT badge in voice chats |
| `appName` | `ChatGPT` | The name Discord prints after "Playing" |
| `private` | `false` | Hide project folder names |
| `showElapsed` | `true` | Show the turn timer |
| `staleMin` | `10` | Minutes without session activity before the card clears |
| `rotationMs` | `12000` | How often the idle card cycles its info frames |
| `pollMs` | `2000` | How often the daemon checks for new session output |
| `buttons` | `Open ChatGPT →` | Up to two link buttons (`{ "label", "url" }`) |
| `images.idle` / `.thinking` / `.working` | raw GitHub URLs of `assets/` | Icons for each state — any `https://` image URL or Discord app asset key |
| `minWriteGapMs`, `maxWritesPerWindow`, `writeWindowMs`, `keepaliveSec` | `4000`, `4`, `20000`, `60` | Discord write pacing — leave alone unless you know why |

The `name` field of the activity is what Discord shows next to "Playing", so any valid application
ID works. Point `clientId` at your own Discord application if you want the card and the voice-chat
badge to belong to it (see below).

## Icons

`assets/` holds the ChatGPT icons used by the default config:

| File | Used for |
| --- | --- |
| `chatgpt-idle.gif` | idle - breathing blossom with drifting z's, 12 frames |
| `chatgpt-idle.png` | first frame of the idle animation (static fallback) |
| `chatgpt-thinking.gif` | thinking — blossom with three typing dots, 6 frames |
| `chatgpt-working.gif` | working — blossom pulsing on ChatGPT green, 12 frames |
| `chatgpt-app-icon.png` | 512×512 app icon for the Discord application (the badge in voice chats) |

They are generated by `node scripts/make-icons.mjs` (needs Edge/Chrome for one headless
rasterisation pass, nothing else) from the OpenAI blossom glyph in `assets/openai.svg`.
The defaults point at the copies in this repository's `assets/` folder, which Discord fetches
when it renders the card.

To swap the art: change `images.*` in `config.json` to your own `https://` URLs, or upload the PNG/GIF
files as Rich Presence art assets on your own Discord application and use the asset keys as values.
The blossom and the ChatGPT name are OpenAI trademarks; these icons are a personal fan-made status
set and this project is not affiliated with OpenAI or Discord.

### The voice-chat icon

The icon Discord shows next to your name in a voice channel is the **Discord application's own
icon** — it comes from the application behind `clientId`, not from `images.*`. The default
`clientId` is the `chatgpt-rpc` Discord application, which carries `assets/chatgpt-app-icon.png`
(white blossom on ChatGPT green), so that badge is a ChatGPT icon out of the box.

To use your own application instead (e.g. a different icon or app name):

1. Open <https://discord.com/developers/applications> → **New Application** (the card text still
   comes from `appName`, whatever you name the app).
2. Upload `assets/chatgpt-app-icon.png` (512×512, full-bleed so it crops cleanly to a circle) as the
   **App Icon** and save.
3. Put the **Application ID** in `clientId` in `~/.chatgpt-rpc/config.json`.
4. `chatgpt-rpc restart`.

Discord can take a few minutes to refresh the icon everywhere after you change it.

## How it works

1. ChatGPT desktop and Codex CLI append every turn to `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`:
   `session_meta`, then per turn `task_started`, tool/reasoning/token events, `task_complete`.
2. The daemon keeps one open view per fresh rollout: it reads the tail of the file backwards until it
   finds the last turn boundary, then only reads bytes appended since the previous poll.
3. That state becomes a Discord activity (`src/presence.js`) — status, project, model, tool, context,
   tokens, plan limits — and goes over Discord's local IPC socket (`src/discord-ipc.js`) with the write
   pacing Discord requires (≤4 writes per 20 s).
4. No hooks are installed into ChatGPT or Codex, and nothing is uploaded anywhere.

## Privacy

- Everything is read locally from `~/.codex/sessions`; only the newest user thread is read, and only
  its tail.
- The card text goes to your own Discord desktop client over the local IPC socket. Turn on
  `private` (`chatgpt-rpc private on`) to keep project folder names off it.
- No telemetry, no accounts, no network requests from the daemon.
- The only external requests in the whole setup are Discord fetching the icon URLs to draw your card.

## Limitations

- Covers the **ChatGPT desktop app** and **Codex CLI** (anything that writes Codex rollouts). It does
  not watch `chatgpt.com` in a browser — a browser tab writes no local session files.
- The card shows activity from the last 10 minutes by default; older chats are not listed.
- Windows, macOS and Linux autostart entries are implemented. Windows and Linux (Node 24, Debian
  container: CLI setup/uninstall and the daemon end-to-end) were exercised; the macOS LaunchAgent
  was not.

## Credits & license

MIT. The Discord IPC client, write pacing, reconnect logic and the general design come from
[rar-file/claude-rpc](https://github.com/rar-file/claude-rpc) (MIT © rar-file). The blossom glyph is
from [Simple Icons](https://simpleicons.org) (CC0 metadata; the mark itself is OpenAI's).
