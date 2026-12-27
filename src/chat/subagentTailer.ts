// subagentTailer.ts
// tailii (TS host) — サブエージェント進捗ツリー tail
// Swift 版 SubagentTailer.swift の移植。
// Claude のサブエージェントの meta と main/subagent transcript を監視し、
// subagent_node（spawn/running → completed/error）を engine チャネルへ流す。

import { nextStartAtMs, probeExecFile } from "../shared/loadShed.js";
import { probeFileOpen } from "../shared/processFile.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { PROTOCOL_V2, type ControlMessage, type SubagentNode, type SubagentNodeStatus, type ToolActivity } from "../protocol.js";
import { injectedReminderBodies } from "../shared/harnessReminder.js";
import { abortableSleep } from "../shared/sleep.js";
import { processBackgroundStopRecords, type BackgroundStopRecords } from "./backgroundStopRecords.js";
import { CLAUDE_HISTORY_BYTES, readRecentClaudeWindow } from "./claudeHistoryWindow.js";
import { CodexExecLinker, companionJobIdFromAck, invokesCodex, type BashCall, type CodexExecRun } from "./codexExecLinker.js";
import { ELSEWHERE_CHECK_INTERVAL_MS, extractToolActivities, TranscriptTailer } from "./transcriptTailer.js";
import { findTranscriptElsewhere, followMovedTranscript } from "../sessions/claudeTranscriptLocator.js";

/** 1 回に読む transcript の上限。超えたらイベントループへ譲ってから続きを読む。 */
const SUBAGENT_READ_SLICE_BYTES = 1024 * 1024;
const LINE_CHUNK_BYTES = 64 * 1024;
const API_BLOB_PREFIX = Buffer.from('{"type":"api-request-blob",');
// journal と子の transcript は別々に追記される。停止の直前に書かれた failed を
// 中断行が見えるまで少し保留し、いったんエラーに見せるのを避ける。
const WORKFLOW_FAILURE_SETTLE_MS = 300;
const DISCOVERY_INTERVAL_MS = 1_000;
const SETTLED_TRANSCRIPT_INTERVAL_MS = 1_000;

export interface SubagentTailerOptions {
  /** iPhone から止めた背景コマンドの記録。既定はプロセス内で共有する記録（hub はファイルを渡す）。 */
  stopRecords?: BackgroundStopRecords;
  /** 追記ポーリング間隔（ms）。既定 50ms。 */
  pollIntervalMs?: number;
  /** EOF 後も abort まで無期限に tail するか。既定 true。 */
  tailIndefinitely?: boolean;
  /** 孤児判定を始めるまでの起動猶予（ms）。既定 60s。 */
  orphanGraceMs?: number;
  /** 孤児判定プローブの間隔（ms）。既定 30s。 */
  orphanProbeIntervalMs?: number;
  /**
   * エージェント孤児の settle に必要な「transcript 静止時間」（ms）。既定 120s。
   * 大きな tool_use 入力のストリーミング中は transcript が無音になるため、
   * コマンド側の猶予より長めに取る。
   */
  agentOrphanGraceMs?: number;
  /**
   * 最終行が「終端 stop_reason の無い text のみ assistant 行」= 暫定的な最終レポート形
   * のときの静止猶予（ms）。既定 600s（agentOrphanGraceMs より短くは効かない）。
   * サブエージェント transcript では、message 途中の text 行（後続の tool_use を生成中、
   * 無音は実測最長 135s）が stop_reason null で書かれる一方、最終レポート行の 6〜30%
   * （全体 11.7%）も null のまま（2.1.187〜2.1.234 まで版を問わず残る恒常的少数派）。null の
   * 行はどちらとも取れないので、長い猶予でだけ settle する（互換シムではなく恒久的に必要）。
   */
  tentativeFinalGraceMs?: number;
  /** output ファイルを開いているプロセスの有無（null=判定不能）。テスト差し替え用。 */
  probeOutputOpen?: (filePath: string, signal?: AbortSignal) => Promise<boolean | null>;
  /**
   * セッション（claude プロセス）の生存判定。テスト・上位配線の差し替え用。
   * true=生存確定 / false=死亡確定 / null=不明（生存扱い・安全側）。
   * lastActivityMs はセッションの transcript 群が最後に更新された時刻（不明なら null）。
   * 既定実装は defaultProbeSessionAlive を参照。
   */
  probeSessionAlive?: (sessionId: string, lastActivityMs: number | null, signal?: AbortSignal) => Promise<boolean | null>;
  /**
   * 既定プローブが「argv 不一致 + transcript 静止」を死亡確定とみなす静止時間（ms）。
   * 既定 6h。SendMessage 待機など「生きているが transcript が静かな」セッションを
   * 誤って死亡扱いしないための余裕（実測の最長待機 ~3.8h より広い）。
   * 誤判定しても transcript が伸びれば自動で running へ回復する。
   */
  sessionStaleMs?: number;
  /**
   * Claude の Bash が `codex exec` で起動した Codex の実行を対応づける（codex-exec-delegation）。
   * 既定は実物（`~/.codex` と ps / lsof）。null で無効。テストは偽物の ps / lsof を持つものを渡す。
   */
  codexExecLinker?: CodexExecLinker | null;
}

interface Meta {
  agentType: string;
  description: string;
  /**
   * spawn 元 transcript の tool_use id。forked-skill エージェント（バックグラウンドの
   * スラッシュコマンド実行。meta は toolUseId の代わりに name を持つ）には存在しない。
   * null でも tail 対象にする — 親を tail しないと、その transcript に投函される
   * 子の task-notification・親子関係が丸ごと見えなくなる。
   */
  toolUseId: string | null;
  spawnDepth: number;
  /** meta に記録された起動元エージェント id（transcript 相関より優先する直接リンク）。 */
  parentAgentId: string | null;
  /** ユーザーが TaskStop 等で停止済み。通知は残らないため、これ自体が終了信号。 */
  stoppedByUser: boolean;
  /** workflow の journal が個別の生死を管理するエージェント。 */
  inWorkflowRun: boolean;
}

interface TrackedNode {
  nodeId: string;
  meta: Meta;
  metaPath: string;
  /** meta 再読込の契機（stoppedByUser は後から書かれる）。 */
  metaMtimeMs: number;
  jsonlPath: string | null;
  nextJsonlPollMs: number;
  firstJsonlTimestampMs: number | null;
  lastJsonlTimestampMs: number | null;
  /** workflow エージェントの最後の会話行が CLI の中断行だった時刻。 */
  workflowInterruptedAt: number | null;
  /** 自 transcript の最後の message 行が「text のみの assistant」= 最終レポートの形か。 */
  finalReportMarker: boolean | null;
  /**
   * finalReportMarker が true のとき、その行に終端の stop_reason（end_turn 等）が付いている
   * （message 生成完了が確定している）か。false = 暫定形（tentativeFinalGraceMs を要する）。
   */
  finalDefinite: boolean;
  /**
   * 自 transcript の最後の message 行が API エラーで途絶えた assistant 行
   * （`isApiErrorMessage: true`。text のみなので最終レポートの形に見える）か。
   * 孤児 settle / 死亡 sweep で completed ではなく error に分けるための印。
   */
  apiErrorMarker: boolean;
  /**
   * 自 transcript の最後の assistant 行が `SubagentHandback`（2.1.302+ の最終報告ツール）の呼び出しで、
   * その tool_result をまだ見ていないときの tool_use id。結果が成功なら最終報告の確定形として扱う。
   */
  handbackToolUseId: string | null;
  currentActivity: string | null;
  /**
   * 自 transcript の assistant 行 `message.model`（サブエージェントが実際に使ったモデル）。
   * 最初の assistant 行が書かれるまで null。同一走行内での自動フォールバック等で変われば
   * 最新行の値へ追随する。
   */
  model: string | null;
  /**
   * 自 transcript の assistant 行 `effort`（サブエージェントが実際に走った工数, subagent-effort）。
   * model と同じく最初の assistant 行まで null、変われば最新行へ追随する。
   */
  effort: string | null;
  lastKey: string | null;
}

interface ToolResultHit {
  isError: boolean;
  ts: number | null;
  /** バックグラウンド起動の即時 ack（"Async agent launched…"）。終了扱いにしない。 */
  asyncLaunch: boolean;
}

interface WorkflowJournalEvent {
  status: "completed" | "error";
  ts: number;
}

/** 親 transcript の `<task-notification>` 行（バックグラウンド作業の真の完了信号）。 */
interface TaskNotification {
  status: string;
  exitCode: number | null;
  ts: number | null;
  /**
   * 背景作業待ちの暫定通知（Claude Code 2.1.299+: `<status>completed` のまま `<summary>` が
   * 「… is waiting on its own background work」。エージェントのターンは終わったが自分の背景
   * 作業がまだ動いていて、終わればもう一度通知が来る）。完了ではなく running + 「背景作業待ち」
   * として出す。同じ task-id の「finished」通知とは別イベントなので、enqueue 由来の ts 権威
   * （同一イベントの遅い配達で前進させない）の同一判定にもこのフラグを含める。
   */
  waitingOnBackground?: boolean;
  /**
   * TaskStop の停止 ack（"Successfully stopped task"）由来。明示的な停止は ts の前後に
   * かかわらず killed/stopped 通知より優先する（静かな完了として扱う）。
   */
  stopAck?: boolean;
  /**
   * queue-operation enqueue 由来（ts = 完了時点の正確な時刻）。同じ完了イベントの遅い
   * 配達行（user / assistant 注入形）で ts を前進させない権威フラグ。
   */
  enqueue?: boolean;
}

/** バックグラウンドコマンド（Bash run_in_background）の spawn 観測。 */
interface BackgroundSpawn {
  label: string;
  /** Bash の command 全文（上限 MAX_COMMAND_CHARS で切り詰め）。空なら null。 */
  command: string | null;
  ts: number | null;
  /** run_in_background で起動した Bash（false = 前面。途中で背景へ回された確証があるときだけ登録する）。 */
  background: boolean;
}

/** Bash の呼び出しの観測（codex-exec-delegation の対応づけに使う）。 */
interface BashObservation {
  toolUseId: string;
  owner: string;
  command: string;
  /** 引用符の外に単語 `codex` があるか（取り込み時に一度だけ求める）。 */
  codex: boolean;
  /** tool_use の行の top-level `cwd`。 */
  cwd: string | null;
  startMs: number;
  /** tool_result の時刻（背景起動なら ack の時刻で、終わりではない）。 */
  resultMs: number | null;
  /** 背景へ回った Bash の taskId（終わりは完了通知・孤児判定の時刻）。 */
  bgTaskId: string | null;
  companionJobId?: string;
}

interface BackgroundCommand {
  taskId: string;
  toolUseId: string;
  owner: string;
  label: string;
  command: string | null;
  startTs: number | null;
  outputPath: string | null;
}

interface FileTailState {
  lastStat: fs.Stats | null;
  lastReadStat: fs.Stats | null;
  position: number;
  lineParts: Buffer[];
  lineBytes: number;
  skipUntilNewline: boolean;
  startsAtBeginning: boolean;
  ownerByToolUseId: Map<string, string>;
  resultByToolUseId: Map<string, ToolResultHit>;
  notificationByTaskId: Map<string, TaskNotification>;
  bgSpawnByToolUseId: Map<string, BackgroundSpawn>;
  bgCommandByTaskId: Map<string, BackgroundCommand>;
  bashByToolUseId: Map<string, BashObservation>;
  workflowStopTargetByToolUseId: Map<string, string>;
  firstTimestampMs: number | null;
}

/** サブエージェント meta/jsonl と親 transcript の tool_result を監視する。 */
export class SubagentTailer {
  private readonly pollIntervalMs: number;
  private readonly tailIndefinitely: boolean;
  private readonly orphanGraceMs: number;
  private readonly orphanProbeIntervalMs: number;
  private readonly agentOrphanGraceMs: number;
  private readonly tentativeFinalGraceMs: number;
  private readonly probeOutputOpen: (filePath: string, signal?: AbortSignal) => Promise<boolean | null>;
  private readonly probeSessionAlive: (
    sessionId: string,
    lastActivityMs: number | null,
    signal?: AbortSignal,
  ) => Promise<boolean | null>;
  private readonly sessionStaleMs: number;
  private readonly jsonlPaths = new Map<string, string>();
  private readonly outputPaths = new Map<string, string>();
  /**
   * iPhone から止めた背景コマンド（taskId → 最初の SIGTERM の時刻）。CLI の完了通知は外から
   * 止められたコマンドを「失敗（exit 143 等）」と書くが、利用者の停止なので TaskStop の ack と
   * 同じく完了として出す。tail より長く生きる記録（hub はファイル）を使う。
   */
  private readonly stopRecords: BackgroundStopRecords;
  /** `codex exec` の実行の対応づけ（null = 無効）。 */
  private readonly codexExec: CodexExecLinker | null;

