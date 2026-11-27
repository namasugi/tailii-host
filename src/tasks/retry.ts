import type { TaskFailure, TaskReason } from "./types.js";

export const TASK_INITIAL_RETRY_DELAY_MS = 30_000;
const MAX_DELAY_MS = 10 * 60_000;

/** 発生元ごとの分類は会話の窓口で行う。制限待ち、予算到達、中断はここへ渡さない。 */
export type TaskFailureDisposition = "retryable" | "permanent";

export type TaskFailureEvent =
  | { type: "retry_scheduled"; failure: TaskFailure; reason: TaskReason }
  | { type: "fail"; failure: TaskFailure };

export function taskRetryDelayMs(retry: number, random: () => number = Math.random): number {
  if (!Number.isSafeInteger(retry) || retry < 1) throw new RangeError("やり直し回数は 1 以上の整数");
  const base = Math.min(MAX_DELAY_MS, TASK_INITIAL_RETRY_DELAY_MS * 2 ** (retry - 1));
  return Math.min(MAX_DELAY_MS, Math.round(base * (0.8 + 0.4 * random())));
}

export function planTaskFailure(input: {
  failure: TaskFailure;
  disposition: TaskFailureDisposition;
  retryCount: number;
  retryLimit: number;
  random?: () => number;
}): TaskFailureEvent {
  const { failure, disposition, retryCount, retryLimit, random } = input;
  if (disposition === "permanent" || retryCount >= retryLimit) return { type: "fail", failure };
  const retry = retryCount + 1;
  return {
    type: "retry_scheduled", failure,
    reason: { code: "retry_wait", values: { retry, limit: retryLimit, atMs: failure.atMs + taskRetryDelayMs(retry, random) } },
  };
}

export function taskRetryAtMs(reason: TaskReason | undefined): number | undefined {
  const atMs = reason?.values?.["atMs"];
  return reason?.code === "retry_wait" && typeof atMs === "number" && Number.isFinite(atMs) ? atMs : undefined;
}
