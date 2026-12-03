import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runHookCore } from "../src/approval/hook.js";
import { SubagentTailer } from "../src/chat/subagentTailer.js";
import { startEngineRelaySocket } from "../src/hub/engineRelaySocket.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import type { SubagentNode } from "../src/protocol.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";
import { canListenUnixSocket, tempSocketPath } from "./socketHelpers.js";

const fixtures = fileURLToPath(new URL("./fixtures/claude-workflow-agent-stop-2.1.333/", import.meta.url));
const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function readRows(file: string): string[] {
  return fs.readFileSync(file, "utf8").trimEnd().split("\n");
}

function writeRows(file: string, rows: string[], end: number): void {
  fs.writeFileSync(file, rows.slice(0, end).join("\n") + "\n");
}

function stage(source: "taskstop" | "tui") {
  const dir = makeTempDir("workflow-agent-stop");
  temporaryDirs.push(dir);
  const recording = path.join(fixtures, source);
  const main = path.join(dir, "session.jsonl");
  const mainRows = readRows(path.join(recording, "session.jsonl"));
  const workflows = path.join("session", "subagents", "workflows");
  const run = fs.readdirSync(path.join(recording, workflows))[0]!;
  const recordedRun = path.join(recording, workflows, run);
  const dirForRun = path.join(dir, workflows, run);
  fs.mkdirSync(dirForRun, { recursive: true });
  const journalRows = readRows(path.join(recordedRun, "journal.jsonl"));
  const journal = path.join(dirForRun, "journal.jsonl");
  const stoppedId = JSON.parse(journalRows[3]!).agentId as string;
  const siblingId = JSON.parse(journalRows[4]!).agentId as string;
  const stopped = path.join(dirForRun, `agent-${stoppedId}.jsonl`);
  const sibling = path.join(dirForRun, `agent-${siblingId}.jsonl`);
  const stoppedRows = readRows(path.join(recordedRun, path.basename(stopped)));
  const siblingRows = readRows(path.join(recordedRun, path.basename(sibling)));
  for (const id of [stoppedId, siblingId]) {
    const meta = `agent-${id}.meta.json`;
    fs.copyFileSync(path.join(recordedRun, meta), path.join(dirForRun, meta));
  }
  writeRows(main, mainRows, 4);
  writeRows(journal, journalRows, 3);
  writeRows(stopped, stoppedRows, 3);
  writeRows(sibling, siblingRows, 3);
  return {
    main, stoppedId, siblingId,
    appendStopAck: (label?: string) => {
      const rows = mainRows.slice(4, 9);
      if (label !== undefined) {
        const ack = JSON.parse(rows.at(-1)!);
        ack.toolUseResult.command = label;
        const result = JSON.parse(ack.message.content[0].content);
        result.command = label;
        ack.message.content[0].content = JSON.stringify(result);
        rows[rows.length - 1] = JSON.stringify(ack);
      }
      fs.appendFileSync(main, rows.join("\n") + "\n");
    },
    appendStopJournal: () => fs.appendFileSync(journal, journalRows[3] + "\n"),
    appendInterruption: () => fs.appendFileSync(stopped, stoppedRows.slice(3).join("\n") + "\n"),
    appendUserTextMatchingInterruption: () => {
      const row = JSON.parse(stoppedRows.at(-1)!);
      row.rowSource = "recorded";
      fs.appendFileSync(stopped, JSON.stringify(row) + "\n");
    },
    appendSiblingResult: () => {
      fs.appendFileSync(sibling, siblingRows.slice(3).join("\n") + "\n");
      fs.appendFileSync(journal, journalRows[4] + "\n");
    },
  };
}

