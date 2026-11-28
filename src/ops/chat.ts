import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { ApiAgentLedgerStore } from "../apiAgent/ledger.js";
import { ChatError } from "../commands/chat/chatErrors.js";
import { codexTurnOptions, deliverableTaskText, isType, startSession, validateModelChoice } from "../commands/chat/chatCommand.js";
import { conversationState } from "../commands/chat/chatState.js";
import type { EngineConnection } from "../commands/chat/engineClient.js";
import type { SessionHub } from "../hub/sessionHub.js";
import type { ClaudeSessionInfo } from "../protocol.js";
import { HERDR_SESSION_NAME_PATTERN } from "../sessions/sessionMetadataStore.js";
import { isTailiiWorktreePath } from "../services/gitService.js";
import { connectTaskEngine } from "../tasks/conversation.js";
import { type OpsArgs, type OpsHandler, type OpsResult } from "./contract.js";
import { isOpsNormalPermissionMode, opsTerminalPromptSafe } from "./chatSafety.js";

type Agent = "claude" | "codex";
const conversationIdPattern = /^[A-Za-z0-9_-]{8,128}$/;
const sendId = (id: string): string => `ops-${createHash("sha256").update(id).digest("hex")}`;
const sessionName = (id: string): string => `s-ops${sendId(id).slice(4, 28)}`;

function fail(status: string, reason: string, detail: OpsArgs = {}): OpsResult {
  return { status: status === "usage_error" ? "invalid_arguments" : status, reason, ...detail };
}

function existingDirectory(cwd: string): { cwd: string; device: number; inode: number } | null {
  try {
    const resolved = realpathSync(cwd);
    const stat = statSync(resolved);
    return stat.isDirectory() ? { cwd: resolved, device: stat.dev, inode: stat.ino } : null;
  } catch { return null; }
}

const connect = (): Promise<EngineConnection> => connectTaskEngine(AbortSignal.timeout(110_000));

async function onEngine<T>(action: (engine: EngineConnection) => Promise<T>): Promise<T> {
  const engine = await connect();
  try { return await action(engine); } finally { await engine.close(); }
}

async function listOn(engine: EngineConnection): Promise<{ rows: ClaudeSessionInfo[]; resolved: boolean }> {
  const id = randomUUID();
  const reply = await engine.request({ type: "claude_session_list_request", v: 2, id }, isType("claude_session_list_response", id), 60_000);
  if (reply.type !== "claude_session_list_response") throw new Error("会話一覧を取得できませんでした");
  return { rows: reply.claudeSessions, resolved: reply.liveSessionsResolved === true };
}

async function list(hub: SessionHub, args: OpsArgs): Promise<OpsResult> {
  const agent = args["agent"];
  if (agent !== undefined && agent !== "claude" && agent !== "codex" && agent !== "api") return fail("usage_error", "--agent は claude、codex、api を指定してください");
  if (args["live"] && args["stopped"]) return fail("usage_error", "--live と --stopped は同時に指定できません");
  const { rows, resolved } = await onEngine(listOn);
  const conversations = [];
  for (const listed of rows) {
    const row = withApiRuntime(hub, listed);
    const source = row.executionRoute === "api" ? "api" : row.agent ?? "claude";
    if (agent !== undefined && agent !== source) continue;
    const where = row.liveSessionName !== undefined ? "tailii" : row.peerSessionName !== undefined ? "elsewhere" : resolved || source === "api" ? "none" : "unknown";
    if ((args["live"] && where !== "tailii" && where !== "elsewhere") || (args["stopped"] && where !== "none")) continue;
    const worktree = isTailiiWorktreePath(row.cwd);
    if (args["worktree"] && !worktree) continue;
    const waiting = row.liveSessionName !== undefined ? hub.opsChatWaiting(row.liveSessionName) : undefined;
    const reason = waiting ?? (where === "elsewhere" && source === "claude" && conversationState(row.sessionId) === "waiting"
      ? { kind: "input" } : undefined);
    if (args["waiting"] && reason === undefined) continue;
    // CLI 自身の送信結果の参照を既読の基準にする。アプリ各端末の既読は端末内にある。
    const lastSeen = hub.opsChatSeenAt(row.sessionId);
    const unread = where !== "unknown" && reason === undefined &&
      (row.liveSessionName === undefined || hub.processingSince(row.liveSessionName) === undefined) &&
      row.updatedAt !== undefined && row.updatedAt * 1000 > lastSeen;
    if (args["unread"] && !unread) continue;
    conversations.push({
      conversationId: row.sessionId, agent: row.agent ?? "claude", executionRoute: source === "api" ? "api" : "terminal",
      title: row.title, cwd: row.cwd, where, worktree, unread,
      ...(row.updatedAt !== undefined ? { updatedAtMs: row.updatedAt * 1000 } : {}),
      ...(reason === undefined ? {} : { waiting: reason }),
    });
  }
  return { status: "completed", conversations };
}

