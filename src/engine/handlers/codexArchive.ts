import { randomUUID } from "node:crypto";
import { CodexArchiveBlockedError, CodexArchiveService } from "../../codex/codexArchiveService.js";
import { codexItemToChatOutput, codexReasoningHistory } from "../../codex/codexNativeTurnController.js";
import { codexItemToolActivities, toolActivityMessage } from "../../codex/codexToolActivity.js";
import type { CodexAppServerManager } from "../../codex/codexAppServer.js";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import { encodeControlMessage } from "../../protocol/encode.js";
import type { CodexArchiveChangeResult, CodexArchiveState } from "../../protocol/messages.js";
import { sameSearchDirectory } from "../../sessions/sessionSearch.js";
import { acquireCodexArchiveLock } from "../../shared/codexArchiveLock.js";
import { annotateTaskIds, engineDiag, writeError, type HandlerContext, type HandlerRegistry } from "../context.js";

export function codexResumeArchiveError(ctx: HandlerContext, threadId?: string): string | undefined {
  if (ctx.codexSessionStore === null) return undefined;
  const presence = threadId === undefined ? "unknown" : ctx.codexSessionStore.archivePresence(threadId);
  if (presence === "active") return undefined;
  return presence === "archived" ? "codex_archived" : "codex_archive_state_unknown";
}

const services = new WeakMap<CodexAppServerManager, CodexArchiveService>();

export function invalidateCodexArchive(manager: CodexAppServerManager): void {
  services.get(manager)?.invalidate();
}

export function codexArchiveService(ctx: HandlerContext): CodexArchiveService | undefined {
  if (ctx.codexAppServer === null || ctx.codexSessionStore === null) return undefined;
  let service = services.get(ctx.codexAppServer);
  if (service === undefined) {
    service = new CodexArchiveService(ctx.codexAppServer, ctx.codexSessionStore);
    services.set(ctx.codexAppServer, service);
  }
  return service;
}

class GroupBlocked extends Error {
  constructor(readonly result: CodexArchiveChangeResult) { super(result); }
}

const ARCHIVE_RECEIPT_TTL_MS = 2 * 60_000;
const ARCHIVE_RECEIPT_LIMIT = 64;
type ArchiveOutcome = { archiveState: CodexArchiveState; result: CodexArchiveChangeResult };
interface ArchiveReceipt {
  threadId: string;
  settled?: ArchiveOutcome & { expires: number };
}
const archiveReceipts = new WeakMap<HandlerContext["state"], Map<string, ArchiveReceipt>>();
const UNKNOWN_ARCHIVE_OUTCOME: ArchiveOutcome = { archiveState: "unknown", result: "unknown" };

function readArchiveOutcome(receipt: ArchiveReceipt | undefined, threadId: string): ArchiveOutcome {
  const settled = receipt?.settled;
  return receipt?.threadId === threadId && settled !== undefined && settled.expires > Date.now()
    ? { archiveState: settled.archiveState, result: settled.result } : UNKNOWN_ARCHIVE_OUTCOME;
}

type DeleteGuard = Awaited<ReturnType<CodexArchiveService["captureActiveHistory"]>>;
const restoreConfirmations = new WeakMap<HandlerContext["state"], Map<string, { ids: string; expires: number }>>();
const deletePreparations = new Map<string, { threadId: string; expires: number; guard: DeleteGuard }>();
export const CODEX_DELETE_ARCHIVE_ABORTED = "会話の状態が変わったか、確認できなかったため、削除を中止しました。";

export function consumeCodexDeletePreparation(threadId: string, token: string): DeleteGuard | undefined {
  const prepared = deletePreparations.get(token);
  if (prepared?.threadId !== threadId) return undefined;
  deletePreparations.delete(token);
  return prepared.expires > Date.now() ? prepared.guard : undefined;
}