  constructor(options: SubagentTailerOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
    this.tailIndefinitely = options.tailIndefinitely ?? true;
    this.orphanGraceMs = options.orphanGraceMs ?? 60_000;
    this.orphanProbeIntervalMs = options.orphanProbeIntervalMs ?? 30_000;
    this.agentOrphanGraceMs = options.agentOrphanGraceMs ?? 120_000;
    this.tentativeFinalGraceMs = Math.max(this.agentOrphanGraceMs, options.tentativeFinalGraceMs ?? 600_000);
    this.probeOutputOpen = options.probeOutputOpen ?? probeFileOpen;
    this.sessionStaleMs = options.sessionStaleMs ?? 6 * 60 * 60 * 1000;
    this.stopRecords = options.stopRecords ?? processBackgroundStopRecords();
    this.codexExec = options.codexExecLinker === undefined ? new CodexExecLinker() : options.codexExecLinker;
    this.probeSessionAlive = options.probeSessionAlive
      ?? ((sessionId, lastActivityMs, signal) => defaultProbeSessionAlive(sessionId, lastActivityMs, this.sessionStaleMs, undefined, signal));
  }

  /** 現在 tail 中の nodeId から transcript 実体を引く。 */
  jsonlPath(nodeId: string): string | null {
    return this.jsonlPaths.get(nodeId) ?? null;
  }

  /** `codex-exec:<id>` のノードから Codex の記録（rollout）を引く。 */
  codexExecRolloutPath(nodeId: string): string | null {
    return this.codexExec?.rolloutPath(nodeId) ?? null;
  }

  /** バックグラウンドコマンドの nodeId(taskId) から出力ファイルを引く。 */
  outputPath(nodeId: string): string | null {
    return this.outputPaths.get(nodeId) ?? null;
  }

  /**
   * iPhone から止めた背景コマンドを記録する（以後その taskId は止めた時刻で完了として出す）。
   * 既に記録があれば最初の時刻を保つ。新しく記録したときだけ true。
   */
  markUserStopped(taskId: string, atMs: number = Date.now()): boolean {
    if (this.stopRecords.get(taskId) !== null) return false;
    this.stopRecords.set(taskId, atMs);
    return true;
  }

  /** 止められなかったときに、先に入れた記録を外す。 */
  unmarkUserStopped(taskId: string): void {
    this.stopRecords.delete(taskId);
  }

  async *streamProjectDir(
    projectDir: string,
    preferredSessionId: string | null,
    newerThanMs: number | null = null,
    signal?: AbortSignal,
  ): AsyncGenerator<ControlMessage, void, void> {
    this.jsonlPaths.clear();
    this.outputPaths.clear();
    this.codexExec?.reset();
    const start = Date.now();
    let mainTranscript: string | null = null;
    let lastElsewhereCheckMs = start;
    while (!signal?.aborted) {
      mainTranscript = TranscriptTailer.resolveJsonl(projectDir, preferredSessionId, newerThanMs);
      if (mainTranscript !== null) break;
      // 1 回も発話していない会話で作業フォルダを変えると、会話ログは移動先の slug に作られる（session-workdir-change）。
      if (preferredSessionId !== null && Date.now() - lastElsewhereCheckMs >= ELSEWHERE_CHECK_INTERVAL_MS) {
        lastElsewhereCheckMs = Date.now();
        mainTranscript = findTranscriptElsewhere(projectDir, preferredSessionId);
        if (mainTranscript !== null) break;
      }
      if (!this.tailIndefinitely) return;
      await abortableSleep(this.pollIntervalMs, signal);
      if (!this.tailIndefinitely && Date.now() - start > this.pollIntervalMs) return;
    }
    if (mainTranscript === null || signal?.aborted) return;
    yield* this.streamSession(mainTranscript, signal);
  }

  async *streamSession(
    mainTranscript: string,
    signal?: AbortSignal,
  ): AsyncGenerator<ControlMessage, void, void> {
    // transcript を直接指定した購読でも、前の会話の評価・休止を引き継がない。
    this.codexExec?.reset();
    const abort = new AbortController();
    const subscriptionSignal = signal === undefined ? abort.signal : AbortSignal.any([signal, abort.signal]);
    try { yield* this.streamSessionCore(mainTranscript, subscriptionSignal); }
    finally { abort.abort(); }
  }

