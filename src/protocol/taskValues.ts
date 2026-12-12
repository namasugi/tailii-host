import { failureNeedsAttention } from "../tasks/state.js";
import { validApiAgentConfig } from "../apiAgent/config.js";
import { API_AGENT_PERMISSION_MODES } from "../apiAgent/workerProtocol.js";
import { KNOWN_MODES } from "../shared/permissionMode.js";
import { decodeApiUsageCredential } from "./apiUsageCredentials.js";
import { taskTextPrefix } from "../tasks/text.js";
import { claudeApiModelPrice } from "../services/claudeApiDelegate.js";
import { OPENAI_TEXT_MODELS } from "../services/openaiApiDelegate.js";
import {
  TASK_CODEX_SANDBOXES, TASK_CONFIRMATIONS, TASK_NOTIFICATION_MODES, TASK_ORIGINS, TASK_OUTCOMES, TASK_PRIORITIES, TASK_STATUSES,
  TASK_KIND_INSTRUCTION_LIMIT, TASK_KINDS, TASK_PROMPT_APPENDIX_TEXT_LIMIT, TASK_PROMPT_TEMPLATE_LIMIT, TASK_PROMPT_TEMPLATE_NAME_LIMIT, TASK_WORKTREE_MODES,
  defaultTaskSettings, type TaskAutoMerge, type Task, type TaskExecution, type TaskInfo, type TaskKindSettings, type TaskProject, type TaskPromptAppendix,
  type TaskPromptAppendixSettings, type TaskReason, type TaskSettings,
} from "../tasks/types.js";
import {
  compact, ProtocolDecodeError, requireArray, requireBoolean, requireNumber, requireObject, requireString, requireStringArray, type Raw,
} from "./common.js";
import type { TaskDetail, TaskExecutionSelection, TaskPromptAppendixInput, TaskPutFields, TaskSettingsPatch, TaskSummary } from "./taskMessages.js";

export function invalidTaskField(key: string): never {
  throw new ProtocolDecodeError("missing-field", key);
}

export function taskInteger(raw: Raw, key: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const value = requireNumber(raw, key);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : invalidTaskField(key);
}

export function taskNonemptyString(raw: Raw, key: string): string {
  const value = requireString(raw, key);
  return value.trim() === "" ? invalidTaskField(key) : value;
}

export function taskExclusiveTag(raw: Raw, key: string): string {
  return taskNonemptyString(raw, key).trim().normalize("NFC");
}

export function taskEnum<T extends string>(raw: Raw, key: string, values: readonly T[]): T {
  const value = requireString(raw, key);
  if (!values.includes(value as T)) return invalidTaskField(key);
  return value as T;
}

export function taskOptional<T>(raw: Raw, key: string, read: (raw: Raw, key: string) => T): T | undefined {
  return raw[key] === undefined ? undefined : read(raw, key);
}

export function taskNullable<T>(read: (raw: Raw, key: string) => T): (raw: Raw, key: string) => T | null {
  return (raw, key) => raw[key] === null ? null : read(raw, key);
}

/** 前後の空白を除いた、空でない上限以内の文字列。 */
function taskTrimmedText(raw: Raw, key: string, limit: number): string {
  const value = requireString(raw, key).trim();
  return value === "" || [...value].length > limit ? invalidTaskField(key) : value;
}

function decodePromptAppendixSettings(raw: Raw, key: string): TaskPromptAppendixSettings {
  const value = requireObject(raw[key], key);
  const entries = requireArray(value, "templates");
  if (entries.length > TASK_PROMPT_TEMPLATE_LIMIT) return invalidTaskField("templates");
  const templates = entries.map((entry) => {
    const template = requireObject(entry, "templates");
    const id = taskNonemptyString(template, "id");
    if (id.length > 128) return invalidTaskField("id");
    return {
      id, name: taskTrimmedText(template, "name", TASK_PROMPT_TEMPLATE_NAME_LIMIT),
      text: taskTrimmedText(template, "text", TASK_PROMPT_APPENDIX_TEXT_LIMIT),
    };
  });
  if (new Set(templates.map(({ id }) => id)).size !== templates.length) return invalidTaskField("templates");
  const defaultTemplateId = taskNullable(taskNonemptyString)(value, "defaultTemplateId");
  if (defaultTemplateId !== null && !templates.some(({ id }) => id === defaultTemplateId)) return invalidTaskField("defaultTemplateId");
  return { templates, defaultTemplateId, appendToNewTasks: requireBoolean(value, "appendToNewTasks") };
}

