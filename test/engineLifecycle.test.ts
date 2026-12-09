// engineLifecycle.test.ts — Engine アイドルライフサイクル / ページング結線テスト
// Swift 版 EngineLifecycleTests.swift の移植（session-list-lifecycle 2.3/3.3）。

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";

// 本体の `sleep` を、テストごとに「待たない」へ切り替えられるようにする（既定は本物のまま）。
// 画面を返すスタブだけで手順を確かめるテストが、本番と同じ待ち（数百 ms × 回数）を実時間で待たないため。
// 待たないときも setImmediate で 1 回イベントループへ戻す（ポーリングが I/O を止めない）。
const sleepControl = vi.hoisted(() => ({ fast: false }));
vi.mock("../src/shared/sleep.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/shared/sleep.js")>();
  return {
    ...real,
    sleep: (ms: number): Promise<void> =>
      sleepControl.fast ? new Promise<void>((resolve) => setImmediate(resolve)) : real.sleep(ms),
  };
});
/** このテストの間だけ、本体の `sleep` を待たせない。 */
function skipHostSleeps(): void {
  sleepControl.fast = true;
  onTestFinished(() => { sleepControl.fast = false; });
}

import { sendSessionProcessingToEngine } from "../src/hub/engineRelaySocket.js";
import { readHeartbeat, writeHeartbeat, type Heartbeat } from "../src/sessions/heartbeat.js";
import type { EngineLauncher } from "../src/commands/launch.js";
import { decodeControlMessage } from "../src/protocol.js";
import { SessionListService } from "../src/sessions/sessionListService.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { claudeAccountDialog } from "../src/shared/claudeAccountDialog.js";
import {
  MockTmuxRunner,
  makeTempDir,
  makeTempStore,
  ok,
  startEngine,
  waitForCommand,
} from "./helpers.js";
import { canListenUnixSocket, tempSocketPath } from "./socketHelpers.js";

// 更新時刻を全て未解決（null）にする provider → 並びは名前昇順で決定的。
const unresolvedProvider = (): null => null;

/** heartbeat ファイルが条件を満たすまでポーリングで待つ。 */
async function waitForHeartbeat(
  dir: string,
  session: string,
  predicate: (heartbeat: Heartbeat) => boolean,
  timeoutMs = 5000,
): Promise<Heartbeat | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const heartbeat = readHeartbeat(dir, session);
    if (heartbeat !== null && predicate(heartbeat)) return heartbeat;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return null;
}

