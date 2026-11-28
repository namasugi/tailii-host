# CLI の操作承認 v1

iOS とホスト間の接続で使う NDJSON。ホストは `channel_hello.opsApprovals: 1` で対応を示す。外側の `v` は通常の接続プロトコルの交渉版。端末からの各メッセージは相関用の `id` を持ち、`ops_approval_result` が同じ `id` を返す。操作の `requestId` は CLI の依頼 ID。両方とも ASCII 英数字と `_.:-` の 1〜128 文字とする。

## 接続と端末登録

1. ホストに接続したアプリは `ops_approval_challenge` を送る。成功応答は `status: "ok"`、ホスト固有で再起動後も一定の `hostId`、接続ごとの `nonce` を返す。どちらも 32 バイトをパディングなし base64url で表す。チャレンジの有効期間はホスト時刻で 60 秒。同じ接続に新たなチャレンジを要求すると古い認証とチャレンジを破棄する。
2. アプリは同じ接続で `ops_approval_register` を送る。`version: 1`、ペアリング済み Ed25519 公開鍵の生の 32 バイトをパディングなし base64url で表した `publicKey`、Ed25519 の生の 64 バイト署名をパディングなし base64url で表した `signature` を指定する。チャレンジは照合を一度試みた時点で消費する。
3. プッシュ通知も使う場合は同じ登録に `push: { deviceId, keyDigest }` を加える。`deviceId` は `push_register` で使う UUID の大文字表記。 `keyDigest` は `push_register.pushKey` を復号した 32 バイトに対する SHA-256 の小文字 16 進 64 文字。通常のプッシュ登録は別途行う。同じ UUID と鍵ダイジェストの有効なプッシュ登録で、既存の承認通知の設定がオンの場合にだけ操作承認のプッシュを送る。登録から `push` を省くと操作承認のプッシュ先を外す。
4. `status: "ok"` で登録と接続での認証が成立する。ホストは端末鍵がペアリングで登録された履歴、および最新の `authorized_keys` を確認する。旧ホストで登録した端末は、対応するペアリング通知の指紋がホストに残っていれば移行できる。指紋が残っていない端末は対応ホストとペアリングし直す。レガシーの共有キーには操作承認を許可しない。

ホストは対応端末の鍵と署名済みのプッシュ先を接続終了後も保持する。接続を開き直したときやホストの再起動で接続が切れたときは、再度チャレンジを取得して登録する。ホストが端末鍵の失効を確認すると対応登録は無効になる。端末が対応しなくなったことを明示するときは新しいチャレンジを使って `version: 0` に署名し送る。`push` は省く。ホストは同じ鍵で認証した他の接続でも登録を取り消す。旧アプリが鍵を証明せず接続しても、同じ UUID の申告から端末の対応状態は判定しない。

### 登録署名

次の順に UTF-8 の各欄を LF で連結する。固定の末尾改行は加えない。省略したプッシュ欄はそれぞれ空文字列なので、その場合は公開鍵の後ろに LF が 2 つ続く。引用符は含めない。

1. リテラル `tailii-ops-approval-registration-v1`
2. `hostId`
3. `nonce`
4. 登録の `version` を ASCII の 10 進数で表した値
5. `publicKey`
6. `push.deviceId` または空文字列
7. `push.keyDigest` または空文字列

## 依頼の取得と更新

認証済み接続で `ops_approval_list` を送る。接続時、前面に戻ったとき、お知らせ一覧を開いたときに取得する。

- 省略形は 32 件まで返す。 `approvals` は `requestId` の ASCII 昇順。 `nextAfter` があれば同じ値を次の `after` に指定して残りを取得する。
- `requestId` を指定するとその行だけを `approvals` に 1 件返す。見つからなければ `status: "not_found"`。 `after` との併用は不可。
- ホストは登録後の接続へ `ops_approval_update` を送る。`hostId` と `approval` に行が入る。認証済み接続がない間も依頼は台帳に残る。
- 行のキーは `hostId` と `requestId` の組。 `revision` は 1 以上の整数で、行が変わると増える。ページ取得中に更新される場合があるため、一覧・個別取得・更新・決定応答のすべてに同じリビジョン判定を使い、古い行で上書きしない。
- 行には `requestId`、`operation`、承認対象の `digest`（SHA-256、小文字 16 進 64 文字）、`acceptedAt` と `expiresAt`（Unix epoch ミリ秒）、`revision`、`status`、`summary: { target, impact, detail? }` が入る。確定や送信受付の後は `result: { status, reason?, failedStage?, stages? }` を含む場合がある。未知の操作や状態は表示しても、決定のボタンは対応する操作の `approval_required` でだけ有効にする。 `accepted` は発話の送信受付で、後からターンの結果が反映される。

## 許可と拒否

対象・影響を表示した後、利用者の決定に応じて認証済み接続で `ops_approval_decide` を送る。行から `requestId`、`digest`、`expiresAt` を転記し、`decision: "allow" | "deny"` と操作承認用の `signature` を加える。署名に使う鍵は同じ接続で登録したペアリング済み端末鍵。登録と同じ Ed25519 を使い、署名値はパディングなし base64url。

署名対象は次の 6 欄の UTF-8 を LF で連結したもの。末尾改行は付けない。

1. リテラル `tailii-ops-approval-decision-v1`
2. `hostId`
3. `requestId`
4. `digest`
5. `decision` のリテラル `allow` または `deny`
6. `expiresAt` を ASCII の 10 進整数で表した値

ホストは期限をホストの時刻で比較し、決定を一つだけ確定する。署名や接続の認証に失敗すると `unauthorized`、同じ ID の内容と一致しなければ `invalid_arguments`、依頼が無ければ `not_found`。有効な決定の後は `in_progress`（許可）または `approval_denied`、先に決定済みなら `already_decided`、期限切れなら `approval_expired`。依頼が残っている場合は最新の `approval` が返る。再接続、応答の取りこぼし、`unavailable` の後は行を再取得する。決定の取り消しやプッシュ通知のアクションによる決定はこの契約にない。

## プッシュとフィクスチャ

操作承認の通知の復号後の `kind` は `ops_approval`。 `session` は登録で受け取った `hostId`、`id` は `requestId`。タップ後は登録済みのホストの接続に戻り、そのホストの ID を照合してから個別取得する。タイトルと本文は定型文。登録と通知設定が有効な端末に送る。デバイス ID の申告だけでは配信を抑止しない。ツール承認アクションのカテゴリは設定せず、`allow` は付けない。既存の [プッシュ通知](push-v1.md) の端末間暗号化と承認通知の設定を使う。

[NDJSON](ops-approval-v1.ndjson) はチャレンジ、登録、取得、行更新と決定の例。最後の更新は意図的に古いリビジョン。 [署名フィクスチャ](ops-approval-signatures-v1.json) の `seedHex` はテスト専用の公開された Ed25519 テスト鍵の seed。`registrationText` と `decisionText` をそれぞれ署名対象として、フィクスチャの署名を検証できる。署名実装によっては生成する署名が毎回異なるため、アプリのテストでは署名のバイト一致ではなく検証結果で判定する。
