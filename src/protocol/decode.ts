import { decodeCodexConfirmedPermissions } from "./codexConfirmedPermissions.js";
import { decodeOpsApprovalRequest } from "../ops/approvalWire.js";
import type { OpsApprovalResponse } from "../ops/approvalWire.js";
import { tailiiBotActions, type TailiiBotAction, type TailiiBotResult } from "../tailiiBot/types.js";
import { parseApiAgentProgress } from "../apiAgent/progress.js";
import { decodeCodexReasoningSummary } from "../codex/codexReasoningSummarySettings.js";
// protocol/decode.ts
// NDJSON 1 行 → ControlMessage のデコード。未知 type / 非対応版 / 必須欠落は
// ProtocolDecodeError（呼び出し元は安全側 = 破棄/deny に倒す）。

import {
  BACKGROUND_SYNC_HINTS_MAX,
  REMOTE_PENDING_SNAPSHOT_MAX,
  SESSION_WORKDIR_CHANGE_ERRORS,
  type SessionWorkdirChangeError,
  PROTOCOL_LEGACY,
  PROTOCOL_MAX_SUPPORTED,
  PANE_CONTROL_KEYS, validPaneControlInput, validPaneControlModifiedCharacter, validPaneControlModifiers, validPaneControlRepeat,
  type PaneControlKey,
  ACCOUNT_USAGE_SCOPES,
  type AccountUsageScope,
  type AgyAccountUsage,
  type AuthFlowInputKind,
  type AuthFlowPhase,
  type AuthFlowSnapshot,
  type AuthFlowTarget,
  type AuthMcpHost,
  type AuthMcpServerInfo,
  type AuthMcpStatus,
  type AuthProviderId,
  type AuthProviderStatus,
  type ClaudeAccountUsage,
  type CodexAccountUsage,
  type CodexUpdateInfo,
  type ClaudeSessionInfo,
  type ClaudeModelInfo,
  type AgyModeInfo,
  type AgyModelInfo,
  type AgyTurnImage,
  type PeerSessionInfo,
  type SlashCommandInfo,
  type CodexGoalInfo,
  type CodexModelInfo,
  type ControlMessage,
  type FileEntry,
  type GitBranchInfo,
  type GitWorktreeListItem,
  type GitCommitInfo,
  type GitStatusFile,
  type HostUpdateStatus,
  type HostVersions,
  isToolDenialKind,
  isBackgroundCommandStopStatus,
  isSubagentControlAction,
  isSubagentControlStatus,
  type OfficialAppProvider,
  type PushPrefKey,
  type QuestionAnswer,
  type QuestionPromptQuestion,
  type QuestionOption,
  type RemotePendingKind,
  type ServeProcessInfo,
  type SessionInfo,
  type SessionSearchResult,
  type SubagentNode,
  type SubagentTranscriptEntry,
  type TerminalBackendKind,
  type ToolActivity,
  type ToolActivityDiff,
  type ToolActivityTodo,
  type ToolAutoReview,
  type ToolDiff,
} from "./messages.js";
import {
  compact,
  optionalBoolean,
  optionalNullableString,
  optionalNumber,
  optionalString,
  ProtocolDecodeError,
  requireArray,
  requireBoolean,
  requireNumber,
  requireObject,
  requireString,
  requireStringArray,
  type Raw,
} from "./common.js";
import { decodeApiUsageCredentials } from "./apiUsageCredentials.js";
import { decodeReviewCards } from "./reviewCardsMessages.js";
import { decodeTaskQueue } from "./decodeTaskQueue.js";
import { hostNoticeLimit, isHostNotice } from "../shared/hostNotices.js";

function decodeFederationSelection(raw: Raw): import("../services/claudeApiFederation.js").ApiFederationSelection {
  return { profile: requireString(raw, "profile"), configurationHash: requireString(raw, "configurationHash") };
}
function decodeFederationProfile(raw: Raw): import("../services/claudeApiFederation.js").ApiFederationProfile {
  return compact({ ...decodeFederationSelection(raw), organizationId: requireString(raw, "organizationId"),
    federationRuleId: requireString(raw, "federationRuleId"), serviceAccountId: optionalString(raw, "serviceAccountId"), workspaceId: optionalString(raw, "workspaceId") });
}
function decodeApiClaudeModelsSelection(value: unknown): import("../services/claudeApiModels.js").ApiClaudeModelsSelection | undefined {
  if (value === undefined) return undefined;
  const raw = requireObject(value, "claudeModels");
  return compact({ useHostApiKey: optionalBoolean(raw, "useHostApiKey"),
    keySource: raw["keySource"] === undefined ? undefined : decodeApiUsageCredentials({ claude: raw["keySource"] })!.claude,
    federation: raw["federation"] === undefined ? undefined : decodeFederationSelection(requireObject(raw["federation"], "federation")) });
}
const API_AGENT_OUTCOMES = ["success", "turn_budget_reached", "max_turns_reached", "interrupted", "failed", "result_unknown"] as const;
const API_AGENT_ERRORS = ["no_api_key", "unsupported_key_source", "unexpected_auth", "budget_exhausted",
  "conversation_in_use", "sdk_unavailable", "sdk_version_mismatch", "worker_failed", "auto_mode_unchecked", "account_switch_required", "not_open", "invalid_config",
  "terminal_busy", "held_externally", "terminal_stop_failed", "turn_running", "provider_consent_required"] as const;
function decodeApiAgentErrorCode(value: string | undefined): import("./messages.js").ApiAgentErrorCode | undefined {
  return value !== undefined && (API_AGENT_ERRORS as readonly string[]).includes(value)
    ? value as import("./messages.js").ApiAgentErrorCode : undefined;
}
function decodeApiAgentEffort(raw: Record<string, unknown>): import("./messages.js").ApiAgentConfig["effort"] {
  const effort = optionalString(raw, "effort");
  if (effort !== undefined && !["low", "medium", "high", "xhigh", "max"].includes(effort)) {
    throw new ProtocolDecodeError("missing-field", "effort");
  }
  return effort as import("./messages.js").ApiAgentConfig["effort"];
}

function decodeApiAgentBudget(value: unknown): import("./messages.js").ApiAgentBudget {
  const raw = requireObject(value, "budget");
  return { turnUsd: requireNumber(raw, "turnUsd"), conversationUsd: requireNumber(raw, "conversationUsd"), maxTurns: requireNumber(raw, "maxTurns") };
}
/** API 作業の設定（api-agent）。キー本体（keySource.apiKey）・使えない取得元は受け付けない。 */
function decodeApiAgentConfig(value: unknown): import("./messages.js").ApiAgentConfig {
  const raw = requireObject(value, "config");
  const permissionMode = requireString(raw, "permissionMode");
  if (permissionMode !== "default" && permissionMode !== "acceptEdits" && permissionMode !== "plan" && permissionMode !== "dontAsk" && permissionMode !== "auto") {
    throw new ProtocolDecodeError("missing-field", "permissionMode");
  }
  const keySource = raw["keySource"] === undefined ? undefined : decodeApiUsageCredentials({ claudeExecution: raw["keySource"] })?.claudeExecution;
  if (keySource !== undefined && (keySource.mode === "custom" || keySource.mode === "disabled")) {
    throw new ProtocolDecodeError("missing-field", "keySource");
  }
  return compact({ model: requireString(raw, "model"), permissionMode, budget: decodeApiAgentBudget(raw["budget"]), keySource, effort: decodeApiAgentEffort(raw) });
}
function decodeSessionStartRoute(raw: Raw): { executionRoute?: "api"; apiAgent?: import("./messages.js").ApiAgentConfig } {
  if (optionalString(raw, "executionRoute") !== "api") return {};
  return { executionRoute: "api", apiAgent: decodeApiAgentConfig(raw["apiAgent"]) };
}
function decodeSessionSearchAgents(raw: Raw): ("claude" | "codex")[] | undefined {
  if (raw["agents"] === undefined) return undefined;
  const agents = requireStringArray(raw, "agents");
  if (agents.some((agent) => agent !== "claude" && agent !== "codex")) throw new ProtocolDecodeError("missing-field", "agents");
  return [...new Set(agents)] as ("claude" | "codex")[];
}
function decodeSessionSearchRoute(raw: Raw): "api" | "terminal" | undefined {
  if (raw["executionRoute"] === undefined) return undefined;
  const route = requireString(raw, "executionRoute");
  if (route !== "api" && route !== "terminal") throw new ProtocolDecodeError("missing-field", "executionRoute");
  return route;
}
function decodeSessionSearchCwd(raw: Raw): string | undefined {
  if (raw["cwd"] === undefined) return undefined;
  const cwd = requireString(raw, "cwd");
  if (!cwd || cwd.length > 4096 || /[\x00-\x1f\x7f]/.test(cwd)) throw new ProtocolDecodeError("missing-field", "cwd");
  return cwd;
}
function decodeApiClaudeModelsResult(value: unknown): import("../services/claudeApiModels.js").ApiClaudeModelsResult | undefined {
  if (value === undefined) return undefined;
  const raw = requireObject(value, "claudeModels"), models = requireArray(raw, "models");
  if (models.length > 1000) throw new ProtocolDecodeError("missing-field", "claudeModels.models");
  return compact({ models: models.map((value) => {
    const model = requireObject(value, "claudeModels.models[]");
    return { id: requireString(model, "id"), name: requireString(model, "name"), priceKnown: requireBoolean(model, "priceKnown") };
  }), error: optionalString(raw, "error") });
}
function decodeApiImageOptions(raw: Raw): import("../services/claudeApiDelegate.js").ApiImageOptions {
  return compact({ quality: requireString(raw, "quality") as "low" | "medium" | "high" | "xhigh" | "max",
    size: requireString(raw, "size"), format: requireString(raw, "format") as "png" | "jpeg" | "webp",
    background: requireString(raw, "background") as "opaque" | "transparent", count: requireNumber(raw, "count"),
    complexity: optionalString(raw, "complexity") as "low" | "medium" | "high" | undefined });
}

function decodeApiDelegateHostKeys(value: unknown): import("../services/apiDelegateHostKeys.js").ApiDelegateHostKeys | undefined {
  if (value === undefined) return undefined;
  const keys = requireObject(value, "hostApiKeys");
  return compact({ claude: requireBoolean(keys, "claude"), openai: requireBoolean(keys, "openai"), supportsRegistration: optionalBoolean(keys, "supportsRegistration"), supportsKeySources: optionalBoolean(keys, "supportsKeySources") });
}

const API_DELEGATE_JOB_ID = /^[a-f0-9]{32}$/;

function requireApiDelegateJobId(raw: Raw): string {
  const jobId = requireString(raw, "jobId");
  if (!API_DELEGATE_JOB_ID.test(jobId) || jobId.length !== 32) throw new ProtocolDecodeError("missing-field", "jobId");
  return jobId;
}

function decodeApiDelegateRequest(request: Raw): import("../services/claudeApiDelegate.js").ClaudeApiDelegateRequest {
  return {
    apiKey: requireString(request, "apiKey"), model: requireString(request, "model"),
    prompt: requireString(request, "prompt"), context: requireString(request, "context"),
    budgetCents: requireNumber(request, "budgetCents"),
    ...(request["provider"] === undefined ? {} : { provider: requireString(request, "provider") as "claude" | "openai" }),
    ...(request["imageOptions"] === undefined ? {} : { imageOptions: decodeApiImageOptions(requireObject(request["imageOptions"], "imageOptions")) }),
    ...(request["federation"] === undefined ? {} : { federation: decodeFederationSelection(requireObject(request["federation"], "federation")) }),
    ...(request["useHostApiKey"] === undefined ? {} : { useHostApiKey: requireBoolean(request, "useHostApiKey") }),
    ...(request["acceptsEmptyMaxTokensResult"] === undefined ? {} : { acceptsEmptyMaxTokensResult: requireBoolean(request, "acceptsEmptyMaxTokensResult") }),
    ...(request["keySource"] === undefined ? {} : { keySource: decodeApiUsageCredentials({ claude: request["keySource"] })!.claude }),
    ...(request["attachments"] === undefined ? {} : { attachments: requireArray(request, "attachments").map((value) => {
      const attachment = requireObject(value, "attachments");
      return { path: requireString(attachment, "path"), name: requireString(attachment, "name") };
    }) }),
    ...(request["history"] === undefined ? {} : { history: requireArray(request, "history").map((value) => {
      const turn = requireObject(value, "history");
      return { prompt: requireString(turn, "prompt"), context: requireString(turn, "context"), response: requireString(turn, "response"),
        ...(turn["attachments"] === undefined ? {} : { attachments: requireArray(turn, "attachments").map((item) => {
          const attachment = requireObject(item, "attachments");
          return { path: requireString(attachment, "path"), name: requireString(attachment, "name") };
        }) }) };
    }) }),
  };
}

function decodeApiDelegateResult(value: unknown): import("../services/claudeApiDelegate.js").ClaudeApiDelegateResult {
  const result = requireObject(value, "result");
  return {
    text: requireString(result, "text"), model: requireString(result, "model"),
    inputTokens: requireNumber(result, "inputTokens"), outputTokens: requireNumber(result, "outputTokens"),
    estimatedCostUsd: requireNumber(result, "estimatedCostUsd"), stopReason: requireString(result, "stopReason"),
    ...(result["usageUnavailable"] === undefined ? {} : { usageUnavailable: requireBoolean(result, "usageUnavailable") }),
    ...(result["images"] === undefined ? {} : { images: requireArray(result, "images").map((value) => {
      const image = requireObject(value, "images");
      return { id: requireString(image, "id"), path: requireString(image, "path"), mime: requireString(image, "mime"),
        thumbnail: requireString(image, "thumbnail"), width: requireNumber(image, "width"), height: requireNumber(image, "height") };
    }) }),
  };
}

/** `history_page_request.limit` の上限（1 回の応答を際限なく大きくしない, history-page）。 */
export const HISTORY_PAGE_MAX_LIMIT = 200;

/** `history_page_request.maxBytes` の上限（Web クライアント等のページ応答バイト上限）。 */
export const HISTORY_PAGE_MAX_BYTES_CAP = 16 * 1024 * 1024;

/** `image_fetch_request.maxPixelSize` の受理範囲（px, image-fetch-display）。範囲外は指定なし扱い。 */
export const IMAGE_FETCH_MIN_PIXEL_SIZE = 256;
export const IMAGE_FETCH_MAX_PIXEL_SIZE = 16384;

// MARK: - decode
/** NDJSON 1 行（改行なし）を `ControlMessage` へデコードする。失敗は `ProtocolDecodeError`。 */
export function decodeControlMessage(line: string | Buffer): ControlMessage {
  const text = typeof line === "string" ? line : line.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProtocolDecodeError("invalid-json", "cannot parse control message");
  }
  return decodeControlMessageRecord(parsed);
}

