# pane フィクスチャ（無加工の生キャプチャ）

claude 2.1.278（`question-dialog-multi` / `question-declined` / `queued-*` は 2.1.283）の実機 TUI を
tmux `capture-pane -p -e`（ANSI 付き・viewport のみ）でそのまま採取したもの
（`queued-herdr` だけは herdr 0.7.5 の `pane read --source visible --format ansi`）。**編集しないこと**: 空行や罫線を落とすと検出器が偽の緑になる
（2026-07-28 の実障害。空行を `awk 'NF'` で落としたフィクスチャで 2 周分の調査を浪費した）。

| ファイル | 状態 | ボトムバー |
| --- | --- | --- |
| `idle.ansi` | 送信成立後のアイドル | `⏸ manual mode on · ? for shortcuts · ← for agents` |
| `typed.ansi` | 本文を打った直後（未送信） | `⏸ manual mode on`（本文があると定型句が消える） |
| `invisible-hold.ansi` | 不可視文字の確認待ち（2.1.277+。1 回目の Enter 後） | `⏸ manual mode on` |
| `shell-mode.ansi` | シェルモード（入力欄の先頭 `!`。本文あり） | `! for shell mode`（**モード記号を持たない**） |
| `accept-edits.ansi` | acceptEdits モード（入力欄は空） | `⏵⏵ accept edits on (shift+tab to cycle) · ← for agents` |
| `processing.ansi` | 応答生成中（本文は送信済み・入力欄は空） | `⏸ manual mode on · esc to interrupt · ← for agents` |
| `question-dialog.ansi` | AskUserQuestion の設問ダイアログ | `Enter to select · ↑/↓ to navigate · Esc to cancel` |
| `theme-dialog-2.1.337.ansi` | 2.1.337・80 桁の tmux で `/theme` を開いた直後。テーマのプレビュー枠と、矢印キーの案内で始まる選択フッター | `↑/↓ to navigate · Enter to select · Esc to cancel` |
| `approval-dialog.ansi` | ツール承認ダイアログ（Write） | `Esc to cancel · Tab to amend` |
| `question-dialog-multi.ansi` | AskUserQuestion の複数設問（タブ付き） | `Enter to select · Tab/Arrow keys to navigate · Esc to cancel` |
| `question-declined.ansi` | 上の設問を Esc で閉じた直後（`User declined to answer questions`・入力欄は空） | `⏵⏵ auto mode on (shift+tab to cycle) · ← for agents` |
| `approval-safety-artifact.ansi` | 2.1.283・hook が allow を返しても残る安全確認（作業フォルダ外への Artifact 保存。理由の引用枠 `│` が選択肢と同じ深さ） | `Esc to cancel · Tab to amend` |
| `approval-cursor-moved.ansi` | 2.1.283・Edit の承認でカーソルを 2 番目へ動かした画面（フッターから `· Tab to amend` が消える。2 番目の選択肢は折り返す） | `Esc to cancel` |
| `plan-approval-dialog.ansi` | 2.1.332・プランの承認（ExitPlanMode。`--permission-mode plan` で計画を書かせた直後, 110×45）。選択肢の下にフッターが無く、最下行は `ctrl+g to edit in VS Code · <計画ファイル>`（折り返す） | なし（ボトムバーも出ない） |
| `plan-approval-dialog-narrow.ansi` | 上の画面を 64×40 へ縮めて描き直させたもの。問いの行が `…ready to execute.` / `Would you like to proceed?` に折り返す | なし |
| `plan-approval-2.1.337-{tmux,herdr}-{120x40,80x24,60x16}.ansi` | 2.1.337・プランの承認。tmux は `capture-pane -p -e`、herdr は `pane read --source visible --format ansi` で採取。問いが `Would you like to proceed?` の 1 行。80×24 と 60×16 はタイトルが画面外に流れ、選択肢の直後に残り行数とエディタの案内が続く。tmux 120×40 の起動バナーでは契約名だけ伏せた | なし |
| `queued-tool.ansi` | ツールの実行中に送った発話が CLI のキューで待っている（1 件） | `⏸ manual mode on · esc to interrupt · ← for agents` |
| `queued-streaming-multi.ansi` | 応答の生成中にキュー済み 2 件（スピナー行が無い） | `⏸ manual mode on · 1 monitor · esc to interrupt · ← for agents · ↓ to manage` |
| `queued-wrapped.ansi` | 添付のパスで始まる長い発話（2 桁字下げで折り返す） | `⏸ manual mode on · esc to interrupt · ← for agents` |
| `queued-herdr.ansi` | herdr で採取したキュー済み 1 件（ヒントが `ctrl+enter to send now`） | `⏸ manual mode on · esc to interrupt · ← for agents` |
| `queued-herdr-2.1.327.ansi` | 2.1.327・herdr 0.9.5。応答中のキュー 1 件（ヒントが `⎿  Queued · ctrl+enter to send now`）。起動バナー以降を採取 | `⏵⏵ don't ask on (shift+tab to cycle) · esc to interrupt · ← 1 agent` |
| `queued-fullscreen-diff.ansi` | 2.1.292・herdr 0.9.3（`pane read --source visible --format ansi`。pane は 214×62、herdr のウインドウは 240×63）・`tui: fullscreen` で `/diff` の差分パネルを開いたままツール実行中にキュー済み 1 件。本文の各行は 125 桁目の縦線 `│` でパネルと区切られ、ヒント行も `ctrl+enter to send now …│`。会話が短いので本文は上に寄り、ヒント行の下に 本文側が空の行（`…│`）が 37 行続く | `⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 1 agent` |
| `queued-fullscreen-diff-sent.ansi` | 上の画面で chord（`ctrl+x ctrl+s`）を送った直後。ヒント行が消え、発話は本文の `❯` 行になり、ツールは背景へ（`1 shell`） | `⏵⏵ auto mode on · 1 shell · esc to interrupt · ← 1 agent · ↓ to manage` |
| `queued-with-draft.ansi` | キュー済み 1 件 + 入力欄に未送信の下書き | `⏸ manual mode on` |
| `queued-paste-hint.ansi` | 貼り付け扱いの長文（924 字）を送った直後。キュー済み 1 件 | **`paste again to expand`**（バーの位置が案内に替わる。十数秒続く） |
| `queued-paste-hint-draft.ansi` | 同上 + 入力欄に未送信の下書き | `paste again to expand` |
| `typed-paste-placeholder.ansi` | 1 行 1000 字を貼り付けた直後（2.1.284）。入力欄は `[Pasted text #16]` | `paste again to expand` |
| `pasted-multiline.ansi` | 30 行 1665 字を括弧付きで貼り付けた直後。入力欄は `[Pasted text #20 +29 lines]` | `paste again to expand` |
| `pasted-restored.ansi` | 貼り付けた発話を送り、出力の前に中断した直後。`[Pasted text #22]` として書き戻される | `paste again to expand` |
| `pasted-inline-multiline.ansi` | 30 行 1665 字を小分けの括弧付き貼り付け（1 行ずつ）で渡した直後。入力欄には本文がそのまま入り、末尾側が映る | `⏸ manual mode on` |
| `pasted-inline-tabs.ansi` | 120 行のタブ入りコードを同じ方法で渡した直後。タブは空白 4 個になっている | `⏸ manual mode on` |
| `pasted-inline-ascii.ansi` | 1 行 1200 字を 500 字ずつの括弧付き貼り付けで渡した直後 | `⏸ manual mode on` |
| `pasted-inline-partial.ansi` | 30 行のうち 11 行まで渡した時点（途中まで入った形） | `⏸ manual mode on` |
| `pasted-inline-truncated.ansi` | 1 行 10520 字を小分けの貼り付けで渡した直後。入力欄は「先頭 500 字 + `[...Truncated text #102 +0 lines...]` + 10000 字目以降」 | `⏸ manual mode on` |
| `pasted-inline-truncated-lines.ansi` | 200 行 10509 字を同じ方法で渡した直後。置き換えの表示は映っている範囲の上にあり、末尾の行だけが映る | `⏸ manual mode on` |
| `named-idle.ansi` / `named-idle-herdr.ansi` | 名前付きの会話（`/rename` 済み）の待機中。上の罫線にタイトルが右寄せで埋まり、**行末の罫線は 1 個だけ**（`────…──── chk12-title ─`）。tmux / herdr | `⏸ manual mode on · ? for shortcuts · ← for agents` |
| `named-history.ansi` | 名前付きの会話で、履歴に `❯` の行や応答が見えている待機中（入力欄は空） | 同上 |
| `named-long-idle.ansi` / `named-long-truncated.ansi` / `named-long-history.ansi` | タイトルの長い名前付きの会話の待機中。上の罫線は `─ <タイトル> ─`（行頭の罫線 1 個）/ ` <タイトル>… ─`（切り詰め。行頭は空白）/ 履歴が見えている画面 | `⏸ manual mode on · ? for shortcuts · ← for agents` |
| `named-long-draft-statusline.ansi` | タイトルの長い会話で、入力欄に下書き `mac draft line` があり、下に statusLine の行 `  ───── haiku │ main ─` が出ている | `⏸ manual mode on` |
| `named-shell.ansi` | 名前付きの会話（タイトル `fox`。2.1.285）で、シェルモードのまま入力欄が空。プロンプトは `!` | `! for shell mode` |
| `named-shifted-history-rule.ansi` / `named-long-shifted-history-rule.ansi` | 肌色付きの絵文字（✌🏽）を含む発話の後で tmux の画面が崩れた形（2.1.285）。下の枠が消え、その位置に空の `❯` が出る。履歴に行頭（0 桁目）から罫線で始まる行 `─────── tail` が見えている。タイトルは `fox` / pane の幅より長いタイトル | `⏸ manual mode on · ? for shortcuts · ← for agents` |
| `named-long-history-rule.ansi` / `named-long-history-rule-draft.ansi` | タイトルの長い会話（2.1.285）で、履歴に行頭（0 桁目）から罫線で始まる行 `─────── tail` が見えている（`/rename` の控えの折り返し。続きの行は字下げされない）。入力欄は空 / 3 行の下書き（空行と、罫線で始まる行を含む） | `⏸ manual mode on · ← for agents` / `⏸ manual mode on` |
| `named-pasted-rule-line.ansi` / `named-pasted-multiline.ansi` | 名前付きの会話で、罫線だけの行を含む 3 行 / 30 行を小分けの貼り付けで渡した直後 | `⏸ manual mode on` |
| `pasted-inline-rule-line.ansi` | 罫線だけの行を含む 3 行（`…X` / `──────────` / `以上`）を小分けの貼り付けで渡した直後。入力欄の中の罫線の行は字下げされている（枠の罫線は行頭から始まる） | `⏸ manual mode on` |
| `pasted-inline-shifted.ansi` | 肌色付きの ✌🏽 を含む発話を表示して tmux の画面が崩れた後に、30 行を小分けの貼り付けで渡した直後。入力欄が 1 行ずれ、下の罫線の位置に空の `❯` が 2 行出る。本文は入力欄に入っているが、入力欄として読めない（`unknown`） | （モード行が出ない） |
| `typed-as-paste.ansi` | 1200 字を括弧なしで 1 回で打った直後（直前の貼り付けの案内が出ていた）。先頭の 1022 字は入力欄に入らず、残り 178 字だけが本文 | `paste again to expand` |
| `queued-sent.ansi` | 「今すぐ送信」の直後（ヒントが消え、実行中だったシェルが背景へ回った） | `⏸ manual mode on · 1 shell · esc to interrupt · ← for agents · ↓ to manage` |
| `fullscreen-busy.ansi` | fullscreen 表示（`tui: "fullscreen"`, 2.1.285）でシェルの実行中。最新位置を見ている（スピナーが見える） | `⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents` |
| `fullscreen-scrolled-busy.ansi` | 同じ実行中に PgUp で上へスクロールした画面。スピナーは画面外で、スクロール領域の最下行（過去のターンの `✻ Cogitated for 5s …`）の中央に案内 `Jump to bottom: fn+↓ to scroll` が重なる（背景が無いので、長い行なら案内の左右に下の本文が残る）。処理中でも画面は変わらない | 同上 |
| `fullscreen-scrolled-idle.ansi` | スクロールしたまま処理が終わった画面。案内は `1 new message: fn+↓ to scroll` に変わる | `⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents` |

