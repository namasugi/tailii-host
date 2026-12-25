import { isReviewCardPut, reviewCardPutDeckID } from "../chat/reviewCardActivity.js";
// codexRolloutTailer.ts
// tailii (TS host) — codex（OpenAI Codex CLI）会話出力キャプチャ（rollout tail）
// claude 用 TranscriptTailer の codex 版。`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` を
// tail し、`event_msg`（user_message / agent_message / token_count）を
// `chat_output` デルタ（1 ターン = 1 streamId、確定で eof:true）へ変換する。
//
// claude との差:
//   - 解決キーが「claude projects slug」ではなく「session_meta.payload.cwd == 実 cwd」。
//     rollout は日付ディレクトリに散らばるため、cwd 一致の最新 rollout を走査で選ぶ。会話 id を指名したときは、
//     作業フォルダを途中で変えた会話（session_meta は始めたときの値のまま）も、rollout に記録された cwd で照合する。
//   - 本文は event_msg から、tool 実行（コマンド/ファイル変更/プラン）は item_completed（旧形式は response_item と
//     patch_apply_end）から tool_activity カードへ写像する（codex-tool-cards）。
//   - reasoning の利用者向け要約は response_item から読む。

import { turnErrorMessage } from "./codexSystemNotice.js";
import { codexTurnError, type CodexTurnError } from "./codexTurnError.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PROTOCOL_V1, type ControlMessage, type ToolActivity } from "../protocol.js";
import { canonicalPath } from "../shared/paths.js";
import {
  createCompressedRolloutReadStream,
  isCompressedRollout,
  isRolloutFileName,
  readCompressedRollout,
  readRolloutHead,
} from "./rolloutFile.js";
import { rolloutCwdHistory, rolloutCwdHistoryInBuffer } from "./rolloutCwd.js";
import { abortableSleep } from "../shared/sleep.js";
import {
  codexCommandActivity,
  codexRolloutItemActivity,
  hasUnreadableCommand,
  rolloutPatchApplyActivities,
  rolloutResponseItemToolActivities,
  toolActivityMessage,
} from "./codexToolActivity.js";
import {
  codexGoalClearedNotice,
  codexGoalNotice,
  codexGoalNoticeKey,
  codexRolloutSystemNotice,
} from "./codexSystemNotice.js";
import { codexAsyncQuestionItem, codexAsyncQuestionReplyDisplayText } from "./codexAsyncQuestion.js";
import { codexGoalFromWire, compareVersions } from "./codexAppServer.js";
import { codexRolloutMcpActivity, paginatedMcpHistory, type PaginatedMcpHistory } from "./codexMcpActivity.js";
import { codexExecRefusal, refusedActivity, refusedCommandId } from "./codexAutoReview.js";
import { isVisibleCodexMessagePhase } from "./codexMessagePhase.js";
import { codexReasoningSummaryMessage } from "./codexReasoningSummary.js";
import {
  isCodexReasoningSummarySuppressed,
  reconcileCodexReasoningSummaryTurn,
} from "./codexReasoningSummarySettings.js";
import {
  codexPlanChatOutput,
  containsProposedPlanBlock,
  stripProposedPlanBlocks,
} from "./codexPlanItem.js";

/** 履歴再生完了マーカーの streamId（claude 側と共通。iOS `ChatLogModel` と対で解釈）。 */
export const HISTORY_DONE_STREAM_ID = "pc:history-done";
/** 全履歴再生の開始。キャッシュから欠けた古い発言を新着として末尾へ追加しないための境界。 */
export const HISTORY_BEGIN_STREAM_ID = "pc:history-begin";
/** 利用中モデル通知マーカーの streamId（claude 側と共通）。 */
export const MODEL_STREAM_ID = "pc:model";
/** 現在コンテキストトークン数通知マーカーの streamId（claude 側と共通）。 */
export const CONTEXT_STREAM_ID = "pc:context";
/** モデルに割り当てられたコンテキスト窓通知マーカーの streamId。 */
export const CONTEXT_WINDOW_STREAM_ID = "pc:context-window";
/**
 * Codex の collaboration mode（"plan" | "default"）通知マーカーの streamId（codex-plan-mode）。
 * live（`thread/settings/updated` と購読時の controller 現在値）からだけ配る。rollout の
 * `task_started.collaboration_mode_kind` は過去の turn の mode なので配らない（トグルを実績で上書きしない）。
 */
export const COLLABORATION_MODE_STREAM_ID = "pc:collab";

/** rollout が持つ Codex turn の権威ライフサイクル。App Server 通知欠落時の照合に使う。 */
export interface CodexTurnLifecycleEvent extends CodexTurnError {
  state: "active" | "done";
  turnId: string;
  /** done の終わり方（task_complete = 完了 / error 付きの task_complete = 失敗 / turn_aborted = 中断, push v1）。 */
  outcome?: "completed" | "failed" | "interrupted";
  /** 失敗の本文（利用者向け）。 */
  errorMessage?: string;
}

/** 既定の codex セッションルート（`~/.codex/sessions`）。 */
export function defaultCodexSessionsRoot(): string {
  return path.join(os.homedir(), ".codex", "sessions");
}

/** session_meta 行の解決で読み取る先頭バイト上限（base_instructions が大きいため広めに取る）。 */
const META_READ_LIMIT_BYTES = 512 * 1024;

export interface CodexRolloutTailerOptions {
  /** 追記ポーリング間隔（ms）。既定 50ms。 */
  pollIntervalMs?: number;
  /** tail 継続の最大 ms。null/未指定なら EOF で即終了（tail しない）。 */
  tailDeadlineMs?: number | null;
  /** EOF 後も abort まで無期限に tail するか。既定 false（本番 engine は true）。 */
  tailIndefinitely?: boolean;
  /** 初回 EOF で履歴再生完了マーカーを流すか。既定 false。 */
  emitReplayDoneMarker?: boolean;
  /**
   * agent_message が EOF へ到達した際、安定 item id を持つ response_item を待つ上限。
   * 現行 Codex の実測最大遅延を超える 3 秒を既定とし、旧 rollout は上限後に従来 ID へ戻す。
   */
  assistantMirrorGraceMs?: number;
  /** rollout 走査ルート。テスト注入用。省略時は `~/.codex/sessions`。 */
  sessionsRoot?: string;
  /**
   * 初回 EOF では履歴中の最新状態を、その後は追記された状態を通知する。
   * App Server の `turn/completed` 欠落時だけ、呼び出し側が現在 turn ID と照合して補完する。
   */
  onTurnLifecycle?: (event: CodexTurnLifecycleEvent) => void;
}

