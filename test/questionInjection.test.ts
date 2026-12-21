// questionInjection.test.ts
// AskUserQuestion 回答注入の検証（ダイアログ残存の検知と自己修復トリガ）。

import { expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";

// 注入の手順はキーの間・再描画の待ち（150〜1500ms）を挟む。このファイルは pane を返すスタブだけで順序と
// 分岐を確かめるので、待ちは実時間で待たない（待たせると 18 件で 16 秒かかる。2026-11-13 実測）。
vi.mock("../src/shared/sleep.js", () => ({
  sleep: async () => {},
  abortableSleep: async () => true,
}));

import {
  formatQuestionAnswerText, injectQuestionAnswers, isPreviewQuestionFrame, isQuestionDialogFrame, questionDialogVisible,
} from "../src/hub/questionInjection.js";
import type { SessionBackend } from "../src/backend/sessionBackend.js";
import type { QuestionAnswer } from "../src/protocol.js";

/** sendKeys を記録し、capturePane が frames を順に返すスタブ（最後の frame を以降も返す）。 */
function stubBackend(frames: string[]): { keys: string[][]; backend: SessionBackend } {
  const keys: string[][] = [];
  const remaining = frames.slice();
  const backend = {
    sendKeys: async (_session: string, sent: string[]) => { keys.push(sent); },
    sendTextSubmit: async () => {},
    capturePane: async () => (remaining.length > 1 ? remaining.shift()! : remaining[0] ?? ""),
  } as unknown as SessionBackend;
  return { keys, backend };
}

const SINGLE_ANSWER: QuestionAnswer[] = [
  { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
];

/** 従来レイアウト（preview 無し）。Other 行を必ず描き、Notes 行は無い。 */
const QUESTION_DIALOG = [
  "←  ☐ 表示位置  ☐ 更新  ✔ Submit  →",
  "",
  "会話一覧のどこに出しますか？",
  "",
  "❯ 1. ヘッダーに常設ピル",
  "  2. 一覧最上部のカード",
  "  3. Type something.",
  "",
  "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
].join("\n");

/**
 * preview レイアウト（単一選択 + option.preview あり。claude 2.1.267 実測フレーム）。
 * 選択肢だけを左に描き、Other 行が無く、Notes 行を持つ。
 */
const PREVIEW_DIALOG = [
  " ☐ 報酬の形",
  "",
  "│ メダル報酬の増やし方はどの形にしますか?",
  "",
  "❯ 1. 深いほど厚くする(推奨)       ┌──────────────┐",
  "  2. 一律に増やす                 │ 到達  現行 → 新 │",
  "  3. 制覇ボーナス重視             └──────────────┘",
  "",
  "                                  Notes: press n to add notes",
  "",
  "  Chat about this",
  "",
  "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel",
].join("\n");

test("isQuestionDialogFrame: 設問 TUI だけを検知し、承認ダイアログ/❯メニューは対象外", () => {
  expect(isQuestionDialogFrame(QUESTION_DIALOG)).toBe(true);
  // 単一設問（タブ無し）は Type something. / Chat about this で拾う。
  expect(isQuestionDialogFrame(
    "好きな色は?\n❯ 1. 赤\n  4. Type something.\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel",
  )).toBe(true);
  // 承認ダイアログ（Enter to select を含まない）。
  expect(isQuestionDialogFrame(
    "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel · Tab to amend · ctrl+e to explain",
  )).toBe(false);
  // /remote-control 等の ❯ メニュー（設問固有マーカーが無い）。
  expect(isQuestionDialogFrame(
    "Remote Control\n❯ Continue\nEnter to select · Esc to continue",
  )).toBe(false);
  expect(isQuestionDialogFrame("")).toBe(false);
});

/** preview レイアウトで Notes 欄を開いた状態（`press n to add notes` が入力欄に置き換わる）。 */
const PREVIEW_DIALOG_NOTES_OPEN = PREVIEW_DIALOG
  .replace("Notes: press n to add notes", "Notes: Add notes on this design…");

test("isPreviewQuestionFrame: preview レイアウトだけを検知する", () => {
  expect(isPreviewQuestionFrame(PREVIEW_DIALOG)).toBe(true);
  // 従来レイアウトは Other 行（Type something.）を持つので対象外。
  expect(isPreviewQuestionFrame(QUESTION_DIALOG)).toBe(false);
  // 設問ダイアログですらないフレーム。
  expect(isPreviewQuestionFrame("")).toBe(false);
});

test("preview レイアウトは数字キーで確定しないので、行番号 → Enter を注入する", async () => {
  // 実測（2.1.267）: preview 付き単一選択の数字キーはカーソル移動のみ。
  const { keys, backend } = stubBackend([PREVIEW_DIALOG, ""]);
  await expect(
    injectQuestionAnswers(SINGLE_ANSWER, "work", backend),
  ).resolves.toBeUndefined();
  expect(keys).toEqual([["1"], ["Enter"]]);
});

test("preview レイアウトの 10 番目以降は ↓ でカーソルを寄せてから Enter で確定する", async () => {
  const { keys, backend } = stubBackend([PREVIEW_DIALOG, ""]);
  await expect(
    injectQuestionAnswers(
      [{ questionIndex: 0, selectedOptionIndexes: [9], multiSelect: false }], "work", backend,
    ),
  ).resolves.toBeUndefined();
  expect(keys).toEqual([...Array(9).fill(["Down"]), ["Enter"]]);
});

test("preview レイアウトの otherText は Notes 欄（n）へ書いて確定する", async () => {
  // Other 行が無い代わりに、TUI は Notes 欄で自由記述を受ける（回答は "(notes only)"）。
  const { keys, backend } = stubBackend([PREVIEW_DIALOG, PREVIEW_DIALOG_NOTES_OPEN, ""]);
  await expect(
    injectQuestionAnswers(
      [{ questionIndex: 0, selectedOptionIndexes: [3], otherText: "自分で書く", multiSelect: false }],
      "work", backend,
    ),
  ).resolves.toBeUndefined();
  expect(keys).toEqual([["n"], ["自分で書く"], ["Enter"]]);
});

test("pane を読めないときも本文を打たない（fail closed）", async () => {
  // 読取失敗を「開いたかも」と扱うと、本文中の数字がカーソル移動として食われて誤確定する。
  const keys: string[][] = [];
  const backend = {
    sendKeys: async (_session: string, sent: string[]) => { keys.push(sent); },
    sendTextSubmit: async () => {},
    capturePane: (() => {
      let call = 0;
      return async () => {
        call += 1;
        // 1 回目（レイアウト判定）は preview フレーム、2 回目（Notes 確認）は読取失敗。
        if (call === 1) return PREVIEW_DIALOG;
        throw new Error("pane not found");
      };
    })(),
  } as unknown as SessionBackend;
  await expect(
    injectQuestionAnswers(
      [{ questionIndex: 0, selectedOptionIndexes: [3], otherText: "2 倍にする", multiSelect: false }],
      "work", backend,
    ),
  ).rejects.toThrow("notes field did not open");
  expect(keys).toEqual([["n"]]);
});

test("Notes 欄が開かなければ本文を打たずに失敗させる（誤確定を防ぐ）", async () => {
  // 本文中の数字がカーソル移動として食われ、Enter で別の選択肢を確定してしまうため。
  const { keys, backend } = stubBackend([PREVIEW_DIALOG]);
  await expect(
    injectQuestionAnswers(
      [{ questionIndex: 0, selectedOptionIndexes: [3], otherText: "2 倍にする", multiSelect: false }],
      "work", backend,
    ),
  ).rejects.toThrow("notes field did not open");
  expect(keys).toEqual([["n"]]);
});

test("注入後にダイアログが消えていれば正常完了する", async () => {
  const { keys, backend } = stubBackend([""]);
  await expect(
    injectQuestionAnswers(SINGLE_ANSWER, "work", backend),
  ).resolves.toBeUndefined();
  expect(keys).toEqual([["1"]]);
});

test("単一選択の Other は生キーで本文→Enter を注入する（sendTextSubmit を経由しない）", async () => {
  // sendTextSubmit は選択ダイアログ残存 → Esc の防御を持ち、設問ダイアログ自体を
  // 誤認して却下（Request interrupted）するため、Other 経路では使わない。
  const { keys, backend } = stubBackend([""]);
  let textSubmitCalls = 0;
  (backend as { sendTextSubmit: () => Promise<void> }).sendTextSubmit = async () => {
    textSubmitCalls += 1;
  };
  await expect(
    injectQuestionAnswers(
      [{ questionIndex: 0, selectedOptionIndexes: [2], otherText: "rsync で移行する", multiSelect: false }],
      "work", backend,
    ),
  ).resolves.toBeUndefined();
  expect(keys).toEqual([["3"], ["rsync で移行する"], ["Enter"]]);
  expect(textSubmitCalls).toBe(0);
});

// Claude Code 2.1.340、tmux 48 桁。自由入力中はフッターが折り返す。
const CURRENT_SINGLE = [
  "────────────────────────────────────────────────",
  "  Ask · Colors",
  "",
  "  Pick a color",
  "  ❯ 1. Red",
  "       Warm",
  "    2. Blue",
  "       Cool",
  "    3. Type something else",
  "",
  "  Enter to select · Esc to cancel",
].join("\n");
const CURRENT_SINGLE_FOCUSED = CURRENT_SINGLE
  .replace("❯ 1.", "  1.").replace("  3. Type", "❯ 3. Type")
  .replace("Enter to select · Esc to cancel", "Enter to submit · ctrl+g to edit in VS Code\n  · Esc to cancel");
const CURRENT_SINGLE_TYPED = CURRENT_SINGLE_FOCUSED.replace("Type something else", "2 Purple please");

test("2.1.340 の単一選択は Other にフォーカスを合わせてから数字で始まる本文を送る", async () => {
  const { keys, backend } = stubBackend([CURRENT_SINGLE, CURRENT_SINGLE_FOCUSED, ""]);
  const answer = { questionIndex: 0, selectedOptionIndexes: [2], otherText: "2 Purple please", multiSelect: false };
  await expect(injectQuestionAnswers([answer], "work", backend)).resolves.toBeUndefined();
  expect(keys).toEqual([["3"], ["2 Purple please"], ["Enter"]]);

  const missed = stubBackend([CURRENT_SINGLE]);
  await expect(injectQuestionAnswers([answer], "work", missed.backend)).rejects.toThrow("Other field did not open");
  expect(missed.keys).toEqual([["3"]]);

  const unsubmitted = stubBackend([CURRENT_SINGLE, CURRENT_SINGLE_FOCUSED, CURRENT_SINGLE_TYPED]);
  await expect(injectQuestionAnswers([answer], "work", unsubmitted.backend)).rejects.toThrow("still visible");

  const interrupted = stubBackend([CURRENT_SINGLE_TYPED]);
  await expect(injectQuestionAnswers([answer], "work", interrupted.backend)).rejects.toThrow("already being edited");
  expect(interrupted.keys).toEqual([]);
});

// Claude Code 2.1.340、tmux 48 桁。単独の複数選択は設問の末尾に Submit がある。
const CURRENT_MULTI = [
  "────────────────────────────────────────────────",
  "  Ask · Colors",
  "",
  "  Pick colors",
  "  ❯ 1. [ ] Red",
  "           Warm",
  "    2. [ ] Blue",
  "           Cool",
  "    3. [ ] Type something else",
  "       Submit",
  "",
  "  Space to toggle · Esc to cancel",
].join("\n");
const CURRENT_MULTI_OTHER = CURRENT_MULTI.replace("❯ 1. [ ]", "  1. [✔]").replace("  3. [ ]", "❯ 3. [ ]")
  .replace("Space to toggle · Esc to cancel", "Enter to confirm · ctrl+g to edit in VS Code\n  · Esc to cancel");
const CURRENT_MULTI_TYPED = CURRENT_MULTI_OTHER.replace("[ ] Type something else", "[✔] 2 Purple please");
const CURRENT_MULTI_SUBMIT = CURRENT_MULTI_TYPED.replace("❯ 3.", "  3.").replace("     Submit", "❯    Submit")
  .replace("Enter to confirm · ctrl+g to edit in VS Code\n  · Esc to cancel", "Enter to confirm · Esc to cancel");

test("2.1.340 の複数選択は通常行を残し、Other に本文を直接入力して Submit を確定する", async () => {
  const { keys, backend } = stubBackend([
    CURRENT_MULTI, CURRENT_MULTI_OTHER, CURRENT_MULTI_TYPED, CURRENT_MULTI_SUBMIT, "",
  ]);
  const answer = { questionIndex: 0, selectedOptionIndexes: [0, 2], otherText: "2 Purple please", multiSelect: true };
  await expect(injectQuestionAnswers([answer], "work", backend)).resolves.toBeUndefined();
  expect(keys).toEqual([["Space"], ["Down"], ["Down"], ["2 Purple please"], ["Down"], ["Enter"]]);
});

test("2.1.340 の複数選択で Other が無ければ Right で Submit に移る", async () => {
  const selected = CURRENT_MULTI.replace("❯ 1. [ ]", "❯ 1. [✔]");
  const submit = CURRENT_MULTI_SUBMIT.replace("[✔] 2 Purple please", "[ ] Type something else");
  const { keys, backend } = stubBackend([CURRENT_MULTI, selected, submit, ""]);
  const answer = { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true };
  await expect(injectQuestionAnswers([answer], "work", backend)).resolves.toBeUndefined();
  expect(keys).toEqual([["Space"], ["Right"], ["Enter"]]);

  const missed = stubBackend([CURRENT_MULTI, selected, selected]);
  await expect(injectQuestionAnswers([answer], "work", missed.backend)).rejects.toThrow("submit row is not focused");
  expect(missed.keys).toEqual([["Space"], ["Right"]]);

  const wrongSelection = stubBackend([CURRENT_MULTI, CURRENT_MULTI]);
  await expect(injectQuestionAnswers([answer], "work", wrongSelection.backend)).rejects.toThrow("choices did not match");
  expect(wrongSelection.keys).toEqual([["Space"]]);

  const interrupted = stubBackend([selected]);
  await expect(injectQuestionAnswers([answer], "work", interrupted.backend)).rejects.toThrow("already being edited");
  expect(interrupted.keys).toEqual([]);
});

test("2.1.340 の複数設問では Next の後に回答レビューから送る", async () => {
  const multiple = (frame: string): string => frame
    .replace("Ask · Colors", "Ask  Colors   Shapes   Submit").replace("    Submit\n", "    Next\n");
  const review = [
    "──────────────────────────────────────────────────────────────────────────────────────",
    "  Ask  Colors ✔   Shapes ✔   Submit",
    "",
    "  Colors:  Red, 2 Purple please",
    "  Shapes:  Square",
    "",
    "  ❯ 1. Submit answers",
    "    2. Cancel",
    "",
    "  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel",
  ].join("\n");
  const { keys, backend } = stubBackend([
    ...[CURRENT_MULTI, CURRENT_MULTI_OTHER, CURRENT_MULTI_TYPED, CURRENT_MULTI_SUBMIT, CURRENT_SINGLE].map(multiple),
    review,
    "",
  ]);
  await expect(injectQuestionAnswers([
    { questionIndex: 0, selectedOptionIndexes: [0, 2], otherText: "2 Purple please", multiSelect: true },
    { questionIndex: 1, selectedOptionIndexes: [0], multiSelect: false },
  ], "work", backend)).resolves.toBeUndefined();
  expect(keys).toEqual([["Space"], ["Down"], ["Down"], ["2 Purple please"], ["Down"], ["Enter"], ["1"], ["1"]]);
});

test("2.1.340 の全画面表示では差分パネルを外して複数選択の見出し・操作行を読む", async () => {
  // 実測 tmux 240 桁では 150 桁目に右パネルの縦線がある。
  const withDiff = (frame: string): string => frame
    .replace("Ask · Colors", "Ask · 色")
    .replaceAll("2 Purple please", "2 Purple │ please")
    .split("\n")
    .map((line, index) => line.startsWith("─")
      ? "─".repeat(150) + "│colors.txt"
      : line.padEnd(line.includes("色") ? 149 : 150) + "│" + (index % 3 === 0 ? " diff │ text" : ""))
    .join("\n");
  const frames = [CURRENT_MULTI, CURRENT_MULTI_OTHER, CURRENT_MULTI_TYPED, CURRENT_MULTI_SUBMIT].map(withDiff);
  expect(isQuestionDialogFrame(frames[0]!)).toBe(true);
  const { keys, backend } = stubBackend([...frames, ""]);
  await expect(injectQuestionAnswers([
    { questionIndex: 0, selectedOptionIndexes: [0, 2], otherText: "2 Purple │ please", multiSelect: true },
  ], "work", backend)).resolves.toBeUndefined();
  expect(keys).toEqual([["Space"], ["Down"], ["Down"], ["2 Purple │ please"], ["Down"], ["Enter"]]);
});

test("2.1.340 の Other 入力中と複数選択は設問として検知し、操作ヒントだけでは判定しない", () => {
  for (const frame of [CURRENT_SINGLE_TYPED, CURRENT_MULTI, CURRENT_MULTI_TYPED, CURRENT_MULTI_SUBMIT]) {
    expect(isQuestionDialogFrame(frame)).toBe(true);
    expect(isPreviewQuestionFrame(frame)).toBe(false);
  }
  expect(isQuestionDialogFrame(CURRENT_SINGLE_TYPED.replace("Ask · Colors", "Other dialog"))).toBe(false);
  const oldHeading = "────────────\n  Ask · Colors\n────────────\n  Approve command?\n  Enter to confirm · Esc to cancel";
  expect(isQuestionDialogFrame(oldHeading)).toBe(false);
});

test("注入後もダイアログが残っていれば throw する（hub が pending 復元へ進む）", async () => {
  const { backend } = stubBackend([QUESTION_DIALOG]);
  await expect(
    injectQuestionAnswers(SINGLE_ANSWER, "work", backend),
  ).rejects.toThrow("still visible");
}, 15_000);

test("1回目残存でも再検証で消えていれば正常完了する（再描画の過渡フレーム耐性）", async () => {
  const { backend } = stubBackend([QUESTION_DIALOG, ""]);
  await expect(
    injectQuestionAnswers(SINGLE_ANSWER, "work", backend),
  ).resolves.toBeUndefined();
}, 15_000);

test("pane 読取失敗は検証不能として正常完了扱いにする（誤復元しない）", async () => {
  const keys: string[][] = [];
  const backend = {
    sendKeys: async (_session: string, sent: string[]) => { keys.push(sent); },
    sendTextSubmit: async () => {},
    capturePane: async () => { throw new Error("pane not found"); },
  } as unknown as SessionBackend;
  await expect(
    injectQuestionAnswers(SINGLE_ANSWER, "work", backend),
  ).resolves.toBeUndefined();
});

/** 会話本文の番号付きリストの下に空の入力欄があるだけの画面（設問ダイアログは出ていない）。 */
const IDLE_PROMPT_WITH_NUMBERED_TEXT = [
  "  どう進めますか？",
  "",
  "  1. 向こうの作業が終わるのを待ってから、私がまとめて直す",
  "  2. 同期の修正は向こうに任せ、私は同期以外の指摘を直す",
  "  3. 向こうを止めて、私がすべて引き受ける",
  "",
  "─".repeat(40),
  "❯ ",
  "─".repeat(40),
  "  ⏵⏵ auto mode on (shift+tab to cycle)",
].join("\n");

test("questionDialogVisible: 設問ダイアログが出ていれば true、本文の番号付きリストだけなら読み直しても false（question-stale）", async () => {
  expect(await questionDialogVisible("work", stubBackend([QUESTION_DIALOG]).backend)).toBe(true);
  expect(await questionDialogVisible("work", stubBackend([IDLE_PROMPT_WITH_NUMBERED_TEXT]).backend)).toBe(false);
  // 描画途中で 1 回目に見えなくても、読み直しで出ていれば true。
  expect(await questionDialogVisible(
    "work", stubBackend([IDLE_PROMPT_WITH_NUMBERED_TEXT, QUESTION_DIALOG]).backend,
  )).toBe(true);
});

test("questionDialogVisible: pane を読めなければ null（判定不能 = 従来どおり打つ側へ倒す）", async () => {
  const backend = {
    capturePane: async () => { throw new Error("pane not found"); },
  } as unknown as SessionBackend;
  expect(await questionDialogVisible("work", backend)).toBeNull();
});

function question21345Capture(variant: string): string {
  return readFileSync(new URL(`./fixtures/pane/${variant}-2.1.345.ansi`, import.meta.url), "utf8").trimEnd();
}

test("実機 2.1.345 の単一設問は、自由入力の submit ヒントを確認して回答する", async () => {
  const frame = question21345Capture("question-dialog-single");
  const other = question21345Capture("question-dialog-other");
  const { keys, backend } = stubBackend([frame, other, ""]);
  await injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [2], otherText: "2 Purple", multiSelect: false }], "work", backend,
  );
  expect(keys).toEqual([["3"], ["2 Purple"], ["Enter"]]);
});

