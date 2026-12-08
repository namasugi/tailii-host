// engine/handlers/agy.ts
// Antigravity CLI (agy) ACP 連携: モデル一覧・モデル切替・turn 開始（Hub 所有 turn への submit）・turn 中断。

import { randomUUID } from "node:crypto";
import { checkAgyTerminalPresenceLock } from "../../agy/agyPresenceLock.js";
import { AGY_DRAFT_MODELS_ERROR, AGY_DRAFT_MODELS_UNAVAILABLE } from "../../agy/agyModelCatalog.js";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import { writeError, type HandlerRegistry } from "../context.js";

export const AGY_TERMINAL_LOCK_ERROR =
  "この会話はターミナル版の Antigravity で開かれています。会話の破損を防ぐため、ターミナル側を閉じてから送信してください。";

export const agyHandlers: HandlerRegistry = {
  agy_draft_models_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    const provider = ctx.agyDraftModels;
    if (provider === undefined) {
      writer.write({ type: "agy_draft_models_response", v, id: message.id, models: [], error: AGY_DRAFT_MODELS_UNAVAILABLE });
      return;
    }
    try {
      const result = await provider();
      writer.write("models" in result
        ? {
            type: "agy_draft_models_response", v, id: message.id, models: result.models,
            ...(result.currentModelId !== undefined ? { currentModelId: result.currentModelId } : {}),
            ...(result.currentEffort !== undefined ? { currentEffort: result.currentEffort } : {}),
            ...(result.modes !== undefined ? { modes: result.modes } : {}),
            ...(result.currentModeId !== undefined ? { currentModeId: result.currentModeId } : {}),
          }
        : { type: "agy_draft_models_response", v, id: message.id, models: [], error: result.error });
    } catch {
      writer.write({ type: "agy_draft_models_response", v, id: message.id, models: [], error: AGY_DRAFT_MODELS_ERROR });
    }
  },

  agy_model_list_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    const rpcId = message.id ?? randomUUID();
    try {
      const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "agy_model_list_result" }>>(
        { type: "agy_model_list", id: rpcId, session: message.session },
        rpcId,
        ctx.codexHubRpcTimeoutMs,
      );
      if (result.error !== undefined) {
        writeError(writer, v, message.id, "agy_model_list_failed", result.error);
        return;
      }
      writer.write({
        type: "agy_model_list_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        models: result.models,
        ...(result.currentModelId !== undefined ? { currentModelId: result.currentModelId } : {}),
        ...(result.efforts !== undefined ? { efforts: result.efforts } : {}),
        ...(result.currentEffort !== undefined ? { currentEffort: result.currentEffort } : {}),
        ...(result.modes !== undefined ? { modes: result.modes } : {}),
        ...(result.currentModeId !== undefined ? { currentModeId: result.currentModeId } : {}),
        ...(result.commands !== undefined ? { commands: result.commands } : {}),
      });
    } catch (error) {
      writeError(writer, v, message.id, "agy_model_list_failed", String(error));
    }
  },

  agy_model_set_request: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    if (meta?.agent !== "agy") {
      writer.write({
        type: "agy_model_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: `Agy セッション '${message.session}' が見つかりません。`,
      });
      return;
    }
    const rpcId = message.id ?? randomUUID();
    try {
      const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "agy_model_set_result" }>>(
        {
          type: "agy_model_set",
          id: rpcId,
          session: message.session,
          modelId: message.modelId,
        },
        rpcId,
        ctx.codexHubRpcTimeoutMs,
      );
      writer.write({
        type: "agy_model_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: result.ok,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      writer.write({
        type: "agy_model_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: String(error),
      });
    }
  },

  agy_mode_set_request: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    if (meta?.agent !== "agy") {
      writer.write({
        type: "agy_mode_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: `Agy セッション '${message.session}' が見つかりません。`,
      });
      return;
    }
    const rpcId = message.id ?? randomUUID();
    try {
      const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "agy_mode_set_result" }>>(
        {
          type: "agy_mode_set",
          id: rpcId,
          session: message.session,
          modeId: message.modeId,
        },
        rpcId,
        ctx.codexHubRpcTimeoutMs,
      );
      writer.write({
        type: "agy_mode_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: result.ok,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      writer.write({
        type: "agy_mode_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: String(error),
      });
    }
  },

  agy_effort_set_request: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const effort = message.effort.trim();
    if (effort.length === 0) {
      writer.write({
        type: "agy_effort_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: "工数が指定されていません。",
      });
      return;
    }
    const meta = metadataStore?.get(message.session) ?? null;
    if (meta?.agent !== "agy") {
      writer.write({
        type: "agy_effort_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: `Agy セッション '${message.session}' が見つかりません。`,
      });
      return;
    }
    const rpcId = message.id ?? randomUUID();
    try {
      const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "agy_effort_set_result" }>>(
        {
          type: "agy_effort_set",
          id: rpcId,
          session: message.session,
          effort,
        },
        rpcId,
        ctx.codexHubRpcTimeoutMs,
      );
      writer.write({
        type: "agy_effort_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: result.ok,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      writer.write({
        type: "agy_effort_set_response",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ok: false,
        error: String(error),
      });
    }
  },

  agy_turn_start: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    if (meta?.agent !== "agy") {
      writer.write({
        type: "agy_turn_start_result",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ...(message.clientUserMessageId !== undefined
          ? { clientUserMessageId: message.clientUserMessageId }
          : {}),
        status: "failed",
        error: `Agy セッション '${message.session}' が見つかりません。`,
      });
      return;
    }
    if (meta.providerSessionId !== undefined) {
      const presenceLock = checkAgyTerminalPresenceLock(meta.providerSessionId);
      if (presenceLock.locked) {
        writer.write({
          type: "agy_turn_start_result",
          v,
          ...(message.id !== undefined ? { id: message.id } : {}),
          session: message.session,
          ...(message.clientUserMessageId !== undefined
            ? { clientUserMessageId: message.clientUserMessageId }
            : {}),
          status: "failed",
          error: AGY_TERMINAL_LOCK_ERROR,
        });
        return;
      }
    }
    const rpcId = message.id ?? randomUUID();
    const effectiveClientMessageId = message.clientUserMessageId ?? message.id;
    try {
      const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "agy_turn_result" }>>(
        {
          type: "agy_turn_submit",
          id: rpcId,
          session: message.session,
          text: message.text,
          ...(effectiveClientMessageId !== undefined
            ? { clientUserMessageId: effectiveClientMessageId }
            : {}),
          ...(message.images !== undefined ? { images: message.images } : {}),
        },
        rpcId,
        ctx.codexHubRpcTimeoutMs,
      );
      writer.write({
        type: "agy_turn_start_result",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ...(message.clientUserMessageId !== undefined
          ? { clientUserMessageId: message.clientUserMessageId }
          : {}),
        status: result.status,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      writer.write({
        type: "agy_turn_start_result",
        v,
        ...(message.id !== undefined ? { id: message.id } : {}),
        session: message.session,
        ...(message.clientUserMessageId !== undefined
          ? { clientUserMessageId: message.clientUserMessageId }
          : {}),
        status: "failed",
        error: String(error),
      });
    }
  },

  agy_turn_interrupt: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    const meta = metadataStore?.get(message.session) ?? null;
    if (meta !== null && meta.agent !== "agy") {
      writeError(
        writer,
        v,
        message.id,
        "agy_session_not_found",
        `Agy セッション '${message.session}' が見つかりません。`,
      );
      return;
    }
    ctx.hubLink.send({
      type: "agy_turn_interrupt",
      ...(message.id !== undefined ? { id: message.id } : {}),
      session: message.session,
    });
  },
};
