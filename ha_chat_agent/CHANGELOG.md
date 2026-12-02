# Changelog

## 0.7.0

- Prebuilt images: `config.yaml` now has `image: ghcr.io/xangin/ha-chat-agent`. Home Assistant downloads the tested amd64/aarch64 image from GHCR instead of building it locally, so installs and updates are faster and **HA backups no longer contain the ~460 MB app image** (only the App's data, ≈30 MB). Same approach as line-oa-ha-addon.
- Published at https://github.com/xangin/ha-chat-agent (also usable as an App repository).

## 0.6.19

- MCP panel shows **資源**: memory actually in use (server / Codex), CPU, the add-on's data on disk and how many chats Codex has loaded.
- A chat that is closed (15 min idle, deleted, failed) now tells Codex to unload its thread (`thread/unsubscribe`), so Codex memory no longer grows with every chat used since the last restart. The next message resumes it from disk.

## 0.6.18

- Codex is started with the lockdown switches as process-wide `-c` overrides too. Per-chat config alone did not stop Codex from syncing its plugin marketplace into /data/home/.codex at every start (≈55–80 MB, thousands of files, plus the download). Leftover `plugins` and `.tmp` caches are removed at startup.

## 0.6.17

- Read-only diagnostics endpoint `GET api/diag/resources`: per-process memory/CPU inside the container and disk use under /data (names and numbers only). AppArmor: the add-on (not Codex) may list /proc and read its own container's process stats.

## 0.6.13

- Notifications only when you are not looking: the panel reports which chat is open while the page is visible. Approval / done / error notifications are skipped for a chat you have open on screen; if you leave (switch app, lock the phone, other chat, close the tab) while a card is still waiting, the approval notification is sent after 5 seconds; opening the chat dismisses its notifications (the first visit after a restart also clears ones sent before the restart).

## 0.6.11

- Chat titles are written by the AI after the first reply (short zh-Hant title instead of your first sentence). Runs on a separate throw-away Codex thread with no tools and low effort; a title you renamed yourself is never replaced. If it fails, the first-sentence title stays.

## 0.6.10

- Diffs in replies are coloured: ```diff blocks (or any block with an @@ hunk header) show added lines green and removed lines red, like the diff cards. Stronger diff colours in both themes.
- Fix: the restore-point diff collapsed to one line in the MCP panel, and diff lines could run side by side; each line is now its own full-width row.
- Animated working indicator instead of "…": bouncing dots, a shimmering label (思考中／正在查詢 Home Assistant／等待你核准) and elapsed seconds.

## 0.6.8

- Reasoning effort shown in Chinese (最低／低／中／高／極高).
- Model menu has two targets: 這個對話 and 新對話預設. The default chosen in the UI is applied to every new chat (overrides the add-on options `model` / `effort`); Codex's own default model is named.

## 0.6.7

- Chat follows new messages and streaming replies (auto-scroll to the bottom while you are near it; sending always jumps to the bottom; opening a chat starts at the latest message; stays visible when the phone keyboard opens).

## 0.6.6

- Same as 0.6.5 (version bump to verify cached rebuilds).

## 0.6.5

- Faster updates: Dockerfile layers reordered (system packages and node_modules stay cached; the version arg moved to the end) and package.json no longer changes per release.

## 0.6.4

- Fix: on a fresh install Codex could not start ("failed to migrate state DB … unable to open database file"): SQLite chose /var/tmp, which the AppArmor profile blocked. Codex now gets TMPDIR/SQLITE_TMPDIR=/data/home/.tmp; /var/tmp is also allowed.

## 0.6.3

- `mcp_url` pasted with the app slug as host (81f33d0f_ha_mcp) is corrected to the hostname (81f33d0f-ha-mcp).
- When the Codex app-server exits with an error, its last stderr lines are logged at warning level.

## 0.6.2

- MQTT: the "current model" sensor is removed (an empty retained config deletes it from HA).
- Default shortcuts put their text into the input box instead of sending (existing defaults migrated once).
- HA-MCP panel no longer repeats the quota (it stays in the AI account panel).

## 0.6.1

- Quota shown as what is left (chip shows the window closest to running out; usage bars and the quota notification too).
- Shortcut editor no longer wider than a phone screen.

## 0.6.0

- Visual refresh: navy dark theme with a blue gradient accent; toolbar with model chip and quota chip (colour by usage); welcome screen with greeting and shortcut suggestion cards; rounded input box (attach inside, gradient send button) with chat mode and shortcuts below.

## 0.5.1

- Header pill renamed HA → MCP.
- Tool calls are no longer shown in the chat (only replies, approval cards, change summaries and in-doubt results).

## 0.5.0

- Per-chat modes next to the input box: ⚡ Auto (default: controls and config changes run, only high-risk asks), ⏩ Bypass (nothing asks), ✋ Ask (every change asks), 📝 Plan (read-only, proposes a plan). Switching approves waiting cards the new mode allows. New option `default_chat_mode`; `permission_mode: read_only` stays a ceiling.
- Header: three coloured dots replaced by labelled pills (AI ✓ / HA ✓; live-connection pill only when offline).

## 0.4.1 (M2–M8, unreleased)

- HA-MCP client (Streamable HTTP, SSE fallback, reconnect, tools/list_changed, schema-change detection).
- Built-in tool server inside the add-on (the only MCP server Codex sees): policy tiers R/C/W/H/X, approval cards bound to session + exact arguments, session grants for the same targets, maintenance whitelist, audit log, output truncation and redaction.
- Codex's own shell, patch, browser, computer-use, plugin and sub-agent tools are switched off.
- HA config folder mounted again: config_list/read/search/edit/restore with path policy (secrets, .storage, keys, symlink escapes refused), preview / write & validate / apply & reload, real HA config check, automatic revert on failure, checkpoints, concurrent-edit protection, restart guard.
- AppArmor in enforce mode; startup self-test with a probe running in the Codex child profile.
- In-doubt tracking for HA calls interrupted by a crash; HA persistent notifications (waiting for approval, error, optional done, quota threshold).
- Model picker (dynamic model/list), per-session model and reasoning effort from the next turn.
- Shortcuts (shared, validated, {{input}}/{{date}}/{{time}}, import/export).
- Photos and videos: client-side image compression, chunked resumable uploads, magic-byte checks, ffmpeg frame sampling (scene + interval) with timestamps.
- MQTT Discovery sensors (5 h / weekly Codex quota, today's tokens, task, model, HA-MCP state, logged in) via the existing Mosquitto.
- s6 user bundle moved to user-bundles.d.

## 0.2.1 (M1, unreleased)

- Fix: sending a message did nothing when HA is opened over plain http (not a secure context, so `crypto.randomUUID` is missing). The message id now falls back to `crypto.getRandomValues`, and copying the login code falls back to a hidden textarea.

## 0.2.0 (M1, Codex engine, unreleased)

- Switched the AI engine from Claude Code to the official OpenAI Codex `codex app-server` (0.172.0). The Claude Code native binary needs SSE4.2 and cannot run on Proxmox `kvm64` VMs; Codex is a static musl Rust binary that runs there.
- ChatGPT device-code sign-in (`account/login/start` chatgptDeviceCode); `auth_mode` none / chatgpt / api_key with mismatch detection and no automatic switching.
- Every Codex approval request (commands, file changes, MCP elicitation) is refused in M1 and shown in the chat.
- Models listed dynamically from `model/list`; rate limits read from `account/rateLimits/read`.
- HA config folder no longer mounted in M1.

## 0.1.0 (M1, Claude engine, superseded)

- Add-on skeleton, Ingress, sessions, event store, Preact UI, Claude Code via Agent SDK.
