// Claude Code 2.1.339+ の AskUserQuestion 見出しと操作案内。

import { currentClaudeQuestionColumn } from "./claudeQuestionFrame.js";

const FOOTER_PATTERN = /^(?:↑\/↓ to navigate · )?(?:←\/→ to switch · )?(?:(?<select>Enter to select)|(?<toggle>Space to toggle)|(?<confirm>Enter to confirm)|(?<editing>Enter to (?<editAction>submit|confirm)) · ctrl\+g to edit in .+) · Esc to cancel$/iu;
const RULE_PATTERN = /^[─━]{8,}$/u;
const CROP_SUMMARY_PATTERN = /^(?:↑ \d+ more lines?(?: · .*|…)?|\+\d+ more options?(?: · .*|…)?)$/u;

type AskFooterAction = "select" | "toggle" | "confirm" | "submit";

export function parseQuestionAskFrame(text: string): {
  action: AskFooterAction; editingOther: boolean; cropped: boolean; panel: string;
} | null {
  if (!text.includes("Ask ") && !text.includes(" more option") && !text.includes(" more line")) return null;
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
    const titleIndex = rule < 0 ? -1 : index - rule;
    const header = lines[titleIndex] ?? "";
    const single = header.startsWith("Ask · ");
    const modernHeader = single || /^Ask {2,}.+ {2,}Submit$/u.test(header);
    const body = lines.slice(titleIndex + 1, index);
    const cropped = body.some((line) => CROP_SUMMARY_PATTERN.test(line));
    const actions = modernHeader ? [single ? "Submit" : "Next"] : ["Submit", "Next"];
    // 狭い pane は罫線と Ask を省く。1 行で収まる問いでは引用枠も付かない。
    if (!modernHeader && !(rule < 0 && cropped && body.some((line) => line.startsWith("│ ")
        || /^[↑↓] \d+ more$/u.test(line)
        || /^(?:(?:❯|↑|↓)\s+)?\d+\. \[[ ✔]\]/u.test(line)))) return null;
    const editingOther = match.groups["editing"] !== undefined;
    const focusedNumberedRow = body.some((line) => /^❯\s+\d+\.\s/u.test(line));
    if (editingOther && !focusedNumberedRow) return null;
    if (match.groups["toggle"] !== undefined
        && (!body.some((line) => actions.includes(line)) || (!modernHeader && !focusedNumberedRow))) return null;
    if (match.groups["confirm"] !== undefined
        && !body.some((line) => line.startsWith("❯ ") && actions.includes(line.replace(/^❯\s+/u, "")))) return null;
    if (match.groups["select"] !== undefined
        && !body.some((line) => /Type something else|\b1\. Submit answers$/u.test(line)
          || (cropped && focusedNumberedRow))) return null;
    const actionHint = match.groups["select"] !== undefined ? "select"
      : match.groups["toggle"] !== undefined ? "toggle"
      : match.groups["editAction"]?.toLowerCase() === "submit" ? "submit" : "confirm";
    return { action: actionHint, editingOther, cropped, panel: body.join("\n") };
  }
  return null;
}
