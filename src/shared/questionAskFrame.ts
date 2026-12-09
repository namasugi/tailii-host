// Claude Code 2.1.339+ の AskUserQuestion 見出しと操作案内。

const FOOTER_PATTERN = /^(?:↑\/↓ to navigate · )?(?:←\/→ to switch · )?(?:(?<select>Enter to select)|(?<toggle>Space to toggle)|(?<confirm>Enter to confirm)|(?<editing>Enter to (?:submit|confirm)) · ctrl\+g to edit in .+) · Esc to cancel$/;
const RULE_PATTERN = /^[─━]{8,}$/;

export function parseQuestionAskFrame(text: string): {
  editingOther: boolean; inlineMultiSelect: boolean; submitFocused: boolean;
} | null {
  if (!text.includes("Ask ")) return null;
  const lines = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").trimEnd().split(/\r?\n/).map((line) => line.trim());
  const last = lines.length - 1;
  const lastMatch = FOOTER_PATTERN.exec(lines[last]!);
  const footerStart = lastMatch === null ? last - 1 : last;
  // 狭い pane で折り返した案内も読む。入力欄に戻ったフレームは行末が一致しない。
  const footer = lastMatch ?? FOOTER_PATTERN.exec(lines.slice(footerStart).join(" "));
  if (footerStart < 0 || footer === null) return null;
  for (let index = footerStart - 1; index >= Math.max(1, footerStart - 40); index -= 1) {
    if (RULE_PATTERN.test(lines[index]!)) return null;
    if (!RULE_PATTERN.test(lines[index - 1]!)) continue;
    const header = lines[index]!;
    const single = header.startsWith("Ask · ");
    if (!single && !/^Ask {2,}.+ {2,}Submit$/.test(header)) return null;
    const body = lines.slice(index + 1, footerStart);
    const editingOther = footer.groups?.["editing"] !== undefined;
    const multiSelect = footer.groups?.["toggle"] !== undefined && body.includes(single ? "Submit" : "Next");
    const inlineMultiSelect = single && multiSelect;
    const submitFocused = single && footer.groups?.["confirm"] !== undefined && body.some((line) => /^❯\s+Submit$/.test(line));
    const selection = footer.groups?.["select"] !== undefined
      && body.some((line) => /Type something|Chat about this|to add notes|\b1\. Submit answers$/.test(line));
    if (editingOther && !body.some((line) => /^❯\s+\d+\.\s/.test(line)) && !body.includes("Submit")) return null;
    return editingOther || multiSelect || submitFocused || selection
      ? { editingOther, inlineMultiSelect, submitFocused }
      : null;
  }
  return null;
}
