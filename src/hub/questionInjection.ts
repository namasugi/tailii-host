// questionInjection.ts
// tailii (TS host) — AskUserQuestion の回答を Claude TUI へ注入する。

import type { QuestionAnswer, QuestionPromptQuestion } from "../protocol.js";
import { sleep } from "../shared/sleep.js";
import type { SessionBackend } from "../backend/sessionBackend.js";
import { DIALOG_WAITING_FOR_DRAFT, JUMP_TO_LATEST_SEQUENCE,
  screenScrolledAwayHidingBottom, screenDialogInputBlocked, stripSgr } from "../backend/tmux.js";
import { scrollBottomKeyIsDefault } from "../shared/claudeKeybindings.js";
import { currentClaudeQuestionColumn } from "../shared/claudeQuestionFrame.js";
import { ENTER_TO_SELECT } from "../shared/claudeDialogFooter.js";
import { parseQuestionAskFrame } from "../shared/questionAskFrame.js";

const KEY_STEP_MS = 150;
/** Other 本文 → Enter の猶予（herdr 実測: 300ms 未満だと CR が本文に飲まれる）。 */
const OTHER_TEXT_CR_GAP_MS = 400;
/** 注入完了からダイアログ消滅検証までの猶予（TUI の再描画待ち）。 */
const VERIFY_DELAY_MS = 600;
/** 1回目の検証でダイアログ残存だったときの再検証までの猶予。 */
const VERIFY_RETRY_DELAY_MS = 1_500;
/** 旧 preview レイアウトの Notes 欄が閉じている（未フォーカス）ことを示すヒント行。 */
const NOTES_HINT = "press n to add notes";

/**
 * AskUserQuestion ダイアログのフレームか。`Enter to select` は /remote-control 等の
 * ❯ メニューにも出るため、設問 TUI 固有の要素（質問タブ・回答レビュー・notes 等）との
 * 組み合わせで判定する。2.1.340 の自由入力中は Other の案内が入力済みの文字に置き換わり、
 * フッターも `Enter to submit` に変わる。見出しと操作ヒントの組み合わせで拾う。
 */
export function isQuestionDialogFrame(text: string): boolean {
  if (screenDialogInputBlocked(text)) return false;
  if (parseQuestionAskFrame(text) !== null) return true;
  const hints = stripSgr(text).toLowerCase();
  if (!hints.includes(ENTER_TO_SELECT)) return false;
  return (
    hints.includes("tab to switch questions") ||
    text.includes("Ready to submit your answers?") ||
    text.includes("Chat about this") ||
    // Other 行は単一選択 `Type something.` / multiSelect `Type something`（末尾ドット無し）。
    /^[ \t]*(?:❯[ \t]+)?\d+\.[ \t]+(?:\[[ ✔]\][ \t]+)?Type something\.?[ \t]*$/mu.test(text) ||
    hints.includes("to add notes")
  );
}

/**
 * Claude Code 2.1.338 以前の preview 付き単一選択で使う「左に選択肢・右にプレビュー」レイアウトか。
 * 2.1.339 で廃止されたが、更新前に起動した会話でも回答できるよう画面で見分ける。
 * このレイアウトでは数字キーはカーソル移動だけで確定せず、Enter が必要（2.1.267 実測 /
 * バンドル実装: 数字キーのハンドラは setHighlight のみを呼ぶ）。Other（Type something）行も
 * 描かれないため、従来レイアウト用の注入手順をそのまま使うと必ず取りこぼす。
 *
 * 判定は AND で保守的に取る: 従来レイアウトは必ず Other 行（`Type something` / `Type something.`）を
 * 描き、Notes 行（`n to add notes`）を持たない。preview レイアウトはその逆。
 */
export function isPreviewQuestionFrame(text: string): boolean {
  if (parseQuestionAskFrame(text) !== null) return false;
  if (!isQuestionDialogFrame(text)) return false;
  return stripSgr(text).toLowerCase().includes("to add notes") && !text.includes("Type something");
}

