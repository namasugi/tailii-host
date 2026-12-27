// herdrTerminalHost.ts — herdr に収容した端末を探す・作る・終わらせる。
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import {
  defaultHerdrCommandRunner,
  defaultHerdrPath,
  HERDR_TIMEOUT_EXIT_CODE,
  herdrErrorCode,
  herdrRestartNeededMessage,
  herdrSessionOfMeta,
  parseHerdrCreatedTabPaneId,
  parseHerdrPaneList,
  parseHerdrResult,
  resolveHerdrSessionPane,
  type HerdrCommandResult,
  type HerdrCommandRunner,
  type HerdrPane,
} from "../backend/herdr.js";
import { herdrSessionSocketPath } from "../backend/herdrSocket.js";
import { resolveHerdrSessionName } from "../backend/sessionBackend.js";
import { SessionMetadataStore, type SessionMeta } from "../sessions/sessionMetadataStore.js";
import { sleep } from "../shared/sleep.js";
import { HerdrTerminal, herdrChildEnv, parseHerdrForeground } from "./herdrTerminal.js";
import { describeForeground, MAX_TERMINAL_SHELLS, TerminalError, type TerminalHost, type TerminalTarget } from "./terminalHost.js";
import { CONVERSATION_TAB_ID, type TerminalSize, type TerminalTabKind } from "./terminalProtocol.js";
import { isTerminalShellName, isTerminalShellOf, newTerminalShellName } from "./terminalShellName.js";
import type { TerminalShell } from "./terminalShells.js";
import { ttyIdle, ttyOf } from "./ttyProcesses.js";

/** herdr のサーバーを起こしてから、応答を待つ上限。 */
const SERVER_START_MS = 5_000;

export interface HerdrTerminalHostOptions {
  herdrPath?: string;
  store?: SessionMetadataStore;
  /** 新しいシェルを作る herdr セッション名。設定の変更が次から効くよう、使うたびに読む。 */
  configuredSession?: () => string;
  runner?: (herdrSession: string) => HerdrCommandRunner;
  /** サーバーが止まっているときに起こす。 */
  startServer?: (herdrSession: string) => Promise<void>;
  /** 端末の大きさだけを変える。 */
  fitPane?: (herdrSession: string, paneId: string, size: TerminalSize) => Promise<void>;
  log?: (message: string) => void;
}

export class HerdrTerminalHost implements TerminalHost {
  private readonly herdrPath: string;
  private readonly store: SessionMetadataStore;
  private readonly configuredSession: () => string;
  private readonly runner: (herdrSession: string) => HerdrCommandRunner;
  private readonly startServer: (herdrSession: string) => Promise<void>;
  private readonly fitPane: (herdrSession: string, paneId: string, size: TerminalSize) => Promise<void>;

  constructor(private readonly options: HerdrTerminalHostOptions = {}) {
    this.herdrPath = options.herdrPath ?? defaultHerdrPath();
    this.store = options.store ?? new SessionMetadataStore();
    this.configuredSession = options.configuredSession ?? (() => resolveHerdrSessionName());
    this.runner = options.runner ?? ((herdrSession) => defaultHerdrCommandRunner(this.herdrPath, herdrSession));
    this.startServer = options.startServer ?? ((herdrSession) => startHerdrServer(this.herdrPath, herdrSession));
    this.fitPane = options.fitPane ?? ((herdrSession, paneId, size) => fitHerdrPane(this.herdrPath, herdrSession, paneId, size));
  }

  /** 会話が別の herdr セッションにあるときは、新しいシェルを作るほうを探せなくても開く（探せなかった理由は `missed` へ）。 */
  async targets(
    { cwd, session }: { cwd: string; session: string | undefined }, missed: (error: unknown) => void = () => {},
  ): Promise<TerminalTarget[]> {
    const meta = session === undefined ? null : this.store.get(session);
    const owned = meta?.name === session && meta?.backend === "herdr" ? meta : null;
    const configured = this.configuredSession(), needed = owned !== null ? herdrSessionOfMeta(owned) : configured;
    const found = await Promise.all([...new Set([configured, needed])].map(async (herdrSession) => {
      const panes = await listPanes(this.runner(herdrSession), herdrSession).catch((error: unknown) => {
        if (herdrSession === needed) throw error;
        missed(error);
        return [];
      });
      const conversation = owned !== null && herdrSessionOfMeta(owned) === herdrSession
        ? this.conversationPane(owned, herdrSession, panes) : null;
      return {
        conversation: conversation === null
          ? [] : [this.target(CONVERSATION_TAB_ID, "conversation", herdrSession, conversation.paneId,
            (pane) => this.conversationPane(owned!, herdrSession, [pane]) !== null)],
        shells: panes.flatMap((pane) => pane.label !== null && isTerminalShellOf(pane.label, cwd)
          ? [this.target(pane.label, "shell", herdrSession, pane.paneId)] : []),
      };
    }));
    return [...found.flatMap((each) => each.conversation), ...found.flatMap((each) => each.shells)];
  }

