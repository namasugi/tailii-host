<p align="right">English / <a href="README.ja.md">日本語</a></p>

<p align="center">
  <img src="https://raw.githubusercontent.com/namasugi/tailii-host/main/assets/tailii-logo.png" alt="Tailii" width="480">
</p>

<h1 align="center">tailii-host</h1>

<p align="center">
  Host daemon and CLI for controlling Claude Code, Codex, and Antigravity sessions from Tailii clients
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tailii-host"><img src="https://img.shields.io/npm/v/tailii-host" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license MIT"></a>
</p>

`tailii-host` runs on your macOS or Linux machine, manages coding agent sessions (Claude Code, OpenAI Codex, and Antigravity), and bridges them to the browser client ([`tailii-web`](https://github.com/namasugi/tailii-web)), the Tailii iOS app (not yet released), or scripts and AI agents over the CLI. Both `tailii` and `tailii-host` invoke the same binary.

## Quick start

The client available today is the web client, [`tailii-web`](https://github.com/namasugi/tailii-web). Run the following on your host machine and open the printed URL in your browser.

```sh
npx tailii-host web
```

On first run, this installs `tailii-web` into `~/.tailii/web` and serves the UI on `http://127.0.0.1:47832/`. It runs on the same machine as the host, so no pairing is needed. Pass `--port <number>` to use a different port.

See the tailii-web repository for the feature list, architecture, and options.

- Repository: <https://github.com/namasugi/tailii-web>
- npm: <https://www.npmjs.com/package/tailii-web>

### Run in the background

```sh
npx tailii-host web --bg      # start in the background (same as -d)
npx tailii-host web status    # check whether it is running and show the URL
npx tailii-host web stop      # stop it
```

### Open from another device

The server listens only on `127.0.0.1`. To open it from a phone or another computer, use Tailscale: run the following on the host and open the printed `https://<machine>.<tailnet>.ts.net/` URL.

```sh
tailscale serve --bg http://127.0.0.1:47832
```

### Web client updates

The web client updates itself. A new version is swapped in when you start `web`, and while it is running whenever no browser is connected. If a new version appears while a browser is connected, an Update action shows up in Notices. Versions that this host version cannot run are not installed.

```sh
npx tailii-host web status            # show the current version and whether a newer one exists
npx tailii-host web --no-auto-update  # start with automatic updates off (the setting sticks; --auto-update turns it back on)
```

Automatic updates can also be toggled in the web client's Preferences. To reinstall by hand, stop the server if it is running, then start it with `--update`.

```sh
npx tailii-host web stop      # if it is running in the background
npx tailii-host web --update
```

### Check host diagnostics

```sh
npx tailii-host doctor
```

Checks Node.js, installed agent CLIs, terminal backends, SSH, the launcher shim, optional QUIC / Agent SDK setups, and push delivery route counts (tokens, capabilities, and keys are never printed). Prints install or update commands matched to your OS and package manager.

## Pair with the Tailii app (app not yet released)

> **The Tailii iOS app has not been released yet.** The client you can use today is the web client above. This section describes how the app connects over SSH.

```sh
npx tailii-host setup
```

Scan the QR code in the Tailii app, or enter the displayed `host:port` and six-digit code. A compatible client generates an SSH key pair locally and keeps the private key on the device; the host only adds the public key to `~/.ssh/authorized_keys`. The QR payload holds the address and a one-time pre-shared key that is valid only while `setup` is running and expires after a single pairing.

Clients connect directly over SSH across a reachable network such as your LAN or Tailscale. On macOS, `setup` also installs and starts the optional QUIC gateway. To add a pairing over SSH without restarting a running QUIC gateway, run:

```sh
npx tailii-host setup --no-quic
```

`setup` creates the non-interactive SSH launcher at `~/.local/bin/tailii-host` and runs environment diagnostics.

## Requirements

- macOS or Linux (the optional QUIC gateway is macOS-only)
- Node.js 22.13 or later (`node:sqlite` is used for single-instance hub locking)
- `tmux` by default; `herdr` is supported as an alternative backend
- The CLI for each agent you use, installed and signed in on the host (`claude`, `codex`, or `agy`). Run `doctor` to check supported versions
- To connect from the Tailii app over SSH: a reachable SSH server (enable Remote Login on macOS). Not needed for the web client alone

### Claude Code 2.1.339+ startup requirements

Starting with Claude Code 2.1.339, both Linux and macOS require a stack limit of at least 540 KB. On Linux, startup can also fail with `vm.overcommit_memory=2`, some data segment limits (`ulimit -d`) below 7 GB, or when running the Linux x64 binary under Rosetta with its cache enabled. ([Claude Code 2.1.339 release notes](https://github.com/anthropics/claude-code/releases/tag/v2.1.339))

If Claude Code fails to start, run `claude --version` and `ulimit -s` under the same host user and terminal backend environment that Tailii uses. On Linux, also check `sysctl vm.overcommit_memory`, `ulimit -d`, and Rosetta cache settings if applicable.

## How it works

Interactive Claude Code and Codex sessions run inside `tmux` or `herdr`, so sessions stay alive across client disconnects. Antigravity (`agy`) and optional Claude Agent SDK ("API Work") sessions run without a terminal.

- **Tool approvals**: Claude Code uses the `PermissionRequest` hook (with `PreToolUse` fallback) and Codex uses native Codex App Server approvals. Both are routed through a per-session `serve` approval channel.
- **QUIC gateway (macOS, optional)**: A Rust/quinn gateway. `setup` fetches the prebuilt package matching the host version (`@tailii/quic-gw-darwin-arm64` / `@tailii/quic-gw-darwin-x64`) from npm and runs it as a `launchd` LaunchAgent. It is not a dependency of `tailii-host`, so hosts used only with the web client never install it. Clients use it to survive Wi-Fi / cellular switches and sleep, falling back to SSH automatically when unavailable.
- **Task queue, Tailii Bots, and Review Cards**: The host hub manages a priority/dependency/schedule-aware task queue, project/global Tailii Bots with rules and memory, and visual Review Cards submitted from agent sessions. For hosts without the QUIC gateway, `tailii setup --task-wake` installs a LaunchAgent (macOS) or systemd user timer (Linux) to wake scheduled tasks.
- **Diagnostics in clients**: The Usage & Info view in Tailii clients shows Claude, Codex, and Antigravity account usage alongside the host version, diagnostic checks, and repair commands.

## Commands

- `setup` — Pair a client, install the SSH launcher (`~/.local/bin/tailii-host`), and configure optional services (`--no-quic`, `--task-wake`).
- `web` — Auto-install and launch [`tailii-web`](https://github.com/namasugi/tailii-web) in the foreground by default, or pass `--bg` / `-d` to run in the background and manage with `status` / `stop` (`--port`, `--allow-origin`, `--bg`, `--verbose`, `status`, `stop`, `--update`, `--package-dir`, `--install-dir`). The web client updates automatically by default; `--no-auto-update` / `--auto-update` toggle it.
- `doctor` — Inspect the host environment and optional features.
- `ops` — Operate conversations and tasks as the same OS user (for scripts and AI agents):
  - `ops chat`: list, start, send, interrupt, status, read/search transcripts, event history, watch for replies/questions/approvals, answer questions and tool approvals, change permission mode, list models.
  - `ops task`: list, show, create (or save as draft), edit, register draft, cancel, resume, retry, send back (including to draft), record review verdict, set prerequisites, pause starting new tasks.
  - Sensitive actions such as deleting a conversation require approval from a paired client (shown under Notices in the official app).
  - Approval-free (`auto`) runs and allowing tool approvals via CLI work only while the user enables "Allow approval-free execution settings" in the client's task settings (denying always works; the CLI cannot change this setting).
- `review` — Submit (`put`), list (`list`), inspect (`show`), or read usage (`guide`) for Review Cards from an agent session.
- `agent-guide` — Print the detailed CLI guide for AI agents (output schemas and exit codes).
- Former `chat` and `task` subcommands are removed; running them exits without side effects and points to `ops`.

Read conversation and task lists as JSON:

```sh
tailii-host ops chat list --json
tailii-host ops task list --json
```

For state-changing scripts, pass `--request-id <ID>` and query the same request after disconnects or while awaiting approval via `tailii-host ops request status <ID> --json`.

Internal and client-facing subcommands: clients invoke `engine` (NDJSON control channel), `serve --session <name>` (approvals), `quic-info`, and `self-update`. `hub`, `hub-wake`, `hook`, `launch`, `kick`, `api-agent`, and `tailii-bot` are used internally by the host. `push-token` is legacy; push v1 clients register via `push_register`.

## Push notifications

Push notifications are for the Tailii app (not yet released). They do not reach the web client, which only signals through on-screen updates and sound while its page is open.

Compatible clients register per-device delivery routes over the control channel. Relay delivery requires no APNs credentials on the host.

1. Configure the client with an HTTPS relay base URL reachable from the host (for example `https://push.example.com/tailii/`). Enroll the device with the relay to obtain an opaque `capability` and expiration timestamp.
2. After pairing, confirm `push: 1` in `channel_hello`, then send `push_register` and `client_presence` over NDJSON on each connection. Set `relay` to `{url, capability, expiresAt}` (`expiresAt` in Unix seconds). Reuse `deviceId` across connections, send `push_unregister` to opt out, update `client_presence` on foreground/background transitions, and reply to `presence_ping` with `presence_pong` carrying the same `id`.
3. The host stores registrations in `~/.tailii/push/devices/<deviceId>.json` and reports the active transport (`relay`, `direct`, or `none`) in `push_register_result`. For relay delivery, it posts JSON with the encrypted `tp` envelope and `capability` to `<url>/v1/push`. On HTTP 401, the host invalidates the capability and returns `capabilityInvalid: true` if reused.

The official Tailii relay binds App Attest verification to the official app's App ID and APNs topic. Custom clients with their own bundle ID can run a compatible relay implementing the same `POST /v1/push` contract (current hosts still expect hex `deviceToken`, `environment` of `production` or `sandbox`, and `bundleId`).

Direct APNs delivery is optional: if `~/.tailii/apns/config.json` is valid and its `topic` matches the device's `bundleId`, direct delivery takes precedence over relay for that device.

Notification payloads are encrypted end-to-end with ChaCha20-Poly1305 using the client's `pushKey`. Ordinary push notifications are suppressed while the client is active in the foreground (except ops approvals). See [protocol/push-v1.md](protocol/push-v1.md), [protocol/push-v1.ndjson](protocol/push-v1.ndjson), and [protocol/push-envelope-v1.json](protocol/push-envelope-v1.json).

## Client integration

- **Pairing**: Use the v1.1 client-key enrollment flow so the client keeps its private SSH key locally. [protocol/pairing-code-v1.md](protocol/pairing-code-v1.md) · [protocol/pairing-payload-v4.json](protocol/pairing-payload-v4.json)
- **Control & approvals**: Start `~/.local/bin/tailii-host engine` over SSH without a PTY (`ssh -T`) and exchange NDJSON on stdio. Negotiate protocol version via `channel_hello` (`min(maxVersion)`) and check host capability flags. Open `serve --session <name>` for tool approvals. [src/protocol/messages.ts](src/protocol/messages.ts) · [protocol/approval-protocol-v2.ndjson](protocol/approval-protocol-v2.ndjson)
- **Wire specs & golden fixtures**:
  - Task queue: [protocol/task-queue-v1.md](protocol/task-queue-v1.md) · [protocol/task-queue-v1.ndjson](protocol/task-queue-v1.ndjson)
  - Tailii Bot: [protocol/tailii-bot-v1.md](protocol/tailii-bot-v1.md) · [protocol/tailii-bot-v1.ndjson](protocol/tailii-bot-v1.ndjson)
  - Review Cards: [protocol/review-cards-v1.md](protocol/review-cards-v1.md) · [protocol/review-cards-v1.ndjson](protocol/review-cards-v1.ndjson)
  - Ops approvals: [protocol/ops-approval-v1.md](protocol/ops-approval-v1.md) · [protocol/ops-approval-v1.ndjson](protocol/ops-approval-v1.ndjson) · [protocol/ops-approval-signatures-v1.json](protocol/ops-approval-signatures-v1.json)
  - Push notifications: [protocol/push-v1.md](protocol/push-v1.md) · [protocol/push-v1.ndjson](protocol/push-v1.ndjson) · [protocol/push-envelope-v1.json](protocol/push-envelope-v1.json)
  - Codex confirmed permissions: [protocol/codex-confirmed-permissions-v1.md](protocol/codex-confirmed-permissions-v1.md) · [protocol/codex-confirmed-permissions-v1.ndjson](protocol/codex-confirmed-permissions-v1.ndjson)
  - Pending message state: [protocol/pending-message-state-v1.md](protocol/pending-message-state-v1.md)
  - Antigravity (`agy`): [protocol/agy-v1.ndjson](protocol/agy-v1.ndjson)

## License

MIT ([LICENSE](LICENSE))
