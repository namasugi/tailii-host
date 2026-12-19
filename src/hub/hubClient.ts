// hubClient.ts
// tailii (TS host) — engine から Session Hub へ接続する再接続可能な link。

import * as net from "node:net";
import { ensureHubDaemonAsync } from "./hubDaemonClient.js";
import {
  decodeHubServerLine,
  encodeHubMessage,
  type HubClientMessage,
  type HubServerMessage,
  type PendingQuestionSnapshotEntry,
} from "./hubProtocol.js";
import { resolveHubSocketPath } from "../shared/socketPath.js";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import type { SessionHub } from "./sessionHub.js";

export interface HubReconnectInfo {
  bootId: string;
  disconnectedAtMs: number | null;
  processingSessions?: string[];
  processingSinceMsBySession?: Record<string, number>;
  /** 未回答の設問の snapshot（pending-question-snapshot）。旧 Hub は undefined（「設問なし」とは別）。 */
  pendingQuestions?: PendingQuestionSnapshotEntry[];
  /** Hub が再開のヒント（afterSeq + newerThanMs）を安全に解釈できるか（hub_hello_ack.resumeHint）。 */
  resumeHint?: boolean;
  codexThreadStart?: boolean;
  taskQueue?: boolean;
  taskCommand?: boolean;
  supportsExclusiveTags?: boolean;
  supportsTaskReviewCards?: boolean;
}

/**
 * engine から Hub への link。利用者は `onMessage` → `onReconnect` の順で両方を（間に await を挟まず）
 * 登録すること: hello の後に `onReconnect` が無い間に届いた行は保留し、`onReconnect` の登録時に
 * 「hello の snapshot → 保留した行」の順で `onMessage` へ渡す（`onReconnect` を登録しなければ hello 以降の
 * 行は届かず、`onMessage` が未登録のまま flush すれば捨てられる）。
 */
export interface HubLink {
  onMessage: ((message: HubServerMessage) => void) | null;
  /** 確立していた Hub リンクが切れた。 */
  onDisconnect?: () => void;
  /** hello 完了時に購読を再送する。切断時刻は Hub 世代変更時の差分 backfill 境界。 */
  onReconnect: ((info: HubReconnectInfo) => void) | null;
  /**
   * hub へ送出する。戻り値は「確立済み socket へ直接 write した（またはオフライン
   * 再生 queue に合流した）」か。false = 非再生対象メッセージ（id 相関 RPC 等）が
   * リンク不調で破棄されたことを示す。RPC 呼び出し側はこれを即時失敗にすること
   * （chat_send が黙って消えて永遠に pending になる実障害の再発防止）。
   */
  send(message: HubClientMessage): boolean;
  /** 起動・再接続中の hello 完了を待つ。RPC をオフラインで再生せず、送る前にだけ待機する。 */
  waitUntilReady?(timeoutMs: number): Promise<boolean>;
  reviewCardsAvailable?(): boolean;
  apiDelegateJobsAvailable?(): boolean;
  authFlowAvailable?(): boolean;
  apiAgentRouteGuardAvailable?(): boolean;
  close(): void;
}

