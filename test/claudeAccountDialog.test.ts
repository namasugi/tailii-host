import { describe, expect, test } from "vitest";
import { claudeAccountDialog, claudeAccountDialogVisible } from "../src/shared/claudeAccountDialog.js";
import { confirmDialogFooterLines, screenShowsCancellableChoice } from "../src/backend/tmux.js";

const main = `
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
  This session belongs to another organization

  Started as    old@example.invalid (Old)
  Logged in as  current@example.invalid (Current)

  ❯ Exit Claude Code
    Change login
    Copy to current@example.invalid (Current) and
    continue
    Continue, and don't ask again for
    old@example.invalid (Old) → current@example.invalid (Current)

  Enter to confirm · Esc to exit
`;

const confirmation = `
────────────────────────────────────────
  Copy this session to current@example.invalid?

  Continuing this conversation in a new account shares its history, including
  the files that Claude read, with that account.

    Continue
  ❯ Go Back

  Enter to confirm · Esc to cancel
`;

describe("Claude の所属の確認", () => {
  test("組織の違いと折り返した選択肢を読み、選択位置と照合値を分ける", () => {
    const initial = claudeAccountDialog(main);
    const changed = claudeAccountDialog(main.replace("❯ Exit", "  Exit").replace("  Change login", "❯ Change login"));
    expect(initial).toMatchObject({ selected: 0, optionCount: 4, copyConfirmation: false });
    expect(changed).toMatchObject({ selected: 1, fingerprint: initial?.fingerprint });
    expect(claudeAccountDialog(main.replace("old@example.invalid", "different@example.invalid"))?.fingerprint)
      .not.toBe(initial?.fingerprint);
  });

  test("所属先が不明なら確認を省く選択肢は無い", () => {
    const screen = main.replace("another organization", "another account")
      .replace(/    Continue, and don't ask again for[^]*?(?=\n  Enter)/u, "");
    expect(claudeAccountDialog(screen)).toMatchObject({ selected: 0, optionCount: 3 });
  });

  test("コピーの確認と、確認を省く設定の確認を分け、どちらも送信の門番で止める", () => {
    const remember = confirmation.replace("Copy this session to", "Continue this session as");
    expect(claudeAccountDialog(confirmation)).toMatchObject({ selected: 1, optionCount: 2, copyConfirmation: true });
    expect(claudeAccountDialog(remember)).toMatchObject({ selected: 1, optionCount: 2, copyConfirmation: false });
    for (const screen of [main, confirmation, remember]) {
      expect(claudeAccountDialogVisible(screen)).toBe(true);
      expect(confirmDialogFooterLines(screen)).toHaveLength(1);
      expect(screenShowsCancellableChoice(screen)).toBe(false);
    }
  });

  test("キー案内の大文字小文字と折り返しで照合値が変わらない", () => {
    for (const screen of [main, confirmation]) {
      const original = claudeAccountDialog(screen);
      expect(original).not.toBeNull();
      for (const delimiter of [" · ", " ·\n  "]) {
        const lowered = screen.replace(/Enter to confirm · Esc to (exit|cancel)/u, `enter to confirm${delimiter}esc to $1`);
        expect(claudeAccountDialog(lowered)).toEqual(original);
        expect(claudeAccountDialogVisible(lowered)).toBe(true);
      }
    }
  });

  test("会話本文の後に入力欄が戻ると確認として認識しない", () => {
    expect(claudeAccountDialog(main + "\n─────────────────\n❯ \n")).toBeNull();
    expect(claudeAccountDialogVisible(main + "\n─────────────────\n❯ \n")).toBe(false);
  });
});
