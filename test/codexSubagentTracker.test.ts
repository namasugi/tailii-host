// codexSubagentTracker.test.ts — Codex の subAgentActivity の kind とノード状態
import { describe, expect, it } from "vitest";
import { CodexSubagentTracker } from "../src/codex/codexSubagentTracker.js";

const activity = (kind: string, id = `activity-${kind}`): Record<string, unknown> => ({
  id, type: "subAgentActivity", kind, agentThreadId: "child", agentPath: "/root/investigate",
});

describe("CodexSubagentTracker: subAgentActivity の kind", () => {
  it("completed（子の turn が終わった）は完了にし、続きの依頼（interacted）でまた動き出す", () => {
    const tracker = new CodexSubagentTracker("root");
    expect(tracker.ingestItem(activity("started"), 1)[0]?.status).toBe("running");
    expect(tracker.ingestItem(activity("completed"), 2)[0]?.status).toBe("completed");
    // 同じ子へ親が続きの依頼を送る（Codex は子を使い回す）。
    expect(tracker.ingestItem(activity("interacted", "followup-1"), 3)[0]?.status).toBe("running");
    expect(tracker.ingestItem(activity("completed", "done-2"), 4)[0]?.status).toBe("completed");
  });

  it("子 thread の status が idle になった後に completed が届いても実行中へ戻さない", () => {
    const tracker = new CodexSubagentTracker("root");
    tracker.ingestItem(activity("started"), 1);
    expect(tracker.ingestThreadStatus("child", { type: "idle" }, 2)[0]?.status).toBe("completed");
    // 状態が変わらないので更新は出ない（＝完了のまま）。
    expect(tracker.ingestItem(activity("completed"), 3)).toEqual([]);
  });

  it("エラーで終わった子は、終わりの通知でエラーを消さない", () => {
    const tracker = new CodexSubagentTracker("root");
    tracker.ingestItem(activity("started"), 1);
    expect(tracker.ingestThreadStatus("child", { type: "systemError" }, 2)[0]?.status).toBe("error");
    expect(tracker.ingestItem(activity("completed"), 3)).toEqual([]);
    expect(tracker.ingestItem(activity("interrupted"), 4)).toEqual([]);
  });
});

describe("CodexSubagentTracker: この会話の木の外の thread を取り込まない", () => {
  const spawn = (child: string, id = `spawn-${child}`): Record<string, unknown> => ({
    id, type: "collabAgentToolCall", tool: "spawnAgent", senderThreadId: "root",
    receiverThreadIds: [child], status: "inProgress", prompt: "調べる",
  });

  it("別の会話の子 thread に書かれた「親とやり取りした」の記録から、その会話の root をノードにしない", () => {
    const tracker = new CodexSubagentTracker("root");
    // 別の会話（root は other-root）の子 other-child の item が、この接続にも届いた。
    const foreign = {
      id: "foreign-1", type: "subAgentActivity", kind: "interacted",
      agentThreadId: "other-root", agentPath: "/root",
    };
    expect(tracker.ingestItem(foreign, 1, "other-child")).toEqual([]);
    expect(tracker.has("other-root")).toBe(false);
  });

  it("子 thread の「親（root や途中の親）とやり取りした」の記録は新しいノードにも実行中にもしない", () => {
    const tracker = new CodexSubagentTracker("root");
    tracker.ingestItem(spawn("child"), 1);
    tracker.ingestThreadStarted({ id: "grandchild", parentThreadId: "child", status: { type: "active" } }, 2);
    expect(tracker.ingestThreadStatus("child", { type: "idle" }, 3)[0]?.status).toBe("completed");
    // 孫が親（child）とやり取りした記録は child を実行中へ戻さない。
    expect(tracker.ingestItem({
      id: "gc-1", type: "subAgentActivity", kind: "interacted", agentThreadId: "child", agentPath: "/root/child",
    }, 4, "grandchild")).toEqual([]);
    // 子が root とやり取りした記録も捨てる（root は元から除く）。
    expect(tracker.ingestItem({
      id: "c-1", type: "subAgentActivity", kind: "interacted", agentThreadId: "root", agentPath: "/root",
    }, 5, "child")).toEqual([]);
  });

  it("孫からの停止を既知の親 worker に反映し、木の外の thread と root は取り込まない", () => {
    const tracker = new CodexSubagentTracker("root");
    tracker.ingestItem(spawn("child"), 1);
    tracker.ingestThreadStarted({ id: "grandchild", parentThreadId: "child", status: { type: "active" } }, 2);
    const stop = (nodeId: string) => ({
      ...activity("interrupted", `stop-${nodeId}`), agentThreadId: nodeId,
    });

    expect(tracker.ingestItem(stop("child"), 3, "foreign-caller")).toEqual([]);
    expect(tracker.ingestItem(stop("unknown"), 4, "grandchild")).toEqual([]);
    expect(tracker.has("unknown")).toBe(false);
    expect(tracker.ingestItem(stop("root"), 5, "grandchild")).toEqual([]);
    expect(tracker.ingestItem(stop("child"), 6, "grandchild")).toEqual([expect.objectContaining({
      nodeId: "child", parentNodeId: "root", status: "completed", toolUseId: "spawn-child",
    })]);
  });

  it("子 thread が自分の子を作った記録は、その子のノードとして親付きで取り込む", () => {
    const tracker = new CodexSubagentTracker("root");
    tracker.ingestItem(spawn("child"), 1);
    const nodes = tracker.ingestItem({
      id: "gc-started", type: "subAgentActivity", kind: "started", agentThreadId: "grandchild", agentPath: "/root/child/gc",
    }, 2, "child");
    expect(nodes[0]?.nodeId).toBe("grandchild");
    expect(nodes[0]?.parentNodeId).toBe("child");
    expect(tracker.has("grandchild")).toBe(true);
  });

  it("木の外の thread の collab item・親が木の外の thread/started は取り込まない", () => {
    const tracker = new CodexSubagentTracker("root");
    expect(tracker.ingestItem({ ...spawn("x"), senderThreadId: "other-root" }, 1, "other-root")).toEqual([]);
    expect(tracker.ingestItem({ ...spawn("y"), senderThreadId: "other-root" }, 2)).toEqual([]);
    expect(tracker.ingestThreadStarted({ id: "z", parentThreadId: "other-root" }, 3)).toEqual([]);
    expect(tracker.has("x") || tracker.has("y") || tracker.has("z")).toBe(false);
    // この会話の root からの spawn はこれまでどおり取り込む。
    expect(tracker.ingestItem(spawn("child"), 4)[0]?.status).toBe("running");
    expect(tracker.has("child")).toBe(true);
    expect(tracker.has("root")).toBe(false);
  });
});
