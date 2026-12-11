// Claude Code 2.1.339+ の AskUserQuestion 見出しと操作案内。

import { currentClaudeQuestionColumn } from "./claudeQuestionFrame.js";

const FOOTER_PATTERN = /^(?:↑\/↓ to navigate · )?(?:←\/→ to switch · )?(?:(?<select>Enter to select)|(?<toggle>Space to toggle)|(?<confirm>Enter to confirm)|(?<editing>Enter to (?<editAction>submit|confirm)) · ctrl\+g to edit in .+) · Esc to cancel$/iu;
const RULE_PATTERN = /^[─━]{8,}$/u;

type AskFooterAction = "select" | "toggle" | "confirm" | "submit";

export function parseQuestionAskFrame(text: string): { action: AskFooterAction; editingOther: boolean } | null {
  if (!text.includes("Ask ")) return null;
  const plain = text.replace(/\u001b\[[0-9;:?]*[ -/]*[@-~]/g, "");
  const lines = currentClaudeQuestionColumn(plain).trimEnd().split(/\r?\n/).map((line) => line.trim());
  // 幅が狭いと Esc の案内などが折り返す。フレームの末尾に操作案内が揃っていることを確かめる。
  const firstFooterLine = Math.max(0, lines.length - 4);
  for (let index = lines.length - 1; index >= firstFooterLine; index -= 1) {
    if (lines[index] === "") break;
    const footer = lines.slice(index).join(" ");
    const match = FOOTER_PATTERN.exec(footer);
    if (!match?.groups) continue;
    const rule = lines.slice(Math.max(0, index - 40), index).reverse().findIndex((line) => RULE_PATTERN.test(line));
    if (rule < 0) return null;
    const titleIndex = index - rule;
    const header = lines[titleIndex]!;
    const single = header.startsWith("Ask · ");
    if (!single && !/^Ask {2,}.+ {2,}Submit$/u.test(header)) return null;

    const body = lines.slice(titleIndex + 1, index);
    const action = single ? "Submit" : "Next";
    const editingOther = match.groups["editing"] !== undefined;
    if (editingOther && !body.some((line) => /^❯\s+\d+\.\s/u.test(line))) return null;
    if (match.groups["toggle"] !== undefined && !body.includes(action)) return null;
    if (match.groups["confirm"] !== undefined
        && !body.some((line) => line.replace(/^❯\s+/u, "") === action && line.startsWith("❯"))) return null;
    if (match.groups["select"] !== undefined
        && !body.some((line) => /Type something else|\b1\. Submit answers$/u.test(line))) return null;
    const actionHint = match.groups["select"] !== undefined ? "select"
      : match.groups["toggle"] !== undefined ? "toggle"
      : match.groups["editAction"]?.toLowerCase() === "submit" ? "submit" : "confirm";
    return { action: actionHint, editingOther };
  }
  return null;
}
