// Claude Code 2.1.341 でキー案内が小文字化された。旧版の画面も同じ規則で照合する。
export const ENTER_TO_SELECT = "enter to select";
export const ENTER_TO_CONFIRM = "enter to confirm";
export const ESC_TO_CANCEL = "esc to cancel";

export function isClaudeSelectionFooterLine(line: string): boolean {
  const hint = line.toLowerCase();
  return hint.startsWith(ENTER_TO_SELECT)
    || hint.startsWith("↑/↓ to navigate · enter to select · esc to cancel")
    || /^↑\/↓ to navigate · ←\/→ to switch · enter to select(?: ·|$)/u.test(hint);
}

export function isClaudeApprovalFooterLine(line: string): boolean {
  const hint = line.toLowerCase();
  return hint.startsWith(ESC_TO_CANCEL)
    || /^(?:tab to amend|ctrl\+x r to report unwanted prompt)(?: · [^·]+)* · esc to cancel$/u.test(hint);
}
