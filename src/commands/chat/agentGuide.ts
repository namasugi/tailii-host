// commands/chat/agentGuide.ts
// `tailii-host agent-guide` が出す、AI エージェント（Bot）向けの使い方（tailii-chat-cli）。host に同梱するので版がずれない。

export const AGENT_GUIDE = `# tailii-host — AI エージェント向けの使い方

## 確認カード
- 画面の見た目など、利用者に目で確かめてもらう点は \`tailii-host review guide\` の手順で出す。

## 同じ OS アカウントで通常操作する（ops）
- \`tailii-host ops --help\` で操作とオプションを確認する。ホストと同じ OS UID で CLI を起動する。SSH でも同じ。
- \`ops chat list\` は会話を絞り込んで読む。\`ops chat new --cwd <フォルダ> --json < 指示文\` は会話を開始し、
  \`ops chat send <会話ID> --json < 指示文\` は発話を送る。受け付けると終了コード 0 と依頼 ID が返る。
- \`ops request status <依頼ID> [--wait <秒>] --json\` で、その依頼の状態や送った発話に対応する返答を読む。
  \`ops chat new/send --wait [秒]\` でも実ターンを待てる。入力待ちは終了コード 17、時間切れは 7。待機を終了しても実行は止まらない。
- 状態を変える操作は \`--request-id <ID>\` を受け付ける。応答前の切断から回復するには先に ID を発番して渡し、
  同じ ID で状態照会または同じ内容を再送する。衝突は 15、確定から 30 日を超えた記録は 16、適用結果が不明なら 12。
- \`ops task create --cwd <フォルダ> --json < 内容\` は実行待ちに登録する。\`--draft\` を付けると下書きに保存し、利用者に
  提案として知らせる。利用者がアプリで確認して登録するか、\`ops task register <タスクID>\` で登録すると開始待ちに入る。
  JSON の有無や端末の有無でこの扱いは変わらない。利用者に確認してもらう提案は \`--draft\` で出す。
  指定できる欄: \`--title\`、\`--priority highest|high|medium|low\`、\`--preset <ID>\`（または実行設定）、\`--worktree|--no-worktree\`、
  \`--auto-merge|--no-auto-merge\`、\`--confirmation none|self|manager\`、\`--verify <プリセットID>\`、\`--exclusive-tag <タグ>\`、
  \`--at <ISO 8601>\`、\`--appendix <定型文ID>|--no-appendix\`、\`--kind <種別> [--no-kind-instruction]\`、\`--depends-on <タスクID>\`。
  \`--kind\` は任意の種別。feature（追加: 新しい機能・画面・コマンドを足す）、fix（修正: 不具合を直す）、
  improve（改善: 動いているものを良くする）、cleanup（整理: 見える動きを変えずに作りを直す・消す）、
  investigate（調査: ファイルを変えずに調べて報告する）、design（設計: 設計書・下絵を書く。実装はしない）、
  upstream（追随: 外の道具や依存の更新に合わせる）。種別ごとの既定（プリセット・ワークツリー・確認など）と種別の指示が付く。
  先行タスクは \`--depends-on <タスクID>\` を並べる（カンマ区切りも可。同じプロジェクトのタスク）。先行タスクが完了するまで始まらない。
  段階に分けたタスクは、先に登録した task.id を次の \`--depends-on\` に渡してつなぐ。\`ops task edit\` では先行タスク全体を置き換え、
  \`--no-depends-on\` で外す。
- \`ops task list [--project <フォルダ>] [--status <状態|held>] --json\`、\`ops task show <タスクID> --json\`、\`ops task settings --json\` で読む。
  \`ops task edit <タスクID> [変更する欄]\` は下書き・待機・保留のタスクを直す。\`ops task cancel|resume|retry <タスクID>\` で中止・保留の解除・リトライ。
- \`ops task review <タスクID> (--pass|--redo|--ask) [--attempt <試行番号>] [--note <理由>] --json\` は確認待ちに判断を返す
  （通す・保存済みの指摘で差し戻す・利用者に回す）。\`--attempt\` を付けると、別の試行に切り替わっていた場合は反映されない。
- \`ops task reopen <タスクID> --note <指摘> --json\` は完了または確認待ち（自分の確認）のタスクを差し戻す。
  \`--draft\` を付けると待機ではなく下書きへ戻す（指摘は省略できる）。直してから \`ops task register\` で登録するとやり直しが始まる。
- \`ops task pause\` は新しいタスクの開始を止め、\`ops task unpause\` で戻す（動いている会話は止めない）。
- 承認を迂回する実行設定（auto など）のタスクは、登録・編集・再開・リトライ・差し戻しとも approval_bypass_requires_normal_execution（5）で断られる
  （省略時の既定がそうした設定なら、通常の承認が働く設定に置き換えて登録する）。
  利用者がアプリのタスクの設定で「承認なしの実行設定を許可」をオンにしている間だけそのまま通る（ops task settings の opsApprovalBypass で分かる。
  コマンドからは変えられないので、断られたら利用者に頼む）。
- 旧 \`tailii-host task\` は廃止した。タスクの操作はすべて \`ops task\` を使う。
- 停止・引き継ぎ・削除・モデルや端末の既定の変更・API 作業の単発 auto は、操作承認待ち（終了コード 8）になる。
  利用者は対応ホストとペアリングした Tailii の「お知らせ」で内容を確認して許可または拒否する。プッシュをオフにしても承認できる。
  対応端末が一台も登録されていない場合は app_update_required（13）。依頼は受け付けていないので、対応端末の登録後に同じ ID で再試行できる。
  承認待ちの期限は受付から 30 分。拒否は approval_denied（9）、期限切れは approval_expired（10）。SSH が切断されても依頼は残る。
- ops はホストの設定と通常のツール承認を使う。bot.json の制限は使わない。オート・承認の許可は、利用者がアプリのタスクの設定
  「承認なしの実行設定を許可」をオンにしている間だけ（コマンドからは変えられない。ops task settings の opsApprovalBypass で分かる）。

## 会話を読む・答える（ops chat）

このホストの Tailii（iPhone から Claude Code・Codex を操作するアプリ）の会話を、コマンドで始める・続きを送る・結果を読む・答える。
始めた会話は利用者の iPhone の Tailii にもそのまま出て、利用者が続きを引き取れる。旧 \`tailii-host chat\` は廃止した（打つと移った先を案内して終了コード 2）。

## 呼び方
- SSH なら絶対パスで: ssh <host> ~/.local/bin/tailii-host ops chat <動詞> ... --json
- 指示文は標準入力で渡す（コマンドラインに書かない。シェルを通って壊れる）。
- 始める・送る: ops chat new --cwd <フォルダ> [--agent claude|codex|api] [--title <名前>] [--model <id>] [--effort <工数>]
  [--permission-mode <モード>] [--backend herdr|tmux] [--herdr-session <名前>] [--watch continue|notify [--watch-ttl <分>]] --json < 指示文 /
  ops chat send <会話ID> [--permission-mode <モード>] [--watch continue|notify [--watch-ttl <分>]] --json < 指示文。
  受け付けると終了コード 0 と依頼 ID が返る。--wait [秒] でその発話のターンを待てる（上の ops の節）。
- オート（--permission-mode auto）: 端末の Claude・Codex の会話では、利用者がアプリのタスクの設定で「承認なしの実行設定を許可」を
  オンにしている間だけ使える（オフなら終了コード 2 の invalid_state）。オンの間は、オートで動いている会話にも続きを送れる。
  既存の Claude の会話の許可モードは ops chat set-mode で変える。Codex は許可モードを承認の方針に当てる（default=untrusted /
  acceptEdits=on-request / plan=on-request＋プランモード / auto=never で sandbox は作業フォルダの中だけ書ける workspace-write）。
  Codex の send はモードを省くと通常の安全な設定で送るので、オートで続けるときは送るたびに --permission-mode auto を付ける。API 作業の auto は 1 回ごとにアプリで承認する（上の ops の節）。
- 一覧・停止・開き直し・削除・モデルの変更は ops chat list / stop / take-over / delete / set-model（上の ops の節）。
- 下の動詞（status・read・search・events・watch・answer・approve・models・set-mode）は、会話の記録やファイルを直接読み、答えは
  engine に渡す。hub の依頼の台帳（ops request status）には載らない。出力は {"status":"ok",...,"v":1,"ok":true}、失敗は
  {"status":<コード>,"reason":<文>,"hint":<次にすること>,"v":1,"ok":false}。終了コードは下の「終了コード（会話を読む・答える動詞）」。

## 動詞
- ops chat status <conversationId> [--after <依頼ID>] [--wait <秒>] --json
    state（busy=処理中 / waiting_approval=ツールの承認待ち / waiting_answer=設問への答え待ち / waiting=その他の入力待ち /
    idle=待機 / not_running=止まっている）と reply（返答の文章）。model は直近の返答を作ったモデル（設定値ではないので、
    set-model の直後は次の返答まで前のモデルのまま）。waiting_approval / waiting_answer のときは waiting に中身が載る
    （approvals[].approvalId・tool・summary / question.questionId と questions[].options[].choice）。答え待ちは --wait でも待たずに返る。
    ops chat new / send で送った発話の返答は ops request status <依頼ID> [--wait <秒>] で読む（--after に ops の依頼 ID は使えない）。
    --after でその依頼への返答だけを返す（旧 chat の依頼 ID）。received はその依頼が会話に届いたか、delivery は配送状態
    （delivered=届いた / pending=保留中（設問の表示中など）/ blocked=前の送信が止まっていて流れない /
    uncertain=届いたか不明で止まっている / deleted=取り消された / unknown）。
    --wait で処理が終わるまで最大その秒数（上限 100）待つ。complete=true（idle で返答あり）なら返答は出そろっている。
    答え待ちは、利用者が iPhone で答えるか、下の answer / approve で答えるまで進まない。
    delivery ごとにすること: delivered → 返答を待つ / pending → state が waiting なら人に伝える。そうでなければ少し待って
    もう一度 status / uncertain・blocked（needsHuman: true。blocked は前の送信が止まっていて、この送信も流れない）→ 人に
    伝える（この会話には送らない）/ deleted → 送り直すなら人に確かめてから
    新しい依頼 ID で / unknown → 同じ依頼 ID で送り直す。

- ops chat read <conversationId> [--last <件数> | --after <カーソル> | --before <カーソル>] [--limit <件数>] [--max-text <バイト>] --json
    会話の記録を必要な分だけ読む（読むだけ。会話を起動せず、止まっている会話や他所で動いている会話も読める）。指定が無ければ
    末尾 10 件（--last。上限 50）。messages は古い順で、1 件は人の発話 1 つか、エージェントの文章 1 かたまり（連続する文章は
    つなげずに並ぶ。ツールの実行・思考・背景タスクの通知・サブエージェントの報告は入らない）。seq は会話の中の位置。
    続きだけ読む: 前の応答の cursors.after を --after に渡す（新しい発話が無ければ messages は空で range は null）。
    遡る: cursors.before を --before に渡す。--after / --before の件数は --limit（既定 10・上限 50）。カーソルは <seq>:<atMs>
    で、seq だけでも渡せる（その場合は記録の組み替わりを確かめない）。
    hasMoreBefore / hasMoreAfter は返した範囲の前後に残りがあるか。total は全体の件数。全文を一度に返す指定は無い。
    応答は全体で 32 KiB まで、1 件の本文は 8 KiB まで（超えた分は切り、truncated: true と本来の textBytes が付く。その 1 件を
    --after <その手前の seq> --limit 1 --max-text 32768 で読み直せる）。上限に収まらない分は返さず hasMore… が true になる。
    inProgress: true はターンの途中（処理中・答え待ち）で、末尾の返答はまだ続くかもしれない（詳しい状態は ops chat status）。
    人の発話には source（出所）が付く。kind: cli = このコマンドから（requestId があればその依頼）/ app = 利用者が Tailii の
    アプリから / terminal = 端末の画面へ直接（Tailii の送信を通っていない）/ peer = 別の Claude のセッションから届いた（name）/
    system = 人の発話ではない記録（detail: interrupted = 利用者が処理を中断した・compact_summary = 圧縮で作られた要約・
    scheduled = 予約した再開のプロンプト）/
    unknown = 判定できない（entrypoint があれば、SDK やデスクトップアプリなど端末の画面ではない入口）。
    confidence: exact = その発話に結び付く記録がある / inferred = 送信の記録との時刻の突き合わせによる推定。Claude の会話の
    app は、host が届けた発話を記録し始めてからの分は exact、それより前の発話は inferred。terminal はいつも inferred。
    誰の指示かで扱いを変えるときは、inferred と unknown を確定として扱わない。
    エージェントの文章には、分かれば model（その文章を作ったモデル）が付く。
- ops chat search <conversationId> --query <語> [--context <件数>] [--limit <件数>] [--before <カーソル>] --json
    会話の記録から語を探す（部分一致。空白・全角と半角・大文字と小文字の違いは無視する。語は 1 つで、AND / OR は無い）。
    hits は一致した発話・文章のうち新しい方から --limit 件（既定 10・上限 50）を古い順に並べたもの。excerpt は一致した箇所の
    前後の抜粋（全文ではない）、matchCount はその中の一致の数、before / after は前後の要素（--context。既定 2・上限 5。
    本文は 1 KiB まで）。totalHits が hits より多ければ（hasMoreBefore: true）、cursors.before を --before に渡すと、より古い
    一致を取れる。全文や広い前後は、hits[].seq を使って ops chat read --after <seq - 1> / --before <seq + 1> で読む。
    空白や記号を含む語は --query を付けずに標準入力の 1 行目で渡す（コマンドラインに書くとシェルを通って壊れる）。

- ops chat models [--agent claude|codex] [--cwd <フォルダ>] [--refresh] --json
    使えるモデルの一覧（id・displayName。Codex は efforts も）。6 時間は控えを返す。--model にはこの id をそのまま渡す
    （opus などの別名は使えない）。isDefault: true は --model を省いたときに使われるモデル。フォルダの設定で変わるので、始めるフォルダを --cwd で渡す。
    どの行にも付かなければ既定を決められなかった（実際のモデルは最初の返答の後に ops chat status の model で分かる）。
- ops chat set-mode <conversationId> --permission-mode default|acceptEdits|plan|auto --request-id <ID> --json
    Claude の会話の許可モードを、動いている途中で変える（止まっていれば続きから起動する）。auto は利用者がアプリのタスクの設定で
    「承認なしの実行設定を許可」をオンにしている間だけ（オフなら終了コード 5）。--request-id を省くと発番する。処理中・答え待ちは終了コード 6（待機中になってから同じ依頼 ID で打ち直す）。changed: false は既にそのモード。
    終了コード 6 の mode_change_incomplete は変えきれなかった（元のモードのまま。同じ依頼 ID で打ち直す）。終了コード 5 の mode_change_failed は
    auto へ切り替えられない（元のモードのまま）、mode_change_blocked は元に戻せなかった（JSON の mode が今のモード）。どちらも人に伝える。
    Codex の会話は ops chat send --permission-mode を使う。
- ops chat answer <conversationId> <設問ID> --choice <番号> [--other <文>] --json
    設問に答える（どの会話でも答えられる）。番号は 1 から。複数選択は 1,3、設問が複数なら設問ごとに ; で区切る（1;2）。
    --other は設問が 1 つのときの自由記述（「その他」）。1 つだけ選ぶ設問では --choice と --other のどちらか一方。
- ops chat approve <conversationId> <承認ID> allow|deny [--reason <理由>] --json
    ツールの承認に答える。deny はいつでもできる。allow は利用者がアプリのタスクの設定で「承認なしの実行設定を許可」を
    オンにしている間だけ（オフなら終了コード 5。人に伝える）。applied=true ならこの決定で決まった（false で decidedBy があれば、先に
    利用者が答えた。decision がその決定）。--reason は Claude に伝わる理由（Codex には許可か拒否だけが伝わる）。
    プランの承認（tool が ExitPlanMode・承認 ID が plan- で始まる）は画面の選択肢で答えるもので、このコマンドでは
    答えられない（approval_not_found）。利用者が iPhone か端末で選ぶのを待つ。

## 会話の見張り（ops chat watch）
- 会話を始めた後、返答が出そろったときや、設問・承認で止まったときに気づくための仕組み。始めた人や作業フォルダを問わず、
  会話 ID を指定して見張れる。continue は続きを進めるとき、notify はターンの終了・途中停止・削除・期限切れだけ知りたいとき。
- ops chat watch add <会話ID> --mode continue|notify [--ttl <分>] [--request-id <依頼ID>] [--read-cursor <カーソル>] [--note] --json
    見張りを登録する。依頼元や目的は、--note を付けて標準入力にメモとして渡す（上限 2000 文字。--note が無ければ標準入力は
    読まない）。メモは poll の応答にそのまま返るので、後で起こされたときに何の見張りかが分かる。同じ会話を登録し直すと期限を数え直し、
    未受領の変化を引き継ぐ。--request-id は旧 chat の依頼の記録があるものだけ（ops の依頼 ID は使えない）。カーソルは read と同じ <seq>:<atMs> または <seq>。
- ops chat new … / ops chat send … --watch continue|notify [--watch-ttl <分>] --json  < 指示文
    送る前に会話の基準を控え、送信が会話に届いたら（届いたか分からないとき・--wait が時間切れのときも）見張りを登録し、応答の watch に
    登録の結果（status と mode・expiresAtMs）を返す。開いている見張りがある会話へ送ると、それまでに起こされた変化は受領済みになる
    （ack を兼ねる）。メモが無ければ指示文の冒頭を入れ、lastRequestId にこの依頼 ID を入れる（返答は ops request status で読む）。
    同じ依頼 ID で打ち直すと最初に控えた基準を使い、開いている見張りがあればそのまま残す（届いていた変化を消さない）。
    登録しなかったとき（API 作業のアプリでの承認待ちを含む）は watch.status が not_registered（reason に理由）。
    見張りの登録に失敗しても送信は取り消さない。
- ops chat watch list [--all] --json
    開いている見張りを一覧にする。pending は未受領の変化の数。--all で閉じた見張りも表示する（30 日分）。
- ops chat watch update <会話ID> [--mode continue|notify] [--ttl <分>] [--note] --json
    モード・期限・メモ（--note を付けて標準入力で渡す）のうち指定したものを変え、未受領の変化を受領済みにする。
- ops chat watch remove <会話ID> --reason done|handed_over|boss_stop|other --json
    見張りを閉じる。done は目的を達成した、handed_over は利用者に引き継いだ、boss_stop は利用者の指示で止めた、other はその他。
- ops chat watch poll [--wait <秒>] --json
    フックなどから繰り返し呼び、wake: true のとき items を処理する。nextPollSec（処理中・入力待ち・未受領ありは 30、待機は 120、
    見張りなしは 300）秒後にまた呼ぶ。items[].note と reasons を見て次にすることを判断する。
    --wait は 0〜100 秒。変化が無ければ 1 秒おきに確認して、変化が出るか指定の時間まで待つ。
    source は、すべての見張りで出来事の履歴を使えたとき events+state、履歴が無いか、一部で状態だけを照合したとき state。
    - turn_ended: ターンが終わった。outcome は completed / interrupted / unknown。unknown は返答が増えないまま待機に戻ったことを示す。
      履歴が使えた見張りでは failed と短い error も返る。状態だけの照合では API エラーが completed になることがあり、エラーは返答本文で確かめる。
    - question: 設問への回答待ち。waiting.question に中身がある。
    - approval: 承認待ち。waiting.approvals に中身がある。
    - waiting_other: 画面での確認など、設問・承認以外の入力待ちが続いている。
    - usage_limit: 使用量制限の再開待ち。分かる場合は resumeAt に時刻がある。continue の見張りに返る。
    - human_activity: 利用者の操作。detail は message（アプリから発話が届いた。count と lastAtMs 付き）、approval（アプリで承認に
      答えた）、answer（アプリや端末で設問に答えた）。利用者が会話を自分で進め始めた（引き取り）と読んでよいのは message だけ。
      approval と answer は、止まっていた承認・設問を利用者が片付けたという知らせで、会話はそのまま進む。
      端末への直接の発話は出来事にならないので、ops chat read の source で見分ける。
    - stopped_mid_turn: 処理中か入力待ちの Claude の会話が、新しい返答を残さず止まった。
    - deleted: 会話の記録が無くなり、見張りを閉じた。
    - expired: 期限切れで見張りを閉じた。unacked: true は未受領の変化が残っていた印。
    返答は ops chat read <会話ID> --after <readCursor> --json で読む。
- ops chat watch ack <会話ID> --token <トークン> [--read-cursor <カーソル>] --json
    処理が済んだら items[].token を渡す。その番号までを受領済みにし、--read-cursor があれば読んだ位置を控える。
    未受領のまま 10 分たつと redelivery: true で起こし直す（3 回まで）。新しい変化が増えたときはすぐ起こす。
- 期限は既定 24 時間、上限 7 日（1〜10080 分）。期限切れと削除は 1 回起こしてから閉じる。closed.reason に理由が載る。
  closed が付いた item は見張りがもう閉じているので、ack は要らない（打つと watch_not_found・終了コード 3）。
  会話を止めても見張りは続く。watch_busy（終了コード 6）は少し待って打ち直す。

## 出来事の履歴（ops chat events）
- ops chat events [--after <カーソル>] [--conversation <会話ID>] [--type <種別,種別>] [--limit <件数>] [--wait <秒>] --json
    hub が観測した出来事を調べる。ふだん会話の変化を待つときは ops chat watch poll を使う。
    省略時は末尾から 50 件を古い順で返す。--limit は 1〜200。--conversation は会話 ID または収容先の会話名で照合する。
    --type は hub_started、turn_started、turn_ended、question_asked、question_resolved、approval_requested、
    approval_resolved、message_delivered、usage_limit、session_ended をコンマで区切る。
    cursors.after の <seq>:<atMs> を次の --after に渡すと、その後から古い順に読める。hasMore は条件に合う残りがある印。
    --wait は --after と一緒に使い、0〜100 秒待つ。gap: true は間の履歴が消えたか、hub が起動し直した印。
    stale_cursor（終了コード 2）が出たら --after を付けずに取り直す。設問や返答の本文は ops chat status や ops chat read で確かめる。

## 承認できる人が居ないとき
- ops chat が起動した会話（new・take-over、止まっていた会話へ send したとき）で、iPhone のアプリがつながっておらず、通知を受ける
  端末も無く、「承認なしの実行設定を許可」もオフなら、ツールの承認は待たずに拒否され、Claude には「許可の要らない方法で進めるか、
  止めて報告する」と伝わる。スイッチがオンなら拒否せずに待ち、ops chat approve で答えられる。

## 終了コード（会話を読む・答える動詞）
- 0 成功（status が処理中でも 0。state を見る）
- 1 内部エラー
- 2 使い方の誤り・許可されていない作業フォルダ・指示文が空。read / search の stale_cursor は、カーソルが今の記録と合わない
  （記録が組み替わった・別の会話のカーソル）。ops chat read <会話ID> --last <件数> で取り直す。events の stale_cursor は --after を付けずに取り直す
- 3 会話・設問・承認・見張りが見つからない（ops chat list・ops chat status で確かめる）
- 4 他所で動いている（送っていない）。人に伝える
- 5 方針で不可（approve_not_allowed・auto_not_allowed は「承認なしの実行設定を許可」がオフ。mode_change_failed・
  mode_change_blocked は許可モードを変えられなかった）。人に伝える
- 6 今はできない（処理中・答え待ち・同じ依頼 ID のコマンドが実行中・設問がまだ画面に出ていない など）。少し待って打ち直す
  （set-mode は同じ依頼 ID で）。同じ理由で何度も断られるなら人に伝える
- 7 時間切れで結果が分からない。set-mode は同じ依頼 ID で打ち直す（確かめだけをやり直す）
- 127 tailii-host が無い（このホストに Tailii が入っていない）

## Tailii bot の会話でタスクを提案する
- Claude の bot 会話では \`tailii-host tailii-bot\`、Codex では会話専用の \`tailii_bot\` ツールを使う。操作は \`task_list\`、\`task_detail\`、\`task_propose\`。
  標準入力に JSON 1 個を渡す。Claude と API 作業は環境変数 \`TAILII_BOT_CONVERSATION_TOKEN\`、Codex は会話の指示にある \`--token\` を使う。
- \`task_list\` の入力は \`{}\` または \`{"cwd":"作業フォルダ"}\`、\`task_detail\` は \`{"taskId":"タスクID"}\`。
  会話のプロジェクトと担当プロジェクトのタスクを読める。終わったタスク（完了・確認済み・失敗・中止）は新しい順に 20 件だけ返り、
  総数は \`endedTotal\`、残りがあれば \`endedHasMore: true\`。続きは最後の行の \`{"endedBefore":{"endedAtMs":終了時刻（無ければ登録時刻）,"id":"タスクID"}}\` を足して読む（\`endedLimit\` で 100 件まで）。
- \`task_propose\` は \`requestId\` と \`proposals\` 配列を渡す。例は
  \`{"requestId":"依頼ID","mission":{"name":"公開","purpose":"新しい版を公開する"},"proposals":[{"key":"host","cwd":"/作業/host","title":"ホストを公開","prompt":"公開する版を確認してホストを公開","after":[],"priority":"medium"},{"key":"app","cwd":"/作業/app","title":"アプリを公開","prompt":"ホストの公開後にアプリを公開","after":["host"],"priority":"medium"}]}\`。
  \`kind\` は任意の種別（上の ops task create の --kind と同じ 7 つの ID。知らない値は種別なしになる）。
  \`after\` は同じ提案に含まれる先行タスクの \`key\`。複数のプロジェクトに提案するときは、そのすべてを担当している必要がある。
  同じ依頼 ID での再送は再登録しない。すべて下書きで止まるので、利用者に確認と登録を頼む。合い言葉は返事やログに書かない。

## 守ること
- 作業フォルダは実在するフォルダだけ（new も send も）。フォルダは自動で作らない。
- 依頼 ID は依頼ごとに新しくする。別の依頼（別の会話・別の本文）に使い回すと request_id_conflict（終了コード 15。set-mode は
  request_id_reused・終了コード 2）。
- 許可モードの既定は default（ツールの承認は利用者が iPhone で答える）。auto と承認の allow は、利用者がアプリのタスクの設定で
  「承認なしの実行設定を許可」をオンにしている間だけ。オフで断られたら試し直さず人に伝える。
- Tailii の会話への送信・状態の確認は必ずこのコマンドで行う。herdr / tmux へ直接キーを送らない（読むだけは可）。
- 他所で動いている会話を終了させて引き取る操作（ops chat take-over）・停止・削除・モデルの変更は、利用者がアプリで承認する
  （終了コード 8）。終了コード 4 なら人に伝える。
`;
