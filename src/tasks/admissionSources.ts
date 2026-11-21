import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ApiAgentLedgerStore } from "../apiAgent/ledger.js";
import { defaultAppServerCodexHome } from "../codex/codexAppServer.js";
import type { CodexAccountUsage } from "../protocol/messages.js";
import { PLAN_USAGE_STALE_MAX_MS, readCachedPlanUsage } from "../services/planUsageFetcher.js";
import { ADMISSION_INTERVAL_MS, type AdmissionSample, type PlanWindow, type SampleAdmission } from "./admission.js";
import { measureHostCapacity } from "./hostCapacity.js";
import { isPaidTask } from "./types.js";

function localDay(nowMs: number): { start: number; end: number } {
  const day = new Date(nowMs);
  const [y, m, d] = [day.getFullYear(), day.getMonth(), day.getDate()];
  return { start: new Date(y, m, d).getTime(), end: new Date(y, m, d + 1).getTime() };
}

function window(used: unknown, reset: unknown, validUntil: number, model?: "fable"): PlanWindow[] {
  if (typeof used !== "number" || !Number.isFinite(used)) return [];
  const resetAtMs = typeof reset === "string" ? Date.parse(reset) : NaN;
  return [{ remaining: 100 - Math.min(100, Math.max(0, used)), resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : validUntil, model }];
}

async function authStamp(codexHome: string): Promise<string | undefined> {
  const info = await stat(join(codexHome, "auth.json")).catch(() => undefined);
  return info === undefined ? undefined : `${info.ino}:${info.mtimeMs}:${info.size}`;
}

function codexUsagePath(codexHome: string): string {
  return join(codexHome, "tailii-account-usage.json");
}

async function saveCodexPlanUsage(usage: CodexAccountUsage, codexHome: string, stamp: string): Promise<void> {
  const file = codexUsagePath(codexHome);
  const temp = `${file}.${randomUUID()}.tmp`;
  const at = Date.now();
  const windows = [
    ...window(usage.fiveHourPercent, usage.fiveHourResetsAt, at + PLAN_USAGE_STALE_MAX_MS),
    ...window(usage.weeklyPercent, usage.weeklyResetsAt, at + PLAN_USAGE_STALE_MAX_MS),
  ];
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify({ stamp, at, windows }), { mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/** 使用量シートの既存の取得結果を、読み取りの前後で認証が同じときだけ保存する。 */
export async function fetchAndCacheCodexPlanUsage(
  codexHome: string, fetch: () => Promise<CodexAccountUsage | null>,
): Promise<CodexAccountUsage | null> {
  const before = await authStamp(codexHome);
  const usage = await fetch();
  if (usage !== null && before !== undefined && before === await authStamp(codexHome)) {
    await saveCodexPlanUsage(usage, codexHome, before).catch(() => {});
  }
  return usage;
}

async function readCodexPlan(codexHome: string, nowMs: number): Promise<PlanWindow[]> {
  const [stamp, text] = await Promise.all([authStamp(codexHome), readFile(codexUsagePath(codexHome), "utf8").catch(() => null)]);
  if (stamp === undefined || text === null) return [];
  try {
    const row = JSON.parse(text) as { stamp?: string; at?: number; windows?: PlanWindow[] };
    if (row.stamp !== stamp || typeof row.at !== "number" || nowMs < row.at || nowMs - row.at > PLAN_USAGE_STALE_MAX_MS) return [];
    return Array.isArray(row.windows) ? row.windows.filter((entry) =>
      entry != null && Number.isFinite(entry.remaining) && Number.isFinite(entry.resetAtMs)) : [];
  } catch { return []; }
}

export function taskAdmissionSampler(ledger: ApiAgentLedgerStore, hubSlow: () => boolean, log: (error: unknown) => void): SampleAdmission {
  let host: AdmissionSample["host"];
  let hostAt = -Infinity;
  let paths: string[] = [];
  let lastBudgetErrorAt = -Infinity;
  return async (tasks, settings, nowMs) => {
    const automatic = settings.globalLimitMode === "auto";
    const worktrees = [...new Set(tasks.filter((task) => task.createWorktree && task.inheritWorktreeFrom == null &&
      (task.worktreePath === undefined || task.retryFromScratch)).map((task) => task.project.path))].sort();
    const readHost = automatic && (nowMs - hostAt >= ADMISSION_INTERVAL_MS || worktrees.some((path) => !paths.includes(path)));
    const planEnabled = (automatic || (settings.minPlanRemainingPercent ?? 0) > 0) &&
      tasks.some((task) => !isPaidTask(task.execution.method));
    const budgetEnabled = (settings.dailyBudgetUsd ?? 0) > 0 && tasks.some((task) => isPaidTask(task.execution.method));
    const day = localDay(nowMs);
    const spend = budgetEnabled ? ledger.confirmedTaskSpend(day.start, day.end).catch((error) => {
      if (nowMs - lastBudgetErrorAt >= 60_000) {
        lastBudgetErrorAt = nowMs;
        log(error);
      }
      return undefined;
    }) : undefined;
    const revision = ledger.taskSpendRevision;
    const [measured, claude, codex, usd] = await Promise.all([
      readHost ? measureHostCapacity(worktrees, hubSlow()) : undefined,
      planEnabled ? readCachedPlanUsage(nowMs) : undefined,
      planEnabled ? readCodexPlan(defaultAppServerCodexHome(), nowMs) : undefined,
      spend,
    ]);
    if (measured !== undefined) {
      host = measured;
      paths = worktrees;
      hostAt = nowMs;
    }
    const validUntil = (claude?.fetchedAtMs ?? nowMs) + PLAN_USAGE_STALE_MAX_MS;
    return {
      host: automatic ? host : undefined,
      plans: planEnabled ? {
        claude: claude == null ? [] : [
          ...window(claude.fiveHourUtilization, claude.fiveHourResetsAt, validUntil),
          ...window(claude.sevenDayUtilization, claude.sevenDayResetsAt, validUntil),
          ...window(claude.sevenDayFableUtilization, claude.sevenDayFableResetsAt, validUntil, "fable"),
        ],
        codex,
      } : undefined,
      budget: budgetEnabled ? { usd, resetAtMs: day.end, isCurrent: () => revision === ledger.taskSpendRevision } : undefined,
    };
  };
}