export const codexArchiveHandlers: HandlerRegistry = {
  conversation_delete_prepare: async (message, ctx) => {
    const v = ctx.state.negotiatedVersion;
    try {
      const service = codexArchiveService(ctx);
      if (service === undefined) throw new Error("archive state unavailable");
      const guard = await service.captureActiveHistory(message.sessionId);
      const now = Date.now();
      for (const [key, value] of deletePreparations) {
        if (value.expires <= now) deletePreparations.delete(key);
      }
      const token = randomUUID();
      deletePreparations.set(token, { threadId: message.sessionId, expires: now + 5 * 60_000, guard });
      ctx.writer.write({ type: "conversation_delete_prepare_result", v, id: message.id, ok: true, archiveDeleteToken: token });
    } catch {
      ctx.writer.write({ type: "conversation_delete_prepare_result", v, id: message.id,
        ok: false, error: CODEX_DELETE_ARCHIVE_ABORTED });
    }
  },

  codex_archive_capability: async (message, ctx) => {
    const capability = await codexArchiveService(ctx)?.capability(message.start === true)
      .catch(() => "unknown" as const) ?? "unknown";
    ctx.writer.write({ type: "codex_archive_capability_result", v: ctx.state.negotiatedVersion, id: message.id, capability });
  },

  codex_archive_state: async (message, ctx) => {
    const { conversationId, id, operationId } = message;
    if (operationId !== undefined) {
      const receipt = archiveReceipts.get(ctx.state)?.get(operationId);
      ctx.writer.write({ type: "codex_archive_state_result", v: ctx.state.negotiatedVersion, id, operationId,
        ...readArchiveOutcome(receipt, conversationId) });
      return;
    }
    let archiveState: CodexArchiveState = "unknown";
    let conversation;
    try {
      archiveState = await codexArchiveService(ctx)?.locate(conversationId) ?? "unknown";
      if (archiveState === "archived") {
        const row = ctx.codexSessionStore?.archivedRow(conversationId);
        if (row !== undefined && row !== null) {
          [conversation] = annotateTaskIds(ctx, [row], (item) => ({ conversationId: item.sessionId }));
        }
      }
    } catch {
      archiveState = "unknown";
    }
    ctx.writer.write({ type: "codex_archive_state_result", v: ctx.state.negotiatedVersion, id, archiveState,
      ...(conversation === undefined ? {} : { conversation }) });
  },

  codex_archive_list: async (message, ctx) => {
    const v = ctx.state.negotiatedVersion;
    try {
      const service = codexArchiveService(ctx);
      if (service === undefined) throw new Error("archive unavailable");
      const { cwd, query, cursor, limit } = message;
      const page = await service.list({ query, cursor, limit, cwd },
        cwd === undefined ? undefined : (row) => sameSearchDirectory(row.cwd, cwd));
      ctx.writer.write({ type: "codex_archive_list_result", v, id: message.id,
        conversations: annotateTaskIds(ctx, page.items, (row) => ({ conversationId: row.sessionId })),
        ...(page.nextCursor == null ? {} : { nextCursor: page.nextCursor }) });
    } catch {
      writeError(ctx.writer, v, message.id, "codex_archive_list_failed", "アーカイブ済みの会話を更新できませんでした");
    }
  },

  codex_archive_history: async (message, ctx) => {
    const v = ctx.state.negotiatedVersion;
    try {
      const snapshot = await codexArchiveService(ctx)?.read(message.conversationId);
      if (snapshot === undefined) throw new Error("archive history unavailable");
      const offset = Math.max(0, Math.trunc(message.offset ?? 0));
      const limit = Math.max(1, Math.min(500, Math.trunc(message.limit ?? 150)));
      const items = snapshot.items.slice(offset, offset + limit);
      const nextOffset = offset + items.length;
      const events = items.flatMap((item) => {
        const output = codexItemToChatOutput(item);
        const activities = codexItemToolActivities(item, snapshot.mcpHistory).map(toolActivityMessage);
        return [...(output === null ? [] : [output]), ...activities];
      });
      events.push(...codexReasoningHistory(message.conversationId, items).reasoningHistory);
      ctx.writer.write({ type: "codex_archive_history_result", v, id: message.id,
        lines: events.map(encodeControlMessage),
        ...(snapshot.checkpoint === undefined ? {} : { contentCheckpoint: snapshot.checkpoint }),
        ...(nextOffset < snapshot.items.length ? { nextOffset } : {}) });
    } catch {
      writeError(ctx.writer, v, message.id, "codex_archive_history_failed", "会話履歴を読み込めませんでした");
    }
  },

  codex_archive_change: (message, ctx) => {
    const v = ctx.state.negotiatedVersion;
    let receipts = archiveReceipts.get(ctx.state);
    if (receipts === undefined) {
      receipts = new Map();
      archiveReceipts.set(ctx.state, receipts);
    }
    const reply = (outcome: ArchiveOutcome): void => {
      try { ctx.writer.write({ type: "codex_archive_change_result", v, id: message.id, ...outcome }); }
      catch (error) { engineDiag(`Codex アーカイブ操作の結果を送出できませんでした id=${message.id}: ${String(error)}`); }
    };
    const now = Date.now();
    for (const [id, receipt] of receipts) {
      if (receipt.settled !== undefined && receipt.settled.expires <= now) receipts.delete(id);
    }
    const previous = receipts.get(message.id);
    if (previous !== undefined) {
      reply(readArchiveOutcome(previous, message.conversationId));
      return;
    }
    if (receipts.size >= ARCHIVE_RECEIPT_LIMIT) {
      const oldestSettled = [...receipts].find(([, item]) => item.settled !== undefined);
      if (oldestSettled === undefined) {
        reply(UNKNOWN_ARCHIVE_OUTCOME);
        return;
      }
      receipts.delete(oldestSettled[0]);
    }
    const receipt: ArchiveReceipt = { threadId: message.conversationId };
    receipts.set(message.id, receipt);
    ctx.trackBackground((async () => {
      let archiveState: CodexArchiveState = "unknown";
      let result: CodexArchiveChangeResult = "unknown";
      const service = codexArchiveService(ctx);
      const lock = service === undefined ? null : acquireCodexArchiveLock("exclusive", service.store.codexHome);
      const threadId = message.conversationId;
      try {
        if (lock === null || service === undefined || await service.capability(true) !== "supported") return;
        const target = message.archived ? "archived" : "active";
        archiveState = await service.locate(threadId);
        if (archiveState === "unknown") return;
        if (archiveState === target) {
          result = "changed";
          return;
        }
        const initial = await service.inspectGroup(threadId);
        const checkedIds = new Set(initial.ids);
        const signature = (ids: ReadonlySet<string>): string => JSON.stringify([...ids].sort());
        const confirmations = restoreConfirmations.get(ctx.state) ?? new Map();
        restoreConfirmations.set(ctx.state, confirmations);
        const now = Date.now();
        for (const [id, confirmation] of confirmations) {
          if (confirmation.expires <= now) confirmations.delete(id);
        }
        const confirmed = message.confirmRelated === true ? confirmations.get(threadId)?.ids : undefined;
        confirmations.delete(threadId);
        const requireRelatedConfirmation = (ids: ReadonlySet<string>): void => {
          if (target !== "active" || ids.size <= 1 || signature(ids) === confirmed) return;
          confirmations.set(threadId, { ids: signature(ids), expires: Date.now() + 5 * 60_000 });
          throw new GroupBlocked("confirm_related");
        };
        const checkGroup = async (group: typeof initial): Promise<void> => {
          const ids = new Set(group.ids);
          if (!ids.has(threadId)) throw new GroupBlocked("unknown");
          const changed = signature(ids) !== signature(checkedIds);
          const id = randomUUID();
          const [hub, sessions] = await Promise.all([
            ctx.hubRpc<Extract<HubServerMessage, { type: "codex_archive_group_check_result" }>>(
              { type: "codex_archive_group_check", id, threadIds: [...ids] }, id, 5_000),
            ctx.sessionManager.listStrict?.() ?? ctx.sessionManager.list(),
          ]);
          if (group.pending.length > 0 || hub.busy) throw new GroupBlocked("busy");
          if (group.loaded.length > 0 || hub.open ||
            sessions.some((row) => row.alive && row.agent === "codex" && ids.has(row.providerSessionId ?? row.claudeSessionId ?? ""))) {
            throw new GroupBlocked("open");
          }
          requireRelatedConfirmation(ids);
          if (changed) throw new GroupBlocked("unknown");
        };
        await checkGroup(initial);
        archiveState = await service.mutate(threadId, target, checkGroup);
        result = archiveState === target ? "changed" : archiveState === "unknown" ? "unknown" : "failed";
      } catch (error) {
        result = error instanceof GroupBlocked ? error.result
          : error instanceof CodexArchiveBlockedError && error.reason === "session_open" ? "open"
          : error instanceof CodexArchiveBlockedError && error.reason === "busy" ? "busy" : "unknown";
      } finally {
        lock?.release();
        const outcome = result === "unknown" ? UNKNOWN_ARCHIVE_OUTCOME : { archiveState, result };
        receipt.settled = { ...outcome, expires: Date.now() + ARCHIVE_RECEIPT_TTL_MS };
        if (outcome.result === "changed") {
          try { ctx.writer.write({ type: "codex_archive_changed", v, conversationId: threadId }); }
          catch (error) { engineDiag(`Codex アーカイブ変更の通知を送出できませんでした id=${message.id}: ${String(error)}`); }
        }
        reply(outcome);
      }
    })());
  },
};
