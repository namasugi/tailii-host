# Tailii bot ワイヤー契約 v1

既存の NDJSON 制御チャネルへの追加。host の `channel_hello.tailiiBots` が `true` のときに利用できる。認証・暗号化は既存チャネルに従う。Pro の判定はアプリで行う。

操作は `tailii_bot_request`（`v`、`requestId`、`action`、操作別の項目）を送り、同じ `requestId` の `tailii_bot_result`（`v`、`ok` と操作別の項目）を受け取る。失敗は `ok:false` と固定コードの `error` を持つ。型と例は [host の型定義](../host-ts/src/tailiiBot/types.ts) と [golden](tailii-bot-v1.ndjson) を参照。日時は Unix エポックからのミリ秒。

| `action` | 要求 | 成功時 |
| --- | --- | --- |
| `list` | `includeDeleted?` | `bots`、`personaLimit`、`memoryIndex:true`、各 bot に `pendingCount` |
| `save` | `bot`, `confirmProvider?`, `clearFallback?`, `replaceAvatar?`, `avatar?` | `bot` |
| `getAvatar` | `botId`, `avatar`（bot の現在の画像参照） | `avatarData`（画像の標準 Base64） |
| `delete` | `botId` | 30 日間の削除状態に移る |
| `restore` | `botId` | `bot` |
| `duplicate` | `botId`, `name?` | `bot` |
| `items` | `botId`, `scope?` | `items`, `scopes`, `scopeNames`, `itemEditing:true`, `pinnedMemory:true`, `tidySupported:true`（対応ホスト） |
| `tidy` | `botId` | `tidy:{confirmedCount,candidateCount,status}` |
| `save_item` | `botId`, `item`（`id?`、`scope`、`kind`、`text`、`title?`、`scene?`、`pinned?`）または印だけを変える `item:{id,pinned}` | `item`、`warnings?` |
| `move_item` | `botId`, `itemId`, `scope`, `kind?`, `scene?` | 移動または種類の変更を反映した `item` |
| `merge_items` | `botId`, `itemIds`, `text`, `title?`, `scope`, `kind?`, `scene?` | 新しい ID を持つ `item`、`warnings?` |
| `delete_item` | `botId`, `itemId` | 項目を削除する |
| `undo` | `botId`, `itemId`, `historyId?` | 項目の直前の変更を取り消す |
| `history` | `botId`, `since?`（先頭からの件数） | 最新から最大 100 件の `history` |
| `item_history` | `botId` と、`itemId` または `target:"persona"` の片方 | 対象の来歴の `itemHistory`（新しい順） |
| `move_project` | `botId`, `projectPath`, `destinationProjectPath` | 段を移す |
| `suppress` | `botId`, プロジェクトの `scope`, `itemId` | メインの項目をそのプロジェクトで使わない |
| `proposals` | `botId` | `proposals` |
| `resolve_proposal` | `botId`, `proposalId` または `proposalIds`, `resolution`, `text?`, `projectPath?` | 確認を反映 |
| `notices` | `since?`（最後に保存した通し番号、初回は 0） | `notices` |
| `cards` | `sessionId`, `since?`（最後に保存した通し番号） | `cards` |
| `ask_other` | `botId`, `sessionId`, `otherBotId`, `confirmProvider?` | `answer`, `cards` |

`bot.execution.method` と `allowedProviders` は `claude`（定額プラン）、`claude_api`（API キー）、`codex`。新規保存では空白だけではない 40 字以内の `name` が必須。名前の省略・空欄・空白だけの入力には `invalid_text` を返す。既存の bot の編集で `name` を省略した場合は保存済みの名前を使う。新規保存時の `id` は省略または UUID を指定できる。既存の bot を保存するときはその `id` を送る。削除中の同じ ID を使うには `restore` が先。別の実行経路へ情報を渡す同意はホストが記録する。`provider_consent_required` を受け取ったらオーナーに確認し、承認された操作を `confirmProvider:true` で再送する。代替プリセットの解除は `clearFallback:true` または `bot.fallbackExecution:null` を送る。

