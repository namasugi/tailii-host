import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { resolve } from "node:path";
import { isatty } from "node:tty";
import { parseArgs } from "node:util";
import { connectHubSocket, type HubLink } from "../hub/hubClient.js";
import { TASK_RESPONSE_TYPES, type TaskQueueRequest, type TaskQueueResponse } from "../protocol/taskMessages.js";
import { TaskStore } from "../tasks/store.js";
import { TASK_CONFIRMATIONS, TASK_KIND_NAMES, TASK_KINDS, TASK_PRIORITIES, type TaskKind, type TaskPriority } from "../tasks/types.js";
import { expandTilde } from "../shared/paths.js";
import { ChatError, EXIT } from "./chat/chatErrors.js";

const HELP = `tailii-host task <add|list|show|cancel|review|manager|pause|resume|settings>
  add [--cwd <作業フォルダ>] [--title <タイトル>] [--preset <ID>] [--priority <highest|high|medium|low>]
      [--exclusive-tag <タグ>] [--worktree|--no-worktree] [--auto-merge|--no-auto-merge] [--at <ISO 8601>] [--request-id <依頼ID>]
      [--confirmation <none|self|manager>] [--verify <プリセットID>] [--appendix <定型文ID>|--no-appendix]
      [--kind <feature|fix|improve|cleanup|investigate|design|upstream> [--no-kind-instruction]] < 内容
  list [--cwd <作業フォルダ>]
  show <タスクID>
  cancel <タスクID>
  review <タスクID> (--pass|--redo|--ask) [--attempt <試行番号>] [--note <理由>]
  manager [--cwd <作業フォルダ>] [--note <相談内容>] [--request-id <依頼ID>]
  pause
  resume [<タスクID>]
  settings
  add は、タスクの設定で「新しいタスクに付ける」がオンなら既定の定型文を内容の後ろに付けます。
  --appendix で付ける定型文を選び、--no-appendix で付けません。
  --kind で種別（追加・修正・改善・整理・調査・設計・追随）を付けます。指定しなかった欄には種別の既定（実行プリセット・
  ワークツリー・確認・定型文・Codex のサンドボックス）が当たり、種別の指示が内容と定型文の間に入ります。
  --no-kind-instruction で種別の指示を付けません。
  --json の add は Bot の提案になります。外部マネージャーは許可された範囲で list・show・review を使えます。
  外部マネージャーは review に --attempt を付けてください。
  取り込み済みのタスクは review --redo --attempt <試行番号> --note <指摘> で新しいワークツリーに差し戻します。
`;

type Origin = "command" | "bot";
const printableTitle = (title: string) => title.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
/** 端末向けの題名。種別があれば先頭に名前を付ける。 */
const titleWithKind = (task: { title: string; kind?: TaskKind }) =>
  `${task.kind === undefined ? "" : `[${TASK_KIND_NAMES[task.kind]}] `}${printableTitle(task.title)}`;

interface TaskCommandDeps {
  connect(): HubLink;
  readStdin(): Promise<string>;
  setPauseFile(paused: boolean): Promise<void>;
  cwd: string;
  ownerHasTerminal: boolean;
  write(text: string): void;
  writeError(text: string): void;
}

