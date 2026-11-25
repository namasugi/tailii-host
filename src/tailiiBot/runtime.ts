import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { resolveSocketPath } from "../shared/socketPath.js";
import { expandTilde } from "../shared/paths.js";
import { resolveTaskProject } from "../tasks/project.js";
import { botCommandPrompt } from "./service.js";
import { mainScope, tailiiBots } from "./store.js";
import type { TailiiBot, TailiiBotConversation, TailiiBotProvider, TailiiBotScope } from "./types.js";

export type TailiiBotLaunch = Omit<TailiiBotConversation, "token" | "sessionId">;
export interface ClaudeBotRuntime { prompt: string; token: string }
export interface TaskExecutionBotContext {
  botId: string;
  provider: TailiiBotProvider;
  projectPath: string;
  scopes: TailiiBotScope[];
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

export function currentClaudeBotRuntime(sessionId: string, provider: "claude" | "claude_api"): ClaudeBotRuntime | undefined {
  const prior = tailiiBots.conversation(sessionId);
  if (!prior || !tailiiBots.get(prior.botId)) return undefined;
  const link = tailiiBots.linkConversation({ ...prior, provider });
  return { prompt: botCommandPrompt(link), token: link.token };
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

export async function newBotLaunch(input: {
  bot: TailiiBot; provider: TailiiBotProvider; cwd: string; baseDir?: string;
  context?: { scopes: TailiiBotScope[]; cwd: string; reviewNote?: string };
  consultation?: boolean;
}): Promise<TailiiBotLaunch> {
  const expanded = expandTilde(input.context?.cwd ?? input.cwd);
  const cwd = isAbsolute(expanded) ? expanded : input.baseDir ? resolve(expandTilde(input.baseDir), expanded) : undefined;
  const projectPath = cwd && resolve(cwd) !== homedir() ? (await resolveTaskProject(cwd)).path : undefined;
  return { botId: input.bot.id, provider: input.provider,
    projectPath, scopes: input.context?.scopes ?? (projectPath ? [mainScope, { kind: "project", id: projectPath }] : [mainScope]),
    reviewNote: input.context?.reviewNote, ...(input.consultation === true ? { consultation: true } : {}) };
}

export function saveClaudeBotSnapshot(sessionId: string, runtime: ClaudeBotRuntime): string {
  // The launch argument contains only a private file path. Keep the contents outside the Bash sandbox's deny rule.
  return tailiiBots.snapshot(sessionId, runtime.prompt);
}

export function apiBotDefaults(bot: TailiiBot) {
  return { model: bot.execution.model ?? "sonnet", permissionMode: "default" as const,
    budget: bot.execution.budget ?? { turnUsd: 0, conversationUsd: 0, maxTurns: 0 },
    keySource: bot.execution.keySource };
}
