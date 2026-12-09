// questionInjection.ts
// tailii (TS host) — AskUserQuestion の回答を Claude TUI へ注入する。

import type { QuestionAnswer, QuestionPromptQuestion } from "../protocol.js";
import { sleep } from "../shared/sleep.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import { JUMP_TO_LATEST_SEQUENCE, screenScrolledAwayHidingBottom } from "../backend/tmux.js";
import { scrollBottomKeyIsDefault } from "../shared/claudeKeybindings.js";
import { parseQuestionAskFrame } from "../shared/questionAskFrame.js";

const KEY_STEP_MS = 150;
/** Other 本文 → Enter の猶予（herdr 実測: 300ms 未満だと CR が本文に飲まれる）。 */
const OTHER_TEXT_CR_GAP_MS = 400;
/** 注入完了からダイアログ消滅検証までの猶予（TUI の再描画待ち）。 */
const VERIFY_DELAY_MS = 600;
/** 1回目の検証でダイアログ残存だったときの再検証までの猶予。 */
const VERIFY_RETRY_DELAY_MS = 1_500;
/** preview レイアウトの Notes 欄が閉じている（未フォーカス）ことを示すヒント行。 */
const NOTES_HINT = "press n to add notes";

/**
 * AskUserQuestion ダイアログのフレームか。`Enter to select` は /remote-control 等の
 * ❯ メニューにも出るため、設問 TUI 固有の要素（質問タブ・回答レビュー・notes 等）との
 * AND で判定する（承認ダイアログは Enter to select を含まないので対象外）。
 */
export function isQuestionDialogFrame(text: string): boolean {
  if (parseQuestionAskFrame(text) !== null) return true;
  if (!text.includes("Enter to select")) return false;
  return (
    text.includes("Tab to switch questions") ||
    text.includes("Ready to submit your answers?") ||
    text.includes("Chat about this") ||
    // Other 行は単一選択 `Type something.` / multiSelect `Type something`（末尾ドット無し）。
    text.includes("Type something") ||
    text.includes("to add notes")
  );
}

/**
 * preview 付き単一選択で Claude TUI が使う「左に選択肢・右にプレビュー」レイアウトか。
 * このレイアウトでは数字キーはカーソル移動だけで確定せず、Enter が必要（2.1.267 実測 /
 * バンドル実装: 数字キーのハンドラは setHighlight のみを呼ぶ）。Other（Type something）行も
 * 描かれないため、従来レイアウト用の注入手順をそのまま使うと必ず取りこぼす。
 *
 * 判定は AND で保守的に取る: 従来レイアウトは必ず Other 行（`Type something` / `Type something.`）を
 * 描き、Notes 行（`n to add notes`）を持たない。preview レイアウトはその逆。
 */
export function isPreviewQuestionFrame(text: string): boolean {
  if (!isQuestionDialogFrame(text)) return false;
  return text.includes("to add notes") && !text.includes("Type something");
}

/**
 * question_answer → Claude AskUserQuestion TUI のキー操作。
 * 各キー間の待機は、Ink の再描画中に連続入力が欠落するのを避けるために設ける。
 * - 単一選択 = 数字キーで即確定。Other は行番号 → literal 入力 → Enter。
 * - 単一選択（preview レイアウト）= 数字キーはカーソル移動のみなので、行番号 → Enter で確定する。
 *   Other 行は無く、自由記述は Notes 欄（n）が受ける（確定すると回答は "(notes only)"）。
 * - multiSelect = カーソル（先頭 index 0 から開始）を ↓ で対象行へ移動し Space でトグル。
 *   Right でレビューに進んだ場合は「1」、単一設問内の Submit に移った場合は Enter で送信。
 *   Other 行は Space でチェック＆入力欄化 → literal 入力 → ↑ でテキスト欄を抜けてから Right。
 * - Other の synthetic index（= options.count）は選択肢中で最大の index になるため、
 *   otherText があるときは最大 index を Other 行とみなす。
 */
