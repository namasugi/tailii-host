// engine/handlers/conversation.ts
// 会話まわり: 本文送信（chat_send, Claude）・設問回答・サブエージェント履歴・
// 会話一覧（claude+codex マージ）・本文検索・画像オンデマンド配信。

import { acquireCodexArchiveLock } from "../../shared/codexArchiveLock.js";
import { codexArchiveService, consumeCodexDeletePreparation, CODEX_DELETE_ARCHIVE_ABORTED } from "./codexArchive.js";
import { LATEST_HISTORY_PAGE_RPC_TIMEOUT_MS, OLDER_HISTORY_PAGE_RPC_TIMEOUT_MS } from "../../hub/historyPageLimits.js";
import { ApiAgentLedgerStore } from "../../apiAgent/ledger.js";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import { decodeControlMessage, PROTOCOL_V2, type BackgroundCommandStopStatus, type ClaudeSessionInfo, type ControlMessage, type SessionInfo, type SessionSearchResult, type SubagentControlStatus } from "../../protocol.js";
import { normalizeAgyTitle, type AgySessionStoreLike } from "../../agy/agySessionStore.js";
import { MODEL_FALLBACK_STREAM_ID } from "../../chat/transcriptTailer.js";
import {
  annotateLiveSessions,
  buildLiveSessionIndex,
  liveSessionFor,
} from "../../sessions/liveSessionJoin.js";
import { annotatePeerSessions, listPeerSessions } from "../../services/peerSessions.js";
import { defaultClaudeSessionsDir } from "../../sessions/claudeLiveStatus.js";
import { acquireTakeoverLock } from "./peerCheck.js";
import { removeConversationReviewCards } from "./reviewCards.js";
import { CONVERSATION_DELETE_MESSAGES, deleteConversation } from "../../sessions/conversationDelete.js";
import { searchSessions } from "../../sessions/sessionSearch.js";
import {
  annotateTaskIds,
  engineDiag,
  subscribeConversation,
  writeError,
  type HandlerContext,
  type HandlerRegistry,
  type WorktreeResponseFields,
} from "../context.js";
import { killSessionForUser } from "./session.js";
import { settleWorktreeAfterConversationDelete } from "../worktreeJanitor.js";

/** chat_send 経路の常時診断ログ（pending 固まり事案の事後解析用）。失敗しても本処理を妨げない。 */
function chatSendDiag(message: string): void {
  try {
    fs.appendFileSync(
      path.join(os.homedir(), ".tailii", "chat-send.log"),
      `[${new Date().toISOString()} pid=${process.pid}] ${message}\n`,
    );
  } catch {
    // 診断ログは best-effort。
  }
}

