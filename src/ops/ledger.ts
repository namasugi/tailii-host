import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type OpsArgs, type OpsHandler, type OpsResult, type OpsTurnReader } from "./contract.js";
import { ensureOpsDirectory, writeOpsFile } from "./privateFiles.js";

export type OpsRecovery = (operation: string, target: OpsArgs, requestId: string) => Promise<OpsResult | undefined>;

interface RequestRecord {
  requestId: string;
  operation: string;
  digest: string;
  acceptedAt: number;
  owner: number;
  receipt?: OpsResult;
  terminal?: OpsResult;
  target?: OpsArgs;
  turn?: true;
  finishedAt?: number;
}

interface Tombstone { owner: number; expired: true }

const detailRetentionMs = 30 * 24 * 60 * 60 * 1_000;

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, item]) => [key, ordered(item)]));
  }
  return value;
}

export class OpsLedger {
  private readonly active = new Map<string, {
    owner: number; operation: string; digest: string; result: Promise<OpsResult>;
  }>();
  private readonly tracked = new Set<string>();
  private readonly checking = new Map<string, Promise<OpsResult>>();
  private nextSweep = 0;

  constructor(
    private readonly directory: string,
    private readonly readTurn: OpsTurnReader,
    private readonly recover: OpsRecovery,
    private readonly now = Date.now,
  ) {
    ensureOpsDirectory(directory);
    this.sweep();
  }

  get busy(): boolean { return this.active.size !== 0; }

  pendingWork(): Promise<OpsResult>[] { return [...this.active.values()].map(({ result }) => result); }

  private file(requestId: string): string {
    return path.join(this.directory, createHash("sha256").update(requestId).digest("hex") + ".json");
  }

