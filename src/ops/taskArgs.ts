import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { expandTilde } from "../shared/paths.js";
import { TASK_STATUSES } from "../tasks/types.js";
import type { OpsArgs } from "./contract.js";

const options = {
  cwd: { type: "string" }, project: { type: "string" }, status: { type: "string" },
  draft: { type: "boolean" }, prompt: { type: "string" }, text: { type: "string" }, "prompt-file": { type: "string" },
  title: { type: "string" }, priority: { type: "string" }, kind: { type: "string" },
  "no-kind-instruction": { type: "boolean" }, confirmation: { type: "string" },
  worktree: { type: "boolean" }, "no-worktree": { type: "boolean" }, "exclusive-tag": { type: "string" }, at: { type: "string" },
  appendix: { type: "string" }, "appendix-template": { type: "string" }, "no-appendix": { type: "boolean" },
  preset: { type: "string" }, agent: { type: "string" }, method: { type: "string" }, model: { type: "string" }, effort: { type: "string" },
  "execution-json": { type: "string" }, "permission-mode": { type: "string" }, mode: { type: "string" },
  "codex-sandbox": { type: "string" }, sandbox: { type: "string" },
  "depends-on": { type: "string", multiple: true }, "no-depends-on": { type: "boolean" },
  note: { type: "string" }, "note-file": { type: "string" }, attempt: { type: "string" },
  pass: { type: "boolean" }, redo: { type: "boolean" }, ask: { type: "boolean" },
  "review-cards": { type: "boolean" }, "no-review-cards": { type: "boolean" },
  "auto-merge": { type: "boolean" }, "no-auto-merge": { type: "boolean" }, verify: { type: "string" }, "no-verify": { type: "boolean" },
} as const;
/** 何度でも並べられるオプション。 */
const repeatable = ["depends-on"];
const executionOptions = ["execution-json", "agent", "method", "model", "effort", "permission-mode", "mode", "codex-sandbox", "sandbox"];
const putOptions = [...executionOptions, "preset", "cwd", "prompt", "text", "prompt-file", "title", "priority", "kind",
  "no-kind-instruction", "confirmation", "worktree", "no-worktree", "appendix", "appendix-template", "no-appendix", "exclusive-tag", "at",
  "depends-on", "no-depends-on", "auto-merge", "no-auto-merge", "verify", "no-verify"];
const allowed: Record<string, string[]> = {
  "task.list": ["project", "cwd", "status"], "task.settings": [], "task.show": [],
  "task.create": [...putOptions, "draft", "review-cards", "no-review-cards"], "task.edit": putOptions, "task.register": [], "task.cancel": [], "task.resume": [],
  "task.retry": ["preset", ...executionOptions],
  "task.reopen": ["draft", "note", "note-file", "attempt"],
  "task.review": ["pass", "redo", "ask", "note", "note-file", "attempt"],
  "task.pause": [], "task.unpause": [],
};

const MAX_PROMPT_BYTES = 256 * 1024;

function one(label: string, ...values: (string | undefined)[]): string | undefined {
  const supplied = values.filter((value) => value !== undefined);
  if (supplied.length > 1) throw new Error(`${label} の指定が重複しています`);
  return supplied[0];
}

