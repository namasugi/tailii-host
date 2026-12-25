import * as fs from "node:fs";
import * as path from "node:path";
import { beforeEach, expect, it } from "vitest";
import type { HerdrCommandResult } from "../src/backend/herdr.js";
import { HerdrTerminalHost, listHerdrTerminalShells } from "../src/terminal/herdrTerminalHost.js";
import { MAX_TERMINAL_SHELLS } from "../src/terminal/terminalHost.js";
import { newTerminalShellName } from "../src/terminal/terminalShellName.js";
import { makeTempDir, makeTempStore } from "./helpers.js";

interface FakePane { pane_id: string; label?: string; workspace_id?: string; cwd?: string; terminal_id?: string }

const failure = (code: string): HerdrCommandResult => ({ exitCode: 1, stdout: "", stderr: JSON.stringify({ error: { code, message: code } }) });
const success = (result: unknown): HerdrCommandResult => ({ exitCode: 0, stdout: JSON.stringify({ result }), stderr: "" });

let cwd: string;
let store: ReturnType<typeof makeTempStore>;
/** herdr セッションごとの pane。null はサーバーが止まっている。 */
let world: Map<string, FakePane[] | null>;
let programs: Map<string, string[]>;
let calls: string[];
let fail: (session: string, args: string[]) => HerdrCommandResult | undefined;

const run = (session: string) => (args: string[]): Promise<HerdrCommandResult> => {
  calls.push(`${session}: ${args.join(" ")}`);
  const failed = fail(session, args);
  if (failed !== undefined) return Promise.resolve(failed);
  const panes = world.get(session);
  if (panes === null || panes === undefined) return Promise.resolve(failure("server_not_running"));
  const option = (name: string) => args[args.indexOf(name) + 1]!;
  switch (`${args[0]} ${args[1]}`) {
    case "pane list": return Promise.resolve(success({ panes }));
    case "pane process-info":
      return Promise.resolve(success({ process_info: { shell_pid: Number(option("--pane").split("p").at(-1)), foreground_processes: (programs.get(option("--pane")) ?? ["zsh"]).map((name) => ({ name })) } }));
    case "tab create":
    case "workspace create": {
      const pane = { pane_id: `w1:p${panes.length + 1}`, workspace_id: args[0] === "tab" ? option("--workspace") : "wNew", cwd: option("--cwd") };
      panes.push(pane);
      return Promise.resolve(success({ root_pane: pane }));
    }
    case "pane rename": panes.find((pane) => pane.pane_id === args[2])!.label = args[3]!; return Promise.resolve(success({}));
    case "pane close": {
      const at = panes.findIndex((pane) => pane.pane_id === args[2]);
      if (at < 0) return Promise.resolve(failure("pane_not_found"));
      panes.splice(at, 1);
      return Promise.resolve(success({}));
    }
  }
  throw new Error(args.join(" "));
};

beforeEach(() => {
  cwd = fs.realpathSync(makeTempDir("th"));
  store = makeTempStore();
  world = new Map([["main", []]]);
  programs = new Map();
  calls = [];
  fail = () => undefined;
});

const host = (startServer = (session: string) => { world.set(session, []); return Promise.resolve(); }) =>
  new HerdrTerminalHost({ herdrPath: "/bin/herdr", store, configuredSession: () => "main", runner: run, startServer });

it("会話の端末を先に、このフォルダのシェルだけを並べる", async () => {
  store.put({ name: "web-1", cwd, createdAt: 1, backend: "herdr", herdrSession: "old", herdrPaneId: "w1:p9" });
  const here = newTerminalShellName(cwd), there = newTerminalShellName(path.dirname(cwd));
  world.set("main", [{ pane_id: "w1:p1", label: here }, { pane_id: "w1:p2", label: there }, { pane_id: "w1:p3" }]);
  world.set("old", [{ pane_id: "w1:p9", label: "web-1" }]);
  programs.set("w1:p1", ["less", "zsh"]);
  const found = await host().targets({ cwd, session: "web-1" });
  expect(found.map(({ id, kind }) => [id, kind])).toEqual([["conversation", "conversation"], [here, "shell"]]);
  expect(await found[1]!.title()).toBe("less");
  // 会話名が分からない・herdr の会話でないときは、シェルだけ。
  expect((await host().targets({ cwd, session: undefined })).map(({ id }) => id)).toEqual([here]);
  store.put({ name: "cs-2", cwd, createdAt: 1 });
  expect((await host().targets({ cwd, session: "cs-2" })).map(({ id }) => id)).toEqual([here]);
});

it("サーバーが止まっていれば 1 つも無く、ほかの失敗は理由を返す", async () => {
  world.set("main", null);
  expect(await host().targets({ cwd, session: undefined })).toEqual([]);
  fail = () => failure("protocol_mismatch");
  await expect(host().targets({ cwd, session: undefined })).rejects.toMatchObject({ code: "backend_failed" });
});

it("会話のある herdr が読めれば、新しいシェルを作る側が読めなくても開く。探せなかったことは伝える", async () => {
  store.put({ name: "web-1", cwd, createdAt: 1, backend: "herdr", herdrSession: "old", herdrPaneId: "w1:p9" });
  world.set("old", [{ pane_id: "w1:p9", label: "web-1" }]);
  fail = (session) => session === "main" ? failure("protocol_mismatch") : undefined;
  const missed: unknown[] = [];
  const found = await host().targets({ cwd, session: "web-1" }, (error) => { missed.push(error); });
  expect(found.map(({ id }) => id)).toEqual(["conversation"]);
  expect(missed).toEqual([expect.objectContaining({ code: "backend_failed" })]);
  // 会話のあるほうが読めなければ、開けない。
  fail = (session) => session === "old" ? failure("protocol_mismatch") : undefined;
  await expect(host().targets({ cwd, session: "web-1" })).rejects.toMatchObject({ code: "backend_failed" });
});

