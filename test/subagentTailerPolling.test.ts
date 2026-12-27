import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import { CLAUDE_HISTORY_BYTES, CLAUDE_HISTORY_LINES } from "../src/chat/claudeHistoryWindow.js";
import { SubagentTailer } from "../src/chat/subagentTailer.js";
import type { SubagentNode } from "../src/protocol.js";
import { makeTempDir } from "./helpers.js";

vi.mock("node:fs", { spy: true });

const tailerOptions = {
  codexExecLinker: null,
  probeSessionAlive: async () => true,
};

function fixture() {
  const dir = makeTempDir("subagent-polling");
  return {
    main: path.join(dir, "session.jsonl"),
    subagents: path.join(dir, "session", "subagents"),
  };
}

function transcriptLine(role: string, content: unknown, atMs: number): string {
  return JSON.stringify({ type: role, message: { role, content }, timestamp: new Date(atMs).toISOString() });
}

function writeRows(file: string, lines: string[]): void {
  fs.appendFileSync(file, lines.join("\n") + "\n");
}

function writeMeta(dir: string, id: string, toolUseId: string, spawnDepth = 1, inWorkflowRun = false): void {
  fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({
    agentType: "general-purpose", description: id, toolUseId, spawnDepth, inWorkflowRun,
  }));
}

function collect(tailer: SubagentTailer, file: string, signal?: AbortSignal) {
  const nodes: SubagentNode[] = [];
  const finished = (async () => {
    for await (const message of tailer.streamSession(file, signal)) {
      if (message.type === "subagent_node") nodes.push(message.node);
    }
  })();
  return { nodes, finished };
}

test("定型の API 複製行を読み飛ばし、その他の行は1回だけパースする", async () => {
  const { main, subagents } = fixture();
  fs.mkdirSync(subagents, { recursive: true });
  writeMeta(subagents, "parent", "parent-start");
  writeMeta(subagents, "child", "child-start", 2);
  const origin = 1_000;
  const mainLines = [
    transcriptLine("assistant", [
      { type: "tool_use", id: "parent-start", name: "Agent", input: { description: "parent" } },
      { type: "tool_use", id: "bash-start", name: "Bash", input: { command: "echo check" } },
    ], origin),
    "{damaged JSONL",
    JSON.stringify({ type: "api-request-blob", message: { role: "assistant", content: [
      { type: "tool_use", id: "child-start", name: "Agent", input: { description: "duplicate" } },
    ] } }),
    '{ "type" : "api-request-blob", "message": { "role":"assistant" } }',
    JSON.stringify({
      type: "user",
      timestamp: new Date(origin + 1).toISOString(),
      message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "parent-start", content: "Async agent launched successfully" },
        { type: "tool_result", tool_use_id: "bash-start", content: "Command was manually backgrounded by user with ID: background" },
      ] },
      toolUseResult: { backgroundTaskId: "background" },
    }),
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      timestamp: new Date(origin + 5).toISOString(),
      content: ["parent", "background"].map((id) =>
        `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>`,
      ).join("\n"),
    }),
  ];
  const parentLines = [
    transcriptLine("assistant", [{ type: "tool_use", id: "child-start", name: "Agent" }], origin + 2),
    transcriptLine("user", [{ type: "tool_result", tool_use_id: "child-start", content: "done" }], origin + 4),
  ];
  const childLines = [transcriptLine("assistant", [{ type: "text", text: "report" }], origin + 3)];
  writeRows(main, mainLines);
  writeRows(path.join(subagents, "agent-parent.jsonl"), parentLines);
  writeRows(path.join(subagents, "agent-child.jsonl"), childLines);

  const parse = vi.spyOn(JSON, "parse");
  try {
    const { nodes, finished } = collect(new SubagentTailer({ ...tailerOptions, tailIndefinitely: false }), main);
    await finished;
    for (const line of [...mainLines, ...parentLines, ...childLines]) {
      expect(parse.mock.calls.filter(([source]) => source === line))
        .toHaveLength(line.startsWith('{"type":"api-request-blob",') ? 0 : 1);
    }
    expect(nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "parent", status: "completed", ts: origin + 5 }),
      expect.objectContaining({ nodeId: "child", parentNodeId: "parent", status: "completed", ts: origin + 4 }),
      expect.objectContaining({ nodeId: "background", kind: "command", status: "completed", ts: origin + 5 }),
    ]));
  } finally {
    parse.mockRestore();
  }
});