  private read(file: string): RequestRecord | Tombstone | undefined {
    try { return JSON.parse(fs.readFileSync(file, "utf8")) as RequestRecord | Tombstone; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return undefined;
  }

  private expire(file: string, record: RequestRecord | Tombstone): RequestRecord | Tombstone {
    if (!("expired" in record) && record.finishedAt !== undefined && this.now() - record.finishedAt >= detailRetentionMs) {
      const tombstone = { owner: record.owner, expired: true } as const;
      writeOpsFile(file, JSON.stringify(tombstone));
      return tombstone;
    }
    return record;
  }

  private sweep(): void {
    this.nextSweep = this.now() + 60 * 60 * 1_000;
    for (const name of fs.readdirSync(this.directory)) {
      if (/^[a-f0-9]{64}\.json\.[a-f0-9]{16}\.tmp$/u.test(name)) {
        // 唯一の hub が同期で書き込む。ここに残るのは前回の終了時に残った一時ファイル。
        fs.rmSync(path.join(this.directory, name), { force: true });
        continue;
      }
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
      const file = path.join(this.directory, name);
      const record = this.read(file);
      if (record === undefined) continue;
      const current = this.expire(file, record);
      if (!("expired" in current) && current.terminal === undefined) this.tracked.add(file);
    }
  }

  refresh(): void {
    if (this.now() >= this.nextSweep) this.sweep();
    for (const file of this.tracked) {
      if (this.checking.has(file)) continue;
      const record = this.read(file);
      if (record === undefined || "expired" in record || record.terminal !== undefined) {
        this.tracked.delete(file);
      } else if (record.receipt === undefined && !this.active.has(file)) {
        void this.resolve(file, record, record.requestId, false).catch(() => { /* 参照できない間は記録を保つ。 */ });
      } else if (record.receipt?.status === "accepted") {
        void this.observe(file, record).catch(() => { /* 参照できない間は記録を保つ。 */ });
      }
    }
  }

  execute(owner: number, operation: string, args: OpsArgs, requestId: string, handler: OpsHandler): Promise<OpsResult> {
    const file = this.file(requestId);
    const digest = createHash("sha256").update(JSON.stringify(ordered(args))).digest("hex");
    const previous = this.read(file);
    if (previous !== undefined) {
      const existing = this.expire(file, previous);
      if (existing.owner !== owner) return Promise.resolve({ status: "request_id_conflict" });
      if ("expired" in existing) return Promise.resolve({ status: "request_history_expired" });
      if (existing.operation !== operation || existing.digest !== digest) return Promise.resolve({ status: "request_id_conflict" });
      if (existing.receipt !== undefined) return Promise.resolve(existing.receipt);
      if (this.active.has(file)) return Promise.resolve({ status: "in_progress" });
      return this.resolve(file, existing, requestId, false);
    }
    // preflight 自体は非同期。依頼 ID の占有は対象の解決より先に行う。
    const pending = this.active.get(file);
    if (pending !== undefined) {
      return pending.owner === owner && pending.operation === operation && pending.digest === digest
        ? pending.result : Promise.resolve({ status: "request_id_conflict" });
    }
    const active = Promise.resolve().then(async () => {
      const prepared = await handler(operation, args, requestId);
      if (!("apply" in prepared) || typeof prepared.apply !== "function") return prepared as OpsResult;
      const record: RequestRecord = {
        owner, operation, digest, requestId, acceptedAt: this.now(), target: prepared.target as OpsArgs | undefined,
        ...(prepared.turn === true ? { turn: true } : {}),
      };
      writeOpsFile(file, JSON.stringify(record));
      let result: OpsResult;
      try { result = await prepared.apply(); }
      catch {
        result = await this.recover(operation, record.target ?? {}, requestId) ??
          { status: "outcome_unknown", reason: "ホストで操作が適用されたか確認できませんでした" };
      }
      return this.saveReceipt(file, record, result);
    }).finally(() => { this.active.delete(file); });
    this.active.set(file, { owner, operation, digest, result: active });
    return active;
  }

  async status(owner: number, requestId: string): Promise<OpsResult> {
    const file = this.file(requestId);
    const previous = this.read(file);
    if (previous === undefined || previous.owner !== owner) return { status: "not_found" };
    const record = this.expire(file, previous);
    if ("expired" in record) return { status: "request_history_expired" };
    if (record.terminal !== undefined) return record.terminal;
    if (record.receipt !== undefined) return this.observe(file, record);
    if (this.active.has(file)) return { status: "in_progress" };
    return this.resolve(file, record, requestId, true);
  }

  private saveReceipt(file: string, record: RequestRecord, receipt: OpsResult): OpsResult {
    record.receipt = receipt;
    if (record.turn && receipt.status === "accepted") this.tracked.add(file);
    else {
      this.tracked.delete(file);
      record.terminal = receipt;
      record.finishedAt = this.now();
    }
    writeOpsFile(file, JSON.stringify(record));
    return receipt;
  }

  private async resolve(file: string, record: RequestRecord, requestId: string, status: boolean): Promise<OpsResult> {
    let resolution = this.checking.get(file);
    if (resolution === undefined) {
      resolution = this.recover(record.operation, record.target ?? {}, requestId).then(
        (receipt) => this.saveReceipt(file, record, receipt ?? { status: "outcome_unknown" }),
      ).finally(() => this.checking.delete(file));
      this.checking.set(file, resolution);
    }
    const receipt = await resolution;
    if (status && receipt.status === "accepted" && record.turn) {
      const latest = this.read(file);
      if (latest !== undefined && !("expired" in latest)) return latest.terminal ?? this.observe(file, latest);
    }
    return receipt;
  }

  private observe(file: string, record: RequestRecord): Promise<OpsResult> {
    const checking = this.checking.get(file);
    if (checking !== undefined) return checking;
    const receipt = record.receipt;
    if (receipt === undefined) return Promise.resolve({ status: "outcome_unknown" });
    const result = this.readTurn(receipt).then((progress) => {
      if (progress.status !== "in_progress" && progress.status !== "awaiting_input") {
        writeOpsFile(file, JSON.stringify({ ...record, terminal: progress, finishedAt: this.now() }));
        this.tracked.delete(file);
      }
      return progress;
    }).finally(() => this.checking.delete(file));
    this.checking.set(file, result);
    return result;
  }
}
