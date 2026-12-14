// engine/handlers/codex.ts
// Codex App Server 連携: モデル一覧・turn 開始（Hub 所有 turn への submit）・turn 中断。

import { randomUUID } from "node:crypto";
import { WORKDIR_CHANGE_LEASE_MS, type HubClientMessage, type HubServerMessage } from "../../hub/hubProtocol.js";
import { writeError, type HandlerContext, type HandlerRegistry } from "../context.js";
import { getCodexReasoningSummary, setCodexReasoningSummary } from "../../codex/codexReasoningSummarySettings.js";
import type { ControlMessage } from "../../protocol.js";

type SummaryRequest = Extract<ControlMessage, { type: "codex_reasoning_summary_get" | "codex_reasoning_summary_set" }>;

async function handleReasoningSummary(message: SummaryRequest, ctx: HandlerContext): Promise<void> {
  const reply = (status: "ok" | "unsupported" | "failed", summary?: ReturnType<typeof getCodexReasoningSummary>) => {
    ctx.writer.write({
      type: "codex_reasoning_summary_result", v: ctx.state.negotiatedVersion, id: message.id, status,
      ...(summary !== undefined ? { summary } : {}),
    });
  };
  if (ctx.codexAppServer === null) {
    reply("unsupported");
    return;
  }
  try {
    const hub = await ctx.codexReasoningSummaryHubState();
    if (hub !== "supported") {
      reply(hub === "unsupported" ? "unsupported" : "failed");
      return;
    }
    if (!await ctx.codexAppServer.supportsReasoningSummary()) {
      reply("unsupported");
      return;
    }
    const currentHub = await ctx.codexReasoningSummaryHubState();
    if (currentHub !== "supported") {
      reply(currentHub === "unsupported" ? "unsupported" : "failed");
      return;
    }
    if (message.session === undefined) {
      reply("ok");
      return;
    }
    const meta = ctx.metadataStore?.get(message.session);
    if (meta?.agent !== "codex" || !meta.providerSessionId) {
      reply("failed");
      return;
    }
    if (message.type === "codex_reasoning_summary_set") {
      setCodexReasoningSummary(meta.providerSessionId, message.summary);
      reply("ok", message.summary);
    } else {
      reply("ok", getCodexReasoningSummary(meta.providerSessionId));
    }
  } catch {
    reply("failed");
  }
}

/** hub がこの会話を作業フォルダの変更で押さえているか（聞けなければ false）。 */
async function workdirChangeHeld(ctx: HandlerContext, session: string): Promise<boolean> {
  try {
    const id = randomUUID();
    const state = await ctx.hubRpc<Extract<HubServerMessage, { type: "hub_state_response" }>>(
      { type: "hub_state_request", id, session }, id, Math.min(ctx.codexHubRpcTimeoutMs, 1_500));
    return state.workdirChangeHeld === true;
  } catch {
    return false;
  }
}

