import { CodexArchiveService } from "../codex/codexArchiveService.js";
import { CodexArchiveStateError } from "../codex/codexAppServer.js";
import { acquireCodexArchiveLock } from "../shared/codexArchiveLock.js";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { GitWorktreeEntry } from "../services/gitService.js";

import { herdrInstalled } from "../backend/herdr.js";
import {
  defaultBackendFilePath, defaultHerdrSessionFilePath, resolveHerdrSessionName, resolveSessionBackendKind,
  type SessionBackend, writeSessionBackendKind,
} from "../backend/sessionBackend.js";
import { ApiAgentLedgerStore } from "../apiAgent/ledger.js";
import { ChatInjectionDeferredError, ChatInjectionRejectedError } from "../backend/tmux.js";
import { CodexAppServerManager } from "../codex/codexAppServer.js";
import { CodexSessionStore, defaultCodexHome } from "../codex/codexSessionStore.js";
import { validateModelChoice } from "../commands/chat/chatCommand.js";
import { ChatError } from "../commands/chat/chatErrors.js";
import { conversationState, findCodexRollout, findModelCommandResult, modelCacheDir } from "../commands/chat/chatState.js";
import type { EngineConnection } from "../commands/chat/engineClient.js";
import { makeSessionLauncher, type EngineLauncher } from "../commands/launch.js";
import { acquireTakeoverLock, classifyConversationPeers } from "../engine/handlers/peerCheck.js";
import { beginWorktreeLaunch, collectWorktreeUsage, removeUnusedWorktree } from "../engine/worktreeJanitor.js";
import { confirmModelSwitchDialog } from "../hub/effortDialog.js";
import type { SessionHub } from "../hub/sessionHub.js";
import {
  gitWorktreeApprovalClean, resolveManagedWorktree, type ManagedWorktree,
} from "../services/gitService.js";
import { defaultPeerProbe, terminateTakeoverTarget, type PeerProbe, type TakeoverTarget } from "../services/peerTakeover.js";
import { defaultClaudeSessionsDir } from "../sessions/claudeLiveStatus.js";
import { ClaudeSessionStore, isConversationId } from "../sessions/claudeSessionStore.js";
import { defaultClaudeProjectsDir } from "../sessions/claudeTranscriptLocator.js";
import { classifyClaudeConversationHolders, CONVERSATION_DELETE_MESSAGES, stopConversationHolders } from "../sessions/conversationDelete.js";
import { bumpHeartbeat, defaultHeartbeatDir } from "../sessions/heartbeat.js";
import type { SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { acquireOperationLock } from "../shared/operationLock.js";
import { sleep } from "../shared/sleep.js";
import { connectTaskEngine } from "../tasks/conversation.js";
import type { OpsApplyContext, OpsArgs, OpsHandler, OpsPlan, OpsResult } from "./contract.js";

type ApprovedOperation = "chat.stop" | "chat.take-over" | "chat.delete" | "chat.set-model" | "worktree.delete" | "settings.set-backend";
const operations: ReadonlySet<string> = new Set<ApprovedOperation>([
  "chat.stop", "chat.take-over", "chat.delete", "chat.set-model", "worktree.delete", "settings.set-backend",
]);

export function isApprovedOperation(operation: string): operation is ApprovedOperation {
  return operations.has(operation);
}

const changed = (reason = "承認した対象または実行状態が変わりました"): OpsResult => ({ status: "target_changed", reason });
const invalid = (reason: string): OpsResult => ({ status: "invalid_arguments", reason });
const failed = (reason: string): OpsResult => ({ status: "execution_failed", reason });
const unknown = (reason: string): OpsResult => ({ status: "outcome_unknown", reason });
const missing = (reason: string): OpsResult => ({ status: "not_found", reason });

type Agent = "claude" | "codex";
type Backend = "tmux" | "herdr";
type Identity = ReturnType<typeof identity>;
type FileRevision = ReturnType<typeof fileRevision>;
type Runtime = { name: string; cwd: string; backend: string; generation: string; pids: number[]; api: boolean };
type TerminalDefaults = { backend: Backend; backendRevision: FileRevision; herdrSession?: string; herdrRevision?: FileRevision };
type ModelDefault = { revision: FileRevision; value: string | null };
type WorktreeSnapshot = { entry: GitWorktreeEntry; worktree: Identity; repository: Identity; gitFile: FileRevision };

type PeerRun = { cwd: string; status: string | null; version: string | null; startedAt: number | null;
  kind: string | null; entrypoint: string | null; pidDomain: string | null; bridged: boolean };
type StopTarget = { operation: "chat.stop"; conversationId: string; peer: TakeoverTarget; source: PeerRun };
type TakeoverTargetSnapshot = { operation: "chat.take-over"; conversationId: string; peer: TakeoverTarget; source: PeerRun;
  directory: Identity; cwd: string; placement: { backend: Backend; herdrSession?: string; defaults?: TerminalDefaults } };
type DeleteTarget = { operation: "chat.delete"; conversationId: string; agent: Agent; history: unknown[]; runtimes: Runtime[] };
type ModelTarget = { operation: "chat.set-model"; conversationId: string; model: string; runtime: Runtime; history: Identity;
  settings: ModelDefault; setting: "claude_user_default_model" };
type WorktreeTarget = { operation: "worktree.delete"; path: string; snapshot: WorktreeSnapshot };
type BackendTarget = { operation: "settings.set-backend"; desired: Backend; previous: TerminalDefaults; setting: "terminal_backend" };
type ApprovedTarget = StopTarget | TakeoverTargetSnapshot | DeleteTarget | ModelTarget | WorktreeTarget | BackendTarget;

function record(value: unknown): value is OpsArgs {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function backend(value: unknown): value is Backend {
  return value === "tmux" || value === "herdr";
}

function absolute(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value);
}

function identityRecord(value: unknown): value is Identity {
  return record(value) && absolute(value["path"]) &&
    typeof value["dev"] === "string" && typeof value["ino"] === "string" && typeof value["birth"] === "string";
}

function runtimeRecord(value: unknown): value is Runtime {
  return record(value) && typeof value["name"] === "string" && absolute(value["cwd"]) &&
    backend(value["backend"]) && typeof value["generation"] === "string" &&
    typeof value["api"] === "boolean" && Array.isArray(value["pids"]) && value["pids"].every(Number.isSafeInteger);
}

function peerRecord(value: unknown, id: string): value is TakeoverTarget {
  return record(value) && value["conversationId"] === id && Number.isSafeInteger(value["pid"]) && Number(value["pid"]) > 0 &&
    typeof value["procStart"] === "string" && typeof value["name"] === "string" && typeof value["busy"] === "boolean" &&
    (value["herdr"] === null || (record(value["herdr"]) && typeof value["herdr"]["session"] === "string" && typeof value["herdr"]["paneId"] === "string"));
}

function modelId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}

