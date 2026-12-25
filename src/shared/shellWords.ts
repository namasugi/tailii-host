/**
 * POSIX shell の単語分割（クォートと `\` だけ。展開はしない）。閉じていないクォートは null。
 * `shlex_join` の出力（単語をシングル / ダブルクォートで包む）を元の単語列へ戻すのに使う。
 */
export function splitShellWords(text: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === " " || char === "\t" || char === "\n") {
      if (inWord) words.push(current);
      current = "";
      inWord = false;
      index += 1;
      continue;
    }
    inWord = true;
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      if (end < 0) return null;
      current += text.slice(index + 1, end);
      index = end + 1;
      continue;
    }
    if (char === "\"") {
      index += 1;
      let closed = false;
      while (index < text.length) {
        const inner = text[index]!;
        if (inner === "\"") {
          closed = true;
          index += 1;
          break;
        }
        if (inner === "\\" && index + 1 < text.length && "$`\"\\\n".includes(text[index + 1]!)) {
          if (text[index + 1] !== "\n") current += text[index + 1];
          index += 2;
          continue;
        }
        current += inner;
        index += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (char === "\\") {
      if (index + 1 >= text.length) return null;
      if (text[index + 1] !== "\n") current += text[index + 1];
      index += 2;
      continue;
    }
    current += char;
    index += 1;
  }
  if (inWord) words.push(current);
  return words;
}