/** 種別ごとの既定。7 つの ID を 1 件ずつ（重複・不足・未知の ID は不正）。 */
function decodeTaskKindSettings(raw: Raw, key: string): TaskKindSettings[] {
  const entries = requireArray(raw, key);
  const kinds = entries.map((entry) => {
    const value = requireObject(entry, key);
    const instruction = requireString(value, "instruction").trim();
    if ([...instruction].length > TASK_KIND_INSTRUCTION_LIMIT) return invalidTaskField("instruction");
    return compact({
      id: taskEnum(value, "id", TASK_KINDS), instruction,
      appendixTemplateId: taskOptional(value, "appendixTemplateId", taskNullable(taskNonemptyString)),
      presetId: taskOptional(value, "presetId", taskNonemptyString),
      createWorktree: taskOptional(value, "createWorktree", requireBoolean),
      confirmation: taskOptional(value, "confirmation", (obj, name) => taskEnum(obj, name, TASK_CONFIRMATIONS)),
      codexSandbox: taskOptional(value, "codexSandbox", (obj, name) => taskEnum(obj, name, TASK_CODEX_SANDBOXES)),
    });
  });
  if (kinds.length !== TASK_KINDS.length || new Set(kinds.map(({ id }) => id)).size !== kinds.length) return invalidTaskField(key);
  return kinds;
}

/** 種別の指示の写し。前後の空白を除いた 1〜4,000 コードポイント。 */
export function taskKindInstruction(raw: Raw, key: string): string {
  return taskTrimmedText(raw, key, TASK_KIND_INSTRUCTION_LIMIT);
}

export function taskKind(raw: Raw, key: string): typeof TASK_KINDS[number] {
  return taskEnum(raw, key, TASK_KINDS);
}

export function decodePromptAppendixInput(raw: Raw, key: string): TaskPromptAppendixInput {
  const value = requireObject(raw[key], key);
  const input = compact({
    text: taskOptional(value, "text", (obj, name) => taskTrimmedText(obj, name, TASK_PROMPT_APPENDIX_TEXT_LIMIT)),
    templateId: taskOptional(value, "templateId", taskNonemptyString),
  });
  return input.text === undefined && input.templateId === undefined ? invalidTaskField(key) : input;
}

export function decodeTaskPromptAppendix(raw: Raw, key: string): TaskPromptAppendix {
  const value = requireObject(raw[key], key);
  return compact({
    text: taskTrimmedText(value, "text", TASK_PROMPT_APPENDIX_TEXT_LIMIT),
    templateId: taskOptional(value, "templateId", taskNonemptyString),
  });
}

export function decodeTaskProject(value: unknown): TaskProject {
  const raw = requireObject(value, "project");
  return { path: taskNonemptyString(raw, "path"), kind: taskEnum(raw, "kind", ["git", "directory"]) };
}

export function decodeTaskReason(raw: Raw, key: string): TaskReason {
  const reason = requireObject(raw[key], key);
  const values = reason["values"] === undefined ? undefined : Object.fromEntries(
    Object.entries(requireObject(reason["values"], "values")).filter((entry): entry is [string, string | number | boolean] => {
      const value = entry[1];
      return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
    }),
  );
  return compact({ code: taskNonemptyString(reason, "code"), values });
}

