// Codex App Server の sub-agent lifecycle を Tailii 共通の subagent_node へ写像する。

import type { SubagentNode, SubagentNodeStatus } from "../protocol.js";

interface ThreadMetadata {
  parentThreadId: string;
  depth: number | null;
  label: string | null;
  agentType: string | null;
  /** 子 thread の `model`（thread/started の Thread。未ロード等で null になり得る）。 */
  model: string | null;
}

/**
 * App Server は spawn / wait / resume を collabAgentToolCall item として、子 thread 自体を
 * thread/* notification として流す。両方を nodeId（子 thread ID）で合流し、Claude と同じ
 * workflow UI が扱える安定したノードへ落とす。
 */
export class CodexSubagentTracker {
  private readonly metadata = new Map<string, ThreadMetadata>();
  private readonly nodes = new Map<string, SubagentNode>();
  private readonly latestTurnIds = new Map<string, string>();
  /**
   * ノード生成前に届いた子 thread のモデル変更（thread/started や spawn item で採用する）。
   * App Server は他 root の thread/settings/updated も全接続へ届けるため、無関係な id が
   * 溜まり続けないよう上限付き（最古から捨てる）で、turn 完了時に全て破棄する。
   */
  private readonly pendingModels = new Map<string, string>();
  private static readonly pendingModelCap = 32;

  constructor(private readonly rootThreadId: string) {}

  /** この会話の木にあるサブエージェントか（root は含まない）。 */
  has(threadId: string): boolean {
    return threadId !== this.rootThreadId && this.nodes.has(threadId);
  }

  /**
   * この会話の木の中の thread か（root か、既に知っているサブエージェント）。
   * App Server は別の会話の thread の通知も同じ接続へ届けることがあるので、木の外の thread から来た
   * item・子 thread の生成は取り込まない（別の会話の root がこの会話の「実行中のエージェント」として
   * 残り、停止の操作がその会話のターンを止めてしまう）。
   */
  private inTree(threadId: string): boolean {
    return threadId === this.rootThreadId || this.nodes.has(threadId);
  }

  /** `threadId` の祖先（親・その親…。root を含む）か。 */
  private isAncestor(candidate: string, threadId: string): boolean {
    if (candidate === this.rootThreadId) return true;
    const seen = new Set<string>();
    let current = threadId;
    while (!seen.has(current)) {
      seen.add(current);
      const parent = this.metadata.get(current)?.parentThreadId
        ?? denormalizeParent(this.nodes.get(current)?.parentNodeId, this.rootThreadId);
      if (parent === null || parent === undefined) return false;
      if (parent === candidate) return true;
      if (parent === this.rootThreadId) return false;
      current = parent;
    }
    return false;
  }

  ingestThreadStarted(thread: Record<string, unknown>, nowMs: number): SubagentNode[] {
    const nodeId = stringValue(thread["id"]);
    const parentThreadId = stringValue(thread["parentThreadId"]);
    if (nodeId === null || nodeId === this.rootThreadId || parentThreadId === null) return [];
    // 親が木の外（別の会話の子 thread）なら、この会話のサブエージェントではない。
    if (!this.inTree(parentThreadId)) return [];

    const sourceMetadata = parseSubagentSource(thread["source"]);
    const metadata: ThreadMetadata = {
      parentThreadId,
      depth: sourceMetadata.depth,
      label: normalizedLabel(stringValue(thread["preview"])),
      agentType: firstNonEmptyString(
        stringValue(thread["agentRole"]),
        sourceMetadata.agentRole,
        sourceMetadata.agentNickname,
        stringValue(thread["agentNickname"]),
      ),
      model: stringValue(thread["model"]),
    };
    this.metadata.set(nodeId, metadata);

    return this.upsert(nodeId, {
      toolUseId: `thread:${nodeId}`,
      parentThreadId: metadata.parentThreadId,
      depth: metadata.depth,
      label: metadata.label,
      agentType: metadata.agentType,
      model: metadata.model,
      // thread/started は子 turn の開始直前に idle/notLoaded を持つことがある。
      // lifecycle 開始通知そのものを running とし、以後の status/changed で終端させる。
      status: threadStartedStatus(thread["status"]),
      currentActivity: null,
    }, nowMs);
  }

