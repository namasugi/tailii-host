// engineRelaySocket.ts
// tailii (TS host) — hook 等の短命プロセスから engine 長寿命プロセスへ pending を渡す local IPC。

import * as fs from "node:fs";
import * as net from "node:net";
import type { ControlMessage, QuestionPromptQuestion, RemotePendingKind } from "../protocol.js";
import { decodeControlMessage, encodeControlMessage, PROTOCOL_V1 } from "../protocol.js";
import { resolveEngineRelaySocketPath } from "../shared/socketPath.js";
import type { ClaudeApiDenial } from "../shared/claudeApiDenial.js";

export type RemotePendingMessage =
  | { type: "remote_pending"; v: number; id: string; session: string; kind: RemotePendingKind; tool?: string; summary: string; sandboxRetry?: true; reason?: string }
  | { type: "remote_pending_cleared"; v: number; id: string; session: string; kind: RemotePendingKind };

/**
 * hook → engine の「処理中/処理完了」通知（host 内部 IPC 専用。ワイヤープロトコル外なので
 * protocol.ts には載せない。iOS へは転送しない）。
 * - active: UserPromptSubmit / PreToolUse / PostToolUse（ハートビート）
 * - done:   Stop（応答完了）
 * - event:  発火した hook 名（任意）。Hub は UserPromptSubmit だけをターン開始の権威とし、
 *           Pre/PostToolUse は継続（中断直後の遅着は残響として無視）と解釈する。旧 hook は省略。
 * - atMs:   hook の発火時刻（Unix ms。hook プロセスの開始時刻 = node 起動遅延を含まない, 任意）。
 *           Hub は transcript のターン終端行の timestamp と比べ、終端より前に発火した hook を
 *           既に終わったターンの遅着として無視する（late-hook-before-turn-end）。旧 hook は省略。
 */
export type SessionProcessingMessage = {
  type: "session_processing";
  session: string;
  state: "active" | "done";
  event?: string;
  atMs?: number;
  /** Hub が確定した処理開始時刻（Unix ms, 任意。Hub → engine ブロードキャストに付与）。 */
  sinceMs?: number;
  /** サブエージェントのツール呼び出しなら、その id（hub がエージェント数の鮮度に使う, session-agent-count）。 */
  agentId?: string;
  /** UserPromptSubmit の本文照合に使う。本文は送らない。 */
  promptDigest?: string;
  /** Claude Code が発行したターンの ID。 */
  promptId?: string;
  /** StopFailure hook のエラー種別（`rate_limit` / `server_error` 等, push v1）。それ以外の event では省略。 */
  error?: string;
  /** StopFailure の認証・拒否の区別。API のエラー本文は IPC へ流さない。 */
  apiDenial?: ClaudeApiDenial;
  modelObservation?: ClaudeModelObservation;
  /** PostToolUse でファイルを変えるツール（Edit / Write / NotebookEdit）が動いた（確認カードの念押し, review-cards 15.3）。 */
  editedFiles?: true;
  /**
   * `agent_id` 付きのフック（サブエージェント・CLI 内部の複製）の UserPromptSubmit / Stop。確認カードの念押しのターンを
   * 本体のターンと取り違えないための印（review-cards 15.3）。`agentId`（最後に見た時刻）とは別。
   */
  subagent?: true;
};

export type ClaudeModelObservation = {
  sessionId: string;
  model?: string;
  contextWindow?: number;
};

type ClaudeModelMessage = {
  type: "claude_model_observed";
  session: string;
  atMs: number;
  promptId?: string;
  modelObservation: ClaudeModelObservation;
};

export function claudeModelObservation(
  sessionId: unknown, model: unknown, window: unknown,
): ClaudeModelObservation | undefined {
  if (typeof sessionId !== "string" || claudePromptId(sessionId) === undefined) return undefined;
  const validModel = typeof model === "string" && /^[a-z0-9][a-z0-9_.:@/-]{0,199}(?:\[1m\])?$/i.test(model) ? model : undefined;
  const contextWindow = typeof window === "number" && Number.isSafeInteger(window) && window > 0 ? window : undefined;
  if (validModel === undefined && contextWindow === undefined) return undefined;
  return { sessionId, ...(validModel !== undefined ? { model: validModel } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}) };
}