describe("Engine — アイドルライフサイクル/ページング", () => {
  // MARK: 1. ページング応答

  test("session_list_request(limit) にページ応答（nextCursor 付き）を返す（2.1〜2.4）", async () => {
    const store = makeTempStore();
    const names = Array.from({ length: 7 }, (_, i) => `s${i + 1}`);
    for (const n of names) store.put({ name: n, cwd: `/tmp/${n}`, createdAt: 0 });
    const live = names.join("\n") + "\n";
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok(live) : ok("")));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const service = new SessionListService(mgr, unresolvedProvider);

    const engine = startEngine({
      sessionManager: mgr,
      sessionListService: service,
      metadataStore: store,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"P1","limit":5,"type":"session_list_request","v":1}');
    const line = await engine.lines.nextOfType("session_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "session_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.id).toBe("P1");
    expect(msg.sessions).toHaveLength(5);
    expect(msg.sessions.map((s) => s.name)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(msg.nextCursor).toBeDefined();

    await engine.teardown();
  });

  // MARK: 2. idle_hint 記録

  test("session_idle_hint で heartbeat にアイドル起点が記録される（4.2）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const heartbeatDir = makeTempDir("heartbeat");

    const engine = startEngine({ sessionManager: mgr, heartbeatDir });
    await engine.lines.nextOfType("channel_hello");

    const before = Math.floor(Date.now() / 1000);
    engine.writeLine('{"id":"H1","name":"work","type":"session_idle_hint","v":1}');

    // 離脱は計時リセット（bump）。未採番なら idle として作られ、ts は今。
    const heartbeat = await waitForHeartbeat(heartbeatDir, "work", (hb) => hb.ts >= before);
    expect(heartbeat?.state).toBe("idle");
    expect(heartbeat?.event).toBe("chat-leave");

    await engine.teardown();
  });

  test("session_idle_hint は処理中（active）の state を idle へ降格させない", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const heartbeatDir = makeTempDir("heartbeat");
    // 処理中に chat を離脱した状況: hook が書いた active が残っている。
    writeHeartbeat(heartbeatDir, "work", { ts: 100, state: "active", event: "PreToolUse" });

    const engine = startEngine({ sessionManager: mgr, heartbeatDir });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"H1b","name":"work","type":"session_idle_hint","v":1}');

    const heartbeat = await waitForHeartbeat(heartbeatDir, "work", (hb) => hb.ts > 100);
    expect(heartbeat?.state).toBe("active");

    await engine.teardown();
  });

  // MARK: 3. reattach 生存 → 即 attached

  test("生存 session_reattach は即 attached 応答（4.4）", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 0 });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("work\n");
      if (args[0] === "capture-pane") return ok("hi\n");
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const resumeCalls: string[][] = [];
    const resume: EngineLauncher = async (cwd, name) => {
      resumeCalls.push([cwd, name]);
      return { exitCode: 0, errorText: "" };
    };

    const heartbeatDir = makeTempDir("heartbeat");
    const engine = startEngine({
      sessionManager: mgr,
      metadataStore: store,
      heartbeatDir,
      resumeLauncher: resume,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"R1","name":"work","type":"session_reattach","v":1}');
    const line = await engine.lines.nextOfType("session_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "session_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.id).toBe("R1");
    expect(msg.sessions.map((s) => s.name)).toEqual(["work"]);
    expect(resumeCalls).toEqual([]);
    // 再アクティブ化 = heartbeat 更新（reaper daemon の計時リセット）。
    expect(readHeartbeat(heartbeatDir, "work")?.event).toBe("chat-open");

    await engine.teardown();
  });

  test("tmux が生存しても Claude が終了してシェルだけなら resume 再起動する", async () => {
    const store = makeTempStore();
    store.put({ name: "shell-only", cwd: "/tmp/shell-only", createdAt: 0,
      providerSessionId: "conversation-shell" });
    let killed = false;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok(killed ? "" : "shell-only\n");
      if (args[0] === "display-message") return ok("zsh\n");
      if (args[0] === "kill-session") killed = true;
      return ok("");
    });
    const resumeCalls: string[][] = [];
    const resume: EngineLauncher = async (cwd, name, _base, resumeSessionId) => {
      resumeCalls.push([cwd, name, resumeSessionId ?? ""]);
      return { exitCode: 0, errorText: "" };
    };
    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      launcher: resume,
      resumeLauncher: resume,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"R-shell","name":"shell-only","type":"session_reattach","v":1}');
    await engine.lines.nextOfType("session_list_response");

    expect(runner.recorded).toContainEqual(["kill-session", "-t", "shell-only"]);
    expect(resumeCalls).toEqual([["/tmp/shell-only", "shell-only", "conversation-shell"]]);
    await engine.teardown();
  });

  // MARK: 4. reattach メタあり tmux 不在 → resume 再起動

  test("メタあり・tmux 不在の reattach は resume 再起動して attached（4.6）", async () => {
    const store = makeTempStore();
    store.put({ name: "resumed", cwd: "/tmp/resumed", createdAt: 0 });
    // tmux は空（kill 済み = 不在）。
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const resumeCalls: { cwd: string; name: string }[] = [];
    const resume: EngineLauncher = async (cwd, name) => {
      resumeCalls.push({ cwd, name });
      return { exitCode: 0, errorText: "" };
    };

    const engine = startEngine({
      sessionManager: mgr,
      metadataStore: store,
      resumeLauncher: resume,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"R2","name":"resumed","type":"session_reattach","v":1}');
    const line = await engine.lines.nextOfType("session_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "session_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.id).toBe("R2");
    // resume 再起動応答も backend を明示する（メタ未記録 = tmux）。
    expect(msg.sessions).toEqual([
      { name: "resumed", cwd: "/tmp/resumed", alive: true, backend: "tmux" },
    ]);
    expect(resumeCalls.map((c) => c.name)).toEqual(["resumed"]);
    expect(resumeCalls[0]?.cwd).toBe("/tmp/resumed");

    await engine.teardown();
  });

  test("herdr メタの reattach resume 再起動応答は backend=herdr と会話 id を載せる（session-backend）", async () => {
    // 2026-09-06 実機: 起動直後の herdr pane が reattach で不在扱いになり resume 再起動した
    // 応答に backend 欄が無く、iOS が herdr 会話を tmux 表示のまま固定した回帰。
    // tmux 側 manager は herdr メタを列挙・reattach しない（不在扱い）ので、engine の
    // resume 再起動経路に入る。launcher mock はメタを書き換えないため、応答は記録済み
    // メタ（backend/claudeSessionId/providerSessionId）から組まれることを確認する。
    const store = makeTempStore();
    store.put({
      name: "s-herdr", cwd: "/tmp/herdr", createdAt: 0, backend: "herdr",
      herdrPaneId: "w4:p2", claudeSessionId: "sid-herdr", providerSessionId: "sid-herdr",
    });
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const resume: EngineLauncher = async () => ({ exitCode: 0, errorText: "" });

    const engine = startEngine({
      sessionManager: mgr,
      metadataStore: store,
      launcher: resume,
      resumeLauncher: resume,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"R-herdr","name":"s-herdr","type":"session_reattach","v":1}');
    const line = await engine.lines.nextOfType("session_list_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "session_list_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.id).toBe("R-herdr");
    expect(msg.sessions).toEqual([{
      name: "s-herdr", cwd: "/tmp/herdr", alive: true, backend: "herdr",
      claudeSessionId: "sid-herdr", providerSessionId: "sid-herdr",
    }]);

    await engine.teardown();
  });

  // MARK: 5. reattach メタ無し → not_found

  test("メタ無しの reattach は error(session_not_found)（従来挙動維持）", async () => {
    const store = makeTempStore(); // 空（メタ無し）
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const resumeCalls: string[] = [];
    const resume: EngineLauncher = async (_cwd, name) => {
      resumeCalls.push(name);
      return { exitCode: 0, errorText: "" };
    };

    const engine = startEngine({
      sessionManager: mgr,
      metadataStore: store,
      resumeLauncher: resume,
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"R3","name":"ghost","type":"session_reattach","v":1}');
    const line = await engine.lines.nextOfType("error");
    const msg = decodeControlMessage(line);
    if (msg.type !== "error") throw new Error(`error 型でない: ${msg.type}`);
    expect(msg.code).toBe("session_not_found");
    expect(resumeCalls).toEqual([]);

    await engine.teardown();
  });

  // MARK: 6. 処理中/処理完了の heartbeat 反映（session_processing → reaper daemon の判定権威）

  test("session_processing active/done が heartbeat の state に反映される", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-processing");
    fs.rmSync(relayPath, { force: true });
    const store = makeTempStore();
    store.put({ name: "busy1", cwd: "/tmp/busy1", createdAt: 0 });
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const heartbeatDir = makeTempDir("heartbeat");

    const engine = startEngine({
      sessionManager: mgr,
      metadataStore: store,
      heartbeatDir,
      engineRelaySocketPath: relayPath,
    });
    await engine.lines.nextOfType("channel_hello");

    // 処理開始（hook / codex turn controller 相当）→ active。
    await sendSessionProcessingToEngine(
      { type: "session_processing", session: "busy1", state: "active" },
      relayPath,
    );
    const active = await waitForHeartbeat(heartbeatDir, "busy1", (hb) => hb.state === "active");
    expect(active?.event).toBe("hub-processing");

    // 処理完了 → idle（以後 reaper daemon が timeout 計時する）。
    await sendSessionProcessingToEngine(
      { type: "session_processing", session: "busy1", state: "done" },
      relayPath,
    );
    const idle = await waitForHeartbeat(heartbeatDir, "busy1", (hb) => hb.state === "idle");
    expect(idle?.event).toBe("hub-processing-done");
    // engine 自身は kill しない（kill は reaper daemon の責務）。
    const killArgs = JSON.stringify(["kill-session", "-t", "busy1"]);
    expect(runner.recorded.some((cmd) => JSON.stringify(cmd) === killArgs)).toBe(false);

    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  // MARK: 6.3. 表示中/処理中セッションの定期 bump（reaper daemon への生存通知）

  test("開いている会話と処理中セッションは定期 tick で heartbeat が bump される", async () => {
    if (!(await canListenUnixSocket())) return;
    const relayPath = tempSocketPath("engine-tick");
    fs.rmSync(relayPath, { force: true });
    const store = makeTempStore();
    store.put({ name: "s-work", cwd: "/tmp/s-work", createdAt: 0 });
    store.put({ name: "s-turn", cwd: "/tmp/s-turn", createdAt: 0, agent: "codex" });
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "ls") return ok("s-work\ns-turn\n");
      if (args[0] === "capture-pane") return ok("hi\n");
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store });
    const heartbeatDir = makeTempDir("heartbeat");
    const hub = new SessionHub({
      runner: runner.runner,
      heartbeatDir,
      metadataStore: store,
      timeoutSeconds: 1800,
    });

    const engine = startEngine({
      sessionManager: mgr,
      metadataStore: store,
      heartbeatDir,
      engineRelaySocketPath: relayPath,
      hub,
    });
    await engine.lines.nextOfType("channel_hello");

    // 会話を開く（activeChatSession = s-work）。
    engine.writeLine('{"id":"R9","name":"s-work","type":"session_reattach","v":1}');
    await engine.lines.nextOfType("session_list_response");
    const opened = readHeartbeat(heartbeatDir, "s-work");
    expect(opened).not.toBeNull();

    // 処理中セッション（chat 非表示）も tick の bump 対象。
    await sendSessionProcessingToEngine(
      { type: "session_processing", session: "s-turn", state: "active" },
      relayPath,
    );
    const turnStart = await waitForHeartbeat(heartbeatDir, "s-turn", (hb) => hb.state === "active");
    expect(turnStart).not.toBeNull();

    // 周期実行者である Hub を明示 tick し、双方の state を保持したまま bump する。
    await hub.tick();
    expect(readHeartbeat(heartbeatDir, "s-work")).toMatchObject({ event: "hub-tick" });
    expect(readHeartbeat(heartbeatDir, "s-turn")).toMatchObject({ event: "hub-processing", state: "active" });

    await engine.teardown();
    fs.rmSync(relayPath, { force: true });
  });

  // MARK: 6.5. resume 再開は heartbeat を更新する（stale 起点による会話中 kill の根治）

  test("session_start(resume) は stale な heartbeat を更新する（再開直後の reaper kill 防止）", async () => {
    const store = makeTempStore();
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("cs-res1\n") : ok("")));
    const launcher: EngineLauncher = async (cwd, name) => {
      store.put({ name, cwd, createdAt: 7 });
      return { exitCode: 0, errorText: "" };
    };
    const heartbeatDir = makeTempDir("heartbeat");
    // 前回離脱時の idle 起点が 30 分以上前のまま残っている状況を再現する。
    writeHeartbeat(heartbeatDir, "cs-res1", { ts: 0, state: "idle", event: "chat-leave" });

    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      launcher,
      heartbeatDir,
    });
    await engine.lines.nextOfType("channel_hello");

    const before = Math.floor(Date.now() / 1000);
    engine.writeLine(
      '{"cwd":"/tmp/res1","id":"SR1","name":"cs-res1","resumeSessionId":"sid-res1","type":"session_start","v":1}',
    );
    await engine.lines.nextOfType("session_list_response");

    // 再開成功で heartbeat の ts が更新されている（reaper daemon の次 tick で殺されない）。
    const heartbeat = readHeartbeat(heartbeatDir, "cs-res1");
    expect(heartbeat).not.toBeNull();
    expect(heartbeat!.ts).toBeGreaterThanOrEqual(before);

    await engine.teardown();
  });

  test("session_start resume の生存エイリアス再利用も heartbeat を更新する", async () => {
    const store = makeTempStore();
    const sessionId = "f622acb5-1111-2222-3333-444444444444";
    store.put({ name: "s-alias", cwd: "/tmp/alias", createdAt: 7, claudeSessionId: sessionId });
    const runner = new MockTmuxRunner((args) => (args[0] === "ls" ? ok("s-alias\n") : ok("")));
    const launcher: EngineLauncher = async () => ({ exitCode: 0, errorText: "" });
    const heartbeatDir = makeTempDir("heartbeat");
    writeHeartbeat(heartbeatDir, "s-alias", { ts: 0, state: "idle", event: "chat-leave" });

    const engine = startEngine({
      sessionManager: new TmuxSessionManager({ runner: runner.runner, store }),
      metadataStore: store,
      launcher,
      heartbeatDir,
    });
    await engine.lines.nextOfType("channel_hello");

    const before = Math.floor(Date.now() / 1000);
    engine.writeLine(
      `{"cwd":"/tmp/alias","id":"SR2","name":"cs-f622acb5","resumeSessionId":"${sessionId}","type":"session_start","v":1}`,
    );
    await engine.lines.nextOfType("session_list_response");

    const heartbeat = readHeartbeat(heartbeatDir, "s-alias");
    expect(heartbeat).not.toBeNull();
    expect(heartbeat!.ts).toBeGreaterThanOrEqual(before);

    await engine.teardown();
  });

  // MARK: 追加: usage_request（planUsage 注入・ネットワーク非依存）

  test("usage_request に usage_response を返す（plan 系は注入値を反映）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      planUsage: async () => ({
        fiveHourUtilization: 23,
        fiveHourResetsAt: "2026-07-06T12:00:00Z",
        sevenDayUtilization: 65,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
      }),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"U1","type":"usage_request","v":1}');
    const line = await engine.lines.nextOfType("usage_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "usage_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.id).toBe("U1");
    expect(msg.inputTokens).toBe(0);
    expect(msg.turns).toBe(0);
    expect(msg.fiveHourUtilization).toBe(23);
    expect(msg.fiveHourResetsAt).toBe("2026-07-06T12:00:00Z");
    expect(msg.sevenDayUtilization).toBe(65);
    expect(msg.sevenDayResetsAt).toBeUndefined();
    expect(msg.sevenDayFableUtilization).toBeUndefined();

    await engine.teardown();
  });

  test("codex tail 中の usage_request は Claude プラン使用量を混ぜない（agent で分岐）", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    // 既定エージェントを codex にする（tail 未 open でも currentAgent は codex 相当に倒れる）。
    // planUsage を注入していても、codex 会話には Claude の OAuth プラン使用量を出してはいけない。
    const engine = startEngine({
      sessionManager: mgr,
      agent: "codex",
      planUsage: async () => ({
        fiveHourUtilization: 23,
        fiveHourResetsAt: "2026-07-06T12:00:00Z",
        sevenDayUtilization: 65,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
      }),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"U2","type":"usage_request","v":1}');
    const line = await engine.lines.nextOfType("usage_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "usage_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.id).toBe("U2");
    // codex 分岐: トークンは空集計、Claude プラン使用量（fiveHour/Fable）は一切載らない。
    expect(msg.inputTokens).toBe(0);
    expect(msg.fiveHourUtilization).toBeUndefined();
    expect(msg.sevenDayUtilization).toBeUndefined();
    expect(msg.sevenDayFableUtilization).toBeUndefined();

    await engine.teardown();
  });

  test("ドラフトの usage_request は明示 agentType=codex を host 既定より優先する", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      agent: "claude",
      planUsage: async () => ({
        fiveHourUtilization: 23,
        fiveHourResetsAt: "2026-07-06T12:00:00Z",
        sevenDayUtilization: 65,
        sevenDayResetsAt: null,
        sevenDayFableUtilization: null,
        sevenDayFableResetsAt: null,
      }),
      codexAccountUsage: async () => ({
        weeklyPercent: 17,
        weeklyResetsAt: "2026-08-07T00:00:00Z",
      }),
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"agentType":"codex","id":"U3","type":"usage_request","v":1}');
    const line = await engine.lines.nextOfType("usage_response");
    const msg = decodeControlMessage(line);
    if (msg.type !== "usage_response") throw new Error(`応答型不一致: ${msg.type}`);
    expect(msg.fiveHourUtilization).toBeUndefined();
    expect(msg.sevenDayUtilization).toBe(17);
    expect(msg.sevenDayResetsAt).toBe("2026-08-07T00:00:00Z");
    expect(msg.sevenDayFableUtilization).toBeUndefined();

    await engine.teardown();
  });

  // MARK: 追加: mode_get / mode_set（pane 表示判定 + BTab 注入）

  test("mode_get は pane 末尾のモードマーカーから現在モードを返す", async () => {
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok("会話本文\n⏸ plan mode on (shift+tab to cycle)\n");
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M1","session":"work","type":"mode_get","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M1"');
    expect(resp).toContain('"mode":"plan"');

    await engine.teardown();
  });

  test("mode_get は capture 失敗を挟んでもリトライで現在モードを返す（mode-get-race）", async () => {
    // 新規セッションの楽観オープンでは、launch のメタ記録前に mode_get が届いて
    // 初回 capture が「pane 不在」で失敗し得る。次試行での回復を失敗にしない。
    let captures = 0;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        captures += 1;
        if (captures === 1) return { exitCode: 1, stdout: "", stderr: "can't find pane: work" };
        return ok("会話本文\n⏸ plan mode on (shift+tab to cycle)\n");
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { getPollMs: 1, getAttempts: 4 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M1-race","session":"work","type":"mode_get","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M1-race"');
    expect(resp).toContain('"mode":"plan"');

    await engine.teardown();
  });

  test("mode_get は capture が一度も成功しなければ mode_get_failed を返す", async () => {
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        return { exitCode: 1, stdout: "", stderr: "can't find pane: work" };
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { getPollMs: 1, getAttempts: 3 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M1-dead","session":"work","type":"mode_get","v":1}');
    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"id":"M1-dead"');
    expect(err).toContain('"code":"mode_get_failed"');

    await engine.teardown();
  });

  test("mode_get は subagent 一覧の上にあるモードマーカーを返す", async () => {
    const pane = [
      "会話本文",
      "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents · ↓ to manage",
      "⏺ main",
      "◯ Explore agent-1",
      "◯ Explore agent-2",
      "◯ Explore agent-3",
      "◯ Explore agent-4",
    ].join("\n");
    const runner = new MockTmuxRunner((args) =>
      args[0] === "capture-pane" ? ok(pane) : ok("")
    );
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M1-subagents","session":"work","type":"mode_get","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M1-subagents"');
    expect(resp).toContain('"mode":"auto"');

    await engine.teardown();
  });

  test("mode_get は切替の案内が省略されたビジー時の auto モード行を読める", async () => {
    const pane = "⏵⏵ auto mode on · 1 shell · esc to interrupt · ← 1 agent · ↓ to manage";
    const runner = new MockTmuxRunner((args) =>
      args[0] === "capture-pane" ? ok(pane) : ok(""),
    );
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M1-busy","session":"work","type":"mode_get","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M1-busy"');
    expect(resp).toContain('"mode":"auto"');

    await engine.teardown();
  });

  test("mode_set は目標モードまで BTab を注入し、実モードを返す", async () => {
    // capture-pane が呼ばれるたびにモードが1段進む TUI を模す（default → acceptEdits → plan）。
    const panes = [
      "? for shortcuts\n",
      "⏵⏵ accept edits on (shift+tab to cycle)\n",
      "⏸ plan mode on (shift+tab to cycle)\n",
    ];
    let captureCount = 0;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        const pane = panes[Math.min(captureCount, panes.length - 1)]!;
        captureCount += 1;
        return ok(pane);
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setSettleMs: 0, setChangePollMs: 1, setChangeTimeoutMs: 20 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M2","mode":"plan","session":"work","type":"mode_set","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M2"');
    expect(resp).toContain('"mode":"plan"');
    const btabCount = runner.recorded.filter(
      (cmd) => JSON.stringify(cmd) === JSON.stringify(["send-keys", "-t", "work", "BTab"]),
    ).length;
    expect(btabCount).toBe(2);

    await engine.teardown();
  });

  test("mode_set は切替の案内が省略されたビジー時に BTab 3 回で auto に切り替える", async () => {
    const panes = [
      "⏸ manual mode on · 1 shell · ↓ to manage",
      "⏵⏵ accept edits on · 1 shell · ↓ to manage",
      "⏸ plan mode on · 1 shell · ↓ to manage",
      "⏵⏵ auto mode on · 1 shell · ↓ to manage",
    ];
    let btabCount = 0;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok(panes[btabCount] ?? "");
      if (args[0] === "send-keys" && args.at(-1) === "BTab") btabCount += 1;
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M2-busy","mode":"auto","session":"work","type":"mode_set","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M2-busy"');
    expect(resp).toContain('"mode":"auto"');
    expect(btabCount).toBe(3);

    await engine.teardown();
  });

  // MARK: 追加: pane_choice_send（Codex TUI 番号ダイアログの選択返送）

  test("pane_choice_send は番号キー（literal）と Enter を pane へ注入し ok を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"PC1","key":"2","session":"work","type":"pane_choice_send","v":1}');
    const resp = await engine.lines.nextOfType("pane_choice_send_result");
    expect(resp).toContain('"id":"PC1"');
    expect(resp).toContain('"ok":true');
    const recorded = runner.recorded.map((cmd) => JSON.stringify(cmd));
    expect(recorded).toContain(JSON.stringify(["send-keys", "-t", "work", "-l", "--", "2"]));
    expect(recorded).toContain(JSON.stringify(["send-keys", "-t", "work", "Enter"]));

    await engine.teardown();
  });

  test("pane_choice_send は数字以外の key を拒否し注入しない", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"id":"PC2","key":"rm -rf","session":"work","type":"pane_choice_send","v":1}',
    );
    const resp = await engine.lines.nextOfType("pane_choice_send_result");
    expect(resp).toContain('"id":"PC2"');
    expect(resp).toContain('"ok":false');
    const sendKeyCalls = runner.recorded.filter((cmd) => cmd[0] === "send-keys");
    expect(sendKeyCalls).toEqual([]);

    await engine.teardown();
  });

  // MARK: 追加: pane_key_send（制御キー注入 — herdr で PTY が効かない中断経路の host 経由化）

  test("pane_key_send は C-c を pane へ注入し ok を返す", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"PK1","key":"C-c","session":"work","type":"pane_key_send","v":1}');
    const resp = await engine.lines.nextOfType("pane_key_send_result");
    expect(resp).toContain('"id":"PK1"');
    expect(resp).toContain('"ok":true');
    const recorded = runner.recorded.map((cmd) => JSON.stringify(cmd));
    expect(recorded).toContain(JSON.stringify(["send-keys", "-t", "work", "C-c"]));

    await engine.teardown();
  });

  test("pane_key_send C-c の後、書き戻された配送済み発話を検出して C-u で消し chat_prompt_cancelled を送る（prompt-cancelled）", async () => {
    // 実機 2026-09-08: 出力前の中断で claude 2.1.263 が発話本文を入力欄へ書き戻す。
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 0, claudeSessionId: "id-work" });
    const transcriptDir = makeTempDir("engine-prompt-cancelled");
    const transcriptPath = path.join(transcriptDir, "id-work.jsonl");
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: "user", timestamp: "2026-09-08T12:11:11.968Z", uuid: "p",
      message: { role: "user", content: "中周(r≈175)を1枚足す" } }) + "\n");
    const state = { input: "" , interrupted: false };
    const screen = () => {
      const rule = "─".repeat(40);
      const body = state.input.length > 0 ? `❯ ${state.input}` : "❯ \u001b[2mTry \"fix\"\u001b[22m";
      return ["⏺ 前の応答", rule, body, rule, "  ⏸ manual mode on"].join("\n");
    };
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "send-keys" && args[3] === "C-c") {
        // 書き戻しは C-c の少し後に描画される（1 回目の read はまだ空）。
        state.interrupted = true;
        setTimeout(() => { state.input = "中周(r≈175)を1枚足す"; }, 5);
        return ok("");
      }
      if (args[0] === "send-keys" && args[3] === "C-u") { state.input = ""; return ok(""); }
      if (args[0] === "capture-pane") return ok(screen());
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store, clearKeyDelayMs: 0 });
    const engine = startEngine({
      sessionManager: mgr, metadataStore: store,
      transcriptPathFor: (meta) => meta.claudeSessionId ? path.join(transcriptDir, `${meta.claudeSessionId}.jsonl`) : null,
      modeTiming: { cancelDetectPollMs: 5, cancelDetectTimeoutMs: 500 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"PK5","key":"C-c","session":"work","type":"pane_key_send","v":1}');
    const resp = await engine.lines.nextOfType("pane_key_send_result");
    expect(resp).toContain('"ok":true');
    const cancelled = decodeControlMessage(await engine.lines.nextOfType("chat_prompt_cancelled"));
    expect(cancelled).toMatchObject({ type: "chat_prompt_cancelled", session: "work", text: "中周(r≈175)を1枚足す" });
    await waitForCommand(runner, ["send-keys", "-t", "work", "C-u"]);
    expect(state.input).toBe("");

    await engine.teardown();
  });

  test("pane_key_send C-c の後、残存が記録本文と別文なら何も消さず通知もしない", async () => {
    const store = makeTempStore();
    store.put({ name: "work", cwd: "/tmp/work", createdAt: 0, claudeSessionId: "id-work" });
    const transcriptDir = makeTempDir("engine-prompt-cancelled-other");
    fs.writeFileSync(path.join(transcriptDir, "id-work.jsonl"), JSON.stringify({ type: "user",
      timestamp: "2026-09-08T12:11:11.968Z", uuid: "p", message: { role: "user", content: "記録済みの発話" } }) + "\n");
    const rule = "─".repeat(40);
    const screen = ["⏺ 前の応答", rule, "❯ Mac で打ちかけの下書き", rule, "  ⏸ manual mode on"].join("\n");
    const runner = new MockTmuxRunner((args) => (args[0] === "capture-pane" ? ok(screen) : ok("")));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store, clearKeyDelayMs: 0 });
    const engine = startEngine({
      sessionManager: mgr, metadataStore: store,
      transcriptPathFor: (meta) => meta.claudeSessionId ? path.join(transcriptDir, `${meta.claudeSessionId}.jsonl`) : null,
      modeTiming: { cancelDetectPollMs: 5, cancelDetectTimeoutMs: 100 },
    });
    await engine.lines.nextOfType("channel_hello");
    engine.writeLine('{"id":"PK6","key":"C-c","session":"work","type":"pane_key_send","v":1}');
    expect(await engine.lines.nextOfType("pane_key_send_result")).toContain('"ok":true');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(runner.recorded.some((cmd) => cmd[0] === "send-keys" && cmd[3] === "C-u")).toBe(false);
    await expect(engine.lines.nextOfType("chat_prompt_cancelled", 100)).rejects.toThrow(/timeout/);
    await engine.teardown();
  });

  // MARK: input_residue_action（入力欄に残った文字の送信 / 消去, input-residue）

  test("input_residue_action: いまの入力欄がアプリの見た文字と同じときだけ Enter / C-u を打つ", async () => {
    // 送信の確かめは Enter ごとに 400ms × 最大 3 回読み直す。画面はスタブが即座に返すので待たない
    // （実時間で待つとこの 1 件で 7 秒かかる。2026-11-13 実測）。
    skipHostSleeps();
    const rule = "─".repeat(40);
    const state = { input: "1" };
    const screen = () => ["⏺ 前の応答", rule, `❯ ${state.input}`, rule, "  ⏵⏵ auto mode on"].join("\n");
    let swallowEnter = 0;
    let picker = false;
    let confirmDialog = false;
    const confirmScreen = () => [
      " Do you trust the files in this folder?", "", rule, " ❯ 1. Yes, I trust this folder", "   2. No, exit", rule,
      " Enter to confirm · Esc to exit",
    ].join("\n");
    const pickerScreen = () => [
      " Select model", "", rule, " ❯ 1. Default (recommended)", "   2. Sonnet", rule,
      " Enter to select · ↑/↓ to navigate · Esc to cancel",
    ].join("\n");
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "send-keys" && args[3] === "C-u") { state.input = ""; return ok(""); }
      if (args[0] === "send-keys" && args[3] === "Enter") {
        // swallowEnter 回までは Enter を飲む（取りこぼし）。
        if (swallowEnter > 0) swallowEnter -= 1;
        // 2.1.277+ の不可視文字の確認待ち: 1 回目の Enter は不可視文字だけ除いて本文を残す。
        else if (state.input.includes("\u200b")) state.input = state.input.replaceAll("\u200b", "");
        // `/model` は選択画面を開く。
        else if (state.input === "/model") { state.input = ""; picker = true; }
        // フッターを知らないダイアログ（classifySubmitFrame は unknown）が出る。
        else if (state.input === "trust") { state.input = ""; confirmDialog = true; }
        else state.input = "";
        return ok("");
      }
      if (args[0] === "capture-pane") return ok(picker ? pickerScreen() : confirmDialog ? confirmScreen() : screen());
      return ok("");
    });
    const enterCount = () => runner.recorded.filter((cmd) => cmd[0] === "send-keys" && cmd[3] === "Enter").length;
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore(), clearKeyDelayMs: 0 });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    // 文字が変わっていれば何もしない。
    engine.writeLine('{"action":"submit","id":"IR0","session":"work","text":"2","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR0", ok: false, error: "input_residue_changed",
    });
    expect(runner.recorded.some((cmd) => cmd[0] === "send-keys")).toBe(false);

    engine.writeLine('{"action":"submit","id":"IR1","session":"work","text":"1","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR1", ok: true, error: null,
    });
    expect(runner.recorded.map((cmd) => JSON.stringify(cmd))).toContain(JSON.stringify(["send-keys", "-t", "work", "Enter"]));

    // 1 回目の Enter が飲まれても、読み直して 2 回目で送る。2 回とも飲まれたら送れていないと返す。
    state.input = "1";
    swallowEnter = 1;
    engine.writeLine('{"action":"submit","id":"IR1b","session":"work","text":"1","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR1b", ok: true,
    });
    state.input = "1";
    swallowEnter = 2;
    engine.writeLine('{"action":"submit","id":"IR1c","session":"work","text":"1","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR1c", ok: false, error: "input_residue_not_submitted",
    });

    // 不可視文字の確認待ち: 1 回目の Enter で文字が変わっても送信とは読まず、2 回目の Enter で送る。
    state.input = "hello\u200bworld";
    let before = enterCount();
    engine.writeLine(JSON.stringify({ action: "submit", id: "IR1d", session: "work", text: "hello\u200bworld",
      type: "input_residue_action", v: 1 }));
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR1d", ok: true,
    });
    expect(enterCount() - before).toBe(2);
    expect(state.input).toBe("");

    // `/` で始まる本文は 1 回だけ打ち、開いた選択画面は送信成立とみなす（選択画面へ Enter を撃たない）。
    state.input = "/model";
    before = enterCount();
    engine.writeLine('{"action":"submit","id":"IR1e","session":"work","text":"/model","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR1e", ok: true,
    });
    expect(enterCount() - before).toBe(1);
    picker = false;

    // Enter の後に判別できない画面（フッターを知らないダイアログ）になったら、次の Enter は撃たず不明と返す。
    state.input = "trust";
    before = enterCount();
    engine.writeLine('{"action":"submit","id":"IR1f","session":"work","text":"trust","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR1f", ok: false, error: "input_residue_unconfirmed",
    });
    expect(enterCount() - before).toBe(1);
    confirmDialog = false;

    state.input = "1";
    engine.writeLine('{"action":"clear","id":"IR2","session":"work","text":"1","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR2", ok: true,
    });
    expect(state.input).toBe("");

    // 既に空なら gone。
    engine.writeLine('{"action":"clear","id":"IR3","session":"work","text":"1","type":"input_residue_action","v":1}');
    expect(decodeControlMessage(await engine.lines.nextOfType("input_residue_action_result"))).toMatchObject({
      id: "IR3", ok: false, error: "input_residue_gone",
    });
    await engine.teardown();
  });

  test("pane_key_send は選択ダイアログ操作キー（Up/Enter）も受理する", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"PK3","key":"Up","session":"work","type":"pane_key_send","v":1}');
    const upResp = await engine.lines.nextOfType("pane_key_send_result");
    expect(upResp).toContain('"ok":true');
    engine.writeLine('{"id":"PK4","key":"Enter","session":"work","type":"pane_key_send","v":1}');
    const enterResp = await engine.lines.nextOfType("pane_key_send_result");
    expect(enterResp).toContain('"ok":true');
    const recorded = runner.recorded.map((cmd) => JSON.stringify(cmd));
    expect(recorded).toContain(JSON.stringify(["send-keys", "-t", "work", "Up"]));
    expect(recorded).toContain(JSON.stringify(["send-keys", "-t", "work", "Enter"]));

    await engine.teardown();
  });

  test("アカウント確認は通常キーで答えず、照合後に選択肢を確定する", async () => {
    skipHostSleeps();
    const initial = [
      "────────────────────────────────────────", "This session belongs to another account",
      "Started as    another account", "Logged in as  current@example.invalid",
      "❯ Exit Claude Code", "  Change login", "  Copy to current@example.invalid and continue",
      "Enter to confirm · Esc to exit",
    ].join("\n");
    let screen = initial;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok(screen);
      if (args[0] === "send-keys" && args.at(-1) === "Down") {
        screen = initial.replace("❯ Exit", "  Exit").replace("  Change", "❯ Change");
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr, homeDir: makeTempDir("account-dialog") });
    onTestFinished(() => engine.teardown());
    await engine.lines.nextOfType("channel_hello");
    const send = async (key: string) => {
      engine.writeLine(JSON.stringify({ type: "pane_key_send", v: 1, id: key, key, session: "work" }));
      return decodeControlMessage(await engine.lines.nextOfType("pane_key_send_result"));
    };
    expect(await send("Enter")).toMatchObject({ ok: false });
    expect(await send("Escape")).toMatchObject({ ok: false });
    expect(await send(`claude-account-dialog:${"0".repeat(64)}:1`)).toMatchObject({ ok: false });
    expect(runner.recorded.filter((args) => args[0] === "send-keys")).toEqual([]);
    expect(await send(`claude-account-dialog:${claudeAccountDialog(initial)?.fingerprint}:1`)).toMatchObject({ ok: true });
    expect(runner.recorded.filter((args) => args[0] === "send-keys").map((args) => args.at(-1)))
      .toEqual(["Down", "Enter"]);
  });

  test("pane_key_send の「いつも届ける」は保留画面が切り替わるとキーを送らない", async () => {
    const fixture = (name: string): string =>
      fs.readFileSync(new URL(`./fixtures/pane/${name}`, import.meta.url), "utf8");
    let screen = fixture("held-message-dialog-120x40.ansi");
    const runner = new MockTmuxRunner((args) => (args[0] === "capture-pane" ? ok(screen) : ok("")));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    onTestFinished(() => engine.teardown());
    await engine.lines.nextOfType("channel_hello");

    const request = { type: "pane_key_send", key: "held-peer-open-always", v: 1, session: "work" };
    engine.writeLine(JSON.stringify({ ...request, id: "open" }));
    expect(decodeControlMessage(await engine.lines.nextOfType("pane_key_send_result"))).toMatchObject({
      id: "open", ok: true,
    });
    screen = fixture("held-message-expired-120x40.ansi");
    engine.writeLine(JSON.stringify({ ...request, id: "expired" }));
    expect(decodeControlMessage(await engine.lines.nextOfType("pane_key_send_result"))).toMatchObject({
      id: "expired", ok: false,
    });
    expect(runner.recorded.filter((args) => args[0] === "send-keys"))
      .toEqual([["send-keys", "-t", "work", "C-x", "a"]]);
  });

  test.each([
    { after: "held-message-always-confirm-2.1.333-120x40-session.ansi", ok: true, keys: ["Down", "Enter"] },
    { after: "held-message-always-confirm-2.1.333-120x40.ansi", ok: false, keys: ["Down"] },
    { after: "held-message-always-global-confirm-2.1.333-120x40.ansi", ok: false, keys: ["Down"] },
    { after: "held-message-expired-120x40.ansi", ok: false, keys: ["Down"] },
  ])("いつも届ける設定は確認画面の Yes が選ばれた場合だけ確定する ($after)", async (scenario) => {
    skipHostSleeps();
    const fixture = (name: string): string =>
      fs.readFileSync(new URL(`./fixtures/pane/${name}`, import.meta.url), "utf8");
    let screen = fixture("held-message-always-confirm-2.1.333-120x40.ansi");
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok(screen);
      if (args[0] === "send-keys") screen = fixture(scenario.after);
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    onTestFinished(() => engine.teardown());
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(JSON.stringify({
      type: "pane_key_send", key: "held-peer-always-session", v: 1, session: "work", id: "confirm",
    }));
    expect(decodeControlMessage(await engine.lines.nextOfType("pane_key_send_result"))).toMatchObject({
      id: "confirm", ok: scenario.ok,
    });
    expect(runner.recorded.filter((args) => args[0] === "send-keys").map((args) => args.at(-1)))
      .toEqual(scenario.keys);
  });

  test("pane_key_send は allowlist 外の key を拒否し注入しない", async () => {
    const runner = new MockTmuxRunner(() => ok(""));
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"id":"PK2","key":"rm -rf","session":"work","type":"pane_key_send","v":1}',
    );
    const resp = await engine.lines.nextOfType("pane_key_send_result");
    expect(resp).toContain('"id":"PK2"');
    expect(resp).toContain('"ok":false');
    const sendKeyCalls = runner.recorded.filter((cmd) => cmd[0] === "send-keys");
    expect(sendKeyCalls).toEqual([]);

    await engine.teardown();
  });

  // MARK: 追加: login_code_send（/login の OAuth コード注入 — chat 注入を通さない専用経路）

  /** 実測 claude 2.1.241 の `/login` コード入力待ち画面。 */
  const LOGIN_CODE_SCREEN = [
    "❯ /login",
    "  Login",
    "  Browser didn't open? Use the url below to sign in (c to copy)",
    "https://claude.com/cai/oauth/authorize?code=true",
    "  Paste code here if prompted >",
    "  Esc to cancel",
    "",
  ].join("\n");

  test("login_code_send はコード入力待ちの pane へ literal + Enter を注入し ok を返す", async () => {
    // 本文はコード欄にエコーされ、CR を受けたら受理画面（Login successful + 入力欄）になる。
    let submitted = false;
    let typed = "";
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        if (submitted) return ok("  ⎿  Login successful\n────────\n❯ \n────────\n  ⏸ manual mode on\n");
        return ok(LOGIN_CODE_SCREEN.replace("  Paste code here if prompted >", `  Paste code here if prompted > ${typed}`));
      }
      if (args[0] === "send-keys" && args.at(-1) === "Enter") submitted = true;
      else if (args[0] === "send-keys" && args.includes("-l")) typed += String(args.at(-1));
      return ok("");
    });
    const mgr = new TmuxSessionManager({
      runner: runner.runner, store: makeTempStore(),
      loginTiming: { delayMs: 0, pollMs: 0, settleMs: 0 },
    });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"code":"AbC123-xyz_789#StAtE456","id":"LC1","session":"work","type":"login_code_send","v":1}',
    );
    const resp = await engine.lines.nextOfType("login_code_send_result");
    expect(resp).toContain('"id":"LC1"');
    expect(resp).toContain('"ok":true');
    const recorded = runner.recorded.map((cmd) => JSON.stringify(cmd));
    expect(recorded).toContain(
      JSON.stringify(["send-keys", "-t", "work", "-l", "--", "AbC123-xyz_789#StAtE456"]),
    );
    expect(recorded).toContain(JSON.stringify(["send-keys", "-t", "work", "Enter"]));

    await engine.teardown();
  });

  test("login_code_send は形式外のコード（空白・改行）を拒否し注入しない", async () => {
    const runner = new MockTmuxRunner((args) =>
      args[0] === "capture-pane" ? ok(LOGIN_CODE_SCREEN) : ok(""),
    );
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"code":"rm -rf /\\n","id":"LC2","session":"work","type":"login_code_send","v":1}',
    );
    const resp = await engine.lines.nextOfType("login_code_send_result");
    expect(resp).toContain('"id":"LC2"');
    expect(resp).toContain('"ok":false');
    expect(runner.recorded.filter((cmd) => cmd[0] === "send-keys")).toEqual([]);

    await engine.teardown();
  });

  test("login_code_send はコード入力待ちでない pane には注入せず ok=false を返す", async () => {
    const runner = new MockTmuxRunner((args) =>
      args[0] === "capture-pane" ? ok("❯ \n  ⏸ manual mode on\n") : ok(""),
    );
    const mgr = new TmuxSessionManager({
      runner: runner.runner, store: makeTempStore(),
      loginTiming: { delayMs: 0, pollMs: 0, settleMs: 0 },
    });
    const engine = startEngine({ sessionManager: mgr });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine(
      '{"code":"AbC123","id":"LC3","session":"work","type":"login_code_send","v":1}',
    );
    const resp = await engine.lines.nextOfType("login_code_send_result");
    expect(resp).toContain('"ok":false');
    expect(resp).toContain("入力待ちではありません");
    expect(runner.recorded.filter((cmd) => cmd[0] === "send-keys")).toEqual([]);

    await engine.teardown();
  });

  test("tmux sendTextSubmit は /login フロー中（コード入力待ち）の本文注入を拒否し、何も送らない", async () => {
    const runner = new MockTmuxRunner((args) =>
      args[0] === "capture-pane" ? ok(LOGIN_CODE_SCREEN) : ok(""),
    );
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    await expect(mgr.sendTextSubmit("work", "こんにちは")).rejects.toThrow(/\/login の途中/);
    expect(runner.recorded.filter((cmd) => cmd[0] === "send-keys")).toEqual([]);
  });

  test("mode_set は BTab 後の再描画中を default と誤認せず明示マーカーまで待つ", async () => {
    const panes = [
      "⏸ manual mode on · ? for shortcuts\n",
      "画面を再描画中\n",
      "⏵⏵ accept edits on (shift+tab to cycle)\n",
      "Puttering…\n… · esc to interrupt · ← for agents\n",
      "⏸ plan mode on (shift+tab to cycle)\n",
      "画面を再描画中\n",
      "⏵⏵ auto mode on (shift+tab to cycle)\n",
    ];
    let captureCount = 0;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        const pane = panes[Math.min(captureCount, panes.length - 1)]!;
        captureCount += 1;
        return ok(pane);
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setSettleMs: 0, setChangePollMs: 1, setChangeTimeoutMs: 30 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M2-redraw","mode":"auto","session":"work","type":"mode_set","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M2-redraw"');
    expect(resp).toContain('"mode":"auto"');
    const btabCount = runner.recorded.filter(
      (cmd) => JSON.stringify(cmd) === JSON.stringify(["send-keys", "-t", "work", "BTab"]),
    ).length;
    expect(btabCount).toBe(3);

    await engine.teardown();
  });

  test("mode_set はダイアログが閉じてマーカーが出るまで待って成功する", async () => {
    const panes = [
      "Enter to confirm · Esc to cancel\n",
      "Enter to select · ↑/↓ to navigate · Esc to cancel\n",
      "⏸ plan mode on (shift+tab to cycle)\n",
    ];
    let captureCount = 0;
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        const pane = panes[Math.min(captureCount, panes.length - 1)]!;
        captureCount += 1;
        return ok(pane);
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setInitialPollMs: 1, setInitialTimeoutMs: 50, setSettleMs: 0 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M3","mode":"plan","session":"work","type":"mode_set","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M3"');
    expect(resp).toContain('"mode":"plan"');
    const btabCount = runner.recorded.filter(
      (cmd) => JSON.stringify(cmd) === JSON.stringify(["send-keys", "-t", "work", "BTab"]),
    ).length;
    expect(btabCount).toBe(0);

    await engine.teardown();
  });

  test("mode_set はモード行の直後に設問が現れても、モードを連続して確認するまで BTab を送らない", async () => {
    const defaultPane = "? for shortcuts\n";
    const panes = [
      defaultPane,
      "Enter to select · ↑/↓ to navigate · Esc to cancel\n",
      defaultPane,
      defaultPane,
      "⏵⏵ accept edits on (shift+tab to cycle)\n",
    ];
    let captureCount = 0;
    const sentAtCapture: number[] = [];
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") {
        const pane = panes[Math.min(captureCount, panes.length - 1)]!;
        captureCount += 1;
        return ok(pane);
      }
      if (args[0] === "send-keys" && args.at(-1) === "BTab") {
        sentAtCapture.push(captureCount);
      }
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setInitialPollMs: 1, setInitialTimeoutMs: 500, setSettleMs: 1 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M3-settle","mode":"acceptEdits","session":"work","type":"mode_set","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M3-settle"');
    expect(resp).toContain('"mode":"acceptEdits"');
    expect(sentAtCapture).toEqual([4]);

    await engine.teardown();
  });

  test("mode_set はダイアログが続くと mode_unavailable を返す", async () => {
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok("Enter to confirm · Esc to cancel\n");
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setInitialPollMs: 1, setInitialTimeoutMs: 10 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M4","mode":"plan","session":"work","type":"mode_set","v":1}');
    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"id":"M4"');
    expect(err).toContain('"code":"mode_unavailable"');

    await engine.teardown();
  });

  test("mode_set は BTab が飲まれて変化しない場合に実モードを返す", async () => {
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok("? for shortcuts\n");
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setChangePollMs: 1, setChangeTimeoutMs: 10 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M5","mode":"plan","session":"work","type":"mode_set","v":1}');
    const resp = await engine.lines.nextOfType("mode_set_response");
    expect(resp).toContain('"id":"M5"');
    expect(resp).toContain('"mode":"default"');
    const btabCount = runner.recorded.filter(
      (cmd) => JSON.stringify(cmd) === JSON.stringify(["send-keys", "-t", "work", "BTab"]),
    ).length;
    expect(btabCount).toBe(1);

    await engine.teardown();
  });

  test("mode_set 実行中の同一 session 要求は mode_set_busy になる", async () => {
    const runner = new MockTmuxRunner((args) => {
      if (args[0] === "capture-pane") return ok("Enter to confirm · Esc to cancel\n");
      return ok("");
    });
    const mgr = new TmuxSessionManager({ runner: runner.runner, store: makeTempStore() });
    const engine = startEngine({
      sessionManager: mgr,
      modeTiming: { setInitialPollMs: 5, setInitialTimeoutMs: 50 },
    });
    await engine.lines.nextOfType("channel_hello");

    engine.writeLine('{"id":"M6a","mode":"plan","session":"work","type":"mode_set","v":1}');
    engine.writeLine('{"id":"M6b","mode":"auto","session":"work","type":"mode_set","v":1}');
    const err = await engine.lines.nextOfType("error");
    expect(err).toContain('"id":"M6b"');
    expect(err).toContain('"code":"mode_set_busy"');

    await engine.teardown();
  });
});