/** JSON パース済みの ControlMessage を wire 契約に従って検証する。 */
export function decodeControlMessageRecord(parsed: unknown): ControlMessage {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProtocolDecodeError("invalid-json", "not an object");
  }
  const raw = parsed as Raw;
  const type = raw["type"];
  if (typeof type !== "string") throw new ProtocolDecodeError("missing-type", "type");

  // v 欠落 = v0 レガシー（承認 2 型のみ復元。他は破棄 = throw）。
  const rawV = raw["v"];
  const v = typeof rawV === "number" ? rawV : PROTOCOL_LEGACY;
  if (v > PROTOCOL_MAX_SUPPORTED) throw new ProtocolDecodeError("unsupported-version", String(v));
  if (v === PROTOCOL_LEGACY && type !== "approval_request" && type !== "approval_decision") {
    throw new ProtocolDecodeError("legacy-unsupported-type", type);
  }

  switch (type) {
    case "ops_approval_challenge":
    case "ops_approval_register":
    case "ops_approval_list":
    case "ops_approval_decide": {
      const message = decodeOpsApprovalRequest(raw, v);
      if (message === undefined) throw new ProtocolDecodeError("missing-field", type);
      return message;
    }
    case "ops_approval_result":
      return { ...raw, type, v, id: requireString(raw, "id"), status: requireString(raw, "status") } as OpsApprovalResponse;
    case "ops_approval_update":
      return { ...raw, type, v, hostId: requireString(raw, "hostId") } as OpsApprovalResponse;
    case "channel_hello":
      return compact({
        type, v,
        maxVersion: requireNumber(raw, "maxVersion"),
        serverVersion: optionalString(raw, "serverVersion"),
        hostName: optionalString(raw, "hostName"),
        managed: optionalBoolean(raw, "managed"),
        updateError: optionalString(raw, "updateError"),
        clientVersion: optionalString(raw, "clientVersion"),
        clientBuild: optionalString(raw, "clientBuild"),
        latestClientBuild: optionalString(raw, "latestClientBuild"),
        push: optionalNumber(raw, "push"),
        workdirChange: optionalNumber(raw, "workdirChange"),
        modelFallback: optionalNumber(raw, "modelFallback"),
        codexConfirmedPermissions: optionalNumber(raw, "codexConfirmedPermissions"),
        paneApprovalTitleGuard: optionalNumber(raw, "paneApprovalTitleGuard"),
        autoCompactWindow: optionalNumber(raw, "autoCompactWindow"),
        codexUpdate: optionalNumber(raw, "codexUpdate"),
        codexReasoningSummary: optionalBoolean(raw, "codexReasoningSummary"),
        claudeUpdate: optionalNumber(raw, "claudeUpdate"),
        taskQueue: optionalNumber(raw, "taskQueue"),
        reviewCards: optionalNumber(raw, "reviewCards"),
        reviewCardsAuto: optionalNumber(raw, "reviewCardsAuto"),
        terminal: optionalNumber(raw, "terminal"),
        paneControl: optionalNumber(raw, "paneControl"),
        taskNotifications: optionalNumber(raw, "taskNotifications"),
        tailiiBots: optionalBoolean(raw, "tailiiBots"),
        opsApprovals: optionalNumber(raw, "opsApprovals"),
        hostNotices: optionalBoolean(raw, "hostNotices"),
        pendingMessageState: optionalNumber(raw, "pendingMessageState"),
        agyAvailable: optionalBoolean(raw, "agyAvailable"),
        agyVersion: optionalString(raw, "agyVersion"),
        clientKind: optionalString(raw, "clientKind") === "cli" ? "cli" as const : undefined,
      });

    case "tailii_bot_request": {
      const action = requireString(raw, "action") as TailiiBotAction;
      if (!tailiiBotActions.includes(action)) throw new ProtocolDecodeError("missing-field", "action");
      return { ...raw, type, v, action, requestId: requireString(raw, "requestId"), botId: optionalString(raw, "botId") };
    }
    case "tailii_bot_result":
      return { ...raw, type, v, requestId: requireString(raw, "requestId"), ok: requireBoolean(raw, "ok") } as TailiiBotResult;
    case "host_notices":
      return { type, v, entries: requireArray(raw, "entries").slice(0, hostNoticeLimit).filter(isHostNotice) };

    case "review_cards_list_request":
    case "review_cards_get_request":
    case "review_cards_answer":
    case "review_cards_dismiss":
    case "review_cards_auto_set":
    case "review_cards_auto_result":
    case "review_cards_auto_changed":
    case "review_cards_list_response":
    case "review_cards_get_response":
    case "review_cards_answer_result":
    case "review_cards_changed": {
      const message = decodeReviewCards(raw, v);
      if (message === null) throw new ProtocolDecodeError("missing-field", type);
      return message;
    }
    case "task_list_request":
    case "task_list_response":
    case "task_detail_request":
    case "task_detail_response":
    case "task_lookup_request":
    case "task_lookup_response":
    case "task_put":
    case "task_put_result":
    case "task_merge_request":
    case "task_merge_result":
    case "task_action":
    case "task_action_result":
    case "task_schedule_put":
    case "task_schedule_remove":
    case "task_schedule_result":
    case "task_reorder":
    case "task_reorder_result":
    case "task_settings_set":
    case "task_settings_result":
    case "task_changed":
    case "task_notification":
      return decodeTaskQueue(type, v, raw);

    case "claude_update_request":
    case "codex_update_request": {
      const action = requireString(raw, "action");
      if (action !== "check" && action !== "install") throw new ProtocolDecodeError("missing-field", "action");
      return { type, v, id: requireString(raw, "id"), action };
    }
    case "claude_update_response":
    case "codex_update_response": {
      const update = requireObject(raw["update"], "update");
      const status = requireString(update, "status");
      if (!["current", "available", "updating", "updated", "failed", "unsupported", "unavailable"].includes(status)) {
        throw new ProtocolDecodeError("missing-field", "update.status");
      }
      return { type, v, id: requireString(raw, "id"), update: compact({
        status: status as CodexUpdateInfo["status"], canUpdate: requireBoolean(update, "canUpdate"),
        currentVersion: optionalString(update, "currentVersion"), latestVersion: optionalString(update, "latestVersion"),
        error: optionalString(update, "error"),
        blockedByPolicy: optionalBoolean(update, "blockedByPolicy"),
        deferredByPolicyCheck: optionalBoolean(update, "deferredByPolicyCheck"),
      }) };
    }
    case "host_update_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        version: requireString(raw, "version"),
        integrity: optionalString(raw, "integrity"),
      });

    case "host_update_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        status: requireHostUpdateStatus(raw),
        error: optionalNullableString(raw, "error") ?? null,
      };

    case "approval_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        tool: requireString(raw, "tool"),
        summary: requireString(raw, "summary"),
        cwd: requireString(raw, "cwd"),
        diff: decodeToolDiff(raw["diff"]),
        sandboxRetry: raw["sandboxRetry"] === true ? true : undefined,
        reason: optionalString(raw, "reason"),
        agentId: optionalString(raw, "agentId"),
        agentType: optionalString(raw, "agentType"),
      });

    case "approval_decision_result": {
      const status = raw["status"];
      if (status !== "applied" && status !== "stale") throw new ProtocolDecodeError("missing-field", "status");
      return { type, v, id: requireString(raw, "id"), status };
    }

    case "approval_decision": {
      const decision = requireString(raw, "decision");
      if (decision !== "allow" && decision !== "deny") {
        throw new ProtocolDecodeError("missing-field", "decision");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        decision,
        reason: optionalString(raw, "reason"),
      });
    }

    case "remote_pending": {
      const kind = requireRemotePendingKind(raw);
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        kind,
        tool: optionalString(raw, "tool"),
        sandboxRetry: raw["sandboxRetry"] === true ? true : undefined,
        reason: optionalString(raw, "reason"),
        summary: requireString(raw, "summary"),
      });
    }

    case "remote_pending_cleared":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        kind: requireRemotePendingKind(raw),
      };

    case "remote_pending_snapshot": {
      const kind = requireRemotePendingKind(raw);
      const items = requireArray(raw, "items").slice(0, REMOTE_PENDING_SNAPSHOT_MAX).map((element) => {
        const item = requireObject(element, "items");
        const tool = optionalString(item, "tool");
        const reason = optionalString(item, "reason");
        return {
          id: requireString(item, "id"),
          session: requireString(item, "session"),
          ...(tool !== undefined ? { tool } : {}),
          ...(item["sandboxRetry"] === true ? { sandboxRetry: true as const } : {}),
          ...(reason !== undefined ? { reason } : {}),
          summary: requireString(item, "summary"),
        };
      });
      return { type, v, kind, items };
    }

    case "session_list_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        limit: optionalNumber(raw, "limit"),
        cursor: optionalString(raw, "cursor"),
      });

    case "session_list_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        sessions: requireArray(raw, "sessions").map((element) => {
          const obj = requireObject(element, "sessions");
          return compact<SessionInfo>({
            name: requireString(obj, "name"),
            cwd: requireString(obj, "cwd"),
            alive: requireBoolean(obj, "alive"),
            updatedAt: optionalNumber(obj, "updatedAt"),
            claudeSessionId: optionalString(obj, "claudeSessionId"),
            agent:
              optionalString(obj, "agent") === "codex"
                ? "codex"
                : optionalString(obj, "agent") === "claude"
                  ? "claude"
                  : optionalString(obj, "agent") === "agy"
                    ? "agy"
                    : undefined,
            providerSessionId: optionalString(obj, "providerSessionId"),
            // tmux も明示値として保持する（欄なし = 未申告。iOS 側の復号と同じ規約, session-backend）。
            backend: decodeSessionBackend(optionalString(obj, "backend")),
            displayTitle: optionalString(obj, "displayTitle"),
            taskId: optionalString(obj, "taskId"),
            taskCodexSandboxScope: obj["taskCodexSandboxScope"] === "work" || obj["taskCodexSandboxScope"] === "review" ? obj["taskCodexSandboxScope"] : undefined,
            tailiiBotId: optionalString(obj, "tailiiBotId"),
            tailiiBotProjectPath: optionalString(obj, "tailiiBotProjectPath"),
            // 実行経路（api-agent）。既知値 "api" だけ採用、未知値は欄なし（端末扱い）。
            executionRoute: optionalString(obj, "executionRoute") === "api" ? "api" : undefined,
          });
        }),
        nextCursor: optionalString(raw, "nextCursor"),
        adoptedName: optionalString(raw, "adoptedName"),
        worktreePath: optionalString(raw, "worktreePath"),
        worktreeRemoved: optionalBoolean(raw, "worktreeRemoved"),
        worktreeDirty: optionalBoolean(raw, "worktreeDirty"),
        worktreeUncommittedCount: optionalNumber(raw, "worktreeUncommittedCount"),
        worktreeUnmergedCommitCount: optionalNumber(raw, "worktreeUnmergedCommitCount"),
      });

    case "session_start": {
      // agentType は "claude"|"codex"|"agy" のみ採用。未知値/未指定は undefined（host 側既定に委ねる）。
      const rawAgent = optionalString(raw, "agentType");
      const agentType =
        rawAgent === "codex" || rawAgent === "claude" || rawAgent === "agy" ? rawAgent : undefined;
      // codexSandbox は既知 3 値のみ採用（codex-input）。未知/未指定は undefined（host 既定）。
      const rawSandbox = optionalString(raw, "codexSandbox");
      const codexSandbox =
        rawSandbox === "read-only" || rawSandbox === "workspace-write" || rawSandbox === "danger-full-access"
          ? rawSandbox
          : undefined;
      // permissionMode は既知 4 値のみ採用（claude 新規起動の --permission-mode）。未知/未指定は
      // undefined（フラグ無し＝claude 既定）。
      const permissionMode = decodePermissionMode(optionalString(raw, "permissionMode"));
      // effort は既知 5 値のみ採用（claude 新規起動の --effort。起動前の工数選択）。未知/未指定は
      // undefined（フラグ無し＝claude 既定）。
      const effort = decodeEffort(optionalString(raw, "effort"));
      return compact({
        type, v,
        id: requireString(raw, "id"),
        cwd: requireString(raw, "cwd"),
        name: requireString(raw, "name"),
        baseDir: optionalString(raw, "baseDir"),
        resumeSessionId: optionalString(raw, "resumeSessionId"),
        title: optionalString(raw, "title"),
        agentType,
        model: optionalString(raw, "model"),
        // agy の起動時のモード・工数（ACP の modeId / thought_level。agy が持つ一覧から選ぶので値は決め打ちしない）。agy 以外は捨てる。
        agyMode: agentType === "agy" ? optionalString(raw, "agyMode") : undefined,
        agyEffort: agentType === "agy" ? optionalString(raw, "agyEffort") : undefined,
        permissionMode,
        effort,
        codexModel: optionalString(raw, "codexModel"),
        codexSandbox,
        codexReasoningSummary: decodeCodexReasoningSummary(raw["codexReasoningSummary"]),
        codexStartId: optionalString(raw, "codexStartId"),
        codexRecoverThreadId: optionalString(raw, "codexRecoverThreadId"),
        deferSubscribe: optionalBoolean(raw, "deferSubscribe"),
        // 出力スタイル（claude 新規起動の `--settings '{"outputStyle":…}'`）。組み込み 5 値 + カスタム名
        // （英数字・空白・`_-.`）のみ採用。不正は undefined（設定しない）。
        outputStyle: decodeOutputStyle(optionalString(raw, "outputStyle")),
        // PR / MR からの worktree 起動（`claude --worktree`）。`#123` / `123` / PR・MR の URL のみ採用。
        worktree: decodeWorktreeRef(optionalString(raw, "worktree")),
        // Task/Todo ツールの有効化（`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`）。
        todoTools: optionalBoolean(raw, "todoTools"),
        // 実行経路（api-agent）。"api" のときは apiAgent（モデル・権限・予算）が必須。未知値は端末（従来）。
        ...decodeSessionStartRoute(raw),
        tailiiBotId: optionalString(raw, "tailiiBotId"),
        tailiiBotTaskId: optionalString(raw, "tailiiBotTaskId"),
        tailiiBotMissionId: optionalString(raw, "tailiiBotMissionId"),
        tailiiBotConsultation: optionalBoolean(raw, "tailiiBotConsultation"),
        confirmTailiiBotProvider: optionalBoolean(raw, "confirmTailiiBotProvider"),
        // 他所で動いている同じ会話の確かめと開き直し（peer-takeover）。
        peerCheck: optionalBoolean(raw, "peerCheck"),
        takeOver: decodeTakeOver(raw["takeOver"]),
        allowParallel: optionalBoolean(raw, "allowParallel"),
        // 起動先の明示（tailii-chat-cli 第 2 段）。既知の値・正しい名前だけ採る。
        backend: (() => {
          const value = optionalString(raw, "backend");
          return value === "tmux" || value === "herdr" ? value : undefined;
        })(),
        herdrSession: (() => {
          const value = optionalString(raw, "herdrSession");
          // sessionMetadataStore の HERDR_SESSION_NAME_PATTERN と同じ（protocol から sessions を読み込まない）。
          return value !== undefined && /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(value) ? value : undefined;
        })(),
      });
    }

    case "session_prewarm":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        cwd: requireString(raw, "cwd"),
        name: requireString(raw, "name"),
        baseDir: optionalString(raw, "baseDir"),
        title: optionalString(raw, "title"),
        model: optionalString(raw, "model"),
        permissionMode: decodePermissionMode(optionalString(raw, "permissionMode")),
        effort: decodeEffort(optionalString(raw, "effort")),
        outputStyle: decodeOutputStyle(optionalString(raw, "outputStyle")),
        todoTools: optionalBoolean(raw, "todoTools"),
      });

    case "session_prewarm_cancel":
      return { type, v, id: requireString(raw, "id"), name: requireString(raw, "name") };

    case "session_reattach": {
      // 範囲外・非整数は指定なし扱い（全履歴の再送へ倒す。開き直し自体は拒否しない）。
      const newerThanMs = optionalNumber(raw, "newerThanMs");
      const webExecutionRoute = optionalString(raw, "webExecutionRoute");
      if (webExecutionRoute !== undefined && webExecutionRoute !== "api") {
        throw new ProtocolDecodeError("missing-field", "webExecutionRoute");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        name: requireString(raw, "name"),
        webExecutionRoute,
        webConversationId: optionalString(raw, "webConversationId"),
        newerThanMs: newerThanMs !== undefined && Number.isSafeInteger(newerThanMs) && newerThanMs >= 0
          ? newerThanMs : undefined,
      });
    }

    case "session_kill":
    case "session_idle_hint":
      return { type, v, id: requireString(raw, "id"), name: requireString(raw, "name") };

    case "codex_reasoning_summary_get":
      return compact({ type, v, id: requireString(raw, "id"), session: optionalString(raw, "session") });
    case "codex_reasoning_summary_set": {
      const summary = decodeCodexReasoningSummary(raw["summary"]);
      if (summary === undefined) throw new ProtocolDecodeError("missing-field", "summary");
      return { type, v, id: requireString(raw, "id"), session: requireString(raw, "session"), summary };
    }
    case "codex_reasoning_summary_result": {
      const status = requireString(raw, "status");
      if (status !== "ok" && status !== "unsupported" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({ type, v, id: requireString(raw, "id"), status, summary: decodeCodexReasoningSummary(raw["summary"]) });
    }
    case "codex_model_list_request":
      return { type, v, id: requireString(raw, "id") };

    case "codex_model_list_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        models: requireArray(raw, "models").map((element) => {
          const obj = requireObject(element, "models");
          const contextWindow = optionalNumber(obj, "contextWindow");
          if (contextWindow !== undefined && (!Number.isInteger(contextWindow) || contextWindow <= 0)) {
            throw new ProtocolDecodeError("missing-field", "models.contextWindow");
          }
          return compact<CodexModelInfo>({
            id: requireString(obj, "id"),
            displayName: requireString(obj, "displayName"),
            description: requireString(obj, "description"),
            contextWindow,
            defaultReasoningEffort: optionalString(obj, "defaultReasoningEffort"),
            supportedReasoningEfforts:
              obj["supportedReasoningEfforts"] === undefined
                ? undefined
                : requireStringArray(obj, "supportedReasoningEfforts"),
            isDefault: requireBoolean(obj, "isDefault"),
          });
        }),
      };

    case "codex_model_set_request":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        model: requireString(raw, "model"),
      };

    case "codex_model_set_response": {
      const status = requireString(raw, "status");
      if (status !== "updated" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        model: requireString(raw, "model"),
        status,
        error: optionalString(raw, "error"),
      });
    }

    case "claude_model_list_request":
      return { type, v, id: requireString(raw, "id") };

    case "claude_model_list_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        models: requireArray(raw, "models").map((element): ClaudeModelInfo => {
          const obj = requireObject(element, "models");
          return compact<ClaudeModelInfo>({
            id: requireString(obj, "id"),
            displayName: requireString(obj, "displayName"),
            isDefault: optionalBoolean(obj, "isDefault"),
          });
        }),
      };

    case "agy_draft_models_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
      });

    case "agy_draft_models_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        models: requireArray(raw, "models").map((element): AgyModelInfo => {
          const obj = requireObject(element, "models");
          const supportedEfforts =
            obj["supportedEfforts"] === undefined ? undefined : requireStringArray(obj, "supportedEfforts");
          return {
            modelId: requireString(obj, "modelId"),
            name: requireString(obj, "name"),
            ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
          };
        }),
        currentModelId: optionalString(raw, "currentModelId"),
        currentEffort: optionalString(raw, "currentEffort"),
        modes:
          raw["modes"] !== undefined
            ? requireArray(raw, "modes").map((element): AgyModeInfo => {
                const obj = requireObject(element, "modes");
                return { modeId: requireString(obj, "modeId"), name: requireString(obj, "name") };
              })
            : undefined,
        currentModeId: optionalString(raw, "currentModeId"),
        error: optionalString(raw, "error"),
      });

    case "agy_model_list_request":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
      });

    case "agy_model_list_response":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        models: requireArray(raw, "models").map((element): AgyModelInfo => {
          const obj = requireObject(element, "models");
          const supportedEfforts =
            obj["supportedEfforts"] === undefined ? undefined : requireStringArray(obj, "supportedEfforts");
          return {
            modelId: requireString(obj, "modelId"),
            name: requireString(obj, "name"),
            ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
          };
        }),
        currentModelId: optionalString(raw, "currentModelId"),
        efforts: raw["efforts"] === undefined ? undefined : requireStringArray(raw, "efforts"),
        currentEffort: optionalString(raw, "currentEffort"),
        modes:
          raw["modes"] !== undefined
            ? requireArray(raw, "modes").map((element): AgyModeInfo => {
                const obj = requireObject(element, "modes");
                return {
                  modeId: requireString(obj, "modeId"),
                  name: requireString(obj, "name"),
                };
              })
            : undefined,
        currentModeId: optionalString(raw, "currentModeId"),
        commands:
          raw["commands"] !== undefined
            ? requireArray(raw, "commands").map((element): SlashCommandInfo => {
                const obj = requireObject(element, "commands");
                return {
                  name: requireString(obj, "name"),
                  summary: requireString(obj, "summary"),
                };
              })
            : undefined,
      });

    case "agy_model_set_request":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        modelId: requireString(raw, "modelId"),
      });

    case "agy_model_set_response":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      });

    case "agy_mode_set_request":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        modeId: requireString(raw, "modeId"),
      });

    case "agy_mode_set_response":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      });

    case "agy_effort_set_request":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        effort: requireString(raw, "effort"),
      });

    case "agy_effort_set_response":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      });

    case "agy_commands_update":
      return {
        type, v,
        session: requireString(raw, "session"),
        commands: requireArray(raw, "commands").map((element): SlashCommandInfo => {
          const obj = requireObject(element, "commands");
          return {
            name: requireString(obj, "name"),
            summary: requireString(obj, "summary"),
          };
        }),
      };

    case "official_app_status_request":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        provider: decodeOfficialAppProvider(raw, "provider"),
      };

    case "official_app_status_response": {
      const state = requireString(raw, "state");
      if (state !== "active" && state !== "inactive" && state !== "unavailable") {
        throw new ProtocolDecodeError("missing-field", "state");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        provider: decodeOfficialAppProvider(raw, "provider"),
        version: optionalString(raw, "version"),
        state,
        canOpen: requireBoolean(raw, "canOpen"),
        canStart: requireBoolean(raw, "canStart"),
        launchUrl: optionalString(raw, "launchUrl"),
        unavailableReason: optionalString(raw, "unavailableReason"),
      });
    }

    case "official_app_action_request": {
      const action = requireString(raw, "action");
      if (action !== "open" && action !== "repair" && action !== "stop") {
        throw new ProtocolDecodeError("missing-field", "action");
      }
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        provider: decodeOfficialAppProvider(raw, "provider"),
        action,
        automaticEnable: requireBoolean(raw, "automaticEnable"),
        paired: requireBoolean(raw, "paired"),
      };
    }

    case "official_app_action_response": {
      const outcome = requireString(raw, "outcome");
      if (
        outcome !== "open" &&
        outcome !== "pair" &&
        outcome !== "stopped" &&
        outcome !== "unavailable"
      ) {
        throw new ProtocolDecodeError("missing-field", "outcome");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        provider: decodeOfficialAppProvider(raw, "provider"),
        outcome,
        launchUrl: optionalString(raw, "launchUrl"),
        manualPairingCode: optionalString(raw, "manualPairingCode"),
        expiresAt: optionalNumber(raw, "expiresAt"),
        unavailableReason: optionalString(raw, "unavailableReason"),
      });
    }

    case "codex_turn_start":
      const rawTurnSandbox = optionalString(raw, "sandbox");
      const sandbox = rawTurnSandbox === "read-only" || rawTurnSandbox === "workspace-write" || rawTurnSandbox === "danger-full-access"
        ? rawTurnSandbox : undefined;
      const rawApprovalPolicy = optionalString(raw, "approvalPolicy");
      const approvalPolicy =
        rawApprovalPolicy === "untrusted" || rawApprovalPolicy === "on-request" || rawApprovalPolicy === "never"
          ? rawApprovalPolicy
          : undefined;
      const rawCollaborationMode = optionalString(raw, "collaborationMode");
      const collaborationMode =
        rawCollaborationMode === "plan" || rawCollaborationMode === "default" ? rawCollaborationMode : undefined;
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        text: requireString(raw, "text"),
        clientUserMessageId: optionalString(raw, "clientUserMessageId"),
        opsNormalTurn: optionalBoolean(raw, "opsNormalTurn") === true ? true as const : undefined,
        expectedConversationId: optionalString(raw, "expectedConversationId"),
        expectedCwd: optionalString(raw, "expectedCwd"),
        reviewFeedback: optionalBoolean(raw, "reviewFeedback"),
        effort: optionalString(raw, "effort"),
        approvalPolicy,
        sandbox,
        taskSandboxOverride: sandbox !== undefined && optionalBoolean(raw, "taskSandboxOverride") === true ? true : undefined,
        explicitRetry: optionalBoolean(raw, "explicitRetry"),
        collaborationMode,
      });

    case "codex_turn_start_result": {
      const status = requireString(raw, "status");
      if (status !== "started" && status !== "duplicate" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({ type, v, id: requireString(raw, "id"), status, error: optionalString(raw, "error"), mergeQueued: optionalBoolean(raw, "mergeQueued") });
    }

    case "codex_turn_interrupt":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
      };

    case "agy_turn_start": {
      const images =
        raw["images"] === undefined
          ? undefined
          : requireArray(raw, "images").map((element): AgyTurnImage => {
              const obj = requireObject(element, "images");
              return {
                data: requireString(obj, "data"),
                mimeType: requireString(obj, "mimeType"),
              };
            });
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        text: requireString(raw, "text"),
        clientUserMessageId: optionalString(raw, "clientUserMessageId"),
        images,
      });
    }

    case "agy_turn_start_result": {
      const status = requireString(raw, "status");
      if (status !== "started" && status !== "duplicate" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
        clientUserMessageId: optionalString(raw, "clientUserMessageId"),
        status,
        error: optionalString(raw, "error"),
      });
    }

    case "agy_turn_interrupt":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        session: requireString(raw, "session"),
      });

    case "codex_goal_request": {
      const action = requireString(raw, "action");
      if (action !== "get" && action !== "set" && action !== "clear") {
        throw new ProtocolDecodeError("missing-field", "action");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        action,
        objective: optionalString(raw, "objective"),
        status: optionalString(raw, "status"),
        tokenBudget: optionalNumber(raw, "tokenBudget"),
      });
    }

    case "codex_goal_response": {
      const status = requireString(raw, "status");
      if (status !== "ok" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        status,
        goal: raw["goal"] === undefined ? undefined : decodeCodexGoal(raw["goal"]),
        cleared: optionalBoolean(raw, "cleared"),
        error: optionalString(raw, "error"),
      });
    }

    case "codex_goal_state":
      return compact({
        type, v,
        session: requireString(raw, "session"),
        goal: raw["goal"] === undefined ? undefined : decodeCodexGoal(raw["goal"]),
      });

    case "session_processing_state": {
      const startedAtMs = optionalNumber(raw, "startedAtMs");
      return compact({
        type, v,
        session: requireString(raw, "session"),
        active: requireBoolean(raw, "active"),
        startedAtMs: startedAtMs !== undefined && startedAtMs > 0 ? startedAtMs : undefined,
      });
    }

    case "chat_send": {
      const text = requireString(raw, "text");
      if (text.length === 0) throw new ProtocolDecodeError("missing-field", "text");
      const expectedConversationId = optionalString(raw, "expectedConversationId");
      const expectedExecutionRoute = raw["expectedExecutionRoute"];
      if (expectedExecutionRoute !== undefined &&
          ((expectedExecutionRoute !== "api" && expectedExecutionRoute !== "terminal") || !expectedConversationId)) {
        throw new ProtocolDecodeError("missing-field", "expectedExecutionRoute");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        clientMessageId: requireString(raw, "clientMessageId"),
        text,
        opsNormalTurn: optionalBoolean(raw, "opsNormalTurn") === true ? true as const : undefined,
        opsExpectedPermissionMode: optionalString(raw, "opsExpectedPermissionMode"),
        expectedConversationId, expectedExecutionRoute,
        expectedCwd: optionalString(raw, "expectedCwd"),
        reviewFeedback: optionalBoolean(raw, "reviewFeedback"),
        explicitRetry: optionalBoolean(raw, "explicitRetry"),
        background: optionalBoolean(raw, "background"),
        cancelQuestionId: optionalString(raw, "cancelQuestionId"),
      });
    }

    case "chat_send_result": {
      const status = requireString(raw, "status");
      if (status !== "accepted" && status !== "duplicate" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({ type, v, id: requireString(raw, "id"), status, error: optionalString(raw, "error"), mergeQueued: optionalBoolean(raw, "mergeQueued") });
    }

    case "pending_message_delete": {
      const kind = requireString(raw, "kind");
      if (kind !== "chat" && kind !== "codex") {
        throw new ProtocolDecodeError("missing-field", "kind");
      }
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        clientMessageId: requireString(raw, "clientMessageId"),
        kind,
      };
    }

    case "pending_message_delete_result": {
      const status = requireString(raw, "status");
      if (status !== "deleted" && status !== "not_found" &&
        status !== "processing" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({ type, v, id: requireString(raw, "id"), status, error: optionalString(raw, "error") });
    }

    case "codex_confirmed_permissions": {
      const session = requireString(raw, "session");
      const snapshot = decodeCodexConfirmedPermissions(raw);
      if (!session || snapshot === null) throw new ProtocolDecodeError("missing-field", "codex_confirmed_permissions session/state");
      return { type, v, session, ...snapshot };
    }
    case "pending_message_state": {
      const kind = requireString(raw, "kind");
      const state = requireString(raw, "state");
      if (kind !== "chat" && kind !== "codex") throw new ProtocolDecodeError("missing-field", "kind");
      if (state !== "held" && state !== "started" && state !== "finished") {
        throw new ProtocolDecodeError("missing-field", "state");
      }
      return { type, v, session: requireString(raw, "session"),
        clientMessageId: requireString(raw, "clientMessageId"), kind, state };
    }

    case "pending_message_state_reset":
      return { type, v, available: requireBoolean(raw, "available") };

    case "chat_receipt_query":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        clientMessageId: requireString(raw, "clientMessageId"),
        ...(raw["watchPendingMessage"] === true ? { watchPendingMessage: true } : {}),
      };

    case "chat_receipt_query_result": {
      const status = requireString(raw, "status");
      if (status !== "delivered" && status !== "deleted" && status !== "uncertain" &&
        status !== "pending" && status !== "unknown") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return { type, v, id: requireString(raw, "id"), status, ...(raw["blocked"] === true ? { blocked: true } : {}) };
    }

    case "chat_send_now":
      return compact({ type, v, id: requireString(raw, "id"), session: requireString(raw, "session"),
        expectedApiConversationId: raw["expectedApiConversationId"] === undefined ? undefined : requireString(raw, "expectedApiConversationId") });

    case "chat_send_now_result": {
      const status = requireString(raw, "status");
      if (status !== "sent" && status !== "nothing_queued" &&
        status !== "blocked" && status !== "failed") {
        throw new ProtocolDecodeError("missing-field", "status");
      }
      return compact({ type, v, id: requireString(raw, "id"), status, error: optionalString(raw, "error") });
    }

    case "error":
      return compact({
        type, v,
        id: optionalString(raw, "id"),
        code: requireString(raw, "code"),
        message: requireString(raw, "message"),
        conversationId: optionalString(raw, "conversationId"),
      });

    case "image_available":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        path: requireString(raw, "path"),
        mime: requireString(raw, "mime"),
        thumbnail: requireString(raw, "thumbnail"),
        width: requireNumber(raw, "width"),
        height: requireNumber(raw, "height"),
        relatedApprovalId: optionalString(raw, "relatedApprovalId"),
      });

    case "usage_request": {
      const rawAgent = optionalString(raw, "agentType");
      return compact({
        type, v,
        id: requireString(raw, "id"),
        agentType: rawAgent === "claude" || rawAgent === "codex" || rawAgent === "agy" ? rawAgent : undefined,
      });
    }

    case "image_fetch_request": {
      // 表示サイズ（image-fetch-display）。範囲外・非整数は指定なし扱いにして原本を返す
      // （要求そのものは拒否しない＝画像が開けなくなる側へ倒さない）。
      const maxPixelSize = optionalNumber(raw, "maxPixelSize");
      return compact({
        type, v,
        id: requireString(raw, "id"),
        maxPixelSize: maxPixelSize !== undefined && Number.isInteger(maxPixelSize)
          && maxPixelSize >= IMAGE_FETCH_MIN_PIXEL_SIZE && maxPixelSize <= IMAGE_FETCH_MAX_PIXEL_SIZE
          ? maxPixelSize : undefined,
      });
    }

    case "account_usage_request": {
      return compact({
        type, v, id: requireString(raw, "id"),
        scope: isAccountUsageScope(raw["scope"]) ? raw["scope"] : undefined,
        partial: optionalBoolean(raw, "partial"),
        apiCredentials: decodeApiUsageCredentials(raw["apiCredentials"]),
      });
    }
    case "api_usage_options_request":
    case "api_delegate_cancel":
      return { type, v, id: requireString(raw, "id") };
    case "api_delegate_options_request":
      return compact({ type, v, id: requireString(raw, "id"), keySources: decodeApiUsageCredentials(raw["keySources"]), claudeModels: decodeApiClaudeModelsSelection(raw["claudeModels"]),
        includeJobs: raw["includeJobs"] === true ? true as const : undefined });
    case "api_usage_options_response":
      return { type, v, id: requireString(raw, "id"), supported: requireBoolean(raw, "supported") };
    case "api_federation_check_request":
      return { type, v, id: requireString(raw, "id"), selection: decodeFederationSelection(requireObject(raw["selection"], "selection")) };
    case "api_delegate_key_register_request": {
      const provider = requireString(raw, "provider");
      if (provider !== "claude" && provider !== "openai") throw new Error("invalid API provider");
      return { type, v, id: requireString(raw, "id"), provider, apiKey: requireString(raw, "apiKey") };
    }
    case "api_delegate_key_register_response":
      return compact({ type, v, id: requireString(raw, "id"), success: requireBoolean(raw, "success"), error: optionalString(raw, "error") });
    case "api_federation_check_response": {
      const status = requireObject(raw["status"], "status");
      return { type, v, id: requireString(raw, "id"), status: compact({ authenticated: requireBoolean(status, "authenticated"), expiresAt: optionalNumber(status, "expiresAt"), error: optionalString(status, "error") }) };
    }
    case "api_federation_create_request": {
      const config = requireObject(raw["configuration"], "configuration");
      return { type, v, id: requireString(raw, "id"), configuration: compact({ profile: requireString(config, "profile"), organizationId: requireString(config, "organizationId"),
        federationRuleId: requireString(config, "federationRuleId"), serviceAccountId: optionalString(config, "serviceAccountId"), workspaceId: optionalString(config, "workspaceId"), identityTokenPath: requireString(config, "identityTokenPath") }) };
    }
    case "api_federation_create_response":
      return compact({ type, v, id: requireString(raw, "id"), profile: raw["profile"] === undefined ? undefined : decodeFederationProfile(requireObject(raw["profile"], "profile")), error: optionalString(raw, "error") });
    case "api_delegate_options_response":
      return compact({ type, v, id: requireString(raw, "id"), supported: requireBoolean(raw, "supported"),
        supportsAttachments: optionalBoolean(raw, "supportsAttachments"), supportsHistory: optionalBoolean(raw, "supportsHistory"), supportsOpenAI: optionalBoolean(raw, "supportsOpenAI"),
        supportsJobs: raw["supportsJobs"] === true ? true as const : undefined,
        federation: raw["federation"] === undefined ? undefined : (() => { const value = requireObject(raw["federation"], "federation");
          return compact({ profiles: requireArray(value, "profiles").slice(0, 32).map((item) => decodeFederationProfile(requireObject(item, "profiles"))), error: optionalString(value, "error") }); })(),
        hostApiKeys: decodeApiDelegateHostKeys(raw["hostApiKeys"]), jobHostApiKeys: decodeApiDelegateHostKeys(raw["jobHostApiKeys"]),
        claudeModels: decodeApiClaudeModelsResult(raw["claudeModels"]) });
    case "api_delegate_request":
      return { type, v, id: requireString(raw, "id"), request: decodeApiDelegateRequest(requireObject(raw["request"], "request")) };
    case "api_delegate_response": {
      const result = raw["result"];
      return result === undefined
        ? compact({ type, v, id: requireString(raw, "id"), error: optionalString(raw, "error") })
        : { type, v, id: requireString(raw, "id"), result: decodeApiDelegateResult(result) };
    }
    case "api_delegate_job_request": {
      const envelope = compact({ type, v, id: requireString(raw, "id"), jobId: requireApiDelegateJobId(raw),
        acceptsEmptyMaxTokensResult: optionalBoolean(raw, "acceptsEmptyMaxTokensResult") } as const);
      const action = raw["action"];
      if ((action === "status" || action === "cancel") && raw["request"] === undefined) return { ...envelope, action };
      if (action === "start") {
        const request = requireObject(raw["request"], "request");
        const keySource = request["keySource"] === undefined ? undefined : requireObject(request["keySource"], "keySource");
        const provider = request["provider"];
        if ((provider === undefined || provider === "claude" || provider === "openai") &&
            (request["imageOptions"] === undefined || provider === "openai") &&
            request["apiKey"] === "" && request["useHostApiKey"] === true && request["federation"] === undefined &&
            (keySource === undefined || (
              (keySource["apiKey"] === undefined || keySource["apiKey"] === "") &&
              (keySource["mode"] === "automatic" || keySource["mode"] === "file" || keySource["mode"] === "environment")
            ))) {
          return { ...envelope, action, request: decodeApiDelegateRequest(request) };
        }
      }
      throw new ProtocolDecodeError("missing-field", "api_delegate_job_request");
    }
    case "api_delegate_job_response": {
      const envelope = { type, v, id: requireString(raw, "id"), jobId: requireApiDelegateJobId(raw) } as const;
      const state = raw["state"];
      if (state === "succeeded") return { ...envelope, state, result: decodeApiDelegateResult(raw["result"]) };
      if (raw["result"] === undefined) {
        if (state === "running") return { ...envelope, state };
        if (state === "failed" || state === "cancelled" || state === "unknown") return compact({ ...envelope, state, error: optionalString(raw, "error") });
      }
      throw new ProtocolDecodeError("missing-field", "state");
    }
    case "file_fetch_cancel":
    case "question_dismiss":
    case "claude_session_list_request":
      return { type, v, id: requireString(raw, "id") };

    case "image_fetch_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        seq: requireNumber(raw, "seq"),
        data: requireString(raw, "data"),
        eof: requireBoolean(raw, "eof"),
        mime: requireString(raw, "mime"),
      };

    case "subagent_transcript_request": {
      const before = optionalNumber(raw, "before");
      if (before !== undefined && (!Number.isInteger(before) || before < 0)) {
        throw new ProtocolDecodeError("missing-field", "before");
      }
      return compact({
        type, v, id: requireString(raw, "id"), nodeId: requireString(raw, "nodeId"), before,
        session: optionalString(raw, "session"),
      });
    }

    case "history_page_request": {
      const limit = requireNumber(raw, "limit");
      if (!Number.isInteger(limit) || limit < 1) throw new ProtocolDecodeError("missing-field", "limit");
      const rawMaxBytes = raw["maxBytes"];
      if (rawMaxBytes !== undefined && (typeof rawMaxBytes !== "number" || !Number.isSafeInteger(rawMaxBytes) || rawMaxBytes < 1)) {
        throw new ProtocolDecodeError("missing-field", "maxBytes");
      }
      const maxBytes = rawMaxBytes === undefined ? undefined : Math.min(rawMaxBytes, HISTORY_PAGE_MAX_BYTES_CAP);
      const rawAllowOmit = raw["allowOmitOversized"];
      if (rawAllowOmit !== undefined && typeof rawAllowOmit !== "boolean") {
        throw new ProtocolDecodeError("missing-field", "allowOmitOversized");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        name: requireString(raw, "name"),
        beforeStreamId: optionalString(raw, "beforeStreamId"),
        beforeToolId: optionalString(raw, "beforeToolId"),
        limit: Math.min(limit, HISTORY_PAGE_MAX_LIMIT),
        maxBytes,
        allowOmitOversized: rawAllowOmit === true ? true : undefined,
      });
    }

    case "history_page_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        lines: requireStringArray(raw, "lines"),
        hasMore: requireBoolean(raw, "hasMore"),
        hostNowMs: requireNumber(raw, "hostNowMs"),
        anchorMissing: raw["anchorMissing"] === true ? true : undefined,
      });

    case "subagent_transcript_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        nodeId: requireString(raw, "nodeId"),
        entries: requireArray(raw, "entries").map((element) => {
          const entry = requireObject(element, "entries");
          const role = requireString(entry, "role");
          if (role !== "user" && role !== "assistant" && role !== "tool") {
            throw new ProtocolDecodeError("missing-field", "entries.role");
          }
          const rawKind = optionalString(entry, "kind");
          const kind = role === "tool" && (rawKind === "tool_use" || rawKind === "tool_result")
            ? rawKind : undefined;
          return compact<SubagentTranscriptEntry>({
            role,
            text: requireString(entry, "text"),
            ts: optionalNumber(entry, "ts"),
            kind,
            toolUseId: kind === "tool_use" ? optionalString(entry, "toolUseId") : undefined,
          });
        }),
        omitted: requireNumber(raw, "omitted"),
      };

    case "codex_reasoning_summary":
    case "session_codex_reasoning_summary": {
      const state = requireString(raw, "state");
      if (state !== "receiving" && state !== "complete" && state !== "paused" && state !== "remove") {
        throw new ProtocolDecodeError("missing-field", "state");
      }
      const summary = {
        v, id: requireString(raw, "id"), turnId: requireString(raw, "turnId"),
        paragraphs: requireStringArray(raw, "paragraphs"), state,
        ...compact({ beforeStreamId: optionalString(raw, "beforeStreamId") }),
      } as const;
      if (type === "codex_reasoning_summary") return { type, ...summary };
      return { type, ...summary, session: requireString(raw, "session"), serverSeq: requireNumber(raw, "serverSeq") };
    }

    case "chat_stream_alias":
      return {
        type, v,
        streamId: requireString(raw, "streamId"),
        aliasStreamIds: requireStringArray(raw, "aliasStreamIds"),
      };

    case "chat_output": {
      const role = requireString(raw, "role");
      if (role !== "assistant" && role !== "user" && role !== "system") {
        throw new ProtocolDecodeError("missing-field", "role");
      }
      return {
        type, v,
        streamId: requireString(raw, "streamId"),
        role,
        text: requireString(raw, "text"),
        eof: requireBoolean(raw, "eof"),
      };
    }

    case "session_chat_stream_alias":
      return {
        type, v,
        session: requireString(raw, "session"),
        serverSeq: requireNumber(raw, "serverSeq"),
        streamId: requireString(raw, "streamId"),
        aliasStreamIds: requireStringArray(raw, "aliasStreamIds"),
      };

    case "session_chat_output": {
      const role = requireString(raw, "role");
      if (role !== "assistant" && role !== "user" && role !== "system") {
        throw new ProtocolDecodeError("missing-field", "role");
      }
      return {
        type, v,
        session: requireString(raw, "session"),
        serverSeq: requireNumber(raw, "serverSeq"),
        streamId: requireString(raw, "streamId"),
        role,
        text: requireString(raw, "text"),
        eof: requireBoolean(raw, "eof"),
      };
    }

    case "tool_activity":
      return { type, v, activity: decodeToolActivity(raw) };

    case "session_tool_activity":
      return {
        type, v,
        session: requireString(raw, "session"),
        serverSeq: requireNumber(raw, "serverSeq"),
        activity: decodeToolActivity(raw),
      };

    case "subagent_node":
      return { type, v, node: decodeSubagentNode(raw) };

    case "pane_preview": {
      const mode = optionalString(raw, "mode");
      if (mode !== undefined && mode !== "codex_terminal") {
        throw new ProtocolDecodeError("missing-field", "mode");
      }
      return compact({
        type, v,
        session: requireString(raw, "session"),
        seq: requireNumber(raw, "seq"),
        active: requireBoolean(raw, "active"),
        text: requireString(raw, "text"),
        mode,
      });
    }

    case "input_suggestion":
    case "input_residue":
    case "chat_prompt_cancelled":
      return {
        type, v,
        session: requireString(raw, "session"),
        text: requireString(raw, "text"),
      };

    case "session_preview_watch":
      return { type, v, enabled: requireBoolean(raw, "enabled") };

    case "claude_session_copied":
      return {
        type, v, session: requireString(raw, "session"),
        previousId: requireString(raw, "previousId"), sessionId: requireString(raw, "sessionId"),
      };
    case "session_liveness_event":
      return {
        type, v,
        session: requireString(raw, "session"),
        alive: requireBoolean(raw, "alive"),
      };

    case "pane_control": {
      const key = raw["key"] === undefined ? undefined : requireString(raw, "key") as PaneControlKey;
      const frameId = raw["frameId"] === undefined ? undefined : requireString(raw, "frameId");
      const agySessionId = raw["agySessionId"] === undefined ? undefined : requireString(raw, "agySessionId");
      const openAgy = raw["openAgy"];
      const closeAgy = raw["closeAgy"];
      const input = raw["input"] === undefined ? undefined : requireString(raw, "input");
      const typed = raw["typed"];
      const modifiers = raw["modifiers"];
      const returnFrame = raw["returnFrame"];
      const repeatCount = raw["repeatCount"];
      if (modifiers !== undefined && (!validPaneControlModifiers(modifiers) || (key === undefined &&
        (input === undefined || typed !== true || !validPaneControlModifiedCharacter(input))))) {
        throw new ProtocolDecodeError("missing-field", "modifiers");
      }
      if (typed !== undefined && (typed !== true || input === undefined)) throw new ProtocolDecodeError("missing-field", "typed");
      if (returnFrame !== undefined && (returnFrame !== true || (key === undefined && input === undefined))) {
        throw new ProtocolDecodeError("missing-field", "returnFrame");
      }
      if (repeatCount !== undefined && !validPaneControlRepeat(key, modifiers, repeatCount)) {
        throw new ProtocolDecodeError("missing-field", "repeatCount");
      }
      if (key !== undefined && !PANE_CONTROL_KEYS.includes(key)) throw new ProtocolDecodeError("missing-field", "key");
      if (input !== undefined && !validPaneControlInput(input)) throw new ProtocolDecodeError("missing-field", "input");
      if (openAgy !== undefined && openAgy !== true) throw new ProtocolDecodeError("missing-field", "openAgy");
      if (closeAgy !== undefined && closeAgy !== true) throw new ProtocolDecodeError("missing-field", "closeAgy");
      const operations = [key, input, closeAgy].filter((value) => value !== undefined).length;
      if (operations > 1 || (openAgy === true && operations !== 0) ||
        (operations === 1) !== (frameId !== undefined) || (frameId !== undefined && (frameId.length === 0 || frameId.length > 80))) {
        throw new ProtocolDecodeError("missing-field", "frameId");
      }
      if (agySessionId === undefined && (openAgy === true || closeAgy === true)) {
        throw new ProtocolDecodeError("missing-field", "agySessionId");
      }
      return compact({ type, v, id: requireString(raw, "id"), session: requireString(raw, "session"),
        key, frameId, agySessionId, openAgy, closeAgy, input, typed, modifiers, returnFrame, repeatCount });
    }
    case "pane_control_result": {
      const ok = requireBoolean(raw, "ok");
      const text = optionalString(raw, "text");
      const ansi = raw["ansi"] === undefined ? undefined : requireString(raw, "ansi");
      const frameId = optionalString(raw, "frameId");
      if ((text !== undefined) !== (frameId !== undefined) || (!ok && text !== undefined) ||
        (ansi !== undefined && (text === undefined || (ansi.replace(/\x1b\[[0-9;:]*m/gu, "") !== text || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(text))))) {
        throw new ProtocolDecodeError("missing-field", "frameId");
      }
      const paneControlKeys = raw["paneControlKeys"] === undefined ? undefined : requireNumber(raw, "paneControlKeys");
      if (paneControlKeys !== undefined && (text === undefined || !Number.isSafeInteger(paneControlKeys) || paneControlKeys < 1)) {
        throw new ProtocolDecodeError("missing-field", "paneControlKeys");
      }
      const paneControlMove = raw["paneControlMove"] === undefined ? undefined : requireNumber(raw, "paneControlMove");
      if (paneControlMove !== undefined && (text === undefined || !Number.isSafeInteger(paneControlMove) || paneControlMove < 1)) {
        throw new ProtocolDecodeError("missing-field", "paneControlMove");
      }
      let cursor: { x: number; y: number; on: boolean } | undefined;
      const rawCursor = raw["cursor"];
      if (rawCursor !== undefined) {
        if (text === undefined) throw new ProtocolDecodeError("missing-field", "cursor");
        const value = requireObject(rawCursor, "cursor");
        const x = requireNumber(value, "x"), y = requireNumber(value, "y"), on = requireBoolean(value, "on");
        if (!Number.isSafeInteger(x) || x < 0 || !Number.isSafeInteger(y) || y < 0 || y >= text.split("\n").length) {
          throw new ProtocolDecodeError("missing-field", "cursor");
        }
        cursor = { x, y, on };
      }
      return compact({ type, v, id: requireString(raw, "id"), session: requireString(raw, "session"), ok, text, ansi, cursor, paneControlKeys, paneControlMove, frameId,
        error: optionalNullableString(raw, "error") });
    }

    case "pane_choice_send":
    case "pane_key_send":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        key: requireString(raw, "key"),
        dialogReady: type === "pane_key_send" ? optionalBoolean(raw, "dialogReady") : undefined,
        dialogSelected: type === "pane_key_send" ? optionalString(raw, "dialogSelected") : undefined,
        expectedApiConversationId: type === "pane_key_send" && raw["expectedApiConversationId"] !== undefined
          ? requireString(raw, "expectedApiConversationId") : undefined,
      });

    case "input_residue_action": {
      const action = requireString(raw, "action");
      if (action !== "submit" && action !== "clear" && action !== "stash") {
        throw new ProtocolDecodeError("missing-field", "action");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        action,
        text: requireString(raw, "text"),
        dialogWaiting: optionalBoolean(raw, "dialogWaiting"),
      });
    }

    case "login_code_send":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        code: requireString(raw, "code"),
      };

    case "pane_choice_send_result":
    case "pane_key_send_result":
    case "input_residue_action_result":
    case "login_code_send_result":
    case "session_title_set_result":
    case "codex_thread_title_set_result":
      return {
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        error: optionalNullableString(raw, "error") ?? null,
      };

    case "codex_archive_capability":
      return compact({ type, v, id: requireString(raw, "id"), start: optionalBoolean(raw, "start") });
    case "codex_archive_list":
      return compact({ type, v, id: requireString(raw, "id"), cwd: optionalString(raw, "cwd"),
        query: optionalString(raw, "query"), cursor: optionalString(raw, "cursor"), limit: optionalNumber(raw, "limit") });
    case "codex_archive_state":
      return compact({ type, v, id: requireString(raw, "id"), conversationId: requireString(raw, "conversationId"),
        operationId: optionalString(raw, "operationId") });
    case "codex_archive_history":
      return compact({ type, v, id: requireString(raw, "id"), conversationId: requireString(raw, "conversationId"),
        offset: optionalNumber(raw, "offset"), limit: optionalNumber(raw, "limit") });
    case "codex_archive_change":
      return compact({ type, v, id: requireString(raw, "id"), conversationId: requireString(raw, "conversationId"),
        archived: requireBoolean(raw, "archived"), confirmRelated: optionalBoolean(raw, "confirmRelated") });
    case "codex_archive_capability_result": {
      const capability = decodeCodexArchiveCapability(raw["capability"]);
      if (capability === undefined) throw new ProtocolDecodeError("missing-field", "capability");
      return { type, v, id: requireString(raw, "id"), capability };
    }
    case "codex_archive_list_result":
      return compact({ type, v, id: requireString(raw, "id"), conversations: requireArray(raw, "conversations").map(decodeConversationRow),
        nextCursor: optionalString(raw, "nextCursor") });
    case "codex_archive_state_result":
      return compact({ type, v, id: requireString(raw, "id"), archiveState: decodeCodexArchiveState(raw),
        conversation: raw["conversation"] === undefined ? undefined : decodeConversationRow(raw["conversation"]),
        operationId: optionalString(raw, "operationId"), result: decodeCodexArchiveChangeResult(raw["result"]) });
    case "codex_archive_history_result":
      return compact({ type, v, id: requireString(raw, "id"), lines: requireArray(raw, "lines").map((line) => {
        if (typeof line !== "string") throw new ProtocolDecodeError("missing-field", "lines");
        return line;
      }), contentCheckpoint: decodeCodexContentCheckpoint(raw["contentCheckpoint"]), nextOffset: optionalNumber(raw, "nextOffset") });
    case "codex_archive_change_result": {
      const result = decodeCodexArchiveChangeResult(raw["result"]);
      if (result === undefined) throw new ProtocolDecodeError("missing-field", "result");
      return { type, v, id: requireString(raw, "id"), archiveState: decodeCodexArchiveState(raw), result };
    }
    case "codex_archive_changed":
      return compact({ type, v, conversationId: optionalString(raw, "conversationId") });
    case "conversation_delete_prepare_result":
      return compact({ type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        archiveDeleteToken: optionalString(raw, "archiveDeleteToken"), error: optionalString(raw, "error") });
    case "conversation_delete_prepare":
      if (requireString(raw, "agent") !== "codex") throw new ProtocolDecodeError("missing-field", "agent");
      return { type, v, id: requireString(raw, "id"), sessionId: requireString(raw, "sessionId"), agent: "codex" };
    case "conversation_delete_result":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        archiveDeleteAborted: optionalBoolean(raw, "archiveDeleteAborted"),
        error: optionalNullableString(raw, "error") ?? null,
        worktreePath: optionalString(raw, "worktreePath"),
        worktreeRemoved: optionalBoolean(raw, "worktreeRemoved"),
        worktreeDirty: optionalBoolean(raw, "worktreeDirty"),
        worktreeUncommittedCount: optionalNumber(raw, "worktreeUncommittedCount"),
        worktreeUnmergedCommitCount: optionalNumber(raw, "worktreeUnmergedCommitCount"),
      });

    case "session_title_set":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        title: requireString(raw, "title"),
      };

    case "codex_thread_title_set":
      return {
        type, v,
        id: requireString(raw, "id"),
        threadId: requireString(raw, "threadId"),
        title: requireString(raw, "title"),
      };

    case "conversation_delete": {
      const agent = requireString(raw, "agent");
      if (agent !== "claude" && agent !== "codex") throw new ProtocolDecodeError("missing-field", "agent");
      return compact({
        type, v,
        id: requireString(raw, "id"),
        sessionId: requireString(raw, "sessionId"),
        agent,
        archiveDeleteToken: optionalString(raw, "archiveDeleteToken"),
      });
    }

    case "chat_pending_query":
      return { type, v, id: requireString(raw, "id"), session: requireString(raw, "session") };

    case "session_alive_query":
      return { type, v, id: requireString(raw, "id"), name: requireString(raw, "name") };

    case "session_alive_query_result":
      return compact({ type, v, id: requireString(raw, "id"), name: requireString(raw, "name"), alive: optionalBoolean(raw, "alive") });

    case "chat_pending_query_result": {
      const question = raw["question"];
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        processing: requireBoolean(raw, "processing"),
        ...(question !== undefined && question !== null ? (() => {
          const obj = requireObject(question, "question");
          return { question: { id: requireString(obj, "id"), questions: decodeQuestionPromptQuestions(obj) } };
        })() : {}),
      };
    }

    case "question_prompt":
      return {
        type, v,
        id: requireString(raw, "id"),
        questions: decodeQuestionPromptQuestions(raw),
      };

    case "question_answer":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        answers: requireArray(raw, "answers").map((element) => {
          const obj = requireObject(element, "answers");
          return compact<QuestionAnswer>({
            questionIndex: requireNumber(obj, "questionIndex"),
            selectedOptionIndexes: requireArray(obj, "selectedOptionIndexes").map((index) => {
              if (typeof index !== "number") throw new ProtocolDecodeError("missing-field", "selectedOptionIndexes");
              return index;
            }),
            otherText: optionalString(obj, "otherText"),
            skip: optionalBoolean(obj, "skip"),
            multiSelect: optionalBoolean(obj, "multiSelect") ?? false,
          });
        }),
      };

    case "usage_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        inputTokens: requireNumber(raw, "inputTokens"),
        outputTokens: requireNumber(raw, "outputTokens"),
        cacheReadTokens: requireNumber(raw, "cacheReadTokens"),
        cacheCreationTokens: requireNumber(raw, "cacheCreationTokens"),
        turns: requireNumber(raw, "turns"),
        fiveHourUtilization: optionalNumber(raw, "fiveHourUtilization"),
        fiveHourResetsAt: optionalString(raw, "fiveHourResetsAt"),
        sevenDayUtilization: optionalNumber(raw, "sevenDayUtilization"),
        sevenDayResetsAt: optionalString(raw, "sevenDayResetsAt"),
        sevenDayFableUtilization: optionalNumber(raw, "sevenDayFableUtilization"),
        sevenDayFableResetsAt: optionalString(raw, "sevenDayFableResetsAt"),
      });

    case "account_usage_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        scope: isAccountUsageScope(raw["scope"]) ? raw["scope"] : undefined,
        pending: decodeAccountUsagePending(raw["pending"]),
        claude: decodeClaudeAccountUsage(raw["claude"]),
        codex: decodeCodexAccountUsage(raw["codex"]),
        agy: decodeAgyAccountUsage(raw["agy"]),
        agyError: optionalString(raw, "agyError"),
        claudeError: optionalString(raw, "claudeError"),
        codexError: optionalString(raw, "codexError"),
        openaiApi: decodeOpenAIApiUsage(raw["openaiApi"]),
        openaiApiError: optionalString(raw, "openaiApiError"),
        claudeApi: decodeOpenAIApiUsage(raw["claudeApi"]),
        claudeApiError: optionalString(raw, "claudeApiError"),
        host: decodeHostVersions(raw["host"]),
        fetchedAt: optionalString(raw, "fetchedAt"),
      });

    case "mode_get":
      return { type, v, id: requireString(raw, "id"), session: requireString(raw, "session") };

    case "mode_set":
      return {
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        mode: requireString(raw, "mode"),
      };

    case "mode_set_response":
      return { type, v, id: requireString(raw, "id"), mode: requireString(raw, "mode") };

    case "slash_list_request":
      return compact({ type, v, id: requireString(raw, "id"), cwd: optionalString(raw, "cwd"),
        session: optionalString(raw, "session") });

    case "peer_session_list_request":
      return { type, v, id: requireString(raw, "id") };

    case "peer_session_list_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        peers: requireArray(raw, "peers").map((element) => {
          const obj = requireObject(element, "peers");
          return compact<PeerSessionInfo>({
            name: requireString(obj, "name"),
            cwd: requireString(obj, "cwd"),
            sessionId: requireString(obj, "sessionId"),
            status: optionalString(obj, "status"),
            bridged: optionalBoolean(obj, "bridged"),
          });
        }),
      };

    case "slash_list_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        commands: requireArray(raw, "commands").map((element) => {
          const obj = requireObject(element, "commands");
          return {
            name: requireString(obj, "name"),
            summary: requireString(obj, "summary"),
          };
        }),
      };

    case "dir_list_request":
      return {
        type, v,
        id: requireString(raw, "id"),
        baseDir: requireString(raw, "baseDir"),
        partial: requireString(raw, "partial"),
      };

    case "dir_list_response":
      return { type, v, id: requireString(raw, "id"), entries: requireStringArray(raw, "entries") };

    case "browse_request":
      return { type, v, id: requireString(raw, "id"), path: requireString(raw, "path") };

    case "browse_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        path: requireString(raw, "path"),
        entries: requireStringArray(raw, "entries"),
        canCreateDirectory: optionalBoolean(raw, "canCreateDirectory"),
      };

    case "file_list_request":
    case "file_read_request":
    case "file_fetch_request": {
      const offset = optionalNumber(raw, "offset");
      if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
        throw new ProtocolDecodeError("missing-field", "offset");
      }
      return compact({ type, v, id: requireString(raw, "id"), path: requireString(raw, "path"), offset });
    }
    case "git_status_request":
    case "git_branch_list_request":
    case "git_init_request":
    case "git_worktree_list_request":
      return { type, v, id: requireString(raw, "id"), path: requireString(raw, "path") };

    case "git_worktree_create_request":
      return {
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"),
        baseBranch: requireString(raw, "baseBranch"),
      };

    case "git_merge_check_request":
      return compact({
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"), target: optionalString(raw, "target"),
      });

    case "git_worktree_remove_request":
      return {
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"),
        force: requireBoolean(raw, "force"),
      };

    case "file_list_response":
      return {
        type, v,
        id: requireString(raw, "id"), path: requireString(raw, "path"),
        entries: decodeFileEntries(raw),
        truncated: requireBoolean(raw, "truncated"),
      };

    case "file_search_request":
      return compact({
        type, v,
        id: requireString(raw, "id"), path: requireString(raw, "path"),
        query: requireString(raw, "query"),
        limit: optionalNumber(raw, "limit"),
      });

    case "file_search_response":
      return {
        type, v,
        id: requireString(raw, "id"), path: requireString(raw, "path"),
        query: requireString(raw, "query"),
        entries: decodeFileEntries(raw),
        truncated: requireBoolean(raw, "truncated"),
      };

    case "file_read_response": {
      const kind = requireString(raw, "kind");
      if (kind !== "text" && kind !== "image" && kind !== "binary" &&
        kind !== "tooLarge" && kind !== "error") {
        throw new ProtocolDecodeError("missing-field", "kind");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"), path: requireString(raw, "path"), kind,
        size: requireNumber(raw, "size"), mtimeMs: requireNumber(raw, "mtimeMs"),
        content: optionalString(raw, "content"), truncated: optionalBoolean(raw, "truncated"),
        imageBase64: optionalString(raw, "imageBase64"), imageFormat: optionalString(raw, "imageFormat"),
        error: optionalString(raw, "error"),
      });
    }

    case "file_fetch_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        seq: requireNumber(raw, "seq"),
        data: requireString(raw, "data"),
        eof: requireBoolean(raw, "eof"),
        mime: optionalString(raw, "mime"),
        name: optionalString(raw, "name"),
        size: optionalNumber(raw, "size"),
        error: optionalString(raw, "error"),
        offset: optionalNumber(raw, "offset"),
      });

    case "git_status_response":
      const mergeState = raw["mergeState"];
      return compact({
        type, v,
        id: requireString(raw, "id"), isRepo: requireBoolean(raw, "isRepo"),
        branch: requireString(raw, "branch"), upstream: optionalNullableString(raw, "upstream") ?? null,
        ahead: requireNumber(raw, "ahead"), behind: requireNumber(raw, "behind"),
        files: requireArray(raw, "files").map((element): GitStatusFile => {
          const file = requireObject(element, "files");
          return {
            path: requireString(file, "path"), indexStatus: requireString(file, "indexStatus"),
            worktreeStatus: requireString(file, "worktreeStatus"),
            renamedFrom: optionalNullableString(file, "renamedFrom") ?? null,
          };
        }),
        repoRoot: optionalString(raw, "repoRoot"),
        diffAdditions: optionalNumber(raw, "diffAdditions"),
        diffDeletions: optionalNumber(raw, "diffDeletions"),
        mergeTarget: optionalString(raw, "mergeTarget"),
        mergeAheadCount: optionalNumber(raw, "mergeAheadCount"),
        mergeBusy: optionalString(raw, "mergeBusy"), mergeCanQueue: optionalBoolean(raw, "mergeCanQueue"),
        mergeState: mergeState === "queued" || mergeState === "running" ? mergeState : undefined,
      });

    case "git_merge_check_response": {
      const id = requireString(raw, "id");
      const error = optionalString(raw, "error");
      if (error !== undefined) return { type, v, id, error };
      const targetSource = requireString(raw, "targetSource");
      if (targetSource !== "recorded" && targetSource !== "default" && targetSource !== "requested") {
        throw new ProtocolDecodeError("missing-field", "targetSource");
      }
      const location = requireObject(raw["targetLocation"], "targetLocation");
      const kind = requireString(location, "kind");
      if (kind !== "main" && kind !== "worktree" && kind !== "none") {
        throw new ProtocolDecodeError("missing-field", "targetLocation.kind");
      }
      const mergeState = raw["mergeState"];
      return compact({
        type, v, id, targetSource,
        branch: requireString(raw, "branch"), target: requireString(raw, "target"),
        sourceHead: requireString(raw, "sourceHead"), sourcePath: requireString(raw, "sourcePath"),
        targetHead: requireString(raw, "targetHead"),
        repoRoot: requireString(raw, "repoRoot"), mainBranch: optionalString(raw, "mainBranch"),
        aheadCount: requireNumber(raw, "aheadCount"),
        commits: requireArray(raw, "commits").map((element) => {
          const commit = requireObject(element, "commits");
          return { hash: requireString(commit, "hash"), subject: requireString(commit, "subject") };
        }),
        fileCount: requireNumber(raw, "fileCount"), diffAdditions: requireNumber(raw, "diffAdditions"),
        diffDeletions: requireNumber(raw, "diffDeletions"), uncommittedCount: requireNumber(raw, "uncommittedCount"),
        targetLocation: compact({
          kind, path: optionalString(location, "path"), name: optionalString(location, "name"),
          dirtyCount: optionalNumber(location, "dirtyCount"), stagedCount: optionalNumber(location, "stagedCount"),
          overlapPaths: location["overlapPaths"] === undefined ? undefined : requireStringArray(location, "overlapPaths"),
        }),
        conflictPaths: raw["conflictPaths"] === undefined ? undefined : requireStringArray(raw, "conflictPaths"),
        busy: optionalString(raw, "busy"), canQueue: optionalBoolean(raw, "canQueue"),
        mergeState: mergeState === "queued" || mergeState === "running" ? mergeState : undefined,
      });
    }

    case "git_diff_request":
      return compact({
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"),
        file: optionalString(raw, "file"), staged: optionalBoolean(raw, "staged"),
        commit: optionalNullableString(raw, "commit"),
      });

    case "git_diff_response":
      return {
        type, v, id: requireString(raw, "id"), isRepo: requireBoolean(raw, "isRepo"),
        diff: requireString(raw, "diff"), truncated: requireBoolean(raw, "truncated"),
      };

    case "git_log_request":
      return compact({
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"),
        limit: optionalNumber(raw, "limit"),
      });

    case "git_log_response":
      return {
        type, v, id: requireString(raw, "id"), isRepo: requireBoolean(raw, "isRepo"),
        commits: requireArray(raw, "commits").map((element): GitCommitInfo => {
          const commit = requireObject(element, "commits");
          return {
            hash: requireString(commit, "hash"), shortHash: requireString(commit, "shortHash"),
            subject: requireString(commit, "subject"), authorName: requireString(commit, "authorName"),
            dateMs: requireNumber(commit, "dateMs"),
          };
        }),
      };

    case "git_branch_list_response":
      return {
        type, v, id: requireString(raw, "id"), isRepo: requireBoolean(raw, "isRepo"),
        branches: requireArray(raw, "branches").map((element): GitBranchInfo => {
          const branch = requireObject(element, "branches");
          return {
            name: requireString(branch, "name"), subject: requireString(branch, "subject"),
            dateMs: requireNumber(branch, "dateMs"), isCurrent: requireBoolean(branch, "isCurrent"),
            ahead: requireNumber(branch, "ahead"), behind: requireNumber(branch, "behind"),
          };
        }),
      };

    case "git_checkout_request":
      return {
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"),
        branch: requireString(raw, "branch"), create: requireBoolean(raw, "create"),
      };

    case "git_checkout_response":
      return {
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        branch: requireString(raw, "branch"),
        error: optionalNullableString(raw, "error") ?? null,
      };

    case "git_discard_request":
      return {
        type, v, id: requireString(raw, "id"), path: requireString(raw, "path"),
        files: requireStringArray(raw, "files"),
      };

    case "git_discard_response":
    case "git_init_response":
    case "git_worktree_remove_response":
      return {
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        error: optionalNullableString(raw, "error") ?? null,
      };

    case "git_worktree_list_response":
      return compact({
        type, v, id: requireString(raw, "id"), isRepo: requireBoolean(raw, "isRepo"),
        worktrees: requireArray(raw, "worktrees").map((element): GitWorktreeListItem => {
          const item = requireObject(element, "worktrees");
          return compact({
            path: requireString(item, "path"),
            branch: optionalNullableString(item, "branch") ?? null,
            hasChanges: requireBoolean(item, "hasChanges"),
            inUse: requireBoolean(item, "inUse"),
            missing: optionalBoolean(item, "missing"),
            uncommittedCount: optionalNumber(item, "uncommittedCount"),
            unmergedCommitCount: optionalNumber(item, "unmergedCommitCount"),
          });
        }),
        removedPaths: raw["removedPaths"] === undefined ? undefined : requireStringArray(raw, "removedPaths"),
      });

    case "git_worktree_create_response":
      return {
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        branch: requireString(raw, "branch"), worktreePath: requireString(raw, "worktreePath"),
        error: optionalNullableString(raw, "error") ?? null,
      };

    case "claude_session_list_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        claudeSessions: requireArray(raw, "claudeSessions").map(decodeConversationRow),
        liveSessionsResolved: optionalBoolean(raw, "liveSessionsResolved"),
        peerCheckOnOpen: optionalBoolean(raw, "peerCheckOnOpen"),
        codexArchiveCapability: decodeCodexArchiveCapability(raw["codexArchiveCapability"]),
        codexArchiveUncertainIDs: Array.isArray(raw["codexArchiveUncertainIDs"])
          ? raw["codexArchiveUncertainIDs"].filter((value): value is string => typeof value === "string")
          : undefined,
      });

    case "session_peer_check":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        conversationId: requireString(raw, "conversationId"),
        name: optionalString(raw, "name"),
      });

    case "session_peer_check_response": {
      const rawCheckHolder = optionalString(raw, "holder");
      const checkHolder = rawCheckHolder === undefined ? undefined
        : rawCheckHolder === "herdr" || rawCheckHolder === "terminal" || rawCheckHolder === "remote" ||
          rawCheckHolder === "tailii" || rawCheckHolder === "other" ? rawCheckHolder : "unknown";
      return compact({
        type, v,
        id: requireString(raw, "id"),
        conversationId: requireString(raw, "conversationId"),
        clear: requireBoolean(raw, "clear"),
        holder: checkHolder,
        holderName: optionalString(raw, "holderName"),
        busy: optionalBoolean(raw, "busy"),
        canTakeOver: optionalBoolean(raw, "canTakeOver"),
        reason: optionalString(raw, "reason"),
        token: optionalString(raw, "token"),
        herdrSession: optionalString(raw, "herdrSession"),
      });
    }

    case "session_peer_conflict": {
      const rawHolder = optionalString(raw, "holder");
      const holder = rawHolder === "herdr" || rawHolder === "terminal" || rawHolder === "remote" ||
        rawHolder === "tailii" || rawHolder === "other" ? rawHolder : "unknown";
      return compact({
        type, v,
        id: requireString(raw, "id"),
        conversationId: requireString(raw, "conversationId"),
        holder,
        holderName: optionalString(raw, "holderName"),
        busy: requireBoolean(raw, "busy"),
        canTakeOver: requireBoolean(raw, "canTakeOver"),
        reason: optionalString(raw, "reason"),
        token: optionalString(raw, "token"),
        herdrSession: optionalString(raw, "herdrSession"),
      });
    }

    case "dir_create_request":
      return {
        type, v,
        id: requireString(raw, "id"),
        baseDir: requireString(raw, "baseDir"),
        relative: requireString(raw, "relative"),
      };

    case "dir_create_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        path: requireString(raw, "path"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      };

    case "session_search_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        query: requireString(raw, "query"),
        limit: optionalNumber(raw, "limit"),
        agents: decodeSessionSearchAgents(raw),
        cwd: decodeSessionSearchCwd(raw),
        executionRoute: decodeSessionSearchRoute(raw),
      });

    case "session_search_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        complete: optionalBoolean(raw, "complete"),
        supportsFilters: optionalBoolean(raw, "supportsFilters"),
        supportsExecutionRouteFilter: optionalBoolean(raw, "supportsExecutionRouteFilter"),
        results: requireArray(raw, "results").map((element) => {
          const obj = requireObject(element, "results");
          return compact<SessionSearchResult>({
            executionRoute: optionalString(obj, "executionRoute") === "api" ? "api" : optionalString(obj, "executionRoute") === "terminal" ? "terminal" : undefined,
            sessionId: requireString(obj, "sessionId"),
            title: requireString(obj, "title"),
            cwd: requireString(obj, "cwd"),
            snippet: requireString(obj, "snippet"),
            agent: optionalString(obj, "agent"),
            updatedAt: optionalNumber(obj, "updatedAt"),
          });
        }),
      });

    case "preview_open":
      return {
        type, v,
        id: requireString(raw, "id"),
        target: requireString(raw, "target"),
      };

    case "preview_ready":
      return {
        type, v,
        id: requireString(raw, "id"),
        url: requireString(raw, "url"),
      };

    case "preview_error":
      return {
        type, v,
        id: requireString(raw, "id"),
        message: requireString(raw, "message"),
      };

    case "preview_close":
      return {
        type, v,
        id: requireString(raw, "id"),
      };

    case "serve_list_request":
      return { type, v, id: requireString(raw, "id") };

    case "serve_list_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        servers: requireArray(raw, "servers").map((element) => {
          const obj = requireObject(element, "servers");
          return compact<ServeProcessInfo>({
            pid: requireNumber(obj, "pid"),
            port: requireNumber(obj, "port"),
            command: requireString(obj, "command"),
            commandLine: optionalString(obj, "commandLine"),
            cwd: optionalString(obj, "cwd"),
            title: optionalString(obj, "title"),
          });
        }),
      };

    case "serve_stop_request":
      return {
        type, v,
        id: requireString(raw, "id"),
        pid: requireNumber(raw, "pid"),
        port: requireNumber(raw, "port"),
      };

    case "serve_stop_response":
      return {
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        error: optionalNullableString(raw, "error") ?? null,
      };

    case "background_sync_hints": {
      const sessions = requireArray(raw, "sessions").slice(0, BACKGROUND_SYNC_HINTS_MAX).map((element) => {
        const hint = requireObject(element, "sessions");
        const newerThanMs = requireNumber(hint, "newerThanMs");
        if (!Number.isInteger(newerThanMs) || newerThanMs < 0) {
          throw new ProtocolDecodeError("missing-field", "newerThanMs");
        }
        return { session: requireString(hint, "session"), newerThanMs };
      });
      return { type, v, sessions };
    }

    case "session_agent_counts": {
      const items = requireArray(raw, "items").map((element) => {
        const entry = requireObject(element, "items");
        const running = requireNumber(entry, "running");
        if (!Number.isInteger(running) || running < 0) throw new ProtocolDecodeError("missing-field", "items.running");
        return { session: requireString(entry, "session"), running };
      });
      return { type, v, items, ...(raw["replace"] === true ? { replace: true } : {}) };
    }

    case "subagent_control_request": {
      const action = requireString(raw, "action");
      if (!isSubagentControlAction(action)) throw new ProtocolDecodeError("missing-field", "action");
      return compact({
        type, v, id: requireString(raw, "id"), action,
        nodeId: optionalString(raw, "nodeId"), text: optionalString(raw, "text"),
        session: optionalString(raw, "session"),
      });
    }

    case "subagent_control_response": {
      const status = requireString(raw, "status");
      if (!isSubagentControlStatus(status)) throw new ProtocolDecodeError("missing-field", "status");
      return compact({ type, v, id: requireString(raw, "id"), status, error: optionalString(raw, "error") });
    }

    case "background_command_stop_request":
      return compact({
        type, v, id: requireString(raw, "id"), nodeId: requireString(raw, "nodeId"),
        session: optionalString(raw, "session"),
      });

    case "background_command_stop_response": {
      const status = requireString(raw, "status");
      if (!isBackgroundCommandStopStatus(status)) throw new ProtocolDecodeError("missing-field", "status");
      const error = optionalString(raw, "error");
      return {
        type, v,
        id: requireString(raw, "id"),
        nodeId: requireString(raw, "nodeId"),
        status,
        ...(error !== undefined ? { error } : {}),
      };
    }

    case "backend_get_request":
      return { type, v, id: requireString(raw, "id") };

    case "backend_get_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        backend: requireBackendKind(raw),
        herdrInstalled: requireBoolean(raw, "herdrInstalled"),
        herdrSession: optionalString(raw, "herdrSession"),
      });

    case "backend_set_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        backend: requireBackendKind(raw),
        herdrSession: optionalString(raw, "herdrSession"),
      });

    case "backend_set_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        backend: requireBackendKind(raw),
        error: optionalNullableString(raw, "error") ?? null,
        herdrSession: optionalString(raw, "herdrSession"),
      });

    // ---- プッシュ通知（push v1, protocol/push-v1.md §1）----
    case "push_register":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        deviceId: requireString(raw, "deviceId"),
        deviceName: requireString(raw, "deviceName"),
        deviceToken: requireString(raw, "deviceToken"),
        environment: requirePushEnvironment(raw),
        bundleId: requireString(raw, "bundleId"),
        pushKey: requireString(raw, "pushKey"),
        relay: decodePushRegisterRelay(raw["relay"]),
        ...(raw["taskNotifications"] === 1 ? { taskNotifications: 1 as const } : {}),
        prefs: decodePushPrefs(raw["prefs"]),
      });

    case "push_register_result": {
      const status = raw["status"];
      const transport = raw["transport"];
      if (status !== "ok" && status !== "failed") throw new ProtocolDecodeError("missing-field", "status");
      if (transport !== "relay" && transport !== "direct" && transport !== "none") {
        throw new ProtocolDecodeError("missing-field", "transport");
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        status,
        transport,
        capabilityInvalid: optionalBoolean(raw, "capabilityInvalid"),
        error: optionalString(raw, "error"),
      });
    }

    case "push_unregister":
      return { type, v, id: requireString(raw, "id"), deviceId: requireString(raw, "deviceId") };

    case "push_unregister_result": {
      const status = raw["status"];
      if (status !== "ok" && status !== "failed") throw new ProtocolDecodeError("missing-field", "status");
      return { type, v, id: requireString(raw, "id"), status };
    }

    case "client_presence": {
      const state = raw["state"];
      if (state !== "foreground" && state !== "background") throw new ProtocolDecodeError("missing-field", "state");
      return { type, v, deviceId: requireString(raw, "deviceId"), state };
    }

    case "presence_ping":
    case "presence_pong":
      return { type, v, id: requireString(raw, "id") };

    case "auth_status_request":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        includeMcp: optionalBoolean(raw, "includeMcp"),
      });

    case "auth_status_response": {
      const mcpErrorsRaw = raw["mcpErrors"];
      let mcpErrors: Partial<Record<AuthMcpHost, string>> | undefined;
      if (mcpErrorsRaw !== undefined) {
        const obj = requireObject(mcpErrorsRaw, "mcpErrors");
        const next: Partial<Record<AuthMcpHost, string>> = {};
        const cErr = optionalString(obj, "claude");
        const xErr = optionalString(obj, "codex");
        if (cErr !== undefined) next.claude = cErr;
        if (xErr !== undefined) next.codex = xErr;
        if (Object.keys(next).length > 0) mcpErrors = next;
      }
      return compact({
        type, v,
        id: requireString(raw, "id"),
        providers: requireArray(raw, "providers").map((item) => decodeAuthProviderStatus(requireObject(item, "providers"))),
        mcpServers: requireArray(raw, "mcpServers").map((item) => decodeAuthMcpServerInfo(requireObject(item, "mcpServers"))),
        mcpErrors,
        activeFlow: raw["activeFlow"] === undefined ? undefined : decodeAuthFlowSnapshot(requireObject(raw["activeFlow"], "activeFlow")),
        fetchedAt: requireString(raw, "fetchedAt"),
      });
    }

    case "auth_flow_start_request":
      return {
        type, v,
        id: requireString(raw, "id"),
        target: decodeAuthFlowTarget(requireObject(raw["target"], "target")),
      };

    case "auth_flow_start_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        flow: raw["flow"] === undefined ? undefined : decodeAuthFlowSnapshot(requireObject(raw["flow"], "flow")),
        error: optionalString(raw, "error"),
      });

    case "auth_flow_event":
      return {
        type, v,
        flow: decodeAuthFlowSnapshot(requireObject(raw["flow"], "flow")),
      };

    case "auth_flow_submit_request": {
      const flowId = requireString(raw, "flowId");
      const input = requireString(raw, "input");
      if (flowId.length > 200 || input.length > 8192) throw new ProtocolDecodeError("missing-field", "input");
      return {
        type, v,
        id: requireString(raw, "id"),
        flowId,
        input,
      };
    }

    case "auth_flow_submit_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      });

    case "auth_flow_cancel_request": {
      const flowId = requireString(raw, "flowId");
      if (flowId.length > 200) throw new ProtocolDecodeError("missing-field", "flowId");
      return {
        type, v,
        id: requireString(raw, "id"),
        flowId,
      };
    }

    case "auth_flow_cancel_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      });

    case "auth_mcp_logout_request": {
      const serverName = requireString(raw, "serverName");
      if (serverName.length > 200) throw new ProtocolDecodeError("missing-field", "serverName");
      return {
        type, v,
        id: requireString(raw, "id"),
        host: decodeAuthMcpHost(requireString(raw, "host")),
        serverName,
      };
    }

    case "auth_mcp_logout_response":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        ok: requireBoolean(raw, "ok"),
        error: optionalString(raw, "error"),
      });

    case "api_agent_status": {
      const state = requireString(raw, "state");
      if (state !== "idle" && state !== "running" && state !== "stopping") throw new ProtocolDecodeError("missing-field", "state");
      const usage = requireObject(raw["usage"], "usage");
      const outcome = optionalString(raw, "outcome");
      const error = optionalString(raw, "error");
      return compact({
        type, v,
        session: requireString(raw, "session"),
        state,
        model: requireString(raw, "model"),
        budget: decodeApiAgentBudget(raw["budget"]),
        effort: decodeApiAgentEffort(raw),
        progress: parseApiAgentProgress(raw["progress"]) ?? undefined,
        sendNowAvailable: typeof raw["sendNowAvailable"] === "boolean" ? raw["sendNowAvailable"] : undefined,
        usage: compact<import("./messages.js").ApiAgentUsage>({
          totalUsd: requireNumber(usage, "totalUsd"),
          turns: requireNumber(usage, "turns"),
          unconfirmedTurns: requireNumber(usage, "unconfirmedTurns"),
          lastTurnUsd: optionalNumber(usage, "lastTurnUsd"),
        }),
        queued: requireNumber(raw, "queued"),
        // 未知の値は欄なし（新しい host の値を旧 host が読んでも落とさない）。
        outcome: outcome !== undefined && (API_AGENT_OUTCOMES as readonly string[]).includes(outcome)
          ? outcome as import("./messages.js").ApiAgentTurnOutcome : undefined,
        error: decodeApiAgentErrorCode(error),
        restoredTexts: raw["restoredTexts"] === undefined ? undefined : requireStringArray(raw, "restoredTexts"),
        permissionMode: ((value) => value === "default" || value === "acceptEdits" || value === "plan" || value === "dontAsk" || value === "auto"
          ? value : undefined)(optionalString(raw, "permissionMode")),
      });
    }

    case "api_agent_configure":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        config: decodeApiAgentConfig(raw["config"]),
        expectedApiConversationId: raw["expectedApiConversationId"] === undefined ? undefined : requireString(raw, "expectedApiConversationId"),
      });

    case "api_agent_handoff_estimate_request":
      return compact({
        type, v, id: requireString(raw, "id"), conversationId: requireString(raw, "conversationId"),
        cwd: requireString(raw, "cwd"), model: requireString(raw, "model"),
        verifyRouteGuard: raw["verifyRouteGuard"] === true ? true as const : undefined,
      });

    case "api_agent_handoff_estimate_response": {
      const mode = optionalString(raw, "suggestedPermissionMode");
      return compact({
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        contextTokens: optionalNumber(raw, "contextTokens"),
        estimatedUsd: optionalNumber(raw, "estimatedUsd"),
        suggestedPermissionMode: mode === "default" || mode === "acceptEdits" || mode === "plan" || mode === "dontAsk" ? mode : undefined,
        supportsRouteGuard: raw["supportsRouteGuard"] === true ? true as const : undefined,
        blocked: decodeApiAgentErrorCode(optionalString(raw, "blocked")),
        error: decodeApiAgentErrorCode(optionalString(raw, "error")),
      });
    }

    case "api_agent_handoff":
      return compact({
        type, v, id: requireString(raw, "id"), conversationId: requireString(raw, "conversationId"),
        cwd: requireString(raw, "cwd"), name: requireString(raw, "name"), config: decodeApiAgentConfig(raw["config"]),
        confirmTailiiBotProvider: optionalBoolean(raw, "confirmTailiiBotProvider"),
        webRouteGuard: raw["webRouteGuard"] === true ? true as const : undefined,
      });

    case "api_agent_handoff_result":
      return compact({
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        session: optionalString(raw, "session"),
        error: decodeApiAgentErrorCode(optionalString(raw, "error")),
        message: optionalString(raw, "message"),
      });

    case "api_agent_prepare_request":
      return { type, v, id: requireString(raw, "id"), start: requireBoolean(raw, "start") };

    case "api_agent_prepare_response": {
      const state = requireString(raw, "state");
      if (state !== "ready" && state !== "installing" && state !== "failed") throw new ProtocolDecodeError("missing-field", "state");
      return compact({
        type, v, id: requireString(raw, "id"), state,
        phase: optionalString(raw, "phase"), version: optionalString(raw, "version"),
        startedAtMs: optionalNumber(raw, "startedAtMs"), error: optionalString(raw, "error"), message: optionalString(raw, "message"),
      });
    }

    case "session_workdir_change":
      return compact({ type, v, id: requireString(raw, "id"), session: requireString(raw, "session"), cwd: requireString(raw, "cwd"),
        expectedCwd: optionalString(raw, "expectedCwd"), expectedConversationId: optionalString(raw, "expectedConversationId") });

    case "session_workdir_change_result": {
      const error = optionalString(raw, "error");
      return compact({
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        cwd: optionalString(raw, "cwd"),
        // 未知の理由は failed として読む（将来の host が理由を足しても応答を捨てない）。
        error: error === undefined ? undefined
          : (SESSION_WORKDIR_CHANGE_ERRORS as readonly string[]).includes(error) ? error as SessionWorkdirChangeError : "failed",
        message: optionalString(raw, "message"),
      });
    }

    case "api_agent_return": {
      const expectedConversationId = optionalString(raw, "expectedConversationId");
      return compact({ type, v, id: requireString(raw, "id"), expectedConversationId,
        session: expectedConversationId === undefined ? requireString(raw, "session") : optionalString(raw, "session") });
    }

    case "api_agent_return_result":
      return compact({
        type, v, id: requireString(raw, "id"), ok: requireBoolean(raw, "ok"),
        error: decodeApiAgentErrorCode(optionalString(raw, "error")),
      });

    case "api_agent_configure_result":
      return compact({
        type, v,
        id: requireString(raw, "id"),
        session: requireString(raw, "session"),
        ok: requireBoolean(raw, "ok"),
        error: decodeApiAgentErrorCode(optionalString(raw, "error")),
      });

    default:
      throw new ProtocolDecodeError("unknown-type", type);
  }
}