`save` の `bot.persona` は前後の空白を取り除く前の入力を Unicode コードポイントで数え、10,000 字を超える入力には `invalid_text` を返す。保存時は前後の空白を取り除く。ホストは `list` の成功応答に `personaLimit:10000` を載せる。一覧が空の場合も載せる。現行アプリは、この欄が無い旧ホストでは Unicode コードポイントで 500 字を上限とする。旧アプリは Swift の `String.count`（書記素クラスタ数）を使う。この数え方で性格が 500 字を超える bot は、旧アプリでは名前やモデルだけを変えた場合も保存できない。

`scope.kind` は `main`、`mission`、`project`、`projectMission`、`task`。メインに ID は無い。プロジェクトの `id` はタスク管理が解決した絶対パス、ほかは対象の ID。項目の `kind` は `rule` または `memory`。ルールの `scene` は `always`、`chat`、`review`、`scheduled`。確認への `resolution` は `approve`（採用）、`reject`（却下）または食い違いの `keep_lower`、`use_upper`、`replace_upper`。上を書き換える場合に `text` を添えられる。

### 項目の直接編集

各 bot は記憶とルールで共通の通し番号 `no` を項目に振る。記憶は `m12`、ルールは `r12` の形で示す。移動と種類の変更では番号を保ち、種類が変わると先頭の文字が変わる。まとめた項目には新しい番号を振る。削除した番号は使い回さず、取り消しでは元の項目と番号が戻る。旧データには番号を振り、保存済みの見出しはそのままにする。アプリからの項目操作・来歴・カードは従来の UUID を使用する。旧ホストの応答に `no` や `memoryIndex` は無い。

`items` の `scopes` には、この bot で使える段が載る。項目を絞って取得しても段の一覧は共通。名前を取得できた段は `scopeNames`（`{scope,name}` の配列）にも載る。旧ホストは `itemEditing` を返さない。そのときアプリは従来のルールの本文・場面の編集を使う。

`save_item` で本文・見出しを変更できる。既存項目の `scope` と `kind` はその項目に一致させる。見出しを指定すると `item.title` に保存され、更新で `title` を省略すると以前の値を保つ。空欄を送ると見出しを消す。見出しが無いときはアプリが本文の先頭 40 字を使う。本文は 300 字、見出しは 40 字まで。Unicode コードポイントで数え、どちらも保存時に前後の空白を除く。見出しに進捗や状態を表す語があると `invalid_title`、長さが合わないと `invalid_text`、本文か見出しに秘密らしい文字列があると `secret_in_item` を返す。

金額・割合・版番号などを含む見出しは保存し、応答の `warnings` に警告文の配列を載せる。ホストは対象を `itemId` で指す `kind:"volatile"` の提案を保存し、見出しを直すか `resolve_proposal` の `keep` でそのままにできる。`keep` は来歴に記録し、同じ見出しのままなら提案を出し直さない。`closed` でも個別に提案を閉じられる。`approve`・`reject` の対象外。見出しの提案には `check` が無い。アプリは `features` に `"memoryIndex"` を追加すると、この提案・`pendingCount`・`pending_volatile` のお知らせを受け取る。

`move_item` は元の ID と来歴を保つ。`kind` を省くと元の種類を使い、移動先の段が元と同じでも種類や場面を変更できる。`merge_items` の `itemIds` には同じ bot の現存する項目を重複なく 2 件以上指定する。同じ種類の項目だけをまとめるときは `kind` を省略できる。記憶とルールをまたぐときは結果の種類を指定し、省略すると `item_kind_required` を返す。ルールの `scene` を省くと `move_item` は元の項目、`merge_items` は最初の項目の設定を使う。元の場面が無ければ `always`。記憶に場面は保存しない。まとめた項目の `derivedFrom` に元の ID を順番どおり残し、元の項目は新しい項目の保存と一緒に一覧から外す。

