// codexAutoReview.test.ts — Codex の自動レビューの結果を操作カードへ載せる（codex-auto-review）
// 通知・記録の形は Codex App Server 0.180.0 の実測（docs/codex-auto-review.md）。
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chatContentKey, CodexNativeTurnController, codexReasoningHistory } from "../src/codex/codexNativeTurnController.js";
import { tagCodexItemTurn, type CodexAppServerThreadOptions, type CodexThreadClient } from "../src/codex/codexAppServer.js";
import { codexItemToolActivities, rolloutPatchApplyActivities } from "../src/codex/codexToolActivity.js";
import { CodexRolloutTailer } from "../src/codex/codexRolloutTailer.js";
import { parseCodexExecTranscript } from "../src/chat/subagentTranscript.js";
import { decodeControlMessage, encodeControlMessage, type ControlMessage, type ToolActivity } from "../src/protocol.js";
import { makeTempDir } from "./helpers.js";

const hostRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const THREAD = "thread-1";
const REASON = "The command writes outside the workspace.";
const INSTRUCTIONS = "The agent must not attempt to achieve the same outcome via workaround.";
const DENIED = `This action was rejected due to unacceptable risk.\nReason: ${REASON}\n${INSTRUCTIONS}`;
/** Codex が結果の文に入れる形（Rust の Debug 表記が 2 重になっている）。 */
const rejected = (message: string) => {
  const debug = (text: string) => text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  return `exec_command failed: CreateProcess { message: "${debug(`Rejected("${debug(message)}")`)}" }`;
};

const summary = (activity: ToolActivity) => [activity.id, activity.label, activity.denial, activity.autoReview];