test("後からできたサブエージェントを発見し、終端中の確認を間引いて追記で実行中に戻す", async () => {
  vi.useFakeTimers({ now: 0 });
  const { main, subagents } = fixture();
  const child = path.join(subagents, "agent-child.jsonl");
  fs.writeFileSync(main, "");
  const stat = vi.mocked(fs.statSync);
  const exists = vi.mocked(fs.existsSync);
  const readdir = vi.mocked(fs.readdirSync);
  const stringify = vi.spyOn(JSON, "stringify");
  const ac = new AbortController();
  const tailer = new SubagentTailer(tailerOptions);
  const { nodes, finished } = collect(tailer, main, ac.signal);
  try {
    await vi.advanceTimersByTimeAsync(50);
    fs.mkdirSync(subagents, { recursive: true });
    writeMeta(subagents, "child", "start");
    await vi.advanceTimersByTimeAsync(950);
    expect(nodes.at(-1)).toMatchObject({ nodeId: "child", status: "running" });
    expect(tailer.jsonlPath("child")).toBeNull();

    writeRows(child, [transcriptLine("assistant", [
      { type: "tool_use", id: "work", name: "Bash", input: { command: "echo working" } },
    ], 2_000)]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tailer.jsonlPath("child")).toBe(child);
    expect(nodes.at(-1)?.currentActivity).toContain("echo working");

    writeRows(main, [transcriptLine("user",
      "<task-notification><task-id>child</task-id><status>completed</status></task-notification>", 2_050)]);
    await vi.advanceTimersByTimeAsync(50);
    expect(nodes.at(-1)?.status).toBe("completed");
    stat.mockClear();
    exists.mockClear();
    readdir.mockClear();
    stringify.mockClear();

    writeRows(child, [transcriptLine("assistant", [
      { type: "tool_use", id: "continued", name: "Bash", input: { command: "echo resumed" } },
    ], 2_100)]);
    await vi.advanceTimersByTimeAsync(900);
    expect(nodes.at(-1)?.status).toBe("completed");
    expect(stat.mock.calls.filter(([file]) => file === main)).toHaveLength(18);
    expect(stat.mock.calls.filter(([file]) => file === child)).toHaveLength(0);
    expect(exists.mock.calls.filter(([file]) => file === child)).toHaveLength(0);
    expect(readdir).not.toHaveBeenCalled();
    expect(stringify.mock.calls.filter(([value]) => Array.isArray(value) && value[0] === "child")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(nodes.at(-1)).toMatchObject({ status: "running", currentActivity: expect.stringContaining("echo resumed") });
    expect(stat.mock.calls.filter(([file]) => file === child)).toHaveLength(1);
    expect(exists.mock.calls.filter(([file]) => file === child)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(stat.mock.calls.filter(([file]) => file === child)).toHaveLength(3);
  } finally {
    ac.abort();
    await finished;
    stringify.mockRestore();
    vi.useRealTimers();
  }
});

test("サブエージェントの transcript が一時的に消えたら、次のポーリングで再発見する", async () => {
  vi.useFakeTimers({ now: 0 });
  const { main, subagents } = fixture();
  const child = path.join(subagents, "agent-child.jsonl");
  const moved = path.join(subagents, "moved.jsonl");
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(main, "");
  fs.writeFileSync(child, "");
  writeMeta(subagents, "child", "start");
  const ac = new AbortController();
  const { nodes, finished } = collect(new SubagentTailer(tailerOptions), main, ac.signal);
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(nodes.at(-1)).toMatchObject({ nodeId: "child", status: "running" });
    fs.renameSync(child, moved);
    await vi.advanceTimersByTimeAsync(50);
    fs.renameSync(moved, child);
    writeRows(child, [transcriptLine("assistant", [
      { type: "tool_use", id: "work", name: "Bash", input: { command: "echo resumed" } },
    ], 100)]);
    await vi.advanceTimersByTimeAsync(50);
    expect(nodes.at(-1)?.currentActivity).toContain("echo resumed");
  } finally {
    ac.abort();
    await finished;
    vi.useRealTimers();
  }
});

test.each([false, true])("workflow の失敗は 300ms 経過後に反映し、その間の中断行を優先する (%s)", async (interrupted) => {
  vi.useFakeTimers();
  const { main, subagents } = fixture();
  const run = path.join(subagents, "workflows", "run");
  const child = path.join(run, "agent-child.jsonl");
  const journal = path.join(run, "journal.jsonl");
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(main, "");
  fs.writeFileSync(child, "");
  fs.writeFileSync(journal, "");
  writeMeta(run, "child", "start", 1, true);
  const ac = new AbortController();
  const { nodes, finished } = collect(new SubagentTailer(tailerOptions), main, ac.signal);
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(nodes.at(-1)?.status).toBe("running");
    writeRows(journal, [JSON.stringify({ type: "failed", agentId: "child" })]);
    fs.utimesSync(journal, new Date(), new Date());
    await vi.advanceTimersByTimeAsync(250);
    expect(nodes.at(-1)?.status).toBe("running");
    if (interrupted) {
      writeRows(child, [JSON.stringify({
        type: "user", rowSource: "harness", agentId: "child", timestamp: new Date().toISOString(),
        message: { role: "user", content: "[Request interrupted by user]" },
      })]);
    }
    await vi.advanceTimersByTimeAsync(50);
    expect(nodes.map(({ status }) => status)).toEqual(["running", interrupted ? "completed" : "error"]);
  } finally {
    ac.abort();
    await finished;
    vi.useRealTimers();
  }
});