function startError(error: unknown): OpsResult {
  if (error instanceof ChatError && error.code === "running_elsewhere") {
    return fail("target_changed", "会話が Tailii の外で起動しました");
  }
  if (error instanceof ChatError && error.code === "launch_failed") return fail("execution_failed", error.message, { stage: "start" });
  return fail("outcome_unknown", "会話の起動結果を確認できませんでした", { stage: "start" });
}

export function createOpsChatHandler(hub: SessionHub): OpsHandler {
  return async (operation, args, requestId) => {
    if (operation === "chat.list") return list(hub, args);
    if (requestId === undefined) return fail("usage_error", "依頼 ID がありません");
    const name = sessionName(requestId);
    const cmid = sendId(requestId);
    const id = args["conversationId"];
    const text = args["text"];
    const requestedMode = args["permissionMode"];
    if (requestedMode !== undefined && !isOpsNormalPermissionMode(requestedMode)) {
      return fail("usage_error", "ツール承認を使う default、acceptEdits、plan から許可モードを指定してください");
    }

    if (operation === "chat.interrupt") {
      if (typeof id !== "string" || !conversationIdPattern.test(id)) return fail("usage_error", "会話 ID を確認してください");
      const listed = (await onEngine(listOn)).rows.find((item) => item.sessionId === id);
      if (listed === undefined) return fail("not_found", "会話が見つかりません");
      const row = withApiRuntime(hub, listed);
      if (row.liveSessionName === undefined) return row.peerSessionName !== undefined
        ? fail("app_update_required", "Tailii の外の会話はアプリで操作してください")
        : fail("not_found", "中断できるターンが見つかりません");
      const target = hub.opsInterruptTarget(row.liveSessionName, id);
      if (target === undefined) return fail("not_found", "中断できるターンが見つかりません");
      return { target: { conversationId: id, session: row.liveSessionName, turnId: target.turnId }, apply: target.apply };
    }

    if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > 256 * 1024) {
      return fail("usage_error", "標準入力か --text で指示文を渡してください");
    }

    if (operation === "chat.new") {
      const rawCwd = args["cwd"];
      const targetDir = typeof rawCwd === "string" ? existingDirectory(rawCwd) : null;
      if (targetDir === null) return fail("usage_error", "実在する作業フォルダを --cwd で指定してください");
      const agent = args["agent"] ?? "claude";
      if (agent !== "claude" && agent !== "codex") return fail("usage_error", "--agent は claude か codex を指定してください");
      const backend = args["backend"];
      const herdrSession = args["herdrSession"];
      if ((backend !== undefined && backend !== "tmux" && backend !== "herdr") ||
          (herdrSession !== undefined && (backend === "tmux" || typeof herdrSession !== "string" || !HERDR_SESSION_NAME_PATTERN.test(herdrSession)))) {
        return fail("usage_error", "端末の起動先を確認してください");
      }
      if (agent === "claude" && !opsTerminalPromptSafe(text)) return literalFailure();
      const model = typeof args["model"] === "string" ? args["model"] : undefined;
      const effort = typeof args["effort"] === "string" ? args["effort"] : undefined;
      try {
        await validateModelChoice({
          connect, now: Date.now,
          config: () => { throw new Error("ops は bot.json を使用しません"); },
        }, false, agent, model, effort, targetDir.cwd);
      } catch (error) {
        if (error instanceof ChatError) return fail("usage_error", error.message);
        throw error;
      }
      const mode = requestedMode ?? "default";
      const target = { session: name, cwd: targetDir.cwd, agent: agent as Agent, clientMessageId: cmid, route: "terminal", ...(agent === "claude" || requestedMode !== undefined ? { permissionMode: mode } : {}) };
      return {
        target, turn: true,
        apply: async () => {
          if (!isDeepStrictEqual(existingDirectory(rawCwd as string), targetDir)) return fail("target_changed", "作業フォルダが変わりました");
          let started;
          try {
            started = await onEngine((engine) => startSession(engine, {
              cwd: targetDir.cwd, name, agentType: agent,
              ...(agent === "claude" ? { permissionMode: mode, model, effort } : { codexModel: model }),
              title: args["title"], ...(herdrSession !== undefined ? { herdrSession, backend: "herdr" } : { backend }),
            }));
          } catch (error) { return startError(error); }
          if (started.conversationId === null) return fail("outcome_unknown", "起動した会話 ID を確認できませんでした", { stage: "start" });
          const receipt = { ...target, session: started.session, conversationId: started.conversationId };
          return send(hub, receipt, text, agent, agent === "codex" ? requestedMode : undefined, effort, agent === "claude" ? mode : undefined);
        },
      };
    }

    if (operation !== "chat.send" || typeof id !== "string" || !conversationIdPattern.test(id)) return fail("usage_error", "会話 ID を確認してください");
    const { rows, resolved } = await onEngine(listOn);
    const listed = rows.find((item) => item.sessionId === id);
    if (listed === undefined) return fail("not_found", "会話が見つかりません");
    const row = withApiRuntime(hub, listed);
    const agent: Agent = row.agent ?? "claude";
    const route = row.executionRoute === "api" ? "api" : "terminal";
    if (agent === "claude" && requestedMode !== undefined) return fail("usage_error", "既存の Claude 会話は現在の許可設定で送信します");
    if (agent === "claude" && !opsTerminalPromptSafe(text)) return literalFailure();
    if (row.liveSessionName === undefined && row.peerSessionName !== undefined) {
      return fail("app_update_required", "Tailii の外の会話を開き直すには、アプリで操作してください");
    }
    if (route !== "api" && !resolved && row.liveSessionName === undefined) return fail("execution_failed", "会話が停止中か確認できません");
    const saved = route === "api" && row.liveSessionName === undefined ? stoppedApiConfig(id) : undefined;
    if (route === "api" && row.liveSessionName === undefined && saved === undefined) {
      return fail("execution_failed", "API 作業の前回の実行設定を確認できません。アプリで会話を開き直してください");
    }
    if (saved !== undefined && !isOpsNormalPermissionMode(saved.config.permissionMode)) {
      return fail("usage_error", "API 作業の許可モードをアプリの会話設定で変更してください");
    }
    const directory = existingDirectory(row.cwd);
    if (directory === null) return fail("execution_failed", "会話の作業フォルダが見つかりません");
    const mode = agent === "codex" ? requestedMode : undefined;
    const target = { conversationId: id, session: row.liveSessionName ?? saved?.session ?? name,
      cwd: directory.cwd, agent, clientMessageId: cmid, route, ...(mode !== undefined ? { permissionMode: mode } : {}) };
    const resolvedSession = row.liveSessionName === undefined ? undefined : hub.opsChatRuntime(row.liveSessionName, id);
    return {
      target, turn: true,
      apply: async () => {
        if (!isDeepStrictEqual(existingDirectory(row.cwd), directory)) return fail("target_changed", "会話の作業フォルダが変わりました");
        let session = target.session;
        if (row.liveSessionName !== undefined) {
          if (resolvedSession === undefined || hub.opsChatRuntime(session, id) !== resolvedSession) return fail("target_changed", "会話の実行先が変わりました");
        } else {
          if (saved !== undefined && !isDeepStrictEqual(stoppedApiConfig(id), saved)) {
            return fail("target_changed", "API 作業の実行設定が変わりました");
          }
          try {
            const started = await onEngine((engine) => startSession(engine, {
              cwd: directory.cwd, name: session, resumeSessionId: id, agentType: agent,
              ...(agent === "claude" && route === "terminal" ? { permissionMode: "default", peerCheck: true } : {}),
              ...(saved === undefined ? {} : { executionRoute: "api", apiAgent: saved.config }),
            }));
            if (started.conversationId !== id) return fail("target_changed", "再開先の会話が変わりました");
            session = started.session;
          } catch (error) { return startError(error); }
        }
        return send(hub, { ...target, session }, text, agent, mode);
      },
    };
  };
}