export async function injectQuestionAnswers(
  answers: QuestionAnswer[], session: string, sessionManager: SessionBackend,
): Promise<void> {
  const sorted = answers.slice().sort((a, b) => a.questionIndex - b.questionIndex);
  // 2 問以上では、最後の設問が単一選択でも回答レビュー画面を経由する。
  // 単一選択の数字キーは「その設問を確定」するだけで、AskUserQuestion 全体の
  // Submit answers までは行わない。1 問だけの単一選択のみ即時完了する。
  const needsReviewSubmit = sorted.length > 1 || sorted.some((answer) => answer.multiSelect);
  const initialFrame = sorted.length === 1 && sorted[0]?.multiSelect ? await capturedFrame(session, sessionManager) : null;
  const inlineSubmit = initialFrame !== null && parseQuestionAskFrame(initialFrame)?.inlineMultiSelect === true;
  for (const answer of sorted) {
    // レイアウトは設問ごとに変わる（preview を持つ単一選択の設問だけが preview レイアウト）。
    // 直前のフレームで毎回判定する。
    const previewLayout = !answer.multiSelect
      && await capturedFrameMatches(session, sessionManager, isPreviewQuestionFrame);
    const other = (answer.otherText ?? "").trim();
    let indexes = answer.selectedOptionIndexes.filter((i) => i >= 0).sort((a, b) => a - b);
    // otherText があるとき、最大 index は Other（Type something.）行。
    let otherIndex: number | null = null;
    if (other.length > 0 && indexes.length > 0) {
      otherIndex = indexes[indexes.length - 1]!;
      indexes = indexes.slice(0, -1);
    }
    if (previewLayout && other.length > 0) {
      // preview レイアウトに Other 行は無い。TUI は代わりに Notes 欄で自由記述を受け、
      // 選択肢を選ばずに確定すると回答が "(notes only)" + notes になる（2.1.267 実測）。
      // 自由記述の意図はここに写す。
      await sessionManager.sendKeys(session, ["n"]);
      await sleep(KEY_STEP_MS);
      // n が Notes 欄を開けていなければ、本文の数字がカーソル移動として食われ Enter で
      // 別の選択肢を誤確定してしまう。開いたと確認できるまで本文は打たない（pane を読めない
      // ときも打たない = fail closed。届かない方が誤った回答を送るよりましなので、
      // 末尾の検証と違ってここは読取失敗を「不明」ではなく失敗として扱う）。
      const notesFrame = await capturedFrame(session, sessionManager);
      if (notesFrame === null || notesFrame.includes(NOTES_HINT)) {
        throw new Error("AskUserQuestion notes field did not open");
      }
      await sessionManager.sendKeys(session, [other], true);
      await sleep(OTHER_TEXT_CR_GAP_MS);
      await sessionManager.sendKeys(session, ["Enter"]);
    } else if (previewLayout) {
      const target = indexes[0];
      if (target === undefined) throw new Error("AskUserQuestion answer has no selected option");
      if (target < 9) {
        // 数字キーはカーソル移動のみ（1-9 のみ受理）。
        await sessionManager.sendKeys(session, [String(target + 1)]);
      } else {
        // 10 番目以降は ↓ で寄せる（カーソルは先頭 index 0 から開始）。
        for (let n = 0; n < target; n += 1) {
          await sessionManager.sendKeys(session, ["Down"]);
          await sleep(KEY_STEP_MS);
        }
      }
      await sleep(KEY_STEP_MS);
      await sessionManager.sendKeys(session, ["Enter"]);
    } else if (answer.multiSelect) {
      // multiSelect は数字キーではトグルできない（実 TUI）。カーソルを ↓ で移動し Space でトグルする。
      // カーソルは先頭（index 0）から開始。indexes / otherIndex は昇順なので下方向のみで足りる。
      let cursor = 0;
      const moveTo = async (target: number): Promise<void> => {
        for (let n = cursor; n < target; n += 1) {
          await sessionManager.sendKeys(session, ["Down"]);
          await sleep(KEY_STEP_MS);
        }
        cursor = target;
      };
      for (const idx of indexes) {
        await moveTo(idx);
        await sessionManager.sendKeys(session, ["Space"]);
        await sleep(KEY_STEP_MS);
      }
      if (otherIndex !== null) {
        await moveTo(otherIndex);
        // Other 行を Space でチェックすると同時に入力欄がフォーカスされる。
        await sessionManager.sendKeys(session, ["Space"]);
        await sleep(KEY_STEP_MS);
        await sessionManager.sendKeys(session, [other], true);
        await sleep(KEY_STEP_MS);
        // テキスト欄にいると Right がタブ移動に効かないため、↑ で通常行へ退避してから進む。
        await sessionManager.sendKeys(session, ["Up"]);
        await sleep(KEY_STEP_MS);
        cursor = otherIndex - 1;
      }
      // レビュー（最終問）または次の質問タブへ進む。
      await sessionManager.sendKeys(session, ["Right"]);
    } else if (otherIndex !== null) {
      await sessionManager.sendKeys(session, [String(otherIndex + 1)]);
      await sleep(KEY_STEP_MS);
      // 本文は生キーで注入する。sendTextSubmit は「選択ダイアログ残存 → Esc で閉じる」防御を
      // 持ち、AskUserQuestion ダイアログ自体（Enter to select フッター）を誤認して Esc で
      // 設問を却下してしまう（実機FB 2026-08-05: その他回答が Request interrupted になり、
      // 本文が通常メッセージとして送信される）。CR は本文から 300ms 以上空ければ飲まれない
      // （herdr 実測 2026-07-22）ので、本文 → 猶予 → Enter の open-loop で確定し、
      // 取りこぼしは末尾のダイアログ残存検証（throw → pending 復元）に任せる。
      await sessionManager.sendKeys(session, [other], true);
      await sleep(OTHER_TEXT_CR_GAP_MS);
      await sessionManager.sendKeys(session, ["Enter"]);
    } else if (indexes.length > 0) {
      // 数字キーで即確定（Enter は送らない）。
      await sessionManager.sendKeys(session, [String(indexes[0]! + 1)]);
    }
    // TUI の再描画/タブ送りを待つ（連続注入の取りこぼし防止）。
    await sleep(200);
  }
  if (needsReviewSubmit) {
    // 2.1.340 の単一 multiSelect は同じ画面の Submit に移る。「1」は 1 番目の選択肢をトグルする。
    // 複数設問と旧版は、別画面の 1. Submit answers を確定する。
    if (inlineSubmit && !(await capturedFrameMatches(
      session, sessionManager, (frame) => parseQuestionAskFrame(frame)?.submitFocused === true,
    ))) {
      throw new Error("AskUserQuestion inline Submit did not receive focus");
    }
    await sessionManager.sendKeys(session, [inlineSubmit ? "Enter" : "1"]);
  }
  // 注入は TUI への open-loop キー操作で、キーが取りこぼされても各コマンドは exit 0 のまま
  // 静かに失敗する。ダイアログが閉じたかを pane で検証し、残存なら throw して呼び出し側
  // （hub）に pendingQuestion の復元と prompt 再配信をさせる（詰み防止, question-answer-retry）。
  await sleep(VERIFY_DELAY_MS);
  if (!(await questionDialogStillVisible(session, sessionManager))) return;
  await sleep(VERIFY_RETRY_DELAY_MS);
  if (await questionDialogStillVisible(session, sessionManager)) {
    throw new Error("AskUserQuestion dialog still visible after key injection");
  }
}

