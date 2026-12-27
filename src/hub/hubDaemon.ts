import { markReviewCardsCleanup } from "./reviewCardsCleanup.js";
import { ReviewCardsStore } from "../reviewCards/store.js";
import { decodeReviewCliRequest, ReviewCardsRelay } from "./reviewCardsRelay.js";
import { decodeReviewAutoHookRequest } from "../reviewCards/auto.js";
import { OpsApprovalChannel } from "../ops/approvalChannel.js";
import { OpsApprovalDevices } from "../ops/approveDevice.js";
import { decodeOpsApprovalRequest } from "../ops/approvalWire.js";
import { acquireClaudeModelChange, createApprovedOperations, isApprovedOperation } from "../ops/approvedOperations.js";
import { createOpsChatApprovalReopen, createOpsChatHandler, createOpsChatRecovery, createOpsChatStatus } from "../ops/chat.js";
import { createOpsTaskHandler, createOpsTaskRecovery } from "../ops/tasks.js";
import { OpsLedger } from "../ops/ledger.js";
import { openOpsSocket } from "../ops/socket.js";
import { opsDirectory } from "../ops/privateFiles.js";
import { screenShowsHeldMessageDialog } from "../shared/heldPeerMessage.js";
import { claudeAccountDialogVisible } from "../shared/claudeAccountDialog.js";
import { openTailiiBotCommandSocket } from "../tailiiBot/socket.js";
import { handleTailiiBot, handleTailiiBotCommand, type BotServiceOptions } from "../tailiiBot/service.js";
import { tailiiBots } from "../tailiiBot/store.js";
import { tailiiBotActions, type TailiiBotRequest } from "../tailiiBot/types.js";
// hubDaemon.ts
// tailii (TS host) — Session Hub の unix socket / lock / daemon lifecycle。
//
// reaper の heartbeat 判定は SessionHub.tick() に吸収する。heartbeat.ts が唯一の判定権威で、
// Hub は engine / hook と並ぶ書き手・周期実行者にすぎない。

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { defaultHeartbeatDir, readHeartbeat } from "../sessions/heartbeat.js";
import { startEngineRelaySocket, type EngineRelayServer } from "./engineRelaySocket.js";
import { startHerdrServerSpawnSocket, type HerdrServerSpawnListener } from "./herdrServerSpawn.js";
import {
  claudeBackgroundWork, conversationsInPanes, decideHubReplacement, defaultStaleHerdrServerDeps, ownedLocalServer,
  readHerdrGuiAuditSession, recordHerdrGuiServer, scheduledOrLimitWait, StaleHerdrServerWatcher,
} from "./staleHerdrServer.js";
import { claudeProcessAlive, defaultClaudeSessionsDir, readClaudeLiveRecordOf } from "../sessions/claudeLiveStatus.js";

import { decodeHubClientLine, encodeHubMessage } from "./hubProtocol.js";
import { AuthFlowManager } from "../services/authFlowManager.js";
import { executeAuthControlRequest } from "../engine/handlers/auth.js";
import { canonicalPath, ensureDirectory0700 } from "../shared/paths.js";
import { loginBootstrapLost, loginSessionKind } from "../shared/loginSession.js";
import { defaultChatDeliveryLogPath } from "./chatDeliveryLog.js";
import { ChatEventLog, defaultChatEventLogPath } from "./chatEventLog.js";
import { listPendingApprovals } from "../approval/approvalMailbox.js";
import {
  REAPER_CHECK_INTERVAL_SECONDS,
  REAPER_IDLE_TIMEOUT_SECONDS,
  type ReaperTickResult,
} from "./reaper.js";
import { SessionHub } from "./sessionHub.js";
import { claimHubStartup, type HubExclusiveLock, isSocketAlive } from "./hubStartup.js";
import { SessionMetadataStore, type SessionMeta } from "../sessions/sessionMetadataStore.js";
import { claudeTranscriptPathFor } from "../sessions/transcriptPath.js";
import { abortableSleep, sleep } from "../shared/sleep.js";
import { resolveHubSocketPath } from "../shared/socketPath.js";
import { ApiAgentRejectedError } from "../apiAgent/config.js";
import { createDefaultApiAgentManager } from "../apiAgent/defaults.js";
import { ApiAgentLedgerStore } from "../apiAgent/ledger.js";
import { recordHostNotice } from "../shared/hostNotices.js";
import { removeTemporaryMergeWorktree, verifiedTaskMergeResult, verifyMerge } from "./worktreeMerge.js";
import { CodexSessionStore, codexWorktreeCwdMemoFile, defaultCodexHome } from "../codex/codexSessionStore.js";
import { CodexAppServerManager } from "../codex/codexAppServer.js";
import { readTaskMergeStatus, readTaskResult } from "../tasks/result.js";
import { runSingleTask } from "../tasks/single.js";
import { taskAdmissionSampler } from "../tasks/admissionSources.js";
import {
  ChatInjectionRejectedError,
  processTmuxCommandRunner,
  JUMP_TO_LATEST_SEQUENCE,
  jumpToLatestAllowed,
  screenBusyButScrolledAway,
  screenInLoginFlow,
  screenShowsApprovalDialog,
  screenDialogInputBlocked,
  screenShowsConfirmDialogFooter,
  planApprovalDialogVisible,
  composerIsEmpty,
} from "../backend/tmux.js";
import { screenHasConfirmFooter, screenHasSelectionFooter } from "../backend/herdr.js";
import { readPackageVersion } from "../shared/version.js";
import { killAgentsKeyIsDefault } from "../shared/claudeKeybindings.js";
import { ChatTailController } from "../chat/chatTailController.js";
import { fileBackgroundStopRecords } from "../chat/backgroundStopRecords.js";
import { createClaudeAutoCompactResolver } from "../chat/claudeAutoCompactWindow.js";
import { readClaudeCompactHistory } from "../chat/claudeCompactHistory.js";
import { TranscriptTailer, watchSubmittedClaudePrompt } from "../chat/transcriptTailer.js";
import { LineWriter } from "../shared/lineWriter.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { PanePreviewPump } from "./panePreviewPump.js";
import { PreviewLoadMonitor } from "./previewLoad.js";
import { createProductionPushDispatcher } from "../push/pushDispatcher.js";
import { makeSessionTitleResolver } from "../push/pushContent.js";
import { PushDeviceStore } from "../push/pushDeviceStore.js";
import { ClaudeVersionRecorder } from "../shared/claudeVersionRecord.js";
import { AgyTierRecorder } from "../shared/agyTierRecord.js";
import { AgySessionSettingsStore } from "../agy/agySessionSettingsStore.js";
import { requestApiAgentApproval } from "../apiAgent/approvalBridge.js";
import { approvalNotification } from "../approval/hook.js";
import { parseUsageLimitWait } from "../shared/usageLimitWait.js";
import { makeSessionBackend } from "../backend/sessionBackend.js";
import { Writable } from "node:stream";
import {
  decodeControlMessage,
  PROTOCOL_MAX_SUPPORTED,
  type ControlMessage,
} from "../protocol.js";
import { injectQuestionAnswers, isQuestionDialogFrame, questionDialogVisible } from "./questionInjection.js";
import {
  EFFORT_COMMAND_PATTERN,
  MODEL_COMMAND_PATTERN,
  confirmEffortChangeDialog,
  confirmModelSwitchDialog,
} from "./effortDialog.js";
import { ImageService } from "../chat/imageService.js";
import { listLocalServerProcesses } from "./localServerProcesses.js";
import { delegateHubToGateway, managedHubSuccessorCli } from "./gatewaySpawn.js";
import { defaultHubLockPath, readHubLock, pidAlive, wakeHubAfterExit } from "./hubDaemonClient.js";
import { TaskQueue } from "../tasks/queue.js";
import { TerminalBackends } from "../terminal/terminalBackends.js";
import { TaskStore } from "../tasks/store.js";
import { TaskHubRelay } from "./taskRelay.js";
import {
  deliverTaskMerge, deliverTaskReviewCards, endMergedConversation, makeTaskConversationPort, openTaskReviewCardsConversation, taskConversationCwd,
} from "../tasks/conversation.js";
import type { TaskExecutionBotContext } from "../tailiiBot/runtime.js";
import { TaskLifecycle } from "../tasks/lifecycle.js";
import { probeTaskSession } from "../tasks/sessionProbe.js";
import { settleWorktreeAfterIdleClose } from "../engine/worktreeJanitor.js";
import { ApiDelegateJobs } from "./apiDelegateJobs.js";
import { apiDelegateHostKeys, apiExecutionKeysEnvironment } from "../services/apiDelegateHostKeys.js";

/** 取り残された herdr サーバーを確かめる間隔。 */
const STALE_HERDR_CHECK_MS = 60_000;
// 既存の import 元は互換のままにする。
export { defaultHubLockPath, readHubLock, pidAlive, ensureHubDaemon } from "./hubDaemonClient.js";
export type { HubLock, EnsureHubDaemonOptions } from "./hubDaemonClient.js";

export function defaultPendingQuestionsPath(): string {
  return path.join(os.homedir(), ".tailii", "hub", "pending-questions.json");
}

export function defaultChatReceiptsPath(): string {
  return path.join(os.homedir(), ".tailii", "hub", "chat-receipts.json");
}

/**
 * LineWriter の canonical flat wire を Hub 内部の ControlMessage へ戻す adapter。
 *
 * tool_activity / subagent_node は内部表現だけ nested で、wire は flat になる。
 * JSON.parse の型 assertion だけでは activity/node が欠けた偽 ControlMessage を作るため、
 * 必ず protocol decoder を通して境界を検証・復元する。
 */
export function controlMessageCallbackWriter(
  write: (message: ControlMessage) => void,
): LineWriter {
  return new LineWriter(new Writable({
    write(chunk, _encoding, callback) {
      try {
        write(decodeControlMessage(String(chunk).trimEnd()));
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  }));
}

/** 自分（ownerPid）の lock だけを消す。後継 daemon の lock は壊さない。残っても pid の生存判定があるので無害。 */
export function releaseOwnHubLock(lockPath: string, ownerPid: number = process.pid): void {
  if (readHubLock(lockPath)?.pid !== ownerPid) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // 消せなくても次の daemon が死んだ所有者の lock として奪取できる。
  }
}

/** 生存中の別 pid が所有していなければ lock を取得する。 */
export function acquireHubLock(
  lockPath: string,
  version: string | null,
  ownerPid: number = process.pid,
): boolean {
  ensureDirectory0700(path.dirname(lockPath));
  const payload = JSON.stringify({ pid: ownerPid, version });
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = readHubLock(lockPath);
    if (existing !== null && existing.pid !== ownerPid && pidAlive(existing.pid)) return false;
    if (existing !== null && existing.pid === ownerPid) {
      fs.writeFileSync(lockPath, payload);
      return true;
    }
    // 死んだ所有者・壊れた lock は退けてから O_EXCL で作成する。
    // 同時起動の 2 プロセスが両方 lock を書けてしまうと、socket bind に
    // 負けた側の後始末が勝者の lock を巻き添えにする(実観測済み)。
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 不在ならそのまま作成へ。
    }
    try {
      fs.writeFileSync(lockPath, payload, { flag: "wx" });
    } catch {
      continue; // 競合相手が先に作成 → 相手の生存判定からやり直す。
    }
    // unlink 競合で相手に上書きされていないことを確認して確定する。
    if (readHubLock(lockPath)?.pid === ownerPid) return true;
  }
  return false;
}