/**
 * question_answer → Claude AskUserQuestion TUI のキー操作。
 * 各キー間の待機は、Ink の再描画中に連続入力が欠落するのを避けるために設ける。
 * - 単一選択 = 数字キーで即確定。Other は行番号 → literal 入力 → Enter。
 * - 単一選択（preview レイアウト）= 数字キーはカーソル移動のみなので、行番号 → Enter で確定する。
 *   Other 行は無く、自由記述は Notes 欄（n）が受ける（確定すると回答は "(notes only)"）。
 * - multiSelect = カーソルを ↓ で対象行へ移動し Space で切り替える。2.1.339 以降は Other 行で
 *   直接入力できる。Other 欄から ↓ で Submit / Next に移って Enter。Other が無ければ Right で進む。
 *   旧画面では Other 行を Space で入力欄に切り替え、入力後に ↑ で出て Right で進む。
 * - Other の synthetic index（= options.count）は選択肢中で最大の index になるため、
 *   otherText があるときは最大 index を Other 行とみなす。
 */
export class QuestionWaitingForDraftError extends Error {
  constructor() { super(DIALOG_WAITING_FOR_DRAFT); }
}

function assertQuestionDraftNotBlocking(frame: string | null): void {
  if (screenDialogInputBlocked(frame)) throw new QuestionWaitingForDraftError();
}

