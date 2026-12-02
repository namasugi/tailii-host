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
export type TailiiBotProvenanceRoute = "app" | "host_command" | "conversation" | "run" | "legacy";
export type TailiiBotReview = "closure" | "weekly";
export interface TailiiBotProvenanceContext {
  sessionId?: string;
  taskId?: string;
  missionId?: string;
  projectMissionId?: string;
  projectPath?: string;
  runId?: string;
}
export type TailiiBotProvenanceActor =
  | { kind: "user" | "host" | "unknown" }
  | { kind: "bot"; botId: string; model?: string }
  | { kind: "review"; review: TailiiBotReview; botId: string; model?: string };
export type TailiiBotPriorContent =
  | { text: string; id: string; scope: TailiiBotScope; kind: "rule" | "memory"; scene?: TailiiBotScene; title?: string; pinned?: boolean }
  | { text: string; kind: "persona" };
export interface TailiiBotProvenance {
  at: number;
  actor: TailiiBotProvenanceActor;
  via: TailiiBotProvenanceRoute;
  context?: TailiiBotProvenanceContext;
  action: "create" | "update" | "promote" | "merge" | "move" | "change_kind" | "delete" | "close" | "undo" | "resolve" | "copy" | "suppress" | "pin" | "unpin" | "unknown";
  before?: TailiiBotPriorContent[];
  claim?: "user" | "bot";
  response?: { kind: TailiiBotProposal["kind"]; answer: string };
}
export type TailiiBotMutationOrigin = Pick<TailiiBotProvenance, "actor" | "via" | "context" | "claim" | "response">;
export type TailiiBotLegacyHistoryEntry = { itemId: string; before: TailiiBotItem[]; at: number };
export type TailiiBotItemWithRecall = TailiiBotItem & { recall?: { at: number; count: number } };
export type TailiiBotItemHistoryEntry = TailiiBotProvenance & { historyId: string } &
  ({ itemId: string } | { target: "persona" });
export type TailiiBotTidyKind = "placement" | "duplicate" | "volatile" | "expired" | "unused" | "mismatch";
export interface TailiiBotFileRef {
  projectPath: string;
  path: string;
  line?: number;
}
export interface TailiiBotDismissedCheck {
  kind: TailiiBotTidyKind | "conflict";
  at: number;
  check?: "body";
  peerId?: string;
  peerVersion?: string;
  personaVersion?: number;
  settingsVersion?: string;
  fileRef?: TailiiBotFileRef;
  expiryDate?: string;
}
export interface TailiiBotItem {
  id: string;
  no?: number;
  scope: TailiiBotScope;
  kind: "rule" | "memory";
  text: string;
  title?: string;
  scene?: TailiiBotScene;
  pinned?: boolean;
  source: { kind: "user" | "bot"; sessionId?: string; taskId?: string };
  createdAt: number;
  created?: TailiiBotProvenance;
  updated?: TailiiBotProvenance;
  derivedFrom?: string[];
  dismissedChecks?: TailiiBotDismissedCheck[];
  reviewedAt?: number;
}
export interface TailiiBotProposal {
  id: string;
  kind: "conflict" | "rule" | "limit" | "memory" | "pin" | TailiiBotTidyKind;
  scope?: TailiiBotScope;
  text?: string;
  title?: string;
  scene?: TailiiBotScene;
  itemId?: string;
  persona?: true;
  peerId?: string;
  peerText?: string;
  settings?: true;
  fileRef?: TailiiBotFileRef;
  undoHistoryId?: string;
  check?: "body";
  expiryDate?: string;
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
  kind: "rule" | "answer" | "task_proposal" | "pin";
  botId: string;
  title: string;
  text: string;
  itemId?: string;
  pinned?: boolean;
  historyId?: string;
  taskIds?: string[];
  registered?: boolean;
  createdAt: number;
}
export interface TailiiBotTidyResult {
  confirmedCount: number;
  candidateCount: number;
  status: "started" | "busy" | "quota";
}

export const tailiiBotActions = [
  "list", "save", "delete", "restore", "duplicate", "items", "tidy", "save_item", "delete_item",
  "undo", "history", "item_history", "move_item", "merge_items", "move_project", "proposals", "resolve_proposal", "suppress", "notices", "ask_other", "cards", "getAvatar",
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
  items?: TailiiBotItemWithRecall[];
  item?: TailiiBotItem;
  scopes?: TailiiBotScope[];
  scopeNames?: { scope: TailiiBotScope; name: string }[];
  itemEditing?: true;
  pinnedMemory?: true;
  tidySupported?: true;
  tidy?: TailiiBotTidyResult;
  memoryIndex?: true;
  warnings?: string[];
  proposals?: TailiiBotProposal[];
  notices?: TailiiBotNotice[];
  cards?: TailiiBotCard[];
  history?: TailiiBotLegacyHistoryEntry[];
  itemHistory?: TailiiBotItemHistoryEntry[];
  answer?: string;
}
