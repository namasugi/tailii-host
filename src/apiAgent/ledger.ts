// apiAgent/ledger.ts
// API 作業の利用額の台帳（会話ごと）。`~/.tailii/api-agent/ledger/<会話id>.json`（0600）。
//
// - 1 ターン = 1 行。ターンを始める前に `running` で書き、結果を受け取ったら概算額で `done` にする。
//   結果を受け取れなかったターン（作業プロセスの異常終了・hub の再起動）は `unconfirmed`（利用額未確認）。
//   推測で 0 円や上限額を足さない（既存の API 画面と同じ扱い）。
// - SDK の `total_cost_usd` は再開した会話では以前の分も含む累計（実測 2026-11-11）。基準は会話の
//   JSONL に SDK が書く `cost-state` 行の最後の `totalCostUSD`（中断・予算到達でも書かれる、実測）。
//   ターンの額 = 結果の累計 − 開始前の基準。累計が基準より小さい（/clear 等で数え直し）ときは結果の値そのもの。
// - キー・本文は書かない。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ApiAgentConfig } from "../protocol/messages.js";
import { parseApiAgentConfig } from "./config.js";
import { isConversationUuid } from "./workerProtocol.js";

export type ApiAgentTurnStatus = "running" | "done" | "unconfirmed";

export interface ApiAgentLedgerTurn {
  id: string;
  taskId?: string;
  startedAt: number;
  finishedAt?: number;
  status: ApiAgentTurnStatus;
  /** 概算額（USD）。done のときだけ。 */
  costUsd?: number;
  /** SDK の結果の種類（success / error_max_budget_usd / error_during_execution など）。 */
  subtype?: string;
  /** 安全確認できなかった操作がある場合の固定コード。 */
  error?: "auto_mode_unchecked" | "account_switch_required";
}

export interface ApiAgentLedger {
  conversationId: string;
  turns: ApiAgentLedgerTurn[];
  /** 古いターンを畳んだ分（行数の上限を超えたとき）。 */
  foldedUsd: number;
  foldedTurns: number;
  foldedUnconfirmed: number;
  /**
   * 最後に使った実行経路（引き継ぎ / 元へ戻す）。一覧からの開き直しはこれに従う。"terminal" に戻した会話は
   * 今までどおり端末で開く（台帳＝利用額の記録は消さない）。旧形式（欄なし）は "api"。
   */
  route?: "api" | "terminal";
  /** タスクから始めた API 作業に、会話の明示タイトルが書かれるまで使う題名。 */
  title?: string;
  /**
   * 30 分使われていなかったので hub が自動で閉じた会話の設定（docs/api-agent.md 14 節）。開き直し（一覧・再接続・
   * 送信）は、アプリが送ってきた既定の設定ではなくこの設定で続ける。開き直したら消す（以後は開いている記録が持つ）。
   * 定額プランに戻した（route を "terminal" にした）会話では使わない。
   */
  idleClosed?: ApiAgentIdleClosed;
  /** 明示終了した API 会話を CLI から同じ設定で再開するための控え。 */
  stopped?: ApiAgentIdleClosed;
}

export interface ApiAgentIdleClosed {
  /** 閉じたときのセッション名（送信が届いたときの開き直しで照合する）。 */
  session: string;
  cwd: string;
  config: ApiAgentConfig;
  closedAt: number;
}

export interface ApiAgentUsageSummary {
  totalUsd: number;
  turns: number;
  unconfirmedTurns: number;
  lastTurnUsd?: number;
}

const MAX_TURN_ROWS = 200;

export function defaultApiAgentLedgerDir(home: string = os.homedir()): string {
  return path.join(home, ".tailii", "api-agent", "ledger");
}

export function emptyLedger(conversationId: string): ApiAgentLedger {
  return { conversationId, turns: [], foldedUsd: 0, foldedTurns: 0, foldedUnconfirmed: 0 };
}

export function summarizeLedger(ledger: ApiAgentLedger): ApiAgentUsageSummary {
  let total = ledger.foldedUsd;
  let unconfirmed = ledger.foldedUnconfirmed;
  let last: number | undefined;
  for (const turn of ledger.turns) {
    if (turn.status === "done" && turn.costUsd !== undefined) { total += turn.costUsd; last = turn.costUsd; }
    else if (turn.status === "unconfirmed") unconfirmed += 1;
  }
  return {
    totalUsd: roundUsd(total),
    turns: ledger.foldedTurns + ledger.turns.length,
    unconfirmedTurns: unconfirmed,
    ...(last !== undefined ? { lastTurnUsd: roundUsd(last) } : {}),
  };
}

export function roundUsd(value: number): number { return Math.round(value * 1e6) / 1e6; }

