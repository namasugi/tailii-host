import { createHash } from "node:crypto";
import type { TailiiBotScope } from "../tailiiBot/types.js";
import { proposalTaskKind, type Task, type TaskKind, type TaskMissionSummary, type TaskSettings } from "./types.js";

/**
 * まだ登録していない下書きか。差し戻して下書きに戻したタスク（試行済み）は、一度登録したタスクとして扱い、
 * ミッションの数・状態、bot の記憶の範囲から外さない。
 */
export function isUnregisteredDraft(task: { status: string; attempt?: number }): boolean {
  return task.status === "draft" && !((task.attempt ?? 0) > 0);
}

export function assignedBotId(settings: TaskSettings, path: string): string | undefined {
  return settings.projectOverrides.find((row) => row.projectPath === path)?.tailiiBotId ?? undefined;
}

/** ミッションごとの、1 つのプロジェクトの登録数（下書きを除く）と完了数。アプリのミッションの札の「このプロジェクト」に使う。 */
/** 片付けたタスクも「全体」（taskMissionRows）と同じ決まりで数える。 */
export function projectMissionCounts(tasks: readonly Task[], projectPath: string,
  archive: readonly ArchivedMissionMember[] = []): Map<string, { projectTotalCount: number; projectCompletedCount: number }> {
  const counts = new Map<string, { projectTotalCount: number; projectCompletedCount: number }>();
  const add = (missionId: string, completed: boolean) => {
    const entry = counts.get(missionId) ?? { projectTotalCount: 0, projectCompletedCount: 0 };
    entry.projectTotalCount++;
    if (completed) entry.projectCompletedCount++;
    counts.set(missionId, entry);
  };
  const current = new Set(tasks.map(({ id }) => id));
  for (const task of tasks) {
    if (task.missionId === undefined || task.project.path !== projectPath || isUnregisteredDraft(task)) continue;
    add(task.missionId, task.status === "completed" || task.status === "acknowledged");
  }
  for (const member of archive) {
    if (member.projectPath === projectPath && !current.has(member.id)) add(member.missionId, member.status === "completed");
  }
  return counts;
}

export function taskMissionRows(tasks: readonly Task[], archive: readonly ArchivedMissionMember[] = []): TaskMissionSummary[] {
  type Row = { id: string; missionId?: string; missionName?: string; missionPurpose?: string;
    projectPath: string; status: Task["status"] | "archived"; outcome?: Task["outcome"]; attempt?: number };
  const grouped = new Map<string, Row[]>();
  const current = new Set(tasks.map(({ id }) => id));
  const all: Row[] = [...tasks.map((task) => ({ ...task, projectPath: task.project.path })),
    ...archive.filter((task) => !current.has(task.id))];
  for (const task of all) {
    if (task.missionId === undefined) continue;
    const rows = grouped.get(task.missionId) ?? [];
    rows.push(task);
    grouped.set(task.missionId, rows);
  }
  return [...grouped].map(([id, rows]) => {
    const registered = rows.filter((task) => !isUnregisteredDraft(task));
    const complete = registered.filter((task) => ["completed", "acknowledged", "cancelled", "archived"].includes(task.status));
    return {
      id, name: rows[0]!.missionName ?? id, purpose: rows[0]!.missionPurpose ?? "",
      status: registered.length === 0 ? "draft" : complete.length === registered.length ? "closed" : "active",
      projectPaths: [...new Set(rows.map((task) => task.projectPath))],
      taskIds: rows.map((task) => task.id), completedCount: complete.filter((task) => task.status !== "cancelled" && task.status !== "archived").length,
      totalCount: registered.length || rows.length, hasFailedTasks: registered.some((task) => task.status === "failed" || (task.status === "attention" && task.outcome === "error")),
    };
  });
}

export function missionScopes(path: string, mission?: TaskMissionSummary, taskId?: string): TailiiBotScope[] {
  return [
    { kind: "main" },
    ...(mission !== undefined && mission.projectPaths.length > 1 ? [{ kind: "mission" as const, id: mission.id }] : []),
    { kind: "project", id: path },
    ...(mission === undefined ? [] : [{ kind: "projectMission" as const,
      id: `${mission.id}-${createHash("sha256").update(path).digest("hex").slice(0, 16)}` }]),
    ...(taskId === undefined ? [] : [{ kind: "task" as const, id: taskId }]),
  ];
}

export interface BotProposalRow {
  key: string;
  cwd?: string;
  title: string;
  prompt: string;
  after: string[];
  priority: Task["priority"];
  kind?: TaskKind;
}

export function parseBotProposal(value: unknown): {
  requestId: string; mission?: { name: string; purpose: string }; proposals: BotProposalRow[];
} | undefined {
  if (typeof value !== "object" || value === null) return;
  const raw = value as Record<string, unknown>;
  const rows = raw["proposals"] ?? raw["tasks"];
  const requestId = raw["requestId"];
  if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128 ||
      !Array.isArray(rows) || rows.length === 0 || rows.length > 100) return;
  const proposals: BotProposalRow[] = [];
  const seen = new Set<string>();
  const text = (entry: unknown, limit: number): entry is string =>
    typeof entry === "string" && entry.trim().length > 0 && Array.from(entry).length <= limit;
  for (const row of rows) {
    if (typeof row !== "object" || row === null) return;
    const { key, cwd, title, prompt, after = [], priority = "medium", kind } = row as Record<string, unknown>;
    if (typeof key !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(key) || seen.has(key) ||
        (cwd != null && !text(cwd, 4096)) || !text(title, 160) || !text(prompt, 12_000) ||
        !Array.isArray(after) || !after.every((item: unknown) => typeof item === "string") ||
        new Set(after).size !== after.length || !["highest", "high", "medium", "low"].includes(String(priority))) return;
    seen.add(key);
    proposals.push({ key, cwd: cwd ?? undefined, title, prompt, after, priority: priority as Task["priority"], kind: proposalTaskKind(kind) });
  }
  let mission: { name: string; purpose: string } | undefined;
  if (raw["mission"] != null) {
    if (typeof raw["mission"] !== "object") return;
    const { name, purpose } = raw["mission"] as Record<string, unknown>;
    if (!text(name, 100) || !text(purpose, 2000)) return;
    mission = { name, purpose };
  }
  const ordered: BotProposalRow[] = [];
  seen.clear();
  while (ordered.length < proposals.length) {
    const next = proposals.find((row) => !seen.has(row.key) && row.after.every((key) => seen.has(key)));
    if (next === undefined) return;
    seen.add(next.key);
    ordered.push(next);
  }
  return { requestId, mission, proposals: ordered };
}

export interface ArchivedMissionMember {
  id: string;
  missionId: string;
  missionName: string;
  missionPurpose: string;
  projectPath: string;
  status: "completed" | "cancelled" | "archived";
}

export interface TaskMissionHistory {
  archived: ArchivedMissionMember[];
  announced: string[];
  closed: string[];
  closingScopes: { botId: string; path: string; scopes: TailiiBotScope[] }[];
  proposals: { key: string; at: number; projectPath?: string; count?: number }[];
}
