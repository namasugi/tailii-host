# タスク管理の制御プロトコル v1

## 接続と互換性

engine の制御チャネルで 1 行 1 JSON（NDJSON）を使う。行は LF（0x0A）だけで区切る。JSON の文字列の中の U+2028 / U+2029 は行の区切りではない（送る側は `\u2028` / `\u2029` にエスケープし、読む側は生の文字も受け付ける）。engine が解読できなかった行がタスク管理の要求で `type` と `id` を読めるときは、対応する応答型の `invalid_task` を返す（黙って捨てない）。各メッセージには `type` と制御プロトコルの `v`（1 または 2）を載せる。`channel_hello.taskQueue: 1` は独立した機能の版番号で、host がタスク管理の要求に応答できるときに広告する。理解できる版の広告がある接続でタブを表示し、タスク管理の要求を送る。Pro の判定はアプリ側で行う。

要求には空でない文字列の `id` を付け、応答は同じ `id` を返す。`taskId` は操作対象のタスクを指す。要求の `id` は依頼 ID を兼ね、アプリから受けた操作の依頼元は host が `app` と確定する。将来の操作の共通の欄は `origin: app | command | bot` と `requestId`。

未知の `type` は行ごと読み飛ばし、既知のメッセージに追加された未知の欄は無視する。任意欄は省略し、明示的に定義した場合に `null` を使う。時刻は host の Unix epoch ミリ秒、個数とミリ秒は JSON の整数、ID は不透明な文字列として扱う。変異を伴う要求に既知の欄の不正な型や値があれば既存のデコードエラーとして破棄する。正しい形で意味上受理できない依頼には、対応する応答で `ok: false, error: <コード>` を返す。

`reason.code`、`attention.code`、`lastFailure.code`、`error` は将来増える文字列。知らないコードや値の足りない理由を受け取ったアプリは、その行を保持して状態に合う汎用表示を使う。`reason.values` の未知のキーや追加の値の型は読み飛ばせる。新しい状態や実行方法の文字列を受け取った場合も、アプリは該当行を汎用表示にして対応を判断できる操作だけを出す。

## メッセージ

| アプリ → host | 要求の追加欄 | host → アプリ | `ok: true` の追加欄 |
|---|---|---|---|
| `task_list_request` | `cwd?`、`watch?`、`endedLimit?`、`endedBefore?`、`endedSince?`、`supportsTaskExecutionBot?` | `task_list_response` | `project?`、`tasks`、`settings`、`slots`、`attentionByProject`、`pauseReason?`、`lastSummary?`、`schedules?`、`scheduleTimeZone?`、`supportsExclusiveTags?`、`supportsTaskReopen?`、`supportsTaskReviewReopen?`、`supportsTaskCodexSandbox?`、`supportsTaskListPaging?`、`supportsTaskExecutionBot?`、`supportsTaskAutoMerge?`、`supportsTaskAutoMergeReopen?`、`supportsTaskReopenDraft?`、`supportsTaskManualCompletion?`、`supportsTaskMergeFailureCompletion?`、`supportsTaskReviewCards?`、`supportsTaskReviewCardRequests?`、`supportsTaskLookup?`、`supportsTaskReopenExecution?`、`endedTotal?`、`endedHasMore?` |
| `task_detail_request` | `taskId` | `task_detail_response` | `task`（詳細） |
| `task_lookup_request` | `taskIds`（1〜50 件。重複可） | `task_lookup_response` | `tasks`（見つかったタスクの一覧の行。重複を除いた要求の順）、`missingIds`（記録の無い ID） |
| `task_put` | `taskId?`、`draft?`、`task`（変更欄） | `task_put_result` | `task`（一覧の行）、`replayed?`（同じ依頼 ID の再送で、先に登録した行を返したとき `true`。送った変更欄は反映していない） |
| `task_action` | `taskId`、`action`、`presetId?`、`execution?`、`note?`、`reviewAttempt?`、`createWorktree?`、`autoMerge?`、`draft?`、`deckId?`、`cardAnswers?`、`permissionMode?`、`codexSandbox?` | `task_action_result` | `taskId`、`task`（一覧の行。削除では省略） |
| `task_reorder` | `ids`（並べたタスク ID の配列） | `task_reorder_result` | 追加欄なし |
| `task_settings_set` | `patch`（設定の変更欄） | `task_settings_result` | `settings`（変更後の設定全体）、`supportsTaskAutoMerge?`、`supportsTaskAutoMergeReopen?`、`supportsTaskReviewCards?` |
| `task_schedule_put` | `scheduleId?`、`schedule`（繰り返し予定の変更欄） | `task_schedule_result` | `scheduleId`、`schedule`（保存した予定） |
| `task_schedule_remove` | `scheduleId` | `task_schedule_result` | `scheduleId` |
| `task_merge_request` | `taskId`、`attempt`、`target`、`method`、`onConflict`、`endAfter`、`requestId`、`sourceHead?`、`targetHead?`、`commitTemplate?`、`allowTargetAdvance?` | `task_merge_result` | `taskId`、`task?`（一覧の行） |

`ok` は全応答に必須。失敗応答の追加欄は文字列の `error`。アプリはコードを表示文言へ変換する。

`task_action` の `reopen` には、同じ会話のまま次から使う権限 `permissionMode`（`default` / `acceptEdits` / `plan` / `auto`。API 作業は `dontAsk` も）と、Codex のサンドボックス `codexSandbox`（`read-only` / `workspace-write` / `danger-full-access`）を付けられる（2026-12-03）。実行方法とモデルは変えない。ほかの操作・API 単発・Codex 以外の `codexSandbox` は `invalid_task`。host は実行の設定に保存し、Codex はその会話の分のサンドボックスも合わせて次のターンから使う。確認カードからの差し戻し（`deckId` 付き）でも同じく受ける。Claude の許可モードを変えたとき（差し戻し・会話のあるタスクの編集）は、続きを送る前に会話の許可モードを読み、違えば切り替える。閉じていた会話も開き直した後にそろえる（再開のときに許可モードが渡らないことがあるため）。そろえられなければ元のモードへ戻し、送らずに `permission_mode_change_failed`（自動リトライの対象）で失敗させる。会話の中で利用者が手で変えた許可モードは、タスクの設定を変えない限り上書きしない。コマンドからの差し戻しでは、承認なしの設定は今までどおり「承認なしの実行設定を許可」で確かめる。対応の目印は `task_list_response.supportsTaskReopenExecution`。

`task_lookup_request` は、一覧に読み込んでいないタスク（詳細の先行タスクのうち、読み込んでいない古い完了分・別のプロジェクト・削除済み）を 1 回でまとめて引く（2026-12-03）。行は一覧と同じ形（待機の理由・`worktreePresent` を含み、`prompt` などの詳細の欄は無い）で、プロジェクトを問わず返す。bot からは `bot_task_operation_denied`。対応の目印は `task_list_response.supportsTaskLookup`。無い host では、アプリは 1 件ずつ `task_detail_request` で引く。

`task_changed` は host → アプリの更新通知で、欄は `type` と `v`。タスク、繰り返し予定、枠、設定、各プロジェクトの要対応数、直近のまとめの更新を知らせる。短い間隔の変更は 1 件の通知にまとまることがある。受け取ったアプリは選択中の `cwd` で一覧を取り直す（終わったタスクを読み込み済みなら、その末尾を `endedSince` に載せる。下の「終わったタスクの区切り」）。詳細を開いている場合は対象の詳細も取り直せる。会話のタブとタスク管理のタブのどちらかの一覧側が前面に見えている間は `task_list_request.watch: true` で購読する。会話画面だけが見えている間と背景では `watch: false` で解除する。省略は現在の購読を保つ。購読は制御チャネルごとで切断時に解かれる。再接続時は一覧を取り直し、その時点の画面に合わせて購読を設定する。画面外でも明示的な一覧要求でバッジの数を更新できる。

`session_list_response.sessions[]` と `claude_session_list_response.claudeSessions[]` の要素に任意の `taskId` を足す。タスクが台帳に載っている間は、「実行方法を変えてリトライ」する前の会話も含め、紐づく会話行にアイコンを付ける。削除や期限切れの後は host が `taskId` を省略する。Codex の対象会話には `taskCodexSandboxScope: "work" | "review"` を返す。作業会話は会話ごとの設定を引き継ぎ、自動確認の会話は読み取り専用を表示する。削除したタスクへのリンクや印は出さない。

### 通知とお知らせ一覧

`lastSummary` は host 全体で直近に確定した「全部終わったら 1 通」のまとめ。選択中のプロジェクトや `cwd` の有無に関係なく、同じ値を返す。形は `{ id, atMs, completed, failed, cancelled }`。時刻は epoch ミリ秒、各件数は 0 以上の整数。初回のまとめがまだ無いときは省略する。アプリは接続先と `id` を組にして、お知らせ一覧に 1 行残す。プッシュを受けた場合も、同じ `id` なら 1 行にまとめる。

待機（開始時刻が未来のものを含む）、起動中、実行中、ターンの途中の要対応、やり直し待ちがすべてなくなった時点で、終わったタスクを集計する。同じ期間に同じタスクがやり直された場合は最後の結果を数える。自己確認待ちに入ったタスクは完了に数える。下書き・手動の保留・利用枠や予算の持ち越しはまとめの確定を待たせない。持ち越したままのタスクは件数に含めない。`notifyWhenQueueEnds` がオフで区切りを迎えた場合は、その期間の件数をそこで締める。

「判断が必要なものだけ」では、利用枠を待っているタスクが最初に現れてから 1 秒後に、待っている件数を 1 通にまとめる。待っているタスクが一度 0 件になると、次の待ちを新しく数える。利用枠のまとめは `lastSummary` に含まれない。終了のまとめは配送より先に保存するため、hub の入れ替えで通知が届かなかった場合も一覧の `lastSummary` から確認できる。

