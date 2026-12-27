import { decodeCodexConfirmedPermissions, type CodexConfirmedPermissions } from "../protocol/codexConfirmedPermissions.js";
import {
  isReviewCardsReply, isReviewCardsRequest, type ReviewCardsAutoChanged, type ReviewCardsChanged, type ReviewCardsReply,
  type ReviewCardsRequestMessage,
} from "../protocol/reviewCardsMessages.js";
import type { OpsApprovalRequest, OpsApprovalResponse } from "../ops/approvalWire.js";
import type { GitMergeCheckResult } from "../protocol.js";
import type { TailiiBotContextResult, TailiiBotRequest, TailiiBotResult } from "../tailiiBot/types.js";
import type { TaskExecutionBotContext } from "../tailiiBot/runtime.js";
import type { CodexThreadStartOptions } from "../codex/codexAppServer.js";
import { decodeCodexReasoningSummary } from "../codex/codexReasoningSummarySettings.js";
// hubProtocol.ts
// tailii (TS host) — Hub と engine の間だけで使う内部 NDJSON プロトコル。

import { claudePromptId, type EngineRelayMessage, type SessionProcessingMessage } from "./engineRelaySocket.js";
import { PUSH_KINDS, type PushKind } from "../push/pushEnvelope.js";
import {
  isBackgroundCommandStopStatus,
  isSubagentControlAction,
  isSubagentControlStatus,
  type BackgroundCommandStopStatus,
  type SubagentControlAction,
  type SubagentControlStatus,
  type AgyModeInfo,
  type AgyModelInfo,
  type AgyTurnImage,
  type ClaudeSessionInfo,
  type CodexCollaborationMode,
  type CodexGoalAction,
  type CodexGoalInfo,
  type ControlMessage,
  type QuestionAnswer,
  type QuestionPromptQuestion,
  type SlashCommandInfo,
  type ApiAgentConfig,
  type ApiAgentErrorCode,
  type ApiDelegateJobRequest,
  type ApiDelegateJobResponse,
  type ApiUsageCredentials,
} from "../protocol.js";
import { decodeApiUsageCredentials, jobKeySources } from "../protocol/apiUsageCredentials.js";
import type { ApiDelegateHostKeys } from "../services/apiDelegateHostKeys.js";
import { decodeControlMessageRecord } from "../protocol/decode.js";
import { wireObject } from "../protocol/encode.js";
import { API_AGENT_ERROR_MESSAGES, parseApiAgentConfig } from "../apiAgent/config.js";
import { TASK_RESPONSE_TYPES, type TaskQueueRequest, type TaskQueueResponse } from "../protocol/taskMessages.js";

/**
 * 作業フォルダの変更の押さえ（workdir_change_begin）の期限（session-workdir-change）。最後の手当て: engine は成功・失敗・
 * 時間切れのどれでも end を送り、engine が切れれば hub は切断で放すので、期限に頼るのは engine が end を送れずに接続
 * だけ残ったときだけ。engine が押さえる最長（押さえの依頼 3 秒 + Codex の変更の依頼 30 秒 + 記録の通知 3 秒）を少し
 * 超える長さ。押さえの間に届いた送信はこの間待たされるので、待つ側の期限はこれを足した長さにする。
 */
export const WORKDIR_CHANGE_LEASE_MS = 40_000;
export const PANE_CONTROL_FRAME_TTL_MS = 30_000;
export const PANE_CONTROL_LEASE_MS = 6_000;

export interface TaskSessionIndex {
  names: [string, string][];
  conversationIds: [string, string][];
  codexSandboxScopes?: [string, "work" | "review"][];
}

export type AuthControlRequest = Extract<
  ControlMessage,
  {
    type:
      | "auth_status_request"
      | "auth_flow_start_request"
      | "auth_flow_submit_request"
      | "auth_flow_cancel_request"
      | "auth_mcp_logout_request";
  }
>;

export type AuthControlResponse = Extract<
  ControlMessage,
  {
    type:
      | "auth_status_response"
      | "auth_flow_start_response"
      | "auth_flow_submit_response"
      | "auth_flow_cancel_response"
      | "auth_mcp_logout_response"
      | "error";
  }
>;

export type AuthControlEvent = Extract<ControlMessage, { type: "auth_flow_event" }>;

const AUTH_CONTROL_REQUEST_TYPES = new Set<string>([
  "auth_status_request",
  "auth_flow_start_request",
  "auth_flow_submit_request",
  "auth_flow_cancel_request",
  "auth_mcp_logout_request",
]);

const AUTH_CONTROL_RESPONSE_TYPES = new Set<string>([
  "auth_status_response",
  "auth_flow_start_response",
  "auth_flow_submit_response",
  "auth_flow_cancel_response",
  "auth_mcp_logout_response",
  "error",
]);

export type HubClientMessage =
  | { type: "api_delegate_job"; id: string; payload: ApiDelegateJobRequest }
  | { type: "api_delegate_job_keys"; id: string; sources?: ApiUsageCredentials }
  | { type: "auth_control"; id: string; payload: AuthControlRequest }
  | { type: "codex_archive_group_check"; id: string; threadIds: string[] }
  | { type: "review_cards_app_request"; id: string; payload: ReviewCardsRequestMessage }
  | { type: "review_cards_conversation_deleted"; id: string; conversationId: string }
  | { type: "ops_approval_control"; id: string; payload: OpsApprovalRequest }
  | { type: "tailii_bot_control"; id: string; payload: TailiiBotRequest }
  | { type: "tailii_bot_context"; id: string; projectPath: string; taskId?: string; missionId?: string }
  | { type: "task_execution_bot_context"; id: string; token: string; session: string }
  | { type: "hub_hello" }
  | { type: "codex_thread_start"; id: string; session?: string; options: CodexThreadStartOptions }
  | { type: "codex_thread_start_recover"; id: string; session: string; threadId: string }
  | { type: "git_merge_busy"; id: string; path: string; target: string }
  | { type: "git_merge_check"; id: string; path: string; target?: string }
  | { type: "task_queue_request"; id: string; origin?: "command" | "bot"; payload: TaskQueueRequest }
  | { type: "task_queue_watch"; enabled: boolean }
  | { type: "codex_bootstrap_permissions"; session: string; threadId: string; snapshot: CodexConfirmedPermissions }
  | { type: "conversation_subscribe"; session: string; afterSeq?: number; newerThanMs?: number; preview?: boolean; taskForeground?: true }
  | { type: "conversation_unsubscribe"; session: string }
  | { type: "claude_session_copied"; session: string; previousId: string; sessionId: string; createdAt: number }
  | { type: "session_retire"; session: string }
  | { type: "conversation_subagent_transcript_request"; id: string; session: string; nodeId: string; before?: number }
  /** バックグラウンドタスク一覧からの背景コマンドの停止（nodeId = taskId）。 */
  | { type: "background_command_stop"; id: string; session: string; nodeId: string }
  | { type: "subagent_control"; id: string; session: string; action: SubagentControlAction; nodeId?: string; text?: string }
  /** 会話履歴のページ取得（history-page）。before* の行より前の最後の limit 行ぶん。 */
  | {
      type: "conversation_history_page_request";
      id: string;
      session: string;
      beforeStreamId?: string;
      beforeToolId?: string;
      limit: number;
      maxBytes?: number;
      /** 単一ユニットが maxBytes を超える場合、識別子・状態属性を保持した省略表現へ変換してページ継続を許可する。 */
      allowOmitOversized?: boolean;
    }
  | { type: "hub_state_request"; id: string; session: string }
  | { type: "conversation_mcp_skills_request"; id: string; session: string }
  | { type: "presence_request"; id: string; session: string }
  /**
   * 在席の申告（engine→hub, push v1）。iOS の `client_presence` を中継する。hub は接続ごとに
   * `{deviceId, state}` を持ち、push の在席判定に使う。hub 再接続時は engine が最新値を送り直す。
   */
  | { type: "client_presence"; deviceId: string; state: "foreground" | "background" }
  /** hub の `presence_ping` に iOS が応えた（engine→hub）。 */
  | { type: "presence_pong"; id: string }
  /**
   * 通知の送信依頼（hook→hub, push v1）。`presence_request` と同じ短命接続。hub は受理を即答し、
   * 在席判定・送信は自分の dispatcher で行う。
   */
  | { type: "push_request"; id: string; event: HubPushEvent }
  /** 端末登録・解除の中継（engine→hub, push v1）。端末記録を書くのは hub だけ。payload は iOS の push_register そのまま。 */
  | { type: "push_device_register"; id: string; payload: Extract<ControlMessage, { type: "push_register" }> }
  | { type: "push_device_unregister"; id: string; deviceId: string }
  | { type: "question_answer_submit"; id: string; session: string; questionId: string; answers: QuestionAnswer[] }
  | { type: "input_claim"; id: string; session: string; clientMessageId: string }
  | {
      type: "codex_turn_submit";
      id: string;
      session: string;
      text: string;
      clientUserMessageId: string;
      opsNormalTurn?: true;
      /** 承認なしの実行設定を許可している間の ops の送信。承認の方針と sandbox を通常へ強制しない。 */
      opsAllowBypass?: true;
      opsRuntimeToken?: string;
      expectedConversationId?: string;
      expectedCwd?: string;
      reviewFeedback?: boolean;
      effort: string | null;
      approvalPolicy: "untrusted" | "on-request" | "never" | null;
      /** 省略はスレッドの権限を維持し、null は Codex 設定を読み直す。 */
      sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null;
      taskSandboxOverride?: true;
      taskExecutionSandbox?: true;
      validateTaskEffort?: true;
      cliSandboxPolicy?: true;
      threadId: string;
      cwd: string;
      explicitRetry?: boolean;
      /** collaboration mode（codex-plan-mode）。省略 / null は旧 engine からの turn（従来どおり指定なし）。 */
      collaborationMode?: CodexCollaborationMode | null;
    }
  | { type: "codex_turn_interrupt"; id: string; session: string }
  /**
   * API 作業（api-agent）。engine が会話の作成・設定変更・中断を hub へ頼む。ターンの所有者は hub の
   * ApiAgentManager（発話は通常の chat_send → chatInjector から入る）。キーの値は載せない。
   */
  | { type: "api_agent_open"; id: string; session: string; conversationId: string; cwd: string; config: ApiAgentConfig; resume: boolean; title?: string }
  | { type: "api_agent_configure"; id: string; session: string; config: ApiAgentConfig; expectedConversationId?: string }
  | { type: "api_agent_interrupt"; id: string; session: string; expectedConversationId?: string }
  /** 元へ戻すために閉じる（実行中なら閉じない）。結果は api_agent_result（error: turn_running / not_open）。 */
  | { type: "api_agent_close"; id: string; session: string; expectedConversationId?: string }
  /**
   * 作業フォルダの変更（engine→hub, session-workdir-change）。hub はターンが動いていないときだけ会話ログを移し、
   * API 作業が持つ cwd を新しい値にする。記録（metadata）と `pc:cwd` は engine が成功の後に session_cwd_set で頼む。
   * 結果は api_agent_relocate_result。`fromCwd` は記録上の cwd（会話ログを探す手がかり）。
   */
  | { type: "api_agent_relocate"; id: string; session: string; conversationId: string; fromCwd: string; cwd: string }
  | {
      type: "agy_session_open";
      id: string;
      session: string;
      cwd: string;
      providerSessionId?: string;
      model?: string;
      /** 開いた直後に切り替えるモード（ACP の modeId）。いまのモードと同じなら何もしない。 */
      mode?: string;
      /** 開いた直後に切り替える工数（ACP の thought_level）。いまの工数と同じなら何もしない。 */
      effort?: string;
    }
  | {
      type: "agy_turn_submit";
      id: string;
      session: string;
      text: string;
      clientUserMessageId?: string;
      images?: AgyTurnImage[];
      /** hub の中だけで付ける（取り込みの依頼を、確認した会話と作業フォルダへだけ届ける）。 */
      expectedConversationId?: string;
      expectedCwd?: string;
    }
  | { type: "agy_turn_interrupt"; id?: string; session: string }
  | { type: "agy_model_list"; id: string; session: string }
  | { type: "agy_model_set"; id: string; session: string; modelId: string }
  | { type: "agy_mode_set"; id: string; session: string; modeId: string }
  | { type: "agy_effort_set"; id: string; session: string; effort: string }
  | { type: "agy_session_list"; id: string }
  | { type: "agy_open_sessions"; id: string }
  /** Codex thread の目標操作（engine→hub, codex-goal）。hub 所有の App Server 接続で `thread/goal/*` を実行する。 */
  | {
      type: "codex_goal_submit";
      id: string;
      session: string;
      threadId: string;
      cwd: string;
      action: CodexGoalAction;
      objective?: string;
      status?: string;
      tokenBudget?: number;
    }
  /**
   * Codex thread の作業フォルダの変更（engine→hub, session-workdir-change）。hub 所有の App Server 接続で
   * `thread/settings/update` の `cwd` を送り、適用の通知を待つ。`cwd` は記録上の作業フォルダ（thread を開くときに使う）、
   * `targetCwd` は移す先（engine が実在するフォルダの実体パスか確かめ済み）。結果は codex_cwd_result。
   */
  | { type: "codex_cwd_submit"; id: string; session: string; threadId: string; cwd: string; targetCwd: string; expectedCwd?: string }
  | {
      type: "chat_send"; id: string; session: string; clientMessageId: string; text: string; opsNormalTurn?: true; opsExpectedPermissionMode?: string; opsRuntimeToken?: string;
      expectedConversationId?: string;
      expectedExecutionRoute?: "api" | "terminal";
      expectedCwd?: string;
      reviewFeedback?: boolean;
      explicitRetry?: boolean;
      /**
       * 利用者が「この設問に答えずに送る」と決めた送信（chat-cancel-choice）。未回答の設問がこの id の
       * ときだけ保留を解き、設問を Esc で閉じてから注入する。旧 engine は付けない（従来どおり保留）。
       */
      cancelQuestionId?: string;
    }
  | { type: "pending_message_delete"; id: string; session: string; clientMessageId: string; kind: "chat" | "codex" }
  /** Claude 発話・Codex turn の受理記録の照会。送信は登録しない。 */
  | { type: "chat_receipt_query"; id: string; session: string; clientMessageId: string; watchPendingMessage?: boolean }
  /** CLI のキューに溜まっている発話を今すぐ届ける（engine→hub, chat-send-now）。 */
  | { type: "chat_send_now"; id: string; session: string; expectedApiConversationId?: string }
  | { type: "runtime_claim"; id: string; session: string }
  | { type: "runtime_claim_release"; session: string }
  | { type: "session_preview_watch"; enabled: boolean }
  /**
   * 会話の作業フォルダが変わった（engine→hub, session-workdir-change）。hub は記録（metadata）を合わせ、
   * 購読者へ `pc:cwd` を配る（同じ値を続けて配らない）。結果は session_cwd_set_result。
   */
  | { type: "session_cwd_set"; id: string; session: string; cwd: string; expectedConversationId?: string }
  /**
   * 作業フォルダの変更の排他（engine→hub, session-workdir-change）。hub は 1 回の処理の中で、同じ会話の変更の進行中・
   * ターンの実行中・設問や承認の待ち・送信待ち・打ち込み中・始まりかけの Codex のターンを確かめ、どれも無ければ
   * 会話を押さえる（押さえている間は送信・今すぐ送信・Codex のターンの開始を待たせる）。結果は
   * workdir_change_begin_result。終わったら workdir_change_end で放す（放さずに切れても期限か切断で放す）。
   * `token` は engine が作る。依頼が engine 側で時間切れになっても engine はこの token で end を送るので、hub は
   * 「end が先に届いた token の begin」には与えない（押さえが宙に浮いて送信を止め続けない）。
   */
  | { type: "workdir_change_begin"; id: string; session: string; token: string; routeSwitch?: true }
  | { type: "workdir_change_end"; session: string; token: string }
  /**
   * 会話の端末を Web クライアントのターミナルで開いている（`tailii-host terminal` → hub, web-terminal 8.7）。この接続が
   * 切れるまで続く。hub は書きかけの文を消さないよう打ち込みを待ち、打ち込む間は端末の側の打鍵を待たせる。
   * `idleMs` は最後に打ってからの時間（打っていなければ省略）。旧 hub は知らない種類として捨てる。
   */
  | { type: "terminal_hold_begin"; session: string; idleMs?: number }
  /** 端末で打った（打っている間、1 秒に 1 回まで）。 */
  | { type: "terminal_hold_input"; session: string }
  /** `terminal_typing` の on（`id`）を受けて、打鍵を止めた。 */
  | { type: "terminal_hold_paused"; session: string; id: number; idleMs?: number }
  | { type: "pane_control_begin"; session: string; id: string; capturedAt: number }
  | { type: "pane_control_end"; session: string; id: string }
  | SessionProcessingMessage;

