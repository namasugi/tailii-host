// agySessionStore.ts
// ACP（`session/list`）経由で agy の保存済み会話一覧を取得し、`ClaudeSessionInfo`（agent: "agy"）へ正規化する。
// 復帰時の死活確認でも呼ばれるため短いタイムアウトを持ち、未導入・未ログイン・エラー・タイムアウト時は
// 静かに空配列へフォールバックして Claude / Codex の一覧を遅らせない。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ClaudeSessionInfo } from "../protocol.js";
import { missingWorktreeFallback } from "../shared/paths.js";
import type { AgyProcessLease, AgyProcessPool } from "./agyProcessPool.js";

/** `session/list` 全体の取得タイムアウト（ミリ秒）。 */
export const DEFAULT_AGY_LIST_TIMEOUT_MS = 2_500;
/** タイトルの最大長（Claude / Codex の一覧規約に合わせる）。 */
const TITLE_MAX_LENGTH = 60;
/** ページングの上限（無限ループ防止）。 */
const MAX_LIST_PAGES = 10;

/** 既定の agy データディレクトリ（`~/.gemini/antigravity-cli`）。 */
export function defaultAgyDataDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".gemini", "antigravity-cli");
}

/** タイトル文字列を 1 行・上限 60 文字へ正規化する。 */
export function normalizeAgyTitle(raw: string): string {
  let text = raw.replaceAll("\n", " ").replaceAll("\r", " ").trim();
  if (text.length > TITLE_MAX_LENGTH) {
    text = text.slice(0, TITLE_MAX_LENGTH);
  }
  return text;
}

/**
 * ACP `session/list` の `updatedAt`（ISO 8601 文字列・Unix 秒・Unix ミリ秒）を
 * `ClaudeSessionInfo` 規約の Unix 秒（整数）へ正規化する。
 */
export function normalizeAgyUpdatedAt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw >= 1e12 ? Math.floor(raw / 1_000) : Math.floor(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num >= 1e12 ? Math.floor(num / 1_000) : Math.floor(num);
      }
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.floor(parsedMs / 1_000);
    }
  }
  return undefined;
}