test("実機 2.1.345 の複数選択は Space で切り替え、Submit に移って Enter で答える", async () => {
  const frame = question21345Capture("question-dialog-multiselect");
  const selected = frame.replace("❯ 1. [ ]", "❯ 1. [✔]");
  const submit = question21345Capture("question-multiselect-submit");
  const { keys, backend } = stubBackend([frame, selected, submit, ""]);
  await injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true }], "work", backend,
  );
  expect(keys).toEqual([["Space"], ["Right"], ["Enter"]]);
});

const croppedCapture = (name: string): string => question21345Capture(`question-cropped-${name}`);

test("2.1.345 の短い pane は Ask 見出しを省略した単一選択でも Other に入力できる", async () => {
  const frame = croppedCapture("single");
  const other = croppedCapture("single-other");
  const { keys, backend } = stubBackend([frame, frame, other, other, croppedCapture("single-other-on"), ""]);
  const question = {
    header: "Color", question: "Color: Which color should the sample palette use?", multiSelect: false,
    options: ["Red", "Green", "Blue", "Yellow"].map((label) => ({ label, description: "" })),
  };
  expect(isQuestionDialogFrame(frame)).toBe(true);
  await injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [4], otherText: "Custom purple", multiSelect: false }],
    "work", backend, { questions: [question], isCurrent: () => true },
  );
  expect(keys).toEqual([["5"], ["Custom purple"], ["Enter"]]);
});