/** hub が現在開いている agy 会話（H2: `openAgySessions` のエンジン向けスナップショット）。 */
export interface AgyOpenSessionSnapshot {
  name: string;
  cwd: string;
  providerSessionId?: string;
  title?: string;
  updatedAt?: number;
}

/**
 * hub_hello_ack に載せる未回答の設問 1 件（pending-question-snapshot）。hub が今どの会話で設問を
 * 保持しているかの snapshot で、engine はこれで iOS の一覧の「回答待ち」ピルを揃え直す
 * （切断中に片付いた設問の解除通知は誰にも届かないため）。
 */
export interface PendingQuestionSnapshotEntry {
  session: string;
  id: string;
  questions: QuestionPromptQuestion[];
}

/** hook から hub へ渡す通知 1 件（秘密は載せない。本文は要約済み）。 */
export interface HubPushEvent {
  kind: PushKind;
  session: string;
  id?: string;
  body?: string;
  tool?: string;
  /**
   * 承認の本文が操作の全体を省略なく含む（通知の上で許可してよい, push v1.1 §6）。true のときだけ付ける。
   * 欄の無い古い hook からの依頼は false（拒否だけ）として扱う。
   */
  bodyComplete?: boolean;
  sandboxRetry?: true;
}

/** hub へ渡す要約の上限（字）。dispatcher がさらに切り詰める。 */
const HUB_PUSH_BODY_MAX_CHARS = 2_000;

