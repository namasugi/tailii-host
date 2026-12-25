import { describe, expect, test } from "vitest";
import {
  decodeHubClientLine,
  decodeHubServerLine,
  encodeHubMessage,
  type HubClientMessage,
  type HubServerMessage,
} from "../src/hub/hubProtocol.js";
import { encodeControlMessage } from "../src/protocol.js";
import { NdjsonLineSplitter } from "../src/shared/lineSplitter.js";

describe("hubProtocol hello compatibility", () => {
  test("新しい Hub だけが Codex thread の作成を担当し、選択した起動時設定を受け渡す", () => {
    const hello = { type: "hub_hello_ack", bootId: "new", version: null, codexThreadStart: true } as const;
    expect(decodeHubServerLine(encodeHubMessage(hello))).toEqual(hello);
    expect(decodeHubServerLine(encodeHubMessage({ ...hello, codexThreadStart: undefined })))
      .not.toHaveProperty("codexThreadStart");
    const request = {
      type: "codex_thread_start", id: "creation", options: {
        cwd: "/tmp/project", model: "gpt-5.5", sandbox: "read-only",
        reasoningSummary: "concise", developerInstructions: "Bot instructions",
      },
    } as const;
    expect(decodeHubClientLine(encodeHubMessage(request))).toEqual(request);
    expect(decodeHubClientLine(JSON.stringify({ ...request, options: { ...request.options, reasoningSummary: "invalid" } }))).toBeNull();
    const result = { type: "codex_thread_start_result", id: "creation", threadId: "created-thread" } as const;
    expect(decodeHubServerLine(encodeHubMessage(result))).toEqual(result);
  });
  test("旧 Hub の hello ack は snapshot 非対応として空 snapshot と区別する", () => {
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.0.0", bootId: "old-hub",
    }))).toEqual({
      type: "hub_hello_ack", version: "1.0.0", bootId: "old-hub",
    });
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.1.0", bootId: "new-hub", processingSessions: [],
    }))).toEqual({
      type: "hub_hello_ack", version: "1.1.0", bootId: "new-hub", processingSessions: [],
    });
  });

  test("hello ack の resumeHint は true のときだけ残す（旧 Hub は再開のヒント非対応）", () => {
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.3.0", bootId: "hint-hub", resumeHint: true,
    }))).toEqual({ type: "hub_hello_ack", version: "1.3.0", bootId: "hint-hub", resumeHint: true });
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.3.0", bootId: "odd-hub", resumeHint: "yes",
    }))).toEqual({ type: "hub_hello_ack", version: "1.3.0", bootId: "odd-hub" });
  });

  test("hello ack の pendingQuestions は旧 Hub（欄なし）と区別し、不正要素だけを除外する", () => {
    const questions = [{ header: "選択", question: "どっち?", multiSelect: false, options: [{ label: "A", description: "" }] }];
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.4.0", bootId: "q-hub",
      pendingQuestions: [
        { session: "work", id: "toolu_1", questions },
        { session: "", id: "toolu_2", questions },
        { session: "other", id: "", questions },
        { session: "other", id: "toolu_3" },
        "broken",
        { session: "other", id: "toolu_4", questions: [] },
      ],
    }))).toEqual({
      type: "hub_hello_ack", version: "1.4.0", bootId: "q-hub",
      pendingQuestions: [
        { session: "work", id: "toolu_1", questions },
        { session: "other", id: "toolu_4", questions: [] },
      ],
    });
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.4.0", bootId: "empty-hub", pendingQuestions: [],
    }))).toEqual({ type: "hub_hello_ack", version: "1.4.0", bootId: "empty-hub", pendingQuestions: [] });
    // 配列でない値は snapshot 未提供（旧 Hub 相当）として扱い、hello 自体は捨てない。
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.4.0", bootId: "odd-hub", pendingQuestions: "none",
    }))).toEqual({ type: "hub_hello_ack", version: "1.4.0", bootId: "odd-hub" });
  });

  test("hello ack の processingSessions は不正要素だけを除外してhandshakeを維持する", () => {
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.2.0", bootId: "mixed-hub",
      processingSessions: ["work", "", 42, "other"],
    }))).toEqual({
      type: "hub_hello_ack", version: "1.2.0", bootId: "mixed-hub",
      processingSessions: ["work", "other"],
    });
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_hello_ack", version: "1.5.0", bootId: "since-hub",
      processingSessions: ["work"],
      processingSinceMsBySession: { work: 1_780_000_000_000, bad: -1, nope: "x" },
    }))).toEqual({
      type: "hub_hello_ack", version: "1.5.0", bootId: "since-hub",
      processingSessions: ["work"],
      processingSinceMsBySession: { work: 1_780_000_000_000 },
    });
    expect(decodeHubServerLine(JSON.stringify({
      type: "hub_state_response", id: "h1", session: "work", pendingQuestion: null, processing: true,
      processingSinceMs: 1_780_000_123_000,
    }))).toEqual({
      type: "hub_state_response", id: "h1", session: "work", pendingQuestion: null, processing: true,
      processingSinceMs: 1_780_000_123_000,
    });
    expect(decodeHubServerLine(JSON.stringify({
      type: "session_processing", session: "work", state: "active", sinceMs: 1_780_000_200_000,
    }))).toEqual({
      type: "session_processing", session: "work", state: "active", sinceMs: 1_780_000_200_000,
    });
  });
});

