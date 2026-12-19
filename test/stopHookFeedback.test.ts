// stopHookFeedback.test.ts — 確認カードの念押しで Stop フックが止めたときの会話ログの行（review-cards 15.3）
// 止めた行（`Stop hook feedback:` の isMeta の user 行・hook_blocking_error の attachment・stop_hook_summary）と、
// 始めの指示（hook_additional_context の attachment）は、利用者の発話・新しいターンの始まりに数えず、吹き出しにも出さない。
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { findTrailingUserPromptText, TranscriptTailer } from "../src/chat/transcriptTailer.js";
import { utteranceDigest } from "../src/hub/chatDeliveryLog.js";
import { readOpsClaudeTurn } from "../src/ops/chatProgress.js";
import { scanTranscriptTail } from "../src/sessions/claudeSessionStore.js";
import { isStopHookFeedbackRecord } from "../src/shared/stopHookFeedback.js";

const promptId = "5d2e8f1a-3b4c-4d6e-9f0a-1b2c3d4e5f60";
const reason = "確認カードがオンです。このターンでファイルを変えましたが、確認カードが出ていません。";

function at(second: number): string {
  return new Date(Date.UTC(2026, 11, 19, 10, 0, second)).toISOString();
}

/** Claude Code 2.1.353（`claude -p`）で確かめた形。 */
function transcript(): string[] {
  return [
    JSON.stringify({ type: "user", uuid: "u1", promptId, timestamp: at(0), message: { role: "user", content: "ボタンの色を直して" } }),
    JSON.stringify({ type: "attachment", uuid: "h1", timestamp: at(0), attachment: {
      type: "hook_additional_context", content: ["Tailii の確認カードがオンです。"], hookName: "UserPromptSubmit",
      hookEvent: "UserPromptSubmit", toolUseID: "hook-1",
    } }),
    JSON.stringify({ type: "assistant", uuid: "a1", timestamp: at(5),
      message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "直しました" }] } }),
    JSON.stringify({ type: "user", uuid: "m1", isMeta: true, promptId, timestamp: at(6),
      message: { role: "user", content: `Stop hook feedback:\n${reason}` } }),
    JSON.stringify({ type: "attachment", uuid: "b1", timestamp: at(6), attachment: {
      type: "hook_blocking_error", hookName: "Stop", hookEvent: "Stop",
      blockingError: { blockingError: reason, command: "tailii-host hook --session s-room" },
    } }),
    JSON.stringify({ type: "system", subtype: "stop_hook_summary", uuid: "s1", timestamp: at(6), level: "warning",
      content: "Stop hook prevented continuation", hookCount: 1, hookErrors: [reason], preventedContinuation: true }),
    JSON.stringify({ type: "assistant", uuid: "a2", timestamp: at(9),
      message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "確認カードを出しました" }] } }),
  ];
}

function withTranscript<T>(lines: string[], body: (file: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-stop-hook-"));
  const file = path.join(dir, "s.jsonl");
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return Promise.resolve(body(file)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe("Stop フックが止めた行", () => {
  it("isMeta の user 行で本文が Stop hook feedback: から始まるものだけを見分ける", () => {
    expect(isStopHookFeedbackRecord({ type: "user", isMeta: true, message: { content: `Stop hook feedback:\n${reason}` } })).toBe(true);
    expect(isStopHookFeedbackRecord({ type: "user", isMeta: true,
      message: { content: [{ type: "text", text: "Stop hook feedback:\nx" }] } })).toBe(true);
    // 利用者が同じ文を打った発話（isMeta が無い）・本文の途中の言及は違う。
    expect(isStopHookFeedbackRecord({ type: "user", message: { content: "Stop hook feedback: x" } })).toBe(false);
    expect(isStopHookFeedbackRecord({ type: "user", isMeta: true, message: { content: "見て Stop hook feedback:" } })).toBe(false);
    expect(isStopHookFeedbackRecord({ type: "assistant", isMeta: true, message: { content: "Stop hook feedback:" } })).toBe(false);
  });

  it("会話画面には発話と応答だけを流し、止めた行で新しいターンを始めない", async () => {
    await withTranscript(transcript(), async (file) => {
      const tailer = new TranscriptTailer({ tailDeadlineMs: 200, pollIntervalMs: 10 });
      const events: { kind: string; atMs: number }[] = [];
      tailer.setTurnLifecycleObserver((event) => events.push(event));
      const out: [string, string][] = [];
      for await (const message of tailer.streamTranscript(file)) {
        if (message.type === "chat_output" && !message.streamId.startsWith("pc:")) out.push([message.role, message.text]);
      }
      expect(out).toEqual([
        ["user", "ボタンの色を直して"],
        ["assistant", "直しました"],
        ["assistant", "確認カードを出しました"],
      ]);
      expect(events.filter((event) => event.kind === "turn_start").map((event) => event.atMs)).toEqual([Date.parse(at(0))]);
    });
  });

  it("入力欄の残りの照合・一覧のプレビュー・ops chat の返答は止めた行を発話に数えない", async () => {
    await withTranscript(transcript(), (file) => {
      expect(findTrailingUserPromptText(file)).toBe("ボタンの色を直して");
      expect(scanTranscriptTail(file).lastMessage).toBe("確認カードを出しました");
      const turn = readOpsClaudeTurn(file, {
        session: "s-room", conversationId: "c1", cwd: path.dirname(file), clientMessageId: "m1", agent: "claude", route: "terminal",
        startedAt: Date.parse(at(0)) - 1_000, boot: "b1", textHash: utteranceDigest("ボタンの色を直して"),
      });
      expect(turn).toMatchObject({ turnId: "u1", reply: "直しました\n\n確認カードを出しました", superseded: false });
    });
  });
});
