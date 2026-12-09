import { tailiiBotScope } from "../tailiiBot/store.js";
import type { TaskMissionHistory } from "./missions.js";
import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProtocolDecodeError, requireArray, requireBoolean, requireObject, requireString, requireStringArray, type Raw } from "../protocol/common.js";
import {
  decodeTaskInfo, decodeTaskSettingsPatch, invalidTaskField,
  taskEnum, taskInteger, taskNonemptyString, taskOptional,
} from "../protocol/taskValues.js";
import { decodeTaskSchedule } from "../protocol/taskScheduleValues.js";
import type { StoredTaskSchedule } from "./scheduleTypes.js";
import { taskTitleFromPrompt } from "./text.js";
import { decodeTaskQueueSummary } from "../protocol/decodeTaskQueue.js";
import type { TaskNoticeState, TaskResultCount } from "./notifications.js";
import { defaultTaskKindSettings, defaultTaskSettings, TASK_CODEX_SANDBOXES, TASK_KINDS, type TaskKind, TASK_OPERATION_ORIGINS, type Task, type TaskCodexConversationPolicy, type TaskSettings } from "./types.js";

export function defaultTaskDirectory(home: string = os.homedir()): string {
  return path.join(home, ".tailii", "tasks");
}

function decodeStoredTask(entry: unknown, order: number): Task {
  // 以前の印（opsNormal。コマンドで作ったタスクを通常の承認でだけ動かす）は読み捨てる。設定はコマンドの操作の時点で確かめる。
  const { opsNormal: _legacyOpsNormal, returnedToReview: legacyReturnedToReview, ...raw } = requireObject(entry, "task");
  const id = taskNonemptyString(raw, "id");
  const prompt = requireString(raw, "prompt");
  // 古い台帳に無い任意の欄だけを補う。作業先と状態は開始に関わるので推測しない。
  const info = decodeTaskInfo({
    title: taskTitleFromPrompt(prompt),
    priority: "medium", order, execution: { method: "claude", permissionMode: "default" },
    createWorktree: false, dependsOn: [], confirmation: "none", attempt: 0,
    createdBy: "app", requestId: id,
    ...raw,
  });
  if (info.status === "queued" && prompt.trim() === "") invalidTaskField("prompt");
  const putRequests = taskOptional(raw, "putRequests", (obj, key) => requireArray(obj, key).map((item) => {
    const request = requireObject(item, key);
    return { origin: taskEnum(request, "origin", TASK_OPERATION_ORIGINS), requestId: taskNonemptyString(request, "requestId") };
  }));
  const removedDependencies = taskOptional(raw, "removedDependencies", (obj, key) => requireArray(obj, key).map((item) => {
    const dependency = requireObject(item, key);
    return {
      taskId: taskNonemptyString(dependency, "taskId"), title: requireString(dependency, "title"),
      result: taskEnum(dependency, "result", ["satisfied", "failed"] as const),
      worktreePath: taskOptional(dependency, "worktreePath", taskNonemptyString),
      previousWorktreePaths: taskOptional(dependency, "previousWorktreePaths", requireStringArray),
    };
  }));
  return {
    ...raw, ...info, prompt, retryCount: taskOptional(raw, "retryCount", taskInteger) ?? 0,
    putRequests, removedDependencies,
    opsCreated: taskOptional(raw, "opsCreated", requireBoolean),
    retryFromScratch: taskOptional(raw, "retryFromScratch", requireBoolean),
    reopenPermissionMode: taskOptional(raw, "reopenPermissionMode", taskNonemptyString),
    previousSessionIds: taskOptional(raw, "previousSessionIds", requireStringArray),
    previousWorktreePaths: taskOptional(raw, "previousWorktreePaths", requireStringArray),
    reopenWorktree: taskOptional(raw, "reopenWorktree", (obj, key) => {
      const plan = requireObject(obj[key], key);
      return { id: taskNonemptyString(plan, "id"), cwd: taskNonemptyString(plan, "cwd"),
        branch: taskNonemptyString(plan, "branch"), commit: taskNonemptyString(plan, "commit"),
        ...(plan["mergedTarget"] === undefined ? {} : { mergedTarget: taskEnum(plan, "mergedTarget", ["main", "worktree"] as const) }) };
    }),
    conversationCodexSandboxes: taskOptional(raw, "conversationCodexSandboxes", (obj, key) => {
      const sandboxes = requireObject(obj[key], key);
      return Object.fromEntries(Object.keys(sandboxes).map((id) => [id, sandboxes[id] === null ? null : taskEnum(sandboxes, id, TASK_CODEX_SANDBOXES)]));
    }),
    pendingDeliveryRecovery: taskOptional(raw, "pendingDeliveryRecovery", requireBoolean),
    resultCapturePending: taskOptional(raw, "resultCapturePending", requireBoolean),
    returnedToReviewWorktree: taskOptional(raw, "returnedToReviewWorktree", taskNonemptyString) ??
      (legacyReturnedToReview === true && info.status === "attention" && info.attention?.code === "self_review" ? info.worktreePath : undefined),
    returnedToHold: taskOptional(raw, "returnedToHold", requireBoolean),
    manualCompletionWorktree: raw["manualCompletionWorktree"] === null ? null : taskOptional(raw, "manualCompletionWorktree", taskNonemptyString),
    mergeDeliveryId: taskOptional(raw, "mergeDeliveryId", taskNonemptyString),
    mergeCheckpoint: taskOptional(raw, "mergeCheckpoint", (obj, key) => {
      const value = requireObject(obj[key], key);
      const location = requireObject(value.targetLocation, "targetLocation");
      const targetHead = taskNonemptyString(value, "targetHead");
      const sourceHead = taskNonemptyString(value, "sourceHead");
      if (![targetHead, sourceHead].every((head) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head))) invalidTaskField(key);
      return {
        target: taskNonemptyString(value, "target"), branch: taskNonemptyString(value, "branch"),
        targetHead, sourceHead,
        sourcePath: taskNonemptyString(value, "sourcePath"), repoRoot: taskNonemptyString(value, "repoRoot"),
        aheadCount: taskInteger(value, "aheadCount"),
        conflictCount: taskOptional(value, "conflictCount", taskInteger),
        conflictPaths: taskOptional(value, "conflictPaths", requireStringArray),
        targetLocation: { kind: taskEnum(location, "kind", ["main", "worktree", "none"]),
          path: taskOptional(location, "path", taskNonemptyString), name: taskOptional(location, "name", taskNonemptyString) },
      };
    }),
    mergeRequestIds: taskOptional(raw, "mergeRequestIds", requireStringArray),
    verifiedAttempt: taskOptional(raw, "verifiedAttempt", taskInteger),
    reviewApplied: taskOptional(raw, "reviewApplied", requireBoolean),
    reviewMayDelegate: taskOptional(raw, "reviewMayDelegate", requireBoolean),
    reviewIsGreeting: taskOptional(raw, "reviewIsGreeting", requireBoolean),
    reviewFallbackUsed: taskOptional(raw, "reviewFallbackUsed", requireBoolean),
    reviewWaitingForQuota: taskOptional(raw, "reviewWaitingForQuota", requireBoolean),
    reviewRetryAtMs: taskOptional(raw, "reviewRetryAtMs", taskInteger),
    reviewDeadlineMs: taskOptional(raw, "reviewDeadlineMs", taskInteger),
    reviewTimedOut: taskOptional(raw, "reviewTimedOut", requireBoolean),
    reviewJobId: taskOptional(raw, "reviewJobId", taskNonemptyString),
    reviewCardRequest: taskOptional(raw, "reviewCardRequest", (obj, key) => {
      const request = requireObject(obj[key], key);
      return {
        deliveryId: taskNonemptyString(request, "deliveryId"), attempt: taskInteger(request, "attempt"),
        sessionName: taskNonemptyString(request, "sessionName"), sessionId: taskNonemptyString(request, "sessionId"),
        completedTask: requireBoolean(request, "completedTask"),
        creating: requireBoolean(request, "creating"),
      };
    }),
    reviewCardRequestIds: taskOptional(raw, "reviewCardRequestIds", requireStringArray),
    reviewCardReopen: taskOptional(raw, "reviewCardReopen", requireBoolean),
    reviewCardDecisions: taskOptional(raw, "reviewCardDecisions", requireStringArray),
    reviewInstruction: taskOptional(raw, "reviewInstruction", requireString),
    reopenedInstructions: taskOptional(raw, "reopenedInstructions", requireString),
    userTurnAttempt: taskOptional(raw, "userTurnAttempt", taskInteger),
    launch: taskOptional(raw, "launch", (obj, key) => {
      const launch = requireObject(obj[key], key);
      return {
        phase: taskEnum(launch, "phase", ["starting", "started", "sent"] as const),
        generation: taskInteger(launch, "generation", 1), name: taskNonemptyString(launch, "name"),
        sendId: taskNonemptyString(launch, "sendId"), promptKind: taskEnum(launch, "promptKind", ["initial", "continue"] as const),
        requested: taskOptional(launch, "requested", requireBoolean), inputAtMs: taskOptional(launch, "inputAtMs", taskInteger),
        text: taskOptional(launch, "text", requireString), turnAttempt: taskOptional(launch, "turnAttempt", taskInteger),
        feedback: taskOptional(launch, "feedback", requireBoolean),
        codexUsageFailedAtMs: taskOptional(launch, "codexUsageFailedAtMs", taskInteger),
      };
    }),
  };
}