/** push_register の environment（`production` | `sandbox`）。 */
function requirePushEnvironment(raw: Raw): "production" | "sandbox" {
  const value = raw["environment"];
  if (value !== "production" && value !== "sandbox") throw new ProtocolDecodeError("missing-field", "environment");
  return value;
}

/** push_register の relay（省略可。あれば url / capability / expiresAt が揃っていること）。 */
function decodePushRegisterRelay(value: unknown): { url: string; capability: string; expiresAt: number } | undefined {
  if (value === undefined) return undefined;
  const relay = requireObject(value, "relay");
  return { url: requireString(relay, "url"), capability: requireString(relay, "capability"), expiresAt: requireNumber(relay, "expiresAt") };
}

/** push_register の prefs。bool のキーだけ拾う（無いキーは host 側で true 扱い）。 */
function decodePushPrefs(value: unknown): Partial<Record<PushPrefKey, boolean>> {
  const prefs: Partial<Record<PushPrefKey, boolean>> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return prefs;
  for (const key of ["turnDone", "question", "approval", "usageLimit", "turnError", "showBody", "taskSummary", "botNotice"] as const) {
    const flag = (value as Raw)[key];
    if (typeof flag === "boolean") prefs[key] = flag;
  }
  return prefs;
}

function isAccountUsageScope(value: unknown): value is AccountUsageScope {
  return ACCOUNT_USAGE_SCOPES.some((scope) => scope === value);
}

