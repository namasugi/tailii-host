// agyChatMapper.ts
// agy の正規化イベント（AgyEvent）列を Tailii の ControlMessage（chat_output / chat_stream_alias / tool_activity）列へ写像する純粋な状態機械。
// ライブ受信と session/load の再送の双方で、同一の発言に同一の streamId を割り当てる。

import * as path from "node:path";
import { toolActivityMessage } from "../codex/codexToolActivity.js";
import { CONTEXT_STREAM_ID, CONTEXT_WINDOW_STREAM_ID } from "../codex/codexRolloutTailer.js";
import {
  PROTOCOL_V1,
  type ControlMessage,
  type ToolActivity,
} from "../protocol.js";
import { extractAgyQuestions, type AgyEvent, type AgyQuestion, type AgyToolEvent } from "./agyEvents.js";
import { AgyAssistantTextGuard, stripAgyInlineSystemMessages } from "./agyInlineSystemMessage.js";

export const MAX_AGY_COMMAND_CHARACTERS = 8_000;
export const MAX_AGY_DESCRIPTION_CHARACTERS = 2_000;

export interface AgyChatMapperOptions {
  providerSessionId: string;
}

export interface AgyStartTurnOptions {
  clientUserMessageId?: string | null;
  text?: string;
}

interface QueuedTurn {
  clientUserMessageId: string | null;
  text?: string;
}

type MappingMode = "live" | "replay";

/**
 * 1 会話ぶんの AgyEvent → ControlMessage 変換状態機械。
 */
export class AgyChatMapper {
  readonly providerSessionId: string;

  private currentTurnIndex = -1;
  private nextAssistantIndex = 0;
  private openAssistantStreamId: string | null = null;
  /** ライブで流れている発言から、混ざって届くシステムの知らせを除く。 */
  private readonly assistantGuard = new AgyAssistantTextGuard();
  private suppressAssistant = false;
  private turnHasUserMessage = false;
  private turnHasNonUserActivity = false;
  private currentTurnClientUserMessageId: string | null = null;
  private ignoreLiveUserEchoInCurrentTurn = false;
  private readonly seenToolCallIds = new Set<string>();
  private replayQuestion: { toolCallId: string; questions: AgyQuestion[] } | null = null;
  private readonly openQuestionToolCallIds = new Set<string>();
  private readonly resolvedQuestionToolCallIds = new Set<string>();
  private readonly queuedTurns: QueuedTurn[] = [];

  constructor(optionsOrSessionId: AgyChatMapperOptions | string) {
    this.providerSessionId =
      typeof optionsOrSessionId === "string"
        ? optionsOrSessionId
        : optionsOrSessionId.providerSessionId;
  }

  /** 現在のユーザーターン番号 N（最初のターン開始前は -1）。 */
  get turnIndex(): number {
    return this.currentTurnIndex;
  }

  /** 現在のターン内で次に開く assistant 発言の番号 K（0 始まり）。 */
  get assistantIndex(): number {
    return this.nextAssistantIndex;
  }

  /** 現在開いている（eof 未送出の）assistant 発言の streamId。無ければ null。 */
  get openStreamId(): string | null {
    return this.openAssistantStreamId;
  }

  /** 現在のターンが設問（ask_question）により assistant 本文を抑止中か。 */
  get isQuestionTurn(): boolean {
    return this.suppressAssistant;
  }

  /** 未終了の設問（`ask_question` が `in_progress` / `pending` のまま残っている）があるか。 */
  get hasPendingQuestion(): boolean {
    return this.openQuestionToolCallIds.size > 0;
  }