describe("Claude Code 2.1.333 workflow の個別停止", () => {
  test.each(["taskstop", "tui"] as const)("%s: 停止した 1 体だけ完了し、もう 1 体は走り続ける", async (source) => {
    const fixture = stage(source);
    const tailer = new SubagentTailer({
      pollIntervalMs: 5, codexExecLinker: null, probeSessionAlive: async () => true,
    });
    const stream = tailer.streamSession(fixture.main, AbortSignal.timeout(3_000));
    const nextNode = async (): Promise<SubagentNode> => {
      const { value } = await stream.next();
      if (value?.type !== "subagent_node") throw new Error("サブエージェントの更新が届きませんでした");
      return value.node;
    };
    try {
      const running = [await nextNode(), await nextNode()];
      expect(running).toEqual(expect.arrayContaining([fixture.stoppedId, fixture.siblingId].map((nodeId) =>
        expect.objectContaining({ nodeId, agentType: "workflow-subagent", parentNodeId: "root", status: "running",
          currentActivity: expect.stringContaining("Bash:") }))));
      expect(tailer.jsonlPath(fixture.stoppedId)).toMatch(/workflows\/wf_.+\/agent-.+\.jsonl$/);

      if (source === "taskstop") {
        fixture.appendStopAck();
        fixture.appendInterruption();
      }
      fixture.appendStopJournal();
      // TUI の journal と子 transcript が別の巡回に届いても、先にエラーを出さない。
      const writeInterruption = source === "tui" ? setTimeout(fixture.appendInterruption, 30) : undefined;
      try {
        expect(await nextNode()).toMatchObject({ nodeId: fixture.stoppedId, status: "completed", currentActivity: null });
      } finally {
        clearTimeout(writeInterruption);
      }

      // Claude が続いている子の結果を journal に書けば、親の workflow 完了通知より先にそれも完了する。
      fixture.appendSiblingResult();
      expect(await nextNode()).toMatchObject({ nodeId: fixture.siblingId, status: "completed", currentActivity: null });
    } finally {
      await stream.return();
    }
  });

  test("TaskStop の構造化 ack から、子の中断記録が書かれる前にも停止を表示する", async () => {
    const fixture = stage("taskstop");
    fixture.appendStopAck("別の表示名");
    const tailer = new SubagentTailer({
      tailIndefinitely: false, codexExecLinker: null, probeSessionAlive: async () => true,
    });
    const nodes = [];
    for await (const event of tailer.streamSession(fixture.main)) {
      if (event.type === "subagent_node") nodes.push(event.node);
    }
    expect(nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: fixture.stoppedId, status: "completed" }),
      expect.objectContaining({ nodeId: fixture.siblingId, status: "running" }),
    ]));
  });

  test("利用者の本文が中断文言と同じでも、CLI の中断記録が無い failed はエラーになる", async () => {
    const fixture = stage("tui");
    fixture.appendUserTextMatchingInterruption();
    fixture.appendStopJournal();
    const tailer = new SubagentTailer({
      tailIndefinitely: false, codexExecLinker: null, probeSessionAlive: async () => true,
    });
    const nodes = [];
    for await (const event of tailer.streamSession(fixture.main)) {
      if (event.type === "subagent_node") nodes.push(event.node);
    }
    expect(nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: fixture.stoppedId, status: "error" }),
      expect.objectContaining({ nodeId: fixture.siblingId, status: "running" }),
    ]));
  });

  test("会話一覧では停止 hook と購読が無くても 2 件から 1 件に減り、子の完了で 0 件になる", async () => {
    if (!(await canListenUnixSocket())) return;
    const fixture = stage("taskstop");
    const hub = new SessionHub({
      metadataStore: makeTempStore(),
      heartbeatDir: path.dirname(fixture.main),
      runner: async () => ok(""),
      timeoutSeconds: 1_800,
    });
    const received: number[] = [];
    hub.registerClient({}, (line) => {
      const event = decodeHubServerLine(line);
      if (event?.type === "session_agents") received.push(event.items[0]!.running);
    });
    const relay = await startEngineRelaySocket({
      socketPath: tempSocketPath("workflow-journal"),
      onMessage: (message) => hub.handleRelayMessage(message),
    });
    if (relay === null) throw new Error("relay socket が開けませんでした");
    try {
      const starts = readRows(path.join(fixtures, "taskstop", "hooks.jsonl"))
        .map((line) => JSON.parse(line))
        .filter((row) => row.hook_event_name === "SubagentStart");
      for (const start of starts) {
        await runHookCore({
          stdinData: Buffer.from(JSON.stringify({ ...start, transcript_path: fixture.main })),
          socketPath: null, deadlineSeconds: 1, session: "workflow", engineRelaySocketPath: relay.socketPath,
        });
      }
      await vi.waitFor(() => expect(received).toEqual([1, 2]));
      fixture.appendStopJournal();
      await vi.waitFor(() => expect(received).toEqual([1, 2, 1]), { timeout: 2_000 });
      expect(hub.runningAgentCounts).toEqual([{ session: "workflow", running: 1 }]);
      fixture.appendSiblingResult();
      await vi.waitFor(() => expect(received).toEqual([1, 2, 1, 0]), { timeout: 2_000 });
      expect(hub.runningAgentCounts).toEqual([]);
    } finally {
      hub.close();
      await relay.close();
    }
  });
});