export function decodeTaskExecution(value: unknown): TaskExecution {
  const raw = requireObject(value, "execution");
  const method = taskEnum(raw, "method", ["claude", "claude_api", "codex", "api_single"] as const);
  if (method !== "codex" && raw["codexSandbox"] !== undefined) return invalidTaskField("codexSandbox");
  if (method === "codex") {
    if (raw["budget"] !== undefined) return invalidTaskField("budget");
    if (raw["keySource"] !== undefined) return invalidTaskField("keySource");
    // モデル一覧の値は増えるので、文字列をそのまま保ち送信前に照合する。
    return compact({ method, model: taskOptional(raw, "model", taskNonemptyString),
      permissionMode: taskEnum(raw, "permissionMode", KNOWN_MODES),
      effort: taskOptional(raw, "effort", taskNonemptyString),
      codexSandbox: taskOptional(raw, "codexSandbox", (obj, key) => taskEnum(obj, key, TASK_CODEX_SANDBOXES)),
    });
  }
  const effort = taskOptional(raw, "effort", (obj, key) => taskEnum(obj, key, ["low", "medium", "high", "xhigh", "max"] as const));
  if (method === "claude_api") {
    const limits = requireObject(raw["budget"], "budget");
    const source = raw["keySource"] === undefined ? undefined : requireObject(raw["keySource"], "keySource");
    if (source?.["apiKey"] !== undefined) return invalidTaskField("keySource.apiKey");
    const keySource = decodeApiUsageCredential(source);
    const execution = compact({
      method, effort, keySource,
      model: taskNonemptyString(raw, "model"),
      permissionMode: taskEnum(raw, "permissionMode", API_AGENT_PERMISSION_MODES),
      budget: {
        turnUsd: requireNumber(limits, "turnUsd"), conversationUsd: requireNumber(limits, "conversationUsd"),
        maxTurns: taskInteger(limits, "maxTurns"),
      },
    });
    if (!validApiAgentConfig(execution)) return invalidTaskField("execution");
    return execution;
  }
  if (method === "api_single") {
    const provider = taskEnum(raw, "provider", ["claude", "openai"] as const);
    const model = taskNonemptyString(raw, "model");
    if (provider === "claude" ? claudeApiModelPrice(model) === undefined : !Object.hasOwn(OPENAI_TEXT_MODELS, model)) {
      return invalidTaskField("model");
    }
    const source = raw["keySource"] === undefined ? undefined : requireObject(raw["keySource"], "keySource");
    if (source?.["apiKey"] !== undefined || raw["budget"] !== undefined || effort !== undefined) return invalidTaskField("execution");
    return compact({ method, provider, model, permissionMode: taskEnum(raw, "permissionMode", ["default"] as const),
      budgetCents: taskInteger(raw, "budgetCents", 1, 500), keySource: decodeApiUsageCredential(source) });
  }
  if (raw["budget"] !== undefined) return invalidTaskField("budget");
  if (raw["keySource"] !== undefined) return invalidTaskField("keySource");
  return compact({ method, effort, model: taskOptional(raw, "model", taskNonemptyString),
    permissionMode: taskEnum(raw, "permissionMode", KNOWN_MODES) });
}

function decodeManager(raw: Raw, key: string) {
  const value = requireObject(raw[key], key);
  return compact({
    enabled: requireBoolean(value, "enabled"),
    presetId: taskOptional(value, "presetId", taskNonemptyString),
    fallbackPresetId: taskOptional(value, "fallbackPresetId", taskNonemptyString),
    authority: taskEnum(value, "authority", ["propose", "delegate"] as const),
    whenUnavailable: taskEnum(value, "whenUnavailable", ["self", "pass", "wait"] as const),
    external: taskOptional(value, "external", requireBoolean),
    memo: taskOptional(value, "memo", (item, name) => taskTextPrefix(requireString(item, name), 2_000)),
  });
}

export function decodeAutoMerge(raw: Raw, key: string): TaskAutoMerge {
  const value = requireObject(raw[key], key);
  return {
    enabled: requireBoolean(value, "enabled"),
    onConflict: taskEnum(value, "onConflict", ["stop", "resolve"]),
    method: taskEnum(value, "method", ["merge", "squash"]),
    endAfter: requireBoolean(value, "endAfter"),
  };
}

