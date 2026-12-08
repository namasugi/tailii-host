// subagentTailer.test.ts — サブエージェント進捗ツリー tail テスト

import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { ControlMessage, SubagentNode } from "../src/protocol.js";
import { defaultProbeSessionAlive, sliceWholeCodePoints, SubagentTailer, type ProcessProbeExec } from "../src/chat/subagentTailer.js";
import { memoryBackgroundStopRecords } from "../src/chat/backgroundStopRecords.js";
import { makeTempDir } from "./helpers.js";
import { periodicWorkLimiter } from "../src/shared/loadShed.js";
import { CodexExecLinker } from "../src/chat/codexExecLinker.js";

async function nextOfType(
  gen: AsyncGenerator<ControlMessage, void, void>,
  type: string,
): Promise<ControlMessage> {
  for (;;) {
    const next = await gen.next();
    if (next.done) throw new Error(`type ${type} が流れないまま終了`);
    if (next.value.type === type) return next.value;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("重いセッション・fd プローブは各々 3 倍休み、本文 tail は停止しない", async () => {
  vi.useFakeTimers();
  const ac = new AbortController();
  let task: Promise<void> | undefined;
  try {
    const project = makeTempDir("subagent-load-shed");
    const main = path.join(project, "session.jsonl");
    fs.mkdirSync(path.join(project, "session", "subagents"), { recursive: true });
    const output = path.join(project, "output");
    fs.writeFileSync(output, "working");
    writeBgSpawn(main, "toolu_bg", "bg", output);
    const origin = Date.now();
    const sessionStarts: number[] = [];
    const outputStarts: number[] = [];
    const tailer = new SubagentTailer({
      pollIntervalMs: 10, orphanGraceMs: 0, orphanProbeIntervalMs: 100, codexExecLinker: null,
      probeSessionAlive: async () => {
        sessionStarts.push(Date.now() - origin);
        await sleep(80);
        return true;
      },
      probeOutputOpen: async () => {
        outputStarts.push(Date.now() - origin);
        await sleep(80);
        return true;
      },
    });
    const messages: ControlMessage[] = [];
    task = (async () => {
      for await (const message of tailer.streamSession(main, ac.signal)) messages.push(message);
    })();
    await vi.advanceTimersByTimeAsync(319);
    expect(sessionStarts).toEqual([0]);
    expect(outputStarts).toEqual([0]);
    expect(messages.some((m) => m.type === "subagent_node" && m.node.nodeId === "bg")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(sessionStarts).toEqual([0, 320]);
    expect(outputStarts).toEqual([0, 320]);
  } finally {
    ac.abort();
    await vi.advanceTimersByTimeAsync(200);
    await task;
    vi.useRealTimers();
  }
});

async function nextWithin(
  gen: AsyncGenerator<ControlMessage, void, void>,
  ms: number,
): Promise<ControlMessage | null> {
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));
  const next = gen.next().then((item) => item.value ?? null);
  return await Promise.race([next, timeout]);
}

/** 背景コマンドの spawn（tool_use + 起動 ack）だけを書いた main transcript を作る。 */
function writeBgSpawn(
  main: string,
  toolUseId: string,
  taskId: string,
  outputPath: string,
  timestamp = "2026-07-28T07:41:51.866Z",
): void {
  fs.writeFileSync(
    main,
    [
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{
            type: "tool_use",
            id: toolUseId,
            name: "Bash",
            input: { command: "npm test", run_in_background: true, description: "背景コマンド" },
          }],
        },
        timestamp,
      }),
      JSON.stringify({
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: toolUseId,
            content: `Command running in background with ID: ${taskId}. Output is being written to: ${outputPath}. You will be notified when it completes.`,
          }],
        },
        timestamp,
      }),
    ].join("\n") + "\n",
  );
}

// 各テストは実 pgrep に依存しないようセッション生存プローブを固定する（既定=生存）。
const aliveSession = {
  probeSessionAlive: (): Promise<boolean | null> => Promise.resolve(true),
};