export interface HubSocketServer {
  socketPath: string;
  close(): Promise<void>;
}

/**
 * client 側の滞留（socket.writableLength）がこれを超えたら即座に切る上限。読まない client の判定は
 * 高水位の停滞（HUB_SOCKET_STALL_TIMEOUT_MS）で行い、これは数MBの RPC 応答（サブエージェント全文等）を
 * 直送した直後に速い client まで切らないためのメモリ上限として大きめに取る。
 */
export const HUB_SOCKET_WRITABLE_LENGTH_LIMIT = 32 * 1024 * 1024;
export const HUB_SOCKET_CONVERSATION_EVENT_BATCH_SIZE = 16;
export const HUB_SOCKET_CONVERSATION_EVENT_FLUSH_INTERVAL_MS = 8;
/** 履歴キューの書き出しを待つ socket 側滞留量（client が読むまで次の束を積まない）。 */
export const HUB_SOCKET_FLUSH_HIGH_WATER = 1024 * 1024;
/**
 * Hub 内の履歴キューの安全上限。キューは Hub 自身の再生速度で膨らむもので client の遅さでは
 * ないため、切断判定（writableLength 上限）には数えない。メモリを無制限に使わないための上限だけ置く。
 */
export const HUB_SOCKET_CONVERSATION_QUEUE_LIMIT = 32 * 1024 * 1024;
/** socket 側の滞留が高水位のまま一度も下がらなかったら、読まない client として切る時間。 */
export const HUB_SOCKET_STALL_TIMEOUT_MS = 30_000;

interface HubWritableSocket {
  readonly writableLength: number;
  readonly destroyed: boolean;
  write(line: string): unknown;
  destroy(): unknown;
}

/** Hub から client へ書く直前に滞留量を検査し、遅延 client を切断する。 */
export function writeHubSocketLine(
  socket: HubWritableSocket,
  line: string,
  writableLengthLimit: number,
  log: (message: string) => void,
): void {
  if (socket.destroyed) return;
  const writableLength = socket.writableLength;
  if (writableLength > writableLengthLimit) {
    log(`audit slow_client_disconnect writableLength=${writableLength} threshold=${writableLengthLimit}`);
    socket.destroy();
    return;
  }
  socket.write(line);
}

/**
 * 大量の履歴 conversation_event を同期的に socket へ積むと、後着した pane_preview が
 * history-done の後ろまで待たされる。履歴だけを小分けにし、ライブ状態・RPC応答は
 * 直送して追い越せるようにする。conversation_event 同士の順序は FIFO で維持する。
 *
 * 遅延 client の判定は socket 側の滞留（client が読んでいない量）だけで行う。Hub 内の履歴
 * キューは Hub 自身が巨大な会話を一気に再生したときに膨らむもので、これを数えると client が
 * 速くても切ってしまい、再接続→全履歴の再購読→また切断…の繰り返しになる（10-20 実障害:
 * 13 分で 41 回、新規セッションの最初の送信が「Session Hub disconnected during RPC」で失敗）。
 */
export function createPrioritizedHubSocketWriter(
  socket: HubWritableSocket,
  writableLengthLimit: number,
  log: (message: string) => void,
  options: {
    batchSize?: number;
    flushIntervalMs?: number;
    flushHighWater?: number;
    queueLimit?: number;
    stallTimeoutMs?: number;
    now?: () => number;
  } = {},
): (line: string) => void {
  const batchSize = options.batchSize ?? HUB_SOCKET_CONVERSATION_EVENT_BATCH_SIZE;
  const flushIntervalMs = options.flushIntervalMs ??
    HUB_SOCKET_CONVERSATION_EVENT_FLUSH_INTERVAL_MS;
  const flushHighWater = Math.min(
    options.flushHighWater ?? HUB_SOCKET_FLUSH_HIGH_WATER,
    writableLengthLimit,
  );
  const queueLimit = options.queueLimit ?? HUB_SOCKET_CONVERSATION_QUEUE_LIMIT;
  const stallTimeoutMs = options.stallTimeoutMs ?? HUB_SOCKET_STALL_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const conversationEvents: string[] = [];
  let queuedBytes = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** socket 側の滞留が高水位以上になり続けている起点（下がったら null）。 */
  let stalledSinceMs: number | null = null;

  const clearQueue = (): void => {
    conversationEvents.length = 0;
    queuedBytes = 0;
  };
  const disconnect = (reason: string, backlog: number, threshold: number): void => {
    log(`audit slow_client_disconnect writableLength=${backlog} threshold=${threshold} reason=${reason}`);
    clearQueue();
    socket.destroy();
  };
  /**
   * client 側の滞留が高水位以上か（以上なら停滞の起点を記録し、下回れば解く）。停滞が
   * stallTimeoutMs 続いたら読まない client として切る。履歴の書き出しと直送の両方で見る。
   */
  const backlogged = (): boolean => {
    if (socket.writableLength < flushHighWater) {
      stalledSinceMs = null;
      return false;
    }
    const current = now();
    stalledSinceMs ??= current;
    if (current - stalledSinceMs >= stallTimeoutMs) {
      disconnect("stalled", socket.writableLength, flushHighWater);
    }
    return true;
  };
  const scheduleFlush = (): void => {
    if (flushTimer !== null || conversationEvents.length === 0 || socket.destroyed) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (socket.destroyed) {
        clearQueue();
        return;
      }
      // client がまだ読んでいない分が高水位以上なら、次の束は積まずに待つ（滞留を client 側の
      // 遅さとして上限で測れるよう、Hub のキューから socket へは読まれた分だけ流す）。
      if (socket.writableLength > writableLengthLimit) {
        disconnect("socket", socket.writableLength, writableLengthLimit);
        return;
      }
      if (backlogged()) {
        if (!socket.destroyed) scheduleFlush();
        return;
      }
      for (let index = 0; index < batchSize; index += 1) {
        // 束の途中でも client 側の滞留が高水位に達したら残りは次の tick へ回す。
        if (index > 0 && socket.writableLength >= flushHighWater) break;
        const line = conversationEvents.shift();
        if (line === undefined) break;
        queuedBytes -= Buffer.byteLength(line, "utf8");
        writeHubSocketLine(socket, line, writableLengthLimit, log);
        if (socket.destroyed) {
          clearQueue();
          return;
        }
      }
      scheduleFlush();
    }, flushIntervalMs);
  };

  return (line: string): void => {
    // 外側 envelope の type だけを照合する。payload 内の同名 type では誤判定しない。
    if (line.startsWith('{"type":"conversation_event"')) {
      if (socket.destroyed) return;
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (socket.writableLength > writableLengthLimit) {
        disconnect("socket", socket.writableLength, writableLengthLimit);
        return;
      }
      if (queuedBytes + lineBytes > queueLimit) {
        disconnect("queue", queuedBytes, queueLimit);
        return;
      }
      conversationEvents.push(line);
      queuedBytes += lineBytes;
      scheduleFlush();
      return;
    }
    // pane_preview / processing state / RPC応答は履歴キューを待たせず即時配送する。
    if (socket.destroyed) return;
    backlogged();
    if (socket.destroyed) return;
    writeHubSocketLine(socket, line, writableLengthLimit, log);
  };
}