describe("hubProtocol session lifecycle", () => {
  test("session_retire を往復し空セッション名を拒否する", () => {
    const message: HubClientMessage = { type: "session_retire", session: "work" };
    expect(decodeHubClientLine(encodeHubMessage(message))).toEqual(message);
    expect(decodeHubClientLine('{"type":"session_retire","session":""}')).toBeNull();
    // session_processing の event（hook 名）は文字列のときだけ通し、無ければ付けない。
    expect(decodeHubClientLine('{"type":"session_processing","session":"s","state":"active","event":"PreToolUse"}'))
      .toEqual({ type: "session_processing", session: "s", state: "active", event: "PreToolUse" });
    expect(decodeHubClientLine('{"type":"session_processing","session":"s","state":"done"}'))
      .toEqual({ type: "session_processing", session: "s", state: "done" });
    expect(decodeHubClientLine('{"type":"session_processing","session":"s","state":"active","event":7}'))
      .toEqual({ type: "session_processing", session: "s", state: "active" });
    // 発火時刻（atMs）は有限数のときだけ通す（旧 hook の省略・不正値は落とす）。
    expect(decodeHubClientLine('{"type":"session_processing","session":"s","state":"active","event":"PreToolUse","atMs":1700000000000}'))
      .toEqual({ type: "session_processing", session: "s", state: "active", event: "PreToolUse", atMs: 1_700_000_000_000 });
    expect(decodeHubClientLine('{"type":"session_processing","session":"s","state":"active","atMs":"now"}'))
      .toEqual({ type: "session_processing", session: "s", state: "active" });
  });

  test("conversation_retired（購読消滅通知）を往復し空セッション名を拒否する", () => {
    const message: HubServerMessage = { type: "conversation_retired", session: "work" };
    expect(decodeHubServerLine(encodeHubMessage(message))).toEqual(message);
    expect(decodeHubServerLine('{"type":"conversation_retired","session":""}')).toBeNull();
  });
});

describe("hubProtocol session preview watch", () => {
  test("session_preview_watch を往復し enabled 非 boolean を拒否する", () => {
    for (const enabled of [true, false]) {
      const message: HubClientMessage = { type: "session_preview_watch", enabled };
      expect(decodeHubClientLine(encodeHubMessage(message))).toEqual(message);
    }
    expect(decodeHubClientLine('{"type":"session_preview_watch","enabled":"yes"}')).toBeNull();
    expect(decodeHubClientLine('{"type":"session_preview_watch"}')).toBeNull();
  });
});

