// agySession.ts
// agy ACP の 1 会話（session）ぶんの制御。
// session/new・session/load・session/prompt（steer 含む）・session/cancel・
// session/set_model・session/set_mode・session/request_permission を扱う。

import { ACP_UNHANDLED, type AcpClient, type AcpRequestId } from "./acpClient.js";
import {
  normalizeAgyConfig,
  normalizeAgyToolCall,
  normalizePromptResult,
  normalizeSessionResponse,
  normalizeSessionUpdate,
  type AgyConfigState,
  type AgyEvent,
  type AgyPermissionDiff,
  type AgyPromptResult,
  type AgySessionMetadata,
  type AgyTierInfo,
  type AgyToolEvent,
} from "./agyEvents.js";

export interface AgyTextContentBlock {
  type: "text";
  text: string;
}

export interface AgyImageContentBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export type AgyContentBlock =
  | AgyTextContentBlock
  | AgyImageContentBlock
  | Record<string, unknown>;

export interface AgyPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface AgyPermissionRequestEvent {
  type: "permission_request";
  requestId: string;
  sessionId: string;
  toolCall: AgyToolEvent | null;
  diffs?: AgyPermissionDiff[];
  options: AgyPermissionOption[];
}

export interface AgyPermissionCancelledEvent {
  type: "permission_cancelled";
  requestId: string;
  sessionId: string;
}

export type AgySessionEvent =
  | AgyEvent
  | AgyPermissionRequestEvent
  | AgyPermissionCancelledEvent;

export interface AgyLoadResult extends AgySessionMetadata {
  history: AgyEvent[];
}

export interface AgySessionOptions {
  sessionId?: string;
  onEvent?: (event: AgySessionEvent) => void;
  onPermissionRequest?: (request: AgyPermissionRequestEvent) => void;
  onPermissionCancelled?: (event: AgyPermissionCancelledEvent) => void;
}

interface PendingPermission {
  requestId: string;
  sessionId: string;
  turnSeq: number;
  resolve: (result: unknown) => void;
}

/**
 * 1 会話ぶんの ACP セッション制御。
 */
export class AgySession {
  private readonly client: AcpClient;
  private currentSessionId: string | null;
  private currentConfig: AgyConfigState | null = null;
  private currentTier: AgyTierInfo | null = null;

  private readonly eventHandlers = new Set<(event: AgySessionEvent) => void>();
  private readonly permissionHandlers = new Set<(request: AgyPermissionRequestEvent) => void>();
  private readonly permissionCancelledHandlers = new Set<(event: AgyPermissionCancelledEvent) => void>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();

  private loadingHistory: AgyEvent[] | null = null;
  private configRevision = 0;
  private turnCounter = 0;
  private activeTurnCount = 0;
  private closed = false;

  private readonly unsubscribeNotification: () => void;
  private readonly unsubscribeRequest: () => void;
  private readonly unsubscribeClose: () => void;

  constructor(client: AcpClient, options?: AgySessionOptions) {
    this.client = client;
    this.currentSessionId = options?.sessionId ?? null;
    if (options?.onEvent) {
      this.eventHandlers.add(options.onEvent);
    }
    if (options?.onPermissionRequest) {
      this.permissionHandlers.add(options.onPermissionRequest);
    }
    if (options?.onPermissionCancelled) {
      this.permissionCancelledHandlers.add(options.onPermissionCancelled);
    }

    this.unsubscribeNotification = this.client.onNotification(
      "session/update",
      (params) => this.handleSessionUpdate(params),
    );
    this.unsubscribeRequest = this.client.onRequest(
      "session/request_permission",
      (params, context) => this.handlePermissionRequest(params, context.id),
    );
    this.unsubscribeClose = this.client.onClose(() => {
      this.cancelAllPendingPermissions();
    });
  }

  /** 現在の sessionId（create / load 完了前は null）。 */
  get sessionId(): string | null {
    return this.currentSessionId;
  }

  /** 直近に取得・更新された設定状態。 */
  get config(): AgyConfigState | null {
    return this.currentConfig;
  }

  /** セッション応答に含まれていた tier 情報。 */
  get tier(): AgyTierInfo | null {
    return this.currentTier;
  }

  /** 正規化イベント（および permission_request / permission_cancelled イベント）を購読する。 */
  onEvent(handler: (event: AgySessionEvent) => void): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  /** 権限確認要求イベントを購読する。 */
  onPermissionRequest(handler: (request: AgyPermissionRequestEvent) => void): () => void {
    this.permissionHandlers.add(handler);
    return () => {
      this.permissionHandlers.delete(handler);
    };
  }

