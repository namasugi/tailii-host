import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import type { ImageService } from "../chat/imageService.js";
import { ensureOpsDirectory } from "../ops/privateFiles.js";
import type { ApiDelegateJobOutcome, ApiDelegateJobRequest, ApiDelegateJobResponse } from "../protocol/messages.js";
import { API_DELEGATE_IMAGE_NAME, API_DELEGATE_JOB_DIGEST, delegateJobDirectory } from "../services/apiDelegateJobFiles.js";
import { DelegateError, isEmptyMaxTokensResult, runClaudeApiDelegate, type ClaudeApiDelegateRequest } from "../services/claudeApiDelegate.js";
import { runOpenAIApiDelegate } from "../services/openaiApiDelegate.js";
import { loadNodeSqlite, type NodeSqliteDatabase } from "../shared/nodeSqlite.js";

const MAX_CONCURRENT = 2;
const MAX_RESULTS = 32;
const KEEP_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_RESULT_BYTES = 2_000_000;
// 受理済みIDのハッシュは結果を捨てた後も残す。上限到達時はIDを忘れず、新しい依頼を断る。
const MAX_RECEIPTS = 1_000_000;
const unknown = { state: "unknown", error: "outcome_unknown" } as const;
const cancelled = { state: "cancelled", error: "cancelled" } as const;
const rejectedByProvider = new Set(["auth_failed", "quota_exhausted", "rate_limited", "blocked", "unsupported_model", "attachments_too_large", "invalid_request"]);

type RetainedOutcome = Exclude<ApiDelegateJobOutcome, { state: "running" }>;
interface Receipt { finishedAt: number | null; outcome: string | null }
interface RetainedReceipt { digest: string; finishedAt: number }
interface RunningJob { controller: AbortController; work: Promise<void> }
interface JobOptions {
  directory?: string;
  imageService?: Pick<ImageService, "makeAvailable" | "removeAvailable">;
  log?: (message: string) => void;
  now?: () => number;
  fetcher?: typeof fetch;
}

/** 常駐 Hub だけが所有する。起動前の受理を永続化し、切断や再起動後の同じ ID を再送しない。 */
export class ApiDelegateJobs {
  private readonly running = new Map<string, RunningJob>();
  private readonly db: NodeSqliteDatabase;
  private readonly directory: string;
  private readonly now: () => number;
  private receipts: number;
  private draining = false;
  private closed = false;
  private storageFailed = false;