移動とまとめの保存先は、その bot にある段に限る。見つからない段には `scope_not_found`、存在しない項目 ID には `item_not_found`、重複した ID の選択や 1 件以下の選択には `invalid_sources` を返す。上の段へ上げる条件は利用者の直接編集には適用しない。保存後の段に同じ内容の項目が重なると `duplicate_item`、ルールが 20 件または本文合計でメイン 2,000 字・ほかの段 1,000 字を超えるか、記憶が 500 件を超えると `scope_limit` を返す。検査を通った後に元の項目を変更する。段・種類を変えた項目とまとめた元の項目に紐づく食い違いの提案や適用除外は取り除く。

### いつも渡す記憶

ホストが `items` の応答に `pinnedMemory:true` を返すと、アプリはメインまたはプロジェクトの段にある記憶の「いつも渡す」の印を操作できる。項目と `save_item` の入力に任意の `pinned` を追加する。保存時に `pinned` を省略すると既存の値を保ち、新規の項目には印を付けない。`true` は印を付け、`false` は外す。既存項目の印だけを変える場合は `item:{id,pinned}` を送れる。印を付けられない段または種類に `true` を指定すると `pin_not_allowed` を返す。印の付いた記憶を対象外の段へ移すか、ルールに変えると印を外す。担当の bot を替えるときに写す項目に印は付けない。 `merge_items` で新しく作る項目にも印は付けず、`undo` で元の項目と印を戻す際は上限を検査する。自分で起きる仕事のまとめでは、元の項目に印が 1 件でもあれば、その組を飛ばす。

上限はメインとプロジェクトそれぞれの段で 5 件かつ本文合計 1,000 Unicode コードポイント。本文の変更や移動も保存後の上限を検査する。上限を超える操作には `pinned_limit` を返し、印や項目の変更を適用せず、「確認してほしいこと」に `kind:"limit"` の提案を出す。

自分で起きる仕事は、既にある記憶の短い ID または UUID の配列を `pins` に、新しく保存する記憶への印の提案を `memory` の要素に `pin:true` として返せる。対象の記憶そのものと印の承認は別で、ホストは `kind:"pin"` の提案に `itemId` と要約の `text` を載せる。`resolve_proposal` の `approve` は対象と上限を改めて検査して印を付け、`reject` は印を付けずに提案を閉じる。

話す会話の起動時、完了の判断、予定、ほかの bot にも聞くでは、メインと関係するプロジェクトの印付きの本文を専用欄に入れる。そのプロジェクトで適用除外にしたメインの記憶は渡さない。週ごとと閉じるときの見直しでは、従来の点検の材料に含め、専用欄は作らない。

### 整理の提案

アプリは `tailii_bot_request` のトップレベルに `features:["memoryTidy"]` を付けて、印と本文などの整理の提案、および `pending_tidy` のお知らせを取得する。ホストは目印に対応しない種類を `proposals`、`notices`、`list`・`save`・`restore`・`duplicate` の `pendingCount` から除く。本文と見出しの両方に対応するアプリは `features:["memoryTidy","memoryIndex"]` を送る。

`items` が `tidySupported:true` を返すホストでは、記憶の画面から `tidy` を呼べる。ホストは機械の検査で確定した期限切れを提案に保存して、新たな件数を `confirmedCount` に返す。bot が判断する候補は `candidateCount` に数え、判断を待ってから提案にする。

`status` は `started`（判断をバックグラウンドで開始）、`busy`（同じ bot の整理か週ごとの見直しが進行中）、`quota`（開始前に利用枠不足を確認）のいずれか。週ごとの見直しと手動の整理の判断は、同じ bot で同時に実行しない。手動の整理は機械と bot を合わせて 20 件まで提案し、週ごとの見直しの日時や失敗した見直しの残りを更新しない。記憶の自動のまとめ・昇格も行わない。

