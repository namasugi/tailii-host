import { ProtocolDecodeError, requireObject } from "../protocol/common.js";
import type { TaskExecutionSelection, TaskPromptAppendixInput, TaskPutFields, TaskSettingsPatch } from "../protocol/taskMessages.js";
import { decodeTaskExecutionSelection, decodeTaskSettingsPatch } from "../protocol/taskValues.js";
import { wouldIntroduceTaskCycle } from "./dependencies.js";
import { needsTaskSessionRecovery, taskProjectLimit } from "./scheduler.js";
import { hasUnconfirmedTaskDelivery } from "./state.js";
import { taskTitleFromPrompt } from "./text.js";
import {
  defaultTaskPromptAppendixSettings, type Task, type TaskExecution, type TaskOperationContext, type TaskProject, type TaskPromptAppendix,
  type TaskSettings,
} from "./types.js";
import { isManagerFallback, managerFor } from "./reviews.js";

export type TaskReply<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

function preserveCodexSandbox(previous: TaskExecution | undefined, execution: TaskExecution, supportsTaskCodexSandbox?: boolean): TaskExecution {
  if (supportsTaskCodexSandbox !== true && previous?.method === "codex" && previous.codexSandbox !== undefined &&
      execution.method === "codex" && execution.codexSandbox === undefined) {
    return { ...execution, codexSandbox: previous.codexSandbox };
  }
  return execution;
}

export function executionForTask(
  selection: TaskExecutionSelection, project: TaskProject, settings: TaskSettings, previous?: TaskExecution,
): TaskReply<{ execution: TaskExecution }> {
  let clean: TaskExecutionSelection;
  try {
    clean = decodeTaskExecutionSelection(requireObject(selection, "task"));
  } catch (error) {
    if (error instanceof ProtocolDecodeError) return { ok: false, error: "invalid_task" };
    throw error;
  }
  if (clean.presetId !== undefined && clean.execution !== undefined) return { ok: false, error: "invalid_task" };
  if (clean.execution !== undefined) {
    return { ok: true, execution: preserveCodexSandbox(previous, clean.execution, clean.supportsTaskCodexSandbox) };
  }
  if (clean.presetId === undefined && previous !== undefined) return { ok: true, execution: previous };
  const presetId = clean.presetId ?? settings.projectOverrides.find((entry) => entry.projectPath === project.path)?.defaultPresetId ?? settings.defaultPresetId;
  if (presetId === null) return { ok: true, execution: { method: "claude", permissionMode: "default" } };
  const preset = settings.presets.find((entry) => entry.id === presetId);
  if (preset === undefined) return { ok: false, error: "preset_not_found" };
  return { ok: true, execution: decodeTaskExecutionSelection({ execution: preset.execution }).execution! };
}

/**
 * 末尾に付ける文言を決める。省略した新規は設定の規定メッセージ、省略した編集は今の値、`null` は付けない。
 * テンプレートは選んだ時点の文言を写す。
 */
export function resolveTaskPromptAppendix(
  input: TaskPromptAppendixInput | null | undefined, previous: TaskPromptAppendix | undefined, isNew: boolean, settings: TaskSettings,
): TaskReply<{ appendix: TaskPromptAppendix | undefined }> {
  const config = settings.promptAppendix ?? defaultTaskPromptAppendixSettings();
  if (input === null) return { ok: true, appendix: undefined };
  if (input === undefined) {
    if (!isNew) return { ok: true, appendix: previous };
    const template = config.appendToNewTasks ? config.templates.find(({ id }) => id === config.defaultTemplateId) : undefined;
    return { ok: true, appendix: template === undefined ? undefined : { text: template.text, templateId: template.id } };
  }
  if (input.text !== undefined) {
    return { ok: true, appendix: { text: input.text, ...(input.templateId === undefined ? {} : { templateId: input.templateId }) } };
  }
  const template = config.templates.find(({ id }) => id === input.templateId);
  if (template === undefined) return { ok: false, error: "prompt_template_not_found" };
  return { ok: true, appendix: { text: template.text, templateId: template.id } };
}

