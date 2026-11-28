import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { ChatInjectionDeferredError, opsComposerMode } from "../src/backend/tmux.js";
import { utteranceDigest } from "../src/hub/chatDeliveryLog.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { readOpsClaudeTurn, readOpsCodexActiveTurn, readOpsCodexTurn, type OpsChatAnchor } from "../src/ops/chatProgress.js";
import { opsTerminalPromptSafe } from "../src/ops/chatSafety.js";
import { makeTempDir, makeTempStore, ok } from "./helpers.js";

const session = "s-ops-test";
const conversationId = "56a2fd29-1f16-422b-97d8-59982442a670";
const clientMessageId = "ops-" + "1".repeat(64);
const startedAt = 1_720_000_000_000;
const text = "同じ本文";
const timestamp = (delta: number): string => new Date(startedAt + delta).toISOString();
const user = (delta: number, uuid: string, content = text) => ({
  type: "user", timestamp: timestamp(delta), uuid, message: { role: "user", content },
});
const assistant = (delta: number, content: string) => ({
  type: "assistant", timestamp: timestamp(delta), message: { role: "assistant", content },
});
const rows = (file: string, ...records: unknown[]): void => {
  fs.appendFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
};

function makeAnchor(cwd: string): OpsChatAnchor {
  return { session, conversationId, cwd, clientMessageId, agent: "claude", route: "terminal", boot: "test",
    startedAt, textHash: utteranceDigest(text) };
}

describe("通常 CLI の会話", () => {
  test("制御入力とキーバインドを拒否し、通常の本文に含まれるコマンド名は保つ", () => {
    for (const text of [" /model", "\u200b/model", "!echo x", "hello\u001b", "abc\u0003", "␣\u001b[200~x"]) {
      expect(opsTerminalPromptSafe(text)).toBe(false);
    }
    expect(opsTerminalPromptSafe("操作例は /model です。")).toBe(true);
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/idle.ansi", import.meta.url), "utf8"))).toBe("default");
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/approval-dialog.ansi", import.meta.url), "utf8"))).toBeNull();
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/shell-mode.ansi", import.meta.url), "utf8"))).toBeNull();
    expect(opsComposerMode(fs.readFileSync(new URL("./fixtures/pane/queued-herdr-2.1.327.ansi", import.meta.url), "utf8"))).toBeNull();
  });

  test("同じ発話が次のターンで再度送られても、依頼ごとの返答を分ける", () => {
    const cwd = makeTempDir("ops-chat-transcript");
    const file = path.join(cwd, "chat.jsonl");
    rows(file, user(1, "first"), assistant(10, "最初の返答"),
      { type: "system", subtype: "turn_duration", timestamp: timestamp(11) },
      user(20, "second"), assistant(21, "次の返答"));
    expect(readOpsClaudeTurn(file, makeAnchor(cwd))).toMatchObject({ turnId: "first", reply: "最初の返答", outcome: "completed" });
    expect(readOpsClaudeTurn(file, { ...makeAnchor(cwd), startedAt: startedAt + 19 })).toMatchObject({ turnId: "second", reply: "次の返答" });
    expect(readOpsClaudeTurn(file, { ...makeAnchor(cwd), textHash: utteranceDigest("別の本文") })).toMatchObject({ reply: null, superseded: true });
  });

  test("Codex の返答と中断は同じ turn_id に結び付ける", () => {
    const cwd = makeTempDir("ops-chat-rollout");
    const file = path.join(cwd, "rollout.jsonl");
    const event = (delta: number, payload: unknown) => ({ type: "event_msg", timestamp: timestamp(delta), payload });
    rows(file, event(1, { type: "task_started", turn_id: "one" }),
      event(2, { type: "item_completed", turn_id: "one", item: { type: "UserMessage", client_id: clientMessageId } }),
      event(3, { type: "agent_message", turn_id: "one", message: "ひとつ目" }),
      event(4, { type: "turn_aborted", turn_id: "one" }),
      event(5, { type: "task_started", turn_id: "two" }),
      event(6, { type: "agent_message", turn_id: "two", message: "ふたつ目" }));
    expect(readOpsCodexActiveTurn(file)).toBe("two");
    expect(readOpsCodexTurn(file, { ...makeAnchor(cwd), agent: "codex" }))
      .toMatchObject({ turnId: "one", reply: "ひとつ目", outcome: "interrupted" });
  });

  test("確定した返答は会話ログが消えても依頼 ID から読める", async () => {
    const cwd = makeTempDir("ops-chat-reply");
    const transcript = path.join(cwd, "chat.jsonl");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: session, cwd, claudeSessionId: conversationId, createdAt: 1 });
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("ops-chat-heartbeat"), metadataStore, timeoutSeconds: 1_800,
      nowMs: () => startedAt, transcriptPathFor: () => transcript,
      chatInjector: async (_text, _session, context) => context.opsBeforeSubmit?.(),
    });
    const receipt = await hub.submitOpsChat(makeAnchor(cwd), text, undefined);
    expect(receipt.status).toBe("accepted");
    rows(transcript, user(1, "prompt"), assistant(20, "照合した返答"));
    hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit",
      atMs: startedAt + 2, promptDigest: utteranceDigest(text) });
    hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: startedAt + 21 });
    fs.unlinkSync(transcript);
    expect(await hub.opsChatStatus(receipt)).toMatchObject({ status: "turn_completed", turnId: "prompt", reply: "照合した返答" });
    hub.close();
  });

  test("事前照合後に次のターンが始まったら中断キーを送らない", async () => {
    const cwd = makeTempDir("ops-chat-interrupt");
    const metadataStore = makeTempStore();
    metadataStore.put({ name: session, cwd, claudeSessionId: conversationId, createdAt: 1 });
    const sent = vi.fn();
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: makeTempDir("ops-interrupt-heartbeat"), metadataStore, timeoutSeconds: 1_800,
      opsTerminalInterrupt: async (_session, valid) => {
        hub.handleRelayMessage({ type: "session_processing", session, state: "done", event: "Stop", atMs: startedAt + 2 });
        hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit", atMs: startedAt + 3 });
        if (!valid()) throw new ChatInjectionDeferredError();
        sent();
      },
    });
    hub.handleRelayMessage({ type: "session_processing", session, state: "active", event: "UserPromptSubmit", atMs: startedAt + 1 });
    const turn = hub.opsInterruptTarget(session, conversationId);
    expect(await turn?.apply()).toMatchObject({ status: "target_changed" });
    expect(sent).not.toHaveBeenCalled();
    hub.close();
  });
});
