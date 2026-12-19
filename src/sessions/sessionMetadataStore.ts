// sessionMetadataStore.ts
// tailii (TS host) — セッションメタデータ（cwd 権威記録）
// Swift 版 SessionMetadataStore.swift の移植。
// セッション名 → 作業ディレクトリ / 作成時刻を <base>/<name>.json に put/get/all で読み書きする。

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireOperationLock } from "../shared/operationLock.js";
import { ensureDirectory0700 } from "../shared/paths.js";
import { mapConcurrent } from "./mapConcurrent.js";

/** 1 セッション分のメタデータ（createdAt は Unix 秒）。 */
export interface SessionMeta {
  name: string;
  cwd: string;
  createdAt: number;
  /** そのセッションを駆動するエージェント（claude=既定 / codex / agy）。未記録は claude 相当。 */
  agent?: "claude" | "codex" | "agy";
  /** Claude の会話 JSONL 名に対応する session-id。未記録は従来どおり最新 JSONL 解決へ戻す。 */
  claudeSessionId?: string;
  /** 会話を別アカウントへコピーしたときの元の会話 ID。再接続時に新しい ID を伝える。 */
  claudeCopiedFromSessionId?: string;
  /** 新しく起動した Claude の識別子。既存の pane を再利用する間は変えない。 */
  claudeLaunchId?: string;
  /**
   * Claude を Tailii のフック（`--settings` の UserPromptSubmit・Stop・PostToolUse ほか）付きで起動したか。無効化の印
   * （`~/.tailii/nohook`・`.tailii-nohook`）で外したときは false。この欄の無い記録（前の版で起動した会話）は不明
   * （確認カードの自動のスイッチは、今の印を見て決める, review-cards 15.2）。
   */
  claudeHooks?: boolean;
  /** provider 共通の論理会話 ID。Claude UUID / Codex thread ID を同じ欄で扱う。 */
  providerSessionId?: string;
  /** runtime を収容する tmux pane の安定 ID（`%N`）。未記録時は session 名へフォールバック。 */
  tmuxPaneId?: string;
  /** セッションを収容する端末バックエンド。未記録は tmux 相当（後方互換）。 */
  backend?: "tmux" | "herdr";
  /** herdr backend のときの pane ID（`w<N>:p<id>`）。herdr への入出力 target。 */
  herdrPaneId?: string;
  /**
   * herdr backend のとき pane を収容している herdr セッション名（herdr-session-setting）。
   * 未記録は専用セッション `tailii`（全会話を `tailii` に入れていた頃の会話）。
   */
  herdrSession?: string;
  /**
   * herdr backend のとき pane の端末 ID（`terminal_id`）。pane ID の振り直しで別の pane（利用者の pane を含む）を
   * 自分の pane と取り違えないための照合に使う（herdr-session-setting）。
   */
  herdrTerminalId?: string;
  /**
   * hub tick がタブへ自動適用した会話タイトル（session-title）。
   * 「ラベル==この値」のタブは自動命名のままとみなし、ai-title の更新へ追随して
   * 再リネームする。人為リネーム（それ以外のラベル）とを区別する権威。
   */
  autoTabTitle?: string;
  /**
   * 実行経路（api-agent）。`api` = 端末を作らず hub が Agent SDK で 1 ターンずつ動かす会話。
   * 未記録は端末（tmux / herdr）。`backend` 欄は書かない（旧 host は tmux 扱いにして pane 不在と見る）。
   */
  executionRoute?: "api";
  /** agy 会話のタイトル（`session_info_update` 等から保持）。 */
  title?: string;
  /** agy 会話の最終活動時刻（Unix 秒）。 */
  updatedAt?: number;
}

/** session 名が安全でないときに投げる型付きエラー。 */
export class InvalidSessionNameError extends Error {
  constructor(name: string) {
    super(`invalid session name: ${name}`);
    this.name = "InvalidSessionNameError";
  }
}

/** session 名の安全性を検証する（空 / null バイト / `/` / `.`・`..` を拒否）。 */
export function validateSessionName(name: string): void {
  if (name.length === 0) throw new InvalidSessionNameError(name);
  if (name.includes("\0")) throw new InvalidSessionNameError(name);
  if (name.includes("/")) throw new InvalidSessionNameError(name);
  if (name === "." || name === "..") throw new InvalidSessionNameError(name);
}

/** デフォルトのベースディレクトリ（`~/.tailii/sessions`）。 */
export function defaultSessionsBase(): string {
  return path.join(os.homedir(), ".tailii", "sessions");
}