/** 同じプロジェクト・優先度の並びの末尾。`excludeId` のタスク自身は数えない。 */
export function nextTaskOrder(tasks: readonly Task[], projectPath: string, priority: Task["priority"], excludeId?: string): number {
  return tasks.reduce((max, task) => task.id !== excludeId && task.project.path === projectPath && task.priority === priority
    ? Math.max(max, task.order + 1) : max, 0);
}

export function prepareTaskPut(input: {
  fields: TaskPutFields;
  draft?: boolean;
  previous?: Task;
  previousExecution?: TaskExecution;
  id: string;
  context: TaskOperationContext;
  tasks: readonly Task[];
  settings: TaskSettings;
  project: TaskProject;
  cwd: string;
  nowMs: number;
  managerAvailable?: boolean;
}): TaskReply<{ task: Task }> {
  const { fields, previous, id, context, tasks, settings, project, cwd, nowMs } = input;
  if (input.draft === true && previous !== undefined && previous.status !== "draft") return { ok: false, error: "invalid_state" };
  const exclusiveTag = fields.exclusiveTag === null ? undefined : fields.exclusiveTag ?? previous?.exclusiveTag;
  if (previous !== undefined && exclusiveTag !== previous.exclusiveTag &&
      (needsTaskSessionRecovery(previous) || hasUnconfirmedTaskDelivery(previous))) {
    return { ok: false, error: "invalid_state" };
  }
  const draft = input.draft ?? previous?.status === "draft";
  const prompt = fields.prompt ?? previous?.prompt;
  if (prompt === undefined || (!draft && prompt.trim() === "")) return { ok: false, error: "invalid_task" };
  const resolved = executionForTask(fields, project, settings, previous?.execution ?? input.previousExecution);
  if (!resolved.ok) return resolved;
  const appendix = resolveTaskPromptAppendix(fields.promptAppendix, previous?.promptAppendix, previous === undefined, settings);
  if (!appendix.ok) return appendix;
  let conversationCodexSandboxes = previous?.conversationCodexSandboxes;
  if (previous?.sessionId !== undefined && previous.execution.method === "codex" && resolved.execution.method === "codex" &&
      previous.execution.codexSandbox !== resolved.execution.codexSandbox && conversationCodexSandboxes !== undefined &&
      Object.hasOwn(conversationCodexSandboxes, previous.sessionId)) {
    const { [previous.sessionId]: _previousSandbox, ...saved } = conversationCodexSandboxes;
    conversationCodexSandboxes = Object.keys(saved).length > 0 ? saved : undefined;
  }

  const sameProject = previous?.project.path === project.path;
  if (previous?.reopenWorktree !== undefined && (!sameProject || resolved.execution.method !== previous.execution.method)) {
    return { ok: false, error: "invalid_state" };
  }
  if (previous !== undefined && !sameProject && tasks.some((task) => task.dependsOn.includes(id))) {
    return { ok: false, error: "invalid_dependency" };
  }
  const missionId = !sameProject && previous !== undefined || fields.missionId === null
    ? undefined : fields.missionId ?? previous?.missionId;
  const missionChanged = missionId !== previous?.missionId;
  if (missionChanged && previous?.missionId !== undefined && (tasks.some((task) =>
      task.project.path !== project.path && task.dependsOn.includes(id)) ||
      previous.crossProjectDependencyIds?.some((key) =>
        (fields.dependsOn ?? previous.dependsOn).includes(key) && !tasks.some((task) => task.id === key)))) return { ok: false, error: "invalid_dependency" };
  const mission = missionId === undefined ? undefined : tasks.find((task) => task.missionId === missionId);
  const dependsOn = [...(fields.dependsOn ?? previous?.dependsOn ?? [])];
  if (wouldIntroduceTaskCycle(tasks, id, dependsOn)) return { ok: false, error: "dependency_cycle" };
  if (new Set(dependsOn).size !== dependsOn.length) return { ok: false, error: "invalid_dependency" };
  const removedDependencies = sameProject ? previous?.removedDependencies?.filter((entry) => dependsOn.includes(entry.taskId)) : undefined;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const removedById = new Map(removedDependencies?.map((entry) => [entry.taskId, entry]));
  const worktreeCandidates: string[] = [];
  for (const dependencyId of dependsOn) {
    const dependency = byId.get(dependencyId);
    const removed = removedById.get(dependencyId);
    if (dependency !== undefined ? dependency.project.path !== project.path &&
        (missionId === undefined || dependency.missionId !== missionId) : removed === undefined) {
      return { ok: false, error: "invalid_dependency" };
    }
    if (dependency !== undefined && dependency.project.path !== project.path) continue;
    if (dependency?.createWorktree || dependency?.inheritWorktreeFrom != null || dependency?.worktreePath !== undefined ||
        removed?.worktreePath !== undefined) worktreeCandidates.push(dependencyId);
  }
  const inheritWorktreeFrom = fields.inheritWorktreeFrom === undefined
    ? (worktreeCandidates.length === 1 ? worktreeCandidates[0] : undefined) : fields.inheritWorktreeFrom;
  if (typeof inheritWorktreeFrom === "string" && (!dependsOn.includes(inheritWorktreeFrom) ||
      (byId.has(inheritWorktreeFrom) && byId.get(inheritWorktreeFrom)!.project.path !== project.path))) return { ok: false, error: "invalid_dependency" };
  const single = resolved.execution.method === "api_single";
  if (single && (fields.createWorktree === true || typeof fields.inheritWorktreeFrom === "string")) {
    return { ok: false, error: "invalid_task" };
  }
  const createWorktree = !single && (fields.createWorktree ?? (sameProject ? previous?.createWorktree : undefined) ??
    (project.kind === "git" && taskProjectLimit(project, settings) >= 2));
  if (project.kind === "directory" && (createWorktree || typeof inheritWorktreeFrom === "string")) {
    return { ok: false, error: "invalid_task" };
  }

  const priority = fields.priority ?? previous?.priority ?? "medium";
  // 下書きを登録したときは、作った時点の並びを使わず、登録した時点の末尾に入れる。
  const registering = previous?.status === "draft" && !draft;
  const order = sameProject && priority === previous?.priority && !registering
    ? previous.order : nextTaskOrder(tasks, project.path, priority, id);
  const previousStatus = previous?.status === "draft" ? undefined : previous?.status;
  const verificationPresetId = fields.verificationPresetId === null ? undefined : fields.verificationPresetId ?? previous?.verificationPresetId;
  if (verificationPresetId !== undefined && (fields.verificationPresetId !== undefined || resolved.execution.method !== previous?.execution.method) && !settings.presets.some((preset) =>
    preset.id === verificationPresetId && preset.execution.method !== "api_single" &&
    preset.execution.method !== resolved.execution.method)) return { ok: false, error: "verification_preset_invalid" };
  const managerAvailable = input.managerAvailable ?? (managerFor(settings, project.path)?.enabled ||
    settings.projectOverrides.some((entry) => entry.projectPath === project.path && entry.tailiiBotId != null));
  const confirmation = fields.confirmation ?? (previous?.confirmation === "manager" && input.managerAvailable === false
    ? "self" : previous?.confirmation) ?? (managerAvailable ? "manager" : "none");
  return { ok: true, task: {
    ...previous,
    id, cwd, project, prompt, promptAppendix: appendix.appendix, priority, order, execution: resolved.execution, createWorktree,
    conversationCodexSandboxes,
    inheritWorktreeFrom: single ? undefined : inheritWorktreeFrom,
    title: fields.title === null ? taskTitleFromPrompt(prompt) : fields.title ?? previous?.title ?? taskTitleFromPrompt(prompt),
    dependsOn, removedDependencies, verificationPresetId, missionId,
    missionName: mission?.missionName, missionPurpose: mission?.missionPurpose,
    missionClosed: missionChanged ? undefined : previous?.missionClosed,
    crossProjectDependencyIds: dependsOn.filter((key) => byId.has(key) ? byId.get(key)!.project.path !== project.path
      : previous?.crossProjectDependencyIds?.includes(key) === true),
    exclusiveTag,
    notBeforeMs: fields.notBeforeMs === null ? undefined : fields.notBeforeMs ?? previous?.notBeforeMs,
    notifyOnCompletion: fields.notifyOnCompletion === null ? undefined : fields.notifyOnCompletion ?? previous?.notifyOnCompletion,
    confirmation,
    status: draft ? "draft" : previousStatus ?? "queued",
    createdAtMs: previous?.createdAtMs ?? nowMs,
    attempt: previous?.attempt ?? 0,
    retryCount: previous?.retryCount ?? 0,
    createdBy: previous?.createdBy ?? (context.origin === "tailii-bot" ? "manager" : context.origin),
    requestId: previous?.requestId ?? context.requestId,
    putRequests: previous === undefined ? undefined : [...previous.putRequests ?? [], { ...context }],
  } };
}

