// agyBackgroundTracker.ts
// agy の会話で裏で動いているもの（背景コマンド・子のエージェント）を、Tailii 共通の subagent_node へ写す。
// アプリの「バックグラウンドタスク」（実行中の数・一覧・コマンドの詳細）は subagent_node だけを見て動く。
//
// 背景コマンド: ACP の `run_command`（kind=execute）は、裏へ回っても終わるまで `in_progress` のまま届き、
//   終わったときに出力つきの `completed` / `failed` が届く（1.5.16 の実録・1.5.25 の再送で確認）。
//   引数の `WaitMsBeforeAsync` を過ぎても終わっていないものを「背景コマンド」として出す。
// 子のエージェント: ACP には出ないので、手元の記録（agyChildAgents.ts）から読んだ一覧を写す。

import type { SubagentNode, SubagentNodeStatus } from "../protocol.js";
import type { AgyChildAgent } from "./agyChildAgents.js";
import type { AgyToolEvent } from "./agyEvents.js";

/** `WaitMsBeforeAsync` を過ぎてから「背景コマンド」として出すまでの余裕。 */
export const AGY_BACKGROUND_COMMAND_GRACE_MS = 1_000;
/** `WaitMsBeforeAsync` が読めないときの待ち時間。 */
export const AGY_DEFAULT_WAIT_BEFORE_ASYNC_MS = 10_000;
export const MAX_AGY_NODE_COMMAND_CHARACTERS = 4_000;
const MAX_AGY_NODE_LABEL_CHARACTERS = 120;
/** アプリへ返すコマンドの出力（末尾）の上限。 */
export const MAX_AGY_COMMAND_OUTPUT_CHARACTERS = 8_000;
/** 出力を持っておく背景コマンドの数（新しいものから）。長い会話でため込まないための上限。 */
export const MAX_AGY_KEPT_COMMAND_OUTPUTS = 100;
/** 動いていた子が、一覧からこの回数続けて消えていたら終わらせる（登録の書き直しの途中で 1 回読めないことはある）。 */
export const AGY_CHILD_MISSING_POLLS = 3;

export interface AgyCommandOutput {
  text: string;
  /** 先頭を切り捨てた（末尾だけを持っている）。 */
  truncated: boolean;
}

const ROOT_NODE_ID = "root";

interface TrackedCommand {
  toolCallId: string;
  nodeId: string;
  command: string | null;
  label: string;
  startTs: number;
  /** 動き出してから、裏へ回るまでの待ち時間（`WaitMsBeforeAsync`）。 */
  waitMs: number;
  /** この時刻を過ぎても終わっていなければ背景コマンドとして出す。 */
  promoteAt: number;
  promoted: boolean;
  /** 権限の確認を待っている（`pending`）。まだ動いていないので、待ち時間を数えない。 */
  awaitingApproval: boolean;
}

export class AgyBackgroundTracker {
  /** まだ終わっていない execute ツール（背景コマンドとして出す前のものを含む）。 */
  private readonly commands = new Map<string, TrackedCommand>();
  /** アプリへ出したノードの最新の状態（nodeId → node）。 */
  private readonly nodes = new Map<string, SubagentNode>();
  /** 終わった背景コマンドの出力（nodeId → 末尾）。入れた順 = 古い順。 */
  private readonly outputs = new Map<string, AgyCommandOutput>();
  private readonly childNodeIds = new Set<string>();
  /** 動いていた子が、一覧から続けて消えていた回数（nodeId → 回数）。 */
  private readonly missingPolls = new Map<string, number>();
  /**
   * この時刻より後に動いた記録が無い子は、「動いている」の印があっても動いている扱いにしない。
   * 会話を読み込み直した・agy のプロセスが落ちた時刻を入れる。前のプロセスの子は止められているのに、
   * 状態の記録には「動いている」の印が残りうる。
   */
  private runningTrustedSinceMs = 0;