export type HubServerMessage =
  | { type: "api_delegate_job_result"; id: string; payload: ApiDelegateJobResponse }
  | { type: "api_delegate_job_keys_result"; id: string; keys?: ApiDelegateHostKeys }
  | { type: "codex_archive_group_check_result"; id: string; busy: boolean; open: boolean }
  | { type: "codex_thread_start_result"; id: string; threadId: string }
  | { type: "codex_thread_start_result"; id: string; error: string; rejected?: true }
  | { type: "review_cards_app_response"; id: string; payload: ReviewCardsReply | ReviewCardsChanged }
  | { type: "review_cards_update"; payload: ReviewCardsChanged | ReviewCardsAutoChanged }
  | { type: "review_cards_conversation_deleted_result"; id: string; ok: boolean }
  | { type: "ops_approval_control_result"; id: string; payload: Extract<OpsApprovalResponse, { type: "ops_approval_result" }> }
  | { type: "ops_approval_control_update"; payload: Extract<OpsApprovalResponse, { type: "ops_approval_update" }> }
  | { type: "auth_control_result"; id: string; payload: AuthControlResponse }
  | { type: "auth_control_event"; payload: AuthControlEvent }
  | { type: "git_merge_busy_result"; id: string; busy?: string; canQueue?: boolean; mergeState?: "queued" | "running" }
  | { type: "git_merge_check_result"; id: string; result: GitMergeCheckResult }
  | { type: "tailii_bot_control_result"; id: string; payload: TailiiBotResult }
  | ({ type: "tailii_bot_context_result"; id: string } & TailiiBotContextResult)
  | { type: "task_execution_bot_context_result"; id: string; context?: TaskExecutionBotContext }
  | { type: "task_queue_response"; id: string; payload: TaskQueueResponse }
  | { type: "task_queue_changed" }
  | { type: "task_notification"; payload: Extract<ControlMessage, { type: "task_notification" }> }
  | ({ type: "task_session_index" } & TaskSessionIndex)
  | {
    type: "hub_hello_ack"; version: string | null; bootId: string; processingSessions?: string[];
    /** 処理中セッションごとの開始時刻（Unix ms, 任意。旧 Hub は省略）。 */
    processingSinceMsBySession?: Record<string, number>;
    /** 未回答の設問の snapshot。旧 Hub は送らない（「設問なし」とは区別する）。 */
    pendingQuestions?: PendingQuestionSnapshotEntry[];
    /**
     * 再開のヒント（conversation_subscribe の afterSeq + newerThanMs）を、Hub が境界を使ってよいか確かめた上で
     * 解釈できる。旧 Hub は両方付きを無条件に時刻境界として使い未配送行を落とすので、engine はこれが
     * true の Hub にだけヒントを送る。
     */
    resumeHint?: true;
    codexThreadStart?: true;
    taskQueue?: true;
    reviewCards?: true;
    taskCommand?: true;
    supportsExclusiveTags?: true;
    apiDelegateJobs?: true;
    authFlow?: true;
    apiAgentRouteGuard?: true;
    supportsTaskReviewCards?: true;
  }
  | {
      type: "hub_state_response";
      id: string;
      session: string;
      pendingQuestion: { id: string; questions: QuestionPromptQuestion[] } | null;
      processing: boolean;
      /** 処理中ターンの開始時刻（Unix ms, 任意。処理中でない・旧 Hub は省略）。 */
      processingSinceMs?: number;
      /** 作業フォルダの変更の押さえ中（session-workdir-change）。旧 hub は載せない。 */
      workdirChangeHeld?: boolean;
    }
  | { type: "presence_response"; id: string; session: string; subscriberCount: number }
  | { type: "conversation_mcp_skills_response"; id: string; payload: Extract<ControlMessage, { type: "slash_list_response" }> }
  /** 送る直前の生存確認（hub→engine）。engine は iOS へ `presence_ping` として渡す。 */
  | { type: "presence_ping"; id: string }
  /** `push_request` の受理（`unavailable` = この hub は送信器を持たない。hook は自分で送る）。 */
  | { type: "push_request_result"; id: string; status: "accepted" | "unavailable" }
  | {
      type: "push_device_register_result"; id: string; status: "ok" | "failed"; transport: "relay" | "direct" | "none";
      capabilityInvalid?: boolean; error?: string;
    }
  | { type: "push_device_unregister_result"; id: string; status: "ok" | "failed" }
  | { type: "conversation_event"; session: string; serverSeq: number; payload: ControlMessage }
  | {
      type: "conversation_subagent_transcript_response";
      id: string;
      session: string;
      payload: Extract<ControlMessage, { type: "subagent_transcript_response" }>;
    }
  /** 履歴ページ（history-page）。`lines` は ControlMessage の wire 行（古い順）。読めなければ `failed`。 */
  | {
      type: "conversation_history_page_response";
      id: string;
      session: string;
      lines: string[];
      hasMore: boolean;
      hostNowMs: number;
      failed?: boolean;
      /** 単一ユニットが要求された maxBytes を超えたため失敗した。 */
      oversized?: boolean;
      /** 終端の行が host の履歴に見つからない（iOS は次の行を終端にして取り直す）。 */
      anchorMissing?: boolean;
    }
  | { type: "conversation_pane_preview"; session: string; payload: ControlMessage }
  | { type: "conversation_mode"; session: string; payload: ControlMessage }
  /**
   * セッションの死亡通知（hub→engine, live-pill Phase 2）。retireSession（tick の
   * killed/demoted/reclaimed と engine 発 kill の集約点）から一覧 watcher へだけ送る。
   * 誕生イベントは出さない割り切りのため `alive` は常に false。
   */
  | { type: "conversation_liveness"; session: string; alive: false }
  /**
   * 購読消滅の通知（hub→engine）。retireSession（kill / demote / reclaim）で actor と購読が消えた
   * ことを、その会話の購読者だけへ送る。engine は背景購読の台帳（backgroundChatSessions）から外し、
   * 次の処理中通知で再購読できるようにする（背景購読は冪等化されており再送しないため）。
   * 一覧向けの `conversation_liveness`（watcher 限定）とは別経路。
   */
  | { type: "conversation_retired"; session: string }
  /**
   * `stale` = hub は設問を持っていたが、TUI に設問ダイアログが出ていなかった（回答キーを打てば入力欄へ
   * 落ちる）。キーは 1 つも打たずに設問を閉じた（question-stale）。
   */
  | { type: "question_answer_result"; id: string; status: "accepted" | "already_resolved" | "unknown" | "stale" | "dialog_waiting_for_draft" }
  | { type: "input_claim_result"; id: string; status: "granted" | "duplicate" }
  | { type: "codex_turn_result"; id: string; status: "started" | "duplicate" | "failed"; error?: string; mergeQueued?: boolean }
  /** api_agent_open / configure / interrupt の結果。interrupt の `interrupted=false` は処理中のターンが無かった。 */
  | { type: "api_agent_result"; id: string; status: "ok" | "failed"; error?: ApiAgentErrorCode; interrupted?: boolean }
  /**
   * api_agent_relocate の結果。`ok` は移した後の作業フォルダを `cwd` に載せる。`busy` = ターンの実行中・送信待ち・
   * 設問の保留・会話を掴んでいる claude がある。`worktree` = Claude 自身がワークツリーに入っている。`conflict` = 移動先に
   * 同じ会話の記録が既にある。
   */
  | { type: "api_agent_relocate_result"; id: string; status: "ok" | "busy" | "worktree" | "conflict" | "failed"; cwd?: string }
  | { type: "agy_session_open_result"; id: string; providerSessionId?: string; error?: string }
  | { type: "agy_turn_result"; id: string; status: "started" | "duplicate" | "failed"; error?: string }
  | {
      type: "agy_model_list_result";
      id: string;
      models: AgyModelInfo[];
      currentModelId?: string;
      efforts?: string[];
      currentEffort?: string;
      modes?: AgyModeInfo[];
      currentModeId?: string;
      commands?: SlashCommandInfo[];
      error?: string;
    }
  | { type: "agy_model_set_result"; id: string; ok: boolean; error?: string }
  | { type: "agy_mode_set_result"; id: string; ok: boolean; error?: string }
  | { type: "agy_effort_set_result"; id: string; ok: boolean; error?: string }
  | { type: "agy_commands_update"; session: string; commands: SlashCommandInfo[] }
  | { type: "agy_session_list_result"; id: string; sessions: ClaudeSessionInfo[] }
  | { type: "agy_open_sessions_result"; id: string; sessions: AgyOpenSessionSnapshot[] }
  | { type: "codex_goal_result"; id: string; status: "ok" | "failed"; goal?: CodexGoalInfo; cleared?: boolean; error?: string }
  /**
   * codex_cwd_submit の結果。`ok` は App Server が報告した作業フォルダを `cwd` に載せる。`busy` = ターンの実行中、
   * `unsupported` = この版の Codex（または hub）は作業フォルダの変更に対応していない。
   */
  | { type: "codex_cwd_result"; id: string; status: "ok" | "busy" | "unsupported" | "failed"; cwd?: string; error?: string }
  | { type: "chat_send_result"; id: string; status: "accepted" | "duplicate" | "failed"; error?: string; mergeQueued?: boolean }
  | { type: "pending_message_delete_result"; id: string; status: "deleted" | "not_found" | "processing" | "failed"; error?: string }
  | Omit<Extract<ControlMessage, { type: "pending_message_state" }>, "v">
  | { type: "chat_receipt_query_result"; id: string; status: "delivered" | "deleted" | "uncertain" | "pending" | "unknown";
  /**
   * pending のとき、送信順の先頭に「届いたか分からない」別の送信が残っていて、それが解けるまで流れない（任意。CLI の
   * `tailii-host chat` が人に回す判断に使う。iOS は読まない）。
   */
  blocked?: boolean; }
  | { type: "chat_send_now_result"; id: string; status: "sent" | "nothing_queued" | "blocked" | "failed"; error?: string }
  | { type: "background_command_stop_result"; id: string; status: BackgroundCommandStopStatus; error?: string }
  | { type: "subagent_control_result"; id: string; status: SubagentControlStatus; error?: string }
  | { type: "runtime_claim_result"; id: string; status: "granted" | "held" }
  /** session_cwd_set の結果（`not_found` = 記録が無い）。 */
  | { type: "session_cwd_set_result"; id: string; status: "ok" | "not_found" }
  /** workdir_change_begin の結果（`in_flight` = 同じ会話の変更が進行中 / `busy` = 処理中・送信待ち等）。 */
  | { type: "workdir_change_begin_result"; id: string; status: "granted" | "busy" | "in_flight"; token?: string }
  /** hub が会話の端末へ打ち始める（on）/ 打ち終えた。on の間、`tailii-host terminal` は打鍵をためて待つ。 */
  | { type: "terminal_typing"; session: string; on: boolean; id: number }
  | { type: "pane_control_begin_result"; id: string; leaseUntil?: number }
  /** 会話で動いているエージェントの数（session-agent-count）。`replace` は接続直後の全件（載っていない会話は 0）。 */
  | { type: "session_agents"; items: { session: string; running: number }[]; replace?: boolean }
  | EngineRelayMessage;

export function encodeHubMessage(message: HubClientMessage | HubServerMessage): string {
  if (message.type === "conversation_event" || message.type === "conversation_pane_preview" ||
    message.type === "conversation_mode" || message.type === "conversation_subagent_transcript_response" ||
    message.type === "task_queue_request" || message.type === "task_queue_response" ||
    message.type === "conversation_mcp_skills_response") {
    // Hub 封筒内でも ControlMessage は外向けの flat wire 表現を使う。
    return JSON.stringify({ ...message, payload: wireObject(message.payload) }) + "\n";
  }
  return JSON.stringify(message) + "\n";
}

