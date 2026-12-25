// Codex の保存側・稼働側の照合と、会話を開かないアーカイブ操作。
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setImmediate } from "node:timers/promises";
import type { ClaudeSessionInfo, CodexContentCheckpoint } from "../protocol.js";
import { isInsideBase, standardize } from "../shared/paths.js";
import {
  CodexAppServerManager, CodexAppServerRpcRejectedError, CodexArchiveStateError,
  compareVersions, listLoadedThreadIds, readArchiveHistory, type CodexAppServerConnection,
} from "./codexAppServer.js";
import { archivePathKey, sameArchiveFile, type CodexArchiveFile, type CodexArchiveSide } from "./codexArchiveFiles.js";
import { readArchiveIndex, readArchiveIndexCwd, readArchiveQueue, readSpawnEdges, resolveArchiveDatabases, resolveArchiveProcessGroup, type ArchiveDatabases } from "./codexArchiveState.js";
import { CodexSessionStore, readSessionMeta } from "./codexSessionStore.js";
import { paginatedMcpHistory, type PaginatedMcpHistory } from "./codexMcpActivity.js";

export type CodexArchiveCapability = "unknown" | "supported" | "unsupported";
export type CodexArchiveLocation = CodexArchiveSide | "unknown";
export type CodexArchiveBlock = "session_open" | "busy" | "unknown";

export class CodexArchiveBlockedError extends Error {
  constructor(readonly reason: CodexArchiveBlock) {
    super(`Codex archive operation blocked: ${reason}`);
  }
}

export interface CodexArchiveGroup {
  ids: string[];
  loaded: string[];
  pending: string[];
}

export interface CodexArchiveListRequest {
  query?: string;
  cursor?: string | null;
  limit?: number;
  cwd?: string;
}

export interface CodexArchiveHistoryGuard {
  verify(): Promise<void>;
  sameHistory(): boolean;
}

type ArchiveConnection = NonNullable<Awaited<ReturnType<CodexAppServerManager["connectForArchive"]>>>;
type ThreadRow = { id: string; path: string; title?: string; preview?: string; updatedAt?: number };

const MINIMUM_CODEX_VERSION = "0.176.0";
// 新しい安定版は下限だけで受け入れ、使えるかは操作専用プロセスでの確認（版・保存先・RPC）で決める。
// compareVersions は接尾辞を数字だけで比べるので、プレリリースやビルド識別子付きはここで外す。
const STABLE_CODEX_VERSION = /^\d+\.\d+\.\d+$/;
const MAX_LIST_PAGES = 2_000;
const lastVerifiedState = new WeakMap<CodexAppServerManager, string>();

export class CodexArchiveService {
  private generation = 0;
  private successfulProbe: { version: string; executable: string | null; storage: ArchiveDatabases; at: number } | null = null;
  private probeSequence = 0;
  private connectionIdentity: string | null = null;

  constructor(readonly manager: CodexAppServerManager, readonly store: CodexSessionStore) {}

  invalidate(): void {
    this.generation++;
  }

  observeNotifications(connection: CodexAppServerConnection): () => void {
    return connection.onNotification(({ method }) => {
      if (method === "thread/archived" || method === "thread/unarchived") this.invalidate();
    });
  }

  async capability(start = false): Promise<CodexArchiveCapability> {
    const shared = await this.connect(start).catch(() => null);
    if (shared === null) return "unknown";
    try {
      const version = shared.serverVersion;
      if (version === null) return "unknown";
      if (compareVersions(version, MINIMUM_CODEX_VERSION) < 0) return "unsupported";
      if (!STABLE_CODEX_VERSION.test(version) || !this.sameHome(shared.serverHome)) return "unsupported";
      const identity = this.connectionIdentity;
      const executable = this.manager.archiveOperationExecutable();
      if (this.successfulProbe?.executable !== executable) this.successfulProbe = null;
      const cached = this.successfulProbe;
      // 自動更新は操作専用プロセスを起動しない。共有の接続先と実行ファイルが同じ間は直近の確認を表示する。
      if (!start) return executable !== null && cached?.version === version ? "supported" : "unknown";
      const storage = await this.sharedDatabases();
      if (executable !== null && cached?.version === version && isDeepStrictEqual(storage, cached.storage)
        && Date.now() - cached.at < 60_000) {
        const cliVersion = await this.manager.archiveOperationCliVersion();
        if (this.successfulProbe === cached) {
          if (cliVersion === version && this.isProbeCurrent(identity, executable)) return "supported";
          if (cliVersion !== null && cliVersion !== version) this.successfulProbe = null;
        }
      }
      if (!this.isProbeCurrent(identity, executable)) return "unknown";
      // 同じ shim でも、後から始めた確認には別の CLI が起動し得る。
      const sequence = ++this.probeSequence;
      const status = await this.probeCapability(shared.connection, version, storage);
      const currentCliVersion = status === "supported" ? await this.manager.archiveOperationCliVersion() : null;
      if (sequence !== this.probeSequence || !this.isProbeCurrent(identity, executable)) return "unknown";
      if (status === "supported") {
        if (currentCliVersion !== version) {
          this.successfulProbe = null;
          return "unknown";
        }
        this.successfulProbe = { version, executable, storage, at: Date.now() };
      }
      if (status === "unsupported") this.successfulProbe = null;
      return status;
    } catch {
      return "unknown";
    } finally {
      shared.connection.close();
    }
  }

