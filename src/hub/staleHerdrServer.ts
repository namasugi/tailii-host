// staleHerdrServer.ts
// Mac のデスクトップのログインが入り直されると、それより前に起動した herdr サーバーは古いログインに取り残され、
// 配下の会話がシステムサービスへ届かなくなる。起動時刻だけで停止せず、対象のログインの取り残しを
// 確認してから、健全なデスクトップ側の hub が同じ名前のサーバーを起動し直す。

import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFileActiveAsync } from "../shared/execActive.js";
import { loginSessionKind, parseConsoleLogin, parseElapsed } from "../shared/loginSession.js";
import { sleep } from "../shared/sleep.js";

export { parseConsoleLogin, parseElapsed };
import {
  defaultHerdrPath, envWithoutTmux, HERDR_DEFAULT_SESSION, HERDR_TAILII_SESSION, isValidHerdrSessionName,
} from "../backend/herdr.js";
import { isClaudeWorking, type ClaudeLiveRecord } from "../sessions/claudeLiveStatus.js";
import type { Heartbeat } from "../sessions/heartbeat.js";
import type { SessionMeta } from "../sessions/sessionMetadataStore.js";
import { parseUsageLimitWait } from "../shared/usageLimitWait.js";
import { isAgentListener, processBelongsToPane, type LocalServerProcesses } from "./localServerProcesses.js";
import { CLAUDE_WORKING_MAX_SECONDS, scheduledPending } from "./reaper.js";

export interface ProcessRow {
  pid: number;
  ppid: number;
  uid: number;
  /** 制御端末（`ttys001`。無ければ `??`）。 */
  tty: string;
  /** 起動時刻（Unix 秒）。実機では `ps lstart` で読む。 */
  startedAtSec: number;
  startStamp?: string;
  command: string;
}

/** `ps` に渡す列。`-ww` で長いコマンド行を切らない。 */
export const PROCESS_TABLE_ARGS = ["-axwwo", "pid=,ppid=,uid=,tty=,etime=,command="];
const LIVE_PROCESS_TABLE_ARGS = ["-axwwo", "pid=,ppid=,uid=,tty=,etime=,lstart=,command="];
const PROCESS_ENV = { ...process.env, LC_ALL: "C", TZ: "UTC" };

export function parseHerdrGuiAuditSession(output: string, uid: number): number | null {
  if (!output.startsWith(`gui/${uid} = {\n`) || !/^\s*type = login$/mu.test(output)) return null;
  const context = /\bsecurity context = \{([^}]+)\}/u.exec(output)?.[1];
  const asid = Number(context?.match(/\basid = (\d+)/u)?.[1]);
  const owner = Number(context?.match(/\buid = (\d+)/u)?.[1]);
  const handle = Number(output.match(/^\s*handle = (\d+)$/mu)?.[1]);
  return owner === uid && handle === asid && Number.isSafeInteger(asid) && asid > 0 ? asid : null;
}

export async function readHerdrGuiAuditSession(uid: number): Promise<number | null> {
  if (!Number.isSafeInteger(uid) || uid <= 0) return null;
  try {
    const out = await execFileActiveAsync("/bin/launchctl", ["print", `gui/${uid}`],
      { timeout: 2_000, maxBuffer: 4 * 1024 * 1024 });
    return parseHerdrGuiAuditSession(out.stdout, uid);
  } catch { return null; }
}

const witnessDir = () => path.join(os.homedir(), ".tailii", "run", "herdr-gui-servers");

async function readLiveProcesses(): Promise<ProcessRow[]> {
  const out = await execFileActiveAsync("/bin/ps", LIVE_PROCESS_TABLE_ARGS,
    { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: PROCESS_ENV });
  return parseProcessTable(out.stdout, Math.floor(Date.now() / 1000));
}

function ownedHerdrGuiProcess(rows: ProcessRow[], session: string, pid: number, uid: number, herdr: string): ProcessRow | undefined {
  const row = rows.find((candidate) => candidate.pid === pid && candidate.uid === uid);
  if (row?.startStamp === undefined || row.command !== `${herdr} --session ${session} server`) return undefined;
  const matches = findHerdrServers(rows, uid, herdr).filter((candidate) => candidate.session === session);
  return matches.length === 1 ? row : undefined;
}

