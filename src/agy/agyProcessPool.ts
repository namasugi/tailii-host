// agyProcessPool.ts
// プール内で単一の `agy acp` プロセスを起動・共有し、複数の作業フォルダ（cwd）を扱うプール。
// agy 1.5.13 以降は `session/new` / `session/load` の `cwd` がコマンド実行に効くため、
// 作業フォルダごとに別プロセスを起動せず 1 プロセスを共有する。

import { spawn as defaultNodeSpawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";
import { AcpClient } from "./acpClient.js";

export const DEFAULT_AGY_IDLE_TIMEOUT_MS = 10 * 60 * 1_000;
export const DEFAULT_AGY_INITIALIZE_TIMEOUT_MS = 15_000;

export interface AgyChildProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable | null;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface AgySpawnOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdio: ["pipe", "pipe", "pipe"];
}

export type AgySpawnFn = (
  command: string,
  args: readonly string[],
  options: AgySpawnOptions,
) => AgyChildProcess;

export interface AgyPromptCapabilities {
  image: boolean;
  audio: boolean;
  embeddedContext: boolean;
}

export interface AgyAgentCapabilities {
  loadSession: boolean;
  promptCapabilities: AgyPromptCapabilities;
  sessionCapabilities: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface AgyAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AgyAgentInfo {
  name: string;
  version: string;
}

export interface AgyInitializeResult {
  protocolVersion: number;
  agentInfo: AgyAgentInfo | null;
  agentCapabilities: AgyAgentCapabilities;
  authMethods: AgyAuthMethod[];
  /** `_meta.antigravity.tier`（initialize 応答のトップレベルまたは agentCapabilities._meta 内）。 */
  tier: unknown;
}

export interface AgyProcessLease {
  readonly cwd: string;
  readonly client: AcpClient;
  readonly initializeResult: AgyInitializeResult;
  readonly agentCapabilities: AgyAgentCapabilities;
  readonly authMethods: readonly AgyAuthMethod[];
  readonly tier: unknown;
  readonly refCount: number;
  /** この `agy acp` のプロセスを起こした時刻（epoch ms）。前のプロセスの残りを見分けるのに使う。 */
  readonly processStartedAtMs: number;
  release(): void;
}

export interface AgyProcessPoolOptions {
  /** agy 実行ファイルのパス（既定: "agy"）。 */
  executable?: string;
  /** 起動引数（既定: ["acp"]）。 */
  args?: readonly string[];
  /** 利用数が 0 になってからプロセスを終了するまでの待ち時間（既定: 10 分）。 */
  idleTimeoutMs?: number;
  /** initialize RPC のタイムアウト（ミリ秒、既定: 15 秒）。 */
  initializeTimeoutMs?: number;
  /** initialize で送る clientInfo.version（既定: "0.1.0"）。 */
  clientVersion?: string;
  /** プロセス起動関数（テスト用差し替え）。 */
  spawn?: AgySpawnFn;
  /** パス正規化関数（既定: fs.realpathSync、失敗時は path.resolve）。 */
  realpath?: (targetPath: string) => string;
  /** フォルダがあるか（既定: fs.existsSync）。無いフォルダからは起動せず、ホームから起動する。 */
  directoryExists?: (targetPath: string) => boolean;
  /** 環境変数。 */
  env?: NodeJS.ProcessEnv;
  /** ログ出力先。 */
  onLog?: (message: string) => void;
}

interface PoolEntry {
  readonly cwd: string;
  readonly child: AgyChildProcess;
  readonly client: AcpClient;
  readonly startedAtMs: number;
  readyPromise: Promise<AgyInitializeResult>;
  initializeResult: AgyInitializeResult | null;
  refCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  dead: boolean;
}

/**
 * 複数の作業フォルダで単一の `agy acp` プロセスを起動・共有し、アイドル時に自動終了するプール。
 */
export class AgyProcessPool {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly idleTimeoutMs: number;
  private readonly initializeTimeoutMs: number;
  private readonly clientVersion: string;
  private readonly spawnFn: AgySpawnFn;
  private readonly realpathFn: (targetPath: string) => string;
  private readonly directoryExists: (targetPath: string) => boolean;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly onLog: ((message: string) => void) | undefined;

