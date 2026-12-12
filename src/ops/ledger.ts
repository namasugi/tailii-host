import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  isOpsApprovalOperation, validOpsRequestId, type OpsApplyContext, type OpsApprovalSnapshot, type OpsArgs, type OpsHandler,
  type OpsPlan, type OpsResult, type OpsTurnReader,
} from "./contract.js";
import { ensureOpsDirectory, writeOpsFile } from "./privateFiles.js";

export type OpsRecovery = (operation: string, target: OpsArgs, requestId: string) => Promise<OpsResult | undefined>;

export interface OpsApprovalOptions {
  hasApprover: () => boolean;
  reopen: (operation: string, target: OpsArgs, requestId: string) => Promise<OpsPlan | OpsResult>;
}

interface ApprovalRecord {
  digest: string;
  expiresAt: number;
  revision: number;
  summary: OpsApprovalSnapshot["summary"];
  decision?: "allow" | "deny";
  stages: { name: string; status: string; result?: OpsResult }[];
}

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
  approval?: ApprovalRecord;
}

interface Tombstone { owner: number; expired: true }

const detailRetentionMs = 30 * 24 * 60 * 60 * 1_000;
const approvalLifetimeMs = 30 * 60 * 1_000;

function succeeded(status: string): boolean {
  return status === "ok" || status === "completed" || status === "accepted";
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(ordered(value))).digest("hex");
}