test("2.1.345 の短い pane は複数設問で隠れた選択肢を数字で選び、レビューで確定する", async () => {
  const first = croppedCapture("many-first");
  const second = croppedCapture("many-second");
  const review = croppedCapture("many-review");
  const { keys, backend } = stubBackend([first, first, second, second, review, ""]);
  const questions = [
    { header: "C1", question: "C1: Which color?", labels: ["Red", "Green", "Blue", "Yellow"] },
    { header: "C2", question: "C2: Which animal?", labels: ["Cat", "Dog", "Fox", "Horse"] },
  ].map(({ header, question, labels }) => ({
    header, question, multiSelect: false, options: labels.map((label) => ({ label, description: "" })),
  }));
  await injectQuestionAnswers(
    [3, 1].map((index, questionIndex) => ({ questionIndex, selectedOptionIndexes: [index], multiSelect: false })),
    "work", backend, { questions, isCurrent: () => true },
  );
  expect(keys).toEqual([["4"], ["2"], ["1"]]);
});

const croppedMultiQuestion = {
  header: "Colors", question: "Colors: Which colors should the sample palette use?", multiSelect: true,
  options: ["Red", "Green", "Blue", "Yellow"].map((label) => ({ label, description: "" })),
};
const croppedMultiAnswer = [{ questionIndex: 0, selectedOptionIndexes: [1], multiSelect: true }];
const croppedMultiOptions = { questions: [croppedMultiQuestion], isCurrent: () => true };
const croppedMultiRows = ["first", "second", "third", "fourth", "other", "fourth", "third", "second", "first", "second"];

