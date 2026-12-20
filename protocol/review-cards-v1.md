# 確認カードのプロトコル v1

[設計正本](../docs/review-cards.md) の会話とタスクのワイヤー。ワイヤー例は [review-cards-v1.ndjson](review-cards-v1.ndjson)。`host-ts/protocol/` にはこの 2 ファイルの写しを同梱する。

## アプリとホスト

engine の制御チャネルを使い、UTF-8 の JSON 1 個を LF で区切る。各行の `type` は以下の表、`v` は接続の制御プロトコルの版。`channel_hello.reviewCards: 1` は会話の確認カードに対応する印。アプリは印を受け取った接続で要求を送る。`id` は応答との対応づけ、`requestId` は結果の二重送信を防ぐために使う。同じ組に同じ答えを打ち直す際は同じ `requestId` を使う。

| アプリ → ホスト | 追加欄 | ホスト → アプリ | 追加欄 |
|---|---|---|---|
| `review_cards_list_request` | `id`、`conversationIds?`、`taskIds?` | `review_cards_list_response` | 同じ `id`、`decks`（要約の配列）、`error?` |
| `review_cards_get_request` | `id`、`deckId` | `review_cards_get_response` | 同じ `id`、`deck`（組の詳細か `null`）、`error?` |
| `review_cards_answer` | `requestId`、`deckId`、`answers`、`note?` | `review_cards_answer_result` | 同じ `requestId`、`deckId`、`ok`。成功は `result`、失敗は `error` |
| `review_cards_dismiss` | `deckId` | `review_cards_changed` | `conversation`、`conversationId`、`deck`（現在開いている組の要約か `null`） |

`review_cards_changed` は登録・答えの確定・閉じる操作・タスクの試行の更新・削除でホストから届く。`deck: null` は開いている組がないことを示す。過去の組は `list` と `get` で読める。フィルターなしの一覧は全組の要約を返す。両方のフィルターを指定すると、どちらの条件にも当てはまる組を返す。組が見つからないとき、`get` は `deck: null` と `error.code: "deck_not_found"` を返す。`dismiss` の失敗は制御チャネルの `error` で返り、`id` は対象の `deckId` と同じ。

`answers` の各要素は `{ cardId, verdict, reasons?, note? }`。`verdict` は `ok`、`fix`、`skip` のいずれか。`fix` では、カードの `options` または種類ごとの固定候補から選んだ `reasons` と、300 字までの `note` の少なくとも一方を入れる。見送ったカードは `skip` または省略で表せる。答え全体への補足は要求の `note` に 2,000 字まで入れられる。`requestId` は制御文字を含まない 1〜160 字。

`result` は `{ requestId, answers, note?, text, answeredAt }`。`text` はホストが作り、元の会話の利用者発話として送った文。送信には対象の会話が開いている必要がある。成功の返信は送信確定後に返る。`answeredAt` は UTC の ISO 8601。`error` は `{ code, message, hint?, candidates? }`。アプリは未知の欄を読み飛ばし、未知のエラーコードには汎用表示を使える。

### 答えの打ち直し

ホストは答えを保存してから会話へ送る。同じ組と `requestId` に同じ答えが届くと、進行中の配送に合流するか、確定済みの結果を返す。同じ組と ID に別の答えを指定すると `request_conflict`。未確定の依頼が残る間に別の ID を使うと `deck_busy` を返す。

切断やホストの再起動を経た再試行では、配送済みと確認できた依頼をその場で確定する。配送記録が不明、または保存済みの依頼に対応する配送記録が見つからないときは `delivery_unknown` を返し、再送を始めない。初回の送信が始まらなかったと確認できた場合は、ほかの答えを送り直せるように保存した依頼を解除する。

### 自動で出すスイッチ

`channel_hello.reviewCardsAuto: 1` は、会話ごとに確認カードを自動で出してもらうスイッチに対応する印（[設計正本](../docs/review-cards.md) の 15 章）。印の無いホストでは、クライアントはスイッチの値をホストへ送らない。

| アプリ → ホスト | 追加欄 | ホスト → アプリ | 追加欄 |
|---|---|---|---|
| `review_cards_auto_set` | `requestId`、`conversationId`、`on` | `review_cards_auto_result` | 同じ `requestId`、`conversationId`、`ok`。成功は `auto`、失敗は `error` と分かれば `auto` |
| `review_cards_list_request`（上の表と同じ） | `conversationIds` を指定する | `review_cards_list_response` | `auto?`（会話 ID → 状態） |

