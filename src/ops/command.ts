import { randomUUID } from "node:crypto";
import { standardize } from "../shared/paths.js";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { opsReads, opsWrites, validOpsRequestId, type OpsArgs, type OpsResult } from "./contract.js";
import { callOps, type OpsCall } from "./socket.js";
import { parseOpsTaskArgs } from "./taskArgs.js";
import { isOpsLocalChatVerb, registerOpsSendWatch, rememberOpsSendWatchBaseline, runOpsLocalChat } from "./chatLocal.js";

export const OPS_HELP = `tailii-host ops — ホストと同じ OS アカウントから会話・タスクを操作する
  ops chat list [--agent claude|codex|api] [--live|--stopped] [--unread] [--worktree] [--waiting]
  ops chat new --cwd <フォルダ> [--agent claude|codex|api] [--title <名前>] [--model <ID>] [--effort <工数>]
      [--permission-mode <モード>] [--backend herdr|tmux] [--herdr-session <名前>] [--watch continue|notify [--watch-ttl <分>]] < 指示文
  ops chat send <会話ID> [--permission-mode <モード>] [--watch continue|notify [--watch-ttl <分>]] < 指示文
  ops chat interrupt <会話ID>
  ops chat stop|take-over|delete <会話ID>
  ops chat set-model <会話ID> --model <ID>
  ops chat status <会話ID> [--wait <秒>] / ops chat read <会話ID> [--last <件数> | --after <カーソル> | --before <カーソル>]
  ops chat search <会話ID> --query <語> / ops chat events [--after <カーソル>] [--conversation <会話ID>] [--wait <秒>]
  ops chat watch add|list|update|remove|poll|ack … / ops chat models [--agent claude|codex] [--cwd <フォルダ>]
  ops chat answer <会話ID> <設問ID> --choice <番号> [--other <文>]
  ops chat approve <会話ID> <承認ID> allow|deny [--reason <理由>]
  ops chat set-mode <会話ID> --permission-mode default|acceptEdits|plan|auto
  ops worktree delete <フォルダ>
  ops settings set-backend --backend tmux|herdr
  ops task list [--project <フォルダ>] [--status <状態|held>]
  ops task show <タスクID> / ops task settings
  ops task create [--cwd <フォルダ>] [--draft] [--title <名前>] [--preset <ID> | 実行設定]
      [--depends-on <先行タスクID>]... < 指示文
  ops task edit <タスクID> [変更する項目] [--depends-on <先行タスクID>]... [--no-depends-on]
  ops task register|cancel|resume <タスクID>
  ops task retry <タスクID> [--preset <ID> | 実行設定]
  ops task reopen <タスクID> [--draft] [--note <指摘> | --note-file <パス>] [--attempt <試行番号>]
  ops task review <タスクID> (--pass|--redo|--ask) [--note <理由> | --note-file <パス>] [--attempt <試行番号>]
  ops task pause / ops task unpause
  ops request status <依頼ID> [--wait <秒>]

共通: --json で JSON を出力。状態を変える操作は --request-id <ID> を指定可能（省略時は発番）。
会話の new/send は指示文を標準入力または --text <本文> から読み、送信受付で返る。
実ターンを待つには --wait [秒] を指定する（既定 30 秒、上限 100 秒）。待機をやめても実行は続く。
task create は --json や非対話の SSH でも実行待ちに入る。--draft を付けると下書きに保存し、利用者に知らせる。
  登録の欄: --title、--priority、--worktree|--no-worktree、--auto-merge|--no-auto-merge、--review-cards|--no-review-cards、--confirmation、--verify <プリセットID>、
  --exclusive-tag、--at <ISO 8601>、--appendix <定型文ID>|--no-appendix、--kind <種別> [--no-kind-instruction]。
本文は標準入力、--prompt <本文>、--prompt-file <パス> から渡せる。
実行設定は --preset <ID>、--execution-json <JSON>、個別の --agent / --model /
  --permission-mode / --effort / --codex-sandbox のいずれかの方法で指定する。
先行タスクは --depends-on <タスクID> を並べる（カンマ区切りも可。同じプロジェクトのタスク）。先行タスクが完了するまで始まらない。
  edit で指定すると先行タスク全体を置き換え、--no-depends-on で外す。
task reopen は完了または確認待ち（自分の確認）のタスクを差し戻す。指摘は --note か --note-file（- は標準入力）で渡す。
  --draft を付けると待機ではなく下書きへ戻す（指摘は省略できる）。内容や設定を直してから task register で登録するとやり直しが始まる。
task review は確認待ちに判断を返す（--pass は通す、--redo は保存済みの指摘で差し戻す、--ask は利用者に回す）。
task pause は新しいタスクの開始を止め、task unpause で戻す（動いている会話は止めない）。
旧 chat と旧 task は廃止した（会話は ops chat、タスクは ops task）。細かい使い方は tailii-host agent-guide。
ops は bot.json の条件を使わず、ホストの設定と通常のツール承認を使う。
会話の status / read / search / events / watch / answer / approve / models / set-mode は会話の記録を直接読み、答えは engine に渡す
  （依頼の台帳には載らない。終了コードは agent-guide の「会話を読む・答える動詞」）。
端末の Claude・Codex のオート（--permission-mode auto・set-mode auto）と承認の許可（approve allow）は、利用者がアプリのタスクの設定
  「承認なしの実行設定を許可」をオンにしている間だけ使える。拒否はいつでもできる。
承認を迂回する実行設定（auto など）のタスクは approval_bypass_requires_normal_execution（終了コード 5）で断る。
  利用者がアプリのタスクの設定で「承認なしの実行設定を許可」をオンにしている間だけ通る（コマンドからは変えられない）。
操作承認が必要な場合は approval_required（終了コード 8）と依頼 ID を返す。
対応するペアリング済み端末で「お知らせ」を開き、内容を確認して許可または拒否する。通知がオフでも使える。
対応端末が未登録なら app_update_required（13）。拒否は approval_denied（9）、期限切れは approval_expired（10）。
SSH の切断に備えて --request-id を先に保存し、再接続後に ops request status <依頼ID> --json で確認する。
同じ ID と同じ内容で再送すると記録済みの状態か結果を返す。
API 作業の --permission-mode auto は承認した発話のターンだけで自動許可を使う。
`;

