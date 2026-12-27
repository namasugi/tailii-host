# Web クライアントのターミナルのプロトコル v1

[設計正本](../docs/web-terminal.md) のワイヤー。Web クライアントのページと `tailii-host terminal` が、1 通 1 JSON でやり取りする。間に立つ `tailii-web` は中身を見ずに渡す（ページとは WebSocket の文字の 1 通、`tailii-host terminal` とは標準入出力の 1 行）。`host-ts/protocol/` にはこのファイルの写しを同梱する。

## 接続

`/ws/terminal?client=<id>`。会話用の `/ws` とは別の接続で、1 本につき `tailii-host terminal` が 1 つ動く。

- `client` は、ページを読み込むたびにページが作る識別子（`[A-Za-z0-9_-]{8,64}`）。同じ `client` の接続がもう 1 本来たら、`tailii-web` は前の接続を閉じ、その `tailii-host terminal` が終わるのを待ってから新しいほうを始める。電波が途切れた後のつなぎ直しで、消えかけの自分の接続に「ほかの画面で操作中」と断られないようにするため。
- 出どころの確認は `/ws` と同じ。
- 対応しているホストは、会話用の接続の `channel_hello` に `terminal: 1` を付ける。無ければ、ページはターミナルの入口を出さない。
- 1 通は 16MB まで（`/ws` と同じ）。超えると切断する。

知らない `t` と知らない欄は、どちら側も読み飛ばす。

## ページ → ホスト

| `t` | 欄 | 意味 |
|---|---|---|
| `open` | `v: 1`、`cwd`、`cols`、`rows`、`session?`、`tab?`、`resume?`、`agySessionId?`、`openAgy?` | 最初の 1 通。`cwd` は会話の作業フォルダ（絶対パス）、`session` は会話名。`tab` は出したいタブ |
| `select` | `tab`、`cols`、`rows`、`take?` | タブを替える。`take: true` は、ほかの画面から操作を引き取る |
| `new` | `cols`、`rows` | シェルを足して、そこへ替える |
| `end` | `tab` | シェルを終わらせる。会話のタブには効かない。終わらせられなければ `error` を返し、そのシェルの残った `tabs` を送り直す |
| `text` | `d` | 打った文字。そのまま端末へ届く |
| `paste` | `d` | 貼り付け。中のプログラムが頼んでいれば、括弧付き（bracketed paste）で届く |
| `key` | `k`、`m?`、`n?` | 名前のあるキー。`m` は `{ctrl?, shift?, alt?}`、`n` は回数（1〜400、省くと 1） |
| `resize` | `cols`、`rows` | 端末の大きさ |
| `mouse` | `a`、`b`、`x`、`y`、`m?` | 全画面アプリへのクリック。`a` は `down` / `up` / `drag`、`b` は `left` / `middle` / `right`、位置は 0 始まり、`m` は修飾キーのビット（Shift 1・Alt 2・Ctrl 4） |
| `wheel` | `dir`、`n`、`x`、`y` | 全画面アプリへのホイール。`dir` は `up` / `down`、`n` は 1〜12 |
| `history` | `from`、`count` | 画面より上の行のうち、`from` 行めから `count` 行 |
| `ack` | `i` | `i` 番までの `frame` を受け取った |
| `ping` | `i` | 疎通の確認 |

- **`open` のタブの選び方**: `tab` があればそれ。無ければ会話のタブ、それも無ければこのフォルダのシェルの先頭、1 つも無ければシェルを 1 つ作る。`resume: true`（つなぎ直し）のときは、`tab` が無くなっていてもほかを選ばず、`closed` の `gone` を返す。端末の一覧を読めず、無くなったと言い切れないときは `error` の `backend_failed`。1 つの接続で `open` は 1 回だけなので、試し直すときはつなぎ直す。
- **Antigravity の会話端末**: `terminal: 1` と `paneControl: 3` 以降を知らせたホストにだけ、登録済みの会話名を `session`、その Antigravity の会話 UUID を `agySessionId` に指定できる。会話の端末を開く明示操作では `tab: "conversation"` と `openAgy: true` を送る。自動再接続やタブの切替では既にある端末だけを探す。`tab: "conversation"` を頼んだ端末が無ければ `tabs` と `backend_failed` を返す。フォルダのシェルは引き続き選べる。
- **`k`**: `enter`・`tab`・`esc`・`backspace`・`space`・`up`・`down`・`left`・`right`・`home`・`end`・`pageup`・`pagedown`・`insert`・`delete`・`f1`〜`f12`、または 1 文字（`c` など。大文字は `shift` ではなくその文字で送る）。
- **大きさ**: ホストは、会話のタブを 44 桁 × 20 行、シェルを 20 桁 × 4 行より小さくしない。上限は 500 桁 × 300 行。`frame` の `w` / `h` が実際の大きさ。
- **順番**: 届いた順に端末へ入れる。`select` の後に送った文字は、替えた先のタブへ入る。
- 操作できない状態（`frame` の `ro`）の間に届いた `text`・`paste`・`key`・`mouse`・`wheel`・`resize` は捨てる。

