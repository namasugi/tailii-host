<p align="right"><a href="README.md">English</a> / 日本語</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/namasugi/tailii-host/main/assets/tailii-logo.png" alt="Tailii" width="480">
</p>

<h1 align="center">tailii-host</h1>

<p align="center">
  Claude Code・Codex・Antigravity のセッションを Tailii クライアントから操作するためのホスト兼 CLI
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tailii-host"><img src="https://img.shields.io/npm/v/tailii-host" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license MIT"></a>
</p>

`tailii-host` は、自分の macOS / Linux マシンで動くコーディングエージェント（Claude Code・OpenAI Codex・Antigravity）のセッションを管理し、ブラウザー向けクライアント（[`tailii-web`](https://github.com/namasugi/tailii-web)）、Tailii iOS アプリ（未公開）、スクリプトや AI エージェントへつなぐホストです。`tailii` と `tailii-host` はどちらも同じ CLI を起動します。

## クイックスタート

いま公開しているクライアントは Web クライアントの [`tailii-web`](https://github.com/namasugi/tailii-web) です。ホストのマシンで次を実行し、表示された URL をブラウザーで開きます。

```sh
npx tailii-host web
```

初回は `tailii-web` を `~/.tailii/web` へ自動導入し、`http://127.0.0.1:47832/` で起動します。ホストと同じマシンで動くので、ペアリングは要りません。ポートを変えるときは `--port <番号>` を付けます。

機能の一覧・仕組み・オプションは tailii-web のリポジトリにあります。

- リポジトリ: <https://github.com/namasugi/tailii-web>
- npm: <https://www.npmjs.com/package/tailii-web>

### バックグラウンドで動かす

```sh
npx tailii-host web --bg      # バックグラウンドで起動（-d でも同じ）
npx tailii-host web status    # 動いているかと URL を確認
npx tailii-host web stop      # 停止
```

### 別の端末から開く

サーバーは `127.0.0.1` だけで待ち受けます。スマートフォンなど別の端末から開くときは、Tailscale を使ってホスト上で次を実行し、表示された `https://<マシン名>.<tailnet>.ts.net/` を開きます。

```sh
tailscale serve --bg http://127.0.0.1:47832
```

### Web クライアントの更新

Web クライアントは自動で新しい版になります。入れ替わるのは、`web` を起動するときと、動いている間でどのブラウザーもつないでいないときです。ブラウザーをつないでいる間に新しい版が出ると、お知らせに「更新」が出ます。このホストの版では動かない版は入りません。

```sh
npx tailii-host web status            # いまの版と、新しい版があるかを確認
npx tailii-host web --no-auto-update  # 自動更新をオフにして起動（設定は残ります。--auto-update で戻す）
```

自動更新は画面の環境設定からも切り替えられます。手動で入れ直すときは、動いていれば止めてから `--update` を付けて起動します。

```sh
npx tailii-host web stop      # バックグラウンドで動かしている場合
npx tailii-host web --update
```

### 環境診断

```sh
npx tailii-host doctor
```

Node.js、各エージェント CLI、端末バックエンド、SSH、ランチャー、任意の QUIC や Agent SDK、プッシュ通知の経路別登録数と直近送信結果を検査します（通知トークン、capability、暗号鍵は表示しません）。OS とパッケージマネージャーに応じた導入・更新コマンドも表示します。

## Tailii アプリとペアリング（アプリは未公開）

> **Tailii iOS アプリはまだ公開していません。** いま使えるクライアントは上の Web クライアントです。この節は、アプリと SSH でつなぐときの手順です。

```sh
npx tailii-host setup
```

表示された QR コードを Tailii アプリで読み取るか、`host:port` と 6 桁コードを入力してペアリングします。対応クライアントは SSH 鍵を端末側で生成して秘密鍵を端末内に保持し、ホストには公開鍵だけを `~/.ssh/authorized_keys` へ登録します。QR には接続先とワンタイム共有鍵が入っており、**`setup` の実行中のみ有効**で 1 回のペアリングで失効します。

接続は自宅 LAN や Tailscale などの到達可能なネットワーク上の SSH が基本です。macOS では `setup` が任意の QUIC ゲートウェイも導入・起動します。稼働中の QUIC ゲートウェイを再起動せず SSH のみでペアリングを追加するには次を実行します。

```sh
npx tailii-host setup --no-quic
```

`setup` は SSH 非対話セッション向けのランチャー `~/.local/bin/tailii-host` を作成し、環境診断を実行します。

## 動作要件

- macOS または Linux（任意の QUIC ゲートウェイは macOS のみ）
- Node.js 22.13 以上（hub の単一起動排他に `node:sqlite` を使用）
- 端末セッションの既定バックエンドとして `tmux`（任意で `herdr` へ切り替え可能）
- 利用するエージェント CLI（`claude`、`codex`、`agy`）が導入・ログイン済みであること（対応版は `doctor` で確認）
- Tailii アプリから SSH でつなぐ場合は SSH サーバー（macOS は「リモートログイン」をオン）。Web クライアントだけなら要りません

### Claude Code 2.1.339 以降の起動条件

Claude Code 2.1.339 から、Linux と macOS で 540 KB 以上のスタック上限が必要です。Linux では `vm.overcommit_memory=2`、`ulimit -d`（データセグメント上限）が 7 GB 未満の一部の設定、またはキャッシュを有効にした Rosetta 上で Linux x64 版を使う環境で起動に失敗することがあります（[Claude Code 2.1.339 の変更履歴](https://github.com/anthropics/claude-code/releases/tag/v2.1.339)）。

起動できない場合は、Tailii と同じホストユーザー・端末バックエンド環境で `claude --version` と `ulimit -s` を確認してください。Linux では `sysctl vm.overcommit_memory`、`ulimit -d`、Rosetta のキャッシュ設定も確認します。

## 仕組み

通常の Claude Code / Codex 会話は `tmux` または `herdr` で動くため、クライアントが切断されてもセッションは継続します。Antigravity（`agy`）および Claude Agent SDK を使う「API 作業」は端末なしで動作します。

- **ツール承認**: Claude Code は `PermissionRequest` hook（互換用に `PreToolUse` も対応）、Codex は App Server の承認要求を使い、どちらも会話ごとの `serve` チャネルでクライアントへ中継します。
- **QUIC ゲートウェイ（macOS・任意）**: Rust / quinn 製のゲートウェイです。`setup` が、ホストと同じ版の配布物（`@tailii/quic-gw-darwin-arm64` / `@tailii/quic-gw-darwin-x64`）を npm から取ってきて `launchd` に常駐させます。`tailii-host` の依存には入っていないので、Web クライアントだけで使うホストには入りません。Wi-Fi とモバイル回線の切り替えやスリープ復帰をまたいで接続を維持し、使えない環境では自動で SSH へフォールバックします。
- **タスクキュー・Tailii Bot・確認カード**: ホストの hub が優先度・先行タスク・スケジュール付きのタスクキュー、ルールと記憶を持つ Tailii Bot、エージェントが出した確認カードを管理します。QUIC ゲートウェイを使わない環境で予定タスクを自動起動するには、`tailii setup --task-wake` で LaunchAgent（macOS）または systemd ユーザータイマー（Linux）を設置します。
- **クライアント側の診断表示**: クライアントの「使用量・情報」から、Claude / Codex / Antigravity のアカウント使用量、ホストのバージョン、診断結果、修復コマンドを確認できます。

## コマンド

- `setup` — クライアントとのペアリング、SSH ランチャー設置、任意サービスの構成（`--no-quic`、`--task-wake`）。
- `web` — [`tailii-web`](https://github.com/namasugi/tailii-web) を自動導入して起動（既定はフォアグラウンド、`--bg` / `-d` でバックグラウンド起動、`status` / `stop` で状態確認・停止。Web クライアントは既定で自動更新され、`--no-auto-update` / `--auto-update` で切り替え。ほか `--port`、`--allow-origin`、`--verbose`、`--update`、`--package-dir`、`--install-dir`）。
- `doctor` — ホスト環境と任意機能を診断。
- `ops` — ホストと同じ OS アカウントで会話とタスクを操作（スクリプト・AI エージェント向け）：
  - `ops chat`: 一覧・開始・送信・中断、状態確認、記録の読み取りと検索、出来事の履歴、見張り（返答・設問・承認待ち）、設問やツール承認への回答、許可モード変更、利用可能なモデル一覧。
  - `ops task`: 一覧・詳細・登録（下書き保存可）・編集・下書き登録・中止・再開・リトライ・差し戻し（下書き戻し可）・確認の判断・先行タスク指定・新規タスク開始の一時停止。
  - 会話削除など承認が必要な操作は、ペアリング済みの対応クライアント（公式アプリでは「お知らせ」）で確認します。
  - オート（承認なし）実行とツール承認の「許可」は、クライアントのタスク設定「承認なしの実行設定を許可」がオンの間だけ使えます（拒否は常時可能。コマンドからは変更不可）。
- `review` — エージェント会話から確認カードを登録（`put`）・一覧（`list`）・詳細（`show`）・使い方表示（`guide`）。
- `agent-guide` — AI エージェント向けの詳細ガイド（出力形式と終了コード）を表示。
- 旧 `chat` / `task` サブコマンドは廃止済み（実行すると何もせず `ops` への移行先を案内します）。

一覧を JSON で取得する例：

```sh
tailii-host ops chat list --json
tailii-host ops task list --json
```

状態を変更するスクリプトでは `--request-id <ID>` を渡し、SSH 切断後や承認待ちの確認には `tailii-host ops request status <ID> --json` を使います。

クライアントや内部で使うサブコマンド：クライアントは `engine`（NDJSON 制御チャネル）、`serve --session <名前>`（承認）、`quic-info`、`self-update` を呼び出します。`hub`、`hub-wake`、`hook`、`launch`、`kick`、`api-agent`、`tailii-bot` はホスト内部用です。`push-token` は旧方式で、push v1 クライアントは `push_register` を使います。

## プッシュ通知

プッシュ通知は Tailii アプリ（未公開）向けの機能です。Web クライアントには届きません（Web クライアントが知らせるのは、ページを開いている間の画面と音だけです）。

対応クライアントは制御チャネル経由で端末ごとの送信経路を登録します。リレー経由の送信にホスト側の APNs 設定は不要です。

1. ホストから到達できるリレーの HTTPS ベース URL（例: `https://push.example.com/tailii/`）をクライアントに設定し、リレーへ端末登録して `capability` と有効期限を取得します。
2. ペアリング後、`channel_hello` の `push: 1` を確認し、接続ごとに `push_register` と `client_presence` を NDJSON で送ります。`relay` には `{url, capability, expiresAt}`（`expiresAt` は Unix 秒）を指定します。`deviceId` は接続をまたいで保持し、解除時は `push_unregister` を送信します。前面・背景の切り替わりで `client_presence` を更新し、`presence_ping` には同じ `id` の `presence_pong` を返します。
3. ホストは `~/.tailii/push/devices/<deviceId>.json` に登録を保存し、`push_register_result` の `transport`（`relay` / `direct` / `none`）を返します。リレー送信時は `<url>/v1/push` へ暗号化済みの `tp` と `capability` を JSON で POST します。リレーが 401 を返すと capability を無効化し、再利用時に `capabilityInvalid: true` を返します。

公式 Tailii リレーの App Attest 検証と APNs topic は公式アプリの App ID / bundle ID に固定されています。独自クライアントは同じ `POST /v1/push` 契約を実装した独自リレーを使えます（現行ホストは 16 進 `deviceToken`、`environment`（`production` / `sandbox`）、`bundleId` を要求します）。

APNs 直送も任意で利用でき、`~/.tailii/apns/config.json` が有効で `topic` が端末の `bundleId` と一致する場合はリレーより直送を優先します。

通知本文は登録時の `pushKey` を使い ChaCha20-Poly1305 で端末間暗号化されます。クライアントが前面で応答できる間は通常のプッシュ送信を抑えます（`ops` 承認は例外）。詳細は [protocol/push-v1.md](protocol/push-v1.md)、[protocol/push-v1.ndjson](protocol/push-v1.ndjson)、[protocol/push-envelope-v1.json](protocol/push-envelope-v1.json) を参照してください。

## クライアント実装向け仕様

- **ペアリング**: クライアント側で秘密鍵を保持する v1.1 クライアント鍵登録を使います。[protocol/pairing-code-v1.md](protocol/pairing-code-v1.md) · [protocol/pairing-payload-v4.json](protocol/pairing-payload-v4.json)
- **制御・承認チャネル**: PTY なしの SSH（`ssh -T` など）で `~/.local/bin/tailii-host engine` を起動し、stdio で NDJSON をやり取りします。接続直後の `channel_hello` で双方の `maxVersion` の小さい方を採用し、能力フラグを確認します。ツール承認は `serve --session <名前>` を使います。[src/protocol/messages.ts](src/protocol/messages.ts) · [protocol/approval-protocol-v2.ndjson](protocol/approval-protocol-v2.ndjson)
- **ワイヤー仕様とテストベクタ**:
  - タスクキュー: [protocol/task-queue-v1.md](protocol/task-queue-v1.md) · [protocol/task-queue-v1.ndjson](protocol/task-queue-v1.ndjson)
  - Tailii Bot: [protocol/tailii-bot-v1.md](protocol/tailii-bot-v1.md) · [protocol/tailii-bot-v1.ndjson](protocol/tailii-bot-v1.ndjson)
  - 確認カード: [protocol/review-cards-v1.md](protocol/review-cards-v1.md) · [protocol/review-cards-v1.ndjson](protocol/review-cards-v1.ndjson)
  - Ops 操作承認: [protocol/ops-approval-v1.md](protocol/ops-approval-v1.md) · [protocol/ops-approval-v1.ndjson](protocol/ops-approval-v1.ndjson) · [protocol/ops-approval-signatures-v1.json](protocol/ops-approval-signatures-v1.json)
  - プッシュ通知: [protocol/push-v1.md](protocol/push-v1.md) · [protocol/push-v1.ndjson](protocol/push-v1.ndjson) · [protocol/push-envelope-v1.json](protocol/push-envelope-v1.json)
  - Codex 確定済み権限: [protocol/codex-confirmed-permissions-v1.md](protocol/codex-confirmed-permissions-v1.md) · [protocol/codex-confirmed-permissions-v1.ndjson](protocol/codex-confirmed-permissions-v1.ndjson)
  - 保留メッセージ状態: [protocol/pending-message-state-v1.md](protocol/pending-message-state-v1.md)
  - Antigravity（`agy`）: [protocol/agy-v1.ndjson](protocol/agy-v1.ndjson)

## ライセンス

MIT（[LICENSE](LICENSE)）