`auto` は `{ on, available, reason?, creating? }`。`on` はスイッチの値（既定 `false`）。`available: false` の会話ではオンにできず、`reason` は `no_hook`（フックなしで起動した会話）、`task`（タスクの会話）、`agent`（Codex・API 作業・agy）のいずれか。`creating: true` は、ファイルを変えたのに確認カードが出ていないターンをホストが 1 回止めて念押ししてから、次の終わり（完了・中断・エラー終了・送信の取り消し・会話ログからの中断の確定・会話の終了）までの間。終わりの知らせを 2 つ続けて取りこぼす（Stop の問い合わせの時間切れと、続く完了の知らせの取りこぼし）と、前のターンの印が次のターンへ持ち越され、余計な念押しが 1 回出るか、出るべき念押しが 1 回出ないことがある。

値は会話 ID ごとにホストが保存し、開き直し・会話名の付け替え・ホストの再起動をまたいで残る。会話の削除で消える。`available: false` の会話へ `on: true` を送ると `ok: false`、`error.code: "auto_unavailable"` と今の `auto` を返す。`on: false` はいつでも受け付ける。Tailii で開いていない会話（一覧に無い会話 ID）は `available: true` として受け付ける。

`review_cards_list_response.auto` は要求の `conversationIds` の会話ごとに入る。`conversationIds` の無い要求（全組の一覧）では省く。会話の一覧を取れなかったときも省く（クライアントは前の値を保つ）。

ホストからは `review_cards_auto_changed`（`conversation`、`conversationId`、`auto`）が、スイッチの値が変わったときと `creating` が上がり下がりしたときに、つないでいるすべてのクライアントへ届く。値を変えた本人にも届く。`conversation` は会話名で、Tailii で開いていない会話では会話 ID と同じ値になる。

## 組とカード

要約は `{ deckId, conversation, conversationId, taskId?, attempt?, title, state, createdAt, updatedAt, cards, carried?, ok?, fix? }`。ID は不透明な文字列。`conversation` は Tailii の会話名、`conversationId` は会話 ID。時刻は UTC の ISO 8601、要約の `cards` は枚数。`ok` と `fix` は、答えが確定した場合の内訳。詳細では `cards` がカードの配列になり、確定した答えがあれば `result` が付く。状態は `open`、`answered`、`superseded`、`dismissed`。会話ごとに `open` は最大 1 組。タスクの作業会話の組には対応する `taskId` と `attempt` が付く。試行が進むと以前の `open` は `superseded` になる。

利用者が確認するタスクに紐づくカードは [タスク管理 v1](task-queue-v1.md) の `task_action` で確定する。紐づく組の答えを `review_cards_answer` で送ると、タスクの判断を待っている間は `task_review_required` を返す。タスクを完了するときは答えだけを保存し、差し戻すときは結果の文を差し戻しの本文に足す。完了後に頼んだカードは `review_cards_answer` で答え、タスクの状態は完了のままになる。

`tool_activity` と `session_tool_activity` の `reviewDeckId?` は、`tailii-host review put` の成功結果に含まれる組の ID。アプリは会話 ID で取った組の一覧で照合し、同じ会話で開いている組や答え済みの組を会話ログの札にする。

同じ会話の前の試行に答え済みの組があれば、詳細に `previous: { deckId, cards, ok }` を返す。`cards` は現在の組に同じ ID がある `{ cardId, answer?, show }` の配列で、前回の動いている URL は含めない。`ok` は前回 OK で今回出し直されなかった `{ cardId, title }` の配列。`previous.deckId` は前回の組の ID。前回の HTML を開くときは、既存の `preview_open.target` に前回の写しの絶対パスを送る。`carried` は前回の指摘の数で、指摘が無ければ省略する。

| カードの欄 | 型と上限 |
|---|---|
| `id` | 英数字とハイフン、1〜40 字。入力での省略時は `c1`、`c2` などを付ける |
| `kind` | `look`、`text`、`change`、`behavior`、`decision` |
| `title` | 1〜60 字 |
| `ask` | 1〜200 字 |
| `show` | 見せるものの配列、1〜4 件 |
| `before?` | 変更前の見せるもの 1 件 |
| `options?` | カード独自の指摘候補、最大 4 件、各 30 字まで |
| `refs?` | 関連箇所のパスと行、最大 4 件 |

各 `show` と `before` には `type` と任意の `label`（1 行・60 字まで）がある。`path` を指定する入力では絶対パスか会話の作業フォルダからの相対パスを使う。応答の `path` はホストが保存した写しの絶対パス。`bytes` はバイト数、`mime` はメディアタイプ、`width` と `height` はピクセル。画像と動画は既存のファイル読取・転送を使う。HTML は写しのパスを `preview_open.target` に指定し、返った URL を既存のトンネルで開く。開発サーバーの URL は既存のトンネルで直接開く。