/** engine 接続の各行を SessionHub コアへ渡す NDJSON socket。 */
export async function startHubSocket(options: {
  hub: SessionHub;
  apiDelegateJobs?: ApiDelegateJobs;
  authFlowManager?: AuthFlowManager;
  taskRelay?: TaskHubRelay;
  reviewCards?: ReviewCardsRelay;
  opsApprovalChannel?: () => OpsApprovalChannel | undefined;
  botOptions?: () => BotServiceOptions & { refreshAssignments?(): Promise<void> | void };
  taskExecutionBotContext?: (token: string, session: string) => TaskExecutionBotContext | undefined;
  socketPath?: string;
  version: string | null;
  bootId?: string;
  log?: (message: string) => void;
  writableLengthLimit?: number;
  /** client ごとの履歴キューの安全上限（既定 HUB_SOCKET_CONVERSATION_QUEUE_LIMIT）。 */
  conversationQueueLimit?: number;
}): Promise<HubSocketServer | null> {
  const socketPath = options.socketPath ?? resolveHubSocketPath();
  const log = options.log ?? (() => {});
  const bootId = options.bootId ?? randomUUID();
  const writableLengthLimit = options.writableLengthLimit ?? HUB_SOCKET_WRITABLE_LENGTH_LIMIT;
  if (await isSocketAlive(socketPath)) return null;
  fs.rmSync(socketPath, { force: true });

  const clients = new Set<net.Socket>();
  const authSubscribers = new Map<net.Socket, (line: string) => void>();
  const unsubscribeAuth = options.authFlowManager?.subscribe((flow) => {
    const encoded = encodeHubMessage({
      type: "auth_control_event",
      payload: { type: "auth_flow_event", v: PROTOCOL_MAX_SUPPORTED, flow },
    });
    for (const send of authSubscribers.values()) send(encoded);
  });
  const server = net.createServer((socket) => {
    clients.add(socket);
    log(`audit client_connect clients=${clients.size}`);
    const write = createPrioritizedHubSocketWriter(socket, writableLengthLimit, log,
      options.conversationQueueLimit !== undefined ? { queueLimit: options.conversationQueueLimit } : {});
    options.hub.registerClient(socket, write);
    const splitter = new NdjsonLineSplitter();
    socket.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (lineBuffer) => {
        const line = lineBuffer.toString("utf8");
        try {
          const message = JSON.parse(line) as Record<string, unknown>;
          if (message.type === "auth_control") {
            const request = decodeHubClientLine(line);
            if (request?.type === "auth_control" && options.authFlowManager !== undefined) {
              const manager = options.authFlowManager;
              void executeAuthControlRequest(manager, request.payload, request.payload.v).then((payload) => {
                write(encodeHubMessage({ type: "auth_control_result", id: request.id, payload }));
              }).catch((err: unknown) => {
                write(encodeHubMessage({
                  type: "auth_control_result",
                  id: request.id,
                  payload: {
                    type: "error",
                    v: request.payload.v,
                    id: request.payload.id,
                    code: "auth_control_failed",
                    message: err instanceof Error ? err.message : "認証処理に失敗しました。",
                  },
                }));
              });
            }
            return;
          }
          if (message.type === "api_delegate_job" || message.type === "api_delegate_job_keys") {
            const request = decodeHubClientLine(line);
            if (request?.type === "api_delegate_job" && options.apiDelegateJobs !== undefined) {
              const payload = options.apiDelegateJobs.handle(request.payload);
              write(encodeHubMessage({ type: "api_delegate_job_result", id: request.id, payload }));
            }
            if (request?.type === "api_delegate_job_keys") {
              const { id, sources } = request;
              void (async () => {
                let keys: ReturnType<typeof apiDelegateHostKeys> | undefined;
                try {
                  keys = apiDelegateHostKeys(await apiExecutionKeysEnvironment(sources), sources);
                } catch { /* 確認できない場合は対応状態を広告しない。 */ }
                write(encodeHubMessage({ type: "api_delegate_job_keys_result", id, keys }));
              })();
            }
            return;
          }
          if (message.type === "ops_approval_control") {
            const { id, payload } = message;
            if (typeof id !== "string" || payload === null || typeof payload !== "object") return;
            const request = payload as Record<string, unknown>;
            const v = request.v;
            if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > PROTOCOL_MAX_SUPPORTED) return;
            const decoded = decodeOpsApprovalRequest(request, v);
            if (decoded === undefined) return;
            const channel = options.opsApprovalChannel?.();
            if (channel === undefined) {
              write(encodeHubMessage({ type: "ops_approval_control_result", id, payload: {
                type: "ops_approval_result", v, id: decoded.id, status: "unavailable",
              } }));
            } else {
              channel.handle(socket, decoded, (response) => write(encodeHubMessage(response.type === "ops_approval_update"
                ? { type: "ops_approval_control_update", payload: response }
                : { type: "ops_approval_control_result", id, payload: response })));
            }
            return;
          }
          if (message.type === "task_execution_bot_context" && typeof message.id === "string" &&
              typeof message.token === "string" && typeof message.session === "string") {
            const context = options.taskExecutionBotContext?.(message.token, message.session);
            write(encodeHubMessage({ type: "task_execution_bot_context_result", id: message.id, context }));
            return;
          }
          if (message.type === "tailii_bot_context" && typeof message.id === "string" && typeof message.projectPath === "string") {
            const result = options.botOptions?.().tasks?.botConversationContext(message.projectPath,
              typeof message.taskId === "string" ? message.taskId : undefined,
              typeof message.missionId === "string" ? message.missionId : undefined);
            write(encodeHubMessage({ type: "tailii_bot_context_result", id: message.id, ...result }));
            return;
          }
          if (message.type === "tailii_bot_control" && options.botOptions && typeof message.id === "string") {
            const id = message.id;
            const botOptions = options.botOptions();
            if (message.payload && typeof message.payload === "object") {
              const payload = message.payload as TailiiBotRequest;
              if (typeof payload.requestId !== "string" || !tailiiBotActions.includes(payload.action)) return;
              void handleTailiiBot(payload, botOptions).then(async (result) => {
                if (result.ok && (payload.action === "delete" || payload.action === "restore")) await botOptions.refreshAssignments?.();
                write(encodeHubMessage({ type: "tailii_bot_control_result", id, payload: result }));
              }).catch(() => write(encodeHubMessage({ type: "tailii_bot_control_result", id, payload: {
                type: "tailii_bot_result", v: payload.v, requestId: payload.requestId, ok: false, error: "unavailable",
              } })));
              return;
            }
          }
          if (message.type === "review_cards_request") {
            const request = decodeReviewCliRequest(message);
            if (request !== null && options.reviewCards !== undefined) {
              void options.reviewCards.handleCli(request).then((reply) => write(JSON.stringify(reply) + "\n"));
            } else if (typeof message.id === "string") {
              write(JSON.stringify({
                type: "review_cards_response", v: 1, id: message.id, ok: false,
                error: request === null
                  ? { code: "invalid_input", message: "確認カードの要求の形式が違います。" }
                  : { code: "unavailable", message: "確認カードを利用できません。" },
              }) + "\n");
            }
            return;
          }
          if (message.type === "review_auto_hook") {
            // フックからの問い合わせ（確認カードを自動で出す, review-cards 15.3）。答えられないときも空の答えを返して通す。
            const request = decodeReviewAutoHookRequest(message);
            if (request !== null && options.reviewCards !== undefined) {
              write(JSON.stringify(options.reviewCards.handleHook(request)) + "\n");
            } else if (typeof message.id === "string") {
              write(JSON.stringify({ type: "review_auto_hook_result", v: 1, id: message.id }) + "\n");
            }
            return;
          }
          // 送信の取り消し（engine の prompt-cancelled）も、確認カードの作成中の表示を下ろす終わりに数える。
          if (message.type === "session_processing" && typeof message.session === "string" &&
              (message.state === "active" || message.state === "done")) {
            options.reviewCards?.observeProcessing({
              session: message.session, state: message.state,
              ...(typeof message.event === "string" ? { event: message.event } : {}),
            });
          }
          if (message.type === "review_cards_app_request" || message.type === "review_cards_conversation_deleted") {
            const request = decodeHubClientLine(line);
            if (request?.type === "review_cards_app_request" && options.reviewCards !== undefined) {
              void options.reviewCards.handleApp(socket, request.payload).then((payload) =>
                write(encodeHubMessage({ type: "review_cards_app_response", id: request.id, payload })));
            }
            if (request?.type === "review_cards_conversation_deleted") {
              void (options.reviewCards?.removeConversation(request.conversationId) ?? Promise.resolve(false)).then((ok) =>
                write(encodeHubMessage({ type: "review_cards_conversation_deleted_result", id: request.id, ok })));
            }
            return;
          }
          if (options.taskRelay !== undefined && (message.type === "task_queue_request" || message.type === "task_queue_watch")) {
            const taskMessage = decodeHubClientLine(line);
            if (taskMessage?.type === "task_queue_request" || taskMessage?.type === "task_queue_watch") {
              void options.taskRelay.handle(socket, write, taskMessage).catch((error) =>
                log(`タスク管理の受信処理に失敗: ${String(error)}`));
            }
            return;
          }
          if (message.type === "hub_hello") {
            const processingSinceMsBySession = options.hub.processingSinceMsBySession;
            write(encodeHubMessage({
              type: "hub_hello_ack",
              version: options.version,
              bootId,
              processingSessions: options.hub.processingSessionNames,
              ...(Object.keys(processingSinceMsBySession).length > 0 ? { processingSinceMsBySession } : {}),
              pendingQuestions: options.hub.pendingQuestionSnapshot,
              resumeHint: true,
              codexThreadStart: true,
              apiAgentRouteGuard: true,
              ...(options.apiDelegateJobs !== undefined ? { apiDelegateJobs: true } : {}),
              ...(options.authFlowManager !== undefined ? { authFlow: true } : {}),
              ...(options.reviewCards !== undefined ? { reviewCards: true } : {}),
              ...(options.taskRelay !== undefined ? { taskQueue: true, taskCommand: true, supportsExclusiveTags: true } : {}),
              ...(options.taskRelay !== undefined && options.reviewCards !== undefined ? { supportsTaskReviewCards: true } : {}),
            }));
            options.taskRelay?.connectIndex(socket, write);
            options.reviewCards?.connect(socket, write);
            if (options.authFlowManager !== undefined) authSubscribers.set(socket, write);
          }
        } catch { /* Hub コア側でも不正行を破棄する。 */ }
        options.hub.handleClientMessage(socket, line);
      });
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clients.delete(socket);
      authSubscribers.delete(socket);
      options.taskRelay?.disconnect(socket);
      options.reviewCards?.disconnect(socket);
      options.opsApprovalChannel?.()?.disconnect(socket);
      options.hub.unregisterClient(socket);
      log(`audit client_disconnect clients=${clients.size}`);
    });
  });
  server.maxConnections = 16;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  log(`socket listen ${socketPath}`);

  return {
    socketPath,
    close: () => new Promise<void>((resolve) => {
      unsubscribeAuth?.();
      authSubscribers.clear();
      // socket の close イベント（非同期）を待たず、close 完了時点で clientCount を確定させる。
      // clients の削除は close イベントへ任せ、監査行の接続数を接続ごとに正しく減らす。
      // イベント側の unregister は冪等なので二重解除は無害。
      for (const client of clients) {
        options.taskRelay?.disconnect(client);
        options.reviewCards?.disconnect(client);
        options.opsApprovalChannel?.()?.disconnect(client);
        options.hub.unregisterClient(client);
        client.destroy();
      }
      server.close(() => {
        fs.rmSync(socketPath, { force: true });
        resolve();
      });
    }),
  };
}

/**
 * 終了の合図の後、実行中の注入の完了を待つ上限（ms）。ふだんの注入は 2 秒前後、遅いものでも 6 秒ほど
 * （hub.log の `chat-inject` / `chat-inject-slow`）。打ち始める前の待ち（claude の起動待ち・入力欄の描画待ち。
 * herdr では合わせて最大 30 秒）は見送らせる（`mayStartTyping`）ので、待つのは打ち始めた注入だけ。その上限
 * （貼り付けの確認は注入の開始から `INJECT_VERIFY_BUDGET_MS`、送信の確認は最大 4 回）を少し超えるところに取る。
 * 待っている間は新しい hub が起動を見送る（lock を持ったまま待つ）ので、これより長くは取らない。
 */
export const HUB_SHUTDOWN_DRAIN_MS = 20_000;

/**
 * hub を閉じる（graceful shutdown, 2026-10-26）。SIGTERM（デプロイ・自動更新・版違いの engine による入れ替え）・
 * stale dist・自然終了・起動競合の早期終了の全部がここを通る。
 *
 * 1. 新しい注入を止め、実行中の注入（打鍵 → Enter → 送信の確認 → 配送済みの保存）が終わるのを待つ。途中で切ると、
 *    送れた発話が配送不明のまま残り、アプリの明示再送で同じ発話が 2 回届く（Enter の後に切れた場合）。打っただけ
 *    なら入力欄に本文が残る（実機 2026-10-26）。打ち始める前の注入は見送らせて queued へ戻す
 * 2. 注入に続けて走らせている後処理（`/model`・`/effort` の確認ダイアログの承認）も、残りの時間で待つ
 * 3. hook の中継と engine の接続を閉じる。待っている間は開いたままにする: 終わった発話の ACK がそのまま届き、
 *    設問の通知も受け取れる。先に閉じると engine の再接続の間隔が伸び（250ms → 最大 5 秒）、hub の居ない時間が
 *    待ちの長さ以上に延びる（独立検証 2026-10-26: 2 秒の待ちで約 8 秒）
 * 4. hub の内部（タイマー・Codex App Server の接続）を閉じる
 * 5. `finalize`（signal の解除・自分の lock の削除）。最後に呼ぶ: 待っている間に次の hub が起動して受理記録を
 *    読むと、まだ注入中の発話を配送不明として扱う
 */