キュー済みの 7 枚（chat-send-now）は、発話の直下に `ctrl+x ctrl+s to send now`
（herdr は `ctrl+enter to send now`）のヒント行が出る。入力欄は空でも薄字のプレースホルダー
`Press up to edit queued messages` が入る（実テキストには数えない）。

ダイアログの 2 枚は `extractClaudeInputBox` が本体の罫線ペアを入力欄と誤認し、
`inputBoxRealText` がカーソル行（`1. Yes` / 選択肢全文）を「未送信テキスト」として返す。
送信確定ループがこれを信じて Enter を撃つと選択肢を誤操作するため、
`claudeComposerBarVisible` でバーが見えているときだけ入力欄として扱う（再送の判定）。
一方「本文を打つかどうか」の門番は `screenShowsDialogFooter` の**積極判定**で行う:
バー非検出をダイアログ扱いにすると、未知のフレーム（起動直後・制限待ち等）で送信が
丸ごと不能になるため。見逃し側は従来動作に落ちるだけで済む。
| `question-dialog-multiselect-single.ansi` | 2.1.289・AskUserQuestion の 1 問だけの multiSelect（`[ ]` 付き・`Type something` は末尾ドット無し・`Chat about this` は罫線の下） | `Enter to select · ↑/↓ to navigate · Esc to cancel` |
| `question-dialog-preview.ansi` | 2.1.289・preview 付き単一選択（左に選択肢・右にプレビュー枠。Other 行は無く `Notes: press n to add notes`） | `Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel` |
| `typed-digit-idle.ansi` | 2.1.289・待機中の入力欄に `1` が残った画面（設問の回答キーが入力欄へ落ちた 2026-10-05 の障害と同じ形） | `⏸ manual mode on` |
| `question-dialog-fullscreen-diff.ansi` | 2.1.306・`tui: fullscreen`・tmux 240×30・`/diff` の差分パネルあり（中身は `No commits yet`）。AskUserQuestion の 3 問。ダイアログはスクロール領域の中（左の列）に描かれ、罫線は 150 桁目の縦線 `│` で止まる | `Enter to select · Tab/Arrow keys to navigate · Esc to cancel` |
| `question-dialog-fullscreen-scrolled.ansi` | 上の画面で PgUp を押した形。ダイアログも入力欄も画面外になり、最下行の本文に案内 `Jump to bottom: fn+↓ to scroll` が重なる（実機 2026-10-21 の question-stale 誤判定の形）。ctrl+End で上の画面に戻り、選択肢のカーソルは動かない | （ボトムバー無し） |
| `question-dialog-notice-2.1.340.ansi` | 2.1.340・100×29。`∷ API Error` と使用量制限の待機・取り消し通知が残る会話で、前置きに続いて `Ask · Color` の単一設問を表示 | `↑/↓ to navigate · Enter to select · Esc to cancel` |
| `question-dialog-other-2.1.340.ansi` | 2.1.340・100×16。同じ単一設問の `Type something else` を選び、`Purple` を入力中 | `↑/↓ to navigate · Enter to submit · ctrl+g to edit in VS Code · Esc to cancel` |
| `question-dialog-many-2.1.340.ansi` | 2.1.340・100×17。2 問のうち最初の設問を表示。`Ask  Color   Size   Submit` がタブ行 | `↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel` |
| `question-dialog-mixed-2.1.340.ansi` | 2.1.340・100×17。複数選択と単一選択を含む 2 問のうち最初の設問。選択肢の下に `Next` があり、右矢印で次の設問へ移動 | `↑/↓ to navigate · ←/→ to switch · Space to toggle · Esc to cancel` |
| `question-dialog-multiselect-2.1.340.ansi` | 2.1.340・100×17。複数選択の単一設問。選択肢の下に番号のない `Submit` があり、右矢印で移動して Enter で確定 | `↑/↓ to navigate · Space to toggle · Esc to cancel` |
| `usage-limit-wait-2.1.340.ansi` | 2.1.340・100×12。`∷` の会話内通知に続いて、入力欄の下に待機状態と再開時刻を表示 | `⚠ Usage limit reached · limit resets 12:27pm` / `Continuing automatically at 12:27pm · Esc to cancel` |
| `usage-limit-enter-2.1.340.ansi` | 2.1.340・100×12。リセット後に手動再開を待つ画面。入力欄の上には `∷ Usage limit has reset · Enter to continue` が残る | `⚠ Your usage limit has reset` / `Enter to continue` |
| `held-peer-notice-hold.ansi` | 2.1.332・設定 `crossSessionInbound: "hold"` の受け手へ別の会話から `SendMessage` を送った直後。会話に保留の注記（`⏺ Held peer message — …`）が 4 行に折り返して出るだけで、選択の画面は出ない。起動バナーの作業フォルダだけ `~/heldtest` に伏せた | `⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent` |
| `held-message-dialog-120x40.ansi` | 2.1.332・`bypassPermissions` の受け手へ manual モードの別の会話から `SendMessage` を送り、権限モードの食い違い（`mode-mismatch`）で出た確認画面（120×40）。起動バナーの作業フォルダだけ `~/heldtest` に伏せた | `ctrl+x a to always deliver ›` |
| `held-message-dialog-80x24.ansi` | 同じ確認画面を 80×24 に縮めたもの。送り主と保留理由が折り返す | 同上 |
| `held-message-dialog-60x14.ansi` | 同じ確認画面を 60×14 に縮めたもの。保留理由と本文の見出しが省かれるが、本文を囲む破線と選択肢は残る。既定の Deny にカーソルがある | 同上 |
| `held-message-dialog-60x14-deliver.ansi` | 60×14 の確認画面で、下矢印を押して Deliver にカーソルを移した直後 | 同上 |
| `held-message-dialog-2.1.334-120x40.ansi` | 2.1.334・`bypassPermissions` の受け手へ auto モードの別の会話から `SendMessage` を送った直後の確認画面（120×40）。破線の内側の行頭に `│` が付き、72 字で切った本文に `…[1 line, 78 chars total — full body will be delivered on approve]` が続く。設定の案内は `Deliver by default: /config → Messaging → Messages from your other sessions`。起動バナーは `~/heldtest` | `ctrl+x a to always deliver ›` |
| `held-message-expired-120x40.ansi` | 上の確認画面に答えずに 5 分（既定の `dialogExpiry`）待った後。確認画面が閉じて入力欄に戻り、保留の注記の下に `⏺ A held message was dropped because nobody answered in time. To wait longer, change "Dialog expiry" in /config.` が出る。transcript の 2 行は `../held-message-expired.jsonl`（作業フォルダは `/tmp/heldtest` に伏せた） | `⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent` |