export const conversationHandlers: HandlerRegistry = {
  session_preview_watch: (message, ctx) => {
    // 一覧 Mission Control: 一覧表示中だけ有効化される。応答不要（冪等・再入場で再送）。
    ctx.listPreviewWatch.enabled = message.enabled;
    engineDiag(`session_preview_watch enabled=${message.enabled}`);
    // 背景中の有効化は希望値だけ覚え、前面復帰時に送る。無効化は即時に中継する。
    if (!message.enabled || ctx.state.pushPresence?.state !== "background") {
      ctx.hubLink.send({ type: "session_preview_watch", enabled: message.enabled });
    }
  },

  chat_send: (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    if (message.expectedExecutionRoute !== undefined && meta !== null &&
        ((meta.agent ?? "claude") !== "claude" || (meta.executionRoute ?? "terminal") !== message.expectedExecutionRoute ||
          (meta.providerSessionId ?? meta.claudeSessionId) !== message.expectedConversationId)) {
      writer.write({ type: "chat_send_result", v, id: message.id, status: "failed", error: "execution_route_changed" });
      return;
    }
    if (meta?.agent === "codex") {
      writeError(writer, v, message.id, "chat_send_unsupported", "Codex セッションは codex_turn_start を使用してください。");
      return;
    }
    if (meta?.agent === "agy") {
      writeError(writer, v, message.id, "chat_send_unsupported", "Agy セッションは agy_turn_start を使用してください。");
      return;
    }
    // chat_send はチャット画面を前面表示した状態でしか届かない。engine 再生成や Hub 再起動の
    // 狭間で前面購読（preview=true）が失われたままだと、本文は background 購読の押し込みで
    // 進むのにライブビュー（pane_preview）だけ消灯し続ける。ここで前面購読を自己修復する。
    // `tailii-host chat` は画面を持たないので前面購読しない（購読すると前面表示中として通知が抑えられる）。
    if (ctx.state.clientKind !== "cli" && message.background !== true && ctx.activeChatSession.name !== message.session) {
      chatSendDiag(
        `heal subscribe session=${message.session} previousActive=${ctx.activeChatSession.name ?? "nil"}`,
      );
      subscribeConversation(ctx, message.session);
    }
    // Hub は設問表示中、durable queue を保持したまま pane 注入可能になるまで応答を
    // 保留する（`cancelQuestionId` がその設問を指す送信だけは保留せず、設問を Esc で閉じてから
    // 注入する）。read loop 自体がこの RPC を await すると、後続 question_answer を読めず
    // 循環待ちになるため相関処理だけを非同期化する。ACK は注入完了の意味を維持する。
    // timeout は無限にしない: hub 側で応答が失われた場合にバブルが永遠に pending の
    // まま固まる（実障害）。アプリは durable Outbox + 同一 clientMessageId 再送で
    // 冪等に回復するため、長めの上限で失敗を返す方が安全。
    void (async () => {
      chatSendDiag(
        `recv id=${message.id} session=${message.session} cmid=${message.clientMessageId}`,
      );
      try {
        const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "chat_send_result" }>>(
          { type: "chat_send", id: message.id, session: message.session,
            clientMessageId: message.clientMessageId, text: message.text,
            ...(process.env["TAILII_ENGINE_OWNED_BY_HUB"] === "1" ? {
              expectedConversationId: message.expectedConversationId, expectedCwd: message.expectedCwd,
              opsNormalTurn: message.opsNormalTurn, opsExpectedPermissionMode: message.opsExpectedPermissionMode,
            } : {}),
            ...(message.expectedExecutionRoute !== undefined ? {
              expectedConversationId: message.expectedConversationId, expectedExecutionRoute: message.expectedExecutionRoute,
            } : {}),
            ...(ctx.state.clientKind !== "cli" && message.reviewFeedback === true ? { reviewFeedback: true } : {}),
            ...(message.explicitRetry === true ? { explicitRetry: true } : {}),
            ...(message.cancelQuestionId !== undefined && message.cancelQuestionId.length > 0
              ? { cancelQuestionId: message.cancelQuestionId } : {}) }, message.id, 90_000,
        );
        chatSendDiag(`result id=${result.id} status=${result.status}`);
        writer.write({ type: "chat_send_result", v, id: result.id, status: result.status,
          ...(result.mergeQueued === true ? { mergeQueued: true } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}) });
      } catch (error) {
        chatSendDiag(`failed id=${message.id} error=${String(error).slice(0, 120)}`);
        writeError(writer, v, message.id, "chat_send_failed", String(error));
      }
    })();
  },

  pending_message_delete: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    void (async () => {
      try {
        const result = await ctx.hubRpc<
          Extract<HubServerMessage, { type: "pending_message_delete_result" }>
        >(
          {
            type: "pending_message_delete",
            id: message.id,
            session: message.session,
            clientMessageId: message.clientMessageId,
            kind: message.kind,
          },
          message.id,
          5_000,
        );
        writer.write({
          type: "pending_message_delete_result",
          v,
          id: result.id,
          status: result.status,
          ...(result.error !== undefined ? { error: result.error } : {}),
        });
      } catch (error) {
        writeError(writer, v, message.id, "pending_message_delete_failed", String(error));
      }
    })();
  },

  chat_pending_query: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    void (async () => {
      try {
        const id = randomUUID();
        const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "hub_state_response" }>>(
          { type: "hub_state_request", id, session: message.session }, id, 5_000,
        );
        writer.write({
          type: "chat_pending_query_result", v, id: message.id, session: message.session, processing: result.processing,
          ...(result.pendingQuestion !== null ? { question: result.pendingQuestion } : {}),
        });
      } catch (error) {
        writeError(writer, v, message.id, "chat_pending_query_failed", String(error));
      }
    })();
  },

  chat_receipt_query: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    void (async () => {
      try {
        const result = await ctx.hubRpc<
          Extract<HubServerMessage, { type: "chat_receipt_query_result" }>
        >(
          {
            type: "chat_receipt_query",
            id: message.id,
            session: message.session,
            clientMessageId: message.clientMessageId,
            ...(message.watchPendingMessage === true ? { watchPendingMessage: true } : {}),
          },
          message.id,
          5_000,
        );
        writer.write({
          type: "chat_receipt_query_result", v, id: result.id, status: result.status,
          ...(result.blocked === true ? { blocked: true } : {}),
        });
      } catch (error) {
        writeError(writer, v, message.id, "chat_receipt_query_failed", String(error));
      }
    })();
  },

  chat_send_now: (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    // Codex / Agy は処理中の発話を steer ですぐ届ける（CLI のようなキューが無い）。
    const sendNowAgent = metadataStore?.get(message.session)?.agent;
    if (sendNowAgent === "codex" || sendNowAgent === "agy") {
      writeError(writer, v, message.id, "chat_send_now_unsupported",
        `${sendNowAgent === "agy" ? "Agy" : "Codex"} セッションでは「今すぐ送信」は不要です（処理中の発話はそのまま届きます）。`);
      return;
    }
    // 先行する注入の完了待ち（hub が 20 秒で打ち切る）と、chord の前後の確認（約 1.5 秒 + 約 6 秒）が
    // あるので read loop を塞がない。
    void (async () => {
      chatSendDiag(`send-now recv id=${message.id} session=${message.session}`);
      try {
        const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "chat_send_now_result" }>>(
          { type: "chat_send_now", id: message.id, session: message.session,
            ...(message.expectedApiConversationId !== undefined ? { expectedApiConversationId: message.expectedApiConversationId } : {}) }, message.id, 30_000,
        );
        chatSendDiag(`send-now result id=${result.id} status=${result.status}`);
        writer.write({ type: "chat_send_now_result", v, id: result.id, status: result.status,
          ...(result.error !== undefined ? { error: result.error } : {}) });
      } catch (error) {
        chatSendDiag(`send-now failed id=${message.id} error=${String(error).slice(0, 120)}`);
        writeError(writer, v, message.id, "chat_send_now_failed", String(error));
      }
    })();
  },

  question_answer: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    const requestId = randomUUID();
    // hub への送出はここで同期的に済ませる（後続の chat_send / 中断より先に hub へ届く順序を保つ）。応答は
    // 待たずに次の行へ進む: hub は回答キーを打つ前に設問ダイアログの有無を pane で確かめる（question-stale。
    // capture 2 回 + 300ms、負荷時は数秒）ので、await すると read loop が止まり中断キーまで待たされる。
    const reply = ctx.hubRpc<Extract<HubServerMessage, { type: "question_answer_result" }>>(
      { type: "question_answer_submit", id: requestId, session: message.session,
        questionId: message.id, answers: message.answers }, requestId,
      // 複数設問で打鍵と再描画の検証が続いても結果を取りこぼさない。
      20_000,
    );
    ctx.trackBackground((async () => {
      try {
        const result = await reply;
        if (result.status === "accepted") {
          writer.write({ type: "remote_pending_cleared", v, id: message.id,
            session: message.session, kind: "question" });
        } else if (result.status === "dialog_waiting_for_draft") {
          writeError(writer, v, message.id, result.status,
            "端末の下書きを退避するか消してから、回答してください。");
        } else if (result.status === "stale") {
          // 設問は TUI に出ていなかった。回答キーは打っていない（question-stale）。iOS は
          // シートを戻さず、処理中表示を解除して会話内に知らせる。
          writeError(writer, v, message.id, "question_stale",
            "設問が画面に出ていなかったため、回答は送っていません。");
        } else if (result.status === "already_resolved") {
          // 送信失敗（要リトライ）と区別できるコードで返す。iOS はこのコードでは
          // 設問シートを復元しない（他所で回答済みの正常系, question-answer-retry）。
          writeError(writer, v, message.id, "question_already_answered", "この設問は既に回答済みです。");
        } else {
          writeError(writer, v, message.id, "question_answer_failed",
            "設問が見つかりませんでした。時間をおいて再試行してください。");
        }
      } catch (error) {
        writeError(writer, v, message.id, "question_answer_failed", String(error));
      }
    })());
  },

  history_page_request: async (message, ctx) => {
    const { writer, state } = ctx;
    // 読めなかったときは error で返す（iOS は空のページを「履歴なし」と取り違えず、全履歴の取得へ戻る）。
    try {
      const response = await ctx.hubRpc<Extract<HubServerMessage, {
        type: "conversation_history_page_response";
      }>>(
        {
          type: "conversation_history_page_request",
          id: message.id,
          session: message.name,
          limit: message.limit,
          ...(message.beforeStreamId !== undefined ? { beforeStreamId: message.beforeStreamId } : {}),
          ...(message.beforeToolId !== undefined ? { beforeToolId: message.beforeToolId } : {}),
          ...(message.maxBytes !== undefined ? { maxBytes: message.maxBytes } : {}),
          ...(message.allowOmitOversized === true ? { allowOmitOversized: true } : {}),
        },
        message.id,
        message.beforeStreamId === undefined && message.beforeToolId === undefined
          ? LATEST_HISTORY_PAGE_RPC_TIMEOUT_MS : OLDER_HISTORY_PAGE_RPC_TIMEOUT_MS,
      );
      if (response.failed === true) {
        if (response.oversized === true) {
          writeError(writer, state.negotiatedVersion, message.id, "history_page_oversized", "履歴ページの単一行がサイズ上限を超えました。");
        } else {
          writeError(writer, state.negotiatedVersion, message.id, "history_page_failed", "履歴を読み込めませんでした。");
        }
        return;
      }
      writer.write({
        type: "history_page_response",
        v: state.negotiatedVersion,
        id: message.id,
        lines: state.modelFallback === true ? response.lines : response.lines.filter((line) => {
          if (!line.includes(MODEL_FALLBACK_STREAM_ID)) return true;
          const payload = decodeControlMessage(line);
          return payload?.type !== "chat_output" || payload.streamId !== MODEL_FALLBACK_STREAM_ID;
        }),
        hasMore: response.hasMore,
        hostNowMs: response.hostNowMs,
        ...(response.anchorMissing === true ? { anchorMissing: true } : {}),
      });
    } catch (error) {
      try {
        writeError(writer, state.negotiatedVersion, message.id, "history_page_failed", String(error));
      } catch (writeFailure) {
        process.stderr.write(`[tailii-host engine] history_page_response 書込失敗: ${String(writeFailure)}\n`);
      }
    }
  },

  subagent_transcript_request: async (message, ctx) => {
    const { writer } = ctx;
    const activeSession = ctx.activeChatSession.name;
    const session = message.session !== undefined
      ? (activeSession === message.session ? activeSession : null)
      : activeSession;
    let result: Extract<ControlMessage, { type: "subagent_transcript_response" }> = {
      type: "subagent_transcript_response",
      v: PROTOCOL_V2,
      id: message.id,
      nodeId: message.nodeId,
      entries: [],
      omitted: 0,
    };
    if (session !== null) {
      try {
        const response = await ctx.hubRpc<Extract<HubServerMessage, {
          type: "conversation_subagent_transcript_response";
        }>>(
          {
            type: "conversation_subagent_transcript_request",
            id: message.id,
            session,
            nodeId: message.nodeId,
            ...(message.before !== undefined ? { before: message.before } : {}),
          },
          message.id,
          1_500,
        );
        result = response.payload;
      } catch {
        // Hub 不達・対象 tail 不在は空応答にして、iOS の 10 秒待ちを発生させない。
      }
    }
    try {
      writer.write(result);
    } catch (error) {
      process.stderr.write(`[tailii-host engine] subagent_transcript_response 書込失敗: ${String(error)}\n`);
    }
  },

  background_command_stop_request: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    const activeSession = ctx.activeChatSession.name;
    const session = message.session !== undefined
      ? (activeSession === message.session ? activeSession : null)
      : activeSession;
    // 停止は SIGTERM → 猶予（約 3 秒）→ SIGKILL → 確認（約 2 秒）まで待つので read loop を塞がない。
    // lsof（最長 5 秒）を含めても hub 側は 20 秒以内に答える。
    void (async () => {
      let status: BackgroundCommandStopStatus = "not_found";
      let error: string | undefined;
      if (session !== null) {
        try {
          const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "background_command_stop_result" }>>(
            { type: "background_command_stop", id: message.id, session, nodeId: message.nodeId },
            message.id,
            20_000,
          );
          status = result.status;
          error = result.error;
        } catch (failure) {
          // hub 不達・時間切れ。止まったかどうか分からないので、そのまま伝える（英語の例外文は出さない）。
          engineDiag(`background_command_stop hub 失敗 id=${message.id}: ${String(failure)}`);
          status = "failed";
          error = "停止の結果を確認できませんでした。しばらくしてから一覧で状態を確かめてください。";
        }
      }
      engineDiag(`background_command_stop id=${message.id} node=${message.nodeId} status=${status}`);
      try {
        writer.write({
          type: "background_command_stop_response", v, id: message.id, nodeId: message.nodeId, status,
          ...(error !== undefined ? { error } : {}),
        });
      } catch (failure) {
        process.stderr.write(`[tailii-host engine] background_command_stop_response 書込失敗: ${String(failure)}\n`);
      }
    })();
  },

  subagent_control_request: (message, ctx) => {
    // バックグラウンドタスクからのエージェント操作（subagent-control）。キー送信（Claude の全停止は 2 回押しの間を
    // 空ける）と Codex の RPC を待つので read loop を塞がない。hub は 15 秒以内に答える。
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    const activeSession = ctx.activeChatSession.name;
    const session = message.session !== undefined
      ? (activeSession === message.session ? activeSession : null)
      : activeSession;
    void (async () => {
      let status: SubagentControlStatus = "failed";
      let error: string | undefined = "会話を開き直してから、もう一度お試しください。";
      if (session !== null) {
        try {
          const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "subagent_control_result" }>>(
            {
              type: "subagent_control", id: message.id, session, action: message.action,
              ...(message.nodeId !== undefined ? { nodeId: message.nodeId } : {}),
              ...(message.text !== undefined ? { text: message.text } : {}),
            },
            message.id,
            15_000,
          );
          status = result.status;
          error = result.error;
        } catch (failure) {
          engineDiag(`subagent_control hub 失敗 id=${message.id}: ${String(failure)}`);
          status = "failed";
          error = "結果を確認できませんでした。しばらくしてから一覧で状態を確かめてください。";
        }
      }
      engineDiag(`subagent_control id=${message.id} action=${message.action} status=${status}`);
      try {
        writer.write({ type: "subagent_control_response", v, id: message.id, status, ...(error !== undefined ? { error } : {}) });
      } catch (failure) {
        process.stderr.write(`[tailii-host engine] subagent_control_response 書込失敗: ${String(failure)}\n`);
      }
    })();
  },

  background_sync_hints: (message, ctx) => {
    // iOS が engine 張り直しの直後に送る、会話ごとの背景同期の境界（background-sync-hints）。
    ctx.applyBackgroundSyncHints(message.sessions);
  },

  claude_session_list_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    // 会話一覧: claude(jsonl) + codex(rollout) + agy(ACP session/list) をマージし updatedAt 降順で返す（agent-tag）。
    // store 未注入時はその分を空一覧扱い（後方互換 — 会話機能なし）。
    engineDiag(`claude_session_list_request id=${message.id}`);
    const claudeSessions = ctx.claudeSessionStore?.list() ?? [];
    // Codex は rollout から作る（App Server の thread/list は待たない）。thread/list は 100 件で約 1.7 秒
    // かかり、2 ページで時間切れ（2 秒）を越えたり越えなかったりして、成功時と rollout 一覧で並び・
    // 境目の会話が入れ替わっていた（一覧で Codex の会話が出たり消えたりする）。会話一覧は復帰時の
    // 死活確認にも使うので遅いと接続を張り直させる。rollout 一覧の題名・最終メッセージ・更新時刻は
    // App Server と一致する（2026-10-23 実測, 上位 200 件）。
    const generation = (state.codexListRequestGeneration ?? 0) + 1;
    state.codexListRequestGeneration = generation;
    const capability = codexArchiveService(ctx)?.capability(false).catch(() => "unknown" as const);
    const [agyResult, liveResult] = await Promise.allSettled([
      listAgySessionsSafely(ctx.agySessionStore, 3_000),
      ctx.sessionManager.listStrict !== undefined
        ? ctx.sessionManager.listStrict()
        : ctx.sessionManager.list(),
    ]);
    const codexArchiveCapability = await capability;
    const codexSessions = ctx.codexSessionStore?.list() ?? [];
    const listedIds = new Set(codexSessions.map((row) => row.sessionId));
    const membership = await reconcileCodexNormalRows(ctx, listedIds, state.codexListedIds ?? []);
    const uncertainIds = [...membership.uncertain];
    if (state.codexListRequestGeneration === generation) {
      state.codexListedIds = new Set([...listedIds, ...uncertainIds].filter((id) => !membership.archived.has(id)));
    }
    const agySessions = agyResult.status === "fulfilled" ? agyResult.value : [];
    const liveAgyByConversationId = new Map<string, SessionInfo>();
    if (liveResult.status === "fulfilled") {
      for (const info of liveResult.value) {
        if (!info.alive || info.agent !== "agy") continue;
        const cid = info.providerSessionId ?? info.claudeSessionId;
        if (cid !== undefined && cid.length > 0 && !liveAgyByConversationId.has(cid)) {
          liveAgyByConversationId.set(cid, info);
        }
      }
    }
    const enrichedAgySessions = enrichAgyListRows(agySessions, liveAgyByConversationId, ctx);
    const sessions = [...claudeSessions, ...codexSessions.filter((row) => !membership.archived.has(row.sessionId)), ...enrichedAgySessions].sort((lhs, rhs) => {
      const l = lhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      const r = rhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      if (l !== r) return r - l;
      return lhs.sessionId < rhs.sessionId ? -1 : lhs.sessionId > rhs.sessionId ? 1 : 0;
    });
    // live-pill: 生存セッションを 1 回だけ列挙し、会話 id + agent で各行へ join する。
    // 失敗時は生存状態を注記せず、`liveSessionsResolved` も載せない（嘘の「全停止」を出さない）。
    let annotated = sessions;
    let liveResolved = false;
    if (liveResult.status === "fulfilled") {
      const live = liveResult.value;
      const index = buildLiveSessionIndex(
        live, (name) => ctx.metadataStore?.get(name)?.createdAt ?? null,
      );
      annotated = annotateLiveSessions(sessions, index);
      liveResolved = true;
      engineDiag(`claude_session_list live join count=${index.size}`);
      // peer-live: Tailii 管理外の生存 CLI（Mac の端末 / `claude remote-control`）が掴んでいる会話を
      // 注記する（`~/.claude/sessions` の登録簿）。開くと第 2 インスタンスが並走するため iOS が確認を挟む。
      // 生存 join が失敗した応答には付けない（Tailii 自身の pane を外部と誤認しない）。
      try {
        const peers = listPeerSessions();
        annotated = annotatePeerSessions(annotated, peers);
        engineDiag(`claude_session_list peer join count=${peers.length}`);
      } catch (error) {
        engineDiag(`claude_session_list peer join 失敗: ${String(error)}`);
      }
    } else {
      engineDiag(`claude_session_list live join 失敗: ${String(liveResult.reason)}`);
    }
    // 端末一覧を取れなくても、停止中の API 作業は台帳から判定する。生存中は実際の経路を優先する。
    const ledger = new ApiAgentLedgerStore();
    annotated = annotated.map((row) => {
      if ((row.agent ?? "claude") !== "claude" || (row.liveSessionName !== undefined && row.executionRoute !== "api")) return row;
      const info = ledger.conversationInfo(row.sessionId);
      const api = row.executionRoute === "api" || (row.liveSessionName === undefined && info?.route === "api");
      if (!api) return row;
      const title = row.hasProviderTitle !== true ? info?.title : undefined;
      return { ...row, executionRoute: "api" as const, ...(title === undefined ? {} : { title }) };
    });
    annotated = annotateTaskIds(ctx, annotated, (row) => ({ conversationId: row.sessionId }));
    engineDiag(
      `claude_session_list_response id=${message.id} count=${sessions.length} liveResolved=${liveResolved}`,
    );
    try {
      writer.write({
        type: "claude_session_list_response", v, id: message.id, claudeSessions: annotated,
        ...(liveResolved ? { liveSessionsResolved: true } : {}),
        // 既存の会話を開くとき（session_start の peerCheck）に他所の同じ会話を確かめる host（peer-takeover）。
        peerCheckOnOpen: true,
        ...(codexArchiveCapability === undefined ? {} : { codexArchiveCapability }),
        ...(uncertainIds.length === 0 ? {} : { codexArchiveUncertainIDs: uncertainIds }),
      });
    } catch (error) {
      process.stderr.write(
        `[tailii-host engine] claude_session_list_response 書込失敗: ${String(error)}\n`,
      );
    }
  },

  peer_session_list_request: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    // 同じマシンで生きている Claude Code セッション（`@名前` 指名 / SendMessage の宛先, peer-sessions）。
    // 登録簿が読めなければ空一覧（エラーにしない）。
    let peers: { name: string; cwd: string; sessionId: string; status?: string; bridged?: boolean }[] = [];
    try {
      peers = listPeerSessions().map((peer) => ({
        name: peer.name,
        cwd: peer.cwd,
        sessionId: peer.sessionId,
        ...(peer.status !== null ? { status: peer.status } : {}),
        ...(peer.bridged ? { bridged: true } : {}),
      }));
    } catch (error) {
      engineDiag(`peer_session_list 登録簿の読取失敗（空一覧で応答）: ${String(error)}`);
    }
    engineDiag(`peer_session_list_response id=${message.id} count=${peers.length}`);
    try {
      writer.write({ type: "peer_session_list_response", v, id: message.id, peers });
    } catch (error) {
      process.stderr.write(`[tailii-host engine] peer_session_list_response 書込失敗: ${String(error)}\n`);
    }
  },

  codex_thread_title_set: async (message, ctx) => {
    const { writer, state, codexAppServer } = ctx;
    const v = state.negotiatedVersion;
    if (codexAppServer === null) {
      writer.write({
        type: "codex_thread_title_set_result",
        v,
        id: message.id,
        ok: false,
        error: "Codex App Server is unavailable",
      });
      return;
    }
    const store = ctx.codexSessionStore;
    const lock = store === null ? undefined : acquireCodexArchiveLock("shared", store.codexHome);
    try {
      const presence = store?.archivePresence(message.threadId);
      // タスクは初回送信の前（rollout 未作成）にタイトルを付ける。
      if (lock === null || presence === "archived" || presence === "unknown") {
        throw new Error("会話の状態を再取得してください。");
      }
      await codexAppServer.setThreadName(message.threadId, message.title);
      writer.write({
        type: "codex_thread_title_set_result",
        v,
        id: message.id,
        ok: true,
        error: null,
      });
    } catch (error) {
      writer.write({
        type: "codex_thread_title_set_result",
        v,
        id: message.id,
        ok: false,
        error: String(error),
      });
    } finally {
      lock?.release();
    }
  },

  conversation_delete: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    engineDiag(`conversation_delete id=${message.id} agent=${message.agent} sessionId=${message.sessionId}`);
    // セッション終了とプロセスの終了待ち（最大 5 秒）を含むので read loop を塞がない
    // （await すると後続の chat_send / image_fetch_request がその間待たされる）。チャネル断でも
    // kill から削除までを打ち切らないよう engine の終了待ち（background）へ載せる。
    ctx.trackBackground((async () => {
      const lock = acquireTakeoverLock(message.sessionId);
      const service = message.agent === "codex" ? codexArchiveService(ctx) : undefined;
      const archiveLock = service === undefined ? undefined : acquireCodexArchiveLock("exclusive", service.store.codexHome);
      if (lock === null || archiveLock === null) {
        lock?.release();
        archiveLock?.release();
        writer.write({ type: "conversation_delete_result", v, id: message.id, ok: false, error: "対象の会話は別の操作で使用中です。" });
        return;
      }
      try {
        let error: string | null;
        let archiveDeleteAborted = false;
        const verify = async (): Promise<void> => {
          if (guard === undefined) return;
          try { await guard.verify(); }
          catch (error) {
            archiveDeleteAborted = true;
            throw error;
          }
        };
        let guard: Awaited<ReturnType<NonNullable<ReturnType<typeof codexArchiveService>>["captureActiveHistory"]>> | undefined;
        // 会話の作業フォルダ（worktree の後片付け用）。消す前に控える（消した後は一覧から引けない）。
        const conversationCwds = conversationCwdsOf(ctx, message.agent, message.sessionId);
        const killedWorktrees: WorktreeResponseFields[] = [];
        try {
          if (service !== undefined) {
            try {
              guard = message.archiveDeleteToken === undefined ? await service.captureActiveHistory(message.sessionId)
                : consumeCodexDeletePreparation(message.sessionId, message.archiveDeleteToken);
              if (guard === undefined) throw new Error("delete preparation expired");
              await verify();
            } catch (error) {
              archiveDeleteAborted = true;
              throw error;
            }
          }
          error = await deleteConversation({
            sessionId: message.sessionId,
            agent: message.agent,
            listSessions: () => ctx.sessionManager.list(),
            killSession: async (name) => {
              await verify();
              // Codex の worktree は履歴の削除が確認できるまでは片付けない。
              const cwd = message.agent === "codex" ? ctx.metadataStore?.get(name)?.cwd : undefined;
              if (cwd !== undefined && !conversationCwds.includes(cwd)) conversationCwds.push(cwd);
              const worktree = await killSessionForUser(ctx, name, {
                tailiiWorktreesOnly: true, keepWorktree: message.agent === "codex",
              });
              if (worktree !== null) killedWorktrees.push(worktree);
              return worktree;
            },
            paneProcessIds: (name) => ctx.sessionManager.agentProcessIds?.(name) ?? Promise.resolve(null),
            claudeSessionsDir: defaultClaudeSessionsDir(),
            deleteClaude: ctx.claudeSessionStore === null
              ? null
              : (sessionId) => ctx.claudeSessionStore!.deleteConversation(sessionId),
            deleteCodex: ctx.codexAppServer === null
              ? null
              : (threadId) => ctx.codexAppServer!.deleteThread(threadId, verify, guard === undefined ? undefined : () => {
                const same = guard?.sameHistory() === true;
                if (!same) archiveDeleteAborted = true;
                return same;
              }),
            log: engineDiag,
          });
        } catch (thrown) {
          // 生の例外（tmux / App Server の英語メッセージ等）は利用者へ出さず診断ログにだけ残す。
          engineDiag(`conversation_delete 失敗 id=${message.id}: ${String(thrown)}`);
          error = CONVERSATION_DELETE_MESSAGES.failed;
        }
        if (archiveDeleteAborted) error = CODEX_DELETE_ARCHIVE_ABORTED;
        let worktree: WorktreeResponseFields | null = null;
        if (error === null) {
          if (message.agent === "codex") {
            state.codexListedIds?.delete(message.sessionId);
            const snapshot = state.codexSearchSnapshot;
            if (snapshot !== undefined) snapshot.results = snapshot.results.filter((row) => row.sessionId !== message.sessionId);
          }
          await removeConversationReviewCards(message.sessionId, ctx);
          try {
            worktree = await settleConversationWorktree(ctx, conversationCwds, killedWorktrees);
          } catch (thrown) {
            // 後片付けは fail-open。削除の成功を覆さない。
            engineDiag(`conversation_delete worktree 後片付け失敗 id=${message.id}: ${String(thrown)}`);
          }
        }
        engineDiag(`conversation_delete_result id=${message.id} ok=${error === null}${error !== null ? ` error=${error}` : ""}`);
        try {
          writer.write({
            type: "conversation_delete_result", v, id: message.id, ok: error === null, error,
            ...(archiveDeleteAborted ? { archiveDeleteAborted: true } : {}),
            ...(worktree !== null ? worktree : {}),
          });
        } catch (writeFailure) {
          process.stderr.write(`[tailii-host engine] conversation_delete_result 書込失敗: ${String(writeFailure)}\n`);
        }
      } finally {
        archiveLock?.release();
        lock.release();
      }
    })());
  },

  session_search_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    state.sessionSearchAbort?.abort();
    const controller = new AbortController();
    state.sessionSearchAbort = controller;
    engineDiag(`session_search_request id=${message.id}`);
    try {
      // 同じ条件の更新では、所在の再照合が終わるまで直前の一致を保持する。
      const scope = JSON.stringify([message.query.trim(), message.limit, message.agents, message.cwd, message.executionRoute]);
      const prior = state.codexSearchSnapshot?.scope === scope ? state.codexSearchSnapshot.results : [];
      writer.write({ type: "session_search_response", v, id: message.id, results: prior, complete: false, supportsFilters: true, supportsExecutionRouteFilter: true });
      const stores = [ctx.claudeSessionStore, ctx.codexSessionStore].filter((store) => store !== null);
      const ledger = new ApiAgentLedgerStore();
      let liveIndex = buildLiveSessionIndex([], () => null);
      if (message.query.trim() && message.agents?.length !== 0) {
        try {
          liveIndex = buildLiveSessionIndex(await ctx.sessionManager.list(), (name) => ctx.metadataStore?.get(name)?.createdAt ?? null);
        } catch (error) {
          engineDiag(`session_search live join 失敗（台帳から判定）: ${String(error)}`);
        }
      }
      const retain = (results: SessionSearchResult[], previous: SessionSearchResult[]): SessionSearchResult[] => {
        const ids = new Set(results.filter((row) => row.agent === "codex").map((row) => row.sessionId));
        return [...results, ...previous.filter((row) => !ids.has(row.sessionId))];
      };
      const response = await searchSessions(stores, message.query, {
        limit: message.limit,
        agents: message.agents,
        cwd: message.cwd,
        executionRoute: message.executionRoute,
        resolveExecutionRoute: (info) => {
          const live = liveSessionFor(liveIndex, info.sessionId, info.agent);
          if (live !== undefined) return live.executionRoute ?? "terminal";
          return (info.agent ?? "claude").toLowerCase() === "claude" ? ledger.routeOf(info.sessionId) ?? undefined : undefined;
        },
        signal: controller.signal,
        onProgress: (results) => {
          writer.write({ type: "session_search_response", v, id: message.id, results: retain(results, prior), complete: false, supportsFilters: true, supportsExecutionRouteFilter: true });
        },
      });
      const listed = new Set(response.results.filter((row) => row.agent === "codex").map((row) => row.sessionId));
      const membership = await reconcileCodexNormalRows(ctx, listed, prior.map((row) => row.sessionId));
      if (controller.signal.aborted) return;
      const results = retain(response.results.filter((row) => row.agent !== "codex" || !membership.archived.has(row.sessionId)),
        prior.filter((row) => membership.uncertain.has(row.sessionId)));
      state.codexSearchSnapshot = { scope, results: results.filter((row) => row.agent === "codex") };
      engineDiag(`session_search_response id=${message.id} count=${results.length} scanned=${response.stats.scannedFiles}`);
      writer.write({ type: "session_search_response", v, id: message.id, results, supportsFilters: true, supportsExecutionRouteFilter: true });
    } catch (error) {
      if (!controller.signal.aborted) {
        process.stderr.write(`[tailii-host engine] session_search 失敗: ${String(error)}\n`);
        writeError(writer, v, message.id, "session_search_failed", "本文を検索できませんでした。もう一度お試しください。");
      }
    } finally {
      if (state.sessionSearchAbort === controller) delete state.sessionSearchAbort;
    }
  },

  image_fetch_request: (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    // 原本オンデマンド分割配信。index 逆引きし、分割 image_fetch_response を順に書く。
    if (ctx.imageService === null) {
      // 未注入時は画像を扱わない（後方互換）。要求元が沈黙で待たないよう error を返す。
      writeError(writer, v, message.id, "image_not_found", "画像機能は無効です。");
      return;
    }
    // 表示サイズの指定があれば縮めたものを送る（image-fetch-display）。縮小（sips）の間も
    // read loop を止めないよう非同期にする（応答は行単位で書くので他の応答と混ざらない）。
    const imageService = ctx.imageService;
    void (async () => {
      let responses: ControlMessage[];
      try {
        responses = await imageService.fetch(message.id, message.maxPixelSize);
      } catch (error) {
        writeError(writer, v, message.id, "image_not_found", `画像を読み込めませんでした: ${String(error)}`);
        return;
      }
      for (const response of responses) {
        try {
          writer.write(response);
        } catch (error) {
          process.stderr.write(
            `[tailii-host engine] image_fetch_response 書込失敗: ${String(error)}\n`,
          );
          break;
        }
      }
    })();
  },
};