`started` の判断を終えたときと `quota` の応答を返すときは、お知らせ一覧に件数・問題なし・利用枠不足・失敗のいずれかを示す `kind:"tidy_done"` を 1 行追加する。`busy` の要求は実行中の判断にお知らせを追加しない。`tidy_done` は `features:["memoryTidy"]` を付けた `notices` で受け取り、該当する bot の提案を取り直す。通常の `pending` と同様に通知は出さない。日ごとの制限は `pending` には bot ごとに掛かり、`tidy_done` には掛からない。

各提案は `id`、`kind`、`createdAt` を持つ。次の種類は一覧に表示する要約を `text` に載せる。

| `kind` | 観点と参照 |
| --- | --- |
| `placement` | 置き場所。対象の `itemId` または `persona:true` |
| `duplicate` | 二重持ち。対象の `itemId` と、相手の `peerId` または文書の `fileRef:{projectPath,path,line?}` |
| `volatile` | 変動情報。対象の `itemId`。本文の提案は `check:"body"` を持つ |
| `expired` | 期限切れ。対象の `itemId` と、本文の該当日を示す `expiryDate`（日付の候補があるとき） |
| `unused` | 残骸。対象の `itemId` |
| `mismatch` | 食い違い。対象の `itemId` または `persona:true`。相手が項目の場合は `peerId` を持ち、元の項目がもう無いときは `peerText` も返す。性格と項目の食い違いでは、性格を対象に `persona:true`、項目を相手に `peerId` を載せる。実設定が相手の場合は `settings:true` を載せる。取り消せるまとめの来歴が残っているときは `undoHistoryId` を返す |
| `pin` | 「いつも渡す」の印。対象の `itemId` |

上下の段にある同じ種類の項目の食い違いは、従来の `conflict` と `upperId`・`lowerId` で示す。

`resolve_proposal` には個別の `proposalId` または複数の `proposalIds` と答えを指定する。

- `keep` はそのままにする確認を記録して提案を閉じる。`conflict` にも使える。
- `undo` は `undoHistoryId` の付いた提案について、そのまとめの来歴を指定して取り消す。
- `task` は項目の置き場所、または文書と二重持ちの提案で使う。ホストは項目の本文・文書の場所（あるとき）・提案の要約を使って、プロジェクトの文書を直すタスクを下書きにする。項目からプロジェクトが決まらない場合は `projectPath` を送る。プロジェクトが決まらない場合は `project_required`、指定したプロジェクトが項目や文書から決まるプロジェクトと異なる場合は `invalid_project` を返す。下書きの作成に成功したら `keep` と同じ確認を記録して閉じる。
- `closed` は整理の提案を閉じる。項目の編集・移動・まとめ・削除はそれぞれの操作を先に行う。
- `approve`・`reject` は従来の種類に使う。印の提案にも使える。種類に合わない個別の答えには `invalid_resolution` を返す。`proposalIds` でまとめて答えるときは、存在しない提案、目印に対応しない提案、答えが合わない種類を飛ばす。`approve`・`reject` では `conflict` と印以外の整理の提案、`approve` では `limit` も飛ばす。

項目は任意の `reviewedAt`（最後に見直した日時）と `dismissedChecks`（確認済みの観点の配列）を持つ。ホストが記録する。確認済みの観点には `kind`、`at` と、観点に応じて本文の `check:"body"`、相手の `peerId` と版 `peerVersion`、性格の版 `personaVersion`、実設定の版 `settingsVersion`、文書の `fileRef`、本文の日付 `expiryDate` が入る。項目どうしの二重持ちと食い違いは、同じ版の組なら対象と相手を逆にしても再提示しない。期限切れは同じ本文の日付について再提示を抑える。そのほかの本文の確認は本文が変わるまで有効。性格が対象の確認は bot が保持し、性格の版が変わると再確認できる。見出しの変動情報の確認は従来どおり見出しに結び付く。

### 項目と性格の来歴

