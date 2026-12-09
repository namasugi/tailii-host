<p align="center">
  <img src="https://raw.githubusercontent.com/namasugi/tailii-host/main/assets/tailii-logo.png" alt="Tailii" width="480">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/tailii-host"><img src="https://img.shields.io/npm/v/tailii-host" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license MIT"></a>
</p>

# tailii-host

[English](README.en.md)

`tailii-host` は、自分のマシンで動く Claude Code / Codex の会話やタスクを、Tailii クライアントや CLI から操作するためのホストです。

## Requirements

- macOS または Linux
- Node.js 22.13 以上
- 端末セッションの既定バックエンドとして tmux。任意で herdr に切り替えられます。
- Claude Code（`claude`）または Codex（`codex`）のうち、利用する CLI をインストールしてログイン済みであること
- クライアントから接続する場合は、対応する Tailii クライアントと、ホストで有効な SSH サーバー（macOS では「リモートログイン」）

### Claude Code 2.1.339 以降の起動条件

Claude Code 2.1.339 から、Linux と macOS で 540 KB 以上のスタック上限が必要です。Linux では `vm.overcommit_memory=2`、`ulimit -d`（データセグメント上限）が 7 GB 未満の一部の設定、またはキャッシュを有効にした Rosetta で Linux x64 版を使う環境で、起動に失敗することがあります。7 GB は報告された範囲の目安です。 [Claude Code 2.1.339 の変更履歴](https://github.com/anthropics/claude-code/releases/tag/v2.1.339)

起動できない場合は、Tailii と同じホストユーザーと端末バックエンドの起動環境で `claude --version` と `ulimit -s` を確認してください。Linux では `sysctl vm.overcommit_memory` と `ulimit -d` も確認し、Rosetta を使っている場合は仮想マシン側でキャッシュの状態を確認してください。

## Quick start

ホストマシンで次のコマンドを実行します。

```sh
npx tailii-host setup
```

表示された QR コードを Tailii アプリで読み取るか、表示された `host:port` と 6 桁コードをアプリに入力してペアリングします。

対応するクライアントは SSH 鍵を端末上で生成し、公開鍵をホストの `~/.ssh/authorized_keys` に登録します。秘密鍵は端末に保持します。QR には接続先とワンタイムの共有鍵が入っています。**`setup` の実行中のみ有効**で、1 回のペアリングで失効します。うまくいかなかったときは `setup` をやり直してください。

接続は SSH が基本です。自宅 LAN や Tailscale など、クライアントからホストに直接届くネットワークで使います。macOS では任意で QUIC も使えます。稼働中の QUIC ゲートウェイを再起動せず、SSH のみでペアリングを追加するには `npx tailii-host setup --no-quic` を実行します。

`setup` は SSH の非対話セッションで呼び出すためのランチャー `~/.local/bin/tailii-host` を作成します。環境診断を再実行するには次のコマンドを使います。

```sh
npx tailii-host doctor
```

`doctor` は Node.js、各 CLI、端末バックエンド、SSH、ランチャー、任意の QUIC や Agent SDK を確認し、導入・更新方法を案内します。プッシュの経路別の登録端末数と直近の送信結果も確認できます。通知トークン、capability、暗号鍵は表示しません。

## How it works

macOS ホストでは、SSH に加えて QUIC ゲートウェイ(Rust / quinn)を launchd に常駐させ、Wi-Fi ↔ モバイル回線の切り替えやスリープ復帰をまたいでも会話が切れない、mosh 的なトランスポートとして利用できます。QUIC が使えない環境では自動的に SSH へフォールバックします。ゲートウェイの prebuilt バイナリは optionalDependencies(`@tailii/quic-gw-darwin-arm64` / `@tailii/quic-gw-darwin-x64`)として配布され、`setup` が設置から常駐化まで行います。

操作の承認には、Claude Code は `PermissionRequest` hook（互換用に `PreToolUse` も利用可）、Codex は App Server の承認要求を使います。ホストはどちらも会話ごとの `serve` チャネルに流し、クライアントから許可・拒否を受け取ります。端末セッションは tmux または herdr で維持されるため、接続が切れても継続できます。

通常の通知はクライアントが前面で応答できる場合にプッシュ送信を抑え、接続中のイベントを使ってクライアント側でローカル通知にできます。バックグラウンドのプッシュ通知には、クライアントが登録したリレーまたは APNs 直送を使います。

ふだんの会話は認証済みの `claude` または `codex` CLI で動きます。Claude Agent SDK を使う端末なしの「API 作業」も任意で利用できます。ホストには作業の登録と実行順を管理するタスクキューや、クライアントから Tailii Bot を利用する機能もあります。対応する通信仕様は下の「Client integration」を参照してください。

Tailii アプリの「使用量・情報」は、Claude / Codex のアカウント使用量とともに、ホストのバージョン・必須/任意診断・修復コマンドを表示します。診断は同シートの更新ごとに再実行されます。

## Push notifications

プッシュ通知に対応するクライアントは、以下の手順で端末ごとに送信先を登録できます。リレー経由の送信にホスト側の APNs 設定は不要です。

1. クライアントに、ホストから到達できるリレーの HTTPS ベース URL（例 `https://push.example.com/tailii/`）を設定します。クライアントはリレーで端末を登録し、送信権限を表す `capability` と有効期限を取得します。
2. ペアリング後、engine の制御チャネルで `channel_hello` の `push: 1` を確認し、接続のたびに `push_register` と `client_presence` を NDJSON で送ります。`push_register` の `relay` に `{url, capability, expiresAt}` を指定します。`url` はベース URL、`expiresAt` は Unix 時刻の秒です。端末の `deviceId` は接続をまたいで保持し、通知を解除するときは `push_unregister` を送ります。前面・背景が切り替わったら `client_presence` を更新し、`presence_ping` には同じ `id` の `presence_pong` を返します。
3. ホストは登録を `~/.tailii/push/devices/<deviceId>.json` に保存し、`push_register_result` の `transport` で `relay`、`direct`、`none` のどれを使えるか返します。リレー経由では、ベース URL に相対パス `v1/push` を足し、暗号化済みの `tp` と `capability` などを JSON で `POST` します。リレーが `401` を返すとホストはその capability を無効とし、同じ capability での再登録時に `capabilityInvalid: true` を返します。クライアントは期限切れや無効化に備え、新しい capability を取得して再登録します。

公式 Tailii リレーの App Attest 検証は公式アプリの App ID に、APNs の送信先 topic は公式アプリの bundle ID に固定されています。独自の bundle ID を使うアプリは公式リレーに登録できません。独自クライアントは、端末登録と capability 発行をクライアントと独自リレーの間で実装し、ホストからの `POST /v1/push` を同じ契約で受けられます。現行のホストはリレー経由でも `push_register` に APNs 形式の `deviceToken`（16 進文字列）、`environment`（`production` または `sandbox`）、`bundleId` を要求します。

APNs 直送も選べます。ホストの `~/.tailii/apns/config.json` が有効で、`topic` が端末の `bundleId` と一致すると、その端末はリレーより直送を優先します。

ホストは登録時に受け取った `pushKey` で通知本文を ChaCha20-Poly1305 で暗号化し、クライアントは同じ鍵で復号します。制御メッセージ、暗号化エンベロープ、リレー API の詳細は [push v1 ワイヤー契約](protocol/push-v1.md) を参照してください。互換性の確認には [NDJSON のメッセージ例](protocol/push-v1.ndjson) と [暗号化のテストベクタ](protocol/push-envelope-v1.json) が使えます。

## Commands

- `setup` はクライアントとのペアリングとランチャーの設置を行います。
- `doctor` はホスト環境と任意機能を診断します。
- `ops` は、Tailii ホストと同じ OS アカウントで、会話とタスクを操作するコマンドです。スクリプトや AI エージェントからも使えます。
  - 会話（`ops chat`）: 一覧・開始・発話の送信・中断に加えて、状態の確認、記録の読み取りと検索、出来事の履歴、見張り（返答や設問・承認待ちに気づく）、設問への回答、ツール承認への回答、許可モードの変更、使えるモデルの一覧。
  - タスク（`ops task`）: 一覧・詳細・登録（下書きとして保存も可）・編集・下書きの登録・中止・再開・リトライ・差し戻し（下書きへ戻すことも可）・確認の判断・先行タスクの指定・新しいタスクの開始の一時停止。
  - 会話の削除など承認が必要な操作は、ペアリング済みの対応クライアント（公式アプリでは「お知らせ」）で確認します。
  - オート（承認なし）の会話・タスクと、ツール承認の「許可」は、利用者がクライアントのタスクの設定「承認なしの実行設定を許可」をオンにしている間だけ使えます（拒否はいつでもできます）。この設定はコマンドからは変えられません。
- 以前の `chat` と `task` は廃止しました。実行すると何もせず、`ops` での移り先を案内します。

一覧を JSON で読むには次のコマンドを使います。

```sh
tailii-host ops chat list --json
tailii-host ops task list --json
```

CLI の使い方は `tailii-host ops --help` と `tailii-host agent-guide`（AI エージェント向けの詳しい使い方。出力の形と終了コードも載っています）で確認できます。スクリプトで状態を変える場合は、送信前に依頼 ID を控えて `--request-id <ID>` で渡します。SSH が切れたときや承認の結果を確認するときは `tailii-host ops request status <ID> --json` で同じ依頼を照会できます。

クライアントは `engine`（会話などの制御）、`serve --session <名前>`（承認）、`quic-info`（QUIC 接続情報）、`self-update`（ホスト更新）を呼び出します。`hub`（常駐プロセス）、`hook`、`launch`、`kick` はホスト内部で使います。`push-token` は旧方式の APNs トークン登録コマンドです。push v1 の端末登録には `push_register` を使います。

## Client integration

- 新規クライアントはペアリング仕様の v1.1 拡張にあるクライアント鍵登録（client-key enrollment）を使います。クライアントが SSH 鍵を生成して公開鍵を登録し、秘密鍵はクライアントで保持します。[ペアリング仕様](protocol/pairing-code-v1.md) · [payload v4 の例](protocol/pairing-payload-v4.json)
- ペアリング後は PTY を割り当てずに SSH（`ssh -T` など）で `~/.local/bin/tailii-host engine` を起動し、標準入出力で NDJSON を交換します。接続直後の `channel_hello` で双方の `maxVersion` の小さい方を使い、機能ごとの対応はホストの能力フラグを確認します。会話中のツール承認には `serve --session <名前>` の承認チャネルを使います。[制御チャネルの型定義](src/protocol/messages.ts) · [承認チャネルのメッセージ例](protocol/approval-protocol-v2.ndjson)
- [タスクキューの仕様](protocol/task-queue-v1.md) · [メッセージ例](protocol/task-queue-v1.ndjson)
- [Tailii Bot の仕様](protocol/tailii-bot-v1.md) · [メッセージ例](protocol/tailii-bot-v1.ndjson)
- [Ops 操作承認の仕様](protocol/ops-approval-v1.md) · [メッセージ例](protocol/ops-approval-v1.ndjson) · [署名のテストベクタ](protocol/ops-approval-signatures-v1.json)
- [プッシュ通知の仕様](protocol/push-v1.md) · [メッセージ例](protocol/push-v1.ndjson) · [暗号化のテストベクタ](protocol/push-envelope-v1.json)

## License

MIT
