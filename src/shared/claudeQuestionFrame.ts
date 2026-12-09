/** 全画面の差分パネルは設問上辺と同じ表示桁の `│` で区切る。旧 preview の枠には適用しない。 */
export function currentClaudeQuestionColumn(text: string): string {
  const rule = /^(─{8,})│[^\n]*\n[ \t]*Ask(?: · | {2,})/mu.exec(text);
  if (rule === null) return text;
  const column = rule[1]!.length;
  return text.split("\n").map((line) => {
    // 全角文字がある行では文字列上の境界が左にずれる。差分パネル手前の余白を手掛かりにし、
    // 選択肢や自由入力の中にある縦線は残す。
    const divider = line.lastIndexOf("│", column);
    if (divider < 0 || (divider !== column && !line.slice(0, divider).endsWith("  "))) return line;
    return line.slice(0, divider).trimEnd();
  }).join("\n");
}
