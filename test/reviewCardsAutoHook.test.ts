// reviewCardsAutoHook.test.ts — 確認カードを自動で出すスイッチのフック側（review-cards 15.3）
// フックは hub に聞いた答えを写すだけ: 始めは additionalContext、終わりは decision: block（完了を送らない）。
// hub に聞けない・時間内に返らないときは今と同じく無出力で通す。
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { runHookCore } from "../src/approval/hook.js";
import { startEngineRelaySocket, type EngineRelayMessage } from "../src/hub/engineRelaySocket.js";
import { ReviewAutoSettings } from "../src/reviewCards/auto.js";
import { readHeartbeat } from "../src/sessions/heartbeat.js";
import { canListenUnixSocket, tempSocketPath } from "./socketHelpers.js";

interface FakeHub {
  path: string;
  requests: Record<string, unknown>[];
  /** 受けた接続の数（問い合わせを送らなかった接続も数える）。 */
  connections: () => number;
  close(): Promise<void>;
}

/** hub.sock の代わり。`reply` が undefined を返す問い合わせには答えない（時間切れの確認）。 */
async function fakeHub(
  reply: (request: Record<string, unknown>) => Record<string, unknown> | undefined, timeline?: string[],
): Promise<FakeHub> {
  const socketPath = tempSocketPath(`auto-hub-${randomUUID().slice(0, 8)}`);
  fs.rmSync(socketPath, { force: true });
  const requests: Record<string, unknown>[] = [];
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
      requests.push(request);
      timeline?.push(`hub:${String(request.event)}`);
      const fields = reply(request);
      if (fields !== undefined) socket.write(JSON.stringify({ type: "review_auto_hook_result", v: 1, id: request.id, ...fields }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    path: socketPath, requests, connections: () => connections,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => { fs.rmSync(socketPath, { force: true }); resolve(); });
    }),
  };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function relay(timeline?: string[]): Promise<{ path: string; messages: EngineRelayMessage<true>[] }> {
  const relayPath = tempSocketPath(`auto-relay-${randomUUID().slice(0, 8)}`);
  const messages: EngineRelayMessage<true>[] = [];
  const server = await startEngineRelaySocket({ socketPath: relayPath, onMessage: (message) => {
    messages.push(message);
    if (message.type === "session_processing") timeline?.push(`relay:${message.state}`);
  } });
  cleanups.push(() => server?.close());
  return { path: relayPath, messages };
}

/** スイッチの保存先。`on` なら、どれかの会話をオンにしておく（フックは 1 件でもオンなら hub に聞く）。 */
function autoRoot(on: boolean): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-auto-root-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (on) new ReviewAutoSettings(dir).set("0f1e2d3c-4b5a-4968-8776-655443322110", true);
  return dir;
}

function heartbeatDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tailii-auto-beat-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 80));
}

const sessionId = "9a1c7e2b-3d4f-4a5b-8c6d-7e8f9a0b1c2d";
const promptId = "2b7d4e1a-5c3f-4e8a-9b6d-1f0a2c3e4d5b";