  /** ライブのツールの動きを取り込む。出す・更新するノードを返す。 */
  ingestTool(event: AgyToolEvent, nowMs: number): SubagentNode[] {
    const tracked = this.commands.get(event.toolCallId);
    // 追跡中のコマンドの続報は、種類の欄が欠けていても受ける（欠けると、実行中のまま終わらなくなる）。
    if (event.kind !== "execute" && tracked === undefined) return [];
    const finished = event.status !== "in_progress" && event.status !== "pending";
    // 待ち時間を過ぎていたものは、終わりの知らせが先に届いても背景コマンドとして出す（実行中 → 終了の順）。
    const out = this.tick(nowMs);

    if (!finished) {
      const awaitingApproval = event.status === "pending";
      if (tracked !== undefined) {
        if (tracked.promoted) return out;
        if (awaitingApproval) {
          tracked.awaitingApproval = true;
        } else if (tracked.awaitingApproval) {
          // 確認が通って動き出した。ここから待ち時間を数え直す。
          tracked.awaitingApproval = false;
          tracked.startTs = nowMs;
          tracked.promoteAt = nowMs + tracked.waitMs + AGY_BACKGROUND_COMMAND_GRACE_MS;
        }
        return out;
      }
      const input = asRecord(event.input);
      const command = pickString(input, "CommandLine", "commandLine", "command");
      const waitMs = input !== null && input["IsDaemon"] === true ? 0 : waitBeforeAsyncMs(input);
      this.commands.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        nodeId: commandNodeId(event.toolCallId),
        command,
        label: commandLabel(pickString(input, "toolSummary", "description"), command, event.title),
        startTs: nowMs,
        waitMs,
        promoteAt: nowMs + waitMs + AGY_BACKGROUND_COMMAND_GRACE_MS,
        promoted: false,
        awaitingApproval,
      });
      return out;
    }

    if (tracked === undefined) return out;
    this.commands.delete(event.toolCallId);
    // 待ち時間のうちに終わったものは、ふつうのツールのカードだけで足りる。
    if (!tracked.promoted) return out;
    // 終了コードは専用の欄（`rawOutput.exit_code`）を先に使い、無ければ出力の文面から読む。
    // 0 以外で終わっても、ACP の状態は `completed` で届く。
    const exitCode = event.exitCode ?? parseExitCode(event.output);
    const status: SubagentNodeStatus =
      event.status === "failed" || (exitCode !== null && exitCode !== 0) ? "error" : "completed";
    if (typeof event.output === "string" && event.output.length > 0) {
      this.outputs.set(tracked.nodeId, {
        text: tailOf(event.output, MAX_AGY_COMMAND_OUTPUT_CHARACTERS),
        truncated: event.output.length > MAX_AGY_COMMAND_OUTPUT_CHARACTERS,
      });
      while (this.outputs.size > MAX_AGY_KEPT_COMMAND_OUTPUTS) {
        const oldest = this.outputs.keys().next().value;
        if (oldest === undefined) break;
        this.outputs.delete(oldest);
      }
    }
    out.push(...this.put({
      ...this.commandNode(tracked, status, nowMs),
      ...(exitCode !== null ? { exitCode } : {}),
    }));
    return out;
  }

  /** 待ち時間を過ぎた execute ツールを背景コマンドとして出す。 */
  tick(nowMs: number): SubagentNode[] {
    const out: SubagentNode[] = [];
    for (const tracked of this.commands.values()) {
      if (tracked.promoted || tracked.awaitingApproval || nowMs < tracked.promoteAt) continue;
      tracked.promoted = true;
      out.push(...this.put(this.commandNode(tracked, "running", tracked.startTs)));
    }
    return out;
  }

  /** 次に `tick` を呼ぶべき時刻（背景コマンドとして出す前の execute ツールが無ければ null）。 */
  nextDeadlineMs(): number | null {
    let next: number | null = null;
    for (const tracked of this.commands.values()) {
      if (tracked.promoted || tracked.awaitingApproval) continue;
      if (next === null || tracked.promoteAt < next) next = tracked.promoteAt;
    }
    return next;
  }

  /**
   * 会話を読み込み直した・つなぎ直した。これより前の「動いている」の印は信じない
   * （その後に動いた記録が付いた子だけを、動いている扱いにする）。
   */
  distrustRunningBefore(nowMs: number): void {
    this.runningTrustedSinceMs = Math.max(this.runningTrustedSinceMs, nowMs);
  }

  /** 手元の記録から読んだ子のエージェントの一覧を取り込む。変わったノードだけを返す。 */
  ingestChildren(children: readonly AgyChildAgent[], nowMs: number): SubagentNode[] {
    const out: SubagentNode[] = [];
    const listed = new Set<string>();
    for (const child of children) {
      listed.add(child.conversationId);
      this.missingPolls.delete(child.conversationId);
      const previous = this.nodes.get(child.conversationId);
      // 最後に動いた時刻で見る。それが分からない子（起こした直後で、まだ記録が無い）だけ、起こされた時刻で見る。
      // 起こされた時刻はフォルダの作成時刻から取るので、作成時刻を持たない置き場所では当てにならない。
      const lastActiveMs = child.updatedAtMs ?? child.startedAtMs ?? 0;
      const running = child.running && lastActiveMs >= this.runningTrustedSinceMs;
      // 終わらせた後（完了・プロセスの終了）に、動いていない子を出し直さない。
      if (previous !== undefined && previous.status !== "running" && !running) continue;
      const status: SubagentNodeStatus = running ? "running" : "completed";
      const startTs = child.startedAtMs ?? previous?.startTs ?? nowMs;
      const { agentType, label } = childNames(child);
      let ts: number;
      if (status === "running") {
        ts = startTs;
      } else if (previous !== undefined) {
        // 動いていた子が終わった。記録の時刻が使えなければ今の時刻を終了時刻にする。
        ts = child.updatedAtMs !== null && child.updatedAtMs >= startTs ? child.updatedAtMs : nowMs;
      } else {
        // 開いたときにはもう止まっていた。終了時刻は開始より前にしない。
        ts = Math.max(child.updatedAtMs ?? startTs, startTs);
      }
      this.childNodeIds.add(child.conversationId);
      out.push(...this.put({
        nodeId: child.conversationId,
        toolUseId: `agy-subagent:${child.conversationId}`,
        parentNodeId: ROOT_NODE_ID,
        agentType,
        label,
        depth: 1,
        status,
        currentActivity: null,
        ts,
        startTs,
      }));
    }
    // 動いていた子が一覧から消えた（登録が消された・読めなくなった）。続けて消えていたら終わらせる。
    // 終わらせないと、実行中のまま残って会話を閉じられなくなる。
    for (const nodeId of this.childNodeIds) {
      if (listed.has(nodeId)) continue;
      const node = this.nodes.get(nodeId);
      if (node === undefined || node.status !== "running") continue;
      const misses = (this.missingPolls.get(nodeId) ?? 0) + 1;
      if (misses < AGY_CHILD_MISSING_POLLS) {
        this.missingPolls.set(nodeId, misses);
        continue;
      }
      this.missingPolls.delete(nodeId);
      out.push(...this.put({ ...node, status: "completed", currentActivity: null, ts: nowMs }));
    }
    return out;
  }

  /**
   * 動いているノードをまとめて終わらせる（会話を閉じた・agy のプロセスが落ちた）。
   * agy は、プロセスが終わると子のエージェントも背景コマンドも止める。
   */
  settle(status: SubagentNodeStatus, nowMs: number): SubagentNode[] {
    this.commands.clear();
    this.missingPolls.clear();
    this.distrustRunningBefore(nowMs);
    const out: SubagentNode[] = [];
    for (const node of [...this.nodes.values()]) {
      if (node.status !== "running") continue;
      out.push(...this.put({ ...node, status, currentActivity: null, ts: nowMs }));
    }
    return out;
  }

  /** いま出しているノードの最新の状態（出した順）。 */
  snapshot(): SubagentNode[] {
    return [...this.nodes.values()];
  }

  /** 動いている子のエージェントが居るか。 */
  get hasRunningChildren(): boolean {
    for (const nodeId of this.childNodeIds) {
      if (this.nodes.get(nodeId)?.status === "running") return true;
    }
    return false;
  }

  /** 子のエージェントを 1 つでも見たか（動いていないものを含む）。 */
  get hasChildren(): boolean {
    return this.childNodeIds.size > 0;
  }

  isChildAgent(nodeId: string): boolean {
    return this.childNodeIds.has(nodeId);
  }

  /** 終わった背景コマンドの出力（末尾）。まだ終わっていない・出力が無いときは null。 */
  commandOutput(nodeId: string): AgyCommandOutput | null {
    return this.outputs.get(nodeId) ?? null;
  }

  private commandNode(tracked: TrackedCommand, status: SubagentNodeStatus, ts: number): SubagentNode {
    return {
      nodeId: tracked.nodeId,
      toolUseId: `agy-tool-${tracked.toolCallId}`,
      parentNodeId: ROOT_NODE_ID,
      agentType: "Bash",
      label: tracked.label,
      depth: 1,
      status,
      currentActivity: null,
      ts,
      kind: "command",
      ...(tracked.command !== null ? { command: clampText(tracked.command, MAX_AGY_NODE_COMMAND_CHARACTERS) } : {}),
      startTs: tracked.startTs,
    };
  }

  /** 前に出した状態と同じなら何も返さない。 */
  private put(node: SubagentNode): SubagentNode[] {
    const previous = this.nodes.get(node.nodeId);
    if (previous !== undefined && sameNode(previous, node)) return [];
    this.nodes.set(node.nodeId, node);
    return [node];
  }
}

