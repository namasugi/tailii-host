import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultHerdrPath } from "../src/backend/herdr.js";
import * as execActive from "../src/shared/execActive.js";
import * as loginSession from "../src/shared/loginSession.js";
import {
  claudeBackgroundWork, decideHubReplacement, HUB_SELF_REPLACE_INTERVAL_MS, conversationsInPanes, findHerdrServers, herdrRole, inspectServerTree,
  ownedLocalServer, parseConsoleLogin, parseElapsed, parseHerdrGuiAuditSession, parsePaneList, parseProcessTable, scheduledOrLimitWait,
  CONFIRM_INTERVAL_SEC, STARTUP_GRACE_SEC, StaleHerdrServerWatcher, type StaleHerdrServerDeps,
  defaultStaleHerdrServerDeps, recordHerdrGuiServer,
} from "../src/hub/staleHerdrServer.js";
import type { SessionMeta } from "../src/sessions/sessionMetadataStore.js";

const UID = 501;
// 2026-11-30 12:00:00 UTC。コンソールのログインは 10:54 UTC（`who` は TZ=UTC で読む）。
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0) / 1000;
const LOGIN = Date.UTC(2026, 10, 30, 10, 54, 0) / 1000;
const WHO = "alice            console      Nov 30 10:54 \nalice            ttys001      Nov 30 11:02 \n";

/** `ps -axwwo pid=,ppid=,uid=,tty=,etime=,command=` の 1 行。 */
function ps(pid: number, ppid: number, etime: string, command: string, options: { uid?: number; tty?: string } = {}): string {
  return `${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${String(options.uid ?? UID).padStart(5)} ` +
    `${(options.tty ?? "??").padEnd(8)} ${etime.padStart(11)} ${command}`;
}

// default サーバーは 10 日前（取り残し）、tailii は 30 分前（ログイン後）。
const BASE = [
  ps(1, 0, "10-00:00:00", "/sbin/launchd", { uid: 0 }),
  ps(500, 1, "10-00:00:00", "/Users/alice/.local/bin/herdr --session default server"),
  ps(501, 500, "02:00", "/bin/zsh -l /Users/alice/.tailii/run/herdr-launch-s-aaaa1111.zsh", { tty: "ttys010" }),
  ps(502, 501, "02:00", "claude --model claude-opus-5-5 --session-id x", { tty: "ttys010" }),
  ps(503, 500, "05:00", "-zsh", { tty: "ttys011" }),
  ps(600, 1, "30:00", "/Users/alice/.local/bin/herdr --session tailii server"),
];
const TABLE = BASE.join("\n");
const withRows = (...rows: string[]) => [...BASE, ...rows].join("\n");

const panes = (entries: { pane_id?: string; label?: string; agent_status?: string }[]) =>
  JSON.stringify({ id: "cli:pane:list", result: { panes: entries } });

function deps(overrides: Partial<StaleHerdrServerDeps> = {}) {
  const stopped: string[] = [];
  const logs: string[] = [];
  let now = NOW;
  const base: StaleHerdrServerDeps = {
    uid: UID,
    user: "alice",
    nowSec: () => now,
    readProcesses: async () => TABLE,
    readLogins: async () => WHO,
    isScreenLogin: async () => true,
    listPanes: async () => panes([{ pane_id: "w1:p1", label: "s-aaaa1111", agent_status: "idle" }, { pane_id: "w1:p2", agent_status: "unknown" }]),
    stopSession: async ({ session }) => { stopped.push(session); return true; },
    conversationsIn: (_session, list) => list.flatMap((pane) => pane.label === undefined ? [] : [pane.label]),
    conversationBlocker: async () => null,
    finalBlocker: () => null,
    agentBlocker: async () => null,
    localServerBlocker: async () => null,
    log: (line) => logs.push(line),
  };
  return {
    deps: { ...base, ...overrides }, stopped, logs,
    advance: (seconds: number) => { now += seconds; },
  };
}

/** 起動直後の猶予を過ぎてから、2 回の確認を経て止まるまで進める。 */
async function runPastConfirmation(watcher: StaleHerdrServerWatcher, advance: (seconds: number) => void) {
  advance(STARTUP_GRACE_SEC);
  const first = await watcher.tick();
  advance(CONFIRM_INTERVAL_SEC);
  return { first, second: await watcher.tick() };
}