export function opsArgsDigest(args: OpsArgs): string {
  return hash(args);
}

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
  private readonly approvals = new Set<string>();
  private readonly listeners = new Set<(snapshot: OpsApprovalSnapshot) => void>();
  private nextSweep = 0;

  constructor(
    private readonly directory: string,
    private readonly readTurn: OpsTurnReader,
    private readonly recover: OpsRecovery,
    private readonly now = Date.now,
    private readonly approvalOptions?: OpsApprovalOptions,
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
      this.approvals.delete(file);
      return tombstone;
    }
    if (!("expired" in record) && this.waitingForApproval(record) && this.now() >= record.approval!.expiresAt) {
      this.saveReceipt(file, record, { status: "approval_expired" });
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
      if ("expired" in current) continue;
      if (current.approval !== undefined) this.approvals.add(file);
      if (current.terminal === undefined) this.tracked.add(file);
    }
  }

  refresh(): void {
    if (this.now() >= this.nextSweep) this.sweep();
    for (const file of this.tracked) {
      if (this.checking.has(file)) continue;
      const previous = this.read(file);
      const record = previous === undefined ? undefined : this.expire(file, previous);
      if (record === undefined || "expired" in record || record.terminal !== undefined) {
        this.tracked.delete(file);
      } else if (this.waitingForApproval(record)) {
        continue;
      } else if (record.receipt === undefined && !this.active.has(file)) {
        void this.resolve(file, record, false).catch(() => { /* 参照できない間は記録を保つ。 */ });
      } else if (record.receipt?.status === "accepted") {
        void this.observe(file, record).catch(() => { /* 参照できない間は記録を保つ。 */ });
      }
    }
  }

  execute(owner: number, operation: string, args: OpsArgs, requestId: string, handler: OpsHandler): Promise<OpsResult> {
    const file = this.file(requestId);
    const digest = opsArgsDigest(args);
    const previous = this.read(file);
    if (previous !== undefined) {
      const existing = this.expire(file, previous);
      if (existing.owner !== owner) return Promise.resolve({ status: "request_id_conflict" });
      if ("expired" in existing) return Promise.resolve({ status: "request_history_expired" });
      if (existing.operation !== operation || existing.digest !== digest) return Promise.resolve({ status: "request_id_conflict" });
      if (this.waitingForApproval(existing)) return Promise.resolve(this.approvalResult(existing));
      if (existing.receipt !== undefined) return Promise.resolve(existing.receipt);
      if (this.active.has(file)) return Promise.resolve({ status: "in_progress" });
      return this.resolve(file, existing, false);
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
      const approval = (prepared as OpsPlan).approval;
      if (approval !== undefined) {
        if (this.approvalOptions?.hasApprover() !== true) return { status: "app_update_required" };
        if (record.target === undefined || !isOpsApprovalOperation(operation)) return { status: "host_error" };
        const { summary, stages = [] } = approval;
        // 保存物だけをハッシュ化して承認に結び付ける。再解決した引数は使わない。
        const expiresAt = record.acceptedAt + approvalLifetimeMs;
        record.approval = {
          summary, expiresAt, revision: 1, stages: stages.map((name) => ({ name, status: "pending" })),
          digest: hash({ requestId, operation, argsDigest: digest, target: record.target, summary, expiresAt, stages }),
        };
        this.persist(file, record);
        this.approvals.add(file);
        this.tracked.add(file);
        this.publish(record);
        return this.approvalResult(record);
      }
      writeOpsFile(file, JSON.stringify(record));
      let result: OpsResult;
      try { result = await prepared.apply(); }
      catch {
        result = await this.recover(operation, record.target ?? {}, requestId) ??
          { status: "outcome_unknown", reason: "ホストで操作が適用されたか確認できませんでした" };
      }
      return this.saveReceipt(file, record, result);
    }).finally(() => {
      if (this.active.get(file)?.result === active) this.active.delete(file);
    });
    this.active.set(file, { owner, operation, digest, result: active });
    return active;
  }

  async status(owner: number, requestId: string, lookup?: { operation: string; digest: string }): Promise<OpsResult> {
    const file = this.file(requestId);
    const previous = this.read(file);
    if (previous === undefined || previous.owner !== owner) return { status: "not_found" };
    const record = this.expire(file, previous);
    if ("expired" in record) return { status: "request_history_expired" };
    if (lookup !== undefined && (lookup.operation !== record.operation || lookup.digest !== record.digest)) {
      return { status: "request_id_conflict" };
    }
    if (this.waitingForApproval(record)) return this.approvalResult(record);
    if (record.terminal !== undefined) return record.terminal;
    if (record.receipt !== undefined) return lookup === undefined ? this.observe(file, record) : record.receipt;
    if (this.active.has(file)) return { status: "in_progress" };
    return this.resolve(file, record, lookup === undefined);
  }

  listApprovals(): OpsApprovalSnapshot[] {
    const snapshots: OpsApprovalSnapshot[] = [];
    for (const file of this.approvals) {
      const snapshot = this.readApproval(file);
      if (snapshot !== undefined) snapshots.push(snapshot);
    }
    return snapshots.sort((left, right) => right.acceptedAt - left.acceptedAt || left.requestId.localeCompare(right.requestId));
  }

  getApproval(requestId: string): OpsApprovalSnapshot | undefined {
    if (!validOpsRequestId(requestId)) return undefined;
    return this.readApproval(this.file(requestId));
  }

  subscribeApprovals(listener: (snapshot: OpsApprovalSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // The authenticated device adapter verifies the signature before invoking this method.
  // The read, deadline check, decision and durable transition all run without yielding.
  decideApproval(requestId: string, digest: string, expiresAt: number, decision: "allow" | "deny"): OpsResult {
    if (!validOpsRequestId(requestId) || (decision !== "allow" && decision !== "deny")) return { status: "invalid_arguments" };
    const file = this.file(requestId);
    const previous = this.read(file);
    if (previous === undefined) return { status: "not_found" };
    const record = this.expire(file, previous);
    if ("expired" in record || record.approval === undefined) return { status: "not_found" };
    if (record.approval.digest !== digest || record.approval.expiresAt !== expiresAt) return { status: "invalid_arguments" };
    if (!this.waitingForApproval(record)) {
      return {
        status: record.terminal?.status === "approval_expired" ? "approval_expired" : "already_decided",
        approval: this.snapshot(record),
      };
    }
    // The socket user has no decision route, and registered keys can be revoked while waiting.
    if (this.approvalOptions?.hasApprover() !== true) return { status: "app_update_required" };
    record.approval.decision = decision;
    if (decision === "deny") {
      this.saveReceipt(file, record, { status: "approval_denied" });
      return this.approvalResult(record);
    }
    // Journal the start before the operation may inspect or mutate its saved target.
    record.approval.revision++;
    this.persist(file, record);
    const result = Promise.resolve().then(() => this.applyApproval(file, record))
      .finally(() => { this.active.delete(file); });
    this.active.set(file, { owner: record.owner, operation: record.operation, digest: record.digest, result });
    void result.catch(() => { /* The recovery path will resolve the durable state. */ });
    this.publish(record);
    return this.approvalResult(record);
  }

  private readApproval(file: string): OpsApprovalSnapshot | undefined {
    const previous = this.read(file);
    if (previous === undefined) return undefined;
    const record = this.expire(file, previous);
    if ("expired" in record || record.approval === undefined) return undefined;
    return this.snapshot(record);
  }

  private waitingForApproval(record: RequestRecord): boolean {
    return record.approval !== undefined && record.approval.decision === undefined && record.terminal === undefined;
  }

  private snapshot(record: RequestRecord): OpsApprovalSnapshot {
    if (!isOpsApprovalOperation(record.operation)) throw new Error("invalid ops approval operation");
    const { digest, expiresAt, revision, summary, stages } = record.approval!;
    const latest = record.terminal ?? record.receipt;
    const status = latest?.status ?? (this.waitingForApproval(record) ? "approval_required" : "in_progress");
    // Approval rows carry operation outcomes, while turn text stays in the UID-scoped CLI.
    const result = latest === undefined ? undefined : {
      status,
      ...(typeof latest.reason === "string" && !status.startsWith("turn_") ? { reason: this.approvalReason(latest.reason) } : {}),
      ...(typeof latest.failedStage === "string" ? { failedStage: latest.failedStage } : {}),
      ...(stages.length ? { stages: stages.map(({ name, status: stageStatus, result: stageResult }) => ({
        name, status: stageStatus,
        ...(typeof stageResult?.reason === "string" ? { reason: this.approvalReason(stageResult.reason) } : {}),
      })) } : {}),
    };
    return {
      requestId: record.requestId, operation: record.operation, acceptedAt: record.acceptedAt,
      digest, expiresAt, revision, status, summary: { ...summary }, ...(result === undefined ? {} : { result }),
    };
  }

  private approvalReason(reason: string): string {
    return reason.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, " ").slice(0, 512);
  }

  private approvalResult(record: RequestRecord): OpsResult {
    const approval = this.snapshot(record);
    return { status: approval.status, approval };
  }

  private publish(record: RequestRecord): void {
    if (record.approval === undefined) return;
    for (const listener of this.listeners) {
      try { listener(this.snapshot(record)); }
      catch { /* A notification subscriber cannot change the persisted outcome. */ }
    }
  }

  private persist(file: string, record: RequestRecord): void {
    writeOpsFile(file, JSON.stringify(record));
  }

  private update(file: string, record: RequestRecord): void {
    if (record.approval !== undefined) record.approval.revision++;
    this.persist(file, record);
    this.publish(record);
  }

  private withStages(record: RequestRecord, receipt: OpsResult): OpsResult {
    const stages = record.approval?.stages;
    if (stages === undefined || stages.length === 0) return receipt;
    const failed = stages.find((stage) => !["pending", "in_progress"].includes(stage.status) && !succeeded(stage.status)) ??
      (receipt.status === "outcome_unknown" ? stages.find((stage) => stage.status === "in_progress") : undefined);
    const staleSend = record.turn && receipt.status === "target_changed";
    const partial = !staleSend && !succeeded(receipt.status) && receipt.status !== "outcome_unknown" &&
      stages.some((stage) => succeeded(stage.status));
    return {
      ...receipt, status: partial ? "partially_failed" : receipt.status, stages,
      ...(failed !== undefined ? { failedStage: failed.name } : {}),
    };
  }

  private async recoverRecord(record: RequestRecord): Promise<OpsResult | undefined> {
    const receipt = await this.recover(record.operation, record.target ?? {}, record.requestId);
    if (receipt !== undefined) return receipt;
    const stages = record.approval?.stages;
    if (stages === undefined || stages.length === 0) return undefined;
    const failed = stages.find(({ result }) => result !== undefined && !succeeded(result.status));
    if (failed !== undefined) return failed.result;
    if (stages.every(({ status }) => succeeded(status))) return stages.at(-1)?.result;
    if (!stages.some(({ status }) => status === "in_progress")) {
      const next = stages.find(({ status }) => status === "pending");
      if (next !== undefined) return {
        status: "execution_failed", failedStage: next.name, reason: "この段階の開始前にホストが停止しました",
      };
    }
    return undefined;
  }

  private async applyApproval(file: string, record: RequestRecord): Promise<OpsResult> {
    const context: OpsApplyContext = {
      stage: async (name, action) => {
        const stages = record.approval!.stages;
        const stage = stages.find((item) => item.name === name);
        if (stage === undefined || stage.status !== "pending") throw new Error("invalid ops stage");
        stage.status = "in_progress";
        this.update(file, record);
        const result = await action();
        stage.status = result.status;
        stage.result = result;
        this.update(file, record);
        return result;
      },
    };
    let result: OpsResult;
    try {
      const plan = await this.approvalOptions!.reopen(record.operation, record.target!, record.requestId);
      result = "apply" in plan && typeof plan.apply === "function" ? await plan.apply(context) : plan as OpsResult;
    } catch {
      result = await this.recoverRecord(record) ??
        { status: "outcome_unknown", reason: "ホストで操作が適用されたか確認できませんでした" };
    }
    return this.saveReceipt(file, record, result);
  }

  private saveReceipt(file: string, record: RequestRecord, receipt: OpsResult): OpsResult {
    if (record.approval !== undefined) receipt = this.withStages(record, receipt);
    record.receipt = receipt;
    if (record.turn && receipt.status === "accepted") this.tracked.add(file);
    else {
      this.tracked.delete(file);
      record.terminal = receipt;
      record.finishedAt = this.now();
    }
    this.update(file, record);
    return receipt;
  }

  private async resolve(file: string, record: RequestRecord, status: boolean): Promise<OpsResult> {
    let resolution = this.checking.get(file);
    if (resolution === undefined) {
      resolution = this.recoverRecord(record).then(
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
        record.terminal = progress;
        record.finishedAt = this.now();
        this.update(file, record);
        this.tracked.delete(file);
      }
      return progress;
    }).finally(() => this.checking.delete(file));
    this.checking.set(file, result);
    return result;
  }
}