  private async *streamSessionCore(
    initialTranscript: string,
    signal: AbortSignal,
  ): AsyncGenerator<ControlMessage, void, void> {
    let mainTranscript = initialTranscript;
    const sessionId = path.basename(mainTranscript, ".jsonl");
    let subagentsDir = path.join(path.dirname(mainTranscript), sessionId, "subagents");
    let nextMoveCheckMs = Number.NEGATIVE_INFINITY;
    const tracked = new Map<string, TrackedNode>();
    const fileStates = new Map<string, FileTailState>();
    const workflowJournals = new WorkflowJournalReader();
    const ownerByToolUseId = new Map<string, string>();
    const resultByToolUseId = new Map<string, ToolResultHit>();
    const notificationByTaskId = new Map<string, TaskNotification>();
    const bgCommandByTaskId = new Map<string, BackgroundCommand>();
    const bgLastKeyByTaskId = new Map<string, string>();
    // Bash の呼び出し（全 transcript の集約）と、流した Codex の実行ノードの最終キー（codex-exec-delegation）。
    const bashByToolUseId = new Map<string, BashObservation>();
    const codexLastKeyByNodeId = new Map<string, string>();
    // 通知が握り潰された背景コマンドの孤児判定（taskId → 終了扱いにした ts）。
    const bgOrphanTsByTaskId = new Map<string, number>();
    const bgFirstSeenMsByTaskId = new Map<string, number>();
    // 通知が配達されえない背景エージェントの孤児判定（nodeId → settle 扱いにした ts/status）。
    const agentOrphanByNodeId = new Map<string, { ts: number; status: SubagentNodeStatus }>();
    // 死亡セッションの一括 sweep マーク。生存へ転じたら全破棄して回復できるよう、
    // 通常の孤児 settle とは別に持つ。
    const deadSweepByNodeId = new Map<string, { ts: number; status: SubagentNodeStatus }>();
    // セッション transcript 群の最終更新（生存プローブの補助情報）。
    let lastActivityTsMs: number | null = null;
    // セッション（claude プロセス）の生存。false のみが「死亡確定」。null は生存扱い（安全側）。
    let sessionAlive: boolean | null = null;
    let transcriptRevision = 0;
    let sessionProbeRunning = false;
    let orphanProbeRunning = false;
    let codexEvaluation: Promise<void> | null = null;
    let readyCodexRuns: CodexExecRun[] = [];
    let nextSessionProbeMs = this.orphanProbeIntervalMs;
    let nextOrphanProbeMs = this.orphanProbeIntervalMs;
    let aggregateDirty = true;
    let statusesDirty = true;
    let commandsDirty = true;
    let nextStatusCheckMs = Number.POSITIVE_INFINITY;
    let lastResolvedSessionAlive = sessionAlive;
    let lastResolvedOrphanCount = 0;
    const commandStopByTaskId = new Map<string, number | null>();

    let nextDiscoveryMs = Number.NEGATIVE_INFINITY;
    let workflowDirs: string[] = [];
    let transcriptOwners = transcriptFiles(mainTranscript, tracked);
    while (!signal?.aborted) {
      const tickMs = Date.now();
      // 追尾中に会話ログと付帯フォルダ（`<slug>/<id>/subagents`）が別の slug へ移った（`/cd`・EnterWorktree /
      // ExitWorktree, session-workdir-change）。パスで読み直す作りなので、会話 id で新しい場所を探し、読み進めた位置と
      // ノードごと付け替える（付け替えずに見失うと、サブエージェント・背景コマンド・Codex への依頼の表示が止まる）。
      if (tickMs >= nextMoveCheckMs && !fs.existsSync(mainTranscript)) {
        nextMoveCheckMs = tickMs + ELSEWHERE_CHECK_INTERVAL_MS;
        const moved = followMovedTranscript(mainTranscript);
        if (moved !== null && moved !== mainTranscript) {
          const oldBase = path.join(path.dirname(mainTranscript), sessionId);
          const newBase = path.join(path.dirname(moved), sessionId);
          relocateTailPaths(fileStates, tracked, mainTranscript, moved, oldBase, newBase);
          mainTranscript = moved;
          subagentsDir = path.join(newBase, "subagents");
          workflowJournals.relocate(oldBase, newBase);
          nextDiscoveryMs = Number.NEGATIVE_INFINITY;
          aggregateDirty = true;
        }
      }
      if (tickMs >= nextDiscoveryMs) {
        nextDiscoveryMs = tickMs + DISCOVERY_INTERVAL_MS;
        workflowDirs = workflowRunDirectories(subagentsDir);
        if (discoverMetaFiles(subagentsDir, tracked)) aggregateDirty = true;
        for (const workflowDir of workflowDirs) {
          if (discoverMetaFiles(workflowDir, tracked)) aggregateDirty = true;
        }
        if (aggregateDirty) {
          transcriptOwners = transcriptFiles(mainTranscript, tracked);
          for (const node of tracked.values()) {
            if (node.jsonlPath !== null) this.jsonlPaths.set(node.nodeId, node.jsonlPath);
          }
        }
      }
      for (const workflowDir of workflowDirs) {
        const revision = workflowJournals.revision;
        while (!signal.aborted && workflowJournals.readRun(workflowDir)) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (workflowJournals.revision !== revision) statusesDirty = true;
      }

      let bytesSinceYield = 0;
      let removedTranscript = false;
      for (const transcript of transcriptOwners) {
        const node = transcript.nodeId === null ? null : (tracked.get(transcript.nodeId) ?? null);
        if (node !== null && tickMs < node.nextJsonlPollMs) continue;
        if (node !== null && node.nextJsonlPollMs !== 0) {
          node.nextJsonlPollMs = tickMs + SETTLED_TRANSCRIPT_INTERVAL_MS;
        }
        // 巨大な transcript（本体 299MB + サブエージェント 148MB の会話を実測）を 1 tick で同期に
        // 読み切ると Hub のイベントループが数秒止まる。上限ずつ読み、間でイベントループへ譲る。
        for (let more = true; more && !signal?.aborted;) {
          const previousState = fileStates.get(transcript.path);
          const previousPosition = previousState?.position ?? 0;
          const previousMtime = node !== null && node.lastJsonlTimestampMs === null
            ? previousState?.lastStat?.mtimeMs
            : undefined;
          const read = await readTranscriptLines(transcript.path, fileStates, signal);
          more = read.more;
          if (node !== null && read.state.lastStat === null) {
            // 消失は通常の stat で検出し、再作成は次の発見処理で取り込む。
            node.jsonlPath = null;
            nextDiscoveryMs = Number.NEGATIVE_INFINITY;
            removedTranscript = true;
            aggregateDirty = true;
          } else if (node !== null && node.lastJsonlTimestampMs === null
            && previousMtime !== read.state.lastStat?.mtimeMs) {
            // timestamp のない transcript ではファイル mtime を猶予の起点として使う。
            statusesDirty = true;
          }
          if (read.reset) {
            aggregateDirty = true;
            if (node !== null) {
              node.currentActivity = null;
              node.lastJsonlTimestampMs = null;
              node.workflowInterruptedAt = null;
              node.finalReportMarker = null;
              node.finalDefinite = false;
              node.apiErrorMarker = false;
              node.handbackToolUseId = null;
              // model は「一度判明したら消えない」。truncate 直後の再読込で assistant 行が
              // まだ無い tick に model 無しのノードを配信しないよう、直前値を保持する
              // （再読込で別の値が出れば最新行が勝つ）。
            }
          }
          if (read.reset || read.state.position > previousPosition) {
            transcriptRevision++;
            // 前の生存判定後に記録が動いたら、古い死亡判定で新しい作業を終了扱いにしない。
            // 不明へ戻しても、直前のプローブの所要時間に応じた休止は縮めない。
            if (sessionAlive === false) sessionAlive = null;
          }
          if (node !== null) node.firstJsonlTimestampMs = read.state.firstTimestampMs;
          if (read.lines.length > 0) aggregateDirty = true;
          let charsSinceYield = 0;
          for (const line of read.lines) {
            if (charsSinceYield >= SUBAGENT_READ_SLICE_BYTES) {
              await new Promise<void>((resolve) => setImmediate(resolve));
              if (signal.aborted) break;
              charsSinceYield = 0;
            }
            charsSinceYield += line.length;
            // 2.1.300+ の `api-request-blob`（API へ送った message の複製。timestamp 無し）は
            // 行動でも通知でもない。text だけの assistant 複製を最終報告と誤認したり、tool_result /
            // task-notification の複製を再登録したりしないよう、行ごと読み飛ばす。
            const record = parseTranscriptRecord(line);
            if (record === null || record["type"] === "api-request-blob") continue;
            const content = messageContent(record);
            const lineTs = timestampMs(record);
            if (lineTs !== null && (lastActivityTsMs === null || lineTs > lastActivityTsMs)) {
              lastActivityTsMs = lineTs;
            }
            if (read.state.startsAtBeginning && read.state.firstTimestampMs === null && lineTs !== null) {
              read.state.firstTimestampMs = lineTs;
            }
            if (node !== null) {
              node.firstJsonlTimestampMs = read.state.firstTimestampMs;
              if (lineTs !== null) node.lastJsonlTimestampMs = lineTs;
            }
            // fork（2.1.232〜）の transcript は先頭（`fork-context-ref` の直後）に、親が自分を起こした Agent
            // tool_use とその結果（「Fork started — that fork is you.」）の写しを持つ（実測 2.1.321）。
            // 写しを拾うと「自分が自分を起動した」（親 = 自分 → iOS の木のどこにもつながらず表示されない）と
            // 「同期実行の結果が返った」（実行中なのに完了）に化けるので、自分を起こした id は自分の transcript では見ない。
            const selfSpawnId = node?.meta.toolUseId ?? null;
            for (const id of extractSpawnToolUseIds(content)) {
              if (id === selfSpawnId) continue;
              read.state.ownerByToolUseId.set(id, transcript.owner);
            }
            recordWorkflowStopCalls(content, read.state.workflowStopTargetByToolUseId);
            const spawns = extractBackgroundSpawns(content);
            const spawnCwd = spawns.length > 0 ? lineCwd(record) : null;
            for (const spawn of spawns) {
              read.state.bgSpawnByToolUseId.set(spawn.id, {
                label: spawn.label, command: spawn.command, ts: lineTs, background: spawn.background,
              });
              if (lineTs !== null && spawn.rawCommand.length > 0) {
                read.state.bashByToolUseId.set(spawn.id, {
                  toolUseId: spawn.id,
                  owner: transcript.owner,
                  command: spawn.rawCommand,
                  codex: invokesCodex(spawn.rawCommand),
                  cwd: spawnCwd,
                  startMs: lineTs,
                  resultMs: null,
                  bgTaskId: null,
                });
              }
            }
            for (const hit of extractToolResults(record, content, lineTs)) {
              if (hit.id === selfSpawnId) continue;
              read.state.resultByToolUseId.set(hit.id, {
                isError: hit.isError,
                ts: hit.ts,
                asyncLaunch: hit.asyncLaunch,
              });
              const launch = hit.backgroundLaunch;
              const spawn = read.state.bgSpawnByToolUseId.get(hit.id);
              read.state.bgSpawnByToolUseId.delete(hit.id);
              const bash = read.state.bashByToolUseId.get(hit.id);
              if (bash !== undefined) {
                bash.resultMs = hit.ts ?? lineTs;
                bash.companionJobId = companionJobIdFromAck(bash.command, hit.text);
                if (launch !== null && spawn !== undefined && (spawn.background || launch.confirmed)) bash.bgTaskId = launch.taskId;
              }
              if (launch !== null && spawn !== undefined && (spawn.background || launch.confirmed)) {
                read.state.bgCommandByTaskId.set(launch.taskId, {
                  taskId: launch.taskId,
                  toolUseId: hit.id,
                  owner: transcript.owner,
                  label: spawn.label,
                  command: spawn.command,
                  startTs: spawn.ts ?? hit.ts,
                  outputPath: launch.outputPath,
                });
              }
              // TaskStop で停止されたタスクは task-notification を残さない。
              // 停止 ack を「静かな完了」として通知と同列に扱う。
              const stopTarget = read.state.workflowStopTargetByToolUseId.get(hit.id);
              const stoppedTaskId = hit.stoppedTaskId ?? (stopTarget !== undefined && !hit.isError
                ? acknowledgedWorkflowStop(hit.text, stopTarget)
                : null);
              if (stoppedTaskId !== null) {
                read.state.notificationByTaskId.set(stoppedTaskId, {
                  status: "completed",
                  exitCode: null,
                  ts: hit.ts ?? lineTs,
                  stopAck: true,
                });
              }
            }
            for (const notification of extractTaskNotifications(record, content, lineTs)) {
              // 同じ task-id の通知は enqueue ログと配達行（user / attachment / assistant 注入形）の
              // 複数行に現れ、再開→再停止で複数回起こる。ファイル横断の集約と同じく最新 ts の
              // 記録を採る（= 最後に起きた完了イベント）。TaskStop の ack は明示停止として常に優先。
              const existing = read.state.notificationByTaskId.get(notification.taskId);
              if (existing?.stopAck === true) continue;
              const ts = notification.ts ?? lineTs;
              if (existing !== undefined && (existing.ts ?? 0) > (ts ?? 0)) continue;
              // enqueue（完了時点の正確な ts）を、同じ完了イベントの遅い配達 ts で前進させない。
              // 配達は停止境界までずれ込むため、その間の再開（自 transcript の追記）を「通知より
              // 古い」と誤認して running のエージェントを completed に塗ってしまう。再完了は新しい
              // enqueue が先に書かれるので latest-wins のまま拾える。
              if (existing !== undefined && existing.enqueue === true && !notification.enqueue
                && existing.status === notification.status && existing.exitCode === notification.exitCode
                && (existing.waitingOnBackground === true) === notification.waitingOnBackground) {
                continue;
              }
              if (isLateWaitingDelivery(existing, notification)) continue;
              read.state.notificationByTaskId.set(notification.taskId, {
                status: notification.status,
                exitCode: notification.exitCode,
                ts,
                ...(notification.enqueue ? { enqueue: true } : {}),
                ...(notification.waitingOnBackground ? { waitingOnBackground: true } : {}),
              });
            }
            if (node !== null) {
              // SubagentHandback（2.1.302+）の tool_result は走行の終わりを告げる行。成功なら最終報告の
              // 確定形、失敗（届かなかった）なら続きがあるので最終形ではない。他の user 行と違い
              // 「再開注入」ではないので、ここで最終形を倒さない。
              const handback = node.handbackToolUseId === null
                ? null
                : handbackOutcome(content, node.handbackToolUseId);
              const shape = handback === null ? messageShape(record, content) : null;
              if (handback !== null) {
                node.finalReportMarker = handback;
                node.finalDefinite = handback;
                node.apiErrorMarker = false;
                node.handbackToolUseId = null;
              } else if (shape !== null) {
                node.finalReportMarker = shape.final;
                node.finalDefinite = shape.definite;
                node.apiErrorMarker = shape.apiError;
                node.handbackToolUseId = shape.handbackToolUseId;
                if (node.meta.inWorkflowRun) {
                  node.workflowInterruptedAt = isWorkflowUserInterruption(record, node.nodeId)
                    ? lineTs ?? mtimeMs(transcript.path)
                    : null;
                }
                if (shape.model !== null) node.model = shape.model;
                if (shape.effort !== null) node.effort = shape.effort;
              }
              const activity = latestActivitySummary(content);
              if (activity !== null) node.currentActivity = activity;
            }
          }
          bytesSinceYield += read.bytesRead;
          if (more || bytesSinceYield >= SUBAGENT_READ_SLICE_BYTES) {
            bytesSinceYield = 0;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
      }
      if (removedTranscript) transcriptOwners = transcriptFiles(mainTranscript, tracked);
      if (aggregateDirty) {
        ownerByToolUseId.clear();
        resultByToolUseId.clear();
        notificationByTaskId.clear();
        bgCommandByTaskId.clear();
        bashByToolUseId.clear();
        for (const transcript of transcriptOwners) {
          const state = fileStates.get(transcript.path);
          if (state === undefined) continue;
          for (const [id, owner] of state.ownerByToolUseId) ownerByToolUseId.set(id, owner);
          for (const [id, result] of state.resultByToolUseId) resultByToolUseId.set(id, result);
          for (const [id, notification] of state.notificationByTaskId) {
            const existing = notificationByTaskId.get(id);
            if (existing?.stopAck === true && notification.stopAck !== true) continue;
            // per-file と同じ規則: enqueue の正確な ts を、同じ完了イベントの遅い配達 ts で
            // 前進させない。
            if (existing?.enqueue === true && notification.enqueue !== true
              && notification.stopAck !== true
              && existing.status === notification.status && existing.exitCode === notification.exitCode
              && (existing.waitingOnBackground === true) === (notification.waitingOnBackground === true)) {
              continue;
            }
            if (isLateWaitingDelivery(existing, notification)) continue;
            if (existing === undefined || notification.stopAck === true
              || (notification.ts ?? 0) >= (existing.ts ?? 0)) {
              notificationByTaskId.set(id, notification);
            }
          }
          for (const [id, command] of state.bgCommandByTaskId) bgCommandByTaskId.set(id, command);
          for (const [id, bash] of state.bashByToolUseId) bashByToolUseId.set(id, bash);
        }
        aggregateDirty = false;
        statusesDirty = true;
        commandsDirty = true;
      }

      const ownerOf = (node: TrackedNode): string | undefined => {
        // meta の直接リンクを優先（forked-skill の子は transcript 相関では解決できない）。
        const pid = node.meta.parentAgentId;
        if (pid !== null && tracked.has(pid)) return pid;
        const correlated = node.meta.toolUseId === null
          ? undefined
          : ownerByToolUseId.get(node.meta.toolUseId);
        // 深さ1は起動元が main（root）と確定できる（forked-skill 親もここに落ちる）。
        return correlated ?? (node.meta.spawnDepth <= 1 ? "root" : undefined);
      };
      const resolveAgentStatus = (
        node: TrackedNode,
      ): { status: SubagentNodeStatus; ts: number; waitingOnBackground?: boolean; swept?: boolean } => {
        const result = node.meta.toolUseId === null
          ? null
          : resultByToolUseId.get(node.meta.toolUseId) ?? null;
        if (result !== null && !result.asyncLaunch) {
          // 同期実行: 親 transcript の tool_result が終了信号。
          return {
            status: result.isError ? "error" : "completed",
            ts: result.ts ?? node.firstJsonlTimestampMs ?? node.metaMtimeMs,
          };
        }
        // バックグラウンド実行（または結果未着）: task-notification が終了信号。
        // 通知後に自分の transcript が伸びたら resume とみなし running へ戻す
        // （再通知か、通知済み継続の settle（下記 notifiedContinuation）で再び終端する）。
        const notification = notificationByTaskId.get(node.nodeId) ?? null;
        if (node.meta.inWorkflowRun) {
          const event = workflowJournals.event(path.dirname(node.metaPath), node.nodeId);
          // 2.1.333 の画面操作は journal に failed としか書かない。子自身の中断行を照合する。
          const stoppedAt = event?.status === "error" ? node.workflowInterruptedAt : null;
          const stopAck = notification?.stopAck === true ? notification : null;
          if (stoppedAt !== null || stopAck !== null || node.meta.stoppedByUser) {
            return { status: "completed", ts: stopAck?.ts ?? stoppedAt ?? node.metaMtimeMs };
          }
          if (event !== undefined) {
            const deadline = event.ts + WORKFLOW_FAILURE_SETTLE_MS;
            if (event.status === "completed" || !this.tailIndefinitely || nowMs >= deadline) {
              return { status: event.status, ts: node.lastJsonlTimestampMs ?? event.ts };
            }
            nextStatusCheckMs = Math.min(nextStatusCheckMs, deadline);
          }
        }
        const resumedAfter = notification !== null && notification.ts !== null
          && (node.lastJsonlTimestampMs ?? 0) > notification.ts;
        // 背景作業待ちの暫定通知（2.1.299+）は終端ではない: 自分の背景作業が終わると再通知が
        // 来るので、それまでは「通知なし」と同じく後段（停止刻印 → 孤児 settle → 死亡 sweep）を
        // 通し、どれにも当たらなければ running + 「背景作業待ち」。早期 return にすると、再通知が
        // 二度と届かない状況（利用者停止・起動元の終端・セッション死亡）で永久に実行中が残る。
        const waitingOnBackground = notification !== null && !resumedAfter
          && notification.waitingOnBackground === true && notification.status === "completed";
        if (notification !== null && !resumedAfter && !waitingOnBackground) {
          return {
            status: notification.status === "completed" ? "completed" : "error",
            ts: notification.ts ?? node.lastJsonlTimestampMs ?? node.metaMtimeMs,
          };
        }
        // ユーザー停止済み（TaskStop 等）。通知は残らないため meta の刻印が終了信号。
        if (node.meta.stoppedByUser) {
          return { status: "completed", ts: node.lastJsonlTimestampMs ?? node.metaMtimeMs };
        }
        // 通知が配達されえず孤児 settle 済みなら終端。settle 後に transcript が
        // 伸びたら resume とみなしマークを破棄して running へ戻す（孤児検知で再評価される）。
        const orphan = agentOrphanByNodeId.get(node.nodeId);
        if (orphan !== undefined) {
          if ((node.lastJsonlTimestampMs ?? 0) > orphan.ts) {
            agentOrphanByNodeId.delete(node.nodeId);
          } else {
            return { status: orphan.status, ts: orphan.ts };
          }
        }
        // 死亡セッションの sweep マーク。transcript が伸びたら破棄（誤判定からの回復）。
        const sweep = deadSweepByNodeId.get(node.nodeId);
        if (sweep !== undefined) {
          if ((node.lastJsonlTimestampMs ?? 0) > sweep.ts) {
            deadSweepByNodeId.delete(node.nodeId);
          } else {
            return { status: sweep.status, ts: sweep.ts, swept: true };
          }
        }
        return {
          status: "running",
          ts: node.firstJsonlTimestampMs ?? node.metaMtimeMs,
          ...(waitingOnBackground ? { waitingOnBackground: true } : {}),
        };
      };

      const nowMs = Date.now();
      if (!sessionProbeRunning && nowMs >= nextSessionProbeMs) {
        const startedAt = Date.now();
        const revision = transcriptRevision;
        // 間引き中の transcript が既に追記されていれば、読めていない更新を死亡判定に使わない。
        const inputs = transcriptOwners.map(({ path: file, nodeId }) => {
          const node = nodeId === null ? undefined : tracked.get(nodeId);
          const fingerprint = fileFingerprint(file);
          const lastStat = fileStates.get(file)?.lastStat ?? null;
          const unread = node !== undefined && fingerprint !== statFingerprint(lastStat);
          if (unread) node.nextJsonlPollMs = Math.min(node.nextJsonlPollMs, startedAt);
          return { file, fingerprint, unread };
        });
        sessionProbeRunning = true;
        const sessionProbe = (async () => {
          try {
            const alive = await this.probeSessionAlive(sessionId, lastActivityTsMs, signal);
            const changed = alive === false && (revision !== transcriptRevision ||
              inputs.some(({ file, fingerprint, unread }) => unread || fileFingerprint(file) !== fingerprint));
            if (!signal?.aborted) sessionAlive = changed ? null : alive;
          } catch {
            if (!signal?.aborted) sessionAlive = null;
          } finally {
            nextSessionProbeMs = nextStartAtMs(startedAt, Date.now(), this.orphanProbeIntervalMs, 120_000);
            sessionProbeRunning = false;
          }
        })();
        // 単発取得は死亡 sweep の前に結果を回収する。継続監視は即座に完了した分だけ取り込む。
        if (this.tailIndefinitely) await Promise.resolve();
        else await sessionProbe;
      }

      const resolveStatuses = statusesDirty || nowMs >= nextStatusCheckMs
        || sessionAlive !== lastResolvedSessionAlive || bgOrphanTsByTaskId.size !== lastResolvedOrphanCount;
      if (resolveStatuses) {
        statusesDirty = false;
        nextStatusCheckMs = Number.POSITIVE_INFINITY;
        lastResolvedSessionAlive = sessionAlive;
        lastResolvedOrphanCount = bgOrphanTsByTaskId.size;
        // 孤児判定（エージェント）: 背景エージェントの task-notification は「起動元の transcript に、
        // 起動元が次に動くとき」に投函されるため、起動元が子より先に終端した・セッションが死んだ等で
        // 配達が途絶えると二度と届かない。判定はセッション生存で二分する:
        //
        // [死亡確定 (sessionAlive === false)] このセッションの作業は何も動いていない。
        //   静止時間が猶予を超えた running ノードを最終レポートの有無を問わず一括 settle する
        //   （中断で tool_use のまま止まった木・同期起動の孤児もここで解消する）。
        //
        // [生存または不明] root（main）起動のノードは settle しない — 生きている main への
        //   通知配達は途絶えないし、SendMessage 待機中の生存エージェントを「完了」に
        //   してはならない。settle するのは「実信号（通知/同期結果/停止刻印/過去の settle）で
        //   終端した起動元」に根ざした木だけ。条件:
        //   - 背景起動（forked-skill、または async 起動 ack 済み）だが有効な完了信号がない
        //   - 最後の message 行が「text のみの assistant」（最終レポート済み。再開注入の
        //     user 行や生成途中の thinking 行でマーカーが倒れるため、再開直後の長考中・
        //     長い最終レポートのストリーミング中は候補にならない）
        //   - transcript が agentOrphanGraceMs 以上静止（transcript 時刻起点なので
        //     tail 張り直し直後でも古い孤児は即 settle できる）
        //   - 直下に running かつ非候補の子（エージェント/背景コマンド）がいない（fixpoint。
        //     子の通知で再開されうるため）
        //   - 起動元が終端済み、または「終端済みに根ざして承認された候補」（承認は終端
        //     アンカーからの伝播のみ。候補同士の相互承認では settle しないので、壊れた
        //     meta の循環参照でも誤 settle しない）
        //   - 例外=「通知済み継続」: 完了通知が一度出た後に自 transcript が伸びたノードは、
        //     起動元が root でも settle する。ハーネスは 1 回の走行につき最初の停止でしか
        //     通知しないため、停止境界で自分の背景タスク通知（[SYSTEM NOTIFICATION]）を
        //     受け取って続行した走行の 2 度目の停止には通知が来ない（実測: 通知後 3 分続行し
        //     最終レポートで停止 → 20 時間「実行中」残留）。通知済み = 起動元へ完了が届いた
        //     後なので、SendMessage 待機中の「未通知の生存エージェント」保護とは衝突しない。
        //     coordinator 再開（SendMessage）なら再通知が数秒で届き、そちらの ts が優先される。
        // 生存（または不明）へ転じたら sweep 由来のマークを破棄し、通常の孤児 settle は保持する。
        if (sessionAlive !== false) deadSweepByNodeId.clear();
        const agentStatusById = new Map<string, SubagentNodeStatus>();
        for (const node of tracked.values()) agentStatusById.set(node.nodeId, resolveAgentStatus(node).status);
        const lastActivityMs = (node: TrackedNode): number =>
          node.lastJsonlTimestampMs ?? (node.jsonlPath === null
            ? node.metaMtimeMs
            : Math.floor(fileStates.get(node.jsonlPath)?.lastStat?.mtimeMs ?? 0));
        // 最終レポートの形で止まっていれば完了、API エラーで途絶えていれば error。
        const settledStatus = (node: TrackedNode): SubagentNodeStatus =>
          node.finalReportMarker === true && !node.apiErrorMarker ? "completed" : "error";
        if (sessionAlive === false) {
          for (const node of tracked.values()) {
            if (agentStatusById.get(node.nodeId) !== "running") continue;
            if (deadSweepByNodeId.has(node.nodeId)) continue;
            const lastTs = lastActivityMs(node);
            if (lastTs <= 0) continue;
            const deadline = lastTs + this.agentOrphanGraceMs;
            if (nowMs < deadline) {
              nextStatusCheckMs = Math.min(nextStatusCheckMs, deadline);
              continue;
            }
            // tool_use のまま止まっていれば中断(error)。
            deadSweepByNodeId.set(node.nodeId, { ts: lastTs, status: settledStatus(node) });
          }
        } else {
          const settleCandidates = new Set<string>();
          const notifiedContinuations = new Set<string>();
          for (const node of tracked.values()) {
            if (agentStatusById.get(node.nodeId) !== "running") continue;
            const result = node.meta.toolUseId === null
              ? null
              : resultByToolUseId.get(node.meta.toolUseId) ?? null;
            const backgroundLaunch = node.meta.toolUseId === null || (result !== null && result.asyncLaunch);
            if (!backgroundLaunch) continue;
            if (node.finalReportMarker !== true) continue;
            if (node.lastJsonlTimestampMs === null) continue;
            // stop_reason 無しの暫定的な最終行は「続きの tool_use を生成中」でもあり得るので長い猶予。
            const graceMs = node.finalDefinite ? this.agentOrphanGraceMs : this.tentativeFinalGraceMs;
            const deadline = node.lastJsonlTimestampMs + graceMs;
            if (nowMs < deadline) {
              nextStatusCheckMs = Math.min(nextStatusCheckMs, deadline);
              continue;
            }
            settleCandidates.add(node.nodeId);
            const notification = notificationByTaskId.get(node.nodeId) ?? null;
            if (notification !== null && notification.ts !== null && node.lastJsonlTimestampMs > notification.ts) {
              notifiedContinuations.add(node.nodeId);
            }
          }
          for (;;) {
            const blockedOwners = new Set<string>();
            for (const node of tracked.values()) {
              if (agentStatusById.get(node.nodeId) !== "running") continue;
              if (settleCandidates.has(node.nodeId)) continue;
              const owner = ownerOf(node);
              if (owner !== undefined) blockedOwners.add(owner);
            }
            for (const command of bgCommandByTaskId.values()) {
              if (notificationByTaskId.has(command.taskId) || bgOrphanTsByTaskId.has(command.taskId)) continue;
              blockedOwners.add(command.owner);
            }
            let changed = false;
            for (const id of settleCandidates) {
              if (!blockedOwners.has(id)) continue;
              settleCandidates.delete(id);
              changed = true;
            }
            if (!changed) break;
          }
          const approved = new Set<string>();
          for (;;) {
            let changed = false;
            for (const id of settleCandidates) {
              if (approved.has(id)) continue;
              const node = tracked.get(id);
              if (node === undefined) continue;
              // 通知済み継続は起動元を問わず承認（起動元へは完了が届いている）。
              if (notifiedContinuations.has(id)) {
                approved.add(id);
                changed = true;
                continue;
              }
              const ownerId = ownerOf(node);
              if (ownerId === undefined || ownerId === "root") continue;
              const ownerStatus = agentStatusById.get(ownerId);
              if (ownerStatus !== "completed" && ownerStatus !== "error" && !approved.has(ownerId)) continue;
              approved.add(id);
              changed = true;
            }
            if (!changed) break;
          }
          for (const id of approved) {
            const node = tracked.get(id);
            if (node === undefined) continue;
            agentOrphanByNodeId.set(id, { ts: lastActivityMs(node), status: settledStatus(node) });
          }
        }

        for (const node of tracked.values()) {
          const { status, ts, waitingOnBackground, swept } = resolveAgentStatus(node);
          // 死亡 sweep は生存判定の誤りからすぐ回復できるよう、通常の頻度で追い続ける。
          if (status === "running" || swept === true) node.nextJsonlPollMs = 0;
          else if (node.nextJsonlPollMs === 0) node.nextJsonlPollMs = nowMs + SETTLED_TRANSCRIPT_INTERVAL_MS;
          const parentNodeId = ownerOf(node) ?? fallbackParent(node.meta.spawnDepth);
          const messageNode: SubagentNode = {
            nodeId: node.nodeId,
            // forked-skill エージェントに tool_use はない。ワイヤ上は必須 string のため空で送る。
            toolUseId: node.meta.toolUseId ?? "",
            parentNodeId,
            agentType: node.meta.agentType,
            label: node.meta.description,
            depth: node.meta.spawnDepth,
            status,
            currentActivity: status !== "running" ? null
              : waitingOnBackground === true ? WAITING_ON_BACKGROUND_ACTIVITY
              : node.currentActivity,
            ts,
            // 開始時刻（所要時間の表示用, background-task-detail）。ts は終端後に終了時刻へ変わるため別に持つ。
            ...(node.firstJsonlTimestampMs !== null ? { startTs: node.firstJsonlTimestampMs } : {}),
            ...(node.model !== null ? { model: node.model } : {}),
            ...(node.effort !== null ? { effort: node.effort } : {}),
          };
          const key = stableNodeKey(messageNode);
          if (key === node.lastKey) continue;
          node.lastKey = key;
          yield { type: "subagent_node", v: PROTOCOL_V2, node: messageNode };
        }
      }

      // 孤児判定（背景コマンド）: task-notification は起動元エージェントが先に終了すると
      // 届かないまま消えることがある（完了信号の消失）。output ファイルを開いているプロセスが
      // いなければ「終了済みなのに通知が来ない孤児」として完了へ落とす。
      // 実行中のコマンドはシェルが output の fd を保持し続けるため誤爆しない。
      if (!orphanProbeRunning && Date.now() >= nextOrphanProbeMs) {
        const startedAt = Date.now();
        orphanProbeRunning = true;
        const orphanProbe = (async () => {
          try {
            for (const command of [...bgCommandByTaskId.values()]) {
              if (signal?.aborted) return;
              if (notificationByTaskId.has(command.taskId)) continue;
              if (bgOrphanTsByTaskId.has(command.taskId)) continue;
              if (command.outputPath === null) continue;
              let bornMs = bgFirstSeenMsByTaskId.get(command.taskId);
              if (bornMs === undefined) {
                bornMs = command.startTs ?? nowMs;
                bgFirstSeenMsByTaskId.set(command.taskId, bornMs);
              }
              if (nowMs - bornMs < this.orphanGraceMs) continue;
              // fd 判定の対象はこの output だけ。別の作業の transcript 更新では否定結果を捨てない。
              const fingerprint = fileFingerprint(command.outputPath);
              let open: boolean | null;
              try { open = await this.probeOutputOpen(command.outputPath, signal); }
              catch { open = null; }
              if (signal?.aborted) return;
              if (open === false) {
                // 対象が更新・差し替えされた場合は不明のまま、休止後の巡回で再確認する。
                if (fileFingerprint(command.outputPath) !== fingerprint) continue;
                const endTs = mtimeMs(command.outputPath);
                bgOrphanTsByTaskId.set(command.taskId, endTs > 0 ? endTs : nowMs);
                commandsDirty = true;
              }
            }
          } finally {
            // 対象の更新で結果を見送った場合も完了から休ませ、即時の再確認を繰り返さない。
            // 待機中は重ねず、未完了の項目は直前値（無ければ不明）で配信する。
            nextOrphanProbeMs = nextStartAtMs(startedAt, Date.now(), this.orphanProbeIntervalMs, 120_000);
            orphanProbeRunning = false;
          }
        })().catch(() => { /* 判定不能は生存側。次の巡回で再試行する。 */ });
        // 単発取得は最終ノードを計算する前に回収する。継続監視の配信は待たせない。
        if (this.tailIndefinitely) await Promise.resolve();
        else await orphanProbe;
      }

      // 停止記録は別の tailer からも書き換わるため変更だけを確認する。
      const resolveCommands = commandsDirty;
      commandsDirty = false;
      for (const command of bgCommandByTaskId.values()) {
        const userStoppedTs = this.stopRecords.get(command.taskId);
        if (!resolveCommands && commandStopByTaskId.get(command.taskId) === userStoppedTs) continue;
        commandStopByTaskId.set(command.taskId, userStoppedTs);
        if (command.outputPath !== null) this.outputPaths.set(command.taskId, command.outputPath);
        const notification = notificationByTaskId.get(command.taskId) ?? null;
        // 遅配された本物の通知が届いたら exit code 込みでそちらを優先する。
        const orphanTs = notification === null ? (bgOrphanTsByTaskId.get(command.taskId) ?? null) : null;
        // iPhone から止めたコマンドは、止めた時刻で完了（停止による exit 143 等を失敗にしない）。
        // ただし止める前に通知済みだった終わり方はそのまま使う。
        const stoppedByUser = userStoppedTs !== null
          && (notification === null || notification.ts === null || notification.ts >= userStoppedTs);
        const failed = !stoppedByUser && notification !== null
          && (notification.status !== "completed" || (notification.exitCode ?? 0) !== 0);
        const status: SubagentNodeStatus = stoppedByUser
          ? "completed"
          : notification !== null
            ? (failed ? "error" : "completed")
            : (orphanTs !== null ? "completed" : "running");
        const ownerNode = tracked.get(command.owner) ?? null;
        const messageNode: SubagentNode = {
          nodeId: command.taskId,
          toolUseId: command.toolUseId,
          parentNodeId: command.owner,
          agentType: "Bash",
          label: command.label,
          depth: ownerNode === null ? 1 : ownerNode.meta.spawnDepth + 1,
          status,
          currentActivity: null,
          ts: stoppedByUser ? userStoppedTs : (notification?.ts ?? orphanTs ?? command.startTs ?? 0),
          kind: "command",
          // 何を実行したか分かるよう全文を添える（label は description 優先で、無ければ 60 字に詰めた先頭）。
          ...(command.command !== null ? { command: command.command } : {}),
          ...(command.startTs !== null ? { startTs: command.startTs } : {}),
          // 利用者が止めたコマンドは停止由来の exit 143 等を出さない（完了扱いと揃える）。
          ...(!stoppedByUser && notification !== null && notification.exitCode !== null
            ? { exitCode: notification.exitCode } : {}),
        };
        const key = stableNodeKey(messageNode);
        if (key === bgLastKeyByTaskId.get(command.taskId)) continue;
        bgLastKeyByTaskId.set(command.taskId, key);
        yield { type: "subagent_node", v: PROTOCOL_V2, node: messageNode };
      }

      // Claude の Bash が `codex exec` で起動した Codex の実行（codex-exec-delegation）。1 回の実行 = 1 ノード。
      if (this.codexExec !== null && codexEvaluation === null && !signal?.aborted && this.codexExec.due()) {
        const calls: BashCall[] = [];
        for (const bash of bashByToolUseId.values()) {
          let endMs: number | null = bash.resultMs;
          if (bash.bgTaskId !== null) {
            // 背景へ回った Bash の終わりは完了通知（なければ孤児判定・iPhone からの停止）の時刻。
            endMs = this.stopRecords.get(bash.bgTaskId)
              ?? notificationByTaskId.get(bash.bgTaskId)?.ts
              ?? bgOrphanTsByTaskId.get(bash.bgTaskId)
              ?? null;
          }
          // 死亡確定のセッションで結果の無い Bash（中断等）は、最後の活動で終わったとみなす。
          if (endMs === null && sessionAlive === false && lastActivityTsMs !== null) endMs = lastActivityTsMs;
          // プラグインの仲介 Agent は起動直後に完了する。実際の Codex はその子として追い、
          // 会話内のカードは本会話に存在する祖先 Agent の行に付ける。
          let cardToolUseId: string | undefined;
          if (bash.companionJobId !== undefined) {
            let ancestor = tracked.get(bash.owner);
            const visited = new Set<string>();
            while (ancestor !== undefined && !visited.has(ancestor.nodeId)) {
              visited.add(ancestor.nodeId);
              const parent = ownerOf(ancestor);
              if (parent === "root") {
                cardToolUseId = ancestor.meta.toolUseId ?? undefined;
                break;
              }
              ancestor = parent === undefined ? undefined : tracked.get(parent);
            }
          }
          calls.push({
            toolUseId: bash.toolUseId, owner: bash.owner, command: bash.command, codex: bash.codex,
            cwd: bash.cwd, startMs: bash.startMs, endMs,
            companionJobId: bash.companionJobId, cardToolUseId,
          });
        }
        // この評価にも生存プローブがある。継続配信は待たせず、結果だけ次の巡回で取り込む。
        codexEvaluation = this.codexExec.evaluate({ sessionId, calls, sessionAlive, signal }).then((runs) => {
          if (!signal?.aborted && runs !== null) readyCodexRuns = runs;
        }, () => {}).finally(() => { codexEvaluation = null; });
        // 単発の履歴取得では、既に取得した通常ノードを配信した後に Codex の結果も回収して終える。
        if (!this.tailIndefinitely) await codexEvaluation;
      }
      const runs = readyCodexRuns;
      readyCodexRuns = [];
      for (const run of runs) {
        const messageNode = codexExecNode(run, tracked.get(run.owner)?.meta.spawnDepth ?? null);
        const key = stableNodeKey(messageNode);
        if (key === codexLastKeyByNodeId.get(run.nodeId)) continue;
        codexLastKeyByNodeId.set(run.nodeId, key);
        yield { type: "subagent_node", v: PROTOCOL_V2, node: messageNode };
      }

      if (!this.tailIndefinitely) return;
      await abortableSleep(this.pollIntervalMs, signal);
    }
  }
}

/**
 * Codex の 1 回の実行を subagent_node にする（codex-exec-delegation の表）。実行中の `ts` は開始時刻
 * （他のノードと同じ）、終わったら記録の最後の行の時刻。
 */
function codexExecNode(run: CodexExecRun, ownerDepth: number | null): SubagentNode {
  return {
    nodeId: run.nodeId,
    toolUseId: run.toolUseId,
    parentNodeId: run.owner,
    agentType: "Codex",
    label: run.label,
    depth: ownerDepth === null ? 1 : ownerDepth + 1,
    status: run.status,
    currentActivity: run.status === "running" && run.activity !== null
      ? truncateActivityLabel(formatActivityLabel(run.activity), 200)
      : null,
    ts: run.status === "running" ? run.startMs : (run.lastTs ?? run.startMs),
    kind: "codex_exec",
    startTs: run.startMs,
    ...(run.model !== null ? { model: run.model } : {}),
    ...(run.effort !== null ? { effort: run.effort } : {}),
  };
}

/** 行の top-level `cwd`（Claude の記録の各行に入っている）。 */
function lineCwd(record: TranscriptRecord): string | null {
  const cwd = record["cwd"];
  return typeof cwd === "string" && cwd.length > 0 ? cwd : null;
}

/**
 * 会話ログの移動に合わせて、読み進めた位置（ファイルごとの状態）とノードのパスを新しい場所へ付け替える
 * （中身は rename で同じなので、位置はそのまま使える）。
 */
function relocateTailPaths(
  fileStates: Map<string, FileTailState>,
  tracked: Map<string, TrackedNode>,
  oldMain: string,
  newMain: string,
  oldBase: string,
  newBase: string,
): void {
  const rebase = (file: string): string => {
    if (file === oldMain) return newMain;
    return rebasePath(file, oldBase, newBase);
  };
  relocatePaths(fileStates, rebase);
  for (const node of tracked.values()) {
    node.metaPath = rebase(node.metaPath);
    if (node.jsonlPath !== null) node.jsonlPath = rebase(node.jsonlPath);
  }
}

function rebasePath(file: string, oldBase: string, newBase: string): string {
  return file.startsWith(`${oldBase}${path.sep}`) ? newBase + file.slice(oldBase.length) : file;
}

function relocatePaths<T>(states: Map<string, T>, rebase: (file: string) => string): void {
  for (const [file, state] of [...states]) {
    const next = rebase(file);
    if (next === file) continue;
    states.delete(file);
    states.set(next, state);
  }
}

export function workflowRunDirectories(subagentsDir: string): string[] {
  const workflows = path.join(subagentsDir, "workflows");
  try {
    return fs.readdirSync(workflows, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(workflows, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/** workflow の子の開始・終了を読む。hub は一覧の件数のために journal だけを追う。 */
export class WorkflowJournalReader {
  private readonly states = new Map<string, FileTailState>();
  private readonly eventsByRun = new Map<string, Map<string, WorkflowJournalEvent>>();
  private journalRevision = 0;

  get revision(): number {
    return this.journalRevision;
  }

  /** 読み取り上限を超えた場合は true。 */
  readRun(runDir: string): boolean {
    const journal = path.join(runDir, "journal.jsonl");
    const read = readNewLines(journal, this.states, SUBAGENT_READ_SLICE_BYTES);
    let events = this.eventsByRun.get(runDir);
    if (events === undefined) {
      events = new Map();
      this.eventsByRun.set(runDir, events);
    }
    if (read.reset || read.lines.length > 0) this.journalRevision++;
    if (read.reset) events.clear();
    readWorkflowJournalLines(journal, read.lines, events);
    return read.more;
  }

  event(runDir: string, agentId: string): WorkflowJournalEvent | undefined {
    return this.eventsByRun.get(runDir)?.get(agentId);
  }

  relocate(oldBase: string, newBase: string): void {
    const rebase = (file: string): string => rebasePath(file, oldBase, newBase);
    relocatePaths(this.states, rebase);
    relocatePaths(this.eventsByRun, rebase);
  }
}

function readWorkflowJournalLines(
  journal: string,
  lines: readonly string[],
  events: Map<string, WorkflowJournalEvent>,
): void {
  if (lines.length === 0) return;
  const ts = mtimeMs(journal);
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      const agentId = record["agentId"];
      if (typeof agentId !== "string") continue;
      switch (record["type"]) {
        case "started": events.delete(agentId); break;
        case "result": events.set(agentId, { status: "completed", ts }); break;
        case "failed": events.set(agentId, { status: "error", ts }); break;
      }
    } catch {
      // 壊れた 1 行で他のエージェントの進捗を見失わない。
    }
  }
}

function isWorkflowUserInterruption(record: TranscriptRecord, agentId: string): boolean {
  if (record["type"] !== "user" || record["rowSource"] !== "harness" || record["agentId"] !== agentId) return false;
  const message = record["message"];
  if (typeof message !== "object" || message === null) return false;
  const fields = message as Record<string, unknown>;
  if (fields["role"] !== "user") return false;
  const content = fields["content"];
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : content;
  return text === "[Request interrupted by user]" || text === "[Request interrupted by user for tool use]";
}

function recordWorkflowStopCalls(content: unknown, targets: Map<string, string>): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type === "tool_use" && block.name === "TaskStop" && typeof block.id === "string"
      && typeof block.input?.task_id === "string") {
      targets.set(block.id, block.input.task_id);
    }
  }
}

function acknowledgedWorkflowStop(text: string, taskId: string): string | null {
  try {
    const result = JSON.parse(text) as Record<string, unknown> | null;
    if (result?.["task_type"] === "workflow_agent" && result["task_id"] === taskId
      && typeof result["message"] === "string" && result["message"].startsWith(`Task ${taskId} is being stopped.`)) return taskId;
  } catch {
    // 別の TaskStop 応答やエラーは従来の処理に任せる。
  }
  return null;
}

function discoverMetaFiles(
  dir: string,
  tracked: Map<string, TrackedNode>,
): boolean {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return false;
  }
  let changed = false;
  for (const file of files.sort()) {
    const match = /^agent-(.+)\.meta\.json$/.exec(file);
    if (match === null) continue;
    const nodeId = match[1]!;
    const existing = tracked.get(nodeId);
    if (existing !== undefined) {
      if (existing.jsonlPath === null) {
        existing.jsonlPath = siblingJsonl(existing.metaPath);
        if (existing.jsonlPath !== null) {
          existing.nextJsonlPollMs = 0;
          changed = true;
        }
      }
      // stoppedByUser は停止時に後から書き込まれるため、mtime 変化で meta を読み直す。
      const metaMtime = mtimeMs(existing.metaPath);
      if (metaMtime !== existing.metaMtimeMs) {
        existing.metaMtimeMs = metaMtime;
        const meta = readMeta(existing.metaPath);
        if (meta !== null) existing.meta = meta;
        changed = true;
      }
      continue;
    }
    const metaPath = path.join(dir, file);
    const meta = readMeta(metaPath);
    if (meta === null) continue;
    tracked.set(nodeId, {
      nodeId,
      meta,
      metaPath,
      metaMtimeMs: mtimeMs(metaPath),
      jsonlPath: siblingJsonl(metaPath),
      nextJsonlPollMs: 0,
      firstJsonlTimestampMs: null,
      lastJsonlTimestampMs: null,
      workflowInterruptedAt: null,
      finalReportMarker: null,
      finalDefinite: false,
      apiErrorMarker: false,
      handbackToolUseId: null,
      currentActivity: null,
      model: null,
      effort: null,
      lastKey: null,
    });
    changed = true;
  }
  return changed;
}