export const codexHandlers: HandlerRegistry = {
  codex_reasoning_summary_get: handleReasoningSummary,
  codex_reasoning_summary_set: handleReasoningSummary,
  codex_model_list_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    if (ctx.codexAppServer === null) {
      writeError(
        writer,
        v,
        message.id,
        "codex_app_server_unavailable",
        "Codex App Server が未構成です。",
      );
      return;
    }
    try {
      const models = await ctx.codexAppServer.listModels();
      writer.write({ type: "codex_model_list_response", v, id: message.id, models });
    } catch (error) {
      writeError(writer, v, message.id, "codex_model_list_failed", String(error));
    }
  },

  codex_model_set_request: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    const threadId = meta?.providerSessionId ?? null;
    if (ctx.codexAppServer === null || meta?.agent !== "codex" || threadId === null) {
      writer.write({
        type: "codex_model_set_response",
        v,
        id: message.id,
        model: message.model,
        status: "failed",
        error: "Codex App Server thread が見つかりません。",
      });
      return;
    }
    try {
      await ctx.codexAppServer.setThreadModel(threadId, message.model);
      writer.write({
        type: "codex_model_set_response",
        v,
        id: message.id,
        model: message.model,
        status: "updated",
      });
    } catch (error) {
      writer.write({
        type: "codex_model_set_response",
        v,
        id: message.id,
        model: message.model,
        status: "failed",
        error: String(error),
      });
    }
  },

  codex_turn_start: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    const providerSessionId = meta?.providerSessionId ?? null;
    if (meta?.agent !== "codex" || providerSessionId === null) {
      writeError(
        writer,
        v,
        message.id,
        "codex_thread_not_found",
        `Codex App Server thread がセッション '${message.session}' に束縛されていません。`,
      );
      return;
    }
    try {
      try {
        const taskEngine = process.env["TAILII_ENGINE_OWNED_BY_HUB"] === "1";
        const submit: HubClientMessage = { type: "codex_turn_submit", id: message.id, session: message.session,
          text: message.text, clientUserMessageId: message.clientUserMessageId ?? message.id,
          ...(ctx.state.clientKind !== "cli" && message.reviewFeedback === true ? { reviewFeedback: true } : {}),
          effort: message.effort ?? null,
          approvalPolicy: message.approvalPolicy ?? null,
          // タスク専用 engine の省略は、設定の再読込でなくスレッドの権限を維持する。
          ...(message.sandbox !== undefined || !taskEngine
            ? { sandbox: message.sandbox ?? null } : {}),
          ...(message.sandbox !== undefined && !taskEngine && state.clientKind !== "cli" && message.taskSandboxOverride === true
            ? { taskSandboxOverride: true } : {}),
          ...(message.sandbox !== undefined && taskEngine ? { taskExecutionSandbox: true } : {}),
          ...(taskEngine && message.effort != null ? { validateTaskEffort: true } : {}),
          ...(taskEngine && message.opsNormalTurn === true ? { opsNormalTurn: true } : {}),
          ...(!taskEngine && state.clientKind === "cli" ? { cliSandboxPolicy: true } : {}),
          threadId: providerSessionId, cwd: meta.cwd,
          ...(taskEngine && message.expectedConversationId !== undefined ? { expectedConversationId: message.expectedConversationId } : {}),
          ...(taskEngine && message.expectedCwd !== undefined ? { expectedCwd: message.expectedCwd } : {}),
          ...(message.explicitRetry === true ? { explicitRetry: true } : {}),
          // collaboration mode（プランモード, codex-plan-mode）。未指定は従来どおり hub に渡さない。
          ...(message.collaborationMode !== undefined ? { collaborationMode: message.collaborationMode } : {}) };
        type TurnResult = Extract<HubServerMessage, { type: "codex_turn_result" }>;
        let result: TurnResult;
        try {
          result = await ctx.hubRpc<TurnResult>(submit, message.id, ctx.codexTurnHubRpcTimeoutMs ?? ctx.codexHubRpcTimeoutMs);
        } catch (error) {
          // 作業フォルダの変更（session-workdir-change）の押さえの間に届いた送信は、hub が放すまで始めない。普通に
          // 成功する変更の間に待たされた送信を時間切れの失敗にしないよう、押さえ中だったときだけ同じ送信
          // （同じ clientUserMessageId。hub は待ち手を足すだけで二重に始めない）で押さえの期限ぶん待ち直す。
          if (!(await workdirChangeHeld(ctx, message.session))) throw error;
          result = await ctx.hubRpc<TurnResult>(submit, message.id, WORKDIR_CHANGE_LEASE_MS);
        }
        writer.write({
          type: "codex_turn_start_result",
          v,
          id: result.id,
          status: result.status,
          ...(result.mergeQueued === true ? { mergeQueued: true } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        });
        return;
      } catch (error) {
        // timeout は「未開始」と「開始済みだが ACK 消失」を区別できない。local controller
        // へ fail-open すると後者で二重 turn になるため、相関可能な failed を返して
        // durable outbox の同一 clientUserMessageId 再送へ委ねる。
        writer.write({
          type: "codex_turn_start_result",
          v,
          id: message.id,
          status: "failed",
          error: String(error),
        });
        return;
      }
    } catch (error) {
      writer.write({
        type: "codex_turn_start_result",
        v,
        id: message.id,
        status: "failed",
        error: String(error),
      });
    }
  },

  codex_goal_request: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    const providerSessionId = meta?.providerSessionId ?? null;
    if (meta?.agent !== "codex" || providerSessionId === null) {
      writer.write({
        type: "codex_goal_response", v, id: message.id, status: "failed",
        error: `Codex App Server thread がセッション '${message.session}' に束縛されていません。`,
      });
      return;
    }
    try {
      // 目標は hub 所有の App Server 接続（turn と同じ購読）で操作する: thread/goal/updated 通知が
      // その接続へ届き、hub が会話 stream（codex_goal_state）と目標中の購読保持へ反映できる。
      const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "codex_goal_result" }>>(
        { type: "codex_goal_submit", id: message.id, session: message.session,
          threadId: providerSessionId, cwd: meta.cwd, action: message.action,
          ...(message.objective !== undefined ? { objective: message.objective } : {}),
          ...(message.status !== undefined ? { status: message.status } : {}),
          ...(message.tokenBudget !== undefined ? { tokenBudget: message.tokenBudget } : {}) },
        message.id, ctx.codexHubRpcTimeoutMs,
      );
      writer.write({
        type: "codex_goal_response", v, id: result.id, status: result.status,
        ...(result.goal !== undefined ? { goal: result.goal } : {}),
        ...(result.cleared !== undefined ? { cleared: result.cleared } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      writer.write({
        type: "codex_goal_response", v, id: message.id, status: "failed", error: String(error),
      });
    }
  },

  codex_turn_interrupt: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    const providerSessionId = meta?.providerSessionId ?? null;
    if (meta?.agent !== "codex" || providerSessionId === null) {
      writeError(
        writer,
        v,
        message.id,
        "codex_thread_not_found",
        `Codex App Server thread がセッション '${message.session}' に束縛されていません。`,
      );
      return;
    }
    // hub 所有 turn への fire-and-forget 中断。切断中は hubClient が破棄する。
    // 中断を再接続後まで queue すると、その時点の別 turn を誤って止めるため遅延配送しない。
    ctx.hubLink.send({
      type: "codex_turn_interrupt",
      id: message.id,
      session: message.session,
    });
    // 埋め込み Hub / 旧構成との互換用に、注入されたローカル controller にも試みる。
    // 現行の hub 所有構成では turn 未所有なので no-op。
    try {
      await ctx.codexTurnController?.interruptTurn?.(message.session);
    } catch (error) {
      writeError(writer, v, message.id, "codex_turn_interrupt_failed", String(error));
    }
  },
};
