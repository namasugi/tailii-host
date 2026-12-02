// ops/chatLocal.ts
// `tailii-host ops chat` のうち、会話を読む・答える動詞（status / read / search / events / watch / answer / approve /
// models / set-mode）。旧 `tailii-host chat` の実装をそのまま使い、信頼の決め方だけを ops に揃える:
// - 作業フォルダとモデルの制限（bot.json）は使わない（ops はホストと同じ OS アカウントなら同じ条件）。
// - オート（set-mode auto）と承認の許可（approve allow）は、利用者がアプリのタスクの設定「承認なしの実行設定を許可」を
//   オンにしている間だけ。拒否はいつでもできる。
// - 設問への回答と許可モードの変更は、どの会話にもできる（旧 chat の「Bot が始めた会話だけ」は使わない）。
// hub の依頼台帳（ops request status）には載らない。会話の記録やファイルを直接読み、答えは engine に渡す。

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { opsDirectory } from "./privateFiles.js";
import { chatCommandDeps, runChat } from "../commands/chat/chatCommand.js";
import { ChatError } from "../commands/chat/chatErrors.js";
import { findConversationBaseline, registerWatch, watchNote, type WatchBaseline, type WatchMode } from "../commands/chat/chatWatch.js";
import type { BotConfig } from "../commands/chat/chatState.js";
import type { OpsResult } from "./contract.js";
import type { callOps } from "./socket.js";

export const OPS_LOCAL_CHAT_VERBS = ["status", "read", "search", "events", "watch", "answer", "approve", "models", "set-mode"] as const;
type LocalVerb = typeof OPS_LOCAL_CHAT_VERBS[number];

export function isOpsLocalChatVerb(verb: string | undefined): verb is LocalVerb {
  return OPS_LOCAL_CHAT_VERBS.some((candidate) => candidate === verb);
}

/** 許可の設定を読む動詞。ほかの動詞は hub に頼らない（hub が止まっていても会話を読める）。 */
const NEEDS_SETTING: readonly LocalVerb[] = ["approve", "set-mode"];

export function opsTrustedChatConfig(bypassAllowed: boolean): BotConfig {
  return {
    allowedRoots: ["/"], permissionMode: "default",
    allowAuto: bypassAllowed, allowApprove: bypassAllowed,
    // 開き直しとモデルの変更は ops chat take-over / set-model（アプリでの承認つき）を使う。
    allowTakeOver: false, allowSetModel: false,
  };
}

export async function readOpsBypassSetting(rpc: typeof callOps): Promise<boolean> {
  try {
    const result = await rpc({ operation: "task.settings", args: {} });
    const settings = result["settings"];
    return typeof settings === "object" && settings !== null && (settings as Record<string, unknown>)["opsApprovalBypass"] === true;
  } catch {
    return false;
  }
}

/**
 * 旧 chat の JSON 出力を ops の形（`status` と中身）に直す。終了コードは旧 chat の決め方のまま
 * （0 成功 / 2 使い方 / 3 見つからない / 4 他所で動作中 / 5 方針で不可 / 6 今はできない / 7 時間切れ）。
 */
export function toOpsResult(output: string): OpsResult {
  const line = output.trim().split("\n").filter(Boolean).at(-1);
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(line ?? "") as Record<string, unknown>; }
  catch { return { status: "host_error", reason: "応答を読めませんでした" }; }
  const { v: _v, ok, error, ...payload } = parsed;
  if (ok === true) return { status: "ok", ...payload };
  const failure = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  return {
    status: typeof failure["code"] === "string" ? failure["code"] : "execution_failed",
    ...(typeof failure["message"] === "string" ? { reason: failure["message"] } : {}),
    ...(typeof failure["hint"] === "string" ? { hint: failure["hint"] } : {}),
    ...payload,
  };
}

export async function runOpsLocalChat(verb: LocalVerb, argv: string[], rpc: typeof callOps,
  overrides: Parameters<typeof chatCommandDeps>[1] = {}): Promise<{ result: OpsResult; code: number; requestId?: string }> {
  const bypassAllowed = NEEDS_SETTING.includes(verb) ? await readOpsBypassSetting(rpc) : false;
  // `--request-id=<ID>` も ops のほかの動詞と同じく受け付ける（旧 chat の解析は値を別の語で受け取る）。
  const args = argv.flatMap((arg) => arg.startsWith("--request-id=") ? ["--request-id", arg.slice("--request-id=".length)] : [arg]);
  // 許可モードの変更は依頼 ID で二重の変更を防ぐ。指定が無ければここで発番する。
  let requestId: string | undefined;
  const index = args.indexOf("--request-id");
  if (index !== -1) requestId = args[index + 1];
  if (verb === "set-mode" && index === -1) {
    requestId = randomUUID();
    args.push("--request-id", requestId);
  }
  if (!args.includes("--json")) args.push("--json");
  let output = "";
  const code = await runChat([verb, ...args], chatCommandDeps((text) => { output += text; }, {
    isTty: false,
    config: () => opsTrustedChatConfig(bypassAllowed),
    botStarted: () => true,
    ...overrides,
  }));
  return { result: toOpsResult(output), code, ...(requestId !== undefined ? { requestId } : {}) };
}

