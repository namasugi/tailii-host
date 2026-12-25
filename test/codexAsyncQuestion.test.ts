// Codex の非同期質問（request_user_input_async, codex-async-question）と stdin 承認（writeStdin）の単体テスト。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { CodexAppServerRequestContext, CodexAppServerThreadOptions } from "../src/codex/codexAppServer.js";
import type { QuestionPromptQuestion } from "../src/protocol/messages.js";
import { tagCodexItemTurn } from "../src/codex/codexAppServer.js";
import {
  CODEX_ASYNC_QUESTION_ID_PREFIX,
  codexAsyncQuestionId,
  codexAsyncQuestionItem,
  codexAsyncQuestionReplyDisplayText,
  codexAsyncQuestionReplyText,
} from "../src/codex/codexAsyncQuestion.js";
import {
  CODEX_WRITE_STDIN_TOOL_LABEL,
  CodexNativeTurnController,
  codexItemToChatOutput,
  codexWriteStdinApprovalSummary,
  type CodexNativeApproval,
  type CodexThreadClient,
} from "../src/codex/codexNativeTurnController.js";
import { splitShellWords } from "../src/shared/shellWords.js";

class FakeThread implements CodexThreadClient {
  readonly starts: { text: string }[] = [];
  readonly steers: { turnId: string; text: string }[] = [];
  steerError: Error | null = null;

  async startTurn(text: string): Promise<string> {
    this.starts.push({ text });
    return "turn-1";
  }

  async steerTurn(turnId: string, text: string): Promise<void> {
    this.steers.push({ turnId, text });
    if (this.steerError !== null) throw this.steerError;
  }

  async interruptTurn(): Promise<void> {}

  close(): void {}
}

/** 0.160 の App Server が流す非同期質問の item（id はツール呼び出しの call_id）。 */
function asyncItem(id: string, questions: { title: string; options: string[] | null }[]): Record<string, unknown> {
  return {
    type: "agentMessage", id, phase: "final_answer", memoryCitation: null, delivery: "async", questions,
    text: questions.map((q) => [q.title, ...(q.options ?? []).map((o) => `- ${o}`)].join("\n")).join("\n\n"),
  };
}

describe("codexAsyncQuestion（純ロジック）", () => {
  test("App Server / rollout の両方の形から質問を取り出し、非同期でないものは無視する", () => {
    expect(codexAsyncQuestionItem(asyncItem("call_1", [{ title: "どちら？", options: ["A", "B"] }])))
      .toEqual({ itemId: "call_1", questions: [{ index: 0, title: "どちら？", options: ["A", "B"] }] });
    // rollout（実機 2026-09-27 の形）。
    expect(codexAsyncQuestionItem({
      type: "AgentMessage", id: "call_lQg", phase: "final_answer", delivery: "async",
      content: [{ type: "Text", text: "Q\n- x" }],
      questions: [{ title: "Q", options: null }],
    })).toEqual({ itemId: "call_lQg", questions: [{ index: 0, title: "Q", options: [] }] });
    // 不正な要素を飛ばしても元の番号を保つ（質問 id の番号を TUI とずらさない）。
    expect(codexAsyncQuestionItem(asyncItem("call_2", [{ title: " ", options: null }, { title: "本物", options: null }]))
      ?.questions.map((q) => q.index)).toEqual([1]);
    expect(codexAsyncQuestionItem({ type: "agentMessage", id: "a", text: "普通の回答", phase: "final_answer" })).toBeNull();
    expect(codexAsyncQuestionItem({ type: "agentMessage", id: "a", delivery: "async", questions: [{ title: " " }] }))
      .toBeNull();
  });

  test("回答の封筒は TUI と同じ形（辞書順キー・質問 id は JSON 配列文字列）で、表示用には `> 質問` へ戻る", () => {
    expect(codexAsyncQuestionId("call_1", 0)).toBe('["request_user_input_async","call_1",0]');
    const text = codexAsyncQuestionReplyText([
      { itemId: "call_1", index: 0, title: "どちら？\n補足", answer: "A" },
      { itemId: "call_1", index: 1, title: "名前は？", answer: "foo" },
    ]);
    expect(text).toBe(
      "<send_user_message_question_reply>\n"
      + '[{"answer":"A","question":"どちら？ 補足","questionItemId":"[\\"request_user_input_async\\",\\"call_1\\",0]"},'
      + '{"answer":"foo","question":"名前は？","questionItemId":"[\\"request_user_input_async\\",\\"call_1\\",1]"}]\n'
      + "</send_user_message_question_reply>",
    );
    expect(codexAsyncQuestionReplyDisplayText(text)).toBe("> どちら？ 補足\n\nA\n\n> 名前は？\n\nfoo");
    // TUI のテストと同じ単体オブジェクト形 / IDE 文脈の前置き。
    expect(codexAsyncQuestionReplyDisplayText(
      '<send_user_message_question_reply>{"questionItemId":"one","question":"First?","answer":"Yes"}</send_user_message_question_reply>',
    )).toBe("> First?\n\nYes");
    expect(codexAsyncQuestionReplyDisplayText(
      "# Context from my IDE setup:\n…\n## My request for Codex:\n"
      + '<send_user_message_question_reply>[{"questionItemId":"one","question":"Q","answer":"A"}]</send_user_message_question_reply>',
    )).toBe("> Q\n\nA");
    // 引用・後続テキスト・空配列・壊れた JSON は封筒とみなさない。
    expect(codexAsyncQuestionReplyDisplayText("Quoted: <send_user_message_question_reply>{}</send_user_message_question_reply>"))
      .toBeNull();
    expect(codexAsyncQuestionReplyDisplayText("<send_user_message_question_reply>[]</send_user_message_question_reply>"))
      .toBeNull();
    expect(codexAsyncQuestionReplyDisplayText("<send_user_message_question_reply>[{]</send_user_message_question_reply>"))
      .toBeNull();
    expect(codexAsyncQuestionReplyDisplayText("普通の発話")).toBeNull();
  });

  test("質問文は 512 バイトで文字の途中を切らずに切り詰める", () => {
    const long = "あ".repeat(200); // 600 バイト
    const text = codexAsyncQuestionReplyText([{ itemId: "c", index: 0, title: long, answer: "x" }]);
    const display = codexAsyncQuestionReplyDisplayText(text)!;
    expect(display).toBe(`> ${"あ".repeat(170)}\n\nx`);
  });

  test("回答の封筒の userMessage は live でも `> 質問\\n\\n回答` で出す", () => {
    const envelope = codexAsyncQuestionReplyText([{ itemId: "call_1", index: 0, title: "どちら？", answer: "A" }]);
    expect(codexItemToChatOutput({ id: "u1", type: "userMessage", content: [{ type: "text", text: envelope }] }))
      .toEqual({ type: "chat_output", v: 1, streamId: "codex-item-u1", role: "user", text: "> どちら？\n\nA", eof: true });
  });
});

