# 会話内の端末操作 v1

`channel_hello.paneControl` に 1 があるホストは、稼働中の Claude Code または Codex の会話にある端末を表示し、一打鍵を受け付ける。クライアントは対応を確認した接続でだけ要求する。履歴と会話の出来事は、これまでどおり transcript と構造化イベントから読む。端末の表示は利用者が開くか更新したときにだけ取得する。

`channel_hello.paneControl` が 2 以上なら、Claude Code と Codex に文字も入力でき、Backspace と配色表示を使える。3 以上なら、Antigravity 会話の専用端末も操作できる。4 以上なら、画面内のカーソル位置に合わせた文字入力に使う `typed:true` を受け付ける。キー名の追加と修飾キーへの対応は画面の取得結果の `paneControlKeys` で知らせる。端末と ACP で同じ会話を開いている間は履歴が壊れる可能性がある。クライアントは端末を開く画面にその可能性を表示する。

## 封筒

- 取得は `pane_control {v,id,session}`。成功すると `pane_control_result {v,id,session,ok:true,text,frameId}` が返る。
- 打鍵は `pane_control {v,id,session,key,frameId}`。キーは `Up`、`Down`、`Left`、`Right`、`Tab`、`Space`、`Enter`、`Escape` のいずれか一つ。能力値が 2 以上なら `Backspace` も使える。成功すると `pane_control_result {v,id,session,ok:true}` が返る。
- 文字入力は `pane_control {v,id,session,input,frameId}`（能力値が 2 以上）。1〜4096 UTF-8 バイトの 1 行。C0/C1 制御文字、DEL、U+2028、U+2029 は使えない。文字列を端末コマンドやキー名として解釈せず、本文をホストのログや引数に載せない。入力の送信を確定するには、更新後のフレーム ID で別途 `Enter` を送る。
- 打鍵と文字入力には `returnFrame:true` を付けられる。ホストが同じ端末の更新を時間内に確認できたときは成功応答に `text` と新しい `frameId` を添える。条件を満たす場合は通常の取得と同じく `ansi`、`cursor`、`paneControlKeys` も添える。画面を確認できなかったときや、要求欄を知らない従来のホストは `ok:true` のみを返す。その場合は取得要求で画面を更新する。入力自体は再送しない。
- 能力値が 4 以上なら、文字入力の要求に `typed:true` を付けられる。1 行の有効な文字を、ブラケット付き貼り付けの制御シーケンスを付けずに端末へ入れる。`typed` を省略したときは従来どおり端末バックエンドの貼り付け動作を使う。他の要求では `typed` を使えない。
- 取得結果に `paneControlKeys:1` があれば、`Home`、`End`、`PageUp`、`PageDown`、`Delete`、`Insert`、`F1`〜`F12` も使える。
- 取得結果に `paneControlMove:1` があれば、修飾なしの `Left` または `Right` に `repeatCount` として 2〜128 の整数を付けられる。ホストは同じフレーム照合と承認保護を通してから、指定回数の矢印を 1 回の端末操作で送る。単発の操作では `repeatCount` を省略する。
- 取得結果に `paneControlKeys:1` があれば修飾キーも使える。`modifiers` に Shift=1、Alt=2、Ctrl=4 のビットを足した整数（1〜7）を付ける。修飾しないときは省略する。`key` と組み合わせるか、単一の印字可能 ASCII 文字の `input` と `typed:true` に添える。例は `{"key":"Left","modifiers":3}` と `{"input":"c","typed":true,"modifiers":4}`。
- Shift+Enter と Alt+Enter はエージェントで改行に使う Alt+Enter の並びを送る。これ以外の修飾付き Enter や、通常の Enter と同じ制御文字になる Ctrl+J/M など、安全に区別できない組み合わせは拒否する。Shift+Space や Ctrl を含む Tab を、普通の Space や Tab として送ることもない。認証・承認・シェルの制限は追加キーと修飾キーにも適用する。
- 失敗すると `pane_control_result {v,id,session,ok:false,error}` が返る。画面の本文は含まれない。例は [pane-control-v1.ndjson](pane-control-v1.ndjson)。

### Antigravity 会話