export function decodeTaskSettingsPatch(raw: Raw): Omit<TaskSettingsPatch, "assignment"> {
  return compact({
    supportsTaskCodexSandbox: taskOptional(raw, "supportsTaskCodexSandbox", requireBoolean),
    projectReviewCards: taskOptional(raw, "projectReviewCards", (obj, key) => {
      const value = requireObject(obj[key], key);
      return { projectPath: taskNonemptyString(value, "projectPath"), reviewCards: taskNullable(requireBoolean)(value, "reviewCards") };
    }),
    projectAutoMerge: taskOptional(raw, "projectAutoMerge", (obj, key) => {
      const value = requireObject(obj[key], key);
      return { projectPath: taskNonemptyString(value, "projectPath"), autoMerge: taskNullable(decodeAutoMerge)(value, "autoMerge") };
    }),
    projectConfirmation: taskOptional(raw, "projectConfirmation", (obj, key) => {
      const value = requireObject(obj[key], key);
      return {
        projectPath: taskNonemptyString(value, "projectPath"),
        confirmation: taskNullable((item, name) => taskEnum(item, name, TASK_CONFIRMATIONS))(value, "confirmation"),
      };
    }),
    globalLimit: taskOptional(raw, "globalLimit", (obj, key) => taskInteger(obj, key, 1)),
    globalLimitMode: taskOptional(raw, "globalLimitMode", (obj, key) => taskEnum(obj, key, ["manual", "auto"])),
    minPlanRemainingPercent: taskOptional(raw, "minPlanRemainingPercent", (obj, key) => taskInteger(obj, key, 0, 100)),
    dailyBudgetUsd: taskOptional(raw, "dailyBudgetUsd", (obj, key) => {
      const amount = requireNumber(obj, key);
      return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000 ? amount : invalidTaskField(key);
    }),
    dailySummaryMinute: taskOptional(raw, "dailySummaryMinute", taskNullable((obj, key) => taskInteger(obj, key, 0, 1439))),
    manager: taskOptional(raw, "manager", decodeManager),
    defaultProjectLimit: taskOptional(raw, "defaultProjectLimit", (obj, key) => taskInteger(obj, key, 1)),
    defaultWorktreeMode: taskOptional(raw, "defaultWorktreeMode", (obj, key) => taskEnum(obj, key, TASK_WORKTREE_MODES)),
    projectOverrides: taskOptional(raw, "projectOverrides", (obj, key) => requireArray(obj, key).map((entry) => {
      const override = requireObject(entry, key);
      return compact({
        projectPath: taskNonemptyString(override, "projectPath"),
        limit: taskOptional(override, "limit", (item, name) => taskInteger(item, name, 1)),
        defaultPresetId: taskOptional(override, "defaultPresetId", taskNonemptyString),
        reviewCards: taskOptional(override, "reviewCards", requireBoolean),
        autoMerge: taskOptional(override, "autoMerge", decodeAutoMerge),
        defaultConfirmation: taskOptional(override, "defaultConfirmation", (item, name) => taskEnum(item, name, TASK_CONFIRMATIONS)),
        manager: taskOptional(override, "manager", decodeManager),
        tailiiBotId: taskOptional(override, "tailiiBotId", taskNullable(taskNonemptyString)),
      });
    })),
    presets: taskOptional(raw, "presets", (obj, key) => requireArray(obj, key).map((entry) => {
      const preset = requireObject(entry, key);
      return {
        id: taskNonemptyString(preset, "id"), name: taskNonemptyString(preset, "name"),
        execution: decodeTaskExecution(preset["execution"]),
      };
    })),
    defaultPresetId: taskOptional(raw, "defaultPresetId", taskNullable(taskNonemptyString)),
    notificationMode: taskOptional(raw, "notificationMode", (obj, key) => taskEnum(obj, key, TASK_NOTIFICATION_MODES)),
    notifyWhenQueueEnds: taskOptional(raw, "notifyWhenQueueEnds", requireBoolean),
    retryLimit: taskOptional(raw, "retryLimit", (obj, key) => taskInteger(obj, key, 0, 5)),
    countManualSessions: taskOptional(raw, "countManualSessions", requireBoolean),
    yieldAttentionSlots: taskOptional(raw, "yieldAttentionSlots", requireBoolean),
    attentionTimeoutMs: taskOptional(raw, "attentionTimeoutMs", (obj, key) => taskInteger(obj, key, 1)),
    paused: taskOptional(raw, "paused", requireBoolean),
    opsApprovalBypass: taskOptional(raw, "opsApprovalBypass", requireBoolean),
    promptAppendix: taskOptional(raw, "promptAppendix", decodePromptAppendixSettings),
    kinds: taskOptional(raw, "kinds", decodeTaskKindSettings),
  });
}