function decodeAccountUsagePending(value: unknown): AccountUsageScope[] | undefined {
  return Array.isArray(value) ? value.filter(isAccountUsageScope) : undefined;
}

/** `account_usage_response.claude` を読む（欠落は undefined = 「Claude 側は載っていない」）。 */
/** claude 新規起動の permission mode（既知 4 値のみ。未知/未指定は undefined = フラグ無し）。 */
function decodePermissionMode(raw: string | undefined): "default" | "acceptEdits" | "plan" | "auto" | undefined {
  return raw === "default" || raw === "acceptEdits" || raw === "plan" || raw === "auto" ? raw : undefined;
}

/** claude 新規起動の effort（既知 5 値のみ。未知/未指定は undefined = フラグ無し）。 */
function decodeEffort(raw: string | undefined): "low" | "medium" | "high" | "xhigh" | "max" | undefined {
  return raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh" || raw === "max" ? raw : undefined;
}

function decodeOpenAIApiUsage(value: unknown): import("./messages.js").OpenAIApiUsage | undefined {
  if (value == null) return undefined;
  const obj = requireObject(value, "openaiApi");
  return {
    month: requireString(obj, "month"), cost: requireString(obj, "cost"),
    currency: requireString(obj, "currency"), fetchedAt: requireString(obj, "fetchedAt"),
  };
}