  /**
   * ターン開始（ユーザー発言の送信）を外から知らせる。
   * 直前のターンで開いたままの assistant 発言があれば eof: true で確定して返す。
   * `text` が渡された場合はエコーを待たずに利用者発言（`…-t<N>-u`）を即座に発行する。
   */
  startTurn(options?: AgyStartTurnOptions): ControlMessage[] {
    const clientUserMessageId = normalizeNonEmptyString(options?.clientUserMessageId);
    const text = options?.text;

    // 既に startTurn 済みでまだ 1 件もイベントが届いていない場合は、次のターン分としてキューに積む。
    if (
      this.currentTurnIndex >= 0 &&
      !this.turnHasUserMessage &&
      !this.turnHasNonUserActivity
    ) {
      this.queuedTurns.push({
        clientUserMessageId,
        ...(text !== undefined ? { text } : {}),
      });
      return [];
    }

    const out: ControlMessage[] = [];
    this.flushOpenAssistant(out);
    this.advanceTurn(clientUserMessageId);
    if (text !== undefined) {
      this.emitUserMessage(out, text);
      this.ignoreLiveUserEchoInCurrentTurn = true;
    }
    return out;
  }

  /** `startTurn` の別名。 */
  beginTurn(options?: AgyStartTurnOptions): ControlMessage[] {
    return this.startTurn(options);
  }

  /**
   * 処理中のターンに対する追加発話（steer）を予約する。
   * 進行中ターンの残りイベントが新しいターン番号に混ざらないよう、次の user_message_chunk 到来または
   * 前ターンの終了通知でターン番号を進める。
   */
  queueTurn(options?: AgyStartTurnOptions): ControlMessage[] {
    if (this.currentTurnIndex < 0) {
      return this.startTurn(options);
    }
    const clientUserMessageId = normalizeNonEmptyString(options?.clientUserMessageId);
    const text = options?.text;
    this.queuedTurns.push({
      clientUserMessageId,
      ...(text !== undefined ? { text } : {}),
    });
    return [];
  }

  /**
   * steer で切り上げられた前ターンの終了時に呼ぶ。
   * まだ次ターンの user_message_chunk が届いておらず予約が残っていれば、前ターンの発言を閉じて次ターンへ進める。
   */
  completeSteeredTurn(): ControlMessage[] {
    const out: ControlMessage[] = [];
    if (this.queuedTurns.length > 0) {
      const next = this.queuedTurns.shift()!;
      this.flushOpenAssistant(out);
      this.advanceTurn(next.clientUserMessageId);
      if (next.text !== undefined) {
        this.emitUserMessage(out, next.text);
        this.ignoreLiveUserEchoInCurrentTurn = true;
      }
    }
    return out;
  }

  /**
   * 設問（`ask_question`）への回答送信時に呼ぶ。
   * agy は設問への回答を新しい利用者ターンにせず設問を出したターンの続きとして扱うため、
   * ターン番号を進めず、本文抑止を解除する。
   * カードではなく通常発話に `clientUserMessageId` が付いている場合のみ、
   * 送信中表示を確定するため `agy-user-<clientUserMessageId>` で利用者発言を 1 つ出す。
   */
  continueQuestionTurn(options?: AgyStartTurnOptions): ControlMessage[] {
    const out: ControlMessage[] = [];
    this.flushOpenAssistant(out);
    this.ensureTurnStarted();
    this.suppressAssistant = false;
    for (const id of this.openQuestionToolCallIds) {
      this.resolvedQuestionToolCallIds.add(id);
    }
    this.openQuestionToolCallIds.clear();

    const clientUserMessageId = normalizeNonEmptyString(options?.clientUserMessageId);
    if (clientUserMessageId !== null && options?.text !== undefined) {
      out.push({
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: `agy-user-${clientUserMessageId}`,
        role: "user",
        text: options.text,
        eof: true,
      });
    }
    return out;
  }

  /**
   * ターン終了を外から知らせる。
   * 開いている assistant 発言があれば `eof: true`（text は空）を出して確定し、設問ターン状態を解除する。
   */
  endTurn(): ControlMessage[] {
    const out: ControlMessage[] = [];
    this.flushOpenAssistant(out);
    this.suppressAssistant = false;
    return out;
  }

