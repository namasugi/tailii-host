import { taskTextPrefix } from "./text.js";

/** iOS のタスク登録・差し戻しが本文に書き込む添付の参照行。 */
const taskAttachmentLine = /^- 添付ファイル: @"(\/[^"\r\n\u2028\u2029]*\/\.tailii\/uploads\/task-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-([A-Za-z\d._-]{1,80}))"$/gm;

/** 1 回の指示・差し戻しで添付できる数。API 単発で資料として渡せる数とそろえる。 */
export const TASK_ATTACHMENT_LIMIT = 5;

export interface TaskAttachment {
  path: string;
  name: string;
}

/** 参照行だけを添付として読み取る。実パスの検証は読み込む側が行う。 */
export function taskAttachments(text: string): TaskAttachment[] {
  const attachments = new Map<string, TaskAttachment>();
  for (const [, path, name] of text.matchAll(taskAttachmentLine)) {
    if (path !== undefined && name !== undefined) attachments.set(path, { path, name });
  }
  return [...attachments.values()];
}

/** 添付の行と、そのために挿入された空行を外し、本文のインデントや末尾の空白を保つ。 */
export function withoutAttachmentRows(instructions: string, attachments: readonly TaskAttachment[]): string {
  if (attachments.length === 0) return instructions;
  const rows = new Set(attachments.map(({ path }) => `- 添付ファイル: @"${path}"`));
  // 行の内容と各行末を交互に保持する。正規表現の行境界と同じ文字を扱い、本文の改行は変えない。
  const parts = instructions.split(/(\r\n|[\r\n\u2028\u2029])/u);
  const result: { line: string; separator: string }[] = [];
  for (let index = 0; index < parts.length; index += 2) {
    const line = parts[index]!;
    if (!rows.has(line)) {
      result.push({ line, separator: parts[index + 1] ?? "" });
      continue;
    }
    while (rows.has(parts[index + 2] ?? "")) index += 2;
    const previous = result.at(-1)?.line;
    const next = parts[index + 2];
    if (next === undefined && previous === "") result.pop();
    if (next === "" && (previous === undefined || previous === "")) index += 2;
  }
  return result.map(({ line, separator }, index) => index + 1 < result.length ? line + separator : line).join("");
}

/** 差し戻しの指摘で数える文字数の上限。添付の参照行は数えない。 */
export const REOPEN_NOTE_LIMIT = 2_000;

/**
 * 差し戻しの指摘として受け付けるか。前後の空白を除いた本文が空でなく、
 * 添付の参照行を除いた文が 2,000 コードポイント以内、添付が上限以内なら受け付ける。
 */
export function validReopenNote(note: string): boolean {
  if (note === "") return false;
  const attachments = taskAttachments(note);
  if (attachments.length > TASK_ATTACHMENT_LIMIT) return false;
  const text = withoutAttachmentRows(note, attachments).trim();
  return taskTextPrefix(text, REOPEN_NOTE_LIMIT) === text;
}
