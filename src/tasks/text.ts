/** 長文でも必要な先頭だけを取り出し、サロゲートペアの途中で切らない。 */
export function taskTextPrefix(text: string, limit: number): string {
  let end = 0;
  let count = 0;
  for (const character of text) {
    if (count === limit) break;
    end += character.length;
    count++;
  }
  return text.slice(0, end);
}

/** 本文の後ろに空行を挟んで文言を足す。本文が空・文言が空・すでに同じ文言で終わっているときは足さない。 */
export function composeTaskPrompt(prompt: string, appendix?: { text: string }): string {
  const extra = appendix?.text.trim() ?? "";
  if (extra === "") return prompt;
  const head = prompt.trimEnd();
  if (head.trim() === "" || head === extra || head.endsWith(`\n\n${extra}`)) return prompt;
  return `${head}\n\n${extra}`;
}

/** エージェントへ送る指示文。末尾に付ける文言を含める。 */
export function taskInstructions(task: { prompt: string; promptAppendix?: { text: string } }): string {
  return composeTaskPrompt(task.prompt, task.promptAppendix);
}

export function taskTitleFromPrompt(prompt: string): string {
  return taskTextPrefix(prompt.trimStart(), 80).split(/\r\n?|\n/, 1)[0]!.trimEnd();
}