function decodeStoredList<T extends { id: string }>(
  value: unknown, skipped: number[], key: string, decode: (entry: unknown, index: number) => T,
): T[] {
  if (!Array.isArray(value)) return invalidTaskField(key);
  const ids = new Set<string>();
  return value.flatMap((entry, index) => {
    try {
      const task = decode(entry, index);
      if (ids.has(task.id)) invalidTaskField("id");
      ids.add(task.id);
      return [task];
    } catch (error) {
      if (!(error instanceof ProtocolDecodeError)) throw error;
      skipped.push(index + 1);
      return [];
    }
  });
}

export function decodeStoredTasks(value: unknown, skipped: number[]): Task[] {
  return decodeStoredList(value, skipped, "tasks", decodeStoredTask);
}

export function decodeStoredSchedules(value: unknown, skipped: number[]): StoredTaskSchedule[] {
  return decodeStoredList(value, skipped, "schedules", (entry) => {
    const raw = requireObject(entry, "schedule");
    const schedule = decodeTaskSchedule(raw);
    if (schedule.enabled !== (schedule.nextAtMs !== undefined) ||
        (schedule.createWorktree && schedule.project.kind !== "git")) return invalidTaskField("schedule");
    return {
      ...schedule,
      timeZone: taskOptional(raw, "timeZone", taskNonemptyString),
      activeTaskId: taskOptional(raw, "activeTaskId", taskNonemptyString),
      activeBotOccurrenceMs: taskOptional(raw, "activeBotOccurrenceMs", taskInteger),
      failureStopTaskId: taskOptional(raw, "failureStopTaskId", taskNonemptyString),
      putRequests: taskOptional(raw, "putRequests", requireStringArray),
    };
  });
}

