/**
 * カードのラベルは「実行済み …」「編集済み …」のように済んだ形で作る。拒否 / 中断で終わった呼び出しに
 * そのまま札を付けると「実行済み … 拒否」と食い違うので、済んだ形の接頭辞を外す（tool-denial）。
 * Claude の `makeToolActivity` と Codex の `codexToolActivity.ts` が出す接頭辞と対で保つこと。
 * `Artifact を公開 …` は iOS が公開カードの判定に使うので変えない（`ファイルを送信 …` も済んだ形ではない）。
 */
const NOT_RUN_LABEL_PREFIXES: readonly (readonly [string, string])[] = [
  ["実行済み ", "実行 "],
  ["編集済み ", "編集 "],
  ["作成済み ", "作成 "],
  ["削除済み ", "削除 "],
  ["検索済み ", "検索 "],
  ["既読 ", "読み取り "],
];

export function notRunToolLabel(label: string): string {
  if (label === "Todoを更新しました") return "Todoを更新";
  for (const [done, plain] of NOT_RUN_LABEL_PREFIXES) {
    if (label.startsWith(done)) return plain + label.slice(done.length);
  }
  return label;
}