export interface OpsSendWatch {
  mode: WatchMode;
  ttlMinutes: number;
  /** 続きを送る会話の、送る前の基準。新しい会話は空の会話として数えるので要らない。 */
  before?: { agent: "claude" | "codex"; baseline: WatchBaseline } | null;
  /** 同じ依頼 ID の打ち直し。開いている見張りがあれば何もしない（届いていた変化を消さない）。 */
  duplicate?: boolean;
  /** 見張りの lastRequestId に載せる ops の依頼 ID（返答は ops request status で読む）。 */
  requestId?: string;
}

/** 依頼 ID ごとに、送る前の基準を控える置き場（`~/.tailii/ops/watch-baselines`）。7 日（見張りの期限の上限）で消す。 */
const BASELINE_KEEP_MS = 7 * 86_400_000;

function baselineDirectory(): string {
  return path.join(opsDirectory(), "watch-baselines");
}

/**
 * `--watch` 付きの送信の前に呼ぶ。同じ依頼 ID の打ち直しなら、最初に控えた基準を返して `duplicate: true` にする。
 * 初めてなら今の基準を控えて保存する（新しい会話は基準が要らないので、打ち直しの印だけ残す）。
 */
export function rememberOpsSendWatchBaseline(requestId: string, conversationId: unknown,
  overrides: Parameters<typeof chatCommandDeps>[1] = {}, directory = baselineDirectory()): { before: OpsSendWatch["before"]; duplicate: boolean } {
  const file = path.join(directory, `${createHash("sha256").update(requestId).digest("hex")}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { before?: OpsSendWatch["before"] };
    return { before: saved.before ?? null, duplicate: true };
  } catch { /* 初めての依頼 */ }
  const before = opsSendWatchBaseline(conversationId, overrides);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const name of fs.readdirSync(directory)) {
      const old = path.join(directory, name);
      try { if (now - fs.statSync(old).mtimeMs > BASELINE_KEEP_MS) fs.rmSync(old, { force: true }); } catch { /* 消せなくても続ける */ }
    }
    fs.writeFileSync(file, JSON.stringify({ before }), { mode: 0o600 });
  } catch { /* 控えられなくても見張りは付ける（打ち直しでは今の基準になる） */ }
  return { before, duplicate: false };
}

/** `ops chat send --watch` のために、送る前の会話の基準を控える（旧 chat と同じく、送った後のターンの終わりを取りこぼさない）。 */
export function opsSendWatchBaseline(conversationId: unknown, overrides: Parameters<typeof chatCommandDeps>[1] = {}): OpsSendWatch["before"] {
  if (typeof conversationId !== "string") return null;
  try { return findConversationBaseline(chatCommandDeps(() => {}, overrides), conversationId); }
  catch { return null; }
}

/**
 * 送信の後に見張りを登録する。「送った」として登録するので、それまでに起こされた変化は受領済みになり、メモには依頼の冒頭が入る。
 * 新しい会話（`agent` を渡す）は空の会話を基準にする。
 */
export async function registerOpsSendWatch(conversationId: string, watch: OpsSendWatch, text: string | undefined,
  newAgent: "claude" | "codex" | undefined, overrides: Parameters<typeof chatCommandDeps>[1] = {}): Promise<OpsResult> {
  const deps = chatCommandDeps(() => {}, overrides);
  const agent = newAgent ?? watch.before?.agent ?? "claude";
  try {
    const view = await registerWatch(deps, conversationId, {
      mode: watch.mode, ttlMinutes: watch.ttlMinutes,
      ...(watch.requestId !== undefined ? { lastRequestId: watch.requestId } : {}),
      ...(text !== undefined && text.trim() !== "" ? { note: `依頼の冒頭: ${watchNote(text, 200)}` } : {}),
    }, { agent, duplicate: watch.duplicate === true, empty: newAgent !== undefined,
      ...(newAgent === undefined && watch.before != null ? { baseline: watch.before.baseline } : {}) });
    return { status: "ok", mode: view.mode, expiresAtMs: view.expiresAtMs };
  } catch (error) {
    if (error instanceof ChatError) return { status: error.code, reason: error.message };
    return { status: "watch_registration_failed", reason: error instanceof Error ? error.message : String(error) };
  }
}