/** 保存済みの種別の設定を 7 件にそろえる。新しい版が足した ID や欠けた ID で設定全体を捨てないため。 */
function normalizeStoredKinds(raw: Raw): Raw {
  const kinds = raw["kinds"];
  if (!Array.isArray(kinds)) return raw;
  const known = kinds.filter((entry): entry is Raw => typeof entry === "object" && entry !== null && !Array.isArray(entry) &&
    TASK_KINDS.includes((entry as Raw)["id"] as TaskKind));
  return { ...raw, kinds: defaultTaskKindSettings().map((entry) => known.find((row) => row["id"] === entry.id) ?? entry) };
}

function decodeStoredSettings(value: unknown): TaskSettings {
  const raw = normalizeStoredKinds(requireObject(value, "settings"));
  const validated = decodeTaskSettingsPatch(raw);
  // 既知の値を検証した上で元の値を保持する。設定を 1 欄だけ変えて保存しても拡張欄を落とさない。
  return { ...defaultTaskSettings(), ...validated, ...raw };
}

function decodeNoticeState(value: unknown): TaskNoticeState {
  const raw = requireObject(value, "notifications");
  function pairs<T extends string>(key: string, valid: (value: unknown) => value is T): [string, T][] {
    return requireArray(raw, key).map((pair) => {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !valid(pair[1])) {
        return invalidTaskField(key);
      }
      return [pair[0], pair[1]];
    });
  }
  return {
    seen: pairs("seen", (value): value is string => typeof value === "string"),
    pending: pairs("pending", (value): value is TaskResultCount => value === "completed" || value === "failed" || value === "cancelled"),
    usageAnnounced: requireBoolean(raw, "usageAnnounced"),
    announcedScheduleStops: taskOptional(raw, "announcedScheduleStops", requireStringArray),
    dailyPending: raw["dailyPending"] === undefined ? undefined : pairs("dailyPending",
      (value): value is TaskResultCount => value === "completed" || value === "failed" || value === "cancelled"),
    dailyAtMs: taskOptional(raw, "dailyAtMs", taskInteger),
    dailyMinute: taskOptional(raw, "dailyMinute", (obj, key) => taskInteger(obj, key, 0, 1439)),
    lastSummary: taskOptional(raw, "lastSummary", (obj, key) => decodeTaskQueueSummary(obj[key])),
  };
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** hub の排他を取った単一の所有者が、読み込みと更新を直列化して使う。 */
export class TaskStore {
  private readonly dir: string;
  private readonly log: (message: string) => void;

