import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ApiAgentLedgerStore } from "../apiAgent/ledger.js";
import { apiAgentConfigDigest, parseApiAgentConfig } from "../apiAgent/config.js";
import { readHandoffContext } from "../apiAgent/handoff.js";
import { CODEX_SESSION_START_TIMEOUT_MS, CODEX_START_REJECTED, CODEX_TERMINAL_FAILED } from "../codex/threadStart.js";
import { ChatError } from "../commands/chat/chatErrors.js";
import { codexTurnOptions, deliverableTaskText, isType, startSession, validateModelChoice } from "../commands/chat/chatCommand.js";
import { conversationState } from "../commands/chat/chatState.js";
import type { EngineConnection } from "../commands/chat/engineClient.js";
import type { SessionHub } from "../hub/sessionHub.js";
import { parseMergeIntent } from "../hub/worktreeMerge.js";
import type { ClaudeSessionInfo } from "../protocol.js";
import type { ApiAgentConfig } from "../protocol/messages.js";
import { locateClaudeTranscript } from "../sessions/claudeTranscriptLocator.js";
import { HERDR_SESSION_NAME_PATTERN } from "../sessions/sessionMetadataStore.js";
import { isTailiiWorktreePath } from "../services/gitService.js";
import { connectTaskEngine } from "../tasks/conversation.js";
import { type OpsApplyContext, type OpsArgs, type OpsHandler, type OpsPlan, type OpsResult } from "./contract.js";
import { isOpsNormalPermissionMode, opsTerminalPromptSafe, OPS_ANY_PERMISSION_MODE } from "./chatSafety.js";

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

type Identity = NonNullable<ReturnType<typeof existingDirectory>>;
type ApiState = NonNullable<ReturnType<SessionHub["opsApiApprovalState"]>>;
type StoppedApi = NonNullable<ReturnType<typeof stoppedApiConfig>>;

interface ApiApprovalTarget extends OpsArgs {
  kind: "api-approved-turn";
  directory: Identity;
  logicalCwd: string;
  settingsRevision: string;
  session: string;
  clientMessageId: string;
  text: string;
  conversationId?: string;
  title?: string;
  historyRevision?: string;
  live?: ApiState;
  stopped?: StoppedApi;
  config?: ApiAgentConfig;
}