function decodeModelObservation(value: unknown): ClaudeModelObservation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { sessionId, model, contextWindow } = value as Record<string, unknown>;
  return claudeModelObservation(sessionId, model, contextWindow);
}

export function claudePromptId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu.test(value)
    ? value.toLowerCase() : undefined;
}

/**
 * hook → engine の AskUserQuestion ライフサイクル通知（host 内部 IPC 専用。ワイヤープロトコル外）。
 * Claude Code は設問が未回答の間 transcript に tool_use 行を書かないため（v2.1.206 実測）、
 * transcript tail では設問をリアルタイム検知できない。PreToolUse hook が唯一の即時ソース。
 * - prompt : PreToolUse(AskUserQuestion) — engine が前面会話なら question_prompt、別会話なら
 *            remote_pending(kind=question) へ変換して iOS に届ける。
 * - dismiss: PostToolUse(AskUserQuestion) — 回答済み（iOS/TUI どちら経由でも）。sheet/バッジを閉じる。
 */
export type QuestionEventMessage = {
  type: "question_event";
  session: string;
  event: "prompt" | "dismiss";
  id: string;
  /** prompt のときのみ。表示仕様は transcript 由来 question_prompt と同一。 */
  questions?: QuestionPromptQuestion[];
};

/**
 * hook → hub のサブエージェントの開始 / 終了（SubagentStart / SubagentStop, host 内部 IPC 専用。session-agent-count）。
 * workflow は終了 hook が届かないため、一覧の件数を合わせるために親の transcript パスを添える。
 */
export type SubagentLifecycleMessage = {
  type: "subagent_lifecycle";
  session: string;
  event: "start" | "stop";
  agentId: string;
  workflowTranscriptPath?: string;
};

export type ApprovalEventMessage = {
  type: "approval_event";
  session: string;
  id: string;
  event: "request" | "resolved";
  tool?: string;
  decision?: "allow" | "deny";
  by?: "app" | "cli" | "timeout" | "terminal";
};

// hub から engine へ流す既存の型でも使うため、hub 内だけで扱う承認の知らせは受信側で明示する。
type BotSessionChangedMessage = { type: "tailii_bot_session_changed"; session: string; previousId: string; sessionId: string };

export type EngineRelayMessage<IncludeApproval extends boolean = false> =
  RemotePendingMessage | SessionProcessingMessage | QuestionEventMessage | SubagentLifecycleMessage |
  (IncludeApproval extends true ? ApprovalEventMessage | BotSessionChangedMessage | ClaudeModelMessage : never);

export interface EngineRelayServer {
  socketPath: string;
  close(): Promise<void>;
}

async function isSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

export async function startEngineRelaySocket(options: {
  socketPath?: string;
  onMessage: (message: EngineRelayMessage<true>) => void;
  log?: (message: string) => void;
}): Promise<EngineRelayServer | null> {
  const socketPath = options.socketPath ?? resolveEngineRelaySocketPath();
  const log = options.log ?? (() => {});

  if (await isSocketAlive(socketPath)) {
    log(`[tailii-host engine] remote relay socket already in use: ${socketPath}\n`);
    return null;
  }
  fs.rmSync(socketPath, { force: true });

  const clients = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    clients.add(socket);
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      let idx: number;
      while ((idx = buf.indexOf(0x0a)) >= 0) {
        const line = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 1);
        const message = decodeEngineRelayLine(line);
        if (message !== null) options.onMessage(message);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => clients.delete(socket));
  });
  server.maxConnections = 16;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  log(`[tailii-host engine] remote relay listening on ${socketPath}\n`);

  return {
    socketPath,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of clients) client.destroy();
        server.close(() => {
          fs.rmSync(socketPath, { force: true });
          resolve();
        });
      }),
  };
}