`items`・`save_item`・`move_item`・`merge_items` の項目には、作ったときの `created` と、変更があれば最後に変えたときの `updated` が載る。既存項目を書き換えるときは `id` を指定する。書き換えや移動で `created`・`createdAt`・`source`・`derivedFrom` は変わらない。新規は `id` を省略し、保存されていない `id` を指定すると `item_not_found` を返す。

| 来歴の欄 | 値 |
| --- | --- |
| `at` | ホストが記録した日時 |
| `actor` | `{kind:"user"}`、`{kind:"bot",botId,model?}`、段を閉じるとき・週ごとの見直しの `{kind:"review",review:"closure"\|"weekly",botId,model?}`、ホスト自身による処理の `{kind:"host"}`、以前のデータの `{kind:"unknown"}`。モデルを取得できなかった場合は省略する |
| `via` | `app`（アプリ）・`host_command`（ホストの処理）・`conversation`（会話のコマンド）・`run`（自分で起きる仕事）・`legacy`（以前のデータ） |
| `context?` | ホストが持つ `sessionId?`・`taskId?`・`missionId?`・`projectMissionId?`・`projectPath?`・`runId?` |
| `action` | `create`・`update`・`promote`・`merge`・`move`・`change_kind`・`pin`・`unpin`・`delete`・`close`・`undo`・`resolve`・`copy`・`suppress`・`unknown`。段と種類を同時に変えたときは `move` |
| `before?` | 前の値の配列。項目は `{id,scope,kind,text,title?,scene?,pinned?}`、性格は `{kind:"persona",text}`。秘密らしい文字列を含む本文・見出しは非表示の文に置き換える |
| `claim?` | `user` は利用者の発言、`bot` は bot が気づいたことという bot の申告。会話中に利用者の発話があっても、本文がその発話に基づくかはホストには確かめられない |
| `response?` | 対象の項目がある確認への答え。提案の種類 `kind` と答え `answer` |

`itemHistory` の行には、上の来歴に加えて `historyId` と対象（`itemId` または `target:"persona"`）が載る。見つからない対象には空配列を返す。項目が残っている間と性格は直近 20 回までを保持する。削除された項目と閉じた段の項目の履歴行は、行の日時から 30 日で削除する。まとめた項目から元の項目を取り消しで戻せる期間も 30 日。古い項目は確認できる欄を補い、由来を判別できないときは `legacy` と `unknown` で返す。

従来の `history` は取り消しの対象行を `{itemId,before,at}` で返す。性格の変更や確認の答えだけを記録した行、取り消し済みの行と取り消しの行は `item_history` に載る。

### 会話

新規会話は `session_start.tailiiBotId` で bot を選ぶ。タスク・ミッションの行からは `tailiiBotTaskId` または `tailiiBotMissionId` を添える。タスクから相談するときは保存済みの `executionBotId` を使う。実行する bot が未指定のタスクとミッションからの相談は、プロジェクトの担当 bot を使う。指定された bot が削除済みの場合は相談を開始できない。 `session_list_response.sessions` と `claude_session_list_response.claudeSessions` に `tailiiBotId` が載る。プロジェクトを親に持つ場合は、途中で作業フォルダを変えても `tailiiBotProjectPath` が始めたプロジェクトを指す。会話の実行経路を変える同意には `session_start` または `api_agent_handoff` の `confirmTailiiBotProvider:true` を使う。

相談から新規会話を開くときは `session_start.tailiiBotConsultation:true` を添える。API 作業も同じフィールドを使う。ホストは会話に相談の区分を保存し、再開時も引き継ぐ。省略と `false` は通常の新規会話として扱う。以前に作られた会話は、保存済みの区分に従う。

Claude の定額プランと API 作業では `tailii-host tailii-bot <操作>` を使う。合い言葉は環境変数で渡し、標準入力に JSON オブジェクトを 1 個送る。専用のローカルソケットは、合い言葉を照合した対象会話の操作だけを受け付ける。