| `type` | 入力 | 詳細で返す欄 |
|---|---|---|
| `image` | `path`（PNG、JPEG、GIF、WebP、BMP。20 MiB まで） | `path`、`bytes`、`mime`、`width`、`height` |
| `text` | `text`（Markdown、2,000 字まで） | `text` |
| `diff` | `patch`（unified diff、200,000 字まで）、または `file` と `range`（`working` / `staged`） | `patch`（200 行かつ UTF-16 コード単位で 20,000 まで）、切り詰めた場合は `truncated: true` |
| `video` | `path`（MP4、MOV。100 MiB まで） | `path`、`bytes`、`mime` |
| `html` | `path`（`.html`、5 MiB まで）、`width?` | `path`、`bytes`、`mime`、`width?` |
| `url` | `url`（ポート付き HTTP ループバック URL）、`width?` | `url`、`width?` |

HTML と URL の `width` は任意で、描画幅を 1〜4096 の整数で指定する。1 組の写しの合計は 300 MiB まで。HTML は 1 ファイルにまとめる。保存した HTML のプレビューはその 1 ファイルを配信し、別ファイルへの相対参照を検出したときは登録時に `warnings` を返す。

## CLI と hub

`tailii-host review` は同じ OS アカウントの `~/.tailii/run/hub.sock` に 1 要求だけ送る。行は UTF-8 の NDJSON。要求は `{ type: "review_cards_request", v: 1, id, op, ... }`。応答は `{ type: "review_cards_response", v: 1, id, ok, ... }`。`id` は要求ごとの相関 ID。

| `op` | 要求の追加欄 | 成功の追加欄 |
|---|---|---|
| `put` | `input`（標準入力の `{ title?, cards }`、題は 1 行・60 字まで、カードは 1〜24 枚）、`cwd`、`conversation?`、`environmentConversation?`、`codexThreadId?`、`add?` | `deckId`、`cards`（枚数）、`conversation`、`warnings`（文字列配列） |
| `show` | `deckId` | `deck`（詳細） |
| `list` | `cwd`、`conversation?`、`environmentConversation?`、`codexThreadId?` | `decks`（対象の会話の要約の配列） |

`put` は利用者の答えを待たず、保存できた時点で返す。既存の開いた組は `superseded` にする。`add: true` は現在の開いた組へカードを追加し、開いている組がなければ `deck_not_open` を返す。`put` と `list` は明示の `conversation`、`TAILII_CONVERSATION` 由来の `environmentConversation`、登録済みの Codex 会話と一致する `codexThreadId`、`cwd` が一致する唯一の稼働中の会話、の順に対象を決める。

フックの問い合わせ（確認カードを自動で出す）も同じ socket に 1 要求だけ送る。要求は `{ type: "review_auto_hook", v: 1, id, event, session, conversationId?, promptId?, slash?, subagent?, stopHookActive? }`。`event` は `UserPromptSubmit` か `Stop`、`session` は会話名、`conversationId` はフックの入力の `session_id`、`slash` は発話がスラッシュコマンドか（先頭の語が `/` の直後に英数字が続くコマンド名の形のときだけ。添付の絶対パスで始まる発話は含めない。本文は送らない）、`subagent` は `agent_id` 付きの発話・終わりか。応答は `{ type: "review_auto_hook_result", v: 1, id, context?, block? }`。`context` は UserPromptSubmit で `additionalContext` に渡す指示、`block` は Stop を止める念押しの文。どちらの文にも会話名を埋めた `tailii-host review put --conversation '<会話名>' --json` と `tailii-host review guide` の参照が入る（念押しだけでも出せるように）。どちらも無ければフックは無出力で通す。フックは 1.5 秒で返らない・接続できないときも通す。フックは `~/.tailii/review-cards/auto.json` にオンの会話が 1 件も無い（読めない・壊れているときも）ときは hub に聞かない。UserPromptSubmit は処理開始の `session_processing` を送ってから聞き、Stop は聞いてから完了を送る（止めたときは完了を送らない）。ファイルを変えるツールの実行は、フックが engine relay へ送る `session_processing`（`event: "PostToolUse"`）の `editedFiles: true` で hub へ届く。

失敗の追加欄は `error`。対象会話が決まらない場合は `conversation_ambiguous` と候補の会話名、カードの不備は `invalid_card` と該当する入力欄を返す。CLI の `--json` は応答から `type` と相関 `id` を除き、標準出力に JSON 1 個を返す。標準入力の上限は 1 MiB。終了コードは 0（成功）、1（内部エラー）、2（入力や会話の指定）、3（対象なし）、6（hub に接続できない、または答えを送信中）、7（時間切れ）。`put` の応答が途切れた場合は `list` で保存結果を確認してから再度実行する。
