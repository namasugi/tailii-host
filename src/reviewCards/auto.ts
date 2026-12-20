// 確認カードを自動で出してもらう（会話ごとのスイッチとフック, review-cards 15 章）。
//
// スイッチの正本はホスト。会話 ID ごとのオン / オフを `~/.tailii/review-cards/auto.json` に持つ（オンの会話だけを書く）。
// Tailii が起動した Claude には、起動時の `--settings` で UserPromptSubmit・Stop・PostToolUse のフックがもう入っている。
// スイッチはそのフックの働きを切り替えるだけで、フックの登録し直しや会話の開き直しはしない（15.2 節）。
//
// 判定は hub に置き、フック（`approval/hook.ts`）は hub に聞いた答えを出力へ写すだけにする（15.3 節）。
// - 始め（UserPromptSubmit）: オンなら短い指示を `additionalContext` で渡す。利用者の発話には何も足さない。
// - 終わり（Stop）: このターンでファイルを変えたのに確認カードが出ていないときだけ、1 回だけ止めて念押しする。
// hub に聞けない・時間内に返らない・hub がこのターンを覚えていないときは、どちらも何もしない（今と同じ動き）。

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { readJson, writeJson } from "../tailiiBot/files.js";

/** 自動で出せない理由。`no_hook` = フックなしで起動した会話、`task` = タスクの会話、`agent` = 対象外のエージェント。 */
export type ReviewAutoReason = "no_hook" | "task" | "agent";

/** 会話ごとのスイッチの状態（ワイヤーの `auto`, 15.5 節）。 */
export interface ReviewAutoState {
  on: boolean;
  available: boolean;
  reason?: ReviewAutoReason;
  /** 念押しで止めてから、次の終わり（完了・中断・エラー終了）まで true。 */
  creating?: boolean;
}

/** フックが hub に聞くときに待つ上限（ms）。超えたら今と同じ動き（無出力）で通す。 */
export const REVIEW_AUTO_HOOK_TIMEOUT_MS = 1_500;

/**
 * ファイルを変えるツール（15.3 節の 2）。MultiEdit は旧版の Claude Code の編集ツールで、ある版でも同じ扱いにする。
 * Bash だけでファイルを変えたターンは数えない（15.8 節。始めの指示に任せる）。
 */
const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

export function isFileEditTool(toolName: string): boolean {
  return FILE_EDIT_TOOLS.has(toolName);
}

/**
 * スラッシュコマンドの発話か（始めの指示を渡さない）。先頭の語がコマンド名の形（`/` の直後が英数字で、続きは英数字・
 * `-`・`_`・`.`・`:`。2 つ目の `/` を含まない）のときだけ。Web は添付つきの発話を `<絶対パス> <本文>` で送るので、
 * `/Users/…/shot.png 直して` のような絶対パスで始まる発話はコマンドではない（`/code-review`・`/plugin:skill`・`/clear` は当たる）。
 */