describe("CodexNativeTurnController: 非同期質問", () => {
  async function setup(options: {
    broker?: (approval: CodexNativeApproval) => void;
    initialItems?: Record<string, unknown>[];
    initialActiveTurnId?: string | null;
    startTurn?: boolean;
    skippedAsyncQuestionsPath?: string;
    duringOpen?: (options: CodexAppServerThreadOptions) => void;
  } = {}) {
    const thread = Object.assign(new FakeThread(), {
      initialItems: options.initialItems ?? [],
      initialActiveTurnId: options.initialActiveTurnId ?? null,
    });
    let openOptions: CodexAppServerThreadOptions | null = null;
    const connections: CodexAppServerThreadOptions[] = [];
    const prompts: { session: string; id: string; questions: QuestionPromptQuestion[] }[] = [];
    const dismissed: string[] = [];
    const chats: { itemId: string; payload: unknown }[] = [];
    const controller = new CodexNativeTurnController({
      appServer: { openThread: async (opts) => {
        openOptions = opts;
        connections.push(opts);
        options.duringOpen?.(opts);
        return thread;
      } },
      onQuestion: (event) => prompts.push(event),
      onQuestionDismiss: (_session, id) => dismissed.push(id),
      onChatItem: (event) => chats.push(event),
      asyncPromptNonce: "n",
      skippedAsyncQuestionsPath: options.skippedAsyncQuestionsPath,
      approvalBroker: async (approval) => {
        options.broker?.(approval);
        return "allow";
      },
    });
    if (options.startTurn === false) {
      await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    } else {
      await controller.startTurn({ session: "work", threadId: "thread-1", cwd: "/tmp/work", text: "go" });
    }
    const notify = (method: string, params: Record<string, unknown>) =>
      openOptions!.onNotification?.({ method, params: { threadId: "thread-1", ...params } });
    return { thread, controller, prompts, dismissed, chats, notify, connections,
      request: () => openOptions!.onServerRequest! };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const PROMPT_1 = "codex-async:thread-1:call_1#0:n-1";

  test("実行中の質問を止まらない設問（codex-async: 接頭辞）として出し、回答は封筒にして質問した turn へ steer する", async () => {
    const { thread, controller, prompts, dismissed, chats, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "どちら？", options: ["A", "B"] }]) });
    // 本文は最終回答と同じ吹き出しで残る。
    expect(chats.map((c) => c.itemId)).toEqual(["call_1"]);
    expect(prompts).toEqual([{
      session: "work", id: PROMPT_1,
      questions: [{
        questionKey: JSON.stringify(["thread-1", "turn-1", "call_1", 0]),
        header: "Codex の質問", question: "どちら？", multiSelect: false,
        options: [{ label: "A", description: "" }, { label: "B", description: "" }],
      }],
    }]);
    expect(PROMPT_1.startsWith(CODEX_ASYNC_QUESTION_ID_PREFIX)).toBe(true);
    // 同じ item の再送で出し直さない。
    notify("item/completed", { item: asyncItem("call_1", [{ title: "どちら？", options: ["A", "B"] }]) });
    expect(prompts).toHaveLength(1);

    expect(controller.answerQuestion(PROMPT_1, [
      { questionIndex: 0, selectedOptionIndexes: [1], multiSelect: false },
    ])).toBe(true);
    expect(dismissed).toEqual([PROMPT_1]);
    await flush();
    expect(thread.starts.map((s) => s.text)).toEqual(["go"]);
    expect(thread.steers).toEqual([{
      turnId: "turn-1",
      text: codexAsyncQuestionReplyText([{ itemId: "call_1", index: 0, title: "どちら？", answer: "B" }]),
    }]);
    // 回答済みの id は二度受けない。
    expect(controller.answerQuestion(PROMPT_1, [])).toBe(false);
  });

  test("スキップした質問だけを閉じ、再起動後も残りだけを復元する", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-async-skip-"));
    try {
      const skippedAsyncQuestionsPath = join(dir, "skipped.json");
      const { thread, controller, prompts, notify } = await setup({ skippedAsyncQuestionsPath });
      const item = asyncItem("call_1", [{ title: "Q1", options: null }, { title: "Q2", options: null }]);
      tagCodexItemTurn(item, "turn-1");
      notify("item/completed", { item });
      const skip = { questionIndex: 0, selectedOptionIndexes: [], multiSelect: false, skip: true };
      expect(controller.answerQuestion(PROMPT_1, [{ ...skip, questionIndex: 2 }])).toBe(false);
      expect(controller.answerQuestion(PROMPT_1, [skip, skip])).toBe(false);
      expect(controller.answerQuestion(PROMPT_1, [skip])).toBe(true);
      expect(controller.answerQuestion(PROMPT_1, [skip])).toBe(false);
      expect(prompts.at(-1)!.questions).toMatchObject([{ question: "Q2" }]);
      expect(thread.steers).toEqual([]);

      const restarted = await setup({
        startTurn: false, initialActiveTurnId: "turn-1", initialItems: [item], skippedAsyncQuestionsPath,
      });
      expect(restarted.prompts[0]!.questions).toMatchObject([{ question: "Q2" }]);
      expect(restarted.controller.answerQuestion(restarted.prompts[0]!.id, [skip])).toBe(true);
      expect(restarted.dismissed).toEqual([restarted.prompts[0]!.id]);
      expect(restarted.thread.steers).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("質問の並びが変わるたびに設問 id を変え、回答は提示した並びの item / 番号へ戻す", async () => {
    const { thread, controller, prompts, dismissed, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q1", options: ["A"] }]) });
    notify("item/completed", { item: asyncItem("call_2", [{ title: "Q2", options: null }, { title: "Q3", options: ["x", "y"] }]) });
    const second = "codex-async:thread-1:call_1#0:n-2";
    expect(prompts.map((p) => p.id)).toEqual([PROMPT_1, second]);
    // 置き換えでは前の id の dismiss を送らない（hub は上書きし、iOS は前の設問と見比べて下書きを引き継ぐ）。
    expect(dismissed).toEqual([]);
    expect(prompts.at(-1)?.questions.map((q) => (q as { question: string }).question)).toEqual(["Q1", "Q2", "Q3"]);

    controller.answerQuestion(second, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
      { questionIndex: 1, selectedOptionIndexes: [], otherText: " 自由記述 ", multiSelect: false },
      { questionIndex: 2, selectedOptionIndexes: [1], multiSelect: false },
    ]);
    await flush();
    expect(thread.steers.at(-1)?.text).toBe(codexAsyncQuestionReplyText([
      { itemId: "call_1", index: 0, title: "Q1", answer: "A" },
      { itemId: "call_2", index: 0, title: "Q2", answer: "自由記述" },
      { itemId: "call_2", index: 1, title: "Q3", answer: "y" },
    ]));
  });

  test("一部だけの回答では未回答の設問を残し、残りの回答も元の質問番号へ届ける", async () => {
    const { thread, controller, prompts, dismissed, notify } = await setup();
    const question = asyncItem("call_1", [
      { title: "Q1", options: ["A"] }, { title: "Q2", options: ["B"] },
    ]);
    notify("item/completed", { item: question });
    expect(controller.answerQuestion(PROMPT_1, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
    ])).toBe(true);
    expect(dismissed).toEqual([]);
    const remaining = prompts.at(-1)!;
    expect(remaining.id).not.toBe(PROMPT_1);
    expect(remaining.questions.map((q) => q.question)).toEqual(["Q2"]);
    expect(remaining.questions[0]?.questionKey).toBe(prompts[0]?.questions[1]?.questionKey);
    notify("item/completed", { item: question });
    expect(prompts).toHaveLength(2);
    expect(controller.answerQuestion(remaining.id, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
    ])).toBe(true);
    await flush();
    expect(thread.steers.map((s) => s.text)).toEqual([
      codexAsyncQuestionReplyText([{ itemId: "call_1", index: 0, title: "Q1", answer: "A" }]),
      codexAsyncQuestionReplyText([{ itemId: "call_1", index: 1, title: "Q2", answer: "B" }]),
    ]);
  });

  test.each([
    { name: "空配列", answers: [] },
    { name: "空白だけ", answers: [{ questionIndex: 0, selectedOptionIndexes: [], otherText: "  ", multiSelect: false }] },
    { name: "範囲外の選択肢", answers: [{ questionIndex: 0, selectedOptionIndexes: [9], multiSelect: false }] },
    { name: "範囲外の設問", answers: [{ questionIndex: 9, selectedOptionIndexes: [0], multiSelect: false }] },
  ])("有効な回答がない送信（$name）では設問を再表示し、回答本文を送らない", async ({ answers }) => {
    const { thread, controller, prompts, dismissed, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    expect(controller.answerQuestion(PROMPT_1, answers)).toBe(true);
    expect(dismissed).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.id).not.toBe(PROMPT_1);
    expect(prompts[1]!.questions).toEqual(prompts[0]!.questions);
    await flush();
    expect(thread.steers).toEqual([]);
  });

  test("回答とすれ違って質問が追記されたら、古い id の回答は受けず、追記分も消さない", async () => {
    const { thread, controller, prompts, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q1", options: ["A"] }]) });
    // iOS が 1 問のシートに答えて送った直後に 2 問目が届く（hub は新しい id へ置き換える）。
    notify("item/completed", { item: asyncItem("call_2", [{ title: "Q2", options: ["B"] }]) });
    expect(controller.answerQuestion(PROMPT_1, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
    ])).toBe(false);
    await flush();
    expect(thread.steers).toEqual([]);
    // 2 問とも新しい id で答えられる。
    const current = prompts.at(-1)!;
    expect(current.questions).toHaveLength(2);
    expect(controller.answerQuestion(current.id, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
      { questionIndex: 1, selectedOptionIndexes: [0], multiSelect: false },
    ])).toBe(true);
    await flush();
    expect(thread.steers.at(-1)?.text).toBe(codexAsyncQuestionReplyText([
      { itemId: "call_1", index: 0, title: "Q1", answer: "A" },
      { itemId: "call_2", index: 0, title: "Q2", answer: "B" },
    ]));
    // 回答の直後に届いた質問は新しい id。
    notify("item/completed", { item: asyncItem("call_3", [{ title: "Q3", options: ["C"] }]) });
    expect(prompts.at(-1)?.id).toBe("codex-async:thread-1:call_3#0:n-3");
  });

  test("他のクライアントが途中の質問に答えたら id を変え、iPhone の古い並びの回答を別の質問へ届けない", async () => {
    const { thread, controller, prompts, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [
      { title: "Q1", options: ["a"] }, { title: "Q2", options: ["b"] }, { title: "Q3", options: ["c"] },
    ]) });
    const tuiReply = codexAsyncQuestionReplyText([{ itemId: "call_1", index: 1, title: "Q2", answer: "b" }]);
    notify("item/completed", { item: { id: "u9", type: "userMessage", content: [{ type: "text", text: tuiReply }] } });
    expect(prompts.at(-1)?.questions.map((q) => (q as { question: string }).question)).toEqual(["Q1", "Q3"]);
    expect(controller.answerQuestion(PROMPT_1, [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
      { questionIndex: 1, selectedOptionIndexes: [0], multiSelect: false },
      { questionIndex: 2, selectedOptionIndexes: [0], multiSelect: false },
    ])).toBe(false);
    await flush();
    expect(thread.steers).toEqual([]);
  });

  test("他のクライアント（TUI / デスクトップ）の回答で該当する質問を閉じ、二重回答を防ぐ", async () => {
    const { prompts, dismissed, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q1", options: ["A"] }, { title: "Q2", options: ["B"] }]) });
    const tuiReply = codexAsyncQuestionReplyText([{ itemId: "call_1", index: 0, title: "Q1", answer: "A" }]);
    notify("item/completed", { item: { id: "u9", type: "userMessage", content: [{ type: "text", text: tuiReply }] } });
    // 1 問目が消え、残りの 1 問が新しい id で出し直される（置き換えなので前の id の dismiss は無い）。
    expect(dismissed).toEqual([]);
    expect(prompts.at(-1)?.id).toBe("codex-async:thread-1:call_1#1:n-2");
    expect(prompts.at(-1)?.questions).toHaveLength(1);
    // 旧デスクトップ形式（item id だけで指す）は item の全問を閉じる。
    const legacy = '<send_user_message_question_reply>[{"questionItemId":"call_1","question":"Q2","answer":"B"}]</send_user_message_question_reply>';
    notify("item/completed", { item: { id: "u10", type: "userMessage", content: [{ type: "text", text: legacy }] } });
    // 全問が外れたら設問を閉じる。
    expect(dismissed).toEqual(["codex-async:thread-1:call_1#1:n-2"]);
  });

  test("turn が終わると未回答の質問を締め切る（TUI と同じ）", async () => {
    const { prompts, dismissed, notify, controller } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    expect(prompts).toHaveLength(1);
    expect(dismissed).toEqual([PROMPT_1]);
    expect(controller.answerQuestion(PROMPT_1, [])).toBe(false);
  });

  test("通常入力は未回答設問を閉じ、再通知で後続の設問を閉じない", async () => {
    const { controller, prompts, dismissed, notify } = await setup();
    const question = asyncItem("call_1", [{ title: "Q1", options: ["A"] }]);
    notify("item/completed", { item: question });
    const input = { id: "u1", type: "userMessage", content: [{ type: "text", text: "その前に相談です" }] };
    notify("item/started", { turnId: "turn-1", item: input });
    expect(dismissed).toEqual([PROMPT_1]);
    notify("item/completed", { item: question });
    expect(prompts).toHaveLength(1);
    notify("item/completed", { item: asyncItem("call_2", [{ title: "Q2", options: ["B"] }]) });
    const next = prompts.at(-1)!;
    expect(next.questions.map((q) => q.question)).toEqual(["Q2"]);
    notify("item/completed", { turnId: "turn-1", item: input });
    expect(dismissed).toEqual([PROMPT_1]);
    expect(controller.answerQuestion(next.id, [])).toBe(true);
  });

  test("別 thread / 古い turn のユーザー入力や空の記録では、現在の設問を閉じない", async () => {
    const { dismissed, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    const input = { id: "u1", type: "userMessage", content: [{ type: "text", text: "別の入力" }] };
    notify("item/completed", { threadId: "child", turnId: "turn-1", item: input });
    notify("item/completed", { turnId: "turn-old", item: input });
    for (const [index, content] of [
      [], [{}], [{ type: "text", text: "" }], [{ type: "text", text: " \n" }],
      [{ type: "image" }], [{ type: "localImage", path: "" }],
    ].entries()) {
      notify("item/completed", { item: { id: `empty-${index}`, type: "userMessage", content } });
    }
    expect(dismissed).toEqual([]);
  });

  test.each([
    { type: "image", url: "data:image/png;base64,AAAA" },
    { type: "image", fileId: "file-1" },
    { type: "localImage", path: "/tmp/image.png" },
    { type: "audio", url: "data:audio/wav;base64,AAAA" },
    { type: "localAudio", path: "/tmp/audio.wav" },
    { type: "skill", name: "review", path: "/tmp/SKILL.md" },
    { type: "mention", name: "file", path: "/tmp/file.ts" },
  ])("添付・スキル・参照だけの通常入力（%j）でも未回答設問を閉じる", async (part) => {
    const { dismissed, notify } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    notify("item/completed", { item: { id: "u1", type: "userMessage", content: [part] } });
    expect(dismissed).toEqual([PROMPT_1]);
  });

  test("切断後は通常メッセージの後にある未回答設問だけを復元する", async () => {
    const { thread, controller, prompts, dismissed, notify, connections } = await setup();
    const tagged = (item: Record<string, unknown>) => {
      tagCodexItemTurn(item, "turn-1");
      return item;
    };
    const oldQuestion = tagged(asyncItem("call_1", [{ title: "前の質問", options: ["A"] }]));
    const input = tagged({ id: "u1", type: "userMessage", content: [{ type: "text", text: "先にこちらを進めて" }] });
    const newQuestion = tagged(asyncItem("call_2", [{ title: "最新の質問", options: ["B"] }]));
    for (const item of [oldQuestion, input, newQuestion]) notify("item/completed", { item });
    const previousID = prompts.at(-1)!.id;
    connections[0]!.onDisconnect?.(new Error("connection closed"));
    expect(dismissed).toEqual([PROMPT_1, previousID]);
    thread.initialActiveTurnId = "turn-1";
    thread.initialItems = [oldQuestion, input, newQuestion];
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    expect(prompts).toHaveLength(3);
    expect(prompts.at(-1)!.id).not.toBe(previousID);
    expect(prompts.at(-1)!.questions).toEqual([
      { questionKey: JSON.stringify(["thread-1", "turn-1", "call_2", 0]),
        header: "Codex の質問", question: "最新の質問", multiSelect: false, options: [{ label: "B", description: "" }] },
    ]);
    notify("item/completed", { item: input });
    expect(dismissed).toEqual([PROMPT_1, previousID]);
  });

  test("再接続後は古い接続から遅れて届いた入力・切断通知で新しい設問を消さない", async () => {
    const { thread, controller, prompts, dismissed, notify, connections } = await setup();
    const oldConnection = connections[0]!;
    controller.closeSession("work");
    thread.initialActiveTurnId = "turn-1";
    await controller.subscribeSession({ session: "work", threadId: "thread-1", cwd: "/tmp/work" });
    notify("item/completed", { item: asyncItem("call_1", [{ title: "現在の質問", options: ["A"] }]) });
    const promptID = prompts.at(-1)!.id;
    oldConnection.onNotification?.({ method: "item/completed", params: {
      threadId: "thread-1", turnId: "turn-1",
      item: { id: "late-user", type: "userMessage", content: [{ type: "text", text: "古い接続の入力" }] },
    } });
    oldConnection.onDisconnect?.(new Error("late disconnect"));
    expect(dismissed).toEqual([]);
    expect(controller.answerQuestion(promptID, [])).toBe(true);
  });

  test("接続を畳むと締め切り、状態も残さない", async () => {
    const { dismissed, notify, controller } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    controller.closeSession("work");
    expect(dismissed).toEqual([PROMPT_1]);
    expect(controller.answerQuestion(PROMPT_1, [])).toBe(false);
  });

  test("答えないと進まない設問の間は出さず、それが終わったら出し直す", async () => {
    const { controller, prompts, notify, request } = await setup();
    notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    const blocking = request()({
      id: "rpc-q1", method: "item/tool/requestUserInput",
      params: { threadId: "thread-1", turnId: "turn-1", itemId: "i", questions: [
        { id: "k", header: "H", question: "止まる設問", options: [{ label: "OK", description: "" }] },
      ] },
    });
    // 止まる設問の表示中に来た非同期質問は出さない（hub の未回答の設問を上書きしない）。
    notify("item/completed", { item: asyncItem("call_2", [{ title: "Q2", options: ["B"] }]) });
    expect(prompts.map((p) => p.id)).toEqual([PROMPT_1, "codex-question:thread-1:rpc-q1"]);
    controller.answerQuestion("codex-question:thread-1:rpc-q1", [
      { questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false },
    ]);
    await blocking;
    expect(prompts.at(-1)?.id).toBe("codex-async:thread-1:call_1#0:n-2");
    expect(prompts.at(-1)?.questions).toHaveLength(2);
  });

  test("ターン切替で旧設問が期限切れになり、遅れて届いた旧ターンのイベントを混ぜない", async () => {
    const { thread, controller, prompts, dismissed, notify, request } = await setup();
    const item = asyncItem("call_1", [{ title: "同じ文面", options: ["A"] }]);
    notify("item/completed", { turnId: "turn-1", item });
    notify("turn/started", { turn: { id: "turn-2" } });
    expect(controller.answerQuestion(PROMPT_1, [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }]))
      .toBe(false);
    expect(controller.answerQuestion(PROMPT_1, [{ questionIndex: 0, selectedOptionIndexes: [], multiSelect: false, skip: true }]))
      .toBe(false);
    expect(dismissed).toEqual([PROMPT_1]);
    notify("item/completed", { turnId: "turn-2", item });
    notify("turn/started", { turn: { id: "turn-1" } });
    notify("turn/started", { turn: { id: "turn-2" } });
    notify("turn/completed", { turn: { id: "turn-1" } });
    notify("item/completed", { turnId: "turn-1", item: asyncItem("late", [{ title: "旧質問", options: null }]) });
    notify("item/started", { turnId: "turn-1", item: {
      id: "late-input", type: "userMessage", content: [{ type: "text", text: "古い入力" }],
    } });
    await expect(request()({
      id: "late", method: "item/tool/requestUserInput",
      params: { threadId: "thread-1", turnId: "turn-1", questions: [{ id: "late" }] },
    })).resolves.toEqual({ answers: {} });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.questions).toHaveLength(1);
    expect(prompts[1]?.questions[0]?.questionKey).not.toBe(prompts[0]?.questions[0]?.questionKey);
    expect(controller.answerQuestion(prompts[1]!.id, [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }]))
      .toBe(true);
    expect(thread.steers.map(({ turnId }) => turnId)).toEqual(["turn-2"]);
  });

  test("接続を開く途中に来た停止型の設問は turn/started の後で処理する", async () => {
    let response: Promise<unknown> | undefined;
    const { controller, prompts } = await setup({
      startTurn: false,
      duringOpen: ({ onNotification, onServerRequest }) => {
        onNotification?.({ method: "turn/started", params: { threadId: "thread-1", turn: { id: "turn-2" } } });
        response = onServerRequest?.({
          id: "startup", method: "item/tool/requestUserInput",
          params: { threadId: "thread-1", turnId: "turn-2", questions: [{ id: "q", options: [{ label: "A" }] }] },
        });
      },
    });
    expect(prompts).toHaveLength(1);
    expect(controller.answerQuestion(prompts[0]!.id, [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }]))
      .toBe(true);
    await expect(response).resolves.toEqual({ answers: { q: { answers: ["A"] } } });
  });

  test("停止型の設問は配送結果まで順番を保ち、裏の設問は回答・取消で表示を変えない", async () => {
    const { controller, prompts, dismissed, notify, request } = await setup();
    const callbacks = new Map<string, (sent: boolean) => void>();
    const ask = (id: string): Promise<unknown> => {
      const context: CodexAppServerRequestContext = {
        connectionId: "conn", signal: new AbortController().signal,
        onResponse: (callback) => { callbacks.set(id, callback); },
      };
      return request()({
        id, method: "item/tool/requestUserInput",
        params: { threadId: "thread-1", turnId: "turn-1", questions: [
          { id, options: [{ label: id }] },
        ] },
      }, context);
    };
    const idFor = (id: string): string => `codex-question:thread-1:conn:${id}`;
    const first = ask("one");
    const cancelled = ask("cancelled");
    const second = ask("two");
    const third = ask("three");
    const answer = [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }];
    expect(prompts.map(({ id }) => id)).toEqual([idFor("one")]);
    expect(await controller.answerQuestionWithReceipt(idFor("two"), answer)).toBe(false);
    callbacks.get("cancelled")!(false);
    await expect(cancelled).resolves.toEqual({ answers: {} });
    expect(dismissed).toEqual([]);
    const receipt = controller.answerQuestionWithReceipt(idFor("one"), answer);
    await expect(first).resolves.toEqual({ answers: { one: { answers: ["one"] } } });
    expect(prompts.map(({ id }) => id)).toEqual([idFor("one")]);
    callbacks.get("one")!(true);
    await expect(receipt).resolves.toBe(true);
    expect(prompts.map(({ id }) => id)).toEqual([idFor("one"), idFor("two")]);
    notify("turn/completed", { turn: { id: "turn-1" } });
    await expect(second).resolves.toEqual({ answers: {} });
    await expect(third).resolves.toEqual({ answers: {} });
    callbacks.get("two")!(true);
    callbacks.get("three")!(true);
    expect(dismissed).toEqual([idFor("two")]);
    expect(prompts).toHaveLength(2);
  });

  test("子スレッドを閉じると親の設問だけが残り、親のアーカイブで全部閉じる", async () => {
    const { controller, prompts, dismissed, notify, request } = await setup();
    const ask = (id: string, threadId: string, turnId: string) => request()({
      id, method: "item/tool/requestUserInput",
      params: { threadId, turnId, questions: [{ id }] },
    });
    notify("item/completed", { turnId: "turn-1", item: asyncItem("call_1", [{ title: "親の非同期", options: null }]) });
    const child = ask("one", "child", "child-1");
    const parent = ask("two", "thread-1", "turn-1");
    const queuedChild = ask("three", "child", "child-1");
    notify("turn/completed", { threadId: "child", turn: { id: "earlier" } });
    expect(prompts.map(({ id }) => id)).toEqual([PROMPT_1, "codex-question:child:one"]);
    await expect(ask("late", "child", "earlier")).resolves.toEqual({ answers: {} });
    notify("thread/closed", { threadId: "child" });
    notify("thread/closed", { threadId: "child" });
    await expect(child).resolves.toEqual({ answers: {} });
    await expect(queuedChild).resolves.toEqual({ answers: {} });
    await expect(ask("after-close", "child", "child-1")).resolves.toEqual({ answers: {} });
    expect(prompts.map(({ id }) => id)).toEqual([PROMPT_1, "codex-question:child:one", "codex-question:thread-1:two"]);
    notify("thread/archived", { threadId: "thread-1" });
    await expect(parent).resolves.toEqual({ answers: {} });
    notify("thread/archived", { threadId: "thread-1" });
    notify("turn/started", { turn: { id: "late-root" } });
    notify("item/completed", { turnId: "late-root", item: asyncItem("call_2", [{ title: "遅着", options: null }]) });
    await expect(ask("after-archive", "thread-1", "late-root")).resolves.toEqual({ answers: {} });
    expect(dismissed).toEqual(["codex-question:thread-1:two"]);
    expect(controller.answerQuestion(PROMPT_1, [])).toBe(false);
    expect(controller.answerQuestion("codex-question:thread-1:two", [])).toBe(false);
    expect(prompts).toHaveLength(3);
  });

  test("切断時の一括取消で待機していた設問を一瞬でも提示しない", async () => {
    const { prompts, dismissed, connections, request } = await setup();
    const listeners: ((sent: boolean) => void)[] = [];
    const context: CodexAppServerRequestContext = {
      connectionId: "conn", signal: new AbortController().signal,
      onResponse: (callback) => listeners.push(callback),
    };
    const params = { threadId: "thread-1", turnId: "turn-1", questions: [{ id: "q" }] };
    const first = request()({ id: "one", method: "item/tool/requestUserInput", params }, context);
    const second = request()({ id: "two", method: "item/tool/requestUserInput", params }, context);
    for (const cancel of listeners) cancel(false);
    connections[0]!.onDisconnect?.(new Error("connection closed"));
    await Promise.all([first, second]);
    expect(prompts.map(({ id }) => id)).toEqual(["codex-question:thread-1:conn:one"]);
    expect(dismissed).toEqual(["codex-question:thread-1:conn:one"]);
  });

  test("回答が届かなかったとき: turn が替わっていれば締め切り、timeout・切断は「届いたか不明」と注記する", async () => {
    const first = await setup();
    first.thread.steerError = new Error("connection closed");
    first.notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    first.controller.answerQuestion(PROMPT_1, [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }]);
    await flush();
    expect((first.chats.at(-1)?.payload as { text: string }).text).toContain("届いたか確認できませんでした");

    const second = await setup();
    second.thread.steerError = new Error("expected active turn id turn-1 but found turn-2");
    second.notify("item/completed", { item: asyncItem("call_1", [{ title: "Q", options: ["A"] }]) });
    second.controller.answerQuestion(PROMPT_1, [{ questionIndex: 0, selectedOptionIndexes: [0], multiSelect: false }]);
    await flush();
    expect((second.chats.at(-1)?.payload as { text: string }).text).toContain("作業が終わっていた");
    // 新しい turn は始めない（hub の送信キューと turn/start を競合させない）。
    expect(second.thread.starts.map((s) => s.text)).toEqual(["go"]);
  });

  test("開いた時点で実行中の turn にある未回答の質問を復元し、回答済み・別 turn の分は出さない", async () => {
    const tagged = (item: Record<string, unknown>, turnId: string) => {
      tagCodexItemTurn(item, turnId);
      return item;
    };
    const answered = codexAsyncQuestionReplyText([{ itemId: "call_a", index: 0, title: "A?", answer: "x" }]);
    const { prompts } = await setup({
      startTurn: false,
      initialActiveTurnId: "turn-9",
      initialItems: [
        tagged(asyncItem("call_old", [{ title: "前の turn", options: null }]), "turn-8"),
        tagged(asyncItem("call_a", [{ title: "A?", options: null }]), "turn-9"),
        tagged({ id: "u1", type: "userMessage", content: [{ type: "text", text: answered }] }, "turn-9"),
        tagged(asyncItem("call_b", [{ title: "B?", options: ["1", "2"] }]), "turn-9"),
      ],
    });
    expect(prompts).toEqual([{
      session: "work", id: "codex-async:thread-1:call_b#0:n-1",
      questions: [{ questionKey: JSON.stringify(["thread-1", "turn-9", "call_b", 0]),
        header: "Codex の質問", question: "B?", multiSelect: false,
        options: [{ label: "1", description: "" }, { label: "2", description: "" }] }],
    }]);
  });

  test("履歴の通常入力で未回答設問を閉じ、live の重複では後続の設問を閉じない", async () => {
    const tagged = (item: Record<string, unknown>) => {
      tagCodexItemTurn(item, "turn-9");
      return item;
    };
    const input = tagged({ id: "u1", type: "userMessage", content: [{ type: "text", text: "先にこちらを進めて" }] });
    const { prompts, dismissed, notify } = await setup({
      startTurn: false,
      initialActiveTurnId: "turn-9",
      initialItems: [
        tagged(asyncItem("call_a", [{ title: "前の質問", options: null }])),
        input,
        tagged(asyncItem("call_b", [{ title: "新しい質問", options: ["1", "2"] }])),
      ],
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.questions).toEqual([
      { questionKey: JSON.stringify(["thread-1", "turn-9", "call_b", 0]),
        header: "Codex の質問", question: "新しい質問", multiSelect: false,
        options: [{ label: "1", description: "" }, { label: "2", description: "" }] },
    ]);
    // snapshot と live の重複入力で、snapshot の後続設問を消さない。
    notify("item/completed", { turnId: "turn-9", item: input });
    expect(dismissed).toEqual([]);
  });

  test("stdin 承認は新しいコマンドの実行と見分けられる見出しと要約で出す", async () => {
    const approvals: CodexNativeApproval[] = [];
    const { request } = await setup({ broker: (approval) => approvals.push(approval) });
    await request()({
      id: 7, method: "item/commandExecution/requestApproval",
      params: {
        kind: "writeStdin", threadId: "thread-1", turnId: "turn-1", itemId: "item-1", approvalId: "ap-1",
        command: "write_stdin --session-id 12 'yes\n'", cwd: "/tmp/work",
      },
    });
    await request()({
      id: 8, method: "item/commandExecution/requestApproval",
      params: { kind: "command", threadId: "thread-1", turnId: "turn-1", itemId: "item-2", command: "npm test" },
    });
    expect(approvals.map((a) => [a.tool, a.summary])).toEqual([
      [CODEX_WRITE_STDIN_TOOL_LABEL, '実行中の端末 12 へ入力を送ります\n入力: "yes\\n"'],
      ["Bash", "npm test"],
    ]);
  });
});