function isSavedTarget(operation: string, saved: OpsArgs): saved is ApprovedTarget {
  if (saved["operation"] !== operation || !isApprovedOperation(operation)) return false;
  if (operation === "settings.set-backend") {
    return saved["setting"] === "terminal_backend" && backend(saved["desired"]) &&
      record(saved["previous"]) && backend(saved["previous"]["backend"]);
  }
  if (operation === "worktree.delete") {
    return absolute(saved["path"]) && record(saved["snapshot"]) && identityRecord(saved["snapshot"]["worktree"]) &&
      identityRecord(saved["snapshot"]["repository"]) && record(saved["snapshot"]["entry"]);
  }
  const id = saved["conversationId"];
  if (typeof id !== "string" || !isConversationId(id)) return false;
  switch (operation) {
    case "chat.stop":
      return peerRecord(saved["peer"], id) && record(saved["source"]);
    case "chat.take-over":
      return peerRecord(saved["peer"], id) && record(saved["source"]) && absolute(saved["cwd"]) && identityRecord(saved["directory"]) &&
        record(saved["placement"]) && backend(saved["placement"]["backend"]) &&
        (saved["placement"]["herdrSession"] === undefined || typeof saved["placement"]["herdrSession"] === "string");
    case "chat.delete":
      return (saved["agent"] === "claude" || saved["agent"] === "codex") && Array.isArray(saved["history"]) &&
        Array.isArray(saved["runtimes"]) && saved["runtimes"].every(runtimeRecord);
    case "chat.set-model":
      return saved["setting"] === "claude_user_default_model" && modelId(saved["model"]) &&
        runtimeRecord(saved["runtime"]) && identityRecord(saved["history"]) &&
        record(saved["settings"]) && (saved["settings"]["value"] === null || typeof saved["settings"]["value"] === "string");
  }
}

function identity(file: string, revision = false) {
  const realPath = fs.realpathSync(file);
  const stat = fs.lstatSync(file, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error("symbolic link");
  return {
    path: realPath, dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs),
    ...(revision ? { size: String(stat.size), modified: String(stat.mtimeNs), changed: String(stat.ctimeNs) } : {}),
  };
}

function fileRevision(file: string) {
  try {
    const before = identity(file, true);
    const raw = fs.readFileSync(file);
    if (!isDeepStrictEqual(before, identity(file, true))) throw new Error("unstable file");
    return { ...before, hash: createHash("sha256").update(raw).digest("hex") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fs.existsSync(file)) return null;
    throw error;
  }
}

function treeRevision(file: string): unknown {
  const stat = fs.lstatSync(file, { bigint: true });
  const item = [file, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)];
  if (!stat.isDirectory() || stat.isSymbolicLink()) return item;
  return [item, fs.readdirSync(file).sort().map((name) => treeRevision(path.join(file, name)))];
}

function matchingConversation(session: { agent?: Agent; providerSessionId?: string; claudeSessionId?: string }, id: string, agent: Agent): boolean {
  return (session.agent ?? "claude") === agent && (session.providerSessionId ?? session.claudeSessionId) === id;
}

function stage(context: OpsApplyContext | undefined, name: string, action: () => Promise<OpsResult>): Promise<OpsResult> {
  if (context === undefined) return Promise.resolve(failed("承認済み依頼の実行記録を作れませんでした"));
  return context.stage(name, action);
}