  /** 未回答の権限確認が自動で閉じられたときのイベントを購読する。 */
  onPermissionCancelled(handler: (event: AgyPermissionCancelledEvent) => void): () => void {
    this.permissionCancelledHandlers.add(handler);
    return () => {
      this.permissionCancelledHandlers.delete(handler);
    };
  }

  /** 新規セッションを作成する（`session/new`）。 */
  async create(cwd: string): Promise<AgySessionMetadata> {
    const result = await this.client.request("session/new", {
      cwd,
      mcpServers: [],
    });
    const metadata = normalizeSessionResponse(result);
    if (metadata.sessionId.length === 0) {
      throw new Error("session/new response did not include sessionId");
    }
    this.currentSessionId = metadata.sessionId;
    this.currentConfig = metadata.config;
    this.configRevision += 1;
    this.currentTier = metadata.tier;
    return metadata;
  }

  /**
   * 既存セッションを読み込む（`session/load`）。
   * `session/load` の応答が返るまでに届いた再送 `session/update` を `history` として返す。
   */
  async load(
    sessionId: string,
    cwd: string,
    options?: { timeoutMs?: number },
  ): Promise<AgyLoadResult> {
    this.currentSessionId = sessionId;
    const history: AgyEvent[] = [];
    this.loadingHistory = history;
    try {
      const result = await this.client.request(
        "session/load",
        {
          sessionId,
          cwd,
          mcpServers: [],
        },
        options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
      );
      const metadata = normalizeSessionResponse(result);
      const resolvedId = metadata.sessionId.length > 0 ? metadata.sessionId : sessionId;
      this.currentSessionId = resolvedId;
      this.currentConfig = metadata.config;
      this.configRevision += 1;
      this.currentTier = metadata.tier;
      return {
        sessionId: resolvedId,
        config: metadata.config,
        tier: metadata.tier,
        history,
      };
    } finally {
      this.loadingHistory = null;
    }
  }

  /**
   * プロンプトを送信する（`session/prompt`）。
   * 処理中にもう一度 `prompt` を呼ぶと（steer）、前のターンは agent 側で `end_turn` として
   * 切り上げられ、新しいターンとしてそのまま処理される。
   */
  async prompt(contentBlocks: readonly AgyContentBlock[] | string): Promise<AgyPromptResult> {
    const sessionId = this.requireSessionId();
    const blocks: readonly AgyContentBlock[] =
      typeof contentBlocks === "string"
        ? [{ type: "text", text: contentBlocks }]
        : contentBlocks;

    // 処理中に次の prompt を送る場合、前ターンで未回答のまま残っている権限確認があれば閉じる。
    if (this.activeTurnCount > 0) {
      this.cancelAllPendingPermissions();
    }

    this.turnCounter += 1;
    const turnSeq = this.turnCounter;
    this.activeTurnCount += 1;

    try {
      const rawResult = await this.client.request("session/prompt", {
        sessionId,
        prompt: blocks,
      });
      return normalizePromptResult(rawResult);
    } finally {
      this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
      this.cancelPermissionsUpToTurn(turnSeq);
    }
  }

  /**
   * 進行中のターンをキャンセルする（`session/cancel` は通知）。
   * 未回答の権限確認があれば `{ outcome: { outcome: "cancelled" } }` で閉じる。
   */
  cancel(): void {
    const sessionId = this.requireSessionId();
    this.cancelAllPendingPermissions();
    this.client.notify("session/cancel", { sessionId });
  }

  /** モデルを切り替える（`session/set_model`）。 */
  async setModel(modelId: string, options?: { timeoutMs?: number }): Promise<void> {
    const sessionId = this.requireSessionId();
    const previousModelId = this.currentConfig?.model?.currentValue ?? this.currentConfig?.currentModelId ?? null;
    const revisionBefore = this.configRevision;
    await this.client.request(
      "session/set_model",
      { sessionId, modelId },
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
    );
    // RPC 完了前に ACP から新しい config_option_update が届いていれば、その権威値を上書きしない。
    if (this.configRevision !== revisionBefore) return;
    if (this.currentConfig !== null) {
      const modelChanged = previousModelId !== null && previousModelId !== modelId;
      this.currentConfig = {
        ...this.currentConfig,
        currentModelId: modelId,
        model: this.currentConfig.model
          ? { ...this.currentConfig.model, currentValue: modelId }
          : { currentValue: modelId, options: [] },
        // 別モデルへ移った直後は、前のモデルの thought_level 候補を新しいモデルに流用しない
        // （後続の config_option_update が届くまでは availableModels から導く）。
        ...(modelChanged ? { thoughtLevel: null, hasConfigOptions: false } : {}),
      };
      this.configRevision += 1;
    }
  }

