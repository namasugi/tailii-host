import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, expect, it } from "vitest";
import { TmuxSessionManager, type TmuxCommandResult } from "../src/backend/tmux.js";
import { MAX_TERMINAL_SHELLS } from "../src/terminal/terminalHost.js";
import { newTerminalShellName } from "../src/terminal/terminalShellName.js";
import { listTmuxTerminalShells, TmuxTerminalHost } from "../src/terminal/tmuxTerminalHost.js";
import { makeTempDir, makeTempStore } from "./helpers.js";

interface FakePane { id: string; session: string; front?: boolean; cwd?: string }

let cwd: string;
let store: ReturnType<typeof makeTempStore>;
/** null はサーバーが止まっている。 */
let panes: FakePane[] | null;
let programs: Map<string, string[]>;
let version: string;
let sizing: string;
let calls: string[][];
let fail: (args: string[]) => TmuxCommandResult | undefined;

const ok = (stdout = ""): TmuxCommandResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string): TmuxCommandResult => ({ exitCode: 1, stdout: "", stderr });
const line = (pane: FakePane) => [pane.id, pane.front === false ? 0 : 1, `/dev/tty${pane.id.slice(1)}`, pane.session, pane.cwd ?? cwd].join("|");

const run = (args: string[]): Promise<TmuxCommandResult> => {
  if (args[0] === "-V") return Promise.resolve(ok(`${version}\n`));
  calls.push(args);
  const answer = (): TmuxCommandResult => {
    const option = (name: string) => args[args.indexOf(name) + 1]!;
    if (args[0] === "new-session") {
      const pane = { id: `%${(panes ??= []).length + 1}`, session: option("-s"), cwd: option("-c") };
      panes.push(pane);
      return ok(`${line(pane)}\n`);
    }
    if (panes === null) return failed("no server running on /tmp/tmux-1/default");
    switch (args[0]) {
      case "list-panes": return ok(panes.map((pane) => `${line(pane)}\n`).join(""));
      case "ls": return ok([...new Set(panes.map((pane) => pane.session))].join("\n"));
      case "display-message": return ok(`${sizing}\n`);
      case "resize-window": return ok();
      case "kill-session":
      case "kill-pane": {
        const target = option("-t");
        const at = panes.findIndex((pane) => target === pane.id || target === `=${pane.session}`);
        if (at < 0) return failed(`can't find session: ${target.slice(1)}`);
        panes.splice(at, 1);
        return ok();
      }
    }
    throw new Error(args.join(" "));
  };
  return Promise.resolve(fail(args) ?? answer());
};
const readForeground = (tty: string) => Promise.resolve(programs.get(tty) ?? ["zsh"]);
const host = () => new TmuxTerminalHost({ store, run, readForeground });

beforeEach(() => {
  cwd = fs.realpathSync(makeTempDir("tt"));
  store = makeTempStore();
  panes = [];
  programs = new Map();
  version = "tmux 3.7";
  sizing = "0|latest|80x24";
  calls = [];
  fail = () => undefined;
});

it("会話の端末を先に、このフォルダのシェルを作った順に並べる", async () => {
  store.put({ name: "web-1", cwd, createdAt: 1, tmuxPaneId: "%4" });
  const [first, second] = [newTerminalShellName(cwd), newTerminalShellName(cwd)];
  panes = [
    { id: "%10", session: second }, { id: "%3", session: "web-1" }, { id: "%4", session: "web-1", front: false },
    { id: "%9", session: first }, { id: "%2", session: newTerminalShellName(path.dirname(cwd)) }, { id: "%1", session: "web-10" },
  ];
  programs.set("/dev/tty9", ["less", "zsh"]);
  const found = await host().targets({ cwd, session: "web-1" });
  expect(found.map(({ id, kind }) => [id, kind])).toEqual([["conversation", "conversation"], [first, "shell"], [second, "shell"]]);
  expect(await found[1]!.title()).toBe("less");
  expect((await host().targets({ cwd, session: undefined })).map(({ id }) => id)).toEqual([first, second]);
  expect((await host().targets({ cwd, session: "web" })).map(({ id }) => id)).toEqual([first, second]);
});

it("控えの pane がその会話のものでなければ、いま見える pane を開く", async () => {
  // サーバーが入れ替わると、番号は別の会話で使い回される。
  store.put({ name: "web-1", cwd, createdAt: 1, tmuxPaneId: "%1" });
  panes = [{ id: "%1", session: "web-2" }, { id: "%2", session: "web-1", front: false }, { id: "%3", session: "web-1" }];
  programs.set("/dev/tty3", ["claude"]);
  const [conversation] = await host().targets({ cwd, session: "web-1" });
  expect(await conversation!.title()).toBe("claude");
});