  ingestThreadStatus(
    threadId: string,
    rawStatus: unknown,
    nowMs: number,
  ): SubagentNode[] {
    if (threadId === this.rootThreadId || !this.nodes.has(threadId)) return [];
    return this.upsert(threadId, {
      status: threadStatus(rawStatus, this.nodes.get(threadId)!.status),
      currentActivity: null,
    }, nowMs);
  }

  ingestTurnStarted(threadId: string, turnId: string, nowMs: number): SubagentNode[] {
    if (!this.has(threadId) || this.latestTurnIds.get(threadId) === turnId) return [];
    this.latestTurnIds.set(threadId, turnId);
    return this.upsert(threadId, { status: "running", currentActivity: null }, nowMs);
  }

  ingestTurnCompleted(threadId: string, turnId: string, rawStatus: unknown, nowMs: number): SubagentNode[] {
    const existing = this.nodes.get(threadId);
    if (existing === undefined) return [];
    if (rawStatus !== "completed" && rawStatus !== "interrupted" && rawStatus !== "failed") return [];
    // 再購読で開始通知を見ていない子にも終端は反映する。再開後に古い turn の終端が届いても状態を戻さない。
    const latestTurnId = this.latestTurnIds.get(threadId);
    if (latestTurnId !== undefined && latestTurnId !== turnId) return [];
    this.latestTurnIds.set(threadId, turnId);
    const status = rawStatus === "failed" || existing.status === "error" ? "error" : "completed";
    return this.upsert(threadId, { status, currentActivity: null }, nowMs);
  }

  /** 再オープン時の thread/read snapshot。live通知と違い、保存済み時刻へ置き換える。 */
  ingestThreadSnapshot(
    threadId: string,
    rawStatus: unknown,
    timestampMs: number,
  ): SubagentNode[] {
    if (threadId === this.rootThreadId || !this.nodes.has(threadId)) return [];
    return this.upsert(threadId, {
      status: threadStatus(rawStatus, this.nodes.get(threadId)!.status),
      currentActivity: null,
    }, timestampMs, true);
  }

  /**
   * 子 thread のモデル変更（thread/settings/updated / model/rerouted）。未知の thread・root は無視。
   * 以後の collab item（wait 等は model null）が thread/started 時点の古い値へ戻さないよう、
   * metadata の model も置き換える。
   */
  ingestThreadModel(threadId: string, rawModel: unknown, nowMs: number): SubagentNode[] {
    const model = stringValue(rawModel);
    if (model === null || threadId === this.rootThreadId) return [];
    const existing = this.nodes.get(threadId);
    if (existing === undefined) {
      // ノード未生成なら保留し、生成時（thread/started / spawn item）に既知値として採る。
      this.pendingModels.delete(threadId);
      this.pendingModels.set(threadId, model);
      while (this.pendingModels.size > CodexSubagentTracker.pendingModelCap) {
        const oldest = this.pendingModels.keys().next().value;
        if (oldest === undefined) break;
        this.pendingModels.delete(oldest);
      }
      return [];
    }
    const metadata = this.metadata.get(threadId);
    if (metadata !== undefined) metadata.model = model;
    return this.upsert(threadId, { status: existing.status, model }, nowMs);
  }

  ingestThreadClosed(threadId: string, nowMs: number): SubagentNode[] {
    if (threadId === this.rootThreadId || !this.nodes.has(threadId)) return [];
    return this.upsert(threadId, { status: "completed", currentActivity: null }, nowMs);
  }

  settleRunning(status: SubagentNodeStatus, nowMs: number): SubagentNode[] {
    // turn 完了時点で、その turn に spawn された子は thread/started 済み（保留は消化済み）。
    // 残っているのは他 root 等の無関係な分なので破棄する。
    this.pendingModels.clear();
    const updates: SubagentNode[] = [];
    for (const [nodeId, node] of this.nodes) {
      if (node.status !== "running") continue;
      updates.push(...this.upsert(nodeId, { status, currentActivity: null }, nowMs));
    }
    return updates;
  }

