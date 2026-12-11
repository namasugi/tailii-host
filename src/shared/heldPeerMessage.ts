// heldPeerMessage.ts
// tailii (TS host) — ほかの会話から届いて保留されたメッセージ（Claude Code 2.1.332〜の cross-session
// inbound hold）の転写（純ロジック, TESTABLE, held-peer-message）。iOS 側 `ClaudeHeldPeerMessageParser`
// と同じ規則で確認画面を見分ける。
//
// Claude Code は同じ Mac の別の Claude から `SendMessage` で届いたメッセージを、条件によって保留する
// （受け手が確認なしで動くモードで送り主と権限モードが違う・設定 `crossSessionInbound: "hold"` 等）。
// 保留すると、どの理由でも会話に次の注記を 1 行足し、transcript にも
// `type: "system", subtype: "informational", level: "warning"` で書く（実測 2.1.332, 2026-11-26）:
//
//   Held peer message — from uds:/tmp/cc-socks/<pid>.sock [verified pid <pid>] (peer claims name: <名前>);
//   preview: «<先頭>»<要約> — not delivered to Claude (1 held). <理由の 1 文>
//
// 理由の 1 文は保留の原因（cause）ごとに決まっている（バイナリ実読 2.1.332 の `Bro()`）。原因が
// `mode-mismatch` / `no-mode-asserted`（権限モードの食い違い）のときだけ、注記に加えて確認画面
// `Held message from another session`（選択肢 `Deny — drop it and tell the sender it was declined` /
// `Deliver this message to Claude`、既定のカーソルは Deny、番号なし）が出る。設定の hold では選択の
// 画面は出ず、設定を変えるまで届かない。どちらも既定では 5 分（`dialogExpiry`）で捨てられる。
//
// 注記は以前から汎用の warning 注記として英語のまま 200 字で切られて流れていた（何が起きて何をすれば
// よいか分からない）。ここで日本語の注記へ転写する。確認画面は送信の門番が「ダイアログ」として扱う
// （本文を打って Enter すると、既定のカーソルの Deny が確定してメッセージが捨てられる）。

/** 保留の原因（transcript の注記の理由の 1 文から読む）。 */
export type HeldPeerCause =
  | "explicit-setting"
  | "managed-setting"
  | "repo-setting"
  | "invalid-setting"
  | "bypass-default"
  | "mode-unknown"
  | "mode-mismatch"
  | "no-mode-asserted"
  | "unknown";

export interface HeldPeerNotice {
  /** 送り主のアドレス（`uds:/tmp/cc-socks/<pid>.sock` 等。送り主の申告）。 */
  address: string;
  /** 送り主の名乗り（`peer claims name:`）。無ければ null。 */
  claimedName: string | null;
  /** 注記に見えているプレビュー（CLI が先頭だけに切ったもの）。無ければ null。 */
  preview: string | null;
  /** 保留中の件数（この注記の時点）。 */
  heldCount: number;
  cause: HeldPeerCause;
  /** 理由の 1 文（原文）。 */
  reason: string;
}

const NOTICE_PREFIX = "Held peer message — from ";
const NOT_DELIVERED = " — not delivered to Claude (";
const PREVIEW_MARKER = "; preview: «";

/** 理由の 1 文の書き出し → 原因（2.1.332 の `Bro()` の各文）。 */
const CAUSE_PREFIXES: ReadonlyArray<readonly [string, HeldPeerCause]> = [
  ["Your \"crossSessionInbound\" setting is \"hold\"", "explicit-setting"],
  ["Your organization's managed settings set \"crossSessionInbound\"", "managed-setting"],
  ["This repository's settings set \"crossSessionInbound\"", "repo-setting"],
  ["A settings file has an unrecognized \"crossSessionInbound\"", "invalid-setting"],
  ["It is being reviewed before delivery", "bypass-default"],
  ["It will be delivered once the session finishes starting up", "mode-unknown"],
  ["The sending session's permission mode class doesn't match", "mode-mismatch"],
  ["The sender did not attest its permission mode", "no-mode-asserted"],
];