/** 通常走査の表示は保ち、保存先が変わった候補だけ RPC と突き合わせる。 */
async function reconcileCodexNormalRows(
  ctx: HandlerContext,
  listed: ReadonlySet<string>,
  previous: Iterable<string>,
): Promise<{ uncertain: Set<string>; archived: Set<string> }> {
  const uncertain = new Set<string>();
  const archived = new Set<string>();
  const store = ctx.codexSessionStore;
  const service = codexArchiveService(ctx);
  if (store === null || service === undefined) return { uncertain, archived };
  const candidates = new Set([...listed, ...previous]);
  if (candidates.size === 0) return { uncertain, archived };
  let files: ReturnType<typeof store.archiveInventory>["files"];
  try { files = store.archiveInventory().files; }
  catch {
    for (const id of candidates) uncertain.add(id);
    return { uncertain, archived };
  }
  const activeFiles = new Set(files.filter((file) => file.side === "active").map((file) => file.id));
  const archiveFiles = new Set(files.filter((file) => file.side === "archived").map((file) => file.id));
  const reconcile: string[] = [];
  for (const id of candidates) {
    if (activeFiles.has(id) && archiveFiles.has(id)) uncertain.add(id);
    else if (archiveFiles.has(id)) reconcile.push(id);
    else if (!activeFiles.has(id)) uncertain.add(id);
  }
  // 消失やファイル所在だけではアーカイブと断定しない。負荷を抑えて少数ずつ照合する。
  for (let i = 0; i < reconcile.length; i += 8) {
    await Promise.all(reconcile.slice(i, i + 8).map(async (id) => {
      if (await service.locate(id) === "archived") archived.add(id);
      else uncertain.add(id);
    }));
  }
  return { uncertain, archived };
}