  /**
   * item（collabAgentToolCall / subAgentActivity）を木へ取り込む。
   * - Parameter itemThreadId: item が属する thread（通知の `threadId`）。省くと root の item として扱う
   *   （再オープン時の root の履歴）。木の外の thread の item は捨てる。
   */
  ingestItem(item: Record<string, unknown>, nowMs: number, itemThreadId: string = this.rootThreadId): SubagentNode[] {
    if (!this.inTree(itemThreadId)) return [];
    if (item["type"] === "subAgentActivity") return this.ingestSubagentActivity(item, nowMs, itemThreadId);
    if (item["type"] !== "collabAgentToolCall") return [];

    const tool = stringValue(item["tool"]);
    const toolUseId = stringValue(item["id"]) ?? "codex-collab";
    const senderThreadId = stringValue(item["senderThreadId"]) ?? itemThreadId;
    // 送り手が木の外なら、この会話の木の操作ではない。
    if (!this.inTree(senderThreadId)) return [];
    const targets = collabTargets(item);
    const states = recordValue(item["agentsStates"]);
    const legacyState = item["agentStatus"];
    const updates: SubagentNode[] = [];

    for (const nodeId of targets) {
      if (nodeId === this.rootThreadId) continue;
      const existing = this.nodes.get(nodeId);
      const metadata = this.metadata.get(nodeId);
      const rawState = recordValue(states?.[nodeId]) ?? legacyAgentState(legacyState, nodeId);
      const mappedStatus = collabStatus(rawState?.["status"], item["status"], tool, existing?.status);
      const stateMessage = normalizedActivity(stringValue(rawState?.["message"]));
      const prompt = normalizedLabel(stringValue(item["prompt"]));
      const parentThreadId = metadata?.parentThreadId ?? senderThreadId;
      const depth = metadata?.depth ?? inferredDepth(this.nodes.get(parentThreadId));
      const existingLabel = existing?.label === "Codex sub-agent" ? null : existing?.label;
      const existingAgentType = existing?.agentType === "Codex" ? null : existing?.agentType;
      updates.push(...this.upsert(nodeId, {
        toolUseId: tool === "spawnAgent" || existing === undefined
          ? toolUseId
          : existing.toolUseId,
        parentThreadId,
        depth,
        label: metadata?.label ?? existingLabel ?? prompt,
        // role / nickname が無いノードの種別は既定の "Codex"（upsert）。model は専用欄で出すので
        // 種別へ流用しない（流用すると UI の副題「種別 · モデル」で同じ slug が 2 回並ぶ）。
        agentType: metadata?.agentType ?? existingAgentType,
        // model は子 thread 自身の申告（thread/started・settings/rerouted・thread/read。既知値と、
        // ノード未生成のうちに届いた保留分）を優先し、無いときだけ spawnAgent の要求モデルを採る。
        // 子の settings/rerouted と親の SpawnEnd は別 listener から届くため到着順は保証されず、
        // spawn item が先にノードを作る経路でも保留分を捨てない（upsert が保留を消費する）。
        // wait / sendInput 等の item に model が入る版でも、親側の値で子のモデルを上書きしない。
        model: metadata?.model ?? existing?.model ?? this.pendingModels.get(nodeId)
          ?? (tool === "spawnAgent" ? stringValue(item["model"]) : null),
        // 工数は spawnAgent の要求値（既に子の確定値を知っていればそちらを残す, subagent-effort）。
        effort: existing?.effort ?? (tool === "spawnAgent" ? effortValue(item["reasoningEffort"]) : null),
        status: mappedStatus,
        currentActivity: mappedStatus === "running" ? stateMessage : null,
      }, nowMs));
    }
    return updates;
  }