describe("hubProtocol presence RPC", () => {
  test("presence_request を encode/decode 往復する", () => {
    const message: HubClientMessage = { type: "presence_request", id: "req-1", session: "work" };
    expect(decodeHubClientLine(encodeHubMessage(message))).toEqual(message);
  });

  test("presence_response を encode/decode 往復する", () => {
    const message: HubServerMessage = {
      type: "presence_response", id: "req-1", session: "work", subscriberCount: 2,
    };
    expect(decodeHubServerLine(encodeHubMessage(message))).toEqual(message);
  });

  test("presence RPC の空文字・負数・小数を拒否する", () => {
    expect(decodeHubClientLine('{"type":"presence_request","id":"","session":"work"}')).toBeNull();
    expect(decodeHubServerLine(
      '{"type":"presence_response","id":"x","session":"work","subscriberCount":-1}',
    )).toBeNull();
    expect(decodeHubServerLine(
      '{"type":"presence_response","id":"x","session":"work","subscriberCount":1.5}',
    )).toBeNull();
  });
});

describe("hubProtocol chat-cancel-choice", () => {
  test("chat の cancelQuestionId を往復し、省略時は欄を出さず、空文字・文字列以外は拒否する", () => {
    const chat: HubClientMessage = {
      type: "chat_send", id: "chat", session: "work", clientMessageId: "client-chat",
      text: "その前に相談です", cancelQuestionId: "q1",
    };
    expect(decodeHubClientLine(encodeHubMessage(chat))).toEqual(chat);
    const { cancelQuestionId: _omitted, ...plain } = chat;
    expect(decodeHubClientLine(encodeHubMessage(plain))).toEqual(plain);
    expect(encodeHubMessage(plain)).not.toContain("cancelQuestionId");
    expect(decodeHubClientLine(JSON.stringify({ ...plain, cancelQuestionId: "" }))).toBeNull();
    expect(decodeHubClientLine(JSON.stringify({ ...plain, cancelQuestionId: true }))).toBeNull();
  });
});

describe("hubProtocol durable send retry", () => {
  test("chat / Codex の explicitRetry を往復し、boolean 以外は拒否する", () => {
    const chat: HubClientMessage = {
      type: "chat_send", id: "chat", session: "work", clientMessageId: "client-chat",
      text: "retry", explicitRetry: true,
    };
    const codex: HubClientMessage = {
      type: "codex_turn_submit", id: "codex", session: "work", clientUserMessageId: "client-codex",
      text: "retry", effort: null, approvalPolicy: null, sandbox: null,
      threadId: "thread", cwd: "/tmp/work",
      explicitRetry: true,
    };
    expect(decodeHubClientLine(encodeHubMessage(chat))).toEqual(chat);
    expect(decodeHubClientLine(encodeHubMessage(codex))).toEqual(codex);
    expect(decodeHubClientLine(JSON.stringify({ ...chat, explicitRetry: "yes" }))).toBeNull();
    expect(decodeHubClientLine(JSON.stringify({ ...codex, explicitRetry: 1 }))).toBeNull();
  });
});

describe("hubProtocol pending message delete", () => {
  test("request/response を往復し、不正 kind/status を拒否する", () => {
    const request: HubClientMessage = {
      type: "pending_message_delete",
      id: "delete-1",
      session: "work",
      clientMessageId: "client-1",
      kind: "codex",
    };
    const response: HubServerMessage = {
      type: "pending_message_delete_result",
      id: "delete-1",
      status: "not_found",
    };
    expect(decodeHubClientLine(encodeHubMessage(request))).toEqual(request);
    expect(decodeHubServerLine(encodeHubMessage(response))).toEqual(response);
    expect(decodeHubClientLine(JSON.stringify({ ...request, kind: "terminal" }))).toBeNull();
    expect(decodeHubServerLine(JSON.stringify({ ...response, status: "accepted" }))).toBeNull();
  });
});