test("2.1.345 の短い pane は隠れた複数選択の行を順に検証して確定する", async () => {
  const { keys, backend } = stubBackend([
    ...croppedMultiRows.map(croppedCapture), ...["second-on", "second-on", "submit-right"].map(croppedCapture), "",
  ]);
  await injectQuestionAnswers(croppedMultiAnswer, "work", backend, croppedMultiOptions);
  expect(keys.flat()).toEqual(["Down", "Down", "Down", "Down", "Up", "Up", "Up", "Up", "Down", "Space", "Right", "Enter"]);
});

test("2.1.345 の短い複数選択で Space が欠落したら確定キーを打たない", async () => {
  const { keys, backend } = stubBackend([...croppedMultiRows, "second"].map(croppedCapture));
  await expect(injectQuestionAnswers(croppedMultiAnswer, "work", backend, croppedMultiOptions))
    .rejects.toThrow("cropped checkbox did not change");
  expect(keys.flat()).toEqual(["Down", "Down", "Down", "Down", "Up", "Up", "Up", "Up", "Down", "Space"]);
});

test("2.1.345 の質問文が見えない pane では全行のラベル照合が終わるまで Space を打たない", async () => {
  const frame = croppedCapture("no-prompt");
  const labels = ["Apple", "Pear", "Plum", "Banana"];
  const question = {
    header: "Fruit", question: "Which fruits should I add to the decorative bowl for the midwinter festival?", multiSelect: true,
    options: labels.map((label) => ({ label, description: "" })),
  };
  const row = (index: number, label = labels[index]): string =>
    frame.replace("3. [ ] Plum", `${index + 1}. [ ] ${label}`);
  const other = croppedCapture("no-rule-other");
  const { keys, backend } = stubBackend([frame, row(3), other, row(3), frame, row(1), row(0, "Orange")]);
  await expect(injectQuestionAnswers(croppedMultiAnswer, "work", backend, { questions: [question], isCurrent: () => true }))
    .rejects.toThrow("cropped checkbox could not be verified");
  expect(keys.flat()).toEqual(["Down", "Down", "Up", "Up", "Up", "Up"]);

  const checked = row(1).replace("[ ]", "[✔]");
  const submit = checked.replace("❯ 2.", "  2.").replace("       Submit", "  ❯    Submit")
    .replace("space to toggle", "enter to confirm");
  const verified = stubBackend([frame, row(3), other, row(3), frame, row(1), row(0), row(1), checked, checked, submit, ""]);
  await injectQuestionAnswers(croppedMultiAnswer, "work", verified.backend, { questions: [question], isCurrent: () => true });
  expect(verified.keys.flat()).toEqual(["Down", "Down", "Up", "Up", "Up", "Up", "Down", "Space", "Right", "Enter"]);
});