/** コマンドの呼び出し。カードは結果が届いてから出す。 */
interface CommandCall {
  /** 呼び出しの文面から作ったカード（パッチだけに見えるスクリプトは空）。実行の記録が残る会話では使わない。 */
  cards: ToolActivity[];
  /** 断られたときに、代わりに出すカード（codex-auto-review）。 */
  refused: ToolActivity;
}

interface TailState {
  threadId: string | null;
  mcpHistory: PaginatedMcpHistory | undefined;
  /** 動いたコマンドが item_completed に残る会話か。コマンドのカードを、その記録と呼び出しの文面のどちらから出すかを決める。 */
  recordsCommands: boolean;
  /** `session_meta` を読んだ会話の id（自分と、枝分かれの元）。 */
  metaThreadIds: Set<unknown>;
  sawSessionMeta: boolean;
  turnId: string | null;
  firstTurnUserSeen: boolean;
  firstLegacyUser: string | null;
  suppressReasoningForTurn: boolean;
  reasoningSequence: number;
  /** 結果を待っているコマンドの呼び出し（call_id 別）。 */
  commandCalls: Map<string, CommandCall>;
  seq: number;
  lastModel: string | null;
  lastContextTokens: number | null;
  lastContextWindow: number | null;
  /**
   * Codex は assistant 本文を event_msg と response_item の 2 行へ同時に保存する。
   * response_item の id は App Server live item と共通なので、1 行だけ先読みして
   * rollout / live の streamId を一致させる。旧 rollout で mirror が無い場合は
   * 次の行または EOF で従来の codex-turn-N へフォールバックする。
   */
  pendingAssistantEvent: {
    text: string;
    phase: string | undefined;
    legacyStreamId: string;
    /** newerThanMs より古い行（差分の起点より前）から生まれた保留。確定しても出力しない。 */
    beforeNewerThan?: boolean;
  } | null;
  pendingAssistantEOFStartedAtMs: number | null;
  /** 直近に注記した目標の照合キー（進捗だけの thread_goal_updated では注記しない）。 */
  lastGoalNoticeKey: string | null;
  /** 直近に見た目標の createdAt（解除注記の identity。live 側の applyGoal と同じ規則）。 */
  lastGoalCreatedAt: number | null;
}

type RolloutRecord = { type?: unknown; payload?: unknown; timestamp?: unknown };

function createTailState(): TailState {
  return {
    threadId: null,
    mcpHistory: undefined,
    recordsCommands: false,
    metaThreadIds: new Set(),
    sawSessionMeta: false,
    turnId: null,
    firstTurnUserSeen: false,
    firstLegacyUser: null,
    suppressReasoningForTurn: false,
    reasoningSequence: 0,
    commandCalls: new Map(),
    seq: 0,
    lastModel: null,
    lastContextTokens: null,
    lastContextWindow: null,
    pendingAssistantEvent: null,
    pendingAssistantEOFStartedAtMs: null,
    lastGoalNoticeKey: null,
    lastGoalCreatedAt: null,
  };
}

export class CodexRolloutTailer {
  private readonly pollIntervalMs: number;
  private readonly tailDeadlineMs: number | null;
  private readonly tailIndefinitely: boolean;
  private readonly emitReplayDoneMarker: boolean;
  private readonly assistantMirrorGraceMs: number;
  private readonly sessionsRoot: string;
  private onTurnLifecycle: ((event: CodexTurnLifecycleEvent) => void) | null;

  constructor(options: CodexRolloutTailerOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
    this.tailDeadlineMs = options.tailDeadlineMs ?? null;
    this.tailIndefinitely = options.tailIndefinitely ?? false;
    this.emitReplayDoneMarker = options.emitReplayDoneMarker ?? false;
    this.assistantMirrorGraceMs = Math.max(0, options.assistantMirrorGraceMs ?? 3_000);
    this.sessionsRoot = options.sessionsRoot ?? defaultCodexSessionsRoot();
    this.onTurnLifecycle = options.onTurnLifecycle ?? null;
  }

  /** ChatTailController が注入済み tailer にも lifecycle observer を結線するための設定口。 */
  setTurnLifecycleObserver(
    observer: ((event: CodexTurnLifecycleEvent) => void) | null,
  ): void {
    this.onTurnLifecycle = observer;
  }

  /** この tailer の走査ルートで `cwd` 対応の rollout を解決する（未出現は null）。 */
  resolve(
    cwd: string,
    newerThanMs: number | null = null,
    preferredSessionId: string | null = null,
  ): string | null {
    return CodexRolloutTailer.resolveRollout(cwd, this.sessionsRoot, newerThanMs, preferredSessionId);
  }