describe("ps と who の読み取り", () => {
  it("経過時間の 3 つの形を秒にする", () => {
    expect(parseElapsed("05:07")).toBe(307);
    expect(parseElapsed("02:05:07")).toBe(7507);
    expect(parseElapsed("3-02:05:07")).toBe(3 * 86400 + 7507);
    expect(parseElapsed("abc")).toBeNull();
  });

  it("herdr のサーバーと画面だけを見分け、ほかの herdr コマンドは拾わない", () => {
    expect(herdrRole("/x/herdr --session default server")).toEqual({ role: "server", session: "default" });
    expect(herdrRole("/x/herdr server")).toEqual({ role: "server", session: "default" });
    expect(herdrRole("herdr")).toEqual({ role: "client", session: "default" });
    expect(herdrRole("/x/herdr --session tailii")).toEqual({ role: "client", session: "tailii" });
    expect(herdrRole("herdr session attach work")).toEqual({ role: "client", session: "work" });
    // Web クライアントのターミナルで開いている端末。
    expect(herdrRole("/x/herdr --session work terminal session control w1:p1 --cols 80 --rows 24")).toEqual({ role: "client", session: "work" });
    expect(herdrRole("/x/herdr server stop")).toBeNull();
    expect(herdrRole("/x/herdr --session default pane list")).toBeNull();
    expect(herdrRole("/x/not-herdr server")).toBeNull();
    // ホームに空白があっても、既定の実行ファイルで始まる行は読める。
    const spaced = "/Volumes/User Data/alice/.local/bin/herdr";
    expect(herdrRole(`${spaced} --session work server`, spaced)).toEqual({ role: "server", session: "work" });
    expect(herdrRole(`${spaced} --session work server`)).toBeNull();
  });

  it("自分の uid のサーバーの起動時刻を拾う", () => {
    const rows = parseProcessTable(withRows(ps(702, 1, "00:01", "/Users/bob/.local/bin/herdr server", { uid: 502 })), NOW);
    expect(findHerdrServers(rows, UID)).toEqual([
      { pid: 500, session: "default", startedAtSec: NOW - 864_000 },
      { pid: 600, session: "tailii", startedAtSec: NOW - 1_800 },
    ]);
    expect(rows.find((row) => row.pid === 501)?.tty).toBe("ttys010");
  });

  it("ログインの始まりは自分のコンソールの行の分の頭。無ければ null、未来なら前の年", () => {
    expect(parseConsoleLogin(WHO, "alice", NOW)).toBe(LOGIN);
    expect(parseConsoleLogin(WHO, "bob", NOW)).toBeNull();
    expect(parseConsoleLogin("alice    ttys001  Nov 30 11:02\n", "alice", NOW)).toBeNull();
    const newYear = Date.UTC(2027, 0, 1, 0, 30) / 1000;
    expect(parseConsoleLogin("alice console Dec 31 23:50\n", "alice", newYear)).toBe(Date.UTC(2026, 11, 31, 23, 50) / 1000);
  });

  it("pane list の JSON から pane ID・ラベル・状態だけを取る", () => {
    expect(parsePaneList(panes([{ pane_id: "w1:p1", label: "s-1", agent_status: "working" }, { pane_id: "w1:p2" }]))).toEqual([
      { paneId: "w1:p1", label: "s-1", agentStatus: "working" }, { paneId: "w1:p2" },
    ]);
    // 形の分からない要素があれば、その回は判定しない。
    expect(parsePaneList(JSON.stringify({ result: { panes: [null] } }))).toBeNull();
    expect(parsePaneList(panes([{ label: "s-1" }]))).toBeNull();
    expect(parsePaneList("not json")).toBeNull();
    expect(parsePaneList(JSON.stringify({ result: {} }))).toBeNull();
  });
});

describe("タブの中身", () => {
  const server = { pid: 500, session: "default", startedAtSec: 0 };
  const inspect = (...rows: string[]) => inspectServerTree(parseProcessTable(withRows(...rows), NOW), server);

  it("シェルの下にエージェントだけ・空のシェルだけなら止めてよい", () => {
    const tree = inspect();
    expect(tree.blocker).toBeNull();
    expect(tree.roots).toEqual([501, 503]);
    expect(tree.agents.map((agent) => agent.pid)).toEqual([502]);
  });

  it("同じシェルにエージェントと利用者のコマンドがあれば待つ", () => {
    expect(inspect(ps(504, 501, "01:00", "npm run dev", { tty: "ttys010" })).blocker).toBe("タブでコマンドが動いている");
  });

  it("タブの直下がシェルでもエージェントでもなければ待つ（exec vim・exec ssh）", () => {
    expect(inspect(ps(505, 500, "01:00", "vim notes.md")).blocker).toBe("タブでコマンドが動いている");
    expect(inspect(ps(505, 500, "01:00", "ssh host")).blocker).toBe("タブでコマンドが動いている");
  });

  it("エージェントの判定はコマンドの先頭だけで行う", () => {
    expect(inspect(ps(504, 503, "01:00", "tail -f /var/log/claude")).blocker).toBe("タブでコマンドが動いている");
    expect(inspect(ps(504, 503, "01:00", "/Users/alice/.local/bin/codex resume --remote x")).blocker).toBeNull();
    expect(inspect(ps(504, 503, "01:00", "node /Users/alice/.npm/bin/claude --resume x")).blocker).toBeNull();
    expect(inspect(ps(504, 503, "01:00", "node server.js")).blocker).toBe("タブでコマンドが動いている");
  });

  it("herdr の画面がつながっていれば待つ（別のセッション・別のユーザーの画面は関係ない）", () => {
    expect(inspect(ps(800, 1, "01:00", "/Users/alice/.local/bin/herdr", { tty: "ttys002" })).blocker)
      .toBe("herdr の画面がつながっている");
    expect(inspect(ps(800, 1, "01:00", "/Users/alice/.local/bin/herdr --session tailii")).blocker).toBeNull();
    expect(inspect(ps(800, 1, "01:00", "/Users/bob/.local/bin/herdr", { uid: 502 })).blocker).toBeNull();
  });

  it("スクリプトや -c を渡されたシェルは、子が無くても作業中（子がエージェントだけなら空き）", () => {
    expect(inspect(ps(505, 500, "01:00", "/bin/bash import.sh")).blocker).toBe("タブでコマンドが動いている");
    expect(inspect(ps(505, 500, "01:00", "/bin/zsh -c while true; do read x; done")).blocker).toBe("タブでコマンドが動いている");
    expect(inspect(ps(505, 500, "01:00", "/bin/zsh -lc claude"), ps(506, 505, "01:00", "claude --resume x")).blocker).toBeNull();
    expect(inspect(ps(505, 500, "01:00", "/bin/zsh -l")).blocker).toBeNull();
  });

  it("顔ぶれが変わると指紋が変わる", () => {
    expect(inspect().fingerprint).not.toBe(inspect(ps(506, 500, "00:05", "-zsh")).fingerprint);
  });
});