function readMeta(metaPath: string): Meta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    if (
      typeof parsed["agentType"] !== "string" ||
      typeof parsed["description"] !== "string" ||
      typeof parsed["spawnDepth"] !== "number"
    ) {
      return null;
    }
    return {
      agentType: parsed["agentType"],
      description: parsed["description"],
      toolUseId: typeof parsed["toolUseId"] === "string" ? parsed["toolUseId"] : null,
      spawnDepth: parsed["spawnDepth"],
      parentAgentId: typeof parsed["parentAgentId"] === "string" ? parsed["parentAgentId"] : null,
      stoppedByUser: parsed["stoppedByUser"] === true,
      inWorkflowRun: parsed["inWorkflowRun"] === true,
    };
  } catch {
    return null;
  }
}

function siblingJsonl(metaPath: string): string | null {
  const jsonl = metaPath.replace(/\.meta\.json$/, ".jsonl");
  return fs.existsSync(jsonl) ? jsonl : null;
}

function transcriptFiles(
  mainTranscript: string,
  tracked: Map<string, TrackedNode>,
): { path: string; owner: string; nodeId: string | null }[] {
  const out: { path: string; owner: string; nodeId: string | null }[] = [
    { path: mainTranscript, owner: "root", nodeId: null },
  ];
  for (const node of tracked.values()) {
    if (node.jsonlPath !== null) out.push({ path: node.jsonlPath, owner: node.nodeId, nodeId: node.nodeId });
  }
  return out;
}

