import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { isConversationUuid } from "../apiAgent/workerProtocol.js";
import { validPaneControlInput } from "../protocol.js";
import type { SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { conversationPath, findCommand } from "../shared/executablePath.js";
import { sleep } from "../shared/sleep.js";
import { parseTmuxStatus, reportedTmuxCursor, TMUX_STATUS_FORMAT } from "../terminal/tmuxScreen.js";
import { readTtyForegroundProcesses } from "../terminal/tmuxTerminal.js";
import { isTerminalShellName } from "../terminal/terminalShellName.js";
import { PANE_CONTROL_COMMAND_TIMEOUT_MS, UnsupportedPaneControlKeyError, paneControlMetadataIdentity, paneControlTmuxKeyCommand, type PaneControlCapture } from "./paneControl.js";
import { defaultTmuxPath, processTmuxCommandRunner, type TmuxCommandRunner } from "./tmux.js";

export const AGY_PANE_SERVER_ARGS = ["-L", "tailii-agy", "-f", "/dev/null"] as const;
const MAX_SESSIONS = 16;
const ownershipFields = (paneId: string) => `#{pid}|#{session_id}|${paneId}|#{pane_pid}|#{@tailii-agy-owner}`;
const OWNERSHIP_FIELDS = ownershipFields("#{pane_id}");
// Web は display-message でも照合する。右辺の '%' を時刻書式として展開させない。
const WEB_OWNERSHIP_FIELDS = ownershipFields("#{s/^.//:pane_id}");
const SAFE_FIELDS = "#{pane_dead}|#{pane_in_mode}|#{pane_current_command}|#{window_panes}|#{session_windows}";

export interface AgyPaneControlCapture extends PaneControlCapture {
  target: string;
  tmuxSession: string;
  serverArgs: typeof AGY_PANE_SERVER_ARGS;
  tmuxGuard: string;
  verifyForeground(): Promise<boolean>;
}

export class AgyPaneControlError extends Error {
  constructor(readonly code: "pane_control_agy_workdir" | "pane_control_agy_start_failed" | "pane_control_agy_terminal_limit") {
    super(code);
  }
}

export class AgyPaneControl {
  private readonly run: TmuxCommandRunner;
  private readonly foreground: typeof readTtyForegroundProcesses;
  private readonly executable: (envPath: string) => string | null;

  constructor(private readonly store: SessionMetadataStore, options: {
    runner?: TmuxCommandRunner;
    foreground?: typeof readTtyForegroundProcesses;
    executable?: (envPath: string) => string | null;
  } = {}) {
    const run = options.runner ?? processTmuxCommandRunner(defaultTmuxPath, PANE_CONTROL_COMMAND_TIMEOUT_MS, null);
    this.run = (args, input) => run([...AGY_PANE_SERVER_ARGS, ...args], input);
    this.foreground = options.foreground ?? readTtyForegroundProcesses;
    this.executable = options.executable ?? ((envPath) => findCommand("agy", envPath));
  }

  async capture(name: string, agySessionId: string, open: boolean, current = (): boolean => true): Promise<AgyPaneControlCapture | null> {
    const meta = this.store.get(name);
    if (meta?.name !== name || isTerminalShellName(name) || meta.agent !== "agy" || meta.executionRoute === "api" ||
      meta.providerSessionId !== agySessionId || agySessionId.length !== 36 || !isConversationUuid(agySessionId) || !current()) return null;

    let cwd: string;
    try {
      if (!isAbsolute(meta.cwd)) throw new Error();
      cwd = realpathSync(meta.cwd);
      if (!statSync(cwd).isDirectory() || cwd === "/" || cwd === realpathSync(homedir())) throw new Error();
    } catch {
      throw new AgyPaneControlError("pane_control_agy_workdir");
    }
    const metadata = JSON.stringify([paneControlMetadataIdentity(meta), meta.cwd]);
    const unchanged = (): boolean => {
      const latest = this.store.get(name);
      return current() && latest !== null && JSON.stringify([paneControlMetadataIdentity(latest), latest.cwd]) === metadata;
    };
    const tmuxSession = `tailii-agy-${agySessionId.toLowerCase()}`;
    const sessionTarget = `=${tmuxSession}`;
    const owner = createHash("sha256").update(JSON.stringify([agySessionId, cwd])).digest("hex");
    const read = () => this.read(tmuxSession, sessionTarget, owner, unchanged);
    if (!open) return read();

    const listed = await this.run(["list-sessions", "-F", "#{session_name}"]).catch(() => null);
    const absentServer = listed !== null && /^(?:no server running on |error connecting to .+ \(No such file or directory\))/u.test(listed.stderr);
    if (listed === null || (listed.exitCode !== 0 && !absentServer)) {
      throw new AgyPaneControlError("pane_control_agy_start_failed");
    }
    const names = listed.exitCode === 0 ? listed.stdout.trim().split("\n").filter(Boolean) : [];
    if (!names.includes(tmuxSession)) {
      if (names.length >= MAX_SESSIONS) throw new AgyPaneControlError("pane_control_agy_terminal_limit");
      const envPath = conversationPath();
      const executable = this.executable(envPath);
      if (executable === null || !isAbsolute(executable) || executable.endsWith(";")) {
        throw new AgyPaneControlError("pane_control_agy_start_failed");
      }
      if (!unchanged()) return null;
      // tmux の起動時 cwd フォールバックを使わない。固定のスクリプトへ個別 argv を渡す。
      // cwd の末尾に / を付け、tmux が引数末尾の ; をコマンド区切りとして解釈するのを防ぐ。
      const started = await this.run([
        "new-session", "-d", "-s", tmuxSession, "-x", "80", "-y", "24", "-e", `PATH=${envPath}:/usr/bin`,
        "/bin/sh", "-c", 'cd -P -- "$1" && exec "$2" --conversation "$3"', "tailii-agy", `${cwd}/`, executable, agySessionId,
        ";", "set-option", "-p", "-F", "-t", `${sessionTarget}:`, "@tailii-agy-owner", `${owner}-#{pane_pid}`,
      ]).catch(() => null);
      if (started === null || (started.exitCode !== 0 && !started.stderr.startsWith("duplicate session:"))) {
        throw new AgyPaneControlError("pane_control_agy_start_failed");
      }
    }
    // 別の接続が同じ名前を先に作った場合も、作り直さず同じ pane の起動を待つ。
    const deadline = performance.now() + 600;
    do {
      const captured = await read();
      if (captured !== null) return captured;
      await sleep(100);
    } while (performance.now() < deadline && unchanged());
    return null;
  }

  private async read(tmuxSession: string, sessionTarget: string, owner: string,
    unchanged: () => boolean): Promise<AgyPaneControlCapture | null> {
    if (!unchanged()) return null;
    const panes = await this.run(["list-panes", "-s", "-t", sessionTarget, "-F", "#{pane_id}"]);
    const target = panes.stdout.trim();
    if (panes.exitCode !== 0 || !/^%\d+$/u.test(target)) return null;
    const format = `${OWNERSHIP_FIELDS}|#{session_name}|${SAFE_FIELDS}|${TMUX_STATUS_FORMAT}`;
    const screen = await this.run(["display-message", "-p", "-t", target, format, ";", "capture-pane", "-p", "-e", "-t", target]);
    if (screen.exitCode !== 0) return null;
    const newline = screen.stdout.indexOf("\n");
    const [server, sid, pane, pid, marker, session, dead, mode, command, paneCount, windowCount, ...fields] =
      screen.stdout.slice(0, newline).split("|");
    if (newline < 0 || !/^[1-9]\d*$/u.test(server ?? "") || !/^\$\d+$/u.test(sid ?? "") ||
      pane !== target || !/^[1-9]\d*$/u.test(pid ?? "") || marker !== `${owner}-${pid}` || session !== tmuxSession ||
      dead !== "0" || mode !== "0" || command !== "agy" || paneCount !== "1" || windowCount !== "1") return null;
    const screenState = fields.join("|");
    const status = parseTmuxStatus(screenState);
    if (status === null || status.tty === "" || status.drawing || !await this.hasForeground(status.tty, Number(pid)) || !unchanged()) {
      return null;
    }
    const generation = `${server}|${sid}|${pane}|${pid}|${marker}`;
    const webGeneration = `${server}|${sid}|${pane.slice(1)}|${pid}|${marker}`;
    // tmux に打鍵と同じキュー上で所属・世代・前面・モード・サイズを再確認させる。
    const guardFields = `${OWNERSHIP_FIELDS}|${SAFE_FIELDS}|#{session_attached}|#{pane_width}|#{pane_height}`;
    const guard = `#{==:${guardFields},${generation}|0|0|agy|1|1|0|${status.cols}|${status.rows}}`;
    const perform = async (command: string, active: () => boolean, input?: { buffer: string; text: string }): Promise<boolean> => {
      if (!active() || !unchanged() || !await this.hasForeground(status.tty, Number(pid)) || !active() || !unchanged()) return false;
      const operations = ["if-shell", "-F", "-t", target, guard, `${command} ; display-message -p tailii-agy-pane-operated`];
      if (input !== undefined) {
        operations.unshift("load-buffer", "-b", input.buffer, "-", ";");
        operations.push(`delete-buffer -b ${input.buffer}`);
      }
      const outcome = await this.run(operations, input?.text);
      return outcome.exitCode === 0 && outcome.stdout.trim() === "tailii-agy-pane-operated";
    };
    const cursor = reportedTmuxCursor(screenState, status);
    return {
      ...(cursor === undefined ? {} : { cursor }),
      identity: JSON.stringify([tmuxSession, generation, status.tty]),
      screenState: JSON.stringify([status.cols, status.rows, status.cursor, status.alternate, status.extendedKeys]),
      ansi: screen.stdout.slice(newline + 1),
      target,
      tmuxSession,
      serverArgs: AGY_PANE_SERVER_ARGS,
      tmuxGuard: `#{==:${WEB_OWNERSHIP_FIELDS}|${SAFE_FIELDS},${webGeneration}|0|0|agy|1|1}`,
      verifyForeground: async () => unchanged() && await this.hasForeground(status.tty, Number(pid)) && unchanged(),
      send: async (key, active = unchanged, modifiers = 0, repeatCount) => {
        const command = paneControlTmuxKeyCommand(target, key, modifiers, status.extendedKeys, repeatCount);
        if (command === null) throw new UnsupportedPaneControlKeyError();
        return perform(command, active);
      },
      close: (active) => perform(`kill-pane -t ${target}`, active),
      input: async (text, active, typed = false) => {
        if (!active() || !unchanged() || !validPaneControlInput(text)) return false;
        const buffer = `tailii-agy-input-${randomUUID()}`;
        // 本文は stdin にだけ渡し、同じコマンドキューで転送または破棄する。
        return perform(`paste-buffer ${typed ? "" : "-p "}-d -b ${buffer} -t ${target}`, active, { buffer, text });
      },
    };
  }

  private async hasForeground(tty: string, pid: number): Promise<boolean> {
    const processes = await this.foreground(tty);
    return processes.some((process) => process.pid === pid && process.program.split("/").at(-1) === "agy");
  }
}