const EXIT_CODES: Record<string, number> = {
  ok: 0, accepted: 0, completed: 0, turn_completed: 0,
  execution_failed: 1, partially_failed: 1, turn_failed: 1, turn_interrupted: 1, host_error: 1,
  invalid_arguments: 2, invalid_request: 2, usage: 2, usage_error: 2, invalid_state: 2, invalid_cwd: 2, invalid_task: 2,
  preset_not_found: 2, prompt_template_not_found: 2, invalid_dependency: 2, dependency_cycle: 2, verification_preset_invalid: 2, reopen_worktree_planned: 2,
  review_redo_limit: 2, worktree_reopen_unavailable: 2,
  unsupported_action: 2, not_found: 3, elsewhere: 4,
  forbidden: 5, authentication_failed: 5, approval_bypass_requires_normal_execution: 5, ops_literal_required: 5,
  busy: 6, wait_timeout: 7, approval_required: 8, approval_denied: 9,
  approval_expired: 10, target_changed: 11, outcome_unknown: 12, app_update_required: 13,
  in_progress: 14, request_id_conflict: 15, request_history_expired: 16, awaiting_input: 17,
};

interface ParsedOptions {
  local: string[];
  json: boolean;
  requestId?: string;
  wait?: number;
}

function parseCommon(operation: string, argv: string[]): ParsedOptions {
  const result: ParsedOptions = { local: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      result.local.push(...argv.slice(i));
      break;
    }
    const equal = arg.indexOf("=");
    const key = equal === -1 ? arg : arg.slice(0, equal);
    if (arg === "--json") {
      if (result.json) throw new Error("--json が重複しています");
      result.json = true;
    } else if (key === "--request-id" || key === "--wait") {
      const next = argv[i + 1];
      const bareWait = key === "--wait" && equal === -1 &&
        (operation === "chat.new" || operation === "chat.send") && (next === undefined || next.startsWith("--"));
      const value = bareWait ? "30" : equal === -1 ? argv[++i] : arg.slice(equal + 1);
      if (key === "--request-id") {
        if (result.requestId !== undefined || !validOpsRequestId(value)) throw new Error("--request-id が無効か重複しています");
        result.requestId = value;
      } else {
        if (result.wait !== undefined || value === undefined || !/^\d+(?:\.\d+)?$/u.test(value) || Number(value) > 100) {
          throw new Error("--wait に 0〜100 秒を指定してください");
        }
        result.wait = Number(value);
      }
    } else result.local.push(arg);
  }
  return result;
}