## ホスト → ページ

| `t` | 欄 | 意味 |
|---|---|---|
| `tabs` | `list: [{id, kind, title}]`、`current` | タブの一覧。`kind` は `conversation` か `shell`、`title` は前面のプログラム名（分からなければ空）。`current` は今のタブの `id`（無ければ `null`）。一覧・今のタブ・名前のどれかが変わるたびに届く（`end` に失敗したときは、変わっていなくても届く） |
| `frame` | `i`、`tab`、`full`、`w`、`h`、`d`、`ro?` | 画面。`d` は ANSI の文字列で、`full: true` は全画面、ほかは前の `frame` からの差分。`ro: true` は、ほかの画面が操作していて見るだけの状態 |
| `state` | `tab`、`hist`、`max`、`shell`、`title` | 画面より上にある行数、一度に読める上限、前面がシェルのプロンプトか、前面のプログラム名 |
| `history` | `tab`、`from`、`rows` | 履歴の行（ANSI の文字列の配列）。`from` は先頭の行の番号 |
| `closed` | `tab`、`reason` | そのタブが終わった。`exited` は中のプログラムの終了、`gone` は端末が見つからない |
| `hold` | `on` | ホストが会話へ本文を打ち込んでいる間は `true`。その間の打鍵は、終わってからまとめて端末へ入る |
| `pong` | `i` | `ping` への返事 |
| `error` | `code`、`message` | できなかった。`message` は詳しい理由（日本語。表示の文はページが `code` から選ぶ） |

- `frame` は今のタブの分だけ届く。替えた直後に前のタブの分が届くことがあるので、`tab` を見て捨てる。替えた後の最初の `frame` は必ず `full: true`。
- `i` は接続ごとに 1 から増える。ページは `frame` を受け取るたびに `ack` を返す（続けて届いたら最後の番号だけでよい）。ホストは、返事の無い `frame` が 16KB を超えたら途中の画面を捨て、返事が来たら最新の画面を `full: true` で送り直す。遅い回線でも古い画面がたまらない。`frame` 以外は数えない。
- **字の幅**はホストの見立てを正とする。`d` と `rows` の中で、字のすぐ後に桁の指定 `ESC[<桁>G`（1 始まり）があれば、その字は指定の桁の手前までを占める。絵文字や記号の幅は端末ごとに見立てが違い、合わせないと後ろの字の桁がずれるため。
- 履歴の番号は、さかのぼれる行の先頭が 0。画面の先頭の行が `hist` 番になる。履歴が上限に達して古い行が捨てられると、同じ行の番号が小さくなる。ページは重なる行の中身を比べて、ずれを直す。
- `history` は、頼んだ範囲より短いことがある（読める上限より上・もう無い行）。空の配列は「そこには無い」。

`error` の `code`:

| `code` | 意味 |
|---|---|
| `bad_request` | 形の違う 1 通、または `open` の前の操作 |
| `unsupported` | このホストの設定では開けない |
| `cwd_missing` | 作業フォルダが無い |
| `shell_limit` | 1 つのフォルダのシェルは 8 個まで |
| `backend_failed` | 端末を作れない・つなげない |

## タブの `id`

- 会話のタブは `conversation`。
- シェルは、端末に付けた名札そのもの（`tailii-sh-<フォルダの実パスの SHA-256 の先頭 8 桁>-<乱数 4 桁>`）。ホストを再起動しても変わらない。同じフォルダの別の会話から開いても、同じシェルが並ぶ。