- すべての要求に `agySessionId` として会話の UUID を渡す。ホストの実際の会話 ID と完全一致していることを確かめる。
- 利用者が端末を開くか起動をやり直すときの取得に限り、`openAgy:true` を付ける。専用端末がなければ会話の作業フォルダで `agy --conversation <UUID>` を起動する。既存端末は再利用し、通常の更新では作り直さない。
- 文字入力にも `agySessionId` を付ける。
- 端末を終了する要求は `pane_control {v,id,session,agySessionId,closeAgy:true,frameId}`。表示した端末の実体を確かめてそのペインを閉じる。ACP 会話は操作しない。画面のシートを閉じるだけなら、後から同じ端末を開ける。
- `openAgy:true` は取得専用。`key`、`input`、`closeAgy:true` は相互排他で、いずれも直近の `frameId` が必要。操作が確定したときは `pane_control_result {v,id,session,ok:true}` が返る。打鍵、文字入力、終了は自動再送しない。

端末が保護された画面を表示している場合は、ホストの macOS ターミナルで `tmux -L tailii-agy list-sessions` を実行し、対応する `tailii-agy-<UUID>` を `tmux -L tailii-agy attach-session -t '=tailii-agy-<UUID>'` で開ける。tmux の既定キーでは Ctrl-B の後に D で端末から離れる。ホストで終了するときは agy の終了操作を使うか、対象名を確かめて `tmux -L tailii-agy kill-session -t '=tailii-agy-<UUID>'` を実行する。専用ソケットで同時に保持する端末は通常 16 個まで。

## 画面と打鍵の条件

画面は tmux または herdr が現在表示している範囲の UTF-8 平文。行とインデントを保ち、`text` から端末制御と色指定を取り除く。能力値が 2 以上の取得結果には、色がある場合に `ansi` も添えられる。使用できる制御は SGR のみで、SGR を取り除いた文字列は `text` と一致する。画面は 32 KiB、変換前は 256 KiB まで。上限を超えた場合は取得を失敗として返す。画面本文は永続化もログ出力もしない。

端末から同じスナップショットのカーソル位置を確かめられた場合、画面の取得結果には `cursor:{x,y,on}` が付く。`x` と `y` は可視画面の 0 始まりの列と行で、列は文字数でなく端末のセル数で数える。カーソルは行末の空白セルや末尾の空行にも置かれる。`on` は端末自体のカーソルが表示されているかを示す。アプリが反転色のセルを使って描いたカーソルは `ansi` に含まれる。座標が不明な場合は省略し、以前のカーソル位置を流用しない。herdr は読み取り専用の端末観測で取得した全画面が通常の取得と一致するときに限り座標を添える。観測が遅い場合も通常の画面を返す。

フレーム ID は発行元の接続で 30 秒まで、直近に取得した 1 枚に対して 1 回だけ使える。打鍵の直前に会話の所属、ペインと前面のエージェント、画面全体を取り直す。色の指定と、両方の取得で確かめられたカーソル位置も照合する。通常の端末やホストが入力中なら押さえを譲る。別の接続で操作が行われた場合も、操作前に取得した画面を使った打鍵は断る。

アカウント切り替えやログイン、環境変数の API キーの利用確認、課金経路の変更、作業フォルダの信頼設定は、ホストの端末から操作する。これらの画面は会話内の端末操作へ表示しない。既存の承認フローが応答を待っている場合は、そのフローから答える。ツールやプランの確認を端末で確定するときは、選択が文字で判別できることを確かめる。設問の切り替えや複数回答には `Left`、`Right`、`Tab`、`Space` を使える。ホストは承認や強い権限の設定を示す画面ではこれらのキーを拒否する。Claude のシェルモードに残っているコマンドの確定には、ホストの端末を使う。

## エラー

| `error` | 内容 |
| --- | --- |
| `pane_control_unavailable` | 会話に端末がないか、現在の画面と実体を確認できなかった |
| `pane_control_stale` | 取得後に画面や実体が変わった、期限が切れた、またはフレームを既に使った |
| `pane_control_busy` | 同時操作、別の端末での入力、またはホスト側の調停の待ち |
| `pane_control_protected` | アカウント、ログインなどの保護された画面 |
| `pane_control_approval` | 会話の承認や専用の確認経路が必要 |
| `pane_control_unclear` | 承認画面で選択中の項目を平文から確かめられない |
| `pane_control_too_large` | 画面全体が上限を超えた |
| `pane_control_unsupported_key` | 端末で安全に区別できないキーの組み合わせ |
| `pane_control_unconfirmed` | 端末操作の適用を確認できなかった。新しい画面で結果を確認する |
| `pane_control_agy_workdir` | Antigravity 会話の現在の作業フォルダを確認できなかった |
| `pane_control_agy_start_failed` | Antigravity の専用端末を起動する準備ができなかった |
| `pane_control_agy_terminal_limit` | 専用端末の同時保持上限に達した |