export async function requestTask(link: HubLink, payload: TaskQueueRequest, origin: Origin): Promise<TaskQueueResponse> {
  const id = randomUUID();
  try {
    let supported = false;
    link.onMessage = () => {};
    link.onReconnect = (info) => { supported = info.taskCommand === true; };
    if (!await link.waitUntilReady?.(10_000)) {
      throw new ChatError(EXIT.retryLater, "hub_unavailable", "タスク管理の hub につながりません");
    }
    if (!supported) throw new ChatError(EXIT.retryLater, "task_cli_unsupported", "ホストを更新するとタスクコマンドを使えます");
    return await new Promise<TaskQueueResponse>((resolve, reject) => {
      const finish = (response: TaskQueueResponse | ChatError) => {
        clearTimeout(timer);
        if (response instanceof ChatError) reject(response);
        else resolve(response);
      };
      const uncertain = () => new ChatError(EXIT.timeout, "task_response_unknown", "hub の応答を確認できませんでした",
        payload.type === "task_put" || (payload.type === "task_action" && payload.action === "manager_open")
          ? `同じ --request-id ${payload.id} を指定して再試行できます` : undefined);
      const timer = setTimeout(() => finish(uncertain()), 15_000);
      link.onDisconnect = () => finish(uncertain());
      link.onMessage = (message) => {
        if (message.type !== "task_queue_response" || message.id !== id) return;
        if (message.payload.id !== payload.id || message.payload.type !== TASK_RESPONSE_TYPES[payload.type]) {
          finish(uncertain());
        } else finish(message.payload);
      };
      if (!link.send({ type: "task_queue_request", origin, id, payload })) {
        finish(new ChatError(EXIT.retryLater, "hub_unavailable", "タスク管理の hub につながりません"));
      }
    });
  } finally {
    link.close();
  }
}

function responseError(error: string): ChatError {
  switch (error) {
    case "not_found": return new ChatError(EXIT.notFound, error, "タスクが見つかりません");
    case "invalid_cwd": return new ChatError(EXIT.usage, error, "作業フォルダを開けません");
    case "invalid_state": return new ChatError(EXIT.usage, error, "この状態のタスクには操作できません");
    case "bot_task_add_denied": return new ChatError(EXIT.policy, error, "Bot によるタスクの提案は許可されていません");
    case "bot_task_operation_denied": return new ChatError(EXIT.policy, error, "Bot にこのタスク操作は許可されていません");
    case "prompt_template_not_found": return new ChatError(EXIT.usage, error, "指定した定型文が見つかりません");
    case "review_attempt_required": return new ChatError(EXIT.usage, error, "外部マネージャーの判断には --attempt が必要です");
    case "cwd_not_allowed": return new ChatError(EXIT.policy, error, "Bot に許可された作業フォルダを指定してください");
    case "auto_not_allowed": return new ChatError(EXIT.policy, error, "この実行の許可モードは Bot に許可されていません");
    case "model_not_allowed": return new ChatError(EXIT.policy, error, "Bot に許可されたモデルのプリセットを指定してください");
    case "unavailable": case "cancel_failed": case "storage_failed":
      return new ChatError(EXIT.retryLater, error, "タスクの操作を完了できませんでした");
    default: return new ChatError(EXIT.usage, error, "タスクの指定を確認してください");
  }
}