it("サーバーが止まっていれば 1 つも無く、ほかの失敗と古い版は理由を返す", async () => {
  panes = null;
  expect(await host().targets({ cwd, session: undefined })).toEqual([]);
  expect(await listTmuxTerminalShells(run, readForeground)).toEqual([]);
  fail = () => failed("protocol version mismatch");
  await expect(host().targets({ cwd, session: undefined })).rejects.toMatchObject({ code: "backend_failed", message: expect.stringContaining("protocol version mismatch") });
  await expect(listTmuxTerminalShells(run, readForeground)).rejects.toThrow();
  fail = () => undefined;
  for (const [name, supported] of [["tmux 3.1c", false], ["tmux 2.9", false], ["tmux 3.2a", true], ["tmux next-3.8", true], ["tmux 4.0", true], ["tmux master", true]] as const) {
    version = name;
    const asked = host().targets({ cwd, session: undefined });
    if (supported) expect(await asked).toEqual([]);
    else await expect(asked).rejects.toMatchObject({ code: "unsupported" });
  }
});

it("シェルはフォルダを指定して作り、名札をセッションの名前にする", async () => {
  panes = null;
  const made = await host().createShell(cwd);
  expect(made).toMatchObject({ kind: "shell", id: expect.stringMatching(/^tailii-sh-[0-9a-f]{8}-[0-9a-f]{4}$/) });
  expect(calls.at(-1)!.filter((arg) => !arg.includes("#{")))
    .toEqual(["new-session", "-d", "-P", "-F", "-s", made.id, "-x", "120", "-y", "40", "-c", cwd]);
});

it("# を含むフォルダは、書式と読まれないようにして渡す", async () => {
  await host().createShell(cwd);
  const folder = path.join(cwd, "C#", "#{pid}");
  fs.mkdirSync(folder, { recursive: true });
  await host().createShell(folder);
  expect(calls.at(-1)!.at(-1)).toBe(path.join(cwd, "C##", "##{pid}"));
  // `[` の前の並びだけは、tmux が見た目の指定とみなして、重ねたまま残す（3.7 で実測）。
  const styled = path.join(cwd, "請求 #[2026]", "##[a#b");
  fs.mkdirSync(styled, { recursive: true });
  await host().createShell(styled);
  expect(calls.at(-1)!.at(-1)).toBe(path.join(cwd, "請求 #[2026]", "##[a##b"));
});

it("1 つのフォルダに 8 個を超えて作らず、もう無いシェルを終わらせても失敗にしない", async () => {
  const made = [];
  for (let i = 0; i < MAX_TERMINAL_SHELLS; i++) made.push(await host().createShell(cwd));
  await expect(host().createShell(cwd)).rejects.toMatchObject({ code: "shell_limit" });
  await made[0]!.end();
  await made[0]!.end();
  expect(panes).toHaveLength(MAX_TERMINAL_SHELLS - 1);
  panes = null;
  await made[1]!.end();
  panes = [{ id: "%2", session: made[1]!.id }];
  fail = (args) => args[0] === "kill-session" ? failed("permission denied") : undefined;
  await expect(made[1]!.end()).rejects.toMatchObject({ code: "backend_failed" });
  fail = (args) => args[0] === "new-session" ? failed("create session failed") : undefined;
  await expect(host().createShell(cwd)).rejects.toMatchObject({ code: "backend_failed", message: expect.stringContaining("create session failed") });
});

it("片付けのために、何か動いているシェルと待っているシェルを見分ける", async () => {
  panes = [
    { id: "%1", session: newTerminalShellName(cwd) }, { id: "%2", session: newTerminalShellName(cwd), cwd: "/tmp" }, { id: "%3", session: "web-1" },
  ];
  programs.set("/dev/tty1", ["node", "npm"]);
  const idle = (tty: string) => Promise.resolve(!programs.has(tty));
  const shells = await listTmuxTerminalShells(run, idle);
  expect(shells.map(({ cwd: at, busy }) => [at, busy])).toEqual([[cwd, true], ["/tmp", false]]);
  // 調べた後に動き始めたものは終わらせない。
  programs.set("/dev/tty2", ["vim"]);
  await shells[1]!.closeIfIdle();
  expect(panes).toHaveLength(3);
  programs.delete("/dev/tty2");
  await shells[1]!.closeIfIdle();
  expect(panes.map(({ id }) => id)).toEqual(["%1", "%3"]);
});

it("会話の端末を、だれもつないでいなければ作ったときの大きさに戻す", async () => {
  store.put({ name: "web-1", cwd, createdAt: 1, tmuxPaneId: "%1" });
  panes = [{ id: "%1", session: "web-1" }];
  await host().restoreConversationSize("web-1");
  expect(calls.at(-1)).toEqual(["resize-window", "-t", "%1", "-x", "80", "-y", "24", ";", "set-option", "-w", "-u", "-t", "%1", "window-size"]);
  // ほかの端末がつないでいる・大きさを手で決める設定・もう無い会話では、触らない。
  calls = [];
  for (const state of ["1|latest|80x24", "0|manual|80x24", "0|latest|", ""]) {
    sizing = state;
    await host().restoreConversationSize("web-1");
  }
  await host().restoreConversationSize("web-2");
  panes = null;
  await host().restoreConversationSize("web-1");
  expect(calls.some(([name]) => name === "resize-window")).toBe(false);
});

it("足したシェルは、会話の一覧に出ない", async () => {
  panes = [{ id: "%1", session: "web-1" }, { id: "%2", session: newTerminalShellName(cwd) }];
  const sessions = await new TmuxSessionManager({ runner: run, store }).list();
  expect(sessions.map(({ name }) => name)).toEqual(["web-1"]);
});