/** ターンの額（USD）。基準不明（null）は結果の累計をそのまま使う。 */
export function turnCostFromCumulative(totalCostUsd: number, baselineUsd: number | null): number {
  if (baselineUsd === null || totalCostUsd + 1e-9 < baselineUsd) return Math.max(0, roundUsd(totalCostUsd));
  return Math.max(0, roundUsd(totalCostUsd - baselineUsd));
}

/**
 * JSONL の最後の `cost-state` の `totalCostUSD`（SDK が書く会話の累計）。無ければ 0、読めなければ null。
 * 末尾から最大 8MiB だけ読む（`cost-state` はターンの最後に書かれる）。
 */
export function readTranscriptCostBaseline(transcriptPath: string, tailBytes = 8 * 1024 * 1024): number | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - tailBytes);
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      if (!line.includes("\"cost-state\"")) continue;
      try {
        const record = JSON.parse(line) as Record<string, unknown>;
        if (record["type"] === "cost-state" && typeof record["totalCostUSD"] === "number" && Number.isFinite(record["totalCostUSD"])) {
          return record["totalCostUSD"];
        }
      } catch {
        // 途中で切れた先頭行など。
      }
    }
    return 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export class ApiAgentLedgerStore {
  private readonly unwrittenTasks = new Map<string, ApiAgentLedger>();
  private revision = 0;

  constructor(readonly directory: string = defaultApiAgentLedgerDir()) {}

  get taskSpendRevision(): number { return this.revision; }

  private fileFor(conversationId: string): string {
    if (!isConversationUuid(conversationId)) throw new Error("invalid conversation id");
    return path.join(this.directory, `${conversationId.toLowerCase()}.json`);
  }

  /** この会話に API 作業の台帳があるか（api-agent）。 */
  exists(conversationId: string): boolean {
    if (!isConversationUuid(conversationId)) return false;
    try { return fs.statSync(this.fileFor(conversationId)).isFile(); } catch { return false; }
  }

  /** 最後に使った実行経路。台帳が無ければ null（API 作業を使ったことが無い会話）。 */
  routeOf(conversationId: string): "api" | "terminal" | null {
    return this.conversationInfo(conversationId)?.route ?? null;
  }

  conversationInfo(conversationId: string): { route: "api" | "terminal"; title?: string } | null {
    if (!this.exists(conversationId)) return null;
    const { route, title } = this.load(conversationId);
    return { route: route ?? "api", title };
  }

  /** 最後に使った実行経路を記録する。"terminal" は台帳がある会話だけ書く（API を使っていない会話に台帳を作らない）。 */
  setRoute(conversationId: string, route: "api" | "terminal"): void {
    if (route === "terminal" && !this.exists(conversationId)) return;
    const ledger = this.load(conversationId);
    // 定額プランへ戻した会話は、自動終了で残した API 作業の設定で開き直さない。
    const dropIdleClosed = route === "terminal" && ledger.idleClosed !== undefined;
    if (dropIdleClosed) delete ledger.idleClosed;
    const dropStopped = route === "terminal" && ledger.stopped !== undefined;
    if (dropStopped) delete ledger.stopped;
    if (!dropIdleClosed && !dropStopped &&
      (ledger.route === route || (route === "api" && ledger.route === undefined && this.exists(conversationId)))) return;
    ledger.route = route;
    this.save(ledger);
  }

  /** 読む。前回のプロセスが `running` のまま残したターンは利用額未確認へ移す。 */
  load(conversationId: string): ApiAgentLedger {
    const pending = this.unwrittenTasks.get(conversationId);
    if (pending !== undefined) return structuredClone(pending);
    let ledger = emptyLedger(conversationId);
    try {
      const raw = JSON.parse(fs.readFileSync(this.fileFor(conversationId), "utf8")) as unknown;
      ledger = decodeLedger(raw, conversationId) ?? ledger;
    } catch {
      // 無い・壊れている → 空。
    }
    return ledger;
  }

  /** 前回のプロセスが残した `running` を `unconfirmed` にする（hub 起動後に一度だけ）。 */
  settleOrphans(ledger: ApiAgentLedger, now: number): boolean {
    let changed = false;
    for (const turn of ledger.turns) {
      if (turn.status === "running") { turn.status = "unconfirmed"; turn.finishedAt = now; changed = true; }
    }
    return changed;
  }

  save(ledger: ApiAgentLedger): void {
    fold(ledger);
    const target = this.fileFor(ledger.conversationId);
    const temporary = path.join(this.directory, `.${randomUUID()}.tmp`);
    const tracksTasks = this.unwrittenTasks.has(ledger.conversationId) || ledger.turns.some((turn) => turn.taskId !== undefined);
    if (tracksTasks) this.revision++;
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, JSON.stringify(ledger), { mode: 0o600 });
      fs.renameSync(temporary, target);
      this.unwrittenTasks.delete(ledger.conversationId);
    } catch (error) {
      if (tracksTasks) this.unwrittenTasks.set(ledger.conversationId, structuredClone(ledger));
      try { fs.rmSync(temporary, { force: true }); } catch { /* 保存失敗をそのまま返す。 */ }
      throw error;
    }
  }

  async confirmedTaskSpend(sinceMs: number, untilMs: number): Promise<number> {
    // 既存のファイルから額が抜け落ちたまま開始を許さない。保存が復旧したら同じ記録を集計に戻す。
    for (const ledger of this.unwrittenTasks.values()) this.save(ledger);
    const files = await fs.promises.readdir(this.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    let spend = 0;
    const ledgers = files.filter((file) => file.endsWith(".json") && isConversationUuid(file.slice(0, -5)));
    for (let offset = 0; offset < ledgers.length; offset += 8) {
      const amounts = await Promise.all(ledgers.slice(offset, offset + 8).map(async (file) => {
        const filename = path.join(this.directory, file);
        if ((await fs.promises.stat(filename)).mtimeMs < sinceMs) return 0;
        const ledger = decodeLedger(JSON.parse(await fs.promises.readFile(filename, "utf8")), file.slice(0, -5));
        if (ledger === null) throw new Error("invalid API usage ledger");
        return ledger.turns.reduce((sum, turn) => {
          const at = turn.finishedAt;
          return turn.taskId !== undefined && turn.status === "done" && at !== undefined && at >= sinceMs && at < untilMs
            ? sum + (turn.costUsd ?? 0) : sum;
        }, 0);
      }));
      spend += amounts.reduce((sum, amount) => sum + amount, 0);
    }
    return roundUsd(spend);
  }
}

