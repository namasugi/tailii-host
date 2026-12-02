import { isPaidTask, type Task, type TaskReason, type TaskSettings } from "./types.js";

export const ADMISSION_INTERVAL_MS = 20_000;
export const CAPACITY_SETTLE_MS = 90_000;

export interface PlanWindow {
  remaining: number;
  resetAtMs: number;
  model?: "fable";
}

export interface HostCapacity {
  cpu: number;
  memoryFree?: number;
  swapUsed?: number;
  battery?: boolean;
  lowPower?: boolean;
  hubSlow?: boolean;
  diskLow: ReadonlySet<string>;
}

export interface AdmissionSample {
  host?: HostCapacity;
  budget?: { usd: number | undefined; resetAtMs: number; isCurrent?: () => boolean };
  plans?: Partial<Record<"claude" | "codex", readonly PlanWindow[]>>;
}

export interface AutomaticSlots {
  limit: number;
  reason: string;
}

export type SampleAdmission = (tasks: readonly Task[], settings: TaskSettings, nowMs: number) => Promise<AdmissionSample>;

export class AutomaticCapacity {
  private limit = 1;
  private settleSince?: number;
  private lastStart = -Infinity;

  started(nowMs: number): void { this.lastStart = nowMs; }

  measure(host: HostCapacity | undefined, cap: number, used: number, nowMs: number): AutomaticSlots {
    this.limit = Math.min(this.limit, cap);
    if (host === undefined) return { limit: 1, reason: "measuring" };
    const restricted = host.lowPower ? "low_power" : host.battery ? "battery" :
      (host.swapUsed ?? 0) >= 90 ? "swap" : (host.memoryFree ?? 100) <= 10 ? "memory" : undefined;
    if (restricted !== undefined) {
      this.limit = 1;
      this.settleSince = undefined;
      return { limit: host.lowPower ? 0 : 1, reason: restricted };
    }
    const busy = host.cpu >= 0.9 ? "cpu" : host.hubSlow ? "hub_latency" : undefined;
    if (busy !== undefined) {
      this.limit = Math.min(this.limit, Math.max(1, used));
      this.settleSince = undefined;
      return { limit: this.limit, reason: busy };
    }
    const settlingAfterStart = used > 0 && nowMs - this.lastStart < CAPACITY_SETTLE_MS;
    if (host.cpu > 0.65 || (host.swapUsed ?? 0) > 75 || (host.memoryFree ?? 100) < 20) {
      this.settleSince = undefined;
      return { limit: settlingAfterStart ? Math.min(this.limit, used) : this.limit, reason: "settling" };
    }
    if (settlingAfterStart && used < this.limit) {
      return { limit: used, reason: "settling" };
    }
    if (used < this.limit) {
      this.settleSince = undefined;
      return { limit: this.limit, reason: "available" };
    }
    this.settleSince ??= nowMs;
    if (this.limit < cap && nowMs - Math.max(this.settleSince, this.lastStart) >= CAPACITY_SETTLE_MS) {
      this.limit++;
      this.settleSince = nowMs;
    }
    return { limit: this.limit, reason: this.limit < cap && used >= this.limit ? "settling" : "available" };
  }
}

export function usageWaits(tasks: readonly Task[], nowMs: number, claudeWaits: readonly (number | undefined)[]): ReadonlyMap<string, TaskReason> {
  const reasons = new Map<string, TaskReason>();
  const add = (method: string, atMs: unknown, estimated = false) => {
    if (typeof atMs === "number" && atMs <= nowMs) return;
    const current = reasons.get(method)?.values?.atMs;
    if (typeof atMs === "number" && (typeof current !== "number" || atMs > current)) {
      reasons.set(method, { code: "plan_limit_wait", values: { atMs, ...(estimated ? { estimated } : {}) } });
    } else if (!reasons.has(method)) {
      reasons.set(method, { code: "plan_limit_wait" });
    }
  };
  for (const atMs of claudeWaits) add("claude", atMs);
  for (const task of tasks) {
    const method = task.execution.method;
    if (!isPaidTask(method) && task.status === "deferred" && task.reason?.code === "usage_limit") {
      add(method, task.reason.values?.atMs, task.reason.values?.estimated === true);
    }
  }
  return reasons;
}

export function usageBrake(task: Task, settings: TaskSettings, sample: AdmissionSample, nowMs: number): TaskReason | undefined {
  const method = task.execution.method;
  if (isPaidTask(method)) {
    const cap = settings.dailyBudgetUsd ?? 0;
    if (cap === 0) return;
    const budget = sample.budget;
    if (budget?.usd === undefined || budget.resetAtMs <= nowMs || budget.isCurrent?.() === false) return { code: "budget_unavailable" };
    if (budget.usd >= cap) return { code: "daily_budget", values: { usd: budget.usd, limit: cap, atMs: budget.resetAtMs } };
    return;
  }
  const reserve = settings.minPlanRemainingPercent ?? 0;
  const windows = sample.plans?.[method]?.filter((window) => window.resetAtMs > nowMs &&
    (window.model === undefined || task.execution.model?.toLowerCase().includes(window.model) === true));
  if (windows?.length) {
    const blocking = windows.filter((window) => window.remaining < reserve ||
      (settings.globalLimitMode === "auto" && window.remaining === 0));
    if (blocking.length > 0) {
      return { code: "plan_reserve", values: {
        remaining: Math.min(...blocking.map((window) => window.remaining)),
        limit: reserve, atMs: Math.min(...blocking.map((window) => window.resetAtMs)),
      } };
    }
  }
}
