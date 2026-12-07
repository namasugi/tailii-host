// agyBackgroundTracker.test.ts — agy の背景コマンド・子のエージェントを subagent_node へ写す

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AGY_BACKGROUND_COMMAND_GRACE_MS,
  AGY_CHILD_MISSING_POLLS,
  AGY_DEFAULT_WAIT_BEFORE_ASYNC_MS,
  AgyBackgroundTracker,
  MAX_AGY_COMMAND_OUTPUT_CHARACTERS,
  MAX_AGY_KEPT_COMMAND_OUTPUTS,
} from "../src/agy/agyBackgroundTracker.js";
import type { AgyChildAgent } from "../src/agy/agyChildAgents.js";
import { normalizeSessionUpdate, type AgyToolEvent } from "../src/agy/agyEvents.js";
import type { SubagentNode } from "../src/protocol.js";

const FIXTURES_1516_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "agy", "v1.5.16");

/** 実物の記録（ライブ）のツールの動きを、記録の時刻のまま流す。 */
function replayRecording(filename: string): { nodes: SubagentNode[]; tracker: AgyBackgroundTracker } {
  const tracker = new AgyBackgroundTracker();
  const nodes: SubagentNode[] = [];
  for (const line of fs.readFileSync(path.join(FIXTURES_1516_DIR, filename), "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    const frame = JSON.parse(line) as { t: number; dir: "send" | "recv"; msg: Record<string, unknown> };
    if (frame.dir !== "recv" || frame.msg["method"] !== "session/update") continue;
    for (const event of normalizeSessionUpdate(frame.msg["params"])) {
      if (event.type === "tool") nodes.push(...tracker.ingestTool(event, frame.t));
    }
  }
  return { nodes, tracker };
}

function runCommand(
  status: string,
  overrides: Partial<AgyToolEvent> & { input?: Record<string, unknown> } = {},
): AgyToolEvent {
  return {
    type: "tool",
    toolCallId: "call_1",
    kind: "execute",
    title: "sleep 25; echo bg-finished",
    status,
    name: "run_command",
    input: {
      CommandLine: "sleep 25; echo bg-finished",
      IsDaemon: false,
      WaitMsBeforeAsync: 500,
      toolSummary: "Sleep background command",
    },
    locations: [],
    ...overrides,
  };
}

function child(overrides: Partial<AgyChildAgent> = {}): AgyChildAgent {
  return {
    conversationId: "child-1",
    role: "iOS UI Researcher",
    typeName: "research",
    killed: false,
    running: true,
    startedAtMs: 10_000,
    updatedAtMs: 10_500,
    ...overrides,
  };
}

describe("AgyBackgroundTracker: 背景コマンド", () => {
  it("待ち時間のうちに終わったコマンドは出さない", () => {
    const tracker = new AgyBackgroundTracker();
    expect(tracker.ingestTool(runCommand("in_progress"), 1_000)).toEqual([]);
    expect(tracker.nextDeadlineMs()).toBe(1_000 + 500 + AGY_BACKGROUND_COMMAND_GRACE_MS);
    expect(tracker.ingestTool(runCommand("completed", { output: "Command exited with code 0.\n\nCommand output:\nok\n" }), 1_200))
      .toEqual([]);
    expect(tracker.nextDeadlineMs()).toBeNull();
    expect(tracker.tick(60_000)).toEqual([]);
    expect(tracker.snapshot()).toEqual([]);
  });

  it("待ち時間を過ぎても終わらないコマンドを実行中で出し、終わったら終了コードと出力を付ける", () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestTool(runCommand("in_progress"), 1_000);
    const deadline = tracker.nextDeadlineMs()!;
    expect(tracker.tick(deadline - 1)).toEqual([]);

    const started = tracker.tick(deadline);
    expect(started).toEqual([{
      nodeId: "agy-cmd-call_1",
      toolUseId: "agy-tool-call_1",
      parentNodeId: "root",
      agentType: "Bash",
      label: "Sleep background command",
      depth: 1,
      status: "running",
      currentActivity: null,
      ts: 1_000,
      kind: "command",
      command: "sleep 25; echo bg-finished",
      startTs: 1_000,
    }]);
    // 同じ状態は出し直さない。
    expect(tracker.tick(deadline + 5_000)).toEqual([]);
    expect(tracker.ingestTool(runCommand("in_progress"), deadline + 6_000)).toEqual([]);
    expect(tracker.commandOutput("agy-cmd-call_1")).toBeNull();

    const output = "Duration: 25s\nCommand exited with code 0.\n\nCommand output:\nbg-finished\r\n";
    const finished = tracker.ingestTool(runCommand("completed", { output }), 26_000);
    expect(finished).toEqual([{ ...started[0], status: "completed", ts: 26_000, exitCode: 0 }]);
    expect(tracker.commandOutput("agy-cmd-call_1")).toEqual({ text: output, truncated: false });
    // 終わった後に届いた更新は無視する。
    expect(tracker.ingestTool(runCommand("completed", { output }), 27_000)).toEqual([]);
  });

  it("0 以外の終了コード・failed は失敗にする", () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestTool(runCommand("in_progress"), 0);
    tracker.tick(10_000);
    const [nonZero] = tracker.ingestTool(
      runCommand("completed", { output: "Duration: 3m9s\nCommand exited with code 3.\n\nCommand output:\nerror\n" }),
      20_000,
    );
    expect(nonZero).toMatchObject({ status: "error", exitCode: 3, ts: 20_000 });

    tracker.ingestTool(runCommand("in_progress", { toolCallId: "call_2" }), 30_000);
    tracker.tick(40_000);
    const [failed] = tracker.ingestTool(runCommand("failed", { toolCallId: "call_2" }), 41_000);
    expect(failed).toMatchObject({ nodeId: "agy-cmd-call_2", status: "error" });
    expect(failed).not.toHaveProperty("exitCode");

    // 終了コードの欄があれば、出力の文面より先に使う（文面が切り詰められていても読める）。
    tracker.ingestTool(runCommand("in_progress", { toolCallId: "call_3" }), 50_000);
    tracker.tick(60_000);
    const [byField] = tracker.ingestTool(
      runCommand("completed", { toolCallId: "call_3", exitCode: 2, output: "(truncated)" }),
      61_000,
    );
    expect(byField).toMatchObject({ nodeId: "agy-cmd-call_3", status: "error", exitCode: 2 });
  });

  it("権限の確認を待っている間は数えず、動き出してから待ち時間を数える", () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestTool(runCommand("in_progress"), 0);
    tracker.ingestTool(runCommand("pending"), 10);
    expect(tracker.nextDeadlineMs()).toBeNull();
    expect(tracker.tick(600_000)).toEqual([]);

    tracker.ingestTool(runCommand("in_progress"), 600_000);
    expect(tracker.nextDeadlineMs()).toBe(600_000 + 500 + AGY_BACKGROUND_COMMAND_GRACE_MS);
    const [node] = tracker.tick(602_000);
    expect(node).toMatchObject({ status: "running", startTs: 600_000 });
  });

  it("daemon はすぐ出し、待ち時間が読めないときは既定を使う。説明が無ければコマンドを見出しにする", () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestTool(
      runCommand("in_progress", { input: { CommandLine: "npm run dev", IsDaemon: true, WaitMsBeforeAsync: 60_000 } }),
      0,
    );
    expect(tracker.nextDeadlineMs()).toBe(AGY_BACKGROUND_COMMAND_GRACE_MS);
    expect(tracker.tick(AGY_BACKGROUND_COMMAND_GRACE_MS)[0]).toMatchObject({ label: "npm run dev", command: "npm run dev" });

    tracker.ingestTool(runCommand("in_progress", { toolCallId: "call_2", input: { CommandLine: "make" } }), 0);
    expect(tracker.nextDeadlineMs()).toBe(AGY_DEFAULT_WAIT_BEFORE_ASYNC_MS + AGY_BACKGROUND_COMMAND_GRACE_MS);
    // 文字列の待ち時間も読む（会話ログでは文字列で入る）。
    tracker.ingestTool(
      runCommand("in_progress", { toolCallId: "call_3", input: { CommandLine: "make", WaitMsBeforeAsync: "2000" } }),
      0,
    );
    expect(tracker.nextDeadlineMs()).toBe(2_000 + AGY_BACKGROUND_COMMAND_GRACE_MS);
  });

  it("長い出力は末尾だけを持ち、切り捨てたことを覚える。持つ出力の数にも上限がある", () => {
    const tracker = new AgyBackgroundTracker();
    const finish = (toolCallId: string, output: string, at: number): void => {
      tracker.ingestTool(runCommand("in_progress", { toolCallId }), at);
      tracker.tick(at + 10_000);
      tracker.ingestTool(runCommand("completed", { toolCallId, output }), at + 20_000);
    };
    const long = `Command exited with code 0.\n${"x".repeat(MAX_AGY_COMMAND_OUTPUT_CHARACTERS)}末尾`;
    finish("call_long", long, 0);
    const kept = tracker.commandOutput("agy-cmd-call_long")!;
    expect(kept.truncated).toBe(true);
    expect(kept.text).toHaveLength(MAX_AGY_COMMAND_OUTPUT_CHARACTERS);
    expect(kept.text.endsWith("末尾")).toBe(true);

    for (let index = 0; index < MAX_AGY_KEPT_COMMAND_OUTPUTS; index++) {
      finish(`call_${index}`, `Command exited with code 0.\nout ${index}`, 100_000 * (index + 1));
    }
    // いちばん古い出力から捨てる。ノードそのものは残す。
    expect(tracker.commandOutput("agy-cmd-call_long")).toBeNull();
    expect(tracker.commandOutput("agy-cmd-call_0")?.text).toContain("out 0");
    expect(tracker.snapshot().some((node) => node.nodeId === "agy-cmd-call_long")).toBe(true);
  });

  it("execute 以外のツールは見ない", () => {
    const tracker = new AgyBackgroundTracker();
    expect(tracker.ingestTool(runCommand("in_progress", { kind: "other", name: "invoke_subagent" }), 0)).toEqual([]);
    expect(tracker.nextDeadlineMs()).toBeNull();
  });

  it("追跡中のコマンドの完了は、種類の欄が欠けていても受ける", () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestTool(runCommand("in_progress"), 0);
    tracker.tick(10_000);
    // 続報に kind が無いと、正規化で "other" になる。
    const [finished] = tracker.ingestTool(runCommand("completed", { kind: "other", exitCode: 0 }), 20_000);
    expect(finished).toMatchObject({ nodeId: "agy-cmd-call_1", status: "completed", exitCode: 0 });
    expect(tracker.snapshot().every((node) => node.status !== "running")).toBe(true);
  });
});