describe("SubagentTailer", () => {
  test("meta spawn と親 transcript の tool_result から running→completed を送出する", async () => {
    const project = makeTempDir("subagent-tailer");
    const sessionId = "11111111-2222-3333-4444-555555555555";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_parent", name: "Agent", input: { description: "Food" } },
          ],
        },
        timestamp: "2026-07-03T02:18:18.000Z",
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-child.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        description: "Search food mechanics specs",
        toolUseId: "toolu_parent",
        spawnDepth: 1,
      }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-child.jsonl"),
      JSON.stringify({
        agentId: "child",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-07-03T02:18:21.453Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({
      type: "subagent_node",
      v: 2,
      node: {
        nodeId: "child",
        toolUseId: "toolu_parent",
        parentNodeId: "root",
        status: "running",
        ts: Date.parse("2026-07-03T02:18:21.453Z"),
      },
    });

    fs.appendFileSync(
      main,
      JSON.stringify({
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_parent", content: "done" }],
        },
        timestamp: "2026-07-03T02:20:00.000Z",
      }) + "\n",
    );

    const completed = await nextOfType(gen, "subagent_node");
    expect(completed).toMatchObject({
      type: "subagent_node",
      node: {
        nodeId: "child",
        parentNodeId: "root",
        status: "completed",
        ts: Date.parse("2026-07-03T02:20:00.000Z"),
      },
    });
    ac.abort();
  });

  test("巨大な親 transcript も上限ずつ読み切り、途中でイベントループへ譲ってから結果を出す（10-20 実障害）", async () => {
    const project = makeTempDir("subagent-tailer-large");
    const sessionId = "11111111-2222-3333-4444-666666666666";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    const padding = (index: number): string => JSON.stringify({
      message: { role: "assistant", content: [{ type: "text", text: "p".repeat(4_000) }] },
      timestamp: "2026-07-03T02:00:00.000Z", uuid: `pad-${index}`,
    });
    // 約 2.4MB の本文の後に起動、さらに約 2.4MB の後に完了（1 回に読む上限 1MiB を何度もまたぐ）。
    const lines = [
      ...Array.from({ length: 600 }, (_, index) => padding(index)),
      JSON.stringify({
        message: { role: "assistant", content: [
          { type: "tool_use", id: "toolu_parent", name: "Agent", input: { description: "Food" } },
        ] },
        timestamp: "2026-07-03T02:18:18.000Z",
      }),
      ...Array.from({ length: 600 }, (_, index) => padding(600 + index)),
      JSON.stringify({
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_parent", content: "done" }] },
        timestamp: "2026-07-03T02:20:00.000Z",
      }),
    ];
    fs.writeFileSync(main, lines.join("\n") + "\n");
    fs.writeFileSync(path.join(subagents, "agent-child.meta.json"), JSON.stringify({
      agentType: "general-purpose", description: "Search", toolUseId: "toolu_parent", spawnDepth: 1,
    }));
    fs.writeFileSync(path.join(subagents, "agent-child.jsonl"), JSON.stringify({
      agentId: "child", isSidechain: true, message: { role: "user", content: "start" },
      timestamp: "2026-07-03T02:18:21.453Z",
    }) + "\n");

    let immediateRan = false;
    setImmediate(() => { immediateRan = true; });
    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    const first = await nextOfType(gen, "subagent_node");
    // 1 回目の tick で親 transcript を最後まで読んでいる（途中で打ち切って running を出さない）。
    expect(first).toMatchObject({ node: { nodeId: "child", status: "completed" } });
    expect(immediateRan).toBe(true);
    ac.abort();
  });

  test("tail 中に追加された meta/jsonl と追記 tool_result から重複なく completed へ進む", async () => {
    const project = makeTempDir("subagent-tailer-incremental");
    const sessionId = "22222222-3333-4444-5555-666666666666";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_incremental", name: "Agent", input: { description: "Incremental" } },
          ],
        },
        timestamp: "2026-07-03T02:18:18.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    await sleep(25);

    fs.writeFileSync(
      path.join(subagents, "agent-incremental.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        description: "Incremental child",
        toolUseId: "toolu_incremental",
        spawnDepth: 1,
      }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-incremental.jsonl"),
      JSON.stringify({
        agentId: "incremental",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-07-03T02:18:22.000Z",
      }) + "\n",
    );

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({
      type: "subagent_node",
      node: {
        nodeId: "incremental",
        toolUseId: "toolu_incremental",
        parentNodeId: "root",
        status: "running",
        ts: Date.parse("2026-07-03T02:18:22.000Z"),
      },
    });

    const filler = Array.from({ length: 200 }, (_, index) =>
      JSON.stringify({
        message: { role: "assistant", content: [{ type: "text", text: `line ${index}` }] },
        timestamp: "2026-07-03T02:19:00.000Z",
      }),
    ).join("\n");
    fs.appendFileSync(main, `${filler}\n`);
    await sleep(25);
    fs.appendFileSync(
      main,
      JSON.stringify({
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_incremental", content: "done" }],
        },
        timestamp: "2026-07-03T02:20:30.000Z",
      }) + "\n",
    );

    const completed = await nextOfType(gen, "subagent_node");
    expect(completed).toMatchObject({
      type: "subagent_node",
      node: {
        nodeId: "incremental",
        parentNodeId: "root",
        status: "completed",
        ts: Date.parse("2026-07-03T02:20:30.000Z"),
      },
    });
    expect(await nextWithin(gen, 50)).toBeNull();
    ac.abort();
  });

  test("subagent jsonl の追記 tool_use で currentActivity を更新し完了時に消す", async () => {
    const project = makeTempDir("subagent-tailer-activity");
    const sessionId = "33333333-4444-5555-6666-777777777777";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    const childJsonl = path.join(subagents, "agent-activity.jsonl");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_activity", name: "Agent", input: { description: "Activity" } },
          ],
        },
        timestamp: "2026-07-03T02:18:18.000Z",
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-activity.meta.json"),
      JSON.stringify({
        agentType: "general-purpose",
        description: "Run tests",
        toolUseId: "toolu_activity",
        spawnDepth: 1,
      }),
    );
    fs.writeFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "activity",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-07-03T02:18:21.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({
      type: "subagent_node",
      node: {
        nodeId: "activity",
        status: "running",
        currentActivity: null,
      },
    });

    fs.appendFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "activity",
        isSidechain: true,
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_bash",
              name: "Bash",
              input: { command: "npm test", description: "Run host tests" },
            },
          ],
        },
        timestamp: "2026-07-03T02:18:30.000Z",
      }) + "\n",
    );

    const active = await nextOfType(gen, "subagent_node");
    expect(active).toMatchObject({
      type: "subagent_node",
      node: {
        nodeId: "activity",
        status: "running",
        currentActivity: "Bash: npm test",
      },
    });

    fs.appendFileSync(
      main,
      JSON.stringify({
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_activity", content: "done" }],
        },
        timestamp: "2026-07-03T02:20:00.000Z",
      }) + "\n",
    );

    const completed = await nextOfType(gen, "subagent_node");
    expect(completed).toMatchObject({
      type: "subagent_node",
      node: {
        nodeId: "activity",
        status: "completed",
        currentActivity: null,
      },
    });
    ac.abort();
  });

  test("バックグラウンド起動の即時 ack では完了させず task-notification で完了する", async () => {
    const project = makeTempDir("subagent-tailer-async");
    const sessionId = "44444444-5555-6666-7777-888888888888";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    const childJsonl = path.join(subagents, "agent-bg1.jsonl");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_async", name: "Agent", input: { description: "BG agent" } },
            ],
          },
          timestamp: "2026-07-28T07:12:07.088Z",
        }),
        // バックグラウンド起動: spawn 直後に届く ack。終了信号ではない。
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_async",
              content: "Async agent launched successfully. agentId: bg1 …",
            }],
          },
          timestamp: "2026-07-28T07:12:07.328Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-bg1.meta.json"),
      JSON.stringify({
        agentType: "Explore",
        description: "BG agent",
        toolUseId: "toolu_async",
        spawnDepth: 1,
      }),
    );
    fs.writeFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "bg1",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-07-28T07:12:08.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({
      node: { nodeId: "bg1", status: "running" },
    });
    // ack を読み終えた後も completed が湧かないこと（nextWithin は孤児 next() が
    // 後続 emission を飲むため、テスト末尾でのみ使える）。
    expect(await nextWithin(gen, 50)).toBeNull();
    ac.abort();
  });

  test("fork の transcript 先頭にある起動の写し（Agent tool_use と「Fork started」）で親=自分・完了に化けない", async () => {
    // 実測 2.1.321: fork の transcript は fork-context-ref の直後に、親が自分を起こした Agent tool_use と
    // その結果「Fork started — that fork is you.」の写しを持つ。写しを拾うと親が自分自身（iOS の木に
    // つながらず表示されない）・同期実行の結果（実行中なのに完了）に化けていた。
    const project = makeTempDir("subagent-tailer-fork-copy");
    const sessionId = "44444444-5555-6666-7777-88888888888f";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    const spawn = { type: "tool_use", id: "toolu_fork", name: "Agent", input: { description: "Stage 5", subagent_type: "fork", prompt: "x" } };
    fs.writeFileSync(main, [
      JSON.stringify({ message: { role: "assistant", content: [spawn] }, timestamp: "2026-11-09T21:26:25.393Z" }),
      JSON.stringify({
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fork", content: [{ type: "text", text: "Async agent launched successfully. agentId: fk1 …" }] }] },
        toolUseResult: { isAsync: true, status: "async_launched", agentId: "fk1" },
        timestamp: "2026-11-09T21:26:25.777Z",
      }),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(subagents, "agent-fk1.meta.json"), JSON.stringify({
      agentType: "fork", isFork: true, description: "Stage 5", toolUseId: "toolu_fork", spawnDepth: 1, requestShape: "background",
    }));
    fs.writeFileSync(path.join(subagents, "agent-fk1.jsonl"), [
      JSON.stringify({ type: "fork-context-ref", agentId: "fk1", parentSessionId: sessionId, parentLastUuid: "u", contextLength: 10 }),
      JSON.stringify({ isSidechain: true, agentId: "fk1", type: "assistant", message: { role: "assistant", content: [spawn] }, timestamp: "2026-11-09T21:26:25.393Z" }),
      JSON.stringify({ isSidechain: true, agentId: "fk1", type: "user", message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_fork", content: [{ type: "text", text: "Fork started — that fork is you." }] },
      ] }, timestamp: "2026-11-09T21:26:25.537Z" }),
      JSON.stringify({ isSidechain: true, agentId: "fk1", type: "assistant", message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/tmp/a.md" } },
      ] }, timestamp: "2026-11-09T21:26:30.000Z" }),
    ].join("\n") + "\n");

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    expect(await nextOfType(gen, "subagent_node")).toMatchObject({
      node: { nodeId: "fk1", parentNodeId: "root", status: "running", agentType: "fork" },
    });
    expect(await nextWithin(gen, 80)).toBeNull();
    ac.abort();
  });

  test("task-notification で完了し resume 追記で running へ戻り再通知で再完了する", async () => {
    const project = makeTempDir("subagent-tailer-async-notify");
    const sessionId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    const childJsonl = path.join(subagents, "agent-bg2.jsonl");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_async2", name: "Agent", input: { description: "BG agent" } },
            ],
          },
          timestamp: "2026-07-28T07:12:07.088Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_async2",
              content: "Async agent launched successfully. agentId: bg2 …",
            }],
          },
          timestamp: "2026-07-28T07:12:07.328Z",
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "<task-notification>\n<task-id>bg2</task-id>\n<status>completed</status>\n<summary>Agent \"BG agent\" finished</summary>\n</task-notification>",
          },
          timestamp: "2026-07-28T07:18:38.435Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-bg2.meta.json"),
      JSON.stringify({
        agentType: "Explore",
        description: "BG agent",
        toolUseId: "toolu_async2",
        spawnDepth: 1,
      }),
    );
    fs.writeFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "bg2",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-07-28T07:12:08.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const completed = await nextOfType(gen, "subagent_node");
    expect(completed).toMatchObject({
      node: {
        nodeId: "bg2",
        status: "completed",
        ts: Date.parse("2026-07-28T07:18:38.435Z"),
      },
    });

    // SendMessage による resume: 通知より新しい行が subagent transcript に追記されたら running へ戻る。
    fs.appendFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "bg2",
        isSidechain: true,
        message: { role: "user", content: "follow-up" },
        timestamp: "2026-07-28T07:20:00.000Z",
      }) + "\n",
    );
    const resumed = await nextOfType(gen, "subagent_node");
    expect(resumed).toMatchObject({ node: { nodeId: "bg2", status: "running" } });

    fs.appendFileSync(
      main,
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>bg2</task-id>\n<status>completed</status>\n<summary>Agent \"BG agent\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-07-28T07:21:00.000Z",
      }) + "\n",
    );
    const completedAgain = await nextOfType(gen, "subagent_node");
    expect(completedAgain).toMatchObject({
      node: {
        nodeId: "bg2",
        status: "completed",
        ts: Date.parse("2026-07-28T07:21:00.000Z"),
      },
    });
    ac.abort();
  });

  test("バックグラウンドコマンドを kind=command ノードとして送出し exit code で完了/エラーを分ける", async () => {
    const project = makeTempDir("subagent-tailer-bg-command");
    const sessionId = "55555555-6666-7777-8888-999999999999";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });

    const outputPath = path.join(project, "tasks", "btask1.output");
    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{
              type: "tool_use",
              id: "toolu_bg_cmd",
              name: "Bash",
              input: { command: "npm test", run_in_background: true, description: "host 全テスト実行" },
            }],
          },
          timestamp: "2026-07-28T07:41:51.866Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_bg_cmd",
              content: `Command running in background with ID: btask1. Output is being written to: ${outputPath}. You will be notified when it completes.`,
            }],
          },
          timestamp: "2026-07-28T07:41:52.000Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    // 実 lsof の孤児判定に巻き込まれないよう、常に「生存」を返す。
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({
      node: {
        nodeId: "btask1",
        toolUseId: "toolu_bg_cmd",
        parentNodeId: "root",
        agentType: "Bash",
        label: "host 全テスト実行",
        depth: 1,
        status: "running",
        kind: "command",
        ts: Date.parse("2026-07-28T07:41:51.866Z"),
        // 何を実行したか分かるよう command 全文と開始時刻を添える（background-task-detail）。
        command: "npm test",
        startTs: Date.parse("2026-07-28T07:41:51.866Z"),
      },
    });
    expect((running as { node: { exitCode?: number } }).node.exitCode).toBeUndefined();
    expect(tailer.outputPath("btask1")).toBe(outputPath);

    fs.appendFileSync(
      main,
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>btask1</task-id>\n<status>completed</status>\n<summary>Background command \"host 全テスト実行\" completed (exit code 2)</summary>\n</task-notification>",
        },
        timestamp: "2026-07-28T07:45:00.000Z",
      }) + "\n",
    );

    const finished = await nextOfType(gen, "subagent_node");
    expect(finished).toMatchObject({
      node: {
        nodeId: "btask1",
        status: "error",
        kind: "command",
        ts: Date.parse("2026-07-28T07:45:00.000Z"),
        // 終端後も開始時刻は残す（所要時間の表示用）。終了コードは通知の summary から。
        startTs: Date.parse("2026-07-28T07:41:51.866Z"),
        exitCode: 2,
        command: "npm test",
      },
    });
    ac.abort();
  });

  test("切り詰めはサロゲートペアを割らない（孤立サロゲートで iOS が行ごと復号に失敗しないように）", () => {
    const text = `${"a".repeat(2)}🤖${"b".repeat(5)}`; // 🤖 は code unit 2〜3
    expect(sliceWholeCodePoints(text, 3)).toBe("aa");
    expect(sliceWholeCodePoints(text, 4)).toBe("aa🤖");
    expect(sliceWholeCodePoints(text, 2)).toBe("aa");
    expect(sliceWholeCodePoints(text, 100)).toBe(text);
    expect(sliceWholeCodePoints(text, 0)).toBe("");
  });

  test("背景コマンドの command は前後の空白を落とし、長すぎる分は 4000 字で切り詰める", async () => {
    const project = makeTempDir("subagent-tailer-bg-command-long");
    const sessionId = "55555555-6666-7777-8888-99999999999c";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    const longCommand = `cat <<'EOF'\n${"x".repeat(5_000)}\nEOF`;
    fs.writeFileSync(main, [
      JSON.stringify({ message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_long", name: "Bash", input: { command: `  ${longCommand}  `, run_in_background: true } },
      ] }, timestamp: "2026-01-01T01:00:00.000Z" }),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_long",
        content: "Command running in background with ID: blong1. Output is being written to: /tmp/t/blong1.output." }] },
      timestamp: "2026-01-01T01:00:01.000Z" }),
    ].join("\n") + "\n");
    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const message = await nextOfType(tailer.streamSession(main, ac.signal), "subagent_node");
    ac.abort();
    const node = (message as { node: { command?: string; label: string } }).node;
    expect(node.command?.length).toBe(4_000);
    expect(node.command?.startsWith("cat <<'EOF'")).toBe(true);
    expect(node.command?.endsWith("…")).toBe(true);
    // description が無いときの label は従来どおり 60 字に詰めた先頭。
    expect(node.label.length).toBe(60);
  });

  test("前面の Bash がタイムアウトで背景へ回った ack も背景コマンドとして出し、前面で終わった Bash は出さない", async () => {
    const project = makeTempDir("subagent-tailer-bg-moved");
    const sessionId = "55555555-6666-7777-8888-99999999999a";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    const outputPath = path.join(project, "tasks", "b1sf98mak.output");
    const bash = (id: string, description: string, ts: string) => JSON.stringify({
      message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "zsh ui.sh", description, timeout: 400000 } }] },
      timestamp: ts,
    });
    const result = (id: string, text: string, ts: string, toolUseResult?: Record<string, unknown>) => JSON.stringify({
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] }, timestamp: ts,
      ...(toolUseResult !== undefined ? { toolUseResult } : {}),
    });
    fs.writeFileSync(main, [
      bash("toolu_fg", "前面で終わる撮影", "2026-01-01T01:00:00.000Z"),
      result("toolu_fg", "ok", "2026-01-01T01:00:05.000Z"),
      bash("toolu_moved", "UI 撮影", "2026-01-01T01:01:00.000Z"),
      // 実物（2.1.303）の文言。
      result("toolu_moved", `Command did not complete within its 400s timeout and was moved to the background (ID: b1sf98mak). Output is being written to: ${outputPath}. You will be notified when it completes. To check interim output, use Read on that file path.`, "2026-01-01T01:07:40.000Z",
        { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1sf98mak", timedOutAfterMs: 400000 }),
    ].join("\n") + "\n");

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const gen = tailer.streamSession(main, ac.signal);
    expect(await nextOfType(gen, "subagent_node")).toMatchObject({
      node: { nodeId: "b1sf98mak", toolUseId: "toolu_moved", label: "UI 撮影", status: "running", kind: "command",
        ts: Date.parse("2026-01-01T01:01:00.000Z") },
    });
    expect(tailer.outputPath("b1sf98mak")).toBe(outputPath);
    fs.appendFileSync(main, JSON.stringify({
      type: "user", timestamp: "2026-01-01T01:20:00.000Z",
      message: { role: "user", content: "<task-notification>\n<task-id>b1sf98mak</task-id>\n<status>completed</status>\n<summary>Background command \"UI 撮影\" completed (exit code 0)</summary>\n</task-notification>" },
    }) + "\n");
    expect(await nextOfType(gen, "subagent_node")).toMatchObject({
      node: { nodeId: "b1sf98mak", status: "completed", kind: "command" },
    });
    ac.abort();
  });

  test("前面の Bash が背景へ回る他の 3 形（割り込みメッセージ / Ctrl+B / ターン中断）も背景コマンドとして出す", async () => {
    const acks: [string, string][] = [
      ["bmsg1", "Command was moved to the background (ID: bmsg1) so that a message that arrived while it was running can reach you; it was not interrupted. Output is being written to: /tmp/t/bmsg1.output."],
      ["bctlb1", "Command was manually backgrounded by user with ID: bctlb1. Output is being written to: /tmp/t/bctlb1.output."],
      ["babrt1", "Command running in background with ID: babrt1. Output is being written to: /tmp/t/babrt1.output."],
    ];
    for (const [i, [taskId, ack]] of acks.entries()) {
      const project = makeTempDir(`subagent-tailer-bg-moved-${i}`);
      const sessionId = "55555555-6666-7777-8888-99999999999b";
      const main = path.join(project, `${sessionId}.jsonl`);
      fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
      fs.writeFileSync(main, [
        JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_m", name: "Bash", input: { command: "make", description: "ビルド" } }] }, timestamp: "2026-01-01T01:00:00.000Z" }),
        // 実物は 4 形とも toolUseResult.backgroundTaskId を持つ（CLI はこれがある結果からしか ack 文を作らない）。
        JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_m", content: ack }] },
          toolUseResult: { stdout: "", stderr: "", backgroundTaskId: taskId }, timestamp: "2026-01-01T01:00:30.000Z" }),
      ].join("\n") + "\n");
      const ac = new AbortController();
      const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
      const node = await nextOfType(tailer.streamSession(main, ac.signal), "subagent_node");
      ac.abort();
      expect(node).toMatchObject({ node: { toolUseId: "toolu_m", label: "ビルド", status: "running", kind: "command" } });
    }
  });

  test("前面 Bash の出力が ack の文言で始まっても backgroundTaskId が無ければ登録せず、本物の登録も上書きしない", async () => {
    const project = makeTempDir("subagent-tailer-bg-grep-o");
    const sessionId = "55555555-6666-7777-8888-99999999999d";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    const bash = (id: string, description: string, input: Record<string, unknown>, ts: string) => JSON.stringify({
      message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "x", description, ...input } }] }, timestamp: ts,
    });
    fs.writeFileSync(main, [
      // 本物の背景起動（構造化フィールド付き）。
      bash("toolu_real", "本物", { run_in_background: true }, "2026-01-01T01:00:00.000Z"),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_real",
        content: "Command running in background with ID: breal1. Output is being written to: /tmp/t/breal1.output." }] },
        toolUseResult: { stdout: "", backgroundTaskId: "breal1" }, timestamp: "2026-01-01T01:00:01.000Z" }),
      // transcript を grep -o した前面 Bash（実 ID と別 ID を含む。構造化フィールドもパスも無い）。
      bash("toolu_grep", "list bg ids", {}, "2026-01-01T01:01:00.000Z"),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_grep",
        // 1 行目は output パスまで続く完全な文型（grep した ack 行そのもの）でも、構造化フィールドが無ければ確証にしない。
        content: "Command running in background with ID: breal1. Output is being written to: /tmp/t/fake.output.\nCommand running in background with ID: bfake9" }] },
        toolUseResult: { stdout: "Command running in background with ID: breal1. Output is being written to: /tmp/t/fake.output.\nCommand running in background with ID: bfake9", stderr: "" },
        timestamp: "2026-01-01T01:01:01.000Z" }),
      // ターン中断形（前面）。本物は構造化フィールドを持つ（パスが無くても確証になる）。
      bash("toolu_abort", "中断で背景へ", {}, "2026-01-01T01:02:00.000Z"),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_abort",
        content: "Command running in background with ID: babrt2" }] },
        toolUseResult: { stdout: "", backgroundTaskId: "babrt2" }, timestamp: "2026-01-01T01:02:01.000Z" }),
    ].join("\n") + "\n");
    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const gen = tailer.streamSession(main, ac.signal);
    const seen = new Map<string, SubagentNode>();
    const end = Date.now() + 400;
    while (Date.now() < end) {
      const n = await Promise.race([gen.next(), new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, end - Date.now())))]);
      if (n === null || n.done) break;
      if (n.value.type === "subagent_node") seen.set(n.value.node.nodeId, n.value.node);
    }
    ac.abort();
    expect([...seen.keys()].sort()).toEqual(["babrt2", "breal1"]);
    expect(seen.get("breal1")).toMatchObject({ toolUseId: "toolu_real", label: "本物" });
    expect(tailer.outputPath("breal1")).toBe("/tmp/t/breal1.output");
  });

  test("前面 Bash の出力に ack と同じ文字列が混ざっても（先頭でなければ）背景コマンドにしない", async () => {
    const project = makeTempDir("subagent-tailer-bg-grep");
    const sessionId = "55555555-6666-7777-8888-99999999999c";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    fs.writeFileSync(main, [
      JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_g", name: "Bash", input: { command: "grep -n ack src", description: "grep" } }] }, timestamp: "2026-01-01T01:00:00.000Z" }),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_g",
        content: "src/a.ts:12: // Command running in background with ID: bfake1. Output is being written to: /tmp/x\nsrc/a.ts:13: was moved to the background (ID: bfake2)" }] }, timestamp: "2026-01-01T01:00:01.000Z" }),
    ].join("\n") + "\n");
    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const gen = tailer.streamSession(main, ac.signal);
    const first = await Promise.race([
      nextOfType(gen, "subagent_node"),
      new Promise<null>((r) => setTimeout(() => r(null), 300)),
    ]);
    ac.abort();
    expect(first).toBeNull();
  });

  test("iPhone から止めた背景コマンドは、停止による失敗通知（exit 143）でも止めた時刻で完了として出す", async () => {
    const project = makeTempDir("subagent-tailer-bg-user-stop");
    const sessionId = "55555555-6666-7777-8888-99999999999e";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    const launch = (id: string, taskId: string, ts: string) => [
      JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash",
        input: { command: "zsh ui.sh", run_in_background: true, description: taskId } }] }, timestamp: ts }),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: id,
        content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/t/${taskId}.output.` }] },
        toolUseResult: { backgroundTaskId: taskId }, timestamp: ts }),
    ];
    const failed = (taskId: string, ts: string) => JSON.stringify({ type: "user", timestamp: ts, message: { role: "user",
      content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>failed</status>\n<summary>Background command "${taskId}" failed with exit code 143</summary>\n</task-notification>` } });
    fs.writeFileSync(main, [
      ...launch("toolu_s", "bstop", "2026-01-01T01:00:00.000Z"),
      ...launch("toolu_n", "bnatural", "2026-01-01T01:00:00.000Z"),
    ].join("\n") + "\n");
    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const gen = tailer.streamSession(main, ac.signal);
    const latest = new Map<string, SubagentNode>();
    // 時間切れで抜けても待ち中の next() は持ち越す（捨てると次の更新を飲み込む）。
    let pending: Promise<IteratorResult<ControlMessage, void>> | null = null;
    const pump = async (ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        pending ??= gen.next();
        const n = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), Math.max(1, end - Date.now())))]);
        if (n === null) break;
        pending = null;
        if (n.done) break;
        if (n.value.type === "subagent_node") latest.set(n.value.node.nodeId, n.value.node);
      }
    };
    await pump(200);
    expect(latest.get("bstop")?.status).toBe("running");
    const stoppedAt = Date.parse("2026-01-01T01:10:00.000Z");
    tailer.markUserStopped("bstop", stoppedAt);
    // bnatural は止める前に自分で失敗していた（止めた時刻より前の通知）。止めていない bnatural も失敗のまま。
    fs.appendFileSync(main, [
      failed("bstop", "2026-01-01T01:10:00.500Z"),
      failed("bnatural", "2026-01-01T01:09:00.000Z"),
    ].join("\n") + "\n");
    await pump(300);
    ac.abort();
    expect(latest.get("bstop")).toMatchObject({ status: "completed", ts: stoppedAt });
    expect(latest.get("bnatural")).toMatchObject({ status: "error" });
  });

  test("会話を閉じて開き直す（tailer を作り直す）と、共有の記録から止めたコマンドを完了のまま出す", async () => {
    const project = makeTempDir("subagent-tailer-bg-user-stop-reopen");
    const sessionId = "55555555-6666-7777-8888-9999999999a0";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    fs.writeFileSync(main, [
      JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_r", name: "Bash",
        input: { command: "x", run_in_background: true, description: "x" } }] }, timestamp: "2026-01-01T01:00:00.000Z" }),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_r",
        content: "Command running in background with ID: breopen. Output is being written to: /tmp/t/breopen.output." }] },
        toolUseResult: { backgroundTaskId: "breopen" }, timestamp: "2026-01-01T01:00:00.000Z" }),
      // 止めたことで CLI が書いた失敗通知（exit 143）。
      JSON.stringify({ type: "user", timestamp: "2026-01-01T01:10:00.200Z", message: { role: "user",
        content: "<task-notification>\n<task-id>breopen</task-id>\n<status>failed</status>\n<summary>Background command \"x\" failed with exit code 143</summary>\n</task-notification>" } }),
    ].join("\n") + "\n");
    const records = memoryBackgroundStopRecords();
    // 止めたときの tailer（会話を閉じると捨てられる）。
    new SubagentTailer({ stopRecords: records }).markUserStopped("breopen", Date.parse("2026-01-01T01:10:00.000Z"));
    // 開き直しで作られる新しい tailer。
    const reopened = new SubagentTailer({ ...aliveSession, stopRecords: records, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const ac = new AbortController();
    const node = await nextOfType(reopened.streamSession(main, ac.signal), "subagent_node");
    ac.abort();
    expect(node).toMatchObject({ node: { nodeId: "breopen", status: "completed", ts: Date.parse("2026-01-01T01:10:00.000Z") } });
  });

  test("止める前に自分で失敗していた背景コマンドは、あとから止めた記録があっても失敗のまま", async () => {
    const project = makeTempDir("subagent-tailer-bg-user-stop-late");
    const sessionId = "55555555-6666-7777-8888-99999999999f";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    fs.writeFileSync(main, [
      JSON.stringify({ message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_e", name: "Bash",
        input: { command: "x", run_in_background: true, description: "x" } }] }, timestamp: "2026-01-01T01:00:00.000Z" }),
      JSON.stringify({ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_e",
        content: "Command running in background with ID: bearly. Output is being written to: /tmp/t/bearly.output." }] },
        toolUseResult: { backgroundTaskId: "bearly" }, timestamp: "2026-01-01T01:00:00.000Z" }),
      JSON.stringify({ type: "user", timestamp: "2026-01-01T01:05:00.000Z", message: { role: "user",
        content: "<task-notification>\n<task-id>bearly</task-id>\n<status>failed</status>\n<summary>Background command \"x\" failed with exit code 1</summary>\n</task-notification>" } }),
    ].join("\n") + "\n");
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    tailer.markUserStopped("bearly", Date.parse("2026-01-01T01:10:00.000Z"));
    const ac = new AbortController();
    const node = await nextOfType(tailer.streamSession(main, ac.signal), "subagent_node");
    ac.abort();
    expect(node).toMatchObject({ node: { nodeId: "bearly", status: "error" } });
  });

  test("停止境界注入(assistant text 内の system-reminder)の task-notification でも完了する", async () => {
    const project = makeTempDir("subagent-tailer-inline-notify");
    const sessionId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_inline", name: "Agent", input: { description: "BG agent" } },
            ],
          },
          timestamp: "2026-08-29T21:10:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_inline",
              content: "Async agent launched successfully. agentId: bgi …",
            }],
          },
          timestamp: "2026-08-29T21:10:00.300Z",
        }),
        // fence 内で書式を引用しただけの assistant 行は完了信号にしない（門番の検証）。
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "書式:\n\n```\n<system-reminder>\n<task-notification>\n<task-id>bgi</task-id>\n<status>completed</status>\n</task-notification>\n</system-reminder>\n```\n待機します。" }],
          },
          timestamp: "2026-08-29T21:11:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-bgi.meta.json"),
      JSON.stringify({
        agentType: "Explore",
        description: "BG agent",
        toolUseId: "toolu_inline",
        spawnDepth: 1,
      }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-bgi.jsonl"),
      JSON.stringify({
        agentId: "bgi",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-08-29T21:10:01.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "bgi", status: "running" } });

    // 停止境界注入: 完了通知は user 行に残らず、assistant text 末尾の
    // <system-reminder> ブロック内 <task-notification> として届く（2.1.251 実測形）。
    fs.appendFileSync(
      main,
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{
            type: "text",
            text: "Both checkers are running; I'll loop.\n\n<system-reminder>\nAgent bgi completed. Read the result at /tmp/bgi.output — do not paste any of the output verbatim into your reply.\n\n<task-notification>\n<task-id>bgi</task-id>\n<tool-use-id>toolu_inline</tool-use-id>\n<agent-type>loop-engineering:checker</agent-type>\n<status>completed</status>\n<summary>Agent <em>BG agent</em> subagent</summary>\n<result>\n# report\n</result>\n</task-notification>\n</system-reminder>\n",
          }],
        },
        timestamp: "2026-08-29T21:12:00.000Z",
      }) + "\n",
    );

    const done = await nextOfType(gen, "subagent_node");
    expect(done).toMatchObject({ node: { nodeId: "bgi", status: "completed" } });
    ac.abort();
  });

  test("enqueue の正確な ts を停止境界注入の重複配達で前進させない（再開中は running のまま）", async () => {
    const project = makeTempDir("subagent-tailer-enqueue-authority");
    const sessionId = "88888888-9999-aaaa-bbbb-cccccccccccc";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    const envelope = "<task-notification>\n<task-id>bge</task-id>\n<status>completed</status>\n<summary>Agent \"BG agent\" finished</summary>\n</task-notification>";
    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "toolu_enq", name: "Agent", input: { description: "BG agent" } },
            ],
          },
          timestamp: "2026-08-29T21:10:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_enq",
              content: "Async agent launched successfully. agentId: bge …",
            }],
          },
          timestamp: "2026-08-29T21:10:00.300Z",
        }),
        // 完了時点（T0）の enqueue が正確な通知 ts。
        JSON.stringify({
          type: "queue-operation",
          operation: "enqueue",
          content: envelope,
          timestamp: "2026-08-29T21:11:00.000Z",
        }),
        // 配達は停止境界（T0+120s）までずれ込み、assistant text へ注入される。
        // この重複で ts を前進させると、間に起きた再開（下の子 transcript 追記）を
        // 「通知より古い」と誤認して completed に塗ってしまう。
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [{
              type: "text",
              text: `Waiting.\n\n<system-reminder>\nAgent bge completed.\n\n${envelope}\n</system-reminder>\n`,
            }],
          },
          timestamp: "2026-08-29T21:13:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-bge.meta.json"),
      JSON.stringify({
        agentType: "Explore",
        description: "BG agent",
        toolUseId: "toolu_enq",
        spawnDepth: 1,
      }),
    );
    // 子 transcript は enqueue（T0）の後・配達（T0+120s）の前に追記されている = 再開中。
    fs.writeFileSync(
      path.join(subagents, "agent-bge.jsonl"),
      [
        JSON.stringify({
          agentId: "bge",
          isSidechain: true,
          message: { role: "user", content: "start" },
          timestamp: "2026-08-29T21:10:01.000Z",
        }),
        JSON.stringify({
          agentId: "bge",
          isSidechain: true,
          message: { role: "user", content: "resume 指示" },
          timestamp: "2026-08-29T21:11:30.000Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "bge", status: "running" } });
    // enqueue ts（21:11:00）< 子の最終行（21:11:30）なので再開中 = running のまま。
    // 注入形の重複（21:13:00）が ts を前進させると completed が湧いてしまう。
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  test("ターン中配達(attachment queued_command)の task-notification でも完了する", async () => {
    const project = makeTempDir("subagent-tailer-queued-command-notify");
    const sessionId = "66666666-7777-8888-9999-bbbbbbbbbbbb";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_qc", name: "Agent", input: { description: "BG agent" } }],
          },
          timestamp: "2026-08-18T04:00:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_qc", content: "Async agent launched successfully. agentId: qcagent …" }],
          },
          timestamp: "2026-08-18T04:00:00.500Z",
        }),
        // main がターン中だったため user 行ではなく attachment(queued_command) として配達された通知。
        JSON.stringify({
          type: "attachment",
          attachment: {
            type: "queued_command",
            prompt: "<task-notification>\n<task-id>qcagent</task-id>\n<tool-use-id>toolu_qc</tool-use-id>\n<status>completed</status>\n<summary>Agent \"BG agent\" finished</summary>\n</task-notification>",
          },
          timestamp: "2026-08-18T04:13:19.727Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-qcagent.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "BG agent", toolUseId: "toolu_qc", spawnDepth: 1 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-qcagent.jsonl"),
      JSON.stringify({
        agentId: "qcagent",
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "最終レポート" }] },
        timestamp: "2026-08-18T04:13:16.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    const completed = await nextOfType(gen, "subagent_node");
    expect(completed).toMatchObject({
      node: { nodeId: "qcagent", status: "completed", ts: Date.parse("2026-08-18T04:13:19.727Z") },
    });
    ac.abort();
  });

  test("1 行に束ねられた複数の task-notification を全て完了信号として読む", async () => {
    const project = makeTempDir("subagent-tailer-multi-notify");
    const sessionId = "66666666-7777-8888-9999-cccccccccccc";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });
    const out1 = path.join(project, "tasks", "bm1.output");
    const out2 = path.join(project, "tasks", "bm2.output");
    const bgSpawn = (toolUseId: string, taskId: string, outputPath: string, description: string): string[] => [
      JSON.stringify({
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: toolUseId, name: "Bash", input: { command: "sleep 30", run_in_background: true, description } }],
        },
        timestamp: "2026-08-18T12:03:52.000Z",
      }),
      JSON.stringify({
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: toolUseId,
            content: `Command running in background with ID: ${taskId}. Output is being written to: ${outputPath}. You will be notified when it completes.`,
          }],
        },
        timestamp: "2026-08-18T12:03:52.500Z",
      }),
    ];
    fs.writeFileSync(
      main,
      [
        ...bgSpawn("toolu_bm1", "bm1", out1, "Wait then recheck"),
        ...bgSpawn("toolu_bm2", "bm2", out2, "Final wait"),
        JSON.stringify({
          type: "user",
          isMeta: true,
          origin: { kind: "task-notification" },
          message: {
            role: "user",
            content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>bm1</task-id>\n<status>failed</status>\n<summary>Background command \"Wait then recheck\" failed with exit code 1</summary>\n</task-notification>\n\n<task-notification>\n<task-id>bm2</task-id>\n<status>completed</status>\n<summary>Background command \"Final wait\" completed (exit code 0)</summary>\n</task-notification>",
          },
          timestamp: "2026-08-18T12:07:38.161Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const gen = tailer.streamSession(main, ac.signal);
    const seen = new Map<string, { status: string; ts: number }>();
    while (seen.size < 2) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type === "subagent_node" && message.node.status !== "running") {
        seen.set(message.node.nodeId, { status: message.node.status, ts: message.node.ts });
      }
    }
    expect(seen.get("bm1")).toEqual({ status: "error", ts: Date.parse("2026-08-18T12:07:38.161Z") });
    expect(seen.get("bm2")).toEqual({ status: "completed", ts: Date.parse("2026-08-18T12:07:38.161Z") });
    ac.abort();
  });

  test("通知が消えた背景コマンドは output 非保持の孤児判定で完了へ落とす", async () => {
    const project = makeTempDir("subagent-tailer-bg-orphan");
    const sessionId = "88888888-9999-aaaa-bbbb-cccccccccccc";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });

    const outputPath = path.join(project, "tasks", "borphan1.output");
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, "done output\n");
    writeBgSpawn(main, "toolu_bg_orphan", "borphan1", outputPath);

    const ac = new AbortController();
    const probed: string[] = [];
    const tailer = new SubagentTailer({ ...aliveSession,
      pollIntervalMs: 10,
      orphanGraceMs: 0,
      orphanProbeIntervalMs: 0,
      probeOutputOpen: (filePath) => {
        probed.push(filePath);
        return Promise.resolve(false);
      },
    });
    const gen = tailer.streamSession(main, ac.signal);

    const finished = await nextOfType(gen, "subagent_node");
    expect(finished).toMatchObject({
      node: {
        nodeId: "borphan1",
        status: "completed",
        kind: "command",
        ts: Math.floor(fs.statSync(outputPath).mtimeMs),
      },
    });
    expect(probed).toContain(outputPath);
    ac.abort();
  });

  test("output を保持するプロセスがいる背景コマンドは孤児にせず running を維持する", async () => {
    const project = makeTempDir("subagent-tailer-bg-alive");
    const sessionId = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });

    const outputPath = path.join(project, "tasks", "balive1.output");
    writeBgSpawn(main, "toolu_bg_alive", "balive1", outputPath);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession,
      pollIntervalMs: 10,
      orphanGraceMs: 0,
      orphanProbeIntervalMs: 0,
      probeOutputOpen: () => Promise.resolve(true),
    });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "balive1", status: "running", kind: "command" } });
    expect(await nextWithin(gen, 50)).toBeNull();
    ac.abort();
  });

  test("孤児判定が不能(null)なら安全側で running を維持する", async () => {
    const project = makeTempDir("subagent-tailer-bg-unknown");
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });

    const outputPath = path.join(project, "tasks", "bunknown1.output");
    writeBgSpawn(main, "toolu_bg_unknown", "bunknown1", outputPath);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession,
      pollIntervalMs: 10,
      orphanGraceMs: 0,
      orphanProbeIntervalMs: 0,
      probeOutputOpen: () => Promise.resolve(null),
    });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "bunknown1", status: "running", kind: "command" } });
    expect(await nextWithin(gen, 50)).toBeNull();
    ac.abort();
  });

  test("起動猶予中の背景コマンドは孤児プローブの対象にしない", async () => {
    const project = makeTempDir("subagent-tailer-bg-grace");
    const sessionId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });

    const outputPath = path.join(project, "tasks", "bgrace1.output");
    // 直近の起動として扱わせる（transcript ts を現在時刻にする）。
    writeBgSpawn(main, "toolu_bg_grace", "bgrace1", outputPath, new Date().toISOString());

    const ac = new AbortController();
    const probed: string[] = [];
    const tailer = new SubagentTailer({ ...aliveSession,
      pollIntervalMs: 10,
      orphanGraceMs: 60_000,
      orphanProbeIntervalMs: 0,
      probeOutputOpen: (filePath) => {
        probed.push(filePath);
        return Promise.resolve(false);
      },
    });
    const gen = tailer.streamSession(main, ac.signal);

    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "bgrace1", status: "running", kind: "command" } });
    expect(await nextWithin(gen, 50)).toBeNull();
    expect(probed).toEqual([]);
    ac.abort();
  });

  test("toolUseId なしの forked-skill 親も追跡し、その transcript 内の孫を解決する", async () => {
    const project = makeTempDir("subagent-tailer-forked-skill");
    const sessionId = "ffffffff-0000-1111-2222-333333333333";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    // /code-review 型: meta に toolUseId がなく name を持つ forked-skill 親。
    // 親を tail しないと、親 transcript 内の孫の spawn/通知が全て見えなくなる。
    fs.writeFileSync(
      main,
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>fparent</task-id>\n<status>completed</status>\n<summary>Agent \"/code-review\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-10T10:10:00.000Z",
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-fparent.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "/code-review --fix", name: "code-review", spawnDepth: 1 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-fparent.jsonl"),
      [
        JSON.stringify({
          agentId: "fparent",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_fc", name: "Agent", input: { description: "Finder" } }],
          },
          timestamp: "2026-08-10T10:01:00.000Z",
        }),
        JSON.stringify({
          agentId: "fparent",
          isSidechain: true,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_fc", content: "Async agent launched successfully. agentId: fchild …" }],
          },
          timestamp: "2026-08-10T10:01:01.000Z",
        }),
        // 孫の通知は親 transcript に届いている（正常系）。
        JSON.stringify({
          agentId: "fparent",
          isSidechain: true,
          message: {
            role: "user",
            content: "<task-notification>\n<task-id>fchild</task-id>\n<status>completed</status>\n<summary>Agent \"Finder\" finished</summary>\n</task-notification>",
          },
          timestamp: "2026-08-10T10:08:00.000Z",
        }),
        JSON.stringify({
          agentId: "fparent",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "親の最終レポート" }] },
          timestamp: "2026-08-10T10:09:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-fchild.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Finder", toolUseId: "toolu_fc", spawnDepth: 2 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-fchild.jsonl"),
      [
        JSON.stringify({
          agentId: "fchild",
          isSidechain: true,
          message: { role: "user", content: "start" },
          timestamp: "2026-08-10T10:01:02.000Z",
        }),
        JSON.stringify({
          agentId: "fchild",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "孫の最終レポート" }] },
          timestamp: "2026-08-10T10:07:00.000Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const seen = new Map<string, { status: string; parent: string | null; toolUseId: string }>();
    while (!seen.has("fparent") || !seen.has("fchild")
      || seen.get("fparent")?.status !== "completed" || seen.get("fchild")?.status !== "completed") {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type !== "subagent_node") continue;
      seen.set(message.node.nodeId, {
        status: message.node.status,
        parent: message.node.parentNodeId ?? null,
        toolUseId: message.node.toolUseId,
      });
    }
    // 親: main の通知で完了。ワイヤ互換のため toolUseId は空文字。
    expect(seen.get("fparent")).toMatchObject({ status: "completed", parent: "root", toolUseId: "" });
    // 孫: 親 transcript 内の通知で完了し、親子関係も解決される。
    expect(seen.get("fchild")).toMatchObject({ status: "completed", parent: "fparent", toolUseId: "toolu_fc" });
    ac.abort();
  });

  test("親が先に終端した孫の背景エージェントは通知なしでも孤児判定で完了へ落とす", async () => {
    const project = makeTempDir("subagent-tailer-agent-orphan");
    const sessionId = "cccccccc-dddd-eeee-ffff-000000000000";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    // main → 親(bg) → 孫(bg)。孫の通知は親 transcript に投函されるが、
    // 親が孫より先に終端したため永遠に届かない。
    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_op", name: "Agent", input: { description: "Parent" } }],
          },
          timestamp: "2026-08-10T07:00:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_op", content: "Async agent launched successfully. agentId: oparent …" }],
          },
          timestamp: "2026-08-10T07:00:01.000Z",
        }),
        // 親自身の完了通知は main に届いている。
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "<task-notification>\n<task-id>oparent</task-id>\n<status>completed</status>\n<summary>Agent \"Parent\" finished</summary>\n</task-notification>",
          },
          timestamp: "2026-08-10T07:10:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-oparent.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "Parent", toolUseId: "toolu_op", spawnDepth: 1 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-oparent.jsonl"),
      [
        JSON.stringify({
          agentId: "oparent",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_oc", name: "Agent", input: { description: "Grandchild" } }],
          },
          timestamp: "2026-08-10T07:01:00.000Z",
        }),
        JSON.stringify({
          agentId: "oparent",
          isSidechain: true,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_oc", content: "Async agent launched successfully. agentId: ochild …" }],
          },
          timestamp: "2026-08-10T07:01:01.000Z",
        }),
        JSON.stringify({
          agentId: "oparent",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "親の最終レポート" }] },
          timestamp: "2026-08-10T07:09:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-ochild.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Grandchild", toolUseId: "toolu_oc", spawnDepth: 2 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-ochild.jsonl"),
      [
        JSON.stringify({
          agentId: "ochild",
          isSidechain: true,
          message: { role: "user", content: "start" },
          timestamp: "2026-08-10T07:01:02.000Z",
        }),
        JSON.stringify({
          agentId: "ochild",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "孫の最終レポート" }] },
          timestamp: "2026-08-10T07:12:00.000Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const gen = tailer.streamSession(main, ac.signal);

    // 孫は通知が来ないまま孤児判定で completed へ settle される（ts=自 transcript の最終行）。
    for (;;) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type !== "subagent_node" || message.node.nodeId !== "ochild") continue;
      if (message.node.status === "running") continue;
      expect(message).toMatchObject({
        node: {
          nodeId: "ochild",
          parentNodeId: "oparent",
          status: "completed",
          ts: Date.parse("2026-08-10T07:12:00.000Z"),
        },
      });
      break;
    }
    ac.abort();
  });

  test("親が終端しても running の孫が残る背景エージェントは孤児にしない", async () => {
    const project = makeTempDir("subagent-tailer-agent-orphan-hold");
    const sessionId = "dddddddd-eeee-ffff-0000-111111111111";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    // main → 親(bg, 通知済み=終端) → 子(bg, 最終レポート済みだが自分の孫がまだ running)。
    // 子は自分の孫の通知で再開されうるため settle してはいけない。
    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_hp", name: "Agent", input: { description: "Parent" } }],
          },
          timestamp: "2026-08-10T08:00:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_hp", content: "Async agent launched successfully. agentId: hparent …" }],
          },
          timestamp: "2026-08-10T08:00:01.000Z",
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "<task-notification>\n<task-id>hparent</task-id>\n<status>completed</status>\n<summary>Agent \"Parent\" finished</summary>\n</task-notification>",
          },
          timestamp: "2026-08-10T08:10:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-hparent.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "Parent", toolUseId: "toolu_hp", spawnDepth: 1 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-hparent.jsonl"),
      [
        JSON.stringify({
          agentId: "hparent",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_hc", name: "Agent", input: { description: "Child" } }],
          },
          timestamp: "2026-08-10T08:01:00.000Z",
        }),
        JSON.stringify({
          agentId: "hparent",
          isSidechain: true,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_hc", content: "Async agent launched successfully. agentId: hchild …" }],
          },
          timestamp: "2026-08-10T08:01:01.000Z",
        }),
        JSON.stringify({
          agentId: "hparent",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "親の最終レポート" }] },
          timestamp: "2026-08-10T08:09:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-hchild.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Child", toolUseId: "toolu_hc", spawnDepth: 2 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-hchild.jsonl"),
      [
        JSON.stringify({
          agentId: "hchild",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_hg", name: "Agent", input: { description: "Grandchild" } }],
          },
          timestamp: "2026-08-10T08:02:00.000Z",
        }),
        JSON.stringify({
          agentId: "hchild",
          isSidechain: true,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_hg", content: "Async agent launched successfully. agentId: hgrand …" }],
          },
          timestamp: "2026-08-10T08:02:01.000Z",
        }),
        JSON.stringify({
          agentId: "hchild",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "子の最終レポート(孫待ち)" }] },
          timestamp: "2026-08-10T08:08:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    // 孫: 起動直後のまま（最終レポートなし= running）。
    fs.writeFileSync(
      path.join(subagents, "agent-hgrand.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Grandchild", toolUseId: "toolu_hg", spawnDepth: 3 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-hgrand.jsonl"),
      JSON.stringify({
        agentId: "hgrand",
        isSidechain: true,
        message: { role: "user", content: "start" },
        timestamp: "2026-08-10T08:02:02.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const gen = tailer.streamSession(main, ac.signal);

    // 初期 emission (hparent completed / hchild running / hgrand running) を回収。
    const seen = new Map<string, string>();
    while (seen.size < 3) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type === "subagent_node") seen.set(message.node.nodeId, message.node.status);
    }
    expect(seen.get("hparent")).toBe("completed");
    expect(seen.get("hchild")).toBe("running");
    expect(seen.get("hgrand")).toBe("running");
    // hgrand が running な限り hchild は settle されない
    // （hgrand 自身も最終レポートがないため settle 対象外）。
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  test("孤児 settle 後に本物の通知が届いたらそちらの ts/status を優先する", async () => {
    const project = makeTempDir("subagent-tailer-agent-orphan-late");
    const sessionId = "eeeeeeee-ffff-0000-1111-222222222222";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });

    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_lp", name: "Agent", input: { description: "Parent" } }],
          },
          timestamp: "2026-08-10T09:00:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_lp", content: "Async agent launched successfully. agentId: lparent …" }],
          },
          timestamp: "2026-08-10T09:00:01.000Z",
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: "<task-notification>\n<task-id>lparent</task-id>\n<status>completed</status>\n<summary>Agent \"Parent\" finished</summary>\n</task-notification>",
          },
          timestamp: "2026-08-10T09:10:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-lparent.meta.json"),
      JSON.stringify({ agentType: "general-purpose", description: "Parent", toolUseId: "toolu_lp", spawnDepth: 1 }),
    );
    const parentJsonl = path.join(subagents, "agent-lparent.jsonl");
    fs.writeFileSync(
      parentJsonl,
      [
        JSON.stringify({
          agentId: "lparent",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_lc", name: "Agent", input: { description: "Grandchild" } }],
          },
          timestamp: "2026-08-10T09:01:00.000Z",
        }),
        JSON.stringify({
          agentId: "lparent",
          isSidechain: true,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_lc", content: "Async agent launched successfully. agentId: lchild …" }],
          },
          timestamp: "2026-08-10T09:01:01.000Z",
        }),
        JSON.stringify({
          agentId: "lparent",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "親の最終レポート" }] },
          timestamp: "2026-08-10T09:09:00.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-lchild.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Grandchild", toolUseId: "toolu_lc", spawnDepth: 2 }),
    );
    fs.writeFileSync(
      path.join(subagents, "agent-lchild.jsonl"),
      [
        JSON.stringify({
          agentId: "lchild",
          isSidechain: true,
          message: { role: "user", content: "start" },
          timestamp: "2026-08-10T09:01:02.000Z",
        }),
        JSON.stringify({
          agentId: "lchild",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "孫の最終レポート" }] },
          timestamp: "2026-08-10T09:12:00.000Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const gen = tailer.streamSession(main, ac.signal);

    for (;;) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type !== "subagent_node" || message.node.nodeId !== "lchild") continue;
      if (message.node.status === "completed") break;
    }

    // 親が resume され、遅配の本物の通知が親 transcript に投函された。
    fs.appendFileSync(
      parentJsonl,
      JSON.stringify({
        agentId: "lparent",
        isSidechain: true,
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>lchild</task-id>\n<status>completed</status>\n<summary>Agent \"Grandchild\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-10T09:20:00.000Z",
      }) + "\n",
    );

    // 通知の追記で親自身は resume 扱い(running)の emission が先に流れるため、
    // lchild の更新だけを待つ。
    for (;;) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type !== "subagent_node" || message.node.nodeId !== "lchild") continue;
      expect(message).toMatchObject({
        node: {
          nodeId: "lchild",
          status: "completed",
          ts: Date.parse("2026-08-10T09:20:00.000Z"),
        },
      });
      break;
    }
    ac.abort();
  });

  test("TaskStop で停止されたバックグラウンドコマンドは通知なしでも完了へ落とす", async () => {
    const project = makeTempDir("subagent-tailer-bg-stop");
    const sessionId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    const main = path.join(project, `${sessionId}.jsonl`);
    fs.mkdirSync(path.join(project, sessionId, "subagents"), { recursive: true });

    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{
              type: "tool_use",
              id: "toolu_bg_stop",
              name: "Bash",
              input: { command: "sleep 9999", run_in_background: true, description: "復帰待ちループ" },
            }],
          },
          timestamp: "2026-07-29T01:00:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_bg_stop",
              content: "Command running in background with ID: bstop1. Output is being written to: /tmp/bstop1.output.",
            }],
          },
          timestamp: "2026-07-29T01:00:01.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_taskstop",
              content: "{\"message\":\"Successfully stopped task: bstop1 (sleep 9999)\",\"task_id\":\"bstop1\"}",
            }],
          },
          timestamp: "2026-07-29T01:05:00.000Z",
        }),
      ].join("\n") + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    const finished = await nextOfType(gen, "subagent_node");
    expect(finished).toMatchObject({
      node: {
        nodeId: "bstop1",
        status: "completed",
        kind: "command",
        ts: Date.parse("2026-07-29T01:05:00.000Z"),
      },
    });
    ac.abort();
  });
});