describe("確認カードの自動: フックの出力", () => {
  it("UserPromptSubmit は hub の指示を additionalContext で返し、発話の事実だけを渡す", async () => {
    if (!(await canListenUnixSocket())) return;
    const hub = await fakeHub(() => ({ context: "確認カードの指示" }));
    cleanups.push(() => hub.close());
    const r = await relay();
    const result = await runHookCore({
      stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt_id: promptId, prompt: "  直して" })),
      socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path, reviewAutoSocketPath: hub.path, reviewAutoRoot: autoRoot(true),
    });
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "確認カードの指示" },
    });
    // 本文は送らない（`/` で始まるかだけ）。
    expect(hub.requests).toEqual([{
      type: "review_auto_hook", v: 1, id: expect.any(String), event: "UserPromptSubmit", session: "s-room",
      conversationId: sessionId, promptId, slash: false,
    }]);
    await settle();
    expect(r.messages).toMatchObject([{ type: "session_processing", session: "s-room", state: "active", event: "UserPromptSubmit" }]);

    const quiet = await fakeHub(() => ({}));
    cleanups.push(() => quiet.close());
    const slash = await runHookCore({
      stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "/model" })),
      socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: null, reviewAutoSocketPath: quiet.path, reviewAutoRoot: autoRoot(true),
    });
    expect(slash.stdout).toBe("");
    expect(quiet.requests).toMatchObject([{ event: "UserPromptSubmit", slash: true }]);
  });

  it("Stop で hub が念押しを返したら止め、hub へ完了を送らず heartbeat も idle にしない", async () => {
    if (!(await canListenUnixSocket())) return;
    const hub = await fakeHub((request) => request.stopHookActive === false ? { block: "念押しの文" } : {});
    cleanups.push(() => hub.close());
    const r = await relay();
    const beats = heartbeatDir();
    const stop = (active: boolean) => runHookCore({
      stdinData: Buffer.from(JSON.stringify({
        hook_event_name: "Stop", session_id: sessionId, prompt_id: promptId, stop_hook_active: active, last_assistant_message: "直しました",
      })),
      socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path, reviewAutoSocketPath: hub.path, reviewAutoRoot: autoRoot(true),
      heartbeatDir: beats,
    });
    const blocked = await stop(false);
    expect(JSON.parse(blocked.stdout)).toEqual({ decision: "block", reason: "念押しの文" });
    await settle();
    expect(r.messages).toEqual([]);
    expect(readHeartbeat(beats, "s-room")).toBeNull();
    expect(hub.requests.at(-1)).toMatchObject({ event: "Stop", session: "s-room", conversationId: sessionId, promptId, stopHookActive: false });

    // 念押しで続いたあとの終わり（stop_hook_active）は hub が通し、ここで初めて完了を送る。
    const finished = await stop(true);
    expect(finished.stdout).toBe("");
    expect(hub.requests.at(-1)).toMatchObject({ event: "Stop", stopHookActive: true });
    await settle();
    expect(r.messages).toMatchObject([{ type: "session_processing", session: "s-room", state: "done", event: "Stop", promptId }]);
    expect(readHeartbeat(beats, "s-room")).toMatchObject({ state: "idle", event: "Stop" });
  });

  it("hub が居ない・時間内に返らないときは今と同じく無出力で完了を送る", async () => {
    if (!(await canListenUnixSocket())) return;
    const silent = await fakeHub(() => undefined);
    cleanups.push(() => silent.close());
    for (const socketPath of [tempSocketPath(`auto-missing-${randomUUID().slice(0, 8)}`), silent.path]) {
      const r = await relay();
      const started = Date.now();
      for (const event of ["UserPromptSubmit", "Stop"]) {
        const result = await runHookCore({
          stdinData: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: sessionId, prompt_id: promptId, prompt: "直して" })),
          socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path,
          reviewAutoSocketPath: socketPath, reviewAutoRoot: autoRoot(true), reviewAutoTimeoutMs: 150,
        });
        expect(result).toEqual({ exitCode: 0, stdout: "" });
      }
      expect(Date.now() - started).toBeLessThan(2_000);
      await settle();
      expect(r.messages.map((message) => message.type === "session_processing" ? [message.state, message.event] : [])).toEqual([
        ["active", "UserPromptSubmit"], ["done", "Stop"],
      ]);
    }
    expect(silent.requests).toHaveLength(2);
  });

  it("会話名の無いフック・socket の指定の無いフックは hub に聞かない", async () => {
    if (!(await canListenUnixSocket())) return;
    const hub = await fakeHub(() => ({ context: "x" }));
    cleanups.push(() => hub.close());
    const unnamed = await runHookCore({
      stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId })),
      socketPath: null, deadlineSeconds: 1, engineRelaySocketPath: null, reviewAutoSocketPath: hub.path, reviewAutoRoot: autoRoot(true),
    });
    const unset = await runHookCore({
      stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId })),
      socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: null,
    });
    expect([unnamed.stdout, unset.stdout]).toEqual(["", ""]);
    expect(hub.requests).toEqual([]);
  });

  it("オンの会話が 1 件も無ければ hub へつながず、今までどおり無出力で完了を送る", async () => {
    if (!(await canListenUnixSocket())) return;
    const hub = await fakeHub(() => ({ context: "x", block: "y" }));
    cleanups.push(() => hub.close());
    const r = await relay();
    for (const root of [autoRoot(false), path.join(os.tmpdir(), `tailii-auto-missing-${randomUUID()}`)]) {
      for (const event of ["UserPromptSubmit", "Stop"]) {
        const result = await runHookCore({
          stdinData: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: sessionId, prompt_id: promptId, prompt: "直して" })),
          socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path,
          reviewAutoSocketPath: hub.path, reviewAutoRoot: root,
        });
        expect(result).toEqual({ exitCode: 0, stdout: "" });
      }
    }
    await settle();
    expect(hub.connections()).toBe(0);
    expect(r.messages.filter((message) => message.type === "session_processing" && message.state === "done")).toHaveLength(2);
  });

  it("UserPromptSubmit は処理開始を知らせてから hub に聞き、Stop は聞いてから完了を知らせる", async () => {
    if (!(await canListenUnixSocket())) return;
    const timeline: string[] = [];
    const hub = await fakeHub(() => ({}), timeline);
    cleanups.push(() => hub.close());
    const r = await relay(timeline);
    const root = autoRoot(true);
    for (const event of ["UserPromptSubmit", "Stop"]) {
      await runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: sessionId, prompt_id: promptId, prompt: "直して" })),
        socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path,
        reviewAutoSocketPath: hub.path, reviewAutoRoot: root,
      });
      await settle();
    }
    expect(timeline).toEqual(["relay:active", "hub:UserPromptSubmit", "hub:Stop", "relay:done"]);
  });

  it("添付の絶対パスで始まる発話はスラッシュコマンドとして送らない", async () => {
    if (!(await canListenUnixSocket())) return;
    const hub = await fakeHub(() => ({}));
    cleanups.push(() => hub.close());
    const root = autoRoot(true);
    for (const prompt of ["/Users/someone/shot.png ここを直して", "/code-review"]) {
      await runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt })),
        socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: null,
        reviewAutoSocketPath: hub.path, reviewAutoRoot: root,
      });
    }
    expect(hub.requests.map((request) => request.slash)).toEqual([false, true]);
  });

  it("agent_id 付きの Stop の完了の知らせに subagent を付け、本体の Stop には付けない", async () => {
    if (!(await canListenUnixSocket())) return;
    const r = await relay();
    for (const agent of [{ agent_id: "fork-1" }, { agent_id: "helper", agent_type: "Explore" }, {}]) {
      await runHookCore({
        stdinData: Buffer.from(JSON.stringify({ hook_event_name: "Stop", session_id: sessionId, prompt_id: promptId, ...agent })),
        socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path,
      });
    }
    await settle();
    expect(r.messages.map((message) => message.type === "session_processing" ? [message.event, message.subagent === true] : []))
      .toEqual([["Stop", true], ["Stop", true], ["Stop", false]]);
    // 「サブエージェントの最後に見た時刻」の agentId の意味は変えない（終わりの知らせには載せない）。
    expect(r.messages.every((message) => message.type !== "session_processing" || message.agentId === undefined)).toBe(true);
  });

  it("PostToolUse はファイルを変えるツール（サブエージェントの中も）にだけ editedFiles を付ける", async () => {
    if (!(await canListenUnixSocket())) return;
    const r = await relay();
    const post = (toolName: string, agent: Record<string, string> = {}) => runHookCore({
      stdinData: Buffer.from(JSON.stringify({
        hook_event_name: "PostToolUse", session_id: sessionId, tool_name: toolName, tool_input: {}, tool_use_id: randomUUID(), ...agent,
      })),
      socketPath: null, deadlineSeconds: 1, session: "s-room", engineRelaySocketPath: r.path, usePermissionRequest: true,
    });
    for (const tool of ["Edit", "Write", "NotebookEdit", "Bash", "Read"]) await post(tool);
    await post("Edit", { agent_id: "helper", agent_type: "Explore" });
    await settle();
    expect(r.messages.map((message) => message.type === "session_processing" ? message.editedFiles === true : null))
      .toEqual([true, true, true, false, false, true]);
    expect(r.messages.at(-1)).toMatchObject({ agentId: "helper", editedFiles: true });
  });
});