  /** `session/load` で再送された履歴イベント列を写像し、開いた発言を残さず閉じる。 */
  mapHistory(events: readonly AgyEvent[]): ControlMessage[] {
    const out: ControlMessage[] = [];
    for (const event of events) {
      out.push(...this.mapEventWithMode(event, "replay"));
    }
    out.push(...this.endTurn());
    this.syncQuestionsFromHistory(events);
    return out;
  }

  get pendingQuestionFromHistory(): { toolCallId: string; questions: AgyQuestion[] } | null {
    return this.replayQuestion;
  }

  /**
   * 再接続時の `session/load` 履歴から、agy 側で未終了の `ask_question` が
   * 残っているかだけを同期する（履歴メッセージの再送は行わない）。
   */
  syncQuestionsFromHistory(events: readonly AgyEvent[]): void {
    const known = new Set<string>();
    let current: { toolCallId: string; questions: AgyQuestion[] } | null = null;
    const clear = (): void => {
      if (current !== null) this.resolveQuestion(current.toolCallId);
      current = null;
    };
    this.openQuestionToolCallIds.clear();
    for (const event of events) {
      if (event.type === "message" && event.role === "user") clear();
      if (event.type !== "question" && (event.type !== "tool" ||
        (!isAskQuestionToolEvent(event) && !known.has(event.toolCallId)))) continue;
      const { toolCallId } = event;
      if (!known.has(toolCallId)) {
        clear();
        known.add(toolCallId);
        current = { toolCallId, questions: [] };
      }
      if (current?.toolCallId !== toolCallId) continue;
      if (event.type === "tool" && event.status !== "pending" && event.status !== "in_progress") {
        clear();
        continue;
      }
      const questions = event.type === "question" ? event.questions : extractAgyQuestions(event.input);
      if (questions.length > 0) current.questions = questions;
    }
    if (current !== null && !this.isResolvedQuestion(current.toolCallId)) {
      this.openQuestionToolCallIds.add(current.toolCallId);
      this.replayQuestion = current.questions.length > 0 ? current : null;
    } else {
      this.replayQuestion = null;
    }
  }

  isResolvedQuestion(toolCallId: string): boolean {
    return this.resolvedQuestionToolCallIds.has(toolCallId);
  }

  resolveQuestion(toolCallId: string): void {
    this.openQuestionToolCallIds.delete(toolCallId);
    this.resolvedQuestionToolCallIds.add(toolCallId);
    if (!this.hasPendingQuestion) this.suppressAssistant = false;
  }

  private isQuestionTool(event: AgyToolEvent): boolean {
    return isAskQuestionToolEvent(event) || this.openQuestionToolCallIds.has(event.toolCallId) ||
      this.isResolvedQuestion(event.toolCallId);
  }

  /** 複数の AgyEvent を順番に写像する。 */
  mapEvents(events: readonly AgyEvent[]): ControlMessage[] {
    const out: ControlMessage[] = [];
    for (const event of events) {
      out.push(...this.mapEvent(event));
    }
    return out;
  }

  /** 1 件の AgyEvent を ControlMessage の配列へ写像する。 */
  mapEvent(event: AgyEvent): ControlMessage[] {
    return this.mapEventWithMode(event, "live");
  }

  private mapEventWithMode(event: AgyEvent, mode: MappingMode): ControlMessage[] {
    switch (event.type) {
      case "message":
        return event.role === "user"
          ? this.handleUserMessage(event.text, mode)
          : this.handleAssistantMessage(event.text, mode);

      case "tool":
        return this.handleToolEvent(event, mode);

      case "question": {
        if (this.isResolvedQuestion(event.toolCallId)) return [];
        const out: ControlMessage[] = [];
        this.flushOpenAssistant(out);
        this.ensureTurnStarted();
        this.turnHasNonUserActivity = true;
        this.openQuestionToolCallIds.add(event.toolCallId);
        if (mode === "live") {
          this.suppressAssistant = true;
        }
        return out;
      }

      case "usage": {
        const out: ControlMessage[] = [];
        this.flushOpenAssistant(out);
        const { used, size } = event;
        // 欠けた値をゼロ扱いせず、使用数と上限がそろった通知だけを表示に反映する。
        if (used !== null && Number.isSafeInteger(used) && used >= 0 &&
            size !== null && Number.isSafeInteger(size) && size > 0) {
          out.push(
            { type: "chat_output", v: PROTOCOL_V1, streamId: CONTEXT_WINDOW_STREAM_ID, role: "system", text: String(size), eof: true },
            { type: "chat_output", v: PROTOCOL_V1, streamId: CONTEXT_STREAM_ID, role: "system", text: String(used), eof: true },
          );
        }
        return out;
      }

      case "title":
      case "config":
      case "commands":
      case "unknown":
        return [];
    }
  }

