// reaper.test.ts — tmux セッション自動掃除判定の単体テスト
// 判定表: idle かつ timeout 超過 → kill / claude active はプロセス生存で bump 代行 /
// codex active は bump 停止(ts stale)= 死んだターンとして kill / 未採番は adopt。

import { describe, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { readHostNotices } from "../src/shared/hostNotices.js";
import {
  type HeartbeatScheduled,
  readHeartbeat,
  writeHeartbeat,
  listHeartbeatSessions,
} from "../src/sessions/heartbeat.js";
import {
  CLAUDE_WORKING_MAX_SECONDS,
  type HerdrReaperOps,
  REAPER_IDLE_TIMEOUT_SECONDS,
  SCHEDULED_MAX_SECONDS,
  SCHEDULED_ONE_SHOT_GRACE_SECONDS,
  SCHEDULED_RECURRING_FINAL_GRACE_SECONDS,
  SCHEDULED_UNPARSED_MAX_SECONDS,
  isTailiiSessionName,
  reaperTick,
  scheduledPending,
} from "../src/hub/reaper.js";
import { MockTmuxRunner, makeTempDir, makeTempStore, ok } from "./helpers.js";
import { listLocalServerProcesses, type LocalServerProcesses } from "../src/hub/localServerProcesses.js";

const TIMEOUT = REAPER_IDLE_TIMEOUT_SECONDS;
const NOW = 1_000_000;

/** ls が指定セッションを返し、それ以外は成功空応答のモック。 */
function runnerWithSessions(
  live: string[],
  paneCommand = "node",
): MockTmuxRunner {
  return new MockTmuxRunner((args) => {
    if (args[0] === "ls") return ok(live.map((n) => `${n}\n`).join(""));
    if (args[0] === "display-message") return ok(`${paneCommand}\n`);
    return ok("");
  });
}

function killed(runner: MockTmuxRunner): string[] {
  return runner.recorded
    .filter((cmd) => cmd[0] === "kill-session")
    .map((cmd) => cmd[2]!)
    .sort();
}

describe("reaperTick", () => {
  test("kill に失敗した会話は放置で閉じた会話に数えない", async () => {
    const dir = makeTempDir("reaper-kill-failed");
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("cs-old\n");
      if (args[0] === "kill-session") return { exitCode: 1, stdout: "", stderr: "can't find session" };
      return ok("");
    });
    writeHeartbeat(dir, "cs-old", { ts: NOW - TIMEOUT, state: "idle" });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: makeTempStore(), timeoutSeconds: TIMEOUT, now: NOW,
    });
    expect(result.killed).toEqual(["cs-old"]);
    expect(result.idleClosed).toEqual([]);
  });

  test("idle かつ timeout 超過のセッションだけ kill し heartbeat も掃除する（旧 4.3）", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-old", "cs-fresh"]);
    writeHeartbeat(dir, "cs-old", { ts: NOW - TIMEOUT, state: "idle" });
    writeHeartbeat(dir, "cs-fresh", { ts: NOW - 10, state: "idle" });

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.killed).toEqual(["cs-old"]);
    // 放置で閉じた会話として hub へ渡す（worktree の後片付け）。
    expect(result.idleClosed).toEqual(["cs-old"]);
    expect(killed(runner)).toEqual(["cs-old"]);
    expect(readHeartbeat(dir, "cs-old")).toBeNull();
    expect(readHeartbeat(dir, "cs-fresh")).not.toBeNull();
    expect(readHostNotices(homedir())).toContainEqual(expect.objectContaining({
      kind: "idle_session_closed", subject: "cs-old",
    }));
  });

  test("tmux は全 pane の親子関係を見てサーバー所有会話だけ保護し、同じ cwd の別会話は回収する", async () => {
    const dir = makeTempDir("reaper-tmux-server-owner");
    const store = makeTempStore();
    for (const name of ["s-owner", "s-other"]) {
      store.put({ name, cwd: "/work/site", createdAt: 1 });
      writeHeartbeat(dir, name, { ts: NOW - TIMEOUT, state: "idle" });
    }
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("s-owner\ns-other\n");
      if (args[0] === "list-panes") return ok(args[3] === "s-owner" ? "100\n110\n" : "200\n");
      return ok("");
    });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: store, timeoutSeconds: TIMEOUT, now: NOW,
      listLocalServers: async () => ({
        servers: [{ pid: 120, command: "node", cwd: "/work/site/frontend" }],
        parents: new Map([[120, 115], [115, 110], [110, 1], [100, 1], [200, 1]]),
      }),
    });
    expect(result.killed).toEqual(["s-other"]);
    expect(killed(runner)).toEqual(["s-other"]);
    expect(readHeartbeat(dir, "s-owner")?.event).toBe("daemon-local-server");
  });

  test("会話の作業ディレクトリの外で起動したサーバーも、所有 pane を保護する", async () => {
    const dir = makeTempDir("reaper-server-outside-cwd");
    const store = makeTempStore();
    store.put({ name: "s-owner", cwd: "/work/site", createdAt: 1 });
    writeHeartbeat(dir, "s-owner", { ts: NOW - TIMEOUT, state: "idle" });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("s-owner\n");
      if (args[0] === "list-panes") return ok("100\n");
      return ok("");
    });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: store, timeoutSeconds: TIMEOUT, now: NOW,
      listLocalServers: async () => ({
        servers: [{ pid: 120, command: "node", cwd: "/work/another-project" }],
        parents: new Map([[120, 100], [100, 1]]),
      }),
    });
    expect(result.killed).toEqual([]);
    expect(readHeartbeat(dir, "s-owner")?.event).toBe("daemon-local-server");
  });

  test("親を失っても同じ制御端末に残るサーバーの pane は保護する（別 pane は回収）", async () => {
    const dir = makeTempDir("reaper-orphan-server-tty");
    const store = makeTempStore();
    for (const name of ["s-owner", "s-other"]) {
      store.put({ name, cwd: "/work/site", createdAt: 1 });
      writeHeartbeat(dir, name, { ts: NOW - TIMEOUT, state: "idle" });
    }
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("s-owner\ns-other\n");
      if (args[0] === "list-panes") return ok(args[3] === "s-owner" ? "100\n" : "200\n");
      return ok("");
    });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: store, timeoutSeconds: TIMEOUT, now: NOW,
      listLocalServers: async () => ({
        servers: [{ pid: 120, command: "node" }],
        parents: new Map([[120, 1], [100, 1], [200, 1]]),
        terminals: new Map([[120, "ttys006"], [100, "ttys006"], [200, "ttys007"]]),
      }),
    });
    expect(result.killed).toEqual(["s-other"]);
    expect(readHeartbeat(dir, "s-owner")?.event).toBe("daemon-local-server");
  });

  test("未採番の生存セッションは「今を idle」で採番し kill しない（過去の残骸の回収）", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-orphaned"]);

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.killed).toEqual([]);
    expect(killed(runner)).toEqual([]);
    expect(readHeartbeat(dir, "cs-orphaned")).toEqual({ ts: NOW, state: "idle", event: "adopted" });

    // 次周期: timeout 経過後は通常ルールで kill される。
    const later = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW + TIMEOUT,
    });
    expect(later.killed).toEqual(["cs-orphaned"]);
  });

  test("tailii 以外の tmux セッションには一切触れない", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["main", "dev-server", "csx-notours"]);

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.liveCount).toBe(0);
    expect(killed(runner)).toEqual([]);
    expect(listHeartbeatSessions(dir)).toEqual([]);
  });

  test("claude の active はプロセス生存中なら bump 代行され kill されない（長い1ツール実行の保護）", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-busy"], "node");
    // hook の最終 heartbeat が timeout 超過 = 30 分超の1ツール呼びの最中。
    writeHeartbeat(dir, "cs-busy", { ts: NOW - TIMEOUT * 2, state: "active", event: "PreToolUse" });

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.killed).toEqual([]);
    expect(killed(runner)).toEqual([]);
    expect(readHeartbeat(dir, "cs-busy")).toEqual({
      ts: NOW,
      state: "active",
      event: "daemon-agent-alive",
    });
  });

  test("claude の active でもプロセスが死んでいれば idle へ降格し、timeout 後に kill される", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-crashed"], "zsh");
    writeHeartbeat(dir, "cs-crashed", { ts: NOW - TIMEOUT * 2, state: "active", event: "PreToolUse" });

    const first = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });
    // 即 kill はしない（30 分の猶予を与える）。
    expect(first.killed).toEqual([]);
    expect(readHeartbeat(dir, "cs-crashed")).toEqual({
      ts: NOW,
      state: "idle",
      event: "agent-process-dead",
    });

    const second = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW + TIMEOUT,
    });
    expect(second.killed).toEqual(["cs-crashed"]);
  });

  test("codex の active は bump 停止（ts stale）= 死んだターンとして kill、fresh なら生かす", async () => {
    const dir = makeTempDir("reaper");
    const store = makeTempStore();
    store.put({ name: "cs-cdx-dead", cwd: "/tmp/a", createdAt: 0, agent: "codex" });
    store.put({ name: "cs-cdx-live", cwd: "/tmp/b", createdAt: 0, agent: "codex" });
    const runner = runnerWithSessions(["cs-cdx-dead", "cs-cdx-live"], "node");
    // dead: engine ごと死んで bump が止まった active / live: engine tick が bump し続けている。
    writeHeartbeat(dir, "cs-cdx-dead", { ts: NOW - TIMEOUT, state: "active", event: "engine-tick" });
    writeHeartbeat(dir, "cs-cdx-live", { ts: NOW - 30, state: "active", event: "engine-tick" });

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    // codex に pane 生存チェックの bump 代行はしない（display-message を呼ばない）。
    expect(runner.recorded.some((cmd) => cmd[0] === "display-message")).toBe(false);
    expect(result.killed).toEqual(["cs-cdx-dead"]);
    expect(readHeartbeat(dir, "cs-cdx-live")?.ts).toBe(NOW - 30);
  });

  test("ターミナル attach 中のセッションは期限超過でも bump 保護される", async () => {
    const dir = makeTempDir("reaper");
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("cs-attached\ncs-detached\n");
      if (args[0] === "list-clients") return ok("cs-attached\n");
      if (args[0] === "display-message") return ok("zsh\n");
      return ok("");
    });
    writeHeartbeat(dir, "cs-attached", { ts: NOW - TIMEOUT * 2, state: "idle" });
    writeHeartbeat(dir, "cs-detached", { ts: NOW - TIMEOUT * 2, state: "idle" });

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.killed).toEqual(["cs-detached"]);
    expect(readHeartbeat(dir, "cs-attached")).toEqual({
      ts: NOW,
      state: "idle",
      event: "daemon-client-attached",
    });
  });

  test("生存セッションの無い heartbeat 残骸は掃除する", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-alive"]);
    writeHeartbeat(dir, "cs-alive", { ts: NOW, state: "idle" });
    writeHeartbeat(dir, "cs-gone", { ts: NOW, state: "idle" });

    await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(listHeartbeatSessions(dir)).toEqual(["cs-alive"]);
  });

  test("ペインを持たない agy の会話は、tmux/herdr に無くても reclaim しない", async () => {
    const dir = makeTempDir("reaper-agy");
    const store = makeTempStore();
    store.put({
      name: "s-agy00001",
      cwd: "/tmp/proj",
      createdAt: 1,
      agent: "agy",
      providerSessionId: "agy-uuid-1",
    });
    const runner = runnerWithSessions(["cs-alive"]);
    writeHeartbeat(dir, "cs-alive", { ts: NOW, state: "idle" });
    writeHeartbeat(dir, "s-agy00001", { ts: NOW, state: "active", event: "agy-turn" });
    writeHeartbeat(dir, "cs-gone", { ts: NOW, state: "idle" });

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.reclaimed).toEqual(["cs-gone"]);
    expect(readHeartbeat(dir, "s-agy00001")).toEqual({
      ts: NOW,
      state: "active",
      event: "agy-turn",
    });
    expect(listHeartbeatSessions(dir)).toEqual(["cs-alive", "s-agy00001"]);
  });

  test("tmux サーバ不在は liveCount 0（daemon の自然終了条件）", async () => {
    const dir = makeTempDir("reaper");
    const runner = new MockTmuxRunner(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "no server running on /tmp/tmux-501/default",
    }));

    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.liveCount).toBe(0);
    expect(result.killed).toEqual([]);
  });

  test.each(["tmux", "herdr"] as const)(
    "%s の生存一覧を取得中に始まった会話を、古い一覧で消滅扱いしない",
    async (backend) => {
      const dir = makeTempDir("reaper-launch-during-scan");
      const store = makeTempStore();
      let started = false;
      const startConversation = () => {
        if (started) return;
        started = true;
        store.put({ name: "s-new", cwd: "/w", createdAt: NOW, backend, agent: "codex" });
        writeHeartbeat(dir, "s-new", { ts: NOW, state: "active", event: "hub-processing" });
      };
      const runner = new MockTmuxRunner((args) => {
        if (backend === "tmux" && args[0] === "ls") startConversation();
        return ok(""); // 起動直前に採った生存一覧。
      });
      const options = {
        runner: runner.runner, heartbeatDir: dir, metadataStore: store,
        timeoutSeconds: TIMEOUT, now: NOW,
        herdrOps: backend === "herdr" ? {
          list: async () => { startConversation(); return []; },
          agentProcessAlive: async () => true,
          kill: async () => {},
        } : null,
      };
      const result = await reaperTick(options);

      expect(result.reclaimed).toEqual([]);
      expect(readHeartbeat(dir, "s-new")).toMatchObject({ state: "active", ts: NOW });
      // 次の一覧でも不在で活動記録も変わらなければ、延期した分を通常どおり掃除する。
      const next = await reaperTick(options);
      expect(next.reclaimed).toEqual(["s-new"]);
      expect(readHeartbeat(dir, "s-new")).toBeNull();
    },
  );

  test("生存一覧を取得中に再開した会話は、同じ秒の heartbeat 更新でも回収を延期する", async () => {
    const dir = makeTempDir("reaper-reopen-during-scan");
    const store = makeTempStore();
    store.put({ name: "s-reopened", cwd: "/w", createdAt: 1 });
    writeHeartbeat(dir, "s-reopened", { ts: NOW, state: "idle", event: "chat-leave" });
    writeHeartbeat(dir, "s-gone", { ts: NOW - 10, state: "idle" });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") {
        writeHeartbeat(dir, "s-reopened", { ts: NOW, state: "active", event: "hub-processing" });
      }
      return ok("");
    });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: store,
      timeoutSeconds: TIMEOUT, now: NOW, herdrOps: null,
    });

    expect(result.reclaimed).toEqual(["s-gone"]);
    expect(readHeartbeat(dir, "s-reopened")).toMatchObject({ state: "active", ts: NOW });
    expect(readHeartbeat(dir, "s-gone")).toBeNull();
    const next = await reaperTick({
      runner: runnerWithSessions([]).runner, heartbeatDir: dir, metadataStore: store,
      timeoutSeconds: TIMEOUT, now: NOW, herdrOps: null,
    });
    expect(next.reclaimed).toEqual(["s-reopened"]);
    expect(readHeartbeat(dir, "s-reopened")).toBeNull();
  });

  test("tmux が答えられない tick（socket ファイルが無い・権限）は tmux の会話を回収せず、herdr の巡回は続ける", async () => {
    // socket ファイルが無い（`No such file or directory`）のは、tmux 以外が消したとき。サーバは動いていることがある
    // （`kill -USR1` で作り直すと会話が出てくる）。サーバ不在と読むと、生きている会話を回収して送信待ちを捨て、
    // 開き直しで claude を二重に起動する（独立検証 2026-10-26）。以前は tick ごと投げて herdr の巡回まで止まっていた
    // （実ログ 2026-08-05）。
    for (const stderr of [
      "error connecting to /private/tmp/tmux-502/default (No such file or directory)",
      "error connecting to /private/tmp/tmux-502/default (Permission denied)",
    ]) {
      const dir = makeTempDir("reaper-tmux-unavailable");
      const store = makeTempStore();
      store.put({ name: "s-live0001", cwd: "/w", createdAt: 1, backend: "tmux" });
      store.put({ name: "s-herdr", cwd: "/h", createdAt: 1, backend: "herdr" });
      writeHeartbeat(dir, "s-live0001", { ts: NOW - 10, state: "active" });
      writeHeartbeat(dir, "s-legacy", { ts: NOW - 10, state: "idle" });
      writeHeartbeat(dir, "s-herdr-gone", { ts: NOW - 10, state: "idle" });
      store.put({ name: "s-herdr-gone", cwd: "/h", createdAt: 1, backend: "herdr" });
      const runner = new MockTmuxRunner(() => ({ exitCode: 1, stdout: "", stderr }));
      let stopServerCalls = 0;
      const logs: string[] = [];
      const result = await reaperTick({
        runner: runner.runner, heartbeatDir: dir, metadataStore: store, timeoutSeconds: TIMEOUT, now: NOW,
        log: (line) => logs.push(line),
        herdrOps: {
          list: async () => [],
          listLive: async () => [],
          agentProcessAlive: async () => true,
          kill: async () => {},
          stopServerIfEmpty: async () => { stopServerCalls += 1; },
        },
      });
      // tmux の会話・素性の分からない残骸は回収しない（herdr と分かっている会話は herdr の判定で回収する）。
      expect(result.reclaimed).toEqual(["s-herdr-gone"]);
      expect(readHeartbeat(dir, "s-live0001")).not.toBeNull();
      expect(readHeartbeat(dir, "s-legacy")).not.toBeNull();
      // herdr の巡回は続く（空 server の停止まで進む）。
      expect(stopServerCalls).toBe(1);
      // 「生存 0」とは言わない（hub の自然終了の条件）。
      expect(result.liveCount).toBeGreaterThanOrEqual(1);
      expect(logs.some((line) => line.startsWith("tmux 生存判定に失敗"))).toBe(true);
    }
  });

  test("kill 失敗（既に不在等）でも heartbeat を掃除して継続する", async () => {
    const dir = makeTempDir("reaper");
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("cs-old\n");
      if (args[0] === "kill-session") return { exitCode: 1, stdout: "", stderr: "can't find session" };
      return ok("");
    });
    writeHeartbeat(dir, "cs-old", { ts: NOW - TIMEOUT, state: "idle" });

    const before = readHostNotices(homedir());
    const result = await reaperTick({
      runner: runner.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.killed).toEqual(["cs-old"]);
    expect(readHeartbeat(dir, "cs-old")).toBeNull();
    expect(readHostNotices(homedir())).toEqual(before);
  });
});

