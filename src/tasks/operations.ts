import { ProtocolDecodeError, requireObject } from "../protocol/common.js";
import type { TaskExecutionSelection, TaskPutFields } from "../protocol/taskMessages.js";
import { decodeTaskExecutionSelection, decodeTaskSettingsPatch } from "../protocol/taskValues.js";
import { wouldIntroduceTaskCycle } from "./dependencies.js";
import { needsTaskSessionRecovery, taskProjectLimit } from "./scheduler.js";
import { hasUnconfirmedTaskDelivery } from "./state.js";
import { taskTitleFromPrompt } from "./text.js";
import type { Task, TaskExecution, TaskOperationContext, TaskProject, TaskSettings } from "./types.js";
import { isManagerFallback, managerFor } from "./reviews.js";

export type TaskReply<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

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
  if (clean.execution !== undefined) return { ok: true, execution: clean.execution };
  if (clean.presetId === undefined && previous !== undefined) return { ok: true, execution: previous };
  const presetId = clean.presetId ?? settings.projectOverrides.find((entry) => entry.projectPath === project.path)?.defaultPresetId ?? settings.defaultPresetId;
  if (presetId === null) return { ok: true, execution: { method: "claude", permissionMode: "default" } };
  const preset = settings.presets.find((entry) => entry.id === presetId);
  if (preset === undefined) return { ok: false, error: "preset_not_found" };
  return { ok: true, execution: decodeTaskExecutionSelection({ execution: preset.execution }).execution! };
}

export function prepareTaskPut(input: {
  fields: TaskPutFields;
  draft?: boolean;
  previous?: Task;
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
  const resolved = executionForTask(fields, project, settings, previous?.execution);
  if (!resolved.ok) return resolved;

  const sameProject = previous?.project.path === project.path;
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
  const order = sameProject && priority === previous?.priority ? previous.order : tasks.reduce((max, task) =>
    task.project.path === project.path && task.priority === priority ? Math.max(max, task.order + 1) : max, 0);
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
    id, cwd, project, prompt, priority, order, execution: resolved.execution, createWorktree,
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
  const extras = extraFields(previous, ["method", "model", "permissionMode", "effort", "budget", "keySource"]);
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

export function patchTaskSettings(current: TaskSettings, input: Partial<TaskSettings>): TaskReply<{ settings: TaskSettings }> {
  let patch: Partial<TaskSettings>;
  try {
    patch = decodeTaskSettingsPatch(requireObject(input, "patch"));
  } catch (error) {
    if (error instanceof ProtocolDecodeError) return { ok: false, error: "invalid_settings" };
    throw error;
  }
  const presets = patch.presets?.map((preset) => {
    const previous = current.presets.find(({ id }) => id === preset.id);
    return previous === undefined ? preset : {
      ...previous, ...preset, execution: preserveExecutionExtras(previous.execution, preset.execution),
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
