import { ProtocolDecodeError, requireObject } from "../protocol/common.js";
import type { TaskExecutionSelection, TaskPromptAppendixInput, TaskPutFields, TaskSettingsPatch } from "../protocol/taskMessages.js";
import { decodeTaskExecutionSelection, decodeTaskSettingsPatch } from "../protocol/taskValues.js";
import { keepsLegacyWorktreeInheritance, wouldIntroduceTaskCycle } from "./dependencies.js";
import { needsTaskSessionRecovery, taskProjectLimit } from "./scheduler.js";
import { codexUsageResumeAtMs, hasUnconfirmedTaskDelivery } from "./state.js";
import { taskTitleFromPrompt } from "./text.js";
import {
  DEFAULT_TASK_AUTO_MERGE, defaultTaskPromptAppendixSettings, normalizeTaskKindSettings, taskKindSettingsFor, type Task, type TaskExecution, type TaskKind,
  type TaskKindSettings, type TaskOperationContext, type TaskProject, type TaskPromptAppendix, type TaskSettings,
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
  selection: TaskExecutionSelection, project: TaskProject, settings: TaskSettings, previous?: TaskExecution, kindPresetId?: string,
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
  const presetId = clean.presetId ?? defaultTaskPresetId(project, settings, kindPresetId);
  if (presetId === null) return { ok: true, execution: { method: "claude", permissionMode: "default" } };
  const preset = settings.presets.find((entry) => entry.id === presetId);
  if (preset === undefined) return { ok: false, error: "preset_not_found" };
  try {
    return { ok: true, execution: decodeTaskExecutionSelection({ execution: preset.execution }).execution! };
  } catch (error) {
    if (error instanceof ProtocolDecodeError) return { ok: false, error: "invalid_task" };
    throw error;
  }
}

/** 指定の無い新規の実行プリセット。種別 → プロジェクトの既定 → 全体の既定の順（`null` は Claude 定額プランの `default`）。 */
export function defaultTaskPresetId(project: TaskProject, settings: TaskSettings, kindPresetId?: string): string | null {
  return kindPresetId ?? settings.projectOverrides.find((entry) => entry.projectPath === project.path)?.defaultPresetId ?? settings.defaultPresetId;
}

/**
 * 種別と種別の指示を決める。新規で種別の指示を省略すると設定の文言を写す。編集では種別を変えたときだけ写し直し、
 * 種別を外すと指示も外す。種別が無いのに指示の文字列を渡すのは不正。
 */
export function resolveTaskKind(
  fields: { kind?: TaskKind | null; kindInstruction?: string | null }, previous: { kind?: TaskKind; kindInstruction?: string } | undefined,
  settings: TaskSettings,
): TaskReply<{ kind: TaskKind | undefined; kindInstruction: string | undefined }> {
  const kind = fields.kind === null ? undefined : fields.kind ?? previous?.kind;
  if (kind === undefined) {
    return typeof fields.kindInstruction === "string" ? { ok: false, error: "invalid_task" } : { ok: true, kind, kindInstruction: undefined };
  }
  if (fields.kindInstruction !== undefined) return { ok: true, kind, kindInstruction: fields.kindInstruction ?? undefined };
  if (previous !== undefined && kind === previous.kind) return { ok: true, kind, kindInstruction: previous.kindInstruction };
  const text = taskKindSettingsFor(settings, kind).instruction.trim();
  return { ok: true, kind, kindInstruction: text === "" ? undefined : text };
}

/**
 * 定型文を決める。省略した新規は設定の既定の定型文、省略した編集は今の値、`null` は付けない。
 * 定型文は選んだ時点の文言を写す。
 */