/**
 * 会話一覧から会話の作業フォルダを引く（見つからなければ空）。途中で作業フォルダを変えた会話は、始めたフォルダも添える
 * （session-workdir-change。Tailii のワークツリーで始めて出た会話を消したら、元のワークツリーも片付けの対象にする）。
 */
function conversationCwdsOf(ctx: HandlerContext, agent: "claude" | "codex", sessionId: string): string[] {
  try {
    const sessions = agent === "codex"
      ? ctx.codexSessionStore?.list(undefined, Number.MAX_SAFE_INTEGER) ?? []
      : ctx.claudeSessionStore?.list() ?? [];
    const cwd = sessions.find((info) => info.sessionId === sessionId)?.cwd ?? null;
    const started = agent === "codex"
      ? [ctx.codexSessionStore?.startedCwd(sessionId) ?? null]
      : ctx.claudeSessionStore?.startedCwds(sessionId) ?? [];
    const cwds = [cwd, ...started].filter((value): value is string => value !== null && value.length > 0);
    return [...new Set(cwds)];
  } catch {
    return [];
  }
}

/**
 * 会話の完全削除の後片付け（worktree）。終了時に既に消せていればそれを返し、そうでなければ
 * 会話の作業フォルダ（または終了したセッションの worktree）を、もう使うものが無いかで判定し直す。
 */