interface LineRead {
  lines: string[];
  reset: boolean;
  state: FileTailState;
  bytesRead: number;
  more: boolean;
}

function emptyRead(state: FileTailState, reset = false): LineRead {
  return { lines: [], reset, state, bytesRead: 0, more: false };
}

function statTailFile(file: string): fs.Stats | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

function clearLine(state: FileTailState): void {
  state.lineParts = [];
  state.lineBytes = 0;
}

function appendLinePart(state: FileTailState, rest: Buffer): void {
  // 小さい追記が続いても、断片の数と保持メモリは行サイズに比例させる。
  let offset = 0;
  while (offset < rest.length) {
    const written = state.lineBytes % LINE_CHUNK_BYTES;
    if (written === 0) state.lineParts.push(Buffer.allocUnsafe(LINE_CHUNK_BYTES));
    const target = state.lineParts.at(-1)!;
    const copied = rest.copy(target, written, offset);
    state.lineBytes += copied;
    offset += copied;
  }
}

function hasApiBlobPrefix(state: FileTailState, suffix: Buffer): boolean {
  const stored = Math.min(state.lineBytes, API_BLOB_PREFIX.length);
  const remaining = API_BLOB_PREFIX.length - stored;
  if (suffix.length < remaining) return false;
  return (stored === 0 || state.lineParts[0]!.subarray(0, stored).equals(API_BLOB_PREFIX.subarray(0, stored))) &&
    suffix.subarray(0, remaining).equals(API_BLOB_PREFIX.subarray(stored));
}