describe("AgyBackgroundTracker: 子のエージェント", () => {
  it("動いている子を実行中で出し、止まったら完了にする。変わらなければ出し直さない", () => {
    const tracker = new AgyBackgroundTracker();
    expect(tracker.hasChildren).toBe(false);
    const started = tracker.ingestChildren([child()], 11_000);
    expect(started).toEqual([{
      nodeId: "child-1",
      toolUseId: "agy-subagent:child-1",
      parentNodeId: "root",
      agentType: "research",
      label: "iOS UI Researcher",
      depth: 1,
      status: "running",
      currentActivity: null,
      ts: 10_000,
      startTs: 10_000,
    }]);
    expect(tracker.hasRunningChildren).toBe(true);
    expect(tracker.isChildAgent("child-1")).toBe(true);
    expect(tracker.isChildAgent("agy-cmd-call_1")).toBe(false);
    // 動いたまま、最後に動いた時刻だけが進んでも出し直さない。
    expect(tracker.ingestChildren([child({ updatedAtMs: 15_000 })], 16_000)).toEqual([]);

    const finished = tracker.ingestChildren([child({ running: false, updatedAtMs: 20_000 })], 21_000);
    expect(finished).toEqual([{ ...started[0], status: "completed", ts: 20_000 }]);
    expect(tracker.hasRunningChildren).toBe(false);
    expect(tracker.hasChildren).toBe(true);
    // 止まったまま時刻が進んでも出し直さない。
    expect(tracker.ingestChildren([child({ running: false, updatedAtMs: 30_000 })], 31_000)).toEqual([]);

    // また動き出したら実行中へ戻す。
    const revived = tracker.ingestChildren([child({ updatedAtMs: 40_000 })], 41_000);
    expect(revived).toEqual([started[0]]);
  });

  it("開いたときに止まっていた子は完了で出し、swarm のワーカーは名前を見出しにする", () => {
    const tracker = new AgyBackgroundTracker();
    const nodes = tracker.ingestChildren([
      child({ conversationId: "w1", role: "Swarm Worker (verifier)", typeName: "worker", running: false, updatedAtMs: 12_000 }),
      child({ conversationId: "w2", role: null, typeName: null, running: false, startedAtMs: null, updatedAtMs: null }),
    ], 50_000);
    expect(nodes).toEqual([
      expect.objectContaining({ nodeId: "w1", agentType: "swarm", label: "verifier", status: "completed", ts: 12_000 }),
      expect.objectContaining({ nodeId: "w2", agentType: "subagent", label: "subagent", status: "completed", ts: 50_000, startTs: 50_000 }),
    ]);
    expect(tracker.hasRunningChildren).toBe(false);
  });

  it("読み込み直した・プロセスが落ちた時刻より前の「動いている」の印は信じず、その後に動いた子だけを実行中にする", () => {
    // 読み込み直した会話: 前のプロセスの子は止められているのに、状態の記録は「動いている」のまま残りうる。
    const reopened = new AgyBackgroundTracker();
    reopened.distrustRunningBefore(100_000);
    expect(reopened.ingestChildren([child({ startedAtMs: 10_000, updatedAtMs: 90_000 })], 100_500)).toEqual([
      expect.objectContaining({ nodeId: "child-1", status: "completed", ts: 90_000 }),
    ]);
    expect(reopened.hasRunningChildren).toBe(false);
    // その後に動いた記録が付いたら、実行中にする（メッセージで起こし直した）。
    expect(reopened.ingestChildren([child({ startedAtMs: 10_000, updatedAtMs: 101_000 })], 101_500)).toEqual([
      expect.objectContaining({ nodeId: "child-1", status: "running" }),
    ]);
    // 読み込み直した後に起こされた子は、最初から実行中。
    expect(reopened.ingestChildren([
      child({ startedAtMs: 10_000, updatedAtMs: 101_000 }),
      child({ conversationId: "child-new", startedAtMs: 102_000, updatedAtMs: null }),
    ], 102_500)).toEqual([expect.objectContaining({ nodeId: "child-new", status: "running" })]);

    // プロセスが落ちた: 失敗にした子を、古い印のまま実行中へ戻さない。
    const crashed = new AgyBackgroundTracker();
    crashed.ingestChildren([child()], 11_000);
    expect(crashed.settle("error", 30_000).map((node) => node.status)).toEqual(["error"]);
    expect(crashed.ingestChildren([child()], 31_000)).toEqual([]);
    expect(crashed.hasRunningChildren).toBe(false);
    expect(crashed.snapshot().map((node) => node.status)).toEqual(["error"]);
  });

  it(`動いていた子が一覧から ${AGY_CHILD_MISSING_POLLS} 回続けて消えていたら終わらせる（1 回読めなかっただけでは終わらせない）`, () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestChildren([child(), child({ conversationId: "child-2" })], 11_000);

    // 1 回だけ読めなかった（登録の書き直しの途中）→ そのまま。
    expect(tracker.ingestChildren([child()], 13_000)).toEqual([]);
    expect(tracker.ingestChildren([child(), child({ conversationId: "child-2" })], 15_000)).toEqual([]);
    expect(tracker.hasRunningChildren).toBe(true);

    // 続けて消えている → 終わらせる。
    for (let poll = 1; poll < AGY_CHILD_MISSING_POLLS; poll++) {
      expect(tracker.ingestChildren([], 15_000 + poll * 2_000)).toEqual([]);
    }
    const finished = tracker.ingestChildren([], 30_000);
    expect(finished.map((node) => [node.nodeId, node.status, node.ts])).toEqual([
      ["child-1", "completed", 30_000],
      ["child-2", "completed", 30_000],
    ]);
    expect(tracker.hasRunningChildren).toBe(false);
    expect(tracker.ingestChildren([], 32_000)).toEqual([]);
  });

  it("まとめて終わらせた後、動いていない子と背景コマンドを出し直さない", () => {
    const tracker = new AgyBackgroundTracker();
    tracker.ingestChildren([child()], 11_000);
    tracker.ingestTool(runCommand("in_progress"), 11_000);
    tracker.tick(20_000);

    const settled = tracker.settle("error", 30_000);
    expect(settled.map((node) => [node.nodeId, node.status, node.ts])).toEqual([
      ["child-1", "error", 30_000],
      ["agy-cmd-call_1", "error", 30_000],
    ]);
    expect(tracker.hasRunningChildren).toBe(false);
    expect(tracker.settle("error", 31_000)).toEqual([]);
    expect(tracker.ingestChildren([child({ running: false })], 32_000)).toEqual([]);
    // 止めた後に届いたコマンドの完了も無視する。
    expect(tracker.ingestTool(runCommand("completed", { output: "Command exited with code 0." }), 33_000)).toEqual([]);
    expect(tracker.snapshot().map((node) => node.status)).toEqual(["error", "error"]);
  });
});