  constructor(options: { dir?: string; log?: (message: string) => void } = {}) {
    this.dir = options.dir ?? defaultTaskDirectory();
    this.log = options.log ?? ((message) => { process.stderr.write(`${message}\n`); });
  }

  async readTasks(): Promise<Task[]> {
    return await this.read("tasks.json", decodeStoredTasks, []);
  }

  async readArchivedCodexConversations(): Promise<Map<string, TaskCodexConversationPolicy>> {
    return this.read("codex-conversations.json", (value) => {
      const raw = requireObject(value, "codexConversations");
      return new Map(Object.keys(raw).map((id): [string, TaskCodexConversationPolicy] => {
        const record = requireObject(raw[id], "codexConversation");
        const kind = taskEnum(record, "kind", ["work", "review"] as const);
        const sandbox = taskOptional(record, "sandbox", (obj, key) => taskEnum(obj, key, TASK_CODEX_SANDBOXES));
        return [id, kind === "review" ? { kind } : { kind, sandbox }];
      }));
    }, new Map());
  }

  async writeArchivedCodexConversations(policies: ReadonlyMap<string, TaskCodexConversationPolicy>): Promise<void> {
    await this.write("codex-conversations.json", Object.fromEntries(policies));
  }

  async readMissions(): Promise<TaskMissionHistory> {
    return this.read("missions.json", (value) => {
      const raw = requireObject(value, "missions");
      return {
        archived: requireArray(raw, "archived").map((entry) => {
          const row = requireObject(entry, "archived");
          return { id: taskNonemptyString(row, "id"), missionId: taskNonemptyString(row, "missionId"),
            missionName: taskNonemptyString(row, "missionName"), missionPurpose: requireString(row, "missionPurpose"),
            projectPath: taskNonemptyString(row, "projectPath"), status: taskEnum(row, "status", ["completed", "cancelled", "archived"] as const) };
        }),
        announced: requireStringArray(raw, "announced"),
        closed: taskOptional(raw, "closed", requireStringArray) ?? [],
        closingScopes: taskOptional(raw, "closingScopes", (obj, key) => requireArray(obj, key).map((entry) => {
          const row = requireObject(entry, "closingScopes");
          return { botId: taskNonemptyString(row, "botId"), path: taskNonemptyString(row, "path"),
            scopes: requireArray(row, "scopes").map((scope) => {
              try { return tailiiBotScope(scope); } catch { return invalidTaskField("scopes"); }
            }) };
        })) ?? [],
        proposals: requireArray(raw, "proposals").map((value) => {
          const entry = requireObject(value, "proposal");
          return { key: taskNonemptyString(entry, "key"), at: taskInteger(entry, "at"),
            projectPath: taskOptional(entry, "projectPath", taskNonemptyString), count: taskOptional(entry, "count", taskInteger) };
        }),
      };
    }, { archived: [], announced: [], closed: [], closingScopes: [], proposals: [] });
  }