describe("止めない根拠（reaper と同じ）", () => {
  const agents = parseProcessTable(TABLE, NOW).filter((row) => row.pid === 502);
  const record = (status: "busy" | "shell" | "waiting" | "idle", sinceSec: number) => ({
    pid: 502, procStart: "x", status, statusSinceMs: sinceSec * 1000, tmux: null, sessionId: "x",
  });

  it("Claude の状態ファイルが仕事中なら待つ（24 時間を超えたら守らない）", async () => {
    const options = (status: "busy" | "shell" | "idle", sinceSec: number) => ({
      nowSec: NOW, dir: "/d", readRecord: () => record(status, sinceSec) as never, processAlive: async () => true,
    });
    expect(await claudeBackgroundWork(agents, options("shell", NOW - 60))).toBe("Claude(pid=502) の背景作業(shell)が残っている");
    expect(await claudeBackgroundWork(agents, options("busy", NOW - 60))).toContain("busy");
    expect(await claudeBackgroundWork(agents, options("idle", NOW - 60))).toBeNull();
    expect(await claudeBackgroundWork(agents, options("busy", NOW - 25 * 3600))).toBeNull();
    expect(await claudeBackgroundWork(agents, { ...options("busy", NOW - 60), processAlive: async () => false })).toBeNull();
  });

  it("タブの子孫か同じ端末の待ち受けサーバーがあれば待つ。確かめられなければ待つ", () => {
    const parents = new Map([[501, 500], [700, 1], [701, 1]]);
    const terminals = new Map([[501, "ttys010"], [700, "ttys010"], [701, "ttys099"]]);
    const servers = (pid: number, command = "node") => ({ servers: [{ pid, cwd: "/", command }], parents, terminals });
    expect(ownedLocalServer([501], servers(700))).toBe("タブから起動したサーバー(pid=700)が動いている");
    expect(ownedLocalServer([501], servers(701))).toBeNull();
    expect(ownedLocalServer([501], servers(700, "claude"))).toBeNull();
    expect(ownedLocalServer([501], null)).toBe("待ち受けサーバーを確かめられない");
    expect(ownedLocalServer([501], { servers: [{ pid: 702, cwd: "/", command: "node" }], parents, terminals }))
      .toBe("待ち受けサーバーの持ち主を確かめられない");
  });

  it("会話はラベルと、同じセッションで記録した pane ID から引く", () => {
    const metas = [
      { name: "s-label", herdrPaneId: "w1:p1", herdrSession: "default" },
      { name: "s-byid", herdrPaneId: "w2:p1", herdrSession: "default" },
      { name: "s-other", herdrPaneId: "w3:p1", herdrSession: "tailii" },
      { name: "s-old", herdrPaneId: "w3:p1" },
    ] as SessionMeta[];
    const list = [{ paneId: "w1:p1", label: "s-label" }, { paneId: "w2:p1" }, { paneId: "w3:p1" }, { label: "my-notes" }];
    expect(conversationsInPanes("default", list, metas).sort()).toEqual(["s-byid", "s-label"]);
    expect(conversationsInPanes("tailii", list, metas).sort()).toEqual(["s-label", "s-old", "s-other"]);
  });

  it("予約が残っている・画面に制限の待ちが出ている会話があれば待つ", async () => {
    const options = (scheduledFire: number | null, pane: string | null, ownerAlive = true) => ({
      nowSec: NOW,
      readHeartbeat: () => scheduledFire === null ? null
        : { ts: NOW, state: "idle" as const, scheduled: { atTs: NOW - 10, pid: 900, oneShotTs: [scheduledFire], recurring: [] } } as never,
      scheduledOwnerAlive: async () => ownerAlive,
      agentOf: () => "claude",
      capturePane: async () => pane,
    });
    expect(await scheduledOrLimitWait(["s-1"], options(NOW + 600, ""))).toBe("会話 s-1 に予約が残っている");
    // 予約を作った Claude が終わっていれば、予約はもう無い。
    expect(await scheduledOrLimitWait(["s-1"], options(NOW + 600, "", false))).toBeNull();
    expect(await scheduledOrLimitWait(["s-1"], options(null, ""))).toBeNull();
    expect(await scheduledOrLimitWait(["s-1"], options(null, null))).toBe("会話 s-1 の画面を読めない");
  });
});

it("GUI ドメインの uid と asid が一致した場合だけログイン世代を読む", () => {
  const domain = "gui/501 = {\n  type = login\n  handle = 178837\n  security context = { uid = 501, asid = 178837 }\n}";
  expect(parseHerdrGuiAuditSession(domain, UID)).toBe(178837);
  expect(parseHerdrGuiAuditSession(domain.replace("uid = 501", "uid = 502"), UID)).toBeNull();
  expect(parseHerdrGuiAuditSession(domain.replace("handle = 178837", "handle = 178838"), UID)).toBeNull();
  expect(parseHerdrGuiAuditSession(domain.replace("type = login", "type = user"), UID)).toBeNull();
});

