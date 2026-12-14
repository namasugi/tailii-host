// codexSessionStore.ts
// tailii (TS host) — codex（OpenAI Codex CLI）のマシン内会話一覧の導出（agent-tag / codex-sessions）
//
// claude の ClaudeSessionStore に対応する codex 版。`ClaudeSessionStore` が
// `~/.claude/projects/**.jsonl` を列挙するのに対し、codex は 2 ソースを突合する:
//   1. `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`（古い会話は Codex が圧縮した `rollout-*.jsonl.zst`）の
//      先頭 `session_meta` 行 → { id, cwd, timestamp, source }
//   2. `~/.codex/session_index.jsonl` の各行 → { id, thread_name(=タイトル), updated_at }
// session UUID(id) をキーに結合し、`ClaudeSessionInfo`（agent:"codex"）へ落として updatedAt 降順で返す。
//
// タイトルは session_index の thread_name を優先。無ければ rollout 先頭付近の最初の実ユーザー
// メッセージ（event_msg/user_message の message）から導出する（codex アプリのスレッドタイトルと
// 同じ源。session_index は生成が遅延/欠落することがあり、id 先頭 8 字だとアプリと食い違うため）。
// どちらも取れなければ id 先頭 8 字へフォールバックする。cwd は rollout 側にのみ在る。
// 作業フォルダは今の値（session-workdir-change）: 先頭の session_meta.cwd は会話を始めたフォルダのまま変わらないので、
// 末尾側の `thread_settings_applied` / `turn_context` から読む（rolloutCwd.ts）。先頭行のメモとは別に、ファイルの
// 大きさと更新時刻で覚え、伸びた会話は追記された分だけ遡る。圧縮ファイルは最終メッセージと同じ解凍で 1 回だけ読む。
// 更新時刻は rollout ファイルの mtime（Codex App Server の updatedAt と同じ値。取れなければ session_index の
// updated_at）を Unix 秒で用いる。

import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { ClaudeSessionInfo, CodexContentCheckpoint } from "../protocol.js";
import { isInsideBase, missingWorktreeFallback, standardize } from "../shared/paths.js";
import { mapConcurrent } from "../sessions/mapConcurrent.js";
import { NdjsonLineSplitter, readLfLines } from "../shared/lineSplitter.js";
import { noteReadFailure, readFailureCount } from "../shared/readFailures.js";
import { defaultListMemoDir, ListMemoFile } from "../sessions/listMemoFile.js";
import { isVisibleCodexMessagePhase } from "./codexMessagePhase.js";
import { archiveInventory, type CodexArchiveFile, type CodexArchivePresence } from "./codexArchiveFiles.js";
import { createCompressedRolloutReadStream, isCompressedRollout, isRolloutFileName, readCompressedRollout, readRolloutHead } from "./rolloutFile.js";
import { lastLineBoundary, rolloutCwdRecord, scanRolloutCwdBackward, scanRolloutCwdInBuffer } from "./rolloutCwd.js";

/** session_meta 先頭行を読む最大バイト数（先頭 1 行のみ使用。base_instructions を含み得るため広め）。 */
const META_READ_LIMIT_BYTES = 512 * 1024;
/** タイトルの最大長（claude と揃える）。 */
const TITLE_MAX_LENGTH = 60;
/** 最終メッセージプレビューの最大長（一覧行の 1 行スニペット。claude の list-preview と揃える）。 */
const LAST_MESSAGE_MAX_LENGTH = 80;
/** 最終メッセージの後方スキャンの 1 回分の読み幅。 */
const TAIL_CHUNK_BYTES = 16 * 1024;
/** 最終メッセージの後方スキャンの上限バイト数（token_count 等が延々続くファイルへの保険）。 */
const TAIL_BYTES_CAP = 256 * 1024;
/**
 * 返す対話セッションの上限（mtime 新しい順）。既定は上限なし（Claude の会話一覧と同じ）。
 * 以前は 200 件で切っていたため、取得元を Codex に絞ると古い会話が出なかった。
 */
const DEFAULT_MAX_SESSIONS = Number.POSITIVE_INFINITY;
/**
 * 圧縮 rollout の末尾を読むために解凍する上限（解凍後のバイト数）。超える巨大な会話は
 * 最終メッセージのプレビューを出さない（題名・更新時刻は先頭とファイル情報から出る）。
 */
const COMPRESSED_TAIL_DECOMPRESS_LIMIT_BYTES = 32 * 1024 * 1024;

/** 既定の codex ホーム（`~/.codex`）。 */
export function defaultCodexHome(): string {
  return process.env["TAILII_CODEX_APP_SERVER_HOME"] || process.env["CODEX_HOME"] || path.join(os.homedir(), ".codex");
}

interface IndexEntry {
  /** 索引の正式名（一覧表示用の短縮は読み出し側で行う）。 */
  title: string | null;
  updatedAt: number | null;
}

/** 列挙した rollout 1 本（size は stat 失敗で -1）。 */
interface RolloutFile {
  path: string;
  mtimeMs: number;
  size: number;
  ino?: number;
  ctimeMs?: number;
}

interface RolloutDirectory {
  mtimeMs: number;
  ctimeMs: number;
  entries: fs.Dirent[];
}

interface ActivityRow {
  cwd: string;
  updatedAt: number | undefined;
}

/** rollout 1 本分の読み取り結果のメモ（undefined = まだ読んでいない, session-list-memo）。 */
interface RolloutMemo {
  mtimeMs: number;
  size: number;
  ino?: number;
  ctimeMs?: number;
  meta?: ReturnType<typeof readSessionMeta>;
  firstUserMessage?: string | null;
  lastMessage?: string | null;
  contentCheckpoint?: CodexContentCheckpoint | null;
  /** ユーザーの発話行が 1 行でもあるか（無い会話は App Server の一覧にも出ない）。 */
  hasUserTurn?: boolean;
  archiveHasUserTurn?: boolean;
  /**
   * 途中で変えた今の作業フォルダ（session-workdir-change）。null は変更・ターンの記録が無い（session_meta.cwd のまま）。
   * undefined はまだ読んでいない。
   */
  currentCwd?: string | null;
  /** 平文の `currentCwd` を読み終えた位置（行の先頭）。伸びた会話はここから先だけ遡る。 */
  cwdOffset?: number;
}

/**
 * 履歴 1 本から確かめた、始めたときの作業フォルダ（先頭の session_meta。ID がファイル名と合うことも確認済み）と、
 * 最後まで読んで確定した今の作業フォルダ（ワークツリーの参照の確認用）。
 * 照合は `RolloutMemo` と同じくファイルの大きさ・更新時刻・inode・ctime。
 */
interface WorktreeCwdMemo {
  mtimeMs: number;
  size: number;
  ino: number;
  ctimeMs: number;
  startedCwd: string;
  cwd: string;
}

function isWorktreeCwdMemo(value: unknown): value is WorktreeCwdMemo {
  const memo = asRecord(value);
  return memo !== null && typeof memo["startedCwd"] === "string" && typeof memo["cwd"] === "string" &&
    (["mtimeMs", "size", "ino", "ctimeMs"] as const).every((key) => typeof memo[key] === "number");
}

/** 長い走査の途中でも、ここまでの結果をこの間隔で書き出す。 */
const WORKTREE_CWD_MEMO_FLUSH_MS = 5_000;

/** メモの値を決める関数とクラス。どれかの中身が変わると、保存済みのメモは使わない。 */
export function worktreeCwdMemoReaders(): readonly unknown[] {
  return [strictRolloutCwds, scanStrictRollout, rolloutCwdRecord, readLfLines, NdjsonLineSplitter];
}

/**
 * 保存したメモを使ってよい読み方の指紋。メモの値を決める関数の中身（ビルド後のソース）から作る。
 * 読み方を変えたビルドでは保存済みのメモを使わず、関係のないビルドでは使い続ける（tsc の出力は
 * 同じソースなら同じ）。手で上げる番号だけにすると、一覧と共用の `rolloutCwdRecord` を直したときに
 * 上げ忘れ、もう伸びない履歴が古い作業フォルダを返し続ける。先頭の番号は、ここに挙げていない所で
 * 値の決め方を変えたときに上げる。
 */
export function worktreeCwdMemoFingerprint(readers: readonly unknown[] = worktreeCwdMemoReaders()): string {
  return createHash("sha256").update(["worktree-cwd-1", ...readers.map(String)].join("\n")).digest("hex");
}