/** transcript の system 行の本文が保留の注記なら、その中身を返す。形が違えば null。 */
export function parseHeldPeerNotice(content: string): HeldPeerNotice | null {
  const text = content.trim();
  if (!text.startsWith(NOTICE_PREFIX)) return null;
  const tailAt = text.lastIndexOf(NOT_DELIVERED);
  if (tailAt < 0) return null;
  const tail = /^(\d+) held\)\.\s*([\s\S]*)$/u.exec(text.slice(tailAt + NOT_DELIVERED.length));
  if (tail === null) return null;
  const head = text.slice(NOTICE_PREFIX.length, tailAt);
  let senderPart = head;
  let preview: string | null = null;
  const previewAt = head.indexOf(PREVIEW_MARKER);
  if (previewAt >= 0) {
    senderPart = head.slice(0, previewAt);
    const rest = head.slice(previewAt + PREVIEW_MARKER.length);
    const close = rest.lastIndexOf("»");
    const body = (close >= 0 ? rest.slice(0, close) : rest).trim();
    preview = body.length > 0 ? body : null;
  }
  let claimedName: string | null = null;
  const name = /\s*\(peer claims name: ([\s\S]*)\)$/u.exec(senderPart);
  if (name !== null) {
    const value = (name[1] ?? "").trim();
    claimedName = value.length > 0 ? value : null;
    senderPart = senderPart.slice(0, name.index);
  }
  const address = senderPart.replace(/\s*\[verified pid \d+\]/u, "").trim();
  const reason = (tail[2] ?? "").trim();
  const cause = CAUSE_PREFIXES.find(([prefix]) => reason.startsWith(prefix))?.[1] ?? "unknown";
  return { address, claimedName, preview, heldCount: Number(tail[1]), cause, reason };
}

/** 注記へ載せるプレビューの上限（文字数）。 */
const PREVIEW_LIMIT = 80;
/** 未知の理由を原文で載せるときの上限。 */
const REASON_LIMIT = 160;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const chars = [...flat];
  return chars.length <= limit ? flat : chars.slice(0, limit).join("") + "…";
}

/** 原因ごとの「なぜ・どうすれば届くか」。 */
function guidance(notice: HeldPeerNotice): string {
  switch (notice.cause) {
    case "mode-mismatch":
    case "no-mode-asserted":
      return "送り主とこの会話の権限モードが違うためです。届けるか捨てるかを、確認のカードで選んでください" +
        "（選ばないと既定では 5 分で捨てられます）。";
    case "bypass-default":
      return "この会話は確認なしで動くモードのため、届ける前に確認が要ります。";
    case "explicit-setting":
      return "設定 crossSessionInbound が hold のためです。届けるには、ホストの設定で crossSessionInbound を accept にしてください。";
    case "managed-setting":
      return "組織の管理設定で crossSessionInbound が hold になっているためです。届けるには管理者に変更を頼んでください。";
    case "repo-setting":
      return "このリポジトリの設定で crossSessionInbound が hold になっているためです。届けるにはリポジトリの設定を外してください。";
    case "invalid-setting":
      return "設定ファイルの crossSessionInbound の値が読めないため、保留になっています。accept・hold・refuse のどれかに直してください。";
    case "mode-unknown":
      return "会話の起動が終わると届きます。";
    case "unknown":
      return notice.reason.length > 0 ? `理由: ${clip(notice.reason, REASON_LIMIT)}` : "";
  }
}

/** 保留の注記を日本語の system 注記へ。 */
export function heldPeerNoticeText(notice: HeldPeerNotice): string {
  const from = notice.claimedName !== null ? `ほかの会話「${clip(notice.claimedName, 40)}」` : "ほかの会話";
  const preview = notice.preview !== null ? `「${clip(notice.preview, PREVIEW_LIMIT)}」` : "";
  const head = `⇄ ${from}からのメッセージ${preview}が保留されています。Claude にはまだ届いていません。`;
  const tail = guidance(notice);
  return tail.length > 0 ? `${head}${tail}` : head;
}

// --- 返事のないまま期限が切れた（Claude Code 2.1.333〜） ---
//
// 確認画面（権限モードの食い違い）に答えないまま `dialogExpiry`（既定 5 分）が過ぎると、CLI は確認画面を閉じて
// メッセージを捨て、会話に次の注記を足す。transcript にも保留の注記と同じ `system / informational / warning` で
// 書く（実測 2.1.334, 2026-12-03）:
//
//   A held message was dropped because nobody answered in time. To wait longer, change "Dialog expiry" in /config.
//
// 後ろの 1 文は、待つ時間が利用者の設定の既定から来ているときだけ付く（`--settings` や環境変数
// `CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS` で決まっているときは付かない。バイナリ実読 2.1.333 の `sso()`）。
// 送り主が同じホストの Claude Code の会話なら、送り主には「承認されずに期限が切れ、届かなかった」という
// 配送通知（`[Cross-session delivery notice] … not approved before expiry …`）が届く（実測。送り主側の転写は
// shared/crossSession.ts）。その通知は送り直さないよう Claude に指示しているので、送り直しは送り主の会話に頼む。