describe("reaperTick herdr backend", () => {
  /** herdr 操作面のモック（kill 記録つき）。 */
  function herdrOpsWith(options: {
    names: string[];
    agentAlive?: boolean;
    panePids?: Record<string, number | null>;
  }): { ops: import("../src/hub/reaper.js").HerdrReaperOps; killedNames: string[] } {
    const killedNames: string[] = [];
    return {
      killedNames,
      ops: {
        list: async () =>
          options.names.map((name) => ({ name, cwd: "/w", alive: true, backend: "herdr" as const })),
        agentProcessAlive: async () => options.agentAlive ?? true,
        paneProcessId: async (name) => options.panePids?.[name] ?? null,
        kill: async (name) => {
          killedNames.push(name);
        },
      },
    };
  }

  // herdr が答えられなかった tick を「セッション 0 件」と混同すると、生存中の会話を
  // 「消滅」と誤判定して heartbeat を回収し、retire（queue 破棄・Session disappeared 通知）
  // まで走る。アプリ上は実行中の会話が突然消える。
  test("herdr の生存判定に失敗した tick は herdr セッションを回収しない", async () => {
    const dir = makeTempDir("reaper-herdr-unavailable");
    const tmux = runnerWithSessions([]);
    const store = makeTempStore();
    store.put({ name: "s-herdr", cwd: "/w", createdAt: 1, backend: "herdr" });
    writeHeartbeat(dir, "s-herdr", { ts: NOW - 10, state: "idle" });
    // 素性の分からない残骸（メタ無し）は従来どおり回収する。
    writeHeartbeat(dir, "s-orphan", { ts: NOW - 10, state: "idle" });
    let stopServerCalls = 0;

    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: {
        list: async () => [],
        listLive: async () => null, // 検出不能（CLI タイムアウト / server 再起動中）
        agentProcessAlive: async () => true,
        kill: async () => {},
        stopServerIfEmpty: async () => { stopServerCalls += 1; },
      },
    });

    expect(result.reclaimed).toEqual(["s-orphan"]);
    expect(readHeartbeat(dir, "s-herdr")).not.toBeNull();
    // 「0 件」ではないので空 server 停止も試みない。
    expect(stopServerCalls).toBe(0);
  });

  test("listLive が空配列を返す tick は従来どおり回収する（0 件と検出不能を取り違えない）", async () => {
    const dir = makeTempDir("reaper-herdr-empty");
    const tmux = runnerWithSessions([]);
    const store = makeTempStore();
    store.put({ name: "s-herdr", cwd: "/w", createdAt: 1, backend: "herdr" });
    writeHeartbeat(dir, "s-herdr", { ts: NOW - 10, state: "idle" });

    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: {
        list: async () => [],
        listLive: async () => [],
        agentProcessAlive: async () => true,
        kill: async () => {},
      },
    });

    expect(result.reclaimed).toEqual(["s-herdr"]);
  });

  test("未命名タブへClaude/Codexの会話タイトルを自動反映し、命名済み/導出不能は触らない（session-title）", async () => {
    const dir = makeTempDir("reaper-herdr-title");
    const tmux = runnerWithSessions([]);
    const store = makeTempStore();
    store.put({ name: "s-unnamed", cwd: "/w", createdAt: 1, backend: "herdr", claudeSessionId: "conv-1" });
    store.put({ name: "s-empty", cwd: "/w", createdAt: 1, backend: "herdr", claudeSessionId: "conv-4" });
    store.put({ name: "s-default", cwd: "/w", createdAt: 1, backend: "herdr", claudeSessionId: "conv-5" });
    store.put({ name: "s-named", cwd: "/w", createdAt: 1, backend: "herdr", claudeSessionId: "conv-2" });
    // ラベル==前回の自動適用値 → ai-title の更新に追随して再リネームする（stale 追随）。
    store.put({
      name: "s-stale", cwd: "/w", createdAt: 1, backend: "herdr",
      claudeSessionId: "conv-6", autoTabTitle: "旧AIタイトル",
    });
    store.put({ name: "s-codex", cwd: "/w", createdAt: 1, backend: "herdr", agent: "codex", providerSessionId: "th-1" });
    store.put({ name: "s-notitle", cwd: "/w", createdAt: 1, backend: "herdr", claudeSessionId: "conv-3" });
    const names = ["s-codex", "s-default", "s-empty", "s-named", "s-notitle", "s-stale", "s-unnamed"];
    for (const name of names) writeHeartbeat(dir, name, { ts: NOW - 10, state: "idle" });
    const renamed: [string, string | null][] = [];
    const derivedCodexThreadIDs: string[] = [];
    const ops: import("../src/hub/reaper.js").HerdrReaperOps = {
      list: async () =>
        names.map((name) => ({ name, cwd: "/w", alive: true, backend: "herdr" as const })),
      agentProcessAlive: async () => true,
      kill: async () => {},
      tabInfoByName: async () =>
        new Map([
          ["s-unnamed", { tabId: "w1:t1", label: "s-unnamed" }],
          // 空ラベル・0.7.5 tab create の既定連番ラベルも未命名として取り込む。
          ["s-empty", { tabId: "w1:t5", label: "" }],
          ["s-default", { tabId: "w1:t6", label: "12" }],
          ["s-named", { tabId: "w1:t2", label: "認証バグの調査" }],
          ["s-stale", { tabId: "w1:t7", label: "旧AIタイトル" }],
          ["s-codex", { tabId: "w1:t3", label: "s-codex" }],
          ["s-notitle", { tabId: "w1:t4", label: "s-notitle" }],
        ]),
      setDisplayTitle: async (name, title) => {
        renamed.push([name, title]);
      },
    };

    await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
      deriveClaudeTitle: (sessionId) =>
        sessionId === "conv-1" ? "最初の発話タイトル"
          : sessionId === "conv-4" ? "空ラベル側"
          : sessionId === "conv-5" ? "連番ラベル側"
          : sessionId === "conv-6" ? "新AIタイトル" : null,
      deriveCodexTitle: async (threadId) => {
        derivedCodexThreadIDs.push(threadId);
        return threadId === "th-1" ? "Codex正式タイトル" : null;
      },
    });

    // 未命名（ラベル==セッション名 / 空 / 既定連番 / 前回の自動適用値）かつタイトル導出可の
    // Claude/Codexへ反映される。人為リネーム（s-named）は触らない。
    expect(renamed).toEqual([
      ["s-codex", "Codex正式タイトル"],
      ["s-default", "連番ラベル側"],
      ["s-empty", "空ラベル側"],
      ["s-stale", "新AIタイトル"],
      ["s-unnamed", "最初の発話タイトル"],
    ]);
    expect(derivedCodexThreadIDs).toEqual(["th-1"]);
    // 自動適用値はメタデータへ記録され、次周期の追随判定の権威になる。
    expect(store.get("s-codex")?.autoTabTitle).toBe("Codex正式タイトル");
    expect(store.get("s-unnamed")?.autoTabTitle).toBe("最初の発話タイトル");
    expect(store.get("s-stale")?.autoTabTitle).toBe("新AIタイトル");
    expect(store.get("s-named")?.autoTabTitle).toBeUndefined();
  });

  test("Codexのタブ名はApp Server不在でもローカル索引から同期し、200件外・名前の更新にも追随する", async () => {
    const home = makeTempDir("reaper-codex-local-titles");
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome);
    const indexPath = path.join(codexHome, "session_index.jsonl");
    const longTitle = "あ".repeat(59) + " 正式名の末尾";
    const renamedLongTitle = "あ".repeat(59) + " 変更した末尾";
    // 古い生存会話が thread/list の上位 200 件の外にあっても、タイトルを失わない。
    const index = [
      { id: "th-old", thread_name: "古い生存会話" },
      ...Array.from({ length: 205 }, (_, i) => ({ id: `other-${i}`, thread_name: `他の会話${i}` })),
      { id: "th-new", thread_name: `  ${longTitle}  ` },
      { id: "th-manual", thread_name: "自動タイトル" },
    ];
    fs.writeFileSync(indexPath, index.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const store = makeTempStore();
    const tabs = new Map([
      ["s-old", { tabId: "w1:t1", label: "1" }],
      ["s-new", { tabId: "w1:t2", label: "前の正式名" }],
      ["s-manual", { tabId: "w1:t3", label: "手動のタブ名" }],
      ["s-unnamed", { tabId: "w1:t4", label: "4" }],
    ]);
    for (const [name, threadId] of [
      ["s-old", "th-old"], ["s-new", "th-new"],
      ["s-manual", "th-manual"], ["s-unnamed", "th-unnamed"],
    ] as const) {
      store.put({
        name, cwd: "/w", createdAt: 1, backend: "herdr", agent: "codex", providerSessionId: threadId,
        ...(name === "s-new" ? { autoTabTitle: "前の正式名" } : {}),
      });
    }
    const renamed: [string, string | null][] = [];
    const ops: HerdrReaperOps = {
      list: async () => [...tabs.keys()].map((name) => ({ name, cwd: "/w", alive: true, backend: "herdr" })),
      agentProcessAlive: async () => true,
      kill: async () => {},
      tabInfoByName: async () => tabs,
      setDisplayTitle: async (name, title) => {
        renamed.push([name, title]);
        tabs.get(name)!.label = title!;
      },
    };
    const options = {
      runner: runnerWithSessions([]).runner, heartbeatDir: makeTempDir("reaper-codex-heartbeat"),
      metadataStore: store, timeoutSeconds: TIMEOUT, now: NOW, herdrOps: ops,
    };
    vi.stubEnv("HOME", home);
    vi.stubEnv("TAILII_CODEX_APP_SERVER_HOME", codexHome);
    try {
      // deriveCodexTitle は注入せず、製品と同じ導出を使う。App Server はテスト隔離先で停止中。
      await reaperTick(options);
      expect(renamed).toEqual([["s-new", longTitle], ["s-old", "古い生存会話"]]);
      expect(store.get("s-new")?.autoTabTitle).toBe(longTitle);
      expect(store.get("s-manual")?.autoTabTitle).toBeUndefined();
      expect(tabs.get("s-unnamed")?.label).toBe("4");

      fs.appendFileSync(indexPath, JSON.stringify({ id: "th-new", thread_name: renamedLongTitle }) + "\n");
      await reaperTick(options);
      expect(renamed).toEqual([
        ["s-new", longTitle], ["s-old", "古い生存会話"], ["s-new", renamedLongTitle],
      ]);
      expect(store.get("s-new")?.autoTabTitle).toBe(renamedLongTitle);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("herdr セッションも idle timeout 超過で pane close(kill) される", async () => {
    const dir = makeTempDir("reaper-herdr");
    const tmux = runnerWithSessions([]);
    const { ops, killedNames } = herdrOpsWith({ names: ["s-hold", "s-hfresh"] });
    writeHeartbeat(dir, "s-hold", { ts: NOW - TIMEOUT, state: "idle" });
    writeHeartbeat(dir, "s-hfresh", { ts: NOW - 10, state: "idle" });

    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
    });

    expect(result.killed).toEqual(["s-hold"]);
    expect(killedNames).toEqual(["s-hold"]);
    expect(readHeartbeat(dir, "s-hold")).toBeNull();
    expect(readHeartbeat(dir, "s-hfresh")).not.toBeNull();
    expect(result.liveCount).toBe(2);
  });

  test("herdr はサーバー所有会話だけを保護し、同じ cwd の別会話は回収する。停止後は通常の猶予で回収", async () => {
    const dir = makeTempDir("reaper-herdr-server-protect");
    const tmux = runnerWithSessions([]);
    const store = makeTempStore();
    store.put({ name: "s-preview", cwd: "/work/site", createdAt: 1, backend: "herdr" });
    store.put({ name: "s-other", cwd: "/work/site", createdAt: 1, backend: "herdr" });
    const { ops, killedNames } = herdrOpsWith({
      names: ["s-preview", "s-other"], panePids: { "s-preview": 100, "s-other": 200 },
    });
    for (const name of ["s-preview", "s-other"]) {
      writeHeartbeat(dir, name, { ts: NOW - TIMEOUT, state: "idle" });
    }
    let detections = 0;

    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
      listLocalServers: async () => {
        detections += 1;
        return {
          servers: [{ pid: 120, command: "node", cwd: "/work/site/frontend" }],
          parents: new Map([[120, 110], [110, 100], [100, 1], [200, 1]]),
        };
      },
    });

    expect(result.killed).toEqual(["s-other"]);
    expect(killedNames).toEqual(["s-other"]);
    expect(detections).toBe(1);
    expect(readHeartbeat(dir, "s-preview")).toEqual({
      ts: NOW,
      state: "idle",
      event: "daemon-local-server",
    });

    ops.list = async () => [{ name: "s-preview", cwd: "/work/site", alive: true, backend: "herdr" }];
    const afterStop = await reaperTick({
      runner: tmux.runner, heartbeatDir: dir, metadataStore: store, timeoutSeconds: TIMEOUT,
      now: NOW + TIMEOUT, herdrOps: ops,
      listLocalServers: async () => ({ servers: [], parents: new Map() }),
    });
    expect(afterStop.killed).toEqual(["s-preview"]);
  });

  test.each(["tailii", "default"])("herdr %s で native Claude 自身の待受では延命せず、子の開発サーバーは保護する", async (herdrSession) => {
    const dir = makeTempDir("reaper-native-claude-listener");
    const store = makeTempStore();
    for (const name of ["s-idle", "s-preview"]) {
      store.put({ name, cwd: "/work/site", createdAt: 1, backend: "herdr", herdrSession });
      writeHeartbeat(dir, name, { ts: NOW - TIMEOUT, state: "idle" });
    }
    const { ops, killedNames } = herdrOpsWith({
      names: ["s-idle", "s-preview"], panePids: { "s-idle": 100, "s-preview": 200 },
    });
    const result = await reaperTick({
      runner: runnerWithSessions([]).runner, heartbeatDir: dir, metadataStore: store,
      timeoutSeconds: TIMEOUT, now: NOW, herdrOps: ops, claudeSessionsDir: null,
      listLocalServers: () => listLocalServerProcesses([], async (command) => command === "lsof"
        ? { ok: true, stdout: "p100\nc2.1.325\nf4\np200\nc2.1.325\nf5\np220\ncnode\nf6\n" }
        : { ok: true, stdout: "100 1 ttys001 claude\n200 1 ttys002 claude\n220 200 ttys002 /usr/local/bin/node\n" }),
    });
    expect(result.killed).toEqual(["s-idle"]);
    expect(killedNames).toEqual(["s-idle"]);
    expect(readHeartbeat(dir, "s-idle")).toBeNull();
    expect(readHeartbeat(dir, "s-preview")?.event).toBe("daemon-local-server");
  });

  test.each(["codex", "claude", "/usr/local/bin/codex"])(
    "%s 自身の待受だけでは延命しない（親子関係の検出不能でも影響しない）", async (command) => {
      const dir = makeTempDir("reaper-agent-listener");
      const store = makeTempStore();
      store.put({ name: "s-idle", cwd: "/work/site", createdAt: 1, backend: "herdr", agent: "codex" });
      const { ops } = herdrOpsWith({ names: ["s-idle"], panePids: { "s-idle": 100 } });
      ops.paneProcessId = async () => { throw new Error("不要な所有判定"); };
      writeHeartbeat(dir, "s-idle", { ts: NOW - TIMEOUT, state: "idle" });
      const result = await reaperTick({
        runner: runnerWithSessions([]).runner, heartbeatDir: dir, metadataStore: store,
        timeoutSeconds: TIMEOUT, now: NOW, herdrOps: ops,
        listLocalServers: async () => ({ servers: [{ pid: 100, command, cwd: "/work/site" }], parents: null }),
      });
      expect(result.killed).toEqual(["s-idle"]);
    },
  );

  test("同じ cwd でも pane から切り離されたサーバーでは延命しない", async () => {
    const dir = makeTempDir("reaper-detached-server");
    const store = makeTempStore();
    store.put({ name: "s-idle", cwd: "/work/site", createdAt: 1, backend: "herdr" });
    const { ops } = herdrOpsWith({ names: ["s-idle"], panePids: { "s-idle": 100 } });
    writeHeartbeat(dir, "s-idle", { ts: NOW - TIMEOUT, state: "idle" });
    const result = await reaperTick({
      runner: runnerWithSessions([]).runner, heartbeatDir: dir, metadataStore: store,
      timeoutSeconds: TIMEOUT, now: NOW, herdrOps: ops,
      listLocalServers: async () => ({
        servers: [{ pid: 120, command: "node", cwd: "/work/site" }],
        parents: new Map([[120, 1], [100, 1]]),
      }),
    });
    expect(result.killed).toEqual(["s-idle"]);
  });

  test.each(["parents", "pane", "ancestor"])("%s の取得不能は heartbeat を進めず延期し、次 tick で再試行する", async (missing) => {
    const dir = makeTempDir("reaper-server-owner-unavailable");
    const store = makeTempStore();
    store.put({ name: "s-idle", cwd: "/work/site", createdAt: 1, backend: "herdr" });
    const { ops } = herdrOpsWith({ names: ["s-idle"], panePids: { "s-idle": missing === "pane" ? null : 100 } });
    const stale = { ts: NOW - TIMEOUT, state: "idle" as const };
    writeHeartbeat(dir, "s-idle", stale);
    const options = {
      runner: runnerWithSessions([]).runner, heartbeatDir: dir, metadataStore: store,
      timeoutSeconds: TIMEOUT, now: NOW, herdrOps: ops,
      listLocalServers: async (): Promise<LocalServerProcesses> => ({
        servers: [{ pid: 120, command: "node", cwd: "/work/site" }],
        parents: missing === "parents" ? null : missing === "ancestor"
          ? new Map([[120, 110], [100, 1]]) : new Map([[120, 1], [100, 1]]),
      }),
    };
    expect((await reaperTick(options)).killed).toEqual([]);
    expect(readHeartbeat(dir, "s-idle")).toEqual(stale);
    ops.paneProcessId = async () => 100;
    options.listLocalServers = async () => ({
      servers: [{ pid: 120, command: "node", cwd: "/work/site" }], parents: new Map([[120, 1], [100, 1]]),
    });
    expect((await reaperTick({ ...options, now: NOW + 60 })).killed).toEqual(["s-idle"]);
  });

  test("fresh セッションだけならローカルサーバー検出を呼ばない", async () => {
    const dir = makeTempDir("reaper-server-protect-lazy");
    const tmux = runnerWithSessions([]);
    const { ops } = herdrOpsWith({ names: ["s-fresh"] });
    writeHeartbeat(dir, "s-fresh", { ts: NOW - 10, state: "idle" });
    let detections = 0;

    await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
      listLocalServers: async () => {
        detections += 1;
        return { servers: [], parents: new Map() };
      },
    });

    expect(detections).toBe(0);
  });

  test("ローカルサーバー検出不能なら回収せず、heartbeat を進めず次 tick で再試行する", async () => {
    const dir = makeTempDir("reaper-server-detection-unavailable");
    const tmux = runnerWithSessions([]);
    const store = makeTempStore();
    store.put({ name: "s-preview", cwd: "/work/site", createdAt: 1, backend: "herdr" });
    const { ops, killedNames } = herdrOpsWith({ names: ["s-preview"] });
    const stale = { ts: NOW - TIMEOUT, state: "idle" as const };
    writeHeartbeat(dir, "s-preview", stale);
    let detectionAvailable = false;
    let detections = 0;
    const listLocalServers = async (): Promise<LocalServerProcesses | null> => {
      detections += 1;
      return detectionAvailable ? { servers: [], parents: new Map() } : null;
    };

    const deferred = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
      listLocalServers,
    });

    expect(deferred.killed).toEqual([]);
    expect(killedNames).toEqual([]);
    expect(readHeartbeat(dir, "s-preview")).toEqual(stale);

    detectionAvailable = true;
    const retried = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: store,
      timeoutSeconds: TIMEOUT,
      now: NOW + 60,
      herdrOps: ops,
      listLocalServers,
    });

    expect(retried.killed).toEqual(["s-preview"]);
    expect(killedNames).toEqual(["s-preview"]);
    expect(detections).toBe(2);
  });

  test("herdr claude active はプロセス生存で bump 代行され kill されない", async () => {
    const dir = makeTempDir("reaper-herdr-active");
    const tmux = runnerWithSessions([]);
    const { ops, killedNames } = herdrOpsWith({ names: ["s-hbusy"], agentAlive: true });
    writeHeartbeat(dir, "s-hbusy", { ts: NOW - TIMEOUT * 2, state: "active" });

    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
    });

    expect(result.killed).toEqual([]);
    expect(killedNames).toEqual([]);
    expect(readHeartbeat(dir, "s-hbusy")?.ts).toBe(NOW);
  });

  test("生存中の herdr セッションの heartbeat は残骸回収されない（tmux 生存集合との和）", async () => {
    const dir = makeTempDir("reaper-herdr-reclaim");
    const tmux = runnerWithSessions([]);
    const { ops } = herdrOpsWith({ names: ["s-halive"] });
    writeHeartbeat(dir, "s-halive", { ts: NOW - 10, state: "idle" });
    writeHeartbeat(dir, "s-gone", { ts: NOW - 10, state: "idle" });

    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
      herdrOps: ops,
    });

    expect(result.reclaimed).toEqual(["s-gone"]);
    expect(readHeartbeat(dir, "s-halive")).not.toBeNull();
  });

  test("空 server の回収は生存判定が取れた tick ごとに頼む（tailii の pane 数での判定は ops 側）", async () => {
    const dir = makeTempDir("reaper-herdr-server");
    const tmux = runnerWithSessions([]);
    let stopped = 0;
    const makeOps = (names: string[]): import("../src/hub/reaper.js").HerdrReaperOps => ({
      list: async () =>
        names.map((name) => ({ name, cwd: "/w", alive: true, backend: "herdr" as const })),
      agentProcessAlive: async () => true,
      kill: async () => {},
      stopServerIfEmpty: async () => {
        stopped += 1;
      },
    });
    const base = {
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    };

    // 会話ごとに herdr セッションが分かれたので、ほかのセッションで会話が生きていても専用の
    // tailii は空でありうる（herdr-session-setting）。
    await reaperTick({ ...base, herdrOps: makeOps(["s-h1"]) });
    expect(stopped).toBe(1);

    await reaperTick({ ...base, herdrOps: makeOps([]) });
    expect(stopped).toBe(2);
  });

  test("herdr メタ皆無の既定では herdr 巡回を行わない（純 tmux 環境）", async () => {
    const dir = makeTempDir("reaper-herdr-none");
    const tmux = runnerWithSessions(["cs-t"]);
    writeHeartbeat(dir, "cs-t", { ts: NOW - 10, state: "idle" });

    // herdrOps を省略 = 既定解決。メタに herdr が無いので herdr CLI は組み立てられない
    //（実 HerdrSessionManager が構築されると ENOENT throw で fail-soft だが、ここでは
    //  既定 null になることを liveCount が tmux 分のみである事実で確認する）。
    const result = await reaperTick({
      runner: tmux.runner,
      heartbeatDir: dir,
      metadataStore: makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: NOW,
    });

    expect(result.liveCount).toBe(1);
    expect(result.killed).toEqual([]);
  });
});