describe("hubProtocol subagent transcript RPC", () => {
  test("request/response を encode/decode 往復する", () => {
    const request: HubClientMessage = {
      type: "conversation_subagent_transcript_request",
      id: "transcript-1",
      session: "work",
      nodeId: "agent-a",
    };
    expect(decodeHubClientLine(encodeHubMessage(request))).toEqual(request);

    const response: HubServerMessage = {
      type: "conversation_subagent_transcript_response",
      id: "transcript-1",
      session: "work",
      payload: {
        type: "subagent_transcript_response",
        v: 2,
        id: "transcript-1",
        nodeId: "agent-a",
        entries: [
          { role: "assistant", text: "調査結果", ts: 1_000 },
          { role: "tool", text: "Agent: 調査", kind: "tool_use", toolUseId: "agent-call" },
          { role: "tool", text: "Read: x", kind: "tool_use" },
        ],
        omitted: 0,
      },
    };
    expect(decodeHubServerLine(encodeHubMessage(response))).toEqual(response);
  });

  test("空の識別子と不正な transcript payload を拒否する", () => {
    expect(decodeHubClientLine(JSON.stringify({
      type: "conversation_subagent_transcript_request",
      id: "",
      session: "work",
      nodeId: "agent-a",
    }))).toBeNull();
    expect(decodeHubServerLine(JSON.stringify({
      type: "conversation_subagent_transcript_response",
      session: "work",
      payload: { type: "chat_output", v: 1 },
    }))).toBeNull();
  });
});

describe("hubProtocol background command stop", () => {
  test("request/result を encode/decode 往復し、空の識別子・未知の status を拒否する", () => {
    const request: HubClientMessage = { type: "background_command_stop", id: "s1", session: "work", nodeId: "b1" };
    expect(decodeHubClientLine(encodeHubMessage(request))).toEqual(request);
    const result: HubServerMessage = { type: "background_command_stop_result", id: "s1", status: "failed", error: "x" };
    expect(decodeHubServerLine(encodeHubMessage(result))).toEqual(result);
    expect(decodeHubClientLine(JSON.stringify({ ...request, nodeId: "" }))).toBeNull();
    expect(decodeHubServerLine(JSON.stringify({ ...result, status: "killed" }))).toBeNull();
  });
});

describe("hubProtocol conversation event", () => {
  test("tool_activity payload を flat wire で encode し activity として復元する", () => {
    const message: HubServerMessage = {
      type: "conversation_event",
      session: "background-work",
      serverSeq: 7,
      payload: {
        type: "tool_activity",
        v: 2,
        activity: {
          id: "tool-1",
          name: "Bash",
          label: "テストを実行",
          command: "npm test",
          commandTruncated: false,
          description: "回帰テスト",
          descriptionTruncated: false,
        },
      },
    };
    const encoded = encodeHubMessage(message);
    expect(JSON.parse(encoded).payload).toEqual(JSON.parse(encodeControlMessage(message.payload)));
    expect(JSON.parse(encoded)).toMatchObject({
      payload: { type: "tool_activity", id: "tool-1", name: "Bash", label: "テストを実行" },
    });
    expect(JSON.parse(encoded).payload).not.toHaveProperty("activity");
    expect(decodeHubServerLine(encoded)).toEqual(message);
  });

  test("旧 Hub の nested tool_activity payload も復元する", () => {
    expect(decodeHubServerLine(JSON.stringify({
      type: "conversation_event",
      session: "background-work",
      serverSeq: 8,
      payload: {
        type: "tool_activity",
        v: 2,
        activity: {
          id: "legacy-tool",
          name: "Edit",
          label: "旧 Hub からの編集",
          file: "/tmp/Legacy.swift",
        },
      },
    }))).toEqual({
      type: "conversation_event",
      session: "background-work",
      serverSeq: 8,
      payload: {
        type: "tool_activity",
        v: 2,
        activity: {
          id: "legacy-tool",
          name: "Edit",
          label: "旧 Hub からの編集",
          file: "/tmp/Legacy.swift",
          commandTruncated: false,
          descriptionTruncated: false,
        },
      },
    });
  });

  test("旧 Hub の nested subagent_node payload も復元する", () => {
    expect(decodeHubServerLine(JSON.stringify({
      type: "conversation_event",
      session: "work",
      serverSeq: 9,
      payload: {
        type: "subagent_node",
        v: 2,
        node: {
          nodeId: "agent-1",
          toolUseId: "tool-use-1",
          parentNodeId: null,
          agentType: "Explore",
          label: "調査中",
          depth: 1,
          status: "running",
          currentActivity: "コードを検索",
          ts: 1_000,
        },
      },
    }))).toEqual({
      type: "conversation_event",
      session: "work",
      serverSeq: 9,
      payload: {
        type: "subagent_node",
        v: 2,
        node: {
          nodeId: "agent-1",
          toolUseId: "tool-use-1",
          parentNodeId: null,
          agentType: "Explore",
          label: "調査中",
          depth: 1,
          status: "running",
          currentActivity: "コードを検索",
          ts: 1_000,
        },
      },
    });
  });
});