async function settleConversationWorktree(
  ctx: HandlerContext,
  conversationCwds: readonly string[],
  killed: readonly WorktreeResponseFields[],
): Promise<WorktreeResponseFields | null> {
  const removedOnKill = killed.find((fields) => fields.worktreeRemoved === true);
  const cwds = conversationCwds.length > 0 ? conversationCwds : (killed[0]?.worktreePath !== undefined ? [killed[0].worktreePath] : []);
  // 今のフォルダと始めたフォルダを順に判定する（終了時に消せたものは除く）。応答に載せられる worktree は 1 つなので、
  // 利用者の判断が要るもの（変更あり）を優先し、無ければ消したもの。
  const settled: WorktreeResponseFields[] = removedOnKill !== undefined
    ? [{ worktreePath: removedOnKill.worktreePath, worktreeRemoved: true }] : [];
  for (const cwd of cwds) {
    if (removedOnKill !== undefined && isSameOrInsidePath(cwd, removedOnKill.worktreePath)) continue;
    const result = await settleWorktreeAfterConversationDelete(ctx, cwd);
    if (result !== null) settled.push(result);
  }
  return settled.find((fields) => fields.worktreeDirty === true) ?? settled[0] ?? null;
}

function isSameOrInsidePath(cwd: string, base: string | undefined): boolean {
  if (base === undefined) return false;
  return cwd === base || cwd.startsWith(`${base}/`);
}