  private isProbeCurrent(identity: string | null, executable: string | null): boolean {
    return this.connectionIdentity === identity && this.manager.archiveOperationExecutable() === executable;
  }

  private async probeCapability(connection: CodexAppServerConnection, sharedVersion: string, storage: ArchiveDatabases): Promise<CodexArchiveCapability> {
    readSpawnEdges(storage);
    readArchiveQueue(storage, []);
    const loaded = await listLoadedThreadIds(connection);
    if (loaded === null) return "unknown";
    await Promise.all([listRows(connection, false, [], true), listRows(connection, true, [], true)]);
    return this.manager.withArchiveOperationServer(async (operation, version, home, pids) => {
      if (version === null) return "unknown";
      if (version !== sharedVersion || !this.sameHome(home)) return "unsupported";
      const effectiveStorage = await resolveArchiveProcessGroup(pids);
      if (!isDeepStrictEqual(storage, effectiveStorage)) return "unsupported";
      if ((await listLoadedThreadIds(operation))?.length !== 0) return "unknown";
      await Promise.all([listRows(operation, false, [], true), listRows(operation, true, [], true)]);
      return "supported";
    });
  }

  async locate(threadId: string, start = false): Promise<CodexArchiveLocation> {
    const connected = await this.connect(start).catch(() => null);
    if (connected === null) return "unknown";
    try {
      if (!this.canReconcile(connected)) return "unknown";
      return await this.locateWith(connected.connection, threadId);
    } catch {
      return "unknown";
    } finally {
      connected.connection.close();
    }
  }