describe("reaperTick claude の背景作業の保護", () => {
  const NOW_MS = NOW * 1000;

  /** Claude Code の状態ファイル置き場（`<pid>.json` を並べる）。 */
  function claudeSessionsDir(...records: Record<string, unknown>[]): string {
    const dir = makeTempDir("claude-sessions");
    for (const fields of records) {
      const pid = typeof fields["pid"] === "number" ? fields["pid"] : 4242;
      fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({
        pid,
        sessionId: "sid-1",
        procStart: "Sat Sep 26 23:29:25 2026",
        status: "idle",
        updatedAt: NOW_MS - 60_000,
        statusUpdatedAt: NOW_MS - 60_000,
        ...fields,
      }));
    }
    return dir;
  }

  function oneShot(fireTs: number, fields: Partial<HeartbeatScheduled> = {}): HeartbeatScheduled {
    return { atTs: NOW - TIMEOUT, sessionId: "sid-1", oneShotTs: [fireTs], recurring: [], unparsed: false, ...fields };
  }

  async function tick(options: {
    dir: string;
    runner: MockTmuxRunner;
    sessionsDir: string | null;
    alivePids?: number[];
    now?: number;
    store?: ReturnType<typeof makeTempStore>;
    herdrOps?: HerdrReaperOps | null;
  }) {
    const alive = new Set(options.alivePids ?? [4242]);
    return reaperTick({
      runner: options.runner.runner,
      heartbeatDir: options.dir,
      metadataStore: options.store ?? makeTempStore(),
      timeoutSeconds: TIMEOUT,
      now: options.now ?? NOW,
      claudeSessionsDir: options.sessionsDir,
      claudeProcessAlive: (pid) => alive.has(pid),
      herdrOps: options.herdrOps ?? null,
    });
  }

  test("Stop 後の idle でも背景サブエージェント中（busy）なら bump して kill しない", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-bg"]);
    writeHeartbeat(dir, "cs-bg", { ts: NOW - TIMEOUT, state: "idle", event: "Stop" });
    const sessionsDir = claudeSessionsDir({ tmux: "cs-bg:@0.%1", status: "busy" });

    const result = await tick({ dir, runner, sessionsDir });

    expect(result.killed).toEqual([]);
    expect(readHeartbeat(dir, "cs-bg")).toEqual({ ts: NOW, state: "idle", event: "daemon-claude-working-busy" });
  });

  test("背景シェル（shell）・承認待ち（waiting）も保護し、idle なら従来どおり kill", async () => {
    for (const [status, expectKilled] of [["shell", false], ["waiting", false], ["idle", true]] as const) {
      const dir = makeTempDir("reaper");
      const runner = runnerWithSessions(["cs-bg"]);
      writeHeartbeat(dir, "cs-bg", { ts: NOW - TIMEOUT, state: "idle" });
      const sessionsDir = claudeSessionsDir({ tmux: "cs-bg:@0.%1", status });

      const result = await tick({ dir, runner, sessionsDir });

      expect(result.killed).toEqual(expectKilled ? ["cs-bg"] : []);
    }
  });

  test("状態ファイルの pid が死んでいる（異常終了の残骸）なら保護しない", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-bg"]);
    writeHeartbeat(dir, "cs-bg", { ts: NOW - TIMEOUT, state: "idle" });
    const sessionsDir = claudeSessionsDir({ tmux: "cs-bg:@0.%1", status: "busy" });

    const result = await tick({ dir, runner, sessionsDir, alivePids: [] });

    expect(result.killed).toEqual(["cs-bg"]);
  });

  test("同じ status のまま 24 時間を超えた申告・未来時刻の申告は信用しない", async () => {
    for (const statusUpdatedAt of [NOW_MS - CLAUDE_WORKING_MAX_SECONDS * 1000, NOW_MS + 3600_000]) {
      const dir = makeTempDir("reaper");
      const runner = runnerWithSessions(["cs-bg"]);
      writeHeartbeat(dir, "cs-bg", { ts: NOW - TIMEOUT, state: "idle" });
      const sessionsDir = claudeSessionsDir({ tmux: "cs-bg:@0.%1", status: "busy", statusUpdatedAt });

      const result = await tick({ dir, runner, sessionsDir });

      expect(result.killed).toEqual(["cs-bg"]);
    }
  });

  test("codex セッションは Claude の申告を見ない", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-codex"]);
    const store = makeTempStore();
    store.put({ name: "cs-codex", cwd: "/work", createdAt: NOW - 10_000, agent: "codex" });
    writeHeartbeat(dir, "cs-codex", { ts: NOW - TIMEOUT, state: "idle" });
    const sessionsDir = claudeSessionsDir({ tmux: "cs-codex:@0.%1", status: "busy" });

    const result = await tick({ dir, runner, sessionsDir, store });

    expect(result.killed).toEqual(["cs-codex"]);
  });

  test("tmux は session id で照合しない: 同じ会話の複製インスタンス（Mac のターミナル）の仕事中で守らない", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-dup"]);
    const store = makeTempStore();
    store.put({ name: "cs-dup", cwd: "/work", createdAt: NOW - 10_000, claudeSessionId: "sid-1" });
    writeHeartbeat(dir, "cs-dup", { ts: NOW - TIMEOUT, state: "idle" });
    const sessionsDir = claudeSessionsDir(
      { pid: 100, tmux: "cs-dup:@0.%1", status: "idle" },
      { pid: 200, status: "shell" },
      { pid: 300, tmux: "main:@1.%4", status: "busy" },
    );

    const result = await tick({ dir, runner, sessionsDir, store, alivePids: [100, 200, 300] });

    expect(result.killed).toEqual(["cs-dup"]);
  });

  /** herdr の操作面（前面 pid 取得つき）。 */
  function herdrOps(name: string, pids: number[] | null | undefined): { ops: HerdrReaperOps; killed: string[] } {
    const killedNames: string[] = [];
    return {
      killed: killedNames,
      ops: {
        list: async () => [{ name, cwd: "/w", alive: true, backend: "herdr" as const }],
        agentProcessAlive: async () => true,
        ...(pids !== undefined ? { agentProcessIds: async () => pids } : {}),
        kill: async (target) => {
          killedNames.push(target);
        },
      },
    };
  }

  test("herdr は pane の前面 pid で照合し、同じ session id の別インスタンスを見ない", async () => {
    const store = makeTempStore();
    store.put({ name: "s-h", cwd: "/w", createdAt: NOW - 10_000, backend: "herdr", claudeSessionId: "sid-1" });
    const sessionsDir = claudeSessionsDir(
      { pid: 100, status: "idle" },
      { pid: 200, status: "busy" },
    );
    // [55] = 取れたが一致しない → 同じ session id の複製（200 busy）へ落ちず回収する。
    for (const [pids, expectKilled] of [[[100, 55], true], [[200], false], [[55], true]] as const) {
      const dir = makeTempDir("reaper");
      writeHeartbeat(dir, "s-h", { ts: NOW - TIMEOUT, state: "idle" });
      const { ops, killed: killedNames } = herdrOps("s-h", [...pids]);

      await tick({ dir, runner: runnerWithSessions([]), sessionsDir, store, alivePids: [100, 200], herdrOps: ops });

      expect(killedNames).toEqual(expectKilled ? ["s-h"] : []);
    }
  });

  test("herdr で前面 pid が取れないときだけ session id（tmux 欄の無い記録）に頼る", async () => {
    const store = makeTempStore();
    store.put({ name: "s-h", cwd: "/w", createdAt: NOW - 10_000, backend: "herdr", claudeSessionId: "sid-1" });
    const sessionsDir = claudeSessionsDir({ pid: 200, status: "shell" });
    const dir = makeTempDir("reaper");
    writeHeartbeat(dir, "s-h", { ts: NOW - TIMEOUT, state: "idle" });
    const { ops, killed: killedNames } = herdrOps("s-h", null);

    await tick({ dir, runner: runnerWithSessions([]), sessionsDir, store, alivePids: [200], herdrOps: ops });

    expect(killedNames).toEqual([]);
  });

  test("1 回きりの予約は発火時刻 + 猶予まで保護し、過ぎたら通常どおり kill", async () => {
    const scheduled = oneShot(NOW + 600);
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-loop"]);
    writeHeartbeat(dir, "cs-loop", { ts: NOW - TIMEOUT, state: "idle", scheduled });

    const first = await tick({ dir, runner, sessionsDir: null });
    expect(first.killed).toEqual([]);
    // bump しても予約の記録は保持する。
    expect(readHeartbeat(dir, "cs-loop")).toEqual({
      ts: NOW, state: "idle", event: "daemon-claude-scheduled", scheduled,
    });

    // 発火せず（ターンも Stop も来ず）猶予を過ぎた → 最後の bump から timeout 後に kill。
    const later = NOW + 600 + SCHEDULED_ONE_SHOT_GRACE_SECONDS;
    writeHeartbeat(dir, "cs-loop", { ts: later - TIMEOUT, state: "idle" });
    const second = await tick({ dir, runner, sessionsDir: null, now: later });
    expect(second.killed).toEqual(["cs-loop"]);
  });

  test("予約があってもエージェントプロセスが死んでいれば保護しない（予約はプロセス内にしか無い）", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-loop"], "zsh");
    writeHeartbeat(dir, "cs-loop", { ts: NOW - TIMEOUT, state: "idle", scheduled: oneShot(NOW + 600) });

    const result = await tick({ dir, runner, sessionsDir: null });

    expect(result.killed).toEqual(["cs-loop"]);
  });

  test("同じ pane で別の会話が起動し直されていたら、古い会話の予約では守らない", async () => {
    for (const [liveSessionId, expectKilled] of [["sid-new", true], ["sid-1", false]] as const) {
      const dir = makeTempDir("reaper");
      const runner = runnerWithSessions(["cs-loop"]);
      writeHeartbeat(dir, "cs-loop", { ts: NOW - TIMEOUT, state: "idle", scheduled: oneShot(NOW + 600) });
      const sessionsDir = claudeSessionsDir({ tmux: "cs-loop:@0.%1", status: "idle", sessionId: liveSessionId });

      const result = await tick({ dir, runner, sessionsDir });

      expect(result.killed).toEqual(expectKilled ? ["cs-loop"] : []);
    }
  });

  test("予約の持ち主は pid で照合する（/clear で session id が変わっても予約は残る）", async () => {
    for (const [livePid, expectKilled] of [[4242, false], [5151, true]] as const) {
      const dir = makeTempDir("reaper");
      const runner = runnerWithSessions(["cs-loop"]);
      writeHeartbeat(dir, "cs-loop", {
        ts: NOW - TIMEOUT, state: "idle", scheduled: oneShot(NOW + 600, { pid: 4242, sessionId: "sid-before-clear" }),
      });
      const sessionsDir = claudeSessionsDir({ pid: livePid, tmux: "cs-loop:@0.%1", sessionId: "sid-after-clear" });

      const result = await tick({ dir, runner, sessionsDir, alivePids: [livePid] });

      expect(result.killed).toEqual(expectKilled ? ["cs-loop"] : []);
    }
  });

  test("同じ tmux セッションに teammate の Claude がいても、予約の持ち主（リーダー）を見つけて守る", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-team"]);
    writeHeartbeat(dir, "cs-team", { ts: NOW - TIMEOUT, state: "idle", scheduled: oneShot(NOW + 600, { pid: 72209 }) });
    // 辞書順では teammate（100500）が先に並ぶ。
    const sessionsDir = claudeSessionsDir(
      { pid: 72209, tmux: "cs-team:@0.%0" },
      { pid: 100500, tmux: "cs-team:@0.%3" },
    );

    const result = await tick({ dir, runner, sessionsDir, alivePids: [72209, 100500] });

    expect(result.killed).toEqual([]);
  });

  test("予約の pid が分かっていれば、状態ファイルの照合が外れても持ち主の生存を直接確かめる", async () => {
    // 照合が外れる = 置き場の食い違い等で当該セッションの記録が 0 件。
    for (const [alivePids, expectKilled] of [[[4242], false], [[], true]] as const) {
      const dir = makeTempDir("reaper");
      const runner = runnerWithSessions(["cs-loop"]);
      writeHeartbeat(dir, "cs-loop", { ts: NOW - TIMEOUT, state: "idle", scheduled: oneShot(NOW + 600, { pid: 4242 }) });

      const result = await tick({ dir, runner, sessionsDir: makeTempDir("claude-sessions-empty"), alivePids: [...alivePids] });

      expect(result.killed).toEqual(expectKilled ? ["cs-loop"] : []);
    }
  });

  test("エージェントプロセスの死亡で idle へ降格するとき、予約の記録も消す", async () => {
    const dir = makeTempDir("reaper");
    const runner = runnerWithSessions(["cs-crash"], "zsh");
    writeHeartbeat(dir, "cs-crash", { ts: NOW - TIMEOUT, state: "active", scheduled: oneShot(NOW + 600) });

    const result = await tick({ dir, runner, sessionsDir: null });

    expect(result.demoted).toEqual(["cs-crash"]);
    expect(readHeartbeat(dir, "cs-crash")?.scheduled).toBeUndefined();
  });

  test("繰り返し予約は最初に見てから 7 日 + 最終発火の猶予、1 回きりも記録から 7 日、解釈不能は 24 時間", () => {
    const base = { atTs: NOW, oneShotTs: [], recurring: [], unparsed: false };
    const recurring = { ...base, recurring: [{ id: "c1", firstSeenTs: NOW - 3600 }] };
    const recurringEnd = NOW - 3600 + SCHEDULED_MAX_SECONDS + SCHEDULED_RECURRING_FINAL_GRACE_SECONDS;
    // Stop のたびに atTs が進んでも、失効は最初に見た時刻から数える。
    expect(scheduledPending({ ...recurring, atTs: recurringEnd - 10 }, recurringEnd - 1)).toBe(true);
    expect(scheduledPending({ ...recurring, atTs: recurringEnd - 10 }, recurringEnd)).toBe(false);
    expect(scheduledPending({ ...base, unparsed: true }, NOW + SCHEDULED_UNPARSED_MAX_SECONDS - 1)).toBe(true);
    expect(scheduledPending({ ...base, unparsed: true }, NOW + SCHEDULED_UNPARSED_MAX_SECONDS)).toBe(false);
    expect(scheduledPending(base, NOW)).toBe(false);
    // 期限切れの 1 回きりが翌年の一致として記録されても、記録から 7 日で保護を外す。
    const farOneShot = { ...base, oneShotTs: [NOW + 365 * 24 * 3600] };
    expect(scheduledPending(farOneShot, NOW + SCHEDULED_MAX_SECONDS - 1)).toBe(true);
    expect(scheduledPending(farOneShot, NOW + SCHEDULED_MAX_SECONDS)).toBe(false);
  });

  test("hub の処理完了書込（scheduled 未指定）は Stop hook の予約記録を消さない", () => {
    const dir = makeTempDir("reaper");
    const scheduled = oneShot(NOW + 600);
    writeHeartbeat(dir, "cs-keep", { ts: NOW, state: "idle", event: "Stop", scheduled });
    writeHeartbeat(dir, "cs-keep", { ts: NOW + 1, state: "idle", event: "hub-processing-done" });
    expect(readHeartbeat(dir, "cs-keep")?.scheduled).toEqual(scheduled);
    // Stop hook が予約なし（null）を書いたら消える。
    writeHeartbeat(dir, "cs-keep", { ts: NOW + 2, state: "idle", event: "Stop", scheduled: null });
    expect(readHeartbeat(dir, "cs-keep")?.scheduled).toBeUndefined();
  });
});