/** 設問ダイアログが描かれ終わるのを待つ猶予（回答前の確認で 1 回だけ読み直す）。 */
const PRESENCE_RETRY_DELAY_MS = 300;
/** 最新位置へ戻すキーを送ってから読み直すまでの猶予（fullscreen の再描画待ち）。 */
const JUMP_SETTLE_DELAY_MS = 600;
/**
 * 戻した後もまだ隠れていたときに追加で読み直す回数。回答 RPC の待ち（engine→hub 5 秒）に収めるため 1 回。
 * それでも隠れていれば "hidden"（呼び出し側は設問を閉じて文字で回答する）。
 */
const MAX_EXTRA_READS_AFTER_JUMP = 1;

/**
 * 回答前の確認結果（question-stale / scrolled-hiding-bottom）。
 * - true: 設問ダイアログが見えている（回答キーを打ってよい）。
 * - false: 出ていない（回答済み・取り消し済み等。打たずに `stale`）。
 * - "hidden": 上へスクロールされて画面外にあり、最新位置へ戻せない（キー割り当てを変えている・戻らない）。
 *   隠れたダイアログが設問だと画面で確かめられないので回答キーは打たない。呼び出し側は
 *   「Esc で閉じて、設問と回答を文字で送る」へ切り替える（Esc は承認ダイアログでも「許可しない」側）。
 * - null: pane を読めず判定できない（従来どおり打つ側へ倒す）。
 */
export type QuestionDialogPresence = boolean | "hidden" | null;

/**
 * 回答キーを打つ前に、TUI に AskUserQuestion の設問ダイアログが出ているかを確かめる（question-stale）。
 * 出ていないのに数字キーを打つと入力欄へ落ち、Enter を送らない単一選択では「1」が入ったまま
 * 会話が止まる（実機 2026-10-05）。描画の途中を取り違えないよう、見えなければ 1 回だけ読み直す。
 * 端末側で上へスクロールされて隠れているだけなら、「一番下へ戻る」が既定の ctrl+End のままだと
 * 設定ファイルで確かめられたときだけ戻して読み直す（`jumpAllowed`）。戻せなければ "hidden"。
 */