  private handleUserMessage(text: string, mode: MappingMode): ControlMessage[] {
    // ライブ時は startTurn 時点で既に利用者発言を出しているため、同じターン内で後から届く
    // user_message_chunk エコーは本文に関係なく捨てる。
    if (mode === "live" && this.ignoreLiveUserEchoInCurrentTurn) {
      return [];
    }

    const out: ControlMessage[] = [];
    this.flushOpenAssistant(out);

    // まだターンが始まっていないか、現ターンで既にユーザー発言（または他の活動）を処理済みなら次のターンへ進める。
    if (
      this.currentTurnIndex < 0 ||
      this.turnHasUserMessage ||
      this.turnHasNonUserActivity
    ) {
      const queued = this.queuedTurns.shift();
      this.advanceTurn(queued?.clientUserMessageId ?? null);
    }

    this.emitUserMessage(out, text);
    return out;
  }

  private emitUserMessage(out: ControlMessage[], text: string): void {
    this.turnHasUserMessage = true;
    const streamId = this.userStreamId(this.currentTurnIndex);

    if (this.currentTurnClientUserMessageId !== null) {
      const clientId = this.currentTurnClientUserMessageId;
      this.currentTurnClientUserMessageId = null;
      out.push({
        type: "chat_stream_alias",
        v: PROTOCOL_V1,
        streamId,
        aliasStreamIds: [`agy-user-${clientId}`],
      });
    }

    out.push({
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId,
      role: "user",
      text,
      eof: true,
    });
  }

  private handleAssistantMessage(text: string, mode: MappingMode): ControlMessage[] {
    this.ensureTurnStarted();
    this.turnHasNonUserActivity = true;

    // ask_question（in_progress / pending）の後に来る assistant 本文は設問文の焼き直しであり、
    // session/load の再送には含まれないため、ターン終了まで捨てる。
    if (mode === "live" && this.suppressAssistant) {
      return [];
    }

    if (text.length === 0) {
      return [];
    }

    // 再送では 1 つの agent_message_chunk が 1 つの完了済み発言に対応する。
    if (mode === "replay") {
      const out: ControlMessage[] = [];
      this.flushOpenAssistant(out);
      // ライブと同じ規則で混ざった知らせを除き、残りが空なら発言の番号を使わない（ライブと streamId を揃える）。
      const visible = stripAgyInlineSystemMessages(text);
      if (visible.length === 0) return out;
      const k = this.nextAssistantIndex;
      this.nextAssistantIndex += 1;
      out.push({
        type: "chat_output",
        v: PROTOCOL_V1,
        streamId: this.assistantStreamId(this.currentTurnIndex, k),
        role: "assistant",
        text: visible,
        eof: true,
      });
      return out;
    }

    const visible = this.assistantGuard.push(text);
    if (visible.length === 0) {
      return [];
    }
    return [this.liveAssistantChunk(visible)];
  }

  /** ライブの発言の差分を 1 つ作る。まだ発言を開いていなければ、ここで番号を取って開く。 */
  private liveAssistantChunk(text: string): ControlMessage {
    if (this.openAssistantStreamId === null) {
      const k = this.nextAssistantIndex;
      this.nextAssistantIndex += 1;
      this.openAssistantStreamId = this.assistantStreamId(this.currentTurnIndex, k);
    }
    return {
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId: this.openAssistantStreamId,
      role: "assistant",
      text,
      eof: false,
    };
  }