function withApiRuntime(hub: SessionHub, row: ClaudeSessionInfo): ClaudeSessionInfo {
  if (row.executionRoute !== "api" || row.liveSessionName !== undefined) return row;
  const live = hub.opsApiLiveSession(row.sessionId);
  return live === undefined ? row : { ...row, liveSessionName: live };
}

function stoppedApiConfig(id: string) {
  const ledger = new ApiAgentLedgerStore();
  if (!ledger.exists(id)) return undefined;
  const saved = ledger.load(id);
  return saved.route === "terminal" ? undefined : saved.idleClosed ?? saved.stopped;
}

function literalFailure(): OpsResult {
  return fail("usage_error", "端末が制御入力として扱う本文は送れません。モデルや設定は専用の操作で変更してください");
}

async function send(hub: SessionHub, target: OpsArgs & {
  agent: Agent; session: string; conversationId: string; cwd: string; clientMessageId: string; route: string;
}, text: string, agent: Agent, mode?: "default" | "acceptEdits" | "plan", effort?: string,
  expectedMode?: "default" | "acceptEdits" | "plan"): Promise<OpsResult> {
  const body = agent === "claude" && target.route === "terminal" ? await deliverableTaskText(text, target.clientMessageId) : text;
  return hub.submitOpsChat(target, body, codexTurnOptions(mode, null), effort, expectedMode);
}

export function createOpsChatStatus(hub: SessionHub) {
  return (receipt: OpsResult): Promise<OpsResult> => hub.opsChatStatus(receipt);
}

export function createOpsChatRecovery(hub: SessionHub) {
  return (operation: string, target: OpsArgs): Promise<OpsResult | undefined> =>
    operation === "chat.new" || operation === "chat.send" ? hub.recoverOpsChat(target) : Promise.resolve(undefined);
}