export function connectHubSocket(options: {
  socketPath?: string;
  ensureDaemon?: () => void | Promise<void>;
  /** 接続できず error → close を完了したときの通知（診断・テスト用）。 */
  onConnectionFailure?: (error: Error) => void;
  /** TCP 接続後に有効な hello ack が来ない候補を破棄して再接続する猶予。 */
  helloTimeoutMs?: number;
} = {}): HubLink {
  const socketPath = options.socketPath ?? resolveHubSocketPath();
  let socket: net.Socket | null = null;
  let closed = false;
  let ensuringDaemon = false;
  let reviewCardsAvailable = false;
  let apiDelegateJobsAvailable = false;
  let authFlowAvailable = false;
  let apiAgentRouteGuardAvailable = false;
  let retryMs = 250;
  let disconnectedAtMs: number | null = null;
  let reconnectHandler: HubLink["onReconnect"] = null;
  let pendingReconnect: HubReconnectInfo | null = null;
  // hello を受けたのに onReconnect がまだ無い間（engine の初期化 await 中）に届いた行。onReconnect の登録時に
  // 「hello の snapshot → これらの行」の順で渡す。先に渡す（または onMessage 未登録で捨てる）と、後から渡る
  // hello 時点の snapshot が新しい状態を古い状態へ巻き戻す（片付いた設問の「回答待ち」が復活する等,
  // pending-question-snapshot）。上限は保持し続けた場合のメモリの保険（engine は直後に登録する）。
  const heldUntilReconnectHandler: HubServerMessage[] = [];
  const HELD_UNTIL_RECONNECT_HANDLER_MAX = 10_000;
  const helloCompletedSockets = new WeakSet<net.Socket>();
  const readyWaiters = new Set<(ready: boolean) => void>();
  const finishReadyWaiters = (ready: boolean): void => {
    for (const finish of [...readyWaiters]) finish(ready);
  };
  const queued: HubClientMessage[] = [];
  const isReplayableState = (message: HubClientMessage): boolean =>
    message.type === "session_processing" || message.type === "runtime_claim_release" ||
    message.type === "session_retire";
  const enqueueOfflineState = (message: HubClientMessage): void => {
    // id 相関 RPC は呼び出し側 timeout / durable Outbox が再試行を所有する。切断queueへ
    // 残すと遅延実行されるため、再接続後にも意味がある状態通知と確定killだけを合流する。
    if (!isReplayableState(message)) return;
    const existing = queued.findIndex((candidate) =>
      candidate.type === message.type && "session" in candidate && "session" in message &&
      candidate.session === message.session,
    );
    if (existing >= 0) queued.splice(existing, 1);
    queued.push(message);
    // hook嵐や長期停止でも常駐engineのメモリを無制限に増やさない。
    while (queued.length > 128) {
      // 同名セッションへの旧queue混入を防ぐ確定killを、通常のprocessing更新より優先する。
      const removable = queued.findIndex((candidate) => candidate.type !== "session_retire");
      queued.splice(removable >= 0 ? removable : 0, 1);
    }
  };
  const link: HubLink = {
    onMessage: null,
    get onReconnect() { return reconnectHandler; },
    set onReconnect(handler) {
      reconnectHandler = handler;
      if (handler === null || pendingReconnect === null) return;
      // connectHubSocket は生成直後から接続するため、engine の初期化 await 中に hello が
      // 先着しうる。最新の hello 完了情報を handler 登録まで保持し、一度だけ引き渡す。
      const info = pendingReconnect;
      pendingReconnect = null;
      handler(info);
      for (const message of heldUntilReconnectHandler.splice(0)) link.onMessage?.(message);
    },
    send(message) {
      // net.Socket は connect 中でも writable=true になり、接続失敗した候補へ write すると
      // 再接続 queue を経ずに消える。確立済み socket だけを直接配送対象にする。
      if (socket?.writable === true && socket.connecting === false && socket.destroyed === false) {
        if (isReplayableState(message) && !helloCompletedSockets.has(socket)) {
          enqueueOfflineState(message);
          return true;
        }
        socket.write(encodeHubMessage(message));
        return true;
      }
      enqueueOfflineState(message);
      // 非再生対象（id 相関 RPC 等）はここで破棄される。呼び出し側が即時失敗できるよう
      // false を返す（オフライン再生対象は queue に合流済みなので true）。
      return isReplayableState(message);
    },
    reviewCardsAvailable: () => reviewCardsAvailable,
    apiDelegateJobsAvailable: () => socket !== null && !socket.destroyed && apiDelegateJobsAvailable && helloCompletedSockets.has(socket),
    authFlowAvailable: () => socket !== null && !socket.destroyed && authFlowAvailable && helloCompletedSockets.has(socket),
    apiAgentRouteGuardAvailable: () => socket !== null && !socket.destroyed && apiAgentRouteGuardAvailable && helloCompletedSockets.has(socket),
    waitUntilReady(timeoutMs) {
      if (closed) return Promise.resolve(false);
      if (socket !== null && !socket.destroyed && helloCompletedSockets.has(socket)) return Promise.resolve(true);
      return new Promise((resolve) => {
        const finish = (ready: boolean): void => {
          clearTimeout(timer);
          readyWaiters.delete(finish);
          resolve(ready);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        readyWaiters.add(finish);
      });
    },
    close() {
      closed = true;
      finishReadyWaiters(false);
      pendingReconnect = null;
      heldUntilReconnectHandler.length = 0;
      socket?.destroy();
      socket = null;
    },
  };

  const connect = (): void => {
    if (closed) return;
    const candidate = net.connect(socketPath);
    socket = candidate;
    let connected = false;
    let connectionError: Error | null = null;
    let helloHandled = false;
    let helloTimer: ReturnType<typeof setTimeout> | null = null;
    const splitter = new NdjsonLineSplitter();
    candidate.once("connect", () => {
      connected = true;
      retryMs = 250;
      candidate.write(encodeHubMessage({ type: "hub_hello" }));
      helloTimer = setTimeout(() => {
        if (!helloHandled) candidate.destroy(new Error("Session Hub hello timeout"));
      }, options.helloTimeoutMs ?? 5_000);
      helloTimer.unref();
    });
    candidate.on("data", (chunk: Buffer) => {
      splitter.push(chunk, (lineBuffer) => {
        const message = decodeHubServerLine(lineBuffer.toString("utf8"));
        if (message !== null) {
          if (pendingReconnect !== null && message.type !== "hub_hello_ack") {
            heldUntilReconnectHandler.push(message);
            if (heldUntilReconnectHandler.length > HELD_UNTIL_RECONNECT_HANDLER_MAX) heldUntilReconnectHandler.shift();
            return;
          }
          link.onMessage?.(message);
          if (message.type === "hub_hello_ack" && !helloHandled) {
            helloHandled = true;
            helloCompletedSockets.add(candidate);
            reviewCardsAvailable = message.reviewCards === true;
            apiDelegateJobsAvailable = message.apiDelegateJobs === true;
            authFlowAvailable = message.authFlow === true;
            apiAgentRouteGuardAvailable = message.apiAgentRouteGuard === true;
            if (helloTimer !== null) clearTimeout(helloTimer);
            helloTimer = null;
            // handshake が成立した候補へだけオフライン状態を流す。不正 hello で破棄する
            // socket に session_retire 等を消費させない。
            const replay = queued.splice(0);
            // hello snapshot は replay より前の状態。直後に送る processing/retire を反映した
            // effective snapshot を engine へ渡さないと、retire 済み会話を active として
            // 再購読して actor を作り直す。
            let effectiveProcessingSessions = message.processingSessions === undefined
              ? undefined
              : new Set(message.processingSessions);
            if (effectiveProcessingSessions !== undefined) {
              for (const queuedMessage of replay) {
                if (queuedMessage.type === "session_retire") {
                  effectiveProcessingSessions.delete(queuedMessage.session);
                } else if (queuedMessage.type === "session_processing") {
                  if (queuedMessage.state === "active") effectiveProcessingSessions.add(queuedMessage.session);
                  else effectiveProcessingSessions.delete(queuedMessage.session);
                }
              }
            }
            let effectiveProcessingSinceMs: Record<string, number> | undefined;
            if (message.processingSinceMsBySession !== undefined) {
              effectiveProcessingSinceMs = { ...message.processingSinceMsBySession };
              for (const queuedMessage of replay) {
                if (queuedMessage.type === "session_retire") {
                  delete effectiveProcessingSinceMs[queuedMessage.session];
                } else if (queuedMessage.type === "session_processing" && queuedMessage.state === "done") {
                  delete effectiveProcessingSinceMs[queuedMessage.session];
                }
              }
              if (Object.keys(effectiveProcessingSinceMs).length === 0) effectiveProcessingSinceMs = undefined;
            }
            // 設問の snapshot も同じ: 直後に送る確定 kill で hub が手放す会話の設問は含めない。
            const retiredByReplay = new Set(replay.flatMap((queuedMessage) =>
              queuedMessage.type === "session_retire" ? [queuedMessage.session] : []));
            const effectivePendingQuestions = message.pendingQuestions?.filter(
              (entry) => !retiredByReplay.has(entry.session),
            );
            for (const queuedMessage of replay) {
              candidate.write(encodeHubMessage(queuedMessage));
            }
            const boundary = disconnectedAtMs;
            disconnectedAtMs = null;
            const info: HubReconnectInfo = {
              bootId: message.bootId,
              disconnectedAtMs: boundary,
              processingSessions: effectiveProcessingSessions === undefined
                ? undefined
                : [...effectiveProcessingSessions],
              ...(effectiveProcessingSinceMs !== undefined ? { processingSinceMsBySession: effectiveProcessingSinceMs } : {}),
              ...(effectivePendingQuestions !== undefined ? { pendingQuestions: effectivePendingQuestions } : {}),
              ...(message.resumeHint === true ? { resumeHint: true } : {}),
              ...(message.codexThreadStart === true ? { codexThreadStart: true } : {}),
              ...(message.taskQueue === true ? { taskQueue: true } : {}),
              ...(message.taskCommand === true ? { taskCommand: true } : {}),
              ...(message.supportsTaskReviewCards === true ? { supportsTaskReviewCards: true } : {}),
              ...(message.supportsExclusiveTags === true ? { supportsExclusiveTags: true } : {}),
            };
            if (reconnectHandler === null) {
              // 前の hello の後に保留した行は、この hello の snapshot より古いので捨てる。
              heldUntilReconnectHandler.length = 0;
              pendingReconnect = info;
            } else {
              reconnectHandler(info);
            }
            // onReconnect が古い RPC を失敗させた後で、新しい API 起動要求の待機を解く。
            finishReadyWaiters(true);
          }
        }
      });
    });
    candidate.once("error", (error: Error) => {
      connectionError = error;
      if (closed || ensuringDaemon) return;
      ensuringDaemon = true;
      void Promise.resolve().then(() => (options.ensureDaemon ?? ensureHubDaemonAsync)())
        .catch(() => { /* 次の接続エラーで再試行する。 */ })
        .finally(() => { ensuringDaemon = false; });
    });
    candidate.once("close", () => {
      if (helloTimer !== null) clearTimeout(helloTimer);
      helloTimer = null;
      if (socket === candidate) {
        socket = null;
        reviewCardsAvailable = false;
      }
      if (closed) return;
      if (connected && disconnectedAtMs === null) disconnectedAtMs = Date.now();
      if (helloHandled) link.onDisconnect?.();
      const delay = retryMs;
      retryMs = Math.min(5_000, retryMs * 2);
      setTimeout(connect, delay).unref();
      if (!connected && connectionError !== null) options.onConnectionFailure?.(connectionError);
    });
  };
  connect();
  return link;
}

/** socket を使わず同じ SessionHub コアへ結ぶテスト用 link。 */
export function connectInProcessHub(hub: SessionHub): HubLink {
  const client = {};
  const link: HubLink = {
    onMessage: null,
    onReconnect: null,
    send(message) {
      hub.handleClientMessage(client, JSON.stringify(message));
      return true;
    },
    waitUntilReady: async () => true,
    close() { hub.unregisterClient(client); },
  };
  hub.registerClient(client, (line) => {
    const message = decodeHubServerLine(line);
    if (message !== null) link.onMessage?.(message);
  });
  return link;
}