test("2.1.345 の短い複数選択は折り返したラベルを照合してから移動する", async () => {
  const frame = croppedCapture("long-label");
  expect(isQuestionDialogFrame(croppedCapture("long-label-other"))).toBe(true);
  const labels = ["Red for emergency alerts and for high attention",
    "Green for large buttons and successful submissions", "Blue for hyperlinks", "Yellow for text"];
  const question = {
    header: "LongLabels", question: "Which colors do you want to use?", multiSelect: true,
    options: labels.map((label) => ({ label, description: "" })),
  };
  const { keys, backend } = stubBackend([frame, ""]);
  await expect(injectQuestionAnswers(croppedMultiAnswer, "work", backend, { questions: [question], isCurrent: () => true }))
    .rejects.toThrow("cropped checkbox could not be verified");
  expect(keys).toEqual([["Down"]]);
});

// 空白をすべて除いて比べると、空白の位置だけ違う別の文を同じと見なしてしまう。行の中は空白の位置まで比べ、
// 空白の有無を許すのは行の切れ目だけにする。
const longLabels = ["Red for emergency alerts and for high attention",
  "Green for large buttons and successful submissions", "Blue for hyperlinks", "Yellow for text"];
const longLabelQuestion = (question: string, labels = longLabels) => ({
  header: "LongLabels", question, multiSelect: true, options: labels.map((label) => ({ label, description: "" })),
});