Codex ではスレッドの専用ツール `tailii_bot` に会話の指示で受け取った `token`、`operation`、`data` を渡す。ホストは App Server のスレッド ID と合い言葉の両方を照合する。シェルの承認経路には接続しない。

会話からの `items`、`remember`、`rule` の `scope` は、従来の `{kind, id?}` に加え、`"main"`、`"mission"`、`"project"`、`"projectMission"`、`"task"` を受け付ける。種類だけを渡すと、その会話の有効な段から同じ種類の段を指す。`"mission"` でミッションの段が無ければ、プロジェクトミッションの段を探す。種類の文字列が不明なら `invalid_scope`、候補が無ければ `scope_denied`、複数あれば `scope_ambiguous` と候補の名前の配列 `candidates` を返す。名前が取得できない候補は ID で示す。プロジェクトの会話からメインへ書くには `source:"user"` と `global:true` が必要。

会話コマンドが返す項目には従来の `id` と `no`・`shortId`・保存済みの `title` が載る。`rule` と `pin` の `itemId`、`conflict` の `upperId`・`lowerId`、`remember` の `derivedFrom` には短い ID と UUID のどちらも使える。自分で起きる仕事の `memory[].derivedFrom`、`conflicts`、`merges[].itemIds`、`pins` も同じ。ホストはその bot の参照可能な項目だけを受け付け、来歴や提案には UUID を残す。メインへ上げる元の項目が利用者による全体向け指定でない場合は、少なくとも 2 つの異なるプロジェクトに属することを確かめる。

`remember` は 40 字以内の `title` を求める。省略・空欄なら、状態を表す語を除いた本文の先頭 40 字を使い、`warnings` を返す。文字が残らなければ見出しは空欄になる。指定した見出しに状態を表す語があると `invalid_title`。自分で起きる仕事の `memory`・`merges` も `title` に対応し、省略・`null`・空欄・状態を表す語を含む見出しには、同じ本文の補い方を使う。変動情報を含む見出しは整理の候補になる。

会話の起動時と `reload` では、ルールといつも渡す記憶を段の見出しの下に短い ID と本文で 1 行ずつ並べる。記憶の索引は、いつも渡す記憶の印がない項目の短い ID と見出しを同じように並べる。索引全体は Unicode コードポイントで 3,000 字まで。載りきらない項目は段ごとに「ほかに N 件。言葉で探せる」と示す。本文・見出し・段の名前にある改行などは行の中にエスケープして表す。閉じるときと週ごとの見直しの点検材料は引き続き JSON で、各項目に短い ID も含める。

会話からの `recall` は `{ids?,query?}` を受け取り、本文付きの `items` を返す。`ids` は短い ID または UUID の配列。`query` は言葉の配列または空白区切りの文字列。少なくとも一方に値が必要で、両方あるときはどちらかに当てはまる記憶を重複なしで返す。言葉は Unicode の NFKC で正規化し、英字の大小を区別せず、見出しか本文にどれか一語が含まれる記憶を返す。対象はメインと会話で使える段の記憶で、その段で除外された項目は対象外。見つからなければ `items:[]` を返す。引いたことのある記憶は、アプリと会話コマンドの `items` および `recall` の応答に `recall:{at,count}` を持つ。`at` は UTC の UNIX 時刻（ミリ秒）、`count` は回数。作成済みの Codex スレッドのツール定義に `recall` が無い場合は、シェルの権限が許せば、会話の合い言葉で `tailii-host tailii-bot --token VALUE recall` を使い、同じ JSON を標準入力に送れる。

会話からの `pin` は `{itemId,on}` を受け取る。`itemId` は既存の記憶の短い ID または UUID、`on` は真偽値。利用者が始めた発話への応答中に、利用者から明示的に頼まれたときだけ呼ぶ。利用者の発話への応答中でなければ `user_turn_required` を返す。指定できるのはメインとその会話の段にある項目。項目が見つからないか、会話の段の外にあるときは `scope_denied`、印の対象外の段・種類には `pin_not_allowed` を返す。`remember` で印を付けることはできない。作成済みの Codex スレッドのツール定義に `pin` が無い場合は、シェルの権限が許せば、同じ会話の合い言葉で `tailii-host tailii-bot --token VALUE pin` を使い、標準入力に同じ `{itemId,on}` を送れる。