// Tailii が会話名を作る場所と頭（`isTailiiSessionName` の一覧と合わせる）:
//   - iOS: `s-<8 桁>`（新しい会話）・`cs-<会話 id 先頭>`（会話 id から起こした pane）
//   - engine: `cs-original-<会話 id>`（開き直しの別名）
//   - Web: `web-<24 桁の 16 進>`（`web/src/domain/newSession.ts`）
//   - host: `s-ops<24 桁>`（ops chat・承認された操作）・`s-cli<16 桁>`（旧 chat・Bot のタスク）・`s-tsk<16 桁>`（タスク）
describe("reaperTick: Tailii の会話名の形", () => {
  const WEB = "web-0123456789abcdef01234567";

  test("Web で作った会話は tmux / herdr の生存一覧に入り、heartbeat があっても回収（退役）されない", async () => {
    const dir = makeTempDir("reaper-web-live");
    const runner = runnerWithSessions([WEB]);
    writeHeartbeat(dir, WEB, { ts: NOW - 10, state: "active" });
    const tmuxResult = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: makeTempStore(), timeoutSeconds: TIMEOUT, now: NOW, herdrOps: null,
    });
    expect(tmuxResult.reclaimed).toEqual([]);
    expect(tmuxResult.liveCount).toBe(1);
    expect(readHeartbeat(dir, WEB)).toMatchObject({ state: "active" });

    const herdrDir = makeTempDir("reaper-web-herdr");
    const herdrWeb = "web-fedcba9876543210fedcba98";
    writeHeartbeat(herdrDir, herdrWeb, { ts: NOW - 10, state: "idle" });
    const herdrResult = await reaperTick({
      runner: runnerWithSessions([]).runner, heartbeatDir: herdrDir, metadataStore: makeTempStore(), timeoutSeconds: TIMEOUT, now: NOW,
      herdrOps: {
        list: async () => [{ name: herdrWeb, cwd: "/w", alive: true, backend: "herdr" as const }],
        agentProcessAlive: async () => true,
        kill: async () => { throw new Error("kill しない"); },
      },
    });
    expect(herdrResult.reclaimed).toEqual([]);
    expect(herdrResult.liveCount).toBe(1);
    expect(readHeartbeat(herdrDir, herdrWeb)).not.toBeNull();
  });

  test("Web の会話にもほかの会話と同じ放置の自動終了が効く", async () => {
    const dir = makeTempDir("reaper-web-idle");
    const runner = runnerWithSessions([WEB]);
    writeHeartbeat(dir, WEB, { ts: NOW - TIMEOUT, state: "idle" });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: makeTempStore(), timeoutSeconds: TIMEOUT, now: NOW, herdrOps: null,
      claudeSessionsDir: null,
    });
    expect(result.killed).toEqual([WEB]);
  });

  test("web- で始まっても Web の会話の形でない tmux セッション（利用者のもの）には触れず、その heartbeat も回収しない", async () => {
    const dir = makeTempDir("reaper-web-foreign");
    const runner = runnerWithSessions(["web-server", "web-0123", "web-0123456789ABCDEF01234567"]);
    writeHeartbeat(dir, "web-server", { ts: NOW - TIMEOUT, state: "idle" });
    writeHeartbeat(dir, "custom-name", { ts: NOW - TIMEOUT, state: "idle" });
    const result = await reaperTick({
      runner: runner.runner, heartbeatDir: dir, metadataStore: makeTempStore(), timeoutSeconds: TIMEOUT, now: NOW, herdrOps: null,
    });
    expect(result.liveCount).toBe(0);
    expect(killed(runner)).toEqual([]);
    // 形に当たらない名前は「消えた会話」として退役させない（heartbeat も触らない）。
    expect(result.reclaimed).toEqual([]);
    expect(listHeartbeatSessions(dir).sort()).toEqual(["custom-name", "web-server"]);
  });

  test("Tailii が作る会話名の頭だけを管理する", () => {
    for (const name of ["s-1a2b3c4d", "cs-1a2b3c4d", "cs-original-1a2b", "s-ops0123", "s-cli0123", "s-tsk0123", WEB]) {
      expect(isTailiiSessionName(name), name).toBe(true);
    }
    for (const name of ["main", "dev-server", "csx-notours", "web-server", "web-0123", "webx-0123456789abcdef01234567", "S-1a2b"]) {
      expect(isTailiiSessionName(name), name).toBe(false);
    }
  });
});
