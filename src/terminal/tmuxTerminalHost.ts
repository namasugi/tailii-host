// tmuxTerminalHost.ts — tmux に収容した端末を探す・作る・終わらせる。
import {
  defaultTmuxPath,
  processTmuxCommandRunner,
  tmuxServerAbsent,
  type TmuxCommandRunner,
} from "../backend/tmux.js";
import { SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { describeForeground, MAX_TERMINAL_SHELLS, TerminalError, type TerminalHost, type TerminalTarget } from "./terminalHost.js";
import { CONVERSATION_TAB_ID, type TerminalTabKind } from "./terminalProtocol.js";
import { isTerminalShellName, isTerminalShellOf, newTerminalShellName } from "./terminalShellName.js";
import type { TerminalShell } from "./terminalShells.js";
import { exactTmuxSession, TmuxControl } from "./tmuxControl.js";
import { readTtyForeground, TmuxTerminal } from "./tmuxTerminal.js";
import { ttyIdle } from "./ttyProcesses.js";

/** 見るだけの接続（`ignore-size`）と、読まない出力を止める命令が入った版。 */
const MIN_TMUX_VERSION = [3, 2] as const;
/** 足したシェルの、つなぐまでの大きさ。 */
const NEW_SHELL_SIZE = ["-x", "120", "-y", "40"];

interface TmuxPane {
  id: string;
  session: string;
  /** セッションを開いたときに見える pane。 */
  front: boolean;
  tty: string;
  cwd: string;
}

const PANE_FORMAT = "#{pane_id}|#{&&:#{window_active},#{pane_active}}|#{pane_tty}|#{session_name}|#{pane_current_path}";

export interface TmuxTerminalHostOptions {
  store?: SessionMetadataStore;
  run?: TmuxCommandRunner;
  tmuxPath?: string;
  /** 前面のプログラムの読み取り。テストでは差し替える。 */
  readForeground?: (tty: string) => Promise<string[]>;
  log?: (message: string) => void;
}

export class TmuxTerminalHost implements TerminalHost {
  private readonly store: SessionMetadataStore;
  private readonly tmuxPath: string;
  private readonly run: TmuxCommandRunner;

  constructor(private readonly options: TmuxTerminalHostOptions = {}) {
    this.store = options.store ?? new SessionMetadataStore();
    this.tmuxPath = options.tmuxPath ?? defaultTmuxPath();
    this.run = options.run ?? processTmuxCommandRunner(this.tmuxPath);
  }

  async targets({ cwd, session }: { cwd: string; session: string | undefined }): Promise<TerminalTarget[]> {
    const panes = await this.panes();
    const conversation = session === undefined ? undefined : this.conversationPane(session, panes);
    return [
      ...(conversation === undefined ? [] : [this.target(CONVERSATION_TAB_ID, "conversation", conversation)]),
      ...this.shells(cwd, panes).map((pane) => this.target(pane.session, "shell", pane)),
    ];
  }

  async createShell(cwd: string): Promise<TerminalTarget> {
    if (this.shells(cwd, await this.panes()).length >= MAX_TERMINAL_SHELLS) {
      throw new TerminalError("shell_limit", `1 つのフォルダで開けるシェルは ${MAX_TERMINAL_SHELLS} 個までです。`);
    }
    const name = newTerminalShellName(cwd);
    // フォルダは書式として読まれる。`#` を重ねないと、`C#` のようなフォルダのときにホームで開く。`[` の前の並びだけは、
    // tmux が見た目の指定とみなしてそのまま残すので、重ねない。
    const folder = cwd.replace(/#+(?![#[])/g, "$&$&");
    const made = await this.run([
      "new-session", "-d", "-P", "-F", PANE_FORMAT, "-s", name, ...NEW_SHELL_SIZE, "-c", folder,
    ]);
    const [pane] = made.exitCode === 0 ? parsePanes(made.stdout) : [];
    if (pane === undefined) throw new TerminalError("backend_failed", `シェルを作れませんでした: ${detail(made)}`);
    return this.target(name, "shell", pane);
  }

  /**
   * 会話の端末を、tmux が新しく作るときの大きさに戻す（docs/web-terminal.md 8.8）。ほかの端末がつないでいれば、
   * 離れたときに tmux がその大きさに合わせているので、何もしない。
   */
  async restoreConversationSize(session: string): Promise<void> {
    const pane = this.conversationPane(session, await this.panes());
    if (pane === undefined) return;
    const asked = await this.run(["display-message", "-p", "-t", pane.id, "#{session_attached}|#{window-size}|#{default-size}"]);
    const [attached, sizing, size] = asked.stdout.trim().split("|");
    const [, cols, rows] = /^(\d+)x(\d+)$/.exec(size ?? "") ?? [];
    if (attached !== "0" || sizing === "manual" || cols === undefined || rows === undefined) return;
    // `resize-window` は、大きさを手で決める設定に変える。残すと、次につないだ端末に合わなくなる。
    await this.run(["resize-window", "-t", pane.id, "-x", cols, "-y", rows, ";", "set-option", "-w", "-u", "-t", pane.id, "window-size"]);
  }

  private target(id: string, kind: TerminalTabKind, pane: TmuxPane): TerminalTarget {
    const { log, readForeground = readTtyForeground } = this.options;
    return {
      id,
      kind,
      attach: (size, events, take) => new TmuxTerminal({
        session: pane.session, paneId: pane.id, size, events, take, conversation: kind === "conversation",
        connect: (listener) => new TmuxControl(pane.session, listener, this.tmuxPath), run: this.run, readForeground,
        ...(log !== undefined ? { log } : {}),
      }),
      title: async () => describeForeground(await readForeground(pane.tty)).title,
      end: async () => {
        const closed = await this.run(["kill-session", "-t", exactTmuxSession(pane.session)]);
        if (closed.exitCode !== 0 && !tmuxServerAbsent(closed.stderr) && !closed.stderr.includes("can't find session")) {
          throw new TerminalError("backend_failed", `シェルを終わらせられませんでした: ${detail(closed)}`);
        }
      },
    };
  }

  /** 控えの pane が、今もその会話のセッションにあればそれを使う（番号は、サーバーが入れ替わると使い回される）。 */
  private conversationPane(session: string, panes: TmuxPane[]): TmuxPane | undefined {
    const own = panes.filter((pane) => pane.session === session), recorded = this.store.get(session)?.tmuxPaneId;
    return own.find((pane) => pane.id === recorded) ?? own.find((pane) => pane.front);
  }

  private shells(cwd: string, panes: TmuxPane[]): TmuxPane[] {
    return panes.filter((pane) => pane.front && isTerminalShellOf(pane.session, cwd));
  }

  private async panes(): Promise<TmuxPane[]> {
    const [version, panes] = await Promise.all([this.run(["-V"]), listPanes(this.run)]);
    const [, major, minor] = /(\d+)\.(\d+)/.exec(version.stdout)?.map(Number) ?? [];
    if (major !== undefined && minor !== undefined
      && (major < MIN_TMUX_VERSION[0] || (major === MIN_TMUX_VERSION[0] && minor < MIN_TMUX_VERSION[1]))) {
      throw new TerminalError("unsupported", `tmux ${MIN_TMUX_VERSION.join(".")} 以降が必要です（今は ${version.stdout.trim()}）。`);
    }
    return panes;
  }
}

/** 足したシェルを、フォルダをまたいで並べる。サーバーが動いていなければ 1 つも無い。一覧を取れなければ throw する。 */
export async function listTmuxTerminalShells(
  run: TmuxCommandRunner = processTmuxCommandRunner(), idle: (tty: string) => Promise<boolean> = ttyIdle,
): Promise<TerminalShell[]> {
  const panes = (await listPanes(run)).filter((pane) => isTerminalShellName(pane.session));
  return Promise.all(panes.map(async (pane) => ({
    name: pane.session, cwd: pane.cwd, busy: !await idle(pane.tty),
    closeIfIdle: async () => { if (await idle(pane.tty)) await run(["kill-pane", "-t", pane.id]); },
  })));
}

/** すべての pane（セッションの作った順）。 */
async function listPanes(run: TmuxCommandRunner): Promise<TmuxPane[]> {
  const listed = await run(["list-panes", "-a", "-F", PANE_FORMAT]);
  if (listed.exitCode === 0) return parsePanes(listed.stdout);
  if (tmuxServerAbsent(listed.stdout + listed.stderr)) return [];
  throw new TerminalError("backend_failed", `端末の一覧を読めませんでした: ${detail(listed)}`);
}

function parsePanes(stdout: string): TmuxPane[] {
  const panes = stdout.split("\n").flatMap((line) => {
    const [, id, front, tty, session, cwd] = /^(%\d+)\|([01])\|([^|]*)\|([^|]*)\|(.*)$/.exec(line) ?? [];
    return id === undefined ? [] : [{ id, front: front === "1", tty: tty!, session: session!, cwd: cwd! }];
  });
  // 一覧はセッションの名前順で返る。pane の番号は、作った順に増える。
  return panes.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

function detail(result: { exitCode: number; stdout: string; stderr: string }): string {
  return (result.stderr || result.stdout).trim().slice(0, 200) || `終了コード ${result.exitCode}`;
}