  private async locateWith(connection: CodexAppServerConnection, id: string): Promise<CodexArchiveLocation> {
    const stop = this.observeNotifications(connection);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const generation = this.generation;
        const snapshot = this.store.archiveInventory(id);
        try {
          let [active, archived] = await Promise.all([
            listRows(connection, false, [id]), listRows(connection, true, [id]),
          ]);
          if (!active.has(id) && !archived.has(id)) {
            [active, archived] = await Promise.all([listRows(connection, false), listRows(connection, true)]);
          }
          const file = snapshot.files[0];
          const activeRow = active.get(id);
          const archivedRow = archived.get(id);
          if (snapshot.files.length !== 1 || file === undefined || (activeRow !== undefined && archivedRow !== undefined)) continue;
          if (activeRow !== undefined && (file.side !== "active" || !matchesPath(activeRow, file))) continue;
          if (archivedRow !== undefined && (file.side !== "archived" || !matchesPath(archivedRow, file))) continue;
          if (this.store.archivePresence(id) !== file.side) continue;
          if (generation === this.generation && snapshot.generation === this.store.archiveInventory(id).generation) return file.side;
        } catch {
          // 両側を同じ新しいスナップショットで取り直す。
        }
      }
      return "unknown";
    } finally {
      stop();
    }
  }

  async list(
    request: CodexArchiveListRequest,
    scope?: (row: ClaudeSessionInfo) => boolean,
  ): Promise<{ items: ClaudeSessionInfo[]; nextCursor: string | null }> {
    const connected = await this.connect(false);
    if (connected === null) throw new Error("Codex App Server is unavailable");
    const connection = connected.connection;
    const stop = this.observeNotifications(connection);
    try {
      if (!this.canReconcile(connected)) throw new Error("Codex archive listing is unavailable");
      let failure: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        const generation = this.generation;
        try {
          const snapshot = this.store.archiveInventory();
          const [active, archived] = await Promise.all([listRows(connection, false), listRows(connection, true)]);
          const archiveFiles = snapshot.files.filter((file) => file.side === "archived");
          const archivedIds = new Set(archiveFiles.map((file) => file.id));
          const activeIds = new Set(snapshot.files.filter((file) => file.side === "active").map((file) => file.id));
          if ([...archived.keys()].some((id) => !archivedIds.has(id)) || archivedIds.size !== archiveFiles.length) {
            throw new Error("Codex archive index does not match the rollout locations");
          }
          const items: ClaudeSessionInfo[] = [];
          const titles = this.store.providerTitles();
          for (const file of archiveFiles) {
            const wire = archived.get(file.id);
            if (active.has(file.id) || activeIds.has(file.id) || (wire !== undefined && !matchesPath(wire, file))) {
              throw new Error("Codex thread appears on both sides or has moved");
            }
            const row = await this.store.archiveRowAfterFullScan(file, wire, titles);
            if (row !== null) items.push(row);
            if (items.length % 32 === 0) await setImmediate();
          }
          const after = this.store.archiveInventory();
          if (generation !== this.generation || membershipGeneration(snapshot.files) !== membershipGeneration(after.files)) {
            throw new Error("Codex archive listing changed during read");
          }
          return archivePage(items, request, generation, scope);
        } catch (error) {
          failure = error;
        }
      }
      throw failure;
    } finally {
      stop();
      connection.close();
    }
  }

  async read(threadId: string): Promise<{
    items: readonly Record<string, unknown>[];
    checkpoint?: CodexContentCheckpoint;
    mcpHistory?: PaginatedMcpHistory;
  }> {
    const connected = await this.connect(false);
    if (connected === null) throw new Error("Codex App Server is unavailable");
    const { connection } = connected;
    try {
      if (!this.canReconcile(connected)) throw new Error("Codex archive history is unavailable");
      const location = await this.locateWith(connection, threadId);
      if (location !== "archived") throw new Error("Codex archived history could not be verified");
      const inventory = this.store.archiveInventory(threadId);
      const file = inventory.files[0];
      if (file?.side !== "archived" || inventory.files.length !== 1) throw new Error("Codex archived history moved");
      const { items, historyMode } = await readArchiveHistory(connection, threadId, Date.now() + 15_000, file.path);
      const meta = historyMode === "paginated" ? readSessionMeta(file.path) : null;
      // App Server の履歴には history_base から継承した項目も混ざるので、子の作成版を全項目へ適用しない。
      const creationVersion = meta?.id === threadId && meta.hasHistoryBase !== true ? meta.cliVersion : undefined;
      const mcpHistory = paginatedMcpHistory(historyMode, creationVersion);
      const checkpoint = this.store.archivedRow(threadId)?.contentCheckpoint;
      if (inventory.generation !== this.store.archiveInventory(threadId).generation) {
        throw new Error("Codex history moved during read");
      }
      return { items, ...(checkpoint !== undefined ? { checkpoint } : {}),
        ...(mcpHistory !== undefined ? { mcpHistory } : {}) };
    } finally {
      connection.close();
    }
  }

  async inspectGroup(threadId: string, expectedVersion?: string): Promise<CodexArchiveGroup> {
    const connected = await this.connect(false);
    if (connected === null) throw new CodexArchiveBlockedError("unknown");
    const { connection } = connected;
    try {
      if (!this.canReconcile(connected) || (expectedVersion !== undefined && connected.serverVersion !== expectedVersion)) {
        throw new CodexArchiveBlockedError("unknown");
      }
      const storage = await this.sharedDatabases();
      const saved = readSpawnEdges(storage);
      const parents = new Map(saved);
      const ids = await listLoadedThreadIds(connection);
      if (ids === null || new Set(ids).size !== ids.length) throw new CodexArchiveBlockedError("unknown");
      const loadedStatus = new Map<string, string>();
      const loadedIds = new Set(ids);
      for (const id of ids) {
        const thread = record(record(await connection.request("thread/read", { threadId: id, includeTurns: false }))?.["thread"]);
        if (thread?.["id"] !== id) throw new CodexArchiveBlockedError("unknown");
        const threadStatus = record(thread["status"])?.["type"];
        if (threadStatus !== "active" && threadStatus !== "idle" && threadStatus !== "systemError") {
          throw new CodexArchiveBlockedError("unknown");
        }
        const parent = readLoadedParent(thread);
        if (parent === id || (saved.has(id) && parent !== saved.get(id))) throw new CodexArchiveBlockedError("unknown");
        if (parent !== null) parents.set(id, parent);
        loadedStatus.set(id, threadStatus);
      }
      const after = await listLoadedThreadIds(connection);
      if (after === null || !isDeepStrictEqual([...ids].sort(), [...after].sort())
        || !isDeepStrictEqual(saved, readSpawnEdges(storage))) throw new CodexArchiveBlockedError("unknown");
      const knownRoot = (id: string): boolean => loadedIds.has(id) || id === threadId
        || this.store.storedSpawnOrigin(id)?.parent === null;
      const candidates = new Set([threadId, ...parents.keys()]);
      const group = new Set([threadId]);
      for (const id of candidates) {
        const visited = new Set([id]);
        let ancestor = parents.get(id);
        while (ancestor !== undefined) {
          if (visited.has(ancestor)) throw new CodexArchiveBlockedError("unknown");
          if (ancestor === threadId) {
            group.add(id);
            break;
          }
          visited.add(ancestor);
          const next = parents.get(ancestor);
          if (next === undefined && loadedIds.has(id) && !knownRoot(ancestor)) {
            throw new CodexArchiveBlockedError("unknown");
          }
          ancestor = next;
        }
      }
      const groupIds = [...group].sort();
      const pending = new Set(readArchiveQueue(storage, groupIds));
      const loaded = groupIds.filter((id) => loadedIds.has(id));
      for (const id of loaded) if (loadedStatus.get(id) === "active") pending.add(id);
      return { ids: groupIds, loaded, pending: [...pending].sort() };
    } catch (error) {
      if (error instanceof CodexArchiveBlockedError) throw error;
      throw new CodexArchiveBlockedError("unknown");
    } finally {
      connection.close();
    }
  }

  async mutate(threadId: string, target: CodexArchiveSide, checked: (group: CodexArchiveGroup) => Promise<void>): Promise<CodexArchiveLocation> {
    if (await this.capability(true) !== "supported") throw new CodexArchiveBlockedError("unknown");
    const probe = this.successfulProbe;
    if (probe === null) throw new CodexArchiveBlockedError("unknown");
    this.invalidate();
    let issued = false;
    let rpcError: unknown;
    const descendants = new Map<string, ReturnType<CodexSessionStore["archivePresence"]>>();
    try {
      await this.manager.withArchiveOperationServer(async (operation, version, home, pids) => {
        if (version === null || home === null) throw new CodexArchiveBlockedError("unknown");
        if (version !== probe.version || !this.sameHome(home) ||
          !isDeepStrictEqual(await resolveArchiveProcessGroup(pids), await this.sharedDatabases())) {
          if (this.successfulProbe === probe) {
            this.successfulProbe = null;
            this.probeSequence++;
          }
          throw new CodexArchiveBlockedError("unknown");
        }
        if ((await listLoadedThreadIds(operation))?.length !== 0) throw new CodexArchiveBlockedError("unknown");
        const source = target === "archived" ? "active" : "archived";
        if (await this.locateWith(operation, threadId) !== source) throw new CodexArchiveBlockedError("unknown");
        const inventory = this.store.archiveInventory(threadId);
        const file = inventory.files[0];
        if (file === undefined || await this.store.archiveRowAfterFullScan(file) === null) throw new CodexArchiveBlockedError("unknown");
        // 読めない保存済み ID をアーカイブしない。履歴を開くための起動・再開は使わない。
        if (target === "archived") {
          const { items } = await readArchiveHistory(operation, threadId, Date.now() + 15_000, file.path);
          if (items.length === 0) throw new CodexArchiveBlockedError("unknown");
        }
        const group = await this.inspectGroup(threadId, version);
        await checked(group);
        const final = await this.inspectGroup(threadId, version);
        if (!isDeepStrictEqual(group.ids, final.ids)) {
          await checked(final);
          throw new CodexArchiveBlockedError("unknown");
        }
        if (final.pending.length > 0) throw new CodexArchiveBlockedError("busy");
        if (final.loaded.length > 0) throw new CodexArchiveBlockedError("session_open");
        for (const id of final.ids) {
          if (id === threadId) continue;
          const presence = this.store.archivePresence(id);
          if (presence === "unknown") throw new CodexArchiveBlockedError("unknown");
          descendants.set(id, presence);
        }
        if (this.store.archiveInventory(threadId).generation !== inventory.generation) throw new CodexArchiveBlockedError("unknown");
        issued = true;
        await operation.request(target === "archived" ? "thread/archive" : "thread/unarchive", { threadId }, 15_000);
      });
    } catch (error) {
      if (!issued) throw error;
      rpcError = error;
    } finally {
      this.invalidate();
    }
    const result = await this.locate(threadId);
    if (result === target) {
      // Codex の応答に子孫の状態は含まれない。保存側を各 ID で取り直す。
      for (const [id, before] of descendants) {
        const presence = this.store.archivePresence(id);
        if (presence === "missing" && before === "missing") continue;
        if (await this.locate(id) !== target) return "unknown";
      }
    } else if (result !== "unknown" && rpcError instanceof CodexAppServerRpcRejectedError
      && /writer|currently in use/i.test(rpcError.message)) {
      throw new CodexArchiveBlockedError("session_open");
    }
    return result;
  }

  async captureActiveHistory(id: string): Promise<CodexArchiveHistoryGuard> {
    const active = (): CodexArchiveFile | null => {
      const file = this.store.archiveInventory(id).files[0];
      return file?.side === "active" && this.store.archivePresence(id) === "active" ? file : null;
    };
    try {
      const initial = active();
      if (initial === null) throw new CodexArchiveStateError();
      const sameHistory = (): boolean => {
        try {
          const current = active();
          return current !== null && sameArchiveFile(initial, current);
        } catch {
          return false;
        }
      };
      const verify = async (): Promise<void> => {
        let stopped = false;
        const connected = await this.connect(false, () => { stopped = true; });
        try {
          // 旧 App Server や停止中は両保存先のファイルを直接突き合わせる。
          if ((connected === null && !stopped) || connected?.serverVersion === null) throw new CodexArchiveStateError();
          if (connected?.serverVersion != null && compareVersions(connected.serverVersion, MINIMUM_CODEX_VERSION) >= 0
            && (!this.canReconcile(connected) || await this.locateWith(connected.connection, id) !== "active")) {
            throw new CodexArchiveStateError();
          }
          if (!sameHistory()) throw new CodexArchiveStateError();
        } finally {
          connected?.connection.close();
        }
      };
      await verify();
      return { verify, sameHistory };
    } catch {
      throw new CodexArchiveStateError();
    }
  }

  async readWorktreeReferences(): ReturnType<CodexSessionStore["readWorktreeReferences"]> {
    const initial = this.store.archiveInventory();
    let stopped = false;
    const connected = await this.connect(false, () => { stopped = true; });
    try {
      let indexes: string[] = [];
      if (connected === null) {
        if (!stopped) throw new Error("Codex worktree storage could not be checked");
        indexes = this.stoppedWorktreeIndexes();
      } else if (connected.serverVersion === null) {
        throw new Error("Codex worktree storage version is unknown");
      } else if (compareVersions(connected.serverVersion, MINIMUM_CODEX_VERSION) >= 0) {
        if (!this.canReconcile(connected)) throw new Error("Codex worktree storage differs from the connected App Server");
        indexes = [(await this.sharedDatabases()).state];
      }
      const references = await this.store.readWorktreeReferences();
      if (indexes.length > 0) {
        const paths = new Map(initial.files.map((file) => [archivePathKey(file.path), file]));
        const storedIds = new Set(initial.files.map((file) => file.id));
        for (const index of indexes) {
          for (const row of readArchiveIndex(index)) {
            const key = indexedPathKey(row.path);
            const file = key === null ? undefined : paths.get(key);
            if (file === undefined && !storedIds.has(row.id) && !rolloutExists(row.path)) {
              // 索引にだけあって、履歴が保存先のどこにも無い会話（発話の無いまま終わったスレッドは履歴が
              // 書かれない）。読む履歴が無いので、索引に記録された作業フォルダを参照として数える。これを
              // 不一致として保留すると、こういう行が 1 件あるだけでどのワークツリーも消せなくなる。
              const cwd = readArchiveIndexCwd(index, row.id);
              references.push({ id: row.id, startedCwd: cwd, cwd, archived: row.archived });
              continue;
            }
            if (file === undefined || file.id !== row.id || (file.side === "archived") !== row.archived) {
              throw new Error(`Codex worktree index and rollouts disagree: ${row.id}`);
            }
          }
        }
      }
      // 履歴の増減・移動だけを見る。処理中の会話の追記（大きさ・更新時刻の変化）まで構成の変化に数えると、
      // Codex の会話が動いている間はいつまでも参照を確定できない。
      if (initial.locations !== this.store.archiveInventory().locations) throw new Error("Codex worktree references changed");
      return references;
    } finally {
      connected?.connection.close();
    }
  }

  private stoppedWorktreeIndexes(): string[] {
    const home = this.store.codexHome;
    const known = lastVerifiedState.get(this.manager);
    const override = process.env["CODEX_SQLITE_HOME"];
    if (known === undefined) {
      // 停止中に設定の階層・管理者設定の実効値は取れない。既知の保存先が無ければ推測しない。
      for (const config of [path.join(home, "config.toml"), path.join(home, "requirements.toml"), "/etc/codex/requirements.toml"]) {
        let text: string;
        try {
          text = fs.readFileSync(config, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (text.includes("sqlite_home")) throw new Error("Codex worktree SQLite location is unverified while the server is stopped");
      }
    }
    const candidates = new Set([known, path.join(home, "state_5.sqlite"),
      override ? path.join(path.resolve(override), "state_5.sqlite") : undefined]);
    return [...candidates].flatMap((file) => {
      if (file === undefined) return [];
      try {
        const canonical = fs.realpathSync(file);
        if (!fs.statSync(canonical).isFile()) throw new Error("Codex worktree SQLite location is not a file");
        return [canonical];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || file === known) throw error;
        return [];
      }
    });
  }

  private async connect(start: boolean, onStopped?: () => void): Promise<ArchiveConnection | null> {
    const connection = await this.manager.connectForArchive(start, onStopped);
    let identity: string | null = null;
    if (connection !== null) {
      try {
        const stat = fs.statSync(this.manager.socketPath);
        identity = JSON.stringify([stat.dev, stat.ino, stat.ctimeMs, connection.serverVersion, connection.serverHome]);
      } catch {
        identity = JSON.stringify([connection.serverVersion, connection.serverHome]);
      }
    }
    if (this.connectionIdentity !== identity) {
      this.connectionIdentity = identity;
      this.invalidate();
      this.successfulProbe = null;
    }
    return connection;
  }

  private sameHome(value: string | null): boolean {
    try {
      return value !== null && path.isAbsolute(value)
        && fs.realpathSync(value) === fs.realpathSync(this.manager.codexHome)
        && fs.realpathSync(value) === fs.realpathSync(this.store.codexHome);
    } catch {
      return false;
    }
  }

  private canReconcile(connection: ArchiveConnection): boolean {
    return connection.serverVersion !== null && compareVersions(connection.serverVersion, MINIMUM_CODEX_VERSION) >= 0
      && this.sameHome(connection.serverHome);
  }

  private async sharedDatabases(): Promise<ArchiveDatabases> {
    const pids = await this.manager.archiveServerPids();
    if (pids?.length !== 1 || pids[0] === undefined) throw new Error("Codex App Server process is unknown");
    const storage = await resolveArchiveDatabases(pids[0]);
    lastVerifiedState.set(this.manager, storage.state);
    return storage;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function missingEntry(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** 索引の行が指す履歴の照合キー。置き場所のフォルダごと無ければ null。 */
function indexedPathKey(file: string): string | null {
  try {
    return archivePathKey(file);
  } catch (error) {
    if (missingEntry(error)) return null;
    throw error;
  }
}

/** 索引の行が指す履歴が（圧縮の前後どちらの名前でも）保存先にあるか。無いと言い切れないときは例外。 */
function rolloutExists(file: string): boolean {
  const plain = file.replace(/\.zst$/, "");
  return [plain, `${plain}.zst`].some((candidate) => {
    try {
      fs.lstatSync(candidate);
      return true;
    } catch (error) {
      if (missingEntry(error)) return false;
      throw error;
    }
  });
}

function readLoadedParent(thread: Record<string, unknown>): string | null {
  const source = thread["source"];
  const agent = record(source)?.["subAgent"];
  const spawn = record(record(agent)?.["thread_spawn"]);
  const field = thread["parentThreadId"];
  const explicit = typeof field === "string" && field.length > 0 ? field : null;
  const fromSource = typeof spawn?.["parent_thread_id"] === "string" && spawn["parent_thread_id"] !== ""
    ? spawn["parent_thread_id"] : null;
  if ((field != null && explicit === null) || (spawn !== null && fromSource === null)
    || (explicit !== null && fromSource !== null && explicit !== fromSource)
    || (agent !== undefined && explicit === null && fromSource === null
      && !["review", "compact", "memory_consolidation"].includes(String(agent)))) {
    throw new CodexArchiveBlockedError("unknown");
  }
  if (explicit === null && fromSource === null && (source == null || source === "unknown")) {
    throw new CodexArchiveBlockedError("unknown");
  }
  return explicit ?? fromSource;
}

async function listRows(
  connection: CodexAppServerConnection, archived: boolean, ids?: string[], probe = false,
): Promise<Map<string, ThreadRow>> {
  const results = new Map<string, ThreadRow>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const response = record(await connection.request("thread/list", {
      archived, modelProviders: [], sortKey: "updated_at", sortDirection: "desc", limit: probe ? 1 : 100,
      ...(cursor !== null ? { cursor } : {}),
      ...(ids !== undefined ? { includedThreadIds: ids } : {}),
    }));
    const data = response?.["data"];
    if (!Array.isArray(data)) throw new Error("Codex thread/list omitted data");
    for (const value of data) {
      const row = record(value);
      const id = row?.["id"];
      const file = row?.["path"];
      if (typeof id !== "string" || typeof file !== "string" || results.has(id)) {
        throw new Error("Codex thread/list returned an invalid or repeated row");
      }
      const title = typeof row?.["name"] === "string" ? row["name"] : undefined;
      const preview = typeof row?.["preview"] === "string" ? row["preview"] : undefined;
      const updatedAt = typeof row?.["updatedAt"] === "number" ? row["updatedAt"] : undefined;
      results.set(id, { id, path: file, title, preview, updatedAt });
    }
    const next = response?.["nextCursor"];
    if (next == null || probe) return results;
    if (typeof next !== "string" || seen.has(next)) throw new Error("Codex thread/list cursor is invalid");
    seen.add(next);
    cursor = next;
  }
  throw new Error("Codex thread/list did not finish");
}

function matchesPath(row: { path: string }, file: CodexArchiveFile): boolean {
  try {
    return archivePathKey(row.path) === archivePathKey(file.path);
  } catch {
    return false;
  }
}

function membershipGeneration(files: CodexArchiveFile[]): string {
  return JSON.stringify(files.map(({ id, side, path: file, mtimeMs, size }) =>
    side === "archived" ? [id, side, file, mtimeMs, size] : [id, side, file]));
}

function archivePage(
  all: ClaudeSessionInfo[], request: CodexArchiveListRequest, generation: number, scope?: (row: ClaudeSessionInfo) => boolean,
): { items: ClaudeSessionInfo[]; nextCursor: string | null } {
  const query = request.query?.trim().normalize("NFC").toLowerCase() ?? "";
  const cwd = request.cwd === undefined ? undefined : standardize(request.cwd);
  const limit = Number.isSafeInteger(request.limit) ? Math.max(1, Math.min(100, request.limit!)) : 50;
  const rows = all.filter((row) => (scope?.(row) ?? (cwd === undefined || isInsideBase(row.cwd, cwd)))
    && row.title.normalize("NFC").toLowerCase().includes(query));
  rows.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  const signature = createHash("sha256").update(JSON.stringify([generation, query, cwd, rows])).digest("base64url");
  let start = 0;
  if (request.cursor != null) {
    const index = rows.findIndex((row) => `${signature}.${row.sessionId}` === request.cursor);
    if (index === -1) throw new Error("Codex archive cursor is stale");
    start = index + 1;
  }
  const items = rows.slice(start, start + limit);
  const last = items.at(-1);
  return { items, nextCursor: last !== undefined && start + limit < rows.length ? `${signature}.${last.sessionId}` : null };
}