describe("ワイヤー", () => {
  it("見本をそのまま往復し、知らない判定は欄ごと、知らないリスクはリスクだけを捨てる", () => {
    const lines = fs.readFileSync(path.join(hostRoot, "protocol/codex-auto-review-v1.ndjson"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(encodeControlMessage(decodeControlMessage(line))).toBe(line);
    const decode = (autoReview: unknown) => {
      const message = decodeControlMessage(JSON.stringify({ ...JSON.parse(lines[0]!), autoReview }));
      return message.type === "tool_activity" ? message.activity.autoReview : null;
    };
    expect(decode({ status: "someday" })).toBeUndefined();
    expect(decode("approved")).toBeUndefined();
    expect(decode({ status: "approved", risk: "someday", reason: 1 })).toEqual({ status: "approved" });
  });
});

async function live() {
  let options: CodexAppServerThreadOptions | null = null;
  const events: { itemId: string; payload: ControlMessage }[] = [];
  const thread = {
    startTurn: async () => ({ turnId: "turn-1" }), steer: async () => {}, interrupt: async () => {}, close: () => {},
  } as unknown as CodexThreadClient;
  const controller = new CodexNativeTurnController({
    appServer: { openThread: async (opened) => { options = opened; return thread; } },
    onChatItem: ({ itemId, payload }) => { events.push({ itemId, payload }); },
  });
  await controller.subscribeSession({ session: "work", threadId: THREAD, cwd: "/work" });
  const notify = (method: string, params: Record<string, unknown>) => {
    options?.onNotification?.({ method, params: { threadId: THREAD, turnId: "turn-1", ...params } });
  };
  const action = (type: string, extra: object = {}) => ({ type, ...extra });
  return {
    notify,
    events,
    /** 1 件の審査。警告は、審査の開始と完了の間に届く。 */
    review: (target: string | null, review: Record<string, unknown>, warning: string | null, on = action("command")) => {
      const base = { reviewId: `review-${target}`, targetItemId: target, action: on, startedAtMs: 1 };
      notify("item/autoApprovalReview/started", { ...base, review: { status: "inProgress" } });
      if (warning !== null) notify("guardianWarning", { message: warning });
      notify("item/autoApprovalReview/completed", { ...base, completedAtMs: 2, decisionSource: "agent", review });
    },
    command: (id: string, status: string, command = "touch /x") => notify("item/completed", {
      item: { type: "commandExecution", id, command: `/bin/zsh -lc '${command}'`, status, exitCode: status === "completed" ? 0 : null },
    }),
    activities: () => events.flatMap(({ payload }) => payload.type === "tool_activity" ? [payload.activity] : []),
    notices: () => events.flatMap(({ payload }) =>
      payload.type === "chat_output" && payload.role === "system" ? [payload.text] : []),
  };
}

describe("ライブ（App Server の通知）", () => {
  it("許可・拒否・判定なし・時間切れ・審査中の停止を、対象のカードに付ける。同じ内容の英語の警告は出さない", async () => {
    const { review, command, activities, notices } = await live();
    review("ok", { status: "approved", riskLevel: "medium", rationale: "The user asked for it." },
      "Automatic approval review approved (risk: medium, authorization: high): The user asked for it.");
    command("ok", "completed");
    review("denied", { status: "denied", riskLevel: "high", rationale: REASON },
      `Automatic approval review denied (risk: high, authorization: low): ${REASON}`);
    command("denied", "declined");
    review("unread", { status: "denied", riskLevel: null, rationale: "Automatic approval review failed: missing field `outcome`" },
      "Automatic approval review failed: missing field `outcome`");
    command("unread", "declined");
    review("late", { status: "timedOut" }, "Automatic approval review timed out while evaluating the requested approval.");
    command("late", "failed");
    review("stopped", { status: "aborted" }, null);
    command("stopped", "declined");
    expect(activities().map(summary)).toEqual([
      ["ok", "実行済み touch /x", undefined, { status: "approved", risk: "medium", reason: "The user asked for it." }],
      ["denied", "実行 touch /x", "auto-review", { status: "denied", risk: "high", reason: REASON }],
      ["unread", "実行 touch /x", "auto-review", { status: "failed", reason: "missing field `outcome`" }],
      ["late", "実行 touch /x", "auto-review", { status: "timed_out" }],
      ["stopped", "実行 touch /x", "cancelled", undefined],
    ]);
    expect(notices()).toEqual([]);
  });

  it("サンドボックスの中で動いた後に、外での再実行だけを断られたコマンドは、実行済みのままにする", async () => {
    const { review, notify, activities } = await live();
    review("retry", { status: "denied", riskLevel: "high", rationale: REASON }, null);
    for (const id of ["retry", "by-user"]) {
      notify("item/completed", { item: { type: "commandExecution", id, command: "touch /x", status: "failed", exitCode: 1 } });
    }
    expect(activities().map(summary)).toEqual([
      ["retry", "実行済み touch /x", undefined, { status: "denied", risk: "high", reason: REASON }],
      ["by-user", "実行済み touch /x", undefined, undefined],
    ]);
  });

  it("審査されずに断られた操作は、利用者が断ったものとして出す", async () => {
    const { command, notify, activities } = await live();
    command("user", "declined");
    notify("item/completed", { item: { type: "fileChange", id: "patch", status: "declined",
      changes: [{ path: "/work/p.txt", kind: { type: "add" }, diff: "hello\n" }] } });
    expect(activities().map(summary)).toEqual([
      ["user", "実行 touch /x", "user-rejected", undefined], ["patch", "作成 p.txt", "user-rejected", undefined],
    ]);
  });

  it("ターンが終わった後まで動いたコマンドにも、許可の印を付ける", async () => {
    const { review, command, notify, activities, notices } = await live();
    review("server", { status: "approved", riskLevel: "high", rationale: "ok" }, null);
    notify("item/autoApprovalReview/started", { reviewId: "cut off", targetItemId: "x", action: { type: "command" } });
    notify("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    command("server", "completed");
    expect(activities().map((card) => card.autoReview)).toEqual([{ status: "approved", risk: "high", reason: "ok" }]);
    // 終わらなかった審査は、次のターンの警告を隠さない。
    notify("guardianWarning", { message: "Automatic approval review denied (risk: high): no" });
    expect(notices()).toHaveLength(1);
  });

  it("カードにならない操作が止められたときと、断られ続けた中断は、注記で知らせる", async () => {
    const { review, notices } = await live();
    const network = { type: "networkAccess", target: "https://example.test:443", host: "example.test", port: 443, protocol: "https" };
    review(null, { status: "denied", riskLevel: "high", rationale: REASON }, "Automatic approval review denied (risk: high): x", network);
    review(null, { status: "approved", riskLevel: "low", rationale: "ok" }, "Automatic approval review approved (risk: low): ok", network);
    expect(notices()).toEqual([`⚠️ Codex の自動レビューが止めました: example.test への接続（リスク 高）\n${REASON}`]);
  });

  it("審査の通知を送らない版では、拒否の警告を残す。許可の警告は出さない", async () => {
    const { notify, notices } = await live();
    for (const message of [
      "Automatic approval review approved (risk: low): ok",
      "Automatic approval review denied (risk: high): no",
      "Automatic approval review rejected too many approval requests for this turn (3 consecutive, 3 in the last 50 reviews); interrupting the turn.",
    ]) notify("guardianWarning", { message });
    expect(notices()).toEqual([
      "⚠️ Codex セキュリティ警告: Automatic approval review denied (risk: high): no",
      "⚠️ 自動レビューの拒否が続いたため、Codex がターンを中断しました（3 回連続）。",
    ]);
  });

  it("断られ続けて止まったことは、ターンごとに知らせる（文は同じ）", async () => {
    const { notify, events } = await live();
    const message = "Automatic approval review rejected too many approval requests for this turn (3 consecutive, 3 in the last 50 reviews); interrupting the turn.";
    for (const id of ["turn-1", "turn-2"]) {
      notify("turn/started", { turn: { id, status: "inProgress" } });
      notify("guardianWarning", { message });
      notify("turn/completed", { turn: { id, status: "interrupted" } });
    }
    const streams = events.flatMap(({ itemId, payload }) =>
      payload.type === "chat_output" && payload.text.startsWith("⚠️") ? [[itemId, payload.streamId]] : []);
    expect(streams).toHaveLength(2);
    expect(new Set(streams.flat()).size).toBe(4);
  });

  it("サブエージェントの審査は、親の会話に出さない", async () => {
    const { notify, command, activities, notices } = await live();
    notify("item/autoApprovalReview/completed", { threadId: "child", reviewId: "r", targetItemId: "same",
      action: { type: "command" }, review: { status: "denied", riskLevel: "high", rationale: REASON } });
    command("same", "completed");
    expect(activities().map(summary)).toEqual([["same", "実行済み touch /x", undefined, undefined]]);
    expect(notices()).toEqual([]);
  });
});

describe("開き直した履歴（rollout）", () => {
  const row = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-12-25T00:00:01.000Z", type, payload });
  const direct = (cmd: string) =>
    row("response_item", { type: "function_call", name: "exec_command", call_id: "c1", arguments: JSON.stringify({ cmd }) });
  const script = (...commands: string[]) => row("response_item", { type: "custom_tool_call", call_id: "c1", name: "exec",
    input: commands.map((cmd) => `text((await tools.exec_command(${JSON.stringify({ cmd })})).output);`).join("\n") });
  const output = (text: string) => row("response_item", { type: "function_call_output", call_id: "c1", output: text });
  const scriptOutput = (head: string, ...rest: string[]) => row("response_item", { type: "custom_tool_call_output", call_id: "c1",
    output: [`${head}\nWall time 0.1 seconds\nOutput:\n`, ...rest].map((text) => ({ type: "input_text", text })) });
  const executed = (command: string, status = "completed") => row("event_msg", { type: "item_completed", turn_id: "turn-1",
    item: { type: "CommandExecution", id: `exec-${command}`, command: ["/bin/zsh", "-lc", command], status, exit_code: 0 } });

  async function activities(lines: string[], options: { newerThanMs?: number; historyMode?: string } = {}): Promise<ToolActivity[]> {
    const root = makeTempDir("codex-auto-review");
    const meta = { id: THREAD, cwd: "/work", history_mode: options.historyMode ?? "paginated", cli_version: "0.180.0" };
    fs.writeFileSync(path.join(root, "rollout-a.jsonl"),
      `${[row("session_meta", meta), row("event_msg", { type: "task_started", turn_id: "turn-1" }), ...lines].join("\n")}\n`);
    const cards: ToolActivity[] = [];
    const tailer = new CodexRolloutTailer({ sessionsRoot: root, tailDeadlineMs: 0 });
    for await (const message of tailer.streamForCwd("/work", options.newerThanMs ?? null, undefined, THREAD)) {
      if (message.type === "tool_activity") cards.push(message.activity);
    }
    return cards;
  }

  it.each([
    ["自動レビュー", rejected(DENIED), "auto-review", { status: "denied", reason: REASON }],
    ["判定なし", rejected("Automatic approval review failed: missing field `outcome`\nThe action was not executed because …"),
      "auto-review", { status: "failed", reason: "missing field `outcome`" }],
    ["時間切れ", rejected("The automatic permission approval review did not finish before its deadline. Do not assume …"),
      "auto-review", { status: "timed_out" }],
    ["決まり", rejected("`/bin/zsh -lc 'touch /x'` rejected: lab \"rule\""), "permission-rule", undefined],
    ["承認が要るが、承認なしの設定", rejected("approval required by policy, but AskForApproval is set to Never"), "permission-rule", undefined],
    ["承認なしの設定", "approval policy is Never; reject command — you cannot ask for escalated permissions", "permission-rule", undefined],
    ["承認を細かく分けた設定", "approval policy is Granular(GranularApprovalConfig { sandbox_approval: false, rules: true }); reject command — you cannot ask",
      "permission-rule", undefined],
  ])("断られたコマンドを、結果の文から出す（%s）", async (_name, message, denial, autoReview) => {
    expect((await activities([direct("touch /x"), output(message)])).map(summary)).toEqual([["c1", "実行 touch /x", denial, autoReview]]);
    const cards = await activities([script("touch /x"), scriptOutput("Script failed", `Script error:\n${message}`)]);
    expect(cards.map((card) => summary(card).slice(1))).toEqual([["実行 touch /x", denial, autoReview]]);
  });

  it("起動に失敗しただけのコマンドは、断られた扱いにしない", async () => {
    const lines = [script("ls"), scriptOutput("Script failed",
      `Script error:\n${rejected("Failed to create unified exec process: No such file or directory (os error 2)")}`)];
    expect(await activities(lines)).toEqual([]); // 実行の記録（failed、終了コード -1）から出る
    expect((await activities(lines, { historyMode: "legacy" })).map(summary)).toEqual([["c1", "実行済み ls", undefined, undefined]]);
  });

  it.each(["paginated", "legacy"])("スクリプトから呼んで断られたコマンドは、ライブと同じ番号のカードにする（%s）", async (historyMode) => {
    const { review, command, activities: shown } = await live();
    review("exec-touch /x", { status: "denied", riskLevel: "high", rationale: REASON }, null);
    command("exec-touch /x", "declined");
    command("exec-rg exec_command src", "declined", "rg exec_command src");
    const refused = (cmd: string, message: string, ...records: string[]) => activities(
      [script(cmd), ...(historyMode === "paginated" ? records : []), scriptOutput("Script failed", `Script error:\n${rejected(message)}`)],
      { historyMode });
    const cards = [
      ...await refused("touch /x", DENIED),
      ...await refused("rg exec_command src", "rejected by user", executed("rg exec_command src", "declined")),
    ];
    const ids = shown().map(({ id }) => id);
    expect(ids).toEqual([expect.stringMatching(/^codex-refused-/u), expect.stringMatching(/^codex-refused-/u)]);
    expect(cards.map(({ id }) => id)).toEqual(ids);
    // 会話を開くときに App Server から読む項目も、同じ番号で照合する。
    const item = { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'rg exec_command src'", status: "declined" };
    tagCodexItemTurn(item, "turn-1");
    expect(codexItemToolActivities(item)[0]!.id).toBe(ids[1]);
  });

  it.each([
    String.raw`"rg \"a.b\" $HOME"`, String.raw`'rg "a.b" $HOME'`, "`rg \"a.b\" \\$HOME`", "String.raw`rg \"a.b\" $HOME`",
  ])("コマンドがどの引用で書かれていても、ライブと同じカードにする: %s", async (cmd) => {
    const { command, activities: shown } = await live();
    command("exec-1", "declined", 'rg "a.b" $HOME');
    const call = row("response_item", { type: "custom_tool_call", call_id: "c1", name: "exec",
      input: `const r = await tools.exec_command({ workdir: '/w', cmd: ${cmd}, tty: true });` });
    const cards = await activities([call, scriptOutput("Script failed", `Script error:\n${rejected(DENIED)}`)]);
    expect(cards.map(({ id, label }) => [id, label])).toEqual(shown().map(({ id, label }) => [id, label]));
  });

  it("複数のコマンドを呼ぶスクリプトは、動いたものを記録から出し、断られたことはスクリプト全体のカードで示す", async () => {
    const cards = await activities([
      script("echo hi", "touch /x"), executed("echo hi"), scriptOutput("Script failed", "hi\n", `Script error:\n${rejected(DENIED)}`),
    ]);
    expect(cards.map(({ command, denial }) => [command, denial])).toEqual([
      ["echo hi", undefined],
      ['text((await tools.exec_command({"cmd":"echo hi"})).output);\ntext((await tools.exec_command({"cmd":"touch /x"})).output);', "auto-review"],
    ]);
  });

  it.each([
    "await tools.exec_command({\"cmd\":\"ls\"});\nconst c = `rm -rf ${d}`; await tools.exec_command({ cmd: c });",
    "const run = tools.exec_command;\nawait run({ cmd: c }); await tools.exec_command({\"cmd\":\"ls\"});",
    "await tools.exec_command({\"cmd\":\"rm -rf \" + d});",
    "const r = await tools.exec_command({ cmd: `rm -rf ${d}` });\nconst next = { cmd: \"ls\" };",
    "await tools.apply_patch(p);\nawait tools.exec_command({ cmd: c });",
    "await tools.apply_patch(p);\nconst run = tools.exec_command; await run({\"cmd\":\"ls\"});",
  ])("断られたコマンドを文面から決められないスクリプトは、全体を 1 枚にする: %s", async (input) => {
    const call = row("response_item", { type: "custom_tool_call", call_id: "c1", name: "exec", input });
    for (const historyMode of ["paginated", "legacy"]) {
      const cards = await activities([call, scriptOutput("Script failed", `Script error:\n${rejected(DENIED)}`)], { historyMode });
      expect(cards.map(({ command, denial }) => [command, denial])).toEqual([[input, "auto-review"]]);
    }
  });

  it("利用者が断ったコマンドは、実行の記録から 1 回だけ出す", async () => {
    expect((await activities([
      script("touch /x"), executed("touch /x", "declined"), scriptOutput("Script failed", `Script error:\n${rejected("rejected by user")}`),
    ])).map(({ label, denial }) => [label, denial])).toEqual([["実行 touch /x", "user-rejected"]]);
  });

  it("実行の記録が残らない会話のコマンドは、結果が届いてから出す（承認を待つ間に開いても「実行済み」と出さない）", async () => {
    const later = (line: string) => JSON.stringify({ ...JSON.parse(line), timestamp: "2026-12-25T00:00:20.000Z" });
    const shown = async (lines: string[], newerThanMs?: number) =>
      (await activities(lines, { historyMode: "legacy", newerThanMs })).map(({ label, denial }) => [label, denial]);
    expect(await shown([script("touch /x")])).toEqual([]);
    for (const [text, card] of [
      [`Script error:\n${rejected(DENIED)}`, ["実行 touch /x", "auto-review"]],
      [`Script error:\n${rejected("rejected by user")}`, ["実行 touch /x", "user-rejected"]],
      ["ok", ["実行済み touch /x", undefined]],
    ] as const) {
      const lines = [script("touch /x"), later(scriptOutput(text === "ok" ? "Script completed" : "Script failed", text))];
      expect(await shown(lines)).toEqual([card]);
      // 起点より前に呼び、後で終わったものも、差分に出す。
      expect(await shown(lines, Date.parse("2026-12-25T00:00:10.000Z"))).toEqual([card]);
    }
  });

  it("コマンドの出力の途中に同じ文があっても、断られたと数えない", async () => {
    for (const text of [rejected(DENIED), `Script error:\n${rejected(DENIED)}`]) {
      expect((await activities([script("cat log"), executed("cat log"), scriptOutput("Script completed", text)])).map(summary))
        .toEqual([["exec-cat log", "実行済み cat log", undefined, undefined]]);
      expect((await activities([direct("cat log"), output(`Wall time: 0.1 seconds\nOutput:\n${text}`)], { historyMode: "legacy" }))
        .map(summary)).toEqual([["c1", "実行済み cat log", undefined, undefined]]);
    }
  });

  it("起点より前に呼び、後で断られたコマンドは、差分に出す（reattach-since）", async () => {
    const later = JSON.stringify({ ...JSON.parse(output(rejected(DENIED))), timestamp: "2026-12-25T00:00:20.000Z" });
    expect((await activities([direct("touch /x"), later], { newerThanMs: Date.parse("2026-12-25T00:00:10.000Z") }))
      .map(({ id, label }) => [id, label])).toEqual([["c1", "実行 touch /x"]]);
  });

  it("断られたパッチと MCP の操作は、記録に残った文から理由を読む", async () => {
    const patch = (status: string, stderr: string) => rolloutPatchApplyActivities({ type: "item_completed", item: {
      type: "FileChange", id: "exec-p", status, stdout: "", stderr, changes: { "/work/p.txt": { type: "add", content: "hello\n" } },
    } }).map(summary);
    expect(patch("declined", DENIED)).toEqual([["exec-p", "作成 p.txt", "auto-review", { status: "denied", reason: REASON }]]);
    expect(patch("declined", "patch rejected by user")).toEqual([["exec-p", "作成 p.txt", "user-rejected", undefined]]);
    expect(patch("failed", "could not find the lines")).toEqual([]);
    // 「Codex への依頼」とサブエージェントの画面は札を出せないので、編集したように見せない。
    expect(parseCodexExecTranscript([
      row("event_msg", { type: "user_message", message: "直して" }),
      ...["declined", "completed"].map((status) => row("event_msg", { type: "item_completed", item: { type: "FileChange",
        id: status, status, stderr: "", changes: { [`/work/${status}.txt`]: { type: "add", content: "x\n" } } } })),
    ].join("\n")).entries.map(({ text }) => text)).toEqual(["直して", "Write: /work/completed.txt"]);
    const mcp = (message: string) => row("event_msg", { type: "item_completed", item: { type: "McpToolCall", id: "m1",
      server: "notes", tool: "delete_note", arguments: { id: "1" }, status: "failed", error: { message } } });
    const [denied, user, cancelled, broken] = await activities(
      [DENIED, "user rejected MCP tool call", "user cancelled MCP tool call", "connection closed"].map(mcp));
    expect(denied).toMatchObject({ label: "notes / delete_note", denial: "auto-review", autoReview: { status: "denied", reason: REASON } });
    expect(denied).not.toHaveProperty("outcome");
    expect(denied).not.toHaveProperty("description");
    expect(user).toMatchObject({ denial: "user-rejected" });
    expect(cancelled).toMatchObject({ denial: "cancelled" });
    expect(broken).toMatchObject({ outcome: "connection_failed", description: "connection closed" });
  });

  it("ライブのカードと同じものとして照合できる（切断の後の読み直しで二重に出さない）", async () => {
    const key = (activity: ToolActivity) => chatContentKey({ type: "tool_activity", v: 1, activity });
    const denied = { status: "denied" as const, risk: "high" as const, reason: REASON };
    for (const historyMode of ["paginated", "legacy"]) {
      const commands = await activities([direct("touch /x"), output(rejected(DENIED))], { historyMode });
      expect(commands.map(key)).toEqual(codexItemToolActivities({
        type: "commandExecution", id: "c1", command: "/bin/zsh -lc 'touch /x'", status: "declined",
      }, undefined, denied).map(key));
    }
    const error = { message: DENIED };
    const call = { id: "m1", server: "notes", tool: "delete_note", arguments: { id: "1" }, status: "failed", error };
    const [mcp] = await activities([row("event_msg", { type: "item_completed", item: { ...call, type: "McpToolCall" } })]);
    expect(key(mcp!)).toBe(key(codexItemToolActivities({ ...call, type: "mcpToolCall" }, undefined, denied)[0]!));
  });

  it("同じターンで同じコマンドがまた断られたら、間の思考の要約は、先のカードより後に置く", () => {
    const items = [
      { type: "reasoning", id: "r1", summary: ["書き込む"] },
      { type: "commandExecution", id: "exec-1", command: "touch /x", status: "declined" },
      { type: "reasoning", id: "r2", summary: ["もう一度試す"] },
      { type: "commandExecution", id: "exec-2", command: "touch /x", status: "declined" },
      { type: "agentMessage", id: "a1", text: "書き込めませんでした。" },
    ];
    for (const item of items) tagCodexItemTurn(item, "turn-1");
    const [card, again] = items.flatMap((item) => codexItemToolActivities(item));
    expect(again!.id).toBe(card!.id);
    expect(codexReasoningHistory(THREAD, items).reasoningHistory.map((row) => row.beforeStreamId)).toEqual([card!.id, "codex-item-a1"]);
  });
});