function fold(ledger: ApiAgentLedger): void {
  // 日付変更時刻またぎや時差のあるホストでも、当日のタスク利用額を畳まない。
  const keepSince = Date.now() - 48 * 60 * 60_000;
  while (ledger.turns.length > MAX_TURN_ROWS) {
    const oldest = ledger.turns[0]!;
    if (oldest.status === "running" || (oldest.taskId !== undefined && (oldest.finishedAt ?? oldest.startedAt) >= keepSince)) break;
    ledger.turns.shift();
    ledger.foldedTurns += 1;
    if (oldest.status === "done" && oldest.costUsd !== undefined) ledger.foldedUsd = roundUsd(ledger.foldedUsd + oldest.costUsd);
    else ledger.foldedUnconfirmed += 1;
  }
}

function nonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function decodeLedger(raw: unknown, conversationId: string): ApiAgentLedger | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["conversationId"] !== conversationId || !Array.isArray(obj["turns"])) return null;
  const turns: ApiAgentLedgerTurn[] = [];
  for (const item of obj["turns"]) {
    if (typeof item !== "object" || item === null) continue;
    const turn = item as Record<string, unknown>;
    const status = turn["status"];
    if (typeof turn["id"] !== "string" || typeof turn["startedAt"] !== "number" ||
      (status !== "running" && status !== "done" && status !== "unconfirmed")) continue;
    turns.push({
      id: turn["id"], startedAt: turn["startedAt"], status,
      ...(typeof turn["taskId"] === "string" ? { taskId: turn["taskId"] } : {}),
      ...(typeof turn["finishedAt"] === "number" ? { finishedAt: turn["finishedAt"] } : {}),
      ...(status === "done" && typeof turn["costUsd"] === "number" && Number.isFinite(turn["costUsd"]) && turn["costUsd"] >= 0
        ? { costUsd: turn["costUsd"] } : {}),
      ...(typeof turn["subtype"] === "string" ? { subtype: turn["subtype"] } : {}),
      ...((turn["error"] === "auto_mode_unchecked" || turn["error"] === "account_switch_required") ? { error: turn["error"] } : {}),
    });
  }
  const idleClosed = decodeIdleClosed(obj["idleClosed"]);
  const stopped = decodeIdleClosed(obj["stopped"]);
  return {
    conversationId, turns,
    foldedUsd: nonNegative(obj["foldedUsd"]),
    foldedTurns: Math.floor(nonNegative(obj["foldedTurns"])),
    foldedUnconfirmed: Math.floor(nonNegative(obj["foldedUnconfirmed"])),
    ...(obj["route"] === "api" || obj["route"] === "terminal" ? { route: obj["route"] } : {}),
    ...(typeof obj["title"] === "string" ? { title: obj["title"] } : {}),
    ...(idleClosed !== null ? { idleClosed } : {}),
    ...(stopped !== null ? { stopped } : {}),
  };
}

function decodeIdleClosed(raw: unknown): ApiAgentIdleClosed | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const config = parseApiAgentConfig(obj["config"]);
  if (config === null || typeof obj["session"] !== "string" || typeof obj["cwd"] !== "string" ||
    typeof obj["closedAt"] !== "number") return null;
  return { session: obj["session"], cwd: obj["cwd"], config, closedAt: obj["closedAt"] };
}