export async function runTask(argv: string[], deps: TaskCommandDeps): Promise<number> {
  const [verb, ...args] = argv;
  const json = argv.includes("--json");
  const output = (value: object, text: string) => deps.write(json ? JSON.stringify(value) + "\n" : text);
  if (verb === undefined || verb === "--help" || verb === "-h" || args.includes("--help") || args.includes("-h")) {
    output({ ok: true, help: HELP }, HELP);
    return EXIT.ok;
  }
  try {
    const options = {
      json: { type: "boolean" }, cwd: { type: "string" }, title: { type: "string" }, preset: { type: "string" },
      priority: { type: "string" }, "exclusive-tag": { type: "string" }, "request-id": { type: "string" },
      "auto-merge": { type: "boolean" }, "no-auto-merge": { type: "boolean" },
      at: { type: "string" }, worktree: { type: "boolean" }, "no-worktree": { type: "boolean" },
      confirmation: { type: "string" }, verify: { type: "string" }, note: { type: "string" }, attempt: { type: "string" },
      pass: { type: "boolean" }, redo: { type: "boolean" }, ask: { type: "boolean" },
      appendix: { type: "string" }, "no-appendix": { type: "boolean" },
      kind: { type: "string" }, "no-kind-instruction": { type: "boolean" },
    } as const;
    let parsed;
    try { parsed = parseArgs({ args, options, allowPositionals: true }); }
    catch (error) { throw new ChatError(EXIT.usage, "invalid_arguments", (error as Error).message); }
    const { values, positionals } = parsed;
    const verbOptions: Record<string, string[]> = { add: ["cwd", "title", "preset", "priority", "exclusive-tag", "request-id", "at", "worktree",
      "no-worktree", "auto-merge", "no-auto-merge", "confirmation", "verify", "appendix", "no-appendix", "kind", "no-kind-instruction"], list: ["cwd"], manager: ["cwd", "note", "request-id"], review: ["pass", "redo", "ask", "note", "attempt"]
    };
    const allowed = ["json", ...(Object.hasOwn(verbOptions, verb) ? verbOptions[verb]! : [])];
    if (Object.keys(values).some((key) => !allowed.includes(key))) {
      throw new ChatError(EXIT.usage, "invalid_arguments", "この操作では使えないオプションがあります");
    }
    const origin = !json && deps.ownerHasTerminal ? "command" : "bot";
    if (origin === "bot" && !["add", "list", "show", "review"].includes(verb)) throw responseError("bot_task_operation_denied");
    const [taskId] = positionals;
    const requiresTask = verb === "show" || verb === "cancel" || verb === "review";
    if ((requiresTask && positionals.length !== 1) || positionals.length > (requiresTask || verb === "resume" ? 1 : 0)) {
      throw new ChatError(EXIT.usage, "invalid_arguments", requiresTask ? "タスク ID を1件指定してください" : "引数を確認してください");
    }
    const envelope = { v: 1, id: values["request-id"] ?? randomUUID() };
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(envelope.id)) throw new ChatError(EXIT.usage, "bad_request_id", "依頼 ID の形式が正しくありません");
    const cwd = resolve(deps.cwd, expandTilde(values.cwd ?? "."));
    let request: TaskQueueRequest;
    switch (verb) {
      case "add": {
        if (origin === "bot" && values["request-id"] === undefined) {
          throw new ChatError(EXIT.usage, "missing_request_id", "Bot の提案には --request-id が要ります");
        }
        const priority = TASK_PRIORITIES.find((value): value is TaskPriority => value === values.priority);
        const confirmation = TASK_CONFIRMATIONS.find((value) => value === values.confirmation);
        const notBeforeMs = values.at === undefined ? undefined : Date.parse(values.at);
        const kind = TASK_KINDS.find((value) => value === values.kind);
        if ((values.kind !== undefined && kind === undefined) || (values["no-kind-instruction"] && kind === undefined)) {
          throw new ChatError(EXIT.usage, "invalid_arguments", `種別は ${TASK_KINDS.join("、")} のどれかを --kind で指定してください`);
        }
        if ((values.priority !== undefined && priority === undefined) ||
            (values.worktree && values["no-worktree"]) || (values["auto-merge"] && values["no-auto-merge"]) || (notBeforeMs !== undefined && !(notBeforeMs >= 0)) ||
            (values.confirmation !== undefined && confirmation === undefined) ||
            (values.appendix !== undefined && (values["no-appendix"] || !values.appendix.trim()))) {
          throw new ChatError(EXIT.usage, "invalid_arguments", "優先度、ワークツリー、自動取り込み、開始時刻、確認方法、定型文を確認してください");
        }
        const prompt = await deps.readStdin();
        if (!prompt.trim()) throw new ChatError(EXIT.usage, "empty_prompt", "タスクの内容を標準入力で渡してください");
        request = { ...envelope, type: "task_put", ...(origin === "bot" ? { draft: true } : {}), task: {
          cwd, prompt, title: values.title, priority, presetId: values.preset, exclusiveTag: values["exclusive-tag"], notBeforeMs,
          confirmation, verificationPresetId: values.verify,
          autoMerge: values["auto-merge"] ? true : values["no-auto-merge"] ? false : undefined,
          createWorktree: values.worktree ? true : values["no-worktree"] ? false : undefined,
          promptAppendix: values["no-appendix"] ? null : values.appendix === undefined ? undefined : { templateId: values.appendix },
          kind, kindInstruction: values["no-kind-instruction"] ? null : undefined,
        } };
        break;
      }
      case "list": request = { ...envelope, type: "task_list_request", cwd }; break;
      case "settings": request = { ...envelope, type: "task_list_request" }; break;
      case "show": request = { ...envelope, type: "task_detail_request", taskId: taskId! }; break;
      case "manager": request = { ...envelope, type: "task_action", taskId: cwd, action: "manager_open", note: values.note }; break;
      case "review": {
        const verdicts = (["pass", "redo", "ask"] as const).filter((verdict) => values[verdict]);
        if (verdicts.length !== 1) throw new ChatError(EXIT.usage, "invalid_arguments", "--pass、--redo、--ask のどれか1つを指定してください");
        const reviewAttempt = values.attempt === undefined ? undefined : Number(values.attempt);
        if (origin === "bot" && reviewAttempt === undefined) throw responseError("review_attempt_required");
        if (reviewAttempt !== undefined && (!/^\d+$/.test(values.attempt!) || !Number.isSafeInteger(reviewAttempt))) {
          throw new ChatError(EXIT.usage, "invalid_arguments", "--attempt には試行番号を指定してください");
        }
        request = { ...envelope, type: "task_action", taskId: taskId!, action: `review_${verdicts[0]}`, note: values.note, reviewAttempt };
        break;
      }
      case "pause": case "resume":
        if (taskId === undefined) {
          const paused = verb === "pause";
          await deps.setPauseFile(paused);
          output({ ok: true, pauseFile: paused }, paused ? "新しいタスクの開始を停止しました。\n" : "ホストの停止ファイルを解除しました。\n");
          return EXIT.ok;
        }
        request = { ...envelope, type: "task_action", taskId, action: "resume" };
        break;
      case "cancel": request = { ...envelope, type: "task_action", taskId: taskId!, action: "cancel" }; break;
      default: throw new ChatError(EXIT.usage, "unknown_verb", "tailii-host task --help で操作を確認してください");
    }
    const response = await requestTask(deps.connect(), request, origin);
    if (!response.ok) throw responseError(response.error);
    if (response.type === "task_list_response" && verb === "list") {
      const rows = response.tasks.map((task) => `${task.id}\t${task.status}\t${titleWithKind(task)}\n`).join("");
      output(response, rows || "タスクはありません。\n");
    } else if (response.type === "task_list_response") {
      output(response, JSON.stringify(response.settings, null, 2) + "\n");
    } else if (response.type === "task_detail_response") {
      const { task } = response;
      output(response, (task.kind === undefined ? "" : `種別: ${TASK_KIND_NAMES[task.kind]}\n`) + JSON.stringify(task, null, 2) + "\n");
    } else if (response.type === "task_put_result") {
      output(response, `${response.task.id}\t${response.task.status}\t${titleWithKind(response.task)}\n`);
    } else {
      output(response, "操作を受け付けました。\n");
    }
    return EXIT.ok;
  } catch (error) {
    const failure = error instanceof ChatError ? error : new ChatError(EXIT.internal, "internal", String(error));
    if (json) output({ ok: false, error: failure.code, message: failure.message, hint: failure.hint }, "");
    else deps.writeError(`${failure.message}\n${failure.hint === undefined ? "" : failure.hint + "\n"}`);
    return failure.exitCode;
  }
}

function hasControllingTerminal(): boolean {
  try {
    const fd = openSync("/dev/tty", "r");
    try { return isatty(fd); } finally { closeSync(fd); }
  } catch { return false; }
}

export async function runTaskCommand(argv: string[]): Promise<number> {
  const store = new TaskStore();
  let output = "";
  let errors = "";
  const code = await runTask(argv, {
    connect: () => connectHubSocket(),
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      return Buffer.concat(chunks).toString("utf8");
    },
    setPauseFile: (paused) => store.setPauseFile(paused),
    cwd: process.cwd(), ownerHasTerminal: hasControllingTerminal(),
    write: (text) => { output += text; }, writeError: (text) => { errors += text; },
  });
  await Promise.all([
    new Promise<void>((done) => process.stdout.write(output, () => done())),
    new Promise<void>((done) => process.stderr.write(errors, () => done())),
  ]);
  return code;
}