export function decodeEngineRelayLine(line: string): EngineRelayMessage<true> | null {
  if (!line.trim()) return null;
  // session_processing / question_event は host 内部 IPC 専用型（共有プロトコル外）なので
  // 先にローカル判定する。
  try {
    const raw = JSON.parse(line) as unknown;
    if (typeof raw === "object" && raw !== null) {
      const record = raw as Record<string, unknown>;
      if (record["type"] === "session_processing") {
        const session = record["session"];
        const state = record["state"];
        if (typeof session === "string" && session.length > 0 && (state === "active" || state === "done")) {
          const event = record["event"];
          const atMs = record["atMs"];
          const agentId = record["agentId"];
          const error = record["error"];
          const apiDenial = record["apiDenial"];
          const promptId = claudePromptId(record["promptId"]);
          const modelObservation = agentId === undefined ? decodeModelObservation(record["modelObservation"]) : undefined;
          return {
            type: "session_processing", session, state,
            ...(typeof event === "string" ? { event } : {}),
            ...(typeof atMs === "number" && Number.isFinite(atMs) ? { atMs } : {}),
            ...(typeof agentId === "string" && agentId.length > 0 ? { agentId } : {}),
            ...(typeof record["promptDigest"] === "string" && /^[a-f0-9]{32}$/.test(record["promptDigest"])
              ? { promptDigest: record["promptDigest"] } : {}),
            ...(promptId !== undefined ? { promptId } : {}),
            ...(event === "PostToolUse" && record["editedFiles"] === true ? { editedFiles: true as const } : {}),
            ...(record["subagent"] === true ? { subagent: true as const } : {}),
            ...(modelObservation !== undefined ? { modelObservation } : {}),
            ...(typeof error === "string" && error.length > 0 && error.length <= 100 ? { error } : {}),
            ...(event === "StopFailure" && error === "authentication_failed" &&
              (apiDenial === "authentication" || apiDenial === "forbidden") ? { apiDenial } : {}),
          };
        }
        return null;
      }
      if (record.type === "claude_model_observed") {
        const { session, atMs } = record;
        const promptId = claudePromptId(record.promptId);
        const modelObservation = decodeModelObservation(record.modelObservation);
        return typeof session === "string" && session.length > 0 &&
          typeof atMs === "number" && Number.isFinite(atMs) && modelObservation !== undefined
          ? { type: "claude_model_observed", session, atMs, modelObservation,
            ...(promptId !== undefined ? { promptId } : {}) } : null;
      }
      if (record.type === "tailii_bot_session_changed") {
        const { session, previousId, sessionId } = record;
        return typeof session === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(session) &&
          typeof previousId === "string" && /^[a-f0-9-]{36}$/i.test(previousId) &&
          typeof sessionId === "string" && /^[a-f0-9-]{36}$/i.test(sessionId)
          ? { type: "tailii_bot_session_changed", session, previousId, sessionId } : null;
      }
      if (record["type"] === "approval_event") {
        const { session, id, event, tool, decision, by } = record;
        if (typeof session !== "string" || session.length === 0 || typeof id !== "string" || id.length === 0 ||
          (event !== "request" && event !== "resolved")) return null;
        return { type: "approval_event", session, id, event,
          // ツール名だけを通す（出来事の記録に長い文字列を書かない）。
          ...(typeof tool === "string" && tool.length > 0 && tool.length <= 200 ? { tool } : {}),
          ...(decision === "allow" || decision === "deny" ? { decision } : {}),
          ...(by === "app" || by === "cli" || by === "timeout" || by === "terminal" ? { by } : {}) };
      }
      if (record["type"] === "question_event") {
        return decodeQuestionEvent(record);
      }
      if (record["type"] === "subagent_lifecycle") {
        const session = record["session"], event = record["event"], agentId = record["agentId"];
        const workflowTranscriptPath = record["workflowTranscriptPath"];
        return typeof session === "string" && session.length > 0 && (event === "start" || event === "stop") &&
          typeof agentId === "string" && agentId.length > 0
          ? { type: "subagent_lifecycle", session, event, agentId,
            ...(typeof workflowTranscriptPath === "string" ? { workflowTranscriptPath } : {}) }
          : null;
      }
    }
  } catch {
    return null;
  }
  let message: ControlMessage;
  try {
    message = decodeControlMessage(line);
  } catch {
    return null;
  }
  if (message.type === "remote_pending" || message.type === "remote_pending_cleared") {
    return message;
  }
  return null;
}