  private sharedEntry: PoolEntry | null = null;
  private disposed = false;

  constructor(options?: AgyProcessPoolOptions) {
    this.executable = options?.executable ?? "agy";
    this.args = options?.args ?? ["acp"];
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_AGY_IDLE_TIMEOUT_MS;
    this.initializeTimeoutMs = options?.initializeTimeoutMs ?? DEFAULT_AGY_INITIALIZE_TIMEOUT_MS;
    this.clientVersion = options?.clientVersion ?? "0.1.0";
    this.spawnFn = options?.spawn ?? defaultSpawn;
    this.realpathFn = options?.realpath ?? fs.realpathSync;
    this.directoryExists = options?.directoryExists ?? fs.existsSync;
    this.env = options?.env;
    this.onLog = options?.onLog;
  }

  /** 現在稼働中（またはアイドル待機中）のプロセス数（0 または 1）。 */
  get size(): number {
    return this.sharedEntry !== null && this.isEntryAlive(this.sharedEntry) ? 1 : 0;
  }

  /**
   * 共有 `agy acp` クライアントを取得する。
   * 既に生存しているプロセスがあれば cwd が異なっても共有し、無ければ起動して `initialize` を行う。
   */
  async acquire(cwd: string): Promise<AgyProcessLease> {
    if (this.disposed) {
      throw new Error("AgyProcessPool is already closed");
    }

    const canonicalCwd = this.resolveCwd(cwd);
    let entry = this.sharedEntry;

    if (entry && !this.isEntryAlive(entry)) {
      this.terminateEntry(entry);
      entry = null;
    }

    if (!entry) {
      entry = this.spawnEntry(canonicalCwd);
      this.sharedEntry = entry;
    }

    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.refCount += 1;

    let initResult: AgyInitializeResult;
    try {
      initResult = await entry.readyPromise;
    } catch (error) {
      entry.refCount = Math.max(0, entry.refCount - 1);
      this.terminateEntry(entry);
      throw error;
    }

    // initialize 待機中にプロセスが落ちていた場合はエラーとして解放する。
    if (!this.isEntryAlive(entry)) {
      entry.refCount = Math.max(0, entry.refCount - 1);
      this.terminateEntry(entry);
      throw new Error(`agy acp process exited during initialization (${canonicalCwd})`);
    }

    const capturedEntry = entry;
    let released = false;

    return {
      cwd: canonicalCwd,
      client: capturedEntry.client,
      initializeResult: initResult,
      agentCapabilities: initResult.agentCapabilities,
      authMethods: initResult.authMethods,
      tier: initResult.tier,
      processStartedAtMs: capturedEntry.startedAtMs,
      get refCount(): number {
        return capturedEntry.refCount;
      },
      release: () => {
        if (released) return;
        released = true;
        this.releaseEntry(capturedEntry);
      },
    };
  }

  /**
   * 既に稼働中（またはアイドル待機中）の `agy acp` クライアントがあれば新規起動せず借用する。
   * 稼働中プロセスが無ければ null を返す。
   */
  async acquireExisting(): Promise<AgyProcessLease | null> {
    if (this.disposed) return null;
    const entry = this.sharedEntry;
    if (!entry || !this.isEntryAlive(entry)) {
      if (entry) this.terminateEntry(entry);
      return null;
    }

    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.refCount += 1;
    let initResult: AgyInitializeResult;
    try {
      initResult = await entry.readyPromise;
    } catch {
      entry.refCount = Math.max(0, entry.refCount - 1);
      this.terminateEntry(entry);
      return null;
    }
    if (!this.isEntryAlive(entry)) {
      entry.refCount = Math.max(0, entry.refCount - 1);
      this.terminateEntry(entry);
      return null;
    }
    const capturedEntry = entry;
    let released = false;
    return {
      cwd: capturedEntry.cwd,
      client: capturedEntry.client,
      initializeResult: initResult,
      agentCapabilities: initResult.agentCapabilities,
      authMethods: initResult.authMethods,
      tier: initResult.tier,
      processStartedAtMs: capturedEntry.startedAtMs,
      get refCount(): number {
        return capturedEntry.refCount;
      },
      release: () => {
        if (released) return;
        released = true;
        this.releaseEntry(capturedEntry);
      },
    };
  }