  private ingestSubagentActivity(item: Record<string, unknown>, nowMs: number, itemThreadId: string): SubagentNode[] {
    const nodeId = stringValue(item["agentThreadId"]);
    if (nodeId === null || nodeId === this.rootThreadId || nodeId === itemThreadId) return [];
    const kind = stringValue(item["kind"]);
    const existing = this.nodes.get(nodeId);
    // V3 の停止は同じ木にいる上位の worker にも届く。停止を反映するのは既知のノードに限る。
    if (kind === "interrupted" && existing === undefined) return [];
    // 子から見た親の活動を取り込まない。ただし V3 の明示的な停止は対象 worker の状態を変える。
    if (kind !== "interrupted" && this.isAncestor(nodeId, itemThreadId)) return [];
    const agentPath = stringValue(item["agentPath"]);
    const metadata = this.metadata.get(nodeId);
    return this.upsert(nodeId, {
      toolUseId: existing?.toolUseId ?? (stringValue(item["id"]) ?? `thread:${nodeId}`),
      parentThreadId: existing?.parentNodeId ?? metadata?.parentThreadId ?? itemThreadId,
      depth: existing?.depth ?? metadata?.depth,
      label: existing?.label ?? metadata?.label ?? labelFromAgentPath(agentPath),
      agentType: metadata?.agentType ?? existing?.agentType,
      // Codex 0.162+ は生成時に確定したモデルと工数を載せる（旧版・started 以外は null）。モデルは子 thread
      // 自身の申告（生成後の切替も映す。ノード未生成のうちに届いた保留分も含む）を優先し、未判明のとき
      // だけ採る。工数は確定値なので、spawnAgent の
      // 要求値より優先する（subagent-effort）。
      model: metadata?.model ?? existing?.model ?? this.pendingModels.get(nodeId)
        ?? stringValue(item["model"]),
      effort: effortValue(item["reasoningEffort"]) ?? existing?.effort,
      status: subagentActivityStatus(kind, existing?.status),
      currentActivity: kind === "interacted" ? "親エージェントと連携中" : null,
    }, nowMs);
  }

  private upsert(
    nodeId: string,
    update: {
      toolUseId?: string;
      parentThreadId?: string | null;
      depth?: number | null;
      label?: string | null;
      agentType?: string | null;
      model?: string | null;
      effort?: string | null;
      status: SubagentNodeStatus;
      currentActivity?: string | null;
    },
    nowMs: number,
    replaceTimestamp = false,
  ): SubagentNode[] {
    const existing = this.nodes.get(nodeId);
    const parentThreadId = normalizeParent(
      update.parentThreadId ?? existing?.parentNodeId ?? this.rootThreadId,
      this.rootThreadId,
    );
    const statusChanged = existing !== undefined && existing.status !== update.status;
    const ts = existing === undefined || statusChanged || replaceTimestamp ? nowMs : existing.ts;
    // 生成時に保留中のモデル変更があれば既知値として採る（thread/started の申告があればそちらが新しい）。
    const pendingModel = existing === undefined ? (this.pendingModels.get(nodeId) ?? null) : null;
    this.pendingModels.delete(nodeId);
    const model = update.model ?? existing?.model ?? pendingModel;
    const effort = update.effort ?? existing?.effort ?? null;
    const node: SubagentNode = {
      nodeId,
      toolUseId: update.toolUseId ?? existing?.toolUseId ?? `thread:${nodeId}`,
      parentNodeId: parentThreadId,
      agentType: update.agentType ?? existing?.agentType ?? "Codex",
      label: update.label ?? existing?.label ?? "Codex sub-agent",
      depth: update.depth ?? existing?.depth ?? inferredDepth(this.nodes.get(parentThreadId ?? "")),
      status: update.status,
      currentActivity: update.status === "running"
        ? (update.currentActivity ?? existing?.currentActivity ?? null)
        : null,
      ts,
      ...(model !== null ? { model } : {}),
      ...(effort !== null ? { effort } : {}),
    };
    if (existing !== undefined && stableNodeKey(existing) === stableNodeKey(node)) return [];
    this.nodes.set(nodeId, node);
    return [node];
  }
}

/**
 * subAgentActivity の kind → ノード状態。`started` / `interacted`（親が続きの依頼を送った）は動き出す。
 * `completed`（子の turn が終わった）/ `interrupted` は終わり。先に子 thread の status でエラーと
 * 分かっていれば、終わりの通知でエラーを消さない。
 */
function subagentActivityStatus(kind: string | null, existing: SubagentNodeStatus | undefined): SubagentNodeStatus {
  if (kind === "completed" || kind === "interrupted") return existing === "error" ? "error" : "completed";
  return "running";
}