let modelChangeQueue = Promise.resolve();

/** 同じ hub を通るアプリ・旧 CLI のモデル操作と承認付き操作を直列化する。 */
export async function acquireClaudeModelChange(): Promise<() => void> {
  const previous = modelChangeQueue;
  let release!: () => void;
  modelChangeQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  return release;
}

async function withClaudeModelChange<T>(action: () => Promise<T>): Promise<T> {
  const release = await acquireClaudeModelChange();
  try { return await action(); }
  finally { release(); }
}

interface ApprovedOperationsDeps {
  hub: Pick<SessionHub, "opsApiLiveSession" | "opsApiLiveFolders" | "opsChatRuntime" | "opsModelIdle" | "reserveOpsModelChange" |
    "opsRetireSession" | "pauseTerminalTyping">;
  sessionBackend: SessionBackend;
  metadataStore: SessionMetadataStore;
  log: (line: string) => void;
  home?: string;
  lockDir?: string;
  probe?: PeerProbe;
  claudeStore?: ClaudeSessionStore;
  onConversationDeleted?: (id: string) => Promise<boolean>;
  codexStore?: CodexSessionStore;
  codexDelete?: (id: string, beforeDelete?: () => void | Promise<void>, sameHistory?: () => boolean) => Promise<void>;
  launcher?: EngineLauncher;
  connect?: () => Promise<EngineConnection>;
  hasHerdr?: () => boolean;
}