export async function recordHerdrGuiServer(session: string, pid: number, auditSessionId: number): Promise<void> {
  if (!isValidHerdrSessionName(session)) return;
  const uid = process.getuid?.() ?? -1;
  const herdr = defaultHerdrPath();
  const row = ownedHerdrGuiProcess(await readLiveProcesses(), session, pid, uid, herdr);
  if (row === undefined || row.ppid !== process.pid || await loginSessionKind() !== "screen" ||
      await readHerdrGuiAuditSession(uid) !== auditSessionId) return;
  const dir = witnessDir();
  await mkdir(dir, { mode: 0o700, recursive: true });
  const target = path.join(dir, `${session}.json`);
  const temp = `${target}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify({ uid, pid, session, auditSessionId, startStamp: row.startStamp, herdr }), { mode: 0o600, flag: "wx" });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

type HerdrServerLoginState = "unrecorded" | "unconfirmed" | "current" | "lost";

async function herdrServerLoginState(server: HerdrServerProcess, uid: number, herdr: string): Promise<HerdrServerLoginState> {
  if (server.startStamp === undefined || server.command !== `${herdr} --session ${server.session} server`) return "unrecorded";
  try {
    const data = await readFile(path.join(witnessDir(), `${server.session}.json`), "utf8");
    const record = JSON.parse(data) as { uid?: unknown; pid?: unknown; session?: unknown; auditSessionId?: unknown; startStamp?: unknown; herdr?: unknown } | null;
    if (record === null || record.uid !== uid || record.pid !== server.pid || record.session !== server.session ||
        record.startStamp !== server.startStamp || record.herdr !== herdr ||
        typeof record.auditSessionId !== "number" || !Number.isSafeInteger(record.auditSessionId) || record.auditSessionId <= 0) return "unrecorded";
    const current = await readHerdrGuiAuditSession(uid);
    if (current === null) return "unconfirmed";
    if (current === record.auditSessionId) return "current";
    const target = ownedHerdrGuiProcess(await readLiveProcesses(), server.session, server.pid, uid, herdr);
    return target?.startStamp === server.startStamp ? "lost" : "unconfirmed";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "unrecorded" : "unconfirmed";
  }
}

/** {@link PROCESS_TABLE_ARGS} の出力を読む（読めない行は捨てる）。 */
export function parseProcessTable(stdout: string, nowSec: number): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (match === null) continue;
    const elapsed = parseElapsed(match[5]!);
    if (elapsed === null) continue;
    const rawCommand = match[6]!.trim();
    const stamped = /^(\w{3} +\w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(.+)$/u.exec(rawCommand);
    const stampSeconds = stamped === null ? NaN : Date.parse(stamped[1]! + " UTC") / 1000;
    rows.push({
      pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), tty: match[4]!,
      startedAtSec: Number.isFinite(stampSeconds) ? stampSeconds : nowSec - elapsed,
      ...(stamped === null ? {} : { startStamp: stamped[1]! }),
      command: stamped?.[2] ?? rawCommand,
    });
  }
  return rows;
}

/** コマンド行の先頭（実行ファイル）の名前。ログインシェルの先頭の `-` は外す。 */
function programName(command: string): string {
  return path.basename(command.split(/\s+/, 1)[0] ?? "").replace(/^-/, "");
}

/** エージェントの名前。npm で入れた CLI（`node /…/claude`）は 2 つ目の語の名前で見る。 */
function agentName(command: string): string {
  const program = programName(command);
  if (program !== "node") return program;
  return path.basename(command.split(/\s+/, 2)[1] ?? "").replace(/\.(?:c|m)?js$/, "");
}

const AGENT_PROGRAMS = new Set(["claude", "codex"]);
const SHELL_PROGRAMS = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh"]);
export const isAgentProcess = (row: ProcessRow): boolean => AGENT_PROGRAMS.has(agentName(row.command));
const isShellProcess = (row: ProcessRow): boolean => SHELL_PROGRAMS.has(programName(row.command));

type HerdrRole = { role: "server" | "client"; session: string };

/**
 * herdr のサーバー（`herdr [--session X] server`）か画面（`herdr [--session X]`・`herdr session attach X`、
 * Web クライアントのターミナルが使う `herdr --session X terminal session control`）か。
 * `herdrPath`（既定の実行ファイル）で始まる行は、パスに空白があってもその後ろを引数として読む。
 */
export function herdrRole(command: string, herdrPath?: string): HerdrRole | null {
  const tokens = herdrPath !== undefined && command.startsWith(`${herdrPath} `)
    ? ["herdr", ...command.slice(herdrPath.length + 1).trim().split(/\s+/)]
    : command.split(/\s+/);
  if (programName(tokens[0] ?? "") !== "herdr") return null;
  let session = HERDR_DEFAULT_SESSION;
  let rest = tokens.slice(1);
  if (rest[0] === "--session") {
    session = rest[1] ?? "";
    rest = rest.slice(2);
  }
  let role: HerdrRole["role"] | null = null;
  if (rest.length === 1 && rest[0] === "server") role = "server";
  else if (rest.length === 0 || (rest[0] === "terminal" && rest[1] === "session")) role = "client";
  else if (rest.length === 3 && rest[0] === "session" && rest[1] === "attach") {
    session = rest[2]!;
    role = "client";
  }
  return role === null || !isValidHerdrSessionName(session) ? null : { role, session };
}

export interface HerdrServerProcess {
  pid: number;
  session: string;
  startedAtSec: number;
  startStamp?: string;
  command?: string;
}

/**
 * タブ直下のシェルが「空き」になりうるか。対話シェル（引数がオプションだけ）は子で判断する。スクリプトや `-c` を
 * 渡されたシェルは、組み込みコマンドだけで処理していると子が無くても作業中なので、子がすべてエージェントのとき
 * （Tailii の起動ラッパー `herdr-launch-*.zsh` や `zsh -lc 'claude …'`）だけ空きにできる。
 */
function shellRunsScript(command: string): boolean {
  return command.split(/\s+/).slice(1).some((arg) => arg !== "" && (!arg.startsWith("-") || /^-\w*c\w*$/.test(arg)));
}

/** 自分の uid の herdr サーバーのプロセスを拾う。 */
export function findHerdrServers(rows: ProcessRow[], uid: number, herdrPath?: string): HerdrServerProcess[] {
  return rows.flatMap((row) => {
    if (row.uid !== uid) return [];
    const role = herdrRole(row.command, herdrPath);
    return role?.role === "server" ? [{ pid: row.pid, session: role.session, startedAtSec: row.startedAtSec,
      ...(row.startStamp === undefined ? {} : { startStamp: row.startStamp, command: row.command }) }] : [];
  });
}

export interface ServerProcessTree {
  /** 止めずに待つ理由（無ければ null）。 */
  blocker: string | null;
  /** サーバー直下のタブ（シェルやエージェント）の pid。待ち受けサーバーの持ち主の判定に使う。 */
  roots: number[];
  /** タブの中のエージェント（claude / codex）の pid。 */
  agents: ProcessRow[];
  /** タブとその中身の顔ぶれ。2 回の確認の間に変わっていたら止めない。 */
  fingerprint: string;
}

/**
 * サーバー配下のプロセスの形を見る。タブの直下はシェルかエージェントだけ、シェルの子はエージェントだけのときに
 * 止めてよい。エージェントの子（MCP・背景シェル）はここでは見ず、状態ファイルと待ち受けサーバーで見る。
 */
export function inspectServerTree(rows: ProcessRow[], server: HerdrServerProcess, herdrPath?: string): ServerProcessTree {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list === undefined) children.set(row.ppid, [row]);
    else list.push(row);
  }
  const tabs = children.get(server.pid) ?? [];
  const agents: ProcessRow[] = [];
  const members: string[] = [];
  let blocker: string | null = null;
  const serverUid = rows.find((row) => row.pid === server.pid)?.uid;
  if (rows.some((row) => {
    if (row.pid === server.pid || row.uid !== serverUid) return false;
    const role = herdrRole(row.command, herdrPath);
    return role?.role === "client" && role.session === server.session;
  })) {
    blocker = "herdr の画面がつながっている";
  }
  for (const tab of tabs) {
    members.push(`${tab.pid}`);
    if (isAgentProcess(tab)) {
      agents.push(tab);
      continue;
    }
    if (!isShellProcess(tab)) {
      blocker ??= "タブでコマンドが動いている";
      continue;
    }
    const tabChildren = children.get(tab.pid) ?? [];
    if (shellRunsScript(tab.command) && tabChildren.length === 0) blocker ??= "タブでコマンドが動いている";
    for (const child of tabChildren) {
      members.push(`${tab.pid}>${child.pid}`);
      if (isAgentProcess(child)) agents.push(child);
      else blocker ??= "タブでコマンドが動いている";
    }
  }
  return { blocker, roots: tabs.map((tab) => tab.pid), agents, fingerprint: members.sort().join(",") };
}

export interface HerdrPaneState {
  paneId?: string;
  label?: string;
  agentStatus?: string;
}

/** `herdr pane list` の JSON から、pane ID・ラベル・エージェントの状態だけを取り出す。読めなければ null。 */
export function parsePaneList(stdout: string): HerdrPaneState[] | null {
  try {
    const parsed = JSON.parse(stdout) as { result?: { panes?: unknown } } | null;
    const panes = parsed?.result?.panes;
    // 形の分からない要素（null・pane ID の無いもの）があれば、その回は判定しない（空きと取り違えない）。
    if (!Array.isArray(panes) || panes.some((pane) => typeof pane !== "object" || pane === null ||
        typeof (pane as Record<string, unknown>)["pane_id"] !== "string")) return null;
    return panes.map((pane) => {
      const record = pane as Record<string, unknown>;
      return {
        ...(typeof record["pane_id"] === "string" ? { paneId: record["pane_id"] } : {}),
        ...(typeof record["label"] === "string" ? { label: record["label"] } : {}),
        ...(typeof record["agent_status"] === "string" ? { agentStatus: record["agent_status"] } : {}),
      };
    });
  } catch {
    return null;
  }
}

export interface StaleHerdrServerDeps {
  uid: number;
  user: string;
  nowSec: () => number;
  readProcesses: () => Promise<string>;
  /** `LC_ALL=C who` の出力。 */
  readLogins: () => Promise<string>;
  /** デスクトップのログインに居るか（居なければサーバーには触らない。起こし直す側に回れないため）。 */
  isScreenLogin: () => Promise<boolean>;
  listPanes: (session: string) => Promise<string | null>;
  /** 強制復旧では、確認が通って停止を要求できれば true。実際に消えたかはサーバー一覧で確認する。 */
  stopSession: (server: HerdrServerProcess, confirm?: () => Promise<boolean>) => Promise<boolean>;
  /** 起動証跡により判定する。証跡と実体が一致するが GUI を確認できない場合は停止しない。 */
  serverLoginState?: (server: HerdrServerProcess) => Promise<HerdrServerLoginState>;
  startSession?: (session: string) => Promise<boolean>;
  isShuttingDown?: () => boolean;
  /** そのサーバーのタブに入っている Tailii の会話の名前（ラベルと、記録した pane ID から引く）。 */
  conversationsIn: (session: string, panes: HerdrPaneState[]) => string[];
  /** Tailii の会話のうち止めてはいけないもの（処理中・設問・制限待ち・送信待ち・予約）の理由。無ければ null。 */
  conversationBlocker: (sessions: string[]) => Promise<string | null>;
  /** 止める直前に同期で確かめる hub の状態（処理中・送信の途中など）。無ければ null。 */
  finalBlocker: (sessions: string[]) => string | null;
  /** 既定の herdr の実行ファイル（パスに空白があっても見分ける）。 */
  herdrPath?: string;
  /** Claude の背景作業（状態ファイル）がある理由。無ければ null。 */
  agentBlocker: (agents: ProcessRow[]) => Promise<string | null>;
  /** タブから起動した待ち受けサーバーが残っている理由。確かめられないときも理由を返す。無ければ null。 */
  localServerBlocker: (roots: number[]) => Promise<string | null>;
  log: (line: string) => void;
  /**
   * hub 自身の取り残しの判定。`bootstrapLost`（`launchctl managername` が「Could not get manager name」を返す。
   * 取り残しに特有の症状）のときはサーバーには触らず、`canReplace` が通れば `onSelfStale` を 1 度だけ呼ぶ。
   * 起動時刻だけでは判定しない（コンソールの時刻が入り直さずに新しくなる場合に、健全な hub を入れ替えない）。
   */
  self?: {
    bootstrapLost: () => Promise<boolean>;
    /** 入れ替えてよいか（ゲートウェイに引き渡せる・繰り返していない）。だめなら理由。 */
    canReplace: () => Promise<string | null>;
    onSelfStale: () => void;
  };
}

export type StaleHerdrTickResult =
  | { kind: "self-stale" }
  | { kind: "waiting"; session: string; reason: string }
  | { kind: "stopped"; session: string }
  | { kind: "restarted"; session: string }
  | { kind: "failed"; session: string };

const RETRY_AFTER_FAILURE_SEC = 600;
const RESTART_RETRY_SEC = 60;
const RECOVERY_WINDOW_SEC = 180;
const BUSY_AGENT_STATUS = new Set(["working", "blocked"]);
export const STARTUP_GRACE_SEC = 180;
export const CONFIRM_INTERVAL_SEC = 50;

/** 取り残された herdr サーバーを見張る。`tick` を定期的に呼ぶ。 */
export class StaleHerdrServerWatcher {
  private readonly failedAt = new Map<string, number>();
  private readonly restartPending = new Map<string, { server: HerdrServerProcess; retryAt: number; expiresAt: number }>();
  private readonly clearSince = new Map<number, { atSec: number; fingerprint: string }>();
  private readonly startedAtSec: number;
  private readonly lastWaitReason = new Map<number, string>();
  private runningSince: number | undefined;
  private selfStaleHandled = false;

  constructor(private readonly deps: StaleHerdrServerDeps) { this.startedAtSec = deps.nowSec(); }

  get hasPendingRecovery(): boolean {
    const now = this.deps.nowSec();
    return (this.runningSince !== undefined && now < this.runningSince + RECOVERY_WINDOW_SEC) ||
      [...this.restartPending.values()].some((pending) => now < pending.expiresAt);
  }

  async tick(): Promise<StaleHerdrTickResult[]> {
    if (this.runningSince !== undefined || this.deps.isShuttingDown?.()) return [];
    const tickStartedAt = this.deps.nowSec();
    this.runningSince = tickStartedAt;
    try {
      return await this.check(tickStartedAt);
    } catch (error) {
      this.deps.log(`取り残された herdr サーバーの確認に失敗(継続): ${String(error)}`);
      return [];
    } finally {
      this.runningSince = undefined;
    }
  }

  private async check(tickStartedAt: number): Promise<StaleHerdrTickResult[]> {
    // hub 自身の判定は ps・who に頼らない（取り残された場所でそれらが失敗しても判定できるように先に行う）。
    if (await this.selfStale()) return [{ kind: "self-stale" }];
    const { serverLoginState, startSession, isShuttingDown } = this.deps;
    for (const [session, pending] of this.restartPending) {
      if (this.deps.nowSec() >= pending.expiresAt) this.restartPending.delete(session);
    }
    const rows = await this.readRows();
    const servers = this.serversIn(rows);
    const login = await this.readConsoleLogin();
    if (login === null) return [];
    const nowSec = this.deps.nowSec();
    // who の精度は分単位。同じ分のサーバーは古い GUI ログインを確定できたときだけ対象にする。
    const candidates = servers.filter((server) => server.startedAtSec < login + 60 && server.startedAtSec <= nowSec);
    this.forgetGone(new Set(candidates.map((server) => server.pid)));
    if ((candidates.length === 0 && this.restartPending.size === 0) || !(await this.deps.isScreenLogin())) return [];
    for (const [session, failed] of this.failedAt) {
      if (nowSec - failed >= RETRY_AFTER_FAILURE_SEC) this.failedAt.delete(session);
    }
    const results: StaleHerdrTickResult[] = [];
    for (const [session, pending] of this.restartPending) {
      if (nowSec < pending.retryAt || startSession === undefined) continue;
      if (!(await this.deps.isScreenLogin()) || isShuttingDown?.()) return results;
      const sameName = (await this.readServers()).filter((other) => other.session === session);
      if (sameName.some((other) => !sameHerdrServer([other], pending.server))) {
        this.restartPending.delete(session);
        continue;
      }
      if (sameName.length > 0) continue;
      if (isShuttingDown?.()) return results;
      this.restartPending.delete(session);
      if (await startSession(session).catch(() => false)) {
        results.push(this.restarted(pending.server));
      } else {
        this.deps.log(`herdr サーバー '${session}' の再起動に失敗した`);
        results.push({ kind: "failed", session });
      }
    }
    for (const server of candidates) {
      if (isShuttingDown?.()) break;
      if (this.failedAt.has(server.session) || this.restartPending.has(server.session)) continue;
      if (!sameHerdrServer(servers, server)) {
        results.push({ kind: "waiting", session: server.session, reason: "同じ名前のサーバーが複数ある" });
        continue;
      }
      const state = await serverLoginState?.(server) ?? "unrecorded";
      if (state === "current" || state === "unconfirmed") {
        this.clearSince.delete(server.pid);
        continue;
      }
      const forced = state === "lost";
      if (!forced && server.startedAtSec >= login) continue;
      if (forced && startSession === undefined) continue;
      let idle: { fingerprint: string; conversations: string[] } | undefined;
      if (!forced) {
        const tree = inspectServerTree(rows, server, this.deps.herdrPath);
        const judged = await this.blocker(server, tree);
        const reason = judged.reason ?? this.confirm(server, tree.fingerprint, nowSec);
        if (reason !== null) {
          if (judged.reason !== null) this.clearSince.delete(server.pid);
          if (this.lastWaitReason.get(server.pid) !== reason) {
            this.lastWaitReason.set(server.pid, reason);
            this.deps.log(`herdr サーバー '${server.session}' の回復を待つ: ${reason}`);
          }
          results.push({ kind: "waiting", session: server.session, reason });
          continue;
        }
        idle = { fingerprint: tree.fingerprint, conversations: judged.conversations };
      }
      // 判定中のログアウト、同名サーバーの出現、PID の使い回しを止める直前に確かめる。
      const currentLogin = await this.readConsoleLogin();
      if (currentLogin !== login || !(await this.deps.isScreenLogin())) break;
      if (idle !== undefined && (await serverLoginState?.(server) ?? "unrecorded") !== "unrecorded") {
        this.clearSince.delete(server.pid);
        continue;
      }
      const fresh = await this.readRows();
      if (!sameHerdrServer(this.serversIn(fresh), server)) continue;
      if (idle !== undefined) {
        const freshTree = inspectServerTree(fresh, server, this.deps.herdrPath);
        const changed = freshTree.fingerprint !== idle.fingerprint ? "顔ぶれが変わった" : freshTree.blocker;
        const finalReason = changed ?? this.deps.finalBlocker(idle.conversations);
        if (finalReason !== null) {
          this.clearSince.delete(server.pid);
          results.push({ kind: "waiting", session: server.session, reason: finalReason });
          continue;
        }
      }
      const confirm = forced ? async () => await serverLoginState?.(server) === "lost" &&
        await this.readConsoleLogin() === login && await this.deps.isScreenLogin() && !isShuttingDown?.() : undefined;
      if (confirm !== undefined && !(await confirm())) continue;
      if (isShuttingDown?.()) break;
      this.clearSince.delete(server.pid);
      this.failedAt.set(server.session, this.deps.nowSec());
      const stopped = await this.deps.stopSession(server, confirm);
      if (stopped && !forced) {
        this.failedAt.delete(server.session);
        this.lastWaitReason.delete(server.pid);
        this.deps.log(`audit stale_herdr_server_stopped session=${server.session} pid=${server.pid}`);
        results.push({ kind: "stopped", session: server.session });
        continue;
      }
      if (stopped && startSession !== undefined) {
        const stoppedAt = this.deps.nowSec();
        this.restartPending.set(server.session, {
          server,
          retryAt: tickStartedAt + RESTART_RETRY_SEC,
          expiresAt: stoppedAt + RECOVERY_WINDOW_SEC,
        });
        const canStart = await this.deps.isScreenLogin() &&
          !(await this.readServers()).some((other) => other.session === server.session) && !isShuttingDown?.();
        if (canStart && await startSession(server.session).catch(() => false)) {
          results.push(this.restarted(server));
          continue;
        }
      }
      this.deps.log(`herdr サーバー '${server.session}' を再起動できなかった`);
      results.push({ kind: "failed", session: server.session });
    }
    return results;
  }

  private restarted(server: HerdrServerProcess): StaleHerdrTickResult {
    this.failedAt.delete(server.session);
    this.restartPending.delete(server.session);
    this.lastWaitReason.delete(server.pid);
    this.deps.log(`audit stale_herdr_server_restarted session=${server.session} pid=${server.pid}`);
    return { kind: "restarted", session: server.session };
  }

  private async readConsoleLogin(): Promise<number | null> {
    return parseConsoleLogin(await this.deps.readLogins(), this.deps.user, this.deps.nowSec());
  }

  private async readServers(): Promise<HerdrServerProcess[]> {
    return this.serversIn(await this.readRows());
  }

  private async readRows(): Promise<ProcessRow[]> {
    const stdout = await this.deps.readProcesses();
    return parseProcessTable(stdout, this.deps.nowSec());
  }

  private serversIn(rows: ProcessRow[]): HerdrServerProcess[] {
    return findHerdrServers(rows, this.deps.uid, this.deps.herdrPath);
  }
  /** hub 自身の取り残し。入れ替えを頼んだ（または頼めずに止まっている）間は true。 */
  private async selfStale(): Promise<boolean> {
    const self = this.deps.self;
    if (self === undefined) return false;
    if (this.selfStaleHandled) return true;
    if (!(await self.bootstrapLost())) return false;
    // 引き渡せないのに終えると、次の hub も同じ場所で起動して終了と起動を繰り返し、常駐する hub が居なくなる。
    const refused = await self.canReplace();
    if (refused !== null) {
      if (this.lastWaitReason.get(-1) !== refused) {
        this.lastWaitReason.set(-1, refused);
        this.deps.log(`hub はデスクトップのログインの外に取り残されているが、入れ替えない（${refused}）`);
      }
      return true;
    }
    this.selfStaleHandled = true;
    this.deps.log("hub はデスクトップのログインの外に取り残されている → 入れ替える");
    self.onSelfStale();
    return true;
  }

  /** 止めない理由と、そのサーバーのタブにいる会話。遅い読み取り（lsof）を先に、hub の状態を後に見る。 */
  private async blocker(
    server: HerdrServerProcess, tree: ServerProcessTree,
  ): Promise<{ reason: string | null; conversations: string[] }> {
    const none: string[] = [];
    if (tree.blocker !== null) return { reason: tree.blocker, conversations: none };
    const slow = await this.deps.localServerBlocker(tree.roots) ?? await this.deps.agentBlocker(tree.agents);
    if (slow !== null) return { reason: slow, conversations: none };
    const stdout = await this.deps.listPanes(server.session);
    const panes = stdout === null ? null : parsePaneList(stdout);
    if (panes === null) return { reason: "タブの一覧を読めない", conversations: none };
    if (panes.some((pane) => pane.agentStatus !== undefined && BUSY_AGENT_STATUS.has(pane.agentStatus))) {
      return { reason: "作業中のエージェントがいる", conversations: none };
    }
    const conversations = this.deps.conversationsIn(server.session, panes);
    return { reason: await this.deps.conversationBlocker(conversations), conversations };
  }

  /**
   * 空いていたときの確かめ。起動直後の猶予の間と、空いてから 1 回目は待つ（理由を返す）。顔ぶれが変わらずに
   * {@link CONFIRM_INTERVAL_SEC} 以上たって 2 回目も空いていたら null（止めてよい）。
   */
  private confirm(server: HerdrServerProcess, fingerprint: string, nowSec: number): string | null {
    if (nowSec - this.startedAtSec < STARTUP_GRACE_SEC) return "hub の起動直後の";
    const previous = this.clearSince.get(server.pid);
    if (previous === undefined || previous.fingerprint !== fingerprint) {
      this.clearSince.set(server.pid, { atSec: nowSec, fingerprint });
      return "空いていることを確かめている";
    }
    return nowSec - previous.atSec >= CONFIRM_INTERVAL_SEC ? null : "空いていることを確かめている";
  }

  private forgetGone(present: Set<number>): void {
    for (const map of [this.lastWaitReason, this.clearSince]) {
      for (const pid of map.keys()) {
        if (pid >= 0 && !present.has(pid)) map.delete(pid);
      }
    }
  }
}

export function sameHerdrServer(servers: HerdrServerProcess[], target: HerdrServerProcess): boolean {
  const matches = servers.filter((server) => server.session === target.session);
  const [server] = matches;
  return matches.length === 1 && server !== undefined && server.pid === target.pid &&
    (target.startStamp === undefined ? server.startedAtSec === target.startedAtSec :
      server.startStamp === target.startStamp && server.command === target.command);
}

/** 実際の Mac で動かすときの依存（会話・背景作業・待ち受けサーバーの判定は hub から渡す）。 */
export function defaultStaleHerdrServerDeps(options: Pick<StaleHerdrServerDeps,
  "isScreenLogin" | "conversationsIn" | "conversationBlocker" | "finalBlocker" | "agentBlocker" | "localServerBlocker" |
  "log" | "self" | "startSession" | "serverLoginState" | "isShuttingDown">,
): StaleHerdrServerDeps {
  const herdr = defaultHerdrPath();
  const env = envWithoutTmux(process.env);
  let user = "";
  try { user = os.userInfo().username; }
  catch { /* 名前解決を失った hub でも、自身の取り残し確認は続ける。 */ }
  return {
    serverLoginState: (server) => herdrServerLoginState(server, process.getuid?.() ?? -1, herdr),
    ...options,
    herdrPath: herdr,
    uid: process.getuid?.() ?? -1,
    user,
    nowSec: () => Math.floor(Date.now() / 1000),
    readProcesses: async () =>
      (await execFileActiveAsync("/bin/ps", LIVE_PROCESS_TABLE_ARGS,
        { timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: PROCESS_ENV })).stdout,
    readLogins: async () =>
      (await execFileActiveAsync("/usr/bin/who", [], { timeout: 5_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } })).stdout,
    listPanes: async (session) => {
      try {
        return (await execFileActiveAsync(herdr, ["--session", session, "pane", "list"], { timeout: 5_000, env })).stdout;
      } catch {
        return null;
      }
    },
    stopSession: async (server, confirm) => {
      try {
        if (confirm !== undefined && (!path.isAbsolute(herdr) || !Number.isSafeInteger(server.pid) || server.pid <= 1 ||
            server.startStamp === undefined || server.command !== `${herdr} --session ${server.session} server` || !(await confirm()))) return false;
        const rows = await readLiveProcesses();
        if (!sameHerdrServer(findHerdrServers(rows, process.getuid?.() ?? -1, herdr), server) || options.isShuttingDown?.()) return false;
        if (confirm === undefined) {
          await execFileActiveAsync(herdr, ["session", "stop", server.session], { timeout: 15_000, env });
          return true;
        }
        // 名前ではなく確認済みのプロセスに herdr の正常終了を要求する。待ち時間を過ぎても、起動はしない。
        process.kill(server.pid, "SIGINT");
        const deadline = performance.now() + 5_000;
        while (performance.now() < deadline && !options.isShuttingDown?.()) {
          try { process.kill(server.pid, 0); }
          catch { break; }
          await sleep(100);
        }
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Claude の背景作業（状態ファイルの busy / shell / waiting。reaper と同じ 24 時間の上限）がある理由。 */
export async function claudeBackgroundWork(agents: ProcessRow[], options: {
  nowSec: number;
  dir: string;
  readRecord: (dir: string, pid: number) => ClaudeLiveRecord | null;
  processAlive: (pid: number, procStart: string | null) => Promise<boolean>;
}): Promise<string | null> {
  for (const agent of agents) {
    if (agentName(agent.command) !== "claude") continue;
    const record = options.readRecord(options.dir, agent.pid);
    if (record === null || !isClaudeWorking(record.status) || record.statusSinceMs === null) continue;
    if (!(await options.processAlive(agent.pid, record.procStart))) continue;
    const age = options.nowSec - record.statusSinceMs / 1_000;
    if (age > -300 && age < CLAUDE_WORKING_MAX_SECONDS) return `Claude(pid=${agent.pid}) の背景作業(${record.status})が残っている`;
  }
  return null;
}

/** タブ（の子孫・同じ端末）から起動した待ち受けサーバーがある理由。確かめられないときも待つ。 */
export function ownedLocalServer(roots: number[], servers: LocalServerProcesses | null): string | null {
  if (servers === null) return "待ち受けサーバーを確かめられない";
  const candidates = servers.servers.filter((server) => !isAgentListener(server.command));
  if (candidates.length === 0) return null;
  if (servers.parents === null || roots.length === 0) return "待ち受けサーバーの持ち主を確かめられない";
  for (const server of candidates) {
    const owned = processBelongsToPane(server.pid, roots, servers.parents, servers.terminals);
    if (owned === null) return "待ち受けサーバーの持ち主を確かめられない";
    if (owned) return `タブから起動したサーバー(pid=${server.pid})が動いている`;
  }
  return null;
}

/**
 * サーバーのタブに入っている Tailii の会話。ラベルが記録のある会話名のタブと、記録した pane ID が一致するタブ
 * （記録の herdr セッションが同じもの。記録が無い古い会話は `tailii`）。
 */
export function conversationsInPanes(
  session: string, panes: HerdrPaneState[], metas: readonly SessionMeta[],
): string[] {
  // 利用者が自分で付けたラベルは会話ではない（記録の無い名前の画面は読めず、ずっと待つことになる）。
  const known = new Set(metas.map((meta) => meta.name));
  const names = new Set(panes.flatMap((pane) => pane.label !== undefined && known.has(pane.label) ? [pane.label] : []));
  const paneIds = new Set(panes.flatMap((pane) => pane.paneId === undefined ? [] : [pane.paneId]));
  for (const meta of metas) {
    if (meta.herdrPaneId !== undefined && paneIds.has(meta.herdrPaneId) &&
        (meta.herdrSession ?? HERDR_TAILII_SESSION) === session) names.add(meta.name);
  }
  return [...names];
}

/** 予約（`/loop`・ScheduleWakeup・CronCreate）と、タブの画面に出ている使用量制限の待ちを見る。 */
export async function scheduledOrLimitWait(sessions: string[], options: {
  nowSec: number;
  readHeartbeat: (session: string) => Heartbeat | null;
  /** 予約を作った Claude がまだ生きているか（予約はそのプロセスの中にしか無い。reaper と同じ照合）。 */
  scheduledOwnerAlive: (pid: number) => Promise<boolean>;
  agentOf: (session: string) => string;
  capturePane: (session: string) => Promise<string | null>;
}): Promise<string | null> {
  for (const session of sessions) {
    const scheduled = options.readHeartbeat(session)?.scheduled;
    if (scheduled !== undefined && scheduledPending(scheduled, options.nowSec) &&
        (scheduled.pid === undefined || await options.scheduledOwnerAlive(scheduled.pid))) {
      return `会話 ${session} に予約が残っている`;
    }
    if (options.agentOf(session) !== "claude") continue;
    const pane = await options.capturePane(session);
    if (pane === null) return `会話 ${session} の画面を読めない`;
    const wait = parseUsageLimitWait(pane);
    if (wait !== null && wait.kind !== "stopped") return `会話 ${session} が制限の解除待ちの`;
  }
  return null;
}

/** hub 自身を入れ替えてよいか。だめなら理由（終了と起動を繰り返して常駐する hub が居なくなるのを防ぐ）。 */
export async function decideHubReplacement(options: {
  /**
   * 起動したゲートウェイがまだ親として生きている hub（取り残されているならゲートウェイも同じ場所に居る。終えても
   * 同じ hub が来る）。古いゲートウェイがログアウトで終わって親を失った hub は入れ替えてよい。
   */
  launchedByLiveGateway: boolean;
  lastReplacedAtMs: number | null;
  nowMs: number;
  gatewayAlive: () => Promise<boolean>;
}): Promise<string | null> {
  if (options.launchedByLiveGateway) return "起動したゲートウェイが同じ場所で生きている";
  if (options.lastReplacedAtMs !== null && options.nowMs - options.lastReplacedAtMs >= 0 &&
      options.nowMs - options.lastReplacedAtMs < HUB_SELF_REPLACE_INTERVAL_MS) return "10 分以内に入れ替えた";
  return await options.gatewayAlive() ? null : "ゲートウェイが無い";
}

export const HUB_SELF_REPLACE_INTERVAL_MS = 10 * 60_000;