`channel_hello.taskNotifications: 1` は、タスクの通知が確定した時点で host が配信を判断する機能の印。対応端末への前面通知 `task_notification` と背景プッシュ、端末登録の印は [push v1 のタスク通知](push-v1.md#7-タスク管理の通知) を参照。前面の通知は一覧の `watch` と独立している。タスクのターンでは確定済み通知を使い、生の Stop や一時的な失敗からローカル通知を組み立てない。タスクが終わった後、利用者が同じ会話で手動で続けたターンには、通常の会話の通知規則を適用する。

## 一覧とプロジェクト

- `cwd` はアプリで選んだ作業フォルダのパス。host は解決結果を `project: { path, kind }` で返す。`kind` は `git` または `directory`。`path` は git なら本体のルート（linked worktree や配下のフォルダも本体に寄せる）、git の外なら作業フォルダの実体のパス。タスク実行中に会話の作業フォルダが変わっても、枠は登録時のプロジェクトで数える。`cwd` を省略すると `project` と `slots.project` は省略され、`tasks` は空配列になる。設定、全体枠、バッジの数は取得できる。
- `tasks` は選択中のプロジェクトの一覧。各行は下の共通欄と `promptPreview: String`、`promptTruncated: Bool` を持つ。プレビューは先頭 160 Unicode コードポイントまで。`promptTruncated` は全文より短いとき true。詳細はプレビューの 2 欄に代わって全文の `prompt` を持つ。編集開始時は ID で詳細を取得する。`completed`・`acknowledged`・`failed`・`cancelled` は終了から 30 日で掃除する（下記の `failureNeedsAttention` を除く）。
- `attentionByProject` は `{ project: { path, kind }, count: Int }` の配列。`attention`（枠を譲った行を含む）と、完了済みでも `result.merge.state: "failed"` の行、bot・マネージャーが提案した下書きと `tailii-host ops task create --draft` で作った下書き（どちらも、まだ一度も試していないもの）を数える。差し戻して下書きに戻した行（`attempt` が 1 以上）は数えない。載っていないプロジェクトは 0。タブのバッジは全要素の合計、チップの角は選択中の `project.path` を除く合計、選択シートは `project.path` ごとの数を使う。
- `slots` は `{ global: { used, limit }, project: { used, limit } }`。`project` は選択中の枠。応答後の処理再開や「今すぐ始める」により `used` が `limit` を超えることがある。将来の自動調整は枠に任意欄を追加して運ぶ。
- `pauseReason` は新しい開始が止まっているときの `TaskReason`。停止ファイルによる一時停止も `paused` で表す。設定の `settings.paused` はアプリで変更できる停止スイッチの値。
- `supportsExclusiveTags: true` は排他タグに対応する host の印。タグ付きの登録・編集は、この欄を確認した接続で行う。engine が未対応の hub へつなぎ直した場合、タグの設定や解除は `exclusive_tags_unsupported` で失敗し、台帳を変更しない。
- `supportsTaskReopen: true` を返す host は完了タスクの差し戻しを受け付ける。アプリは現在の接続の一覧応答でこの欄が true の場合に操作を出す。
- `supportsTaskReviewReopen: true` を返す host は、さらに確認待ち（`attention.code: "self_review"`）の `reopen` と、指摘の添付の参照行を受け付ける（下の「差し戻し」）。アプリはこの欄が true の場合だけ、確認待ちに「差し戻す」と、差し戻しの添付を出す。
- `supportsTaskReopenDraft: true` を返す host は、`reopen` に `draft: true` を付けて待機ではなく下書きへ戻す差し戻しを受け付ける（下の「下書きへ差し戻す」）。印の無い host は `draft` を読まずに待機へ戻して始めるので、アプリはこの欄が true の接続でだけ「下書きに戻す」を出し、`draft` を送る。
- `supportsTaskManualCompletion: true` を返す host は「別の場所で実行中」の通常タスクを手動で完了できる。アプリは現在の接続の一覧応答でこの欄が true の場合だけ操作を出す。
- `supportsTaskMergeFailureCompletion: true` を返す host は、自動取り込みに失敗した完了タスク（`result.merge.state: "failed"`）も `complete_manually` で要対応から外せる（下の「操作」）。アプリは現在の接続の一覧応答でこの欄が true の場合だけ、取り込み失敗の行と詳細に操作を出す。
- `task_list_response.supportsTaskFailureRecovery: true` は失敗したタスクを「確認待ち」「保留」に戻せる印。一覧の全ページを `task_list_request.supportsTaskFailureRecovery: true` で要求すると、作業会話とワークツリーが記録されている通常タスクの `not_delivered` による失敗を要対応の件数に含め、完了の件数とページから外す。一覧と詳細の `failureNeedsAttention: true` はこの行の目印。保存済みの `failed` を含み、手動で状態を変えるか削除するまで、タスクとワークツリーを自動の片付けの対象にしない。
- `supportsTaskCodexSandbox: true` を返す host は Codex タスクごとのサンドボックス設定に対応する。アプリは現在の接続でこの欄を確認して選択肢を出す。
- `supportsTaskAutoMerge: true` を返す host は完了後の自動取り込みに対応する。アプリは現在の接続の一覧・設定応答でこの欄を確認して設定と登録の入口を出す。

### 終わったタスクの区切り

完了が溜まっても一覧を軽く保つため、終わったタスク（`completed`・`acknowledged`・`failed`・`cancelled`）だけを新しい順に区切って返せる。取り込み失敗（`result.merge.state: "failed"`）と、それ以外の状態（要対応・実行中・起動中・待機（`queued`・`deferred`）・下書き・未知の状態）は全件を返す。

- 並びは `endedAtMs`（無ければ `createdAtMs`）の降順、同じ値は `id` の降順。`id` は UTF-16 の単位で比べる（host の ID は ASCII）。アプリの「完了 · 今日」「完了 · 以前」の並びと同じ。「今日 / 以前」の区切りは今どおりアプリが決める。
- `task_list_request.endedLimit` は返してほしい終わったタスクの件数（1 以上の整数）。host は 500（`endedSince` の取り直しでは 2000）を上限に丸める。この欄か `endedBefore`・`endedSince` を送った要求だけを区切る。どれも無い要求（古いアプリ、CLI）には今どおり全件を返す。
- `task_list_request.endedBefore: { endedAtMs, id }` は続きの目印。`endedAtMs` は直前に受け取った最も古い行の `endedAtMs ?? createdAtMs`、`id` はその行の ID。この組より古い終わったタスクだけを `endedLimit` 件（省略時 50）まで返し、終わっていない行は `tasks` に含めない。この応答では `missions` と `schedules` を省く（`settings` などの必須の欄は付ける）。件数の位置ではなく組で指すので、間に行が増えても消えても重複や抜けが出ない。目印の行自身が削除や期限切れで消えていても続きは決まる。
- `task_list_request.endedSince: { endedAtMs, id }` は取り直しの目印。形は `endedBefore` と同じで、読み込み済みの最も古い行を指す。終わっていない行は全件、終わった行はこの組以上（目印の行自身を含む新しい側）を新しい順に `endedLimit` 件（省略時・上限とも 2000）まで返す。待つ間に終わったタスクは新しい側に足され、読み込み済みの末尾は押し出されない。目印の行が消えていても、それより新しい行は欠けない。`endedBefore` と両方あれば `endedBefore` を使う。
- 応答の `endedTotal` は絞り込み後の終わったタスクの総数（目印より新しいものも含む）、`endedHasMore` は返した最後の行より古い終わったタスクが残っているか。
- `supportsTaskListPaging: true` は区切りに対応する host の印。対応 host は `endedLimit` の有無に関係なくこの印と `endedTotal`・`endedHasMore` を返す（全件を返したときは `endedHasMore: false`）。
- アプリは選択中の `cwd` の一覧要求に毎回区切りの欄を載せる。終わったタスクをまだ読み込んでいなければ `endedLimit: 50`。`task_changed` やつなぎ直しで取り直すときは、読み込み済みの末尾を `endedSince` に、`endedLimit: 2000` を載せる（件数で頼むと、待つ間に終わったタスクに末尾が押し出されたり、取り直しのたびに件数が膨らんだりする）。取り直しで終わったタスクが 1 件も残らず `endedHasMore: true` なら、目印なしで先頭から読み直す。完了セクションの末尾が見えたら `endedBefore` を付けて次の 50 件を頼む。続きの応答は、目印が今の一覧の最も古い行と一致するときだけ足す（取り直しで末尾が変わっていれば、今の末尾から頼み直す）。続きの応答より前に出した取り直しの応答は採用せず、読み込み済みの件数で頼み直す。読み込み中は末尾に進行表示（切断中など頼めない間は回さない）、失敗は「再読み込み」、最後まで読めば「全 N 件」を出す。失敗の表示は同じ接続で末尾が変わらない間だけ残し、つなぎ直しや末尾の変化の後は自動の読み込みに戻す。`endedHasMore: true` なのに足せる行が 1 件も無い続きの応答は失敗として扱い、頼み続けない。この失敗の「再読み込み」は目印を捨てて先頭から読み直す。「完了 · 以前」の見出しの数は `endedTotal` から今日の分を引いた数。「以前」をまだ 1 件も読めていない間に続きがあれば、「今日」の数に「+」を付ける。登録画面の文脈（先行タスクの候補は進行中・下書きの行と、worktree が残る完了行）は読み込み済みの一覧を使う。選んだフォルダが編集中のタスクのプロジェクトに解決され、そのタスクが読み込んでいない古い完了分を先行タスクに持つときだけ、`endedLimit` を付けずに取り直す。区切らずに読んでも無かった先行タスク（期限切れ・削除済み）は、次から求めない。読み込み済みが 2000 件を超えた後の取り直しは新しい側の 2000 件に戻り、末尾が見えれば続きを読み直す。手元の操作で読み込み済みの末尾より古い終わった行になったタスクは手元に置かず、その位置まで読み進めたときの続きで受け取る。
- 互換: アプリは `supportsTaskListPaging: true` を受け取った接続でだけ `endedBefore` を送り、`endedHasMore` を信じる。印の無い応答（古い host、または古い engine が新しい欄を落とした応答）は全件として表示する。古いアプリは `endedLimit` を送らないので、新しい host からも全件を受け取る。`missionId` を指定した要求や、編集中のタスクが読み込んでいない古い完了分を先行タスクに持つときの登録画面の文脈取得のように、`endedLimit` を送らない要求も全件になる。

## 確認カード

`task_list_response.supportsTaskReviewCards: true` がタスク連携の印。`task_settings_result` にも同じ印を返す。engine は内部の `hub_hello_ack.supportsTaskReviewCards` を確認し、非対応の hub へカードの欄が付いた変更を中継しない（`task_review_cards_unsupported`）。

- `task_put.task.reviewCards` は真偽値または `null`。新規の省略と `null` は `settings.projectOverrides[].reviewCards` の現在の値を写す。プロジェクト既定がなければオフ。既存のタスクの編集で欄を省略すると保存値を引き継ぐ。繰り返し予定はこの設定を持たず、実際に作ったタスクへその時点の既定を写す。変更は `task_settings_set.patch.projectReviewCards: { projectPath, reviewCards }` で行い、`null` でプロジェクトの指定を外す。
- 一覧・詳細の `reviewDeck` は `{ deckId, cards, state, carried?, ok?, fix? }`。現在の試行に属する最新の組が対象。利用者の確認待ちで開いた組、利用者の確認待ち・完了で答え済みの組、完了後に頼んでできた開いた組を返す。`cards` は枚数、`carried` は前回の指摘の数、`ok` と `fix` は答え済みの内訳。カード本体は [確認カード v1](review-cards-v1.md) の `review_cards_get_request` で読む。
- 利用者の確認待ちの `approve` と `reopen` に `reviewAttempt`、`deckId`、`cardAnswers` を付けると、タスクの判断とカードの答えを一緒に確定する。`cardAnswers` の要素は [確認カード v1](review-cards-v1.md) の `answers` と同じ。`approve` は全件 OK、`reopen` は指摘が 1 件以上必要で、`note` を省略できる。既存の添付とワークツリー関連の指定は差し戻しの規則に従う。
- 試行番号や対応する開いた組が変わったときは `stale_deck`、カードの答えが正しくないときは `invalid_answer` を返す。カードの欄を省略した `approve` / `reopen` も引き続き使える。承認と自動取り込みの順序は同じ。`task_attention` の `self_review` の通知には、開いた組があれば「確認カード N 枚」を本文に足す。
- `task_list_response.supportsTaskReviewCardRequests: true` はあとからカードを頼める印。一覧と詳細に `canRequestReviewCards: true` が付いたタスクには `task_action` の `request_review_cards` にタスク ID と `reviewAttempt` を添えて送る。元の会話に作成の指示を届け、試行番号とタスクの状態を保つ。作成中は `reviewCardsCreating: true`、作成のターンが終わると `reviewDeck` を返す。完了後に頼んだカードの答えは `review_cards_answer` で元の会話へ送る。
- 試行や状態が変わったときは `invalid_state`、会話の処理中は `review_cards_session_busy`、元の会話を使えないときは `review_cards_session_unavailable`。配送できなかった場合は `review_cards_delivery_failed`、配送を確かめられない場合は `review_cards_delivery_unknown`。受け付けた依頼と配送不明の依頼は、同じ ID で打ち直すと保存済みの作成状態を返す。

## タスクの共通欄

| 欄 | 型と意味 |
|---|---|
| `id` | タスク ID |
| `title` | タイトル。省略時の生成は内容の先頭の空白を除き、最初の行から 80 Unicode コードポイントまで |
| `cwd`、`project` | 作業フォルダのパス、host が解決したプロジェクト |
| `priority` | `highest`、`high`、`medium`、`low` の順。既定は `medium` |
| `order` | 同じ優先度内の順序を表す 0 以上の整数。小さい値から。既定は登録順 |
| `execution` | 登録時点の実行設定の写し。下の「実行方法」を参照 |
| `executionBotId?` | 作業会話で使う bot の ID |
| `createWorktree` | Bool。新規の既定は「ワークツリー作成の既定」を参照 |
| `exclusiveTag` | 任意の文字列。同じ host のプロジェクト間で共通 |
| `inheritWorktreeFrom?` | 旧版で先行タスクの worktree を引き継いだ際の ID |
| `worktreePath?` | 実際に使った worktree のパス。起動時に分かった時点で載る |
| `worktreePresent?` | 一覧の完了行で、記録された worktree が現在も残っているか |
| `conversationCwd?` | 詳細のみ。既存会話の実在する作業フォルダ。会話を開き直す前でも削除済みの管理 worktree は戻り先を返す。Git 画面にはこのパスを使う |
| `canCreateWorktreeOnReopen?` | 詳細のみ。既存会話を同じリポジトリの本体チェックアウトから差し戻す際、ワークツリーを作成できる場合に `true` |
| `scheduleId?`、`scheduleOccurrenceMs?` | 繰り返しから作られたタスクの元の予定 ID と、予定されていた時刻 |
| `dependsOn` | 先に完了が必要なタスク ID の配列。既定は空配列。依存は同じプロジェクトで設定する |
| `notBeforeMs?` | 開始できる最初の時刻 |
| `notifyOnCompletion?` | Bool。true で個別の完了通知を有効、false で無効、省略で設定に従う |
| `confirmation` | `none`、`self`（次のタスクへ進む前に利用者が確認する。画面では「自分」）、`manager`（担当が確認する）。既定の決め方は「設定」を参照 |
| `confirmedAtMs?`、`confirmedBy?` | 確認が通った時刻と確認者（`self` または `manager`）。担当から利用者に確認を引き継いだ場合は `self`。確認なしでは省略 |
| `mergeFailureCompletedAtMs?` | 自動取り込みの失敗を利用者が `complete_manually` で完了にした時刻。この試行では自動で取り込み直さない。差し戻し・やり直しで消える |
| `reviewCards?` | 登録時に写した確認カードの指定。従来の欄なしのタスクはオフとして扱う |
| `reviewDeck?` | 現在の試行に属するカードの要約。「確認カード」を参照 |
| `canRequestReviewCards?` | あとからカードを頼める場合に `true` |
| `reviewCardsCreating?` | あとから頼んだカードを作っている間は `true` |
| `autoMerge?` | 登録時に写した自動取り込みの設定。下の「完了後の取り込み」を参照 |
| `result.merge?` | 取り込みの状況と結果。下の「完了後の取り込み」を参照 |
| `status` | 下の状態表の値 |
| `reason?` | `{ code, values? }`。待機の理由（`queued`・`deferred`） |
| `attention?` | `{ code, sinceMs }`。要対応の種類と応答待ちが始まった時刻 |
| `startNow?` | 次の開始で全体上限と時刻指定を免除する指定が保留中なら true |
| `attempt` | 現在または最後の試行番号。未試行は 0、初回は 1。手動のやり直しでも番号は進む |
| `lastFailure?` | `{ code, attempt, atMs }`。直近の失敗の理由、試行番号、時刻 |
| `sessionName?`、`sessionId?` | 会話名と会話 ID。確定した欄から載せる |
| `createdAtMs`、`startedAtMs?`、`endedAtMs?` | 登録、直近の試行の開始、終了の時刻 |
| `outcome?` | `success`、`interrupted`、`error`、`budget_reached` |
| `createdBy`、`requestId` | 登録した依頼元（`app`、`command`、`bot`）と登録時の依頼 ID。編集しても登録時の値を保つ |

開始順は優先度、`order`、`createdAtMs` の順。始められない行を飛ばし、1 回の判定につき 1 件を選ぶ。開始の計算では、待機中または自動再試行待ちのタスクから、そのタスクの先行タスクへ推移的に優先度を繰り上げる。`priority` は登録時の値を返す。

### 実行方法

| `execution.method` | 意味 | `model` | `permissionMode` |
|---|---|---|---|
| `claude` | Claude の定額プラン | 任意。省略は既定のモデル | `default`、`acceptEdits`、`plan`、`auto` |
| `claude_api` | Claude の API キー（API 作業） | 必須 | `default`、`acceptEdits`、`plan`、`auto`、`dontAsk` |
| `codex` | Codex | 任意。省略は既定のモデル | `default`、`acceptEdits`、`plan`、`auto` |

`permissionMode` は必須。通常の Codex タスクでは、モードをターンごとの承認方針に写す。Claude の定額プランと API 作業の `effort?` は `low`、`medium`、`high`、`xhigh`、`max`。Codex の `effort?` は空白だけではない文字列で、モデル一覧が返す `ultra` や `persistent` も指定できる。API 単発では工数を省く。

タスク、実行プリセット、繰り返し予定、実行設定を変えるリトライは同じ `effort` を使う。Codex の工数は、保存データや応答を読むときも元の文字列を保持する。host は送信前に会話の設定と Plan モードを反映した実際のモデルの工数一覧と照合し、対応していればその値を新しいターンへ渡す。対応しない値は `bad_effort` で止める。工数の省略は従来どおり Codex の既定を使う。旧版との組み合わせと host を戻す手順は [タスク管理の設計書](../docs/task-queue.md#codex-の工数と旧版との互換性) を参照。

`execution.codexSandbox?` は `method: "codex"` のときだけ使える。値は `read-only`（読み取り専用）、`workspace-write`（作業フォルダに書き込み）、`danger-full-access`（制限なし）。指定した値はタスクの実行設定の一部として保存し、タスクの起動・ターンに適用する。プリセットと繰り返し予定も実行設定として保持する。

省略は「Codex 設定を使用」。既存の保存データでこの欄がない場合も同じ。新規スレッドは作業フォルダに対するホストの Codex 設定に従い、既存スレッドは現在のスレッド設定を保つ。編集時に `execution` 自体を省略すると実行設定を保持する。継承に戻すには `codexSandbox` を省いた `execution` 全体を送り、変更欄のオブジェクト（`task_put.task`、`task_schedule_put.schedule`、または `task_settings_set.patch`）に `supportsTaskCodexSandbox: true` を付ける。`task_action` の再試行で実行設定を置き換える場合は同じ印を要求の直下に付ける。印のない旧クライアントが同じ実行方法を編集してこの欄を省略したときは、既存の明示値を保つ。プリセットを明示的に選び直したときは、選んだプリセットの値を写す。`codexSandbox: null` は受け付けない。

タスクの作業会話を手動で開き直したときは、その会話で最後に受理された明示値、その会話のタスクに保存された指定値、スレッドの現在の設定の順に使う。利用者がその会話でサンドボックスを選んだ直後の送信をキューに引き取るときだけ、`codex_turn_start` に `sandbox` と `taskSandboxOverride: true` を付ける。アプリは受付済みの発話の配送・再照合では同じ指定を使う。ホストは受理された明示値を会話 ID ごとに保持する。既存タスクの作業会話に旧アプリが共通設定の値を印なしで渡した場合も、同じ順で設定を引き継ぐ。自動確認の Codex は読み取り専用・承認なしで動く。削除や 30 日の期限切れでも、同じ Codex スレッドの明示値と検証による読み取り制約をホストが保つ。スレッドの記録を保存してからタスクを削除する。

実行中のターンと異なるサンドボックスを指定した `codex_turn_start` は、そのターンへの追送を行わず `status: "failed"`、`error: "task_sandbox_turn_active"` を返す。発話は未配送なので、ターン終了後に同じ `clientUserMessageId` で再送できる。

`claude_api` のときは `budget: { turnUsd, conversationUsd, maxTurns }` が必須。既存の API 作業と同じく `turnUsd` は 0〜50 USD、`conversationUsd` は 0〜500 USD、`maxTurns` は 0〜200 の整数。それぞれ 0 は上限なし。入力の初期値は API 作業と同じ 1 USD、10 USD、30 回。API 作業は既存の `ApiAgentConfig.keySource` と同じ `keySource?` を選べる。`{mode: "automatic"}`、`{mode: "file", path}`、`{mode: "environment", environmentVariable}`（それぞれ任意の `workspaceId` 付き）。省略は API 作業の既定。API キー本体はこのメッセージに含めない。

### 状態と要対応

| `status` | 表示・意味 | 枠 |
|---|---|---|
| `draft` | 下書き | — |
| `queued` | 待機 | — |
| `starting` | 起動中 | 使用中 |
| `running` | 実行中 | 使用中 |
| `attention` | 要対応 | ターン途中の要対応は使用中。既定では応答が無いまま 10 分で譲る。自己確認はターン終了時点で枠が空く |
| `deferred` | 待機（制限待ち・保留など） | — |
| `completed` | 完了（結果をまだ開いていない）。会話を開くと `acknowledged` | — |
| `acknowledged` | 完了（結果を確認済み） | — |
| `failed` | 失敗 | — |
| `cancelled` | 中止 | — |

`attention.code` は `approval`（承認）、`question`（設問）、`self_review`（自分の確認）、`codex_start_uncertain`（Codex 会話の作成結果が不明）、`delivery_uncertain`（送信結果が不明）、`held_externally`（他所で動いている）、`result_uncertain`（実行結果を確定できない）、`auto_mode_mcp_blocked`（Claude Code の自動モードが MCP 操作を拒否した）。`self_review` は「完了」を通した時点で `completed` へ進み、後続の依存条件が満たされる。`completed` と `acknowledged` の両方が依存条件を満たす。完了後に会話を前面で開くと `acknowledged` に進む。一覧のプレビューと CLI の購読では進まない。

### 待機の理由（`queued`・`deferred`）

`values` は表示に使う値のオブジェクトで、値は文字列・有限数・真偽値。以下の名前で読む。

| `code` | `values` | 意味 |
|---|---|---|
| `global_limit` | `used`、`limit` | 全体の上限 |
| `project_limit` | `used`、`limit` | プロジェクトの上限 |
| `exclusive_tag` | `tag` | 同じタグを使っているタスクを待つ |
| `dependency_wait` | `taskId`、`title` | 先行タスクの完了や確認を待つ |
| `dependency_worktree_wait` | `taskId`、`title` | 完了した先行タスクの worktree の削除を待つ |
| `dependency_failed` | `taskId`、`title` | 先行タスクが失敗・中止した |
| `dependency_missing` | `taskId` | 先行タスクの結果が分からない |
| `not_before` | `atMs` | 指定時刻を待つ |
| `retry_wait` | `retry`、`limit`、`atMs` | 次の自動やり直しの番号、上限、時刻 |
| `execution_retry_wait` | `method`、`atMs` | 同じ実行方法の自動やり直しを待つ間、新規会話の開始を見送る |
| `usage_limit` | `atMs?`, `estimated?` | 利用枠が戻るまで同じ会話を持ち越す。Codex は既知の回復時刻に続行し、分からないときは 30 秒後に続行を試す（`estimated: true`） |
| `budget_reached` | `kind?` | API 作業の予算に到達。`conversation` は会話の上限、`turn` は今回の金額、`turns` は回数 |
| `queue_order` | 省略 | この判定で先に選ばれたタスクがある |
| `held` | 省略 | 利用者の操作で保留 |
| `paused` | 省略 | 新しいタスクの開始を一時停止 |
| `host_replacing` | 省略 | host の入れ替え中 |

将来の使用量制限・上限額・排他タグ・ホストの余裕も `code` と `values` で表す。先行タスクの記録が削除や期限切れで消えても、既存の後続タスクにはその結果と実際に使った worktree のパスを引き継ぐ。`execution_retry_wait.values.method` は `execution.method` と同じ値。

## 登録、編集、並べ替え

`task_put.task` に渡せる欄は `title?`、`prompt?`、`cwd?`、`priority?`、`execution?`、`presetId?`、`createWorktree?`、`inheritWorktreeFrom?`、`dependsOn?`、`exclusiveTag?`、`notBeforeMs?`、`notifyOnCompletion?`、`confirmation?`、`autoMerge?`、`promptAppendix?`（後述の「定型文」）、`kind?`・`kindInstruction?`（後述の「種別」）。新規は `taskId` を省略し、`cwd` と `prompt` を渡す。下書きに限り空の内容を受け付ける。新規で `draft` を省略すると待機に入る。`draft: true` で下書き保存、既存の下書きを `draft: false` で登録する。編集で省略した欄は保持する。プロジェクトを変えるときに省略された `createWorktree` は移動先の既定を使う。既存の表示状態は `draft` の指定がなければ保持する。下書きを登録したタスク（`draft: false` と後述の `register_proposals`）は、下書きを作った時点ではなく登録した時点で、同じプロジェクト・優先度の並び（`order`）の末尾に入る。まとめて登録した下書きどうしは元の並びを保つ。

`exclusiveTag` は前後の空白を除いて Unicode NFC に正規化し、大文字・小文字を区別する。空文字列は受け付けず、`null` で解除する。起動中・実行中、ターン途中の要対応、自動で会話が再開する利用枠待ちはタグを保持する。利用枠待ちのタグを変更する要求は `invalid_state`。タグの使用中は `start_now` でも待機する。

送信直後の再起動で待機に戻ったタスクは、受領を照合するまでタグを保持する。保留している間も保持し、タグの変更は `invalid_state` を返す。中止する場合は会話の中止を確かめてからタグを解放する。

指定した `presetId` か `execution` で実行設定を選ぶ。両方の指定はエラー。新規でどちらも省略するとプロジェクトの既定プリセット、全体の既定プリセット、Claude 定額プランの `default` の順で当てる。プリセットは選択時の値をタスクへ写す。編集時に両方を省略すると写しを保持する。`title: null` は内容からタイトルを作り直す指定。`notBeforeMs: null`、`notifyOnCompletion: null`、`dependsOn: []` はそれぞれ時刻、通知の上書き、依存を解除する。

後続の新しい会話は、先行タスクが完了してから、そのタスクが使った worktree の実体がなくなるまで待つ。開始後の作業先は後続自身の `createWorktree` に従う。旧クライアントからの `inheritWorktreeFrom` は受理する（ID を渡す場合は `dependsOn` に含める）。旧版ですでに worktree を引き継いだ会話の再開では、引き続きその会話の作業先を使う。

編集できる状態は `draft`、`queued`、`deferred`。`queued` と `deferred` から下書きには戻らない。通信の切断や時間切れで同じ内容を送り直すときは同じ `id` を使う。成功した登録・編集の依頼は、同じ依頼元と ID で再送されても適用し直さず、台帳に残っている同じタスクの現在の行を返す。削除や期限切れでタスクの記録を消した時点で、この照合も終了する。

並べ替えの `ids` は同じプロジェクト・登録上の優先度に属する待機タスクを並べた、重複のない ID の配列。渡した ID が占めていた位置に指定順で入れ直す。成功後は一覧を取り直す。

| `error` | 条件 |
|---|---|
| `not_found` | 詳細、編集、操作、並べ替えで対象 ID が見つからない |
| `invalid_state` | 現在の状態で編集や操作を受け付けない |
| `invalid_cwd` | 一覧または登録・編集で指定した作業フォルダを使えない |
| `invalid_task` | 内容の必須条件、実行設定とプリセットの同時指定、worktree の可否などを満たさない |
| `preset_not_found` | 指定したプリセットが見つからない |
| `invalid_dependency` | 依存先が見つからない、別プロジェクトにある、または重複している |
| `reopen_worktree_planned` | 新しいワークツリーで差し戻す予定のタスク（下書きに戻したものを含む）の編集で、実行方法かプロジェクトを変えた。旧 host は `invalid_state` を返す |
| `dependency_cycle` | 自分自身を含め、変更後の依存が輪になる |
| `invalid_order` | 空の配列、重複、対象の状態・プロジェクト・優先度の不一致 |
| `invalid_settings` | プリセット ID・プロジェクトパスの重複や存在しない既定プリセットの参照など |
| `unavailable` | hub と接続できない、入れ替え中で変更を確定できないなど |
| `storage_failed` | 変更を台帳に保存できない |

## 操作

| `action` | 受け付ける状態 | 効果 |
|---|---|---|
| `start_now` | 待機 | 次の開始で全体の上限と指定時刻を免除する。開始順、プロジェクトの上限、依存、排他タグ、一時停止、host の入れ替えは引き続き適用する |
| `hold` | 待機 | `deferred` / `held` へ移す |
| `resume` | `deferred` / `held` または `budget_reached` | 待機へ戻す。予算の持ち越しは上限を見直してから再開する |
| `cancel` | 待機（`queued`・`deferred`）、起動中、実行中、要対応 | 中止する。動いている場合は会話の中止を確かめてから確定する |
| `retry` | 失敗または中止で、内容がある | 待機へ戻し、自動やり直しの消費回数をリセットする。`presetId` / `execution` を指定すると実行設定の写しを替え、新しい会話で最初から始める |
| `reopen` | `completed` または `acknowledged` の通常タスク。`supportsTaskReviewReopen` の host では確認待ち（`self_review`）も | 指摘を保存し、同じタスクを次の試行へ向けて待機に戻す。`draft: true` では下書きに戻す |
| `archive` | 下書き、完了（`completed`・`acknowledged`）、失敗、中止 | 台帳の行と会話一覧の印を削除する。会話と作業ファイルは保持する |
| `approve` | `attention` / `self_review` | 自分の確認を通す |
| `return_to_review` | 作業会話とワークツリーが記録された通常タスクの `failed` | 同じ試行を `attention` / `self_review` に戻す |
| `return_to_hold` | 同上 | 同じ試行を `deferred` / `held` に戻す。利用者が再開すると次の試行を始める |
| `complete_manually` | `attention` / `held_externally` または `auto_mode_mcp_blocked` の通常タスク。`supportsTaskMergeFailureCompletion` の host では、`result.merge.state: "failed"` の完了（`completed`・`acknowledged`）の通常タスクも | 利用者が確認した同じタスクを `completed` にする。取り込み失敗のタスクでは失敗の記録を外して要対応から外す |

`retry` の `presetId` と `execution` は登録と同じ検証を行い、両方を渡すと `invalid_task`。ほかの操作にこれらの欄を渡しても `invalid_task`。対象が無ければ `not_found`、状態や理由が合わなければ `invalid_state`、未知の操作名なら `unsupported_action`、会話の中止を確かめられないときは `cancel_failed`。アプリは成功応答の行または一覧の再取得で表示を更新する。

`auto_mode_mcp_blocked` ではタスクを要対応に留め、作業会話に自動送信せず、後続タスクと自動取り込みを保留する。利用者が会話を開いて作業の結果を確認してから、必要に応じて手動で完了できる。

`return_to_review` と `return_to_hold` はアプリからの操作で、表示中の `attempt` を `reviewAttempt` に渡す。タスクの会話・ワークツリー・確認履歴・採取済みの結果は引き継ぎ、操作時点では会話を起動・送信しない。確認待ちに戻した試行を `approve` で完了するときも `reviewAttempt` が必要。元の作業ツリーと会話を確かめてから成功として完了し、設定済みの自動取り込みを処理する。結果を採取する場合、送信できなかった試行の応答は参照しない。保留したタスクを再開するときも元の作業先を確かめ、指示を編集していれば同じ会話への新しい送信として扱う。ワークツリーの取り込みを試みて失敗したタスクへの操作は従来どおり。

`complete_manually` はアプリからの操作で、表示中の `attempt` を `reviewAttempt` に渡す。番号が無い、番号が変わった、または保存した会話と現在の会話が一致しない場合は `invalid_state`。対象の会話で処理や応答待ちが続いていれば `task_conversation_busy`。成功時は利用者の確認済みの成功として完了する。手動完了の操作で会話には送信せず、以前の返答をこの試行の結果として採取しない。先行タスクの完了条件を満たし、ワークツリーの待機条件と設定済みの自動取り込みは通常の完了と同じように適用する。 自動取り込みは手動完了時に確認したワークツリーが対象で、会話が別の作業先へ移った場合はその移動先へ自動取り込みを依頼しない。

取り込み失敗の完了タスクへの `complete_manually` も、アプリからの操作で表示中の `attempt` を `reviewAttempt` に渡す（番号が無い・変わった場合は `invalid_state`。アプリ以外からは受け付けず、外部 Bot は `bot_task_operation_denied`、それ以外は `unsupported_action`）。会話の状態は確かめず、会話にも送らない。成功時は `result.merge` を `{ target, aheadCount }` だけにし（`state`・`error`・`paths` などの失敗の欄を外す）、`mergeFailureCompletedAtMs` を記録した行を返す。`status`・`endedAtMs`・`confirmedAtMs`・会話とワークツリーは変えず、通知もしない。この試行では自動取り込みを予約し直さない（hub の再起動でも同じ）。手動の `task_merge_request` は引き続き受け付ける。ワークツリーは消さないので、後続タスクは今までどおりワークツリーの削除を待つ。

アプリは `reopen` に表示中の `reviewAttempt` と指摘本文の `note` を渡す。指摘は前後の空白を除いた 1〜2,000 Unicode コードポイント。空または上限超過の指摘は `invalid_task`。`supportsTaskReviewReopen` の host では、`note` の中の添付の参照行（`- 添付ファイル: @"<ホーム>/.tailii/uploads/task-<UUID>-<名前>"`。タスクの内容の添付と同じ書式）を 2,000 に数えず、5 件まで受け付ける（6 件以上は `invalid_task`）。参照行だけの指摘も受け付ける。会話へはそのまま届き、API 単発では内容の添付と合わせて 5 件までを資料として渡す（超えたら `attachments_too_large` で失敗）。確認待ちからの `reopen` は、担当の bot・検証による自動の往復回数（`review_redo` の 2 回まで）に数えず、今の回数も保つ。試行番号が無い、番号が変わった、または先に差し戻しを受け付けた場合は `invalid_state`。成功時は待機に戻った同じタスクの行を返す。外部 Bot の操作は受け付けない。

`canCreateWorktreeOnReopen: true` の場合、アプリからの `reopen` と `review_redo` は `reviewAttempt` と `createWorktree: true` で新しいワークツリーの作成を指定できる。受付時の作業フォルダと本体ブランチの HEAD を保存し、開始前に照合する。作成した先への既存会話の移動が確定した時点で指摘を送る。選択できない会話は `worktree_reopen_unavailable`、移動を確定できなければ `worktree_move_failed`。作成前に起点が変わった場合は `worktree_base_changed` で停止し、利用者からの `retry` で現在の本体から起点を取り直す。作成済みのワークツリーは同じ差し戻しの再試行で再利用する。アプリからの省略時は従来どおりの差し戻しで、対応するアプリは取り込み済みのタスクの選択を `true` または `false` で明示する。

取り込み済み（`result.merge.state: "merged"`）のタスクでは、前のワークツリーが残っていても、本体の現在のブランチから新しく作る。アプリから `createWorktree: false` を指定すると、プロジェクトの本体フォルダに会話を移して続ける。閉じている会話は、差し戻し先に作業フォルダを移してから同じ会話 ID で再開する。片付けがまだ動いている間は `merge_session_busy`。

### 下書きへ差し戻す

`supportsTaskReopenDraft` の host では、`reopen` に `draft: true` を付けると、同じタスクを待機ではなく下書き（`draft`）に戻す。受け付ける状態・`reviewAttempt` の照合・`createWorktree` と `autoMerge` の扱いは待機へ戻す `reopen` と同じ。`draft` はほかの操作（`review_redo` を含む）に渡すと `invalid_task`。

- 指摘（`note`）は省略できる。書いた指摘は待機へ戻すときと同じ規則（2,000 コードポイント・添付の参照行 5 件まで）で保存し、確認の履歴にも残す。空の指摘は保存しない。
- 戻った行は、結果・終了時刻・確認の状態を消した下書きで、試行番号（`attempt`）・会話（`sessionName`・`sessionId`）・ワークツリーの記録は保つ。下書きなので利用者が登録するまで始まらず、`task_put` で内容や設定（先行タスク・優先度・開始時刻など）を直せる。削除（`archive`）もできる。
- 登録（`task_put` の `draft: false`）で待機に入り、並びの末尾に付く。次の試行は差し戻しと同じく、元の会話があればその会話に送る。送る文は、下書きの間に内容（本文・種別の指示・定型文）を直していれば「タスクの内容が更新されました。次の内容で作業してください。」に続けて直した内容、その後ろに指摘。どちらも無ければ続きからの再開を頼む。会話 ID が未記録のときと API 単発は、今の内容に指摘を添えて実行する。
- 新しいワークツリーを作る指定（`createWorktree: true`、取り込み済みのタスク）で戻した下書きは、登録する時点の本体ブランチの HEAD を起点に取り直す。`task_put` の `draft: false` と `register_proposals` のどちらの登録でも同じ。会話の記録や作業フォルダが見つからず取り直せないときは、登録を断らずに差し戻した時点の起点のまま進める（本体が進んでいれば開始時に `worktree_base_changed` で止まり、`retry` で取り直せる）。
- 開始前の後続は、下書きに戻した先行タスクの完了を待つ（`dependency_wait`）。
- アプリは `status: "draft"` で `attempt` が 1 以上の行を「差し戻したタスク」として出す（bot が登録したタスクでも提案として出さない）。

コマンドからは `tailii-host ops task reopen <ID> --note <指摘>`、保存済みの指摘で返すなら `tailii-host ops task review <ID> --redo` で差し戻す。取り込み済みのタスクでは `createWorktree` を送らず、新しいワークツリーを作る。旧 `tailii-host task` は、確認カードの指定を付けた `task add` を除いて廃止した（[タスク管理](../docs/task-queue.md) の 30 章）。

`tailii-host ops task reopen <ID> [--draft] [--note <指摘> | --note-file <パス>] [--attempt <試行番号>]` は、完了または確認待ち（自分の確認）のタスクを差し戻す。`--draft` で下書きへ戻す。`--attempt` を省くと受け付けた時点の試行番号を使う。取り込み済みのタスクでは新しいワークツリーを作る。ほかの `ops` のタスク操作と同じく実効設定を確かめ、ツール承認を迂回する実行設定のタスクは、設定の `opsApprovalBypass` がオフの間 `approval_bypass_requires_normal_execution` で断る。先行タスクは `tailii-host ops task create / edit --depends-on <ID>`（`edit` は `--no-depends-on` で解除）で `task_put.task.dependsOn` に渡す。

`tailii-host ops task review <ID> (--pass|--redo|--ask)` は `review_pass` / `review_redo` / `review_ask` を送る。`--pass` と `--ask` は実行を伴わないので実効設定を確かめず、`--redo` は確かめる。`tailii-host ops task pause` / `unpause` はホストの停止ファイルを置く・外す。

ホストが次の試行を始めたとき、元の会話があればその会話に指摘を送る。端末が閉じているときは同じ会話 ID で開き直す。記録済みの会話 ID で再開に失敗した場合は既存の再試行または失敗の規則に従う。会話 ID が未記録なら元の指示と指摘で会話を始める。API 単発は元の指示と指摘で再実行する。次の試行の送信と受領確認には新しい送信 ID を使う。開始前の後続は依存先として再度の完了を待つ。既に実行が始まった後続と完了した後続は今の状態を保つ。

自動やり直しと実行設定を指定しない `retry` では、すでに最初の指示が届いた会話に続きからの再開を頼む。送信結果が確定できない場合は `attention.code` を `delivery_uncertain` にして再送を止める。他の端末で動いていて開けない会話は `held_externally` にする。

## 繰り返し予定

`task_list_response.schedules` は繰り返し対応の印を兼ねる。対応 host は選択中のプロジェクトの予定を返し、予定がないときや `cwd` 省略時は空配列を返す。旧 host との接続では、この欄が得られるまで繰り返しの操作を出さない。`scheduleTimeZone` はホストの IANA タイムゾーンで、時刻を入力する基準に使う。`channel_hello.taskQueue` の版は引き続き 1。

登録では `task_schedule_put.schedule` の `cwd`、`prompt`、`rule` が必須。編集では `scheduleId` を指定し、変更する欄だけを `schedule` へ入れる。`title`、`priority`、`createWorktree`、`presetId`、`execution`、`exclusiveTag`、`promptAppendix`、`kind`、`kindInstruction` の扱いは通常の登録と同じ。登録時に確定した実行設定とタグを保存し、各回のタスクに引き継ぐ。`enabled` の既定は true、`missed` の既定は `run_once`。予定を削除しても、すでに生まれたタスクと会話は残る。

| `rule` の欄 | 値 |
|---|---|
| `frequency` | `daily`（毎日）、`weekdays`（月〜金）、`weekly`（毎週）、`monthly`（毎月） |
| `hour`、`minute` | 0〜23 と 0〜59 の整数。ホストのローカル時刻 |
| `weekday` | `weekly` の場合に必須。月曜 1 から日曜 7 |
| `day` | `monthly` の場合に必須。1〜31。その日がない月は飛ばす |

一覧と保存応答の予定には `id`、`title`、`prompt`、`cwd`、`project`、`priority`、`execution`、`presetId?`、`createWorktree`、`exclusiveTag?`、`promptAppendix?`、`kind?`、`kindInstruction?`、`rule`、`enabled`、`missed`、`nextAtMs?`、`lastResult?`、`consecutiveFailures`、`disabledReason?` が載る。`lastResult` の形は `{ kind, atMs, taskId? }`。`kind` は `queued`、`completed`、`failed`、`cancelled`、`skipped_overlap`、`skipped_missed` のいずれか。`nextAtMs` は次の予定時刻で、無効な予定では省略する。

予定時刻に通常の待機タスクを作り、タスクの枠と優先度をそのまま使う。各回は新しい会話で、先行タスクを持たない。前の回がまだ終了していなければ今回を飛ばす。起動時に実行できなかった回は `run_once` なら 1 回だけ登録し、`skip` なら次回へ進む。自動やり直しを終えた最終失敗が 3 回続くと、`disabledReason: "consecutive_failures"` を付けて予定を止める。

## 設定

`settings` は全欄を返す。`task_settings_set.patch` は変更する最上位の欄だけを渡し、欄の省略は現在値を保持する。配列を指定した場合、その配列全体を置き換える。配列内の既存の同じ ID / プロジェクトパスでアプリに未知の拡張欄は保持する。既定プリセットの参照先を消す場合は、参照する欄も同じ要求で変更する。

| 欄 | 型・意味 | 既定 |
|---|---|---|
| `globalLimit` | 1 以上の整数。全体の上限 | 2 |
| `defaultProjectLimit` | 1 以上の整数。git プロジェクトごとの既定上限 | 1 |
| `defaultWorktreeMode` | 新規タスクと繰り返し予定でワークツリーを作る既定。`auto` / `on` / `off`。旧 host は省略する | `auto` |
| `projectOverrides` | `{ projectPath, limit?, defaultPresetId?, defaultConfirmation?, autoMerge? }[]`。上限は 1 以上の整数。git 以外の枠は常に 1 | 空配列 |
| `presets` | `{ id, name, execution }[]` | 空配列 |
| `defaultPresetId` | 全体の既定プリセット ID または `null` | `null` |
| `notificationMode` | `all` / `attention_only` | `attention_only` |
| `notifyWhenQueueEnds` | 全部終わったら 1 通（Bool） | true |
| `retryLimit` | 初回の後に自動でやり直せる回数。0〜5 の整数 | 3 |
| `countManualSessions` | 手で始めた処理中の会話を枠に数える（Bool） | true |
| `yieldAttentionSlots` | 要対応で一定時間応答が無ければ枠を譲る（Bool） | true |
| `attentionTimeoutMs` | 枠を譲るまでの時間。1 以上の整数（ミリ秒） | 600000 |
| `paused` | 新しいタスクを始めない（Bool） | false |
| `opsApprovalBypass` | `tailii-host ops task` から、ツール承認を迂回する実行設定のタスクを扱ってよいか（Bool）。下の「コマンドからの承認なしの実行設定」を参照。旧 host は省略する | false |
| `promptAppendix` | 定型文の設定。下の「定型文」を参照。旧 host は省略する | 既定の定型文 1 件・付けない |
| `kinds` | 種別ごとの既定（7 件）。下の「種別」を参照。旧 host は省略する | 下の表 |
| `supportsProjectConfirmation` | プロジェクトごとの完了確認の既定に対応する host が、読み出しで `true` を返す | 旧 host は省略 |

### コマンドからの承認なしの実行設定

- `settings.opsApprovalBypass` があることが対応の目印で、アプリはこの欄がある接続でだけスイッチを出す。変更は `task_settings_set.patch.opsApprovalBypass` に真偽値を渡す。アプリ（`origin: app`）からだけ変えられ、ほかの依頼元からの変更は `invalid_settings`。依頼元の区別はホストと同じ OS アカウントの中での誤操作を防ぐためのもので、同じアカウントのプロセスが設定のファイルや hub のソケットを直接使う変更は防げない。
- オフ（既定）の間、`tailii-host ops task` の登録・編集・下書きの登録・再開・リトライ・差し戻しは、ツール承認を迂回する実行設定（許可モードの `auto`・`dontAsk` など、Codex の `danger-full-access`）のタスクを `approval_bypass_requires_normal_execution` で断る。省略時の既定がそうした設定なら、通常の承認が働く設定に置き換えて保存する（[CLI の会話・タスク操作](../docs/cli-workflow-approvals.md)）。
- オンの間は、そうした実行設定をそのまま通す。置き換えも行わない。通常の承認が働く実行設定のタスクは、オンの間も今どおり扱う。本文が端末の制御コマンドとして解釈されないかの検査（`ops_literal_required`）は、オンでも行う。
- オンの間に登録・編集したタスクは、後でオフにしても今の実行設定のまま動く。オフに戻すと、以後のコマンドからの操作を断る。
- 確かめるのはコマンドで操作した時点だけ（2026-12-03 オーナー決定）。コマンドで作ったタスクに印を残して開始のときに確かめ直すことはしない。後からアプリで実行方法を変えた・会話をオートに切り替えた場合は、利用者の判断としてそのまま動かす。以前のホストが保存した `opsNormal` は読み捨てる。
- 会話にも効く（2026-12-01）。オンの間は、`ops chat` で端末の Claude・Codex の `auto` を使え、オートで動いている会話にも送れ、会話の中のツール承認をコマンドから許可できる（承認フックは `~/.tailii/tasks/settings.json` のこの欄を直接読む）。オフの間は端末の `auto` を `invalid_state`、承認の許可を断る。API 作業の `auto` は設定に関わらず 1 回ごとの操作承認（[チャット CLI](../docs/chat-cli.md)）。

### ワークツリー作成の既定

- `settings.defaultWorktreeMode` がある host で、変更を `task_settings_set.patch.defaultWorktreeMode` に渡す。`auto` ではプロジェクトの並列起動数の上限が 2 以上のときに作る。`on` は常に作り、`off` は作らない。欄が省略された旧 host の動作は `auto` と同じ。
- Git のプロジェクトの会話タスクでは、要求の `createWorktree`、種別の `createWorktree`、この設定の順で決める。Git ではないフォルダと API 単発では作らず、要求に `createWorktree: true` を渡すと `invalid_task` を返す。
- 下書きと繰り返し予定を含め、作成した時点の値を保存する。同じプロジェクトで `createWorktree` を省略した編集と、繰り返しの各回では保存した値を使う。

### プロジェクトごとの完了確認

- `settings.projectOverrides[].defaultConfirmation` は `none` / `self` / `manager`。省略は「自動」。設定の変更は `task_settings_set.patch.projectConfirmation: { projectPath, confirmation }` に 1 件ずつ渡す。`confirmation` が `null` なら「自動」に戻す。プロジェクトを解決できなければ `invalid_cwd`、担当の確認が使えない状態で `manager` を指定すると `manager_disabled` を返す。
- `projectOverrides` の全置換では、各行の `defaultConfirmation` は変更しない。旧クライアントが値や行を省略しても設定は残る。対応クライアントは `supportsProjectConfirmation: true` を確認して変更を送る。
- 新規タスクで `confirmation` の指定が無ければ、種別の指定、プロジェクトの既定、自動（担当がいれば `manager`、いなければ `none`）の順。種別の `manager` は担当がいない場合に飛ばす。プロジェクトの既定が `manager` で担当がいなくなった場合は、保存した設定を保ち、新しいタスクを `self` にする。
- 下書きも作るときに確認方法を保存し、確認方法を省略した編集では基本的に保存値を使う。繰り返しの各回は、その回を作る時点の既定を使う。

## 完了後の取り込み

`autoMerge` の形は `{ enabled: Bool, onConflict: "stop" | "resolve", method: "merge" | "squash", endAfter: Bool }`。プロジェクトの既定がない場合は `{ enabled: false, onConflict: "stop", method: "merge", endAfter: true }`。

- プロジェクトの既定は `settings.projectOverrides[].autoMerge` に入る。Git のプロジェクトを指定して `task_settings_set.patch.projectAutoMerge: { projectPath, autoMerge }` で 1 件ずつ設定する。`autoMerge: null` は既定を消す。`projectOverrides` の全置換で既存の値は保持する。
- `task_put.task.autoMerge` を省略すると、新規ではプロジェクトの既定を写し、編集ではタスクの保存値を保持する。`null` は現在のプロジェクトの既定を写し直す。真偽値だけを渡すと、プロジェクトの既定のうち `enabled` だけを上書きする。`tailii-host ops task create --auto-merge` / `--no-auto-merge` はこの指定を使う。読み出しは設定オブジェクトを返す。
- 下書きも作った時点で値を保存する。ワークツリーを作らないタスクには保存しない。繰り返し予定には保存せず、各回のタスクを作るときにプロジェクトの既定を使う。
- `task_list_response` または `task_settings_result` が `supportsTaskAutoMergeReopen: true` を返す host では、アプリは新しいワークツリーを作る `reopen`・`review_redo` に `autoMerge` の設定オブジェクトを渡せる。値はタスクに保存する。省略するとタスクに記録された値を引き継ぎ、値の記録がなければ現在のプロジェクトの既定を写す。そちらもなければオフの既定値を保存する。既存の `supportsTaskAutoMerge` は登録・設定などへの対応を示す。

host は、設定がオンで、元の会話と取り込む変更がある対象の管理ワークツリーで、`completed` または `acknowledged` になったタスクを手動の `task_merge_request` と同じ経路に渡す。取り込み先はワークツリーに記録した元のブランチを使う。確認がなしの場合は、作業ターンの完了判定を先に保存する。取り込みのターンではタスクの状態を変えない。hub の再起動後は記録と Git を照合し、取り込み済み・失敗と確定していない対象を予約し直す。

### `result.merge` の欄

| 欄 | 型と意味 |
|---|---|
| `target`、`aheadCount` | 取り込み先ブランチの名前、取り込み先に無いコミット数 |
| `state?` | `queued`（予約）、`running`（取り込み中）、`merged`（取り込み済み）、`failed`（自動取り込みの失敗） |
| `busy?`、`canQueue?` | 先に取り込んでいる会話名、予約の可否 |
| `auto?` | hub が自分で始めた取り込みで `true` |
| `error?` | 失敗理由のコード |
| `paths?`、`pathCount?` | 失敗の対象ファイル（先頭 3 件まで）、全件数 |
| `targetPath?`、`targetName?` | 取り込み先の作業フォルダと、別ワークツリーに出ている場合の名前 |
| `commit?`、`commitCount?`、`mergedAtMs?` | 確認した取り込み先のコミット、取り込んだ元のコミット数、取り込みの確認時刻 |
| `endedAtMs?` | 会話を終了し、ワークツリーが片付いたことを確認した時刻 |
| `resolvedPaths?`、`resolvedCount?` | 競合を解決する設定で取り込みまで確認できたとき、開始時に予測した競合ファイル（先頭 3 件まで）と全件数 |

`failed` の理由は `merge_conflict`（競合）、`merge_target_overlap`（取り込み先の変更と重なる）、`merge_target_staged`（取り込み先にステージ済みの変更がある）、`merge_target_operation`（取り込み先で Git 操作中）、`merge_session_unavailable`（元の会話を使えない）、`merge_incomplete`（取り込みを確認できなかった）。失敗はタスクの完了状態を保ったまま要対応に数える。利用者の再試行は同じ `task_merge_request` で、必要なら `onConflict` をその依頼だけ `resolve` にする。利用者は `complete_manually` で失敗の記録を外し、要対応から外せる（上の「操作」）。

自動取り込みの失敗は `task_attention` の `taskReason: "merge_failed"` で通知する。競合を解決した取り込みの通知には `merge_resolved` を使う。どちらも `id` はタスク ID で、通知を開くとタスク詳細へ進む。詳細は [push v1 のタスク通知](push-v1.md#7-タスク管理の通知) を参照。

お知らせ一覧は `host_notices.entries` の `kind: "merge_failed" | "merge_resolved"` で受け取る。共通欄の `id`（お知らせの UUID）、`createdAt`、`subject`（タスクのタイトル）に、`taskId?` と `body?` を加える。アプリは `id` で重複を防ぎ、`taskId` があればタスク詳細への入口を出す。

## 定型文

内容の後ろに決まった文言を足す。`settings.promptAppendix` があることが対応の目印で、アプリはこの欄がある接続でだけ選択欄を出し、`promptAppendix` を送る。

- `settings.promptAppendix` は `{ templates, defaultTemplateId, appendToNewTasks }`。`templates` は `{ id, name, text }[]`（50 件まで・ID は重複なし）。`name` は前後の空白を除いた 1〜80、`text` は 1〜4,000 Unicode コードポイント。`defaultTemplateId` は既定の定型文の ID か `null`（省略不可）。`appendToNewTasks` は、付け方を指定しない新しいタスクに既定の定型文を付けるか。変更は `task_settings_set.patch.promptAppendix` に全体を渡して置き換える。不正な値は `invalid_settings`。初期値は ID `standard` の「規定メッセージ」1 件・`appendToNewTasks: false`。
- `task_put.task.promptAppendix` と `task_schedule_put.schedule.promptAppendix` は `{ text?, templateId? }` か `null`。`text` があればその文言（前後の空白を除いた 1〜4,000 コードポイント）を、無ければ `templateId` の定型文の本文を写す。どちらも無い形はデコードエラー。存在しない定型文は `prompt_template_not_found`。`null` は付けない。新規で省略すると `appendToNewTasks` と既定の定型文に従い、編集で省略すると今の値を保つ。依頼元（アプリ・コマンド・bot・マネージャー）を問わず同じ規則。
- タスクの行・詳細と繰り返し予定には、保存した写し `promptAppendix: { text, templateId? }` が載る（付けないときは省略）。`prompt` / `promptPreview` は本文だけ。写しは定型文を後で変えても変わらない。繰り返し予定の各回は予定の写しを引き継ぐ。
- host は最初の指示（会話の作業・API 単発）と確認・検証に渡す指示に、本文の末尾の空白を除いて空行を挟み、文言を足す。本文が空白だけ、本文が文言と同じ、または本文が「空行 + 同じ文言」で終わるときは足さない。

## 種別

タスクに 7 つの種別を付けられる。種別を選ぶと、種別の指示が付き、要求に無い欄の既定が変わる。`settings.kinds` があることが対応の目印で、アプリはこの欄がある接続でだけ種別の欄を出し、`kind`・`kindInstruction` を送る。

| ID | 表示名 | 中身 |
|---|---|---|
| `feature` | 追加 | 新しい機能・画面・コマンドを足す |
| `fix` | 修正 | 不具合を直す（今の動きが期待や設計書と違う） |
| `improve` | 改善 | 動いているものを良くする（使い勝手・見た目・速さ・文言） |
| `cleanup` | 整理 | 利用者から見える動きを変えずに、作りを直す・消す |
| `investigate` | 調査 | ファイルを変えずに調べて報告する |
| `design` | 設計 | 設計書・下絵を書く。実装はしない |
| `upstream` | 追随 | 外の道具や依存の更新に合わせる |

ID は固定で、増やすときは host とアプリの版を上げる。表示名はアプリが持つ（host もコマンドの表示と確認への指示のために同じ名前を持つ）。

- `settings.kinds` は `{ id, instruction, appendixTemplateId?, presetId?, createWorktree?, confirmation?, codexSandbox? }[]`。7 つの ID を 1 件ずつ持つ（並びは上の表の順）。
  - `instruction` は種別の指示。前後の空白を除いた 0〜4,000 Unicode コードポイント。空なら足さない。
  - `appendixTemplateId` は定型文。省略で全体の設定（`appendToNewTasks` と既定の定型文）に従い、`null` で付けず、文字列でその定型文を写す。
  - `presetId`・`createWorktree`・`confirmation`（`none` / `self` / `manager`）・`codexSandbox`（`read-only` / `workspace-write` / `danger-full-access`）は、省略で「自動」（種別が無いときと同じ決め方）。
  - 変更は `task_settings_set.patch.kinds` に 7 件全体を渡して置き換える。ID の重複・不足・未知の ID、上限を超える指示、存在しない定型文・プリセットの参照は `invalid_settings`。定型文やプリセットを消すときは、参照している種別の欄も同じ要求で変える（既定プリセットと同じ扱い）。
  - host は保存済みの設定を読むとき、欠けた ID を初期値で補い、知らない ID を捨てる。
  - 初期値: どれも決まった文言の指示を持つ（文言は golden の `settings-kinds` の行と同じ）。整理は `confirmation: "self"`。調査は `appendixTemplateId: null`・`createWorktree: false`・`codexSandbox: "read-only"`。設計は `appendixTemplateId: null`。ほかの欄は省略。
- タスクの行・詳細と繰り返し予定には `kind?`（種別なしは省略）と `kindInstruction?`（付けないときは省略）が載る。`prompt` / `promptPreview` は本文だけ。写しは設定を後で変えても変わらない。
- `task_put.task` と `task_schedule_put.schedule` の `kind` は ID か `null`、`kindInstruction` は文字列か `null`。
  - `kind`: 新規で省略すると種別なし。編集で省略すると今の値を保つ。`null` は種別と種別の指示を外す。知らない ID は不正な値（デコードエラー。engine は `invalid_task` を返す。hub が直接受けたときも `invalid_task`）。
  - `kindInstruction`: 省略すると、新規と種別を変えた編集では設定の文言を写し、種別を変えない編集では今の写しを保つ。`null` は付けない。文字列はその文言（前後の空白を除いた 1〜4,000 コードポイント）を使う。種別が無いのに文字列を渡すと `invalid_task`。
- **既定の当て方**: 種別の既定は新規の登録（下書き・bot とマネージャーの提案・繰り返し予定の登録を含む）で、要求に無い欄だけに当てる。依頼元を問わない。
  - 実行設定: `presetId` も `execution` も無ければ、種別のプリセット → プロジェクトの既定 → 全体の既定 → Claude 定額プランの `default` の順。
  - Codex のサンドボックス: 要求が `execution` を渡さず、決まった実行設定が Codex でサンドボックスを持たないときだけ、種別の値を入れる。`execution` で渡したサンドボックス（「Codex 設定を使用」＝欄の省略を含む）は上書きしない。
  - ワークツリーは要求に `createWorktree` が無ければ種別の値を使い、種別でも省略されていれば `defaultWorktreeMode` に従う。Git のプロジェクトの会話タスクに限る。
  - 確認: 要求に `confirmation` が無ければ使える種別の値を先に使う。後続の規則は「プロジェクトごとの完了確認」を参照。
  - 定型文: 要求に `promptAppendix` が無ければ種別の `appendixTemplateId`。
  - 編集で種別を変えても、種別と種別の指示のほかは変えない。
  - 繰り返し予定は登録時に既定を当て、各回のタスクは予定の写し（実行設定・ワークツリー・定型文・種別・種別の指示）を引き継ぐ。予定は確認方法を持たないので、各回の確認はその回を作る時点の規則（種別の確認を含む）で決まる。
- **送る形**: 最初の指示（会話の作業・API 単発）と確認・検証に渡す指示は「内容 + 空行 + 種別の指示 + 空行 + 定型文」。足さない条件は「定型文」と同じ。内容がすでに定型文で終わっているときは、種別の指示をその前へ入れる。確認・検証に渡す各タスクには種別の表示名（`kind`）も載る。
- マネージャーの分割案と Tailii bot の `task_propose` の各提案は任意の `kind` を持てる。知らない値は捨てて種別なしにする。
- 知らない種別 ID を受け取ったアプリは、その行を種別なしと同じ見た目にする。

## 自動化（段階4）

- 対応する hub は内部の `hub_hello` に `taskCommand: true` を返す。アプリ向け一覧では `settings.manager` の存在が対応の目印。engine が非対応の hub に接続している間は、段階4の変更要求に `task_automation_unsupported` を返す。
- `settings.manager` と `projectOverrides[].manager` は `{ enabled, presetId?, fallbackPresetId?, authority, whenUnavailable, external?, memo? }`。権限は `propose` / `delegate`、判断を得られない場合は `self` / `pass` / `wait`。有料の予備プリセットには正の金額上限が必要。`dailySummaryMinute` はホストの現地時刻の午前0時からの分（0〜1439）で、`null` は無効。
- `confirmation` に `manager` が加わる。`task_put.task.verificationPresetId` は別の実行方法のプリセット ID。解除は `null`。行には必要に応じて `verificationPresetId`、`reviewRounds`、`reviewNote`、`reviewKind`、`reviewPending`、`reviewTaskIds`、`reviewOrigin` が載る。確認の適用前に補助ジョブは削除できない。
- `task_action` の `manager_open` は `taskId` にプロジェクトの作業フォルダ、`note?` に相談を受け取る。`review_pass` / `review_redo` / `review_ask` は対象タスクと `note?` を受け取る。外部マネージャーからの判断には一覧・詳細の `attempt` を `reviewAttempt` に指定する。
- API 単発の `execution` は `{ method: "api_single", provider: "claude" | "openai", model, permissionMode: "default", budgetCents, keySource? }`。上限額はセントで1〜500。会話は作成せず、詳細の `result.replyText` から回答を読める。出力上限で途中までの回答が返った場合は利用者の確認を待つ。

## Tailii bot の担当とミッション

Tailii bot の対応は、`hello` の機能申告で確かめる。bot が提案したタスクはいつも下書きとして保存し、タスクの状態・並列起動数・予算はホストのタスク管理が決める。

- `task_list_response.supportsTaskExecutionBot: true` のホストには、`task_put.task` と `task_schedule_put.schedule` の `executionBotId` に作業を頼む bot の ID を指定できる。対応クライアントは新規登録で、そのプロジェクトの担当 bot を初期値にできる。編集で省略すると保存済みの指定を保ち、`null` で解除する。新規で省略する旧クライアントは bot を指定せずに登録する。
- `executionBotId` は一覧・詳細のタスク行と予定に載る。予定から作る各回のタスクはこの値と実行設定を引き継ぐ。ホストは通常の作業会話に選んだ bot の文脈を組み込み、タスクの許可モードと実行設定を使う。`confirmation: "manager"` による完了の判断はプロジェクトの担当に依頼する。
- 作業する bot が見つからない場合は `bot_not_found`、`api_single` の場合は `execution_bot_requires_conversation`、記憶を渡す実行先に bot の同意がない場合は `provider_consent_required` を返す。

- `task_put.task.confirmation: "manager"` は、対象プロジェクトに担当の bot がいるか、ホストの設定ファイルでそのプロジェクトの外部エージェントによる判断が明示的に有効な場合に受け付ける。どちらも無ければ `manager_disabled` を返す。確認方法が自動の場合は、この条件を満たせば `manager`、満たさなければ `none`。設定の優先順は「プロジェクトごとの完了確認」を参照。通常のタスク登録・実行と、タスクを登録する繰り返し予定は、担当がいないプロジェクトでも使える。
- `task_settings_set.patch.assignment` に `projectPath` と `botId` を指定する。解除は `botId: null`。旧担当の段は既定で複写し、`copy: false` で複写なし。別の実行先への複写が必要なら `provider_confirmation_required` を返す。利用者の確認後に `confirmProvider: true` を送る。進行中のミッションのほかの担当も変わり得る場合は `bot_assignment_mission` を返し、まとめて替えるかを `includeMissionProjects` で明示して再送する。設定の読み出しでは `projectOverrides[].tailiiBotId` に担当が入る。
- bot の `task_list`（`tailii-host tailii-bot` / `tailii_bot` ツール）は、終わったタスクを上と同じ並びで直近 20 件だけ返し、`endedTotal`・`endedHasMore` を付ける。入力の `endedLimit`（100 まで）と `endedBefore` で続きを読める。形が違えば `invalid_task_list_request`。終わっていない行は全件。`missions` の件数は区切る前の全タスクで数え、`taskIds` からは渡していない終わったタスクを除く。続きのページ（`endedBefore` 付き）では `missions` を省く。
- `task_list_response.missions` に `id`、`name`、`purpose`、`status`（`draft`、`active`、`closed`）、`projectPaths`、`taskIds`、`completedCount`、`totalCount`、`hasFailedTasks` が入る。`cwd` を指定した一覧では、そのプロジェクトの中の下書きを除く数 `projectTotalCount` と完了（`completed`・`acknowledged`）の数 `projectCompletedCount` も入る（終わったタスクを区切っても全件で数える）。無い応答ではアプリが一覧の行から数える。全プロジェクト分のタスク行が必要なら `task_list_request.missionId` を指定する。
- `task_put.task.missionId` で進行中のミッションに入れ、`null` で外す。別のプロジェクトのタスクを待つ条件は、同じミッション内でだけ指定できる。ミッションから外す際、その依存関係が残る場合は `invalid_dependency` を返す。別プロジェクトのワークツリーは引き継がない。
- タスク行と詳細には `missionId`、`missionName`、`missionClosed`、`crossProjectDependencyIds`、`proposedByBotId`、`proposedByBotName`、`proposalConversationId`、`reviewBotId`、`reviewBotName` が入ることがある。判断の理由は既存の `reviewNote` を使う。詳細（`task_detail_response`）には `reviewHistory` が入ることがある。確認のやり取りの履歴で、古い順に最新 20 件。各項目は `{ atMs, attempt, by, name?, verdict?, note }`。`by` は `bot`（担当の bot。`name` に名前）・`verifier`（検証）・`manager`（外部エージェント）・`user`（利用者の差し戻し）、`verdict` は `pass` / `redo` / `ask`、`attempt` は対象にした試行、`note` は 2,000 字まで。`reviewNote` が上書き・消去されても残る。一覧の行には載せない。
- 提案をまとめて登録するには `task_action` の `action` に `register_proposals` を指定し、`taskId` に下書きのうち 1 件、`taskIds` に選んだ下書きすべての ID を渡す。残りの下書きは登録されない。
- 旧 `task_schedule_put.schedule.tailiiBotId` は、読み取り専用で一度だけ実行する「bot に頼む」予定を表す。登録済みの旧予定を編集するときに `executionBotId` を明示すると、同じ ID の通常の繰り返し予定へ切り替わる。`projectless: true` の旧予定を切り替えるには `cwd` も指定する。
- `task_list_request` で `cwd` と `botId` を省略し `supportsTaskExecutionBot: true` を送ると、通常の一覧の `schedules` にプロジェクトなしの旧予定が載る。旧クライアントは `cwd` の省略と `botId` の指定で、その bot のプロジェクトなしの旧予定を取得する。担当がいなくなって停止した旧予定の `disabledReason` は `bot_unassigned`。

## 作業会話からの差し戻し

`chat_send` と `codex_turn_start` は任意の Bool `reviewFeedback` を受け付ける。アプリは入力欄から利用者が送る通常の発話に `true` を付けられる。省略または `false` は従来の会話送信になる。

ホストは、人による確認待ち（`attention.code: "self_review"`）のタスクと作業会話が一致し、送信した発話が新しいターンとして届いた場合に限り、同じタスクの新しい `attempt` として保存する。従来の送信応答を使い、別の `task_action` や指摘の再送は不要。この `attempt` のターンが終わると、`confirmation` や `verificationPresetId` にかかわらず人による確認待ち（`self_review`）へ戻す。担当の bot の判断と検証は付けない（失敗で止まったときも bot の判断待ちへ移さない）。`reopen` と `review_redo` で差し戻した `attempt` は、従来どおり `confirmation` と検証に従う。確認が済むまで後続タスクを進めない。保存済みの指摘を使う `review_redo` と、自動判断の往復上限は従来どおり。
