// claudeSessionStore.ts
// tailii (TS host) — Claude Code のマシン内会話一覧の導出（claude-sessions）
// Swift 版 ClaudeSessionStore.swift の移植。
// `~/.claude/projects/<slug>/<uuid>.jsonl` を列挙し、各 jsonl の先頭チャンクから
// ClaudeSessionInfo（sessionId / cwd / title / updatedAt）を導出して updatedAt 降順で返す。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ClaudeSessionInfo } from "../protocol.js";
import { claudeProjectSlug, isInsideBase, missingWorktreeFallback } from "../shared/paths.js";
import { stripInjectedReminderBlocks, stripReminderTagBlocks } from "../shared/harnessReminder.js";
import { crossSessionDeliveryNoticeText, crossSessionOriginHint, crossSessionPreviewLine, presentCrossSessionMessage } from "../shared/crossSession.js";
import { artifactAttachmentOf } from "../shared/artifactAttachment.js";
import { claudeApiDenialTranscriptText } from "../shared/claudeApiDenial.js";
import { isCompactSummaryRecord } from "../shared/compactSummary.js";
import { isLocalCommandModelCopyRecord } from "../shared/localCommandModelCopy.js";
import { isStopHookFeedbackRecord } from "../shared/stopHookFeedback.js";
import { narrationText } from "../shared/narration.js";
import { isInjectedSkillContent } from "../shared/skillInjection.js";
import { isTurnCompanionRecord } from "../shared/commandExpansion.js";
import { noteReadFailure, readFailureCount } from "../shared/readFailures.js";
import type { ListMemoFile } from "./listMemoFile.js";
import { claudeTranscriptCwd } from "./claudeTranscriptLocator.js";
import { mapConcurrent } from "./mapConcurrent.js";

/** タイトル抽出の最大長（先頭 ~60 字）。 */
const TITLE_MAX_LENGTH = 60;
/** 明示タイトル（custom-title / ai-title）の受け入れ上限（コードポイント数）。 */
const EXPLICIT_TITLE_MAX_LENGTH = 100;
/** 最終メッセージプレビューの最大長（一覧行の 1 行スニペット, list-preview）。 */
const LAST_MESSAGE_MAX_LENGTH = 80;
/** 会話一覧の本文を組み立てる規則が変わったら、以前の保存結果を読み直す。 */
const INFO_MEMO_PREVIEW_REVISION = 1;
/** cwd/title を探すためにスキャンする最大行数。 */
const SCAN_LINE_CAP = 400;
/** jsonl から先頭を読む最大バイト数（1 ファイル数十MBになり得るため全読みを避ける）。 */
const HEAD_BYTES_CAP = 256 * 1024;
/** 最終会話時刻の後方スキャンの1回分の読み幅。 */
const TAIL_CHUNK_BYTES = 16 * 1024;
/** 最終会話時刻の後方スキャンの上限バイト数（超巨大な無タイムスタンプ行への保険）。 */
const TAIL_BYTES_CAP = 256 * 1024;

/** `~/.claude` 直下で会話 id をディレクトリ名に持つ保存先（conversation-delete で一緒に消す）。 */
const CONVERSATION_SCOPED_DIRS = ["file-history", "session-env", "tasks"] as const;

/**
 * 会話 id（Claude / Codex とも UUID）か。パスへ埋め込む前の唯一の関門なので UUID 以外は通さない
 * （`..` や `/` を含む値で projects の外を消させない）。
 */
export function isConversationId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** slug（`/`→`-` 置換済み）から cwd を復元する（lossy フォールバック）。 */
export function cwdFromSlug(slug: string): string {
  const replaced = slug.replaceAll("-", "/");
  return replaced.length === 0 ? "/" : replaced;
}

/** Claude Code のマシン内会話一覧を導出する値型サービス。 */
export class ClaudeSessionStore {
  private readonly root: string;
  /**
   * `list()` の 1 ファイル分の導出結果（key = jsonl パス, 照合 = mtimeMs + size, session-list-memo）。
   * 導出は transcript の先頭と末尾を同期で読むため、数百件を毎回読み直すと 1 回 2〜6 秒 engine の
   * イベントループを止めていた（その間は応答の書き出しも含めて何も進まない）。中身が変わらない
   * ファイルは前回の結果を使い、変わったものだけ読み直す。今回の列挙に無かったパスは捨てる。
   */
  private readonly infoMemo = new Map<string, InfoMemoEntry>();
  private readonly activityMemo = new Map<string, { mtimeMs: number; size: number; updatedAt: number | null }>();
  private readonly transcriptDirectories = new Map<string, { mtimeMs: number; ctimeMs: number; names: string[] }>();
  private readingTranscriptPaths: Promise<Map<string, string[]>> | null = null;
  /** `infoMemo` の保存先（engine だけが渡す。次の engine の最初の一覧へ引き継ぐ, session-list-memo-persist）。 */
  private readonly memoFile: ListMemoFile | null;
  private memoFileLoaded = false;
  /** 前回の書き出しから `infoMemo` が変わったか。 */
  private memoDirty = false;