test("定期確認を待つ終端 transcript が伸びていれば、プローブは死亡扱いにせず追記を読む", async () => {
  const origin = 2_000;
  vi.useFakeTimers({ now: origin });
  const { main, subagents } = fixture();
  const child = path.join(subagents, "agent-child.jsonl");
  fs.mkdirSync(subagents, { recursive: true });
  writeMeta(subagents, "child", "child-start");
  writeMeta(subagents, "other", "other-start");
  writeRows(child, [transcriptLine("user", "start", origin)]);
  writeRows(path.join(subagents, "agent-other.jsonl"), [transcriptLine("user", "start", origin)]);
  writeRows(main, [transcriptLine("user",
    "<task-notification><task-id>child</task-id><status>completed</status></task-notification>", origin)]);
  const ac = new AbortController();
  const probe = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValue(false);
  const { nodes, finished } = collect(new SubagentTailer({
    ...tailerOptions, probeSessionAlive: probe, orphanProbeIntervalMs: 200, agentOrphanGraceMs: 0,
  }), main, ac.signal);
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(nodes.find(({ nodeId }) => nodeId === "child")?.status).toBe("completed");
    writeRows(child, [transcriptLine("user", "resumed", origin + 100)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(nodes.filter(({ nodeId }) => nodeId === "child").map(({ status }) => status))
      .toEqual(["completed", "running"]);
    expect(nodes.filter(({ nodeId }) => nodeId === "other").map(({ status }) => status)).toEqual(["running"]);
  } finally {
    ac.abort();
    await finished;
    vi.useRealTimers();
  }
});

test("初回は親のバイト上限と子の行数上限を適用し、末尾の完了を取り込む", async () => {
  const { main, subagents } = fixture();
  fs.mkdirSync(subagents, { recursive: true });
  writeMeta(subagents, "child", "child-start");
  const child = path.join(subagents, "agent-child.jsonl");
  const oldMain = transcriptLine("user", "old main", 1);
  const oldChild = transcriptLine("user", "old child", 2);
  writeRows(main, [oldMain]);
  fs.truncateSync(main, 2 * CLAUDE_HISTORY_BYTES);
  writeRows(main, ["", transcriptLine("user",
    "<task-notification><task-id>child</task-id><status>completed</status></task-notification>", 10)]);
  writeRows(child, [
    oldChild,
    ...Array.from({ length: CLAUDE_HISTORY_LINES }, () => JSON.stringify({ type: "api-request-blob" })),
  ]);
  const parse = vi.spyOn(JSON, "parse");
  const read = vi.mocked(fs.readSync);
  read.mockClear();
  try {
    const { nodes, finished } = collect(new SubagentTailer({ ...tailerOptions, tailIndefinitely: false }), main);
    await finished;
    expect(parse.mock.calls.some(([line]) => line === oldMain || line === oldChild)).toBe(false);
    expect(parse.mock.calls.filter(([line]) => line === '{"type":"api-request-blob"}')).toHaveLength(CLAUDE_HISTORY_LINES);
    expect(read.mock.calls.reduce((sum, args) => sum + (typeof args[3] === "number" ? args[3] : 0), 0))
      .toBeLessThan(CLAUDE_HISTORY_BYTES + 128 * 1024);
    expect(nodes).toContainEqual(expect.objectContaining({ nodeId: "child", status: "completed", ts: 10 }));
  } finally {
    parse.mockRestore();
  }
});

test("巨大な追記の行断片を捨て、次の完全行だけを処理する", async () => {
  const { main, subagents } = fixture();
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(main, "");
  writeMeta(subagents, "child", "child-start");
  const ac = new AbortController();
  const { nodes, finished } = collect(new SubagentTailer({ ...tailerOptions, pollIntervalMs: 10 }), main, ac.signal);
  const read = vi.mocked(fs.readSync);
  try {
    await vi.waitFor(() => expect(nodes.at(-1)?.status).toBe("running"));
    read.mockClear();
    fs.truncateSync(main, 2 * CLAUDE_HISTORY_BYTES);
    await vi.waitFor(() => expect(read.mock.calls.some((args) => typeof args[4] === "number" &&
      args[4] >= CLAUDE_HISTORY_BYTES && args[4] < CLAUDE_HISTORY_BYTES + 1024)).toBe(true));

    const notice = transcriptLine("user",
      "<task-notification><task-id>child</task-id><status>completed</status></task-notification>", 10);
    writeRows(main, [notice]); // 同じ巨大な行の末尾であり、この文字列単独では行にならない。
    const parse = vi.spyOn(JSON, "parse");
    try {
      await vi.waitFor(() => expect(read.mock.calls.some((args) => args[4] === 2 * CLAUDE_HISTORY_BYTES)).toBe(true));
      expect(parse.mock.calls.some(([line]) => line === notice)).toBe(false);
      expect(nodes.at(-1)?.status).toBe("running");
      writeRows(main, [notice]);
      await vi.waitFor(() => expect(nodes.at(-1)?.status).toBe("completed"));
      expect(parse.mock.calls.filter(([line]) => line === notice)).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
  } finally {
    ac.abort();
    await finished;
  }
});

test("同じパスの子ログが切り詰められると古い断片を捨て、最新の作業と通常追記を追う", async () => {
  const { main, subagents } = fixture();
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(main, "");
  writeMeta(subagents, "child", "child-start");
  const child = path.join(subagents, "agent-child.jsonl");
  const activity = (id: string, at: number) => transcriptLine("assistant", [
    { type: "tool_use", id, name: "Bash", input: { command: `echo ${id}` } },
  ], at);
  writeRows(child, [activity("old", 10)]);
  fs.appendFileSync(child, " ".repeat(1024));
  const ac = new AbortController();
  const { nodes, finished } = collect(new SubagentTailer({ ...tailerOptions, pollIntervalMs: 10 }), main, ac.signal);
  try {
    await vi.waitFor(() => expect(nodes.at(-1)?.currentActivity).toContain("echo old"));
    fs.writeFileSync(child, activity("new", 20) + "\n");
    await vi.waitFor(() => expect(nodes.at(-1)?.currentActivity).toContain("echo new"));
    const read = vi.mocked(fs.readSync);
    read.mockClear();
    const offset = fs.statSync(child).size;
    const row = activity("continued", 30);
    fs.appendFileSync(child, row.slice(0, 20));
    await vi.waitFor(() => expect(read.mock.calls.some((args) => args[4] === offset)).toBe(true));
    expect(nodes.at(-1)?.currentActivity).toContain("echo new");
    fs.appendFileSync(child, row.slice(20) + "\n");
    await vi.waitFor(() => expect(nodes.at(-1)?.currentActivity).toContain("echo continued"));
    expect(read.mock.calls.map((args) => args[4])).toEqual([offset, offset + 20]);
  } finally {
    ac.abort();
    await finished;
  }
});
