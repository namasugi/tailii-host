// engine/handlers/auth.ts
// 統一アカウント・MCP OAuth 認証ハンドラ（TUI 非依存の公式 CLI 認証）。
//
// 常駐 Hub が `authFlow` を広告している場合は Hub 上の AuthFlowManager へ中継する。
// これによりモバイル端末で別タブ（OAuth ログイン画面）へ移って WebSocket / engine が
// 一時切断されても認証子プロセスが生存し、再接続後にそのまま継続できる（H-1）。
// Hub 未対応・単体テスト環境では engine ローカルの AuthFlowManager へフォールバックする。

import { randomUUID } from "node:crypto";
import type { AuthControlRequest, AuthControlResponse, HubServerMessage } from "../../hub/hubProtocol.js";
import type { AuthFlowManager } from "../../services/authFlowManager.js";
import type { HandlerContext, HandlerRegistry } from "../context.js";

const HUB_AUTH_WAIT_MS = 3_000;
const HUB_AUTH_RPC_TIMEOUT_MS = 30_000;

export async function executeAuthControlRequest(
  manager: AuthFlowManager,
  msg: AuthControlRequest,
  v: number,
): Promise<AuthControlResponse> {
  switch (msg.type) {
    case "auth_status_request":
      try {
        const result = await manager.getAuthStatus(msg.includeMcp !== false);
        return {
          type: "auth_status_response",
          v,
          id: msg.id,
          providers: result.providers,
          mcpServers: result.mcpServers,
          ...(result.mcpErrors ? { mcpErrors: result.mcpErrors } : {}),
          ...(result.activeFlow ? { activeFlow: result.activeFlow } : {}),
          fetchedAt: result.fetchedAt,
        };
      } catch (err) {
        return {
          type: "error",
          v,
          id: msg.id,
          code: "auth_status_failed",
          message: err instanceof Error ? err.message : "認証状態の取得に失敗しました。",
        };
      }
    case "auth_flow_start_request":
      try {
        const flow = manager.startFlow(msg.target);
        return { type: "auth_flow_start_response", v, id: msg.id, ok: true, flow };
      } catch (err) {
        return {
          type: "auth_flow_start_response",
          v,
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : "認証を開始できませんでした。",
        };
      }
    case "auth_flow_submit_request":
      try {
        const res = await manager.submitInput(msg.flowId, msg.input);
        return {
          type: "auth_flow_submit_response",
          v,
          id: msg.id,
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        return {
          type: "auth_flow_submit_response",
          v,
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : "入力の送信に失敗しました。",
        };
      }
    case "auth_flow_cancel_request":
      try {
        const res = manager.cancelFlow(msg.flowId);
        return {
          type: "auth_flow_cancel_response",
          v,
          id: msg.id,
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        return {
          type: "auth_flow_cancel_response",
          v,
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : "認証のキャンセルに失敗しました。",
        };
      }
    case "auth_mcp_logout_request":
      try {
        const res = await manager.logoutMcp(msg.host, msg.serverName);
        return {
          type: "auth_mcp_logout_response",
          v,
          id: msg.id,
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        return {
          type: "auth_mcp_logout_response",
          v,
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : "MCP 認証解除に失敗しました。",
        };
      }
  }
}

function unavailableResponse(msg: AuthControlRequest, v: number): AuthControlResponse {
  switch (msg.type) {
    case "auth_status_request":
      return {
        type: "auth_status_response",
        v,
        id: msg.id,
        providers: [],
        mcpServers: [],
        fetchedAt: new Date().toISOString(),
      };
    case "auth_flow_start_request":
      return { type: "auth_flow_start_response", v, id: msg.id, ok: false, error: "このホストでは統一認証を利用できません。" };
    case "auth_flow_submit_request":
      return { type: "auth_flow_submit_response", v, id: msg.id, ok: false, error: "このホストでは統一認証を利用できません。" };
    case "auth_flow_cancel_request":
      return { type: "auth_flow_cancel_response", v, id: msg.id, ok: false, error: "このホストでは統一認証を利用できません。" };
    case "auth_mcp_logout_request":
      return { type: "auth_mcp_logout_response", v, id: msg.id, ok: false, error: "このホストでは統一認証を利用できません。" };
  }
}

async function relayOrExecuteAuth(msg: AuthControlRequest, ctx: HandlerContext): Promise<void> {
  const v = ctx.state.negotiatedVersion;
  if (ctx.hubLink.authFlowAvailable) {
    if (!ctx.hubLink.authFlowAvailable()) {
      await ctx.hubLink.waitUntilReady?.(HUB_AUTH_WAIT_MS);
    }
    if (ctx.hubLink.authFlowAvailable()) {
      const rpcId = randomUUID();
      try {
        const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "auth_control_result" }>>(
          { type: "auth_control", id: rpcId, payload: { ...msg, v } },
          rpcId,
          HUB_AUTH_RPC_TIMEOUT_MS,
        );
        ctx.writer.write({ ...result.payload, v });
        return;
      } catch (err) {
        if (msg.type === "auth_status_request") {
          ctx.writer.write({
            type: "error",
            v,
            id: msg.id,
            code: "auth_status_failed",
            message: err instanceof Error ? err.message : "認証状態の取得に失敗しました。",
          });
        } else {
          ctx.writer.write({
            ...unavailableResponse(msg, v),
            error: err instanceof Error ? err.message : "認証ホストとの通信に失敗しました。",
          } as AuthControlResponse);
        }
        return;
      }
    }
  }

  const manager = ctx.authFlowManager;
  if (!manager) {
    ctx.writer.write(unavailableResponse(msg, v));
    return;
  }
  const reply = await executeAuthControlRequest(manager, msg, v);
  ctx.writer.write(reply);
}

export const authHandlers: HandlerRegistry = {
  auth_status_request: relayOrExecuteAuth,
  auth_flow_start_request: relayOrExecuteAuth,
  auth_flow_submit_request: relayOrExecuteAuth,
  auth_flow_cancel_request: relayOrExecuteAuth,
  auth_mcp_logout_request: relayOrExecuteAuth,
};