  async createShell(cwd: string): Promise<TerminalTarget> {
    const herdrSession = this.configuredSession();
    const run = this.runner(herdrSession);
    const panes = await this.panesOfRunningServer(herdrSession);
    if (panes.filter((pane) => pane.label !== null && isTerminalShellOf(pane.label, cwd)).length >= MAX_TERMINAL_SHELLS) {
      throw new TerminalError("shell_limit", `1 つのフォルダで開けるシェルは ${MAX_TERMINAL_SHELLS} 個までです。`);
    }
    // 置き場所の決まりは会話と同じ（同じフォルダのワークスペースへ）。会話を起動する部品は大きいので、作るときだけ読み込む。
    const { chooseHerdrWorkspace, herdrWorkspaceKey, herdrWorkspaceLabel } = await import("../commands/launch.js");
    const place = ["--cwd", cwd, "--no-focus"];
    const createWorkspace = (): Promise<HerdrCommandResult> =>
      run(["workspace", "create", ...place, "--label", herdrWorkspaceLabel(herdrWorkspaceKey(cwd))]);
    const workspaceId = chooseHerdrWorkspace({ panes, dir: cwd, herdrSession, store: this.store });
    let created = workspaceId === null
      ? await createWorkspace() : await run(["tab", "create", "--workspace", workspaceId, ...place]);
    if (created.exitCode !== 0 && workspaceId !== null && herdrErrorCode(created.stderr) === "workspace_not_found") {
      // 一覧を読んだ後に最後の pane が閉じて、ワークスペースが消えた。
      created = await createWorkspace();
    }
    const paneId = created.exitCode === 0 ? parseHerdrCreatedTabPaneId(created.stdout) : null;
    if (paneId === null) throw new TerminalError("backend_failed", `シェルを作れませんでした: ${detail(created)}`);
    const name = newTerminalShellName(cwd);
    const renamed = await run(["pane", "rename", paneId, name]);
    if (renamed.exitCode !== 0) {
      // 名札の無い端末は、二度と見つけられない。残さない。
      await run(["pane", "close", paneId]);
      throw new TerminalError("backend_failed", `シェルに名札を付けられませんでした: ${detail(renamed)}`);
    }
    return this.target(name, "shell", herdrSession, paneId);
  }

  /**
   * 会話の端末を、herdr の配置の大きさに戻す（docs/web-terminal.md 8.8）。ホストで herdr の画面を開いていなければ 120×40。
   * 開いていれば、離れたときに herdr が戻し終えているので、何も変わらない。
   */
  async restoreConversationSize(session: string): Promise<void> {
    const meta = this.store.get(session);
    if (meta?.backend !== "herdr") return;
    const herdrSession = herdrSessionOfMeta(meta);
    const run = this.runner(herdrSession);
    const pane = this.conversationPane(meta, herdrSession, await listPanes(run, herdrSession));
    if (pane === null) return;
    const size = parsePaneLayoutSize((await run(["pane", "layout", "--pane", pane.paneId])).stdout, pane.paneId);
    if (size !== null) await this.fitPane(herdrSession, pane.paneId, size);
  }

  /** シェルは名札で見分ける（`id` と同じ）。 */
  private target(id: string, kind: TerminalTabKind, herdrSession: string, paneId: string,
    owns = (pane: HerdrPane): boolean => pane.label === id): TerminalTarget {
    const run = this.runner(herdrSession);
    return {
      id,
      kind,
      attach: (size, events, take) => new HerdrTerminal({
        herdrPath: this.herdrPath, herdrSession, paneId, owns, size, events, take, run,
        ...(this.options.log !== undefined ? { log: this.options.log } : {}),
      }),
      title: async () => {
        const result = await run(["pane", "process-info", "--pane", paneId]).catch(() => null);
        return describeForeground(parseHerdrForeground(result?.stdout ?? "").names).title;
      },
      end: async () => {
        const closed = await run(["pane", "close", paneId]);
        const code = herdrErrorCode(closed.stderr);
        if (closed.exitCode !== 0 && code !== "pane_not_found") {
          throw new TerminalError("backend_failed", `シェルを終わらせられませんでした: ${detail(closed)}`);
        }
      },
    };
  }

  private conversationPane(meta: SessionMeta, herdrSession: string, panes: HerdrPane[]): HerdrPane | null {
    return resolveHerdrSessionPane(panes, meta.name, meta.herdrPaneId, (label) => this.store.get(label)?.name === label, {
      terminalId: meta.herdrTerminalId, herdrSession,
    });
  }