export function resolveTaskPromptAppendix(
  input: TaskPromptAppendixInput | null | undefined, previous: TaskPromptAppendix | undefined, isNew: boolean, settings: TaskSettings,
  kind?: TaskKindSettings,
): TaskReply<{ appendix: TaskPromptAppendix | undefined }> {
  const config = settings.promptAppendix ?? defaultTaskPromptAppendixSettings();
  if (input === null) return { ok: true, appendix: undefined };
  if (input === undefined) {
    if (!isNew) return { ok: true, appendix: previous };
    // 種別の既定（新規だけ）。省略は全体の設定に従い、null は付けない。
    if (kind?.appendixTemplateId === null) return { ok: true, appendix: undefined };
    if (kind?.appendixTemplateId !== undefined) return resolveTaskPromptAppendix({ templateId: kind.appendixTemplateId }, undefined, true, settings);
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

function defaultTaskWorktree(project: TaskProject, settings: TaskSettings): boolean {
  if (project.kind !== "git") return false;
  const mode = settings.defaultWorktreeMode ?? "auto";
  return mode === "auto" ? taskProjectLimit(project, settings) >= 2 : mode === "on";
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
  const kind = resolveTaskKind(fields, previous, settings);
  if (!kind.ok) return kind;
  // 種別の既定は新規の登録（下書き・予定の写しを含む）で、要求に無い欄だけに当てる。編集で種別を変えてもほかの欄は変えない。
  const kindDefaults = previous === undefined && kind.kind !== undefined ? taskKindSettingsFor(settings, kind.kind) : undefined;
  const resolved = executionForTask(fields, project, settings, previous?.execution ?? input.previousExecution, kindDefaults?.presetId);
  if (!resolved.ok) return resolved;
  if (previous !== undefined && (codexUsageResumeAtMs(previous) !== undefined ||
      (previous.status === "queued" && previous.launch?.phase === "started" && previous.launch.codexUsageFailedAtMs !== undefined)) &&
      (resolved.execution.method !== "codex" || cwd !== previous.cwd)) {
    return { ok: false, error: "invalid_state" };
  }
  if (kindDefaults?.codexSandbox !== undefined && fields.execution === undefined && input.previousExecution === undefined &&
      resolved.execution.method === "codex" && resolved.execution.codexSandbox === undefined) {
    resolved.execution = { ...resolved.execution, codexSandbox: kindDefaults.codexSandbox };
  }
  const appendix = resolveTaskPromptAppendix(fields.promptAppendix, previous?.promptAppendix, previous === undefined, settings, kindDefaults);
  if (!appendix.ok) return appendix;
  let conversationCodexSandboxes = previous?.conversationCodexSandboxes;
  if (previous?.sessionId !== undefined && previous.execution.method === "codex" && resolved.execution.method === "codex" &&
      previous.execution.codexSandbox !== resolved.execution.codexSandbox && conversationCodexSandboxes !== undefined &&
      Object.hasOwn(conversationCodexSandboxes, previous.sessionId)) {
    const { [previous.sessionId]: _previousSandbox, ...saved } = conversationCodexSandboxes;
    conversationCodexSandboxes = Object.keys(saved).length > 0 ? saved : undefined;
  }

  const sameProject = previous?.project.path === project.path;
  // 新しいワークツリーで差し戻す予定のタスクは、元の会話を移す先が決まっているので、実行方法とプロジェクトを変えられない。
  if (previous?.reopenWorktree !== undefined && (!sameProject || resolved.execution.method !== previous.execution.method)) {
    return { ok: false, error: "reopen_worktree_planned" };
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
  for (const dependencyId of dependsOn) {
    const dependency = byId.get(dependencyId);
    const removed = removedById.get(dependencyId);
    if (dependency !== undefined ? dependency.project.path !== project.path &&
        (missionId === undefined || dependency.missionId !== missionId) : removed === undefined) {
      return { ok: false, error: "invalid_dependency" };
    }
  }
  // 旧クライアントからの指定は検証だけ行い、新しい会話の作業先には使わない。
  const legacySource = fields.inheritWorktreeFrom;
  if (typeof legacySource === "string" && (!dependsOn.includes(legacySource) ||
      (byId.has(legacySource) && byId.get(legacySource)!.project.path !== project.path))) return { ok: false, error: "invalid_dependency" };
  const inheritWorktreeFrom = sameProject && previous !== undefined && keepsLegacyWorktreeInheritance(previous)
    ? previous.inheritWorktreeFrom : undefined;
  const executionBotId = fields.executionBotId === null ? undefined : fields.executionBotId ?? previous?.executionBotId;
  if (previous !== undefined && executionBotId !== previous.executionBotId &&
      (previous.sessionId !== undefined || needsTaskSessionRecovery(previous) || hasUnconfirmedTaskDelivery(previous))) {
    return { ok: false, error: "invalid_state" };
  }
  const single = resolved.execution.method === "api_single";
  if (single && executionBotId !== undefined) return { ok: false, error: "execution_bot_requires_conversation" };
  if (single && fields.createWorktree === true) {
    return { ok: false, error: "invalid_task" };
  }
  const createWorktree = !single && (fields.createWorktree ?? (sameProject ? previous?.createWorktree : undefined) ??
    (project.kind === "git" ? kindDefaults?.createWorktree : undefined) ??
    defaultTaskWorktree(project, settings));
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
  // 種別の確認が「マネージャー」でも、担当がいなければ「自動」に従う。
  const projectSettings = settings.projectOverrides.find((entry) => entry.projectPath === project.path);
  const projectConfirmation = projectSettings?.defaultConfirmation;
  const defaultAutoMerge = projectSettings?.autoMerge ?? DEFAULT_TASK_AUTO_MERGE;
  const reopening = previous?.reopenWorktree;
  const autoMerge = reopening?.mergedTarget === "main" ? previous?.autoMerge :
    !createWorktree && reopening === undefined ? undefined :
    typeof fields.autoMerge === "boolean" ? { ...defaultAutoMerge, enabled: fields.autoMerge } :
    fields.autoMerge ?? (fields.autoMerge === undefined && (previous?.createWorktree || reopening !== undefined)
      ? previous?.autoMerge ?? { ...DEFAULT_TASK_AUTO_MERGE } : { ...defaultAutoMerge });
  const kindConfirmation = kindDefaults?.confirmation === "manager" && !managerAvailable ? undefined : kindDefaults?.confirmation;
  const confirmation = fields.confirmation ?? (previous?.confirmation === "manager" && input.managerAvailable === false
    ? "self" : previous?.confirmation) ?? kindConfirmation ??
    (projectConfirmation === "manager" && !managerAvailable ? "self" : projectConfirmation) ?? (managerAvailable ? "manager" : "none");
  return { ok: true, task: {
    ...previous,
    id, cwd, project, prompt, promptAppendix: appendix.appendix, kind: kind.kind, kindInstruction: kind.kindInstruction,
    priority, order, execution: resolved.execution, executionBotId, createWorktree,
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
    confirmation, autoMerge,
    reviewCards: fields.reviewCards ?? (fields.reviewCards === undefined && previous !== undefined
      ? previous.reviewCards ?? false : projectSettings?.reviewCards ?? false),
    status: draft ? "draft" : previousStatus ?? "queued",
    createdAtMs: previous?.createdAtMs ?? nowMs,
    attempt: previous?.attempt ?? 0,
    retryCount: previous?.retryCount ?? 0,
    createdBy: previous?.createdBy ?? (context.origin === "tailii-bot" ? "manager" : context.origin === "ops" ? "command" : context.origin),
    opsCreated: previous?.opsCreated ?? (previous === undefined && context.origin === "ops" ? true : undefined),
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
  const { supportsTaskCodexSandbox, projectConfirmation, projectAutoMerge, projectReviewCards, ...patch } = decoded;
  const presets = patch.presets?.map((preset) => {
    const previous = current.presets.find(({ id }) => id === preset.id);
    return previous === undefined ? preset : {
      ...previous, ...preset,
      execution: preserveExecutionExtras(previous.execution, preserveCodexSandbox(previous.execution, preset.execution, supportsTaskCodexSandbox)),
    };
  }) ?? current.presets;
  const projectOverrides: TaskSettings["projectOverrides"] = patch.projectOverrides?.map(({ defaultConfirmation: _defaultConfirmation, autoMerge: _autoMerge, reviewCards: _reviewCards, ...entry }) => {
    const previous = current.projectOverrides.find(({ projectPath }) => projectPath === entry.projectPath);
    return { ...extraFields(previous, ["projectPath", "limit", "defaultPresetId"]), ...entry };
  }) ?? [...current.projectOverrides];
  if (patch.projectOverrides !== undefined) {
    // 確認だけの行は旧クライアントの配列に載らないことがある。
    for (const { projectPath, defaultConfirmation, autoMerge, reviewCards } of current.projectOverrides) {
      if ((defaultConfirmation !== undefined || autoMerge !== undefined || reviewCards !== undefined) && !projectOverrides.some((entry) => entry.projectPath === projectPath)) {
        projectOverrides.push({ projectPath, defaultConfirmation, autoMerge, reviewCards });
      }
    }
  }
  if (projectConfirmation !== undefined) {
    const { projectPath, confirmation } = projectConfirmation;
    const index = projectOverrides.findIndex((entry) => entry.projectPath === projectPath);
    const previous = projectOverrides[index];
    if (confirmation !== null) {
      const override = { ...previous, projectPath, defaultConfirmation: confirmation };
      if (previous === undefined) projectOverrides.push(override);
      else projectOverrides[index] = override;
    } else if (previous !== undefined) {
      const { defaultConfirmation: _defaultConfirmation, ...override } = previous;
      if (Object.entries(override).some(([key, value]) => key !== "projectPath" && value !== undefined)) projectOverrides[index] = override;
      else projectOverrides.splice(index, 1);
    }
  }
  if (projectAutoMerge !== undefined) {
    const { projectPath, autoMerge } = projectAutoMerge;
    const index = projectOverrides.findIndex((entry) => entry.projectPath === projectPath);
    const override = { ...projectOverrides[index], projectPath, autoMerge: autoMerge ?? undefined };
    if (index === -1) {
      if (autoMerge !== null) projectOverrides.push(override);
    } else if (Object.entries(override).some(([key, value]) => key !== "projectPath" && value !== undefined)) {
      projectOverrides[index] = override;
    } else projectOverrides.splice(index, 1);
  }
  if (projectReviewCards !== undefined) {
    const { projectPath, reviewCards } = projectReviewCards;
    const index = projectOverrides.findIndex((entry) => entry.projectPath === projectPath);
    const override = { ...projectOverrides[index], projectPath, reviewCards: reviewCards ?? undefined };
    if (index === -1) {
      if (reviewCards !== null) projectOverrides.push(override);
    } else if (Object.entries(override).some(([key, value]) => key !== "projectPath" && value !== undefined)) {
      projectOverrides[index] = override;
    } else projectOverrides.splice(index, 1);
  }
  const settings = { ...current, ...patch, presets, projectOverrides };
  const presetIds = new Set(presets.map(({ id }) => id));
  // 種別が参照する定型文とプリセットは実在する必要がある。消すときは参照する種別の欄も同じ要求で変える。
  const templateIds = new Set((settings.promptAppendix ?? defaultTaskPromptAppendixSettings()).templates.map(({ id }) => id));
  if (normalizeTaskKindSettings(settings.kinds).some((entry) =>
    (typeof entry.appendixTemplateId === "string" && !templateIds.has(entry.appendixTemplateId)) ||
    (entry.presetId !== undefined && !presetIds.has(entry.presetId)))) {
    return { ok: false, error: "invalid_settings" };
  }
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