const WORKTREE_CWD_MEMO_FILE = /^codex-worktree-cwd-[0-9a-f]{12}\.json$/;
/** 別の読み方（別の版の host）のメモを、最後に書かれてからここまで置いておく。 */
const WORKTREE_CWD_MEMO_STALE_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * ワークツリーの参照の確認に使う、履歴ごとの作業フォルダの保存先。
 *
 * 一覧のメモ（`ListMemoFile` の既定の指紋）は host をビルドし直すたびに捨てられる。こちらは全履歴を
 * 最後まで読む（実測: 5,382 本・展開後 54.6GB で約 135 秒）ので、同じ扱いにすると host を更新するたびに
 * ワークツリーの一覧と削除がアプリの待ち時間を超える。読み方が変わったときだけ読み直す
 * （`worktreeCwdMemoFingerprint`）。
 *
 * ファイルは指紋ごとに分ける。engine だけを入れ替えた間は hub が前の読み方のまま動くので、1 つの
 * ファイルを使うと互いのメモを丸ごと上書きし合い、全履歴の走査が繰り返される。同じ読み方の engine と
 * hub は同じファイルを使う。前の読み方のファイルは、書かれなくなって 7 日たった後、ここが次に呼ばれたとき
 * （engine・hub の起動時）に消す。
 */
export function codexWorktreeCwdMemoFile(codexHome: string, directory: string = defaultListMemoDir()): ListMemoFile {
  const fingerprint = worktreeCwdMemoFingerprint();
  const name = `codex-worktree-cwd-${fingerprint.slice(0, 12)}.json`;
  let names: string[] = [];
  try {
    names = fs.readdirSync(directory);
  } catch {
    // まだ無ければ消すものも無い。
  }
  for (const other of names) {
    if (other === name || !WORKTREE_CWD_MEMO_FILE.test(other)) continue;
    try {
      const file = path.join(directory, other);
      if (Date.now() - fs.statSync(file).mtimeMs >= WORKTREE_CWD_MEMO_STALE_MS) fs.rmSync(file, { force: true });
    } catch {
      // 消せなくても確認には影響しない。
    }
  }
  return new ListMemoFile(path.join(directory, name), path.resolve(codexHome), fingerprint);
}

/** 保存ファイルから読んだ値がメモとして使えるか（壊れた・古い形の値は読み直させる）。 */
function isRolloutMemo(value: unknown): value is RolloutMemo {
  if (typeof value !== "object" || value === null) return false;
  const memo = value as Record<string, unknown>;
  if (typeof memo["mtimeMs"] !== "number" || typeof memo["size"] !== "number") return false;
  const isOptionalText = (field: unknown): boolean =>
    field === undefined || field === null || typeof field === "string";
  if (!isOptionalText(memo["firstUserMessage"]) || !isOptionalText(memo["lastMessage"])) return false;
  if (memo["archiveHasUserTurn"] !== undefined && typeof memo["archiveHasUserTurn"] !== "boolean") return false;
  const checkpoint = asRecord(memo["contentCheckpoint"]);
  if (memo["contentCheckpoint"] != null &&
    (typeof checkpoint?.["id"] !== "string" || typeof checkpoint["timestamp"] !== "number"
      || !Number.isFinite(checkpoint["timestamp"]))) return false;
  if (memo["hasUserTurn"] !== undefined && typeof memo["hasUserTurn"] !== "boolean") return false;
  if (!isOptionalText(memo["currentCwd"])) return false;
  if (memo["cwdOffset"] !== undefined && typeof memo["cwdOffset"] !== "number") return false;
  const meta = memo["meta"];
  if (meta === undefined || meta === null) return true;
  if (typeof meta !== "object") return false;
  const fields = meta as Record<string, unknown>;
  return (fields["id"] === null || typeof fields["id"] === "string")
    && (fields["cwd"] === null || typeof fields["cwd"] === "string")
    && (fields["timestamp"] === null || typeof fields["timestamp"] === "string")
    && typeof fields["isBackgroundSession"] === "boolean";
}

/** codex のマシン内会話一覧を導出する値型サービス（agent-tag）。 */
export class CodexSessionStore {
  readonly codexHome: string;
  private readonly sessionsRoot: string;
  private readonly indexPath: string;
  private readonly maxSessions: number;
  private readonly transcriptPaths = new Map<string, string>();
  /**
   * rollout 1 本分の読み取り結果（key = パス, 照合 = mtimeMs + size, session-list-memo）。
   * 一覧のたびに数百本の先頭・最初の発話・末尾を同期で読み直すと engine のイベントループを
   * 数秒止めていた。中身が変わらないファイルは前回の結果を使う。列挙に無かったパスは捨てる。
   */
  private readonly rolloutMemo = new Map<string, RolloutMemo>();
  /** `rolloutMemo` の保存先（engine だけが渡す。次の engine の最初の一覧へ引き継ぐ, session-list-memo-persist）。 */
  private readonly memoFile: ListMemoFile | null;
  private memoFileLoaded = false;
  /** 前回の書き出しから `rolloutMemo` が変わったか。 */
  private memoDirty = false;
  /** ディレクトリの内容だけ再利用する。対象ファイルの mtime は要求ごとに必ず読み直す。 */
  private readonly rolloutDirectories = new Map<string, RolloutDirectory>();
  private readingActivity: { cwds: Set<string>; started: boolean; promise: Promise<ActivityRow[]> } | null = null;
  /** 伸びる前のメモの今の作業フォルダ（key = パス）。伸びた分だけ遡るときの起点。 */
  private readonly cwdCarry = new Map<string, { cwd: string | null; offset: number }>();
  /** 直前の列挙で、今の作業フォルダが始めたときと違う会話の始めたときのフォルダ（id → session_meta.cwd）。 */
  private readonly startedCwds = new Map<string, string>();
  /** 履歴ごとの、最後まで読んで確定した今の作業フォルダ（key = パス）。 */
  private readonly worktreeCwdMemo = new Map<string, WorktreeCwdMemo>();
  private readonly worktreeCwdMemoFile: ListMemoFile | null;
  private worktreeCwdMemoLoaded = false;
  private worktreeCwdMemoDirty = false;
  /** 進行中のワークツリー参照の読み取り。同じプロセスで重ねて頼まれても、全履歴の走査を並べて走らせない。 */
  private worktreeScan: Promise<void> = Promise.resolve();

  /**
   * @param home codex ホーム（既定 `~/.codex`）。テストは一時 dir を注入する。
   * @param maxSessions 返却上限（既定は上限なし、mtime 新しい順）。
   * @param options.memoFile 読み取りメモの保存先（engine だけが渡す）。
   * @param options.worktreeCwdMemoFile ワークツリー参照の確認結果の保存先（`codexWorktreeCwdMemoFile`）。
   */
  constructor(
    home?: string,
    maxSessions: number = DEFAULT_MAX_SESSIONS,
    options: { memoFile?: ListMemoFile; worktreeCwdMemoFile?: ListMemoFile } = {},
  ) {
    const base = home ?? defaultCodexHome();
    this.codexHome = path.resolve(base);
    this.sessionsRoot = path.join(base, "sessions");
    this.indexPath = path.join(base, "session_index.jsonl");
    this.maxSessions = maxSessions;
    this.memoFile = options.memoFile ?? null;
    this.worktreeCwdMemoFile = options.worktreeCwdMemoFile ?? null;
  }

  archiveInventory(id?: string) {
    return archiveInventory(this.codexHome, id);
  }

  /** ファイル名に加えて先頭の ID を照合する。どちらかの走査が失敗したときは所属を決めない。 */
  archivePresence(id: string): CodexArchivePresence {
    try {
      const inventory = this.archiveInventory(id);
      if (inventory.files.length > 1) return "unknown";
      const file = inventory.files[0];
      if (file !== undefined && readSessionMeta(file.path)?.id !== id) return "unknown";
      if (this.archiveInventory(id).generation !== inventory.generation) return "unknown";
      return file?.side ?? "missing";
    } catch {
      return "unknown";
    }
  }