describe("hubProtocol pane_preview 封筒", () => {
  test("input_suggestion payload を pane_preview 封筒で往復する（prompt-suggestion-chip）", () => {
    // pump は input_suggestion を conversation_pane_preview 封筒で流す。封筒 decode が
    // pane_preview 限定だと提案が hub→engine 境界で落ちて iOS に届かない（S1 レビュー指摘）。
    const envelope: HubServerMessage = {
      type: "conversation_pane_preview",
      session: "work",
      payload: { type: "input_suggestion", v: 2, session: "work", text: "READMEを要約して" },
    };
    const decoded = decodeHubServerLine(encodeHubMessage(envelope));
    expect(decoded).toEqual(envelope);
  });

  test("pane_preview payload も従来どおり封筒で往復する", () => {
    const envelope: HubServerMessage = {
      type: "conversation_pane_preview",
      session: "work",
      payload: { type: "pane_preview", v: 2, session: "work", seq: 3, active: true, text: "a\nb\rc\u2028d\u2029e" },
    };
    const encoded = encodeHubMessage(envelope);
    expect(JSON.parse(encoded).payload).toEqual(JSON.parse(encodeControlMessage(envelope.payload)));
    expect(encoded).toContain("\u2028");
    expect(encoded).toContain("\u2029");
    const decoded: (HubServerMessage | null)[] = [];
    const splitter = new NdjsonLineSplitter();
    splitter.push(Buffer.from(encoded), (line) => decoded.push(decodeHubServerLine(line.toString("utf8"))));
    expect(decoded).toEqual([envelope]);
  });

  test("pane_preview 封筒は無関係な payload 型を落とす", () => {
    const line = JSON.stringify({
      type: "conversation_pane_preview",
      session: "work",
      payload: { type: "chat_output", v: 2, streamId: "x", role: "assistant", text: "y", eof: true },
    });
    expect(decodeHubServerLine(line)).toBeNull();
  });
});

describe("hubProtocol conversation_mode", () => {
  test("mode_set_response を外向け wire と同じ payload で往復する", () => {
    const envelope: HubServerMessage = {
      type: "conversation_mode",
      session: "work",
      payload: { type: "mode_set_response", v: 2, id: "mode-1", mode: "default" },
    };
    const encoded = encodeHubMessage(envelope);
    expect(JSON.parse(encoded).payload).toEqual(JSON.parse(encodeControlMessage(envelope.payload)));
    expect(decodeHubServerLine(encoded)).toEqual(envelope);
  });

  test.each([
    { label: "欠落", payload: undefined },
    { label: "null", payload: null },
    { label: "配列", payload: [] },
    { label: "型の欠落", payload: { v: 2 } },
    { label: "未知の型", payload: { type: "unknown", v: 2 } },
    { label: "未知のバージョン", payload: { type: "mode_set_response", v: 999, id: "mode-1", mode: "default" } },
    { label: "必須フィールドの欠落", payload: { type: "mode_set_response", v: 2, id: "mode-1" } },
    { label: "封筒と合わない型", payload: { type: "input_suggestion", v: 2, session: "work", text: "x" } },
  ])("$label の payload を拒否する", ({ payload }) => {
    expect(decodeHubServerLine(JSON.stringify({ type: "conversation_mode", session: "work", payload }))).toBeNull();
  });
});