describe("stdin 承認の要約", () => {
  test("shell の単語分割はクォートとエスケープを戻し、閉じていないクォートは null", () => {
    expect(splitShellWords("write_stdin --session-id 12 'y\n'")).toEqual(["write_stdin", "--session-id", "12", "y\n"]);
    expect(splitShellWords(`a "b \\"c\\" \\$d" e\\ f 'g'"'"'h'`)).toEqual(["a", 'b "c" $d', "e f", "g'h"]);
    expect(splitShellWords("'open")).toBeNull();
    expect(splitShellWords('"open')).toBeNull();
  });

  test("見た目を偽装できる文字（bidi・ゼロ幅・C1・行区切り）はエスケープし、長い入力は省略を明記する", () => {
    const tricky = `write_stdin --session-id 12 'a\u202eb\u0085c\u200b\u2028"q"\\x\n'`;
    expect(codexWriteStdinApprovalSummary(tricky, "r\u202e")).toBe(
      '実行中の端末 12 へ入力を送ります\n入力: "a\\u{202e}b\\u{85}c\\u{200b}\\u{2028}\\"q\\"\\\\x\\n"\n理由: r\\u{202e}',
    );
    const long = codexWriteStdinApprovalSummary(`write_stdin --session-id 1 ${"x".repeat(2005)}`, null);
    expect(long.endsWith('"…（残り 5 文字を省略）')).toBe(true);
  });

  test("読めない command は生のまま、理由があれば添える", () => {
    expect(codexWriteStdinApprovalSummary("weird", "needs input")).toBe("実行中の端末へ入力を送ります\nweird\n理由: needs input");
    expect(codexWriteStdinApprovalSummary(null, null)).toBe("実行中の端末へ入力を送ります");
  });
});