describe("AgyBackgroundTracker: 実物の記録（agy 1.5.16）", () => {
  it("背景コマンド: 裏へ回ったコマンドを実行中で出し、完了の知らせで終了コード 0 にする", () => {
    const { nodes, tracker } = replayRecording("background.live.ndjson");
    expect(nodes.map((node) => [node.status, node.exitCode])).toEqual([["running", undefined], ["completed", 0]]);
    expect(nodes[0]).toMatchObject({
      kind: "command",
      agentType: "Bash",
      label: "Sleep background command",
      command: "sleep 25; echo bg-finished",
    });
    expect(nodes[1]!.ts - nodes[1]!.startTs!).toBeGreaterThan(20_000);
    expect(tracker.commandOutput(nodes[0]!.nodeId)?.text).toContain("bg-finished");
  });

  it("daemon: ターンが先に終わった後に届く完了でも、同じコマンドを終わらせる。タイマー（schedule）は出さない", () => {
    const { nodes, tracker } = replayRecording("daemon.live.ndjson");
    expect(nodes.map((node) => [node.label, node.status, node.exitCode])).toEqual([
      ["Run sleep daemon task", "running", undefined],
      ["Run sleep daemon task", "completed", 0],
    ]);
    expect(new Set(nodes.map((node) => node.nodeId)).size).toBe(1);
    expect(tracker.commandOutput(nodes[0]!.nodeId)?.text).toContain("daemon-finished");
  });

  it("サブエージェント・設問・権限確認の記録からは、背景コマンドを出さない", () => {
    for (const filename of ["subagent.live.ndjson", "question.live.ndjson", "permission.live.ndjson"]) {
      expect(replayRecording(filename).nodes).toEqual([]);
    }
  });
});