export async function shutdownHub(options: {
  hub: Pick<SessionHub, "drainForShutdown" | "close">;
  relayServer: Pick<EngineRelayServer, "close"> | null;
  socketServer: Pick<HubSocketServer, "close"> | null;
  log: (message: string) => void;
  /** 注入に続けて hub の外で走らせている後処理（確認ダイアログの承認）。待つ対象に含める。 */
  pendingWork?: () => Promise<unknown>[];
  beforeFinalize?: () => Promise<void>;
  /** 最後に呼ぶ（signal の解除・自分の lock の削除）。 */
  finalize?: () => void;
  drainTimeoutMs?: number;
}): Promise<void> {
  const startedAt = Date.now();
  const timeoutMs = options.drainTimeoutMs ?? HUB_SHUTDOWN_DRAIN_MS;
  const { inFlight, drained, waitedMs } = await options.hub.drainForShutdown(timeoutMs);
  const work = options.pendingWork?.() ?? [];
  let workSettled = true;
  if (work.length > 0) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
    workSettled = await Promise.race([
      Promise.allSettled(work).then(() => true),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), remaining); }),
    ]);
    if (timer !== null) clearTimeout(timer);
  }
  if (inFlight > 0 || work.length > 0) {
    options.log(
      `audit hub_shutdown_drain inflight=${inFlight} drained=${drained} waitedMs=${waitedMs}` +
        (work.length > 0 ? ` followups=${work.length} followupsSettled=${workSettled}` : ""),
    );
  }
  // 閉じるのに失敗しても先へ進む（投げ直すと、lock を外す前に抜ける）。
  for (const [name, server] of [["relay", options.relayServer], ["socket", options.socketServer]] as const) {
    try {
      await server?.close();
    } catch (error) {
      options.log(`終了処理: ${name} を閉じられなかった（続行）: ${String(error)}`);
    }
  }
  try {
    options.hub.close();
  } finally {
    try { await options.beforeFinalize?.(); }
    finally { options.finalize?.(); }
  }
}

export function shouldHubExitNaturally(
  hub: Pick<SessionHub, "clientCount" | "hasPendingQuestions" | "hasInjectionsInFlight" | "hasCodexTurnsInFlight" | "hasApiAgentTurnsInFlight"> &
    Partial<Pick<SessionHub, "hasWorktreeMergesInFlight" | "openAgySessionCount" | "hasAgyTurnsInFlight">>,
  liveCount: number, startupGracePassed: boolean, tasks?: Pick<TaskQueue, "hasWork" | "busy">,
  /** 注入の後処理・自動終了した会話の worktree の片付けなど、待たずに走らせた仕事が残っているか。 */
  followupPending = false,
): boolean {
  return startupGracePassed && liveCount === 0 && hub.clientCount === 0 && !hub.hasPendingQuestions &&
    !hub.hasInjectionsInFlight && !hub.hasCodexTurnsInFlight && !hub.hasApiAgentTurnsInFlight && !hub.hasWorktreeMergesInFlight &&
    (hub.openAgySessionCount ?? 0) === 0 && !hub.hasAgyTurnsInFlight &&
    !tasks?.hasWork && !tasks?.busy && !followupPending;
}

/**
 * API 作業の承認の push の依頼を hub の dispatcher へ渡す（hook の承認と同じ本文）。
 * **API 作業の承認は通知の上で許可させない（bodyComplete を付けない = 拒否だけ）**: 作業の Bash は `cd` が後続の
 * コマンドへ持続するのに、承認の要求には実行時点の作業ディレクトリが無く、開始時の場所を「実行する場所」として
 * 見せてしまうため（push v1.1 §6）。実際の実行場所を要求ごとに確実に取れるようになるまで、許可は Claude の hook の
 * 経路だけに限る。依頼に許可の要約が紛れ込んでも使わない。
 */
export function apiAgentApprovalPushNotifier(
  hub: Pick<SessionHub, "requestPush">,
): (pushRequest: { approvalId: string; tool: string; session: string; summary: string }) => void {
  return (pushRequest) => {
    const notification = approvalNotification({
      approvalId: pushRequest.approvalId, tool: pushRequest.tool, session: pushRequest.session, summary: pushRequest.summary,
    });
    hub.requestPush({
      kind: "approval", session: pushRequest.session, id: pushRequest.approvalId, tool: pushRequest.tool,
      body: notification.body,
    });
  };
}

const HUB_SELF_REPLACED_PATH = () => path.join(os.homedir(), ".tailii", "run", "hub-self-replaced.json");

/** 取り残された hub が自分を終えてよいか。だめなら理由（stale-herdr-server）。 */
async function hubReplacementRefusal(launchedByLiveGateway: boolean): Promise<string | null> {
  let lastReplacedAtMs: number | null = null;
  try {
    const last = JSON.parse(fs.readFileSync(HUB_SELF_REPLACED_PATH(), "utf8")) as { at?: unknown };
    if (typeof last.at === "number") lastReplacedAtMs = last.at;
  } catch { /* 記録が無い・読めない */ }
  const gateway = path.join(os.homedir(), ".tailii", "run", "gw-spawn.sock");
  return decideHubReplacement({
    launchedByLiveGateway, lastReplacedAtMs, nowMs: Date.now(),
    gatewayAlive: () => Promise.race([isSocketAlive(gateway), sleep(2_000).then(() => false)]),
  });
}

function recordHubSelfReplacement(): void {
  try {
    fs.writeFileSync(HUB_SELF_REPLACED_PATH(), JSON.stringify({ at: Date.now(), pid: process.pid }), { mode: 0o600 });
  } catch { /* 記録できなくても入れ替えは続ける（次の判定がもう一度入れ替えるだけ） */ }
}