/**
 * セッションメタデータの永続ストア（cwd 権威記録）。
 * 1 ファイル 1 セッション（`<base>/<name>.json`）。テストは一時 dir を注入する。
 */
export class SessionMetadataStore {
  private readonly base: string;
  /**
   * ファイルごとの読み取り結果の控え。stat（ino・mtime・ctime・size）が一致する間だけ使う。get / all / allAsync /
   * put が共有する。stat は内容を読む前（または書いた本人が rename 直後）に取るので、外部の書き換えは必ず
   * stat の不一致として現れる（読み直しが 1 回増えることはあっても、古い内容を返すことはない）。
   */
  private readonly readMemo = new Map<string, ReadMemoEntry>();
  private readingAll: Promise<SessionMeta[]> | null = null;

  constructor(base?: string) {
    this.base = base ?? defaultSessionsBase();
  }

  /** セッションメタデータを保存する（同一 name は上書き）。 */
  put(meta: SessionMeta): void {
    validateSessionName(meta.name);
    ensureDirectory0700(this.base);
    const payload = JSON.stringify(
      // sortedKeys 相当。任意キーは指定時のみ書く（後方互換: 未指定は従来どおりのキー構成）。
      {
        ...(meta.agent !== undefined ? { agent: meta.agent } : {}),
        ...(meta.autoTabTitle !== undefined ? { autoTabTitle: meta.autoTabTitle } : {}),
        ...(meta.backend !== undefined ? { backend: meta.backend } : {}),
        ...(meta.claudeCopiedFromSessionId !== undefined ? { claudeCopiedFromSessionId: meta.claudeCopiedFromSessionId } : {}),
        ...(meta.claudeHooks !== undefined ? { claudeHooks: meta.claudeHooks } : {}),
        ...(meta.claudeLaunchId !== undefined ? { claudeLaunchId: meta.claudeLaunchId } : {}),
        ...(meta.claudeSessionId !== undefined ? { claudeSessionId: meta.claudeSessionId } : {}),
        createdAt: meta.createdAt,
        cwd: meta.cwd,
        ...(meta.executionRoute !== undefined ? { executionRoute: meta.executionRoute } : {}),
        ...(meta.herdrPaneId !== undefined ? { herdrPaneId: meta.herdrPaneId } : {}),
        ...(meta.herdrSession !== undefined ? { herdrSession: meta.herdrSession } : {}),
        ...(meta.herdrTerminalId !== undefined ? { herdrTerminalId: meta.herdrTerminalId } : {}),
        name: meta.name,
        ...(meta.providerSessionId !== undefined ? { providerSessionId: meta.providerSessionId } : {}),
        ...(meta.title !== undefined ? { title: meta.title } : {}),
        ...(meta.tmuxPaneId !== undefined ? { tmuxPaneId: meta.tmuxPaneId } : {}),
        ...(meta.updatedAt !== undefined ? { updatedAt: meta.updatedAt } : {}),
      },
    );
    const target = this.fileFor(meta.name);
    this.readMemo.delete(target);
    // 一時ファイル名は書き手ごとに分ける（engine と hub がほぼ同時に同じ会話の記録を書くと、共有の `.tmp` を互いに
    // 上書き・rename し合って中身の切れた記録ができ得る, session-workdir-change）。
    const tmp = `${target}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
    let written: fs.Stats;
    try {
      fs.writeFileSync(tmp, payload);
      written = fs.statSync(tmp);
      fs.renameSync(tmp, target); // atomic 相当
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 片付けられなくても元の失敗を返す。 */ }
      throw error;
    }
    // 書いた内容をそのまま控える（直後の get / all で読み直さない）。rename 後の stat が自分の書いた inode・dev・
    // 大きさ・mtime と一致するときだけ控える: rename と stat の間に別の書き手（engine / hub）が差し替えていたら
    // 控えず、次の読みで読み直す。rename は ctime を更新し得るので、stat は rename 後に取り直す。
    try {
      const stat = fs.statSync(target);
      if (
        stat.ino === written.ino &&
        stat.dev === written.dev &&
        stat.size === written.size &&
        stat.mtimeMs === written.mtimeMs
      ) {
        this.readMemo.set(target, { ...memoStat(stat), meta: decodeMeta(JSON.parse(payload)) });
      }
    } catch {
      // 控えられなくても書き込み自体は済んでいる（次の読みでファイルから読む）。
    }
  }

  /** 指定 name のメタデータ。存在しない / 読めない場合は null（throw しない設計）。 */
  get(name: string): SessionMeta | null {
    try {
      validateSessionName(name);
    } catch {
      return null;
    }
    const meta = this.readCachedSync(this.fileFor(name));
    return meta === null ? null : { ...meta };
  }

  /**
   * 起動名を排他で確保する。失敗が確定する前に engine が落ちても、別の thread 作成を許さない。
   * 元の要求の応答がある場合だけ、同じ依頼と設定で端末の起動をやり直せる。
   */
  beginCodexThreadStart(name: string, operationId: string, fingerprint: string, cwd: string, expectedThreadId?: string): {
    threadId?: string;
    reject(): void;
    confirm(threadId: string): void;
    release(): void;
  } | null {
    validateSessionName(name);
    const target = this.codexThreadStartFile(name);
    const directory = path.dirname(target);
    ensureDirectory0700(directory);
    const key = createHash("sha256").update(name).digest("hex");
    const lock = acquireOperationLock(key, directory);
    if (lock === null) return null;
    let retained = false;
    try {
      const initial = { operationId, fingerprint, cwd };
      const original = this.readCodexThreadStart(name);
      if (expectedThreadId !== undefined && original?.threadId !== expectedThreadId) return null;
      if (original !== undefined && (original.operationId !== operationId ||
          original.fingerprint !== fingerprint || original.threadId === undefined)) return null;
      const threadId = original?.threadId;
      if (original === undefined) {
        if (this.get(name) !== null) return null;
        try {
          fs.writeFileSync(target, JSON.stringify(initial), { flag: "wx", mode: 0o600, flush: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
          throw error;
        }
      }
      retained = true;
      return {
        threadId,
        reject: () => { if (threadId === undefined) fs.rmSync(target, { force: true }); },
        confirm: (id) => this.writeCodexThreadStart(target, { ...initial, threadId: id }),
        release: () => lock.release(),
      };
    } finally {
      if (!retained) lock.release();
    }
  }

  /** 起動結果が未確定または作成済みの間、対応する worktree を巻き戻さない。 */
  hasCodexThreadStart(name: string): boolean {
    try {
      validateSessionName(name);
      fs.statSync(this.codexThreadStartFile(name));
      return true;
    } catch (error) {
      return !(error instanceof InvalidSessionNameError) && (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  codexThreadStartReply(name: string, operationId: string): { threadId: string; cwd: string } | undefined {
    const start = this.readCodexThreadStart(name);
    if (start?.operationId !== operationId || start.threadId === undefined) return undefined;
    return { threadId: start.threadId, cwd: start.cwd };
  }

  private readCodexThreadStart(name: string): CodexThreadStartReceipt | undefined {
    try {
      validateSessionName(name);
      const start = JSON.parse(fs.readFileSync(this.codexThreadStartFile(name), "utf8")) as Partial<CodexThreadStartReceipt>;
      if (typeof start.operationId === "string" && typeof start.fingerprint === "string" && typeof start.cwd === "string" &&
        (start.threadId === undefined || typeof start.threadId === "string")) return start as CodexThreadStartReceipt;
      return undefined;
    } catch {
      return undefined;
    }
  }

  private writeCodexThreadStart(target: string, start: CodexThreadStartReceipt): void {
    const temp = `${target}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(start), { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(temp, target);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* 元の失敗を返す。 */ }
      throw error;
    }
  }

  private codexThreadStartFile(name: string): string {
    return path.join(this.base, "codex-starts", `${name}.json`);
  }

  /** 起動を拒まれたとき、その起動が仮登録した API 作業だけを取り消す。 */
  discardApiAgentOpen(name: string, conversationId: string): void {
    const current = this.get(name);
    if (current?.executionRoute !== "api" || current.providerSessionId !== conversationId) return;
    const target = this.fileFor(name);
    fs.rmSync(target, { force: true });
    this.readMemo.delete(target);
  }

  /** 再起動時の会話照合は対象のメタデータだけを非同期で読む。 */
  async getAsync(name: string): Promise<SessionMeta | null> {
    try {
      validateSessionName(name);
      return decodeMeta(JSON.parse(await fs.promises.readFile(this.fileFor(name), "utf8")));
    } catch {
      return null;
    }
  }

  /** 保存済みの全メタデータ（壊れたファイルは無視、順序不定）。 */
  all(): SessionMeta[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.base);
    } catch {
      return [];
    }
    const files = entries.filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
      .map((entry) => path.join(this.base, entry));
    const seen = new Set(files);
    for (const file of this.readMemo.keys()) if (!seen.has(file)) this.readMemo.delete(file);
    const result: SessionMeta[] = [];
    for (const file of files) {
      // 壊れた / 読めないファイルは null（無視して全体を落とさない）。控えは呼び手に渡さず複製を返す。
      const meta = this.readCachedSync(file);
      if (meta) result.push({ ...meta });
    }
    return result;
  }

  /**
   * 控えを stat で検証して返す（一致しなければ読み直して控え直す）。読めない / 壊れた JSON は null を返し控えを捨てる
   * （allAsync と同じ扱い）。形の合わない JSON は null を控える。戻り値は控えそのものなので、呼び手が複製すること。
   */
  private readCachedSync(file: string): SessionMeta | null {
    const hit = this.readMemo.get(file);
    if (hit !== undefined) {
      try {
        if (sameStat(hit, fs.statSync(file))) return hit.meta;
      } catch {
        this.readMemo.delete(file);
        return null;
      }
    }
    let fd: number | null = null;
    try {
      fd = fs.openSync(file, "r");
      // 開いた inode そのものを読む前に stat する。読む途中で書き換えられても控えの stat が古いだけになり、
      // 次の読みで不一致として読み直す（新しい stat に古い内容を結び付けることはない）。
      const stat = fs.fstatSync(fd);
      const text = fs.readFileSync(fd, "utf8");
      const meta = decodeMeta(JSON.parse(text));
      this.readMemo.set(file, { ...memoStat(stat), meta });
      return meta;
    } catch {
      this.readMemo.delete(file);
      return null;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* 閉じられなくても読んだ結果は返す。 */ }
      }
    }
  }

  /**
   * 一覧は終了済みメタも含むので全件が必要。同期の全読みを避け、Composite の並行した
   * tmux/herdr/api の要求は 1 回の読み取りへまとめる。内容はファイルごとの stat で再検証する。
   */
  async allAsync(): Promise<SessionMeta[]> {
    if (this.readingAll === null) {
      this.readingAll = this.readAllAsync();
    }
    const pending = this.readingAll;
    try {
      return (await pending).map((meta) => ({ ...meta }));
    } finally {
      if (this.readingAll === pending) this.readingAll = null;
    }
  }

  private async readAllAsync(): Promise<SessionMeta[]> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.base);
    } catch {
      return [];
    }
    const files = entries.filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
      .map((entry) => path.join(this.base, entry));
    const seen = new Set(files);
    for (const file of this.readMemo.keys()) if (!seen.has(file)) this.readMemo.delete(file);
    const metas = await mapConcurrent(files, async (file) => {
      try {
        const stat = await fs.promises.stat(file);
        const hit = this.readMemo.get(file);
        if (hit !== undefined && sameStat(hit, stat)) return hit.meta;
        const meta = decodeMeta(JSON.parse(await fs.promises.readFile(file, "utf8")));
        this.readMemo.set(file, { ...memoStat(stat), meta });
        return meta;
      } catch {
        this.readMemo.delete(file);
        return null;
      }
    });
    return metas.filter((meta): meta is SessionMeta => meta !== null);
  }

  /** provider + 会話 ID から現在の tmux メタデータを逆引きする。 */
  findByProviderSessionId(agent: "claude" | "codex" | "agy", providerSessionId: string): SessionMeta | null {
    for (const meta of this.all()) {
      const metaAgent = meta.agent ?? "claude";
      if (metaAgent !== agent) continue;
      const id = meta.providerSessionId ?? (metaAgent === "claude" ? meta.claudeSessionId : undefined);
      if (id === providerSessionId) return meta;
    }
    return null;
  }

  private fileFor(name: string): string {
    return path.join(this.base, `${name}.json`);
  }
}