export async function injectQuestionAnswers(
  answers: QuestionAnswer[], session: string, sessionManager: SessionBackend,
  options?: { questions: QuestionPromptQuestion[]; isCurrent: () => boolean },
): Promise<void> {
  const sorted = answers.slice().sort((a, b) => a.questionIndex - b.questionIndex);
  let needsReviewSubmit = sorted.length > 1;
  const firstFrame = sorted.length === 0 ? null : await capturedFrame(session, sessionManager);
  assertQuestionDraftNotBlocking(firstFrame);
  const firstAsk = firstFrame === null ? null : parseQuestionAskFrame(firstFrame);
  let currentLayout = firstAsk !== null;
  const sendKeys = async (keys: string[], literal = false, frame?: string | null): Promise<void> => {
    const live = frame !== undefined ? frame : options === undefined ? null : await capturedFrame(session, sessionManager);
    assertQuestionDraftNotBlocking(live);
    if (options?.isCurrent() === false || (options !== undefined && currentLayout &&
        (live === null || parseQuestionAskFrame(live) === null))) {
      throw new Error("AskUserQuestion changed during key injection");
    }
    if (options === undefined && !literal) await sessionManager.sendKeys(session, keys);
    else await sessionManager.sendKeys(session, keys, literal, options?.isCurrent);
  };
  if (options !== undefined && firstFrame !== null && !isQuestionDialogFrame(firstFrame)) {
    throw new Error("AskUserQuestion is no longer visible");
  }
  const initialPanel = firstAsk?.panel ?? null;
  const alreadyOnReview = initialPanel !== null && modernQuestionReviewVisible(initialPanel);
  if (alreadyOnReview && (options === undefined || !modernQuestionReviewMatches(initialPanel, sorted, options.questions))) {
    throw new Error(options === undefined ? "AskUserQuestion is already being edited" :
      "AskUserQuestion review does not match the requested answers");
  }
  for (const [position, answer] of (alreadyOnReview ? [] : sorted).entries()) {
    // 設問ごとにレイアウトと対象の設問を確かめる。
    const frame = position === 0 ? firstFrame : await capturedFrame(session, sessionManager);
    assertQuestionDraftNotBlocking(frame);
    const ask = frame === null ? null : parseQuestionAskFrame(frame);
    const currentAction = ask?.action;
    if (options !== undefined && currentLayout && currentAction === undefined) {
      throw new Error("AskUserQuestion changed during key injection");
    }
    currentLayout = currentAction !== undefined;
    const panel = ask?.panel ?? null;
    const cropped = ask?.cropped === true && options !== undefined;
    const question = options?.questions[answer.questionIndex];
    // 設問文が見えないときは選択肢のラベルの並びで設問を決める。ラベルの照合は行の切れ目の空白の有無を
    // 見分けられないので、空白を除くと同じ並びになる別の複数選択があれば、曖昧として決めない。
    const allowRosterOnly = cropped && answer.multiSelect && question !== undefined
      && options.questions.every((candidate, index) => index === answer.questionIndex || !candidate.multiSelect
        || candidate.options.length !== question.options.length
        || candidate.options.some((option, optionIndex) => withoutSpaces(option.label)
          !== withoutSpaces(question.options[optionIndex]!.label)));
    const previewLayout = !currentLayout && !answer.multiSelect && frame !== null && isPreviewQuestionFrame(frame);
    if (currentAction !== undefined && frame !== null && (answer.multiSelect
      ? (currentAction !== "toggle" && !(cropped && ask?.editingOther)) || (options === undefined &&
        (!/^\s*❯ 1\. \[ \] /mu.test(frame) || checkedOptionIndexes(frame).length > 0))
      : currentAction !== "select" || modernQuestionReviewVisible(frame))) {
      throw new Error("AskUserQuestion is already being edited");
    }
    if (currentLayout && options !== undefined) {
      if (question === undefined || panel === null ||
          !(panelMatchesQuestion(panel, question.question, cropped) || (allowRosterOnly && croppedQuestionTextMissing(panel)))) {
        throw new Error("AskUserQuestion is not on the expected question");
      }
    }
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
      await sendKeys(["n"], false);
      await sleep(KEY_STEP_MS);
      // n が Notes 欄を開けていなければ、本文の数字がカーソル移動として食われ Enter で
      // 別の選択肢を誤確定してしまう。開いたと確認できるまで本文は打たない（pane を読めない
      // ときも打たない = fail closed。届かない方が誤った回答を送るよりましなので、
      // 末尾の検証と違ってここは読取失敗を「不明」ではなく失敗として扱う）。
      const notesFrame = await capturedFrame(session, sessionManager);
      if (notesFrame === null || notesFrame.toLowerCase().includes(NOTES_HINT)) {
        throw new Error("AskUserQuestion notes field did not open");
      }
      await sendKeys([other], true);
      await sleep(OTHER_TEXT_CR_GAP_MS);
      await sendKeys(["Enter"]);
    } else if (previewLayout) {
      const target = indexes[0];
      if (target === undefined) throw new Error("AskUserQuestion answer has no selected option");
      if (target < 9) {
        // 数字キーはカーソル移動のみ（1-9 のみ受理）。
        await sendKeys([String(target + 1)]);
      } else {
        // 10 番目以降は ↓ で寄せる（カーソルは先頭 index 0 から開始）。
        for (let n = 0; n < target; n += 1) {
          await sendKeys(["Down"]);
          await sleep(KEY_STEP_MS);
        }
      }
      await sleep(KEY_STEP_MS);
      await sendKeys(["Enter"]);
    } else if (answer.multiSelect) {
      // multiSelect は数字キーではトグルできない（実 TUI）。カーソルを ↓ で移動し Space でトグルする。
      // 2.1.340 は下書き待ちの前に選んだチェックを保持できる。差分だけを切り替える。
      let cursor = 0;
      const desiredIndexes = indexes;
      let editedFrame: string | null = null;
      if (cropped && frame !== null && question !== undefined) {
        cursor = await reconcileCroppedCheckboxes(frame, question, desiredIndexes, otherIndex, allowRosterOnly, sendKeys,
          () => capturedFrame(session, sessionManager));
        indexes = [];
      } else if (panel !== null && options !== undefined) {
        const rows = Array.from(panel.matchAll(/^\s*(❯)?\s*(\d+)\. \[([ ✔])\] (.*)$/gmu));
        const active = rows.find((row) => row[1] === "❯");
        const last = rows.at(-1);
        const hasEmptyOther = last?.[3] === " " && last[4]?.startsWith("Type something else");
        if (active === undefined || rows.length !== (options.questions[answer.questionIndex]?.options.length ?? 0) + 1 ||
            rows.some((row, index) => Number(row[2]) !== index + 1) || !hasEmptyOther ||
            indexes.some((index) => index >= rows.length - 1) || (otherIndex !== null && otherIndex !== rows.length - 1)) {
          throw new Error("AskUserQuestion checkboxes could not be verified");
        }
        cursor = Number(active[2]) - 1;
        indexes = rows.flatMap((row, index) => (row[3] === "✔") !== indexes.includes(index) ? [index] : []);
      }
      const moveTo = async (target: number): Promise<void> => {
        const key = target < cursor ? "Up" : "Down";
        for (let step = 0; step < Math.abs(target - cursor); step += 1) {
          await sendKeys([key]);
          await sleep(KEY_STEP_MS);
        }
        cursor = target;
      };
      for (const idx of indexes) {
        await moveTo(idx);
        await sendKeys(["Space"]);
        await sleep(KEY_STEP_MS);
      }
      if (otherIndex !== null) {
        await moveTo(otherIndex);
        if (currentLayout) {
          const focused = await capturedFrame(session, sessionManager);
          const otherRow = `❯ ${otherIndex + 1}. [ ] Type something else`;
          assertQuestionDraftNotBlocking(focused);
          if (focused === null || parseQuestionAskFrame(focused)?.action !== "confirm"
              || !focused.split("\n").some((line) => line.trim() === otherRow)) {
            throw new Error("AskUserQuestion Other row is not focused");
          }
        } else {
          await sendKeys(["Space"]);
          await sleep(KEY_STEP_MS);
        }
        // 2.1.339 以降で Space を先に送ると本文に空白が入る。Other 行で直接打つ（2.1.340 実測）。
        await sendKeys([other], true);
        if (currentLayout) {
          await sleep(OTHER_TEXT_CR_GAP_MS);
          editedFrame = await capturedFrame(session, sessionManager);
          assertQuestionDraftNotBlocking(editedFrame);
          if (editedFrame === null || parseQuestionAskFrame(editedFrame)?.action !== "confirm"
              || !editedFrame.split("\n").some((line) => line.trim().startsWith(`❯ ${otherIndex + 1}. [✔] `))) {
            throw new Error("AskUserQuestion Other field did not receive text");
          }
        } else {
          await sleep(KEY_STEP_MS);
          // 旧画面ではテキスト欄から ↑ で通常行へ戻してから Right を送る。
          await sendKeys(["Up"]);
          await sleep(KEY_STEP_MS);
        }
      }
      if (currentLayout && !cropped) {
        const selectedFrame = editedFrame ?? await capturedFrame(session, sessionManager);
        assertQuestionDraftNotBlocking(selectedFrame);
        const expected = otherIndex === null ? desiredIndexes : [...desiredIndexes, otherIndex];
        if (selectedFrame === null || parseQuestionAskFrame(selectedFrame) === null
            || checkedOptionIndexes(selectedFrame).join(",") !== expected.join(",")) {
          throw new Error("AskUserQuestion multi-select choices did not match");
        }
      }
      await sendKeys([currentLayout && otherIndex !== null ? "Down" : "Right"]);
      if (currentLayout && (otherIndex !== null || sorted.length === 1)) {
        // Other では ↓ で、単一設問で Other を使わなければ Right で最下段の確定行に移る。
        await sleep(KEY_STEP_MS);
        const confirmation = await capturedFrame(session, sessionManager);
        assertQuestionDraftNotBlocking(confirmation);
        const action = sorted.length > 1 ? /^\s*❯\s+Next\s*$/mu : /^\s*❯\s+Submit\s*$/mu;
        if (confirmation === null || parseQuestionAskFrame(confirmation)?.action !== "confirm"
            || !action.test(confirmation)) {
          throw new Error("AskUserQuestion multi-select submit row is not focused");
        }
        await sendKeys(["Enter"], false, confirmation);
      } else if (!currentLayout) {
        needsReviewSubmit = true;
      }
    } else if (otherIndex !== null) {
      await sendKeys([String(otherIndex + 1)]);
      await sleep(KEY_STEP_MS);
      if (currentLayout) {
        // 数字が選択のままなら本文の先頭が別の行番号として解釈される。Other が入力中の
        // フッターに変わり、対象行にカーソルがあることを確認してから本文を打つ。
        const focused = await capturedFrame(session, sessionManager);
        assertQuestionDraftNotBlocking(focused);
        const otherRow = `❯ ${otherIndex + 1}. Type something else`;
        if (focused === null || parseQuestionAskFrame(focused)?.action !== "submit"
            || !focused.split("\n").some((line) => line.trim() === otherRow)) {
          throw new Error("AskUserQuestion Other field did not open");
        }
      }
      // 本文は生キーで注入する。sendTextSubmit は「選択ダイアログ残存 → Esc で閉じる」防御を
      // 持ち、AskUserQuestion ダイアログ自体（Enter to select フッター）を誤認して Esc で
      // 設問を却下してしまう（実機FB 2026-08-05: その他回答が Request interrupted になり、
      // 本文が通常メッセージとして送信される）。CR は本文から 300ms 以上空ければ飲まれない
      // （herdr 実測 2026-07-22）ので、本文 → 猶予 → Enter の open-loop で確定し、
      // 取りこぼしは末尾のダイアログ残存検証（throw → pending 復元）に任せる。
      await sendKeys([other], true);
      await sleep(OTHER_TEXT_CR_GAP_MS);
      await sendKeys(["Enter"]);
    } else if (indexes.length > 0) {
      // 数字キーで即確定（Enter は送らない）。
      await sendKeys([String(indexes[0]! + 1)], false);
    }
    // TUI の再描画/タブ送りを待つ（連続注入の取りこぼし防止）。
    await sleep(200);
  }
  if (needsReviewSubmit || alreadyOnReview) {
    if (currentLayout) {
      const review = await capturedFrame(session, sessionManager);
      assertQuestionDraftNotBlocking(review);
      const ask = review === null ? null : parseQuestionAskFrame(review);
      if (ask?.action !== "select" || review === null
          || !/^\s*❯\s+1\. Submit answers\s*$/mu.test(ask.panel) ||
          (alreadyOnReview && (options === undefined || !modernQuestionReviewMatches(ask.panel, sorted, options.questions)))) {
        throw new Error("AskUserQuestion review is not focused");
      }
      await sendKeys(["1"], false, review);
    } else {
      await sendKeys(["1"]);
    }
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

/** 2.1.345 は狭い pane でチェックを隠す。各行の表示を確かめてから差分を切り替える。 */
async function reconcileCroppedCheckboxes(
  initialFrame: string, question: QuestionPromptQuestion, desired: number[], otherIndex: number | null,
  allowRosterOnly: boolean,
  sendKeys: (keys: string[], literal: boolean, frame: string) => Promise<void>,
  capture: () => Promise<string | null>,
): Promise<number> {
  const optionCount = question.options.length;
  const otherLabel = "Type something else";
  const checkedIndexes = new Set<number>();
  let live = initialFrame;
  const readFocused = (expected?: number) => {
    assertQuestionDraftNotBlocking(live);
    const ask = parseQuestionAskFrame(live);
    const rows = ask?.panel.split("\n") ?? [];
    const checkbox = /^❯\s+(\d+)\. \[([ ✔])\] (.+)$/u;
    const rowIndex = rows.findIndex((row) => checkbox.test(row));
    const match = rows[rowIndex]?.match(checkbox);
    const index = Number(match?.[1]) - 1;
    const option = question.options[index];
    const label = index === optionCount ? otherLabel : option === undefined ? undefined : normalizeLabel(option.label);
    const action = index === optionCount ? "confirm" : "toggle";
    if (ask?.action !== action || !match ||
        !(panelMatchesQuestion(ask.panel, question.question, ask.cropped)
          || (allowRosterOnly && ask.cropped && croppedQuestionTextMissing(ask.panel))) ||
        (expected !== undefined && index !== expected) ||
        label === undefined || !matchesWrappedLabel(label, match[3]!, rows.slice(rowIndex + 1)) ||
        (index === optionCount && match[2] !== " ")) {
      throw new Error("AskUserQuestion cropped checkbox could not be verified");
    }
    const checked = match[2] === "✔";
    if (checked) checkedIndexes.add(index);
    else checkedIndexes.delete(index);
    return { index, checked };
  };
  let focused = readFocused();
  const key = async (value: string, expected: number): Promise<void> => {
    await sendKeys([value], false, live);
    await sleep(KEY_STEP_MS);
    live = (await capture()) ?? "";
    focused = readFocused(expected);
  };
  const move = async (target: number): Promise<void> => {
    while (focused.index !== target) {
      const direction = target < focused.index ? -1 : 1;
      await key(direction < 0 ? "Up" : "Down", focused.index + direction);
    }
  };
  if (desired.some((index) => index >= optionCount) || (otherIndex !== null && otherIndex !== optionCount)) {
    throw new Error("AskUserQuestion answer does not match the available options");
  }
  await move(optionCount);
  // 質問文が画面外にある場合も、先頭から Other までの全ラベルを照合してからチェックを変更する。
  await move(0);
  for (let index = 0; index < optionCount; index += 1) {
    const checked = desired.includes(index);
    if (checkedIndexes.has(index) === checked) continue;
    await move(index);
    if (focused.checked === checked) continue;
    await key("Space", index);
    if (focused.checked !== checked) throw new Error("AskUserQuestion cropped checkbox did not change");
  }
  return focused.index;
}

function matchesWrappedLabel(expected: string, firstLine: string, following: string[]): boolean {
  const wanted = normalizeLabel(expected);
  let position = matchWrappedRows(wanted, 0, [normalizeLabel(firstLine)]);
  for (const line of following) {
    if (position < 0 || position === wanted.length || line === "") break;
    const row = normalizeLabel(line);
    if (row !== "") position = matchWrappedRows(wanted, position, [row], true);
  }
  return position === wanted.length;
}

/**
 * 折り返して描かれた行の並びを、手元の文の `start` から順に当て、当たった所の終わりを返す（外れたら -1）。
 * 行の中の空白は位置まで一致を求める。行の切れ目に限って、手元の文の空白 1 つを読み飛ばしてよい:
 * TUI は空白のある文を空白の所で折り返してその空白を落とし、空白の無い文（日本語など）は語の途中で折り返す。
 * 行を空白でつなぐと日本語の長い設問は必ず食い違い（実機 2.1.353: 回答を 1 つも打てなかった, 2026-12-20）、
 * 空白をすべて除くと「A B」と「AB」の別の文を取り違える。`rows` は両端を落として空白の並びを 1 つにそろえた行。
 * `continued` は、1 行目も前の行からの続き（行の切れ目の後）として当てるとき。
 */
function matchWrappedRows(wanted: string, start: number, rows: string[], continued = false): number {
  let position = start;
  for (const [index, row] of rows.entries()) {
    if (position < 0) return -1;
    const atBreak = (continued || index > 0) && position > 0 && wanted[position] === " ";
    const from = atBreak ? position + 1 : position;
    position = row !== "" && wanted.startsWith(row, from) ? from + row.length : -1;
  }
  return position;
}

/** 照合の前に、両端を落とし空白の並びを 1 つにそろえる。 */
function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ");
}