  /** プール内のすべてのプロセスを即座に終了する。 */
  closeAll(): void {
    this.disposed = true;
    if (this.sharedEntry !== null) {
      this.terminateEntry(this.sharedEntry);
      this.sharedEntry = null;
    }
  }

  private resolveCwd(cwd: string): string {
    try {
      return this.realpathFn(cwd);
    } catch {
      return path.resolve(cwd);
    }
  }

  private isEntryAlive(entry: PoolEntry): boolean {
    if (entry.dead || entry.client.isClosed) return false;
    if (entry.child.exitCode !== undefined && entry.child.exitCode !== null) return false;
    return true;
  }

  private spawnEntry(canonicalCwd: string): PoolEntry {
    // 消えたフォルダからは起動できない（`spawn agy ENOENT`）。プロセスは共有で、会話ごとの作業フォルダは
    // session/new・session/load で渡すので、起動するフォルダが無ければホームから起動する。
    const child = this.spawnFn(this.executable, this.args, {
      cwd: this.directoryExists(canonicalCwd) ? canonicalCwd : os.homedir(),
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const client = new AcpClient({
      input: child.stdout,
      output: child.stdin,
      onLog: this.onLog,
    });

    // stderr を消費し続け、パイプのバッファ満杯によるプロセス停止を防ぐ。
    if (child.stderr) {
      const stderrSplitter = new NdjsonLineSplitter();
      const emitStderrLine = (lineBuf: Buffer): void => {
        if (!this.onLog) return;
        const text = lineBuf.toString("utf8").trim();
        if (text.length > 0) {
          this.onLog(`[agy stderr] ${text.slice(0, 500)}`);
        }
      };
      child.stderr.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        stderrSplitter.push(buf, emitStderrLine);
      });
      child.stderr.on("end", () => {
        if (stderrSplitter.pendingBytes > 0) {
          stderrSplitter.push(Buffer.from("\n"), emitStderrLine);
        }
      });
      child.stderr.on("error", () => {
        // stderr の読み取りエラーは無視。
      });
    }

    const entry: PoolEntry = {
      cwd: canonicalCwd,
      child,
      client,
      startedAtMs: Date.now(),
      readyPromise: Promise.resolve(null as unknown as AgyInitializeResult),
      initializeResult: null,
      refCount: 0,
      idleTimer: null,
      dead: false,
    };

    const onChildExit = (codeOrError?: number | string | Error | null): void => {
      if (entry.dead) return;
      entry.dead = true;
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      if (this.sharedEntry === entry) {
        this.sharedEntry = null;
      }
      const reason =
        codeOrError instanceof Error
          ? codeOrError
          : new Error(`agy acp process exited (${String(codeOrError ?? "unknown")})`);
      entry.client.close(reason);
    };

    child.on("exit", (code, signal) => onChildExit(code ?? signal));
    child.on("close", (code, signal) => onChildExit(code ?? signal));
    child.on("error", (err: Error) => onChildExit(err));

    entry.readyPromise = this.initializeClient(entry);
    return entry;
  }