// エージェント孤児判定（通知が配達されえない背景エージェントの settle）の網羅テスト。
describe("SubagentTailer agent orphan", () => {
  interface AgentFixture {
    id: string;
    meta: Record<string, unknown>;
    lines: Record<string, unknown>[];
  }

  /** main + サブエージェント群のフィクスチャを書き出し、main の path を返す。 */
  function writeSession(
    name: string,
    sessionId: string,
    mainLines: Record<string, unknown>[],
    agents: AgentFixture[],
  ): string {
    const project = makeTempDir(name);
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    fs.writeFileSync(main, mainLines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    for (const agent of agents) {
      fs.writeFileSync(path.join(subagents, `agent-${agent.id}.meta.json`), JSON.stringify(agent.meta));
      fs.writeFileSync(
        path.join(subagents, `agent-${agent.id}.jsonl`),
        agent.lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
      );
    }
    return main;
  }

  const spawnLine = (toolUseId: string, description: string, ts: string): Record<string, unknown> => ({
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: toolUseId, name: "Agent", input: { description } }],
    },
    timestamp: ts,
  });
  const ackLine = (toolUseId: string, agentId: string, ts: string): Record<string, unknown> => ({
    message: {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: toolUseId,
        content: `Async agent launched successfully. agentId: ${agentId} …`,
      }],
    },
    timestamp: ts,
  });
  // 最終レポート行（新しい CLI の形: 最終 text 行に stop_reason end_turn が付く）。
  const finalLine = (agentId: string, text: string, ts: string): Record<string, unknown> => ({
    agentId,
    isSidechain: true,
    message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
    timestamp: ts,
  });
  // stop_reason null の text 行（古い CLI の最終レポート / 新しい CLI の message 途中 text）。
  const tentativeTextLine = (agentId: string, text: string, ts: string): Record<string, unknown> => ({
    agentId,
    isSidechain: true,
    message: { role: "assistant", content: [{ type: "text", text }], stop_reason: null },
    timestamp: ts,
  });
  const rootIdleLine = (ts: string): Record<string, unknown> => ({
    message: { role: "assistant", content: [{ type: "text", text: "背景で待つ" }] },
    timestamp: ts,
  });

  /** 各ノードの最新 status が期待に一致するまで emission を回収する。 */
  async function collectUntil(
    gen: AsyncGenerator<ControlMessage, void, void>,
    expected: Record<string, string>,
  ): Promise<void> {
    const seen = new Map<string, string>();
    while (Object.keys(expected).some((id) => seen.get(id) !== expected[id])) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type === "subagent_node") seen.set(message.node.nodeId, message.node.status);
    }
  }

  test("root 起動の深さ1背景エージェントも、rootがターン中でなければ孤児 settle する", async () => {
    const main = writeSession("agent-orphan-root", "00000000-0000-0000-0000-000000000001", [
      spawnLine("toolu_r1", "BG worker", "2026-08-10T11:00:00.000Z"),
      ackLine("toolu_r1", "rworker", "2026-08-10T11:00:01.000Z"),
      rootIdleLine("2026-08-10T11:00:02.000Z"),
    ], [{
      id: "rworker",
      meta: { agentType: "Explore", description: "BG worker", toolUseId: "toolu_r1", spawnDepth: 1 },
      lines: [finalLine("rworker", "最終レポート", "2026-08-10T11:05:00.000Z")],
    }]);

    const ac = new AbortController();
    // セッション死亡確定 + 猶予は transcript 時刻起点: 過去データなら grace>0 でも即 settle できる。
    const tailer = new SubagentTailer({
      probeSessionAlive: () => Promise.resolve(false),
      pollIntervalMs: 10,
      agentOrphanGraceMs: 60_000,
    });
    const gen = tailer.streamSession(main, ac.signal);
    await collectUntil(gen, { rworker: "completed" });
    ac.abort();
  });

  test("セッション生存中は root 起動の背景エージェントを settle しない(SendMessage 待機の保護)", async () => {
    const main = writeSession("agent-orphan-root-busy", "00000000-0000-0000-0000-000000000002", [
      spawnLine("toolu_r2", "BG worker", "2026-08-10T11:00:00.000Z"),
      ackLine("toolu_r2", "rbusy", "2026-08-10T11:00:01.000Z"),
      rootIdleLine("2026-08-10T11:00:02.000Z"),
    ], [{
      id: "rbusy",
      meta: { agentType: "Explore", description: "BG worker", toolUseId: "toolu_r2", spawnDepth: 1 },
      // 中間レポートを出して追送を待っている「生きた」エージェントと区別できない形。
      lines: [finalLine("rbusy", "中間レポート", "2026-08-10T11:05:00.000Z")],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const gen = tailer.streamSession(main, ac.signal);
    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "rbusy", status: "running" } });
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  test("生存不明(プローブ null)でも root 起動は settle しない", async () => {
    const main = writeSession("agent-orphan-root-unknown", "00000000-0000-0000-0000-000000000007", [
      spawnLine("toolu_r3", "BG worker", "2026-08-10T11:00:00.000Z"),
      ackLine("toolu_r3", "runknown", "2026-08-10T11:00:01.000Z"),
    ], [{
      id: "runknown",
      meta: { agentType: "Explore", description: "BG worker", toolUseId: "toolu_r3", spawnDepth: 1 },
      lines: [finalLine("runknown", "最終レポート", "2026-08-10T11:05:00.000Z")],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({
      probeSessionAlive: () => Promise.resolve(null),
      pollIntervalMs: 10,
      agentOrphanGraceMs: 0,
    });
    const gen = tailer.streamSession(main, ac.signal);
    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "runknown", status: "running" } });
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  test("死亡セッションでは通知が全滅した forked-skill 親子も一括で settle する", async () => {
    // main → forked 親(toolUseIdなし) → 子(bg)。通知はどこにも届いていない。
    const main = writeSession("agent-orphan-forked-chain", "00000000-0000-0000-0000-000000000003", [
      rootIdleLine("2026-08-10T12:00:00.000Z"),
    ], [
      {
        id: "fkparent",
        meta: { agentType: "general-purpose", description: "/code-review --fix", name: "code-review", spawnDepth: 1 },
        lines: [
          spawnLine("toolu_fk1", "Finder", "2026-08-10T12:01:00.000Z"),
          ackLine("toolu_fk1", "fkchild", "2026-08-10T12:01:01.000Z"),
          finalLine("fkparent", "親の最終レポート", "2026-08-10T12:09:00.000Z"),
        ],
      },
      {
        id: "fkchild",
        meta: { agentType: "Explore", description: "Finder", toolUseId: "toolu_fk1", parentAgentId: "fkparent", spawnDepth: 2 },
        lines: [finalLine("fkchild", "子の最終レポート", "2026-08-10T12:07:00.000Z")],
      },
    ]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({
      probeSessionAlive: () => Promise.resolve(false),
      pollIntervalMs: 10,
      agentOrphanGraceMs: 0,
    });
    const gen = tailer.streamSession(main, ac.signal);
    await collectUntil(gen, { fkparent: "completed", fkchild: "completed" });
    ac.abort();
  });

  test("meta の stoppedByUser を後追いで検知して完了へ落とす", async () => {
    const main = writeSession("agent-orphan-stopped", "00000000-0000-0000-0000-000000000004", [
      spawnLine("toolu_st", "Stopped worker", "2026-08-10T13:00:00.000Z"),
      ackLine("toolu_st", "stworker", "2026-08-10T13:00:01.000Z"),
    ], [{
      id: "stworker",
      meta: { agentType: "Explore", description: "Stopped worker", toolUseId: "toolu_st", spawnDepth: 1 },
      // 停止されたエージェント: 最後の行は tool_use のまま(最終レポートなし)。
      lines: [{
        agentId: "stworker",
        isSidechain: true,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "sleep 999" } }],
        },
        timestamp: "2026-08-10T13:01:00.000Z",
      }],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "stworker", status: "running" } });

    // TaskStop 相当: ハーネスが meta に stoppedByUser を刻む(mtime 変化で再読込される)。
    await sleep(15);
    const metaPath = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-stworker.meta.json");
    fs.writeFileSync(metaPath, JSON.stringify({
      agentType: "Explore",
      description: "Stopped worker",
      toolUseId: "toolu_st",
      spawnDepth: 1,
      stoppedByUser: true,
    }));
    await collectUntil(gen, { stworker: "completed" });
    ac.abort();
  });

  test("死亡セッションでも静止時間が猶予未満のノードは settle しない", async () => {
    const now = new Date().toISOString();
    const main = writeSession("agent-orphan-grace", "00000000-0000-0000-0000-000000000005", [
      spawnLine("toolu_gr", "Fresh worker", now),
      ackLine("toolu_gr", "grworker", now),
    ], [{
      id: "grworker",
      meta: { agentType: "Explore", description: "Fresh worker", toolUseId: "toolu_gr", spawnDepth: 1 },
      lines: [finalLine("grworker", "たった今の最終レポート", now)],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({
      probeSessionAlive: () => Promise.resolve(false),
      pollIntervalMs: 10,
      agentOrphanGraceMs: 60_000,
    });
    const gen = tailer.streamSession(main, ac.signal);
    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "grworker", status: "running" } });
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  test("settle 後に user 行(再開注入)が届いたら running へ戻り、以後は候補にしない", async () => {
    // 生存セッションの終端アンカー経由: 親は通知で終端済み → 孫が孤児 settle される。
    const main = writeSession("agent-orphan-rollback", "00000000-0000-0000-0000-000000000006", [
      spawnLine("toolu_rbp", "Rollback parent", "2026-08-10T14:00:00.000Z"),
      ackLine("toolu_rbp", "rbparent", "2026-08-10T14:00:01.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>rbparent</task-id>\n<status>completed</status>\n<summary>Agent \"Rollback parent\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-10T14:06:00.000Z",
      },
    ], [
      {
        id: "rbparent",
        meta: { agentType: "general-purpose", description: "Rollback parent", toolUseId: "toolu_rbp", spawnDepth: 1 },
        lines: [
          spawnLine("toolu_rb", "Rollback worker", "2026-08-10T14:01:00.000Z"),
          ackLine("toolu_rb", "rbworker", "2026-08-10T14:01:01.000Z"),
          finalLine("rbparent", "親の最終レポート", "2026-08-10T14:05:30.000Z"),
        ],
      },
      {
        id: "rbworker",
        meta: { agentType: "Explore", description: "Rollback worker", toolUseId: "toolu_rb", parentAgentId: "rbparent", spawnDepth: 2 },
        lines: [finalLine("rbworker", "最終レポート", "2026-08-10T14:05:00.000Z")],
      },
    ]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const gen = tailer.streamSession(main, ac.signal);
    await collectUntil(gen, { rbworker: "completed" });

    // SendMessage 相当の user 行が subagent transcript に追記された。
    const childJsonl = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-rbworker.jsonl");
    fs.appendFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "rbworker",
        isSidechain: true,
        message: { role: "user", content: "follow-up" },
        timestamp: "2026-08-10T14:10:00.000Z",
      }) + "\n",
    );
    await collectUntil(gen, { rbworker: "running" });
    // 最後の行が user 行(長考中)の間は、猶予0でも再 settle しない。
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  /**
   * generator を単一の消費ループで回収する記録器。nextWithin のように途中で next() を
   * 取りこぼさない（タイムアウトした next() は pending のまま次の emission を飲む）。
   */
  function recordNodes(gen: AsyncGenerator<ControlMessage, void, void>): {
    latest: Map<string, SubagentNode>;
    finished: Promise<void>;
    until: (pred: (latest: Map<string, SubagentNode>) => boolean, timeoutMs?: number) => Promise<void>;
  } {
    const latest = new Map<string, SubagentNode>();
    let notify: (() => void) | null = null;
    const finished = (async () => {
      for await (const message of gen) {
        if (message.type !== "subagent_node") continue;
        latest.set(message.node.nodeId, message.node);
        notify?.();
      }
    })();
    return {
      latest,
      finished,
      async until(pred, timeoutMs = 5_000) {
        const deadline = Date.now() + timeoutMs;
        while (!pred(latest)) {
          if (Date.now() > deadline) {
            throw new Error(`条件未達のままタイムアウト: ${JSON.stringify([...latest.values()])}`);
          }
          await new Promise<void>((resolve) => {
            notify = resolve;
            setTimeout(resolve, 50);
          });
          notify = null;
        }
      },
    };
  }
  const statusOf = (latest: Map<string, SubagentNode>, id: string): string | undefined => latest.get(id)?.status;

  // 実測(2026-08-18 amidalite セッション): root 起動の checker が 12:07:38 に最終レポートで停止 →
  // 12:07:40 に完了通知が main へ届く → 停止境界で自分の背景コマンド通知([SYSTEM NOTIFICATION])を
  // 受けて続行し 12:10:34 に 2 度目の最終レポートで停止。2 度目の停止には通知が来ず、
  // resumedAfter=running のまま 20 時間「実行中」残留した。
  test("通知後に背景タスク通知の注入で続行し再通知が来ない root 起動エージェントは、最終レポート+静止で completed へ落ちる", async () => {
    const main = writeSession("agent-notified-continuation", "00000000-0000-0000-0000-000000000008", [
      spawnLine("toolu_nc", "QA checker", "2026-08-18T11:38:10.000Z"),
      ackLine("toolu_nc", "ncagent", "2026-08-18T11:38:11.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>ncagent</task-id>\n<status>completed</status>\n<summary>Agent \"QA checker\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:07:40.091Z",
      },
      rootIdleLine("2026-08-18T12:12:26.000Z"),
    ], [{
      id: "ncagent",
      meta: { agentType: "loop-engineering:checker", description: "QA checker", toolUseId: "toolu_nc", spawnDepth: 1 },
      lines: [
        finalLine("ncagent", "1 度目の最終レポート", "2026-08-18T12:07:38.091Z"),
        {
          agentId: "ncagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "task-notification" },
          message: {
            role: "user",
            content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>bztxkzo4g</task-id>\n<status>failed</status>\n<summary>Background command \"Wait then recheck UI agent\" failed with exit code 1</summary>\n</task-notification>",
          },
          timestamp: "2026-08-18T12:07:38.161Z",
        },
        finalLine("ncagent", "2 度目の最終レポート", "2026-08-18T12:10:34.579Z"),
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    // 通知より新しい自 transcript 行がある(resumedAfter)が、最終レポート+静止なので settle する。
    await rec.until((l) => statusOf(l, "ncagent") === "completed");
    expect(rec.latest.get("ncagent")?.ts).toBe(Date.parse("2026-08-18T12:10:34.579Z"));
    await sleep(150);
    expect(statusOf(rec.latest, "ncagent")).toBe("completed");

    // coordinator 再開(SendMessage)で running へ戻り、再通知が届けばその ts で完了する。
    const childJsonl = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-ncagent.jsonl");
    fs.appendFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "ncagent",
        isSidechain: true,
        isMeta: true,
        origin: { kind: "coordinator" },
        message: { role: "user", content: "The coordinator sent a message while you were working: 再検証して" },
        timestamp: "2026-08-18T12:20:00.000Z",
      }) + "\n",
    );
    await rec.until((l) => statusOf(l, "ncagent") === "running");
    fs.appendFileSync(
      childJsonl,
      JSON.stringify(finalLine("ncagent", "再検証レポート", "2026-08-18T12:25:00.000Z")) + "\n",
    );
    fs.appendFileSync(
      main,
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>ncagent</task-id>\n<status>completed</status>\n<summary>Agent \"QA checker\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:25:02.000Z",
      }) + "\n",
    );
    // settle(12:25:00) が先行しても本物の通知(12:25:02)が最終的に勝つ。
    await rec.until((l) => l.get("ncagent")?.ts === Date.parse("2026-08-18T12:25:02.000Z"));
    await sleep(150);
    expect(rec.latest.get("ncagent")).toMatchObject({ status: "completed", ts: Date.parse("2026-08-18T12:25:02.000Z") });
    ac.abort();
    await rec.finished;
  });

  test("通知済み継続でも生成途中の thinking 行が最後なら settle せず、text 行が届いてから落ちる", async () => {
    const thinkingLine = (agentId: string, ts: string): Record<string, unknown> => ({
      agentId,
      isSidechain: true,
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "", signature: "x" }],
        stop_reason: null,
      },
      timestamp: ts,
    });
    const main = writeSession("agent-notified-continuation-thinking", "00000000-0000-0000-0000-000000000012", [
      spawnLine("toolu_nt", "QA checker", "2026-08-18T11:38:10.000Z"),
      ackLine("toolu_nt", "ntagent", "2026-08-18T11:38:11.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>ntagent</task-id>\n<status>completed</status>\n<summary>Agent \"QA checker\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:07:40.091Z",
      },
    ], [{
      id: "ntagent",
      meta: { agentType: "loop-engineering:checker", description: "QA checker", toolUseId: "toolu_nt", spawnDepth: 1 },
      lines: [
        finalLine("ntagent", "1 度目の最終レポート", "2026-08-18T12:07:38.091Z"),
        {
          agentId: "ntagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "task-notification" },
          message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>bq</task-id>\n<status>failed</status>\n</task-notification>" },
          timestamp: "2026-08-18T12:07:38.161Z",
        },
        // 実データ: thinking ブロックの行が先に書かれ(stop_reason null)、長い text が 2 分後に書かれる。
        thinkingLine("ntagent", "2026-08-18T12:08:40.658Z"),
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "ntagent") === "running");
    await sleep(200);
    expect(statusOf(rec.latest, "ntagent")).toBe("running");

    const childJsonl = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-ntagent.jsonl");
    fs.appendFileSync(
      childJsonl,
      JSON.stringify(finalLine("ntagent", "2 度目の最終レポート", "2026-08-18T12:10:34.579Z")) + "\n",
    );
    await rec.until((l) => statusOf(l, "ntagent") === "completed");
    expect(rec.latest.get("ntagent")?.ts).toBe(Date.parse("2026-08-18T12:10:34.579Z"));
    ac.abort();
    await rec.finished;
  });

  test("通知済み継続の settle にも静止猶予が効く(最終行が新しいうちは running)", async () => {
    const recentIso = new Date(Date.now() - 10_000).toISOString();
    const main = writeSession("agent-notified-continuation-grace", "00000000-0000-0000-0000-000000000013", [
      spawnLine("toolu_ng", "QA checker", "2026-08-18T11:38:10.000Z"),
      ackLine("toolu_ng", "ngagent", "2026-08-18T11:38:11.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>ngagent</task-id>\n<status>completed</status>\n<summary>Agent \"QA checker\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:07:40.091Z",
      },
    ], [{
      id: "ngagent",
      meta: { agentType: "loop-engineering:checker", description: "QA checker", toolUseId: "toolu_ng", spawnDepth: 1 },
      lines: [
        finalLine("ngagent", "1 度目の最終レポート", "2026-08-18T12:07:38.091Z"),
        {
          agentId: "ngagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "task-notification" },
          message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>bg</task-id>\n<status>completed</status>\n</task-notification>" },
          timestamp: "2026-08-18T12:07:38.161Z",
        },
        finalLine("ngagent", "2 度目の最終レポート(10 秒前)", recentIso),
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 60_000 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "ngagent") === "running");
    await sleep(300);
    expect(statusOf(rec.latest, "ngagent")).toBe("running");
    ac.abort();
    await rec.finished;
  });

  // 実データ(8a0b487e/a4a59c6445e9c4feb): text 行(stop_reason null)の 134.8 秒後に 26.7KB の Write
  // tool_use が書かれた。text 行は message 途中でもあり得るため、stop_reason 無しの暫定形は
  // tentativeFinalGraceMs(既定 600s)まで settle しない。
  test("stop_reason null の text 行(暫定形)は長い猶予まで settle せず、後続 tool_use → end_turn 最終行で落ちる", async () => {
    const nowMs = Date.now();
    const iso = (deltaMs: number): string => new Date(nowMs - deltaMs).toISOString();
    const main = writeSession("agent-tentative-final", "00000000-0000-0000-0000-000000000014", [
      spawnLine("toolu_tf", "Writer", "2026-08-18T11:38:10.000Z"),
      ackLine("toolu_tf", "tfagent", "2026-08-18T11:38:11.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>tfagent</task-id>\n<status>completed</status>\n<summary>Agent \"Writer\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:07:40.091Z",
      },
    ], [{
      id: "tfagent",
      meta: { agentType: "general-purpose", description: "Writer", toolUseId: "toolu_tf", spawnDepth: 1 },
      lines: [
        finalLine("tfagent", "1 度目の最終レポート", "2026-08-18T12:07:38.091Z"),
        {
          agentId: "tfagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "coordinator" },
          message: { role: "user", content: "The coordinator sent a message while you were working: 大きなファイルを書いて" },
          timestamp: "2026-08-18T12:20:00.000Z",
        },
        // 200 秒前: message 途中の text 行（この後 26KB の Write tool_use を生成中）。
        tentativeTextLine("tfagent", "ファイルを書きます", iso(200_000)),
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({
      ...aliveSession,
      pollIntervalMs: 10,
      agentOrphanGraceMs: 0,
      tentativeFinalGraceMs: 600_000,
    });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "tfagent") === "running");
    await sleep(250);
    // 通知済み継続 + 最終レポート形 + 猶予 0 でも、暫定形なので settle しない。
    expect(statusOf(rec.latest, "tfagent")).toBe("running");

    const childJsonl = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-tfagent.jsonl");
    fs.appendFileSync(
      childJsonl,
      JSON.stringify({
        agentId: "tfagent",
        isSidechain: true,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_big_write", name: "Write", input: { file_path: "/tmp/x", content: "x" } }],
          stop_reason: "tool_use",
        },
        timestamp: iso(60_000),
      }) + "\n",
    );
    await sleep(150);
    expect(statusOf(rec.latest, "tfagent")).toBe("running");

    fs.appendFileSync(childJsonl, JSON.stringify(finalLine("tfagent", "書きました", iso(1_000))) + "\n");
    await rec.until((l) => statusOf(l, "tfagent") === "completed");
    ac.abort();
    await rec.finished;
  });

  // 最終レポート行の 10〜30% は版を問わず stop_reason null のまま書かれる（2.1.234 でも）。
  test("暫定形(stop_reason null)でも tentativeFinalGraceMs を超えて静止すれば settle する(null のまま書かれた最終レポート)", async () => {
    const main = writeSession("agent-tentative-final-old", "00000000-0000-0000-0000-000000000015", [
      spawnLine("toolu_to", "Old CLI agent", "2026-08-03T11:20:00.000Z"),
      ackLine("toolu_to", "toagent", "2026-08-03T11:20:01.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>toagent</task-id>\n<status>completed</status>\n<summary>Agent \"Old CLI agent\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-03T11:23:00.000Z",
      },
    ], [{
      id: "toagent",
      meta: { agentType: "general-purpose", description: "Old CLI agent", toolUseId: "toolu_to", spawnDepth: 1 },
      lines: [
        tentativeTextLine("toagent", "1 度目", "2026-08-03T11:22:58.000Z"),
        {
          agentId: "toagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "task-notification" },
          message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>bo</task-id>\n<status>completed</status>\n</task-notification>" },
          timestamp: "2026-08-03T11:22:58.100Z",
        },
        // 実データ(797144fd/a6946c1bbe79e5a08, 2.1.220): 最終レポートが stop_reason null のまま。
        tentativeTextLine("toagent", "BUILD SUCCEEDED、インストールも成功しました。", "2026-08-03T11:24:08.458Z"),
      ],
    }]);

    const ac = new AbortController();
    // 過去日時のフィクスチャなので 600s の暫定猶予は既に超えている（確定形の猶予 0 とは別経路）。
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0, tentativeFinalGraceMs: 600_000 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "toagent") === "completed");
    expect(rec.latest.get("toagent")?.ts).toBe(Date.parse("2026-08-03T11:24:08.458Z"));
    ac.abort();
    await rec.finished;
  });

  // 実データ: text のみ行で stop_reason "tool_use" は 3,693 行、99.9% が同一 message の tool_use 行に
  // 続かれ、最終行になった例は 0（main transcript の writer はこの形で message 途中行を書く）。
  test("stop_reason \"tool_use\" の text 行は続きが確定しているので最終レポート扱いにしない", async () => {
    const main = writeSession("agent-tool-use-stop-reason", "00000000-0000-0000-0000-000000000019", [
      spawnLine("toolu_tu", "Writer", "2026-08-18T11:38:10.000Z"),
      ackLine("toolu_tu", "tuagent", "2026-08-18T11:38:11.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>tuagent</task-id>\n<status>completed</status>\n<summary>Agent \"Writer\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:07:40.091Z",
      },
    ], [{
      id: "tuagent",
      meta: { agentType: "general-purpose", description: "Writer", toolUseId: "toolu_tu", spawnDepth: 1 },
      lines: [
        finalLine("tuagent", "1 度目の最終レポート", "2026-08-18T12:07:38.091Z"),
        {
          agentId: "tuagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "coordinator" },
          message: { role: "user", content: "The coordinator sent a message while you were working: 続けて" },
          timestamp: "2026-08-18T12:20:00.000Z",
        },
        {
          agentId: "tuagent",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "大きなファイルを書きます" }], stop_reason: "tool_use" },
          timestamp: "2026-08-18T12:21:00.000Z",
        },
      ],
    }]);

    const ac = new AbortController();
    // 両猶予 0 でも「続きあり」の text 行は候補にならない。
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0, tentativeFinalGraceMs: 0 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "tuagent") === "running");
    await sleep(250);
    expect(statusOf(rec.latest, "tuagent")).toBe("running");

    const childJsonl = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-tuagent.jsonl");
    fs.appendFileSync(childJsonl, JSON.stringify(finalLine("tuagent", "書きました", "2026-08-18T12:24:00.000Z")) + "\n");
    await rec.until((l) => statusOf(l, "tuagent") === "completed");
    expect(rec.latest.get("tuagent")?.ts).toBe(Date.parse("2026-08-18T12:24:00.000Z"));
    ac.abort();
    await rec.finished;
  });

  test("<status> を持たない task-notification ブロック(Monitor 進捗/対話待ちヒント)は完了信号にしない", async () => {
    const outputPath = path.join(makeTempDir("status-less-out"), "bolijxtt4.output");
    const main = writeSession("agent-status-less-notification", "00000000-0000-0000-0000-000000000016", [
      {
        message: {
          role: "assistant",
          content: [{
            type: "tool_use",
            id: "toolu_login",
            name: "Bash",
            input: { command: "npm login", run_in_background: true, description: "Start npm web login with pty" },
          }],
        },
        timestamp: "2026-08-07T14:10:00.000Z",
      },
      {
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "toolu_login",
            content: `Command running in background with ID: bolijxtt4. Output is being written to: ${outputPath}. You will be notified when it completes.`,
          }],
        },
        timestamp: "2026-08-07T14:10:00.500Z",
      },
      // 実データの形: status 無し・summary のみ（対話入力待ちのヒント）。
      {
        type: "queue-operation",
        operation: "enqueue",
        content: `<task-notification>\n<task-id>bolijxtt4</task-id>\n<tool-use-id>toolu_login</tool-use-id>\n<output-file>${outputPath}</output-file>\n<summary>Background command "Start npm web login with pty" appears to be waiting for interactive input</summary>\n</task-notification>`,
        timestamp: "2026-08-07T14:12:45.803Z",
      },
      // Monitor 進捗イベント（別 task-id、status 無し・event あり）。
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>bu2j6vhru</task-id>\n<summary>Monitor event: \"progress\"</summary>\n<event>line 1</event>\n</task-notification>",
        },
        timestamp: "2026-08-07T14:13:00.000Z",
      },
    ], []);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, probeOutputOpen: () => Promise.resolve(true) });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "bolijxtt4") === "running");
    await sleep(200);
    expect(statusOf(rec.latest, "bolijxtt4")).toBe("running");

    fs.appendFileSync(
      main,
      JSON.stringify({
        type: "queue-operation",
        operation: "enqueue",
        content: "<task-notification>\n<task-id>bolijxtt4</task-id>\n<status>completed</status>\n<summary>Background command \"Start npm web login with pty\" completed (exit code 0)</summary>\n</task-notification>",
        timestamp: "2026-08-07T14:16:55.927Z",
      }) + "\n",
    );
    await rec.until((l) => statusOf(l, "bolijxtt4") === "completed");
    expect(rec.latest.get("bolijxtt4")?.ts).toBe(Date.parse("2026-08-07T14:16:55.927Z"));
    ac.abort();
    await rec.finished;
  });

  test("queue-operation の remove は通知として読まない(遅い remove が SendMessage 再開を隠さない)", async () => {
    const main = writeSession("agent-remove-ignored", "00000000-0000-0000-0000-000000000017", [
      spawnLine("toolu_rm", "Reviewer", "2026-08-10T14:00:00.000Z"),
      ackLine("toolu_rm", "rmagent", "2026-08-10T14:00:01.000Z"),
      {
        type: "queue-operation",
        operation: "enqueue",
        content: "<task-notification>\n<task-id>rmagent</task-id>\n<status>completed</status>\n<summary>Agent \"Reviewer\" finished</summary>\n</task-notification>",
        timestamp: "2026-08-10T14:30:44.872Z",
      },
      // main がターン中で配達が遅れ、remove は 3 分後。その間に SendMessage で再開している。
      {
        type: "queue-operation",
        operation: "remove",
        content: "<task-notification>\n<task-id>rmagent</task-id>\n<status>completed</status>\n<summary>Agent \"Reviewer\" finished</summary>\n</task-notification>",
        timestamp: "2026-08-10T14:34:05.660Z",
      },
    ], [{
      id: "rmagent",
      meta: { agentType: "general-purpose", description: "Reviewer", toolUseId: "toolu_rm", spawnDepth: 1 },
      lines: [
        finalLine("rmagent", "最終レポート", "2026-08-10T14:30:44.000Z"),
        {
          agentId: "rmagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "coordinator" },
          message: { role: "user", content: "The coordinator sent a message while you were working: 追加で確認して" },
          timestamp: "2026-08-10T14:32:00.000Z",
        },
        {
          agentId: "rmagent",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_rm_bash", name: "Bash", input: { command: "sleep 1" } }],
            stop_reason: "tool_use",
          },
          timestamp: "2026-08-10T14:32:05.000Z",
        },
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "rmagent") === "running");
    await sleep(200);
    expect(statusOf(rec.latest, "rmagent")).toBe("running");
    ac.abort();
    await rec.finished;
  });

  test("TaskStop の ack は killed 通知より優先する(ts の前後に依らず completed)", async () => {
    const main = writeSession("agent-stop-ack-priority", "00000000-0000-0000-0000-000000000018", [
      spawnLine("toolu_sk", "Killed agent", "2026-06-30T04:50:00.000Z"),
      ackLine("toolu_sk", "skagent", "2026-06-30T04:50:01.000Z"),
      {
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_taskstop", name: "TaskStop", input: { task_id: "skagent" } }],
        },
        timestamp: "2026-06-30T04:59:20.600Z",
      },
      // ack が killed 通知より先の ts で書かれても、ack が勝つ。
      {
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_taskstop", content: "Successfully stopped task: skagent" }],
        },
        timestamp: "2026-06-30T04:59:20.700Z",
      },
      {
        type: "queue-operation",
        operation: "enqueue",
        content: "<task-notification>\n<task-id>skagent</task-id>\n<status>killed</status>\n<summary>Agent \"Killed agent\" was stopped by Claude</summary>\n</task-notification>",
        timestamp: "2026-06-30T04:59:20.721Z",
      },
    ], [{
      id: "skagent",
      meta: { agentType: "general-purpose", description: "Killed agent", toolUseId: "toolu_sk", spawnDepth: 1 },
      lines: [
        {
          agentId: "skagent",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_sk_bash", name: "Bash", input: { command: "sleep 100" } }] },
          timestamp: "2026-06-30T04:58:00.000Z",
        },
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "skagent") === "completed");
    await sleep(150);
    expect(rec.latest.get("skagent")).toMatchObject({ status: "completed", ts: Date.parse("2026-06-30T04:59:20.700Z") });
    ac.abort();
    await rec.finished;
  });

  test("通知済み継続でも running の子(背景コマンド)が残る間は settle せず、子の終端後に落ちる", async () => {
    const outputPath = path.join(makeTempDir("agent-notified-continuation-child-out"), "bwait.output");
    const main = writeSession("agent-notified-continuation-child", "00000000-0000-0000-0000-000000000009", [
      spawnLine("toolu_ncc", "QA checker", "2026-08-18T11:38:10.000Z"),
      ackLine("toolu_ncc", "nccagent", "2026-08-18T11:38:11.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>nccagent</task-id>\n<status>completed</status>\n<summary>Agent \"QA checker\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T12:07:40.091Z",
      },
    ], [{
      id: "nccagent",
      meta: { agentType: "loop-engineering:checker", description: "QA checker", toolUseId: "toolu_ncc", spawnDepth: 1 },
      lines: [
        finalLine("nccagent", "1 度目の最終レポート", "2026-08-18T12:07:38.091Z"),
        {
          agentId: "nccagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "task-notification" },
          message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>bold1</task-id>\n<status>completed</status>\n</task-notification>" },
          timestamp: "2026-08-18T12:07:38.161Z",
        },
        {
          agentId: "nccagent",
          isSidechain: true,
          message: {
            role: "assistant",
            content: [{
              type: "tool_use",
              id: "toolu_wait",
              name: "Bash",
              input: { command: "sleep 600", run_in_background: true, description: "Wait for UI agent" },
            }],
          },
          timestamp: "2026-08-18T12:08:00.000Z",
        },
        {
          agentId: "nccagent",
          isSidechain: true,
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_wait",
              content: `Command running in background with ID: bwait. Output is being written to: ${outputPath}. You will be notified when it completes.`,
            }],
          },
          timestamp: "2026-08-18T12:08:00.500Z",
        },
        finalLine("nccagent", "子を待つ", "2026-08-18T12:08:01.000Z"),
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({
      ...aliveSession,
      pollIntervalMs: 10,
      agentOrphanGraceMs: 0,
      probeOutputOpen: () => Promise.resolve(true),
    });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "nccagent") === "running" && statusOf(l, "bwait") === "running");
    await sleep(150);
    expect(statusOf(rec.latest, "nccagent")).toBe("running");

    // 子の通知(enqueue ログ)が届けば親の通知済み継続も settle する。
    fs.appendFileSync(
      main,
      JSON.stringify({
        type: "queue-operation",
        operation: "enqueue",
        content: "<task-notification>\n<task-id>bwait</task-id>\n<status>completed</status>\n<summary>Background command \"Wait for UI agent\" completed (exit code 0)</summary>\n</task-notification>",
        timestamp: "2026-08-18T12:18:00.000Z",
      }) + "\n",
    );
    await rec.until((l) => statusOf(l, "bwait") === "completed" && statusOf(l, "nccagent") === "completed");
    expect(rec.latest.get("nccagent")?.ts).toBe(Date.parse("2026-08-18T12:08:01.000Z"));
    ac.abort();
    await rec.finished;
  });

  test("未通知の root 起動エージェントは生存セッションでは従来どおり settle しない(通知済み継続の例外は通知後のみ)", async () => {
    const main = writeSession("agent-unnotified-root", "00000000-0000-0000-0000-000000000010", [
      spawnLine("toolu_un", "BG worker", "2026-08-18T11:00:00.000Z"),
      ackLine("toolu_un", "unagent", "2026-08-18T11:00:01.000Z"),
    ], [{
      id: "unagent",
      meta: { agentType: "Explore", description: "BG worker", toolUseId: "toolu_un", spawnDepth: 1 },
      lines: [
        finalLine("unagent", "中間レポート", "2026-08-18T11:05:00.000Z"),
        {
          agentId: "unagent",
          isSidechain: true,
          isMeta: true,
          origin: { kind: "task-notification" },
          message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>bx</task-id>\n<status>completed</status>\n</task-notification>" },
          timestamp: "2026-08-18T11:05:01.000Z",
        },
        finalLine("unagent", "続きのレポート", "2026-08-18T11:06:00.000Z"),
      ],
    }]);

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const gen = tailer.streamSession(main, ac.signal);
    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "unagent", status: "running" } });
    expect(await nextWithin(gen, 100)).toBeNull();
    ac.abort();
  });

  test("孤児 settle / 死亡 sweep は API エラーで途絶えた最終行を error に分ける", async () => {
    const apiErrorLine = (agentId: string, ts: string): Record<string, unknown> => ({
      agentId,
      isSidechain: true,
      isApiErrorMessage: true,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment." }],
        stop_reason: "stop_sequence",
      },
      timestamp: ts,
    });
    const main = writeSession("agent-api-error-settle", "00000000-0000-0000-0000-000000000011", [
      spawnLine("toolu_ae", "Notified then died", "2026-08-18T16:00:00.000Z"),
      ackLine("toolu_ae", "aeagent", "2026-08-18T16:00:01.000Z"),
      {
        type: "user",
        message: {
          role: "user",
          content: "<task-notification>\n<task-id>aeagent</task-id>\n<status>completed</status>\n<summary>Agent \"Notified then died\" finished</summary>\n</task-notification>",
        },
        timestamp: "2026-08-18T16:05:00.000Z",
      },
      spawnLine("toolu_ae2", "Died unnotified", "2026-08-18T16:10:00.000Z"),
      ackLine("toolu_ae2", "aedead", "2026-08-18T16:10:01.000Z"),
    ], [
      {
        id: "aeagent",
        meta: { agentType: "Explore", description: "Notified then died", toolUseId: "toolu_ae", spawnDepth: 1 },
        lines: [
          finalLine("aeagent", "最終レポート", "2026-08-18T16:04:58.000Z"),
          {
            agentId: "aeagent",
            isSidechain: true,
            isMeta: true,
            origin: { kind: "task-notification" },
            message: { role: "user", content: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>bz</task-id>\n<status>completed</status>\n</task-notification>" },
            timestamp: "2026-08-18T16:04:58.100Z",
          },
          apiErrorLine("aeagent", "2026-08-18T16:06:00.000Z"),
        ],
      },
      {
        id: "aedead",
        meta: { agentType: "Explore", description: "Died unnotified", toolUseId: "toolu_ae2", spawnDepth: 1 },
        lines: [apiErrorLine("aedead", "2026-08-18T16:12:00.000Z")],
      },
    ]);

    // 生存セッション: 通知済み継続の API エラー終端は error で settle。未通知 root は据え置き。
    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, agentOrphanGraceMs: 0 });
    const rec = recordNodes(tailer.streamSession(main, ac.signal));
    await rec.until((l) => statusOf(l, "aeagent") === "error");
    expect(rec.latest.get("aeagent")?.ts).toBe(Date.parse("2026-08-18T16:06:00.000Z"));
    ac.abort();
    await rec.finished;

    // 死亡セッション: 未通知のまま API エラーで止まった root 起動も error で sweep。
    const ac2 = new AbortController();
    const dead = new SubagentTailer({
      probeSessionAlive: () => Promise.resolve(false),
      pollIntervalMs: 10,
      agentOrphanGraceMs: 0,
    });
    const gen2 = dead.streamSession(main, ac2.signal);
    await collectUntil(gen2, { aeagent: "error", aedead: "error" });
    ac2.abort();
  });
});