  constructor(root?: string, options: { memoFile?: ListMemoFile } = {}) {
    this.root = root ?? path.join(os.homedir(), ".claude", "projects");
    this.memoFile = options.memoFile ?? null;
  }

  /**
   * 指定会話 ID の jsonl パスを projects root から探す。見つからない場合は null。
   *
   * 同一 id が複数 slug に在り得る（duplicate-transcript: worktree 削除後の resume で
   * transcript を repo ルートへ移設すると、worktree 側 slug に状態行だけの残骸が残る）。
   * その場合は**会話本体（timestamp 行）を持つ方**を返す。readdir 順の先勝ちだと、
   * 残骸を掴んで検索・タブ名同期・再移設が空振りする。
   */
  transcriptPath(sessionId: string, cwd?: string): string | null {
    // メタの保存先に会話本体があれば全 projects を探さない。状態行だけの残骸は採らない。
    if (cwd !== undefined) {
      const candidate = path.join(this.root, claudeProjectSlug(cwd), `${sessionId}.jsonl`);
      if (this.lastConversationTimestamp(candidate) !== null) return candidate;
    }
    let slugs: string[];
    try {
      slugs = fs.readdirSync(this.root);
    } catch {
      return null;
    }
    const candidates: string[] = [];
    for (const slug of slugs) {
      const candidate = path.join(this.root, slug, `${sessionId}.jsonl`);
      try {
        if (fs.statSync(candidate).isFile()) candidates.push(candidate);
      } catch {
        // 読めない slug は無視する。
      }
    }
    if (candidates.length <= 1) return candidates[0] ?? null;
    let best: string | null = null;
    let bestUpdatedAt = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
      const updatedAt = this.lastConversationTimestamp(candidate);
      if (updatedAt !== null && updatedAt > bestUpdatedAt) {
        best = candidate;
        bestUpdatedAt = updatedAt;
      }
    }
    return best ?? candidates[0] ?? null;
  }

  /** 稼働一覧の複数 ID が fallback しても、全 slug の確認は 1 回にまとめる。 */
  async transcriptActivity(sessionId: string, cwd: string): Promise<number | null> {
    const hinted = path.join(this.root, claudeProjectSlug(cwd), `${sessionId}.jsonl`);
    const activity = this.lastConversationTimestamp(hinted);
    if (activity !== null) return activity;
    if (this.readingTranscriptPaths === null) this.readingTranscriptPaths = this.readTranscriptPaths();
    const pending = this.readingTranscriptPaths;
    let paths: Map<string, string[]>;
    try {
      paths = await pending;
    } finally {
      if (this.readingTranscriptPaths === pending) this.readingTranscriptPaths = null;
    }
    let latest: number | null = null;
    for (const file of paths.get(sessionId) ?? []) {
      const value = this.lastConversationTimestamp(file);
      if (value !== null && (latest === null || value > latest)) latest = value;
    }
    return latest;
  }

  private async transcriptDirectoryNames(dir: string): Promise<string[]> {
    try {
      const stat = await fs.promises.stat(dir);
      const hit = this.transcriptDirectories.get(dir);
      if (hit?.mtimeMs === stat.mtimeMs && hit.ctimeMs === stat.ctimeMs) return hit.names;
      const names = await fs.promises.readdir(dir);
      this.transcriptDirectories.set(dir, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, names });
      return names;
    } catch {
      this.transcriptDirectories.delete(dir);
      return [];
    }
  }

  private async readTranscriptPaths(): Promise<Map<string, string[]>> {
    const slugs = await this.transcriptDirectoryNames(this.root);
    const directories = await mapConcurrent(slugs, async (slug) => {
      const dir = path.join(this.root, slug);
      return { dir, names: await this.transcriptDirectoryNames(dir) };
    });
    const byId = new Map<string, string[]>();
    for (const { dir, names } of directories) {
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const id = name.slice(0, -6);
        const candidates = byId.get(id) ?? [];
        candidates.push(path.join(dir, name));
        byId.set(id, candidates);
      }
    }
    return byId;
  }

  /** 保存済み一覧メモと時刻専用メモを共有する。毎回 stat し、追記・削除・移設を見逃さない。 */
  lastConversationTimestamp(filePath: string): number | null {
    this.loadMemoFileOnce();
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) return null;
    } catch {
      this.activityMemo.delete(filePath);
      return null;
    }
    const info = this.infoMemo.get(filePath);
    if (info?.mtimeMs === stat.mtimeMs && info.size === stat.size) return info.info.updatedAt ?? null;
    const hit = this.activityMemo.get(filePath);
    if (hit?.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.updatedAt;
    const failuresBefore = readFailureCount();
    const updatedAt = lastConversationTimestamp(filePath);
    if (failuresBefore === readFailureCount()) {
      this.activityMemo.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, updatedAt });
    }
    return updatedAt;
  }

  /**
   * `cwd` を作業フォルダにした会話ログ（`*.jsonl`）が保存先（slug）に 1 つでもあるか（worktree の使用中判定）。
   * 一覧の cwd は会話ログの中身から読むので、こちらは保存先の名前だけで見る保険（中身が読めない記録も拾う）。
   * 配下のフォルダは slug だけでは兄弟（`…-122202` と `…-122202-2`）と区別できないため、一覧の cwd で見る。
   */
  hasTranscriptsAt(cwd: string): boolean {
    const dir = path.join(this.root, claudeProjectSlug(cwd));
    try {
      return fs.readdirSync(dir).some((file) => file.endsWith(".jsonl"));
    } catch (error) {
      // 無いなら会話も無い。読めないときは「使用中」とみなす（判定できないものは残す）。
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  /**
   * 指定会話をホストから完全に削除する（conversation-delete）。消したパスを返す（無ければ空）。
   *
   * Claude Code に会話記録を消す公式手段は無い（`claude rm` はバックグラウンドセッション用）ため、
   * 会話 id をファイル名に持つものだけを消す:
   *   - 全 slug の `<id>.jsonl` と同名ディレクトリ（サブエージェント記録・大きなツール結果）
   *     — duplicate-transcript の残骸 slug も含めて消さないと一覧に残骸が戻る
   *   - `~/.claude` 直下の会話単位ディレクトリ（`file-history/<id>` 等）。root が `projects`
   *     という名前のときだけ（テストの一時 root から外へ消しに行かない）
   * 共有ファイル（`history.jsonl` 等）は書き換えない。呼び出し側は生存プロセスが無いことを
   * 確かめてから呼ぶ（動いている claude は transcript へ追記し直す）。
   */
  conversationDeletionPaths(sessionId: string, options: { strict?: boolean } = {}): string[] {
    if (!isConversationId(sessionId)) throw new Error(`会話 id が不正です: ${sessionId}`);
    const targets: string[] = [];
    let slugs: string[] = [];
    try {
      if (options.strict && fs.lstatSync(this.root).isSymbolicLink()) throw new Error("Claude projects is a symbolic link");
      slugs = fs.readdirSync(this.root);
    } catch (error) {
      if (options.strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // projects が無ければ消す transcript も無い。
    }
    for (const slug of slugs) {
      targets.push(path.join(this.root, slug, `${sessionId}.jsonl`));
      targets.push(path.join(this.root, slug, sessionId));
    }
    if (path.basename(this.root) === "projects") {
      const claudeHome = path.dirname(this.root);
      for (const dir of CONVERSATION_SCOPED_DIRS) targets.push(path.join(claudeHome, dir, sessionId));
    }
    if (!options.strict) return targets.filter((target) => fs.existsSync(target)).sort();
    return targets.filter((target) => {
      try {
        const parent = path.dirname(target);
        if (fs.lstatSync(parent).isSymbolicLink()) throw new Error("Claude conversation path has a symbolic-link parent");
        // 末端が symlink のとき、削除するのはリンク自体。祖先を経由して別の場所へは行かない。
        fs.lstatSync(target);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
        throw error;
      }
    }).sort();
  }

  deleteConversation(sessionId: string, options: { strict?: boolean } = {}): string[] {
    const removed: string[] = [];
    for (const target of this.conversationDeletionPaths(sessionId, options)) {
      if (!options.strict && !fs.existsSync(target)) continue;
      // symlink はリンク自体だけ消える（rmSync は辿らない）。
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(target);
    }
    return removed;
  }

  /**
   * 会話一覧を updatedAt 降順で返す（nil は末尾、同値は sessionId 昇順で安定化）。
   * `baseDir` 指定時は cwd が baseDir 自身/配下の会話のみに絞る（engine は無指定で呼ぶ）。
   * 同一 sessionId が複数 slug に在る場合は 1 行へ畳む（duplicate-transcript,
   * `transcriptPath` と同じ「会話本体を持つ方が正」の判定）。
   */
  list(baseDir?: string): ClaudeSessionInfo[] {
    this.loadMemoFileOnce();
    let slugs: string[];
    try {
      slugs = fs.readdirSync(this.root);
    } catch {
      return [];
    }

    // 同一 sessionId は 1 行へ畳む。cwd/updatedAt の権威は「会話本体を持つ方」なので、
    // baseDir 絞り込みより **先に** 畳む（残骸の lossy cwd で絞り込ませない）。
    const bySessionId = new Map<string, ClaudeSessionInfo>();
    const seenPaths = new Set<string>();
    for (const slug of slugs) {
      const slugDir = path.join(this.root, slug);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(slugDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      let files: string[];
      try {
        files = fs.readdirSync(slugDir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const sessionId = file.slice(0, -".jsonl".length);
        if (!sessionId) continue;
        const info = this.memoizedInfo(path.join(slugDir, file), sessionId, slug, seenPaths);
        const existing = bySessionId.get(sessionId);
        bySessionId.set(sessionId, existing === undefined ? info : richerInfo(existing, info));
      }
    }

    for (const memoPath of this.infoMemo.keys()) {
      if (!seenPaths.has(memoPath)) {
        this.infoMemo.delete(memoPath);
        this.memoDirty = true;
      }
    }
    this.flushMemoFile();

    let result: ClaudeSessionInfo[] = [...bySessionId.values()].map((info) => {
      const fallback = missingWorktreeFallback(info.cwd);
      return fallback === null ? info : { ...info, cwd: fallback };
    });
    if (baseDir) {
      result = result.filter((info) => isInsideBase(info.cwd, baseDir));
    }

    return result.sort((lhs, rhs) => {
      const l = lhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      const r = rhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      if (l !== r) return r - l;
      return lhs.sessionId < rhs.sessionId ? -1 : lhs.sessionId > rhs.sessionId ? 1 : 0;
    });
  }

  /** 1 ファイル分の一覧行を、中身が前回と同じならメモから返す（呼び出し側が書き換えても良いよう複製）。 */
  private memoizedInfo(
    filePath: string,
    sessionId: string,
    slug: string,
    seenPaths: Set<string>,
  ): ClaudeSessionInfo {
    seenPaths.add(filePath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (this.infoMemo.delete(filePath)) this.memoDirty = true;
      return deriveInfo(filePath, sessionId, slug);
    }
    const hit = this.infoMemo.get(filePath);
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return { ...hit.info };
    const failuresBefore = readFailureCount();
    const { info, startedCwd } = deriveInfoAndStart(filePath, sessionId, slug);
    if (readFailureCount() !== failuresBefore) {
      // 読み取りに失敗した劣化結果は覚えない（直ったら次の一覧で読み直す）。
      if (this.infoMemo.delete(filePath)) this.memoDirty = true;
      return info;
    }
    this.infoMemo.set(filePath, {
      previewRevision: INFO_MEMO_PREVIEW_REVISION, mtimeMs: stat.mtimeMs, size: stat.size, info: { ...info },
      ...(startedCwd !== null ? { startedCwd } : {}),
    });
    this.memoDirty = true;
    return info;
  }

  /**
   * 会話を始めたフォルダのうち、今のフォルダと違うもの（`list()` で読んだ会話の分。session-workdir-change）。
   * ワークツリーの片付けが「まだ使う」と数える。`sessionId` を渡すとその会話の分だけ。
   */
  startedCwds(sessionId?: string): string[] {
    const out: string[] = [];
    for (const [filePath, entry] of this.infoMemo) {
      if (entry.startedCwd === undefined) continue;
      if (sessionId !== undefined && path.basename(filePath, ".jsonl") !== sessionId) continue;
      out.push(entry.startedCwd);
    }
    return out;
  }

  /** 最初の一覧の前に、前の engine が書き出したメモを読み戻す。 */
  private loadMemoFileOnce(): void {
    if (this.memoFile === null || this.memoFileLoaded) return;
    this.memoFileLoaded = true;
    for (const [filePath, entry] of this.memoFile.load(isInfoMemoEntry)) {
      if (!this.infoMemo.has(filePath)) this.infoMemo.set(filePath, entry);
    }
  }

  /** 変わったメモだけ書き出す（中身が同じ一覧のたびに書かない）。 */
  private flushMemoFile(): void {
    if (this.memoFile === null || !this.memoDirty) return;
    this.memoDirty = false;
    this.memoFile.save(this.infoMemo);
  }
}

/** `list()` の 1 ファイル分のメモ。 */
interface InfoMemoEntry {
  previewRevision: number;
  mtimeMs: number;
  size: number;
  info: ClaudeSessionInfo;
  /** 会話を始めたフォルダ（今のフォルダと違うときだけ, session-workdir-change）。 */
  startedCwd?: string;
}

/** 保存ファイルから読んだ値がメモとして使えるか（壊れた・古い形の値は読み直させる）。 */
function isInfoMemoEntry(value: unknown): value is InfoMemoEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (entry["previewRevision"] !== INFO_MEMO_PREVIEW_REVISION) return false;
  if (typeof entry["mtimeMs"] !== "number" || typeof entry["size"] !== "number") return false;
  const info = entry["info"];
  if (typeof info !== "object" || info === null) return false;
  const fields = info as Record<string, unknown>;
  const isOptional = (field: unknown, type: "number" | "string" | "boolean"): boolean =>
    field === undefined || typeof field === type;
  return typeof fields["sessionId"] === "string"
    && typeof fields["cwd"] === "string"
    && typeof fields["title"] === "string"
    && isOptional(fields["updatedAt"], "number")
    && isOptional(fields["lastMessage"], "string")
    && isOptional(fields["hasProviderTitle"], "boolean")
    && isOptional(entry["startedCwd"], "string");
}

/**
 * transcript の「最終会話時刻」（Unix 秒）を末尾から後方スキャンで解決する。
 * 権威は会話の行（user / assistant）自身の `timestamp` フィールド。
 * 会話以外の行の時刻は数えない: CLI は `queue-operation`（待ち行列の後始末）・`attachment`・
 * `api-request`・`frame-link` などにも時刻を付け、セッションの終了時にも書く（背景タスクを抱えた
 * セッションを終了すると `cost-state` の後ろに `queue-operation` が並ぶ）。これを数えると、
 * 終了しただけの会話が一覧の先頭へ上がり、未読にもなる（2026-11-12 ユーザー報告の根治）。
 * ファイル mtime は使わない: `claude --resume` は開くだけで `mode`/`last-prompt` 等の
 * タイムスタンプ無し状態行を追記して mtime を進めるため、mtime を順位に使うと
 * 「開いただけの会話」が実会話より上に浮く（2026-07-08 ユーザー報告の根治）。
 * - 全体を読み切って会話の行が無い = 状態行のみ（会話なし）→ null（最下位へ）
 * - 上限まで読んでも見つからない（会話の行の後ろに巨大な行が続く）→ mtime へ保守的にフォールバック
 */
export function lastConversationTimestamp(filePath: string): number | null {
  return scanTranscriptTail(filePath, true).updatedAt;
}

/**
 * transcript 内の明示タイトルエントリの観測結果。
 * `custom-title` は CLI の `/rename` / hook の sessionTitle 出力、`ai-title` は
 * CLI 内蔵の AI タイトル生成（公式アプリ/IDE 接続時に発火）が書く。
 * undefined = 未出現 / null = 解除（空文字エントリ）/ string = 設定値。
 */
export interface TranscriptTitleEntries {
  customTitle?: string | null;
  aiTitle?: string | null;
}

/** 末尾後方スキャンの結果（最終会話時刻 + 最終メッセージのスニペット + 明示タイトル）。 */
export interface TranscriptTailSummary extends TranscriptTitleEntries {
  updatedAt: number | null;
  lastMessage: string | null;
  /**
   * 読んだ範囲で最新の `relocated` 行の `relocatedCwd`（会話中の `/cd`・EnterWorktree / ExitWorktree で作業フォルダが
   * 移った先, session-workdir-change）。読んだ範囲に無ければ undefined。
   */
  relocatedCwd?: string;
}

/**
 * transcript 末尾の後方スキャンを 1 パスで行い、最終会話時刻と
 * 最終 user/assistant メッセージ本文（先頭 ~80 字, list-preview）をまとめて返す。
 * updatedAt の解決規則は `lastConversationTimestamp` の docstring の通り。
 * lastMessage はテキストを持つ最後の user/assistant 行から取る（tool_result/thinking
 * のみの行はテキスト抽出に失敗して自然に skip される）。見つからなければ null。
 * timestampOnly のときは時刻が確定した所で打ち切り、本文・タイトルは抽出しない。
 */
export function scanTranscriptTail(filePath: string, timestampOnly = false): TranscriptTailSummary {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (error) {
    noteReadFailure(error);
    return { updatedAt: null, lastMessage: null };
  }
  let updatedAt: number | null = null;
  let lastMessage: string | null = null;
  const titles: TranscriptTitleEntries = {};
  let relocatedCwd: string | undefined;
  const summary = (): TranscriptTailSummary => ({
    updatedAt, lastMessage, ...titles, ...(relocatedCwd !== undefined ? { relocatedCwd } : {}),
  });
  try {
    const size = fs.fstatSync(fd).size;
    const maxSpan = Math.min(size, TAIL_BYTES_CAP);
    let span = 0;
    let scannedAll = false;
    let done = false;
    while (!done && span < maxSpan) {
      span = Math.min(span + TAIL_CHUNK_BYTES, maxSpan);
      const buf = Buffer.alloc(span);
      const bytesRead = fs.readSync(fd, buf, 0, span, size - span);
      const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
      // 途中から読んだ場合、先頭要素は行の途中で切れている可能性があるため捨てる。
      const first = span < size ? 1 : 0;
      for (let i = lines.length - 1; i >= first; i--) {
        const rec = parseEntry(lines[i] ?? "");
        if (rec === null) continue;
        // 後方スキャンなので最初に出会ったタイトルエントリ = ファイル内で最新。
        if (!timestampOnly && titles.customTitle === undefined && rec["type"] === "custom-title") {
          titles.customTitle = normalizeExplicitTitle(rec["customTitle"]);
        }
        if (!timestampOnly && titles.aiTitle === undefined && rec["type"] === "ai-title") {
          titles.aiTitle = normalizeExplicitTitle(rec["aiTitle"]);
        }
        if (!timestampOnly && relocatedCwd === undefined && rec["type"] === "relocated" &&
          typeof rec["relocatedCwd"] === "string" && rec["relocatedCwd"].startsWith("/")) {
          relocatedCwd = rec["relocatedCwd"];
        }
        const isConversationEntry = rec["type"] === "user" || rec["type"] === "assistant";
        if (updatedAt === null && isConversationEntry) updatedAt = entryTimestamp(rec);
        if (!timestampOnly && lastMessage === null && isConversationEntry) {
          lastMessage = extractMessageText(rec, LAST_MESSAGE_MAX_LENGTH);
        }
        if (updatedAt !== null && (timestampOnly || lastMessage !== null)) {
          done = true;
          break;
        }
      }
      // 全読みして会話の行の timestamp 無し = 会話エントリなし（状態行のみ）。
      if (span >= size) {
        scannedAll = true;
        break;
      }
    }
    // 上限到達（未 done）: timestamp 不明だが中身はある。mtime で近似する。
    if (!done && !scannedAll && updatedAt === null) {
      updatedAt = Math.floor(fs.fstatSync(fd).mtimeMs / 1000);
    }
    // タイトル専用の深掘り: updatedAt/lastMessage は末尾数行で即確定して打ち切るため、
    // CLI が定期再フラッシュするタイトルエントリ（custom-title/ai-title）がその少し上に
    // あると取りこぼす。窓内（TAIL_BYTES_CAP）全体を substring 前置フィルタで走査して補完する。
    if (!timestampOnly && !scannedAll && (titles.customTitle === undefined || titles.aiTitle === undefined)) {
      scanTailTitleCheckpoints(fd, size, titles);
    }
    return summary();
  } catch (error) {
    noteReadFailure(error);
    return summary();
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 末尾窓（TAIL_BYTES_CAP）全体からタイトルエントリだけを後方走査で補完する。
 * JSON.parse は候補行（substring 一致）に限定し、走査コストを読み取り + split に抑える。
 * 既に確定している種別（undefined でない）は上書きしない = 最新優先を保つ。
 */
function scanTailTitleCheckpoints(fd: number, size: number, titles: TranscriptTitleEntries): void {
  const span = Math.min(size, TAIL_BYTES_CAP);
  if (span <= 0) return;
  let bytesRead: number;
  const buf = Buffer.alloc(span);
  try {
    bytesRead = fs.readSync(fd, buf, 0, span, size - span);
  } catch (error) {
    noteReadFailure(error);
    return;
  }
  const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
  const first = span < size ? 1 : 0;
  for (let i = lines.length - 1; i >= first; i--) {
    if (titles.customTitle !== undefined && titles.aiTitle !== undefined) return;
    const line = lines[i] ?? "";
    const wantsCustom = titles.customTitle === undefined && line.includes('"type":"custom-title"');
    const wantsAi = titles.aiTitle === undefined && line.includes('"type":"ai-title"');
    if (!wantsCustom && !wantsAi) continue;
    const rec = parseEntry(line);
    if (rec === null) continue;
    if (titles.customTitle === undefined && rec["type"] === "custom-title") {
      titles.customTitle = normalizeExplicitTitle(rec["customTitle"]);
    }
    if (titles.aiTitle === undefined && rec["type"] === "ai-title") {
      titles.aiTitle = normalizeExplicitTitle(rec["aiTitle"]);
    }
  }
}

/** jsonl 1 行をオブジェクトへパースする。空行/非 JSON/非オブジェクトは null。 */
function parseEntry(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  return obj as Record<string, unknown>;
}

/** エントリのトップレベル `timestamp`（ISO 文字列）を Unix 秒に読む。無ければ null。 */
function entryTimestamp(rec: Record<string, unknown>): number | null {
  const raw = rec["timestamp"];
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** 先頭チャンクスキャンの結果（cwd と会話タイトル + 明示タイトル）。 */
export interface TranscriptHeadSummary extends TranscriptTitleEntries {
  cwd: string | null;
  title: string | null;
}

/**
 * transcript 先頭チャンクから cwd と会話タイトル（最初のユーザー発話 先頭 ~60 字）を読む。
 * 一覧の title 導出と herdr タブ名の自動タイトル同期（session-title）が共用する。
 */
export function scanTranscriptHead(filePath: string): TranscriptHeadSummary {
  let cwd: string | null = null;
  let title: string | null = null;
  const titles: TranscriptTitleEntries = {};
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES_CAP);
      const bytesRead = fs.readSync(fd, buf, 0, HEAD_BYTES_CAP, 0);
      // 末尾は行の途中で切れ得るが、その行は JSON パースに失敗して skip されるだけで安全。
      const content = buf.subarray(0, bytesRead).toString("utf8");
      let scanned = 0;
      for (const line of content.split("\n")) {
        if (!line) continue;
        if (scanned >= SCAN_LINE_CAP) break;
        scanned += 1;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof obj !== "object" || obj === null) continue;
        const rec = obj as Record<string, unknown>;
        if (cwd === null && typeof rec["cwd"] === "string" && rec["cwd"].length > 0) {
          cwd = rec["cwd"];
        }
        // 前方スキャンなので後勝ち = チャンク内で最新のタイトルエントリを採る。
        // resume 時は CLI が復元メタデータとして新ファイル先頭へ書き直すためここで拾える。
        if (rec["type"] === "custom-title") {
          titles.customTitle = normalizeExplicitTitle(rec["customTitle"]);
        }
        if (rec["type"] === "ai-title") {
          titles.aiTitle = normalizeExplicitTitle(rec["aiTitle"]);
        }
        if (title === null && rec["type"] === "user") {
          const t = extractUserText(rec);
          if (t !== null) title = t;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    // 読めないファイルは null/null を返す（呼び出し側がフォールバック）。
    noteReadFailure(error);
  }
  return { cwd, title, ...titles };
}

/**
 * 同一 sessionId の 2 行から一覧に残す方を選ぶ（duplicate-transcript）。
 *
 * 会話本体（timestamp を持つ行）がある方が正。両方あれば新しい方、どちらも無ければ
 * 最終メッセージを持つ方 → 先に見つけた方（readdir 順で安定）。
 */
function richerInfo(lhs: ClaudeSessionInfo, rhs: ClaudeSessionInfo): ClaudeSessionInfo {
  const l = lhs.updatedAt;
  const r = rhs.updatedAt;
  if (l !== undefined && r !== undefined) return r > l ? rhs : lhs;
  if (l !== undefined || r !== undefined) return l !== undefined ? lhs : rhs;
  if ((lhs.lastMessage !== undefined) !== (rhs.lastMessage !== undefined)) {
    return lhs.lastMessage !== undefined ? lhs : rhs;
  }
  return lhs;
}

/** 1 つの jsonl から ClaudeSessionInfo を導出する（先頭 + 末尾チャンクのみ読む）。 */
function deriveInfo(filePath: string, sessionId: string, slug: string): ClaudeSessionInfo {
  return deriveInfoAndStart(filePath, sessionId, slug).info;
}

/**
 * 一覧の 1 行と、会話を始めたフォルダ（先頭の cwd。今のフォルダと違うときだけ, session-workdir-change）。始めたフォルダは
 * ワークツリーの片付けで「まだ使う」と数える（Tailii のワークツリーで始めて `/cd` で出た会話の元のワークツリーを消さない）。
 */
function deriveInfoAndStart(filePath: string, sessionId: string, slug: string): { info: ClaudeSessionInfo; startedCwd: string | null } {
  const tail = scanTranscriptTail(filePath);
  const updatedAt = tail.updatedAt ?? undefined;
  const head = scanTranscriptHead(filePath);

  // 明示タイトル（custom-title / ai-title）が既に書かれたかを iOS へ伝える（title-refresh）。
  // 新規会話の実体化直後は transcript がまだ無い / 最初のユーザー発話しか無いため、iOS は
  // このフラグが立つまでタイトルを取り直す（立たないまま打ち切ると発話そのままの仮タイトルで
  // 固定され、一覧へ戻って開き直すまで AI タイトルへ更新されない）。
  const explicitTitle = resolveExplicitTitle(head, tail);
  // 今の作業フォルダ（session-workdir-change）: Claude Code 本体と同じく最新の relocated 行 → 先頭の cwd。
  // 末尾の窓で relocated を見なかったのに先頭の cwd が置き場所（slug）と合わないときだけ、会話ログを読み直す
  // （移った会話の一覧行が古いフォルダを指すと、開き直しが古いフォルダで resume して会話を見失う）。
  let cwd = tail.relocatedCwd ?? head.cwd;
  if (tail.relocatedCwd === undefined && head.cwd !== null && claudeProjectSlug(head.cwd) !== slug) {
    cwd = claudeTranscriptCwd(filePath) ?? head.cwd;
  }
  const info: ClaudeSessionInfo = {
    sessionId,
    cwd: cwd ?? cwdFromSlug(slug),
    title: explicitTitle ?? head.title ?? sessionId.slice(0, 8),
    hasProviderTitle: explicitTitle !== null,
  };
  if (updatedAt !== undefined) info.updatedAt = updatedAt;
  if (tail.lastMessage !== null) info.lastMessage = tail.lastMessage;
  return { info, startedCwd: head.cwd !== null && head.cwd !== info.cwd ? head.cwd : null };
}

/**
 * 明示タイトル（custom-title / ai-title エントリ）を解決する。
 * 末尾チャンクの観測はファイル内でより新しいため先頭チャンクより優先し、
 * custom-title（/rename・hook 由来）を ai-title より優先する。
 * custom-title が解除（null）の場合は ai-title へフォールバックする。
 * どちらの窓にも無ければ null（呼び出し側が従来の導出へフォールバック）。
 */
export function resolveExplicitTitle(
  head: TranscriptTitleEntries,
  tail: TranscriptTitleEntries,
): string | null {
  const custom = tail.customTitle !== undefined ? tail.customTitle : head.customTitle;
  if (typeof custom === "string") return custom;
  const ai = tail.aiTitle !== undefined ? tail.aiTitle : head.aiTitle;
  return typeof ai === "string" ? ai : null;
}

/**
 * 会話タイトルを 1 発で解決する（明示タイトル優先 → 最初のユーザー発話 → null）。
 * herdr タブ名の自動タイトル同期など、一覧以外の呼び出し側が使う。
 */
export function transcriptTitle(filePath: string): string | null {
  const head = scanTranscriptHead(filePath);
  const tail = scanTranscriptTail(filePath);
  return resolveExplicitTitle(head, tail) ?? head.title;
}

/**
 * タイトルエントリの値を正規化する: 制御文字除去 + trim + 上限。
 * 空になったら null（= タイトル解除エントリ）。文字列以外も null。
 */
function normalizeExplicitTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!text) return null;
  return [...text].slice(0, EXPLICIT_TITLE_MAX_LENGTH).join("");
}

/** `type=="user"` 行のメッセージ本文を取り出し、先頭 ~60 字へ整形する（タイトル用）。 */
function extractUserText(obj: Record<string, unknown>): string | null {
  return extractMessageText(obj, TITLE_MAX_LENGTH);
}

/** user/assistant 行のメッセージ本文テキストを取り出し、先頭 maxLength 字へ整形する。 */
function extractMessageText(obj: Record<string, unknown>, maxLength: number): string | null {
  // 圧縮の要約（isCompactSummary の user 行）は発話ではないので提示しない（前の実発話へ遡る）。
  if (isCompactSummaryRecord(obj)) return null;
  // ローカルコマンド出力のモデル向けの写し（`/context` の Markdown 版）も同じく提示しない。
  if (isLocalCommandModelCopyRecord(obj)) return null;
  // 確認カードの念押しで Stop フックが止めた行（review-cards 15.3）も発話ではない。
  if (isStopHookFeedbackRecord(obj)) return null;
  const message = obj["message"];
  if (typeof message !== "object" || message === null) return null;
  const content = (message as Record<string, unknown>)["content"];
  let raw: string | null = null;
  if (typeof content === "string") {
    raw = content;
  } else if (Array.isArray(content)) {
    raw = firstText(content);
    // thinking ブロックとして記録された途中経過の発話（narration）も、会話画面に出る応答として扱う。
    if (raw === null && obj["type"] === "assistant") {
      for (const block of content) {
        raw = narrationText(block);
        if (raw !== null) break;
      }
    }
  }
  if (raw === null) return null;
  if (crossSessionDeliveryNoticeText(obj, raw) !== null) return null;
  // 会話へのアーティファクトの添付（artifact-attachment）は発話ではない（前の実発話へ遡る）。
  if (artifactAttachmentOf(obj, raw) !== null) return null;
  // 別セッションからのメッセージ封筒（<cross-session-message>）は、生 XML を出さず
  // 「⇄ 送信元名: 本文」へ転写する（タイトル/プレビュー共通。規則は shared/crossSession.ts）。
  // 委任したサブエージェントの完了報告（<agent-message> の hand-back）は「⇄ サブエージェントの報告:
  // レポート先頭」（hand-back 判定の権威は行の origin.handback、無ければ本文の形）。
  if (obj["type"] === "user") {
    const peer = presentCrossSessionMessage(raw, crossSessionOriginHint(obj));
    if (peer !== null) raw = crossSessionPreviewLine(peer);
  }
  // harness が user ロールへ注入する <system-reminder> ブロック（リマインダ・記憶リコール等）は
  // 本文から除去する。残りが空なら発話ではないので除外（前の実発話へ遡る）。
  if (obj["type"] === "user") raw = stripReminderTagBlocks(raw);
  // Claude Code 2.1.251 以降、ターン中に完了した背景タスクの通知（<task-notification> 全文）や
  // Monitor イベントは assistant text の末尾へ行頭形の <system-reminder> ブロックとして追記される
  // （停止境界の背景通知注入。user 行としては残らない）。プレビューへ生 XML を出さないよう除去し、
  // 残りが空なら前の実応答へ遡る（規則は shared/harnessReminder.ts）。
  if (obj["type"] === "assistant") {
    raw = stripInjectedReminderBlocks(raw);
    if (obj["isApiErrorMessage"] === true) {
      raw = claudeApiDenialTranscriptText(obj["error"], raw, obj["apiErrorStatus"]);
    }
  }
  let text = raw.replaceAll("\n", " ").replaceAll("\r", " ").trim();
  if (!text) return null;
  // slash コマンドのメタ包み（`<command-…>` で始まる）は提示に向かないので除外。
  if (text.startsWith("<command-") || text.startsWith("<local-command")) return null;
  // harness のバックグラウンドタスク通知（`<task-notification>…`、user ロールで記録される）や
  // 画像添付後の寸法ノート（`[Image: original …]` だけの行）は発話ではないので除外
  // （list-preview に生 XML が出ていた不具合の根治）。
  if (obj["type"] === "user") {
    if (text.includes("<task-notification>")) return null;
    if (text.startsWith("[Image") && text.endsWith("]")) return null;
    if (text.startsWith("Caveat: The messages below were generated")) return null;
  }
  // シェルモード（`!cmd`）の記録。実行行はタイトル/プレビューに使えるので `!cmd` へ
  // 戻し、出力側（stdout/stderr）は提示に向かないので除外する。
  if (text.startsWith("<bash-stdout>") || text.startsWith("<bash-stderr>")) return null;
  if (text.startsWith("<bash-input>")) {
    const command = text.slice("<bash-input>".length).replace(/<\/bash-input>[\s\S]*$/u, "").trim();
    if (!command) return null;
    text = `!${command}`;
  }
  // スキル実行時に注入される展開済み SKILL.md 本文も提示しない（前の実発話へ遡る）。
  if (isInjectedSkillContent(obj, raw)) return null;
  // ターンの同伴行（isMeta + turnCompanion: `/doctor` 等の展開済みプロンプト・継続の促し）も
  // 利用者の発話ではないので提示しない（command-expansion）。
  if (isTurnCompanionRecord(obj)) return null;
  if (text.length > maxLength) text = text.slice(0, maxLength);
  return text;
}

/** content 配列から最初のテキストを取り出す。 */
function firstText(arr: unknown[]): string | null {
  for (const element of arr) {
    if (typeof element === "string" && element.length > 0) return element;
    if (typeof element === "object" && element !== null) {
      const t = (element as Record<string, unknown>)["text"];
      if (typeof t === "string" && t.length > 0) return t;
    }
  }
  return null;
}