  private handleToolEvent(event: AgyToolEvent, mode: MappingMode): ControlMessage[] {
    const out: ControlMessage[] = [];
    // 初めて見る toolCallId（新しい tool_call）だけで発言を閉じ、既存ツールの tool_call_update では閉じない。
    const isNewToolCall = !this.seenToolCallIds.has(event.toolCallId);
    if (isNewToolCall) {
      this.seenToolCallIds.add(event.toolCallId);
      this.flushOpenAssistant(out);
    }
    this.ensureTurnStarted();
    this.turnHasNonUserActivity = true;

    if (this.isQuestionTool(event)) {
      const isActiveQuestion = this.updateAskQuestionState(event);
      // 回答送信後に届く既存 ask_question の tool_call_update（in_progress 等）で本文抑止をかけ直さない。
      if (isActiveQuestion && mode === "live" && isNewToolCall) {
        this.suppressAssistant = true;
      }
      return out;
    }

    const activity = agyToolEventToActivity(event);
    if (activity !== null) {
      out.push(toolActivityMessage(activity));
    }
    return out;
  }

  private updateAskQuestionState(event: AgyToolEvent): boolean {
    const isActiveQuestion =
      event.status === "in_progress" || event.status === "pending";
    if (isActiveQuestion) {
      if (this.isResolvedQuestion(event.toolCallId)) return false;
      this.openQuestionToolCallIds.add(event.toolCallId);
      return true;
    }
    this.resolveQuestion(event.toolCallId);
    return false;
  }

  private ensureTurnStarted(): void {
    if (this.currentTurnIndex < 0) {
      const queued = this.queuedTurns.shift();
      this.advanceTurn(queued?.clientUserMessageId ?? null);
    }
  }

  private advanceTurn(clientUserMessageId: string | null): void {
    this.currentTurnIndex += 1;
    this.nextAssistantIndex = 0;
    this.openAssistantStreamId = null;
    this.suppressAssistant = false;
    this.turnHasUserMessage = false;
    this.turnHasNonUserActivity = false;
    this.currentTurnClientUserMessageId = clientUserMessageId;
    this.ignoreLiveUserEchoInCurrentTurn = false;
  }

  private flushOpenAssistant(out: ControlMessage[]): void {
    // 知らせの始まりかもしれないと持っていた末尾は、発言が終わった時点で本文として出す。
    const held = this.assistantGuard.flush();
    if (held.length > 0) {
      out.push(this.liveAssistantChunk(held));
    }
    if (this.openAssistantStreamId === null) return;
    const streamId = this.openAssistantStreamId;
    this.openAssistantStreamId = null;
    out.push({
      type: "chat_output",
      v: PROTOCOL_V1,
      streamId,
      role: "assistant",
      text: "",
      eof: true,
    });
  }

  private userStreamId(turnIndex: number): string {
    return `agy-${this.providerSessionId}-t${turnIndex}-u`;
  }

  private assistantStreamId(turnIndex: number, assistantIndex: number): string {
    return `agy-${this.providerSessionId}-t${turnIndex}-a${assistantIndex}`;
  }
}

/**
 * `AgyToolEvent` を `ToolActivity` に変換する。
 * `ask_question` は設問カードとして扱うため null を返す。
 */