  /** ページ用の有限再生。圧縮済み rollout も、その場で展開しながら同じ変換器へ通す。 */
  async *streamHistory(
    cwd: string, preferredSessionId: string | null, signal: AbortSignal,
  ): AsyncGenerator<ControlMessage, void, void> {
    signal.throwIfAborted();
    const resolved = CodexRolloutTailer.resolveRollout(cwd, this.sessionsRoot, null, preferredSessionId, true);
    if (resolved === null) throw new Error("rollout not found");
    if (!isCompressedRollout(resolved)) {
      yield* this.runTail(resolved, null, signal, true);
      return;
    }
    const state = createTailState();
    const input = createCompressedRolloutReadStream(resolved, signal);
    let parts: Buffer[] = [];
    let length = 0;
    const take = (suffix: Buffer): Buffer => {
      const line = parts.length === 0 ? suffix : Buffer.concat([...parts, suffix], length + suffix.length);
      parts = [];
      length = 0;
      return line;
    };
    try {
      for await (const chunk of input) {
        signal.throwIfAborted();
        const data = chunk as Buffer;
        let start = 0;
        let nl = data.indexOf(0x0a);
        while (nl >= 0 && !signal?.aborted) {
          signal.throwIfAborted();
          yield* emitLine(take(data.subarray(start, nl)), state);
          start = nl + 1;
          nl = data.indexOf(0x0a, start);
        }
        if (start < data.length) {
          const rest = Buffer.from(data.subarray(start));
          parts.push(rest);
          length += rest.length;
        }
        // 圧縮がよく効く履歴でも、取消・期限のタイマーに必ず制御を返す。
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      signal.throwIfAborted();
      // 平文の従来 EOF 処理と同じく、保留本文を確定してから改行の無い最終行を解釈する。
      yield* flushPendingAssistantEvent(state);
      if (length > 0) yield* emitLine(take(Buffer.alloc(0)), state);
    } finally {
      input.destroy();
    }
  }

  /**
   * `cwd` に対応する rollout JSONL を解決して tail する。
   * まだ無ければ出現をポーリングで待つ（無期限 tail は abort まで、上限 tail は deadline まで）。
   */
  async *streamForCwd(
    cwd: string,
    newerThanMs: number | null = null,
    signal?: AbortSignal,
    preferredSessionId: string | null = null,
  ): AsyncGenerator<ControlMessage, void, void> {
    const start = Date.now();
    let resolved: string | null = null;
    let discoveryDelayMs = Math.min(this.pollIntervalMs, 1_000);
    while (!signal?.aborted) {
      resolved = CodexRolloutTailer.resolveRollout(
        cwd,
        this.sessionsRoot,
        newerThanMs,
        preferredSessionId,
      );
      if (resolved !== null) break;
      if (!this.tailIndefinitely) {
        if (this.tailDeadlineMs === null || Date.now() - start >= this.tailDeadlineMs) return;
      }
      const remaining = this.tailIndefinitely ? discoveryDelayMs
        : Math.min(discoveryDelayMs, Math.max(0, this.tailDeadlineMs! - (Date.now() - start)));
      await abortableSleep(remaining, signal);
      // 出現待ちだけを間引く。解決後の追記 tail は従来の間隔に戻す。
      discoveryDelayMs = Math.min(discoveryDelayMs * 2, 1_000);
    }
    if (resolved !== null && !signal?.aborted) {
      yield* this.runTail(resolved, newerThanMs, signal);
    }
  }

  /**
   * `sessionsRoot` 配下（日付階層）から `cwd` 一致の rollout を解決する。
   * 各 *.jsonl の先頭行 `session_meta.payload.cwd` を canonical 比較し、mtime 最新を選ぶ。
   * newerThanMs 指定時はそれより後に更新された rollout のみを候補にする。無ければ null。
   * ただし会話 id（preferredSessionId）で指定した rollout は更新時刻で除外しない: 起点より後に書き込みの
   * 無い会話でも開いて、差分（空）と履歴完了マーカーを返す（除外すると出現待ちのまま done が出ない,
   * reattach-since）。起点より前の行は tail 側が行の timestamp で落とす。
   */
  static resolveRollout(
    cwd: string,
    sessionsRoot: string,
    newerThanMs: number | null = null,
    preferredSessionId: string | null = null,
    includeCompressed = false,
  ): string | null {
    const target = canonicalPath(cwd);
    const files = listRolloutFiles(sessionsRoot, preferredSessionId, includeCompressed);
    // 最新から順に見て、cwd 一致の最初の 1 本を返す（新しい会話を優先）。
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || Number(isCompressedRollout(a.path)) - Number(isCompressedRollout(b.path)));
    for (const file of files) {
      if (preferredSessionId === null && newerThanMs !== null && file.mtimeMs <= newerThanMs) continue;
      const meta = readRolloutMeta(file.path);
      if (meta === null) continue;
      if (preferredSessionId !== null && meta.id !== preferredSessionId) continue;
      if (canonicalPath(meta.cwd) === target) return file.path;
      // 作業フォルダを途中で変えた会話（session-workdir-change）: 会話の記録の cwd は今の値で、session_meta は始めた
      // ときの値のまま。会話 id で指名したときだけ、この rollout にその cwd が記録されていれば（変更・ターンの記録）
      // この会話のものとして採る。記録に無い cwd の同じ id のコピー（別の会話の写し）は従来どおり採らない。
      if (preferredSessionId !== null && recordedCwds(file.path).some((cwd) => canonicalPath(cwd) === target)) {
        return file.path;
      }
    }
    return null;
  }