function decodeClaudeAccountUsage(value: unknown): ClaudeAccountUsage | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = requireObject(value, "claude");
  return compact<ClaudeAccountUsage>({
    fiveHourPercent: optionalNumber(obj, "fiveHourPercent"),
    fiveHourResetsAt: optionalString(obj, "fiveHourResetsAt"),
    sevenDayPercent: optionalNumber(obj, "sevenDayPercent"),
    sevenDayResetsAt: optionalString(obj, "sevenDayResetsAt"),
    premiumPercent: optionalNumber(obj, "premiumPercent"),
    premiumResetsAt: optionalString(obj, "premiumResetsAt"),
    extraUsage: obj["extraUsage"] == null ? undefined : decodeClaudeExtraUsage(obj["extraUsage"]),
    plan: optionalString(obj, "plan"),
    rateLimitTier: optionalString(obj, "rateLimitTier"),
    account: optionalString(obj, "account"),
    limitResets: obj["limitResets"] === undefined
      ? undefined
      : requireArray(obj, "limitResets").map((item) => {
          const grant = requireObject(item, "claude.limitResets[]");
          return compact({
            kind: requireString(grant, "kind"),
            remaining: requireNumber(grant, "remaining"),
            total: optionalNumber(grant, "total"),
            expiresAt: optionalString(grant, "expiresAt"),
            usableNow: optionalBoolean(grant, "usableNow"),
          });
        }),
    stale: obj["stale"] == null ? undefined : (() => {
      const stale = requireObject(obj["stale"], "claude.stale");
      return compact({
        reason: requireString(stale, "reason"),
        fetchedAt: requireString(stale, "fetchedAt"),
        retryAt: optionalString(stale, "retryAt"),
      });
    })(),
  });
}