export async function questionDialogVisible(
  session: string, sessionManager: SessionBackend,
  options: { jumpAllowed?: () => boolean } = {},
): Promise<QuestionDialogPresence> {
  const first = await capturedFrame(session, sessionManager);
  if (first !== null && isQuestionDialogFrame(first)) return true;
  // fullscreen 表示で上へスクロールされていると、設問ダイアログはスクロール領域ごと画面外にあり
  // 読めない（実機 2026-10-21: 回答したのに「設問が画面に出ていなかった」で回答を捨てた）。
  // 最新位置へ戻してから読み直す。戻すキーは設問の選択肢を動かさない（実測 2.1.306）。
  const hidden = first !== null && screenScrolledAwayHidingBottom(first);
  let jumped = false;
  if (hidden && (options.jumpAllowed ?? (() => scrollBottomKeyIsDefault()))()) {
    try {
      await sessionManager.sendKeys(session, [JUMP_TO_LATEST_SEQUENCE], true);
      jumped = true;
    } catch {
      // 送れなければ戻せなかった扱い。
    }
  }
  if (hidden && !jumped) return "hidden";
  await sleep(jumped ? JUMP_SETTLE_DELAY_MS : PRESENCE_RETRY_DELAY_MS);
  let second = await capturedFrame(session, sessionManager);
  // 再描画が遅く、まだ隠れたままなら少しだけ待って読み直す。
  for (let extra = 0; jumped && extra < MAX_EXTRA_READS_AFTER_JUMP && second !== null && screenScrolledAwayHidingBottom(second); extra += 1) {
    await sleep(JUMP_SETTLE_DELAY_MS);
    second = await capturedFrame(session, sessionManager);
  }
  if (second === null) return first === null ? null : false;
  if (screenScrolledAwayHidingBottom(second)) return "hidden";
  return isQuestionDialogFrame(second);
}

/**
 * 設問と回答を、Claude へ送るメッセージの本文にする（scrolled-hiding-bottom の文字回答）。
 * 設問ダイアログが画面外に隠れて回答キーを打てないとき、ダイアログを Esc で閉じてからこの本文を
 * 送る（Claude には「設問に答えなかった」に続いてこの回答が届き、そのまま読み取れる。実測 2.1.306）。
 * 選択肢は表示名で、「その他」の自由記述はそのまま書く。
 */
export function formatQuestionAnswerText(
  questions: QuestionPromptQuestion[], answers: QuestionAnswer[],
): string {
  const lines = ["（設問への回答）"];
  for (const answer of answers.slice().sort((a, b) => a.questionIndex - b.questionIndex)) {
    const question = questions[answer.questionIndex];
    const picked = answer.selectedOptionIndexes
      .filter((index) => question !== undefined && index >= 0 && index < question.options.length)
      .map((index) => question!.options[index]!.label);
    const other = (answer.otherText ?? "").trim();
    if (other.length > 0) picked.push(`その他「${other}」`);
    const title = question?.question.trim() || `設問 ${answer.questionIndex + 1}`;
    lines.push(`・${title} → ${picked.length > 0 ? picked.join(" / ") : "（選択なし）"}`);
  }
  return lines.join("\n");
}

/** pane 読取失敗は「検証不能」= 残存扱いにしない（誤復元でユーザーを二重回答に誘導しない）。 */
async function questionDialogStillVisible(
  session: string, sessionManager: SessionBackend,
): Promise<boolean> {
  return capturedFrameMatches(session, sessionManager, isQuestionDialogFrame);
}

/** pane を読んで判定に掛ける。読取失敗は false（＝従来どおりの手順へ倒す）。 */
async function capturedFrameMatches(
  session: string, sessionManager: SessionBackend, matches: (text: string) => boolean,
): Promise<boolean> {
  const text = await capturedFrame(session, sessionManager);
  return text === null ? false : matches(text);
}

/** pane の現在フレーム。読取失敗は null（呼び手が「不明」の倒し方を決める）。 */
async function capturedFrame(
  session: string, sessionManager: SessionBackend,
): Promise<string | null> {
  try {
    return await sessionManager.capturePane(session, { lines: 40 });
  } catch {
    return null;
  }
}
