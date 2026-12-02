// Only the deck ID is forwarded to the conversation, never command output.
export function isReviewCardPut(command: string): boolean {
  // Preserve shell token boundaries so a quoted example cannot look like a second command.
  // The first command line is sufficient for here-documents; their body is not shell commands.
  const tokens = command.split(/\r?\n/, 1)[0]!.match(/&&|\|\||[|;]|(?:[^\s|;&"'\\]+|'[^']*'|"(?:[^"\\]|\\.)*"|\\.)+|./g);
  if (tokens === null) return false;
  let head: string[] = [];
  for (const token of tokens) {
    if (token.trim() === "") continue;
    if (["&&", "||", "|", ";"].includes(token)) {
      if (isPutHead(head)) return true;
      head = [];
    } else {
      if (token.startsWith("#")) break;
      head.push(token);
    }
  }
  return isPutHead(head);
}

function isPutHead(tokens: string[]): boolean {
  const words = tokens.map((token) => token.replace(/^(['"])(.*)\1$/, "$2"));
  while (words[0] === "command" || words[0] === "env" || /^[A-Za-z_]\w*=/.test(words[0] ?? "")) words.shift();
  const offset = words[0] === "rtk" ? (words[1] === "proxy" ? 2 : 1) : 0;
  const [exe, group, verb] = words.slice(offset);
  return exe?.split("/").at(-1) === "tailii-host" && group === "review" && verb === "put";
}

export function reviewCardPutDeckID(output: unknown): string | undefined {
  if (typeof output !== "string" || !output.includes('"deckId"')) return undefined;
  try {
    const reply = JSON.parse(output) as Record<string, unknown> | null;
    if (reply?.["v"] !== 1 || reply["ok"] !== true || !Number.isInteger(reply["cards"]) ||
        typeof reply["conversation"] !== "string" || !Array.isArray(reply["warnings"])) return undefined;
    const id = reply["deckId"];
    return typeof id === "string" && /^rc-[a-f0-9-]{36}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