async function readChatText(stdin: NodeJS.ReadStream): Promise<string> {
  if (stdin.isTTY) throw new Error("指示文を標準入力または --text で渡してください");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 256 * 1024) throw new Error("指示文は 256 KiB までです");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function parseChat(operation: string, argv: string[], stdin: NodeJS.ReadStream): Promise<OpsArgs> {
  const options = {
    agent: { type: "string" },
    cwd: { type: "string" },
    title: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    backend: { type: "string" },
    text: { type: "string" },
    "permission-mode": { type: "string" },
    "herdr-session": { type: "string" },
    live: { type: "boolean" },
    stopped: { type: "boolean" },
    unread: { type: "boolean" },
    worktree: { type: "boolean" },
    waiting: { type: "boolean" },
  } as const;
  const allowed: readonly string[] | undefined = ({
    "chat.list": ["agent", "live", "stopped", "unread", "worktree", "waiting"],
    "chat.new": ["cwd", "title", "agent", "model", "effort", "backend", "herdr-session", "permission-mode", "text"],
    "chat.send": ["text", "permission-mode"],
    "chat.interrupt": [],
    "chat.stop": [],
    "chat.take-over": [],
    "chat.delete": [],
    "chat.set-model": ["model"],
  } as Record<string, readonly string[]>)[operation];
  if (allowed === undefined) throw new Error("不明な会話操作です");
  const { values, positionals, tokens } = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (!allowed.includes(token.name)) throw new Error(`--${token.name} はこの操作で使えません`);
    if (seen.has(token.name)) throw new Error(`--${token.name} が重複しています`);
    seen.add(token.name);
  }
  const needsId = operation !== "chat.list" && operation !== "chat.new";
  if (positionals.length !== (needsId ? 1 : 0) || (needsId && !positionals[0]?.trim())) throw new Error("会話 ID の指定を確認してください");
  const { cwd, text, "herdr-session": herdrSession, "permission-mode": permissionMode, ...rest } = values;
  const args: OpsArgs = { ...rest };
  if (herdrSession !== undefined) args.herdrSession = herdrSession;
  if (permissionMode !== undefined) args.permissionMode = permissionMode;
  if (needsId) args.conversationId = positionals[0];
  if (operation === "chat.set-model" && !values.model?.trim()) throw new Error("--model を指定してください");
  if (operation === "chat.new") {
    if (!cwd?.trim()) throw new Error("--cwd を指定してください");
    args.cwd = standardize(cwd);
    args.agent ??= "claude";
    args.permissionMode ??= "default";
  }
  if (operation === "chat.new" || operation === "chat.send") {
    args.text = text ?? await readChatText(stdin);
    if (!(args.text as string).trim() || Buffer.byteLength(args.text as string) > 256 * 1024) throw new Error("1 バイト以上 256 KiB 以下の指示文を渡してください");
  }
  return args;
}

function parseWorktree(argv: string[]): OpsArgs {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true });
  if (positionals.length !== 1 || !positionals[0]?.trim()) throw new Error("ワークツリーのフォルダを指定してください");
  return { path: standardize(positionals[0]) };
}

function parseSettings(argv: string[]): OpsArgs {
  const { values, tokens } = parseArgs({ args: argv, options: { backend: { type: "string" } }, tokens: true });
  if (tokens.length !== 1 || (values.backend !== "tmux" && values.backend !== "herdr")) {
    throw new Error("--backend tmux または --backend herdr を指定してください");
  }
  return { backend: values.backend };
}

async function waitForResult(rpc: typeof callOps, requestId: string, wait: number, latest?: OpsResult): Promise<OpsResult> {
  if (wait === 0) return rpc({ operation: "request.status", requestId, args: {} });
  const end = Date.now() + wait * 1000;
  for (;;) {
    const remaining = end - Date.now();
    if (remaining <= 0) return { status: "wait_timeout", latest };
    let result: OpsResult;
    try { result = await rpc({ operation: "request.status", requestId, args: {} }, { timeoutMs: Math.max(1, remaining) }); }
    catch (error) {
      if (Date.now() >= end) return { status: "wait_timeout", latest };
      throw error;
    }
    if (result.status !== "in_progress" && result.status !== "approval_required") return result;
    latest = result;
    await delay(Math.min(250, Math.max(0, end - Date.now())));
  }
}