保留の確認画面の 2.1.332 の 4 ファイルは tmux の ANSI 対応キャプチャで、採取時の出力にエスケープシーケンスは含まれていない。2.1.334 の 2 ファイルは `capture-pane -e` の色付き。

2.1.340 の設問と使用量制限は、2026-12-09 に実際の Claude Code を一時設定で起動し、ローカルの模擬 API からエラー、設問のツール呼び出し、使用量制限を返して採取した。手動再開待ちは一時コピーのプロセス時刻だけを進めて再現した。

| ファイル | 採取時の画面 |
|---|---|
| `held-message-always-confirm-2.1.333-{120x40,80x24,60x14,40x14}.ansi` | `Ctrl+x a` で開いた `Always deliver held messages?`。既定は `No, go back`。60×14 と 40×14 では選択肢が折り返し、40×14 では設定を解除する場所の案内も省かれる |
| `held-message-always-confirm-2.1.333-120x40-manual.ansi` | 受け手を manual、送り主を `bypassPermissions` にして開いた同じ確認 |
| `held-message-always-confirm-2.1.333-120x40-session.ansi` | 下矢印でこの会話向けの Yes にカーソルを移した状態 |
| `held-message-always-global-confirm-2.1.333-{120x40,60x14}.ansi` | すべての会話向けの項目を選んで開いた別の確認。既定は `No, go back` |
| `held-message-always-paused-2.1.333-120x40.ansi` | manual でこの会話向けに有効にした後、`bypassPermissions` に切り替えて一時停止した直後。注記は transcript にも記録される |
| `held-message-{dialog,always-confirm}-2.1.333-120x40-ax.ansi` | スクリーンリーダー向けの保留確認と、この会話向けの「いつも届ける」の確認。番号または `y/n` で答える |