async function readPrompt(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let count = 0;
  for await (const value of stream) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    count += chunk.length;
    if (count > MAX_PROMPT_BYTES) throw new Error("タスクの本文は 256 KiB までです");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function readStdin(stdin: NodeJS.ReadStream): Promise<string> {
  if (stdin.isTTY) throw new Error("タスクの本文を標準入力または --prompt で渡してください");
  return readPrompt(stdin);
}

function absolute(value: string): string {
  if (!value.trim()) throw new Error("作業フォルダを指定してください");
  return resolve(expandTilde(value));
}

export async function parseOpsTaskArgs(operation: string, argv: string[], stdin = process.stdin): Promise<OpsArgs> {
  const supported = Object.hasOwn(allowed, operation) ? allowed[operation]! : [];
  const { values, positionals, tokens } = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (!supported.includes(token.name)) throw new Error(`--${token.name} はこの操作で使えません`);
    if (seen.has(token.name) && !repeatable.includes(token.name)) throw new Error(`--${token.name} が重複しています`);
    seen.add(token.name);
  }
  const taskId = positionals[0]?.trim();
  const needsId = !["task.list", "task.settings", "task.create", "task.pause", "task.unpause"].includes(operation);
  if (positionals.length !== Number(needsId) || (needsId && !taskId)) throw new Error("タスク ID の指定を確認してください");

  if (operation === "task.list") {
    const cwd = one("作業フォルダ", values.project, values.cwd);
    if (values.status !== undefined && !TASK_STATUSES.some((state) => state === values.status) && values.status !== "held") {
      throw new Error("タスクの状態を確認してください");
    }
    return { ...(cwd === undefined ? {} : { cwd: absolute(cwd) }), ...(values.status === undefined ? {} : { state: values.status }) };
  }
  if (operation === "task.reopen" || operation === "task.review") {
    let note = values.note;
    if (values["note-file"] !== undefined) {
      if (note !== undefined) throw new Error("--note-file と --note は併用できません");
      note = values["note-file"] === "-" ? await readStdin(stdin) : await readPrompt(createReadStream(absolute(values["note-file"])));
    }
    if (values.attempt !== undefined && !/^\d+$/u.test(values.attempt)) throw new Error("--attempt には試行番号を指定してください");
    const common = { taskId, ...(note?.trim() ? { note } : {}),
      ...(values.attempt === undefined ? {} : { reviewAttempt: Number(values.attempt) }) };
    if (operation === "task.review") {
      const verdicts = (["pass", "redo", "ask"] as const).filter((verdict) => values[verdict]);
      if (verdicts.length !== 1) throw new Error("--pass、--redo、--ask のどれか 1 つを指定してください");
      return { ...common, verdict: verdicts[0] };
    }
    const draft = values.draft === true;
    if (!draft && !note?.trim()) throw new Error("指摘を --note または --note-file で渡してください（--draft を付けると省略できます）");
    return { ...common, ...(draft ? { draft } : {}) };
  }
  if (!["task.create", "task.edit", "task.retry"].includes(operation)) return needsId ? { taskId } : {};

  const execution: OpsArgs = {};
  if (values.preset !== undefined) {
    if (!values.preset.trim() || executionOptions.some((key) => seen.has(key))) {
      throw new Error("--preset と個別の実行設定のどちらか一方を指定してください");
    }
    execution.presetId = values.preset.trim();
  } else if (values["execution-json"] !== undefined) {
    if (executionOptions.some((key) => key !== "execution-json" && seen.has(key))) {
      throw new Error("--execution-json と個別の実行設定は併用できません");
    }
    execution.execution = JSON.parse(values["execution-json"]);
  } else if (executionOptions.some((key) => seen.has(key))) {
    const method = one("実行方法", values.agent, values.method) ?? (seen.has("sandbox") || seen.has("codex-sandbox") ? "codex" : "claude");
    if (method !== "claude" && method !== "codex") throw new Error("API の実行設定は --preset または --execution-json で指定してください");
    const permissionMode = one("許可モード", values["permission-mode"], values.mode) ?? "default";
    const codexSandbox = one("Codex サンドボックス", values["codex-sandbox"], values.sandbox);
    execution.execution = { method, permissionMode, model: values.model, effort: values.effort, codexSandbox };
  }
  if (operation === "task.retry") return { taskId, ...execution };
  if (operation === "task.edit" && seen.size === 0) throw new Error("変更する項目を指定してください");

  let prompt = one("本文", values.prompt, values.text);
  if (values["prompt-file"] !== undefined) {
    if (prompt !== undefined) throw new Error("--prompt-file と --prompt は併用できません");
    prompt = values["prompt-file"] === "-" ? await readStdin(stdin) : await readPrompt(createReadStream(absolute(values["prompt-file"])));
  }
  if (operation === "task.create" && prompt === undefined) {
    prompt = stdin.isTTY && values.draft ? "" : await readStdin(stdin);
  }
  if (prompt !== undefined && Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error("タスクの本文は 256 KiB までです");

  const appendix = one("定型文", values.appendix, values["appendix-template"]);
  if (values["no-appendix"] && appendix !== undefined) throw new Error("--appendix と --no-appendix は併用できません");
  if (values.worktree && values["no-worktree"]) throw new Error("--worktree と --no-worktree は併用できません");
  if (values["review-cards"] && values["no-review-cards"]) throw new Error("--review-cards と --no-review-cards は併用できません");
  if (values["auto-merge"] && values["no-auto-merge"]) throw new Error("--auto-merge と --no-auto-merge は併用できません");
  if (values.verify !== undefined && (values["no-verify"] || !values.verify.trim())) throw new Error("--verify にはプリセット ID を指定してください（--no-verify とは併用できません）");
  const notBeforeMs = values.at === undefined ? undefined : Date.parse(values.at);
  if (notBeforeMs !== undefined && !(notBeforeMs >= 0)) throw new Error("開始時刻は ISO 8601 形式で指定してください");
  const cwd = values.cwd === undefined ? (operation === "task.create" ? process.cwd() : undefined) : absolute(values.cwd);
  // 先行タスクは何度でも並べられ、カンマでも区切れる。--no-depends-on は先行タスクを外す。
  const dependencies = (values["depends-on"] ?? []).flatMap((value) => value.split(",")).map((value) => value.trim());
  if (values["no-depends-on"] && dependencies.length > 0) throw new Error("--depends-on と --no-depends-on は併用できません");
  if (dependencies.some((value) => value === "") || new Set(dependencies).size !== dependencies.length) {
    throw new Error("先行タスクは重複のないタスク ID で指定してください");
  }
  const dependsOn = values["no-depends-on"] ? [] : dependencies.length > 0 ? dependencies : undefined;
  const task = {
    ...execution,
    cwd, prompt, notBeforeMs, dependsOn,
    reviewCards: values["review-cards"] ? true : values["no-review-cards"] ? false : undefined,
    autoMerge: values["auto-merge"] ? true : values["no-auto-merge"] ? false : undefined,
    verificationPresetId: values["no-verify"] ? null : values.verify?.trim(),
    title: values.title, priority: values.priority, kind: values.kind,
    kindInstruction: values["no-kind-instruction"] ? null : undefined,
    confirmation: values.confirmation, exclusiveTag: values["exclusive-tag"],
    createWorktree: values.worktree ? true : values["no-worktree"] ? false : undefined,
    promptAppendix: values["no-appendix"] ? null : appendix === undefined ? undefined : { templateId: appendix },
  };
  return operation === "task.create" ? { task, draft: values.draft === true } : { taskId, task };
}