印が変わった場合は `kind:"pin"` の会話カードに `itemId`、`text`、`pinned`、`historyId` を載せる。`cards` は `features:["memoryTidy"]` を持つ要求にだけ、この種類のカードを返す。同じ状態を指定した場合はカードを出さない。カードから取り消すときは `undo` に `historyId` を添える。対象項目の最新の変更がその ID の `pin` または `unpin` と一致しなければ `history_not_found` を返す。ID を省略した `undo` は従来どおり直前の変更を対象にする。

会話からの `now` は入力なしで `now`（ISO 8601 の UTC 時刻）と `timeZone`（ホストのタイムゾーン名）を返す。CLI では標準入力を読み取らない。Codex のツールでは `data` を省略するか空のオブジェクト `{}` を渡す。作成済みのスレッドのツール定義に `now` が無い場合は、シェルの権限が許せば、同じ会話の合い言葉で `tailii-host tailii-bot --token VALUE now` を使える。

コマンドの JSON 応答には `stale` が載る。要素は最後に起動時の写しを作るか読み直した後に変わった部分の名前（`persona`、`rules`、`pinned`）。該当がない場合や認証が通らなかった場合は空の配列。変更があれば読み直す部分を示す `staleHint` も載る。CLI の成功時は `data` の中に、失敗時は `error` と同じ階層に載る。Codex のツールでは応答の JSON に直接載る。

会話からの `reload` は `{part?}` を受け取り、`text` を返す。未対応の `part` には `invalid_request` を返す。

| `part` | `text` の内容 |
| --- | --- |
| 省略、`all` | 全文。性格・ルール・いつも渡す記憶の変更の印が消える |
| `persona`、`rules` | 指定した部分だけ。その部分の変更の印が消える |
| `pinned` | 現在のいつも渡す記憶の専用欄。その部分の変更の印が消える |
| `index` | 現在の記憶の索引だけ。`pinned` の読み直しの版は進めない |

読み直しの結果はコマンドの応答として会話に加わる。性格・ルール・いつも渡す記憶の読み直しの版は会話に記録され、`stale` には読み直し後も変更の印が残っている部分が載る。

会話からの `set_avatar` は `{source}` を受け取り、成功時に `{avatar}` を返す。`source` は会話の利用者が添付したアップロード画像のホスト上の絶対パス。設定対象は合い言葉が指す bot。利用者の発話に応答中でなければ `user_turn_required`、対象の添付がこの会話で確認できなければ `avatar_attachment_required` を返す。bot は、アバターへの設定を利用者本人が今回の発話で明示的に依頼した場合に操作を呼ぶ。

画像は PNG、JPEG、GIF、WebP を受け付ける。元の画像データが 5,000,000 バイトを超えると `avatar_too_large` を返す。

画像の参照は `image:<botId>:<sha256>`。 `getAvatar` は、指定された参照がその bot の現在の参照と一致する場合に画像を返す。対象が見つからない場合は `avatar_not_found`。従来のマスコットのプリセット（ポーズと色）も引き続き `bot.avatar` で指定できる。

保存済みの画像を編集画面から意図的に置き換える場合は、`save` に `replaceAvatar:true`、現在の値を示す `avatar`、新しい値を示す `bot.avatar` を送る。保存前に別の操作で値が変わった場合は `avatar_changed` を返す。通常の保存では会話から設定された画像を引き継ぐ。

操作の出どころ `tailii-bot` と外部エージェントの `bot` を区別する。提案カードでは、すべての対象が下書きから外れたら `registered:true` を返す。タスク管理の担当・ミッション・予定の追加項目は [タスク管理のワイヤー契約](task-queue-v1.md) を参照。