function splitLines(state: FileTailState, data: Buffer, lines: string[], skipApiBlobs: boolean): void {
  const maxLineBytes = skipApiBlobs ? CLAUDE_HISTORY_BYTES : Number.POSITIVE_INFINITY;
  let offset = 0;
  for (let nl = data.indexOf(0x0a); nl >= 0; nl = data.indexOf(0x0a, offset)) {
    const suffix = data.subarray(offset, nl);
    if (!state.skipUntilNewline && state.lineBytes + suffix.length < maxLineBytes &&
      !(skipApiBlobs && hasApiBlobPrefix(state, suffix))) {
      let bytes = suffix;
      if (state.lineBytes > 0) {
        const parts = state.lineParts;
        const used = state.lineBytes % LINE_CHUNK_BYTES;
        if (used > 0) parts[parts.length - 1] = parts.at(-1)!.subarray(0, used);
        bytes = Buffer.concat([...parts, suffix], state.lineBytes + suffix.length);
      }
      const line = bytes.toString("utf8").replaceAll("\r", "");
      if (line.length > 0) lines.push(line);
    }
    clearLine(state);
    state.skipUntilNewline = false;
    offset = nl + 1;
  }
  if (state.skipUntilNewline || offset === data.length) return;
  const rest = data.subarray(offset);
  if (state.lineBytes + rest.length >= maxLineBytes || (skipApiBlobs && hasApiBlobPrefix(state, rest))) {
    clearLine(state);
    state.skipUntilNewline = true;
    return;
  }
  appendLinePart(state, rest);
}

async function readTranscriptLines(file: string, states: Map<string, FileTailState>, signal: AbortSignal): Promise<LineRead> {
  const state = ensureFileState(file, states);
  const stat = statTailFile(file);
  if (stat === null) {
    state.lastStat = null;
    return emptyRead(state);
  }
  state.lastStat ??= stat;
  const previous = state.lastReadStat;
  const reset = previous !== null && (stat.dev !== previous.dev || stat.ino !== previous.ino ||
    stat.size < state.position || (stat.size === state.position && stat.size === previous.size && stat.size !== 0 &&
    (stat.mtimeMs !== previous.mtimeMs || stat.ctimeMs !== previous.ctimeMs)));
  if (!reset && previous !== null && stat.size - state.position <= SUBAGENT_READ_SLICE_BYTES) {
    return readNewLines(file, states, SUBAGENT_READ_SLICE_BYTES, stat, true);
  }
  if (stat.size === 0) {
    if (reset) states.delete(file);
    const current = ensureFileState(file, states);
    current.lastStat = current.lastReadStat = stat;
    return emptyRead(current, reset);
  }

  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return emptyRead(state);
  }
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size < stat.size) return emptyRead(state);
    const appendFrom = reset ? 0 : state.position;
    const window = await readRecentClaudeWindow(fd, signal, undefined, appendFrom);
    if (signal.aborted) return emptyRead(state);
    if (reset) states.delete(file);
    const current = ensureFileState(file, states);
    if (window.start > appendFrom) {
      clearLine(current);
      current.skipUntilNewline = false;
      if (appendFrom === 0) current.startsAtBeginning = false;
    }
    const lines: string[] = [];
    for (const chunk of window.chunks.reverse()) splitLines(current, chunk, lines, true);
    current.skipUntilNewline ||= window.skipUntilNewline;
    current.position = window.end;
    current.lastStat = current.lastReadStat = fs.fstatSync(fd);
    return {
      lines, reset, state: current, bytesRead: window.end - window.start,
      more: current.lastStat.size > window.end,
    };
  } catch {
    return emptyRead(state);
  } finally {
    fs.closeSync(fd);
  }
}

function readNewLines(
  file: string,
  states: Map<string, FileTailState>,
  maxBytes = Number.POSITIVE_INFINITY,
  stat = statTailFile(file),
  skipApiBlobs = false,
): LineRead {
  let state = ensureFileState(file, states);
  if (stat === null) {
    state.lastStat = null;
    return emptyRead(state);
  }

  const reset = stat.size < state.position;
  if (reset) {
    states.delete(file);
    state = ensureFileState(file, states);
  }
  state.lastStat = stat;
  if (stat.size === state.position) {
    state.lastReadStat = stat;
    return emptyRead(state, reset);
  }

  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return emptyRead(state, reset);
  }

  const out: string[] = [];
  const chunk = Buffer.allocUnsafe(LINE_CHUNK_BYTES);
  let totalRead = 0;
  let more = false;
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size < stat.size) return emptyRead(state, reset);
    state.lastReadStat = stat;
    while (state.position < stat.size) {
      // 1 回の呼び出しで読む量に上限を置き、残りは呼び出し側がイベントループへ譲ってから読む。
      if (totalRead >= maxBytes) {
        more = true;
        break;
      }
      const length = Math.min(chunk.length, maxBytes - totalRead, stat.size - state.position);
      const bytesRead = fs.readSync(fd, chunk, 0, length, state.position);
      if (bytesRead === 0) break;
      state.position += bytesRead;
      totalRead += bytesRead;
      splitLines(state, chunk.subarray(0, bytesRead), out, skipApiBlobs);
    }
  } catch {
    return { lines: out, reset, state, bytesRead: totalRead, more: false };
  } finally {
    // Subagent tailing watches a changing set of files, so each tick opens only for
    // the incremental read and closes immediately. Offsets and partial lines stay cached.
    try {
      fs.closeSync(fd);
    } catch {
      // 二重 close 等は無視。
    }
  }
  return { lines: out, reset, state, bytesRead: totalRead, more };
}

function ensureFileState(file: string, states: Map<string, FileTailState>): FileTailState {
  let state = states.get(file);
  if (state === undefined) {
    state = {
      lastStat: null,
      lastReadStat: null,
      position: 0,
      lineParts: [],
      lineBytes: 0,
      skipUntilNewline: false,
      startsAtBeginning: true,
      ownerByToolUseId: new Map(),
      resultByToolUseId: new Map(),
      notificationByTaskId: new Map(),
      bgSpawnByToolUseId: new Map(),
      bgCommandByTaskId: new Map(),
      bashByToolUseId: new Map(),
      workflowStopTargetByToolUseId: new Map(),
      firstTimestampMs: null,
    };
    states.set(file, state);
  }
  return state;
}

function extractSpawnToolUseIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_use") continue;
    // 実データでは Agent、brief のサンプル/旧名では Task。どちらも同じ spawn path として扱う。
    if (rec["name"] !== "Task" && rec["name"] !== "Agent") continue;
    if (typeof rec["id"] === "string") ids.push(rec["id"]);
  }
  return ids;
}

interface ToolResultExtract {
  id: string;
  text: string;
  isError: boolean;
  ts: number | null;
  asyncLaunch: boolean;
  /**
   * 背景起動の ack。confirmed = 結果の先頭が CLI の背景起動の文言で、かつ行の構造化フィールド
   * `toolUseResult.backgroundTaskId` が同じ ID。
   * 前面の Bash（途中で背景へ回された形）は confirmed のときだけ背景コマンドにする。
   */
  backgroundLaunch: { taskId: string; outputPath: string | null; confirmed: boolean } | null;
  /** TaskStop の停止 ack。停止されたタスクは task-notification を残さないため、これが終了信号。 */
  stoppedTaskId: string | null;
}