  /** ロード中の子孫の親が未ロードなら、履歴の spawn 元も確かめる。 */
  storedSpawnOrigin(id: string): { parent: string | null } | null {
    try {
      const inventory = this.archiveInventory(id);
      const file = inventory.files[0];
      if (inventory.files.length !== 1 || file === undefined) return null;
      const meta = readSessionMeta(file.path);
      if (meta?.id !== id || !meta.sourceKnown || this.archiveInventory(id).generation !== inventory.generation) return null;
      return meta.spawnParent === undefined ? null : { parent: meta.spawnParent };
    } catch {
      return null;
    }
  }

  archivedRow(id: string): ClaudeSessionInfo | null {
    try {
      const inventory = this.archiveInventory(id);
      const file = inventory.files[0];
      if (inventory.files.length !== 1 || file?.side !== "archived") return null;
      const row = this.archiveRow(file);
      return inventory.generation === this.archiveInventory(id).generation ? row : null;
    } catch {
      return null;
    }
  }

  /** null は一覧対象外。判定できないファイルを空の結果へ落とさない。 */
  archiveRow(file: CodexArchiveFile, wire?: { title?: string; preview?: string }, titles?: ReadonlyMap<string, string>): ClaudeSessionInfo | null {
    const meta = this.sessionMeta(file);
    if (meta === null || meta.id !== file.id) throw new Error("Codex rollout ID could not be verified");
    if (meta.isBackgroundSession) return null;
    if (meta.cwd === null || !path.isAbsolute(meta.cwd) || meta.sourceKnown !== true) {
      throw new Error("Codex rollout classification is incomplete");
    }
    const hasUserTurn = this.archiveHasUserTurn(file);
    if (hasUserTurn === null) throw new Error("Codex rollout user turns could not be classified");
    if (!hasUserTurn) return null;
    const providerTitle = wire?.title ?? (titles === undefined ? this.readIndex().get(file.id)?.title : titles.get(file.id));
    const lastMessage = this.lastMessage(file) ?? wire?.preview;
    const checkpoint = this.checkpoint(file);
    const cwd = this.currentCwd(file) ?? meta.cwd;
    return {
      sessionId: file.id,
      title: providerTitle ? normalizeTitle(providerTitle) : this.firstUserMessage(file) ?? file.id.slice(0, 8),
      agent: "codex",
      cwd: missingWorktreeFallback(cwd) ?? cwd,
      updatedAt: Math.floor(file.mtimeMs / 1_000),
      hasProviderTitle: Boolean(providerTitle),
      archiveEligible: true,
      ...(lastMessage ? { lastMessage } : {}),
      ...(checkpoint !== null ? { contentCheckpoint: checkpoint } : {}),
    };
  }

  async archiveRowAfterFullScan(
    file: CodexArchiveFile, wire?: { title?: string; preview?: string }, titles?: ReadonlyMap<string, string>,
  ): Promise<ClaudeSessionInfo | null> {
    const meta = this.sessionMeta(file);
    if (meta?.id === file.id && meta.sourceKnown && !meta.isBackgroundSession && this.archiveHasUserTurn(file) === null) {
      const memo = this.memoFor(file);
      memo.archiveHasUserTurn = await scanStrictRollout(file.path, (line) => strictUserTurn(JSON.parse(line)));
    }
    return this.archiveRow(file, wire, titles);
  }

  /** ワークツリー保護には非対話ログ・開始時点のパスも含める。 */
  async readWorktreeReferences(): Promise<{ id: string; startedCwd: string; cwd: string; archived: boolean }[]> {
    const previous = this.worktreeScan;
    let finished!: () => void;
    this.worktreeScan = new Promise<void>((resolve) => { finished = resolve; });
    await previous;
    try {
      return await this.scanWorktreeReferences();
    } finally {
      finished();
    }
  }