  /** 単一 rollout JSONL を頭から読み、tail する共有ループ（TranscriptTailer と同構造）。 */
  private async *runTail(
    rolloutPath: string,
    newerThanMs: number | null,
    signal?: AbortSignal,
    historyOnly = false,
  ): AsyncGenerator<ControlMessage, void, void> {
    let fd: number;
    try {
      fd = fs.openSync(rolloutPath, "r");
    } catch (error) {
      if (historyOnly) throw error;
      return;
    }
    try {
      let position = 0;
      let lineParts: Buffer[] = [];
      let lineBytes = 0;
      const takeLine = (suffix?: Buffer): Buffer => {
        if (suffix !== undefined) {
          lineParts.push(suffix);
          lineBytes += suffix.length;
        }
        const line = Buffer.concat(lineParts, lineBytes);
        lineParts = [];
        lineBytes = 0;
        return line;
      };
      const state = createTailState();
      const start = Date.now();
      let announcedReplayDone = false;
      let lifecycleCaughtUp = false;
      let latestLifecycle: CodexTurnLifecycleEvent | null = null;
      const chunk = Buffer.alloc(64 * 1024);
      let bytesSinceYield = 0;
      if ((this.emitReplayDoneMarker || historyOnly) && newerThanMs === null) {
        yield marker(HISTORY_BEGIN_STREAM_ID, "");
      }

      while (!signal?.aborted) {
        let bytesRead = 0;
        try {
          bytesRead = fs.readSync(fd, chunk, 0, chunk.length, position);
        } catch (error) {
          if (historyOnly) throw error;
          bytesRead = 0;
        }

        if (bytesRead === 0) {
          // event_msg と response_item は隣接行だが、別 write で数秒遅れることがある。
          // 履歴完了を先に出すと Hub が tail を止めて alias を永久に失うため、有限 tail の
          // deadline または grace 上限まで待ってから旧 rollout として確定する。
          if (state.pendingAssistantEvent !== null) {
            const now = Date.now();
            state.pendingAssistantEOFStartedAtMs ??= now;
            const finiteTailExpired = !this.tailIndefinitely &&
              (this.tailDeadlineMs === null || now - start >= this.tailDeadlineMs);
            const mirrorWaitRemaining =
              this.assistantMirrorGraceMs - (now - state.pendingAssistantEOFStartedAtMs);
            if (!finiteTailExpired && mirrorWaitRemaining > 0) {
              await abortableSleep(Math.min(this.pollIntervalMs, mirrorWaitRemaining), signal);
              continue;
            }
            yield* flushPendingAssistantEvent(state);
          }
          // 初回 EOF は rollout の現在状態へ追いついた境界。履歴中の terminal event を
          // 1件ずつ再通知せず、最後の lifecycle だけを照合候補として渡す。
          if (!lifecycleCaughtUp) {
            if (lineBytes > 0) {
              const record = parseRolloutRecord(takeLine().toString("utf8"));
              const lifecycle = parseTurnLifecycle(record);
              if (lifecycle !== null) latestLifecycle = lifecycle;
              yield* emitLineAfter(record, state, newerThanMs);
            }
            lifecycleCaughtUp = true;
            if (latestLifecycle !== null) this.notifyTurnLifecycle(latestLifecycle);
          }
          // 初回 EOF = 既存内容の再生完了。マーカー有効時は完了シグナルを 1 通流す。
          if ((this.emitReplayDoneMarker || historyOnly) && !announcedReplayDone) {
            announcedReplayDone = true;
            yield {
              type: "chat_output",
              v: PROTOCOL_V1,
              streamId: HISTORY_DONE_STREAM_ID,
              role: "system",
              // 追いついた時点の host 時刻（epoch ms）。iOS は同期済み時刻を host の時計で持ち、
              // 次の開き直しの起点に使う（端末との時計のずれで差分が欠けない, reattach-since）。
              text: String(Date.now()),
              eof: true,
            };
          }
          if (historyOnly) return;
          if (!this.tailIndefinitely) {
            if (this.tailDeadlineMs === null || Date.now() - start >= this.tailDeadlineMs) {
              if (lineBytes > 0) {
                const record = parseRolloutRecord(takeLine().toString("utf8"));
                yield* emitLineAfter(record, state, newerThanMs);
              }
              return;
            }
          }
          await abortableSleep(this.pollIntervalMs, signal);
          continue;
        }

        position += bytesRead;
        const data = chunk.subarray(0, bytesRead);
        let offset = 0;
        let nl = data.indexOf(0x0a);
        while (nl >= 0 && !signal?.aborted) {
          const suffix = data.subarray(offset, nl);
          const line = lineBytes > 0 ? takeLine(suffix) : suffix;
          const record = parseRolloutRecord(line.toString("utf8"));
          const lifecycle = parseTurnLifecycle(record);
          if (lifecycle !== null) {
            latestLifecycle = lifecycle;
            if (lifecycleCaughtUp) this.notifyTurnLifecycle(lifecycle);
          }
          yield* emitLineAfter(record, state, newerThanMs);
          offset = nl + 1;
          nl = data.indexOf(0x0a, offset);
        }
        if (offset < bytesRead) {
          // 再利用する読み取り buffer からコピーし、改行まで断片を保持する。
          // 数MBの画像行を4KBごとに全コピーしていた二乗コストを避ける。
          const rest = Buffer.from(data.subarray(offset));
          lineParts.push(rest);
          lineBytes += rest.length;
        }
        bytesSinceYield += bytesRead;
        if (bytesSinceYield >= 1024 * 1024) {
          bytesSinceYield = 0;
          // 本文を出さない画像行の走査中も、切断・送信・購読解除を処理できるようにする。
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // 二重 close 等は無視。
      }
    }
  }

  private notifyTurnLifecycle(event: CodexTurnLifecycleEvent): void {
    try {
      this.onTurnLifecycle?.(event);
    } catch {
      // lifecycle 補完は診断的な副経路。本文 tail を observer 例外で止めない。
    }
  }
}

/**
 * 差分（newerThanMs）では起点より後の rollout 行だけを再送し、既表示本文を backfill しない。
 * 起点より前の行も読んで状態（`codex-turn-N` の連番・保留・現在モデル等）だけは進める。捨てると
 * 連番が 1 から振り直され、新しい応答が既表示の行と同じ streamId になって iOS に読み飛ばされる
 * （reattach-since）。
 */
function* emitLineAfter(
  record: RolloutRecord | null,
  state: TailState,
  newerThanMs: number | null,
): Generator<ControlMessage, void, void> {
  if (newerThanMs !== null && lineTimestampMs(record) <= newerThanMs) {
    for (const _ of emitParsedLine(record, state)) { /* 起点より前: 状態だけ進めて出力しない */ }
    if (state.pendingAssistantEvent !== null) state.pendingAssistantEvent.beforeNewerThan = true;
    return;
  }
  yield* emitParsedLine(record, state);
}

function parseRolloutRecord(text: string): RolloutRecord | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed as RolloutRecord : null;
  } catch {
    return null;
  }
}

function lineTimestampMs(record: RolloutRecord | null): number {
  const timestamp = record?.timestamp;
  if (typeof timestamp === "string") {
    const at = Date.parse(timestamp);
    return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
  }
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) {
    return timestamp < 10_000_000_000 ? timestamp * 1_000 : timestamp;
  }
  return Number.NEGATIVE_INFINITY;
}

function parseTurnLifecycle(record: RolloutRecord | null): CodexTurnLifecycleEvent | null {
  try {
    if (record?.type !== "event_msg" ||
      typeof record.payload !== "object" || record.payload === null ||
      Array.isArray(record.payload)) return null;
    const payload = record.payload as { type?: unknown; turn_id?: unknown; error?: unknown };
    if (
      payload.type !== "task_started" &&
      payload.type !== "task_complete" &&
      payload.type !== "turn_aborted"
    ) return null;
    if (typeof payload.turn_id !== "string" || payload.turn_id.length === 0) return null;
    if (payload.type === "task_started") return { state: "active", turnId: payload.turn_id };
    if (payload.type === "turn_aborted") return { state: "done", turnId: payload.turn_id, outcome: "interrupted" };
    const failed = typeof payload.error === "object" && payload.error !== null;
    const errorMessage = failed ? turnErrorMessage(payload.error) : null;
    return {
      state: "done",
      turnId: payload.turn_id,
      outcome: failed ? "failed" : "completed",
      ...(failed ? codexTurnError(payload.error) : {}),
      ...(errorMessage !== null ? { errorMessage } : {}),
    };
  } catch {
    return null;
  }
}