  constructor(private readonly options: JobOptions = {}) {
    this.directory = options.directory ?? delegateJobDirectory();
    this.now = options.now ?? Date.now;
    const Database = loadNodeSqlite();
    if (Database === null) throw new Error("SQLite is unavailable");
    ensureOpsDirectory(this.directory);
    const file = join(this.directory, "receipts.sqlite");
    try { fs.closeSync(fs.openSync(file, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) {
      throw new Error("API job receipts require a private file");
    }
    this.db = new Database(file);
    try {
      this.db.exec(`
        PRAGMA journal_mode = DELETE;
        PRAGMA synchronous = EXTRA;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS jobs (
          digest TEXT PRIMARY KEY, finishedAt INTEGER, outcome TEXT
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS jobs_retained ON jobs(finishedAt) WHERE finishedAt > 0;
      `);
      const [count] = this.db.prepare("SELECT count(*) AS count FROM jobs").all() as { count: number }[];
      this.receipts = count!.count;
      // 起動前に止まった処理の終了や利用額を推測しない。原本も未確定なので破棄する。
      for (const { digest } of this.db.prepare("SELECT digest FROM jobs WHERE finishedAt IS NULL").all() as Pick<RetainedReceipt, "digest">[]) {
        this.removeImages(digest);
        this.finish(digest, unknown);
      }
      this.sweep();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get busy(): boolean { return this.running.size > 0; }
  pendingWork(): Promise<unknown>[] { return [...this.running.values()].map((job) => job.work); }
  beginShutdown(): void { this.draining = true; }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.running.values()) job.controller.abort();
    this.db.close();
  }

  sweep(reserve = 0): void {
    const rows = this.db.prepare("SELECT digest, finishedAt FROM jobs WHERE finishedAt > 0 ORDER BY finishedAt DESC, digest").all() as RetainedReceipt[];
    const cutoff = this.now() - KEEP_MS;
    for (const [index, row] of rows.entries()) {
      if (index < MAX_RESULTS - reserve && row.finishedAt > cutoff) continue;
      this.removeImages(row.digest);
      this.db.prepare("UPDATE jobs SET finishedAt = 0, outcome = NULL WHERE digest = ?").all(row.digest);
    }
  }

  handle(message: ApiDelegateJobRequest): ApiDelegateJobResponse {
    let outcome: ApiDelegateJobOutcome;
    try { outcome = this.handleAction(message); }
    catch {
      this.options.log?.("API ジョブの記録を読み書きできませんでした");
      outcome = { state: "unknown", error: "job_storage_unavailable" };
    }
    if (outcome.state === "succeeded" && isEmptyMaxTokensResult(outcome.result) && message.acceptsEmptyMaxTokensResult !== true) {
      outcome = { state: "unknown", error: "invalid_response" };
    }
    return { type: "api_delegate_job_response", v: message.v, id: message.id, jobId: message.jobId, ...outcome };
  }

  private handleAction(message: ApiDelegateJobRequest): ApiDelegateJobOutcome {
    const digest = createHash("sha256").update(message.jobId).digest("hex");
    const active = this.running.get(digest);
    if (active !== undefined) {
      if (message.action === "cancel") active.controller.abort();
      return { state: "running" };
    }
    const [prior] = this.db.prepare("SELECT finishedAt, outcome FROM jobs WHERE digest = ?").all(digest) as Receipt[];
    if (prior !== undefined) {
      if (prior.outcome === null || prior.finishedAt === null || prior.finishedAt <= this.now() - KEEP_MS) return unknown;
      return JSON.parse(prior.outcome) as RetainedOutcome;
    }
    if (message.action === "status") return unknown;
    if (this.draining) return { state: "unknown", error: "hub_unavailable" };
    if (this.storageFailed) return { state: "failed", error: "job_storage_unavailable" };
    if (this.receipts >= MAX_RECEIPTS) return { state: "failed", error: "request_limit" };

    if (message.action === "cancel") {
      // 開始メッセージの到着が遅れても、先に受けた取消を守る。
      this.sweep(this.running.size + 1);
      this.db.prepare("INSERT INTO jobs(digest, finishedAt, outcome) VALUES (?, ?, ?)")
        .all(digest, Math.max(1, this.now()), JSON.stringify(cancelled));
      this.receipts++;
      return cancelled;
    }
    if (message.action !== "start") return unknown;
    if (this.running.size >= MAX_CONCURRENT) return { state: "failed", error: "busy" };
    this.sweep(this.running.size + 1);
    this.db.prepare("INSERT INTO jobs(digest) VALUES (?)").all(digest);
    this.receipts++;
    const controller = new AbortController();
    const work = Promise.resolve().then(() => this.execute(digest, message.request, controller.signal));
    this.running.set(digest, { controller, work });
    return { state: "running" };
  }

  private async execute(digest: string, request: ClaudeApiDelegateRequest, signal: AbortSignal): Promise<void> {
    let mayHaveCharged = false;
    const onGenerationStart = (): void => {
      signal.throwIfAborted();
      mayHaveCharged = true;
    };
    let outcome: RetainedOutcome;
    try {
      signal.throwIfAborted();
      const result = request.provider === "openai"
        ? await runOpenAIApiDelegate(request, signal, this.options.fetcher, join(this.directory, digest), onGenerationStart)
        : await runClaudeApiDelegate(request, signal, this.options.fetcher, undefined, onGenerationStart);
      if (result.images?.length) {
        // 結果の確定より先に原本を永続化する。サムネイル生成に失敗しても取得用パスを返す。
        for (const image of result.images) {
          if (this.closed) break;
          syncFile(image.path);
          try {
            const preview = await this.options.imageService?.makeAvailable(image.path, image.id, true);
            if (preview) {
              if (preview.thumbnail.length <= 160_000) image.thumbnail = preview.thumbnail;
              image.width = preview.width;
              image.height = preview.height;
            }
          } catch { /* 原本は取得できる。 */ }
        }
        if (!this.closed) {
          syncFile(join(this.directory, digest));
          syncFile(this.directory);
        }
      }
      outcome = { state: "succeeded", result };
    } catch (error) {
      const code = error instanceof DelegateError ? error.code : "unavailable";
      outcome = signal.aborted ? cancelled
        : mayHaveCharged && !rejectedByProvider.has(code) ? { state: "unknown", error: code }
        : { state: "failed", error: code };
    }
    try {
      if (this.closed) return;
      if (outcome.state !== "succeeded") this.removeImages(digest);
      this.finish(digest, outcome);
    } catch {
      // 受理済み ID は DB に残る。応答や保存を失った場合は課金不明のまま再実行を防ぐ。
      this.storageFailed = true;
      this.options.log?.("API ジョブの結果を記録できませんでした");
    } finally { this.running.delete(digest); }
  }

  private finish(digest: string, outcome: RetainedOutcome): void {
    const json = JSON.stringify(outcome);
    const tooLarge = Buffer.byteLength(json) > MAX_RESULT_BYTES;
    if (tooLarge) this.removeImages(digest);
    this.db.prepare("UPDATE jobs SET finishedAt = ?, outcome = ? WHERE digest = ?")
      .all(Math.max(1, this.now()), tooLarge ? JSON.stringify(unknown) : json, digest);
  }

  private removeImages(digest: string): void {
    if (!API_DELEGATE_JOB_DIGEST.test(digest)) throw new Error("invalid API job digest");
    const directory = join(this.directory, digest);
    try {
      if (fs.lstatSync(directory).isDirectory()) {
        for (const name of fs.readdirSync(directory)) {
          const imageId = API_DELEGATE_IMAGE_NAME.exec(name)?.[1];
          if (imageId) this.options.imageService?.removeAvailable(join(directory, name), imageId);
        }
      }
      fs.rmSync(directory, { recursive: true, force: true });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function syncFile(file: string): void {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