export function isSlashCommandText(text: string): boolean {
  return /^\/[A-Za-z0-9][A-Za-z0-9._:-]*(?:\s|$)/u.test(text.trimStart());
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** 始めに渡す指示（15.3 節）。会話名を埋めた `review put` のコマンドを含む。 */
export function reviewAutoStartText(conversation: string): string {
  return [
    "Tailii の確認カードがオンです。このターンで、人が目で見て判断する点（見た目・文言・動き・好みが分かれる決めごと）ができたら、" +
      "ターンを終える前に確認カードを出してください。無ければ何もしなくて構いません。",
    `出し方: tailii-host review put --conversation ${shellSingleQuote(conversation)} --json（中身は標準入力）。` +
      "書き方は tailii-host review guide。出したら答えを待たずに終えてください。",
  ].join("\n");
}

/**
 * 終わりの念押し（15.3 節）。`/` で始めたターン（始めの指示を渡していない）や、始めの指示が圧縮で消えたあとでも
 * これだけで出せるよう、会話名を埋めたコマンドと書き方の参照を含める。
 */
export function reviewAutoStopText(conversation: string): string {
  return [
    "確認カードがオンです。このターンでファイルを変えましたが、確認カードが出ていません。" +
      "目で見て判断する点があれば、確認カードを出してから終えてください。無ければ、何も書かずにそのまま終えてください。",
    `出し方: tailii-host review put --conversation ${shellSingleQuote(conversation)} --json（中身は標準入力）。` +
      "書き方は tailii-host review guide。",
  ].join("\n");
}

/** 始めの判定。返り値が null なら何も渡さない。 */
export function reviewAutoStartContext(input: {
  on: boolean;
  task: boolean;
  /** サブエージェント・CLI 内部の複製の発話（`agent_id` 付き）。 */
  subagent: boolean;
  /** `/` で始まる発話（スラッシュコマンド）。 */
  slash: boolean;
  conversation: string;
}): string | null {
  if (!input.on || input.task || input.subagent || input.slash) return null;
  return reviewAutoStartText(input.conversation);
}

/** このターンについて hub が覚えていること。 */
export interface ReviewAutoTurnFacts {
  /** Edit / Write / NotebookEdit が動いた（サブエージェントの中も数える）。 */
  edited: boolean;
  /** このターンが始まってから、この会話に `review put` が届いた。 */
  put: boolean;
  /** このターンで、もう念押しした。 */
  nudged: boolean;
}

/** 終わりの判定（15.3 節の 4 条件）。返り値が null なら止めない。`turn` が無い = hub がこのターンを覚えていない。 */
export function reviewAutoStopReason(input: {
  on: boolean;
  task: boolean;
  stopHookActive: boolean;
  turn: ReviewAutoTurnFacts | undefined;
  conversation: string;
}): string | null {
  const { on, task, stopHookActive, turn } = input;
  if (!on || task || stopHookActive || turn === undefined) return null;
  if (!turn.edited || turn.put || turn.nudged) return null;
  return reviewAutoStopText(input.conversation);
}

/** スイッチを押せるか。理由は「タスク → エージェント → フック」の順で 1 つだけ返す。 */
export function reviewAutoAvailability(input: {
  agent?: string;
  executionRoute?: string;
  task: boolean;
  hooks: boolean;
}): { available: boolean; reason?: ReviewAutoReason } {
  if (input.task) return { available: false, reason: "task" };
  if ((input.agent ?? "claude") !== "claude" || input.executionRoute !== undefined) return { available: false, reason: "agent" };
  if (!input.hooks) return { available: false, reason: "no_hook" };
  return { available: true };
}

/**
 * 会話にフックが入っているか。起動時の記録（`SessionMeta.claudeHooks`）があればそれを使う。記録の無い会話（この版より前に
 * 起動して動いている会話）は、起動時と同じ無効化の印（`~/.tailii/nohook`・`<作業フォルダ>/.tailii-nohook`）を今見て決める。
 */
export function claudeHooksPresent(
  recorded: boolean | undefined, cwd: string | undefined,
  globalMarkerPath: string = path.join(os.homedir(), ".tailii", "nohook"),
): boolean {
  if (recorded !== undefined) return recorded;
  try {
    if (fs.existsSync(globalMarkerPath)) return false;
    if (cwd !== undefined && cwd.length > 0 && fs.existsSync(path.join(cwd, ".tailii-nohook"))) return false;
  } catch {
    // 調べられないときは入っているとみなす（入っていなければフックが呼ばれず、何も起きないだけ）。
  }
  return true;
}

// MARK: - 保存

/** 確認カードの保存先（`ReviewCardsStore` の既定の root と同じ）。 */
export function defaultReviewCardsRoot(): string {
  return path.join(os.homedir(), ".tailii", "review-cards");
}

function autoFile(root: string): string {
  return path.join(root, "auto.json");
}

/**
 * オンの会話が 1 件でもあるか（フックのプロセスで読む）。無ければフックは hub に聞かない（スイッチを使っていない会話の
 * ターンを hub の往復で待たせない）。会話 ID の食い違いを避けるため、会話ごとではなく「1 件でもあるか」で決める。
 * 読めない・壊れているときは false（聞かない = 今と同じ動き）。壊れたファイルの退避は hub に任せ、ここでは触らない。
 */
export function reviewAutoAnyOn(root: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(autoFile(root), "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
    return Object.values(raw).some((value) => typeof value === "object" && value !== null && (value as { on?: unknown }).on === true);
  } catch {
    return false;
  }
}

interface StoredAuto {
  on: true;
  updatedAt: string;
}

/** 会話 ID ごとのスイッチ。開き直し・会話名の付け替え・ホストの再起動をまたいで残る。会話の削除で消す。 */
export class ReviewAutoSettings {
  private readonly file: string;
  private cache: Map<string, StoredAuto> | undefined;

  constructor(root: string) {
    this.file = autoFile(root);
  }

  private load(): Map<string, StoredAuto> {
    if (this.cache === undefined) {
      const raw = readJson<Record<string, unknown>>(this.file, {});
      const entries = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.entries(raw) : [];
      this.cache = new Map(entries.flatMap(([id, value]): [string, StoredAuto][] => {
        const entry = value as Partial<StoredAuto> | null;
        return entry?.on === true && typeof entry.updatedAt === "string" ? [[id, { on: true, updatedAt: entry.updatedAt }]] : [];
      }));
    }
    return this.cache;
  }

  isOn(conversationId: string): boolean {
    return this.load().has(conversationId);
  }

  /** 値が変わったら true。書けなかったときは投げ、控えも元のまま。 */
  set(conversationId: string, on: boolean): boolean {
    const current = this.load();
    if (current.has(conversationId) === on) return false;
    const next = new Map(current);
    if (on) next.set(conversationId, { on: true, updatedAt: new Date().toISOString() });
    else next.delete(conversationId);
    writeJson(this.file, Object.fromEntries(next));
    this.cache = next;
    return true;
  }

  remove(conversationId: string): void {
    this.set(conversationId, false);
  }
}

// MARK: - ターンの記録（hub のメモリだけ）

export interface TurnRecord extends ReviewAutoTurnFacts {
  promptId?: string;
  conversationId?: string;
  creating: boolean;
}

/**
 * 会話名ごとの今のターン。UserPromptSubmit で始め、終わり（完了・中断・エラー終了・hub が確定した処理の終わり・会話の
 * 退役）で消す。hub の再起動で消える（そのターンは「覚えていない」ので念押ししない）。
 */
export class ReviewAutoTurns {
  private readonly turns = new Map<string, TurnRecord>();
  /** この hub が起動してからフックの問い合わせが来た会話名（フック付きで動いている証拠）。 */
  private readonly hooked = new Set<string>();

  noteHook(session: string): void {
    this.hooked.add(session);
  }

  sawHook(session: string): boolean {
    return this.hooked.has(session);
  }

  /**
   * UserPromptSubmit。ターンがまだ開いている（終わりを見ていない）間の発話は、処理中に送った発話が同じターンへ
   * 取り込まれたものとして、覚えた編集・put・念押し・作成中を保ち、`prompt_id` だけ新しくする（hub の処理中の記録も
   * 同じく、処理中の UserPromptSubmit で prompt_id を置き換える）。開いていなければ新しいターンを始める。
   * 終わりは hub の処理の終わりの確定・会話の退役からも届くので、残っている記録は開いているターンとみなせる。
   * 残る隙: 終わりを 2 つ続けて取りこぼす（Stop の問い合わせの時間切れと、続く完了の知らせの取りこぼし）と、前のターンの
   * 印が次のターンへ持ち越され、余計な念押しが 1 回出るか、出るべき念押しが 1 回出ない（このとき hub の処理中の印も
   * 残るので、hub の状態からは見分けられない）。
   */
  begin(session: string, promptId: string | undefined, conversationId: string | undefined): void {
    const open = this.turns.get(session);
    if (open !== undefined) {
      if (promptId !== undefined) open.promptId = promptId;
      else delete open.promptId;
      open.conversationId ??= conversationId;
      return;
    }
    this.turns.set(session, {
      edited: false, put: false, nudged: false, creating: false,
      ...(promptId !== undefined ? { promptId } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
    });
  }

  /** ファイルを変えるツールが動いた。始まりを見ていないターンには数えない（覚えていないターンは通すため）。 */
  edit(session: string): void {
    const turn = this.turns.get(session);
    if (turn !== undefined) turn.edited = true;
  }

  /** この会話に `review put` が届いた。 */
  put(session: string): void {
    const turn = this.turns.get(session);
    if (turn !== undefined) turn.put = true;
  }

  /** 今のターン。終わりの `prompt_id` が始めと違うときは、別のターンなので返さない。 */
  current(session: string, promptId: string | undefined): TurnRecord | undefined {
    const turn = this.turns.get(session);
    if (turn === undefined) return undefined;
    if (promptId !== undefined && turn.promptId !== undefined && promptId !== turn.promptId) return undefined;
    return turn;
  }

  end(session: string): TurnRecord | undefined {
    const turn = this.turns.get(session);
    this.turns.delete(session);
    return turn;
  }

  /** 念押しで作っている最中か（会話 ID で引く）。 */
  creating(conversationId: string): boolean {
    for (const turn of this.turns.values()) if (turn.creating && turn.conversationId === conversationId) return true;
    return false;
  }
}

// MARK: - フックと hub のやりとり（`~/.tailii/run/hub.sock`。1 要求 1 応答）

export interface ReviewAutoHookRequest {
  type: "review_auto_hook";
  v: 1;
  id: string;
  event: "UserPromptSubmit" | "Stop";
  /** Tailii の会話名（フックの `--session`）。 */
  session: string;
  /** フックの入力の `session_id`（Claude の会話 ID）。 */
  conversationId?: string;
  promptId?: string;
  /** UserPromptSubmit の発話が `/` で始まる。本文は送らない。 */
  slash?: boolean;
  /** `agent_id` 付き（サブエージェント・CLI 内部の複製）。 */
  subagent?: boolean;
  /** Stop の `stop_hook_active`。 */
  stopHookActive?: boolean;
}

export interface ReviewAutoHookReply {
  type: "review_auto_hook_result";
  v: 1;
  id: string;
  /** UserPromptSubmit で渡す指示。 */
  context?: string;
  /** Stop を止める理由（念押しの文）。 */
  block?: string;
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 256);
}

function optionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === "boolean";
}