/** ACP `session/list` の 1 ページ応答を `ClaudeSessionInfo[]` + `nextCursor` へ変換する。 */
export function parseAgySessionListResult(raw: unknown): {
  sessions: ClaudeSessionInfo[];
  nextCursor?: string;
} {
  let rawSessions: unknown;
  let nextCursor: string | undefined;

  if (Array.isArray(raw)) {
    rawSessions = raw;
  } else {
    const record = asRecord(raw);
    if (!record) return { sessions: [] };
    rawSessions = record["sessions"];
    const cursor = pickString(record, "nextCursor", "next_cursor");
    if (cursor !== null) nextCursor = cursor;
  }

  if (!Array.isArray(rawSessions)) {
    return nextCursor !== undefined ? { sessions: [], nextCursor } : { sessions: [] };
  }

  const sessions: ClaudeSessionInfo[] = [];
  for (const item of rawSessions) {
    const entry = asRecord(item);
    if (!entry) continue;
    const sessionId = pickString(entry, "sessionId", "session_id");
    if (sessionId === null) continue;
    const recordedCwd = pickString(entry, "cwd") ?? "";
    // 片付けた（消えた）ワークツリーで動いていた会話は本体の会話として出す（Claude・Codex の一覧と同じ）。
    const cwd = missingWorktreeFallback(recordedCwd) ?? recordedCwd;
    const rawTitle = pickString(entry, "title");
    const normalizedTitle = rawTitle !== null ? normalizeAgyTitle(rawTitle) : "";
    const hasProviderTitle = normalizedTitle.length > 0;
    const title = hasProviderTitle ? normalizedTitle : sessionId.slice(0, 8);
    const updatedAt = normalizeAgyUpdatedAt(entry["updatedAt"] ?? entry["updated_at"]);

    const info: ClaudeSessionInfo = {
      sessionId,
      cwd,
      title,
      agent: "agy",
      hasProviderTitle,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
    sessions.push(info);
  }

  return nextCursor !== undefined ? { sessions, nextCursor } : { sessions };
}

export interface AgySessionStoreLike {
  list(): Promise<ClaudeSessionInfo[]> | ClaudeSessionInfo[];
}

export interface AgySessionStoreOptions {
  /** agy データ置き場（既定 `~/.gemini/antigravity-cli`）。 */
  dataDir?: string;
  /** 不在時に `[]` で短絡するか（pool/listPage 未注入時は true、注入時は false が既定）。 */
  requireDataDir?: boolean;
  /** 既存の `AgyProcessPool`（hub 所有のプールを共有）。 */
  pool?: AgyProcessPool;
  /** プール取得関数（遅延生成用）。 */
  getPool?: () => AgyProcessPool;
  /** `agy acp` 起動時の既定 cwd（既存プロセス不在時に使用、既定 `os.homedir()`）。 */
  cwd?: string;
  /** 全体タイムアウト（ミリ秒、既定 2500）。 */
  timeoutMs?: number;
  /** テスト用: ACP `session/list` 1 ページの取得関数を差し替える。 */
  listPage?: (cursor?: string) => Promise<unknown>;
  /** ログ出力先。 */
  onLog?: (message: string) => void;
}

/**
 * agy の保存済み会話一覧（ACP `session/list`）を取得するストア。
 */
export class AgySessionStore implements AgySessionStoreLike {
  private readonly dataDir: string;
  private readonly requireDataDir: boolean;
  private readonly pool: AgyProcessPool | undefined;
  private readonly getPool: (() => AgyProcessPool) | undefined;
  private readonly cwd: string;
  private readonly timeoutMs: number;
  private readonly listPageFn: ((cursor?: string) => Promise<unknown>) | undefined;
  private readonly onLog: ((message: string) => void) | undefined;

  constructor(options: AgySessionStoreOptions = {}) {
    this.dataDir = options.dataDir ?? defaultAgyDataDir();
    const hasInjectedSource =
      options.listPage !== undefined ||
      options.pool !== undefined ||
      options.getPool !== undefined;
    this.requireDataDir = options.requireDataDir ?? !hasInjectedSource;
    this.pool = options.pool;
    this.getPool = options.getPool;
    this.cwd = options.cwd ?? os.homedir();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AGY_LIST_TIMEOUT_MS;
    this.listPageFn = options.listPage;
    this.onLog = options.onLog;
  }

  async list(): Promise<ClaudeSessionInfo[]> {
    if (this.requireDataDir && !fs.existsSync(this.dataDir)) {
      return [];
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;

    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve("timeout");
      }, this.timeoutMs);
      timer.unref?.();
    });

    const work = this.fetchAllPages(() => timedOut).catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      this.onLog?.(`[agy] session/list failed: ${msg}`);
      return [] as ClaudeSessionInfo[];
    });
    try {
      const outcome = await Promise.race([work, timeoutPromise]);
      if (outcome === "timeout") {
        this.onLog?.(`[agy] session/list timed out after ${this.timeoutMs}ms; falling back to []`);
        return [];
      }
      return outcome;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async fetchAllPages(isTimedOut: () => boolean): Promise<ClaudeSessionInfo[]> {
    if (this.listPageFn !== undefined) {
      return this.collectPages((cursor) => this.listPageFn!(cursor), isTimedOut);
    }

    const pool = this.pool ?? this.getPool?.();
    if (!pool) {
      return [];
    }

    let lease: AgyProcessLease | null = await pool.acquireExisting();
    if (lease === null) {
      if (isTimedOut()) return [];
      lease = await pool.acquire(this.cwd);
    }
    if (isTimedOut()) {
      lease.release();
      return [];
    }

    const activeLease = lease;
    try {
      const deadline = Date.now() + this.timeoutMs;
      return await this.collectPages(async (cursor) => {
        const remaining = Math.max(100, deadline - Date.now());
        const params = cursor !== undefined ? { cursor } : {};
        return activeLease.client.request("session/list", params, { timeoutMs: remaining });
      }, isTimedOut);
    } finally {
      activeLease.release();
    }
  }

  private async collectPages(
    fetchPage: (cursor?: string) => Promise<unknown>,
    isTimedOut: () => boolean,
  ): Promise<ClaudeSessionInfo[]> {
    const byId = new Map<string, ClaudeSessionInfo>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      if (isTimedOut()) break;
      let raw: unknown;
      try {
        raw = await fetchPage(cursor);
      } catch (error) {
        if (page === 0) throw error;
        break;
      }
      const parsed = parseAgySessionListResult(raw);
      for (const item of parsed.sessions) {
        if (!byId.has(item.sessionId)) {
          byId.set(item.sessionId, item);
        }
      }
      if (
        parsed.nextCursor === undefined ||
        parsed.nextCursor.length === 0 ||
        seenCursors.has(parsed.nextCursor)
      ) {
        break;
      }
      seenCursors.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
    }

    return [...byId.values()].sort((lhs, rhs) => {
      const l = lhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      const r = rhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      if (l !== r) return r - l;
      return lhs.sessionId < rhs.sessionId ? -1 : lhs.sessionId > rhs.sessionId ? 1 : 0;
    });
  }
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