/** rollout ファイル（mtime 付き）を日付階層から列挙する。 */
// 日付部分の後ろが会話 UUID。日付を決め打ちせず、移動・同一 ID の複数ファイルも毎回照合する。
const ROLLOUT_SESSION_ID = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/iu;

function listRolloutFiles(sessionsRoot: string, preferredSessionId: string | null, includeCompressed: boolean): { path: string; mtimeMs: number }[] {
  const out: { path: string; mtimeMs: number }[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.isFile()) {
        const compressed = entry.name.endsWith(".jsonl.zst");
        if (!compressed && !entry.name.endsWith(".jsonl")) continue;
        // 規則の分かる別 ID は stat / open すらしない。旧形式・改名された名前は従来の先頭解析へ。
        const namedId = ROLLOUT_SESSION_ID.exec(entry.name)?.[1];
        if (preferredSessionId !== null && namedId !== undefined && namedId.toLowerCase() !== preferredSessionId.toLowerCase()) continue;
        // 継続 tail は平文の出現を待つ。有限のページ再生だけ圧縮済みファイルも読める。
        if (compressed && (!includeCompressed || !isRolloutFileName(entry.name))) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(p).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        out.push({ path: p, mtimeMs });
      }
    }
  };
  walk(sessionsRoot);
  return out;
}

/** 圧縮 rollout の作業フォルダの履歴を読むために解凍する上限（解凍後）。超える会話は先頭の cwd だけで照合する。 */
const COMPRESSED_CWD_HISTORY_LIMIT_BYTES = 64 * 1024 * 1024;

/** rollout に記録された作業フォルダ（読めなければ空）。平文は伸びた分だけ読み足すメモ付き。 */
function recordedCwds(rolloutPath: string): string[] {
  try {
    if (!isCompressedRollout(rolloutPath)) return [...rolloutCwdHistory(rolloutPath)];
    const content = readCompressedRollout(rolloutPath, COMPRESSED_CWD_HISTORY_LIMIT_BYTES);
    return content === null ? [] : [...rolloutCwdHistoryInBuffer(content)];
  } catch {
    return [];
  }
}

