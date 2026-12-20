// reviewCardsAuto.test.ts — 確認カードを自動で出すスイッチ（review-cards 15 章）の判定・保存・hub の扱い
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { routeRelayMessage, startHubSocket } from "../src/hub/hubDaemon.js";
import { decodeHubServerLine } from "../src/hub/hubProtocol.js";
import { ReviewCardsRelay } from "../src/hub/reviewCardsRelay.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import type { SessionInfo } from "../src/protocol.js";
import type { ReviewCardsAutoChanged } from "../src/protocol/reviewCardsMessages.js";
import {
  claudeHooksPresent, decodeReviewAutoHookRequest, isSlashCommandText, requestReviewAutoHook, reviewAutoAnyOn, reviewAutoAvailability,
  ReviewAutoSettings, reviewAutoStartContext, reviewAutoStartText, reviewAutoStopReason, reviewAutoStopText, ReviewAutoTurns,
  type ReviewAutoHookRequest,
} from "../src/reviewCards/auto.js";
import { ReviewCardsStore } from "../src/reviewCards/store.js";
import { SessionMetadataStore } from "../src/sessions/sessionMetadataStore.js";
import { ok } from "./helpers.js";
import { canListenUnixSocket } from "./socketHelpers.js";

const conversationId = "6f3c2a1e-8b4d-4c2f-9e1a-0d7b5c3a9f12";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "tailii-review-auto-"));
}