it("起動証跡を保存し、同名の重複や一致しない実体を除外する", async () => {
  const home = await mkdtemp(join(tmpdir(), "tailii-herdr-witness-"));
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0) { await rm(home, { recursive: true }); return; }
  vi.stubEnv("HOME", home);
  const herdr = defaultHerdrPath();
  const session = "witness-test";
  const stamp = "Mon Nov 30 09:00:00 2026";
  const row = (pid: number, started = stamp) => `${pid} ${process.pid} ${uid} ?? 03:00 ${started} ${herdr} --session ${session} server`;
  const saved = join(home, ".tailii", "run", "herdr-gui-servers", `${session}.json`);
  let processTable = [row(600), row(601)].join("\n");
  let asid: number | null = 1700;
  const screen = vi.spyOn(loginSession, "loginSessionKind").mockResolvedValue("screen");
  const run = vi.spyOn(execActive, "execFileActiveAsync").mockImplementation(async (file) => {
    if (file === "/bin/ps") return { stdout: processTable, stderr: "" };
    if (file === "/bin/launchctl") return {
      stdout: asid === null ? "" : `gui/${uid} = {\n  type = login\n  handle = ${asid}\n  security context = { uid = ${uid}, asid = ${asid} }\n}`,
      stderr: "",
    };
    throw new Error("unexpected command");
  });
  try {
    await recordHerdrGuiServer(session, 600, asid);
    await expect(readFile(saved, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    processTable = row(600);
    await recordHerdrGuiServer(session, 600, asid);
    expect(JSON.parse(await readFile(saved, "utf8"))).toMatchObject({ uid, pid: 600, session, auditSessionId: asid, startStamp: stamp });
    const { deps: d } = deps();
    const verify = defaultStaleHerdrServerDeps({
      isScreenLogin: d.isScreenLogin, conversationsIn: d.conversationsIn, conversationBlocker: d.conversationBlocker,
      finalBlocker: d.finalBlocker, agentBlocker: d.agentBlocker, localServerBlocker: d.localServerBlocker, log: d.log,
    }).serverLoginState!;
    const [server] = findHerdrServers(parseProcessTable(processTable, NOW), uid, herdr);
    expect(await verify(server!)).toBe("current");
    const { deps: watcherDeps, stopped, advance } = deps({ uid, herdrPath: herdr,
      readProcesses: async () => processTable, serverLoginState: verify,
    });
    await runPastConfirmation(new StaleHerdrServerWatcher(watcherDeps), advance);
    expect(stopped).toEqual([]);
    asid = null;
    expect(await verify(server!)).toBe("unconfirmed");
    await runPastConfirmation(new StaleHerdrServerWatcher(watcherDeps), advance);
    expect(stopped).toEqual([]);
    asid = 1701;
    expect(await verify(server!)).toBe("lost");
    processTable = [row(600), row(601)].join("\n");
    expect(await verify(server!)).toBe("unconfirmed");
    processTable = row(600, "Mon Nov 30 09:00:01 2026");
    expect(await verify(server!)).toBe("unconfirmed");
  } finally {
    run.mockRestore();
    screen.mockRestore();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("強制復旧では最後に照合できた PID だけへ正常終了のシグナルを送る", async () => {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const herdr = defaultHerdrPath();
  const row = (pid: number, stamp = "Mon Nov 30 09:00:00 2026") =>
    ps(pid, 1, "03:00:00", `${stamp} ${herdr} --session default server`, { uid });
  let table = row(600);
  const [server] = findHerdrServers(parseProcessTable(table, NOW), uid, herdr);
  const { deps: d } = deps();
  const { stopSession } = defaultStaleHerdrServerDeps(d);
  const run = vi.spyOn(execActive, "execFileActiveAsync").mockImplementation(async (file) => {
    expect(file).toBe("/bin/ps");
    return { stdout: table, stderr: "" };
  });
  const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
    if (signal === 0) throw Object.assign(new Error("process gone"), { code: "ESRCH" });
    return true;
  });
  try {
    expect(await stopSession(server!, async () => false)).toBe(false);
    expect(await stopSession({ ...server!, pid: 1 }, async () => true)).toBe(false);
    expect(await stopSession(server!, async () => { table = row(601); return true; })).toBe(false);
    table = row(600, "Mon Nov 30 09:00:01 2026");
    expect(await stopSession(server!, async () => true)).toBe(false);
    table = [row(600), row(601)].join("\n");
    expect(await stopSession(server!, async () => true)).toBe(false);
    expect(kill).not.toHaveBeenCalled();

    table = row(600);
    expect(await stopSession(server!, async () => true)).toBe(true);
    expect(kill.mock.calls).toEqual([[600, "SIGINT"], [600, 0]]);
    expect(run.mock.calls.every(([file]) => file === "/bin/ps")).toBe(true);
  } finally {
    kill.mockRestore();
    run.mockRestore();
  }
});

describe("記録がない herdr サーバーの確認", () => {
  it("起動直後は待ち、空いていることを 2 回確かめてから、ログインより前のサーバーだけを止める", async () => {
    const { deps: d, stopped, advance } = deps();
    const watcher = new StaleHerdrServerWatcher(d);
    expect(await watcher.tick()).toEqual([{ kind: "waiting", session: "default", reason: "hub の起動直後の" }]);
    const { first, second } = await runPastConfirmation(watcher, advance);
    expect(first).toEqual([{ kind: "waiting", session: "default", reason: "空いていることを確かめている" }]);
    expect(second).toEqual([{ kind: "stopped", session: "default" }]);
    expect(stopped).toEqual(["default"]);
  });

  it("1 回目と 2 回目の間に顔ぶれが変わったら、確かめ直す", async () => {
    let table = TABLE;
    const { deps: d, stopped, advance } = deps({ readProcesses: async () => table });
    const watcher = new StaleHerdrServerWatcher(d);
    advance(STARTUP_GRACE_SEC);
    await watcher.tick();
    table = withRows(ps(506, 500, "00:05", "-zsh"));
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toEqual([{ kind: "waiting", session: "default", reason: "空いていることを確かめている" }]);
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toEqual([{ kind: "stopped", session: "default" }]);
    expect(stopped).toEqual(["default"]);
  });

  it("途中で一度でも塞がったら、確かめ直す", async () => {
    let blocked = false;
    const { deps: d, stopped, advance } = deps({ agentBlocker: async () => blocked ? "背景作業" : null });
    const watcher = new StaleHerdrServerWatcher(d);
    advance(STARTUP_GRACE_SEC);
    await watcher.tick();
    blocked = true;
    advance(CONFIRM_INTERVAL_SEC);
    await watcher.tick();
    blocked = false;
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toEqual([{ kind: "waiting", session: "default", reason: "空いていることを確かめている" }]);
    expect(stopped).toEqual([]);
  });

  it("コンソールにログインしていない・取り残しが無いなら、ログインの種類も問い合わせない", async () => {
    let asked = false;
    for (const override of [
      { readLogins: async () => "" },
      { readProcesses: async () => TABLE.replace("10-00:00:00 /Users/alice/.local/bin/herdr --session default", "   20:00 /Users/alice/.local/bin/herdr --session default") },
    ]) {
      const { deps: d, stopped, advance } = deps({ ...override, isScreenLogin: async () => { asked = true; return true; } });
      const watcher = new StaleHerdrServerWatcher(d);
      await runPastConfirmation(watcher, advance);
      expect(stopped).toEqual([]);
    }
    expect(asked).toBe(false);
  });

  it("デスクトップのログインに居ない hub は止めない", async () => {
    const { deps: d, stopped, advance } = deps({ isScreenLogin: async () => false });
    await runPastConfirmation(new StaleHerdrServerWatcher(d), advance);
    expect(stopped).toEqual([]);
  });

  it("どの根拠で塞がっても止めない", async () => {
    const cases: [Partial<StaleHerdrServerDeps>, string][] = [
      [{ listPanes: async () => panes([{ pane_id: "w1:p1", label: "s-aaaa1111", agent_status: "working" }]) }, "作業中のエージェントがいる"],
      [{ listPanes: async () => panes([{ pane_id: "w1:p1", label: "s-aaaa1111", agent_status: "blocked" }]) }, "作業中のエージェントがいる"],
      [{ listPanes: async () => null }, "タブの一覧を読めない"],
      [{ conversationBlocker: async () => "会話 s-aaaa1111 が処理中の" }, "会話 s-aaaa1111 が処理中の"],
      [{ agentBlocker: async () => "背景作業" }, "背景作業"],
      [{ localServerBlocker: async () => "サーバー" }, "サーバー"],
      [{ readProcesses: async () => withRows(ps(504, 503, "01:00", "npm run dev")) }, "タブでコマンドが動いている"],
      [{ readProcesses: async () => withRows(ps(601, 1, "11-00:00:00", "/Users/alice/.local/bin/herdr server")) }, "同じ名前のサーバーが複数ある"],
    ];
    for (const [override, reason] of cases) {
      const { deps: d, stopped, advance } = deps(override);
      const { second } = await runPastConfirmation(new StaleHerdrServerWatcher(d), advance);
      expect(second).toContainEqual({ kind: "waiting", session: "default", reason });
      expect(stopped).toEqual([]);
    }
  });

  it("会話の判定にはそのサーバーのタブの会話を渡す", async () => {
    const seen: string[][] = [];
    const { deps: d, advance } = deps({ conversationBlocker: async (sessions) => { seen.push(sessions); return null; } });
    await runPastConfirmation(new StaleHerdrServerWatcher(d), advance);
    expect(seen[0]).toEqual(["s-aaaa1111"]);
  });

  it("同じ理由で待つ間は、ログを 1 回だけ書く", async () => {
    const { deps: d, logs, advance } = deps({ agentBlocker: async () => "背景作業" });
    const watcher = new StaleHerdrServerWatcher(d);
    advance(STARTUP_GRACE_SEC);
    for (let i = 0; i < 3; i += 1) {
      await watcher.tick();
      advance(60);
    }
    expect(logs.filter((line) => line.includes("背景作業"))).toHaveLength(1);
  });

  it("止められなかったら 10 分は試し直さない", async () => {
    let attempts = 0;
    const { deps: d, advance } = deps({ stopSession: async () => { attempts += 1; return false; } });
    const watcher = new StaleHerdrServerWatcher(d);
    const { second } = await runPastConfirmation(watcher, advance);
    expect(second).toEqual([{ kind: "failed", session: "default" }]);
    advance(60);
    expect(await watcher.tick()).toEqual([]);
    advance(600);
    await watcher.tick();
    advance(CONFIRM_INTERVAL_SEC);
    await watcher.tick();
    expect(attempts).toBe(2);
  });

  it("止める直前に、画面の接続・hub の状態をもう一度見て、塞がっていれば止めない", async () => {
    let reads = 0;
    let final: string | null = null;
    const { deps: d, stopped, advance } = deps({
      readProcesses: async () => { reads += 1; return reads === 3 ? withRows(ps(800, 1, "00:01", "/Users/alice/.local/bin/herdr")) : TABLE; },
      finalBlocker: () => final,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    advance(STARTUP_GRACE_SEC);
    await watcher.tick();
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toEqual([{ kind: "waiting", session: "default", reason: "herdr の画面がつながっている" }]);
    final = "会話 s-aaaa1111 が処理中の";
    advance(CONFIRM_INTERVAL_SEC);
    await watcher.tick();
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toEqual([{ kind: "waiting", session: "default", reason: "会話 s-aaaa1111 が処理中の" }]);
    expect(stopped).toEqual([]);
  });

  it("止める直前に読み直して顔ぶれが変わっていたら、止めずに確かめ直す", async () => {
    let reads = 0;
    const { deps: d, stopped, advance } = deps({
      // 2 回目の確認の判定のあと（3 回目の読み取り = 止める直前）だけ、新しいタブが増えている。
      readProcesses: async () => { reads += 1; return reads === 3 ? withRows(ps(506, 500, "00:01", "-zsh")) : TABLE; },
    });
    const watcher = new StaleHerdrServerWatcher(d);
    advance(STARTUP_GRACE_SEC);
    await watcher.tick();
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toEqual([{ kind: "waiting", session: "default", reason: "顔ぶれが変わった" }]);
    expect(stopped).toEqual([]);
  });

  it("確認が重なったら後の方は何もしない", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const { deps: d } = deps({ readProcesses: async () => { reads += 1; await gate; return TABLE; } });
    const watcher = new StaleHerdrServerWatcher(d);
    const first = watcher.tick();
    expect(await watcher.tick()).toEqual([]);
    release();
    await first;
    expect(reads).toBe(1);
  });
});

describe("StaleHerdrServerWatcher", () => {
  it("同じ分で再ログインしたときも確定したサーバーを再起動する", async () => {
    let table = ps(500, 1, "00:30", "Mon Nov 30 10:54:15 2026 /Users/alice/.local/bin/herdr server");
    const { deps: d } = deps({
      nowSec: () => LOGIN + 45,
      readProcesses: async () => table,
      serverLoginState: async () => "lost",
      stopSession: async () => { table = ""; return true; },
      startSession: async () => true,
    });
    expect(await new StaleHerdrServerWatcher(d).tick()).toEqual([{ kind: "restarted", session: "default" }]);
  });

  it("同じ分の判定には ASID の変化が必要で、現在時刻と次の分をまたがない", async () => {
    const cases = [
      { time: "10:54:00", now: LOGIN + 45, state: "lost", stops: 1 },
      { time: "10:54:45", now: LOGIN + 45, state: "lost", stops: 1 },
      { time: "10:54:46", now: LOGIN + 45, state: "lost", stops: 0 },
      { time: "10:55:00", now: LOGIN + 90, state: "lost", stops: 0 },
      { time: "10:54:00", now: LOGIN + 45, state: "unrecorded", stops: 0 },
    ] as const;
    for (const { time, now, state, stops } of cases) {
      const table = ps(500, 1, "00:30", `Mon Nov 30 ${time} 2026 /Users/alice/.local/bin/herdr server`);
      const { deps: d, stopped } = deps({
        nowSec: () => now,
        readProcesses: async () => table,
        serverLoginState: async () => state,
        startSession: async () => true,
      });
      await new StaleHerdrServerWatcher(d).tick();
      expect(stopped).toHaveLength(stops);
    }
  });

  it("停止直前に強制条件が撤回された場合は同じ回に停止しない", async () => {
    let checks = 0;
    const { deps: d, stopped } = deps({
      serverLoginState: async () => ++checks === 1 ? "lost" : "current",
      startSession: async () => true,
    });
    expect(await new StaleHerdrServerWatcher(d).tick()).toEqual([]);
    expect(checks).toBe(2);
    expect(stopped).toEqual([]);
  });

  it("古いログインに取り残された証拠があれば、接続中や作業中でも同じ名前で起動する", async () => {
    let table = withRows(ps(800, 1, "00:01", "/Users/alice/.local/bin/herdr"));
    const events: string[] = [];
    const { deps: d } = deps({
      readProcesses: async () => table,
      serverLoginState: async ({ pid }) => pid === 500 ? "lost" : "current",
      stopSession: async ({ pid, session }) => {
        events.push(`stop:${pid}:${session}`);
        table = BASE.at(-1)!;
        return true;
      },
      startSession: async (session) => { events.push(`start:${session}`); return true; },
      conversationBlocker: async () => "会話が処理中",
    });
    expect(await new StaleHerdrServerWatcher(d).tick()).toEqual([{ kind: "restarted", session: "default" }]);
    expect(events).toEqual(["stop:500:default", "start:default"]);
  });

  it("時刻だけが古い、読み取れない、別 uid、同名が複数、デスクトップ外の場合は停止しない", async () => {
    const cases: Partial<StaleHerdrServerDeps>[] = [
      { serverLoginState: undefined },
      { serverLoginState: async () => "unrecorded" },
      { serverLoginState: async () => { throw new Error("unknown"); } },
      { readProcesses: async () => [BASE.at(-1), ps(500, 1, "10-00:00:00", "/Users/alice/.local/bin/herdr server", { uid: 502 })].join("\n") },
      { readProcesses: async () => withRows(ps(601, 1, "11-00:00:00", "/Users/alice/.local/bin/herdr server")) },
      { isScreenLogin: async () => false },
    ];
    for (const overrides of cases) {
      const { deps: d, stopped } = deps({
        serverLoginState: async () => "lost", startSession: async () => true, ...overrides,
      });
      expect(await new StaleHerdrServerWatcher(d).tick()).not.toContainEqual({ kind: "restarted", session: "default" });
      expect(stopped).toEqual([]);
    }
  });

  it("確認中にサーバーが取り替わったら停止しない", async () => {
    let reads = 0;
    const { deps: d, stopped } = deps({
      readProcesses: async () => ++reads === 1 ? TABLE
        : [BASE.at(-1), ps(500, 1, "00:01", "/Users/alice/.local/bin/herdr server")].join("\n"),
      serverLoginState: async () => "lost", startSession: async () => true,
    });
    expect(await new StaleHerdrServerWatcher(d).tick()).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it("停止を確認できないうちは起動せず、10分は再試行しない", async () => {
    let attempts = 0;
    const { deps: d, advance } = deps({
      serverLoginState: async () => "lost",
      stopSession: async () => { attempts += 1; return true; },
      startSession: async () => { throw new Error("still running"); },
    });
    const watcher = new StaleHerdrServerWatcher(d);
    expect(await watcher.tick()).toEqual([{ kind: "failed", session: "default" }]);
    advance(60);
    expect(await watcher.tick()).toEqual([]);
    expect(attempts).toBe(1);
  });

  it("停止後の起動が失敗した場合は停止を繰り返さず一度だけ再試行する", async () => {
    let table = TABLE;
    let attempts = 0;
    let stops = 0;
    const { deps: d, advance } = deps({
      readProcesses: async () => table,
      serverLoginState: async () => "lost",
      stopSession: async () => { stops += 1; advance(8); table = BASE.at(-1)!; return true; },
      startSession: async () => ++attempts > 1,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    expect(await watcher.tick()).toEqual([{ kind: "failed", session: "default" }]);
    advance(52);
    expect(await watcher.tick()).toEqual([{ kind: "restarted", session: "default" }]);
    advance(600);
    expect(await watcher.tick()).toEqual([]);
    expect([stops, attempts]).toEqual([1, 2]);
  });

  it("停止直後のプロセス一覧に失敗しても、同じ名前で起動し直す", async () => {
    let table = TABLE;
    let processReadFailed = false;
    const startSession = vi.fn(async () => true);
    const { deps: d, advance } = deps({
      readProcesses: async () => {
        if (!table && !processReadFailed) {
          processReadFailed = true;
          throw new Error("ps failed");
        }
        return table;
      },
      serverLoginState: async () => "lost",
      stopSession: async () => { table = ""; return true; },
      startSession,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    await watcher.tick();
    expect(startSession).not.toHaveBeenCalled();
    advance(60);
    expect(await watcher.tick()).toEqual([{ kind: "restarted", session: "default" }]);
    expect(startSession).toHaveBeenCalledExactlyOnceWith("default");
  });

  it("再試行の確認中に画面ログインを失ったときは次の確認まで待つ", async () => {
    let table = TABLE;
    const startSession = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const isScreenLogin = vi.fn(async () => true);
    const { deps: d, advance } = deps({
      readProcesses: async () => table,
      isScreenLogin,
      serverLoginState: async () => "lost",
      stopSession: async () => { table = ""; return true; },
      startSession,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    await watcher.tick();
    advance(60);
    isScreenLogin.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await watcher.tick()).toEqual([]);
    expect(startSession).toHaveBeenCalledTimes(1);
    advance(60);
    expect(await watcher.tick()).toEqual([{ kind: "restarted", session: "default" }]);
    expect(startSession).toHaveBeenCalledTimes(2);
  });

  it("旧サーバーの停止に時間がかかっても、停止を確認してから起動する", async () => {
    let table = ps(500, 1, "03:00:00", "Mon Nov 30 09:00:00 2026 /Users/alice/.local/bin/herdr --session default server");
    const stopSession = vi.fn(async () => true);
    const startSession = vi.fn(async () => true);
    const { deps: d, advance } = deps({
      readProcesses: async () => table,
      serverLoginState: async () => "lost",
      stopSession,
      startSession,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    await watcher.tick();
    advance(60);
    expect(await watcher.tick()).toEqual([]);
    expect(startSession).not.toHaveBeenCalled();
    table = "";
    advance(60);
    expect(await watcher.tick()).toEqual([{ kind: "restarted", session: "default" }]);
    expect(stopSession).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledExactlyOnceWith("default");
  });

  it("旧サーバーを止めてから同名の別サーバーが現れた場合は追加起動しない", async () => {
    let table = TABLE;
    const startSession = vi.fn(async () => true);
    const { deps: d, advance } = deps({
      readProcesses: async () => table,
      serverLoginState: async () => "lost",
      stopSession: async () => {
        table = ps(950, 1, "00:00", "Mon Nov 30 12:00:00 2026 /Users/alice/.local/bin/herdr --session default server");
        return true;
      },
      startSession,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    await watcher.tick();
    expect(watcher.hasPendingRecovery).toBe(true);
    advance(60);
    expect(await watcher.tick()).toEqual([]);
    expect(watcher.hasPendingRecovery).toBe(false);
    expect(startSession).not.toHaveBeenCalled();
  });

  it("停止を検討している間と再起動を待つ間だけ hub の自然終了を待たせる", async () => {
    let table = TABLE;
    let shuttingDown = false;
    let watcher: StaleHerdrServerWatcher;
    const startSession = vi.fn(async () => false);
    const stopSession = vi.fn(async () => { table = ""; return true; });
    const { deps: d, advance } = deps({
      readProcesses: async () => table,
      isShuttingDown: () => shuttingDown,
      serverLoginState: async () => { expect(watcher.hasPendingRecovery).toBe(true); return "lost"; },
      stopSession,
      startSession,
    });
    watcher = new StaleHerdrServerWatcher(d);
    expect(watcher.hasPendingRecovery).toBe(false);
    const checking = watcher.tick();
    expect(watcher.hasPendingRecovery).toBe(true);
    await checking;
    expect(watcher.hasPendingRecovery).toBe(true);
    advance(180);
    expect(watcher.hasPendingRecovery).toBe(false);
    shuttingDown = true;
    await watcher.tick();
    expect(stopSession).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledTimes(1);
  });

  it("記録がないサーバーは、従来どおり空きの二重確認を経て停止だけする", async () => {
    const { deps: d, advance, stopped } = deps({ serverLoginState: async () => "unrecorded" });
    const watcher = new StaleHerdrServerWatcher(d);
    expect(await watcher.tick()).toContainEqual({ kind: "waiting", session: "default", reason: "hub の起動直後の" });
    advance(STARTUP_GRACE_SEC);
    expect(await watcher.tick()).toContainEqual({ kind: "waiting", session: "default", reason: "空いていることを確かめている" });
    advance(CONFIRM_INTERVAL_SEC);
    expect(await watcher.tick()).toContainEqual({ kind: "stopped", session: "default" });
    expect(stopped).toEqual(["default"]);
  });

  it("確認が重なったら後の方は何もしない", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    const { deps: d } = deps({
      readProcesses: async () => { reads += 1; await gate; return TABLE; },
      serverLoginState: async () => "unrecorded", startSession: async () => false,
    });
    const watcher = new StaleHerdrServerWatcher(d);
    const first = watcher.tick();
    expect(await watcher.tick()).toEqual([]);
    release();
    await first;
    expect(reads).toBe(1);
  });
});

describe("hub 自身の取り残し", () => {
  const selfDeps = (options: { lost: boolean; refusal?: string | null }) => {
    const calls = { selfStale: 0 };
    const built = deps({
      self: {
        bootstrapLost: async () => options.lost,
        canReplace: async () => options.refusal ?? null,
        onSelfStale: () => { calls.selfStale += 1; },
      },
    });
    return { ...built, calls };
  };

  it("ログインの名前空間を失った hub は、サーバーに触らず 1 度だけ入れ替えを頼む", async () => {
    const { deps: d, stopped, calls } = selfDeps({ lost: true });
    const watcher = new StaleHerdrServerWatcher(d);
    expect(await watcher.tick()).toEqual([{ kind: "self-stale" }]);
    await watcher.tick();
    await watcher.tick();
    expect(calls.selfStale).toBe(1);
    expect(stopped).toEqual([]);
  });

  it("入れ替えられないとき（ゲートウェイが無い・繰り返し）は終えないが、サーバーにも触らず、理由を 1 回だけ書く", async () => {
    const { deps: d, stopped, calls, logs } = selfDeps({ lost: true, refusal: "ゲートウェイが無い" });
    const watcher = new StaleHerdrServerWatcher(d);
    await watcher.tick();
    await watcher.tick();
    expect(calls.selfStale).toBe(0);
    expect(stopped).toEqual([]);
    expect(logs.filter((line) => line.includes("ゲートウェイが無い"))).toHaveLength(1);
  });

  it("名前空間を失っていない hub は、サーバーの確認を続ける", async () => {
    const { deps: d, stopped, calls, advance } = selfDeps({ lost: false });
    await runPastConfirmation(new StaleHerdrServerWatcher(d), advance);
    expect(calls.selfStale).toBe(0);
    expect(stopped).toEqual(["default"]);
  });
});

describe("hub 自身を入れ替えてよいか", () => {
  const decide = (options: Partial<Parameters<typeof decideHubReplacement>[0]>) => decideHubReplacement({
    launchedByLiveGateway: false, lastReplacedAtMs: null, nowMs: 10_000_000, gatewayAlive: async () => true, ...options,
  });

  it("ゲートウェイがあり、繰り返していなければ入れ替える", async () => {
    expect(await decide({})).toBeNull();
    expect(await decide({ lastReplacedAtMs: 10_000_000 - HUB_SELF_REPLACE_INTERVAL_MS })).toBeNull();
  });

  it("起動したゲートウェイが生きている・10 分以内に入れ替えた・ゲートウェイが無いときは入れ替えない", async () => {
    expect(await decide({ launchedByLiveGateway: true })).toBe("起動したゲートウェイが同じ場所で生きている");
    expect(await decide({ lastReplacedAtMs: 10_000_000 - 60_000 })).toBe("10 分以内に入れ替えた");
    expect(await decide({ gatewayAlive: async () => false })).toBe("ゲートウェイが無い");
  });
});