function fileRevision(file: string): string | null {
  const identify = (stat: ReturnType<typeof fstatSync>) => JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("unsupported settings file");
    const before = identify(stat);
    const data = readFileSync(fd);
    if (data.length !== stat.size || before !== identify(fstatSync(fd)) || before !== identify(statSync(file))) {
      throw new Error("settings changed during read");
    }
    return createHash("sha256").update(before).update(data).digest("hex");
  } catch (error) {
    if (fd === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function apiSettingsRevision(cwd: string): string | undefined {
  const userConfig = process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude");
  const managed = platform() === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
  const policies = join(managed, "managed-settings.d");
  const files = [join(userConfig, "settings.json"), join(managed, "managed-settings.json")];
  for (let directory = cwd; ; directory = dirname(directory)) {
    files.push(join(directory, ".claude", "settings.json"), join(directory, ".claude", "settings.local.json"));
    if (dirname(directory) === directory) break;
  }
  try {
    try { files.push(...readdirSync(policies).filter((name) => name.endsWith(".json")).sort().map((name) => join(policies, name))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return createHash("sha256").update(JSON.stringify(files.map((file) => [file, fileRevision(file)]))).digest("hex");
  } catch { return undefined; }
}

function apiHistoryRevision(conversationId: string, cwd: string): string | undefined {
  try {
    const transcript = locateClaudeTranscript(conversationId, cwd)?.path;
    if (transcript === undefined) return "empty";
    const stat = statSync(transcript);
    return JSON.stringify([transcript, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
  } catch { return undefined; }
}

/**
 * 止まっていた Claude の会話を ops から開き直すときの許可モード。会話の最後のモード（Claude Code が会話ログへ
 * 書き足す `permission-mode` の行。API 作業への引き継ぎと同じ読み方）を引き継ぐ。いつも確認モードで開き直すと、
 * 利用者がオートや編集の承認にしていた会話が、コマンドから送っただけで確認モードに変わる。
 * オートを引き継ぐのは「承認なしの実行設定を許可」がオンの間だけ。オフの間と、モードが残っていない会話は確認モード。
 */
export function opsResumePermissionMode(recorded: string | null, bypassAllowed: boolean): OpsChatMode {
  if (isOpsNormalPermissionMode(recorded)) return recorded;
  return recorded === "auto" && bypassAllowed ? "auto" : "default";
}

function approvedPlacementMatches(target: ApiApprovalTarget): boolean {
  return isDeepStrictEqual(existingDirectory(target.logicalCwd), target.directory) &&
    apiSettingsRevision(target.directory.cwd) === target.settingsRevision &&
    (target.conversationId === undefined || apiHistoryRevision(target.conversationId, target.directory.cwd) === target.historyRevision);
}

function approvedApiPlan(target: ApiApprovalTarget, label: string): OpsPlan {
  const config = target.live ?? target.config ?? target.stopped!.config;
  const { model, budget } = config;
  const baseMode = "mode" in config ? config.mode : config.permissionMode;
  const preview = Array.from(target.text).slice(0, 900).join("");
  const limit = (usd: number) => usd === 0 ? "上限なし" : `$${usd}`;
  return {
    target, turn: true,
    approval: {
      summary: {
        target: label.slice(0, 512),
        impact: `Claude API（従量課金、${model}）でこのターンだけ ${baseMode} から auto へ切り替えます。`,
        detail: `予算の設定はターン ${limit(budget.turnUsd)}、会話 ${limit(budget.conversationUsd)}。\n${preview}${preview === target.text ? "" : "\n（残りの本文を省略）"}`,
      },
      stages: target.live === undefined ? ["start", "send"] : ["send"],
    },
    apply: () => Promise.resolve({ status: "host_error" }),
  };
}

export function createOpsChatApprovalReopen(hub: SessionHub) {
  return async (operation: string, saved: OpsArgs): Promise<OpsPlan | OpsResult> => {
    if (saved.kind !== "api-approved-turn" || (operation !== "chat.new" && operation !== "chat.send")) {
      return fail("target_changed", "承認したターンの実行先を確認できません");
    }
    const target = saved as ApiApprovalTarget;
    if (!approvedPlacementMatches(target)) return fail("target_changed", "作業フォルダ、会話履歴または Claude の設定が変わりました");
    return { target, turn: true, apply: async (context?: OpsApplyContext) => {
      if (context === undefined) return fail("host_error", "操作承認の記録を確認できません");
      let { conversationId, session } = target;
      let expected = target.live;
      if (expected === undefined) {
        const config = target.config ?? target.stopped?.config;
        if (config === undefined ||
          (conversationId !== undefined && (hub.opsApiLiveSession(conversationId) !== undefined ||
            !isDeepStrictEqual(stoppedApiConfig(conversationId), target.stopped)))) {
          return fail("target_changed", "API 作業の実行設定または実行先が変わりました");
        }
        const started = await context.stage("start", async () => {
          if (!approvedPlacementMatches(target)) return fail("target_changed", "作業フォルダ、会話履歴または Claude の設定が変わりました");
          try {
            const result = await onEngine((engine) => startSession(engine, {
              cwd: target.directory.cwd, name: session, agentType: "claude", executionRoute: "api",
              apiAgent: config, ...(conversationId === undefined ? { title: target.title } : { resumeSessionId: conversationId, peerCheck: true }),
            }));
            if (result.conversationId === null) return fail("outcome_unknown", "起動した会話 ID を確認できませんでした");
            if (result.session !== session || (conversationId !== undefined && result.conversationId !== conversationId)) {
              return fail("target_changed", "再開先の会話が変わりました");
            }
            return { status: "completed", session: result.session, conversationId: result.conversationId };
          } catch (error) { return startError(error); }
        });
        if (started.status !== "completed" || typeof started.session !== "string" || typeof started.conversationId !== "string") return started;
        session = started.session;
        conversationId = started.conversationId;
        expected = hub.opsApiApprovalState(session, conversationId);
        if (expected?.configDigest !== apiAgentConfigDigest(config)) {
          return fail("target_changed", "起動後の API 作業の実行設定が承認時と一致しません");
        }
        if (target.conversationId === undefined && (session !== target.session ||
          expected.lastTurn !== undefined || apiHistoryRevision(conversationId, target.directory.cwd) !== "empty")) {
          return fail("target_changed", "新規会話に別の発話が先に届きました");
        }
      }
      if (conversationId === undefined || expected?.idle !== true) return fail("target_changed", "会話の状態が変わりました");
      const receipt = { session, conversationId, cwd: target.directory.cwd, clientMessageId: target.clientMessageId };
      const approvedState = expected;
      return context.stage("send", () => hub.submitApprovedOpsApiChat(receipt, target.text, approvedState, () =>
        approvedPlacementMatches(target) && (target.conversationId !== undefined ||
          apiHistoryRevision(receipt.conversationId, target.directory.cwd) === "empty")));
    } };
  };
}

const connect = (): Promise<EngineConnection> => connectTaskEngine(AbortSignal.timeout(110_000));

async function onEngine<T>(action: (engine: EngineConnection) => Promise<T>, freshCodex = false): Promise<T> {
  const engine = await (freshCodex
    ? connectTaskEngine(AbortSignal.timeout(CODEX_SESSION_START_TIMEOUT_MS + 20_000))
    : connect());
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

function startError(error: unknown, newCodex = false): OpsResult {
  if (error instanceof ChatError && error.code === "running_elsewhere") {
    return fail("target_changed", "会話が Tailii の外で起動しました");
  }
  // 旧 engine の launch_failed には、Codex が作成を拒否した場合と応答が遅れた場合が混在する。
  if (error instanceof ChatError && (error.code === CODEX_START_REJECTED || (!newCodex && error.code === "launch_failed"))) {
    return fail("execution_failed", error.message, { stage: "start" });
  }
  if (newCodex && error instanceof ChatError && error.code === CODEX_TERMINAL_FAILED &&
      typeof error.extra.conversationId === "string") {
    return fail("execution_failed", error.message, { stage: "terminal", conversationId: error.extra.conversationId });
  }
  return fail("outcome_unknown", newCodex
    ? "Codex の会話が作られたか確認できませんでした。同じ依頼 ID の状態と会話一覧を確認してください。"
    : "会話の起動結果を確認できませんでした", { stage: "start" });
}

/**
 * `bypassAllowed` は、利用者がアプリのタスクの設定「承認なしの実行設定を許可」をオンにしているか。
 * オンの間は、端末の Claude・Codex の会話でもオート（`--permission-mode auto`）を使え、オートの会話にも送れる。
 */
export function createOpsChatHandler(hub: SessionHub, bypassAllowed: () => boolean = () => false): OpsHandler {
  return async (operation, args, requestId) => {
    if (operation === "chat.list") return list(hub, args);
    if (requestId === undefined) return fail("usage_error", "依頼 ID がありません");
    const name = sessionName(requestId);
    const cmid = sendId(requestId);
    const id = args["conversationId"];
    const text = args["text"];
    const requestedMode = args["permissionMode"];
    if (requestedMode !== undefined && requestedMode !== "auto" && !isOpsNormalPermissionMode(requestedMode)) {
      return fail("usage_error", "default、acceptEdits、plan または API 作業の auto を指定してください");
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
    if (requestedMode === "auto" && parseMergeIntent(text) !== undefined) return literalFailure();

    if (operation === "chat.new") {
      const rawCwd = args["cwd"];
      const targetDir = typeof rawCwd === "string" ? existingDirectory(rawCwd) : null;
      if (targetDir === null) return fail("usage_error", "実在する作業フォルダを --cwd で指定してください");
      const agent = args["agent"] ?? "claude";
      const backend = args["backend"];
      const herdrSession = args["herdrSession"];
      if (agent === "api") {
        if (requestedMode !== "auto" || backend !== undefined || herdrSession !== undefined || !opsTerminalPromptSafe(text)) {
          return fail("usage_error", "API 作業の新規ターンには --agent api --permission-mode auto と通常の発話を指定してください");
        }
        const config = parseApiAgentConfig({
          model: args["model"] ?? "claude-sonnet-5-5", permissionMode: "default",
          budget: { turnUsd: 1, conversationUsd: 10, maxTurns: 30 }, effort: args["effort"],
        });
        const settingsRevision = apiSettingsRevision(targetDir.cwd);
        if (config === null || settingsRevision === undefined) return fail("usage_error", "API 作業のモデルまたは設定を確認できません");
        const title = typeof args["title"] === "string" ? args["title"] : undefined;
        return approvedApiPlan({ kind: "api-approved-turn", directory: targetDir, logicalCwd: rawCwd as string,
          settingsRevision, session: name, clientMessageId: cmid, text, config, title }, targetDir.cwd);
      }
      if (agent !== "claude" && agent !== "codex") return fail("usage_error", "--agent は claude、codex、api を指定してください");
      // オートは「承認なしの実行設定を許可」がオンの間だけ。安全の強制を外すのもオートを頼んだときだけ。
      if (requestedMode === "auto" && !bypassAllowed()) return unsupportedAuto(true);
      const allowBypass = requestedMode === "auto";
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
      const mode = (requestedMode ?? "default") as OpsChatMode;
      const target = { session: name, cwd: targetDir.cwd, agent: agent as Agent, clientMessageId: cmid, route: "terminal", ...(agent === "claude" || requestedMode !== undefined ? { permissionMode: mode } : {}) };
      return {
        target, turn: true,
        apply: async () => {
          if (!isDeepStrictEqual(existingDirectory(rawCwd as string), targetDir)) return fail("target_changed", "作業フォルダが変わりました");
          let started;
          try {
            const startRequest = {
              cwd: targetDir.cwd, name, agentType: agent,
              ...(agent === "claude" ? { permissionMode: mode, model, effort } : { codexModel: model, codexStartId: cmid }),
              title: args["title"], ...(herdrSession !== undefined ? { herdrSession, backend: "herdr" } : { backend }),
            };
            started = await onEngine(async (engine) => {
              try { return await startSession(engine, startRequest); }
              catch (error) {
                if (agent !== "codex" || !(error instanceof ChatError) || error.code !== CODEX_TERMINAL_FAILED ||
                    typeof error.extra.conversationId !== "string" || !conversationIdPattern.test(error.extra.conversationId) ||
                    !isDeepStrictEqual(existingDirectory(rawCwd as string), targetDir)) throw error;
                // 同じ接続で、ホストが保存済みの ID を照合できる場合だけ端末起動を再試行する。
                const codexRecoverThreadId = error.extra.conversationId;
                try {
                  const recovered = await startSession(engine, { ...startRequest, codexRecoverThreadId });
                  if (recovered.conversationId === codexRecoverThreadId && recovered.session === name) return recovered;
                } catch { /* 端末を開けなくても最初に確定した ID を返す。 */ }
                throw error;
              }
            }, agent === "codex");
          } catch (error) { return startError(error, agent === "codex"); }
          if (started.conversationId === null) return fail("outcome_unknown", "起動した会話 ID を確認できませんでした", { stage: "start" });
          const receipt = { ...target, session: started.session, conversationId: started.conversationId };
          return send(hub, receipt, text, agent, agent === "codex" ? requestedMode as OpsChatMode | undefined : undefined, effort,
            agent === "claude" ? (allowBypass ? OPS_ANY_PERMISSION_MODE : mode) : undefined, allowBypass);
        },
      };
    }

    if (operation !== "chat.send" || typeof id !== "string" || !conversationIdPattern.test(id)) return fail("usage_error", "会話 ID を確認してください");
    const { rows, resolved } = await onEngine(listOn);
    const listed = rows.find((item) => item.sessionId === id);
    if (listed === undefined) return fail("not_found", "会話が見つかりません");
    const row = withApiRuntime(hub, listed);
    const rawAgent = row.agent ?? "claude";
    if (rawAgent === "agy") return fail("usage_error", "Agy の会話は ops chat に対応していません");
    const agent: Agent = rawAgent;
    const route = row.executionRoute === "api" ? "api" : "terminal";
    const switchOn = route !== "api" && bypassAllowed();
    // Codex はオートを頼んだときだけ安全の強制を外す。モードを省くと（オンの間も）今どおり安全な設定へ寄せる
    // （省いたときに外すと、会話の今の設定ではなく Codex の設定ファイルの既定で動くため）。
    const allowBypass = switchOn && agent === "codex" && requestedMode === "auto";
    if (requestedMode === "auto" && route !== "api" && agent === "claude") {
      return fail("usage_error", "既存の Claude 会話の許可モードは ops chat set-mode で変更します");
    }
    if (requestedMode === "auto" && route !== "api" && !switchOn) return unsupportedAuto(true);
    if (agent === "claude" && requestedMode !== undefined && requestedMode !== "auto") return fail("usage_error", "既存の Claude 会話は現在の許可設定で送信します");
    if (agent === "claude" && !opsTerminalPromptSafe(text)) return literalFailure();
    if (row.liveSessionName === undefined && row.peerSessionName !== undefined) {
      return fail("app_update_required", "Tailii の外の会話を開き直すには、アプリで操作してください");
    }
    if (route !== "api" && !resolved && row.liveSessionName === undefined) return fail("execution_failed", "会話が停止中か確認できません");
    const saved = route === "api" && row.liveSessionName === undefined ? stoppedApiConfig(id) : undefined;
    if (route === "api" && row.liveSessionName === undefined && saved === undefined) {
      return fail("execution_failed", "API 作業の前回の実行設定を確認できません。アプリで会話を開き直してください");
    }
    if (saved !== undefined && requestedMode !== "auto" && !isOpsNormalPermissionMode(saved.config.permissionMode)) {
      return fail("usage_error", "API 作業の許可モードをアプリの会話設定で変更してください");
    }
    const directory = existingDirectory(row.cwd);
    if (directory === null) return fail("execution_failed", "会話の作業フォルダが見つかりません");
    // API 作業のオートは 1 回ごとにアプリで承認する。端末の Codex のオート（スイッチがオンの間）は下の通常の送信で送る。
    if (requestedMode === "auto" && route === "api") {
      const live = row.liveSessionName === undefined ? undefined : hub.opsApiApprovalState(row.liveSessionName, id);
      if (row.liveSessionName !== undefined && live === undefined) return fail("execution_failed", "API 作業の実行状態を確認できません");
      if (live?.idle === false) return fail("busy", "ターンが終わってからアプリでの承認を依頼してください");
      const currentMode = live?.mode ?? saved?.config.permissionMode;
      if (currentMode === "plan" || currentMode === "dontAsk") return unsupportedAuto();
      const settingsRevision = apiSettingsRevision(directory.cwd);
      const historyRevision = apiHistoryRevision(id, directory.cwd);
      if (settingsRevision === undefined || historyRevision === undefined) return fail("execution_failed", "API 作業の設定または会話履歴を確認できません");
      return approvedApiPlan({ kind: "api-approved-turn", directory, logicalCwd: row.cwd,
        settingsRevision, historyRevision, session: row.liveSessionName ?? name,
        conversationId: id, clientMessageId: cmid, text, live, stopped: saved }, row.title || id);
    }
    const mode = agent === "codex" ? requestedMode as OpsChatMode | undefined : undefined;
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
            // 会話の最後の許可モードで開き直す（オートは「承認なしの実行設定を許可」がオンの間だけ）。
            const transcript = agent === "claude" && route === "terminal" ? locateClaudeTranscript(id, directory.cwd)?.path : undefined;
            const resumeMode = agent === "claude" && route === "terminal"
              ? opsResumePermissionMode(transcript === undefined ? null : readHandoffContext(transcript).permissionMode, switchOn)
              : undefined;
            const started = await onEngine((engine) => startSession(engine, {
              cwd: directory.cwd, name: session, resumeSessionId: id, agentType: agent,
              ...(resumeMode !== undefined ? { permissionMode: resumeMode, peerCheck: true } : {}),
              ...(saved === undefined ? {} : { executionRoute: "api", apiAgent: saved.config }),
            }));
            if (started.conversationId !== id) return fail("target_changed", "再開先の会話が変わりました");
            session = started.session;
          } catch (error) { return startError(error); }
        }
        // 許可している間は、オートの Claude の会話にも送れる（入力欄の許可モードを問わない）。
        return send(hub, { ...target, session }, text, agent, mode, undefined,
          switchOn && agent === "claude" ? OPS_ANY_PERMISSION_MODE : undefined, allowBypass);
      },
    };
  };
}

type OpsChatMode = "default" | "acceptEdits" | "plan" | "auto";

function unsupportedAuto(settingOff = false): OpsResult {
  return fail("invalid_state", settingOff
    ? "端末の会話でオートを使うには、利用者がアプリのタスクの設定で「承認なしの実行設定を許可」をオンにします"
    : "この実行経路では自動許可を一回のターンに限定できません");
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
}, text: string, agent: Agent, mode?: OpsChatMode, effort?: string, expectedMode?: string, allowBypass = false): Promise<OpsResult> {
  const body = agent === "claude" && target.route === "terminal" ? await deliverableTaskText(text, target.clientMessageId) : text;
  // Codex のオートは、旧 chat と同じく承認なし（never）で、書き込めるのは作業フォルダの中だけ（workspace-write）。
  return hub.submitOpsChat(target, body, codexTurnOptions(mode, mode === "auto" ? "workspace-write" : null), effort, expectedMode, allowBypass);
}

export function createOpsChatStatus(hub: SessionHub) {
  return (receipt: OpsResult): Promise<OpsResult> => hub.opsChatStatus(receipt);
}

export function createOpsChatRecovery(hub: SessionHub) {
  return (operation: string, target: OpsArgs): Promise<OpsResult | undefined> => {
    if (operation !== "chat.new" && operation !== "chat.send") return Promise.resolve(undefined);
    if (target.kind !== "api-approved-turn") return hub.recoverOpsChat(target);
    const saved = target as ApiApprovalTarget;
    return hub.recoverOpsChat({ cwd: saved.directory.cwd, route: "api", agent: "claude", clientMessageId: saved.clientMessageId });
  };
}