describe("確認カードの自動: 判定の関数", () => {
  it("始めはオン・タスクでない・サブエージェントでない・/ で始まらないときだけ会話名を埋めた指示を返す", () => {
    const base = { on: true, task: false, subagent: false, slash: false, conversation: "s-room" };
    expect(reviewAutoStartContext(base)).toBe(reviewAutoStartText("s-room"));
    expect(reviewAutoStartContext(base)).toContain("tailii-host review put --conversation 's-room' --json");
    expect(reviewAutoStartContext({ ...base, on: false })).toBeNull();
    expect(reviewAutoStartContext({ ...base, task: true })).toBeNull();
    expect(reviewAutoStartContext({ ...base, subagent: true })).toBeNull();
    expect(reviewAutoStartContext({ ...base, slash: true })).toBeNull();
    // 会話名の ' はシェルで閉じないように逃がす。
    expect(reviewAutoStartText("a'b")).toContain("--conversation 'a'\\''b'");
  });

  it("終わりは 4 条件（オン・編集あり・put なし・stop_hook_active でない）がそろったときだけ 1 回止める", () => {
    const turn = { edited: true, put: false, nudged: false };
    const base = { on: true, task: false, stopHookActive: false, turn, conversation: "s-room" };
    expect(reviewAutoStopReason(base)).toBe(reviewAutoStopText("s-room"));
    // 念押しだけでも出せるよう、会話名を埋めたコマンドと書き方の参照を含む（始めの指示が無いターン・圧縮後）。
    expect(reviewAutoStopText("s-room")).toContain("tailii-host review put --conversation 's-room' --json");
    expect(reviewAutoStopText("s-room")).toContain("tailii-host review guide");
    expect(reviewAutoStopReason({ ...base, on: false })).toBeNull();
    expect(reviewAutoStopReason({ ...base, task: true })).toBeNull();
    expect(reviewAutoStopReason({ ...base, stopHookActive: true })).toBeNull();
    // hub がこのターンを覚えていない（再起動直後など）は通す。
    expect(reviewAutoStopReason({ ...base, turn: undefined })).toBeNull();
    expect(reviewAutoStopReason({ ...base, turn: { ...turn, edited: false } })).toBeNull();
    expect(reviewAutoStopReason({ ...base, turn: { ...turn, put: true } })).toBeNull();
    expect(reviewAutoStopReason({ ...base, turn: { ...turn, nudged: true } })).toBeNull();
  });

  it("押せない理由はタスク → エージェント → フックの順で 1 つ", () => {
    expect(reviewAutoAvailability({ task: false, hooks: true })).toEqual({ available: true });
    expect(reviewAutoAvailability({ agent: "claude", task: false, hooks: true })).toEqual({ available: true });
    expect(reviewAutoAvailability({ agent: "codex", task: true, hooks: false })).toEqual({ available: false, reason: "task" });
    expect(reviewAutoAvailability({ agent: "codex", task: false, hooks: true })).toEqual({ available: false, reason: "agent" });
    expect(reviewAutoAvailability({ agent: "agy", task: false, hooks: true })).toEqual({ available: false, reason: "agent" });
    expect(reviewAutoAvailability({ executionRoute: "api", task: false, hooks: true })).toEqual({ available: false, reason: "agent" });
    expect(reviewAutoAvailability({ task: false, hooks: false })).toEqual({ available: false, reason: "no_hook" });
  });

  it("フックの有無は起動時の記録を優先し、記録が無ければ無効化の印を見る", () => {
    const root = tempRoot();
    try {
      const cwd = join(root, "work");
      mkdirSync(cwd);
      const globalMarker = join(root, "nohook");
      expect(claudeHooksPresent(true, cwd, globalMarker)).toBe(true);
      expect(claudeHooksPresent(false, cwd, globalMarker)).toBe(false);
      expect(claudeHooksPresent(undefined, cwd, globalMarker)).toBe(true);
      writeFileSync(join(cwd, ".tailii-nohook"), "");
      expect(claudeHooksPresent(undefined, cwd, globalMarker)).toBe(false);
      // 記録があれば、あとから置いた印より記録が正しい（起動したときの設定が効いている）。
      expect(claudeHooksPresent(true, cwd, globalMarker)).toBe(true);
      rmSync(join(cwd, ".tailii-nohook"));
      writeFileSync(globalMarker, "");
      expect(claudeHooksPresent(undefined, cwd, globalMarker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("フックの問い合わせの形を検査する", () => {
    const valid = { type: "review_auto_hook", v: 1, id: "q1", event: "Stop", session: "s-room", stopHookActive: false };
    expect(decodeReviewAutoHookRequest(valid)).toEqual(valid);
    expect(decodeReviewAutoHookRequest({ ...valid, event: "PreToolUse" })).toBeNull();
    expect(decodeReviewAutoHookRequest({ ...valid, session: "" })).toBeNull();
    expect(decodeReviewAutoHookRequest({ ...valid, v: 2 })).toBeNull();
    expect(decodeReviewAutoHookRequest({ ...valid, slash: "yes" })).toBeNull();
  });
});

describe("確認カードの自動: 保存とターンの記録", () => {
  it("会話 ID ごとのオンを保存し、作り直したストア（ホストの再起動）でも残る。オフと削除で消える", () => {
    const root = tempRoot();
    try {
      const settings = new ReviewAutoSettings(root);
      expect(settings.isOn(conversationId)).toBe(false);
      expect(settings.set(conversationId, true)).toBe(true);
      expect(settings.set(conversationId, true)).toBe(false);
      expect(new ReviewAutoSettings(root).isOn(conversationId)).toBe(true);
      expect(settings.set(conversationId, false)).toBe(true);
      expect(new ReviewAutoSettings(root).isOn(conversationId)).toBe(false);
      settings.set(conversationId, true);
      settings.remove(conversationId);
      expect(new ReviewAutoSettings(root).isOn(conversationId)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("フックのプロセスはオンの会話が 1 件でもあるかだけを読み、無い・読めない・壊れているときは false", () => {
    const root = tempRoot();
    try {
      expect(reviewAutoAnyOn(root)).toBe(false);
      const settings = new ReviewAutoSettings(root);
      settings.set(conversationId, true);
      expect(reviewAutoAnyOn(root)).toBe(true);
      settings.set(conversationId, false);
      expect(reviewAutoAnyOn(root)).toBe(false);
      writeFileSync(join(root, "auto.json"), "{壊れた");
      expect(reviewAutoAnyOn(root)).toBe(false);
      // 壊れたファイルを退避しない（hub に任せる）。
      expect(readFileSync(join(root, "auto.json"), "utf8")).toBe("{壊れた");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("始まりを見たターンだけに編集と put を数え、prompt_id が違う終わりには返さない", () => {
    const turns = new ReviewAutoTurns();
    turns.edit("s-room");
    expect(turns.current("s-room", undefined)).toBeUndefined();
    turns.begin("s-room", "p1", conversationId);
    turns.edit("s-room");
    expect(turns.current("s-room", "p1")).toMatchObject({ edited: true, put: false });
    expect(turns.current("s-room", "p2")).toBeUndefined();
    turns.put("s-room");
    expect(turns.current("s-room", "p1")).toMatchObject({ edited: true, put: true });
    expect(turns.end("s-room")).toMatchObject({ promptId: "p1" });
    expect(turns.current("s-room", "p1")).toBeUndefined();
  });
});

interface RelayHarness {
  relay: ReviewCardsRelay;
  root: string;
  changes: ReviewCardsAutoChanged[];
  sessions: SessionInfo[];
  close(): void;
}

function relayHarness(options: { task?: (name: string) => boolean; hooks?: (session: SessionInfo) => boolean } = {}): RelayHarness {
  const root = tempRoot();
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const sessions: SessionInfo[] = [
    { name: "s-room", cwd, alive: true, providerSessionId: conversationId },
    { name: "s-codex", cwd, alive: true, agent: "codex", providerSessionId: "codex-thread" },
    { name: "s-task", cwd, alive: true, providerSessionId: "task-conversation", taskId: "task-1" },
    { name: "s-nohook", cwd, alive: true, providerSessionId: "nohook-conversation" },
  ];
  const store = new ReviewCardsStore(join(root, "review-cards"));
  const relay = new ReviewCardsRelay({
    store, listSessions: async () => sessions, titleFor: () => null,
    hub: { submitReviewAnswer: async () => {} },
    taskConversation: (name) => options.task?.(name) ?? name === "s-task",
    conversationIdFor: (name) => sessions.find((session) => session.name === name)?.providerSessionId,
    // 会話の記録（メタデータ）から決める。起動時のフックの記録は、印に頼らないよう明示する。
    conversationRecord: (id) => {
      const session = sessions.find((entry) => entry.providerSessionId === id);
      if (session === undefined) return undefined;
      const hooks = (options.hooks ?? ((entry: SessionInfo) => entry.name !== "s-nohook"))(session);
      return {
        name: session.name, cwd: session.cwd, claudeHooks: hooks,
        ...(session.agent !== undefined ? { agent: session.agent } : {}),
        ...(session.taskId !== undefined ? { taskId: session.taskId } : {}),
      };
    },
  });
  const changes: ReviewCardsAutoChanged[] = [];
  relay.connect({}, (line) => {
    const message = decodeHubServerLine(line.trimEnd());
    if (message?.type === "review_cards_update" && message.payload.type === "review_cards_auto_changed") changes.push(message.payload);
  });
  return { relay, root, changes, sessions, close: () => rmSync(root, { recursive: true, force: true }) };
}

function hook(fields: Partial<ReviewAutoHookRequest> & Pick<ReviewAutoHookRequest, "event">): ReviewAutoHookRequest {
  return { type: "review_auto_hook", v: 1, id: "hook-1", session: "s-room", conversationId, promptId: "p1", ...fields };
}

describe("確認カードの自動: hub の判定", () => {
  it("オンの会話で、始めに指示を返し、編集して put の無い終わりを 1 回だけ止めて作成中を上げ下げする", async () => {
    const h = relayHarness();
    try {
      // オフのうちは何も返さない。
      expect(h.relay.handleHook(hook({ event: "UserPromptSubmit", slash: false }))).toEqual({ type: "review_auto_hook_result", v: 1, id: "hook-1" });
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      expect(h.relay.handleHook(hook({ event: "Stop", stopHookActive: false })).block).toBeUndefined();

      const set = await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      expect(set).toEqual({ type: "review_cards_auto_result", v: 1, requestId: "r1", conversationId, ok: true, auto: { on: true, available: true } });
      expect(h.changes.at(-1)).toMatchObject({ conversation: "s-room", conversationId, auto: { on: true, available: true } });

      const start = h.relay.handleHook(hook({ event: "UserPromptSubmit", slash: false }));
      expect(start.context).toBe(reviewAutoStartText("s-room"));
      // / で始まる発話・サブエージェントの発話には返さない（サブエージェントは本体のターンも動かさない）。
      expect(h.relay.handleHook(hook({ event: "UserPromptSubmit", slash: true, promptId: "p0" })).context).toBeUndefined();
      expect(h.relay.handleHook(hook({ event: "UserPromptSubmit", subagent: true, promptId: "p1" })).context).toBeUndefined();
      h.relay.handleHook(hook({ event: "UserPromptSubmit", slash: false }));

      // 編集の無いターンは止めない。
      expect(h.relay.handleHook(hook({ event: "Stop", stopHookActive: false })).block).toBeUndefined();

      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p2" }));
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", agentId: "helper", editedFiles: true });
      // サブエージェントの終わりは本体のターンを終えない。
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p2", subagent: true })).block).toBeUndefined();
      const stop = h.relay.handleHook(hook({ event: "Stop", promptId: "p2", stopHookActive: false }));
      expect(stop.block).toBe(reviewAutoStopText("s-room"));
      expect(h.changes.at(-1)?.auto).toEqual({ on: true, available: true, creating: true });
      const listed = await h.relay.handleApp({}, { type: "review_cards_list_request", v: 1, id: "l1", conversationIds: [conversationId] });
      expect(listed).toMatchObject({ auto: { [conversationId]: { on: true, available: true, creating: true } } });

      // 念押しで続いたあとの終わりは必ず通し、作成中を下ろす。
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p2", stopHookActive: true })).block).toBeUndefined();
      expect(h.changes.at(-1)?.auto).toEqual({ on: true, available: true });
    } finally {
      h.close();
    }
  });

  it("ターンの中で put が届けば止めず、hub が始まりを覚えていないターン・prompt_id の違う終わりも止めない", async () => {
    const h = relayHarness();
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      // 始まりを見ていない（hub の再起動直後）。
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      expect(h.relay.handleHook(hook({ event: "Stop" })).block).toBeUndefined();

      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p3" }));
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "other" })).block).toBeUndefined();

      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p4" }));
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      const put = await h.relay.handleCli({
        type: "review_cards_request", v: 1, id: "cli-put", op: "put", cwd: h.sessions[0]!.cwd, conversation: "s-room",
        input: { cards: [{ kind: "text", title: "文言", ask: "伝わりますか。", show: [{ type: "text", text: "保存" }] }] },
      });
      expect(put).toMatchObject({ ok: true });
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p4" })).block).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("中断・エラー終了・送信の取り消し・止める答えがフックに届かなかった完了で作成中を下ろす", async () => {
    const h = relayHarness();
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      // "Stop": hub は念押しを返したが、フックが時間切れで止めずに完了を relay へ送った場合も、その完了で下ろす。
      for (const event of ["Interrupt", "StopFailure", "prompt-cancelled", "Stop"]) {
        h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: event }));
        h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
        expect(h.relay.handleHook(hook({ event: "Stop", promptId: event })).block).toBe(reviewAutoStopText("s-room"));
        expect(h.changes.at(-1)?.auto.creating).toBe(true);
        h.relay.observeProcessing({ session: "s-room", state: "done", event });
        expect(h.changes.at(-1)?.auto).toEqual({ on: true, available: true });
      }
    } finally {
      h.close();
    }
  });

  it("タスクの会話はオンでも何も返さない", async () => {
    let task = false;
    const h = relayHarness({ task: (name) => name === "s-task" || task });
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      task = true;
      expect(h.relay.handleHook(hook({ event: "UserPromptSubmit" })).context).toBeUndefined();
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      expect(h.relay.handleHook(hook({ event: "Stop" })).block).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("押せない会話のオンを断り、オフはいつでも受け、一覧の会話ごとに状態を返す。会話の削除で消える", async () => {
    const h = relayHarness();
    try {
      const set = (id: string, on: boolean) => h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: `r-${id}`, conversationId: id, on });
      expect(await set("codex-thread", true)).toMatchObject({ ok: false, error: { code: "auto_unavailable" }, auto: { on: false, available: false, reason: "agent" } });
      expect(await set("task-conversation", true)).toMatchObject({ ok: false, auto: { available: false, reason: "task" } });
      expect(await set("nohook-conversation", true)).toMatchObject({ ok: false, auto: { available: false, reason: "no_hook" } });
      expect(await set("nohook-conversation", false)).toMatchObject({ ok: true, auto: { on: false, available: false, reason: "no_hook" } });
      // Tailii で開いていない会話は、開けばフック付きで起動するので受け付ける。
      expect(await set("closed-conversation", true)).toMatchObject({ ok: true, auto: { on: true, available: true } });
      expect(h.changes.at(-1)).toMatchObject({ conversation: "closed-conversation", conversationId: "closed-conversation" });
      expect(h.changes).toHaveLength(1);

      const listed = await h.relay.handleApp({}, {
        type: "review_cards_list_request", v: 1, id: "l1", conversationIds: [conversationId, "codex-thread", "closed-conversation"],
      });
      expect(listed).toMatchObject({ type: "review_cards_list_response", decks: [], auto: {
        [conversationId]: { on: false, available: true },
        "codex-thread": { on: false, available: false, reason: "agent" },
        "closed-conversation": { on: true, available: true },
      } });
      // 会話の指定が無い一覧ではスイッチを省く。
      expect(await h.relay.handleApp({}, { type: "review_cards_list_request", v: 1, id: "l2" })).not.toHaveProperty("auto");

      await set(conversationId, true);
      expect(await h.relay.removeConversation(conversationId)).toBe(true);
      expect(new ReviewAutoSettings(join(h.root, "review-cards")).isOn(conversationId)).toBe(false);
    } finally {
      h.close();
    }
  });

  it("フックの問い合わせが来た会話は、記録や印に関係なくフック付きとして押せる", async () => {
    const h = relayHarness({ hooks: () => false });
    try {
      const set = () => h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      expect(await set()).toMatchObject({ ok: false, auto: { reason: "no_hook" } });
      h.relay.handleHook(hook({ event: "UserPromptSubmit" }));
      expect(await set()).toMatchObject({ ok: true, auto: { on: true, available: true } });
    } finally {
      h.close();
    }
  });
});

describe("確認カードの自動: hub の socket", () => {
  it("フックの問い合わせに hub.sock で答え、壊れた問い合わせにも空の答え・聞けないときは null", async () => {
    if (!(await canListenUnixSocket())) return;
    const root = mkdtempSync("/tmp/tailii-review-auto-hub-");
    const metadataStore = new SessionMetadataStore(join(root, "sessions"));
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: join(root, "heartbeats"), metadataStore, timeoutSeconds: 1800,
      chatReceiptsPath: join(root, "receipts.json"),
    });
    const store = new ReviewCardsStore(join(root, "review-cards"));
    const reviewCards = new ReviewCardsRelay({
      store, hub, listSessions: async () => [{ name: "s-room", cwd: root, alive: true, providerSessionId: conversationId }],
      titleFor: () => null,
    });
    new ReviewAutoSettings(store.root).set(conversationId, true);
    const socketPath = join(root, "hub.sock");
    const server = await startHubSocket({ hub, reviewCards, socketPath, version: "test" });
    try {
      expect(await requestReviewAutoHook({ event: "UserPromptSubmit", session: "s-room", conversationId, promptId: "p1", slash: false }, socketPath))
        .toEqual({ context: reviewAutoStartText("s-room") });
      expect(await requestReviewAutoHook({ event: "Stop", session: "s-room", conversationId, promptId: "p1", stopHookActive: false }, socketPath))
        .toEqual({});
      // 壊れた問い合わせにも空の答えを返す。
      const raw = await new Promise<string>((resolve, reject) => {
        const client = createConnection(socketPath);
        let received = "";
        client.setEncoding("utf8").setTimeout(3_000, () => reject(new Error("timeout")));
        client.once("connect", () => client.write(JSON.stringify({ type: "review_auto_hook", v: 1, id: "bad", event: "Nope", session: "s" }) + "\n"));
        client.on("data", (chunk: string) => {
          received += chunk;
          if (received.includes("\n")) { client.destroy(); resolve(received.trim()); }
        });
      });
      expect(JSON.parse(raw)).toEqual({ type: "review_auto_hook_result", v: 1, id: "bad" });
      expect(await requestReviewAutoHook({ event: "Stop", session: "s-room" }, join(root, "missing.sock"))).toBeNull();
    } finally {
      await server?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("確認カードの自動: レビューの指摘", () => {
  it("スラッシュコマンドは先頭の語がコマンド名の形のときだけで、添付の絶対パスで始まる発話は外す", () => {
    for (const text of ["/code-review", "/plugin:skill 引数", "  /clear", "/model\nopus", "/hq:brief"]) {
      expect(isSlashCommandText(text), text).toBe(true);
    }
    for (const text of ["/Users/a/img.png ここを直して", "/tmp/x", "/ 空", "//x", "/日本語", "直して /clear", ""]) {
      expect(isSlashCommandText(text), text).toBe(false);
    }
  });

  it("サブエージェント・内部の複製の終わりの知らせでは、本体のターンの記録を消さない", async () => {
    const h = relayHarness();
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      h.relay.handleHook(hook({ event: "UserPromptSubmit" }));
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      h.relay.observeProcessing({ session: "s-room", state: "done", event: "Stop", subagent: true });
      expect(h.relay.handleHook(hook({ event: "Stop" })).block).toBe(reviewAutoStopText("s-room"));
      h.relay.observeProcessing({ session: "s-room", state: "done", event: "Stop", subagent: true });
      expect(h.changes.at(-1)?.auto.creating).toBe(true);
    } finally {
      h.close();
    }
  });

  it("hub が決めた終わり（会話ログからの中断の確定など）と会話の退役で作成中を下ろす。フックの知らせで見る終わりは二重に扱わない", async () => {
    const h = relayHarness();
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      const nudge = (promptId: string): void => {
        h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId }));
        h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
        expect(h.relay.handleHook(hook({ event: "Stop", promptId })).block).toBeDefined();
        expect(h.changes.at(-1)?.auto.creating).toBe(true);
      };
      nudge("p1");
      // サブエージェントの Stop は hub の処理中の確定にも届くが、フックの知らせで見分けるのでここでは終えない。
      h.relay.hubProcessingDone("s-room", "Stop");
      expect(h.changes.at(-1)?.auto.creating).toBe(true);
      h.relay.hubProcessingDone("s-room", "interrupt-marker");
      expect(h.changes.at(-1)?.auto).toEqual({ on: true, available: true });
      nudge("p2");
      h.relay.sessionRetired("s-room");
      expect(h.changes.at(-1)?.auto).toEqual({ on: true, available: true });
      const listed = await h.relay.handleApp({}, { type: "review_cards_list_request", v: 1, id: "l1", conversationIds: [conversationId] });
      expect(listed).toMatchObject({ auto: { [conversationId]: { on: true, available: true } } });
      expect((listed as { auto: Record<string, { creating?: boolean }> }).auto[conversationId]?.creating).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("ターンの途中の発話では、そのターンで覚えた編集・put・念押しを保ち、prompt_id だけ新しくする", async () => {
    const h = relayHarness();
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p1" }));
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p2" }));
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p2" })).block).toBe(reviewAutoStopText("s-room"));
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p2", stopHookActive: true })).block).toBeUndefined();

      // put を出したあとに入った発話でも、put を忘れて念押ししない。
      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p3" }));
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      await h.relay.handleCli({
        type: "review_cards_request", v: 1, id: "cli-put", op: "put", cwd: h.sessions[0]!.cwd, conversation: "s-room",
        input: { cards: [{ kind: "text", title: "文言", ask: "伝わりますか。", show: [{ type: "text", text: "保存" }] }] },
      });
      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p4" }));
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p4" })).block).toBeUndefined();

      // 終わったあとの発話は新しいターン（前のターンの印を引き継がない）。
      h.relay.handleHook(hook({ event: "UserPromptSubmit", promptId: "p5" }));
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p5" })).block).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("カードの一覧とスイッチは会話の一覧の取得を待たない（会話の記録から決める・無ければ短く打ち切る）", async () => {
    const root = tempRoot();
    try {
      const store = new ReviewCardsStore(join(root, "review-cards"));
      const hanging = () => new Promise<SessionInfo[]>(() => {});
      const withRecord = new ReviewCardsRelay({
        store, listSessions: hanging, titleFor: () => null, hub: { submitReviewAnswer: async () => {} },
        conversationRecord: (id) => id === conversationId ? { name: "s-room", cwd: root, claudeHooks: false } : undefined,
      });
      const started = Date.now();
      expect(await withRecord.handleApp({}, { type: "review_cards_list_request", v: 1, id: "l1", conversationIds: [conversationId, "other"] }))
        .toMatchObject({ decks: [], auto: { [conversationId]: { on: false, available: false, reason: "no_hook" }, other: { on: false, available: true } } });
      expect(await withRecord.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId: "other", on: true }))
        .toMatchObject({ ok: true, auto: { on: true, available: true } });
      expect(Date.now() - started).toBeLessThan(500);

      const fallback = new ReviewCardsRelay({
        store, listSessions: hanging, titleFor: () => null, hub: { submitReviewAnswer: async () => {} }, autoLookupTimeoutMs: 50,
      });
      const listed = await fallback.handleApp({}, { type: "review_cards_list_request", v: 1, id: "l2", conversationIds: [conversationId] });
      expect(listed).toMatchObject({ type: "review_cards_list_response", decks: [] });
      expect(listed).not.toHaveProperty("auto");
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("確認カードの自動: hub の処理の終わりの知らせ", () => {
  it("SessionHub は処理中の記録が終わったときと会話の退役で観測者へ知らせる", () => {
    const root = tempRoot();
    const done: string[] = [];
    const retired: string[] = [];
    const hub = new SessionHub({
      runner: async () => ok(""), heartbeatDir: join(root, "heartbeats"), metadataStore: new SessionMetadataStore(join(root, "sessions")),
      timeoutSeconds: 1800, chatReceiptsPath: join(root, "receipts.json"),
      onProcessingDone: (session, event) => done.push(`${session}:${event}`),
      onSessionRetired: (session) => retired.push(session),
    });
    try {
      hub.handleRelayMessage({ type: "session_processing", session: "s-room", state: "active", event: "UserPromptSubmit" });
      expect(done).toEqual([]);
      hub.handleRelayMessage({ type: "session_processing", session: "s-room", state: "done", event: "Stop" });
      expect(done).toEqual(["s-room:Stop"]);
      hub.opsRetireSession("s-room");
      expect(retired).toEqual(["s-room"]);
    } finally {
      hub.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("確認カードの自動: 終わりを取りこぼしたターンの記録", () => {
  function harness(processing: () => boolean) {
    const root = tempRoot();
    const relay = new ReviewCardsRelay({
      store: new ReviewCardsStore(join(root, "review-cards")), listSessions: async () => [], titleFor: () => null,
      hub: { submitReviewAnswer: async () => {} },
      conversationRecord: (id) => id === conversationId ? { name: "s-room", cwd: root, claudeHooks: true } : undefined,
      sessionProcessing: () => processing(),
    });
    const changes: ReviewCardsAutoChanged[] = [];
    relay.connect({}, (line) => {
      const message = decodeHubServerLine(line.trimEnd());
      if (message?.type === "review_cards_update" && message.payload.type === "review_cards_auto_changed") changes.push(message.payload);
    });
    return { relay, changes, close: () => rmSync(root, { recursive: true, force: true }) };
  }
  /** hubDaemon と同じ順番: relay の知らせ（observeProcessing）→ フックの問い合わせ（handleHook）。 */
  const submit = (relay: ReviewCardsRelay, promptId: string): void => {
    relay.observeProcessing({ session: "s-room", state: "active", event: "UserPromptSubmit" });
    relay.handleHook(hook({ event: "UserPromptSubmit", promptId }));
  };

  it("hub が処理中と見ていない会話の UserPromptSubmit は新しいターンとし、残った記録（編集・作成中）を引き継がない", async () => {
    let processing = false;
    const h = harness(() => processing);
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      submit(h.relay, "p1");
      processing = true;
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p1" })).block).toBeDefined();
      expect(h.changes.at(-1)?.auto.creating).toBe(true);
      // 止める答えがフックに届かず、続く完了の知らせも落ちた（hub の記録は残る）。そのあと hub は処理の終わりを確定した。
      processing = false;
      submit(h.relay, "p2");
      expect(h.changes.at(-1)?.auto).toEqual({ on: true, available: true });
      // 何も変えていないターンでは念押ししない。
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p2" })).block).toBeUndefined();
    } finally {
      h.close();
    }
  });

  it("hub が処理中と見ている間の UserPromptSubmit はターンの途中の発話として記録を保つ", async () => {
    let processing = false;
    const h = harness(() => processing);
    try {
      await h.relay.handleApp({}, { type: "review_cards_auto_set", v: 1, requestId: "r1", conversationId, on: true });
      submit(h.relay, "p1");
      processing = true;
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "PostToolUse", editedFiles: true });
      submit(h.relay, "p2");
      expect(h.relay.handleHook(hook({ event: "Stop", promptId: "p2" })).block).toBe(reviewAutoStopText("s-room"));
      // サブエージェントの始まりは見分けに使わない（処理中でなくても本体の記録を消さない）。
      processing = false;
      h.relay.observeProcessing({ session: "s-room", state: "active", event: "UserPromptSubmit", subagent: true });
      expect(h.changes.at(-1)?.auto.creating).toBe(true);
    } finally {
      h.close();
    }
  });
});

describe("確認カードの自動: relay の知らせの順番", () => {
  it("hubDaemon は relay の知らせを、確認カードの判定 → hub の順で渡す（判定は当てはめる前の処理中の状態を見る）", () => {
    const order: string[] = [];
    let processing = false;
    const hub = { handleRelayMessage: () => { order.push("hub"); processing = true; } };
    const reviewCards = { observeProcessing: () => { order.push(`review:${processing ? "processing" : "idle"}`); } };
    routeRelayMessage({ type: "session_processing", session: "s-room", state: "active", event: "UserPromptSubmit" }, reviewCards, hub);
    expect(order).toEqual(["review:idle", "hub"]);
    // session_processing 以外は確認カードの判定へ渡さない。
    routeRelayMessage({ type: "subagent_lifecycle", session: "s-room", event: "start", agentId: "a1" }, reviewCards, hub);
    expect(order).toEqual(["review:idle", "hub", "hub"]);
  });
});