## 入力欄に下書きがある間の設問と承認

2026-12-09 に Haiku で起動し、Tailii と別の tmux ソケットから `capture-pane -p -e` で採取した。
既定は 80×24。2.1.340 の設問本文付きと本人限定の承認は 120×40、狭い画面はファイル名に実寸を記載した。

| ファイル | 採取時の画面 |
| --- | --- |
| `question-ready-2.1.337.ansi` / `question-draft-2.1.339.ansi` | 同じ色の設問。2.1.337 は下書きを打っても選択カーソルが残る。2.1.339 は選択カーソルが消え、入力欄と待機フッターを表示する |
| `question-{draft,ready,multiple-draft,context-draft,draft-narrow-40x14}-2.1.340.ansi` | 単一選択、複数設問、応答本文の直後、狭い画面。40 桁では待機フッターが 2 行に折り返す |
| `question-multiselect-{draft,ready,submit}-2.1.340.ansi` | 1 問の複数選択。下書きを消して選択し、右矢印で同じタブの `Submit` に進んだ。ここでは Enter で確定する |
| `question-review-ready-2.1.340.ansi` / `question-review-narrow-ready-40x14-2.1.340.ansi` | 2 問に答えた後の一覧と `Submit answers`。40 桁ではフッターが `Enter to select · Esc to cancel` に短くなる。Ctrl+S、Ctrl+Y、通常入力、ブラケット付き貼り付けを試したが、下書き待ちへの遷移は再現しなかった |
| `question-draft-{queued,stashed,restored,restored-after-submit}-2.1.340.ansi` | 端末から下書きを送ると発話が設問の上に並ぶ。Esc で設問を閉じるとその発話が処理された。退避して回答した直後は空欄で `draft stashed` が残る。空欄で Ctrl+S を押すか、次の通常メッセージを送ると退避した本文が入力欄に戻る |
| `question-draft-stash-occupied-{80x24,60x18,40x14}-2.1.340.ansi` | 退避済みの本文と新しい下書きが両方ある。待機フッターは `Send or clear your message to answer` のみで、欄の下に `draft stashed` が出る。すでに退避済みの状態で Ctrl+S を押すと以前の本文を上書きすることを確認した |
| `approval-{bash,write,edit,external,mcp,plan,person-only}-{draft,ready}-2.1.340.ansi` | Bash、Write、Edit、作業フォルダ外の Write、ローカルの模擬 MCP、プラン承認、auto モードで本人に聞く承認。本人限定の承認は架空の ID で確認を開いて拒否した |
| `approval-person-only-settling-2.1.340.ansi` | 本人限定の承認で下書きを消した直後。`You can answer in a moment` の間はカーソルが現れず、通常のフッターに戻ってから回答できる |