  /** モードを切り替える（`session/set_mode`）。 */
  async setMode(modeId: string, options?: { timeoutMs?: number }): Promise<void> {
    const sessionId = this.requireSessionId();
    await this.client.request(
      "session/set_mode",
      { sessionId, modeId },
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
    );
    if (this.currentConfig !== null) {
      this.currentConfig = {
        ...this.currentConfig,
        mode: this.currentConfig.mode
          ? { ...this.currentConfig.mode, currentValue: modeId }
          : { currentValue: modeId, options: [] },
      };
    }
  }

  /** 工数（`thought_level`）を切り替える（`session/set_config_option`）。 */
  async setThoughtLevel(effort: string, options?: { timeoutMs?: number }): Promise<void> {
    const sessionId = this.requireSessionId();
    const revisionBefore = this.configRevision;
    const result = await this.client.request(
      "session/set_config_option",
      { sessionId, configId: "thought_level", value: effort },
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
    );
    const updated = normalizeAgyConfig(result);
    if (updated.hasConfigOptions === true) {
      this.currentConfig = {
        model: mergeOptionGroup(this.currentConfig?.model ?? null, updated.model),
        thoughtLevel: updated.thoughtLevel,
        mode: mergeOptionGroup(this.currentConfig?.mode ?? null, updated.mode),
        currentModelId: updated.currentModelId ?? this.currentConfig?.currentModelId ?? null,
        availableModels:
          updated.availableModels.length > 0
            ? updated.availableModels
            : (this.currentConfig?.availableModels ?? []),
        hasConfigOptions: true,
      };
      this.configRevision += 1;
      return;
    }
    if (this.configRevision !== revisionBefore) return;
    if (this.currentConfig !== null) {
      this.currentConfig = {
        ...this.currentConfig,
        thoughtLevel: this.currentConfig.thoughtLevel
          ? { ...this.currentConfig.thoughtLevel, currentValue: effort }
          : { currentValue: effort, options: [] },
      };
      this.configRevision += 1;
    }
  }

  /**
   * 保留中の `session/request_permission` に応答する。
   * 応答できたら true、該当する未回答リクエストが無ければ false を返す。
   */
  respondPermission(requestId: AcpRequestId, optionId: string): boolean {
    const key = String(requestId);
    const pending = this.pendingPermissions.get(key);
    if (!pending) return false;
    this.pendingPermissions.delete(key);
    pending.resolve({
      outcome: {
        outcome: "selected",
        optionId,
      },
    });
    return true;
  }