/** rollout の先頭 `session_meta` 行から `payload.cwd` を読む。読めなければ null。 */
function readRolloutMeta(rolloutPath: string): { id: string | null; cwd: string } | null {
  try {
    const slice = readRolloutHead(rolloutPath, META_READ_LIMIT_BYTES, (head) => head.includes(0x0a));
    const bytesRead = slice.length;
    if (bytesRead === 0) return null;
    const nl = slice.indexOf(0x0a);
    const firstLine = (nl >= 0 ? slice.subarray(0, nl) : slice).toString("utf8");
    const parsed = JSON.parse(firstLine) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "session_meta"
    ) {
      const payload = (parsed as { payload?: unknown }).payload;
      if (typeof payload === "object" && payload !== null) {
        const cwd = (payload as { cwd?: unknown }).cwd;
        const id = (payload as { id?: unknown }).id;
        if (typeof cwd === "string" && cwd.length > 0) {
          return { id: typeof id === "string" && id.length > 0 ? id : null, cwd };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * codex rollout の 1 行（JSONL）をパースし、生成メッセージを列挙する。
 * 対象:
 *   - turn_context → 利用中モデルマーカー
 *   - `event_msg`:
 *     - user_message  → user ロールの chat_output
 *     - agent_message（commentary / final_answer）→ assistant ロールの chat_output
 *     - token_count   → コンテキストトークン数／窓マーカー
 *     - patch_apply_end / item_completed の FileChange → ファイル変更カード（tool_activity, codex-tool-cards）
 *     - item_completed の CommandExecution → コマンド実行カード
 *     - item_completed/McpToolCall または mcp_tool_call_end → MCP 操作カード、error / warning → system 注記
 *     - task_complete（error 付き）/ turn_aborted → 失敗・中断の system 注記（live の turn/completed と同じ）
 *   - `response_item`:
 *     - custom_tool_call "exec" / function_call "exec_command" → コマンド実行カード（実行の記録が残らない会話だけ）
 *     - function_call "update_plan" → プラン更新カード
 * 解釈できない行・対象外イベントはスキップ。
 */
export function* emitLine(line: Buffer, state: TailState): Generator<ControlMessage, void, void> {
  const text = line.toString("utf8").replaceAll("\r", "");
  yield* emitParsedLine(parseRolloutRecord(text), state);
}

function* emitParsedLine(record: RolloutRecord | null, state: TailState): Generator<ControlMessage, void, void> {
  if (record === null) return;
  const firstLegacyUser = state.firstLegacyUser;
  state.firstLegacyUser = null;
  if (record.type === "session_meta") {
    const meta = asRecord(record.payload);
    const id = meta?.["id"];
    if (state.threadId === null && typeof id === "string" && id.length > 0) state.threadId = id;
    if (!state.sawSessionMeta) {
      state.sawSessionMeta = true;
      state.mcpHistory = paginatedMcpHistory(meta?.["history_mode"], meta?.["cli_version"]);
    }
    // 0.153.4 から、新しい会話はページ化して始まる。それより前の会話は、後で旧形式からページ化へ書き換えられたもの
    // かもしれず、書き換えた部分にコマンドの記録は無い（続きを新しい版で話せば、そこからは残る）。
    // 枝分かれした会話には、元の会話の meta と行がそのまま続くので、会話ごとに決める。同じ会話の meta は、記憶の
    // 設定などを変えると途中に書き足される（版は始めたときのまま）ので、もう残り始めていれば変えない。
    const recordsFromStart = meta?.["history_mode"] === "paginated" &&
      compareVersions(String(meta["cli_version"]), "0.153.4") >= 0;
    state.recordsCommands = recordsFromStart || (state.recordsCommands && state.metaThreadIds.has(id));
    state.metaThreadIds.add(id);
  }
  const lifecycle = parseTurnLifecycle(record);
  if (lifecycle !== null) {
    // 落ちて結果の残らなかった呼び出しは、ターンの切れ目で出す。
    for (const call of state.commandCalls.values()) yield* showCommandCall(state, call);
    state.commandCalls.clear();
  }
  if (lifecycle?.state === "active") assignReasoningRolloutTurn(state, lifecycle.turnId);
  if (lifecycle?.state === "done" && state.turnId === lifecycle.turnId) assignReasoningRolloutTurn(state, null);
  let mirroredAssistant = responseItemAssistant(record);
  if (mirroredAssistant !== null && containsProposedPlanBlock(mirroredAssistant.text)) {
    // プランモードの最終応答。`<proposed_plan>` ブロックは plan item（item_completed/Plan）として別に届くので
    // 本文からは外し、残り（前置き文があれば）だけを assistant 行にする。ブロックだけなら行ごと出さない
    // （live はこれを agentMessage として配らない, codex-plan-mode）。
    const remainder = stripProposedPlanBlocks(mirroredAssistant.text);
    if (remainder.length === 0) {
      yield* flushPendingAssistantEvent(state);
      return;
    }
    mirroredAssistant = { ...mirroredAssistant, text: remainder };
  }
  if (mirroredAssistant !== null) {
    const pending = state.pendingAssistantEvent;
    if (pending !== null &&
        pending.text === mirroredAssistant.text &&
        phasesMatch(pending.phase, mirroredAssistant.phase)) {
      state.pendingAssistantEvent = null;
      state.pendingAssistantEOFStartedAtMs = null;
      if (pending.beforeNewerThan === true) return;
      yield {
        type: "chat_stream_alias",
        v: PROTOCOL_V1,
        streamId: pending.legacyStreamId,
        aliasStreamIds: [`codex-item-${mirroredAssistant.id}`],
      };
      yield {
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: pending.legacyStreamId,
        role: "assistant",
        text: mirroredAssistant.text,
        eof: true,
      };
      return;
    } else {
      yield* flushPendingAssistantEvent(state);
    }
    // event_msg が newerThanMs で落ちた境界ケースでは canonical item ID をそのまま使う。
    yield {
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId: `codex-item-${mirroredAssistant.id}`,
      role: "assistant",
      text: mirroredAssistant.text,
      eof: true,
    };
    return;
  }

  // mirror ではない次行まで来たら、旧 rollout 形式として従来 ID で確定する。
  yield* flushPendingAssistantEvent(state);

  if (record.type === "turn_context") {
    const context = asRecord(record.payload);
    const turnId = context?.["turn_id"];
    if (typeof turnId === "string" && turnId.length > 0) assignReasoningRolloutTurn(state, turnId);
    const model = context?.["model"];
    if (typeof model === "string" && model.length > 0 && model !== state.lastModel) {
      state.lastModel = model;
      yield marker(MODEL_STREAM_ID, model);
    }
    return;
  }
  if (record.type === "response_item") {
    const payload = asRecord(record.payload);
    if (payload === null) return;
    if (payload["type"] === "reasoning") {
      const summary = payload["summary"];
      if (state.threadId === null || state.turnId === null || !Array.isArray(summary) || state.suppressReasoningForTurn ||
        isCodexReasoningSummarySuppressed(state.threadId, state.turnId)) return;
      state.reasoningSequence += 1;
      const id = payload["id"];
      const paragraphs = summary.flatMap((part) => {
        const entry = asRecord(part);
        return entry?.["type"] === "summary_text" ? [entry["text"]] : [];
      });
      const message = codexReasoningSummaryMessage(state.threadId, state.turnId,
        typeof id === "string" && id.length > 0 ? id : `rollout-${state.reasoningSequence}`,
        paragraphs, "complete");
      if (typeof id !== "string" || id.length === 0) message.id = message.id.replace("codex-reasoning:", "codex-reasoning-rollout:");
      if (message.paragraphs.length > 0) yield message;
      return;
    }
    const callId = payload["call_id"];
    if (typeof callId === "string" &&
      (payload["type"] === "function_call_output" || payload["type"] === "custom_tool_call_output")) {
      yield* settleCommandCall(state, callId, payload["output"]);
      return;
    }
    const activities = rolloutResponseItemToolActivities(payload);
    const script = payload["type"] === "custom_tool_call" && payload["name"] === "exec" ? payload["input"] : undefined;
    if (typeof callId === "string" && (typeof script === "string" || activities[0]?.name === "Bash")) {
      yield* holdCommandCall(state, callId, activities, script);
    } else for (const activity of activities) yield toolActivityMessage(activity);
    return;
  }
  if (record.type !== "event_msg") return;
  const payload = record.payload;
  if (typeof payload !== "object" || payload === null) return;
  const kind = (payload as { type?: unknown }).type;

  // 現行 rollout は user_message の代わりに item_completed/UserMessage を記録する。
  // response_item の user 行には開発指示も混ざるため、発話と確定したこのイベントだけを採用。
  // task_started の `collaboration_mode_kind` は「その turn の mode」= 過去の実績で、thread の現在値ではない。
  // iOS のトグルは利用者の意図なので履歴で上書きせず、`pc:collab` は live（thread/settings/updated と
  // 購読時に controller が把握している値）だけから配る。差分購読（newerThanMs 付き、history-begin 無し）では
  // iOS 側の再生ゲートが効かないため、発生元で出さない。
  if (kind === "task_started") return;

  if (kind === "thread_goal_updated" || kind === "thread_goal_cleared") {
    // 目標の設定 / 状態変化だけを注記にする（進捗更新は tokensUsed が変わるだけ）。live の
    // thread/goal/updated と同じ本文 / streamId になり、occurrence 照合で 1 回だけ出る。
    const goal = kind === "thread_goal_updated"
      ? codexGoalFromWire((payload as Record<string, unknown>)["goal"])
      : null;
    if (kind === "thread_goal_updated" && goal === null) return;
    const key = codexGoalNoticeKey(goal);
    if (key === state.lastGoalNoticeKey) return;
    // 「解除」は目標を一度でも見た後だけ意味がある（初手の cleared は無視）。
    if (goal === null && state.lastGoalNoticeKey === null) return;
    const previousCreatedAt = state.lastGoalCreatedAt;
    state.lastGoalNoticeKey = key;
    state.lastGoalCreatedAt = goal?.createdAt ?? null;
    yield (goal === null ? codexGoalClearedNotice(previousCreatedAt) : codexGoalNotice(goal)).payload;
    return;
  }

  const mcpActivity = codexRolloutMcpActivity(payload as Record<string, unknown>, state.mcpHistory);
  if (mcpActivity !== null) {
    yield toolActivityMessage(mcpActivity);
    return;
  }

  const fileChanges = rolloutPatchApplyActivities(payload as Record<string, unknown>);
  if (fileChanges.length > 0) {
    for (const activity of fileChanges) yield toolActivityMessage(activity);
    return;
  }

  if (kind === "item_completed") {
    const item = asRecord((payload as Record<string, unknown>)["item"]);
    if (item?.["type"] === "CommandExecution") state.recordsCommands = true;
    const activity = item === null ? null : codexRolloutItemActivity(item, (payload as Record<string, unknown>)["turn_id"]);
    if (activity !== null) {
      yield toolActivityMessage(activity);
      return;
    }
    if (item?.["type"] === "Plan") {
      // プランモードの提案プラン（codex-plan-mode）。live の item/completed(plan) と同じ streamId / 本文。
      const planId = item["id"];
      const planText = item["text"];
      if (typeof planId !== "string" || typeof planText !== "string") return;
      const plan = codexPlanChatOutput(planId, planText);
      if (plan !== null) yield plan;
      return;
    }
    if (item?.["type"] === "AgentMessage") {
      // 非同期質問（codex-async-question）は `event_msg/agent_message` に出ず、ここにだけ残る。live の
      // item/completed(agentMessage) と同じ streamId / 本文で出す（回答カードは live だけ。履歴では締め切り済み）。
      if (codexAsyncQuestionItem(item) === null) return;
      const id = item["id"] as string;
      const content = item["content"];
      if (!Array.isArray(content)) return;
      const text = content.flatMap((part) => {
        const record = asRecord(part);
        return record?.["type"] === "Text" && typeof record["text"] === "string" ? [record["text"]] : [];
      }).join("\n");
      if (text.length === 0) return;
      yield {
        type: "chat_output", v: PROTOCOL_V1,
        streamId: `codex-item-${id}`,
        role: "assistant", text, eof: true,
      };
      return;
    }
    if (item?.["type"] !== "UserMessage") return;
    const id = item["id"];
    const content = item["content"];
    if (typeof id !== "string" || id.length === 0 || !Array.isArray(content)) return;
    const rawText = content.flatMap((part) => {
      const record = asRecord(part);
      return record?.["type"] === "text" && typeof record["text"] === "string" ? [record["text"]] : [];
    }).join("\n");
    observeReasoningRolloutUser(state, item["client_id"], rawText.length > 0 && rawText === firstLegacyUser);
    if (rawText.length === 0) return;
    // 非同期質問への回答（封筒）は `> 質問\n\n回答` で見せる（live の codexItemToChatOutput と同じ写像）。
    const text = codexAsyncQuestionReplyDisplayText(rawText) ?? rawText;
    state.seq += 1;
    const clientId = item["client_id"];
    const streamId = typeof clientId === "string" && clientId.length > 0
      ? `codex-user-${clientId}` : `codex-item-${id}`;
    if (streamId !== `codex-item-${id}`) {
      yield {
        type: "chat_stream_alias", v: PROTOCOL_V1,
        streamId, aliasStreamIds: [`codex-item-${id}`],
      };
    }
    yield {
      type: "chat_output", v: PROTOCOL_V1,
      streamId,
      role: "user", text, eof: true,
    };
    return;
  }

  const systemNotice = codexRolloutSystemNotice(payload as Record<string, unknown>);
  if (systemNotice !== null) {
    yield systemNotice.payload;
    return;
  }

  if (kind === "agent_message") {
    // 現行 Codex は直後の response_item/message に App Server と共通の安定 item id を持つ。
    // ここでは 1 行だけ保留し、mirror が無い旧 rollout は次行/EOF で従来 ID へ戻す。
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "string" || message.length === 0) return;
    const phase = (payload as { phase?: unknown }).phase;
    if (!isVisibleCodexMessagePhase(phase)) return;
    state.seq += 1;
    state.pendingAssistantEvent = {
      text: message,
      phase,
      legacyStreamId: `codex-turn-${state.seq}`,
    };
    state.pendingAssistantEOFStartedAtMs = null;
    return;
  }

  if (kind === "user_message") {
    const message = (payload as { message?: unknown }).message;
    if (typeof message !== "string" || message.length === 0) return;
    state.seq += 1;
    const clientId = (payload as { client_id?: unknown }).client_id;
    if (!state.firstTurnUserSeen && typeof clientId !== "string") state.firstLegacyUser = message;
    observeReasoningRolloutUser(state, clientId);
    // Tailii が turn/start に渡した clientUserMessageId は rollout の client_id として
    // 保存される。ユーザー発話だけはこの安定IDを streamId に使い、アプリ再起動や
    // 上書きインストール後の履歴再生でもローカル楽観バブルと厳密に同一視できるようにする。
    const streamId = typeof clientId === "string" && clientId.length > 0
      ? `codex-user-${clientId}`
      : `codex-turn-${state.seq}`;
    yield {
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId,
      role: "user",
      text: codexAsyncQuestionReplyDisplayText(message) ?? message,
      eof: true,
    };
    return;
  }

  if (kind === "token_count") {
    const info = (payload as { info?: unknown }).info;
    if (typeof info === "object" && info !== null) {
      // total_token_usage は全ターン累積で context window と比較できない。
      // 現在の会話コンテキスト量を表す last_token_usage を使用する。
      const usage = (info as { last_token_usage?: unknown }).last_token_usage;
      if (typeof usage === "object" && usage !== null) {
        const total = (usage as { total_tokens?: unknown }).total_tokens;
        if (isNonNegativeInteger(total) && total !== state.lastContextTokens) {
          state.lastContextTokens = total;
          yield marker(CONTEXT_STREAM_ID, String(total));
        }
      }
      const contextWindow = (info as { model_context_window?: unknown }).model_context_window;
      if (isPositiveInteger(contextWindow) && contextWindow !== state.lastContextWindow) {
        state.lastContextWindow = contextWindow;
        yield marker(CONTEXT_WINDOW_STREAM_ID, String(contextWindow));
      }
    }
    return;
  }
}

function assignReasoningRolloutTurn(state: TailState, turnId: string | null): void {
  if (state.turnId === turnId) return;
  state.turnId = turnId;
  state.reasoningSequence = 0;
  state.firstTurnUserSeen = false;
  state.firstLegacyUser = null;
  state.suppressReasoningForTurn = false;
}

function observeReasoningRolloutUser(state: TailState, clientId: unknown, mirroredFirstUser = false): void {
  if ((state.firstTurnUserSeen && !mirroredFirstUser) || state.threadId === null || state.turnId === null) return;
  state.firstTurnUserSeen = true;
  if (typeof clientId === "string" && clientId.length > 0) {
    try {
      reconcileCodexReasoningSummaryTurn(state.threadId, state.turnId, clientId);
    } catch {
      // 設定の記録を確かめられないターンの要約だけを保留し、rollout の本文は進める。
      state.suppressReasoningForTurn = true;
    }
  }
}

/**
 * コマンドの呼び出しを、結果が届くまで控える。実行の記録が残るか・断られたか・確認カードを出したかが、そこで決まる。
 * 先に「実行済み」と出すと、断られたときに直しきれない（live へ切り替わった後の行は、番号が合うものしか配らない）。
 */
function* holdCommandCall(
  state: TailState, callId: string, cards: ToolActivity[], script: unknown,
): Generator<ControlMessage, void, void> {
  // 断られたのがどれかは結果に無い。コマンドを 1 つに決められないスクリプトは、全体を 1 枚にする。
  const refused = typeof script === "string" && (cards.length !== 1 || hasUnreadableCommand(script))
    ? codexCommandActivity(callId, script) : cards[0]!;
  const oldest = state.commandCalls.entries().next().value;
  if (oldest !== undefined && state.commandCalls.size >= 32) {
    yield* showCommandCall(state, oldest[1]);
    state.commandCalls.delete(oldest[0]);
  }
  const id = script === undefined ? callId : refusedCommandId(state.turnId, refused);
  state.commandCalls.set(callId, { cards, refused: { ...refused, id } });
}

function* settleCommandCall(state: TailState, callId: string, output: unknown): Generator<ControlMessage, void, void> {
  const call = state.commandCalls.get(callId);
  if (call === undefined) return;
  state.commandCalls.delete(callId);
  const refusal = codexExecRefusal(callOutputText(output));
  // 利用者が断ったコマンドは、記録の残る会話なら実行の記録（declined）から出る。
  if (refusal !== null && !(state.recordsCommands && refusal.denial === "user-rejected")) {
    yield toolActivityMessage(refusedActivity(call.refused, refusal));
    return;
  }
  const [card, second] = call.cards;
  if (second === undefined && isReviewCardPut(card?.command ?? "")) {
    const deckId = rolloutReviewDeckId(output);
    if (deckId !== undefined) card!.reviewDeckId = deckId;
  }
  yield* showCommandCall(state, call);
}

function* showCommandCall(state: TailState, call: CommandCall): Generator<ControlMessage, void, void> {
  // 記録の残る会話のコマンドは、実行の記録（上の CommandExecution）から出す。スクリプトの文面からは動いた
  // コマンドが分からず、live のカードと id も合わないので、端末に保存済みのカードと二重になる。
  if (state.recordsCommands) return;
  for (const card of call.cards) yield toolActivityMessage(card);
}

function callOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return "";
  return output.map((entry: unknown) => asRecord(entry)?.["text"]).filter((part) => typeof part === "string").join("\n");
}

function rolloutReviewDeckId(output: unknown): string | undefined {
  const text = callOutputText(output);
  const direct = reviewCardPutDeckID(text);
  if (direct !== undefined) return direct;
  // Shell tool results may prefix stdout with execution metadata. Do not treat a line
  // of arbitrary output as the CLI reply, or a failed command as a successful put.
  const match = /^(?:((?:Chunk ID|Wall time|Process exited with code|Original token count|Total output lines|exit_code)[^\n]*)\n)+(?:Final )?Output:[ \t]*\n/i.exec(text.trimStart());
  if (match === null) return undefined;
  const exit = /(?:Process exited with code|exit_code:)\s*(-?\d+)/i.exec(match[0]);
  if (exit !== null && Number(exit[1]) !== 0) return undefined;
  return reviewCardPutDeckID(text.trimStart().slice(match[0].length));
}

function* flushPendingAssistantEvent(
  state: TailState,
): Generator<ControlMessage, void, void> {
  const pending = state.pendingAssistantEvent;
  if (pending === null) return;
  state.pendingAssistantEvent = null;
  state.pendingAssistantEOFStartedAtMs = null;
  if (pending.beforeNewerThan === true) return;
  yield {
    type: "chat_output",
    v: PROTOCOL_V1,
    streamId: pending.legacyStreamId,
    role: "assistant",
    text: pending.text,
    eof: true,
  };
}

function responseItemAssistant(
  record: { type?: unknown; payload?: unknown },
): { id: string; text: string; phase: string | undefined } | null {
  if (record.type !== "response_item") return null;
  const payload = asRecord(record.payload);
  if (payload?.["type"] !== "message" || payload["role"] !== "assistant") return null;
  const id = payload["id"];
  if (typeof id !== "string" || id.length === 0) return null;
  const phase = payload["phase"];
  if (!isVisibleCodexMessagePhase(phase)) return null;
  const content = payload["content"];
  if (!Array.isArray(content)) return null;
  const text = content.flatMap((part) => {
    const item = asRecord(part);
    return item?.["type"] === "output_text" && typeof item["text"] === "string"
      ? [item["text"] as string]
      : [];
  }).join("\n");
  if (text.length === 0) return null;
  return { id, text, phase };
}

function phasesMatch(left: string | undefined, right: string | undefined): boolean {
  return left === right || left === undefined || right === undefined;
}

function marker(streamId: string, text: string): ControlMessage {
  return {
    type: "chat_output",
    v: PROTOCOL_V1,
    streamId,
    role: "system",
    text,
    eof: true,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}
