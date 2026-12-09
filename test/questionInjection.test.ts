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
  const { keys, backend } = stubBackend([frame, focusedInlineSubmit(frame), ""]);
  await injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true }], "work", backend,
  );
  expect(keys).toEqual([["Space"], ["Right"], ["Enter"]]);
});

test("単一複数選択で Submit に移っていなければ Enter を打たない", async () => {
  const { keys, backend } = stubBackend([question21340Capture("multiselect")]);
  await expect(injectQuestionAnswers(
    [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: true }], "work", backend,
  )).rejects.toThrow("inline Submit did not receive focus");
  expect(keys).toEqual([["Space"], ["Right"]]);
});

test("実機 2.1.340 の複数設問内の複数選択は Next から進み、レビューで 1 を打つ", async () => {
  const frame = question21340Capture("mixed");
  expect(await questionDialogVisible("work", stubBackend([frame]).backend)).toBe(true);
  const { keys, backend } = stubBackend([frame, ""]);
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