export function agyToolEventToActivity(event: AgyToolEvent): ToolActivity | null {
  if (isAskQuestionToolEvent(event)) {
    return null;
  }

  const id = `agy-tool-${event.toolCallId}`;
  const inputRecord = asRecord(event.input);
  const outcome: ToolActivity["outcome"] = event.status === "failed" ? "failed" : undefined;

  if (event.kind === "execute") {
    const rawCommand = pickString(inputRecord, "CommandLine", "commandLine", "command");
    const rawDescription = pickString(inputRecord, "toolSummary", "description");
    const commandCap = cap(rawCommand, MAX_AGY_COMMAND_CHARACTERS);
    const descriptionCap = cap(rawDescription, MAX_AGY_DESCRIPTION_CHARACTERS);
    const summary =
      nonEmpty(descriptionCap.value) ??
      commandPrefix(commandCap.value) ??
      nonEmpty(event.title) ??
      "Bash";

    const activity: ToolActivity = {
      id,
      name: "Bash",
      label: `実行済み ${summary}`,
      commandTruncated: commandCap.truncated,
      descriptionTruncated: descriptionCap.truncated,
    };
    if (commandCap.value !== null) {
      activity.command = commandCap.value;
    }
    if (descriptionCap.value !== null) {
      activity.description = descriptionCap.value;
    }
    if (outcome !== undefined) {
      activity.outcome = outcome;
    }
    return activity;
  }

  if (event.kind === "edit") {
    const file = extractToolFilePath(event, inputRecord);
    const isWrite =
      event.name === "write_file" ||
      (event.name === undefined &&
        inputRecord !== null &&
        "Content" in inputRecord &&
        !("Target" in inputRecord));
    const name = isWrite ? "Write" : "Edit";
    const prefix = isWrite ? "作成済み" : "編集済み";
    const activity: ToolActivity = {
      id,
      name,
      label: `${prefix} ${displayPath(file, name)}`,
      commandTruncated: false,
      descriptionTruncated: false,
    };
    if (file !== null) {
      activity.file = file;
    }
    if (outcome !== undefined) {
      activity.outcome = outcome;
    }
    return activity;
  }

  if (event.kind === "read") {
    const file = extractToolFilePath(event, inputRecord);
    const activity: ToolActivity = {
      id,
      name: "Read",
      label: `既読 ${displayPath(file, "Read")}`,
      commandTruncated: false,
      descriptionTruncated: false,
    };
    if (file !== null) {
      activity.file = file;
    }
    if (outcome !== undefined) {
      activity.outcome = outcome;
    }
    return activity;
  }

  const name = nonEmpty(event.name ?? null) ?? (nonEmpty(event.kind) ?? "other");
  const label = nonEmpty(event.title) ?? name;
  const file = extractToolFilePath(event, inputRecord);
  const activity: ToolActivity = {
    id,
    name,
    label,
    commandTruncated: false,
    descriptionTruncated: false,
  };
  if (file !== null) {
    activity.file = file;
  }
  if (outcome !== undefined) {
    activity.outcome = outcome;
  }
  return activity;
}

export function isAskQuestionToolEvent(event: AgyToolEvent): boolean {
  return event.name === "ask_question" || event.title === "Run ask_question";
}

function extractToolFilePath(
  event: AgyToolEvent,
  inputRecord: Record<string, unknown> | null,
): string | null {
  const locationPath = event.locations[0]?.path;
  if (typeof locationPath === "string" && locationPath.length > 0) {
    return locationPath;
  }
  return pickString(inputRecord, "Path", "path", "file_path");
}

function displayPath(filePath: string | null, fallback: string): string {
  if (!filePath) return fallback;
  const base = path.basename(filePath);
  return base.length === 0 ? filePath : base;
}

function commandPrefix(command: string | null): string | null {
  const trimmed = nonEmpty(command);
  if (trimmed === null) return null;
  return trimmed.length > 80 ? trimmed.slice(0, 80) + "..." : trimmed;
}

function cap(
  text: string | null,
  limit: number,
): { value: string | null; truncated: boolean } {
  if (text === null) return { value: null, truncated: false };
  if (text.length <= limit) return { value: text, truncated: false };
  return { value: text.slice(0, limit), truncated: true };
}

function normalizeNonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonEmpty(text: string | null): string | null {
  const trimmed = (text ?? "").trim();
  return trimmed.length === 0 ? null : trimmed;
}

function pickString(
  record: Record<string, unknown> | null,
  ...keys: string[]
): string | null {
  if (!record) return null;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