/** 不正・未知の行を接続エラーにせず捨てる。 */
export function decodeHubClientLine(line: string): HubClientMessage | null {
  const record = parseRecord(line);
  if (record === null) return null;
  if (record["type"] === "hub_hello") return { type: "hub_hello" };
  if (record.type === "api_delegate_job" && typeof record.id === "string") {
    const payload = decodeHubControlPayload(record.payload);
    return payload?.type === "api_delegate_job_request" ? { type: record.type, id: record.id, payload } : null;
  }
  if (record.type === "api_delegate_job_keys" && typeof record.id === "string") {
    try { return { type: record.type, id: record.id, sources: jobKeySources(decodeApiUsageCredentials(record.sources)) }; }
    catch { return null; }
  }
  if (record.type === "codex_thread_start_recover") {
    if (typeof record.id !== "string" || typeof record.session !== "string" || typeof record.threadId !== "string") return null;
    return { type: record.type, id: record.id, session: record.session, threadId: record.threadId };
  }
  if (record.type === "codex_thread_start") {
    if (typeof record.id !== "string" || record.id.length === 0 ||
      (record.session !== undefined && (typeof record.session !== "string" || record.session.length === 0)) ||
      typeof record.options !== "object" ||
      record.options === null || Array.isArray(record.options)) return null;
    const { cwd, model, sandbox, developerInstructions, reasoningSummary } = record.options as Record<string, unknown>;
    const summary = decodeCodexReasoningSummary(reasoningSummary);
    if (typeof cwd !== "string" || cwd.length === 0 ||
      (model != null && typeof model !== "string") ||
      (sandbox != null && sandbox !== "read-only" && sandbox !== "workspace-write" && sandbox !== "danger-full-access") ||
      (developerInstructions !== undefined && typeof developerInstructions !== "string") ||
      (reasoningSummary !== undefined && summary === undefined)) return null;
    return { type: record.type, id: record.id, options: { cwd, model, sandbox, developerInstructions, reasoningSummary: summary },
      ...(record.session === undefined ? {} : { session: record.session }) };
  }
  if (record.type === "review_cards_app_request" && typeof record.id === "string") {
    const payload = decodeHubControlPayload(record.payload);
    return payload !== null && isReviewCardsRequest(payload) ? { type: record.type, id: record.id, payload } : null;
  }
  if (record.type === "codex_archive_group_check") {
    const { id, threadIds } = record;
    return typeof id === "string" && Array.isArray(threadIds) && threadIds.length > 0 &&
      threadIds.every((threadId) => typeof threadId === "string")
      ? { type: record.type, id, threadIds } : null;
  }
  if (record.type === "review_cards_conversation_deleted") {
    const { id, conversationId } = record;
    return typeof id === "string" && typeof conversationId === "string" && conversationId.length > 0
      ? { type: record.type, id, conversationId } : null;
  }
  if (record["type"] === "git_merge_busy") {
    const { id, path, target } = record;
    return typeof id === "string" && typeof path === "string" && typeof target === "string"
      ? { type: "git_merge_busy", id, path, target } : null;
  }
  if (record["type"] === "git_merge_check") {
    const { id, path, target } = record;
    if (typeof id !== "string" || typeof path !== "string" || (target !== undefined && typeof target !== "string")) return null;
    return { type: "git_merge_check", id, path, ...(typeof target === "string" ? { target } : {}) };
  }
  if (record["type"] === "task_queue_request") {
    const id = record["id"];
    const origin = record["origin"];
    if (typeof id !== "string" || id.length === 0 ||
      (origin !== undefined && origin !== "command" && origin !== "bot")) return null;
    try {
      const payload = decodeControlMessageRecord(record["payload"]);
      return Object.hasOwn(TASK_RESPONSE_TYPES, payload.type)
        ? { type: "task_queue_request", id, ...(origin === undefined ? {} : { origin }), payload: payload as TaskQueueRequest } : null;
    } catch { return null; }
  }
  if (record["type"] === "auth_control") {
    const id = record["id"];
    if (typeof id !== "string" || id.length === 0) return null;
    try {
      const payload = decodeControlMessageRecord(record["payload"]);
      return AUTH_CONTROL_REQUEST_TYPES.has(payload.type)
        ? { type: "auth_control", id, payload: payload as AuthControlRequest }
        : null;
    } catch { return null; }
  }
  if (record["type"] === "task_queue_watch") {
    return typeof record["enabled"] === "boolean" ? { type: "task_queue_watch", enabled: record["enabled"] } : null;
  }
  if (record["type"] === "codex_bootstrap_permissions") {
    const { session, threadId, snapshot } = record;
    if (typeof session !== "string" || !session || typeof threadId !== "string" || !threadId ||
        typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return null;
    const permissions = decodeCodexConfirmedPermissions(snapshot as Record<string, unknown>);
    return permissions === null ? null : { type: record["type"], session, threadId, snapshot: permissions };
  }
  if (record["type"] === "conversation_subscribe") {
    const session = record["session"];
    if (typeof session !== "string" || session.length === 0) return null;
    const afterSeq = optionalNonnegativeNumber(record["afterSeq"]);
    const newerThanMs = optionalNonnegativeNumber(record["newerThanMs"]);
    if (afterSeq === null || newerThanMs === null ||
      (record["preview"] !== undefined && typeof record["preview"] !== "boolean")) return null;
    return { type: "conversation_subscribe", session,
      ...(record["taskForeground"] === true ? { taskForeground: true } : {}),
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      ...(newerThanMs !== undefined ? { newerThanMs } : {}),
      ...(typeof record["preview"] === "boolean" ? { preview: record["preview"] } : {}) };
  }
  if (record["type"] === "claude_session_copied") {
    const { session, previousId, sessionId, createdAt } = record;
    return typeof session === "string" && /^[A-Za-z0-9_.-]{1,128}$/u.test(session) &&
      typeof previousId === "string" && /^[a-f0-9-]{36}$/iu.test(previousId) &&
      typeof sessionId === "string" && /^[a-f0-9-]{36}$/iu.test(sessionId) && previousId !== sessionId &&
      typeof createdAt === "number" && Number.isFinite(createdAt)
      ? { type: "claude_session_copied", session, previousId, sessionId, createdAt } : null;
  }
  if (record["type"] === "conversation_unsubscribe") {
    const session = record["session"];
    return typeof session === "string" && session.length > 0 ? { type: "conversation_unsubscribe", session } : null;
  }
  if (record["type"] === "session_retire") {
    const session = record["session"];
    return typeof session === "string" && session.length > 0 ? { type: "session_retire", session } : null;
  }
  if (record["type"] === "conversation_subagent_transcript_request") {
    const id = record["id"];
    const session = record["session"];
    const nodeId = record["nodeId"];
    const before = record["before"];
    // before は任意（agent-conversation-paging）。整数でない・負は無いものとして扱う（旧形式と同じ最新ページ）。
    const validBefore = typeof before === "number" && Number.isInteger(before) && before >= 0 ? before : undefined;
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof nodeId === "string" && nodeId.length > 0
      ? {
        type: "conversation_subagent_transcript_request", id, session, nodeId,
        ...(validBefore !== undefined ? { before: validBefore } : {}),
      }
      : null;
  }
  if (record["type"] === "conversation_history_page_request") {
    const id = record["id"], session = record["session"], limit = record["limit"];
    const beforeStreamId = record["beforeStreamId"], beforeToolId = record["beforeToolId"];
    const maxBytes = record["maxBytes"];
    const allowOmitOversized = record["allowOmitOversized"];
    if (typeof id !== "string" || id.length === 0 || typeof session !== "string" || session.length === 0 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 ||
      (beforeStreamId !== undefined && typeof beforeStreamId !== "string") ||
      (beforeToolId !== undefined && typeof beforeToolId !== "string") ||
      (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1)) ||
      (allowOmitOversized !== undefined && typeof allowOmitOversized !== "boolean")) return null;
    return { type: "conversation_history_page_request", id, session, limit,
      ...(typeof beforeStreamId === "string" ? { beforeStreamId } : {}),
      ...(typeof beforeToolId === "string" ? { beforeToolId } : {}),
      ...(typeof maxBytes === "number" ? { maxBytes: Math.min(maxBytes, 16 * 1024 * 1024) } : {}),
      ...(allowOmitOversized === true ? { allowOmitOversized: true } : {}) };
  }
  if (record["type"] === "hub_state_request") {
    const id = record["id"];
    const session = record["session"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      ? { type: "hub_state_request", id, session }
      : null;
  }
  if (record["type"] === "conversation_mcp_skills_request") {
    const id = record["id"], session = record["session"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      ? { type: "conversation_mcp_skills_request", id, session }
      : null;
  }
  if (record["type"] === "presence_request") {
    const id = record["id"];
    const session = record["session"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      ? { type: "presence_request", id, session }
      : null;
  }
  if (record["type"] === "client_presence") {
    const deviceId = record["deviceId"], state = record["state"];
    return typeof deviceId === "string" && deviceId.length > 0 && (state === "foreground" || state === "background")
      ? { type: "client_presence", deviceId, state } : null;
  }
  if (record["type"] === "presence_pong") {
    const id = record["id"];
    return typeof id === "string" && id.length > 0 ? { type: "presence_pong", id } : null;
  }
  if (record["type"] === "push_device_register") {
    const id = record["id"];
    let payload: ControlMessage | null = null;
    try {
      payload = decodeControlMessageRecord(record["payload"]);
    } catch {
      payload = null;
    }
    return typeof id === "string" && id.length > 0 && payload?.type === "push_register"
      ? { type: "push_device_register", id, payload } : null;
  }
  if (record["type"] === "push_device_unregister") {
    const id = record["id"], deviceId = record["deviceId"];
    return typeof id === "string" && id.length > 0 && typeof deviceId === "string"
      ? { type: "push_device_unregister", id, deviceId } : null;
  }
  if (record["type"] === "push_request") {
    const id = record["id"];
    const event = parseHubPushEvent(record["event"]);
    return typeof id === "string" && id.length > 0 && event !== null ? { type: "push_request", id, event } : null;
  }
  if (record["type"] === "question_answer_submit") {
    const id = record["id"], session = record["session"], questionId = record["questionId"], answers = record["answers"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof questionId === "string" && questionId.length > 0 && Array.isArray(answers)
      ? { type: "question_answer_submit", id, session, questionId, answers: answers as QuestionAnswer[] } : null;
  }
  if (record["type"] === "input_claim") {
    const id = record["id"], session = record["session"], clientMessageId = record["clientMessageId"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof clientMessageId === "string" && clientMessageId.length > 0
      ? { type: "input_claim", id, session, clientMessageId } : null;
  }
  if (record["type"] === "codex_turn_submit") {
    const id = record["id"], session = record["session"], text = record["text"];
    const clientUserMessageId = record["clientUserMessageId"], effort = record["effort"];
    const approvalPolicy = record["approvalPolicy"] ?? null;
    const sandbox = record["sandbox"], threadId = record["threadId"], cwd = record["cwd"];
    const explicitRetry = record["explicitRetry"];
    const collaborationMode = record["collaborationMode"] ?? null;
    const validSandbox = sandbox === undefined || sandbox === null || sandbox === "read-only" ||
      sandbox === "workspace-write" || sandbox === "danger-full-access";
    const validApprovalPolicy = approvalPolicy === null || approvalPolicy === "untrusted" ||
      approvalPolicy === "on-request" || approvalPolicy === "never";
    const validCollaborationMode = collaborationMode === null || collaborationMode === "plan" ||
      collaborationMode === "default";
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof text === "string" && typeof clientUserMessageId === "string" && clientUserMessageId.length > 0 &&
      (effort === null || typeof effort === "string") && validApprovalPolicy && validSandbox &&
      validCollaborationMode &&
      typeof threadId === "string" && threadId.length > 0 && typeof cwd === "string" && cwd.length > 0 &&
      (explicitRetry === undefined || typeof explicitRetry === "boolean")
      ? { type: "codex_turn_submit", id, session, text, clientUserMessageId,
          effort: effort as string | null,
          approvalPolicy: approvalPolicy as "untrusted" | "on-request" | "never" | null,
          ...(sandbox !== undefined ? { sandbox } : {}),
          ...(typeof sandbox === "string" && record["taskSandboxOverride"] === true ? { taskSandboxOverride: true as const } : {}),
          ...(typeof sandbox === "string" && record["taskExecutionSandbox"] === true ? { taskExecutionSandbox: true as const } : {}),
          ...(typeof effort === "string" && record["validateTaskEffort"] === true ? { validateTaskEffort: true as const } : {}),
          ...(record["cliSandboxPolicy"] === true ? { cliSandboxPolicy: true as const } : {}),
          ...(record["opsNormalTurn"] === true ? { opsNormalTurn: true as const } : {}),
          ...(record["opsNormalTurn"] === true && record["opsAllowBypass"] === true ? { opsAllowBypass: true as const } : {}),
          ...(typeof record["opsRuntimeToken"] === "string" ? { opsRuntimeToken: record["opsRuntimeToken"] } : {}),
          threadId, cwd, ...(record["reviewFeedback"] === true ? { reviewFeedback: true } : {}), ...(explicitRetry === true ? { explicitRetry: true } : {}),
          ...(typeof record["expectedConversationId"] === "string" ? { expectedConversationId: record["expectedConversationId"] } : {}),
          ...(typeof record["expectedCwd"] === "string" ? { expectedCwd: record["expectedCwd"] } : {}),
          ...(collaborationMode !== null ? { collaborationMode: collaborationMode as CodexCollaborationMode } : {}) }
      : null;
  }
  if (record["type"] === "codex_cwd_submit") {
    const id = record["id"], session = record["session"], threadId = record["threadId"], cwd = record["cwd"];
    const targetCwd = record["targetCwd"], expectedCwd = record["expectedCwd"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof threadId === "string" && threadId.length > 0 && typeof cwd === "string" && cwd.length > 0 &&
      typeof targetCwd === "string" && targetCwd.startsWith("/") &&
      (expectedCwd === undefined || (typeof expectedCwd === "string" && expectedCwd.startsWith("/")))
      ? { type: "codex_cwd_submit", id, session, threadId, cwd, targetCwd,
          ...(typeof expectedCwd === "string" ? { expectedCwd } : {}) } : null;
  }
  if (record["type"] === "codex_goal_submit") {
    const id = record["id"], session = record["session"], threadId = record["threadId"], cwd = record["cwd"];
    const action = record["action"], objective = record["objective"], status = record["status"];
    const tokenBudget = record["tokenBudget"];
    const validAction = action === "get" || action === "set" || action === "clear";
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof threadId === "string" && threadId.length > 0 && typeof cwd === "string" && cwd.length > 0 &&
      validAction &&
      (objective === undefined || typeof objective === "string") &&
      (status === undefined || typeof status === "string") &&
      (tokenBudget === undefined || (typeof tokenBudget === "number" && Number.isFinite(tokenBudget)))
      ? { type: "codex_goal_submit", id, session, threadId, cwd, action: action as CodexGoalAction,
          ...(typeof objective === "string" ? { objective } : {}),
          ...(typeof status === "string" ? { status } : {}),
          ...(typeof tokenBudget === "number" ? { tokenBudget } : {}) }
      : null;
  }
  if (record["type"] === "api_agent_open") {
    const id = record["id"], session = record["session"], conversationId = record["conversationId"], cwd = record["cwd"];
    const config = parseApiAgentConfig(record["config"]);
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof conversationId === "string" && conversationId.length > 0 && typeof cwd === "string" && cwd.length > 0 &&
      typeof record["resume"] === "boolean" && config !== null
      ? { type: "api_agent_open", id, session, conversationId, cwd, config, resume: record["resume"],
          ...(typeof record["title"] === "string" ? { title: record["title"] } : {}) }
      : null;
  }
  if (record["type"] === "api_agent_configure") {
    const id = record["id"], session = record["session"];
    const config = parseApiAgentConfig(record["config"]);
    const expected = record["expectedConversationId"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 && config !== null
      && (expected === undefined || (typeof expected === "string" && expected.length > 0))
      ? { type: "api_agent_configure", id, session, config, ...(expected !== undefined ? { expectedConversationId: expected } : {}) }
      : null;
  }
  if (record["type"] === "api_agent_interrupt" || record["type"] === "api_agent_close") {
    const id = record["id"], session = record["session"];
    if (typeof id !== "string" || !id || typeof session !== "string" || !session) return null;
    const expected = record.expectedConversationId;
    if (expected !== undefined && (typeof expected !== "string" || !expected)) return null;
    return { type: record.type, id, session, ...(expected !== undefined ? { expectedConversationId: expected } : {}) };
  }
  if (record["type"] === "api_agent_relocate") {
    const id = record["id"], session = record["session"], conversationId = record["conversationId"];
    const fromCwd = record["fromCwd"], cwd = record["cwd"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof conversationId === "string" && conversationId.length > 0 &&
      typeof fromCwd === "string" && fromCwd.startsWith("/") && typeof cwd === "string" && cwd.startsWith("/")
      ? { type: "api_agent_relocate", id, session, conversationId, fromCwd, cwd }
      : null;
  }
  if (record["type"] === "codex_turn_interrupt") {
    const id = record["id"], session = record["session"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      ? { type: "codex_turn_interrupt", id, session }
      : null;
  }
  if (record["type"] === "agy_session_open") {
    const id = record["id"], session = record["session"], cwd = record["cwd"];
    const providerSessionId = record["providerSessionId"];
    const model = record["model"];
    const mode = record["mode"];
    const effort = record["effort"];
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof cwd === "string" && cwd.length > 0 &&
      (providerSessionId === undefined || (typeof providerSessionId === "string" && providerSessionId.length > 0)) &&
      (model === undefined || (typeof model === "string" && model.length > 0)) &&
      (mode === undefined || (typeof mode === "string" && mode.length > 0)) &&
      (effort === undefined || (typeof effort === "string" && effort.length > 0))
      ? {
          type: "agy_session_open",
          id,
          session,
          cwd,
          ...(typeof providerSessionId === "string" ? { providerSessionId } : {}),
          ...(typeof model === "string" ? { model } : {}),
          ...(typeof mode === "string" ? { mode } : {}),
          ...(typeof effort === "string" ? { effort } : {}),
        }
      : null;
  }
  if (record["type"] === "agy_turn_submit") {
    const id = record["id"], session = record["session"], text = record["text"];
    const clientUserMessageId = record["clientUserMessageId"];
    const rawImages = record["images"];
    if (
      typeof id !== "string" || id.length === 0 ||
      typeof session !== "string" || session.length === 0 ||
      typeof text !== "string" ||
      (clientUserMessageId !== undefined && typeof clientUserMessageId !== "string") ||
      (rawImages !== undefined && !Array.isArray(rawImages))
    ) {
      return null;
    }
    let images: AgyTurnImage[] | undefined;
    if (Array.isArray(rawImages)) {
      images = [];
      for (const item of rawImages) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
        const data = (item as Record<string, unknown>)["data"];
        const mimeType = (item as Record<string, unknown>)["mimeType"];
        if (typeof data !== "string" || typeof mimeType !== "string") return null;
        images.push({ data, mimeType });
      }
    }
    return {
      type: "agy_turn_submit",
      id,
      session,
      text,
      ...(typeof clientUserMessageId === "string" && clientUserMessageId.length > 0 ? { clientUserMessageId } : {}),
      ...(images !== undefined ? { images } : {}),
    };
  }
  if (record["type"] === "agy_turn_interrupt") {
    const id = record["id"], session = record["session"];
    return typeof session === "string" && session.length > 0 &&
      (id === undefined || (typeof id === "string" && id.length > 0))
      ? { type: "agy_turn_interrupt", session, ...(typeof id === "string" ? { id } : {}) }
      : null;
  }
  if (record["type"] === "agy_model_list") {
    const id = record["id"], session = record["session"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      ? { type: "agy_model_list", id, session }
      : null;
  }
  if (record["type"] === "agy_model_set") {
    const id = record["id"], session = record["session"], modelId = record["modelId"];
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof modelId === "string" && modelId.length > 0
      ? { type: "agy_model_set", id, session, modelId }
      : null;
  }
  if (record["type"] === "agy_mode_set") {
    const id = record["id"], session = record["session"], modeId = record["modeId"];
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof modeId === "string" && modeId.length > 0
      ? { type: "agy_mode_set", id, session, modeId }
      : null;
  }
  if (record["type"] === "agy_effort_set") {
    const id = record["id"], session = record["session"], effort = record["effort"];
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof effort === "string" && effort.length > 0
      ? { type: "agy_effort_set", id, session, effort }
      : null;
  }
  if (record["type"] === "agy_session_list" || record["type"] === "agy_open_sessions") {
    const id = record["id"];
    return typeof id === "string" && id.length > 0 ? { type: record["type"], id } : null;
  }
  if (record["type"] === "chat_send") {
    const id = record["id"], session = record["session"], clientMessageId = record["clientMessageId"];
    const text = record["text"], explicitRetry = record["explicitRetry"];
    const cancelQuestionId = record["cancelQuestionId"];
    const expectedExecutionRoute = record["expectedExecutionRoute"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof clientMessageId === "string" && clientMessageId.length > 0 && typeof text === "string" && text.length > 0 &&
      (expectedExecutionRoute === undefined ||
        ((expectedExecutionRoute === "terminal" || expectedExecutionRoute === "api") &&
          typeof record["expectedConversationId"] === "string" && record["expectedConversationId"].length > 0)) &&
      (explicitRetry === undefined || typeof explicitRetry === "boolean") &&
      (cancelQuestionId === undefined ||
        (typeof cancelQuestionId === "string" && cancelQuestionId.length > 0))
      ? { type: "chat_send", id, session, clientMessageId, text,
          ...(record["opsNormalTurn"] === true ? { opsNormalTurn: true as const } : {}),
          ...(typeof record["opsRuntimeToken"] === "string" ? { opsRuntimeToken: record["opsRuntimeToken"] } : {}),
          ...(typeof record["opsExpectedPermissionMode"] === "string" ? { opsExpectedPermissionMode: record["opsExpectedPermissionMode"] } : {}),
          ...(typeof record["expectedConversationId"] === "string" ? { expectedConversationId: record["expectedConversationId"] } : {}),
          ...(expectedExecutionRoute !== undefined ? { expectedExecutionRoute } : {}),
          ...(typeof record["expectedCwd"] === "string" ? { expectedCwd: record["expectedCwd"] } : {}),
          ...(record["reviewFeedback"] === true ? { reviewFeedback: true } : {}),
          ...(explicitRetry === true ? { explicitRetry: true } : {}),
          ...(cancelQuestionId !== undefined ? { cancelQuestionId } : {}) }
      : null;
  }
  if (record["type"] === "pending_message_delete") {
    const id = record["id"], session = record["session"];
    const clientMessageId = record["clientMessageId"], kind = record["kind"];
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof clientMessageId === "string" && clientMessageId.length > 0 &&
      (kind === "chat" || kind === "codex")
      ? { type: "pending_message_delete", id, session, clientMessageId, kind }
      : null;
  }
  if (record["type"] === "chat_receipt_query") {
    const id = record["id"], session = record["session"], clientMessageId = record["clientMessageId"];
    return typeof id === "string" && id.length > 0 &&
      typeof session === "string" && session.length > 0 &&
      typeof clientMessageId === "string" && clientMessageId.length > 0
      ? { type: "chat_receipt_query", id, session, clientMessageId,
          ...(record["watchPendingMessage"] === true ? { watchPendingMessage: true } : {}) }
      : null;
  }
  if (record["type"] === "subagent_control") {
    const id = record["id"], session = record["session"], action = record["action"];
    const nodeId = record["nodeId"], text = record["text"];
    if (typeof id !== "string" || id.length === 0 || typeof session !== "string" || session.length === 0 ||
      !isSubagentControlAction(action)) return null;
    return {
      type: "subagent_control", id, session, action,
      ...(typeof nodeId === "string" && nodeId.length > 0 ? { nodeId } : {}),
      ...(typeof text === "string" ? { text } : {}),
    };
  }
  if (record["type"] === "background_command_stop") {
    const id = record["id"], session = record["session"], nodeId = record["nodeId"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof nodeId === "string" && nodeId.length > 0
      ? { type: "background_command_stop", id, session, nodeId }
      : null;
  }
  if (record["type"] === "chat_send_now") {
    const id = record["id"], session = record["session"], expected = record["expectedApiConversationId"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      && (expected === undefined || (typeof expected === "string" && expected.length > 0))
      ? { type: "chat_send_now", id, session, ...(expected !== undefined ? { expectedApiConversationId: expected } : {}) }
      : null;
  }
  if (record["type"] === "runtime_claim") {
    const id = record["id"], session = record["session"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0
      ? { type: "runtime_claim", id, session } : null;
  }
  if (record["type"] === "runtime_claim_release") {
    const session = record["session"];
    return typeof session === "string" && session.length > 0 ? { type: "runtime_claim_release", session } : null;
  }
  if (record["type"] === "session_preview_watch") {
    const enabled = record["enabled"];
    return typeof enabled === "boolean" ? { type: "session_preview_watch", enabled } : null;
  }
  if (record["type"] === "workdir_change_begin") {
    const id = record["id"], session = record["session"], token = record["token"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof token === "string" && token.length > 0
      ? { type: "workdir_change_begin", id, session, token, ...(record.routeSwitch === true ? { routeSwitch: true } : {}) } : null;
  }
  if (record["type"] === "workdir_change_end") {
    const session = record["session"], token = record["token"];
    return typeof session === "string" && session.length > 0 && typeof token === "string" && token.length > 0
      ? { type: "workdir_change_end", session, token } : null;
  }
  if (record["type"] === "terminal_hold_begin" || record["type"] === "terminal_hold_input" || record["type"] === "terminal_hold_paused") {
    const { type, session, id, idleMs } = record;
    if (typeof session !== "string" || session.length === 0) return null;
    if (type === "terminal_hold_input") return { type, session };
    const idle = typeof idleMs === "number" && idleMs >= 0 ? { idleMs } : {};
    if (type === "terminal_hold_begin") return { type, session, ...idle };
    return typeof id === "number" ? { type: "terminal_hold_paused", session, id, ...idle } : null;
  }
  if (record["type"] === "pane_control_begin" || record["type"] === "pane_control_end") {
    const { type, session, id, capturedAt } = record;
    if (typeof session !== "string" || session.length === 0 || session.length > 200 ||
      typeof id !== "string" || id.length === 0 || id.length > 80) return null;
    if (type === "pane_control_end") return { type, session, id };
    return typeof capturedAt === "number" && Number.isSafeInteger(capturedAt) ? { type, session, id, capturedAt } : null;
  }
  if (record["type"] === "session_cwd_set") {
    const id = record["id"], session = record["session"], cwd = record["cwd"];
    const expectedConversationId = record["expectedConversationId"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof cwd === "string" && cwd.startsWith("/") &&
      (expectedConversationId === undefined || (typeof expectedConversationId === "string" && expectedConversationId.length > 0))
      ? { type: "session_cwd_set", id, session, cwd,
          ...(typeof expectedConversationId === "string" ? { expectedConversationId } : {}) } : null;
  }
  return decodeProcessing(record);
}

/** `push_request.event` の検証（種別・会話名は必須。本文は上限で切る）。 */
function parseHubPushEvent(value: unknown): HubPushEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const kind = raw["kind"], session = raw["session"], id = raw["id"], body = raw["body"], tool = raw["tool"];
  // 上限で切った本文は全体を含まないので、bodyComplete を落とす。
  const bodyClipped = typeof body === "string" && [...body].length > HUB_PUSH_BODY_MAX_CHARS;
  if (!PUSH_KINDS.includes(kind as PushKind) || typeof session !== "string" || session.length === 0) return null;
  if ((id !== undefined && typeof id !== "string") || (body !== undefined && typeof body !== "string") ||
    (tool !== undefined && typeof tool !== "string")) return null;
  return {
    kind: kind as PushKind,
    session,
    ...(typeof id === "string" ? { id } : {}),
    ...(typeof body === "string" ? { body: [...body].slice(0, HUB_PUSH_BODY_MAX_CHARS).join("") } : {}),
    ...(typeof tool === "string" ? { tool } : {}),
    ...(raw["bodyComplete"] === true && kind === "approval" && typeof body === "string" && !bodyClipped ? { bodyComplete: true } : {}),
  };
}

/** `codex_goal_result.goal` の検証。形が違えば null（行ごと捨てる）。 */
function parseCodexGoal(value: unknown): CodexGoalInfo | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const isNumber = (candidate: unknown): candidate is number =>
    typeof candidate === "number" && Number.isFinite(candidate);
  const threadId = raw["threadId"], objective = raw["objective"], status = raw["status"];
  const tokenBudget = raw["tokenBudget"], tokensUsed = raw["tokensUsed"];
  const timeUsedSeconds = raw["timeUsedSeconds"], createdAt = raw["createdAt"], updatedAt = raw["updatedAt"];
  if (typeof threadId !== "string" || typeof objective !== "string" || typeof status !== "string" ||
    !isNumber(tokensUsed) || !isNumber(timeUsedSeconds) || !isNumber(createdAt) || !isNumber(updatedAt) ||
    (tokenBudget !== undefined && !isNumber(tokenBudget))) return null;
  return { threadId, objective, status, ...(isNumber(tokenBudget) ? { tokenBudget } : {}),
    tokensUsed, timeUsedSeconds, createdAt, updatedAt };
}

export function decodeHubServerLine(line: string): HubServerMessage | null {
  const record = parseRecord(line);
  if (record === null) return null;
  if (record.type === "api_delegate_job_result" && typeof record.id === "string") {
    const payload = decodeHubControlPayload(record.payload);
    return payload?.type === "api_delegate_job_response" ? { type: record.type, id: record.id, payload } : null;
  }
  if (record.type === "api_delegate_job_keys_result" && typeof record.id === "string") {
    if (record.keys === undefined) return { type: record.type, id: record.id };
    const raw = record.keys as Record<string, unknown> | null;
    return raw !== null && typeof raw.claude === "boolean" && typeof raw.openai === "boolean"
      ? { type: record.type, id: record.id, keys: { claude: raw.claude, openai: raw.openai } } : null;
  }
  if (record.type === "review_cards_app_response" || record.type === "review_cards_update") {
    const payload = decodeHubControlPayload(record.payload);
    if (payload === null) return null;
    if (record.type === "review_cards_update") {
      return payload.type === "review_cards_changed" || payload.type === "review_cards_auto_changed" ? { type: record.type, payload } : null;
    }
    return typeof record.id === "string" && (isReviewCardsReply(payload) || payload.type === "review_cards_changed")
      ? { type: record.type, id: record.id, payload } : null;
  }
  if (record.type === "codex_archive_group_check_result") {
    const { id, busy, open } = record;
    return typeof id === "string" && typeof busy === "boolean" && typeof open === "boolean"
      ? { type: record.type, id, busy, open } : null;
  }
  if (record.type === "review_cards_conversation_deleted_result") {
    return typeof record.id === "string" && typeof record.ok === "boolean"
      ? { type: record.type, id: record.id, ok: record.ok } : null;
  }
  if (typeof record.id === "string" && (record.type === "tailii_bot_control_result" ||
    record.type === "tailii_bot_context_result" || record.type === "task_execution_bot_context_result")) {
    return record as HubServerMessage;
  }
  if (record["type"] === "auth_control_result" || record["type"] === "auth_control_event") {
    const id = record["id"];
    const payload = decodeHubControlPayload(record["payload"]);
    if (record["type"] === "auth_control_result" && typeof id === "string" && id.length > 0 && payload && AUTH_CONTROL_RESPONSE_TYPES.has(payload.type)) {
      return { type: "auth_control_result", id, payload: payload as AuthControlResponse };
    }
    return record["type"] === "auth_control_event" && payload?.type === "auth_flow_event"
      ? { type: "auth_control_event", payload }
      : null;
  }
  if (record["type"] === "ops_approval_control_result" || record["type"] === "ops_approval_control_update") {
    const id = record["id"];
    const payload = decodeHubControlPayload(record["payload"]);
    if (record["type"] === "ops_approval_control_result" && typeof id === "string" && payload?.type === "ops_approval_result") {
      return { type: "ops_approval_control_result", id, payload };
    }
    return record["type"] === "ops_approval_control_update" && payload?.type === "ops_approval_update"
      ? { type: "ops_approval_control_update", payload } : null;
  }
  if (record["type"] === "task_queue_changed") return { type: "task_queue_changed" };
  if (record["type"] === "task_notification") {
    const payload = decodeHubControlPayload(record["payload"]);
    return payload?.type === "task_notification" ? { type: "task_notification", payload } : null;
  }
  if (record["type"] === "task_session_index") {
    const { names, conversationIds, codexSandboxScopes } = record;
    const valid = (entries: unknown): entries is [string, string][] => Array.isArray(entries) &&
      entries.every((entry) => Array.isArray(entry) && entry.length === 2 && entry.every((value) => typeof value === "string"));
    return valid(names) && valid(conversationIds) &&
      (codexSandboxScopes === undefined || valid(codexSandboxScopes) &&
        codexSandboxScopes.every(([id, kind]) => id.length > 0 && (kind === "work" || kind === "review")))
      ? { type: "task_session_index", names, conversationIds,
          ...(codexSandboxScopes !== undefined ? { codexSandboxScopes: codexSandboxScopes as [string, "work" | "review"][] } : {}) }
      : null;
  }
  if (record["type"] === "task_queue_response") {
    const id = record["id"];
    if (typeof id !== "string" || id.length === 0) return null;
    try {
      const payload = decodeControlMessageRecord(record["payload"]);
      return Object.values(TASK_RESPONSE_TYPES).some((type) => type === payload.type)
        ? { type: "task_queue_response", id, payload: payload as TaskQueueResponse } : null;
    } catch { return null; }
  }
  if (record["type"] === "hub_hello_ack") {
    const version = record["version"];
    const bootId = record["bootId"];
    const rawProcessingSessions = record["processingSessions"];
    if (!((version === null || typeof version === "string") &&
      typeof bootId === "string" && bootId.length > 0)) return null;
    // 旧 Hub の hello ack には processingSessions が無い。「処理中なし」とは区別して
    // engine 側の既知状態を維持し、ローリング更新中の背景購読を誤解除しない。
    // 将来版や一時的な破損で不正要素が混ざっても hello 全体を捨てない。有効な会話だけを
    // 採用し、型自体が配列でない場合は旧 Hub 相当（snapshot 未提供）として扱う。
    const processingSessions = rawProcessingSessions === undefined || !Array.isArray(rawProcessingSessions)
      ? undefined
      : rawProcessingSessions.filter(
        (session): session is string => typeof session === "string" && session.length > 0,
      );
    // 設問の snapshot も同じ方針: 旧 Hub（欄なし）は「snapshot 未提供」、不正な要素だけ捨てる。
    const rawPendingQuestions = record["pendingQuestions"];
    const pendingQuestions = rawPendingQuestions === undefined || !Array.isArray(rawPendingQuestions)
      ? undefined
      : rawPendingQuestions.filter(isPendingQuestionSnapshotEntry);
    const rawProcessingSinceMs = record["processingSinceMsBySession"];
    let processingSinceMsBySession: Record<string, number> | undefined;
    if (typeof rawProcessingSinceMs === "object" && rawProcessingSinceMs !== null && !Array.isArray(rawProcessingSinceMs)) {
      const entries: [string, number][] = [];
      for (const [k, val] of Object.entries(rawProcessingSinceMs as Record<string, unknown>)) {
        if (k.length > 0 && typeof val === "number" && Number.isFinite(val) && val > 0) entries.push([k, val]);
      }
      if (entries.length > 0) processingSinceMsBySession = Object.fromEntries(entries);
    }
    return {
      type: "hub_hello_ack",
      version,
      bootId,
      ...(processingSessions !== undefined ? { processingSessions } : {}),
      ...(processingSinceMsBySession !== undefined ? { processingSinceMsBySession } : {}),
      ...(pendingQuestions !== undefined ? { pendingQuestions } : {}),
      ...(record["resumeHint"] === true ? { resumeHint: true as const } : {}),
      ...(record["codexThreadStart"] === true ? { codexThreadStart: true as const } : {}),
      ...(record["taskQueue"] === true ? { taskQueue: true as const } : {}),
      ...(record["reviewCards"] === true ? { reviewCards: true as const } : {}),
      ...(record["taskCommand"] === true ? { taskCommand: true as const } : {}),
      ...(record["supportsTaskReviewCards"] === true ? { supportsTaskReviewCards: true as const } : {}),
      ...(record["supportsExclusiveTags"] === true ? { supportsExclusiveTags: true as const } : {}),
      ...(record["apiDelegateJobs"] === true ? { apiDelegateJobs: true as const } : {}),
      ...(record["authFlow"] === true ? { authFlow: true as const } : {}),
      ...(record["apiAgentRouteGuard"] === true ? { apiAgentRouteGuard: true as const } : {}),
    };
  }
  if (record.type === "codex_thread_start_result" && typeof record.id === "string") {
    if (typeof record.threadId === "string" && record.threadId.length > 0) return { type: record.type, id: record.id, threadId: record.threadId };
    if (typeof record.error === "string") return { type: record.type, id: record.id, error: record.error,
      ...(record.rejected === true ? { rejected: true as const } : {}) };
    return null;
  }
  if (record["type"] === "session_agents") {
    const rawItems = record["items"];
    if (!Array.isArray(rawItems)) return null;
    const items = rawItems.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const entry = item as Record<string, unknown>;
      const session = entry["session"], running = entry["running"];
      return typeof session === "string" && session.length > 0 && typeof running === "number" &&
        Number.isInteger(running) && running >= 0 ? [{ session, running }] : [];
    });
    return { type: "session_agents", items, ...(record["replace"] === true ? { replace: true } : {}) };
  }
  if (record["type"] === "hub_state_response") {
    const id = record["id"];
    const session = record["session"];
    const pending = record["pendingQuestion"];
    if (typeof id !== "string" || typeof session !== "string" || typeof record["processing"] !== "boolean") return null;
    if (pending !== null && !isPendingQuestion(pending)) return null;
    const rawSinceMs = record["processingSinceMs"];
    const processingSinceMs = typeof rawSinceMs === "number" && Number.isFinite(rawSinceMs) && rawSinceMs > 0
      ? rawSinceMs : undefined;
    return { type: "hub_state_response", id, session, pendingQuestion: pending, processing: record["processing"],
      ...(processingSinceMs !== undefined ? { processingSinceMs } : {}),
      ...(record["workdirChangeHeld"] === true ? { workdirChangeHeld: true } : {}) };
  }
  if (record["type"] === "conversation_mcp_skills_response") {
    const id = record["id"];
    const payload = decodeHubControlPayload(record["payload"]);
    return typeof id === "string" && payload?.type === "slash_list_response"
      ? { type: "conversation_mcp_skills_response", id, payload }
      : null;
  }
  if (record["type"] === "presence_ping") {
    const id = record["id"];
    return typeof id === "string" && id.length > 0 ? { type: "presence_ping", id } : null;
  }
  if (record["type"] === "workdir_change_begin_result") {
    const id = record["id"], status = record["status"], token = record["token"];
    if (typeof id !== "string" || (status !== "granted" && status !== "busy" && status !== "in_flight")) return null;
    if (status === "granted" && (typeof token !== "string" || token.length === 0)) return null;
    return { type: "workdir_change_begin_result", id, status, ...(typeof token === "string" ? { token } : {}) };
  }
  if (record["type"] === "terminal_typing") {
    const { session, on, id } = record;
    return typeof session === "string" && typeof on === "boolean" && typeof id === "number"
      ? { type: "terminal_typing", session, on, id } : null;
  }
  if (record["type"] === "pane_control_begin_result") {
    const { id, leaseUntil } = record;
    if (typeof id !== "string") return null;
    return { type: "pane_control_begin_result", id, ...(typeof leaseUntil === "number" && Number.isSafeInteger(leaseUntil) ? { leaseUntil } : {}) };
  }
  if (record["type"] === "session_cwd_set_result") {
    const id = record["id"], status = record["status"];
    return typeof id === "string" && (status === "ok" || status === "not_found")
      ? { type: "session_cwd_set_result", id, status } : null;
  }
  if (record["type"] === "push_device_register_result") {
    const id = record["id"], status = record["status"], transport = record["transport"];
    const capabilityInvalid = record["capabilityInvalid"], error = record["error"];
    if (typeof id !== "string" || (status !== "ok" && status !== "failed") ||
      (transport !== "relay" && transport !== "direct" && transport !== "none")) return null;
    return {
      type: "push_device_register_result", id, status, transport,
      ...(capabilityInvalid === true ? { capabilityInvalid: true } : {}),
      ...(typeof error === "string" ? { error } : {}),
    };
  }
  if (record["type"] === "push_device_unregister_result") {
    const id = record["id"], status = record["status"];
    return typeof id === "string" && (status === "ok" || status === "failed")
      ? { type: "push_device_unregister_result", id, status } : null;
  }
  if (record["type"] === "push_request_result") {
    const id = record["id"], status = record["status"];
    return typeof id === "string" && (status === "accepted" || status === "unavailable")
      ? { type: "push_request_result", id, status } : null;
  }
  if (record["type"] === "presence_response") {
    const id = record["id"];
    const session = record["session"];
    const subscriberCount = record["subscriberCount"];
    return typeof id === "string" && id.length > 0 && typeof session === "string" && session.length > 0 &&
      typeof subscriberCount === "number" && Number.isInteger(subscriberCount) && subscriberCount >= 0
      ? { type: "presence_response", id, session, subscriberCount }
      : null;
  }
  if (record["type"] === "question_answer_result") {
    const id = record["id"], status = record["status"];
    return typeof id === "string" &&
      (status === "accepted" || status === "already_resolved" || status === "unknown" || status === "stale" || status === "dialog_waiting_for_draft")
      ? { type: "question_answer_result", id, status } : null;
  }
  if (record["type"] === "input_claim_result") {
    const id = record["id"], status = record["status"];
    return typeof id === "string" && (status === "granted" || status === "duplicate")
      ? { type: "input_claim_result", id, status } : null;
  }
  if (record["type"] === "api_agent_result") {
    const id = record["id"], status = record["status"], error = record["error"], interrupted = record["interrupted"];
    if (typeof id !== "string" || (status !== "ok" && status !== "failed") ||
      (error !== undefined && (typeof error !== "string" || !Object.hasOwn(API_AGENT_ERROR_MESSAGES, error))) ||
      (interrupted !== undefined && typeof interrupted !== "boolean")) return null;
    return { type: "api_agent_result", id, status,
      ...(typeof error === "string" ? { error: error as ApiAgentErrorCode } : {}),
      ...(typeof interrupted === "boolean" ? { interrupted } : {}) };
  }
  if (record["type"] === "api_agent_relocate_result") {
    const id = record["id"], status = record["status"], cwd = record["cwd"];
    if (typeof id !== "string" || (status !== "ok" && status !== "busy" && status !== "worktree" && status !== "conflict" &&
      status !== "failed") || (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/")))) return null;
    return { type: "api_agent_relocate_result", id, status, ...(typeof cwd === "string" ? { cwd } : {}) };
  }
  if (record["type"] === "codex_turn_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" || (status !== "started" && status !== "duplicate" && status !== "failed") ||
      (error !== undefined && typeof error !== "string")) return null;
    return { type: "codex_turn_result", id, status, ...(record["mergeQueued"] === true ? { mergeQueued: true } : {}), ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "codex_cwd_result") {
    const id = record["id"], status = record["status"], cwd = record["cwd"], error = record["error"];
    if (typeof id !== "string" ||
      (status !== "ok" && status !== "busy" && status !== "unsupported" && status !== "failed") ||
      (cwd !== undefined && typeof cwd !== "string") || (error !== undefined && typeof error !== "string")) return null;
    return { type: "codex_cwd_result", id, status,
      ...(typeof cwd === "string" ? { cwd } : {}),
      ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "agy_session_open_result") {
    const id = record["id"], providerSessionId = record["providerSessionId"], error = record["error"];
    if (
      typeof id !== "string" || id.length === 0 ||
      (providerSessionId !== undefined && typeof providerSessionId !== "string") ||
      (error !== undefined && typeof error !== "string")
    ) {
      return null;
    }
    return {
      type: "agy_session_open_result",
      id,
      ...(typeof providerSessionId === "string" ? { providerSessionId } : {}),
      ...(typeof error === "string" ? { error } : {}),
    };
  }
  if (record["type"] === "agy_turn_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" || (status !== "started" && status !== "duplicate" && status !== "failed") ||
      (error !== undefined && typeof error !== "string")) return null;
    return { type: "agy_turn_result", id, status, ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "agy_model_list_result") {
    const id = record["id"], rawModels = record["models"];
    const currentModelId = record["currentModelId"], error = record["error"];
    const rawEfforts = record["efforts"], currentEffort = record["currentEffort"];
    const rawModes = record["modes"], currentModeId = record["currentModeId"], rawCommands = record["commands"];
    if (
      typeof id !== "string" || id.length === 0 ||
      !Array.isArray(rawModels) ||
      (currentModelId !== undefined && typeof currentModelId !== "string") ||
      (rawEfforts !== undefined && !Array.isArray(rawEfforts)) ||
      (currentEffort !== undefined && typeof currentEffort !== "string") ||
      (currentModeId !== undefined && typeof currentModeId !== "string") ||
      (rawModes !== undefined && !Array.isArray(rawModes)) ||
      (rawCommands !== undefined && !Array.isArray(rawCommands)) ||
      (error !== undefined && typeof error !== "string")
    ) {
      return null;
    }
    const models: AgyModelInfo[] = [];
    for (const item of rawModels) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
      const modelId = (item as Record<string, unknown>)["modelId"];
      const name = (item as Record<string, unknown>)["name"];
      const rawSupportedEfforts = (item as Record<string, unknown>)["supportedEfforts"];
      if (typeof modelId !== "string" || typeof name !== "string") return null;
      let supportedEfforts: string[] | undefined;
      if (rawSupportedEfforts !== undefined) {
        if (!Array.isArray(rawSupportedEfforts) || rawSupportedEfforts.some((e) => typeof e !== "string")) return null;
        supportedEfforts = rawSupportedEfforts as string[];
      }
      models.push({
        modelId,
        name,
        ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
      });
    }
    let efforts: string[] | undefined;
    if (rawEfforts !== undefined) {
      if (rawEfforts.some((e) => typeof e !== "string")) return null;
      efforts = rawEfforts as string[];
    }
    let modes: AgyModeInfo[] | undefined;
    if (rawModes !== undefined) {
      modes = [];
      for (const item of rawModes) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
        const modeId = (item as Record<string, unknown>)["modeId"];
        const name = (item as Record<string, unknown>)["name"];
        if (typeof modeId !== "string" || typeof name !== "string") return null;
        modes.push({ modeId, name });
      }
    }
    let commands: SlashCommandInfo[] | undefined;
    if (rawCommands !== undefined) {
      commands = [];
      for (const item of rawCommands) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
        const name = (item as Record<string, unknown>)["name"];
        const summary = (item as Record<string, unknown>)["summary"];
        if (typeof name !== "string" || typeof summary !== "string") return null;
        commands.push({ name, summary });
      }
    }
    return {
      type: "agy_model_list_result",
      id,
      models,
      ...(typeof currentModelId === "string" ? { currentModelId } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
      ...(typeof currentEffort === "string" ? { currentEffort } : {}),
      ...(modes !== undefined ? { modes } : {}),
      ...(typeof currentModeId === "string" ? { currentModeId } : {}),
      ...(commands !== undefined ? { commands } : {}),
      ...(typeof error === "string" ? { error } : {}),
    };
  }
  if (
    record["type"] === "agy_model_set_result" ||
    record["type"] === "agy_mode_set_result" ||
    record["type"] === "agy_effort_set_result"
  ) {
    const id = record["id"], ok = record["ok"], error = record["error"];
    if (
      typeof id !== "string" || id.length === 0 ||
      typeof ok !== "boolean" ||
      (error !== undefined && typeof error !== "string")
    ) {
      return null;
    }
    return {
      type: record["type"],
      id,
      ok,
      ...(typeof error === "string" ? { error } : {}),
    };
  }
  if (record["type"] === "agy_commands_update") {
    const session = record["session"], rawCommands = record["commands"];
    if (typeof session !== "string" || session.length === 0 || !Array.isArray(rawCommands)) {
      return null;
    }
    const commands: SlashCommandInfo[] = [];
    for (const item of rawCommands) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
      const name = (item as Record<string, unknown>)["name"];
      const summary = (item as Record<string, unknown>)["summary"];
      if (typeof name !== "string" || typeof summary !== "string") return null;
      commands.push({ name, summary });
    }
    return { type: "agy_commands_update", session, commands };
  }
  if (record["type"] === "agy_session_list_result") {
    const id = record["id"];
    const rawSessions = record["sessions"];
    if (typeof id !== "string" || id.length === 0 || !Array.isArray(rawSessions)) return null;
    const sessions: ClaudeSessionInfo[] = [];
    for (const item of rawSessions) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      const sessionId = entry["sessionId"];
      const cwd = entry["cwd"];
      const title = entry["title"];
      if (typeof sessionId !== "string" || typeof cwd !== "string" || typeof title !== "string") return null;
      const updatedAt = entry["updatedAt"];
      const hasProviderTitle = entry["hasProviderTitle"];
      if ((updatedAt !== undefined && (typeof updatedAt !== "number" || !Number.isFinite(updatedAt))) ||
        (hasProviderTitle !== undefined && typeof hasProviderTitle !== "boolean")) {
        return null;
      }
      sessions.push({
        sessionId,
        cwd,
        title,
        agent: "agy",
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(hasProviderTitle !== undefined ? { hasProviderTitle } : {}),
      });
    }
    return { type: "agy_session_list_result", id, sessions };
  }
  if (record["type"] === "agy_open_sessions_result") {
    const id = record["id"];
    const rawSessions = record["sessions"];
    if (typeof id !== "string" || id.length === 0 || !Array.isArray(rawSessions)) return null;
    const sessions: AgyOpenSessionSnapshot[] = [];
    for (const item of rawSessions) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      const name = entry["name"];
      const cwd = entry["cwd"];
      if (typeof name !== "string" || name.length === 0 || typeof cwd !== "string") return null;
      const providerSessionId = entry["providerSessionId"];
      const title = entry["title"];
      const updatedAt = entry["updatedAt"];
      if ((providerSessionId !== undefined && typeof providerSessionId !== "string") ||
        (title !== undefined && typeof title !== "string") ||
        (updatedAt !== undefined && (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)))) {
        return null;
      }
      sessions.push({
        name,
        cwd,
        ...(providerSessionId !== undefined && providerSessionId.length > 0 ? { providerSessionId } : {}),
        ...(title !== undefined && title.length > 0 ? { title } : {}),
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      });
    }
    return { type: "agy_open_sessions_result", id, sessions };
  }
  if (record["type"] === "codex_goal_result") {
    const id = record["id"], status = record["status"], error = record["error"], cleared = record["cleared"];
    if (typeof id !== "string" || (status !== "ok" && status !== "failed") ||
      (error !== undefined && typeof error !== "string") ||
      (cleared !== undefined && typeof cleared !== "boolean")) return null;
    const goal = record["goal"] === undefined ? undefined : parseCodexGoal(record["goal"]);
    if (goal === null) return null;
    return { type: "codex_goal_result", id, status,
      ...(goal !== undefined ? { goal } : {}),
      ...(typeof cleared === "boolean" ? { cleared } : {}),
      ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "git_merge_busy_result") {
    const { id, busy } = record;
    const state = record["mergeState"];
    return typeof id === "string" ? { type: "git_merge_busy_result", id, ...(typeof busy === "string" ? { busy } : {}),
      ...(state === "queued" || state === "running" ? { mergeState: state } : {}),
      ...(record["canQueue"] === true ? { canQueue: true } : {}) } : null;
  }
  if (record["type"] === "git_merge_check_result") {
    const { id, result } = record;
    return typeof id === "string" && result !== null && typeof result === "object"
      ? { type: "git_merge_check_result", id, result: result as GitMergeCheckResult } : null;
  }
  if (record["type"] === "chat_send_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" || (status !== "accepted" && status !== "duplicate" && status !== "failed") ||
      (error !== undefined && typeof error !== "string")) return null;
    return { type: "chat_send_result", id, status, ...(record["mergeQueued"] === true ? { mergeQueued: true } : {}), ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "pending_message_delete_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" ||
      (status !== "deleted" && status !== "not_found" &&
        status !== "processing" && status !== "failed") ||
      (error !== undefined && typeof error !== "string")) return null;
    return {
      type: "pending_message_delete_result",
      id,
      status,
      ...(typeof error === "string" ? { error } : {}),
    };
  }
  if (record["type"] === "pending_message_state") {
    const { session, clientMessageId, kind, state } = record;
    if (typeof session !== "string" || typeof clientMessageId !== "string" ||
      (kind !== "chat" && kind !== "codex") ||
      (state !== "held" && state !== "started" && state !== "finished")) return null;
    return { type: "pending_message_state", session, clientMessageId, kind, state };
  }
  if (record["type"] === "chat_receipt_query_result") {
    const id = record["id"], status = record["status"];
    if (typeof id !== "string" ||
      (status !== "delivered" && status !== "deleted" && status !== "uncertain" &&
        status !== "pending" && status !== "unknown")) return null;
    return { type: "chat_receipt_query_result", id, status, ...(record["blocked"] === true ? { blocked: true } : {}) };
  }
  if (record["type"] === "subagent_control_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" || !isSubagentControlStatus(status) ||
      (error !== undefined && typeof error !== "string")) return null;
    return { type: "subagent_control_result", id, status, ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "background_command_stop_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" || !isBackgroundCommandStopStatus(status) ||
      (error !== undefined && typeof error !== "string")) return null;
    return { type: "background_command_stop_result", id, status, ...(typeof error === "string" ? { error } : {}) };
  }
  if (record["type"] === "chat_send_now_result") {
    const id = record["id"], status = record["status"], error = record["error"];
    if (typeof id !== "string" ||
      (status !== "sent" && status !== "nothing_queued" &&
        status !== "blocked" && status !== "failed") ||
      (error !== undefined && typeof error !== "string")) return null;
    return {
      type: "chat_send_now_result",
      id,
      status,
      ...(typeof error === "string" ? { error } : {}),
    };
  }
  if (record["type"] === "runtime_claim_result") {
    const id = record["id"], status = record["status"];
    return typeof id === "string" && (status === "granted" || status === "held")
      ? { type: "runtime_claim_result", id, status } : null;
  }
  if (record["type"] === "conversation_subagent_transcript_response") {
    const id = record["id"];
    const session = record["session"];
    if (typeof id !== "string" || id.length === 0 ||
      typeof session !== "string" || session.length === 0) return null;
    const payload = decodeHubControlPayload(record["payload"]);
    if (payload === null) return null;
    return payload.type === "subagent_transcript_response" && payload.id === id
      ? { type: record["type"], id, session, payload }
      : null;
  }
  if (record["type"] === "conversation_history_page_response") {
    const id = record["id"], session = record["session"], lines = record["lines"];
    const hasMore = record["hasMore"], hostNowMs = record["hostNowMs"], failed = record["failed"];
    const oversized = record["oversized"];
    const anchorMissing = record["anchorMissing"];
    if (typeof id !== "string" || id.length === 0 || typeof session !== "string" || session.length === 0 ||
      !Array.isArray(lines) || !lines.every((line) => typeof line === "string") ||
      typeof hasMore !== "boolean" || typeof hostNowMs !== "number" ||
      (failed !== undefined && typeof failed !== "boolean") ||
      (oversized !== undefined && typeof oversized !== "boolean") ||
      (anchorMissing !== undefined && typeof anchorMissing !== "boolean")) return null;
    return { type: "conversation_history_page_response", id, session, lines: lines as string[], hasMore, hostNowMs,
      ...(failed === true ? { failed: true } : {}),
      ...(oversized === true ? { oversized: true } : {}),
      ...(anchorMissing === true ? { anchorMissing: true } : {}) };
  }
  if (record["type"] === "conversation_liveness") {
    // live-pill Phase 2: 死亡だけを配る（alive:true は送らない設計上の割り切り）。
    const session = record["session"];
    return typeof session === "string" && session.length > 0 && record["alive"] === false
      ? { type: "conversation_liveness", session, alive: false }
      : null;
  }
  if (record["type"] === "conversation_retired") {
    const session = record["session"];
    return typeof session === "string" && session.length > 0
      ? { type: "conversation_retired", session }
      : null;
  }
  if (record["type"] === "conversation_event" || record["type"] === "conversation_pane_preview" ||
    record["type"] === "conversation_mode") {
    const session = record["session"];
    if (typeof session !== "string" || session.length === 0) return null;
    const payload = decodeHubControlPayload(record["payload"]);
    if (payload === null) return null;
    if (record["type"] === "conversation_pane_preview") {
      // pane_preview 封筒は pane_preview 本体に加え、pump が同じ writer で流す input_suggestion
      // （プロンプト提案チップ）も運ぶ。ここを pane_preview 限定にすると提案が hub→engine 境界で
      // 落ち、iOS に届かない（prompt-suggestion-chip 配信の実体）。
      // 入力欄に残った文字の通知（input_residue）も同じ pump が流す。
      // 端末のない API 作業は、発話を含まない進捗/使用量だけ同じ一覧購読へ流す。
      return payload.type === "pane_preview" || payload.type === "input_suggestion" ||
        payload.type === "input_residue" || (payload.type === "api_agent_status" && payload.session === session && payload.restoredTexts === undefined)
        ? { type: record["type"], session, payload }
        : null;
    }
    if (record["type"] === "conversation_mode") {
      return payload.type === "mode_set_response" ? { type: record["type"], session, payload } : null;
    }
    const serverSeq = record["serverSeq"];
    return typeof serverSeq === "number" && Number.isInteger(serverSeq) && serverSeq >= 0
      ? { type: record["type"], session, serverSeq, payload } : null;
  }
  return decodeRelay(record);
}

/**
 * Hub envelope 内の ControlMessage を復元する。
 *
 * 現行 Hub は flat wire を送る。一世代前の Hub は TypeScript の内部表現を
 * JSON.stringify していたため、tool_activity.activity / subagent_node.node だけ nested だった。
 * engine と daemon のローリング更新中にそれらを捨てないよう、Hub 内部境界に限って旧形を
 * flat へ正規化する。外向け ControlMessage decoder の厳格な wire 契約は緩めない。
 */
function decodeHubControlPayload(value: unknown): ControlMessage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  try {
    return decodeControlMessageRecord(value);
  } catch {
    // legacy nested payload は下で限定的に正規化する。
  }
  const record = value as Record<string, unknown>;
  const nestedKey = record["type"] === "tool_activity" || record["type"] === "session_tool_activity"
    ? "activity"
    : record["type"] === "subagent_node" ? "node" : null;
  if (nestedKey === null) return null;
  const nested = record[nestedKey];
  if (typeof nested !== "object" || nested === null || Array.isArray(nested)) return null;
  const flattened: Record<string, unknown> = {
    ...record,
    ...nested as Record<string, unknown>,
    type: record["type"],
  };
  delete flattened[nestedKey];
  if (record["v"] !== undefined) flattened["v"] = record["v"];
  else delete flattened["v"];
  try {
    return decodeControlMessageRecord(flattened);
  } catch {
    return null;
  }
}

function parseRecord(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function decodeProcessing(record: Record<string, unknown>): SessionProcessingMessage | null {
  const session = record["session"];
  const state = record["state"];
  const event = record["event"];
  const atMs = record["atMs"];
  const sinceMs = record["sinceMs"];
  const promptId = claudePromptId(record["promptId"]);
  return record["type"] === "session_processing" && typeof session === "string" && session.length > 0 &&
    (state === "active" || state === "done")
    ? {
      type: "session_processing", session, state,
      ...(typeof event === "string" ? { event } : {}),
      ...(typeof atMs === "number" && Number.isFinite(atMs) ? { atMs } : {}),
      ...(typeof sinceMs === "number" && Number.isFinite(sinceMs) && sinceMs > 0 ? { sinceMs } : {}),
      ...(typeof record["promptDigest"] === "string" && /^[a-f0-9]{32}$/.test(record["promptDigest"])
        ? { promptDigest: record["promptDigest"] } : {}),
      ...(promptId !== undefined ? { promptId } : {}),
    }
    : null;
}

function decodeRelay(record: Record<string, unknown>): EngineRelayMessage | null {
  const processing = decodeProcessing(record);
  if (processing !== null) return processing;
  const type = record["type"];
  const session = record["session"];
  const id = record["id"];
  if (typeof session !== "string" || !session || typeof id !== "string" || !id) return null;
  if (type === "question_event") {
    const event = record["event"];
    if (event === "dismiss") return { type, session, id, event };
    if (event === "prompt" && Array.isArray(record["questions"]) && record["questions"].length > 0) {
      return { type, session, id, event, questions: record["questions"] as QuestionPromptQuestion[] };
    }
    return null;
  }
  const kind = record["kind"];
  if (kind !== "question" && kind !== "approval") return null;
  if (type === "remote_pending_cleared") return { type, v: numberOrOne(record["v"]), id, session, kind };
  if (type === "remote_pending" && typeof record["summary"] === "string") {
    return { type, v: numberOrOne(record["v"]), id, session, kind,
      ...(typeof record["tool"] === "string" ? { tool: record["tool"] } : {}), summary: record["summary"],
      ...(record["sandboxRetry"] === true ? { sandboxRetry: true } : {}),
      ...(typeof record["reason"] === "string" ? { reason: record["reason"] } : {}) };
  }
  return null;
}

function isPendingQuestion(value: unknown): value is { id: string; questions: QuestionPromptQuestion[] } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record["id"] === "string" && Array.isArray(record["questions"]);
}

function isPendingQuestionSnapshotEntry(value: unknown): value is PendingQuestionSnapshotEntry {
  if (!isPendingQuestion(value) || value.id.length === 0) return false;
  const session = (value as unknown as Record<string, unknown>)["session"];
  return typeof session === "string" && session.length > 0;
}

function numberOrOne(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 1;
}

function optionalNonnegativeNumber(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