interface CodexThreadStartReceipt {
  operationId: string;
  fingerprint: string;
  cwd: string;
  threadId?: string;
}

interface ReadMemoEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  meta: SessionMeta | null;
}

function memoStat(stat: fs.Stats): Omit<ReadMemoEntry, "meta"> {
  return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
}

function sameStat(entry: ReadMemoEntry, stat: fs.Stats): boolean {
  return entry.dev === stat.dev && entry.ino === stat.ino && entry.mtimeMs === stat.mtimeMs
    && entry.ctimeMs === stat.ctimeMs && entry.size === stat.size;
}

function decodeMeta(raw: unknown): SessionMeta | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["name"] !== "string" ||
    typeof obj["cwd"] !== "string" ||
    typeof obj["createdAt"] !== "number"
  ) {
    return null;
  }
  const agent =
    obj["agent"] === "codex" || obj["agent"] === "claude" || obj["agent"] === "agy"
      ? obj["agent"]
      : undefined;
  const claudeSessionId =
    typeof obj["claudeSessionId"] === "string" ? obj["claudeSessionId"] : undefined;
  const claudeCopiedFromSessionId =
    typeof obj["claudeCopiedFromSessionId"] === "string" ? obj["claudeCopiedFromSessionId"] : undefined;
  const claudeLaunchId =
    typeof obj["claudeLaunchId"] === "string" ? obj["claudeLaunchId"] : undefined;
  const providerSessionId =
    typeof obj["providerSessionId"] === "string" ? obj["providerSessionId"] : undefined;
  const tmuxPaneId =
    typeof obj["tmuxPaneId"] === "string" && /^%\d+$/.test(obj["tmuxPaneId"])
      ? obj["tmuxPaneId"]
      : undefined;
  const backend = obj["backend"] === "herdr" || obj["backend"] === "tmux" ? obj["backend"] : undefined;
  const herdrPaneId =
    typeof obj["herdrPaneId"] === "string" && HERDR_PANE_ID_PATTERN.test(obj["herdrPaneId"])
      ? obj["herdrPaneId"]
      : undefined;
  const herdrSession =
    typeof obj["herdrSession"] === "string" && HERDR_SESSION_NAME_PATTERN.test(obj["herdrSession"])
      ? obj["herdrSession"]
      : undefined;
  const herdrTerminalId =
    typeof obj["herdrTerminalId"] === "string" && HERDR_TERMINAL_ID_PATTERN.test(obj["herdrTerminalId"])
      ? obj["herdrTerminalId"]
      : undefined;
  const autoTabTitle =
    typeof obj["autoTabTitle"] === "string" && obj["autoTabTitle"].length > 0
      ? obj["autoTabTitle"]
      : undefined;
  const executionRoute = obj["executionRoute"] === "api" ? "api" as const : undefined;
  const title =
    typeof obj["title"] === "string" && obj["title"].length > 0 ? obj["title"] : undefined;
  const updatedAt =
    typeof obj["updatedAt"] === "number" && Number.isFinite(obj["updatedAt"]) && obj["updatedAt"] >= 0
      ? obj["updatedAt"]
      : undefined;
  const claudeHooks = typeof obj["claudeHooks"] === "boolean" ? obj["claudeHooks"] : undefined;
  return {
    name: obj["name"],
    cwd: obj["cwd"],
    createdAt: obj["createdAt"],
    ...(executionRoute !== undefined ? { executionRoute } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(claudeCopiedFromSessionId !== undefined ? { claudeCopiedFromSessionId } : {}),
    ...(claudeHooks !== undefined ? { claudeHooks } : {}),
    ...(claudeLaunchId !== undefined ? { claudeLaunchId } : {}),
    ...(claudeSessionId !== undefined ? { claudeSessionId } : {}),
    ...(providerSessionId !== undefined ? { providerSessionId } : {}),
    ...(tmuxPaneId !== undefined ? { tmuxPaneId } : {}),
    ...(backend !== undefined ? { backend } : {}),
    ...(herdrPaneId !== undefined ? { herdrPaneId } : {}),
    ...(herdrSession !== undefined ? { herdrSession } : {}),
    ...(herdrTerminalId !== undefined ? { herdrTerminalId } : {}),
    ...(autoTabTitle !== undefined ? { autoTabTitle } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/**
 * 収容先の herdr セッション名として受け付ける形。herdr 自身の規則（ASCII の英数字と `.` `_` `-`）に、
 * 先頭が `.` `-` でない（フラグ・隠しディレクトリに見えない）・64 文字以内を足す。
 */
export const HERDR_SESSION_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;

/** herdr の端末 ID の形式（例 `term_6601e1d072c0c1`。0.9.5 実測）。 */
export const HERDR_TERMINAL_ID_PATTERN = /^term_[A-Za-z0-9]{1,64}$/;

/**
 * herdr の pane id（`w<ワークスペース>:p<pane>`。例 `w4:p2`）。どちらの連番も英数字: ワークスペースは 9 の次が `wA`
 * （0.9.5 実測。作業フォルダごとにワークスペースを分けると 10 個を超える）。数字だけに絞ると作った pane を解決できない。
 */
export const HERDR_PANE_ID_PATTERN = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