async function listAgySessionsSafely(
  store: AgySessionStoreLike | null | undefined,
  timeoutMs: number,
): Promise<ClaudeSessionInfo[]> {
  if (store == null) return [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const work = Promise.resolve()
    .then(() => store.list())
    .catch((error: unknown) => {
      engineDiag(`claude_session_list agy 取得失敗（空配列へフォールバック）: ${String(error)}`);
      return [] as ClaudeSessionInfo[];
    });
  try {
    const timeoutPromise = new Promise<ClaudeSessionInfo[]>((resolve) => {
      timer = setTimeout(() => resolve([]), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function enrichAgyListRows(
  rows: readonly ClaudeSessionInfo[],
  liveAgyByConversationId: ReadonlyMap<string, SessionInfo>,
  ctx: HandlerContext,
): ClaudeSessionInfo[] {
  if (rows.length === 0) return [];
  return rows.map((row) => {
    const live = liveAgyByConversationId.get(row.sessionId);
    const meta = ctx.metadataStore?.findByProviderSessionId("agy", row.sessionId) ?? null;
    const rawLiveTitle = live?.displayTitle;
    const normalizedLiveTitle =
      typeof rawLiveTitle === "string" ? normalizeAgyTitle(rawLiveTitle) : "";
    const rawMetaTitle = meta?.title;
    const normalizedMetaTitle =
      typeof rawMetaTitle === "string" ? normalizeAgyTitle(rawMetaTitle) : "";
    const resolvedTitle =
      normalizedLiveTitle.length > 0
        ? normalizedLiveTitle
        : row.hasProviderTitle !== true && normalizedMetaTitle.length > 0
          ? normalizedMetaTitle
          : null;
    const liveUpdatedAt = live?.updatedAt ?? meta?.updatedAt;
    const mergedUpdatedAt =
      liveUpdatedAt !== undefined
        ? Math.max(row.updatedAt ?? 0, liveUpdatedAt)
        : row.updatedAt;
    return {
      ...row,
      agent: "agy" as const,
      ...(resolvedTitle !== null ? { title: resolvedTitle, hasProviderTitle: true } : {}),
      ...(mergedUpdatedAt !== undefined && mergedUpdatedAt > 0 ? { updatedAt: mergedUpdatedAt } : {}),
    };
  });
}
