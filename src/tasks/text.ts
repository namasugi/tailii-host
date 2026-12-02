import type { Task, TaskLaunchRecord } from "./types.js";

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

/** JSON 文字列にしたときの長さ（引用符を含む）に収める。 */
export function jsonTextPrefix(text: string, limit: number): string {
  if (JSON.stringify(text).length <= limit) return text;
  let remaining = limit - 2;
  let end = 0;
  for (const character of text) {
    remaining -= JSON.stringify(character).length - 2;
    if (remaining < 0) break;
    end += character.length;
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

/**
 * エージェントへ送る指示文。「本文 + 空行 + 種別の指示 + 空行 + 定型文」。
 * 本文がすでに定型文で終わっている（旧版のアプリが本文に足していた）ときは、種別の指示をその前へ入れる。
 */
export function taskInstructions(task: { prompt: string; promptAppendix?: { text: string }; kindInstruction?: string }): string {
  const kind = task.kindInstruction?.trim() ?? "";
  if (kind === "") return composeTaskPrompt(task.prompt, task.promptAppendix);
  const appendix = task.promptAppendix?.text.trim() ?? "";
  const head = task.prompt.trimEnd();
  if (head.trim() === "") return task.prompt;
  const bodyHasAppendix = appendix !== "" && (head === appendix || head.endsWith(`\n\n${appendix}`));
  if (!bodyHasAppendix) return composeTaskPrompt(composeTaskPrompt(task.prompt, { text: kind }), task.promptAppendix);
  const body = head.slice(0, head.length - appendix.length).trimEnd();
  if (body.trim() === "") return task.prompt;
  return `${composeTaskPrompt(body, { text: kind })}\n\n${appendix}`;
}

export function taskTitleFromPrompt(prompt: string): string {
  return taskTextPrefix(prompt.trimStart(), 80).split(/\r\n?|\n/, 1)[0]!.trimEnd();
}


/** 再開・差し戻しを含め、配送のために組み立てる本文。配送を照合中なら保存した本文を使う。 */
export function taskLaunchInstructions(task: Readonly<Task>, launch: TaskLaunchRecord): string {
  if (launch.text !== undefined) return launch.text;
  if (launch.promptKind === "initial") {
    return [taskInstructions(task), task.reviewKind === undefined ? task.reviewInstruction : undefined].filter(Boolean).join("\n\n");
  }
  if (launch.codexUsageFailedAtMs !== undefined) return "使用量の上限で止まった作業を続けてください。";
  // 差し戻して下書きに戻した間に内容を直したタスクは、直した内容を元の会話へ送り直す。
  const current = task.reopenedInstructions === undefined || task.reviewKind !== undefined || task.prompt.trim() === ""
    ? undefined : taskInstructions(task);
  const revised = current !== undefined && current !== task.reopenedInstructions
    ? `タスクの内容が更新されました。次の内容で作業してください。\n\n${current}` : undefined;
  return [revised, task.reviewInstruction].filter(Boolean).join("\n\n") || "続きから再開してください";
}