  private async panesOfRunningServer(herdrSession: string): Promise<HerdrPane[]> {
    const run = this.runner(herdrSession);
    let listed = await run(["pane", "list"]);
    if (listed.exitCode !== 0 && serverStopped(listed, herdrSession)) {
      await this.startServer(herdrSession);
      const deadline = Date.now() + SERVER_START_MS;
      do {
        await sleep(100);
        listed = await run(["pane", "list"]);
      } while (listed.exitCode !== 0 && Date.now() < deadline);
    }
    if (listed.exitCode !== 0) throw listFailure(listed, herdrSession);
    return parseHerdrPaneList(listed.stdout);
  }
}

/** herdr が教えてくれるのは前面のプログラムだけなので、シェルの端末をたどって調べる。 */
async function shellIdle(shellPid: number | null): Promise<boolean> {
  const tty = shellPid === null ? null : await ttyOf(shellPid);
  return tty !== null && ttyIdle(tty);
}

/** 足したシェルを、フォルダをまたいで並べる。動いていない herdr には 1 つも無い。一覧を取れなければ throw する。 */
export async function listHerdrTerminalShells(
  herdrSessions: Iterable<string>,
  runner: (herdrSession: string) => HerdrCommandRunner = (herdrSession) => defaultHerdrCommandRunner(undefined, herdrSession),
  idle: (shellPid: number | null) => Promise<boolean> = shellIdle,
): Promise<TerminalShell[]> {
  const listed = await Promise.all([...new Set(herdrSessions)].map(async (herdrSession) => {
    const run = runner(herdrSession);
    const panes = await listPanes(run, herdrSession);
    return Promise.all(panes.filter((pane) => pane.label !== null && isTerminalShellName(pane.label)).map(async (pane) => {
      const waiting = async (): Promise<boolean> =>
        idle(parseHerdrForeground((await run(["pane", "process-info", "--pane", pane.paneId])).stdout).shellPid);
      return {
        name: pane.label!, cwd: pane.cwd ?? "", busy: !await waiting(),
        closeIfIdle: async () => { if (await waiting()) await run(["pane", "close", pane.paneId]); },
      };
    }));
  }));
  return listed.flat();
}

/** サーバーが止まっていれば、端末は 1 つも無い。 */
async function listPanes(run: HerdrCommandRunner, herdrSession: string): Promise<HerdrPane[]> {
  const listed = await run(["pane", "list"]);
  if (listed.exitCode === 0) return parseHerdrPaneList(listed.stdout);
  if (serverStopped(listed, herdrSession)) return [];
  throw listFailure(listed, herdrSession);
}

/** 会話を始めるときと同じ手順で、窓を開かずにサーバーだけを起こす。 */
async function startHerdrServer(herdrPath: string, herdrSession: string): Promise<void> {
  const { ensureHerdrServerStarted } = await import("../commands/launch.js");
  await ensureHerdrServerStarted({
    herdrSession,
    herdrPath,
    spawnLocal: () => {
      const child = spawn(herdrPath, ["--session", herdrSession, "server"], { detached: true, stdio: "ignore", env: herdrChildEnv() });
      child.unref();
      return child.pid;
    },
  });
}

/** `pane layout` の、この pane の大きさ。 */
function parsePaneLayoutSize(stdout: string, paneId: string): TerminalSize | null {
  const layout = parseHerdrResult(stdout)?.["layout"] as
    { panes?: { pane_id?: unknown; rect?: { width?: unknown; height?: unknown } }[] } | undefined;
  const rect = layout?.panes?.find((pane) => pane.pane_id === paneId)?.rect;
  return typeof rect?.width === "number" && typeof rect.height === "number" ? { cols: rect.width, rows: rect.height } : null;
}

/** `control` は、標準入力が閉じていると、大きさを合わせてすぐ離れる。ほかの画面が操作していれば、何もせずに終わる。 */
function fitHerdrPane(herdrPath: string, herdrSession: string, paneId: string, { cols, rows }: TerminalSize): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(herdrPath, [
      "--session", herdrSession, "terminal", "session", "control", paneId, "--cols", String(cols), "--rows", String(rows),
    ], { env: herdrChildEnv(), stdio: "ignore", timeout: 5_000 });
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
}

/** サーバーが動いていないと分かる失敗か。時間切れや版の違いは「動いている」側に倒し、2 つ目を起こさない。 */
function serverStopped(result: HerdrCommandResult, herdrSession: string): boolean {
  const code = herdrErrorCode(result.stderr) ?? herdrErrorCode(result.stdout);
  if (code !== null) return code === "server_not_running";
  const socket = herdrSessionSocketPath(herdrSession);
  return result.exitCode !== HERDR_TIMEOUT_EXIT_CODE && socket !== null && !fs.existsSync(socket);
}

function listFailure(result: HerdrCommandResult, herdrSession: string): TerminalError {
  return new TerminalError("backend_failed", herdrErrorCode(result.stderr) === "protocol_mismatch"
    ? herdrRestartNeededMessage(herdrSession) : `端末の一覧を読めませんでした: ${detail(result)}`);
}

function detail(result: HerdrCommandResult): string {
  return (result.stderr || result.stdout).trim().slice(0, 200) || `終了コード ${result.exitCode}`;
}