## Claude Code 2.1.345 の小文字のキー案内

Haiku 5.5 を tmux で起動し、各ダイアログを `capture-pane -p -e` で採取した。ダイアログ内部の空行と罫線を保持し、起動バナー・直前の会話・末尾の空行を除いた。作業フォルダとプランのパスは固定の例へ置き換えた。

| ファイル（共通の末尾は `-2.1.345.ansi`） | 操作と確認対象 |
| --- | --- |
| `approval-dialog` / `approval-dialog-moved` | Write の承認。最初の選択肢では `tab to amend` が先頭に出る。2 番目では `ctrl+x r to report unwanted prompt` が先頭に出る。 |
| `question-dialog-single` / `question-dialog-other` | 単一選択の `enter to select` と Other 欄での `enter to submit`。 |
| `question-dialog-multiselect` / `question-multiselect-submit` | 複数選択の `space to toggle` と Submit に移った後の `enter to confirm`。 |
| `question-draft` | 未送信の下書きがある設問。入力欄の上に `Send or clear your message to answer · ctrl+s to stash` が出る。 |
| `plan-approval-dialog` | プラン承認の `ctrl+g to edit in VS Code · … · esc to cancel`。 |
| `cd-trust-dialog` | `/cd` の移動先確認。`enter to confirm · esc to cancel` が出る。 |
| `model-dialog` / `config-dialog` | `/model` の `enter to save` と `/config` の `esc to go back`。 |
| `login-method-dialog` | `/login` の方式選択。`esc to cancel` が出る。 |

## ターミナル（web-terminal）で大きさを変えた画面

2.1.358・herdr 0.9.5。`terminal session control` でつないで大きさを変え、`pane read --source visible --format ansi` で採取した。

| ファイル（`-136x22` / `-54x43` / `-44x20`） | 状態 |
| --- | --- |
| `terminal-empty` | 入力欄が空 |
| `terminal-long` | 折り返す長さの書きかけ |
| `terminal-shell` | `!` だけを打ったシェルモード |