  private async scanWorktreeReferences(): Promise<{ id: string; startedCwd: string; cwd: string; archived: boolean }[]> {
    const inventory = this.archiveInventory();
    this.loadWorktreeCwdMemoOnce();
    const references: { id: string; startedCwd: string; cwd: string; archived: boolean }[] = [];
    let flushedAt = Date.now();
    try {
      for (const file of inventory.files) {
        let memo = this.worktreeCwdMemo.get(file.path);
        if (memo === undefined || memo.mtimeMs !== file.mtimeMs || memo.size !== file.size
          || memo.ino !== file.ino || memo.ctimeMs !== file.ctimeMs) {
          // 変わっていない履歴は開かない（先頭の同期読みもしない。立ったばかりのプロセスが全履歴の先頭を
          // 読み直すと、イベントループが数秒止まる。hub では全会話の中継が止まる）。
          try {
            memo = {
              mtimeMs: file.mtimeMs, size: file.size, ino: file.ino, ctimeMs: file.ctimeMs,
              ...await strictRolloutCwds(file.path, file.id),
            };
          } catch (error) {
            // 1 本でも読めないと全ワークツリーの確認が保留になる。どの会話の履歴で止まったかを残す。
            throw new Error(
              `Codex rollout ${file.id} could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
          this.worktreeCwdMemo.set(file.path, memo);
          this.worktreeCwdMemoDirty = true;
          // 最初の走査は数分かかり得る。頼んだ接続が待ちきれずに切れても、次の走査が続きから始められるようにする。
          if (Date.now() - flushedAt >= WORKTREE_CWD_MEMO_FLUSH_MS) {
            this.flushWorktreeCwdMemo();
            flushedAt = Date.now();
          }
        }
        references.push({ id: file.id, startedCwd: memo.startedCwd, cwd: memo.cwd, archived: file.side === "archived" });
      }
      const present = new Set(inventory.files.map((file) => file.path));
      for (const memoPath of this.worktreeCwdMemo.keys()) {
        if (present.has(memoPath)) continue;
        this.worktreeCwdMemo.delete(memoPath);
        this.worktreeCwdMemoDirty = true;
      }
    } finally {
      this.flushWorktreeCwdMemo();
    }
    // 履歴の増減・移動だけを見る（`CodexArchiveInventory.locations`）。追記で伸びた履歴は、次の確認で読み直す。
    if (inventory.locations !== this.archiveInventory().locations) {
      throw new Error("Codex rollout locations changed during worktree inspection");
    }
    return references;
  }

  private loadWorktreeCwdMemoOnce(): void {
    if (this.worktreeCwdMemoFile === null || this.worktreeCwdMemoLoaded) return;
    this.worktreeCwdMemoLoaded = true;
    for (const [filePath, memo] of this.worktreeCwdMemoFile.load(isWorktreeCwdMemo)) {
      if (!this.worktreeCwdMemo.has(filePath)) this.worktreeCwdMemo.set(filePath, memo);
    }
  }

  private flushWorktreeCwdMemo(): void {
    if (this.worktreeCwdMemoFile === null || !this.worktreeCwdMemoDirty) return;
    this.worktreeCwdMemoDirty = false;
    this.worktreeCwdMemoFile.save(this.worktreeCwdMemo);
  }

  private archiveHasUserTurn(file: RolloutFile): boolean | null {
    const memo = this.memoFor(file);
    if (memo.archiveHasUserTurn !== undefined) return memo.archiveHasUserTurn;
    const facts = readArchiveUserTurn(file.path, file.size);
    if (facts !== null) memo.archiveHasUserTurn = facts;
    return facts;
  }

  private checkpoint(file: RolloutFile): CodexContentCheckpoint | null {
    const memo = this.memoFor(file);
    if (memo.contentCheckpoint !== undefined) return memo.contentCheckpoint;
    if (isCompressedRollout(file.path)) {
      this.readCompressedTail(file.path, memo);
      return memo.contentCheckpoint ?? null;
    }
    try {
      const value = readContentCheckpoint(file.path);
      if (value !== null) {
        memo.contentCheckpoint = value;
        this.memoDirty = true;
      }
      return value;
    } catch (error) {
      noteReadFailure(error);
      return null;
    }
  }

  /** 本文検索では一覧の上限（テストで指定したとき）より古い対話も列挙する。 */
  listForSearch(): ClaudeSessionInfo[] {
    return this.list(undefined, Number.POSITIVE_INFINITY);
  }

  /** 直前の列挙で解決したパス（検索側は非同期読取の前にパスを取得する）。 */
  transcriptPath(sessionId: string): string | null {
    return this.transcriptPaths.get(sessionId) ?? null;
  }

  /**
   * 直前の列挙で、作業フォルダを途中で変えた会話の始めたときのフォルダ（変えていなければ null）。一覧の `cwd` は今の値。
   * worktree の片付けは、始めたフォルダもまだ会話が使うものとして数える（session-workdir-change）。
   */
  startedCwd(sessionId: string): string | null {
    return this.startedCwds.get(sessionId) ?? null;
  }

  /**
   * 稼働一覧用の cwd 近似。並行した cwd の問い合わせを 1 回の列挙へまとめ、タイトル・
   * プレビューを作らない。列挙内容は list() と共有するが、stat の結果を次の要求へ持ち越さない。
   */
  async latestActivity(cwd: string): Promise<number | null> {
    const normalized = standardize(cwd);
    if (this.readingActivity?.started && !this.readingActivity.cwds.has(normalized)) {
      await this.readingActivity.promise;
      return this.latestActivity(cwd);
    }
    if (this.readingActivity === null) {
      const cwds = new Set<string>();
      const pending = { cwds, started: false, promise: Promise.resolve([] as ActivityRow[]) };
      pending.promise = Promise.resolve().then(() => {
        pending.started = true;
        return this.readActivityRows(cwds);
      });
      this.readingActivity = pending;
    }
    const pending = this.readingActivity;
    pending.cwds.add(normalized);
    let rows: ActivityRow[];
    try {
      rows = await pending.promise;
    } finally {
      if (this.readingActivity === pending) this.readingActivity = null;
    }
    let count = 0;
    let latest: number | null = null;
    for (const row of rows) {
      // list(cwd) の上限は配下の cwd も含めて数える（テスト用 maxSessions も同じ意味）。
      if (count >= this.maxSessions) break;
      if (!isInsideBase(row.cwd, normalized)) continue;
      count++;
      if (standardize(row.cwd) === normalized && row.updatedAt !== undefined
        && (latest === null || row.updatedAt > latest)) latest = row.updatedAt;
    }
    return latest;
  }

  private async readActivityRows(cwds: ReadonlySet<string>): Promise<ActivityRow[]> {
    this.loadMemoFileOnce();
    // session_meta は rollout の不変な先頭行。既知の別 cwd の本文の追記はこの一覧に影響しない。
    // 未知のファイルは必ず読み、同じ id のコピーは cwd をまたいで mtime の新しい方を選ぶ。
    const relevantIds = new Set<string>();
    const pathsById = new Map<string, string[]>();
    for (const [file, memo] of this.rolloutMemo) {
      const meta = memo.meta;
      if (meta?.isBackgroundSession) continue;
      if (meta?.id != null) {
        const paths = pathsById.get(meta.id) ?? [];
        paths.push(file);
        pathsById.set(meta.id, paths);
        const effective = memo.currentCwd ?? meta.cwd;
        if (effective !== null && [...cwds].some((cwd) => isInsideBase(effective, cwd))) relevantIds.add(meta.id);
      }
    }
    const selected = (file: string): boolean => {
      const memo = this.rolloutMemo.get(file);
      const meta = memo?.meta;
      if (meta?.isBackgroundSession) return false;
      // 今の作業フォルダ（途中で変えた会話は移った先）で絞る。メモが古くても、伸びたファイルは下で読み直す。
      const effective = memo?.currentCwd ?? meta?.cwd ?? null;
      return meta == null || effective === null
        || (meta.id !== null && relevantIds.has(meta.id))
        || [...cwds].some((cwd) => isInsideBase(effective, cwd));
    };
    const { files, paths } = await this.listRolloutsAsync(selected);
    const order = new Map(paths.map((file, index) => [file, index]));
    // 新しい（メモの無い）コピーの id が既知の別 cwd と重なる場合も、両方を比較する。
    const included = new Set(files.map((file) => file.path));
    for (let i = 0; i < files.length; i++) {
      if (i > 0 && i % 32 === 0) await setImmediate();
      const meta = this.sessionMeta(files[i]!);
      if (meta?.id == null) continue;
      for (const sibling of pathsById.get(meta.id) ?? []) {
        if (included.has(sibling) || !this.rolloutMemo.has(sibling)) continue;
        included.add(sibling);
        files.push(await this.statRollout(sibling));
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || order.get(a.path)! - order.get(b.path)!);
    const rows: ActivityRow[] = [];
    const seen = new Set<string>();
    let index: Map<string, IndexEntry> | undefined;
    for (let i = 0; i < files.length; i++) {
      // メモが無い engine でも全 rollout の同期読取で read loop を占有し続けない。
      if (i > 0 && i % 32 === 0) await setImmediate();
      const file = files[i]!;
      const meta = this.sessionMeta(file);
      if (meta === null || meta.cwd === null || meta.isBackgroundSession || !this.hasUserTurn(file)) continue;
      const id = meta.id ?? path.basename(file.path);
      if (seen.has(id)) continue;
      seen.add(id);
      if (file.mtimeMs <= 0) index ??= this.readIndex();
      const cwd = this.currentCwd(file) ?? meta.cwd;
      rows.push({
        cwd: missingWorktreeFallback(cwd) ?? cwd,
        updatedAt: file.mtimeMs > 0 ? Math.floor(file.mtimeMs / 1000) : index?.get(id)?.updatedAt ?? undefined,
      });
    }
    // 保存用メモの書出しは会話一覧 list() に任せる（稼働一覧で巨大 JSON を同期保存しない）。
    return rows;
  }

  /**
   * codex 会話一覧を updatedAt 降順で返す（同値は sessionId 昇順で安定化）。
   * `baseDir` 指定時は cwd が baseDir 自身/配下の会話のみに絞る（engine は無指定で呼ぶ）。
   */
  list(baseDir?: string, limit: number = this.maxSessions): ClaudeSessionInfo[] {
    this.transcriptPaths.clear();
    this.startedCwds.clear();
    const index = this.readIndex();
    const files = this.listRollouts().sort((a, b) => b.mtimeMs - a.mtimeMs);

    let result: ClaudeSessionInfo[] = [];
    const seen = new Set<string>();
    for (const file of files) {
      if (result.length >= limit) break;
      const meta = this.sessionMeta(file);
      if (meta === null || meta.cwd === null || meta.isBackgroundSession) continue;
      // ユーザーの発話が 1 つも無い会話（開いてすぐ閉じた・起動に失敗した等）は出さない。App Server の
      // thread/list もこれらを返さない（2026-10-23 実測: 337 件すべてでこの判定と一致）。
      if (!this.hasUserTurn(file)) continue;
      const sessionId = meta.id ?? path.basename(file.path);
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      this.transcriptPaths.set(sessionId, file.path);

      const idx = meta.id !== null ? index.get(meta.id) : undefined;
      // thread_name が無ければ最初の実ユーザー発話からタイトルを作る（codex アプリ準拠）。
      // それも取れなければ id 先頭 8 字。index にある会話は毎回のファイル走査を避けて thread_name を使う。
      const indexedTitle = idx?.title;
      const title = indexedTitle !== undefined && indexedTitle !== null
        ? normalizeTitle(indexedTitle)
        : this.firstUserMessage(file) ?? sessionId.slice(0, 8);
      // 更新時刻は rollout の mtime（Codex App Server の thread/list が返す updatedAt と同じ値。
      // 2026-10-23 実測で上位 200 件すべて一致）。session_index の updated_at は名前を付けた時点の
      // 値で古く、App Server 経由の一覧と並びが食い違っていた（取得のたびに入れ替わって見えた）。
      const updatedAt =
        file.mtimeMs > 0 ? Math.floor(file.mtimeMs / 1000) : idx?.updatedAt ?? undefined;

      // 作業フォルダは今の値（途中で変えた会話は移った先, session-workdir-change）。圧縮ファイルの今の値は最終メッセージと
      // 同じ解凍でだけ読む（currentCwd は圧縮ファイルを解凍しない）。範囲内の会話は最終メッセージを読んだ後に読み直す。
      let cwd = this.currentCwd(file) ?? meta.cwd;
      cwd = missingWorktreeFallback(cwd) ?? cwd;
      if (baseDir && !isInsideBase(cwd, baseDir)) continue;
      const lastMessage = this.lastMessage(file);
      cwd = this.currentCwd(file) ?? meta.cwd;
      cwd = missingWorktreeFallback(cwd) ?? cwd;
      if (baseDir && !isInsideBase(cwd, baseDir)) continue;
      if (cwd !== meta.cwd) this.startedCwds.set(sessionId, meta.cwd);
      const info: ClaudeSessionInfo = {
        sessionId,
        cwd,
        title,
        agent: "codex",
        hasProviderTitle: idx?.title !== null && idx?.title !== undefined,
      };
      if (updatedAt !== undefined) info.updatedAt = updatedAt;
      if (lastMessage !== null) info.lastMessage = lastMessage;
      if (meta.sourceKnown === true && meta.id !== null && rolloutIdMatches(file.path, meta.id)) {
        info.archiveEligible = this.archiveHasUserTurn(file) === true;
      }
      const checkpoint = this.checkpoint(file);
      if (checkpoint !== null) info.contentCheckpoint = checkpoint;
      result.push(info);
    }
    this.flushMemoFile();

    return result.sort((lhs, rhs) => {
      const l = lhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      const r = rhs.updatedAt ?? Number.MIN_SAFE_INTEGER;
      if (l !== r) return r - l;
      return lhs.sessionId < rhs.sessionId ? -1 : lhs.sessionId > rhs.sessionId ? 1 : 0;
    });
  }

  /**
   * 保存済みの正式タイトルだけを返す（herdr タブ名同期用）。rollout の列挙・App Server の
   * 問い合わせ・一覧件数の制限を使わず、未命名の会話には発話や ID の代替タイトルを付けない。
   * 一覧用の 60 文字への短縮はせず、herdr と同じ前後空白除去だけを行う。
   */
  providerTitles(): ReadonlyMap<string, string> {
    const titles = new Map<string, string>();
    for (const [id, entry] of this.readIndex()) {
      const title = entry.title?.trim();
      if (title !== undefined && title.length > 0) titles.set(id, title);
    }
    return titles;
  }

  /** `session_index.jsonl` を id → { title, updatedAt(秒) } に読む（無ければ空マップ）。 */
  private readIndex(): Map<string, IndexEntry> {
    const map = new Map<string, IndexEntry>();
    let content: string;
    try {
      content = fs.readFileSync(this.indexPath, "utf8");
    } catch {
      return map;
    }
    for (const line of content.split("\n")) {
      if (!line) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof obj !== "object" || obj === null) continue;
      const rec = obj as Record<string, unknown>;
      const id = rec["id"];
      if (typeof id !== "string" || id.length === 0) continue;
      let title: string | null = null;
      if (typeof rec["thread_name"] === "string" && rec["thread_name"].length > 0) {
        title = rec["thread_name"];
      }
      let updatedAt: number | null = null;
      if (typeof rec["updated_at"] === "string") {
        const ms = Date.parse(rec["updated_at"]);
        if (!Number.isNaN(ms)) updatedAt = Math.floor(ms / 1000);
      }
      map.set(id, { title, updatedAt });
    }
    return map;
  }

  /** rollout ファイル（`rollout-*.jsonl` / 圧縮された `rollout-*.jsonl.zst`）を再帰列挙する（path + mtimeMs）。 */
  private listRollouts(): RolloutFile[] {
    this.loadMemoFileOnce();
    const out: RolloutFile[] = [];
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        const stat = fs.statSync(dir);
        const hit = this.rolloutDirectories.get(dir);
        if (hit?.mtimeMs === stat.mtimeMs && hit.ctimeMs === stat.ctimeMs) {
          entries = hit.entries;
        } else {
          entries = fs.readdirSync(dir, { withFileTypes: true });
          this.rolloutDirectories.set(dir, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, entries });
        }
      } catch {
        return;
      }
      for (const entry of entries) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(p);
        } else if (entry.isFile() && isRolloutFileName(entry.name)) {
          let mtimeMs = 0;
          let size = -1;
          try {
            const stat = fs.statSync(p);
            mtimeMs = stat.mtimeMs;
            size = stat.size;
          } catch {
            mtimeMs = 0;
          }
          out.push({ path: p, mtimeMs, size });
        }
      }
    };
    walk(this.sessionsRoot);
    this.pruneRolloutMemo(out);
    return out;
  }

  /** ディレクトリを再検証し、必要な cwd・未知の rollout の stat を上限付きで並行して行う。 */
  private async listRolloutsAsync(selected: (file: string) => boolean): Promise<{ files: RolloutFile[]; paths: string[] }> {
    this.loadMemoFileOnce();
    const paths: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        const stat = await fs.promises.stat(dir);
        const hit = this.rolloutDirectories.get(dir);
        if (hit?.mtimeMs === stat.mtimeMs && hit.ctimeMs === stat.ctimeMs) {
          entries = hit.entries;
        } else {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
          this.rolloutDirectories.set(dir, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, entries });
        }
      } catch {
        this.rolloutDirectories.delete(dir);
        return;
      }
      // readdir 順を保つ（同じ mtime の duplicate id の先勝ちを変えない）。
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.isFile() && isRolloutFileName(entry.name)) paths.push(file);
      }
    };
    await walk(this.sessionsRoot);
    this.pruneRolloutMemo(paths.map((file) => ({ path: file })));
    const files = await mapConcurrent(paths.filter(selected), (file) => this.statRollout(file));
    return { files, paths };
  }

  private async statRollout(file: string): Promise<RolloutFile> {
    try {
      const stat = await fs.promises.stat(file);
      return { path: file, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return { path: file, mtimeMs: 0, size: -1 };
    }
  }

  private pruneRolloutMemo(out: readonly { path: string }[]): void {
    const seen = new Set(out.map((file) => file.path));
    for (const memoPath of this.rolloutMemo.keys()) {
      if (!seen.has(memoPath)) {
        this.rolloutMemo.delete(memoPath);
        this.memoDirty = true;
      }
    }
  }

  /** 最初の列挙の前に、前の engine が書き出したメモを読み戻す。 */
  private loadMemoFileOnce(): void {
    if (this.memoFile === null || this.memoFileLoaded) return;
    this.memoFileLoaded = true;
    for (const [filePath, memo] of this.memoFile.load(isRolloutMemo)) {
      if (!this.rolloutMemo.has(filePath)) this.rolloutMemo.set(filePath, memo);
    }
  }

  /** 変わったメモだけ書き出す（中身が同じ一覧のたびに書かない）。 */
  private flushMemoFile(): void {
    if (this.memoFile === null || !this.memoDirty) return;
    this.memoDirty = false;
    this.memoFile.save(this.rolloutMemo);
  }

  /** rollout 1 本分のメモ（中身が変わっていれば作り直す）。読めない（size < 0）ものは覚えない。 */
  private memoFor(file: RolloutFile): RolloutMemo {
    const hit = this.rolloutMemo.get(file.path);
    const sameInode = file.ino === undefined || hit?.ino === file.ino;
    const sameCtime = file.ctimeMs === undefined || hit?.ctimeMs === file.ctimeMs;
    if (hit !== undefined && hit.mtimeMs === file.mtimeMs && hit.size === file.size && sameInode && sameCtime) return hit;
    const memo: RolloutMemo = { mtimeMs: file.mtimeMs, size: file.size, ino: file.ino, ctimeMs: file.ctimeMs };
    // rollout は追記だけなので、伸びただけのファイルで一度見つけた発話は消えない（処理中の会話を
    // 一覧のたびに頭から読み直さない）。
    if (sameInode && hit?.hasUserTurn === true && file.size >= hit.size) memo.hasUserTurn = true;
    // 今の作業フォルダも、伸びただけのファイルは前回の位置から先だけ遡る（session-workdir-change）。
    if (sameInode && hit?.currentCwd !== undefined && hit.cwdOffset !== undefined && file.size >= hit.size) {
      this.cwdCarry.set(file.path, { cwd: hit.currentCwd, offset: hit.cwdOffset });
    } else {
      this.cwdCarry.delete(file.path);
    }
    if (file.size >= 0) {
      this.rolloutMemo.set(file.path, memo);
      this.memoDirty = true;
    }
    return memo;
  }

  private sessionMeta(file: RolloutFile): ReturnType<typeof readSessionMeta> {
    const memo = this.memoFor(file);
    if (memo.meta === null || memo.meta?.sourceKnown !== undefined) return memo.meta;
    return this.remember(memo, "meta", () => readSessionMeta(file.path));
  }

  private firstUserMessage(file: RolloutFile): string | null {
    const memo = this.memoFor(file);
    if (memo.firstUserMessage !== undefined) return memo.firstUserMessage;
    return this.remember(memo, "firstUserMessage", () => readFirstUserMessage(file.path));
  }

  private hasUserTurn(file: RolloutFile): boolean {
    const memo = this.memoFor(file);
    if (memo.hasUserTurn !== undefined) return memo.hasUserTurn;
    // 読めなかったときは隠さない（remember は失敗結果を覚えない）。
    return this.remember(memo, "hasUserTurn", () => readHasUserTurn(file.path)) ?? true;
  }

  private lastMessage(file: RolloutFile): string | null {
    const memo = this.memoFor(file);
    if (memo.lastMessage !== undefined) return memo.lastMessage;
    if (isCompressedRollout(file.path)) {
      this.readCompressedTail(file.path, memo);
      return memo.lastMessage ?? null;
    }
    return this.remember(memo, "lastMessage", () => readLastRolloutMessage(file.path));
  }

  /**
   * 今の作業フォルダ（session-workdir-change）。途中で変えていなければ null（呼び出し側は session_meta.cwd を使う）。
   * 平文は末尾から上限付きで遡る（伸びた会話は追記分だけ）。圧縮ファイルは最終メッセージと同じ解凍で覚えた値だけ。
   */
  private currentCwd(file: RolloutFile): string | null {
    const memo = this.memoFor(file);
    if (memo.currentCwd !== undefined) return memo.currentCwd;
    if (file.size < 0) return null;
    // 圧縮ファイル（しばらく触られていない古い会話）は、ここでは解凍しない。最終メッセージのために解凍したとき
    // （readCompressedTail）に一緒に覚えた値だけを使い、まだ無ければ始めたときの値として扱う（覚えない）。範囲外の会話の
    // 判定（baseDir の一覧・稼働一覧の近似）のためだけに古い会話を解凍すると、一覧の初回が遅くなる。
    if (isCompressedRollout(file.path)) return null;
    const carry = this.cwdCarry.get(file.path);
    this.cwdCarry.delete(file.path);
    let cwd: string | null;
    let offset: number;
    try {
      offset = lastLineBoundary(file.path, file.size);
      if (carry !== undefined && carry.offset <= offset) {
        const appended = scanRolloutCwdBackward(file.path, { start: carry.offset, end: offset });
        if (appended.decisive) cwd = appended.cwd;
        // 追記分にターンの始まりが無い turn_context だけがある: 前回の値と合わせて決められないので遡り直す。
        else if (appended.cwd !== null) cwd = scanRolloutCwdBackward(file.path, { end: offset }).cwd;
        else cwd = carry.cwd;
      } else {
        cwd = scanRolloutCwdBackward(file.path, { end: offset }).cwd;
      }
    } catch (error) {
      // 読めなければ覚えない（直ったら次の一覧で読み直す）。
      noteReadFailure(error);
      return carry?.cwd ?? null;
    }
    // 変更の記録が始めたときの値と同じなら、変えていない会話として扱う（一覧の綴りを session_meta に揃える）。
    const meta = memo.meta;
    memo.currentCwd = cwd !== null && meta != null && cwd === meta.cwd ? null : cwd;
    memo.cwdOffset = offset;
    this.memoDirty = true;
    return memo.currentCwd;
  }

  /** 圧縮ファイルを 1 回だけ解凍して、最終メッセージと今の作業フォルダの両方を覚える（読めなければ覚えない）。 */
  private readCompressedTail(filePath: string, memo: RolloutMemo): void {
    let content: Buffer | null;
    try {
      content = readCompressedRollout(filePath, COMPRESSED_TAIL_DECOMPRESS_LIMIT_BYTES);
    } catch (error) {
      noteReadFailure(error);
      return;
    }
    if (content === null) {
      // 大きすぎる会話は最終メッセージを出さず、作業フォルダは始めたときの値で扱う。
      memo.lastMessage ??= null;
      memo.contentCheckpoint ??= null;
      memo.currentCwd ??= null;
    } else {
      const whole = content;
      memo.lastMessage ??= lastRolloutMessageFromTail(whole.length, (span) => whole.subarray(whole.length - span));
      memo.contentCheckpoint ??= checkpointInTail(whole.subarray(Math.max(0, whole.length - TAIL_BYTES_CAP)), whole.length);
      if (memo.currentCwd === undefined) {
        const cwd = scanRolloutCwdInBuffer(whole).cwd;
        memo.currentCwd = cwd !== null && memo.meta != null && cwd === memo.meta.cwd ? null : cwd;
      }
    }
    this.memoDirty = true;
  }

  /** 読み取り結果をメモへ入れる。I/O エラーで失敗した劣化結果は覚えない（直ったら次の一覧で読み直す）。 */
  private remember<K extends "meta" | "firstUserMessage" | "lastMessage" | "hasUserTurn">(
    memo: RolloutMemo,
    key: K,
    read: () => NonNullable<RolloutMemo[K]> | null,
  ): NonNullable<RolloutMemo[K]> | null {
    const failuresBefore = readFailureCount();
    const value = read();
    if (readFailureCount() === failuresBefore) {
      memo[key] = value as RolloutMemo[K];
      this.memoDirty = true;
    }
    return value;
  }
}

/** ユーザーの発話行を探す範囲の上限（先頭の session_meta は数百 KB になり得る）。 */
const USER_TURN_SCAN_LIMIT_BYTES = 4 * 1024 * 1024;
const USER_TURN_SCAN_CHUNK_BYTES = 64 * 1024;

/**
 * rollout にユーザーの発話行（旧形式 `event_msg/user_message`・`response_item` の user メッセージ・
 * 新形式 `item_completed` の `UserMessage`）が 1 行でもあるか。題名用の最初の発話（注入行を読み飛ばす）
 * とは別で、形式を問わず発話の有無だけを見る。上限まで見つからなければ false。読めなければ null。
 */
function readHasUserTurn(rolloutPath: string): boolean | null {
  if (isCompressedRollout(rolloutPath)) {
    // 圧縮ファイルは、改行で終わった行の中に発話が見つかった所で解凍を止める。
    let scanned = 0;
    let found = false;
    const scan = (head: Buffer, includeLastLine: boolean): boolean => {
      while (!found && scanned < head.length) {
        const nl = head.indexOf(0x0a, scanned);
        if (nl < 0 && !includeLastLine) break;
        const end = nl >= 0 ? nl : head.length;
        found = isUserTurnLine(head.subarray(scanned, end));
        scanned = end + 1;
      }
      return found;
    };
    try {
      const head = readRolloutHead(rolloutPath, USER_TURN_SCAN_LIMIT_BYTES, (partial) => scan(partial, false));
      return found || scan(head, true);
    } catch (error) {
      noteReadFailure(error);
      return null;
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(rolloutPath, "r");
  } catch (error) {
    noteReadFailure(error);
    return null;
  }
  try {
    const chunk = Buffer.alloc(USER_TURN_SCAN_CHUNK_BYTES);
    let pending = Buffer.alloc(0);
    let offset = 0;
    while (offset < USER_TURN_SCAN_LIMIT_BYTES) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let nl: number;
      while ((nl = pending.indexOf(0x0a)) >= 0) {
        if (isUserTurnLine(pending.subarray(0, nl))) return true;
        pending = pending.subarray(nl + 1);
      }
    }
    return pending.length > 0 && isUserTurnLine(pending);
  } catch (error) {
    noteReadFailure(error);
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 閉じられなくても判定結果は使える（一覧全体を例外にしない）。
    }
  }
}

function isUserTurnLine(line: Buffer): boolean {
  // 安い前判定（"user" を含まない行は JSON を解かない）。
  if (line.indexOf("user") < 0 && line.indexOf("User") < 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString("utf8"));
  } catch {
    return false;
  }
  const record = asRecord(parsed);
  const payload = asRecord(record?.["payload"]);
  if (record === null || payload === null) return false;
  if (record["type"] === "event_msg") {
    if (payload["type"] === "user_message") return true;
    return payload["type"] === "item_completed" && asRecord(payload["item"])?.["type"] === "UserMessage";
  }
  return record["type"] === "response_item" && payload["type"] === "message" && payload["role"] === "user";
}

/** rollout の先頭 `session_meta` 行から会話メタデータを読む。読めなければ null。 */
export function readSessionMeta(
  rolloutPath: string,
): {
  id: string | null;
  cwd: string | null;
  timestamp: string | null;
  isBackgroundSession: boolean;
  sourceKnown: boolean;
  spawnParent?: string | null;
  cliVersion?: string;
  hasHistoryBase?: boolean;
} | null {
  try {
    const slice = readRolloutHead(rolloutPath, META_READ_LIMIT_BYTES, (partial) => partial.includes(0x0a));
    if (slice.length === 0) return null;
    const nl = slice.indexOf(0x0a);
    const firstLine = (nl >= 0 ? slice.subarray(0, nl) : slice).toString("utf8");
    const parsed = JSON.parse(firstLine) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { type?: unknown }).type !== "session_meta"
    ) {
      return null;
    }
    const payload = (parsed as { payload?: unknown }).payload;
    if (typeof payload !== "object" || payload === null) return null;
    const p = payload as Record<string, unknown>;
    const id = typeof p["id"] === "string" && p["id"].length > 0 ? (p["id"] as string) : null;
    const cwd = typeof p["cwd"] === "string" && p["cwd"].length > 0 ? (p["cwd"] as string) : null;
    const timestamp = typeof p["timestamp"] === "string" ? (p["timestamp"] as string) : null;
    const source = p["source"];
    // `exec` は一回限りの非対話ジョブ、object.subagent は親会話から派生した内部スレッド。
    // Claude Code の Codex プラグインは source が `vscode` になるため、originator で委任を見分ける。
    // 題名（Codex Companion Task 等）は変更・未設定になり得るので判定に使わない。
    const isBackgroundSession =
      source === "exec" ||
      source === "subagent" ||
      (typeof source === "object" && source !== null && "internal" in source) ||
      p["originator"] === "Claude Code" ||
      (typeof source === "object" && source !== null && "subagent" in source);
    const sourceObject = asRecord(source);
    const sourceKnown = typeof source === "string" && ["cli", "vscode", "mcp", "appServer", "exec", "subagent"].includes(source)
      || (sourceObject !== null && (typeof sourceObject["custom"] === "string" || "subagent" in sourceObject));
    const agent = sourceObject?.["subagent"];
    const spawn = asRecord(asRecord(agent)?.["thread_spawn"]);
    const sourceParent = spawn?.["parent_thread_id"];
    const explicitParent = p["parent_thread_id"];
    const provenParent = typeof sourceParent === "string" && sourceParent.length > 0 ? sourceParent : undefined;
    const validExplicitParent = explicitParent == null || typeof explicitParent === "string" && explicitParent.length > 0;
    const parent = validExplicitParent && (provenParent === undefined || explicitParent == null || explicitParent === provenParent)
      ? provenParent ?? (typeof explicitParent === "string" ? explicitParent : undefined) : undefined;
    const root = validExplicitParent && explicitParent == null && spawn === null
      && source !== "subagent" && (agent === undefined || ["review", "compact", "memory_consolidation"].includes(String(agent)));
    return { id, cwd, timestamp, isBackgroundSession, sourceKnown,
      ...(typeof p["cli_version"] === "string" ? { cliVersion: p["cli_version"] } : {}),
      ...(p["history_base"] != null ? { hasHistoryBase: true } : {}),
      ...(parent !== undefined ? { spawnParent: parent } : root ? { spawnParent: null } : {}),
    };
  } catch (error) {
    noteReadFailure(error);
    return null;
  }
}

/**
 * rollout 先頭付近から最初の `event_msg` / `user_message` の message を読み、タイトル整形して返す。
 *
 * codex アプリはスレッドタイトルを最初のユーザー発話から作る。`user_message` イベントは
 * 環境コンテキスト/AGENTS.md 等の注入を含まない「素のユーザー入力」なので、これをそのまま使える
 * （`response_item/message/user` は注入込みなので使わない）。先頭 512KB のみ走査し、見つからなければ null。
 */
function readFirstUserMessage(rolloutPath: string): string | null {
  try {
    // 圧縮ファイルは、改行で終わった行の中に発話が見つかった所で解凍を止める。
    const head = readRolloutHead(rolloutPath, META_READ_LIMIT_BYTES, (partial) => {
      const lastNewline = partial.lastIndexOf(0x0a);
      return lastNewline >= 0 && firstUserMessageIn(partial.subarray(0, lastNewline).toString("utf8")) !== null;
    });
    if (head.length === 0) return null;
    return firstUserMessageIn(head.toString("utf8"));
  } catch (error) {
    noteReadFailure(error);
    return null;
  }
}

/** rollout 先頭の文字列から最初の素のユーザー発話を題名の形で返す（無ければ null）。 */
function firstUserMessageIn(text: string): string | null {
  for (const line of text.split("\n")) {
    // 早期スキップ（大半の行は user_message を含まない）。末尾行は途中で切れ得るが
    // その場合 JSON.parse が失敗して安全にスキップされる。
    if (!line || !line.includes("user_message")) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    if ((obj as { type?: unknown }).type !== "event_msg") continue;
    const payload = (obj as { payload?: unknown }).payload;
    if (typeof payload !== "object" || payload === null) continue;
    const pl = payload as Record<string, unknown>;
    if (pl["type"] !== "user_message") continue;
    const message = pl["message"];
    if (typeof message === "string" && message.trim().length > 0) {
      return normalizeTitle(message);
    }
  }
  return null;
}

/** タイトルを 1 行・先頭 ~60 字へ整形する。 */
function normalizeTitle(raw: string): string {
  return normalizeSnippet(raw, TITLE_MAX_LENGTH);
}

/** 1 行・先頭 maxLength 字へ整形する。 */
function normalizeSnippet(raw: string, maxLength: number): string {
  let text = raw.replaceAll("\n", " ").replaceAll("\r", " ").trim();
  if (text.length > maxLength) text = text.slice(0, maxLength);
  return text;
}

/**
 * rollout 末尾から最後の user/agent メッセージ本文を後方スキャンで読む（list-preview）。
 *
 * 旧 `event_msg/user_message・agent_message` と、現行 `item_completed` のユーザー/応答本文、
 * `response_item/message/assistant` を読む。注入を含む response_item の user 行は対象外。
 * token_count 等は skip し、チャンク境界で切れた行は次のチャンクで読み直す。
 * 上限まで遡って無ければ null。
 */
function readLastRolloutMessage(rolloutPath: string): string | null {
  if (isCompressedRollout(rolloutPath)) {
    let content: Buffer | null;
    try {
      content = readCompressedRollout(rolloutPath, COMPRESSED_TAIL_DECOMPRESS_LIMIT_BYTES);
    } catch (error) {
      noteReadFailure(error);
      return null;
    }
    if (content === null) return null;
    const whole = content;
    return lastRolloutMessageFromTail(whole.length, (span) => whole.subarray(whole.length - span));
  }
  let fd: number;
  try {
    fd = fs.openSync(rolloutPath, "r");
  } catch (error) {
    noteReadFailure(error);
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    return lastRolloutMessageFromTail(size, (span) => {
      const buf = Buffer.alloc(span);
      const bytesRead = fs.readSync(fd, buf, 0, span, size - span);
      return buf.subarray(0, bytesRead);
    });
  } catch (error) {
    noteReadFailure(error);
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // close 失敗は無視。
    }
  }
}

/** 末尾 `span` バイトを返す `readTail` で、最後の表示用メッセージを後方スキャンする。 */
function lastRolloutMessageFromTail(size: number, readTail: (span: number) => Buffer): string | null {
  const maxSpan = Math.min(size, TAIL_BYTES_CAP);
  let span = 0;
  while (span < maxSpan) {
    span = Math.min(span + TAIL_CHUNK_BYTES, maxSpan);
    const lines = readTail(span).toString("utf8").split("\n");
    // 途中から読んだ場合、先頭要素は行の途中で切れている可能性があるため捨てる。
    const first = span < size ? 1 : 0;
    for (let i = lines.length - 1; i >= first; i--) {
      const line = lines[i] ?? "";
      // 早期スキップ（大半の行は対象 payload を含まない）。
      if (!line.includes("message") && !line.includes("item_completed")) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const message = rolloutMessageText(obj);
      if (message !== null && message.trim().length > 0) {
        return normalizeSnippet(message, LAST_MESSAGE_MAX_LENGTH);
      }
    }
    if (span >= size) return null;
  }
  return null;
}

/** 新旧 rollout の表示用本文だけを取り出す。思考・ツール・注入された指示は採用しない。 */
export function rolloutMessageText(value: unknown): string | null {
  const record = asRecord(value);
  const payload = asRecord(record?.["payload"]);
  if (payload === null) return null;

  if (record?.["type"] === "response_item") {
    if (payload["type"] !== "message" || payload["role"] !== "assistant" || !isVisiblePhase(payload)) {
      return null;
    }
    // 一覧は本文だけが必要なので、旧 rollout で欠落し得る item ID は要求しない。
    return contentText(payload["content"], "output_text");
  }
  if (record?.["type"] !== "event_msg") return null;
  if (payload["type"] === "user_message" || payload["type"] === "agent_message") {
    if (payload["type"] === "agent_message" && !isVisiblePhase(payload)) return null;
    return typeof payload["message"] === "string" ? payload["message"] : null;
  }
  if (payload["type"] !== "item_completed") return null;
  const item = asRecord(payload["item"]);
  if (item?.["type"] === "UserMessage") return contentText(item["content"], "text");
  if (item?.["type"] === "AgentMessage" && isVisiblePhase(item)) {
    return contentText(item["content"], "Text");
  }
  return null;
}

function isVisiblePhase(message: Record<string, unknown>): boolean {
  // 一覧の要約は従来から明示の null も本文として読む（会話面の判定より緩い）。
  const phase = message["phase"];
  return phase === null || isVisibleCodexMessagePhase(phase);
}

function contentText(content: unknown, textType: string): string | null {
  if (!Array.isArray(content)) return null;
  return content.flatMap((part) => {
    const item = asRecord(part);
    return item?.["type"] === textType && typeof item["text"] === "string" ? [item["text"]] : [];
  }).join("\n");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}


function rolloutIdMatches(file: string, id: string): boolean {
  return /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+?)\.jsonl(?:\.zst)?$/.exec(path.basename(file))?.[1] === id;
}

/** 注入された response_item/user は実ユーザーの発話とは扱わない。 */
function strictUserTurn(value: unknown): boolean {
  const record = asRecord(value);
  const payload = asRecord(record?.["payload"]);
  return record?.["type"] === "event_msg" && (payload?.["type"] === "user_message"
    || (payload?.["type"] === "item_completed" && asRecord(payload["item"])?.["type"] === "UserMessage"));
}

function readArchiveUserTurn(file: string, size: number): boolean | null {
  const limit = USER_TURN_SCAN_LIMIT_BYTES;
  const containsUserTurn = (buffer: Buffer): boolean => buffer.toString("utf8").split("\n").some((line) => {
    if (!line.includes('"user_message"') && !line.includes('"UserMessage"')) return false;
    try { return strictUserTurn(JSON.parse(line)); } catch { return false; }
  });
  try {
    const head = readRolloutHead(file, limit, containsUserTurn);
    if (containsUserTurn(head)) return true;
    const whole = isCompressedRollout(file)
      ? readCompressedRollout(file, limit)
      : size < limit && head.length === size ? head : null;
    if (whole === null || whole.at(-1) !== 0x0a) return null;
    return whole.toString("utf8").split("\n").filter(Boolean).some((line) => strictUserTurn(JSON.parse(line)));
  } catch (error) {
    noteReadFailure(error);
    return null;
  }
}

/** 先頭の上限だけでは判定できない会話は行単位で最後まで読める。 */
async function scanStrictRollout(file: string, visit: (line: string) => boolean | void): Promise<boolean> {
  const input = isCompressedRollout(file) ? createCompressedRolloutReadStream(file) : fs.createReadStream(file);
  let lastByte: number | undefined;
  const chunks = async function* (): AsyncGenerator<Buffer> {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      lastByte = chunk.at(-1) ?? lastByte;
      yield chunk;
    }
  };
  try {
    // LF だけで区切る。`node:readline` は U+2028 / U+2029 でも行を割る。Codex は発話や出力に入った
    // この 2 文字を生のまま書くので、割れた断片が壊れた JSON になり、その 1 本のせいでワークツリーの
    // 使用状況がまるごと「確認できない」になっていた（どのワークツリーも削除できなくなる）。
    for await (const line of readLfLines(chunks())) {
      if (line && visit(line) === true) return true;
    }
    if (lastByte !== 0x0a) throw new Error("Codex rollout has an incomplete final record");
    return false;
  } finally {
    input.destroy();
  }
}

/**
 * 履歴を最後まで読み、始めたときの作業フォルダ（先頭の session_meta。その ID がファイル名の ID と合うことも
 * 確かめる）と今の作業フォルダを返す。読めない行・欠けた記録があれば例外。
 *
 * 先頭の行もここで読む（一覧の分類と共用の `readSessionMeta` を使わない）。ワークツリー参照のメモは
 * この読み方の指紋で捨てる（`worktreeCwdMemoFingerprint`）ので、分類の変更のたびに全履歴を読み直さない。
 */
async function strictRolloutCwds(file: string, id: string): Promise<{ startedCwd: string; cwd: string }> {
  const state = { startedCwd: null as string | null, cwd: "", changedDuringTurn: false };
  await scanStrictRollout(file, (line) => {
    const entry = asRecord(JSON.parse(line));
    if (state.startedCwd === null) {
      const payload = asRecord(entry?.["payload"]);
      const cwd = payload?.["cwd"];
      if (entry?.["type"] !== "session_meta" || payload?.["id"] !== id || typeof cwd !== "string" || !path.isAbsolute(cwd)) {
        throw new Error("Codex rollout cwd could not be verified");
      }
      state.startedCwd = cwd;
      state.cwd = cwd;
      return;
    }
    const update = rolloutCwdRecord(line);
    if (update?.kind === "turn_start") {
      state.changedDuringTurn = false;
    } else if (update !== null) {
      if (!path.isAbsolute(update.cwd)) throw new Error("Codex rollout contains an invalid cwd");
      if (update.kind === "settings" || !state.changedDuringTurn) state.cwd = update.cwd;
      if (update.kind === "settings") state.changedDuringTurn = true;
    } else if (entry?.["type"] === "turn_context" || asRecord(entry?.["payload"])?.["type"] === "thread_settings_applied") {
      throw new Error("Codex rollout cwd record is incomplete");
    }
  });
  if (state.startedCwd === null) throw new Error("Codex rollout cwd could not be verified");
  return { startedCwd: state.startedCwd, cwd: state.cwd };
}

function readContentCheckpoint(file: string): CodexContentCheckpoint | null {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const span = Math.min(size, TAIL_BYTES_CAP);
    const tail = Buffer.alloc(span);
    if (fs.readSync(fd, tail, 0, span, size - span) !== span) return null;
    return checkpointInTail(tail, size);
  } finally {
    fs.closeSync(fd);
  }
}

function checkpointInTail(tail: Buffer, totalSize: number): CodexContentCheckpoint | null {
  let end = tail.length;
  while (end > 0) {
    const newline = tail.lastIndexOf(0x0a, end - 1);
    const start = newline + 1;
    if (start === 0 && tail.length !== totalSize) break; // 部分行から地点を作らない。
    const line = tail.subarray(start, end);
    end = Math.max(0, newline);
    if (!line.includes('"timestamp"')) continue;
    let value: unknown;
    try { value = JSON.parse(line.toString("utf8")); } catch { continue; }
    const record = asRecord(value);
    const payload = asRecord(record?.["payload"]);
    const item = asRecord(payload?.["item"]);
    const type = payload?.["type"];
    const completedResult = record?.["type"] === "event_msg" && (
      ["exec_command_end", "mcp_tool_call_end", "patch_apply_end", "web_search_end"].includes(String(type))
      || (type === "item_completed"
        && ["CommandExecution", "McpToolCall", "FileChange", "WebSearch", "DynamicToolCall", "Plan", "ImageGeneration"]
          .includes(String(item?.["type"])))
    );
    if (!completedResult && !strictUserTurn(value) && rolloutMessageText(value) === null) continue;
    const rawTimestamp = record?.["timestamp"];
    const timestamp = typeof rawTimestamp === "string" ? Date.parse(rawTimestamp) / 1_000 : NaN;
    if (!Number.isFinite(timestamp)) continue;
    const eventId = item?.["id"] ?? payload?.["id"] ?? record?.["id"];
    if (typeof eventId === "string" && eventId.length > 0) return { id: eventId, timestamp };
    // 伸びても圧縮しても解凍後の行位置は同じ。同時刻・同文でも別のイベントを区別する。
    const ordinal = totalSize - tail.length + start;
    const id = createHash("sha256").update(JSON.stringify([rawTimestamp, ordinal])).digest("hex");
    return { id, timestamp };
  }
  return null;
}