const EXPIRED_NOTICE = "A held message was dropped because nobody answered in time.";
const EXPIRED_CONFIG_HINT = "To wait longer, change \"Dialog expiry\" in /config.";

export interface HeldPeerExpiredNotice {
  /** 待つ時間を `/config` の「Dialog expiry」で延ばせる、という 1 文が付いていたか。 */
  showsConfigHint: boolean;
}

/** transcript の system 行の本文が期限切れの注記なら、その中身を返す。形が違えば null。 */
export function parseHeldPeerExpiredNotice(content: string): HeldPeerExpiredNotice | null {
  const text = content.trim();
  if (!text.startsWith(EXPIRED_NOTICE)) return null;
  return { showsConfigHint: text.slice(EXPIRED_NOTICE.length).includes(EXPIRED_CONFIG_HINT) };
}

/** 期限切れの注記を日本語の system 注記へ。 */
export function heldPeerExpiredNoticeText(notice: HeldPeerExpiredNotice): string {
  const head = "⇄ ほかの会話から保留されていたメッセージは、返事がないまま期限が切れたため捨てられました。" +
    "Claude には届いていません。送り主が同じホストの Claude Code の会話なら、届かなかったことが送り主に伝わります。" +
    "必要なら、送り主の会話に送り直しを頼んでください。";
  return notice.showsConfigHint
    ? `${head}待つ時間は、ホストの /config の「Dialog expiry」で延ばせます。`
    : head;
}

const ALWAYS_PAUSED_NOTICE =
  "Always deliver is paused because this session now runs commands without asking. " +
  "The next held message will ask you again. It comes back on when this session asks before acting.";

/** 権限モードを切り替えたときの自動配送の一時停止を、実測の transcript から転写する。 */
export function heldPeerAlwaysPausedNoticeText(content: string): string | null {
  if (content.trim() !== ALWAYS_PAUSED_NOTICE) return null;
  return "⇄ この会話が確認なしでコマンドを実行するモードに切り替わったため、「いつも届ける」を一時停止しました。" +
    "次にメッセージが保留されたときは、届けるかどうかを改めて確認します。" +
    "実行前に確認するモードに戻ると、自動配送が再開します。";
}

// --- 確認画面（`Held message from another session`） ---

/** 確認画面の見出し（2.1.332）。 */
export const HELD_DIALOG_TITLE = "Held message from another session";
/** 確認画面の選択肢（2.1.332。番号なし・この順で並ぶ。既定のカーソルは Deny）。 */
export const HELD_DIALOG_DENY = "Deny — drop it and tell the sender it was declined";
export const HELD_DIALOG_DELIVER = "Deliver this message to Claude";
const HELD_DIALOG_ALWAYS_SHORTCUT = "ctrl+x a to always deliver ›";
const HELD_ALWAYS_TITLE = "Always deliver held messages?";
const HELD_ALWAYS_GLOBAL_TITLE = "Always deliver in every session on this computer?";
const HELD_ALWAYS_OPTIONS = [
  "No, go back",
  "Yes, in this session, from any program running as you on this computer",
  "Yes, in every session on this computer, from any sender ›",
] as const;

/**
 * 確認画面を探す viewport 末尾の行数（空行を除く）。見出しから選択肢までは理由・本文で十数行、本文が長いと
 * 画面の高さいっぱいまで伸びる。確認画面は答えると消える（会話ログに残らない）ので、画面全体を見てよい。
 */
const HELD_DIALOG_WINDOW_LINES = 80;

function stripAnsi(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "").replace(/\r$/u, "");
}

/** 選択肢の行（先頭のカーソル `❯` を除く）か。 */
function optionTitle(line: string): { title: string; selected: boolean } {
  const trimmed = line.trim();
  if (trimmed.startsWith("❯")) return { title: trimmed.slice(1).trim(), selected: true };
  return { title: trimmed, selected: false };
}