function decodeClaudeExtraUsage(value: unknown): NonNullable<ClaudeAccountUsage["extraUsage"]> {
  const obj = requireObject(value, "claude.extraUsage");
  return compact({
    isEnabled: optionalBoolean(obj, "isEnabled"),
    usedCredits: optionalString(obj, "usedCredits"),
    monthlyLimit: optionalString(obj, "monthlyLimit"),
    currency: optionalString(obj, "currency"),
    decimalPlaces: optionalNumber(obj, "decimalPlaces"),
  });
}

/** `account_usage_response.host` を読む（欠落は undefined = 「ホスト情報は載っていない」）。 */
function decodeHostVersions(value: unknown): HostVersions | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = requireObject(value, "host");
  return compact<HostVersions>({
    hostVersion: optionalString(obj, "hostVersion"),
    claudeCliVersion: optionalString(obj, "claudeCliVersion"),
    codexCliVersion: optionalString(obj, "codexCliVersion"),
    diagnostics: obj["diagnostics"] === undefined
      ? undefined
      : requireArray(obj, "diagnostics").map((item) => {
          const check = requireObject(item, "host.diagnostics[]");
          return compact({
            id: requireString(check, "id"),
            label: requireString(check, "label"),
            ok: requireBoolean(check, "ok"),
            required: requireBoolean(check, "required"),
            detail: requireString(check, "detail"),
            remediation: optionalString(check, "remediation"),
          });
        }),
  });
}