  private async initializeClient(entry: PoolEntry): Promise<AgyInitializeResult> {
    const rawResult = await entry.client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          terminal: false,
        },
        clientInfo: {
          name: "tailii",
          version: this.clientVersion,
        },
      },
      { timeoutMs: this.initializeTimeoutMs },
    );

    const parsed = parseInitializeResult(rawResult);
    entry.initializeResult = parsed;
    return parsed;
  }

  private releaseEntry(entry: PoolEntry): void {
    if (entry.dead) return;
    entry.refCount = Math.max(0, entry.refCount - 1);
    if (entry.refCount > 0) return;

    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
    }

    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.refCount === 0 && !entry.dead) {
        this.terminateEntry(entry);
      }
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private terminateEntry(entry: PoolEntry): void {
    entry.dead = true;
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.sharedEntry === entry) {
      this.sharedEntry = null;
    }
    entry.client.close(new Error("agy acp process terminated"));
    try {
      entry.child.kill("SIGTERM");
    } catch {
      // 既に終了している場合の例外は無視。
    }
  }
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: AgySpawnOptions,
): AgyChildProcess {
  return defaultNodeSpawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: options.stdio,
  }) as unknown as AgyChildProcess;
}

/**
 * `initialize` の応答を正規化する（camelCase 優先）。
 */
export function parseInitializeResult(raw: unknown): AgyInitializeResult {
  const record = asRecord(raw) ?? {};
  const protocolVersion =
    typeof record["protocolVersion"] === "number"
      ? record["protocolVersion"]
      : typeof record["protocol_version"] === "number"
        ? record["protocol_version"]
        : 1;

  const rawAgentInfo = asRecord(record["agentInfo"] ?? record["agent_info"]);
  const agentInfo: AgyAgentInfo | null =
    rawAgentInfo && typeof rawAgentInfo["name"] === "string"
      ? {
          name: rawAgentInfo["name"],
          version: typeof rawAgentInfo["version"] === "string" ? rawAgentInfo["version"] : "",
        }
      : null;

  const rawCaps = asRecord(record["agentCapabilities"] ?? record["agent_capabilities"]) ?? {};
  const loadSession =
    typeof rawCaps["loadSession"] === "boolean"
      ? rawCaps["loadSession"]
      : typeof rawCaps["load_session"] === "boolean"
        ? rawCaps["load_session"]
        : false;

  const rawPromptCaps =
    asRecord(rawCaps["promptCapabilities"] ?? rawCaps["prompt_capabilities"]) ?? {};
  const promptCapabilities: AgyPromptCapabilities = {
    image: rawPromptCaps["image"] === true,
    audio: rawPromptCaps["audio"] === true,
    embeddedContext:
      typeof rawPromptCaps["embeddedContext"] === "boolean"
        ? rawPromptCaps["embeddedContext"]
        : rawPromptCaps["embedded_context"] === true,
  };

  const sessionCapabilities =
    asRecord(rawCaps["sessionCapabilities"] ?? rawCaps["session_capabilities"]) ?? {};

  const agentCapabilities: AgyAgentCapabilities = {
    loadSession,
    promptCapabilities,
    sessionCapabilities,
    raw: rawCaps,
  };

  const rawAuthMethods = record["authMethods"] ?? record["auth_methods"];
  const authMethods: AgyAuthMethod[] = [];
  if (Array.isArray(rawAuthMethods)) {
    for (const item of rawAuthMethods) {
      const m = asRecord(item);
      if (!m || typeof m["id"] !== "string" || typeof m["name"] !== "string") continue;
      const method: AgyAuthMethod = {
        id: m["id"],
        name: m["name"],
      };
      if (typeof m["description"] === "string") {
        method.description = m["description"];
      }
      authMethods.push(method);
    }
  }

  // _meta.antigravity.tier は initialize 応答直下または agentCapabilities._meta 内に入る。
  const topMeta = asRecord(record["_meta"]);
  const topAgy = topMeta ? asRecord(topMeta["antigravity"]) : null;
  const capMeta = asRecord(rawCaps["_meta"]);
  const capAgy = capMeta ? asRecord(capMeta["antigravity"]) : null;
  const tier =
    topAgy && "tier" in topAgy
      ? topAgy["tier"]
      : capAgy && "tier" in capAgy
        ? capAgy["tier"]
        : null;

  return {
    protocolVersion,
    agentInfo,
    agentCapabilities,
    authMethods,
    tier,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
