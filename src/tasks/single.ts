import { randomUUID } from "node:crypto";
import { type ApiAgentLedgerStore, roundUsd } from "../apiAgent/ledger.js";
import { DelegateError, runClaudeApiDelegate } from "../services/claudeApiDelegate.js";
import { runOpenAIApiDelegate } from "../services/openaiApiDelegate.js";
import { TASK_ATTACHMENT_LIMIT, taskAttachments, withoutAttachmentRows } from "./attachments.js";
import type { SingleTaskOutcome } from "./driver.js";
import { singleTaskLedgerId, taskUsageResult } from "./result.js";
import { taskInstructions, taskTextPrefix } from "./text.js";
import type { Task } from "./types.js";

/** 指摘の添付は資料として渡すので、本文には資料のどれが指摘の添付かを名前で残す。 */
function reviewText(instruction: string): string {
  const attachments = taskAttachments(instruction);
  const text = withoutAttachmentRows(instruction, attachments).trimEnd();
  if (attachments.length === 0) return text;
  return `${text}\n指摘に添付した資料: ${attachments.map(({ name }) => name).join("、")}`;
}

export async function runSingleTask(task: Readonly<Task>, signal: AbortSignal, store: ApiAgentLedgerStore,
  providers = { claude: runClaudeApiDelegate, openai: runOpenAIApiDelegate }): Promise<SingleTaskOutcome> {
  const execution = task.execution;
  if (execution.method !== "api_single") return { kind: "failed", code: "invalid_task" };
  if (signal.aborted) return { kind: "cancelled" };
  // 差し戻しの指摘に付けた添付も、指示文の添付と合わせて資料として渡す。
  const attachments = taskAttachments([task.prompt, task.reviewInstruction ?? ""].join("\n"));
  if (attachments.length > TASK_ATTACHMENT_LIMIT) return { kind: "failed", code: "attachments_too_large" };
  const ledger = store.load(singleTaskLedgerId(task.id));
  store.settleOrphans(ledger, Date.now());
  const turn = { id: randomUUID(), taskId: task.id, startedAt: Date.now(), status: "running" as const };
  ledger.turns.push(turn);
  try { store.save(ledger); }
  catch {
    // 生成要求を送る前の保存失敗なので、未確認額として残さない。
    ledger.turns.pop();
    try { store.save(ledger); } catch { /* 日次の集計からこの保存を再試行する。 */ }
    return { kind: "failed", code: "storage_failed" };
  }
  try {
    const text = withoutAttachmentRows(taskInstructions(task), attachments);
    const review = task.reviewInstruction === undefined ? undefined : reviewText(task.reviewInstruction);
    const prompt = [text, review].filter(Boolean).join("\n\n");
    const result = await providers[execution.provider]({
      apiKey: "", useHostApiKey: true, keySource: execution.keySource, provider: execution.provider,
      model: execution.model, budgetCents: execution.budgetCents,
      prompt: attachments.length > 0 && !prompt.trim() ? "添付したファイルを確認してください。" : prompt, context: "",
      ...(attachments.length > 0 ? { attachments } : {}),
    }, signal);
    const costUsd = roundUsd(result.estimatedCostUsd);
    ledger.turns = ledger.turns.map((entry) => entry.id !== turn.id ? entry : {
      ...entry, finishedAt: Date.now(), status: "done", costUsd,
    });
    try { store.save(ledger); } catch { /* 日次集計は保存の復旧まで新規開始を待つ。 */ }
    return { kind: result.stopReason === "max_tokens" ? "incomplete" : "finished", result: { replyPreview: taskTextPrefix(result.text, 500),
      replyText: taskTextPrefix(result.text, 64_000), ...taskUsageResult(task, store) } };
  } catch (error) {
    const code = error instanceof DelegateError ? error.code : "unavailable";
    const rejected = ["invalid_key", "invalid_request", "unsupported_model", "host_key_unavailable", "request_too_large",
      "budget_exceeded", "auth_failed", "quota_exhausted", "rate_limited", "blocked",
      "attachment_unavailable", "unsupported_attachment", "attachments_too_large"].includes(code);
    ledger.turns = rejected ? ledger.turns.filter((entry) => entry.id !== turn.id) :
      ledger.turns.map((entry) => entry.id !== turn.id ? entry : { ...entry, finishedAt: Date.now(), status: "unconfirmed" });
    try { store.save(ledger); } catch { /* 同じ POST を再送しない。 */ }
    return rejected ? { kind: "failed", code } : signal.aborted ? { kind: "cancelled" } : { kind: "uncertain" };
  }
}
