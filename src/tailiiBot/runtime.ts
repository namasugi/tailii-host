import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { resolveSocketPath } from "../shared/socketPath.js";
import { expandTilde } from "../shared/paths.js";
import { resolveTaskProject } from "../tasks/project.js";
import { botCommandPrompt } from "./service.js";
import { mainScope, tailiiBots } from "./store.js";
import type { TailiiBot, TailiiBotContextResult, TailiiBotConversation, TailiiBotProvider } from "./types.js";

export type TailiiBotLaunch = Omit<TailiiBotConversation, "token" | "sessionId" | "snapshotVersion" | "reloadedVersion">;
export interface ClaudeBotRuntime { prompt: string; token: string }
export interface ClaudeBotSnapshot extends ClaudeBotRuntime { version: number }
export interface TaskExecutionBotContext extends Pick<TailiiBotLaunch, "botId" | "provider" | "scopes" | "ownerAtStart" | "missionName" | "taskTitle"> {
  projectPath: string;
}
export const taskExecutionBotTokenEnv = "TAILII_TASK_EXECUTION_BOT_TOKEN";
export const botTool = "Bash(tailii-host tailii-bot *)";
export const botCliTokenEnv = "TAILII_BOT_CONVERSATION_TOKEN";
const claudeBotStore = "/" + tailiiBots.root;

export function claudeBotPermissions(tokenAvailable: boolean): { allow?: string[]; deny: string[] } {
  return {
    ...(tokenAvailable ? { allow: [botTool] } : {}),
    deny: ["Read", "Edit"].map((tool) => `${tool}(${claudeBotStore}/**)`),
  };
}

// These path rules also apply when the user independently enables Claude's sandbox.
export function claudeBotSandboxPaths(tokenAvailable: boolean) {
  return {
    ...(tokenAvailable ? { network: { allowUnixSockets: [resolveSocketPath("tailii-bot")] } } : {}),
    filesystem: { denyRead: [tailiiBots.root], denyWrite: [tailiiBots.root] },
  };
}

export function captureClaudeBotSnapshot(
  sessionId: string, provider: "claude" | "claude_api", store = tailiiBots,
): ClaudeBotSnapshot | undefined {
  const prior = store.conversation(sessionId);
  if (!prior || !store.get(prior.botId)) return undefined;
  store.allowProvider(prior.botId, provider);
  const link = { ...prior, provider };
  return { ...store.captureSnapshot(link, () => botCommandPrompt(link, store, true)), token: link.token };
}

export function taskExecutionBotError(botId: string, provider: TailiiBotProvider): string | undefined {
  const bot = tailiiBots.get(botId);
  if (bot === undefined) return "bot_not_found";
  if (!bot.allowedProviders.includes(provider)) return "provider_consent_required";
}

export function canResumeTaskBotProvider(previous: TailiiBotProvider, configured: TailiiBotProvider): boolean {
  // Claude の API 引き継ぎでは、同じ会話 ID のまま利用枠だけが変わる。
  return previous === configured || (previous !== "codex" && configured !== "codex");
}

export async function resolveBotProjectPath(rawCwd: string, baseDir?: string, includeHome = false): Promise<string | undefined> {
  const expanded = expandTilde(rawCwd);
  const cwd = isAbsolute(expanded) ? expanded : baseDir ? resolve(expandTilde(baseDir), expanded) : undefined;
  return cwd && (includeHome || resolve(cwd) !== homedir()) ? (await resolveTaskProject(cwd)).path : undefined;
}

export function newBotLaunch(input: {
  bot: TailiiBot; provider: TailiiBotProvider; projectPath?: string;
  result?: TailiiBotContextResult;
  consultation?: boolean;
}): TailiiBotLaunch {
  const { projectPath, result } = input;
  return { botId: input.bot.id, provider: input.provider,
    projectPath, scopes: result?.context?.scopes ?? (projectPath ? [mainScope, { kind: "project", id: projectPath }] : [mainScope]),
    reviewNote: result?.context?.reviewNote, ...(input.consultation === true ? { consultation: true } : {}),
    ownerAtStart: result?.assignedBotId === input.bot.id,
    missionName: result?.missionName, taskTitle: result?.taskTitle };
}

export function saveClaudeBotSnapshot(sessionId: string, runtime: ClaudeBotRuntime, store = tailiiBots): string {
  // 起動引数には保護したファイルのパスだけを載せる。別の起動が、先に渡したパスの内容を変えないようにする。
  return store.snapshot(sessionId, runtime.prompt, true);
}

export function apiBotDefaults(bot: TailiiBot) {
  return { model: bot.execution.model ?? "sonnet", permissionMode: "default" as const,
    budget: bot.execution.budget ?? { turnUsd: 0, conversationUsd: 0, maxTurns: 0 },
    keySource: bot.execution.keySource };
}