export async function runOpsCommand(
  argv: string[],
  io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  rpc = callOps,
): Promise<number> {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    await writeOutput(io.stdout, OPS_HELP);
    return 0;
  }
  let call: OpsCall;
  let common: ParsedOptions;
  let requestId: string | undefined;
  let result: OpsResult;
  let watch: { mode: string; ttl?: string } | undefined;
  let watchBefore: ReturnType<typeof rememberOpsSendWatchBaseline> | undefined;
  let sentConversationId: string | undefined;
  {
    const [category, verb, ...rest] = argv;
    if (category === "chat" && isOpsLocalChatVerb(verb)) {
      // 会話を読む・答える動詞は、旧 chat の実装を ops の信頼の決め方で呼ぶ（ops/chatLocal.ts）。
      let local: Awaited<ReturnType<typeof runOpsLocalChat>>;
      try { local = await runOpsLocalChat(verb, rest, rpc); }
      catch (error) { local = { result: { status: "host_error", reason: error instanceof Error ? error.message : String(error) }, code: 1 }; }
      return printResult(io, local.result, argv.includes("--json"), local.requestId, local.code);
    }
  }
  try {
    const [category, verb, ...given] = argv;
    const operation = `${category}.${verb}`;
    let rest = given;
    if (operation === "chat.new" || operation === "chat.send") ({ watch, rest } = takeWatchOptions(given));
    common = parseCommon(operation, rest);
    if (!opsReads.has(operation) && !opsWrites.has(operation)) throw new Error("不明な ops 操作です。tailii-host ops --help を参照してください");
    if (!opsWrites.has(operation) && common.requestId !== undefined) throw new Error("状態を変える操作でのみ --request-id を指定できます");
    if (common.wait !== undefined && !["chat.new", "chat.send", "request.status"].includes(operation)) throw new Error("この操作では --wait を使えません");
    if (operation === "request.status") {
      requestId = common.local[0];
      if (common.local.length !== 1 || !validOpsRequestId(requestId)) throw new Error("状態を確認する依頼 ID を指定してください");
      call = { operation, requestId, args: {} };
    } else {
      if (opsWrites.has(operation)) requestId = common.requestId ?? randomUUID();
      const args = category === "chat"
        ? await parseChat(operation, common.local, io.stdin)
        : category === "worktree" ? parseWorktree(common.local)
        : category === "settings" ? parseSettings(common.local)
        : await parseOpsTaskArgs(operation, common.local, io.stdin);
      call = { operation, requestId, args };
    }
  } catch (error) {
    result = { status: "invalid_arguments", reason: error instanceof Error ? error.message : String(error) };
    return printResult(io, result, argv.includes("--json"), requestId);
  }

  // 続きを送る会話の見張りは、送る前の基準を控える（送った直後に終わるターンを取りこぼさない）。同じ依頼 ID の打ち直しでは
  // 最初に控えた基準を使い、打ち直しとして登録する（旧 chat と同じ）。
  if (watch !== undefined && requestId !== undefined) {
    watchBefore = rememberOpsSendWatchBaseline(requestId, call.operation === "chat.send" ? call.args["conversationId"] : undefined);
  }
  try {
    if (call.operation === "request.status" && common.wait !== undefined && requestId !== undefined) {
      result = await waitForResult(rpc, requestId, common.wait);
    } else {
      result = await rpc(call);
      if (typeof result["conversationId"] === "string") sentConversationId = result["conversationId"];
      if ((result.status === "accepted" || result.status === "in_progress") &&
          common.wait !== undefined && requestId !== undefined) {
        result = await waitForResult(rpc, requestId, common.wait, result);
      }
    }
  } catch (error) {
    result = { status: "host_error", reason: error instanceof Error ? error.message : String(error) };
  }
  if (watch !== undefined) result = { ...result, watch: await watchAfterSend(call, result, watch, watchBefore, sentConversationId, requestId) };
  return printResult(io, result, common.json, requestId);
}