/**
 * 空白をすべて除いた形。行の切れ目の空白の有無は画面から見分けられないので、この形で同じになる 2 つの文は
 * 画面だけでは取り違えうる（設問文が見えないときに、選択肢のラベルだけで設問を決めてよいかの判定に使う）。
 */
function withoutSpaces(text: string): string {
  return text.replace(/\s+/gu, "");
}

/** 複数選択にチェックが付いている行番号をゼロ基準に戻す。 */
function checkedOptionIndexes(frame: string): number[] {
  return [...frame.matchAll(/^[ \t]*(?:❯ )?(\d+)\. \[✔\]/gmu)].map((row) => Number(row[1]) - 1);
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
export type QuestionDialogPresence = boolean | "hidden" | "waiting-for-draft" | null;

function modernQuestionReviewVisible(panel: string): boolean {
  return /^\s*(?:❯\s*)?1\. Submit answers\s*$/mu.test(panel);
}

function modernQuestionReviewMatches(
  panel: string, answers: QuestionAnswer[], questions: QuestionPromptQuestion[],
): boolean {
  if (answers.length === 0 || answers.length !== questions.length || new Set(answers.map((a) => a.questionIndex)).size !== questions.length) return false;
  const lines = panel.split("\n").map((line) => line.trim().replace(/\s+/gu, " "));
  return answers.every((answer) => {
    const question = questions[answer.questionIndex];
    const option = question?.options[answer.selectedOptionIndexes[0] ?? -1];
    return question !== undefined && option !== undefined && !answer.multiSelect && !answer.otherText &&
      answer.selectedOptionIndexes.length === 1 &&
      lines.includes(`${question.header}: ${option.label}`.replace(/\s+/gu, " "));
  });
}

function panelMatchesQuestion(panel: string, expected: string, cropped = false): boolean {
  const wanted = normalizeLabel(expected);
  if (wanted === "") return false;
  const lines = panel.split("\n");
  // 設問文は面の先頭の何行か。行を順に当て、行の切れ目でちょうど設問文になれば一致。
  let position = 0;
  for (const line of lines) {
    const row = normalizeLabel(line.trim().replace(/^│\s*/u, ""));
    if (row === "") continue;
    position = matchWrappedRows(wanted, position, [row], true);
    if (position === wanted.length) return true;
    if (position < 0) break;
  }
  if (!cropped) return false;
  // 狭い pane は設問文の一部の行だけを引用枠で見せる。見えている行が設問文の頭か尻なら一致。
  const visible = lines.filter((line) => line.startsWith("│ "))
    .map((line) => normalizeLabel(line.slice(2))).filter((row) => row !== "");
  const head = visible[0];
  if (head === undefined) return false;
  if (matchWrappedRows(wanted, 0, visible) >= 0) return true;
  for (let start = wanted.indexOf(head, 1); start > 0; start = wanted.indexOf(head, start + 1)) {
    if (matchWrappedRows(wanted, start, visible) === wanted.length) return true;
  }
  return false;
}

function croppedQuestionTextMissing(panel: string): boolean {
  const first = panel.split("\n").find((line) => line !== "" && !/^[↑↓] \d+ more$/u.test(line));
  return first !== undefined && /^(?:(?:❯|↑|↓)\s+)?\d+\. \[[ ✔]\] /u.test(first);
}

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
  if (screenDialogInputBlocked(first)) return "waiting-for-draft";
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
  if (screenDialogInputBlocked(second)) return "waiting-for-draft";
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
  const frame = await capturedFrame(session, sessionManager);
  assertQuestionDraftNotBlocking(frame);
  return frame !== null && isQuestionDialogFrame(frame);
}

/** pane の現在フレーム。読取失敗は null（呼び手が「不明」の倒し方を決める）。 */
async function capturedFrame(
  session: string, sessionManager: SessionBackend,
): Promise<string | null> {
  try {
    // The waiting footer may be above a tall draft or outside the split question column.
    const full = typeof sessionManager.captureVisibleAnsi === "function"
      ? stripSgr(await sessionManager.captureVisibleAnsi(session))
      : await sessionManager.capturePane(session, { lines: 40 });
    return screenDialogInputBlocked(full) ? full : currentClaudeQuestionColumn(full);
  } catch {
    return null;
  }
}