function extractToolResults(record: TranscriptRecord, content: unknown, ts: number | null): ToolResultExtract[] {
  if (!Array.isArray(content)) return [];
  const structuredTaskId = backgroundTaskIdOf(record);
  const out: ToolResultExtract[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_result") continue;
    if (typeof rec["tool_use_id"] !== "string") continue;
    const text = toolResultPlainText(rec["content"]);
    // 背景起動の ack: run_in_background の「Command running in background with ID: X.」と、前面の
    // Bash が途中で背景へ回された形（CLI 2.1.304 の 4 通り。どれも結果の先頭に来る）:
    //   - タイムアウト: 「Command did not complete within its Ns timeout and was moved to the background (ID: X)」
    //   - 割り込みメッセージ: 「Command was moved to the background (ID: X) so that a message … can reach you」
    //   - 利用者の Ctrl+B: 「Command was manually backgrounded by user with ID: X」
    //   - ターン中断: 「Command running in background with ID: X」（run_in_background と同じ文言）
    // どれも完了通知・孤児判定は run_in_background と同じ（通知の来ないまま止まったスクリプトが、
    // 待機通知の理由として残る実例あり）。前面の Bash の出力がたまたまこの文言で始まる（transcript を
    // `grep -o` した結果など）ことがあるので、前面の分は行の構造化フィールド
    // `toolUseResult.backgroundTaskId` が同じ ID のときだけ登録する（confirmed）。CLI 2.1.304 は 4 形とも
    // このフィールドを持つ結果からしか ack 文を作らない。grep / cat の出力には無い。
    const movedMatch = /^Command (?:did not complete within its \d+s timeout and was moved to the background \(ID: |was moved to the background \(ID: |was manually backgrounded by user with ID: |running in background with ID: )([A-Za-z0-9_-]+)/.exec(text);
    const bgMatch = movedMatch ?? /Command running in background with ID: (\S+?)\.?(?:\s|$)/.exec(text);
    const outputMatch = /Output is being written to: (\S+?)\.?(?:\s|$)/.exec(text);
    const confirmed = movedMatch !== null && structuredTaskId === movedMatch[1];
    const stopMatch = /Successfully stopped task: ([A-Za-z0-9_-]+)/.exec(text);
    out.push({
      id: rec["tool_use_id"],
      text,
      isError: rec["is_error"] === true,
      ts,
      asyncLaunch: text.startsWith("Async agent launched successfully"),
      backgroundLaunch: bgMatch === null
        ? null
        : { taskId: bgMatch[1]!, outputPath: outputMatch?.[1] ?? null, confirmed },
      stoppedTaskId: stopMatch?.[1] ?? null,
    });
  }
  return out;
}

/** 行の構造化フィールド `toolUseResult.backgroundTaskId`（背景起動の ack に CLI が付ける）。 */
function backgroundTaskIdOf(record: TranscriptRecord): string | null {
  const result = record["toolUseResult"];
  if (typeof result !== "object" || result === null) return null;
  const id = (result as Record<string, unknown>)["backgroundTaskId"];
  return typeof id === "string" ? id : null;
}

function toolResultPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] === "text" && typeof rec["text"] === "string") parts.push(rec["text"]);
  }
  return parts.join("\n");
}

/**
 * Bash の tool_use を抽出する（背景起動の ack が来たら背景コマンドとして登録するため）。
 * run_in_background に限らない: 前面の Bash もタイムアウトで背景へ回ることがある。ack の無い
 * 前面完了の分は tool_result を見た時点で捨てる。
 */
function extractBackgroundSpawns(
  content: unknown,
): { id: string; label: string; command: string | null; rawCommand: string; background: boolean }[] {
  if (!Array.isArray(content)) return [];
  const out: { id: string; label: string; command: string | null; rawCommand: string; background: boolean }[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_use" || rec["name"] !== "Bash") continue;
    if (typeof rec["id"] !== "string") continue;
    const input = typeof rec["input"] === "object" && rec["input"] !== null
      ? rec["input"] as Record<string, unknown>
      : null;
    if (input === null) continue;
    const description = typeof input["description"] === "string" ? input["description"] : "";
    const command = typeof input["command"] === "string" ? input["command"] : "";
    const label = description.length > 0 ? description : truncateActivityLabel(command);
    out.push({
      id: rec["id"],
      label: label.length > 0 ? label : "background command",
      command: clampCommand(command),
      // 対応づけ（cd / -C の解析）用。巨大なヒアドキュメントで膨らまないよう上限を置く。
      rawCommand: command.length <= MAX_RAW_COMMAND_CHARS ? command : command.slice(0, MAX_RAW_COMMAND_CHARS),
      background: input["run_in_background"] === true,
    });
  }
  return out;
}

interface TaskNotificationExtract {
  taskId: string;
  status: string;
  exitCode: number | null;
  ts: number | null;
  /** `<summary>` が背景作業待ち（2.1.299+ の暫定通知）。 */
  waitingOnBackground: boolean;
  /** queue-operation enqueue 行由来（ts が完了時点の正確な時刻）。 */
  enqueue: boolean;
}

/**
 * `<task-notification>` ブロックを運ぶ行の本文と出所（enqueue = 完了時点の正確な ts を
 * 持つ）を返す。配達形は 4 つ:
 *   - user 行（文字列 content）: 起動元がターン境界で受け取った通知（ts ≈ 完了時刻）
 *   - attachment(queued_command) 行: 起動元がターン中だったとき、次の tool_result 境界で
 *     配達された通知（prompt に本文。user 行としては残らない。ts は enqueue 時刻）
 *   - queue-operation 行（content）: ハーネスのキュー操作ログ。`enqueue` は完了時点で
 *     配達より先に書かれる最速の信号。`remove` は配達後（実測で最大 268s 後）に書かれる
 *     ログなので読まない — その ts を通知時刻に採ると、配達遅延の間に起きた再開
 *     （SendMessage）を「通知より古い行」と誤認して completed に塗ってしまう。
 *   - assistant 行の text ブロック末尾（`<system-reminder>` 包み。Claude Code 2.1.251〜の
 *     停止境界注入）: 通知が user 行に残らない配達形。行頭形ブロックの中身だけを返す
 *     （引用・fence 内には反応しない。ts は assistant 行 ≈ 配達時刻）。
 */
function notificationText(obj: TranscriptRecord, content: unknown): { text: string; enqueue: boolean } | null {
  if (obj["type"] === "attachment") {
    const attachment = typeof obj["attachment"] === "object" && obj["attachment"] !== null
      ? obj["attachment"] as Record<string, unknown>
      : null;
    if (attachment?.["type"] !== "queued_command") return null;
    return typeof attachment["prompt"] === "string" ? { text: attachment["prompt"], enqueue: false } : null;
  }
  if (obj["type"] === "queue-operation") {
    if (obj["operation"] !== "enqueue") return null;
    return typeof obj["content"] === "string" ? { text: obj["content"], enqueue: true } : null;
  }
  const message = obj["message"];
  if (typeof message === "object" && message !== null) {
    if (typeof content === "string") return { text: content, enqueue: false };
    // 停止境界の背景通知注入（Claude Code 2.1.251〜）: 通知が user 行に残らず、直前の
    // assistant text ブロック末尾へ <system-reminder> として追記される。行頭形ブロックの
    // 中身だけを通知本文として読む（表示側の除去と同じ門番なので、モデルが本文や fence
    // 内で引用した <task-notification> には反応しない）。
    if (obj["type"] === "assistant" && Array.isArray(content)) {
      const joined = content
        .flatMap((block) => {
          if (typeof block !== "object" || block === null) return [];
          const rec = block as Record<string, unknown>;
          return rec["type"] === "text" && typeof rec["text"] === "string" ? [rec["text"]] : [];
        })
        .join("\n");
      if (!joined.includes("<task-notification>")) return null;
      const bodies = injectedReminderBodies(joined);
      return bodies.length > 0 ? { text: bodies.join("\n"), enqueue: false } : null;
    }
    return null;
  }
  return typeof obj["content"] === "string" ? { text: obj["content"], enqueue: false } : null;
}

/**
 * 背景作業待ちの暫定通知（Claude Code 2.1.299+）。`<status>completed` のまま `<summary>` が
 * `Agent "<説明>" is waiting on its own background work` になる（文言は summary の末尾。2.1.302 の
 * 実装: `${_jt}${r}" ${Dt}`）。説明文に同じ句が入っても誤認しないよう、閉じ引用符 + 句 + `</summary>`
 * の並びで判定する（summary の本文に `<` が入って `<summary>([^<]*)` の抽出が外れても拾える）。
 */
const WAITING_ON_BACKGROUND_SUMMARY = /" is waiting on its own background work\s*<\/summary>/;

/**
 * 待機通知の `<result>` が「報告は SubagentHandback で届いた」と言っている（2.1.302+）。CLI の文言
 * （2.1.304）: 報告済みなら `This agent's report was delivered to you as a message from "…" (its
 * SubagentHandback call)…`、未報告なら `This agent has not reported yet: it is waiting on its own
 * background work and will deliver its report through SubagentHandback when that finishes.`。
 * 報告済みの待機は、エージェントの仕事としては完了（起動元は報告を受け取って先へ進む）。残った
 * 背景作業は背景コマンドのノードとして別に見える。
 */
const REPORT_DELIVERED_RESULT = /<result>\s*This agent's report was delivered to you\b/;
/** 背景作業待ち中のノードの活動表示（iOS は running ノードの currentActivity をそのまま出す）。 */
const WAITING_ON_BACKGROUND_ACTIVITY = "背景作業待ち";

/**
 * 遅配された「背景作業待ち」か。enqueue（完了時点の正確な ts）で既に「finished」（非待機の
 * completed）を見ている task に、あとから非 enqueue の待機配達が届いたら、それは finished より
 * 前に起きたイベントの遅い配達なので記録を上書きしない（上書きすると completed → running →
 * completed と揺れ、ts も配達時刻まで進む）。
 */
function isLateWaitingDelivery(
  existing: TaskNotification | undefined,
  incoming: { enqueue?: boolean; waitingOnBackground?: boolean; status: string; stopAck?: boolean },
): boolean {
  return existing !== undefined && existing.enqueue === true && existing.stopAck !== true
    && existing.status === "completed" && existing.waitingOnBackground !== true
    && incoming.enqueue !== true && incoming.stopAck !== true && incoming.waitingOnBackground === true;
}

/**
 * 行に含まれる `<task-notification>` を全て解析する（1 行に複数ブロックが束ねられる:
 * 同時に終わった背景コマンド 2 件が 1 つの [SYSTEM NOTIFICATION] で届く等）。
 * バックグラウンドのエージェント/コマンド共通の完了信号で、task-id はエージェントの
 * nodeId またはコマンドの taskId に一致する。同じ封筒は完了以外にも使われる
 * （Monitor の進捗 `<event>`、背景コマンドの「対話入力待ちらしい」ヒント）。それらは
 * `<status>` を持たないので、`<status>` のないブロックは完了信号として扱わない。
 */
function extractTaskNotifications(
  record: TranscriptRecord, content: unknown, ts: number | null,
): TaskNotificationExtract[] {
  const carried = notificationText(record, content);
  if (carried === null || !carried.text.includes("<task-notification>")) return [];
  const out: TaskNotificationExtract[] = [];
  const blockPattern = /<task-notification>([\s\S]*?)(?:<\/task-notification>|$)/g;
  for (const match of carried.text.matchAll(blockPattern)) {
    const block = match[1] ?? "";
    const taskId = /<task-id>([^<]+)<\/task-id>/.exec(block)?.[1];
    if (taskId === undefined) continue;
    const status = /<status>([^<]+)<\/status>/.exec(block)?.[1];
    if (status === undefined) continue;
    const summary = /<summary>([^<]*)<\/summary>/.exec(block)?.[1] ?? "";
    const exitCode = /exit code (\d+)/.exec(summary)?.[1];
    out.push({
      taskId,
      status,
      exitCode: exitCode === undefined ? null : Number(exitCode),
      ts,
      enqueue: carried.enqueue,
      waitingOnBackground: WAITING_ON_BACKGROUND_SUMMARY.test(block) && !REPORT_DELIVERED_RESULT.test(block),
    });
  }
  return out;
}

interface MessageShape {
  /** 「最終レポートの形」= text のみの assistant 行（サブエージェントはこの形で停止する）。 */
  final: boolean;
  /**
   * final のうち終端の stop_reason（end_turn / stop_sequence / max_tokens / refusal）が付いて
   * いる（message の生成完了が確定している）もの。false は stop_reason null 等の暫定形:
   * 「後続の tool_use を生成中の message 途中 text 行」か「null のまま書かれた最終レポート」。
   */
  definite: boolean;
  /** API エラーで途絶えた assistant 行（`isApiErrorMessage: true`。text のみなので final に見える）。 */
  apiError: boolean;
  /**
   * assistant 行の `message.model`（サブエージェントが実際に使ったモデルの slug）。
   * user 行・`<synthetic>`（API エラー等でハーネスが合成した行）は null。
   */
  model: string | null;
  /**
   * assistant 行 top-level の `effort`（その行を生成したときの工数, subagent-effort）。実行モデルが
   * 読めない行（user 行・合成行）と、工数として読めない値は null。
   */
  effort: string | null;
  /**
   * `SubagentHandback` だけを呼ぶ assistant 行の tool_use id（それ以外は null）。2.1.302+ の
   * サブエージェントは最終報告を text ではなくこのツールで返し、呼び出しで走行が終わる。
   */
  handbackToolUseId: string | null;
}

/** 2.1.302+ のサブエージェントが最終報告を返すツール（呼び出しで走行が終わる）。 */
const SUBAGENT_HANDBACK_TOOL = "SubagentHandback";