export function createApprovedOperations(deps: ApprovedOperationsDeps) {
  const { hub, sessionBackend, metadataStore, log } = deps;
  const home = deps.home ?? os.homedir();
  const lockDir = deps.lockDir ?? path.join(home, ".tailii", "run");
  const projects = deps.home === undefined ? defaultClaudeProjectsDir() : path.join(home, ".claude", "projects");
  const claudeStore = deps.claudeStore ?? new ClaudeSessionStore(projects);
  const codexHome = deps.home === undefined ? defaultCodexHome() : path.join(home, ".codex");
  const codexStore = deps.codexStore ?? new CodexSessionStore(codexHome);
  const codexAppServer = new CodexAppServerManager({ log, codexHome });
  const archive = new CodexArchiveService(codexAppServer, codexStore);
  const usageContext = { sessionManager: sessionBackend, metadataStore, claudeSessionStore: claudeStore,
    codexSessionStore: codexStore, ...(deps.home === undefined ? { codexAppServer } : {}) };
  const registryDir = deps.home === undefined ? defaultClaudeSessionsDir() : path.join(home, ".claude", "sessions");
  const probe = deps.probe ?? defaultPeerProbe({ registryDir });
  const launcher = deps.launcher ?? makeSessionLauncher({ store: metadataStore, claudeProjectsDir: projects });
  const heartbeatDir = deps.home === undefined ? defaultHeartbeatDir() : path.join(home, ".tailii", "heartbeats");
  const connect = deps.connect ?? (() => connectTaskEngine(AbortSignal.timeout(110_000)));
  const hasHerdr = deps.hasHerdr ?? herdrInstalled;
  const backendFile = deps.home === undefined ? defaultBackendFilePath() : path.join(home, ".tailii", "backend");
  const herdrFile = deps.home === undefined ? defaultHerdrSessionFilePath() : path.join(home, ".tailii", "herdr-session");
  const claudeSettings = path.join(home, ".claude", "settings.json");
  const listSessions = () => sessionBackend.listStrict?.() ?? sessionBackend.list();

  function backendSettings(includeHerdr: boolean): TerminalDefaults {
    const backendRevision = fileRevision(backendFile);
    const backend = resolveSessionBackendKind(backendFile);
    if (!includeHerdr) return { backend, backendRevision };
    return { backend, backendRevision, herdrSession: resolveHerdrSessionName(herdrFile), herdrRevision: fileRevision(herdrFile) };
  }

  function modelSettings(): ModelDefault {
    // 設定先の異なる構成は、実際の反映先を同じ値で照合できない。
    if (process.env["CLAUDE_CONFIG_DIR"]) throw new Error("custom Claude config");
    const revision = fileRevision(claudeSettings);
    const json = revision === null ? {} : JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as Record<string, unknown>;
    if (json === null || typeof json !== "object" || Array.isArray(json) ||
        (json["model"] !== undefined && typeof json["model"] !== "string")) throw new Error("bad model setting");
    if (!isDeepStrictEqual(revision, fileRevision(claudeSettings))) throw new Error("unstable model setting");
    return { revision, value: json["model"] ?? null };
  }

  async function runtime(info: { name: string; cwd: string; backend?: string }, id: string, api = false): Promise<Runtime> {
    const generation = hub.opsChatRuntime(info.name, id);
    const pids = api ? [] : await sessionBackend.agentProcessIds?.(info.name);
    if (generation === undefined || pids == null) throw new Error("unknown generation");
    return { name: info.name, cwd: info.cwd, backend: info.backend ?? "tmux", generation, pids: [...pids].sort((a, b) => a - b), api };
  }

  async function conversationRuntimes(id: string, agent: Agent) {
    const infos = (await listSessions()).filter((info) => {
      if (!info.alive || info.agent === "agy") return false;
      return matchingConversation({ ...info, agent: info.agent }, id, agent);
    });
    const mapped = await Promise.all(infos.map((info) => runtime(info, id)));
    const api = agent === "claude" ? hub.opsApiLiveSession(id) : undefined;
    if (api !== undefined) {
      const meta = metadataStore.get(api);
      if (meta === null) throw new Error("missing API metadata");
      mapped.push(await runtime(meta, id, true));
    }
    return mapped.sort((a, b) => a.name.localeCompare(b.name));
  }

  function revision(id: string, agent: Agent): unknown[] | null {
    if (agent === "claude") {
      if (claudeStore.transcriptPath(id) === null) return null;
      return claudeStore.conversationDeletionPaths(id, { strict: true }).map(treeRevision);
    }
    const rollout = findCodexRollout(id, codexHome);
    return rollout === null ? null : [identity(rollout, true)];
  }

  async function worktreeSnapshot(managed: ManagedWorktree): Promise<WorktreeSnapshot | null> {
    if (managed.missing || managed.entry.head === null) return null;
    const usage = await collectWorktreeUsage(usageContext);
    if (usage === null) throw new Error("worktree usage unavailable");
    const worktree = identity(managed.entry.path);
    const apiUsesWorktree = hub.opsApiLiveFolders().some((cwd) => {
      const resolved = fs.realpathSync(cwd);
      return resolved === worktree.path || resolved.startsWith(worktree.path + path.sep);
    });
    if (apiUsesWorktree || usage.live(managed.entry.path) || usage.conversation(managed.entry.path) ||
        !await gitWorktreeApprovalClean(managed.entry.path)) return null;
    const fresh = await resolveManagedWorktree(managed.entry.path);
    if (!isDeepStrictEqual(managed, fresh)) return null;
    return {
      entry: managed.entry, worktree, repository: identity(managed.mainRoot),
      gitFile: fileRevision(path.join(managed.entry.path, ".git")),
    };
  }

  function peerRun(peer: TakeoverTarget): PeerRun | undefined {
    const entry = probe.registry().find((item) => item.pid === peer.pid && item.sessionId === peer.conversationId &&
      item.procStart?.trim().replace(/\s+/g, " ") === peer.procStart);
    if (entry === undefined) return undefined;
    const { cwd, status, version, startedAt, kind, entrypoint, pidDomain, bridged } = entry;
    return { cwd, status, version, startedAt, kind, entrypoint, pidDomain, bridged };
  }

  async function capture(operation: ApprovedOperation, args: OpsArgs): Promise<ApprovedTarget | OpsResult> {
    if (operation === "settings.set-backend") {
      const desired = args["backend"];
      if (desired !== "tmux" && desired !== "herdr") return invalid("--backend には tmux か herdr を指定してください");
      if (desired === "herdr" && !hasHerdr()) return invalid("herdr を導入してから切り替えてください");
      return { operation, setting: "terminal_backend", desired, previous: backendSettings(desired === "herdr") };
    }
    if (operation === "worktree.delete") {
      const dir = args["path"];
      if (typeof dir !== "string" || !path.isAbsolute(dir)) return invalid("ワークツリーを絶対パスで指定してください");
      const managed = await resolveManagedWorktree(dir);
      if (managed === null || managed.missing) return missing("登録済みのワークツリーが見つかりません");
      let snapshot;
      try { snapshot = await worktreeSnapshot(managed); }
      catch { return failed("ワークツリーまたは利用中の会話の状態を確認できませんでした"); }
      if (snapshot === null) return invalid("作業や会話が残っているか、状態が変わったワークツリーは削除できません");
      return { operation, path: dir, snapshot };
    }
    const id = args["conversationId"];
    if (typeof id !== "string" || !isConversationId(id)) return invalid("会話 ID を確認してください");
    const claudeHistory = claudeStore.transcriptPath(id);
    if (operation === "chat.stop" || operation === "chat.take-over") {
      const classification = await classifyConversationPeers(id, probe, metadataStore);
      if (classification.kind === "none") return missing("停止できる外部の Claude 会話が見つかりません");
      if (classification.kind !== "takeover") return invalid(classification.reason);
      if ((await conversationRuntimes(id, "claude")).length > 0) return invalid("同じ会話がすでに Tailii でも稼働中です");
      const peer = classification.target;
      const source = peerRun(peer);
      if (source === undefined || peer.busy !== (source.status === "busy")) return invalid("外部の Claude が処理状態を変更しました");
      if (operation === "chat.stop") return { operation, conversationId: id, peer, source };
      const { cwd } = source;
      if (claudeHistory === null) return invalid("再開に使う作業フォルダまたは会話履歴を確認できません");
      const defaults = peer.herdr === null ? backendSettings(true) : undefined;
      const placement = defaults === undefined
        ? { backend: "herdr" as const, herdrSession: peer.herdr?.session }
        : { backend: defaults.backend, herdrSession: defaults.herdrSession, defaults };
      return { operation, conversationId: id, peer, source, directory: identity(cwd), cwd, placement };
    }
    if (operation === "chat.delete") {
      const codexHistory = findCodexRollout(id, codexHome);
      if (claudeHistory !== null && codexHistory !== null) return invalid("Claude と Codex の両方に同じ会話 ID があるため削除できません");
      if (claudeHistory === null && codexHistory === null) return missing("会話の履歴が見つかりません");
      const agent: Agent = claudeHistory !== null ? "claude" : "codex";
      if (agent === "codex" && codexStore.archivePresence(id) !== "active") {
        return invalid("会話の状態が変わったか、確認できなかったため、削除を中止しました。");
      }
      const runtimes = await conversationRuntimes(id, agent);
      if (runtimes.some((item) => item.api && !hub.opsModelIdle(item.name))) {
        return invalid("処理中の API 作業は、現在のターンを中断してから削除してください");
      }
      if (agent === "claude") {
        const peer = await classifyConversationPeers(id, probe, metadataStore);
        if (peer.kind !== "none" && !(peer.kind === "parallel" && peer.holder === "tailii" &&
          runtimes.some((item) => item.name === peer.tailiiSession))) {
          return invalid("外部で稼働中か判定できない会話は削除できません。外部の会話を終了してから削除してください");
        }
      }
      const history = revision(id, agent);
      if (history === null) return missing("会話の履歴が見つかりません");
      return { operation, conversationId: id, agent, history, runtimes };
    }
    if (operation === "chat.set-model") {
      const model = args["model"];
      if (!modelId(model)) return invalid("--model にモデル ID を指定してください");
      if (claudeHistory === null) return missing("Claude の会話が見つかりません");
      const holders = await conversationRuntimes(id, "claude");
      const only = holders.length === 1 ? holders[0] : undefined;
      if (only === undefined || only.api) return invalid("Tailii の端末で Claude の会話を開いてからモデルを変更してください");
      if (!hub.opsModelIdle(only.name) || conversationState(id, registryDir) !== "idle") {
        return { status: "busy", reason: "会話が処理中または入力待ちです" };
      }
      const valid = await validateModelChoice({
        connect, now: Date.now, modelCacheDir: modelCacheDir(home), config: () => { throw new Error("ops does not use bot.json"); },
      }, false, "claude", model, undefined, only.cwd);
      if (!valid) return invalid("指定したモデルを確認できませんでした");
      if (!hub.opsModelIdle(only.name) || conversationState(id, registryDir) !== "idle" ||
          !isDeepStrictEqual([only], await conversationRuntimes(id, "claude"))) {
        return { status: "busy", reason: "会話が処理中または入力待ちです" };
      }
      return { operation, conversationId: id, model, runtime: only, history: identity(claudeHistory, true), settings: modelSettings(), setting: "claude_user_default_model" };
    }
    return invalid("未対応の操作です");
  }

  function plan(target: ApprovedTarget, requestId: string): OpsPlan {
    let stages: readonly string[];
    let summary;
    switch (target.operation) {
      case "chat.take-over":
      case "chat.stop": {
        const { peer, conversationId } = target;
        const takeover = target.operation === "chat.take-over";
        stages = takeover ? ["stop", "start"] : ["stop"];
        const location = peer.herdr === null ? "外部端末" : `herdr (${peer.herdr.session})`;
        const launch = takeover ? ` 終了後に ${target.placement.backend} で Tailii の会話として開き直します。` : "";
        summary = {
          target: `${peer.name} (${conversationId})`,
          impact: `${location} の Claude プロセスを終了します。${launch}`,
          detail: [target.source.status !== "idle" ? "進行中の処理と送信前の入力は終了に伴い失われます。" : "送信前の入力は終了に伴い失われます。",
            takeover ? target.directory.path : ""].filter(Boolean).join(" "),
        };
        break;
      }
      case "chat.delete":
        stages = target.runtimes.length > 0 ? ["stop", "delete"] : ["delete"];
        summary = {
          target: `${target.agent === "codex" ? "Codex" : "Claude"} の会話 ${target.conversationId}`,
          impact: `${target.runtimes.length > 0 ? `稼働中の Tailii セッション ${target.runtimes.length} 件を終了し、` : ""}会話履歴と会話固有の記録を削除します。`,
        };
        break;
      case "worktree.delete":
        stages = ["delete"];
        summary = { target: target.snapshot.worktree.path, impact: "変更が残っていない作業フォルダと Git のワークツリー登録を削除します。" };
        break;
      case "chat.set-model":
        stages = ["set_model"];
        summary = {
          target: `Claude のモデル (${target.conversationId})`,
          impact: "開いている会話のモデルを変更します。Claude が新しい会話に使うユーザー既定モデルも変更する場合があります。",
          detail: `${target.settings.value ?? "設定なし"} → ${target.model}`,
        };
        break;
      case "settings.set-backend":
        stages = ["set_backend"];
        summary = { target: "端末の既定バックエンド", impact: "このホストで次に起動するセッションの端末を切り替えます。",
          detail: `${target.previous.backend} → ${target.desired}${target.previous.herdrSession ? ` (${target.previous.herdrSession})` : ""}` };
        break;
    }

    return { target, approval: { summary, stages }, apply: async (context) => {
      if (target.operation === "settings.set-backend") return applyBackend(target, context);
      if (target.operation === "worktree.delete") return applyWorktree(target, context);
      const lock = acquireTakeoverLock(target.conversationId, lockDir);
      if (lock === null) return changed("対象の会話は別の操作で使用中です");
      const archiveLock = target.operation === "chat.delete" && target.agent === "codex"
        ? acquireCodexArchiveLock("exclusive", codexStore.codexHome) : undefined;
      if (archiveLock === null) {
        lock.release();
        return changed("対象の会話は別の操作で使用中です");
      }
      try {
        if (target.operation === "chat.set-model") return await withClaudeModelChange(() => applyModel(target, context));
        if (target.operation === "chat.delete") return await applyDelete(target, context);
        return await applyPeer(target, requestId, context);
      } finally {
        archiveLock?.release();
        lock.release();
      }
    } };
  }

  async function applyBackend(target: BackendTarget, context?: OpsApplyContext): Promise<OpsResult> {
    const { desired } = target;
    return stage(context, "set_backend", async () => {
      const lock = acquireOperationLock("terminal-backend-settings", lockDir);
      if (lock === null) return changed("別の端末が設定を変更中です");
      try {
        if (!isDeepStrictEqual(target.previous, backendSettings(desired === "herdr")) ||
            (desired === "herdr" && !hasHerdr())) return changed("端末の既定設定が変わりました");
        writeSessionBackendKind(desired, backendFile);
        return { status: "completed", setting: target.setting, backend: desired };
      } finally {
        lock.release();
      }
    });
  }

  async function applyWorktree(target: WorktreeTarget, context?: OpsApplyContext): Promise<OpsResult> {
    const dir = target.path;
    return stage(context, "delete", async () => {
      const result = await removeUnusedWorktree(usageContext, dir, { guard: {
        recheck: async (managed) => {
          try { return isDeepStrictEqual(target.snapshot, await worktreeSnapshot(managed)); }
          catch { return false; }
        },
        targetStillCurrent: (managed) => {
          try {
            return isDeepStrictEqual(target.snapshot.worktree, identity(managed.entry.path)) &&
              isDeepStrictEqual(target.snapshot.repository, identity(managed.mainRoot)) &&
              isDeepStrictEqual(target.snapshot.gitFile, fileRevision(path.join(managed.entry.path, ".git")));
          } catch { return false; }
        },
      } });
      if (result.targetChanged) return changed(result.error ?? undefined);
      return result.ok ? { status: "completed", path: dir } : failed(result.error ?? "ワークツリーを削除できませんでした");
    });
  }

  async function applyPeer(target: StopTarget | TakeoverTargetSnapshot, requestId: string, context?: OpsApplyContext): Promise<OpsResult> {
    const { conversationId: id, peer } = target;
    const takeover = target.operation === "chat.take-over" ? target : undefined;
    const sameLaunch = (): boolean => {
      try {
        return takeover === undefined || (isDeepStrictEqual(takeover.directory, identity(takeover.cwd)) &&
          claudeStore.transcriptPath(id) !== null &&
          (takeover.placement.defaults === undefined || isDeepStrictEqual(takeover.placement.defaults, backendSettings(true))));
      } catch { return false; }
    };

    let stopped: OpsResult | undefined;
    const stop = async (launchCwd?: string): Promise<boolean> => {
      stopped = await stage(context, "stop", async () => {
        if (takeover !== undefined && (launchCwd === undefined || !isDeepStrictEqual(takeover.directory, identity(launchCwd)))) return changed();
        if (!sameLaunch() || (await conversationRuntimes(id, "claude")).length > 0) return changed();
        const observed = await classifyConversationPeers(id, probe, metadataStore);
        if (observed.kind !== "takeover" || !isDeepStrictEqual(observed.target, peer)) return changed();
        // 親シェルや配置を調べる間に pid が変わることがある。シグナルの直前に時刻と登録簿を照合し直す。
        const process = (await probe.processes([peer.pid]))?.get(peer.pid);
        if (process === undefined || process.startedUtc !== peer.procStart || process.uid !== probe.uid() ||
            process.tty === null || !process.stat.includes("+") || process.stat.startsWith("T") ||
            !isDeepStrictEqual(target.source, peerRun(peer)) || !sameLaunch()) return changed();
        const ok = await (probe.terminate?.(observed.target) ?? terminateTakeoverTarget(observed.target));
        return ok ? { status: "completed", conversationId: id, stopped: true } : failed("外部の Claude プロセスの終了を確認できませんでした");
      });
      return stopped.status === "completed";
    };

    if (takeover === undefined) {
      await stop();
      return stopped ?? unknown("外部プロセスの終了結果を確認できませんでした");
    }
    if (!sameLaunch()) return changed("作業フォルダまたは起動先の設定が変わりました");
    const release = beginWorktreeLaunch(takeover.cwd);
    if (release === null) return changed("ワークツリーは別の操作で使用中です");
    try {
      return await stage(context, "start", async () => {
        const name = `s-ops${createHash("sha256").update(requestId).digest("hex").slice(0, 24)}`;
        if ((await conversationRuntimes(id, "claude")).length > 0 ||
            (await listSessions()).some((info) => info.name === name) || metadataStore.get(name) !== null) return changed();
        // App 同様に起動準備を済ませ、実プロセスの起動直前で外部の実行を停止する。
        const result = await launcher(takeover.cwd, name, null, id, null, null, {
          takeover: { herdr: peer.herdr, terminate: stop },
          placement: takeover.placement,
        });
        if (stopped !== undefined && stopped.status !== "completed") return stopped;
        if (result.exitCode !== 0) {
          if (metadataStore.get(name) !== null || (await listSessions()).some((info) => info.name === name)) {
            return unknown("起動に失敗しましたが、起動処理がどこまで進んだか確認できませんでした");
          }
          return failed(result.errorText.trim() || "Tailii で開き直せませんでした");
        }
        const started = metadataStore.get(name);
        if (stopped?.status !== "completed" || result.providerSessionId !== id || started === null ||
            (started.providerSessionId ?? started.claudeSessionId) !== id ||
            !isDeepStrictEqual(takeover.directory, identity(started.cwd))) return unknown("再開した会話を照合できませんでした");
        try {
          bumpHeartbeat(heartbeatDir, name, Date.now() / 1000, "ops-takeover");
          if (deps.home === undefined) new ApiAgentLedgerStore().setRoute(id, "terminal");
        } catch (error) {
          log(`ops chat.take-over 起動後の状態更新に失敗: ${String(error)}`);
        }
        return { status: "completed", conversationId: id, session: name, stopped: true, started: true };
      });
    } finally {
      release();
    }
  }

  async function applyDelete(target: DeleteTarget, context?: OpsApplyContext): Promise<OpsResult> {
    const { conversationId: id, agent, runtimes: expected } = target;
    const sameHistory = (): boolean => {
      try { return isDeepStrictEqual(target.history, revision(id, agent)); }
      catch { return false; }
    };
    let guard: Awaited<ReturnType<CodexArchiveService["captureActiveHistory"]>> | undefined;
    if (agent === "codex") {
      try { guard = await archive.captureActiveHistory(id); }
      catch { return changed(); }
    }
    if (!sameHistory() || !isDeepStrictEqual(expected, await conversationRuntimes(id, agent))) return changed();
    let retired = 0;
    let changedDuringStop = false;
    const stop = async (): Promise<OpsResult> => {
      const outcome = await stopConversationHolders({
        sessionId: id, agent, claudeSessionsDir: registryDir, log,
        listSessions: async () => {
          const infos = await listSessions();
          const api = hub.opsApiLiveSession(id);
          const meta = api === undefined ? null : metadataStore.get(api);
          return meta === null ? infos : [...infos, { name: meta.name, cwd: meta.cwd, alive: true, providerSessionId: id, executionRoute: "api" }];
        },
        paneProcessIds: (name) => sessionBackend.agentProcessIds?.(name) ?? Promise.resolve(null),
        killSession: async (name) => {
          const before = expected.find((item) => item.name === name);
          const current = (await conversationRuntimes(id, agent)).find((item) => item.name === name);
          if (before === undefined || !isDeepStrictEqual(before, current) ||
              (before.api && !hub.opsModelIdle(name)) || !sameHistory()) {
            changedDuringStop = true;
            throw new Error("conversation changed");
          }
          try { await guard?.verify(); }
          catch (error) {
            changedDuringStop = true;
            throw error;
          }
          if (!before.api) await sessionBackend.kill(name);
          hub.opsRetireSession(name);
          retired++;
        },
      });
      if (changedDuringStop || (!outcome.ok && outcome.reason === "external")) {
        return retired > 0 ? { ...failed("セッション終了中に会話の状態が変わりました"), status: "partially_failed", stoppedSessions: retired } : changed();
      }
      if (!outcome.ok) return retired > 0
        ? { status: "partially_failed", reason: CONVERSATION_DELETE_MESSAGES.killFailed, stoppedSessions: retired }
        : failed(CONVERSATION_DELETE_MESSAGES.killFailed);
      return { status: "completed", conversationId: id, stoppedSessions: retired };
    };
    // 停止中の会話では停止段階で対象を検査するだけ。結果に変更済みの段階として数えない。
    if (expected.length > 0) {
      const stopped = await stage(context, "stop", stop);
      if (stopped.status !== "completed") return stopped;
    } else {
      const checked = await stop();
      if (checked.status !== "completed") return checked;
    }
    return stage(context, "delete", async () => {
      if ((await conversationRuntimes(id, agent)).length !== 0 || !sameHistory()) return changed();
      if (agent === "claude") {
        const holders = await classifyClaudeConversationHolders({
          sessionId: id, listSessions, claudeSessionsDir: registryDir,
          paneProcessIds: (name) => sessionBackend.agentProcessIds?.(name) ?? Promise.resolve(null),
        });
        if (holders.tailii.length > 0 || holders.external.length > 0 ||
            (await classifyConversationPeers(id, probe, metadataStore)).kind !== "none" || !sameHistory()) return changed();
        claudeStore.deleteConversation(id, { strict: true });
      } else {
        const deleteCodex = deps.codexDelete ?? codexAppServer.deleteThread.bind(codexAppServer);
        const changedBeforeDelete = new Error("history changed before delete");
        try {
          await deleteCodex(id, async () => {
            await guard?.verify();
            if (!sameHistory()) throw changedBeforeDelete;
          }, () => sameHistory() && guard?.sameHistory() === true);
        } catch (error) {
          if (error === changedBeforeDelete || error instanceof CodexArchiveStateError) {
            return retired > 0
              ? { status: "partially_failed", reason: "会話の状態が変わったか、確認できなかったため、削除を中止しました。", stoppedSessions: retired }
              : changed();
          }
          if (error instanceof Error && error.message.includes("already has an active writer")) return changed("Codex が別の場所で会話を使用中です");
          throw error;
        }
      }
      if ((await deps.onConversationDeleted?.(id)) === false) {
        log(`確認カードの削除に失敗 conversationId=${id}`);
      }
      return { status: "completed", conversationId: id, stoppedSessions: retired };
    });
  }

  async function applyModel(target: ModelTarget, context?: OpsApplyContext): Promise<OpsResult> {
    const { conversationId: id, runtime: expected, model } = target;
    const sameSession = (): boolean => hub.opsChatRuntime(expected.name, id) === expected.generation;
    const authorized = (): boolean => {
      try {
        const transcript = claudeStore.transcriptPath(id);
        return sameSession() && hub.opsModelIdle(expected.name) && transcript !== null &&
          isDeepStrictEqual(target.history, identity(transcript, true)) &&
          isDeepStrictEqual(target.settings, modelSettings());
      } catch { return false; }
    };
    return stage(context, "set_model", async () => {
      if (!authorized() || !isDeepStrictEqual([expected], await conversationRuntimes(id, "claude")) ||
          conversationState(id, registryDir) !== "idle") return changed();
      const reserve = hub.reserveOpsModelChange(expected.name);
      if (reserve === null) return changed();
      let resumeTyping = (): void => {};
      try {
        let sentAt = 0;
        try {
          await sessionBackend.sendTextSubmit(expected.name, `/model ${model}`, {
            opsApprovedModelChange: authorized, mayStartTyping: authorized, isSessionCurrent: sameSession,
            opsBeforeSubmit: () => { sentAt = Date.now(); },
            beforeTyping: async () => {
              const typing = hub.pauseTerminalTyping(expected.name);
              resumeTyping = typing.resume;
              await typing.ready;
            },
          });
        } catch (error) {
          if (error instanceof ChatInjectionDeferredError && sentAt === 0) return changed();
          if (error instanceof ChatInjectionRejectedError && sentAt === 0) return failed(error.message);
          return unknown("モデル変更の入力結果を確認できませんでした");
        }
        if (sentAt === 0) return failed("モデル変更を入力欄から確定できませんでした");
        const guard = () => {
          try { return sameSession() && isDeepStrictEqual(target.settings, modelSettings()); }
          catch { return false; }
        };
        await confirmModelSwitchDialog(sessionBackend, expected.name, { log, beforeSend: guard });
        resumeTyping();
        for (let attempt = 0; attempt <= 15; attempt++) {
          const transcript = claudeStore.transcriptPath(id);
          const result = transcript === null ? null : findModelCommandResult(transcript, sentAt, model);
          if (result?.detail != null) {
            if (!result.detail.startsWith("Set model to")) return failed(result.detail);
            return { status: "completed", conversationId: id, model,
              savedAsDefault: /saved as your default/i.test(result.detail), ...(result.superseded && { superseded: true }) };
          }
          if (attempt < 15) await sleep(1_000);
        }
        return unknown("会話履歴からモデル変更の結果を確認できませんでした");
      } finally {
        resumeTyping();
        reserve();
      }
    });
  }

  const handle: OpsHandler = async (operation, args, requestId) => {
    if (requestId === undefined || !isApprovedOperation(operation)) return invalid("依頼 ID または操作を確認してください");
    try {
      const target = await capture(operation, args);
      return "status" in target ? target : plan(target, requestId);
    } catch (error) {
      if (error instanceof ChatError) return invalid(error.message);
      log(`ops ${operation} の対象を確認できません: ${String(error)}`);
      return invalid("承認対象の状態を確認できませんでした");
    }
  };

  return {
    handle,
    reopen: async (operation: string, saved: OpsArgs, requestId: string): Promise<OpsPlan | OpsResult> =>
      isSavedTarget(operation, saved) ? plan(saved, requestId) : changed("保存済みの承認対象を確認できませんでした"),
  };
}