test("設問文は行の中の空白の位置まで照合し、空白だけ違う別の設問には答えを打たない", async () => {
  for (const text of ["Which colors do youwant to use?", "Which colors do you want to use ?", "Which colors doyou want to use?"]) {
    const { keys, backend } = stubBackend([croppedCapture("long-label"), ""]);
    await expect(injectQuestionAnswers(croppedMultiAnswer, "work", backend,
      { questions: [longLabelQuestion(text)], isCurrent: () => true })).rejects.toThrow("not on the expected question");
    expect(keys).toEqual([]);
  }
});

test("引用枠で一部だけ見える設問文も、行の中の空白の位置まで照合する", async () => {
  // 見えているのは「Colors: Which colors should the」「sample palette use?」の 2 行（頭）と、尻の 1 行。
  for (const [capture, text] of [
    ["first", "Colors: Which colorsshould the sample palette use? Pick any."],
    ["fourth", "Colors: Which colors should the samplepalette use?"],
  ] as const) {
    const { keys, backend } = stubBackend([croppedCapture(capture), ""]);
    await expect(injectQuestionAnswers(croppedMultiAnswer, "work", backend, {
      questions: [{ ...croppedMultiQuestion, question: text }], isCurrent: () => true,
    })).rejects.toThrow("not on the expected question");
    expect(keys).toEqual([]);
  }
  // 行の切れ目（「the」と「sample」の間）の空白は、有っても無くても同じ設問とみなす。
  const joined = stubBackend([croppedCapture("first"), ""]);
  await expect(injectQuestionAnswers(croppedMultiAnswer, "work", joined.backend, {
    questions: [{ ...croppedMultiQuestion, question: "Colors: Which colors should thesample palette use?" }],
    isCurrent: () => true,
  })).rejects.toThrow("cropped checkbox could not be verified");
  expect(joined.keys).toEqual([["Down"]]);
});

test("折り返したラベルは行の中の空白の位置まで照合し、行の切れ目だけ空白の有無を許す", async () => {
  const frame = croppedCapture("long-label");
  const inLine = stubBackend([frame, ""]);
  const spaced = [longLabels[0]!.replace("emergency alerts", "emergencyalerts"), ...longLabels.slice(1)];
  await expect(injectQuestionAnswers(croppedMultiAnswer, "work", inLine.backend,
    { questions: [longLabelQuestion("Which colors do you want to use?", spaced)], isCurrent: () => true }))
    .rejects.toThrow("cropped checkbox could not be verified");
  expect(inLine.keys).toEqual([]);

  // 「alerts」と「and」の間は行の切れ目。画面からは空白の有無を見分けられないので、どちらも通す。
  const atBreak = stubBackend([frame, ""]);
  const joined = [longLabels[0]!.replace("alerts and", "alertsand"), ...longLabels.slice(1)];
  await expect(injectQuestionAnswers(croppedMultiAnswer, "work", atBreak.backend,
    { questions: [longLabelQuestion("Which colors do you want to use?", joined)], isCurrent: () => true }))
    .rejects.toThrow("cropped checkbox could not be verified");
  expect(atBreak.keys).toEqual([["Down"]]);
});

test("設問文が見えないとき、空白を除くと同じラベルの並びになる別の複数選択があれば答えを打たない", async () => {
  const frame = croppedCapture("no-prompt");
  const labels = ["Apple", "Pear", "Plum", "Banana"];
  const fruit = (question: string, names: string[]) => ({
    header: "Fruit", question, multiSelect: true, options: names.map((label) => ({ label, description: "" })),
  });
  const asked = fruit("Which fruits should I add to the decorative bowl for the midwinter festival?", labels);
  for (const names of [["Apple", "Pe ar", "Plum", "Banana"], ["Ap ple", "Pear", "Plum", "Ba nana"]]) {
    const { keys, backend } = stubBackend([frame, ""]);
    await expect(injectQuestionAnswers(croppedMultiAnswer, "work", backend, {
      questions: [asked, fruit("Which fruits should I leave out of the bowl?", names)], isCurrent: () => true,
    })).rejects.toThrow("not on the expected question");
    expect(keys).toEqual([]);
  }

  // 空白を除いても違うラベルが 1 つでもあれば、ラベルの並びで照合して答える。
  const row = (index: number): string => frame.replace("3. [ ] Plum", `${index + 1}. [ ] ${labels[index]}`);
  const checked = row(1).replace("[ ]", "[✔]");
  const submit = checked.replace("❯ 2.", "  2.").replace("       Submit", "  ❯    Submit")
    .replace("space to toggle", "enter to confirm");
  const other = croppedCapture("no-rule-other");
  const verified = stubBackend([frame, row(3), other, row(3), frame, row(1), row(0), row(1), checked, checked, submit, ""]);
  await injectQuestionAnswers(croppedMultiAnswer, "work", verified.backend, {
    questions: [asked, fruit("Which fruits should I leave out of the bowl?", ["Apple", "Peach", "Plum", "Banana"])],
    isCurrent: () => true,
  });
  expect(verified.keys.flat()).toEqual(["Down", "Down", "Up", "Up", "Up", "Up", "Down", "Space", "Right", "Enter"]);
});

function question21340Capture(variant: string): string {
  return readFileSync(new URL(`./fixtures/pane/question-dialog-${variant}-2.1.340.ansi`, import.meta.url), "utf8");
}

test("実機 2.1.340 の Ask 見出しの単一設問を検知し、数字キーで確定する", async () => {
  const frame = question21340Capture("notice");
  expect(isQuestionDialogFrame(frame)).toBe(true);
  expect(isPreviewQuestionFrame(frame)).toBe(false);
  expect(await questionDialogVisible("work", stubBackend([frame]).backend)).toBe(true);
  const { keys, backend } = stubBackend([frame, ""]);
  await injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [1], multiSelect: false }], "work", backend,
  );
  expect(keys).toEqual([["2"]]);
});