/** message の生成完了を示す stop_reason（これ以外は「続きがある」か「不明」）。 */
const TERMINAL_STOP_REASONS: ReadonlySet<string> = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);
/** 続きのブロック/ターンが確定している stop_reason（text のみ行でも最終レポートではない）。 */
const CONTINUING_STOP_REASONS: ReadonlySet<string> = new Set(["tool_use", "pause_turn"]);

/**
 * message 行の「最終レポートらしさ」を返す:
 *   final=true  = text のみの assistant 行（サブエージェントはこの形で停止する）、または
 *                 `SubagentHandback` だけを呼ぶ assistant 行（2.1.302+ の停止形。暫定形で、
 *                 呼び出し側が tool_result の成功を見て確定形にする）
 *   final=false = それ以外の message 行（user 行・tool_use を含む assistant 行・
 *                 生成途中の thinking のみの assistant 行・stop_reason が「続きあり」の text 行）
 *   null        = message を持たない行（summary 等。判定を変えない）
 * final のまま transcript が静止していればエージェントは停止済み。再開注入
 * （task-notification / SendMessage）は user 行として届き false へ倒れるため、
 * 再開直後の長考中を「最終レポート済み」と誤認しない。
 * claude は content ブロックを 1 行ずつ書く（実データ: サブエージェント側 assistant 2.4 万行中
 * 複数ブロックは 1 行、main 側 4.0 万行中 0）。
 * thinking ブロックの行は後続の text/tool_use をまだ生成中の印（最終行になるのは中断時だけ）
 * なので final=false。text 行の stop_reason は:
 *   - 終端（end_turn 等）→ definite（生成完了確定。確定形の猶予）
 *   - tool_use / pause_turn → 続きの tool_use/ターンが確定 → final=false（message 途中の text 行を
 *     main 側 writer はこの形で書く: main transcript で 3,685 行、サブエージェント側は 10 行。
 *     99.9% が同一 message の tool_use 行に続かれ、最終行になった例は両側とも 0）
 *   - null / 欠落 / 未知 → 暫定（サブエージェント側 writer は message 途中の text 行を null で
 *     書く（無音の最長は実測 135s、>120s は 0.4%）。一方で null のまま書かれた最終レポートも
 *     版を問わず 6〜30%（全体 11.7%）あり判別不能）→ 呼び出し側が長い猶予で扱う
 */
function messageShape(obj: TranscriptRecord, content: unknown): MessageShape | null {
  const message = obj["message"];
  if (typeof message !== "object" || message === null) return null;
  const rec = message as Record<string, unknown>;
  if (content === undefined || content === null) return null;
  if (rec["role"] !== "assistant") {
    return { final: false, definite: false, apiError: false, model: null, effort: null, handbackToolUseId: null };
  }
  const model = executionModel(rec["model"]);
  const effort = model === null ? null : executionEffort(obj["effort"]);
  const notFinal: MessageShape = {
    final: false, definite: false, apiError: false, model, effort, handbackToolUseId: null,
  };
  const apiError = obj["isApiErrorMessage"] === true;
  const stopReason = typeof rec["stop_reason"] === "string" ? rec["stop_reason"] : null;
  if (stopReason !== null && CONTINUING_STOP_REASONS.has(stopReason)) return notFinal;
  const definite = stopReason !== null && TERMINAL_STOP_REASONS.has(stopReason);
  if (typeof content === "string") {
    return { final: true, definite, apiError, model, effort, handbackToolUseId: null };
  }
  if (!Array.isArray(content)) return null;
  const blocks = content.map((block) =>
    typeof block === "object" && block !== null ? block as Record<string, unknown> : {});
  const toolUses = blocks.filter((block) => block["type"] === "tool_use");
  if (toolUses.length > 0) {
    // 最終報告ツールだけを呼ぶ行は最終報告の暫定形（結果の成功を見て確定形にする）。
    // stop_reason は実物で null（"tool_use" でも同じ扱い: 呼び出しで走行が終わる）。
    const handback = toolUses.length === 1 && toolUses[0]!["name"] === SUBAGENT_HANDBACK_TOOL
      && typeof toolUses[0]!["id"] === "string"
      ? toolUses[0]!["id"]
      : null;
    if (handback === null) return notFinal;
    return { final: true, definite: false, apiError: false, model, effort, handbackToolUseId: handback };
  }
  const thinkingOnly = blocks.length > 0
    && blocks.every((block) => block["type"] === "thinking" || block["type"] === "redacted_thinking");
  if (thinkingOnly) return notFinal;
  return { final: true, definite, apiError, model, effort, handbackToolUseId: null };
}

/**
 * `SubagentHandback` の tool_result 行なら、報告が届いたか（true = 成功 / false = 失敗）を返す。
 * それ以外の行は null。実物（2.1.303）の成功結果は `{"success":true,"message":"Report delivered to
 * your caller."}`。is_error や success が true でない結果は「届かず続きがある」とみなす。
 */
function handbackOutcome(content: unknown, toolUseId: string): boolean | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const rec = block as Record<string, unknown>;
    if (rec["type"] !== "tool_result" || rec["tool_use_id"] !== toolUseId) continue;
    if (rec["is_error"] === true) return false;
    return /"success"\s*:\s*true/.test(toolResultPlainText(rec["content"]));
  }
  return null;
}

/**
 * assistant 行 `message.model` の値を実行モデルの slug として読む。
 * `<synthetic>` 等の `<` 始まり（ハーネス合成行の印）と空文字は実行モデルではないので null。
 */
function executionModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.startsWith("<") ? null : trimmed;
}

/**
 * assistant 行 top-level `effort` を工数の表示値として読む（`low` / `medium` / `high` / `xhigh` / `max`。
 * 2.1.296 の実 transcript で確認）。CLI が値を増やしても出せるよう許可リストにはせず、短い小文字の
 * 識別子だけを通す（それ以外は null）。
 */
function executionEffort(value: unknown): string | null {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,23}$/.test(value) ? value : null;
}

function latestActivitySummary(content: unknown): string | null {
  const activities = extractToolActivities(content);
  const latest = activities.at(-1);
  // 実行中の作業は一覧では 1 行に詰めて見せ、詳細では全体を読めるよう長めに残す（iOS 側で行数を制限する）。
  return latest === undefined ? null : truncateActivityLabel(formatActivityLabel(latest), 200);
}

function formatActivityLabel(activity: ToolActivity): string {
  switch (activity.name) {
    case "Bash":
      return `Bash: ${activity.command ?? activity.description ?? stripActivityPrefix(activity.label, activity.name)}`;
    case "Edit":
    case "MultiEdit":
      return `${activity.name} ${displayActivityTarget(activity)}`;
    case "Write":
    case "NotebookEdit":
      return `${activity.name} ${displayActivityTarget(activity)}`;
    case "Read":
      return `Read ${displayActivityTarget(activity)}`;
    case "TodoWrite":
      return "Todo更新";
    default: {
      const detail = displayActivityTarget(activity);
      return detail === activity.name ? activity.name : `${activity.name}: ${detail}`;
    }
  }
}

function displayActivityTarget(activity: ToolActivity): string {
  if (activity.file !== undefined && activity.file.length > 0) {
    const base = path.basename(activity.file);
    return base.length > 0 ? base : activity.file;
  }
  return stripActivityPrefix(activity.label, activity.name);
}

function stripActivityPrefix(label: string, fallback: string): string {
  const stripped = label
    .replace(/^(実行済み|編集済み|作成済み|既読|検索済み)\s*/, "")
    .replace(/^Todoを更新しました$/, "Todo更新")
    .trim();
  return stripped.length > 0 ? stripped : fallback;
}

/** subagent_node に載せる Bash command 全文の上限（巨大なヒアドキュメントで行が膨らまないように）。 */
const MAX_COMMAND_CHARS = 4_000;
/** Bash の観測に残すコマンドの上限（codex-exec-delegation の解析用）。 */
const MAX_RAW_COMMAND_CHARS = 16_000;

function clampCommand(command: string): string | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= MAX_COMMAND_CHARS ? trimmed : `${sliceWholeCodePoints(trimmed, MAX_COMMAND_CHARS - 1)}…`;
}

function truncateActivityLabel(label: string, limit = 60): string {
  return label.length <= limit ? label : `${sliceWholeCodePoints(label, limit - 1)}…`;
}

/**
 * 先頭 `end` code unit で切る。ただし絵文字等のサロゲートペアの途中なら 1 つ手前で切る
 * （孤立サロゲートが JSON に残ると iOS の JSONSerialization が行ごと復号に失敗し、ノードが出なくなる）。
 */
export function sliceWholeCodePoints(text: string, end: number): string {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  const last = text.charCodeAt(end - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

type TranscriptRecord = Record<string, unknown>;

function parseTranscriptRecord(line: string): TranscriptRecord | null {
  try {
    const record: unknown = JSON.parse(line);
    return typeof record === "object" && record !== null ? record as TranscriptRecord : null;
  } catch {
    // 壊れた行は無視し、次の行から追跡を続ける。
    return null;
  }
}

function messageContent(obj: TranscriptRecord): unknown {
  const message = obj["message"];
  if (typeof message === "object" && message !== null) {
    return (message as Record<string, unknown>)["content"];
  }
  return obj["content"];
}

function timestampMs(obj: TranscriptRecord): number | null {
  if (typeof obj["timestamp"] !== "string") return null;
  const ms = Date.parse(obj["timestamp"]);
  return Number.isFinite(ms) ? ms : null;
}

function mtimeMs(file: string): number {
  try {
    return Math.floor(fs.statSync(file).mtimeMs);
  } catch {
    return 0;
  }
}

/** プローブ前後で読んでいる記録が変わっていないかを確かめる。差し替えも更新とみなす。 */
function fileFingerprint(file: string): string | null {
  try {
    return statFingerprint(fs.statSync(file));
  } catch { return null; }
}

function statFingerprint(stat: fs.Stats | null): string | null {
  return stat === null ? null : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

function fallbackParent(depth: number): string | null {
  return depth <= 1 ? "root" : null;
}

/** プロセスプローブ用の execFile 差し替え口（テスト用）。 */
export type ProcessProbeExec = (
  cmd: string,
  args: string[],
  callback: (error: (Error & { code?: unknown }) | null, stdout: string) => void,
  signal?: AbortSignal,
) => void;

const defaultProbeExec: ProcessProbeExec = (cmd, args, callback, signal) => {
  probeExecFile(cmd, args, { timeout: 1_000, signal }, (error, stdout) => {
    callback(error as (Error & { code?: unknown }) | null, stdout ?? "");
  });
};

/**
 * セッションの claude プロセス生存を判定する。
 *   1) argv にセッション id を持つプロセスがいれば生存確定（Tailii が張る engine は
 *      `--session-id`/`--resume` で id を運ぶ）。
 *   2) argv 不一致でも bare CLI（argv に id なし）の可能性が残るため、transcript が
 *      staleMs 以内に更新されていれば「不明」（生存扱い）。
 *   3) argv 不一致 かつ transcript が staleMs 以上静止しているときだけ「死亡確定」。
 *      生きているのに静かなだけのセッションを誤判定しても、transcript が伸びれば
 *      sweep マークは破棄され running へ回復する。
 * プロセス名の照合（`lsof -c claude` 等）は使わない — macOS では CLI の comm が
 * バージョン文字列（例 "2.1.226"）になるなど環境・バージョンで壊れるため。
 * プローブ不能（pgrep 不在・タイムアウト等）は常に「不明」= 生存扱いへ倒す。
 */
export async function defaultProbeSessionAlive(
  sessionId: string,
  lastActivityMs: number | null,
  staleMs: number,
  exec: ProcessProbeExec = defaultProbeExec,
  signal?: AbortSignal,
): Promise<boolean | null> {
  const byArgv = await probeArgvAlive(sessionId, exec, signal);
  if (byArgv === true) return true;
  if (byArgv === null) return null;
  if (lastActivityMs === null) return null;
  return Date.now() - lastActivityMs >= staleMs ? false : null;
}

/** argv にセッション id を持つプロセスの有無。true / false / null(判定不能)。 */
function probeArgvAlive(sessionId: string, exec: ProcessProbeExec, signal?: AbortSignal): Promise<boolean | null> {
  return new Promise((resolve) => {
    exec("pgrep", ["-f", sessionId], (error, stdout) => {
      if (error === null) {
        resolve(stdout.trim().length > 0);
        return;
      }
      // exit 1 = 一致なし。それ以外（pgrep 不在・タイムアウト等）は判定不能。
      const code: unknown = error.code;
      resolve(code === 1 ? false : null);
    }, signal);
  });
}

function stableNodeKey(node: SubagentNode): string {
  return JSON.stringify([
    node.nodeId,
    node.toolUseId,
    node.parentNodeId ?? null,
    node.agentType,
    node.label,
    node.depth,
    node.status,
    node.currentActivity ?? null,
    node.ts,
    node.kind ?? null,
    node.model ?? null,
    node.effort ?? null,
    node.command ?? null,
    node.exitCode ?? null,
    node.startTs ?? null,
  ]);
}