/** `account_usage_response.agy` をモデルグループの順序を保って読む。 */
function decodeAgyAccountUsage(value: unknown): AgyAccountUsage | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = requireObject(value, "agy");
  return compact<AgyAccountUsage>({
    plan: optionalString(obj, "plan"),
    planId: optionalString(obj, "planId"),
    groups: requireArray(obj, "groups").map((item) => {
      const group = requireObject(item, "agy.groups");
      return compact({
        id: requireString(group, "id"),
        name: requireString(group, "name"),
        models: optionalString(group, "models"),
        fiveHourPercent: optionalNumber(group, "fiveHourPercent"),
        fiveHourResetsAt: optionalString(group, "fiveHourResetsAt"),
        weeklyPercent: optionalNumber(group, "weeklyPercent"),
        weeklyResetsAt: optionalString(group, "weeklyResetsAt"),
      });
    }),
  });
}

/** `account_usage_response.codex` を読む（欠落は undefined = 「Codex 側は載っていない」）。 */
function decodeCodexAccountUsage(value: unknown): CodexAccountUsage | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = requireObject(value, "codex");
  const resetExpiries = obj["rateLimitResetCreditExpiries"];
  return compact<CodexAccountUsage>({
    planType: optionalString(obj, "planType"),
    fiveHourPercent: optionalNumber(obj, "fiveHourPercent"),
    fiveHourResetsAt: optionalString(obj, "fiveHourResetsAt"),
    weeklyPercent: optionalNumber(obj, "weeklyPercent"),
    weeklyResetsAt: optionalString(obj, "weeklyResetsAt"),
    credits: obj["credits"] == null ? undefined : decodeCodexCredits(obj["credits"]),
    monthlyCredits: obj["monthlyCredits"] == null ? undefined : decodeCodexMonthlyCredits(obj["monthlyCredits"]),
    monthlyCreditsError: optionalString(obj, "monthlyCreditsError"),
    rateLimitResetCreditsAvailable: optionalNumber(obj, "rateLimitResetCreditsAvailable"),
    rateLimitResetCreditExpiries: Array.isArray(resetExpiries)
      ? resetExpiries.filter((expiry): expiry is string | null => typeof expiry === "string" || expiry === null)
      : undefined,
    account: optionalString(obj, "account"),
  });
}

function decodeCodexCredits(value: unknown): NonNullable<CodexAccountUsage["credits"]> {
  const obj = requireObject(value, "codex.credits");
  return compact({
    hasCredits: optionalBoolean(obj, "hasCredits"),
    unlimited: optionalBoolean(obj, "unlimited"),
    balance: optionalString(obj, "balance"),
  });
}

function decodeCodexMonthlyCredits(value: unknown): NonNullable<CodexAccountUsage["monthlyCredits"]> {
  const obj = requireObject(value, "codex.monthlyCredits");
  return {
    month: requireString(obj, "month"),
    credits: requireString(obj, "credits"),
    fetchedAt: requireString(obj, "fetchedAt"),
  };
}

function requireHostUpdateStatus(raw: Raw): HostUpdateStatus {
  const status = requireString(raw, "status");
  if (
    status !== "started" && status !== "already" && status !== "in_progress" &&
    status !== "unsupported" && status !== "error"
  ) {
    throw new ProtocolDecodeError("missing-field", "status");
  }
  return status;
}