/** 送信が会話に届いた（か、届いたか分からない）結果。会話は在るので見張りを付ける。 */
const SENT_STATUSES = new Set(["accepted", "turn_completed", "awaiting_input", "wait_timeout", "in_progress",
  "turn_failed", "turn_interrupted", "outcome_unknown"]);

/** 送った会話に見張りを付ける（旧 chat の --watch と同じ）。付けられなかったときも理由を返す。 */
async function watchAfterSend(call: OpsCall, result: OpsResult, watch: { mode: string; ttl?: string },
  remembered: ReturnType<typeof rememberOpsSendWatchBaseline> | undefined, sentConversationId?: string, requestId?: string): Promise<OpsResult> {
  const latest = result["latest"];
  // 待ちの応答に会話 ID が無くても、送信の受付で分かった会話 ID を使う。
  const id = typeof result["conversationId"] === "string" ? result["conversationId"] : sentConversationId !== undefined ? sentConversationId
    : typeof latest === "object" && latest !== null && typeof (latest as OpsResult)["conversationId"] === "string"
      ? (latest as OpsResult)["conversationId"] as string
      : call.operation === "chat.send" && typeof call.args["conversationId"] === "string" ? call.args["conversationId"] : undefined;
  if (id === undefined || !SENT_STATUSES.has(result.status)) {
    return { status: "not_registered", reason: id === undefined ? "会話 ID が分からないため、見張りを登録していません" : "送信が受け付けられなかったため、見張りを登録していません" };
  }
  const agent = call.operation === "chat.new" ? (call.args["agent"] === "codex" ? "codex" : "claude") : undefined;
  const text = typeof call.args["text"] === "string" ? call.args["text"] : undefined;
  return registerOpsSendWatch(id, { mode: watch.mode as "continue" | "notify", ttlMinutes: watch.ttl === undefined ? 1440 : Number(watch.ttl),
    ...(remembered !== undefined ? { before: remembered.before, duplicate: remembered.duplicate } : {}),
    ...(requestId !== undefined ? { requestId } : {}) }, text, agent);
}

/** `--watch continue|notify` と `--watch-ttl <分>` を取り出す。残りの引数は ops の解析に回す。 */
function takeWatchOptions(argv: string[]): { watch?: { mode: string; ttl?: string }; rest: string[] } {
  const rest: string[] = [];
  let mode: string | undefined;
  let ttl: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const equal = arg.indexOf("=");
    const key = equal === -1 ? arg : arg.slice(0, equal);
    if (key !== "--watch" && key !== "--watch-ttl") { rest.push(arg); continue; }
    const value = equal === -1 ? argv[++i] : arg.slice(equal + 1);
    if (value === undefined || value.startsWith("--")) throw new Error(`${key} に値を指定してください`);
    if (key === "--watch") {
      if (mode !== undefined || (value !== "continue" && value !== "notify")) throw new Error("--watch は continue か notify を 1 回だけ指定してください");
      mode = value;
    } else {
      if (ttl !== undefined || !/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > 10_080) {
        throw new Error("--watch-ttl は 1〜10080（分）を 1 回だけ指定してください");
      }
      ttl = value;
    }
  }
  if (ttl !== undefined && mode === undefined) throw new Error("--watch-ttl は --watch と一緒に指定してください");
  return { ...(mode !== undefined ? { watch: { mode, ...(ttl !== undefined ? { ttl } : {}) } } : {}), rest };
}

async function printResult(
  io: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream },
  result: OpsResult, json: boolean, requestId?: string, exitCode?: number,
): Promise<number> {
  const code = exitCode ?? (Object.hasOwn(EXIT_CODES, result.status) ? EXIT_CODES[result.status]! : 1);
  const output = { ...result, v: 1, ok: code === 0, ...(requestId !== undefined ? { requestId } : {}) };
  const stream = json || code === 0 ? io.stdout : io.stderr;
  await writeOutput(stream, JSON.stringify(output, null, json ? undefined : 2) + "\n");
  return code;
}

function writeOutput(stream: NodeJS.WritableStream, value: string): Promise<void> {
  return new Promise((resolve, reject) => stream.write(value, (error) => error ? reject(error) : resolve()));
}