export function decodeTaskSettings(value: unknown): TaskSettings {
  const raw = requireObject(value, "settings");
  const defaults = defaultTaskSettings();
  // 旧 hub で省略される欄は、無いことが未対応の印になるので既定値で補わない。
  const { promptAppendix: _promptAppendix, kinds: _kinds, defaultWorktreeMode: _defaultWorktreeMode,
    opsApprovalBypass: _opsApprovalBypass, ...required } = defaults;
  for (const key of Object.keys(required)) if (raw[key] === undefined) invalidTaskField(key);
  const { supportsTaskCodexSandbox: _supportsTaskCodexSandbox, projectConfirmation: _projectConfirmation, projectAutoMerge: _projectAutoMerge, projectReviewCards: _projectReviewCards,
    ...settings } = decodeTaskSettingsPatch(raw);
  return compact({ ...required, ...settings,
    supportsProjectConfirmation: taskOptional(raw, "supportsProjectConfirmation", requireBoolean) });
}

export function decodeTaskExecutionSelection(raw: Raw): TaskExecutionSelection {
  return compact({
    presetId: taskOptional(raw, "presetId", taskNonemptyString),
    execution: taskOptional(raw, "execution", (obj, key) => decodeTaskExecution(obj[key])),
    supportsTaskCodexSandbox: taskOptional(raw, "supportsTaskCodexSandbox", requireBoolean),
  });
}

export function decodeTaskPutFields(value: unknown): TaskPutFields {
  const raw = requireObject(value, "task");
  return compact({
    reviewCards: taskOptional(raw, "reviewCards", taskNullable(requireBoolean)),
    autoMerge: taskOptional(raw, "autoMerge", taskNullable((obj, key) =>
      typeof obj[key] === "boolean" ? requireBoolean(obj, key) : decodeAutoMerge(obj, key))),
    title: taskOptional(raw, "title", taskNullable(requireString)),
    prompt: taskOptional(raw, "prompt", requireString),
    cwd: taskOptional(raw, "cwd", taskNonemptyString),
    priority: taskOptional(raw, "priority", (obj, key) => taskEnum(obj, key, TASK_PRIORITIES)),
    ...decodeTaskExecutionSelection(raw),
    executionBotId: taskOptional(raw, "executionBotId", taskNullable(taskNonemptyString)),
    createWorktree: taskOptional(raw, "createWorktree", requireBoolean),
    inheritWorktreeFrom: taskOptional(raw, "inheritWorktreeFrom", taskNullable(taskNonemptyString)),
    dependsOn: taskOptional(raw, "dependsOn", requireStringArray),
    exclusiveTag: taskOptional(raw, "exclusiveTag", taskNullable(taskExclusiveTag)),
    notBeforeMs: taskOptional(raw, "notBeforeMs", taskNullable(taskInteger)),
    notifyOnCompletion: taskOptional(raw, "notifyOnCompletion", taskNullable(requireBoolean)),
    confirmation: taskOptional(raw, "confirmation", (obj, key) => taskEnum(obj, key, TASK_CONFIRMATIONS)),
    verificationPresetId: taskOptional(raw, "verificationPresetId", taskNullable(taskNonemptyString)),
    missionId: taskOptional(raw, "missionId", taskNullable(taskNonemptyString)),
    promptAppendix: taskOptional(raw, "promptAppendix", taskNullable(decodePromptAppendixInput)),
    kind: taskOptional(raw, "kind", taskNullable(taskKind)),
    kindInstruction: taskOptional(raw, "kindInstruction", taskNullable(taskKindInstruction)),
  });
}