describe("hubProtocol codex plan mode / goal", () => {
  test("codex_turn_submit は collaborationMode を往復し、未知値は拒否する", () => {
    const base = {
      type: "codex_turn_submit", id: "codex", session: "work", clientUserMessageId: "client-codex",
      text: "計画", effort: null, approvalPolicy: null, sandbox: null, threadId: "thread", cwd: "/tmp/work",
    } as const;
    const plan: HubClientMessage = { ...base, collaborationMode: "plan" };
    expect(decodeHubClientLine(encodeHubMessage(plan))).toEqual(plan);
    // 旧 engine（フィールド無し）と null は「指定なし」として同じ形に落ちる。
    expect(decodeHubClientLine(JSON.stringify(base))).toEqual(base);
    expect(decodeHubClientLine(JSON.stringify({ ...base, collaborationMode: null }))).toEqual(base);
    expect(decodeHubClientLine(JSON.stringify({ ...base, collaborationMode: "review" }))).toBeNull();
  });

  test("codex_goal_submit / codex_goal_result を往復し、不正 action / goal 形を拒否する", () => {
    const get: HubClientMessage = {
      type: "codex_goal_submit", id: "goal-1", session: "work", threadId: "thread", cwd: "/tmp/work", action: "get",
    };
    const set: HubClientMessage = {
      type: "codex_goal_submit", id: "goal-2", session: "work", threadId: "thread", cwd: "/tmp/work",
      action: "set", objective: "テストを緑にする", status: "active", tokenBudget: 200000,
    };
    const goal = {
      threadId: "thread", objective: "テストを緑にする", status: "active", tokenBudget: 200000,
      tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
    };
    const ok: HubServerMessage = { type: "codex_goal_result", id: "goal-2", status: "ok", goal };
    const cleared: HubServerMessage = { type: "codex_goal_result", id: "goal-3", status: "ok", cleared: true };
    const failed: HubServerMessage = { type: "codex_goal_result", id: "goal-4", status: "failed", error: "unsupported" };
    for (const message of [get, set]) expect(decodeHubClientLine(encodeHubMessage(message))).toEqual(message);
    for (const message of [ok, cleared, failed]) expect(decodeHubServerLine(encodeHubMessage(message))).toEqual(message);
    expect(decodeHubClientLine(JSON.stringify({ ...get, action: "pause" }))).toBeNull();
    expect(decodeHubClientLine(JSON.stringify({ ...set, tokenBudget: "many" }))).toBeNull();
    expect(decodeHubServerLine(JSON.stringify({ ...ok, goal: { objective: "x" } }))).toBeNull();
  });
});


test("Codex アーカイブの会話群照合は ID の配列と両方の状態を要求する", () => {
  const request: HubClientMessage = { type: "codex_archive_group_check", id: "archive", threadIds: ["parent", "child"] };
  const reply: HubServerMessage = { type: "codex_archive_group_check_result", id: "archive", busy: true, open: false };
  expect(decodeHubClientLine(encodeHubMessage(request))).toEqual(request);
  expect(decodeHubServerLine(encodeHubMessage(reply))).toEqual(reply);
  expect(decodeHubClientLine(JSON.stringify({ ...request, threadIds: ["parent", 2] }))).toBeNull();
  expect(decodeHubServerLine(JSON.stringify({ ...reply, open: undefined }))).toBeNull();
});

describe("ターミナルとの打ち合わせ（web-terminal 8.7）", () => {
  test("行にして戻しても変わらず、足りない欄や範囲の外の値は受け取らない", () => {
    const requests: HubClientMessage[] = [
      { type: "terminal_hold_begin", session: "work" }, { type: "terminal_hold_begin", session: "work", idleMs: 0 },
      { type: "terminal_hold_input", session: "work" }, { type: "terminal_hold_paused", session: "work", id: 3, idleMs: 120 },
    ];
    for (const request of requests) expect(decodeHubClientLine(encodeHubMessage(request))).toEqual(request);
    expect(decodeHubClientLine('{"type":"terminal_hold_begin","session":"work","idleMs":-1}')).toEqual(requests[0]);
    for (const broken of ['{"type":"terminal_hold_begin"}', '{"type":"terminal_hold_input","session":""}', '{"type":"terminal_hold_paused","session":"work"}']) {
      expect(decodeHubClientLine(broken)).toBeNull();
    }
    const typing: HubServerMessage = { type: "terminal_typing", session: "work", on: true, id: 3 };
    expect(decodeHubServerLine(encodeHubMessage(typing))).toEqual(typing);
    expect(decodeHubServerLine('{"type":"terminal_typing","session":"work","on":"yes","id":3}')).toBeNull();
  });
});
