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

export function taskTitleFromPrompt(prompt: string): string {
  return taskTextPrefix(prompt.trimStart(), 80).split(/\r\n?|\n/, 1)[0]!.trimEnd();
}