/** question_event を寛容にデコードする（prompt は questions 1 件以上を要求、dismiss は id のみ）。 */
function decodeQuestionEvent(record: Record<string, unknown>): QuestionEventMessage | null {
  const session = record["session"];
  const event = record["event"];
  const id = record["id"];
  if (typeof session !== "string" || session.length === 0) return null;
  if (typeof id !== "string" || id.length === 0) return null;
  if (event !== "prompt" && event !== "dismiss") return null;
  if (event === "dismiss") return { type: "question_event", session, event, id };
  const questions = record["questions"];
  if (!Array.isArray(questions) || questions.length === 0) return null;
  return {
    type: "question_event",
    session,
    event,
    id,
    questions: questions as QuestionPromptQuestion[],
  };
}

export async function sendBotSessionChangedToEngine(message: BotSessionChangedMessage,
  socketPath: string = resolveEngineRelaySocketPath(), timeLimitMs = 250): Promise<void> {
  await sendLineToEngine(JSON.stringify(message), socketPath, timeLimitMs);
}

/** hook から engine relay へ question_event を送る（接続不能は timeLimit 内リトライ後に諦める）。 */
export async function sendQuestionEventToEngine(
  message: QuestionEventMessage,
  socketPath: string = resolveEngineRelaySocketPath(),
  timeLimitMs = 250,
): Promise<void> {
  await sendLineToEngine(JSON.stringify(message), socketPath, timeLimitMs);
}

/** hook から relay へサブエージェントの開始 / 終了を送る（session-agent-count）。 */
export async function sendSubagentLifecycleToEngine(
  message: SubagentLifecycleMessage,
  socketPath: string = resolveEngineRelaySocketPath(),
  timeLimitMs = 250,
): Promise<void> {
  await sendLineToEngine(JSON.stringify(message), socketPath, timeLimitMs);
}

/** hook から engine relay へ session_processing を送る（接続不能は timeLimit 内リトライ後に諦める）。 */
export async function sendSessionProcessingToEngine(
  message: SessionProcessingMessage,
  socketPath: string = resolveEngineRelaySocketPath(),
  timeLimitMs = 250,
): Promise<void> {
  await sendLineToEngine(JSON.stringify(message), socketPath, timeLimitMs);
}

export async function sendApprovalEventToEngine(
  message: ApprovalEventMessage,
  socketPath: string = resolveEngineRelaySocketPath(),
  timeLimitMs = 250,
): Promise<void> {
  await sendLineToEngine(JSON.stringify(message), socketPath, timeLimitMs);
}

export async function sendClaudeModelToHub(
  message: ClaudeModelMessage,
  socketPath: string = resolveEngineRelaySocketPath(),
): Promise<void> {
  await sendLineToEngine(JSON.stringify(message), socketPath, 60);
}

export async function sendRemotePendingToEngine(
  message: RemotePendingMessage,
  socketPath: string = resolveEngineRelaySocketPath(),
  timeLimitMs = 250,
): Promise<void> {
  await sendLineToEngine(
    encodeControlMessage({ ...message, v: message.v ?? PROTOCOL_V1 }),
    socketPath,
    timeLimitMs,
  );
}

/**
 * 1 行を engine relay socket へ書き込む共通部（timeLimit 内で connect リトライ）。
 * timeLimit は厳密な上限: 各試行の connect / end の完了待ちも残り時間で打ち切り、socket を破棄して戻る
 * （relay が詰まっても hook の出力・終了を遅らせない。最善努力の送信なので、打ち切りは送れなかったのと同じ扱い）。
 */
async function sendLineToEngine(line: string, socketPath: string, timeLimitMs: number): Promise<void> {
  const deadline = Date.now() + timeLimitMs;
  while (Date.now() <= deadline) {
    const sent = await new Promise<boolean>((resolve) => {
      const socket = net.connect(socketPath);
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, deadline - Date.now()));
      socket.once("connect", () => {
        socket.end(line + "\n", () => finish(true));
      });
      socket.once("error", () => finish(false));
      socket.once("close", () => finish(false));
    });
    if (sent) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