function visibleLines(screen: string): string[] {
  return screen.split("\n").map((line) => stripAnsi(line).trim()).filter(Boolean).slice(-HELD_DIALOG_WINDOW_LINES);
}

function framedTitleIndex(lines: readonly string[], title: string): number {
  for (let index = lines.length - 1; index > 0; index -= 1) {
    const sender = lines[index + 1] ?? "";
    if (lines[index] === title && /^─{3,}$/u.test(lines[index - 1] ?? "") &&
      (sender.startsWith("This message is from ") || sender.startsWith("From "))) return index;
  }
  return -1;
}

/** 端末に表示された二段階目のカーソル。折り返しをつないで、全選択肢の並びを照合する。 */
export function heldMessageAlwaysSelection(screen: string): { selected: number; context: string } | null {
  const lines = visibleLines(screen);
  const title = framedTitleIndex(lines, HELD_ALWAYS_TITLE);
  if (title < 0) return null;
  const back = Math.max(lines.lastIndexOf(HELD_ALWAYS_OPTIONS[0]), lines.lastIndexOf(`❯ ${HELD_ALWAYS_OPTIONS[0]}`));
  if (back <= title) return null;
  const shown = lines.slice(back).join(" ");
  const index = HELD_ALWAYS_OPTIONS.findIndex((_, selected) => HELD_ALWAYS_OPTIONS
    .map((label, position) => position === selected ? `❯ ${label}` : label).join(" ") === shown);
  return index < 0 ? null : { selected: index, context: lines.slice(title, back).join(" ") };
}

/** 確認画面を開くキーの直前には、実画面の末尾に CLI の案内が必要。 */
export function screenShowsHeldMessageAlwaysShortcut(screen: string): boolean {
  const lines = visibleLines(screen);
  return lines.at(-1) === HELD_DIALOG_ALWAYS_SHORTCUT
    && optionTitle(lines.at(-2) ?? "").title === HELD_DIALOG_DELIVER
    && screenShowsHeldMessageDialog(screen);
}

/**
 * 保留の確認画面が出ているか（送信の門番・初回フレームの判定用, TESTABLE）。
 *
 * 「いつも届ける」の確認では、罫線と見出しの下に送り主が表示される。元の保留画面では、Deny と Deliver が
 * 続けて並び、どちらか一方にカーソルがあり、その上に固有の見出しがある。通常の選択フッターは出ない。
 */
export function screenShowsHeldMessageDialog(screen: string): boolean {
  const always = screen.includes(HELD_ALWAYS_TITLE) || screen.includes(HELD_ALWAYS_GLOBAL_TITLE);
  if (!always && !screen.includes(HELD_DIALOG_DELIVER)) return false;
  const lines = visibleLines(screen);
  if (always &&
    (framedTitleIndex(lines, HELD_ALWAYS_TITLE) >= 0 || framedTitleIndex(lines, HELD_ALWAYS_GLOBAL_TITLE) >= 0)) {
    return true;
  }
  // スクリーンリーダー向けの描画はカーソルと罫線を使わず、入力用の行が末尾に出る。
  const footer = lines.at(-1)?.toLowerCase() ?? "";
  if (footer.startsWith("enter y/n:") &&
    [HELD_ALWAYS_TITLE, HELD_ALWAYS_GLOBAL_TITLE].some((title) => lines.includes(`Permission Required: ${title}`))) {
    return true;
  }
  if (footer.startsWith("select with numbers [1-4]. then enter to submit or escape to cancel:") &&
    lines.includes(`Permission Required: ${HELD_DIALOG_TITLE}`) && lines.includes(`2. ${HELD_DIALOG_DELIVER}`)) {
    return true;
  }
  for (let i = lines.length - 1; i > 0; i -= 1) {
    const deliver = optionTitle(lines[i] ?? "");
    if (deliver.title !== HELD_DIALOG_DELIVER) continue;
    const deny = optionTitle(lines[i - 1] ?? "");
    if (deny.title !== HELD_DIALOG_DENY || deny.selected === deliver.selected) return false;
    // 見出しは枠の上辺に載る・装飾が付く描き方もありうるので、行に含まれていればよい。
    return lines.slice(0, i - 1).some((line) => line.includes(HELD_DIALOG_TITLE));
  }
  return false;
}
