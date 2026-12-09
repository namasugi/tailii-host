<p align="center">
  <img src="https://raw.githubusercontent.com/namasugi/tailii-host/main/assets/tailii-logo.png" alt="Tailii" width="480">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tailii-host"><img src="https://img.shields.io/npm/v/tailii-host" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license MIT"></a>
</p>

# tailii-host

[日本語](README.md) · English

Tailii is an iPhone app for controlling Claude Code and Codex sessions running on your own machine. `tailii-host` connects clients to those sessions and provides command-line access for scripts and agents.

## Requirements

- Node.js 22.13 or later. The host uses `node:sqlite` to ensure that only one hub runs at a time.
- macOS or Linux. The optional QUIC gateway is available on macOS.
- tmux by default. You can switch to herdr in the Tailii app settings.
- The CLI for the agent you use, installed and signed in on the host. Use `claude` for Claude Code or `codex` for OpenAI Codex. Check supported versions with `doctor`.
- For remote access, the Tailii iPhone app or a compatible client and a reachable SSH server. On macOS, enable Remote Login.

### Startup requirements starting with Claude Code 2.1.339

Starting with 2.1.339, Claude Code requires a stack limit of at least 540 KB on Linux and macOS. On Linux, startup can fail with `vm.overcommit_memory=2`, with some data segment limits (`ulimit -d`) below 7 GB, or when running the Linux x64 binary under Rosetta with its cache enabled. The 7 GB figure describes the range of reported failures. [Claude Code 2.1.339 changelog](https://github.com/anthropics/claude-code/releases/tag/v2.1.339)

If Claude Code fails to start, run `claude --version` and `ulimit -s` under the same host account and terminal backend environment that Tailii uses. On Linux, also check `sysctl vm.overcommit_memory` and `ulimit -d`. If you use Rosetta, check its cache setting in the virtual machine configuration.

## Quick start

Run this command on the host.

```sh
npx tailii-host setup
```

Scan the QR code in the Tailii app, or enter the displayed `host:port` and six-digit code. A compatible client generates the SSH key pair on the device and keeps the private key there. The host adds the client's public key to `~/.ssh/authorized_keys`. The QR code contains connection details and a one-time shared key. Pairing is valid while `setup` is running and expires after one successful use. Run `setup` again if pairing fails.

The client connects directly to the host. Make sure it can reach SSH over a network such as your LAN or Tailscale. On macOS, run `npx tailii-host setup --no-quic` to add a pairing over SSH without restarting a running QUIC gateway.

Setup creates the launcher for non-interactive SSH sessions at `~/.local/bin/tailii-host` and runs diagnostics. To check the installed versions, SSH, the launcher, terminal backends, and optional features such as QUIC and the Agent SDK, run the following command.

```sh
npx tailii-host doctor
```

The diagnostic output includes install or update commands for the detected OS and package manager where available. It also shows the number of registered devices by push delivery route and the most recent send result. Tokens, capabilities, and encryption keys are omitted.

## How it works

On macOS, `setup` can install the optional QUIC gateway (Rust and quinn) as a launchd service. A compatible client can use QUIC to keep the connection across network changes or sleep and fall back to SSH when QUIC is unavailable. The gateway binaries ship as optional npm dependencies (`@tailii/quic-gw-darwin-arm64` and `@tailii/quic-gw-darwin-x64`).

The host normally runs interactive Claude Code or Codex sessions in tmux or herdr. Sessions continue when the client disconnects. The host relays tool approval requests to a compatible client over a per-session approval channel. Claude Code uses the `PermissionRequest` hook with a `PreToolUse` fallback. Codex uses native approvals from the Codex App Server. An optional Claude Agent SDK mode runs Claude turns without a terminal and uses an Anthropic API key.

The task queue starts agent work according to priority, dependencies, schedules and concurrency limits. Tailii Bots can use their own model, rules and memory for conversations and project tasks. See [Client integration](#client-integration) for the protocols.

The Tailii app's Usage & Info sheet shows Claude and Codex account usage, the host version, diagnostic results, and repair commands. Refreshing the sheet reruns diagnostics.

## Push notifications

Compatible clients can register a delivery route for each device. Relay delivery works without APNs credentials on the host.

1. Configure the client with the relay's HTTPS base URL, such as `https://push.example.com/tailii/`. The URL must be reachable from the host. Enroll the device with the relay to obtain an opaque `capability` and its expiration time.
2. After pairing, check that the engine's `channel_hello` advertises `push: 1`. On each connection, send `push_register` and `client_presence` over the NDJSON control channel. Set the `relay` field to `{url, capability, expiresAt}`. Use the base URL for `url` and a Unix timestamp in seconds for `expiresAt`. Keep the same `deviceId` across connections and send `push_unregister` to disable notifications. Update `client_presence` when switching between foreground and background, and answer `presence_ping` with a `presence_pong` using the same `id`.
3. The host saves the registration in `~/.tailii/push/devices/<deviceId>.json` and returns `relay`, `direct`, or `none` in `push_register_result.transport`. For relay delivery, the host appends the relative path `v1/push` to the base URL and posts JSON with the encrypted `tp` payload and the capability. The host checks the capability's expiration locally. When the relay returns HTTP 401, the host marks the capability invalid and returns `capabilityInvalid: true` if the client registers it again. Obtain a fresh capability and register it when the old one expires or is invalidated.

The official Tailii relay verifies App Attest against the official app's App ID and sends to its APNs topic. A client with its own bundle ID can implement its own compatible relay, including device registration, capability issuance, and handling the host's `POST /v1/push` request. Even with a relay, the current host expects an APNs-format `deviceToken` (hex string), `bundleId`, and `environment` (`production` or `sandbox`) in `push_register`.

Direct APNs delivery is optional. When the host has a valid `~/.tailii/apns/config.json` whose `topic` matches the device's `bundleId`, direct delivery takes precedence for that device.

The host encrypts the notification body using ChaCha20-Poly1305 and the `pushKey` supplied during registration. The client uses the same key to decrypt it. The host suppresses ordinary push notifications for a client that can respond in the foreground. Ops approval notifications are an exception. A connected client can post local notifications from events it receives. See the [push v1 wire contract](protocol/push-v1.md), [NDJSON message examples](protocol/push-v1.ndjson), and [encryption test vectors](protocol/push-envelope-v1.json).

## Commands

`tailii` and `tailii-host` invoke the same CLI.

- `setup` pairs a client and installs the SSH launcher.
- `doctor` checks the host environment and optional features.
- `ops` operates conversations and tasks. Run it as the same OS user that runs the host; scripts and AI agents can use it too.
  - Conversations (`ops chat`): list, start, send, and interrupt; check status, read and search the transcript, read the event history, watch a conversation (to notice replies, questions, and pending approvals), answer questions, answer tool approvals, change the permission mode, and list available models.
  - Tasks (`ops task`): list, show, create (optionally as a draft), edit, register a draft, cancel, resume, retry, send back (optionally to a draft), record a review verdict, set prerequisite tasks, and pause starting new tasks.
  - Some operations, such as deleting a conversation, require approval on a paired, compatible client. The official app shows these requests in Notices.
  - Auto (approval-free) conversations and tasks, and allowing a tool approval, work only while the user turns on the client's task setting that allows approval-free execution settings. Denying an approval always works. Commands cannot change this setting.
- The former `chat` and `task` commands have been removed. Running them does nothing and points to the matching `ops` command.

To read the conversation and task lists as JSON, run the following commands.

```sh
tailii-host ops chat list --json
tailii-host ops task list --json
```

Run `tailii-host ops --help` or `tailii-host agent-guide` (detailed usage for AI agents, including the output format and exit codes) for details. For scripted operations that change state, save a request ID before sending and pass it with `--request-id <ID>`. To check the same request after an SSH disconnect or while waiting for approval, run `tailii-host ops request status <ID> --json`.

Clients use `engine` for conversation control, `serve --session <name>` for tool approvals, `quic-info` for QUIC connection details, and `self-update` for host updates. The host uses `hub`, `hook`, `launch`, and `kick` internally. The `push-token` command belongs to the legacy APNs token flow. Push v1 clients use `push_register`.

## Client integration

- New clients can enroll their SSH public key using the v1.1 client-key extension. The client generates the key pair and keeps the private key. [Pairing protocol](protocol/pairing-code-v1.md) · [Payload v4 example](protocol/pairing-payload-v4.json)
- After pairing, start `~/.local/bin/tailii-host engine` over SSH without allocating a PTY (for example, use `ssh -T`) and exchange newline-delimited JSON (NDJSON) over standard input and output. On connection, exchange `channel_hello`, use the lower of the two `maxVersion` values, and check the host's capability flags. Use `serve --session <name>` as the approval channel for tools in a conversation. [Control channel message types](src/protocol/messages.ts) · [Approval channel examples](protocol/approval-protocol-v2.ndjson)
- [Task queue protocol](protocol/task-queue-v1.md) · [Message examples](protocol/task-queue-v1.ndjson)
- [Tailii Bot protocol](protocol/tailii-bot-v1.md) · [Message examples](protocol/tailii-bot-v1.ndjson)
- [Ops approval protocol](protocol/ops-approval-v1.md) · [Message examples](protocol/ops-approval-v1.ndjson) · [Signature test vectors](protocol/ops-approval-signatures-v1.json)
- [Push notification protocol](protocol/push-v1.md) · [Message examples](protocol/push-v1.ndjson) · [Encryption test vectors](protocol/push-envelope-v1.json)

## License

[MIT](LICENSE)