export function decodeTaskInfo(raw: Raw): TaskInfo {
  return compact({
    id: taskNonemptyString(raw, "id"), title: requireString(raw, "title"), cwd: taskNonemptyString(raw, "cwd"),
    project: decodeTaskProject(raw["project"]),
    priority: taskEnum(raw, "priority", TASK_PRIORITIES), order: taskInteger(raw, "order"),
    execution: decodeTaskExecution(raw["execution"]), executionBotId: taskOptional(raw, "executionBotId", taskNonemptyString),
    createWorktree: requireBoolean(raw, "createWorktree"),
    reviewCards: taskOptional(raw, "reviewCards", requireBoolean),
    autoMerge: taskOptional(raw, "autoMerge", decodeAutoMerge),
    confirmedAtMs: taskOptional(raw, "confirmedAtMs", taskInteger),
    confirmedBy: taskOptional(raw, "confirmedBy", (obj, key) => taskEnum(obj, key, ["self", "manager"])),
    mergeFailureCompletedAtMs: taskOptional(raw, "mergeFailureCompletedAtMs", taskInteger),
    inheritWorktreeFrom: taskOptional(raw, "inheritWorktreeFrom", taskNullable(taskNonemptyString)),
    worktreePath: taskOptional(raw, "worktreePath", taskNonemptyString),
    worktreePresent: taskOptional(raw, "worktreePresent", requireBoolean),
    dependsOn: requireStringArray(raw, "dependsOn"), notBeforeMs: taskOptional(raw, "notBeforeMs", taskInteger),
    exclusiveTag: taskOptional(raw, "exclusiveTag", taskExclusiveTag),
    notifyOnCompletion: taskOptional(raw, "notifyOnCompletion", requireBoolean),
    confirmation: taskEnum(raw, "confirmation", TASK_CONFIRMATIONS), status: taskEnum(raw, "status", TASK_STATUSES),
    reason: taskOptional(raw, "reason", decodeTaskReason),
    attention: taskOptional(raw, "attention", (obj, key) => {
      const attention = requireObject(obj[key], key);
      return { code: taskNonemptyString(attention, "code"), sinceMs: taskInteger(attention, "sinceMs") };
    }),
    startNow: taskOptional(raw, "startNow", requireBoolean), attempt: taskInteger(raw, "attempt"),
    lastFailure: taskOptional(raw, "lastFailure", (obj, key) => {
      const failure = requireObject(obj[key], key);
      return { code: taskNonemptyString(failure, "code"), attempt: taskInteger(failure, "attempt"), atMs: taskInteger(failure, "atMs") };
    }),
    sessionName: taskOptional(raw, "sessionName", taskNonemptyString), sessionId: taskOptional(raw, "sessionId", taskNonemptyString),
    createdAtMs: taskInteger(raw, "createdAtMs"), startedAtMs: taskOptional(raw, "startedAtMs", taskInteger),
    endedAtMs: taskOptional(raw, "endedAtMs", taskInteger), outcome: taskOptional(raw, "outcome", (obj, key) => taskEnum(obj, key, TASK_OUTCOMES)),
    createdBy: taskEnum(raw, "createdBy", TASK_ORIGINS), requestId: taskNonemptyString(raw, "requestId"),
    scheduleId: taskOptional(raw, "scheduleId", taskNonemptyString),
    scheduleOccurrenceMs: taskOptional(raw, "scheduleOccurrenceMs", taskInteger),
    verificationPresetId: taskOptional(raw, "verificationPresetId", taskNonemptyString),
    reviewRounds: taskOptional(raw, "reviewRounds", taskInteger),
    reviewNote: taskOptional(raw, "reviewNote", requireString),
    reviewHistory: taskOptional(raw, "reviewHistory", (obj, key) => requireArray(obj, key).map((item) => {
      const entry = requireObject(item, key);
      return compact({
        atMs: taskInteger(entry, "atMs"), attempt: taskInteger(entry, "attempt"),
        by: taskEnum(entry, "by", ["bot", "verifier", "manager", "user"] as const),
        name: taskOptional(entry, "name", taskNonemptyString),
        verdict: taskOptional(entry, "verdict", (row, name) => taskEnum(row, name, ["pass", "redo", "ask"] as const)),
        note: requireString(entry, "note"),
      });
    })),
    reviewKind: taskOptional(raw, "reviewKind", (obj, key) => taskEnum(obj, key, ["manager", "verifier"] as const)),
    reviewPending: taskOptional(raw, "reviewPending", requireBoolean),
    reviewTaskIds: taskOptional(raw, "reviewTaskIds", requireStringArray),
    reviewOrigin: taskOptional(raw, "reviewOrigin", taskNonemptyString),
    missionId: taskOptional(raw, "missionId", taskNonemptyString),
    missionName: taskOptional(raw, "missionName", taskNonemptyString),
    missionClosed: taskOptional(raw, "missionClosed", requireBoolean),
    proposedByBotId: taskOptional(raw, "proposedByBotId", taskNonemptyString),
    proposedByBotName: taskOptional(raw, "proposedByBotName", taskNonemptyString),
    proposalConversationId: taskOptional(raw, "proposalConversationId", taskNonemptyString),
    reviewBotId: taskOptional(raw, "reviewBotId", taskNonemptyString),
    reviewBotName: taskOptional(raw, "reviewBotName", taskNonemptyString),
    crossProjectDependencyIds: taskOptional(raw, "crossProjectDependencyIds", requireStringArray),
    promptAppendix: taskOptional(raw, "promptAppendix", decodeTaskPromptAppendix),
    kind: taskOptional(raw, "kind", taskKind),
    kindInstruction: taskOptional(raw, "kindInstruction", taskKindInstruction),
    result: taskOptional(raw, "result", (obj, key) => {
      const value = requireObject(obj[key], key);
      return compact({
        merge: taskOptional(value, "merge", (result, name) => {
          const merge = requireObject(result[name], name);
          return compact({ target: taskNonemptyString(merge, "target"), aheadCount: taskInteger(merge, "aheadCount"),
            busy: taskOptional(merge, "busy", taskNonemptyString),
            state: taskOptional(merge, "state", (obj, key) => taskEnum(obj, key, ["queued", "running", "merged", "failed"] as const)),
            canQueue: taskOptional(merge, "canQueue", requireBoolean), error: taskOptional(merge, "error", requireString),
            auto: taskOptional(merge, "auto", requireBoolean),
            targetPath: taskOptional(merge, "targetPath", taskNonemptyString),
            targetName: taskOptional(merge, "targetName", taskNonemptyString),
            paths: taskOptional(merge, "paths", requireStringArray),
            pathCount: taskOptional(merge, "pathCount", taskInteger),
            commit: taskOptional(merge, "commit", taskNonemptyString),
            commitCount: taskOptional(merge, "commitCount", taskInteger),
            mergedAtMs: taskOptional(merge, "mergedAtMs", taskInteger),
            endedAtMs: taskOptional(merge, "endedAtMs", taskInteger),
            resolvedPaths: taskOptional(merge, "resolvedPaths", requireStringArray),
            resolvedCount: taskOptional(merge, "resolvedCount", taskInteger),
          });
        }),
        replyPreview: taskOptional(value, "replyPreview", requireString),
        replyText: taskOptional(value, "replyText", requireString),
        git: taskOptional(value, "git", (result, name) => {
          const git = requireObject(result[name], name);
          return { uncommitted: taskInteger(git, "uncommitted"), unmergedCommits: taskInteger(git, "unmergedCommits") };
        }),
        costUsd: taskOptional(value, "costUsd", (result, name) => {
          const amount = requireNumber(result, name);
          return Number.isFinite(amount) && amount >= 0 ? amount : invalidTaskField(name);
        }),
        unconfirmedCosts: taskOptional(value, "unconfirmedCosts", taskInteger),
      });
    }),
  });
}

export const TASK_PROMPT_PREVIEW_LENGTH = 160;

export function summarizeTask(task: Task): TaskSummary {
  const promptPreview = taskTextPrefix(task.prompt, TASK_PROMPT_PREVIEW_LENGTH);
  const info = decodeTaskInfo(requireObject(task, "task"));
  if (task.reviewKind !== undefined && task.reviewApplied !== true) info.reviewPending = true;
  if (info.result !== undefined) delete info.result.replyText;
  // 履歴は詳細でだけ読む。一覧の行を重くしない。
  delete info.reviewHistory;
  return {
    ...info,
    ...(failureNeedsAttention(task) ? { failureNeedsAttention: true } : {}),
    promptPreview, promptTruncated: promptPreview.length < task.prompt.length,
  };
}

export function describeTask(task: Task): TaskDetail {
  return { ...decodeTaskInfo(requireObject(task, "task")),
    ...(failureNeedsAttention(task) ? { failureNeedsAttention: true } : {}),
    ...(task.reviewKind !== undefined && task.reviewApplied !== true ? { reviewPending: true } : {}), prompt: task.prompt };
}