it("シェルは同じフォルダの会話と同じワークスペースに足し、名札を付ける", async () => {
  store.put({ name: "web-1", cwd, createdAt: 1, backend: "herdr", herdrSession: "main", herdrPaneId: "w1:p1" });
  world.set("main", [{ pane_id: "w1:p1", label: "web-1", workspace_id: "w7", cwd }]);
  const made = await host().createShell(cwd);
  expect(made).toMatchObject({ kind: "shell", id: expect.stringMatching(/^tailii-sh-[0-9a-f]{8}-[0-9a-f]{4}$/) });
  expect(calls.slice(1)).toEqual([`main: tab create --workspace w7 --cwd ${cwd} --no-focus`, `main: pane rename w1:p2 ${made.id}`]);
  expect((await host().targets({ cwd, session: undefined })).map(({ id }) => id)).toEqual([made.id]);
  await made.end();
  // もう無い端末を終わらせても、失敗にしない。
  await made.end();
  expect(await host().targets({ cwd, session: undefined })).toEqual([]);
});

it("置き場所が無ければワークスペースを作り、選んだ置き場所が消えていたら作り直す", async () => {
  await host().createShell(cwd);
  expect(calls[1]).toMatch(/^main: workspace create --cwd .* --no-focus --label /);
  calls = [];
  fail = (_, args) => args[0] === "tab" ? failure("workspace_not_found") : undefined;
  await host().createShell(cwd);
  expect(calls.map((call) => call.split(" ").slice(1, 3).join(" "))).toEqual(["pane list", "tab create", "workspace create", "pane rename"]);
});

it("サーバーが止まっていれば起こしてから作る", async () => {
  world.set("main", null);
  const started: string[] = [];
  const made = await host((session) => {
    started.push(session);
    setTimeout(() => world.set(session, []), 150);
    return Promise.resolve();
  }).createShell(cwd);
  expect(started).toEqual(["main"]);
  expect(world.get("main")).toEqual([expect.objectContaining({ label: made.id })]);
});

it("1 つのフォルダに 8 個を超えて作らず、名札を付けられなかった端末は残さない", async () => {
  for (let i = 0; i < MAX_TERMINAL_SHELLS; i++) await host().createShell(cwd);
  await expect(host().createShell(cwd)).rejects.toMatchObject({ code: "shell_limit" });
  world.set("main", []);
  fail = (_, args) => args[1] === "rename" ? failure("pane_not_found") : undefined;
  await expect(host().createShell(cwd)).rejects.toMatchObject({ code: "backend_failed" });
  expect(world.get("main")).toEqual([]);
});

it("片付けのために、何か動いているシェルと待っているシェルを見分ける", async () => {
  world.set("main", [
    { pane_id: "w1:p1", label: newTerminalShellName(cwd), cwd }, { pane_id: "w1:p2", label: newTerminalShellName(cwd), cwd: "/tmp" },
    { pane_id: "w1:p3", label: "web-1", cwd },
  ]);
  programs.set("w1:p1", ["node", "npm"]);
  const idle = (shellPid: number | null) => Promise.resolve(shellPid !== null && !programs.has(`w1:p${shellPid}`));
  const shells = await listHerdrTerminalShells(["main", "main"], run, idle);
  expect(shells.map(({ cwd: at, busy }) => [at, busy])).toEqual([[cwd, true], ["/tmp", false]]);
  // 調べた後に動き始めたものは終わらせない。
  programs.set("w1:p2", ["vim"]);
  await shells[1]!.closeIfIdle();
  expect(world.get("main")).toHaveLength(3);
  programs.delete("w1:p2");
  await shells[1]!.closeIfIdle();
  expect(world.get("main")!.map((pane) => pane.pane_id)).toEqual(["w1:p1", "w1:p3"]);
  fail = () => failure("protocol_mismatch");
  await expect(listHerdrTerminalShells(["main"], run)).rejects.toThrow();
});

it("会話の端末を herdr の配置の大きさに戻す。分からないときは触らない", async () => {
  store.put({ name: "web-1", cwd, createdAt: 1, backend: "herdr", herdrSession: "old", herdrPaneId: "w1:p9" });
  store.put({ name: "cs-2", cwd, createdAt: 1 });
  world.set("old", [{ pane_id: "w1:p8", label: "other" }, { pane_id: "w1:p9", label: "web-1" }]);
  const fitted: unknown[] = [];
  let panes: unknown = [{ pane_id: "w1:p8", rect: { width: 60, height: 40 } }, { pane_id: "w1:p9", rect: { width: 59, height: 40, x: 61, y: 0 } }];
  fail = (_session, args) => args[1] === "layout" ? success({ layout: { panes } }) : undefined;
  const restore = (session: string) => new HerdrTerminalHost({
    herdrPath: "/bin/herdr", store, configuredSession: () => "main", runner: run,
    fitPane: (...target) => { fitted.push(target); return Promise.resolve(); },
  }).restoreConversationSize(session);
  await restore("web-1");
  expect(calls.at(-1)).toBe("old: pane layout --pane w1:p9");
  expect(fitted).toEqual([["old", "w1:p9", { cols: 59, rows: 40 }]]);
  panes = [];
  await restore("web-1");
  world.set("old", []);
  await restore("web-1");
  world.set("old", null);
  await restore("web-1");
  await restore("cs-2");
  await restore("unknown");
  expect(fitted).toHaveLength(1);
});