test("実機 2.1.340 の自由入力・複数設問・複数選択を検知する", async () => {
  const other = question21340Capture("other");
  const multiSelect = question21340Capture("multiselect");
  const wrappedOther = other.replace("↑/↓ to navigate · Enter to submit", "Enter to submit")
    .replace("Esc to cancel", "Esc to\n    cancel");
  for (const frame of [other, wrappedOther, question21340Capture("many"), multiSelect, focusedInlineSubmit(multiSelect)]) {
    expect(await questionDialogVisible("work", stubBackend([frame]).backend)).toBe(true);
    expect(isPreviewQuestionFrame(frame)).toBe(false);
  }
  expect(isQuestionDialogFrame(other.replace("Ask · Color", "Theme · Color"))).toBe(false);
  expect(isQuestionDialogFrame(other + "\n❯ ")).toBe(false);
});

test("実機 2.1.340 の単一複数選択は、Right で移った Submit を Enter で確定する", async () => {
  const frame = question21340Capture("multiselect");
  const selected = frame.replace("❯ 1. [ ]", "❯ 1. [✔]");
  const { keys, backend } = stubBackend([frame, selected, focusedInlineSubmit(selected), ""]);
  await injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true }], "work", backend,
  );
  expect(keys).toEqual([["Space"], ["Right"], ["Enter"]]);
});

test("単一複数選択で Submit に移っていなければ Enter を打たない", async () => {
  const frame = question21340Capture("multiselect");
  const selected = frame.replace("❯ 1. [ ]", "❯ 1. [✔]");
  const { keys, backend } = stubBackend([frame, selected]);
  await expect(injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true }], "work", backend,
  )).rejects.toThrow("multi-select submit row is not focused");
  expect(keys).toEqual([["Space"], ["Right"]]);
});

test("実機 2.1.340 の複数設問内の複数選択は Next から進み、レビューで 1 を打つ", async () => {
  const frame = question21340Capture("mixed");
  expect(await questionDialogVisible("work", stubBackend([frame]).backend)).toBe(true);
  const selected = frame.replace("❯ 1. [ ]", "❯ 1. [✔]");
  const single = question21340Capture("many");
  const review = [
    "────────────────────────────────────────────────",
    "  Ask  Colors ✔   Shapes ✔   Submit",
    "",
    "    Colors: Red",
    "    Shapes: Square",
    "",
    "  ❯ 1. Submit answers",
    "    2. Cancel",
    "",
    "  Enter to select · Esc to cancel",
  ].join("\n");
  const { keys, backend } = stubBackend([frame, selected, single, review, ""]);
  await injectQuestionAnswers([
    { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true },
    { questionIndex: 1, selectedOptionIndexes: [0], multiSelect: false },
  ], "work", backend);
  expect(keys).toEqual([["Space"], ["Right"], ["1"], ["1"]]);
});

function focusedInlineSubmit(frame: string): string {
  return frame.replace("Space to toggle", "Enter to confirm")
    .replace("❯ 1.", "  1.")
    .replace("       Submit", "  ❯    Submit");
}

test("実機 2.1.289 の 1 問 multiSelect / preview の設問は「出ている」、入力欄に数字が残った待機画面は「出ていない」（question-stale）", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pane");
  const plain = (name: string) => fs.readFileSync(path.join(dir, `${name}.ansi`), "utf8")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "");
  expect(await questionDialogVisible("work", stubBackend([plain("question-dialog-multiselect-single")]).backend)).toBe(true);
  expect(isPreviewQuestionFrame(plain("question-dialog-preview"))).toBe(true);
  expect(await questionDialogVisible("work", stubBackend([plain("question-dialog-preview")]).backend)).toBe(true);
  expect(await questionDialogVisible("work", stubBackend([plain("typed-digit-idle")]).backend)).toBe(false);
});

test("questionDialogVisible: 上へスクロールされて設問が画面外なら、最新位置へ戻してから読み直す（実機 2026-10-21）", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { JUMP_TO_LATEST_SEQUENCE } = await import("../src/backend/tmux.js");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pane");
  const raw = (name: string) => fs.readFileSync(path.join(dir, `${name}.ansi`), "utf8");
  const jumpAllowed = () => true;
  // 2.1.306・fullscreen・差分パネルあり: スクロール中はダイアログが読めず、戻すと読める。
  const scrolled = raw("question-dialog-fullscreen-scrolled");
  const visible = raw("question-dialog-fullscreen-diff");
  const recovered = stubBackend([scrolled, visible]);
  expect(await questionDialogVisible("work", recovered.backend, { jumpAllowed })).toBe(true);
  expect(recovered.keys).toEqual([[JUMP_TO_LATEST_SEQUENCE]]);
  // 戻しても設問が無ければ false（キーは戻す 1 回だけで、回答キーは打たない）。
  const gone = stubBackend([scrolled, plainIdle()]);
  expect(await questionDialogVisible("work", gone.backend, { jumpAllowed })).toBe(false);
  expect(gone.keys).toEqual([[JUMP_TO_LATEST_SEQUENCE]]);
  // 戻した直後の再描画が遅く 1 回目の読み直しでまだ隠れていても、もう 1 回読み直して見つける。
  const slow = stubBackend([scrolled, scrolled, visible]);
  expect(await questionDialogVisible("work", slow.backend, { jumpAllowed })).toBe(true);
  expect(slow.keys).toEqual([[JUMP_TO_LATEST_SEQUENCE]]);
  // 追加の読み直しは 1 回まで（回答 RPC の待ちに収める）。それでも隠れていれば "hidden"
  // （設問が無いとは言えない。呼び出し側は Esc で閉じて文字で回答する）。
  const slower = stubBackend([scrolled, scrolled, scrolled, visible]);
  expect(await questionDialogVisible("work", slower.backend, { jumpAllowed })).toBe("hidden");
  // スクロールされていない「設問なし」の画面では何も送らない。
  const idle = stubBackend([plainIdle()]);
  expect(await questionDialogVisible("work", idle.backend, { jumpAllowed })).toBe(false);
  expect(idle.keys).toEqual([]);
});