  async writeMissions(history: TaskMissionHistory): Promise<void> {
    await this.write("missions.json", history);
  }

  async readSchedules(): Promise<StoredTaskSchedule[]> {
    return await this.read("schedules.json", decodeStoredSchedules, []);
  }

  async readBotSchedules(botRoot: string, botId: string): Promise<StoredTaskSchedule[]> {
    const store = this.botScheduleStore(botRoot, botId);
    return (await store.readSchedules()).filter((schedule) => schedule.projectless && schedule.tailiiBotId === botId);
  }

  async writeBotSchedules(botRoot: string, botId: string, schedules: readonly StoredTaskSchedule[]): Promise<void> {
    await this.botScheduleStore(botRoot, botId).writeSchedules(schedules);
  }

  private botScheduleStore(botRoot: string, botId: string): TaskStore {
    if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(botId)) throw new Error("invalid_bot_id");
    return new TaskStore({ dir: path.join(botRoot, botId), log: this.log });
  }

  async writeSchedules(schedules: readonly StoredTaskSchedule[]): Promise<void> {
    await this.write("schedules.json", schedules);
  }

  async readSettings(): Promise<TaskSettings> {
    return await this.read("settings.json", decodeStoredSettings, defaultTaskSettings());
  }

  async writeTasks(tasks: readonly Task[]): Promise<void> {
    await this.write("tasks.json", tasks);
  }

  async writeSettings(settings: TaskSettings): Promise<void> {
    await this.write("settings.json", settings);
  }

  async readNoticeState(): Promise<TaskNoticeState | null> {
    return await this.read("notifications.json", decodeNoticeState, null);
  }

  async writeNoticeState(state: TaskNoticeState): Promise<void> {
    await this.write("notifications.json", state);
  }

  async isPaused(): Promise<boolean> {
    try {
      await fs.lstat(path.join(this.dir, "paused"));
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  async setPauseFile(paused: boolean): Promise<void> {
    const filename = path.join(this.dir, "paused");
    try {
      if (paused) {
        await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
        const file = await fs.open(filename, "wx", 0o600);
        await file.close();
      } else {
        await fs.unlink(filename);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== (paused ? "EEXIST" : "ENOENT")) throw error;
    }
  }

  async watchPause(onChange: () => void, onError: (error: Error) => void): Promise<() => void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dir, 0o700);
    const watcher = watch(this.dir, { persistent: false }, (_, file) => {
      if (file === null || file === "paused") onChange();
    });
    watcher.on("error", (error) => {
      watcher.close();
      onError(error);
    });
    return () => watcher.close();
  }

  private async read<T>(name: string, decode: (value: unknown, skipped: number[]) => T, fallback: T): Promise<T> {
    const file = path.join(this.dir, name);
    let json: string;
    try {
      json = await fs.readFile(file, "utf8");
    } catch (error) {
      if (missing(error)) return fallback;
      throw error;
    }
    const skipped: number[] = [];
    let value: T;
    try {
      value = decode(JSON.parse(json), skipped);
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ProtocolDecodeError)) throw error;
      const backup = `${file}.corrupt-${randomUUID()}`;
      // 退避できなければエラーを返し、壊れた原本を上書きさせない。
      await fs.rename(file, backup);
      this.log(`タスク管理の保存ファイルを退避 ${name} → ${path.basename(backup)}`);
      return fallback;
    }
    if (skipped.length > 0) {
      const backup = `${name}.corrupt-${randomUUID()}`;
      await this.writeText(backup, json);
      this.log(`タスク管理の原本を ${backup} に退避し、不正な ${skipped.length} 件を除外（配列内の位置: ${skipped.join(", ")}）`);
    }
    return value;
  }

  private async write(name: string, value: unknown): Promise<void> {
    await this.writeText(name, JSON.stringify(value) + "\n");
  }

  private async writeText(name: string, json: string): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dir, 0o700);
    const file = path.join(this.dir, name);
    const temporary = `${file}.tmp-${randomUUID()}`;
    const handle = await fs.open(temporary, "wx", 0o600);
    try {
      try {
        await handle.chmod(0o600);
        await handle.writeFile(json, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