  /** セッションの購読を解除し、未回答の権限確認をキャンセルする。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelAllPendingPermissions();
    this.unsubscribeNotification();
    this.unsubscribeRequest();
    this.unsubscribeClose();
  }

  private handleSessionUpdate(params: unknown): void {
    // sessionId 未確定（create の session/new 応答待ち等）の間は他セッションの update を横取りしない。
    if (this.currentSessionId === null) return;
    const record = asRecord(params);
    if (!record) return;
    const incomingSessionId = pickSessionId(record);
    if (incomingSessionId !== null && incomingSessionId !== this.currentSessionId) {
      return;
    }

    const events = normalizeSessionUpdate(record);
    for (const event of events) {
      if (event.type === "config") {
        const replaceThoughtLevel = event.hasConfigOptions === true;
        this.currentConfig = {
          model: mergeOptionGroup(this.currentConfig?.model ?? null, event.model),
          thoughtLevel: replaceThoughtLevel
            ? event.thoughtLevel
            : mergeOptionGroup(this.currentConfig?.thoughtLevel ?? null, event.thoughtLevel),
          mode: mergeOptionGroup(this.currentConfig?.mode ?? null, event.mode),
          currentModelId: event.currentModelId ?? this.currentConfig?.currentModelId ?? null,
          availableModels:
            event.availableModels.length > 0
              ? event.availableModels
              : (this.currentConfig?.availableModels ?? []),
          ...(replaceThoughtLevel || this.currentConfig?.hasConfigOptions === true
            ? { hasConfigOptions: true }
            : {}),
        };
        if (
          event.hasConfigOptions === true ||
          event.model !== null ||
          event.thoughtLevel !== null ||
          event.currentModelId !== null
        ) {
          this.configRevision += 1;
        }
      }
      // load 中に届いた再送 update は history にだけ入れ、リアルタイムの onEvent には流さない。
      if (this.loadingHistory !== null) {
        this.loadingHistory.push(event);
        continue;
      }
      this.emitEvent(event);
    }
  }

  private handlePermissionRequest(
    params: unknown,
    id: AcpRequestId,
  ): Promise<unknown> | typeof ACP_UNHANDLED {
    // sessionId 未確定のセッションは権限確認を処理せず次のハンドラへ委譲する。
    if (this.currentSessionId === null) {
      return ACP_UNHANDLED;
    }
    const record = asRecord(params);
    const incomingSessionId = record ? pickSessionId(record) : null;
    if (incomingSessionId !== null && incomingSessionId !== this.currentSessionId) {
      return ACP_UNHANDLED;
    }

    const requestId = String(id);
    const sessionId = incomingSessionId ?? this.currentSessionId;
    const rawToolCall = record ? (record["toolCall"] ?? record["tool_call"]) : undefined;
    const toolCall = rawToolCall !== undefined ? normalizeAgyToolCall(rawToolCall) : null;
    const diffs = toolCall?.diffs;
    const options = parsePermissionOptions(record ? record["options"] : undefined);

    const event: AgyPermissionRequestEvent = {
      type: "permission_request",
      requestId,
      sessionId,
      toolCall,
      ...(diffs !== undefined && diffs.length > 0 ? { diffs } : {}),
      options,
    };

    const turnSeq = this.turnCounter;
    return new Promise<unknown>((resolve) => {
      this.pendingPermissions.set(requestId, {
        requestId,
        sessionId,
        turnSeq,
        resolve,
      });
      for (const handler of this.permissionHandlers) {
        handler(event);
      }
      this.emitEvent(event);
    });
  }

  private cancelPermissionsUpToTurn(turnSeq: number): void {
    for (const [key, pending] of this.pendingPermissions.entries()) {
      if (pending.turnSeq <= turnSeq || this.activeTurnCount === 0) {
        this.pendingPermissions.delete(key);
        this.resolveAndEmitPermissionCancelled(pending);
      }
    }
  }

  private cancelAllPendingPermissions(): void {
    for (const [key, pending] of this.pendingPermissions.entries()) {
      this.pendingPermissions.delete(key);
      this.resolveAndEmitPermissionCancelled(pending);
    }
  }

  private resolveAndEmitPermissionCancelled(pending: PendingPermission): void {
    pending.resolve({
      outcome: {
        outcome: "cancelled",
      },
    });
    const event: AgyPermissionCancelledEvent = {
      type: "permission_cancelled",
      requestId: pending.requestId,
      sessionId: pending.sessionId,
    };
    for (const handler of this.permissionCancelledHandlers) {
      handler(event);
    }
    this.emitEvent(event);
  }

  private emitEvent(event: AgySessionEvent): void {
    for (const handler of this.eventHandlers) {
      handler(event);
    }
  }

  private requireSessionId(): string {
    if (this.currentSessionId === null || this.currentSessionId.length === 0) {
      throw new Error("AgySession has no active sessionId (call create or load first)");
    }
    return this.currentSessionId;
  }
}

function mergeOptionGroup(
  previous: AgyConfigState["mode"],
  incoming: AgyConfigState["mode"],
): AgyConfigState["mode"] {
  if (incoming === null) return previous;
  if (previous === null) return incoming;
  return {
    currentValue: incoming.currentValue ?? previous.currentValue,
    options: incoming.options.length > 0 ? incoming.options : previous.options,
  };
}

function parsePermissionOptions(rawOptions: unknown): AgyPermissionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const options: AgyPermissionOption[] = [];
  for (const item of rawOptions) {
    const opt = asRecord(item);
    if (!opt) continue;
    const optionId =
      typeof opt["optionId"] === "string"
        ? opt["optionId"]
        : typeof opt["option_id"] === "string"
          ? opt["option_id"]
          : null;
    if (optionId === null) continue;
    const name = typeof opt["name"] === "string" ? opt["name"] : optionId;
    const kind = typeof opt["kind"] === "string" ? opt["kind"] : "";
    options.push({ optionId, name, kind });
  }
  return options;
}

function pickSessionId(record: Record<string, unknown>): string | null {
  if (typeof record["sessionId"] === "string" && record["sessionId"].length > 0) {
    return record["sessionId"];
  }
  if (typeof record["session_id"] === "string" && record["session_id"].length > 0) {
    return record["session_id"];
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