function collabTargets(item: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (Array.isArray(item["receiverThreadIds"])) {
    for (const value of item["receiverThreadIds"]) {
      if (typeof value === "string" && value.length > 0) values.push(value);
    }
  }
  for (const key of ["receiverThreadId", "newThreadId"] as const) {
    const value = stringValue(item[key]);
    if (value !== null) values.push(value);
  }
  const states = recordValue(item["agentsStates"]);
  if (states !== null) values.push(...Object.keys(states));
  return [...new Set(values)];
}

function legacyAgentState(value: unknown, nodeId: string): Record<string, unknown> | null {
  const record = recordValue(value);
  if (record !== null) {
    const perAgent = recordValue(record[nodeId]);
    return perAgent ?? record;
  }
  return typeof value === "string" ? { status: value } : null;
}

function collabStatus(
  rawAgentStatus: unknown,
  rawToolStatus: unknown,
  tool: string | null,
  existing: SubagentNodeStatus | undefined,
): SubagentNodeStatus {
  switch (rawAgentStatus) {
    case "pendingInit":
    case "running":
      return "running";
    case "completed":
    case "interrupted":
    case "shutdown":
      return "completed";
    case "errored":
    case "notFound":
      return "error";
  }
  if (rawToolStatus === "failed") return "error";
  if (tool === "closeAgent" && rawToolStatus === "completed") return "completed";
  if (tool === "spawnAgent" || tool === "sendInput" || tool === "resumeAgent") return "running";
  return existing ?? "running";
}

function threadStatus(
  value: unknown,
  fallback: SubagentNodeStatus,
): SubagentNodeStatus {
  const type = stringValue(recordValue(value)?.["type"] ?? value);
  switch (type) {
    case "active": return "running";
    case "idle":
    case "notLoaded": return "completed";
    case "systemError": return "error";
    default: return fallback;
  }
}

function threadStartedStatus(value: unknown): SubagentNodeStatus {
  const type = stringValue(recordValue(value)?.["type"] ?? value);
  return type === "systemError" ? "error" : "running";
}

function parseSubagentSource(value: unknown): {
  depth: number | null;
  agentNickname: string | null;
  agentRole: string | null;
} {
  const source = recordValue(value);
  const subagent = recordValue(source?.["subAgent"] ?? source?.["subagent"]);
  const spawn = recordValue(subagent?.["thread_spawn"]);
  return {
    depth: nonNegativeInteger(spawn?.["depth"]),
    agentNickname: stringValue(spawn?.["agent_nickname"]),
    agentRole: stringValue(spawn?.["agent_role"]),
  };
}

function inferredDepth(parent: SubagentNode | undefined): number {
  return parent === undefined ? 1 : parent.depth + 1;
}

function normalizeParent(parentThreadId: string | null, rootThreadId: string): string | null {
  return parentThreadId === rootThreadId ? "root" : parentThreadId;
}

/** `normalizeParent` の逆（ノードの `parentNodeId` の "root" を root の thread id へ戻す）。 */
function denormalizeParent(parentNodeId: string | null | undefined, rootThreadId: string): string | null | undefined {
  return parentNodeId === "root" ? rootThreadId : parentNodeId;
}

function normalizedLabel(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  return normalized.length > 160 ? `${normalized.slice(0, 157)}...` : normalized;
}

function normalizedActivity(value: string | null): string | null {
  if (value === null) return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  return normalized.length > 240 ? `${normalized.slice(0, 237)}...` : normalized;
}

function labelFromAgentPath(value: string | null): string | null {
  if (value === null) return null;
  const segments = value.split("/").filter((segment) => segment.length > 0);
  return normalizedLabel(segments.at(-1) ?? null);
}

function stableNodeKey(node: SubagentNode): string {
  return JSON.stringify([
    node.nodeId,
    node.toolUseId,
    node.parentNodeId ?? null,
    node.agentType,
    node.label,
    node.depth,
    node.status,
    node.currentActivity ?? null,
    node.ts,
    node.model ?? null,
    node.effort ?? null,
  ]);
}

/** `reasoningEffort`（App Server では任意の文字列）を表示値として読む。短い小文字の識別子だけを通す。 */
function effortValue(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(value) ? value : null;
}

function firstNonEmptyString(...values: Array<string | null>): string | null {
  for (const value of values) {
    if (value !== null && value.trim().length > 0) return value;
  }
  return null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