function extraFields(value: object | undefined, known: readonly string[]): object {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !known.includes(key)));
}

function preserveExecutionExtras(previous: TaskExecution, execution: TaskExecution): TaskExecution {
  if (previous.method !== execution.method) return execution;
  const extras = extraFields(previous, ["method", "model", "permissionMode", "effort", "budget", "keySource", "codexSandbox"]);
  if (previous.method === "claude_api" && execution.method === "claude_api") {
    const keySource = execution.keySource;
    return {
      ...extras, ...execution,
      budget: { ...previous.budget, ...execution.budget },
      ...(keySource !== undefined && previous.keySource?.mode === keySource.mode ? {
        keySource: { ...extraFields(previous.keySource, ["apiKey", "mode", "workspaceId", "path", "environmentVariable"]), ...keySource },
      } : {}),
    };
  }
  return { ...extras, ...execution };
}

export function patchTaskSettings(current: TaskSettings, input: Omit<TaskSettingsPatch, "assignment">): TaskReply<{ settings: TaskSettings }> {
  let decoded: Omit<TaskSettingsPatch, "assignment">;
  try {
    decoded = decodeTaskSettingsPatch(requireObject(input, "patch"));
  } catch (error) {
    if (error instanceof ProtocolDecodeError) return { ok: false, error: "invalid_settings" };
    throw error;
  }
  const { supportsTaskCodexSandbox, ...patch } = decoded;
  const presets = patch.presets?.map((preset) => {
    const previous = current.presets.find(({ id }) => id === preset.id);
    return previous === undefined ? preset : {
      ...previous, ...preset,
      execution: preserveExecutionExtras(previous.execution, preserveCodexSandbox(previous.execution, preset.execution, supportsTaskCodexSandbox)),
    };
  }) ?? current.presets;
  const projectOverrides = patch.projectOverrides?.map((entry) => {
    const previous = current.projectOverrides.find(({ projectPath }) => projectPath === entry.projectPath);
    return { ...extraFields(previous, ["projectPath", "limit", "defaultPresetId"]), ...entry };
  }) ?? current.projectOverrides;
  const settings = { ...current, ...patch, presets, projectOverrides };
  const presetIds = new Set(presets.map(({ id }) => id));
  const managers = [settings.manager, ...projectOverrides.map((entry) => entry.manager)];
  const paths = new Set(projectOverrides.map(({ projectPath }) => projectPath));
  if (presetIds.size !== presets.length || paths.size !== projectOverrides.length ||
      (settings.defaultPresetId !== null && !presetIds.has(settings.defaultPresetId)) ||
      managers.some((manager) => (manager?.presetId !== undefined &&
          !presets.some((preset) => preset.id === manager.presetId && preset.execution.method !== "api_single")) ||
        (manager?.fallbackPresetId !== undefined &&
          !presets.some((preset) => preset.id === manager.fallbackPresetId && isManagerFallback(preset.execution)))) ||
      projectOverrides.some(({ defaultPresetId }) => defaultPresetId !== undefined && !presetIds.has(defaultPresetId))) {
    return { ok: false, error: "invalid_settings" };
  }
  return { ok: true, settings };
}