export function decodeReviewAutoHookRequest(raw: Record<string, unknown>): ReviewAutoHookRequest | null {
  const { id, event, session, conversationId, promptId, slash, subagent, stopHookActive } = raw;
  if (raw.type !== "review_auto_hook" || raw.v !== 1 || typeof id !== "string" || id.length === 0 || id.length > 256 ||
      (event !== "UserPromptSubmit" && event !== "Stop") || typeof session !== "string" || session.length === 0 ||
      session.length > 256 || !optionalString(conversationId) || !optionalString(promptId) ||
      !optionalBoolean(slash) || !optionalBoolean(subagent) || !optionalBoolean(stopHookActive)) return null;
  return {
    type: "review_auto_hook", v: 1, id, event, session,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(promptId !== undefined ? { promptId } : {}),
    ...(slash !== undefined ? { slash } : {}),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(stopHookActive !== undefined ? { stopHookActive } : {}),
  };
}

/**
 * フックから hub に 1 回だけ聞く。接続できない・壊れた応答・`timeoutMs` を過ぎたときは null（呼び手は今と同じ動きで通す）。
 */
export function requestReviewAutoHook(
  request: Omit<ReviewAutoHookRequest, "type" | "v" | "id">, socketPath: string,
  timeoutMs: number = REVIEW_AUTO_HOOK_TIMEOUT_MS, id: string = randomUUID(),
): Promise<{ context?: string; block?: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = "";
    const socket = net.createConnection(socketPath);
    const finish = (value: { context?: string; block?: string } | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), Math.max(0, timeoutMs));
    socket.once("connect", () => {
      socket.write(JSON.stringify({ type: "review_auto_hook", v: 1, id, ...request }) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (message.type !== "review_auto_hook_result" || message.id !== id) continue;
        const context = typeof message.context === "string" && message.context.length > 0 ? message.context : undefined;
        const block = typeof message.block === "string" && message.block.length > 0 ? message.block : undefined;
        finish({ ...(context !== undefined ? { context } : {}), ...(block !== undefined ? { block } : {}) });
        return;
      }
    });
    socket.once("error", () => finish(null));
    socket.once("close", () => finish(null));
  });
}