test("questionDialogVisible: 「一番下へ戻る」の割り当てが既定でなければ、何も送らず \"hidden\" を返す", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "pane");
  const scrolled = fs.readFileSync(path.join(dir, "question-dialog-fullscreen-scrolled.ansi"), "utf8");
  const stub = stubBackend([scrolled]);
  expect(await questionDialogVisible("work", stub.backend, { jumpAllowed: () => false })).toBe("hidden");
  expect(stub.keys).toEqual([]);
});

test("formatQuestionAnswerText: 設問ごとに選択肢の表示名と「その他」の自由記述を書く", () => {
  const questions = [
    { header: "バージョン", question: "新しいバージョン番号はどうしますか？", multiSelect: false,
      options: [{ label: "1.1 (Recommended)", description: "" }, { label: "1.0.1", description: "" }] },
    { header: "公開", question: "いつ公開しますか？", multiSelect: true,
      options: [{ label: "手動", description: "" }, { label: "自動", description: "" }] },
    { header: "CloudKit", question: "どうしますか？", multiSelect: false,
      options: [{ label: "自分でやる", description: "" }, { label: "Chrome で", description: "" }] },
  ];
  expect(formatQuestionAnswerText(questions, [
    // 順不同で届いても設問の順に並べる。Other の synthetic index（= options.count）は表示名に変換しない。
    { questionIndex: 2, selectedOptionIndexes: [2], otherText: "  あとで決める ", multiSelect: false },
    { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
    { questionIndex: 1, selectedOptionIndexes: [0, 1], multiSelect: true },
  ])).toBe([
    "（設問への回答）",
    "・新しいバージョン番号はどうしますか？ → 1.1 (Recommended)",
    "・いつ公開しますか？ → 手動 / 自動",
    "・どうしますか？ → その他「あとで決める」",
  ].join("\n"));
});

function plainIdle(): string {
  return IDLE_PROMPT_WITH_NUMBERED_TEXT;
}

// Claude Code 2.1.353 の実機の画面（tmux 100x40・60x18・48x16）。日本語の長い設問文は語の途中で折り返す。
// 行を空白でつないで比べていたので、設問文が一致せず回答を 1 つも打てなかった（2026-12-20 利用者指摘）。
const wrappedJapaneseQuestions = [
  {
    header: "閉じる場面", multiSelect: true,
    question: "確認カードの指摘の入力で、キーボードが閉じるのはどの操作のときですか？（前回は「文を打ったあと候補を押すと閉じる」を直しましたが、別の操作で閉じている可能性があります）",
    options: [
      { label: "入力欄を押した直後", description: "「どう直すか」の欄を押してキーボードが出たあと、何もしなくてもすぐ閉じる" },
      { label: "文字を打っている途中", description: "日本語を打っている・変換している最中に閉じる" },
      { label: "候補やマイクを押したとき", description: "「位置・ずれ」などの候補やマイクのボタンを押すと閉じる（前回直したつもりの操作）" },
      { label: "面を指で動かしたとき", description: "候補を見ようとして指摘の面を上下になぞると閉じる" },
    ],
  },
  {
    header: "縮む場所", multiSelect: false,
    question: "「入力欄を選択すると長さも縮む」は、どこが縮みますか？",
    options: [
      { label: "指摘の面全体", description: "キーボードが出ると、候補や入力欄を載せた下の面全体の高さが短くなり、中をスクロールしないと見えなくなる" },
      { label: "入力欄そのもの", description: "「どう直すか」の欄の高さや幅が、押す前より小さくなる" },
      { label: "後ろのカード", description: "指摘の面ではなく、後ろに見えている確認カードのほうが縮む" },
    ],
  },
];

test.each(["100x40", "60x18", "48x16"])(
  "実機 2.1.353 の %s: 語の途中で折り返した日本語の設問に答えを打つ", async (size) => {
    const capture = JSON.parse(readFileSync(
      new URL(`./fixtures/pane/question-wrapped-ja-${size}-2.1.353.json`, import.meta.url), "utf8",
    )) as { keys: string[]; frames: string[] };
    expect(isQuestionDialogFrame(capture.frames[0]!)).toBe(true);
    const { keys, backend } = stubBackend(capture.frames);
    await injectQuestionAnswers([
      { questionIndex: 0, selectedOptionIndexes: [2], multiSelect: true },
      { questionIndex: 1, selectedOptionIndexes: [1], multiSelect: false },
    ], "work", backend, { questions: wrappedJapaneseQuestions, isCurrent: () => true });
    expect(keys.flat()).toEqual(capture.keys);
  },
);

test("折り返した日本語の設問でも、別の設問文なら答えを打たない", async () => {
  const capture = JSON.parse(readFileSync(
    new URL("./fixtures/pane/question-wrapped-ja-100x40-2.1.353.json", import.meta.url), "utf8",
  )) as { frames: string[] };
  const { keys, backend } = stubBackend([capture.frames[0]!]);
  const other = wrappedJapaneseQuestions.map((question, index) => index === 0
    ? { ...question, question: question.question.replace("どの操作", "どの場面") } : question);
  await expect(injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [2], multiSelect: true }], "work", backend,
    { questions: other, isCurrent: () => true },
  )).rejects.toThrow("not on the expected question");
  expect(keys).toEqual([]);
});