export function commandNodeId(toolCallId: string): string {
  return `agy-cmd-${toolCallId}`;
}

/** `swarm` のワーカーは役割が「Swarm Worker (名前)」で届く。名前だけを見出しにする。 */
function childNames(child: AgyChildAgent): { agentType: string; label: string } {
  const role = child.role?.trim() ?? "";
  const swarmWorker = /^Swarm Worker \((.+)\)$/u.exec(role);
  if (swarmWorker !== null) {
    return { agentType: "swarm", label: clampText(swarmWorker[1]!, MAX_AGY_NODE_LABEL_CHARACTERS) };
  }
  const typeName = child.typeName?.trim() ?? "";
  const agentType = typeName.length > 0 ? typeName : "subagent";
  return {
    agentType,
    label: clampText(role.length > 0 ? role : agentType, MAX_AGY_NODE_LABEL_CHARACTERS),
  };
}

function commandLabel(summary: string | null, command: string | null, title: string): string {
  const text = [summary, command, title].find((value) => typeof value === "string" && value.trim().length > 0);
  if (text === undefined || text === null) return "Bash";
  return clampText(text.trim().replace(/\s+/gu, " "), MAX_AGY_NODE_LABEL_CHARACTERS);
}

function waitBeforeAsyncMs(input: Record<string, unknown> | null): number {
  const raw = input?.["WaitMsBeforeAsync"];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim().length > 0 ? Number(raw) : Number.NaN;
  return Number.isFinite(value) && value >= 0 ? value : AGY_DEFAULT_WAIT_BEFORE_ASYNC_MS;
}

/** 完了の出力の「Command exited with code N.」から終了コードを読む。 */
function parseExitCode(output: string | undefined): number | null {
  if (typeof output !== "string") return null;
  const matched = /Command exited with code (-?\d+)/u.exec(output);
  if (matched === null) return null;
  const code = Number(matched[1]);
  return Number.isSafeInteger(code) ? code : null;
}

function tailOf(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let start = text.length - limit;
  const first = text.charCodeAt(start);
  // 切り出しの先頭がサロゲートペアの後半なら 1 つ後ろから。
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return text.slice(start);
}

function clampText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function sameNode(lhs: SubagentNode, rhs: SubagentNode): boolean {
  return lhs.status === rhs.status &&
    lhs.label === rhs.label &&
    lhs.agentType === rhs.agentType &&
    lhs.ts === rhs.ts &&
    lhs.startTs === rhs.startTs &&
    lhs.exitCode === rhs.exitCode &&
    lhs.command === rhs.command &&
    lhs.kind === rhs.kind;
}

function pickString(record: Record<string, unknown> | null, ...keys: string[]): string | null {
  if (record === null) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