/** `SessionInfo.backend` の復号: "tmux" / "herdr" のみ採用し、それ以外（欄なし・未知値）は undefined。 */
function decodeSessionBackend(raw: string | undefined): "tmux" | "herdr" | undefined {
  return raw === "tmux" || raw === "herdr" ? raw : undefined;
}

function requireBackendKind(raw: Raw): TerminalBackendKind {
  const backend = requireString(raw, "backend");
  if (backend !== "tmux" && backend !== "herdr") {
    throw new ProtocolDecodeError("missing-field", "backend");
  }
  return backend;
}

function requireRemotePendingKind(raw: Raw): RemotePendingKind {
  const kind = requireString(raw, "kind");
  if (kind !== "approval" && kind !== "question") {
    throw new ProtocolDecodeError("missing-field", "kind");
  }
  return kind;
}

function decodeToolDiff(value: unknown): ToolDiff | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = requireObject(value, "diff");
  const kind = requireString(obj, "kind");
  if (kind !== "create" && kind !== "edit") throw new ProtocolDecodeError("missing-field", "diff.kind");
  return compact<ToolDiff>({
    kind,
    path: requireString(obj, "path"),
    newText: optionalString(obj, "newText"),
    oldString: optionalString(obj, "oldString"),
    newString: optionalString(obj, "newString"),
  });
}

function decodeToolActivity(raw: Raw): ToolActivity {
  const diffValue = raw["diff"];
  let diff: ToolActivityDiff | undefined;
  if (diffValue !== undefined && diffValue !== null) {
    const obj = requireObject(diffValue, "diff");
    diff = compact<ToolActivityDiff>({
      oldString: optionalString(obj, "oldString"),
      newString: optionalString(obj, "newString"),
      oldStringTruncated: optionalBoolean(obj, "oldStringTruncated") ?? false,
      newStringTruncated: optionalBoolean(obj, "newStringTruncated") ?? false,
    });
  }
  const todosValue = raw["todos"];
  let todos: ToolActivityTodo[] | undefined;
  if (todosValue !== undefined && todosValue !== null) {
    if (!Array.isArray(todosValue)) throw new ProtocolDecodeError("missing-field", "todos");
    todos = todosValue.map((element) => {
      const obj = requireObject(element, "todos");
      return { content: requireString(obj, "content"), status: requireString(obj, "status") };
    });
  }
  const filesValue = raw["files"];
  let files: string[] | undefined;
  if (filesValue !== undefined && filesValue !== null) {
    if (!Array.isArray(filesValue) || filesValue.some((element) => typeof element !== "string")) {
      throw new ProtocolDecodeError("missing-field", "files");
    }
    files = filesValue as string[];
  }
  return compact<ToolActivity>({
    id: requireString(raw, "id"),
    name: requireString(raw, "name"),
    label: requireString(raw, "label"),
    file: optionalString(raw, "file"),
    addedLines: optionalNumber(raw, "addedLines"),
    removedLines: optionalNumber(raw, "removedLines"),
    diff,
    command: optionalString(raw, "command"),
    commandTruncated: optionalBoolean(raw, "commandTruncated") ?? false,
    description: optionalString(raw, "description"),
    descriptionTruncated: optionalBoolean(raw, "descriptionTruncated") ?? false,
    todos,
    files,
    url: optionalString(raw, "url"),
    // 未知の値は捨てる（将来の区分が増えてもカード自体は落とさない）。
    denial: isToolDenialKind(raw["denial"]) ? raw["denial"] : undefined,
    autoReview: decodeToolAutoReview(raw["autoReview"]),
    outcome: typeof raw["outcome"] === "string" &&
      ["completed", "unverified", "failed", "connection_failed"].includes(raw["outcome"])
      ? raw["outcome"] as ToolActivity["outcome"] : undefined,
    mcpArgumentsMissingFromHistory: optionalBoolean(raw, "mcpArgumentsMissingFromHistory"),
    mcpErrorMiddleTruncated: optionalBoolean(raw, "mcpErrorMiddleTruncated"),
    mcpErrorFingerprint: optionalString(raw, "mcpErrorFingerprint"),
    reviewDeckId: optionalString(raw, "reviewDeckId"),
  });
}

/** 自動レビューの結果（codex-auto-review）。未知の判定は欄ごと、未知のリスクはリスクだけを捨てる。 */
function decodeToolAutoReview(value: unknown): ToolAutoReview | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { status, risk, reason } = value as Record<string, unknown>;
  if (status !== "approved" && status !== "denied" && status !== "timed_out" && status !== "failed") return undefined;
  return {
    status,
    ...(risk === "low" || risk === "medium" || risk === "high" || risk === "critical" ? { risk } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

/** 出力スタイル名の採用規則（組み込み 5 値 + カスタム名。シェル/JSON へ安全に渡せる文字だけ）。 */
export function decodeOutputStyle(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/.test(trimmed) ? trimmed : undefined;
}

/** `--worktree` の PR / MR 参照の採用規則（`#123` / `123` / GitHub PR・GitLab MR の URL）。 */
export function decodeWorktreeRef(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (/^#?\d{1,8}$/.test(trimmed)) return trimmed;
  if (/^https?:\/\/[A-Za-z0-9._~:/?#\[\]@!$&()*+,;=%-]{1,300}$/.test(trimmed) &&
      /\/(pull|merge_requests)\/\d{1,8}\/?$/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function decodeSubagentNode(raw: Raw): SubagentNode {
  const status = requireString(raw, "status");
  if (status !== "running" && status !== "completed" && status !== "error") {
    throw new ProtocolDecodeError("missing-field", "status");
  }
  const kind = optionalString(raw, "kind");
  if (kind !== undefined && kind !== "command" && kind !== "codex_exec") {
    throw new ProtocolDecodeError("missing-field", "kind");
  }
  return compact<SubagentNode>({
    nodeId: requireString(raw, "nodeId"),
    toolUseId: requireString(raw, "toolUseId"),
    parentNodeId: optionalNullableString(raw, "parentNodeId"),
    agentType: requireString(raw, "agentType"),
    label: requireString(raw, "label"),
    depth: requireNumber(raw, "depth"),
    status,
    currentActivity: optionalNullableString(raw, "currentActivity"),
    ts: requireNumber(raw, "ts"),
    kind,
    model: optionalNullableString(raw, "model"),
    effort: optionalNullableString(raw, "effort"),
    command: optionalString(raw, "command"),
    exitCode: optionalNumber(raw, "exitCode"),
    startTs: optionalNumber(raw, "startTs"),
  });
}

/** `codex_goal_response` / `codex_goal_state` の `goal`（App Server ThreadGoal の wire 形, codex-goal）。 */
function decodeCodexGoal(value: unknown): CodexGoalInfo {
  const raw = requireObject(value, "goal");
  return compact<CodexGoalInfo>({
    threadId: requireString(raw, "threadId"),
    objective: requireString(raw, "objective"),
    status: requireString(raw, "status"),
    tokenBudget: optionalNumber(raw, "tokenBudget"),
    tokensUsed: requireNumber(raw, "tokensUsed"),
    timeUsedSeconds: requireNumber(raw, "timeUsedSeconds"),
    createdAt: requireNumber(raw, "createdAt"),
    updatedAt: requireNumber(raw, "updatedAt"),
  });
}

function decodeOfficialAppProvider(raw: Raw, key: string): OfficialAppProvider {
  const provider = requireString(raw, key);
  if (provider !== "claude" && provider !== "codex") {
    throw new ProtocolDecodeError("missing-field", key);
  }
  return provider;
}

/** `entries: FileEntry[]`（file_list / file_search 共通）。 */
function decodeFileEntries(raw: Raw): FileEntry[] {
  return requireArray(raw, "entries").map((element): FileEntry => {
    const entry = requireObject(element, "entries");
    const kind = requireString(entry, "kind");
    if (kind !== "dir" && kind !== "file" && kind !== "symlink") {
      throw new ProtocolDecodeError("missing-field", "entries.kind");
    }
    return compact<FileEntry>({
      name: requireString(entry, "name"), kind,
      size: requireNumber(entry, "size"), mtimeMs: requireNumber(entry, "mtimeMs"),
      gitStatus: optionalString(entry, "gitStatus"),
    });
  });
}


/** `session_start.takeOver`（peer-takeover）。形が違えば無視（開き直さない）。 */
function decodeTakeOver(value: unknown): { token: string; interrupt?: boolean } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const token = obj["token"];
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return undefined;
  return obj["interrupt"] === true ? { token, interrupt: true } : { token };
}

/** 設問の配列（`question_prompt.questions` / `chat_pending_query_result.question.questions`）。 */
function decodeQuestionPromptQuestions(raw: Record<string, unknown>): QuestionPromptQuestion[] {
  return requireArray(raw, "questions").map((element) => {
    const obj = requireObject(element, "questions");
    return compact<QuestionPromptQuestion>({
      questionKey: optionalString(obj, "questionKey"),
      header: requireString(obj, "header"),
      question: requireString(obj, "question"),
      multiSelect: requireBoolean(obj, "multiSelect"),
      options: requireArray(obj, "options").map((option) => {
        const optionObj = requireObject(option, "options");
        // preview は additive フィールド（旧形式は欠落）。
        return compact<QuestionOption>({
          label: requireString(optionObj, "label"),
          description: requireString(optionObj, "description"),
          preview: optionalString(optionObj, "preview"),
        });
      }),
    });
  });
}


function decodeCodexContentCheckpoint(value: unknown): ClaudeSessionInfo["contentCheckpoint"] {
  if (typeof value !== "object" || value === null) return undefined;
  const checkpoint = value as Record<string, unknown>;
  const id = optionalString(checkpoint, "id");
  const timestamp = optionalNumber(checkpoint, "timestamp");
  return id !== undefined && timestamp !== undefined ? { id, timestamp } : undefined;
}

function decodeCodexArchiveCapability(value: unknown): "supported" | "unsupported" | "unknown" | undefined {
  return value === "supported" || value === "unsupported" || value === "unknown" ? value : undefined;
}

function decodeConversationRow(element: unknown): ClaudeSessionInfo {
  const obj = requireObject(element, "claudeSessions");
  const rawSessionAgent = optionalString(obj, "agent");
  const sessionAgent =
    rawSessionAgent === "codex" || rawSessionAgent === "claude" || rawSessionAgent === "agy"
      ? rawSessionAgent
      : undefined;
  // live-pill: 生存セッション名が権威。バックエンドは名前があるときの enum のみ採る。
  const liveSessionName = optionalString(obj, "liveSessionName");
  const rawLiveBackend = optionalString(obj, "liveSessionBackend");
  const liveSessionBackend =
    liveSessionName !== undefined && (rawLiveBackend === "tmux" || rawLiveBackend === "herdr")
      ? rawLiveBackend
      : undefined;
  return compact<ClaudeSessionInfo>({
    sessionId: requireString(obj, "sessionId"),
    cwd: requireString(obj, "cwd"),
    title: requireString(obj, "title"),
    updatedAt: optionalNumber(obj, "updatedAt"),
    agent: sessionAgent,
    hasProviderTitle: optionalBoolean(obj, "hasProviderTitle"),
    lastMessage: optionalString(obj, "lastMessage"),
    archiveEligible: optionalBoolean(obj, "archiveEligible"),
    contentCheckpoint: decodeCodexContentCheckpoint(obj["contentCheckpoint"]),
    liveSessionName,
    liveSessionBackend,
    peerSessionName: optionalString(obj, "peerSessionName"),
    peerBridged: optionalBoolean(obj, "peerBridged"),
    executionRoute: optionalString(obj, "executionRoute") === "api" ? "api" : undefined,
    taskId: optionalString(obj, "taskId"),
    taskCodexSandboxScope: obj["taskCodexSandboxScope"] === "work" || obj["taskCodexSandboxScope"] === "review" ? obj["taskCodexSandboxScope"] : undefined,
    tailiiBotId: optionalString(obj, "tailiiBotId"),
    tailiiBotProjectPath: optionalString(obj, "tailiiBotProjectPath"),
  });
}


function decodeCodexArchiveState(raw: Record<string, unknown>): "active" | "archived" | "unknown" {
  const value = raw["archiveState"];
  if (value === "active" || value === "archived" || value === "unknown") return value;
  throw new ProtocolDecodeError("missing-field", "archiveState");
}


function decodeCodexArchiveChangeResult(value: unknown) {
  return value === "changed" || value === "confirm_related" || value === "busy" || value === "open" ||
    value === "unknown" || value === "failed" ? value : undefined;
}

function decodeAuthProviderId(value: string): AuthProviderId {
  if (value === "claude" || value === "codex" || value === "agy") return value;
  throw new ProtocolDecodeError("missing-field", "provider");
}

function decodeAuthMcpHost(value: string): AuthMcpHost {
  if (value === "claude" || value === "codex") return value;
  throw new ProtocolDecodeError("missing-field", "host");
}

function decodeAuthProviderStatus(obj: Raw): AuthProviderStatus {
  return compact({
    provider: decodeAuthProviderId(requireString(obj, "provider")),
    available: requireBoolean(obj, "available"),
    loggedIn: requireBoolean(obj, "loggedIn"),
    account: optionalString(obj, "account"),
    method: optionalString(obj, "method"),
    plan: optionalString(obj, "plan"),
    expiresAt: optionalString(obj, "expiresAt"),
    error: optionalString(obj, "error"),
  });
}

function decodeAuthMcpServerInfo(obj: Raw): AuthMcpServerInfo {
  const status = requireString(obj, "status");
  if (
    status !== "connected" && status !== "needs_auth" && status !== "unsupported" &&
    status !== "failed" && status !== "pending_approval" && status !== "unknown"
  ) {
    throw new ProtocolDecodeError("missing-field", "status");
  }
  return compact({
    host: decodeAuthMcpHost(requireString(obj, "host")),
    name: requireString(obj, "name"),
    status: status as AuthMcpStatus,
    canLogin: requireBoolean(obj, "canLogin"),
    transport: optionalString(obj, "transport"),
    url: optionalString(obj, "url"),
    detail: optionalString(obj, "detail"),
  });
}

function decodeAuthFlowTarget(obj: Raw): AuthFlowTarget {
  const kind = requireString(obj, "kind");
  if (kind === "provider") {
    const mode = optionalString(obj, "mode");
    if (mode !== undefined && mode !== "claudeai" && mode !== "console") {
      throw new ProtocolDecodeError("missing-field", "mode");
    }
    return compact({
      kind: "provider" as const,
      provider: decodeAuthProviderId(requireString(obj, "provider")),
      mode,
    });
  }
  if (kind === "mcp") {
    const serverName = requireString(obj, "serverName");
    if (serverName.length > 200) throw new ProtocolDecodeError("missing-field", "serverName");
    return {
      kind: "mcp",
      host: decodeAuthMcpHost(requireString(obj, "host")),
      serverName,
    };
  }
  throw new ProtocolDecodeError("missing-field", "kind");
}

function decodeAuthFlowSnapshot(obj: Raw): AuthFlowSnapshot {
  const phase = requireString(obj, "phase");
  if (
    phase !== "starting" && phase !== "awaiting_user" && phase !== "verifying" &&
    phase !== "succeeded" && phase !== "failed" && phase !== "cancelled"
  ) {
    throw new ProtocolDecodeError("missing-field", "phase");
  }
  const inputKind = requireString(obj, "inputKind");
  if (inputKind !== "none" && inputKind !== "device_code" && inputKind !== "code" && inputKind !== "callback_url") {
    throw new ProtocolDecodeError("missing-field", "inputKind");
  }
  const seq = optionalNumber(obj, "seq");
  if (seq !== undefined && (!Number.isInteger(seq) || seq < 0)) {
    throw new ProtocolDecodeError("missing-field", "seq");
  }
  return compact({
    flowId: requireString(obj, "flowId"),
    seq,
    target: decodeAuthFlowTarget(requireObject(obj["target"], "target")),
    phase: phase as AuthFlowPhase,
    inputKind: inputKind as AuthFlowInputKind,
    authUrl: optionalString(obj, "authUrl"),
    userCode: optionalString(obj, "userCode"),
    message: optionalString(obj, "message"),
    error: optionalString(obj, "error"),
  });
}