// 死亡セッション sweep の状態区別・誤判定からの回復・既定プローブの分岐。
describe("SubagentTailer session liveness", () => {
  const writeAgentSession = (
    name: string,
    sessionId: string,
    finalReport: boolean,
  ): { main: string; childJsonl: string } => {
    const project = makeTempDir(name);
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    fs.writeFileSync(
      main,
      [
        JSON.stringify({
          cwd: "/tmp/liveness-project",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "toolu_lv", name: "Agent", input: { description: "Worker" } }],
          },
          timestamp: "2026-08-10T15:00:00.000Z",
        }),
        JSON.stringify({
          message: {
            role: "user",
            content: [{
              type: "tool_result",
              tool_use_id: "toolu_lv",
              content: "Async agent launched successfully. agentId: lvworker …",
            }],
          },
          timestamp: "2026-08-10T15:00:01.000Z",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-lvworker.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Worker", toolUseId: "toolu_lv", spawnDepth: 1 }),
    );
    const childJsonl = path.join(subagents, "agent-lvworker.jsonl");
    const lastLine = finalReport
      ? {
        agentId: "lvworker",
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "最終レポート" }] },
        timestamp: "2026-08-10T15:05:00.000Z",
      }
      : {
        agentId: "lvworker",
        isSidechain: true,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_wip", name: "Bash", input: { command: "npm test" } }],
        },
        timestamp: "2026-08-10T15:05:00.000Z",
      };
    fs.writeFileSync(childJsonl, JSON.stringify(lastLine) + "\n");
    return { main, childJsonl };
  };

  test.each([false, true, null, "error"] as const)("単発取得は遅い生存・fd プローブ（%s）の最終状態を反映して終了する", async (result) => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-single-pass", "00000000-0000-0000-0000-000000000050", false);
    const original = fs.readFileSync(fixture.main, "utf8"), output = path.join(path.dirname(fixture.main), "bg.output");
    fs.writeFileSync(output, "done"); writeBgSpawn(fixture.main, "bg-tool", "bg", output);
    fs.writeFileSync(fixture.main, original + fs.readFileSync(fixture.main, "utf8"));
    const delayedResult = async (): Promise<boolean | null> => {
      await sleep(5);
      if (result === "error") throw new Error("プローブ失敗");
      return result;
    };
    const sessionProbe = vi.fn(delayedResult), outputProbe = vi.fn(delayedResult);
    const tailer = new SubagentTailer({ tailIndefinitely: false, pollIntervalMs: 10,
      orphanGraceMs: 0, agentOrphanGraceMs: 0, codexExecLinker: null,
      probeSessionAlive: sessionProbe, probeOutputOpen: outputProbe });
    const ac = new AbortController(), nodes = new Map<string, SubagentNode>();
    let finished = false;
    const task = (async () => {
      for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
        if (message.type === "subagent_node") nodes.set(message.node.nodeId, message.node);
      }
      finished = true;
    })();
    try {
      await vi.advanceTimersByTimeAsync(4);
      expect(finished).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      expect(finished).toBe(true);
      await task;
      expect(sessionProbe).toHaveBeenCalledOnce();
      expect(outputProbe).toHaveBeenCalledOnce();
      expect(nodes.get("lvworker")).toMatchObject({ status: result === false ? "error" : "running" });
      expect(nodes.get("bg")).toMatchObject({ status: result === false ? "completed" : "running" });
      if (result === false) {
        expect(nodes.get("lvworker")?.ts).toBe(Date.parse("2026-08-10T15:05:00.000Z"));
        expect(nodes.get("bg")?.ts).toBe(Math.floor(fs.statSync(output).mtimeMs));
      }
    } finally { ac.abort(); await vi.advanceTimersByTimeAsync(100); await task; vi.useRealTimers(); }
  });

  test.each(["main", "sibling"])("%s の transcript が更新し続けても、終了した起動元の背景コマンドは静止 output の fd 判定で完了する", async (writer) => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-unrelated-update", "00000000-0000-0000-0000-000000000040", false);
    const output = path.join(path.dirname(fixture.main), "bg.output");
    fs.writeFileSync(output, "done");
    writeBgSpawn(fixture.childJsonl, "bg-tool", "bg", output);
    fs.appendFileSync(fixture.main, JSON.stringify({ timestamp: "2026-08-10T15:10:00.000Z",
      message: { role: "user", content: "<task-notification><task-id>lvworker</task-id><status>completed</status><summary>done</summary></task-notification>" },
    }) + "\n");
    const sibling = path.join(path.dirname(fixture.childJsonl), "agent-active.jsonl");
    fs.writeFileSync(sibling, "");
    fs.writeFileSync(sibling.replace(".jsonl", ".meta.json"), JSON.stringify({
      agentType: "Explore", description: "Other worker", spawnDepth: 1,
    }));
    const updated = writer === "main" ? fixture.main : sibling;
    const timer = setInterval(() => fs.appendFileSync(updated, JSON.stringify({ timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "別の作業の進捗" }] },
    }) + "\n"), 20);
    const probe = vi.fn(async () => { await sleep(80); return false; });
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10, orphanGraceMs: 0,
      orphanProbeIntervalMs: 100, probeOutputOpen: probe, codexExecLinker: null });
    const ac = new AbortController(), nodes: SubagentNode[] = [];
    const task = (async () => { for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
      if (message.type === "subagent_node") nodes.push(message.node);
    } })();
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(nodes).toContainEqual(expect.objectContaining({ nodeId: "lvworker", status: "completed" }));
      expect(nodes.filter((node) => node.nodeId === "bg").map((node) => node.status)).toEqual(["running", "completed"]);
      expect(probe).toHaveBeenCalledOnce();
      expect(fs.readFileSync(output, "utf8")).toBe("done");
      // 休止中でも transcript の通知は読み続け、遅配の本物の終了状態を優先する。
      fs.appendFileSync(fixture.main, JSON.stringify({ timestamp: new Date().toISOString(),
        message: { role: "user", content: "<task-notification><task-id>bg</task-id><status>failed</status><summary>failed</summary></task-notification>" },
      }) + "\n");
      await vi.advanceTimersByTimeAsync(10);
      expect(nodes.filter((node) => node.nodeId === "bg").at(-1)?.status).toBe("error");
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      clearInterval(timer); ac.abort(); await vi.advanceTimersByTimeAsync(100); await task; vi.useRealTimers();
    }
  });

  test.each(["session", "output"])("%s の対象がプローブ中に更新されても、再確認は所要時間の 3 倍休み、静止後は否定結果を反映する", async (kind) => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-recheck-rest", "00000000-0000-0000-0000-000000000041", false);
    const original = fs.readFileSync(fixture.main, "utf8"), output = path.join(path.dirname(fixture.main), "bg.output");
    fs.writeFileSync(output, "before"); writeBgSpawn(fixture.main, "bg-tool", "bg", output);
    fs.writeFileSync(fixture.main, original + fs.readFileSync(fixture.main, "utf8"));
    const origin = Date.now(), starts: number[] = [];
    const probe = async () => {
      starts.push(Date.now() - origin);
      await sleep(40);
      if (starts.length <= 2) {
        if (kind === "session") fs.appendFileSync(fixture.childJsonl, JSON.stringify({ timestamp: new Date().toISOString(),
          message: { role: "assistant", content: [{ type: "tool_use", id: `work-${starts.length}`, name: "Bash", input: { command: "echo active" } }] },
        }) + "\n");
        else fs.appendFileSync(output, "more");
      }
      await sleep(40);
      return false;
    };
    const tailer = new SubagentTailer({ pollIntervalMs: 10, orphanProbeIntervalMs: 100, agentOrphanGraceMs: 0, orphanGraceMs: 0,
      probeSessionAlive: kind === "session" ? probe : async () => true,
      probeOutputOpen: kind === "output" ? probe : async () => true, codexExecLinker: null });
    const ac = new AbortController(), nodes: SubagentNode[] = [], target = kind === "session" ? "lvworker" : "bg";
    const task = (async () => { for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
      if (message.type === "subagent_node" && message.node.nodeId === target) nodes.push(message.node);
    } })();
    try {
      await vi.advanceTimersByTimeAsync(319);
      expect(starts).toEqual([0]);
      expect([...new Set(nodes.map((node) => node.status))]).toEqual(["running"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual([0, 320]);
      await vi.advanceTimersByTimeAsync(319);
      expect(starts).toEqual([0, 320]);
      expect(nodes.every((node) => node.status === "running")).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual([0, 320, 640]);
      await vi.advanceTimersByTimeAsync(100);
      expect(nodes.at(-1)?.status).toBe(kind === "session" ? "error" : "completed");
    } finally { ac.abort(); await vi.advanceTimersByTimeAsync(1000); await task; vi.useRealTimers(); }
  });

  test.each(["session", "output", "codex"])("共有背景枠で %s プローブが詰まってもノードと更新を配信し、解放後に判定を反映する", async (kind) => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-blocked", "00000000-0000-0000-0000-000000000020", false);
    const original = fs.readFileSync(fixture.main, "utf8");
    const output = path.join(path.dirname(fixture.main), "bg.output"); fs.writeFileSync(output, "output");
    writeBgSpawn(fixture.main, "bg-tool", "bg", output);
    fs.writeFileSync(fixture.main, original + fs.readFileSync(fixture.main, "utf8"));
    let release!: () => void;
    const blocker = periodicWorkLimiter.run("blocked-preview", "background", () => new Promise<void>((resolve) => { release = resolve; }));
    const work = vi.fn(async () => false);
    const probe = vi.fn(() => periodicWorkLimiter.run(`blocked-probe:${kind}`, "background", work));
    const registry = path.join(path.dirname(fixture.main), "registry"); fs.mkdirSync(registry);
    fs.writeFileSync(path.join(registry, "123456.json"), JSON.stringify({ pid: 123456,
      sessionId: path.basename(fixture.main, ".jsonl"), status: "busy" }));
    const codex = kind === "codex" ? new CodexExecLinker({ home: path.dirname(fixture.main),
      claudeSessionsDir: registry, processAlive: probe, exec: (_cmd, _args, callback) => callback(null, "") }) : null;
    const tailer = new SubagentTailer({ pollIntervalMs: 10, orphanGraceMs: 0, agentOrphanGraceMs: 0,
      orphanProbeIntervalMs: 100, codexExecLinker: codex,
      probeSessionAlive: kind === "session" ? probe : async () => true,
      probeOutputOpen: kind === "output" ? probe : async () => true });
    const ac = new AbortController(), nodes: SubagentNode[] = [];
    const task = (async () => {
      for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
        if (message.type === "subagent_node") nodes.push(message.node);
      }
    })();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeId: "lvworker", status: "running" }),
        expect.objectContaining({ nodeId: "bg", status: "running" }),
      ]));
      fs.appendFileSync(fixture.childJsonl, JSON.stringify({ message: { role: "assistant", content: [
        { type: "tool_use", id: "progress", name: "Bash", input: { command: "echo advanced" } },
      ] }, timestamp: "2026-08-10T15:06:00.000Z" }) + "\n");
      await vi.advanceTimersByTimeAsync(20);
      expect(nodes.some((node) => node.nodeId === "lvworker" && node.currentActivity?.includes("echo advanced"))).toBe(true);
      expect(probe).toHaveBeenCalledOnce();
      expect(work).not.toHaveBeenCalled();
      release(); await blocker;
      await vi.advanceTimersByTimeAsync(20);
      // session の対象は更新されたが、output は静止したままなので fd 判定をそのまま使う。
      expect(work).toHaveBeenCalledOnce();
      if (kind === "session") {
        expect(nodes.filter((node) => node.nodeId === "lvworker").every((node) => node.status === "running")).toBe(true);
        await vi.advanceTimersByTimeAsync(79);
        expect(work).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(work).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(10);
      }
      if (kind !== "codex") expect(nodes).toContainEqual(expect.objectContaining(kind === "session"
        ? { nodeId: "lvworker", status: "error" } : { nodeId: "bg", status: "completed" }));
    } finally {
      ac.abort(); release(); await vi.advanceTimersByTimeAsync(1000); await task; await blocker;
      vi.useRealTimers();
    }
  });

  test("次の生存判定が未完了なら直前の死亡判定を保ち、結果が出た後に回復する", async () => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-previous", "00000000-0000-0000-0000-000000000021", false);
    let finish!: (value: boolean) => void;
    const probe = vi.fn().mockResolvedValueOnce(false).mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const ac = new AbortController(), statuses: string[] = [];
    const tailer = new SubagentTailer({ pollIntervalMs: 10, orphanProbeIntervalMs: 100, agentOrphanGraceMs: 0,
      probeSessionAlive: probe, codexExecLinker: null });
    const task = (async () => {
      for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
        if (message.type === "subagent_node") statuses.push(message.node.status);
      }
    })();
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(statuses).toEqual(["error"]);
      finish(true); await vi.advanceTimersByTimeAsync(10);
      expect(statuses).toEqual(["error", "running"]);
    } finally { ac.abort(); finish?.(true); await vi.advanceTimersByTimeAsync(1000); await task; vi.useRealTimers(); }
  });

  test("死亡判定後に記録が更新されたら running へ戻すが、直前のプローブの休止は飛ばさない", async () => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-update-after-probe", "00000000-0000-0000-0000-000000000042", false);
    const origin = Date.now(), starts: number[] = [];
    const probe = async () => {
      starts.push(Date.now() - origin);
      await sleep(80);
      return starts.length > 1;
    };
    const ac = new AbortController(), nodes: SubagentNode[] = [];
    const tailer = new SubagentTailer({ pollIntervalMs: 10, orphanProbeIntervalMs: 100, agentOrphanGraceMs: 0,
      probeSessionAlive: probe, codexExecLinker: null });
    const task = (async () => { for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
      if (message.type === "subagent_node") nodes.push(message.node);
    } })();
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(nodes.at(-1)?.status).toBe("error");
      fs.appendFileSync(fixture.childJsonl, JSON.stringify({ timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "tool_use", id: "new-work", name: "Bash", input: { command: "echo active" } }] },
      }) + "\n");
      await vi.advanceTimersByTimeAsync(10);
      expect(nodes.at(-1)?.status).toBe("running");
      await vi.advanceTimersByTimeAsync(209);
      expect(starts).toEqual([0]);
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual([0, 320]);
      await vi.advanceTimersByTimeAsync(100);
      expect(nodes.at(-1)?.status).toBe("running");
    } finally { ac.abort(); await vi.advanceTimersByTimeAsync(100); await task; vi.useRealTimers(); }
  });

  test.each([
    ["session", "transcript"], ["output", "size"], ["output", "mtime"], ["output", "replacement"],
  ])("%s プローブの待機中に対象の %s が変わったら、古い否定結果で完了扱いにせず休止後に再確認する", async (kind, update) => {
    vi.useFakeTimers();
    const fixture = writeAgentSession("liveness-raced-update", "00000000-0000-0000-0000-000000000030", false);
    const original = fs.readFileSync(fixture.main, "utf8"), output = path.join(path.dirname(fixture.main), "bg.output");
    fs.writeFileSync(output, "before"); writeBgSpawn(fixture.main, "bg-tool", "bg", output);
    const stamp = new Date("2026-08-10T15:00:00.000Z"); fs.utimesSync(output, stamp, stamp);
    fs.writeFileSync(fixture.main, original + fs.readFileSync(fixture.main, "utf8"));
    let release!: () => void;
    const blocker = periodicWorkLimiter.run("busy-preview", "background", () => new Promise<void>((resolve) => { release = resolve; }));
    const result = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const probe = () => periodicWorkLimiter.run(`raced:${kind}`, "background", result);
    const tailer = new SubagentTailer({ pollIntervalMs: 10, orphanProbeIntervalMs: 1000, agentOrphanGraceMs: 0, orphanGraceMs: 0,
      probeSessionAlive: kind === "session" ? probe : async () => true,
      probeOutputOpen: kind === "output" ? probe : async () => true, codexExecLinker: null });
    const ac = new AbortController(), nodes: SubagentNode[] = [];
    const task = (async () => { for await (const message of tailer.streamSession(fixture.main, ac.signal)) {
      if (message.type === "subagent_node") nodes.push(message.node);
    } })();
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(periodicWorkLimiter.waiting).toBe(1);
      if (kind === "session") fs.appendFileSync(fixture.childJsonl, JSON.stringify({ timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "tool_use", id: "new-work", name: "Bash", input: { command: "echo active" } }] },
      }) + "\n");
      else if (update === "size") fs.appendFileSync(output, "after");
      else if (update === "mtime") fs.utimesSync(output, stamp, new Date(stamp.getTime() + 1_000));
      else {
        const before = fs.statSync(output), replacement = `${output}.new`;
        fs.writeFileSync(replacement, "before"); fs.utimesSync(replacement, stamp, stamp);
        fs.renameSync(replacement, output);
        const after = fs.statSync(output);
        expect(after.size).toBe(before.size);
        expect(after.mtimeMs).toBe(before.mtimeMs);
        expect(after.ino).not.toBe(before.ino);
      }
      release(); await blocker; await vi.advanceTimersByTimeAsync(30);
      expect(result).toHaveBeenCalledOnce();
      const target = kind === "session" ? "lvworker" : "bg";
      expect(nodes.filter((node) => node.nodeId === target).map((node) => node.status)).not.toContain("error");
      expect(nodes.filter((node) => node.nodeId === target).every((node) => node.status === "running")).toBe(true);
      await vi.advanceTimersByTimeAsync(969);
      expect(result).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toHaveBeenCalledTimes(2);
      expect(nodes.filter((node) => node.nodeId === target).every((node) => node.status === "running")).toBe(true);
    } finally { ac.abort(); release(); await blocker; await vi.advanceTimersByTimeAsync(1000); await task; vi.useRealTimers(); }
  });

  test("死亡 sweep は最終レポート済み=completed / tool_use のまま=error(中断) に分ける", async () => {
    const done = writeAgentSession("liveness-sweep-done", "00000000-0000-0000-0000-000000000010", true);
    const wip = writeAgentSession("liveness-sweep-wip", "00000000-0000-0000-0000-000000000011", false);

    for (const [fixture, expected] of [[done, "completed"], [wip, "error"]] as const) {
      const ac = new AbortController();
      const tailer = new SubagentTailer({
        probeSessionAlive: () => Promise.resolve(false),
        pollIntervalMs: 10,
        agentOrphanGraceMs: 0,
      });
      const gen = tailer.streamSession(fixture.main, ac.signal);
      for (;;) {
        const message = await nextOfType(gen, "subagent_node");
        if (message.type !== "subagent_node" || message.node.status === "running") continue;
        expect(message.node.status).toBe(expected);
        break;
      }
      ac.abort();
    }
  });

  test("死亡判定が生存へ転じたら sweep マークを破棄して running へ戻す", async () => {
    const fixture = writeAgentSession("liveness-recover", "00000000-0000-0000-0000-000000000012", false);
    const answers: (boolean | null)[] = [false];
    const ac = new AbortController();
    const tailer = new SubagentTailer({
      // 1回目だけ死亡確定、その後は生存。
      probeSessionAlive: () => Promise.resolve(answers.shift() ?? true),
      pollIntervalMs: 10,
      agentOrphanGraceMs: 0,
      orphanProbeIntervalMs: 0,
    });
    const gen = tailer.streamSession(fixture.main, ac.signal);
    const statuses: string[] = [];
    // 初回 tick で即 sweep(error) → 次のプローブで生存 → 回復して running。
    while (statuses.length < 2) {
      const message = await nextOfType(gen, "subagent_node");
      if (message.type !== "subagent_node") continue;
      if (statuses.at(-1) !== message.node.status) statuses.push(message.node.status);
    }
    expect(statuses).toEqual(["error", "running"]);
    ac.abort();
  });

  test("defaultProbeSessionAlive の分岐: argv一致/静止/最近更新/活動不明/プローブ不能", async () => {
    interface ExecSpec {
      error: number | string | null;
      out?: string;
    }
    const fake = (argvProbe: ExecSpec): ProcessProbeExec =>
      (_cmd, _args, callback) => {
        if (argvProbe.error === null) {
          callback(null, argvProbe.out ?? "");
        } else {
          const error = new Error(`exit ${argvProbe.error}`) as Error & { code?: unknown };
          error.code = argvProbe.error;
          callback(error, argvProbe.out ?? "");
        }
      };
    const staleMs = 60_000;
    const oldTs = Date.now() - 120_000;
    const freshTs = Date.now() - 1_000;

    // argv 一致 → 生存確定(静止時間は見ない)。
    await expect(defaultProbeSessionAlive("sid", oldTs, staleMs, fake({ error: null, out: "1234\n" }))).resolves.toBe(true);
    // argv 不一致 + transcript 静止 → 死亡確定。
    await expect(defaultProbeSessionAlive("sid", oldTs, staleMs, fake({ error: 1 }))).resolves.toBe(false);
    // argv 不一致 + transcript が最近更新 → 不明(生存扱い)。
    await expect(defaultProbeSessionAlive("sid", freshTs, staleMs, fake({ error: 1 }))).resolves.toBe(null);
    // argv 不一致 + 活動時刻不明 → 不明(生存扱い)。
    await expect(defaultProbeSessionAlive("sid", null, staleMs, fake({ error: 1 }))).resolves.toBe(null);
    // pgrep 不能(ENOENT) → 不明(生存扱い)。
    await expect(defaultProbeSessionAlive("sid", oldTs, staleMs, fake({ error: "ENOENT" }))).resolves.toBe(null);
  });
});