/** `tailii hub` エントリ。 */
export async function runHubCommand(args: string[]): Promise<number> {
  const viaGateway = process.env["TAILII_HUB_VIA_GATEWAY"] === "1";
  // この起動だけの印。端末サーバ・worker・その先の hook には引き継がない。
  delete process.env["TAILII_HUB_VIA_GATEWAY"];
  if (!viaGateway && args.length === 0 && await delegateHubToGateway({ log })) {
    log("ゲートウェイの系統で hub を起動するため、このプロセスは終了");
    return 0;
  }
  let timeoutSeconds = REAPER_IDLE_TIMEOUT_SECONDS;
  let intervalSeconds = REAPER_CHECK_INTERVAL_SECONDS;
  let once = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--timeout-seconds") timeoutSeconds = Number(args[++i]);
    else if (arg === "--interval-seconds") intervalSeconds = Number(args[++i]);
    else if (arg === "--once") once = true;
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return 64;
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return 64;

  const lockPath = defaultHubLockPath();
  const socketPath = resolveHubSocketPath();
  const startupVersion = readPackageVersion();
  const bootId = randomUUID();
  // 単一起動: OS が解放する排他（hubStartup.ts）を取れたプロセスだけが hub として動く。取れなかった側は何も消さずに退く。
  // 排他を持ったまま graceful shutdown の待ちに入るので、次の hub は前の hub が終わるまで起動を見送る（従来どおり）。
  let claim: Awaited<ReturnType<typeof claimHubStartup>>;
  try {
    claim = await claimHubStartup({ lockPath, socketPath, version: startupVersion });
  } catch (error) {
    // 排他の保存先の障害（DB の破損・権限・I/O）。既存の hub が居ると誤診して正常終了せず、理由を残して失敗終了する
    // （DB ファイルは自動で消さない。稼働中の hub と別 inode になって排他の根拠が分かれるため）。
    log(`hub の排他ロックを取れないため終了(失敗): ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  let exclusive: HubExclusiveLock | null = null;
  if (claim.kind === "failed") {
    log(claim.reason === "owner-unverifiable"
      ? `hub.lock の pid=${claim.pid} が生きているが hub かどうか確認できないため起動を見送る(失敗)`
      : `hub.lock の hub(pid=${claim.pid})が応答せず終了の要求にも応じないため起動を諦める(失敗)`);
    return 1;
  }
  if (claim.kind === "busy") {
    log(claim.reason === "exclusive-held" ? "既存 daemon が排他を保持しているため終了" : `既存 Hub socket 生存(${socketPath})のため終了`);
    return 0;
  }
  if (claim.kind === "claimed") {
    exclusive = claim.exclusive;
  } else {
    // node:sqlite の無い Node（20・22.12 以前 = 対応外）: 従来の pid の lock と socket の生存確認で判定する最善努力。
    // 同時起動の競合が残る（単一起動の保証は Node 22.13 以降だけ）。退避した事実を起動ログに残す。
    log(`node:sqlite が使えない Node(${process.versions.node})のため従来の判定に退避(hub の単一起動は保証されません。Node 22.13 以上を推奨)`);
    const existing = readHubLock(lockPath);
    if (existing !== null && existing.pid !== process.pid && pidAlive(existing.pid)) {
      log(`既存 daemon 生存(pid=${existing.pid})のため終了`);
      return 0;
    }
    if (await isSocketAlive(socketPath)) {
      log(`既存 Hub socket 生存(${socketPath})のため終了`);
      return 0;
    }
    if (!acquireHubLock(lockPath, startupVersion)) {
      log("lock 取得競合のため終了");
      return 0;
    }
  }
  const abort = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!abort.signal.aborted) log(`audit hub_exit reason=signal signal=${signal}`);
    abort.abort();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const runner = processTmuxCommandRunner();
  const metadataStore = new SessionMetadataStore();
  // 端末バックエンド（tmux / herdr）。常時 Composite（メタの backend 欄で per-session ルーティング）
  // なので、アプリの backend_set による切替後も hub 再起動なしで両方のセッションへ届く。
  const sessionBackend = makeSessionBackend({ store: metadataStore });
  // Session Hub 導入後は Hub 所有の ChatTailController が会話を配信する。
  // ここで ImageService を渡さないと engine 側のサービスは tail を通らず、
  // user 添付の image_available が消失する。index は engine と共通の既定パスへ書く。
  const imageService = new ImageService();
  let apiDelegateJobs: ApiDelegateJobs | undefined;
  try { if (exclusive !== null) apiDelegateJobs = new ApiDelegateJobs({ imageService, log }); }
  catch { log("API ジョブ用の記録を開けなかったため、処理を無効にします"); }
  // iPhone から止めた背景コマンドの記録。tail（会話を閉じると捨てる）と hub の再起動より長く残す。
  const backgroundStopRecords = fileBackgroundStopRecords();
  // 注入に続けて待たずに走らせる後処理（`/model`・`/effort` の確認ダイアログの承認）。終了の前に待つ
  // （graceful shutdown。途中で終わると確認ダイアログが未承認のまま残り、次の発話が送れない）。
  const followupWork = new Set<Promise<unknown>>();
  const trackFollowup = (work: Promise<unknown>): void => {
    followupWork.add(work);
    void work.finally(() => followupWork.delete(work));
  };
  const pushDevices = new PushDeviceStore();
  const previewLoad = new PreviewLoadMonitor({ log });
  const chatEvents = new ChatEventLog(defaultChatEventLogPath(), { bootId, log });
  const apiLedger = new ApiAgentLedgerStore();
  let taskQueue: TaskQueue | undefined;
  let resolveTaskQueueReady!: () => void;
  const taskQueueReady = new Promise<void>((resolve) => { resolveTaskQueueReady = resolve; });
  const botOptions = (): BotServiceOptions & { refreshAssignments(): void } => ({
    store: tailiiBots, metadata: metadataStore, tasks: taskQueue,
    processingSince: (id) => {
      const live = metadataStore.all().find((item) => (item.providerSessionId ?? item.claudeSessionId) === id);
      return live ? hub.processingSince(live.name) : undefined;
    },
    refreshAssignments: () => taskQueue?.refreshBotAssignments(),
  });
  const metadata = async (name: string) => {
    const meta = await metadataStore.getAsync(name);
    const id = meta?.providerSessionId ?? meta?.claudeSessionId;
    if (meta === null || id === undefined || meta.agent === "agy") return undefined;
    const method: "claude_api" | "claude" | "codex" = meta.executionRoute === "api" ? "claude_api" : meta.agent ?? "claude";
    return { name, id, cwd: meta.cwd, method };
  };
  const live = (name: string) => hub.taskConversationState(name);
  const taskLifecycle = new TaskLifecycle({
    metadata, live, probe: probeTaskSession, readCodexUsageLimitResetAt: () => hub.codexUsageLimitResetAt(),
    log, record: (event) => chatEvents.append(event),
  });
  let latestTickMs = 0;
  let lastSlowInjectionAt = -Infinity;
  const dispatcher = createProductionPushDispatcher({
    titleFor: makeSessionTitleResolver(metadataStore), log, store: pushDevices,
    allowEvent: (event) => taskQueue?.allowsPush(event) ?? true,
  });
  const codexArchiveStore = new CodexSessionStore(defaultCodexHome(), undefined, {
    worktreeCwdMemoFile: codexWorktreeCwdMemoFile(defaultCodexHome()),
  });
  // 確認カードの中継は hub より後に作る。hub の起動中の復元で退役・処理の終わりが先に来ても落ちないよう、作るまでは空。
  let reviewCardsForHub: ReviewCardsRelay | undefined;
  const hub: SessionHub = new SessionHub({
    codexArchiveStore,
    chatEvents,
    readClaudeCompactHistory,
    onMergeLockChanged: () => {
      taskRelay.changed();
      taskQueue?.reconsider();
    },
    onMergeState: async (session, id, state) => { await taskQueue?.setMergeState(session, id, state); },
    isAutoMerge: (session, id) => taskQueue?.isAutoMergeDelivery(session, id) === true,
    onAutoMergeCheckpoint: async (session, id, check) => {
      await taskQueue?.saveAutoMergeCheckpoint(session, id, check);
    },
    onMergeCleaned: async (session, id, mergedAtMs, endedAtMs) => {
      await taskQueue?.recordMergeCleanup(session, id, mergedAtMs, endedAtMs);
    },
    onMergeFinished: async (session, id, result) => { await taskQueue?.finishMerge(session, id, result); },
    endMergedConversation: (name, id, cwd) => endMergedConversation(name, id, cwd, metadata),
    reviewFeedbackTask: (session, conversationId) => {
      const task = taskQueue?.sessionTask(session, conversationId);
      return task?.sessionId === conversationId && task.status === "attention" &&
        task.attention?.code === "self_review" && task.reviewKind === undefined && task.endedAtMs !== undefined
        ? { taskId: task.id, generation: JSON.stringify([task.id, task.attempt, task.endedAtMs]) } : undefined;
    },
    taskCodexConversationPolicy: async (conversationId) => {
      await taskQueueReady;
      return taskQueue?.codexConversationPolicy(conversationId);
    },
    taskCodexUsageResumeSince: (session, threadId, clientMessageId) => {
      const launch = taskQueue?.sessionTask(session, threadId)?.launch;
      return launch?.sendId === clientMessageId ? launch.codexUsageFailedAtMs : undefined;
    },
    recordTaskCodexSandbox: (conversationId, sandbox) => taskQueue?.recordCodexConversationSandbox(conversationId, sandbox),
    onConversationCwd: (session, conversationId, cwd) => taskLifecycle.syncConversationWorktree(session, conversationId, cwd),
    // 放置で自動終了した会話の worktree を片付ける（Tailii が作った・変更なし = 取り込み済みのものだけ）。
    // 会話一覧には会話が残るので、孤児の掃除はこれを拾えない。
    onSessionsIdleClosed: (closed) => {
      for (const entry of closed) {
        trackFollowup(settleWorktreeAfterIdleClose(
          { sessionManager: sessionBackend, metadataStore, claudeSessionStore: null, codexSessionStore: codexArchiveStore,
            codexAppServer: new CodexAppServerManager({ log }) },
          entry.cwd,
          { keep: (worktreePath) => hub.mergeUsesWorktree(worktreePath) || taskQueue?.holdsWorktree(worktreePath) === true, log },
        ).then(async (removed) => {
          if (removed !== null) await taskQueue?.recordIdleMergeCleanup(removed);
        }));
      }
    },
    onTailiiBotTool: (call) => handleTailiiBotCommand(call.token, call.operation, call.payload, botOptions(), call.threadId),
    onChatObservation: (event) => {
      taskLifecycle.receive(event);
      if (event.event.type === "usage_limit") taskQueue?.reconsider();
    },
    runner,
    imageService,
    heartbeatDir: defaultHeartbeatDir(),
    metadataStore,
    opsChatDirectory: path.join(opsDirectory(), "chat-turns"),
    opsTerminalInterrupt: (session, stillActive) => sessionBackend.sendKeys(session, ["Escape"], false, stillActive),
    timeoutSeconds,
    onSessionRetired: (session) => {
      sessionBackend.forgetOwnUnsubmittedInput(session);
      // 確認カードの念押しのターンの記録を消す（同じ会話名で開き直しても「作成中」を残さない, review-cards 15.3）。
      reviewCardsForHub?.sessionRetired(session);
    },
    // hub が確定した処理の終わり（会話ログからの中断の確定など）でも、確認カードの「作成中」を下ろす。
    onProcessingDone: (session, event) => reviewCardsForHub?.hubProcessingDone(session, event),
    // サーバーを持つ pane だけ保護する。同じ cwd の無関係な会話や CLI 自身の待受では延命しない。
    listLocalServers: () => listLocalServerProcesses([process.pid]),
    pendingQuestionsPath: defaultPendingQuestionsPath(),
    chatReceiptsPath: defaultChatReceiptsPath(),
    chatDeliveryLogPath: defaultChatDeliveryLogPath(),
    log,
    tailFactory: (write, onCodexTurnLifecycle, onClaudeTurnLifecycle) => new ChatTailController({
      backgroundStopRecords,
      writer: controlMessageCallbackWriter(write),
      tailer: new TranscriptTailer({
        tailIndefinitely: true,
        emitReplayDoneMarker: true,
        resolveAutoCompactWindow: createClaudeAutoCompactResolver(),
        resolveModelObservation: (sessionId) => hub.claudeModelObservation(sessionId),
      }),
      projectsRoot: path.join(os.homedir(), ".claude", "projects"),
      imageService,
      protocolVersion: () => PROTOCOL_MAX_SUPPORTED,
      onCodexTurnLifecycle,
      onClaudeTurnLifecycle,
    }),
    previewPumpFactory: (write, onPermissionMode, pollIntervalMs, onUsageLimitWait, isIdle, isForeground) => new PanePreviewPump({
      writer: controlMessageCallbackWriter(write),
      capture: (session) => sessionBackend.capturePane(session, { lines: 60, joinWrappedLines: true }),
      // プロンプト提案と残留通知のための共有キャプチャ。送信注入と同じ backend で残留の出所を判定する。
      captureInputPreview: (session) => sessionBackend.captureInputPreview(session),
      // 待機中に入力欄へ残った文字をアプリへ知らせる（input-residue）。
      ...(isIdle !== undefined ? { isIdle } : {}),
      onPermissionMode,
      ...(onUsageLimitWait !== undefined ? { onUsageLimitWait } : {}),
      pollIntervalMs: () => {
        const baseMs = pollIntervalMs?.() ?? 250;
        return isForeground?.() === false ? previewLoad.intervalMs(baseMs) : baseMs;
      },
      priority: () => isForeground?.() === false ? "background" : "foreground",
      log,
      hasPermissionRequest: (session) => listPendingApprovals(session).some(
        (approval) => (approval.permissionRequestUntilMs ?? 0) > Date.now(),
      ),
      // 静止した入力待ちダイアログ（選択 / 確認系 / /login / hook で通らなかった承認）は初回フレームから送る
      // （開き直しで転写カードを出す）。使用量制限の待機フッター（usage-limit-wait）も静止画面なので
      // 初回フレームから送る。端末側で上へスクロールされた処理中の Claude も静止画面なので同じ
      // （scroll-pill）。
      emitInitialIf: (text) =>
        screenDialogInputBlocked(text) || isQuestionDialogFrame(text) || screenHasSelectionFooter(text) || screenHasConfirmFooter(text) || screenInLoginFlow(text)
        || screenShowsApprovalDialog(text) || screenShowsConfirmDialogFooter(text) || planApprovalDialogVisible(text)
        || parseUsageLimitWait(text) !== null || screenBusyButScrolledAway(text)
        // ほかの会話からのメッセージの保留の確認画面（フッター無し, held-peer-message）。
        || screenShowsHeldMessageDialog(text) || claudeAccountDialogVisible(text),
      // 上へスクロールされた処理中の Claude は画面が動かない。静止を処理の終わりと読まない。
      holdActiveIf: (text) => screenDialogInputBlocked(text) || screenBusyButScrolledAway(text) || claudeAccountDialogVisible(text),
      // iPhone が会話を開いたとき端末側で上へスクロールされていたら、1 回だけ最新位置へ戻す
      // （jump-to-latest。hub が前面購読の開始で armJumpToLatest を呼ぶ）。戻らない環境（キー割り当ての
      // 変更等）では上の保持が残る。
      jumpToLatest: (session) => sessionBackend.sendKeys(session, [JUMP_TO_LATEST_SEQUENCE], true),
      // 「一番下へ戻る」の割り当てを利用者が変えていたら送らない（変えた後の ctrl+End が何をするか分からない）。
      jumpToLatestIf: (text) => !claudeAccountDialogVisible(text) && jumpToLatestAllowed(text),
    }),
    questionInjector: (answers, session, options) => injectQuestionAnswers(answers, session, sessionBackend, options),
    // 回答キーは設問ダイアログが TUI に出ているときだけ打つ（question-stale）。
    questionDialogVisible: (session) => questionDialogVisible(session, sessionBackend),
    // プッシュ通知（push v1）: 完了・設問・エラー・使用量制限・hook からの承認の送信判断と在席判定。
    // 登録端末が無ければ内部で見送る（観測ログだけ残る）。
    pushDispatcher: dispatcher,
    // 端末記録の書き手は hub だけ（engine の登録・解除はここへ中継される）。dispatcher と同じ一覧を共有する。
    pushDevices,
    // host が起動した Claude の版（transcript で観測）。launch が StopFailure hook の出し分けに読む。
    claudeVersionRecorder: new ClaudeVersionRecorder(),
    agyTierRecorder: new AgyTierRecorder(),
    // agy はモードとモデルを会話に保存しない。読み込み直したときに戻すため、会話ごとに覚える。
    agySessionSettingsStore: new AgySessionSettingsStore(),
    // CLI のキューに溜まっている発話を今すぐ届ける（chat-send-now）。
    sendNowInjector: (session, onSent) => sessionBackend.sendQueuedNow(session, onSent),
    terminalComposerEmpty: async (session) => composerIsEmpty(await sessionBackend.captureVisibleAnsi(session)),
    restoreTerminalSize: (session) => new TerminalBackends({ store: metadataStore }).restoreConversationSize(session),
    // 背景エージェントの全停止（subagent-control）: Claude Code の `chat:killAgents`（既定 ctrl+x ctrl+k）は
    // 2 回押しで確定する（1 回目は確認の案内）。割り当てが変えられていたら送らない。
    killAllAgents: async (session) => {
      if (!killAgentsKeyIsDefault()) return false;
      await sessionBackend.sendKeys(session, ["C-x", "C-k"]);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await sessionBackend.sendKeys(session, ["C-x", "C-k"]);
      return true;
    },
    // 本文+送信確定は backend 側の 1 操作に委ねる（herdr は本文+CR 単一コール必須。
    // 分割すると Ink のペースト取り込み窓に CR が飲まれ送信されない）。
    // API 作業（api-agent）: 端末なしの会話。ターンは hub の ApiAgentManager が作業プロセスで動かす。
    apiAgentFactory: (callbacks) => createDefaultApiAgentManager({
      ...callbacks, log, ledgerStore: apiLedger,
      // 承認は端末の hook と同じ保留に合流する（一覧の「承認待ち」・push・つながり直したら再提示）。push は hook の
      // push_request と同じく hub の dispatcher が在席判定・決着済みの照合をして送る（push v1）。
      approval: (request) => requestApiAgentApproval(request, {
        publishPending: (message) => hub.handleRelayMessage(message),
        notifier: apiAgentApprovalPushNotifier(hub),
      }),
    }),
    chatInjector: async (text, session, context) => {
      const meta = metadataStore.get(session);
      // 端末なしの会話（API 作業）は pane へ打たず、ターンとして渡す。始められなかったら 1 文字も
      // 送っていないので「非配達が確定」として返す（キー無し・予算到達・別の場所で使用中）。
      if (meta?.executionRoute === "api") {
        try {
          const task = taskQueue?.sessionTask(session);
          const taskId = context.clientMessageId !== undefined && task?.launch?.sendId === context.clientMessageId ? task.id : undefined;
          const outcome = await hub.apiAgentSubmit(session, text, taskId, context.reviewFeedback, context.opsNormalTurn, context.opsExpectedPermissionMode, context.opsBeforeSubmit);
          if (outcome === "queued") context.reviewFeedback?.onDeferred();
          log(`audit api-agent-submit session=${session} outcome=${outcome}`);
        } catch (error) {
          if (error instanceof ApiAgentRejectedError) {
            log(`audit api-agent-submit-rejected session=${session} code=${error.code}`);
            throw new ChatInjectionRejectedError(error.message);
          }
          throw error;
        }
        return;
      }
      // 注入の所要時間を残す（実機 2026-09-07: 処理中の会話への送信が 14.5s かかり、アプリ側では
      // その間 pending 表示のまま → 利用者が開き直す事案）。所要時間は毎回 1 行で記録し、iOS の
      // ACK 予算 18s に迫る 4 秒以上は `chat-inject-slow` として目立たせる（事後解析用）。
      const releaseModelChange = MODEL_COMMAND_PATTERN.test(text) ? await acquireClaudeModelChange() : undefined;
      const startedAt = Date.now();
      try {
        let submitConfirmed = true;
        const conversationId = meta?.providerSessionId ?? meta?.claudeSessionId;
        const transcriptPath = (() => {
          if (meta === null || (meta.agent ?? "claude") !== "claude" || conversationId === undefined ||
            !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(conversationId) ||
            context.clientMessageId === undefined || context.opsNormalTurn === true || context.cancelChoice ||
            context.reviewFeedback !== undefined || !/^[^/!]/u.test(text.trimStart())) return null;
          try { return claudeTranscriptPathFor(meta); }
          catch { return null; } // 照合先を開けなければ画面の判定で送信する。
        })();
        let confirmFromTranscript: (() => boolean) | undefined;
        const sameTerminalConversation = (): boolean => {
          if (context.isSessionCurrent?.() !== true || meta === null) return false;
          const current = metadataStore.get(session);
          return current !== null && (current.agent ?? "claude") === "claude" && current.executionRoute === undefined &&
            (current.providerSessionId ?? current.claudeSessionId) === conversationId && current.cwd === meta.cwd &&
            current.createdAt === meta.createdAt && current.claudeLaunchId === meta.claudeLaunchId &&
            current.backend === meta.backend && current.tmuxPaneId === meta.tmuxPaneId &&
            current.herdrSession === meta.herdrSession && current.herdrPaneId === meta.herdrPaneId &&
            current.herdrTerminalId === meta.herdrTerminalId;
        };
        await sessionBackend.sendTextSubmit(session, text, {
          opsNormalTurn: context.opsNormalTurn, opsExpectedPermissionMode: context.opsExpectedPermissionMode, opsBeforeSubmit: context.opsBeforeSubmit,
          recordedPromptText: context.recordedPromptText,
          // 利用者が未回答の設問に答えずに送った（chat-cancel-choice）。設問を Esc で閉じてから送る。
          cancelChoiceDialog: context.cancelChoice,
          onChoiceDialogCancelled: () => {
            log(`audit chat-choice-dialog-cancelled session=${session}`);
            context.onChoiceCancelled();
          },
          // 入力欄に残っていた文字を送らずに消した（residue-clear）。hub が会話内に出す。
          onResidueDiscarded: context.onResidueDiscarded,
          // 残っていたのが今回の本文そのもの（同じ発話の前の試行が途切れた分）で、知らせずに消して打ち直した。
          // 会話内には出さないので、ここで 1 行残す（事後解析用）。
          onSameTextResidueCleared: (residue) =>
            log(`audit chat-residue-same-text session=${session} chars=${[...residue].length}`),
          // 送信確定を確認できないまま配送済みレシートを返す唯一の経路。無言だと
          // 「送ったのに届かない」の再発に誰も気づけないので 1 行残す（事後解析用）。
          onUnconfirmedSubmit: () => {
            submitConfirmed = false;
            log(`audit chat-submit-unconfirmed session=${session}`);
          },
          // Enter を撃ち直した・確定できなかったときの各 Enter の後の画面の判定（`chat-inject-slow` の内訳の事後解析用）。
          onSubmitVerdicts: (verdicts) =>
            log(`audit chat-submit-verdicts session=${session} verdicts=${verdicts.join(",") || "-"}`),
          // 終了の準備に入ったら、打ち始める前の発話は見送る（graceful shutdown）。
          mayStartTyping: context.mayStartTyping,
          isSessionCurrent: context.isSessionCurrent,
          beforeTyping: context.beforeTyping,
          ...(transcriptPath !== null && conversationId !== undefined ? {
            beforeFirstSubmit: () => {
              confirmFromTranscript = sameTerminalConversation()
                ? watchSubmittedClaudePrompt(transcriptPath, conversationId, text) : undefined;
            },
            confirmSubmitted: () => confirmFromTranscript?.() === true && sameTerminalConversation(),
          } : {}),
        });
        if (!submitConfirmed && context.opsNormalTurn === true) throw new Error("ops_delivery_unconfirmed");
        if (submitConfirmed) context.reviewFeedback?.onInputAccepted();
      } catch (error) {
        releaseModelChange?.();
        throw error;
      } finally {
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= 4_000) lastSlowInjectionAt = Date.now();
        log(`audit ${elapsedMs >= 4_000 ? "chat-inject-slow" : "chat-inject"} session=${session} elapsedMs=${elapsedMs}`);
      }
      // `/effort <level>` は会話途中だと確認ダイアログが挟まる（effort-dialog）。ユーザーの
      // 明示操作なので出現したら Enter で承認し、切替を完了させる。
      // ack（chat_send_result）を遅らせないよう待たずに流す（ダイアログ未出現時は 4s で諦める）。
      if (EFFORT_COMMAND_PATTERN.test(text)) {
        trackFollowup(confirmEffortChangeDialog(sessionBackend, session, { log }).catch((error: unknown) => {
          log(`effort dialog 承認失敗 session=${session} error=${String(error)}`);
        }));
      }
      // `/model <slug>` も同型の確認ダイアログ（`Switch model?`）が挟まる。herdr backend では
      // iOS の pane_preview 自動 Yes（入力 PTY）が claude へ届かないため host が承認する
      // （model-switch-dialog, 2026-09-06 実障害: 開き直した会話でモデル変更が未反映）。
      if (releaseModelChange !== undefined) {
        trackFollowup(confirmModelSwitchDialog(sessionBackend, session, { log }).catch((error: unknown) => {
          log(`model dialog 承認失敗 session=${session} error=${String(error)}`);
        }).finally(releaseModelChange));
      }
    },
  });
  hub.restoreFromHeartbeats();
  hub.restorePendingQuestions();
  // 開いていた API 作業の会話を待機状態で戻す（前回の hub が残した実行中のターンは利用額未確認へ）。
  hub.restoreApiAgents();
  // 受理記録は socket を開く前に戻す（つないできた engine の明示再送を、配送済みとして見分けるため）。queue の
  // 注入は socket を勝ち取ってから始める（起動競合で負けた hub が、勝った hub と同じ発話を注入しないように）。
  hub.restoreChatReceipts({ startDrains: false });
  let socketServer: HubSocketServer | null = null;
  let opsSocket: Awaited<ReturnType<typeof openOpsSocket>> | undefined;
  let opsLedger: OpsLedger | undefined;
  let opsApprovalChannel: OpsApprovalChannel | undefined;
  let opsRefresh: ReturnType<typeof setInterval> | undefined;
  let relayServer: EngineRelayServer | null = null;
  let herdrSpawnServer: HerdrServerSpawnListener | null = null;
  let staleHerdrWatcher: StaleHerdrServerWatcher | undefined;
  let staleHerdrCheck: ReturnType<typeof setInterval> | undefined;
  let ending = false;
  let loginChanged = false;
  let loginChangeWaitReason: string | undefined;
  const taskRelay = new TaskHubRelay(log);
  const authFlowManager = new AuthFlowManager();
  const reviewCardsStore = new ReviewCardsStore();
  const reviewCards = new ReviewCardsRelay({
    store: reviewCardsStore, listSessions: () => sessionBackend.list(), tasksReady: taskQueueReady,
    taskOwner: (name, id) => taskQueue?.reviewCardOwner(name, id),
    reopenCompletedTask: async (taskId, id, attempt) => {
      const task = taskQueue?.completedReviewCardTask(taskId, id, attempt);
      if (task === undefined) return undefined;
      const target = await openTaskReviewCardsConversation(task, metadata,
        (name, id) => hub.taskCompletionOccupied(name, id), authorizeExecutionBot);
      if ("error" in target || taskQueue?.completedReviewCardTask(taskId, id, attempt) === undefined) return undefined;
      return { session: target.session, cwd: target.cwd, agent: target.method === "codex" ? "codex" : "claude" };
    },
    taskChanged: () => taskRelay.changed(),
    titleFor: makeSessionTitleResolver(metadataStore), hub, log,
    taskConversation: (name, id) => taskQueue?.sessionTask(name, id) !== undefined,
    conversationIdFor: (name) => {
      const meta = metadataStore.get(name);
      return meta?.providerSessionId ?? meta?.claudeSessionId;
    },
    // スイッチの状態は会話のメタデータで決める（会話の一覧＝ tmux / herdr の取得を待たない）。同じ会話 ID の記録が
    // 複数あれば、最後に起動した方を使う。
    conversationRecord: (conversationId) => {
      let latest: SessionMeta | undefined;
      for (const meta of metadataStore.all()) {
        if ((meta.providerSessionId ?? meta.claudeSessionId) !== conversationId) continue;
        if (latest === undefined || meta.createdAt > latest.createdAt) latest = meta;
      }
      return latest === undefined ? undefined : {
        name: latest.name, cwd: latest.cwd,
        ...(latest.agent !== undefined ? { agent: latest.agent } : {}),
        ...(latest.executionRoute !== undefined ? { executionRoute: latest.executionRoute } : {}),
        ...(latest.claudeHooks !== undefined ? { claudeHooks: latest.claudeHooks } : {}),
      };
    },
  });
  reviewCardsForHub = reviewCards;
  const taskBotLaunches = new Map<string, { session: string; taskId: string; provider: TaskExecutionBotContext["provider"] }>();
  const authorizeExecutionBot = (taskId: string, session: string, provider: TaskExecutionBotContext["provider"]) => {
    const token = randomUUID();
    taskBotLaunches.set(token, { taskId, session, provider });
    return { token, revoke: () => taskBotLaunches.delete(token) };
  };
  let botCommandSocket: Awaited<ReturnType<typeof openTailiiBotCommandSocket>> | undefined;
  let replacing = false;

  log(
    `起動 pid=${process.pid} version=${startupVersion ?? "?"} ` +
      `timeout=${timeoutSeconds}s interval=${intervalSeconds}s`,
  );
  try {
    try {
      await reviewCards.drainCleanups();
      socketServer = await startHubSocket({
        hub, taskRelay, reviewCards, apiDelegateJobs, authFlowManager, socketPath, version: startupVersion, bootId, log,
        opsApprovalChannel: () => opsApprovalChannel,
        botOptions,
        taskExecutionBotContext: (token, session) => {
          const launch = taskBotLaunches.get(token);
          if (launch?.session !== session) return undefined;
          taskBotLaunches.delete(token);
          const context = taskQueue?.executionBotConversationContext(launch.taskId);
          return context && { ...context, provider: launch.provider };
        },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        log("socket listen 競合のため終了");
        return 0;
      }
      throw error;
    }
    if (socketServer === null) return 0;
    try { botCommandSocket = await openTailiiBotCommandSocket(botOptions); }
    catch (error) { log(`Tailii bot のコマンド口を開けなかった（続行）: ${String(error)}`); }
    chatEvents.append({ type: "hub_started", ...(startupVersion !== null ? { version: startupVersion } : {}) });
    // socket を勝ち取った時点で lock（pid と版の情報）の権威は自分。従来の判定で起動した場合の名残があっても、
    // ここで上書きすれば最終状態は必ず整合する。
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, version: startupVersion }));
    relayServer = await startEngineRelaySocket({
      onMessage: (message) => {
        // ファイルを変えるツールとターンの終わりを、確認カードの自動の判定へ写す（review-cards 15.3）。
        if (message.type === "session_processing") reviewCards.observeProcessing(message);
        hub.handleRelayMessage(message);
      },
      log,
    });
    if (process.platform === "darwin") {
      const kind = await loginSessionKind();
      log(`audit login_session kind=${kind}`);
      const recoveryScreenLogin = async () => await loginSessionKind() === "screen" && !(await loginBootstrapLost());
      const uid = process.getuid?.();
      try {
        herdrSpawnServer = await startHerdrServerSpawnSocket({
          // 断るのは取り残しのはっきりした証拠があるときだけ（時間切れで断ると SSH 側にサーバーが起きる）。
          // 起動時の判定が時間切れ（unknown）でも、依頼のたびの確かめ直しに任せる（SSH 側の other だけ断る）。
          screenLogin: kind !== "other",
          stillScreenLogin: async () => {
            const now = await loginSessionKind();
            // SSH 側（Background）ははっきり断る。判定できない（unknown）ときは、取り残しの証拠があるときだけ断る。
            return now === "screen" || (now === "unknown" && !(await loginBootstrapLost()));
          },
          recoveryScreenLogin,
          ...(uid === undefined ? {} : { guiWitness: {
            current: async () => await recoveryScreenLogin() ? await readHerdrGuiAuditSession(uid) : null,
            record: recordHerdrGuiServer,
          } }),
        });
      } catch (error) {
        log(`herdr サーバー起動口の listen に失敗(継続): ${String(error)}`);
      }
      // 古いログインに取り残された herdr を止め、現在の画面ログインで同じ名前のサーバーを起こす。
      // hub 自身が取り残されていたら、終了して新しいログインの側で起動し直してもらう（stale-herdr-server）。
      const nowSec = () => Math.floor(Date.now() / 1000);
      const claudeSessionsDir = defaultClaudeSessionsDir();
      const watcher = new StaleHerdrServerWatcher(defaultStaleHerdrServerDeps({
        isScreenLogin: async () => await loginSessionKind() === "screen",
        isShuttingDown: () => ending || abort.signal.aborted || loginChanged,
        ...(herdrSpawnServer === null ? {} : { startSession: herdrSpawnServer.startSession }),
        conversationsIn: (session, panes) => conversationsInPanes(session, panes, metadataStore.all()),
        conversationBlocker: async (sessions) => hub.herdrServerStopBlocker(sessions) ??
          await scheduledOrLimitWait(sessions, {
            nowSec: nowSec(),
            readHeartbeat: (session) => readHeartbeat(defaultHeartbeatDir(), session),
            scheduledOwnerAlive: (pid) =>
              claudeProcessAlive(pid, readClaudeLiveRecordOf(claudeSessionsDir, pid)?.procStart ?? null),
            agentOf: (session) => metadataStore.get(session)?.agent ?? "claude",
            capturePane: (session) => sessionBackend.capturePane(session, { lines: 60, joinWrappedLines: true })
              .then((text) => text, () => null),
          }),
        finalBlocker: (sessions) => hub.herdrServerStopBlocker(sessions),
        agentBlocker: (agents) => claudeBackgroundWork(agents, {
          nowSec: nowSec(), dir: claudeSessionsDir, readRecord: readClaudeLiveRecordOf, processAlive: claudeProcessAlive,
        }),
        localServerBlocker: async (roots) => ownedLocalServer(roots, await listLocalServerProcesses([process.pid])),
        log,
        // SSH 側で起動した hub（other）はデスクトップのログアウトで壊れないので入れ替えない。取り残された
        // ログインの中で起動した hub は kind が unknown になる（launchctl managername が失敗する）。
        ...(kind === "other" ? {} : {
          self: {
            bootstrapLost: () => loginBootstrapLost(),
            // 起動したゲートウェイが親として生きている間だけ「ゲートウェイ経由」と見る（ログアウトで古いゲートウェイが
            // 終わると親は launchd になる）。
            canReplace: () => hubReplacementRefusal(viaGateway && process.ppid !== 1),
            onSelfStale: () => {
              recordHubSelfReplacement();
              loginChanged = true;
            },
          },
        }),
      }));
      staleHerdrWatcher = watcher;
      staleHerdrCheck = setInterval(() => { void watcher.tick(); }, STALE_HERDR_CHECK_MS).unref();
      void watcher.tick();
    }
    try {
      const store = new TaskStore({ log });
      taskQueue = await TaskQueue.open({
        store, log, onChanged: () => taskRelay.changed(), tailiiBots, apiLedger,
        reviewCards: reviewCardsStore,
        deliverReviewCards: (task, deliveryId) => deliverTaskReviewCards(task, deliveryId, metadata,
          (name, id) => hub.taskCompletionOccupied(name, id), (request) => hub.submitTaskReviewCards(request), authorizeExecutionBot),
        reviewCardsOccupied: (name, id, deliveryId) => hub.taskReviewCardsOccupied(name, id, deliveryId),
        onReviewCardsChanged: (ids) => { void reviewCards.reconcileTasks(ids); },
        sendBotNotice: (event) => dispatcher.notify(event),
        readResult: async (task, signal) => readTaskResult(task, signal, apiLedger,
          task.manualCompletionWorktree === undefined ? await taskConversationCwd(task, metadata) : undefined),
        readReport: async (task, signal) => task.sessionId === undefined || task.launch?.inputAtMs === undefined ||
          task.launch.text === undefined ? undefined : (await probeTaskSession(task, signal, false, true, true)).replyText,
        deliverMerge: (task, request, id) => deliverTaskMerge(task, request, id, metadata, authorizeExecutionBot, (root, target) => hub.mergeOwner(root, target)),
        mergeOwner: (root, target) => hub.mergeOwner(root, target),
        isMergeActive: (session, id) => hub.isMergeActive(session, id),
        recoverVerifiedMerge: async (task, checkpoint) => {
          const cwd = await taskConversationCwd(task, metadata);
          if (cwd === undefined || task.autoMerge === undefined) return undefined;
          const verified = await verifyMerge(cwd, checkpoint, task.autoMerge.method);
          if (verified === undefined) return undefined;
          await removeTemporaryMergeWorktree(checkpoint);
          return verifiedTaskMergeResult(checkpoint, verified, Date.now());
        },
        finishRecoveredMerge: async (task, checkpoint) => {
          const cwd = await taskConversationCwd(task, metadata);
          if (cwd === undefined || task.sessionName === undefined || task.sessionId === undefined ||
              canonicalPath(cwd) !== canonicalPath(checkpoint.sourcePath) || live(task.sessionName).running) return false;
          return endMergedConversation(task.sessionName, task.sessionId, cwd, metadata);
        },
        readMerge: (task, automatic) => readTaskMergeStatus(task, metadata, automatic),
        runSingle: (task, signal) => runSingleTask(task, signal, apiLedger),
        sampleAdmission: taskAdmissionSampler(apiLedger, () => latestTickMs >= 2_000 || Date.now() - lastSlowInjectionAt < 120_000,
          (error) => log(`タスク予算の読み込みに失敗: ${String(error)}`)),
        notifications: { store, send: (event) => dispatcher.notify(event),
          recordMergeNotice: (task, kind, body) => recordHostNotice(kind, task.title, undefined, { taskId: task.id, body }) },
        onSessionIndexChanged: (index) => taskRelay.updateIndex(index),
        processingSessions: () => hub.processingSessionFolders(),
        claudePlanWaits: () => hub.claudePlanWaits(),
        sessionMetadata: metadata,
        configuredCodexSandbox: (cwd) => new CodexAppServerManager({ log }).configuredTaskSandbox(cwd),
        conversations: makeTaskConversationPort({
          metadata, live, probe: probeTaskSession,
          codexStartReply: (name, operationId) => metadataStore.codexThreadStartReply(name, operationId),
          completionOccupied: (name, id) => hub.taskCompletionOccupied(name, id),
          authorizeExecutionBot,
          interruptCodex: (name) => hub.interruptCodexConversation(name),
          captureTaskInterrupt: (name, sessionId) => {
            const target = hub.opsInterruptTarget(name, sessionId);
            return target === undefined ? undefined : async () => (await target.apply()).status === "completed";
          },
          usageWaiting: async (name) => {
            const pane = await sessionBackend.capturePane(name, { lines: 60, joinWrappedLines: true });
            const wait = parseUsageLimitWait(pane);
            return pane.trim() === "" || wait?.kind === "waiting" || wait?.kind === "resuming";
          },
        }),
        recoverSession: (task, signal, settings) => taskLifecycle.restore(task, signal, settings),
        onTransition: (before, after) => taskLifecycle.committed(before, after),
        isHostReplacing: () => {
          if (replacing || abort.signal.aborted) return true;
          const current = readPackageVersion();
          return startupVersion !== null && current !== null && startupVersion !== current;
        },
      });
      taskLifecycle.attach(taskQueue);
      taskRelay.attach(taskQueue);
      await reviewCards.reconcileTasks();
    } catch (error) {
      log(`タスク管理の初期化に失敗(継続): ${String(error)}`);
    } finally {
      resolveTaskQueueReady();
    }
    hub.startRestoredDrains();
    if (exclusive !== null) {
      try {
        const chat = createOpsChatHandler(hub, () => taskQueue?.opsApprovalBypassAllowed() === true);
        const approvals = createApprovedOperations({ hub, sessionBackend, metadataStore, log,
          // ワークツリー参照の走査（全履歴・1 本ずつ進める）と結果のメモを、放置の片付けと同じストアで持つ。
          // 別々のストアだと、hub の中で全履歴の走査が 2 本並んで走り得る。
          codexStore: codexArchiveStore,
          onConversationDeleted: (id) => {
            try { markReviewCardsCleanup(reviewCardsStore.root, id); }
            catch (error) { log(`確認カードの削除依頼を記録できませんでした conversationId=${id}: ${String(error)}`); }
            return reviewCards.removeConversation(id);
          },
        });
        let devices: OpsApprovalDevices | undefined;
        try { devices = new OpsApprovalDevices(os.homedir()); }
        catch (error) { log(`操作承認の端末登録を開けなかった（続行）: ${String(error)}`); }
        const approvalDevices = devices;
        const recoverChat = createOpsChatRecovery(hub);
        const reopenChat = createOpsChatApprovalReopen(hub);
        const tasks = taskQueue === undefined ? undefined : createOpsTaskHandler(taskQueue);
        const recoverTask = taskQueue === undefined ? undefined : createOpsTaskRecovery(taskQueue);
        const ledger = new OpsLedger(path.join(opsDirectory(), "requests"), createOpsChatStatus(hub),
          (operation, target, requestId) => operation.startsWith("chat.") ? recoverChat(operation, target) :
            recoverTask?.(operation, target, requestId) ?? Promise.resolve(undefined), Date.now, {
            hasApprover: () => approvalDevices?.hasApprover() === true,
            reopen: (operation, target, requestId) => isApprovedOperation(operation)
              ? approvals.reopen(operation, target, requestId) : reopenChat(operation, target),
          });
        if (approvalDevices !== undefined) {
          const channel = new OpsApprovalChannel(approvalDevices, ledger);
          opsApprovalChannel = channel;
          ledger.subscribeApprovals((approval) => {
            channel.publish(approval);
            if (approval.revision !== 1 || approval.status !== "approval_required") return;
            void dispatcher.notify({
              kind: "ops_approval", session: approvalDevices.hostId, id: approval.requestId,
              operationApproval: { expiresAt: approval.expiresAt, permitsDevice: (device) => approvalDevices.allowsPush(device) },
              stillValid: () => ledger.getApproval(approval.requestId)?.status === "approval_required",
            });
          });
        }
        opsLedger = ledger;
        opsRefresh = setInterval(() => {
          try { ledger.refresh(); }
          catch { log("ops の依頼記録を更新できなかった"); }
        }, 1_000).unref();
        opsSocket = await openOpsSocket(ledger, (operation, args, requestId) =>
          isApprovedOperation(operation) ? approvals.handle(operation, args, requestId) :
          operation.startsWith("chat.") ? chat(operation, args, requestId) :
            tasks?.(operation, args, requestId) ?? Promise.resolve({ status: "unavailable" }), log, {
          markSeen: (result) => hub.markOpsChatSeen(result),
        });
      } catch (error) {
        log(`ops のコマンド口を開けなかった（続行）: ${String(error)}`);
      }
    }
    // 起動を頼んだ engine は接続失敗後の backoff（最大 5 秒）の途中にいる。端末の無い API 会話では
    // 最初の tick が 0 件になり、listen 直後に自然終了すると接続前の起動→終了を繰り返す。
    const startupGraceUntil = Date.now() + 10_000;
    while (!abort.signal.aborted) {
      let result: ReaperTickResult;
      const tickStartedAt = Date.now();
      void reviewCards.drainCleanups();
      try { apiDelegateJobs?.sweep(); }
      catch { log("期限を過ぎた API ジョブの結果を片付けられませんでした"); }
      try {
        result = await hub.tick();
      } catch (error) {
        // tmux 一時失敗等は daemon を落とさず次周期へ送る。
        log(`tick 失敗(継続): ${String(error)}`);
        result = { liveCount: 1, killed: [], idleClosed: [], demoted: [], reclaimed: [] };
      }
      latestTickMs = Date.now() - tickStartedAt;
      taskQueue?.reconsider();
      if (once) break;
      // 最後の会話を放置で閉じた tick では、その worktree の片付け（待ち・git）が終わるまで自然終了しない
      // （終了の drain の残り時間で打ち切られて worktree やブランチが中途半端に残らないように）。
      const pendingFollowup = followupWork.size > 0 || apiDelegateJobs?.busy === true || authFlowManager.hasActiveFlow ||
        opsLedger?.busy === true || (opsSocket?.clientCount ?? 0) > 0 || staleHerdrWatcher?.hasPendingRecovery === true;
      if (shouldHubExitNaturally(hub, result.liveCount, Date.now() >= startupGraceUntil, taskQueue, pendingFollowup)) {
        log("対象セッション 0 / client 0 → 自然終了");
        break;
      }
      taskQueue?.retryNoticeSave();
      const currentVersion = readPackageVersion();
      if (startupVersion !== null && currentVersion !== null && currentVersion !== startupVersion && !apiDelegateJobs?.busy && !authFlowManager.hasActiveFlow) {
        replacing = true;
        log(`stale dist 検知(${startupVersion} → ${currentVersion}) → 終了`);
        break;
      }
      if (loginChanged) {
        // 動いている API 作業のターン・送信・Codex のターン・取り込みを切らない（終わるまで入れ替えを待つ）。
        const reason = [
          hub.hasApiAgentTurnsInFlight ? "API 作業" : null,
          hub.hasInjectionsInFlight ? "会話への送信" : null,
          hub.hasCodexTurnsInFlight ? "Codex のターン" : null,
          hub.hasWorktreeMergesInFlight ? "worktree の取り込み" : null,
          apiDelegateJobs?.busy ? "API 作業の引き継ぎ" : null,
        ].filter(Boolean).join("、");
        if (reason === "") {
          replacing = true;
          log("デスクトップのログインの外に取り残された hub → 終了（新しいログインの側で起動し直す）");
          break;
        }
        if (loginChangeWaitReason !== reason) {
          loginChangeWaitReason = reason;
          log(`デスクトップのログインの外に取り残された hub: 入れ替え待ち (${reason})`);
        }
      }
      const startupGraceRemaining = startupGraceUntil - Date.now();
      await abortableSleep(startupGraceRemaining > 0
        ? Math.min(intervalSeconds * 1000, startupGraceRemaining) : intervalSeconds * 1000, abort.signal);
    }
  } finally {
    ending = true;
    apiDelegateJobs?.beginShutdown();
    clearInterval(opsRefresh);
    clearInterval(staleHerdrCheck);
    try { await opsSocket?.close(); }
    catch { log("ops のコマンド口を閉じられなかった（続行）"); }
    taskLifecycle.close();
    taskQueue?.beginShutdown();
    const taskWork = taskQueue?.finishShutdown(HUB_SHUTDOWN_DRAIN_MS).catch((error) => {
      log(`タスク管理の終了処理に失敗(継続): ${String(error)}`);
    });
    // ログインの外に取り残されて終える hub は、タスクが無くても後継を起こす（見張り・会話の常駐を途切れさせない）。
    const needsSuccessor = () => !once && ((replacing || abort.signal.aborted) && taskQueue?.hasWork === true || loginChanged);
    let successorCli: string | undefined;
    previewLoad.close();
    try {
      await herdrSpawnServer?.close();
      await botCommandSocket?.close();
    } catch (error) {
      log(`herdr サーバー起動口の終了に失敗(継続): ${String(error)}`);
    }
    // 実行中の注入を終わらせてから接続を閉じ、最後に lock を外す（graceful shutdown）。待っている間に重ねて届く
    // SIGTERM（版違いの engine が ensure のたびに送る）は abort を繰り返すだけで、待ちを打ち切らない。
    await shutdownHub({
      hub, relayServer, socketServer, log,
      pendingWork: () => [...followupWork, ...(opsLedger?.pendingWork() ?? []), ...(apiDelegateJobs?.pendingWork() ?? [])],
      beforeFinalize: async () => {
        apiDelegateJobs?.close();
        await authFlowManager.dispose();
        await taskWork;
        if (needsSuccessor()) {
          try { successorCli = await managedHubSuccessorCli(); }
          catch (error) { log(`後継 hub の起動先確認に失敗: ${String(error)}`); }
        }
      },
      finalize: () => {
        process.off("SIGTERM", onSignal);
        process.off("SIGINT", onSignal);
        releaseOwnHubLock(lockPath);
        // 排他は最後に外す（ここまで次の hub は起動を見送る）。
        exclusive?.release();
        if (needsSuccessor()) {
          // 既存の detached 起動を使う。子は通常の hub と同じ順序で gateway への委譲と排他取得を試す。
          log("残っているタスクのため hub の起動を依頼");
          wakeHubAfterExit({ cliPath: successorCli });
        }
      },
    });
  }
  return 0;

  function log(message: string): void {
    process.stderr.write(`[tailii-hub ${new Date().toISOString()}] ${message}\n`);
  }
}
