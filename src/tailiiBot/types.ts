import type { ApiAgentConfig } from "../protocol/messages.js";

export type TailiiBotProvider = "claude" | "claude_api" | "codex";
export type TailiiBotExecution = {
  method: TailiiBotProvider;
  model?: string;
  budget?: ApiAgentConfig["budget"];
  keySource?: ApiAgentConfig["keySource"];
};
export interface TailiiBot {
  id: string;
  name: string;
  avatar?: string;
  persona: string;
  personaVersion?: number;
  execution: TailiiBotExecution;
  fallbackExecution?: TailiiBotExecution;
  authority: "propose" | "delegate";
  whenUnavailable: "self" | "pass" | "wait";
  allowedProviders: TailiiBotProvider[];
  deletedAt?: number;
  pendingCount?: number;
}
export type TailiiBotScene = "always" | "chat" | "review" | "scheduled";
export type TailiiBotScope =
  | { kind: "main"; id?: never }
  | { kind: "mission" | "project" | "projectMission" | "task"; id: string };
export interface TailiiBotItem {
  id: string;
  scope: TailiiBotScope;
  kind: "rule" | "memory";
  text: string;
  scene?: TailiiBotScene;
  source: { kind: "user" | "bot"; sessionId?: string; taskId?: string };
  createdAt: number;
  derivedFrom?: string[];
}
export interface TailiiBotProposal {
  id: string;
  kind: "conflict" | "rule" | "limit" | "memory";
  scope?: TailiiBotScope;
  text?: string;
  scene?: TailiiBotScene;
  upperId?: string;
  lowerId?: string;
  createdAt: number;
}
export interface TailiiBotNotice {
  eventId?: string;
  sequence: number;
  botId: string;
  kind: string;
  title: string;
  body: string;
  createdAt: number;
}
export type TailiiBotVersionPart = "persona" | "rules" | "pinned";
export type TailiiBotReloadPart = TailiiBotVersionPart | "index" | "all";
export interface TailiiBotConversation {
  botId: string;
  sessionId: string;
  token: string;
  provider: TailiiBotProvider;
  scopes: TailiiBotScope[];
  projectPath?: string;
  reviewNote?: string;
  consultation?: boolean;
  ownerAtStart?: boolean;
  missionName?: string;
  taskTitle?: string;
  snapshotVersion?: number;
  reloadedVersion?: Partial<Record<TailiiBotVersionPart, number>>;
}

export interface TailiiBotContextResult {
  assignedBotId?: string;
  missionName?: string;
  taskTitle?: string;
  context?: { botId: string; scopes: TailiiBotScope[]; cwd: string; reviewNote?: string };
}

export interface TailiiBotCard {
  eventId?: string;
  id: string;
  sequence: number;
  kind: "rule" | "answer" | "task_proposal";
  botId: string;
  title: string;
  text: string;
  itemId?: string;
  taskIds?: string[];
  registered?: boolean;
  createdAt: number;
}
export const tailiiBotActions = [
  "list", "save", "delete", "restore", "duplicate", "items", "save_item", "delete_item",
  "undo", "history", "move_project", "proposals", "resolve_proposal", "suppress", "notices", "ask_other", "cards", "getAvatar",
] as const;
export type TailiiBotAction = typeof tailiiBotActions[number];
export interface TailiiBotRequest {
  type: "tailii_bot_request";
  v: number;
  requestId: string;
  action: TailiiBotAction;
  botId?: string;
  [key: string]: unknown;
}
export interface TailiiBotResult {
  type: "tailii_bot_result";
  v: number;
  requestId: string;
  ok: boolean;
  error?: string;
  bots?: TailiiBot[];
  personaLimit?: number;
  bot?: TailiiBot;
  avatarData?: string;
  items?: TailiiBotItem[];
  item?: TailiiBotItem;
  scopes?: TailiiBotScope[];
  proposals?: TailiiBotProposal[];
  notices?: TailiiBotNotice[];
  cards?: TailiiBotCard[];
  history?: { itemId: string; before: TailiiBotItem[]; at: number }[];
  answer?: string;
}