describe("SubagentTailer モデル", () => {
  test("サブエージェント transcript の assistant 行から実行モデルを読み、<synthetic> は無視する", async () => {
    const project = makeTempDir("subagent-tailer-model");
    const sessionId = "11111111-2222-3333-4444-666666666666";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    fs.writeFileSync(
      main,
      JSON.stringify({
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_model", name: "Agent", input: { description: "Review", model: "sonnet" } },
          ],
        },
        timestamp: "2026-09-07T01:00:00.000Z",
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(subagents, "agent-modelchild.meta.json"),
      JSON.stringify({
        agentType: "loop-engineering:checker",
        description: "Review",
        toolUseId: "toolu_model",
        spawnDepth: 1,
      }),
    );
    const jsonl = path.join(subagents, "agent-modelchild.jsonl");
    fs.writeFileSync(
      jsonl,
      JSON.stringify({
        agentId: "modelchild",
        isSidechain: true,
        type: "user",
        message: { role: "user", content: "start" },
        timestamp: "2026-09-07T01:00:01.000Z",
      }) + "\n",
    );

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);

    // 最初の assistant 行が書かれるまで model は載らない（tool_use input の "sonnet" は別名なので採らない）。
    const running = await nextOfType(gen, "subagent_node");
    expect(running).toMatchObject({ node: { nodeId: "modelchild", status: "running" } });
    expect((running as { node: SubagentNode }).node.model).toBeUndefined();

    fs.appendFileSync(
      jsonl,
      JSON.stringify({
        agentId: "modelchild",
        isSidechain: true,
        type: "assistant",
        message: {
          role: "assistant",
          model: "claude-sonnet-5",
          content: [{ type: "text", text: "調査します" }],
          stop_reason: "tool_use",
        },
        timestamp: "2026-09-07T01:00:02.000Z",
      }) + "\n",
    );
    const withModel = await nextOfType(gen, "subagent_node");
    expect(withModel).toMatchObject({
      node: { nodeId: "modelchild", status: "running", model: "claude-sonnet-5" },
    });

    // ハーネス合成行（API エラー等）の "<synthetic>" は実行モデルではない。
    fs.appendFileSync(
      jsonl,
      JSON.stringify({
        agentId: "modelchild",
        isSidechain: true,
        type: "assistant",
        isApiErrorMessage: true,
        message: {
          role: "assistant",
          model: "<synthetic>",
          content: [{ type: "text", text: "API Error" }],
          stop_reason: "stop_sequence",
        },
        timestamp: "2026-09-07T01:00:03.000Z",
      }) + "\n",
    );
    fs.appendFileSync(
      main,
      JSON.stringify({
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_model", content: "done" }],
        },
        timestamp: "2026-09-07T01:00:04.000Z",
      }) + "\n",
    );
    const completed = await nextOfType(gen, "subagent_node");
    expect(completed).toMatchObject({
      node: { nodeId: "modelchild", status: "completed", model: "claude-sonnet-5" },
    });
    ac.abort();
  });

  test("assistant 行の effort を工数として載せ、変われば最新行へ追随する（subagent-effort）", async () => {
    const project = makeTempDir("subagent-tailer-effort");
    const sessionId = "11111111-2222-3333-4444-777777777777";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    fs.mkdirSync(subagents, { recursive: true });
    fs.writeFileSync(main, JSON.stringify({
      message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_effort", name: "Agent", input: { description: "Review", effort: "low" } },
      ] },
      timestamp: "2026-10-11T01:00:00.000Z",
    }) + "\n");
    fs.writeFileSync(path.join(subagents, "agent-effortchild.meta.json"), JSON.stringify({
      agentType: "general-purpose", description: "Review", toolUseId: "toolu_effort", spawnDepth: 1,
    }));
    const jsonl = path.join(subagents, "agent-effortchild.jsonl");
    // 各行はツール呼び出しを 1 つ持つ（現在の作業が変わるので、工数が変わらない行でもノードが 1 通届く）。
    const assistantLine = (effort: unknown, model: string, command: string, second: number): string => JSON.stringify({
      agentId: "effortchild", isSidechain: true, type: "assistant", effort,
      message: {
        role: "assistant", model, stop_reason: "tool_use",
        content: [{ type: "tool_use", id: `toolu_step_${second}`, name: "Bash", input: { command } }],
      },
      timestamp: `2026-10-11T01:00:0${second}.000Z`,
    }) + "\n";
    // user 行の effort は工数として読まない（実行モデルが読める assistant 行だけ）。
    fs.writeFileSync(jsonl, JSON.stringify({
      agentId: "effortchild", isSidechain: true, type: "user", effort: "max",
      message: { role: "user", content: "start" }, timestamp: "2026-10-11T01:00:01.000Z",
    }) + "\n");

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    const running = await nextOfType(gen, "subagent_node");
    expect((running as { node: SubagentNode }).node.effort).toBeUndefined();

    const next = async (): Promise<SubagentNode> =>
      ((await nextOfType(gen, "subagent_node")) as { node: SubagentNode }).node;

    fs.appendFileSync(jsonl, assistantLine("high", "claude-opus-5-5", "step-two", 2));
    expect(await next()).toMatchObject({ nodeId: "effortchild", model: "claude-opus-5-5", effort: "high" });

    // 合成行（実行モデルなし）の effort では上書きしない。この行だけを追記し、届いたノードで確かめる。
    fs.appendFileSync(jsonl, assistantLine("max", "<synthetic>", "step-three", 3));
    const afterSynthetic = await next();
    expect(afterSynthetic.currentActivity).toContain("step-three");
    expect(afterSynthetic.effort).toBe("high");

    // 工数として読めない値でも上書きしない。
    fs.appendFileSync(jsonl, assistantLine("Very High!", "claude-opus-5-5", "step-four", 4));
    const afterUnreadable = await next();
    expect(afterUnreadable.currentActivity).toContain("step-four");
    expect(afterUnreadable.effort).toBe("high");

    // 読める値に変われば最新行へ追随する。
    fs.appendFileSync(jsonl, assistantLine("xhigh", "claude-opus-5-5", "step-five", 5));
    expect(await next()).toMatchObject({ model: "claude-opus-5-5", effort: "xhigh" });
    ac.abort();
  });

  test("subagent jsonl の api-request-blob（2.1.300+ の複製行）は活動・最終報告に数えない", async () => {
    const project = makeTempDir("subagent-tailer-request-blob");
    const sessionId = "33333333-4444-5555-6666-7777777777ab";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    const childJsonl = path.join(subagents, "agent-blob.jsonl");
    fs.mkdirSync(subagents, { recursive: true });
    fs.writeFileSync(main, JSON.stringify({
      message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_blob", name: "Agent", input: { description: "Blob" } },
      ] },
      timestamp: "2026-10-17T05:34:00.000Z",
    }) + "\n");
    fs.writeFileSync(path.join(subagents, "agent-blob.meta.json"), JSON.stringify({
      agentType: "general-purpose", description: "Run tests", toolUseId: "toolu_blob", spawnDepth: 1,
    }));
    fs.writeFileSync(childJsonl, JSON.stringify({
      agentId: "blob", isSidechain: true, type: "user",
      message: { role: "user", content: "start" }, timestamp: "2026-10-17T05:34:01.000Z",
    }) + "\n");

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    expect(await nextOfType(gen, "subagent_node")).toMatchObject({
      node: { nodeId: "blob", status: "running", currentActivity: null },
    });

    // 複製行だけ（tool_use の複製と text だけの assistant 複製）: 活動にも最終報告にもならず、
    // ノード更新は流れない（複製を読んでいれば次の更新は "Bash: npm run copy" になる）。
    // generator は next() を待たせている間だけ tick が進むので、先に next() を取ってから書く。
    const pending = gen.next();
    fs.appendFileSync(childJsonl, [
      JSON.stringify({ type: "api-request-blob", sessionId, agentId: "blob", hash: "h1",
        message: { role: "assistant", content: [
          { type: "tool_use", id: "toolu_bash_copy", name: "Bash", input: { command: "npm run copy" } },
        ] } }),
      JSON.stringify({ type: "api-request-blob", sessionId, agentId: "blob", hash: "h2",
        message: { role: "assistant", content: [{ type: "text", text: "報告の複製" }] } }),
    ].join("\n") + "\n");
    expect(await Promise.race([
      pending.then(() => "resolved" as const),
      // pollInterval 10ms の 30 tick 分。短いと高負荷時に複製行を読む前に窓が閉じ、修正なしでも通る。
      sleep(300).then(() => "timeout" as const),
    ])).toBe("timeout");

    // 本物の tool_use 行は従来どおり活動になる。
    fs.appendFileSync(childJsonl, JSON.stringify({
      agentId: "blob", isSidechain: true, type: "assistant",
      message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "npm test", description: "Run host tests" } },
      ] },
      timestamp: "2026-10-17T05:34:30.000Z",
    }) + "\n");
    expect((await pending).value).toMatchObject({
      type: "subagent_node",
      node: { nodeId: "blob", status: "running", currentActivity: "Bash: npm test" },
    });
    ac.abort();
  });

  test("背景作業待ちの暫定通知（2.1.299+）は完了にせず running + 「背景作業待ち」で出し、次の通知で完了する", async () => {
    const project = makeTempDir("subagent-tailer-waiting-bg");
    const sessionId = "66666666-7777-8888-9999-aaaaaaaaaabb";
    const main = path.join(project, `${sessionId}.jsonl`);
    const subagents = path.join(project, sessionId, "subagents");
    const childJsonl = path.join(subagents, "agent-bgw.jsonl");
    fs.mkdirSync(subagents, { recursive: true });
    const notify = (ts: string, summary: string) => JSON.stringify({
      type: "user", timestamp: ts,
      message: { role: "user", content: `<task-notification>\n<task-id>bgw</task-id>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>` },
    });
    fs.writeFileSync(main, [
      JSON.stringify({ message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_bgw", name: "Agent", input: { description: "BG waiter" } },
      ] }, timestamp: "2026-10-18T01:00:00.000Z" }),
      JSON.stringify({ message: { role: "user", content: [{
        type: "tool_result", tool_use_id: "toolu_bgw", content: "Async agent launched successfully. agentId: bgw …",
      }] }, timestamp: "2026-10-18T01:00:00.300Z" }),
      // 実物（2.1.302）: status は completed のまま summary が「is waiting on its own background work」。
      notify("2026-10-18T01:05:00.000Z", "Agent \"BG waiter\" is waiting on its own background work"),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(subagents, "agent-bgw.meta.json"), JSON.stringify({
      agentType: "general-purpose", description: "BG waiter", toolUseId: "toolu_bgw", spawnDepth: 1,
    }));
    fs.writeFileSync(childJsonl, JSON.stringify({
      agentId: "bgw", isSidechain: true, type: "user",
      message: { role: "user", content: "start" }, timestamp: "2026-10-18T01:00:01.000Z",
    }) + "\n");

    const ac = new AbortController();
    const tailer = new SubagentTailer({ ...aliveSession, pollIntervalMs: 10 });
    const gen = tailer.streamSession(main, ac.signal);
    expect(await nextOfType(gen, "subagent_node")).toMatchObject({
      node: { nodeId: "bgw", status: "running", currentActivity: "背景作業待ち" },
    });

    // 自分の背景作業が終わると「finished」の通知が来て、そこで完了する。
    fs.appendFileSync(main, notify("2026-10-18T01:09:00.000Z", "Agent \"BG waiter\" finished") + "\n");
    expect(await nextOfType(gen, "subagent_node")).toMatchObject({
      node: { nodeId: "bgw", status: "completed", currentActivity: null, ts: Date.parse("2026-10-18T01:09:00.000Z") },
    });
    ac.abort();
  });

  describe("背景作業待ちの暫定通知の端（REFUTE 1 周目の再現ケース）", () => {
    // フィクスチャの時刻は 2026-01-01（確実に過去）: 孤児 settle / 死亡 sweep の猶予は Date.now() 起点
    // なので、未来の時刻を書くと「まだ猶予中」になり終端しない（テストを書いた当日の時刻で 1 回踏んだ）。
    /** 期限まで gen を回し、対象ノードの更新を集める（next() を抱えたまま期限で抜ける）。 */
    const pending = new WeakMap<object, Promise<ControlMessage | null>>();
    async function drain(
      gen: AsyncGenerator<ControlMessage, void, void>, ms: number, nodeId: string,
    ): Promise<SubagentNode[]> {
      const out: SubagentNode[] = [];
      const end = Date.now() + ms;
      while (Date.now() < end) {
        let p = pending.get(gen);
        if (p === undefined) { p = gen.next().then((x) => x.value ?? null); pending.set(gen, p); }
        const t = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), Math.max(1, end - Date.now())));
        const n = await Promise.race([p, t]);
        if (n === "timeout") break;
        pending.delete(gen);
        if (n === null) break;
        if (n.type === "subagent_node" && n.node.nodeId === nodeId) out.push(n.node);
      }
      return out;
    }
    const envelope = (id: string, summary: string) =>
      `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`;
    const deliver = (ts: string, summary: string, id = "bgw") => JSON.stringify({
      type: "user", timestamp: ts, message: { role: "user", content: envelope(id, summary) },
    });
    const enqueue = (ts: string, summary: string, id = "bgw") => JSON.stringify({
      type: "queue-operation", operation: "enqueue", timestamp: ts, content: envelope(id, summary),
    });
    const WAITING = 'Agent "BG waiter" is waiting on its own background work';
    const FINISHED = 'Agent "BG waiter" finished';
    function setup(
      name: string, extraMain: string[], meta: Record<string, unknown> = {},
      finalLines?: string[],
    ): string {
      const project = makeTempDir(name);
      const sessionId = "66666666-7777-8888-9999-aaaaaaaaaabb";
      const main = path.join(project, `${sessionId}.jsonl`);
      const subagents = path.join(project, sessionId, "subagents");
      fs.mkdirSync(subagents, { recursive: true });
      fs.writeFileSync(main, [
        JSON.stringify({ message: { role: "assistant", content: [
          { type: "tool_use", id: "toolu_bgw", name: "Agent", input: { description: "BG waiter" } },
        ] }, timestamp: "2026-01-01T01:00:00.000Z" }),
        JSON.stringify({ message: { role: "user", content: [{
          type: "tool_result", tool_use_id: "toolu_bgw", content: "Async agent launched successfully. agentId: bgw",
        }] }, timestamp: "2026-01-01T01:00:00.300Z" }),
        ...extraMain,
      ].join("\n") + "\n");
      fs.writeFileSync(path.join(subagents, "agent-bgw.meta.json"), JSON.stringify({
        agentType: "general-purpose", description: "BG waiter", toolUseId: "toolu_bgw", spawnDepth: 1, ...meta,
      }));
      // 最終レポートの形（end_turn の text だけ）で静止している = 孤児 settle / 死亡 sweep の候補。
      fs.writeFileSync(path.join(subagents, "agent-bgw.jsonl"), [
        JSON.stringify({ agentId: "bgw", isSidechain: true, type: "user",
          message: { role: "user", content: "start" }, timestamp: "2026-01-01T01:00:01.000Z" }),
        ...(finalLines ?? [
          JSON.stringify({ agentId: "bgw", isSidechain: true, type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "done; waiting" }], stop_reason: "end_turn" },
            timestamp: "2026-01-01T01:04:59.000Z" }),
        ]),
      ].join("\n") + "\n");
      return main;
    }
    /** 2.1.302+ の停止形: SubagentHandback を呼び、成功（または失敗）の tool_result で終わる。 */
    const handbackLines = (success: boolean) => [
      JSON.stringify({ agentId: "bgw", isSidechain: true, type: "assistant",
        message: { role: "assistant", model: "claude-opus-5-5", content: [
          { type: "tool_use", id: "toolu_hb", name: "SubagentHandback", input: { message: "final report" } },
        ], stop_reason: null },
        timestamp: "2026-01-01T01:04:58.000Z" }),
      JSON.stringify({ agentId: "bgw", isSidechain: true, type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_hb",
          ...(success
            ? { content: [{ type: "text", text: '{"success":true,"message":"Report delivered to your caller."}' }] }
            : { content: "report rejected", is_error: true }) }] },
        timestamp: "2026-01-01T01:04:59.000Z" }),
    ];
    const statuses = (nodes: SubagentNode[]) => nodes.map((n) => [n.status, n.currentActivity]);

    test("セッション死亡: 待機中のノードも死亡 sweep で終端する（永久に実行中が残らない）", async () => {
      const main = setup("subagent-waiting-dead", [deliver("2026-01-01T01:05:00.000Z", WAITING)]);
      const ac = new AbortController();
      const tailer = new SubagentTailer({
        pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(false), orphanProbeIntervalMs: 0, agentOrphanGraceMs: 1,
      });
      const nodes = await drain(tailer.streamSession(main, ac.signal), 600, "bgw");
      ac.abort();
      // ts が sweep の静止時刻（最終レポート行）なら、待機通知を普通の completed と読んだのではなく
      // sweep で終端したと分かる（通知の ts 01:05:00 ではない）。
      expect(nodes.at(-1)).toMatchObject({
        status: "completed", currentActivity: null, ts: Date.parse("2026-01-01T01:04:59.000Z"),
      });
    });

    test("待機の enqueue の後に enqueue 無しの finished が届いたら完了する（同一判定は待機フラグを含む）", async () => {
      const main = setup("subagent-waiting-then-finished", [enqueue("2026-01-01T01:05:00.000Z", WAITING)]);
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const gen = tailer.streamSession(main, ac.signal);
      expect(statuses(await drain(gen, 300, "bgw"))).toEqual([["running", "背景作業待ち"]]);
      // status / exitCode は同じ completed / null でも別イベント（finished）なので上書きされる。
      fs.appendFileSync(main, deliver("2026-01-01T01:09:00.000Z", FINISHED) + "\n");
      const done = await drain(gen, 300, "bgw");
      expect(done.at(-1)).toMatchObject({ status: "completed", currentActivity: null, ts: Date.parse("2026-01-01T01:09:00.000Z") });
      ac.abort();
    });

    test("利用者停止の刻印（stoppedByUser）は待機通知より優先して終端する", async () => {
      const main = setup("subagent-waiting-stopped", [deliver("2026-01-01T01:05:00.000Z", WAITING)], { stoppedByUser: true });
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const nodes = await drain(tailer.streamSession(main, ac.signal), 400, "bgw");
      ac.abort();
      expect(nodes.at(-1)).toMatchObject({ status: "completed", currentActivity: null });
    });

    test("enqueue で finished を見た後の待機通知の遅配は無視する（completed → running → completed と揺れない）", async () => {
      const main = setup("subagent-waiting-late", [
        enqueue("2026-01-01T01:05:00.000Z", WAITING),
        enqueue("2026-01-01T01:09:00.000Z", FINISHED),
      ]);
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const gen = tailer.streamSession(main, ac.signal);
      const first = await drain(gen, 300, "bgw");
      expect(statuses(first)).toEqual([["completed", null]]);
      expect(first[0]?.ts).toBe(Date.parse("2026-01-01T01:09:00.000Z"));
      // main のターンが明けて、溜まっていた 2 通が user 行で遅配される（待機 → finished の順）。
      fs.appendFileSync(main, deliver("2026-01-01T01:10:00.000Z", WAITING) + "\n");
      expect(statuses(await drain(gen, 300, "bgw"))).toEqual([]);
      fs.appendFileSync(main, deliver("2026-01-01T01:10:01.000Z", FINISHED) + "\n");
      expect(statuses(await drain(gen, 300, "bgw"))).toEqual([]);
      // 1 行に 2 ブロック束ねた遅配も同じ。
      fs.appendFileSync(main, JSON.stringify({
        type: "user", timestamp: "2026-01-01T01:10:02.000Z",
        message: { role: "user", content: envelope("bgw", WAITING) + "\n" + envelope("bgw", FINISHED) },
      }) + "\n");
      expect(statuses(await drain(gen, 300, "bgw"))).toEqual([]);
      ac.abort();
    });

    /** 待機通知の `<result>` 付き（2.1.302+ の実物の 2 形）。 */
    const waitingWithResult = (ts: string, delivered: boolean) => JSON.stringify({
      type: "queue-operation", operation: "enqueue", timestamp: ts,
      content: "<task-notification>\n<task-id>bgw</task-id>\n<tool-use-id>toolu_bgw</tool-use-id>\n<status>completed</status>\n"
        + `<summary>${WAITING}</summary>\n`
        + "<note>This agent stopped with background work of its own still running. It may resume on its own when that work completes or reports, and the same task-id notifies again if it does; the result below may be interim.</note>\n"
        + (delivered
          ? "<result>This agent's report was delivered to you as a message from \"bgw\" (its SubagentHandback call). Read it there; it is not repeated here.\n</result>\n"
          : "<result>This agent has not reported yet: it is waiting on its own background work and will deliver its report through SubagentHandback when that finishes.\n</result>\n")
        + "</task-notification>",
    });

    test("報告を SubagentHandback で届け終えた待機通知は完了にする（root 起動・生存セッションでも）", async () => {
      // 実例（2.1.303）: 報告を返した直後、タイムアウトで背景へ回った撮影スクリプトが止まったまま
      // 残っていたため待機通知になり、9 時間「1 agents 実行中」が残った。
      const main = setup("subagent-waiting-delivered", [
        waitingWithResult("2026-01-01T01:05:00.000Z", true),
      ], {}, handbackLines(true));
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const nodes = await drain(tailer.streamSession(main, ac.signal), 300, "bgw");
      ac.abort();
      expect(statuses(nodes)).toEqual([["completed", null]]);
      expect(nodes[0]?.ts).toBe(Date.parse("2026-01-01T01:05:00.000Z"));
    });

    test("未報告の待機通知は従来どおり running + 「背景作業待ち」", async () => {
      const main = setup("subagent-waiting-unreported", [
        waitingWithResult("2026-01-01T01:05:00.000Z", false),
      ]);
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const nodes = await drain(tailer.streamSession(main, ac.signal), 300, "bgw");
      ac.abort();
      expect(statuses(nodes)).toEqual([["running", "背景作業待ち"]]);
    });

    test("報告済みの待機で完了にした後、再開（自 transcript の追記）したら running へ戻る", async () => {
      const main = setup("subagent-waiting-delivered-resume", [
        waitingWithResult("2026-01-01T01:05:00.000Z", true),
      ], {}, handbackLines(true));
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const gen = tailer.streamSession(main, ac.signal);
      expect(statuses(await drain(gen, 300, "bgw"))).toEqual([["completed", null]]);
      const childJsonl = path.join(path.dirname(main), path.basename(main, ".jsonl"), "subagents", "agent-bgw.jsonl");
      fs.appendFileSync(childJsonl, JSON.stringify({ agentId: "bgw", isSidechain: true, type: "user",
        message: { role: "user", content: "background work reported" },
        timestamp: "2026-01-01T01:30:00.000Z" }) + "\n");
      expect(statuses(await drain(gen, 1_200, "bgw")).at(-1)?.[0]).toBe("running");
      ac.abort();
    });

    test("SubagentHandback で終わったノードは最終報告済み: 死亡 sweep で completed、失敗結果なら error", async () => {
      for (const [success, expected] of [[true, "completed"], [false, "error"]] as const) {
        const main = setup(`subagent-handback-dead-${success}`, [], {}, handbackLines(success));
        const ac = new AbortController();
        const tailer = new SubagentTailer({
          pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(false), orphanProbeIntervalMs: 0, agentOrphanGraceMs: 1,
        });
        const nodes = await drain(tailer.streamSession(main, ac.signal), 400, "bgw");
        ac.abort();
        expect(nodes.at(-1)).toMatchObject({ status: expected, ts: Date.parse("2026-01-01T01:04:59.000Z") });
      }
    });

    test("説明文に同じ句が入った finished は待機と誤認しない", async () => {
      const main = setup("subagent-waiting-desc", [
        deliver("2026-01-01T01:05:00.000Z", 'Agent "check is waiting on its own background work path" finished'),
      ]);
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true) });
      const nodes = await drain(tailer.streamSession(main, ac.signal), 300, "bgw");
      ac.abort();
      expect(statuses(nodes)).toEqual([["completed", null]]);
    });

    test("起動元が終端した深さ 2 の待機ノードは孤児 settle で終端する", async () => {
      const project = makeTempDir("subagent-waiting-owner");
      const sessionId = "66666666-7777-8888-9999-aaaaaaaaaabc";
      const main = path.join(project, `${sessionId}.jsonl`);
      const sub = path.join(project, sessionId, "subagents");
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(main, [
        JSON.stringify({ message: { role: "assistant", content: [
          { type: "tool_use", id: "toolu_p", name: "Agent", input: { description: "P" } },
        ] }, timestamp: "2026-01-01T01:00:00.000Z" }),
        JSON.stringify({ message: { role: "user", content: [{
          type: "tool_result", tool_use_id: "toolu_p", content: "Async agent launched successfully. agentId: pp",
        }] }, timestamp: "2026-01-01T01:00:00.300Z" }),
        JSON.stringify({ type: "user", timestamp: "2026-01-01T01:06:00.000Z", message: { role: "user",
          content: "<task-notification>\n<task-id>pp</task-id>\n<status>failed</status>\n<summary>Agent \"P\" failed</summary>\n</task-notification>" } }),
      ].join("\n") + "\n");
      fs.writeFileSync(path.join(sub, "agent-pp.meta.json"), JSON.stringify({
        agentType: "general-purpose", description: "P", toolUseId: "toolu_p", spawnDepth: 1,
      }));
      fs.writeFileSync(path.join(sub, "agent-pp.jsonl"), [
        JSON.stringify({ agentId: "pp", type: "assistant", message: { role: "assistant", content: [
          { type: "tool_use", id: "toolu_c", name: "Agent", input: { description: "C" } },
        ] }, timestamp: "2026-01-01T01:01:00.000Z" }),
        JSON.stringify({ agentId: "pp", type: "user", message: { role: "user", content: [{
          type: "tool_result", tool_use_id: "toolu_c", content: "Async agent launched successfully. agentId: cc",
        }] }, timestamp: "2026-01-01T01:01:00.300Z" }),
        deliver("2026-01-01T01:05:00.000Z", 'Agent "C" is waiting on its own background work', "cc"),
      ].join("\n") + "\n");
      fs.writeFileSync(path.join(sub, "agent-cc.meta.json"), JSON.stringify({
        agentType: "general-purpose", description: "C", toolUseId: "toolu_c", spawnDepth: 2,
      }));
      fs.writeFileSync(path.join(sub, "agent-cc.jsonl"), JSON.stringify({
        agentId: "cc", type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "final" }], stop_reason: "end_turn" },
        timestamp: "2026-01-01T01:04:00.000Z",
      }) + "\n");
      const ac = new AbortController();
      const tailer = new SubagentTailer({ pollIntervalMs: 10, probeSessionAlive: () => Promise.resolve(true), agentOrphanGraceMs: 1 });
      const nodes = await drain(tailer.streamSession(main, ac.signal), 600, "cc");
      ac.abort();
      expect(nodes.at(-1)).toMatchObject({ status: "completed", currentActivity: null, parentNodeId: "pp" });
    });
  });
});
