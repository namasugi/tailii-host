// chatTailController.ts
// tailii (TS host) — セッション連動の会話出力 tail 制御
// Swift 版 ChatTailController.swift の移植。
// セッションを開いた（session_reattach / session_start）タイミングで transcript を解決して
// tail し、生成された chat_output を engine チャネル（LineWriter）へ流す。新しいセッションを
// 開いたら前の tail を止めて切り替える。engine チャネル断で stop()。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LineWriter } from "../shared/lineWriter.js";
import { attachmentImagePaths, readImagePath, type ImageService } from "./imageService.js";
import { TranscriptTailer, type ClaudeTurnLifecycleEvent } from "./transcriptTailer.js";
import type { ClaudeHistoryWindowOptions } from "./claudeHistoryWindow.js";
import { McpSkillCatalog } from "./mcpSkillCatalog.js";
import type { SlashCommandInfo } from "../protocol.js";
import { SubagentTailer } from "./subagentTailer.js";
import {
  stopBackgroundCommandProcess,
  type BackgroundCommandStopHooks,
  type BackgroundCommandStopResult,
} from "./backgroundCommandStop.js";
import type { BackgroundStopRecords } from "./backgroundStopRecords.js";
import { CODEX_EXEC_NODE_PREFIX } from "./codexExecLinker.js";
import {
  readBackgroundOutput,
  readCodexExecTranscript,
  readCodexSubagentTranscript,
  readSubagentTranscript,
  type SubagentTranscriptResult,
} from "./subagentTranscript.js";
import {
  CodexRolloutTailer,
  type CodexTurnLifecycleEvent,
} from "../codex/codexRolloutTailer.js";
import { canonicalPath } from "../shared/paths.js";
import { claudeTranscriptDir, locateClaudeTranscript } from "../sessions/claudeTranscriptLocator.js";

/** tail 対象エージェント種別（claude=既定 / codex=Codex CLI / agy=Antigravity CLI）。 */
export type ChatAgent = "claude" | "codex" | "agy";

/** セッション連動で transcript を tail し chat_output を engine チャネルへ流す制御子。 */
export class ChatTailController {
  private readonly writer: LineWriter;
  private readonly tailer: TranscriptTailer;
  private readonly subagentTailer: SubagentTailer;
  /** 背景コマンドの停止（テストで差し替える）。 */
  private readonly stopProcess: (
    outputPath: string, hooks: BackgroundCommandStopHooks,
  ) => Promise<BackgroundCommandStopResult>;
  private readonly projectsRoot: string;
  /** チャット添付（user 発話の `@"path"` / Tailii upload path）のサムネ発行に使う。 */
  private readonly imageService: ImageService | null;
  /** subagent_node の送出可否を判断する negotiated protocol version。 */
  private readonly protocolVersion: () => number;
  /** 既定エージェント（open で明示指定が無いときのフォールバック）。 */
  private readonly agent: ChatAgent;
  /** 現在 open 中のセッションのエージェント（open 毎に確定。per-session 切替に対応）。 */
  private openAgent: ChatAgent;
  /** codex モードの rollout tailer（agent==="codex" のときのみ使用）。 */
  private readonly codexTailer: CodexRolloutTailer;

  private abortController: AbortController | null = null;
  private currentPump: Promise<void> | null = null;
  private currentSubagentPump: Promise<void> | null = null;
  /** 現在 tail 中の解決入力（usage 集計が同じ規則で対象 jsonl を解決するために保持）。 */
  private currentDir: string | null = null;
  private currentPreferred: string | null = null;
  private currentNewerThanMs: number | null = null;
  /** open 時点で解決できた tail 対象 jsonl（同一会話への張り直しスキップ判定に使う）。 */
  private currentResolvedPath: string | null = null;
  private mcpSkillCatalog: McpSkillCatalog | null = null;

  constructor(options: {
    writer: LineWriter;
    tailer: TranscriptTailer;
    subagentTailer?: SubagentTailer;
    projectsRoot: string;
    imageService?: ImageService | null;
    protocolVersion?: () => number;
    agent?: ChatAgent;
    codexTailer?: CodexRolloutTailer;
    onCodexTurnLifecycle?: (event: CodexTurnLifecycleEvent) => void;
    /** claude の transcript 由来ライフサイクル（中断マーカー）。hub が処理中状態の補完に使う。 */
    onClaudeTurnLifecycle?: (event: ClaudeTurnLifecycleEvent) => void;
    stopBackgroundCommandProcess?: (
      outputPath: string, hooks: BackgroundCommandStopHooks,
    ) => Promise<BackgroundCommandStopResult>;
    /** iPhone から止めた背景コマンドの記録（hub はファイルを渡す。tail を作り直しても残す）。 */
    backgroundStopRecords?: BackgroundStopRecords;
  }) {
    this.writer = options.writer;
    this.tailer = options.tailer;
    this.subagentTailer = options.subagentTailer
      ?? new SubagentTailer(options.backgroundStopRecords !== undefined ? { stopRecords: options.backgroundStopRecords } : {});
    this.stopProcess = options.stopBackgroundCommandProcess
      ?? ((outputPath, hooks) => stopBackgroundCommandProcess(outputPath, hooks));
    this.projectsRoot = options.projectsRoot;
    this.imageService = options.imageService ?? null;
    this.protocolVersion = options.protocolVersion ?? (() => 1);
    this.agent = options.agent ?? "claude";
    this.openAgent = this.agent;
    this.codexTailer =
      options.codexTailer ?? new CodexRolloutTailer({ tailIndefinitely: true, emitReplayDoneMarker: true });
    if (options.onCodexTurnLifecycle !== undefined) {
      this.codexTailer.setTurnLifecycleObserver(options.onCodexTurnLifecycle);
    }
    if (options.onClaudeTurnLifecycle !== undefined) {
      this.tailer.setTurnLifecycleObserver(options.onClaudeTurnLifecycle);
    }
  }

  /** ページ用の本文だけを有限再生する。サムネはページの切り出し後に同梱し、subagent_node の走査は起動しない。 */
  async readHistory(
    cwd: string, preferredSessionId: string | null, agent: ChatAgent, signal: AbortSignal,
    window?: ClaudeHistoryWindowOptions,
  ): Promise<void> {
    if (agent === "agy") throw new Error("Agy の履歴は ACP の購読から取得してください。");
    const stream = agent === "codex"
      ? this.codexTailer.streamHistory(cwd, preferredSessionId, signal)
      : this.tailer.streamHistory(
        claudeTranscriptDir(preferredSessionId, cwd, { projectsDir: this.projectsRoot }), preferredSessionId, signal, window,
      );
    try {
      for await (const message of stream) {
        signal.throwIfAborted();
        if (message.type === "question_prompt" || message.type === "question_dismiss") continue;
        // 完了は Promise で知らせる。Hub が完了印で先に stop して fd の close を待たないことを避ける。
        if (message.type === "chat_output" && message.streamId.startsWith("pc:history-")) continue;
        this.writer.write(message);
      }
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
    signal.throwIfAborted();
  }

  /** 全文取得要求向けに、現在の subagent transcript パスを解決する。 */
  subagentTranscriptPath(nodeId: string): string | null {
    return this.subagentTailer.jsonlPath(nodeId);
  }

  /** Hub からのオンデマンド要求に、現在 tail 中のノード全文を返す。 */
  subagentTranscript(nodeId: string, before?: number): SubagentTranscriptResult {
    if (this.openAgent === "codex" && this.currentDir !== null) {
      const rollout = this.codexTailer.resolve(this.currentDir, null, nodeId);
      return readCodexSubagentTranscript(rollout, before);
    }
    // Claude の Bash が `codex exec` で起動した Codex の実行（codex-exec-delegation）は、その記録を読む。
    if (nodeId.startsWith(CODEX_EXEC_NODE_PREFIX)) {
      return readCodexExecTranscript(this.subagentTailer.codexExecRolloutPath(nodeId), before);
    }
    const jsonl = this.subagentTranscriptPath(nodeId);
    if (jsonl !== null) return readSubagentTranscript(jsonl, before);
    // バックグラウンドコマンドは jsonl を持たないので、出力ファイルの末尾を返す。
    return readBackgroundOutput(this.subagentTailer.outputPath(nodeId));
  }

  /**
   * iPhone のバックグラウンドタスク一覧から背景コマンドを止める。止めたら tailer に記録し、
   * 以後そのコマンドを（停止による exit 143 等の失敗ではなく）完了として出す。
   */
  async stopBackgroundCommand(nodeId: string): Promise<BackgroundCommandStopResult> {
    if (this.openAgent === "codex" || this.openAgent === "agy") return { status: "not_found" };
    const outputPath = this.subagentTailer.outputPath(nodeId);
    // kill の起点になるパスなので、その taskId の出力ファイル（`…/tasks/<taskId>.output`）である
    // ことを確かめる（transcript 本文から拾ったパスがそれ以外を指していたら止めない）。
    if (outputPath === null || !isBackgroundOutputPathFor(nodeId, outputPath)) return { status: "not_found" };
    let marked = false;
    const result = await this.stopProcess(outputPath, {
      // CLI の完了通知（exit 143）は終了直後に書かれるので、SIGTERM の前に記録を入れておく
      // （後から入れると、その間だけ一覧に「失敗」が出る）。
      onSignal: (atMs) => { marked = this.subagentTailer.markUserStopped(nodeId, atMs); },
    });
    if (result.status === "failed" && marked) this.subagentTailer.unmarkUserStopped(nodeId);
    // もう動いていなかった（通知が来ないまま実行中に見えていた）ものも、利用者が止めた時点で
    // 片付ける（孤児判定の約 90 秒を待たない）。それより前に自分で失敗していた通知は失敗のまま。
    if (result.status === "not_running") this.subagentTailer.markUserStopped(nodeId, Date.now());
    return result;
  }

  /**
   * `cwd` からそのセッションの project dir を解決し、transcript tail を開始/切替する。
   * 同一会話（解決先 jsonl が同じ）への張り直しはスキップする。
   */
  open(
    cwd: string,
    preferredSessionId: string | null,
    newerThanMs: number | null = null,
    agent: ChatAgent = this.agent,
    api = false,
  ): void {
    if (!cwd) {
      ChatTailController.diag("open skipped: empty cwd");
      return;
    }
    this.openAgent = agent;
    if (agent === "agy") {
      this.stop();
      return;
    }
    if (agent === "codex") {
      this.openCodex(cwd, preferredSessionId, newerThanMs);
      return;
    }
    // claude はシンボリックリンクを解決した canonical パスで project slug を作る
    //（例 /tmp → /private/tmp）。tail も同じく解決してから slug 化する。
    const canonicalCwd = canonicalPath(cwd);
    // 記録上の cwd の slug に会話ログが無ければ、全 slug から会話 id で探す（会話中の `/cd` 等で移った会話,
    // session-workdir-change）。見つからなければ記録どおりの slug で出現を待つ。
    const dir = claudeTranscriptDir(preferredSessionId, cwd, { projectsDir: this.projectsRoot });
    const dirExists = fs.existsSync(dir);
    ChatTailController.diag(
      `open cwd=${cwd} preferred=${preferredSessionId ?? "nil"} dir=${dir} dirExists=${dirExists}`,
    );

    const resolvedNow = TranscriptTailer.resolveJsonl(dir, preferredSessionId, newerThanMs);
    if (resolvedNow !== null && this.currentPump !== null && resolvedNow === this.currentResolvedPath) {
      ChatTailController.diag(`open skipped: same conversation already tailing (${resolvedNow})`);
      return;
    }

    this.abortController?.abort();
    const ac = new AbortController();
    this.abortController = ac;
    this.currentDir = dir;
    this.currentPreferred = preferredSessionId;
    this.currentNewerThanMs = newerThanMs;
    this.currentResolvedPath = resolvedNow;
    // id が無い場合は同じ作業フォルダの別会話を tail しうるため、候補には使わない。
    const mcpSkillCatalog = preferredSessionId ? new McpSkillCatalog(preferredSessionId) : null;
    this.mcpSkillCatalog = mcpSkillCatalog;

    const { writer, tailer, subagentTailer, imageService, protocolVersion } = this;
    this.currentPump = (async () => {
      ChatTailController.diag(
        `tail task started for dir=${dir} newerThan=${newerThanMs === null ? "nil" : String(newerThanMs)}`,
      );
      // この tail で添付（att-）として image_available を発行済みの原本パス
      // （chat-image-dedupe）。添付で表示済みの画像を Claude が Read すると
      // read-<toolUseId> でも再発行され、iOS の imageId 冪等ガードを素通りして
      // 同一画像のサムネが2枚並ぶため、att- 由来のパスに限り read- 側を抑止する。
      // transcript 上は必ず user 行（att-）が Read（read-）より先に現れるため、
      // pump ローカルの集合で決定的に働く。
      // Read→Read の同一パスは抑止しない: 反復レンダリング（同名ファイルへ再出力→再 Read）
      // では内容が毎回変わり、初回 Read の id に発行を独占させると最新の Read カードに
      // 画像が付かず、初回アンカーがキャッシュ窓外の端末では1枚も表示されない
      // （chat-image-reread。Lab 会話の実障害）。各 Read の id で毎回発行する。
      const attachedImagePaths = new Set<string>();
      let count = 0;
      try {
        for await (const message of tailer.streamProjectDir(
          dir,
          preferredSessionId,
          newerThanMs,
          ac.signal,
          mcpSkillCatalog,
          { cwd: canonicalCwd, api },
        )) {
          if (ac.signal.aborted) {
            ChatTailController.diag(`tail cancelled (emitted ${count})`);
            break;
          }
          // AskUserQuestion のライフサイクルは hook relay（question_event → engine）が唯一の
          // ソース。Claude Code は設問が未回答の間 transcript に tool_use 行を書かない
          // （v2.1.206 実測）ため、tail に現れる question_prompt/question_dismiss は常に
          // 「回答済みの残骸」であり、履歴 replay や回答時 flush のたびに現行の設問シートを
          // 上書き・消灯してしまう（再オープン時にモーダルが一瞬出て消えるバグ）。転送しない。
          if (message.type === "question_prompt" || message.type === "question_dismiss") {
            continue;
          }
          count += 1;
          if (count <= 3 || count % 25 === 0) ChatTailController.diag(`emit chat_output #${count}`);
          try {
            writer.write(message);
            // user 発話中の添付画像（@"path" / Tailii upload path）は
            // サムネ（image_available）を後続で発行し、
            // iOS にインライン表示させる（chat-attachments）。id は決定的（att-<streamId>-<n>）。
            if (imageService !== null && message.type === "chat_output" && message.role === "user") {
              for (const available of await imageService.makeAttachmentsAvailable(message.text, message.streamId)) {
                if (ac.signal.aborted) break;
                attachedImagePaths.add(available.path);
                writer.write(available);
              }
            }
            // Read ツールで画像ファイルを読んだら、そのサムネ（image_available）を後続で発行し
            // iOS にインライン表示させる（既存 chat-attachments と同じ描画経路を再利用）。
            // id は tool_use id 由来で決定的（read-<id>）→ 再 tail/再オープンでも二重挿入されない。
            // 添付（att-）で発行済みのパスだけ再発行しない（同一画像のサムネ二重表示防止）。
            // 同一パスの再 Read はその Read の id で毎回発行する（chat-image-reread）。
            // 拒否 / 中断の札を付けた再送（tool-denial）は同じ tool_use の 2 通目なので、ここでは発行しない。
            if (imageService !== null && message.type === "tool_activity" && message.activity.denial === undefined) {
              const readPath = ChatTailController.readImagePath(message.activity);
              if (readPath !== null && !attachedImagePaths.has(readPath)) {
                const available = await imageService.makeAvailable(
                  readPath,
                  `read-${message.activity.id}`,
                );
                if (available !== null) writer.write(available);
              }
            }
          } catch (error) {
            ChatTailController.diag(`write failed at #${count}: ${String(error)}`);
            process.stderr.write(
              `[tailii-host engine] chat_output 書込失敗（tail 停止）: ${String(error)}\n`,
            );
            break;
          }
        }
      } finally {
        ChatTailController.diag(`tail stream ended (emitted ${count})`);
      }
    })();

    this.currentSubagentPump = (async () => {
      try {
        for await (const message of subagentTailer.streamProjectDir(
          dir,
          preferredSessionId,
          newerThanMs,
          ac.signal,
        )) {
          if (ac.signal.aborted) break;
          if (protocolVersion() < 2) continue;
          try {
            writer.write(message);
          } catch (error) {
            ChatTailController.diag(`subagent_node 書込失敗: ${String(error)}`);
            process.stderr.write(
              `[tailii-host engine] subagent_node 書込失敗（tail 停止）: ${String(error)}\n`,
            );
            break;
          }
        }
      } finally {
        ChatTailController.diag("subagent tail stream ended");
      }
    })();
  }

  /**
   * codex モードの tail 開始/切替。Claude の slug/subagent transcript 監視は使わず、
   * cwd から rollout を解決して chat_output を流す。Codex sub-agent の進捗は App Server の
   * collabAgentToolCall を CodexNativeTurnController が subagent_node へ変換する。
   */
  private openCodex(
    cwd: string,
    preferredSessionId: string | null,
    newerThanMs: number | null,
  ): void {
    const resolvedNow = this.codexTailer.resolve(cwd, newerThanMs, preferredSessionId);
    if (resolvedNow !== null && this.currentPump !== null && resolvedNow === this.currentResolvedPath) {
      ChatTailController.diag(`openCodex skipped: same rollout already tailing (${resolvedNow})`);
      return;
    }

    this.abortController?.abort();
    const ac = new AbortController();
    this.abortController = ac;
    this.currentDir = cwd;
    this.currentPreferred = preferredSessionId;
    this.currentNewerThanMs = newerThanMs;
    this.currentResolvedPath = resolvedNow;
    this.currentSubagentPump = null;

    const { writer, codexTailer, imageService } = this;
    ChatTailController.diag(
      `openCodex cwd=${cwd} preferred=${preferredSessionId ?? "nil"} newerThan=${newerThanMs === null ? "nil" : String(newerThanMs)} resolved=${resolvedNow ?? "nil"}`,
    );
    this.currentPump = (async () => {
      let count = 0;
      const attachedImagePaths = new Set<string>();
      try {
        for await (const message of codexTailer.streamForCwd(
          cwd,
          newerThanMs,
          ac.signal,
          preferredSessionId,
        )) {
          if (ac.signal.aborted) break;
          count += 1;
          if (count <= 3 || count % 25 === 0) ChatTailController.diag(`emit codex chat_output #${count}`);
          try {
            writer.write(message);
            // Codex の履歴/rollout fallback も元の user 発話に紐づく添付サムネを送る。
            if (imageService !== null && message.type === "chat_output" && message.role === "user") {
              for (const available of await imageService.makeAttachmentsAvailable(message.text, message.streamId)) {
                if (ac.signal.aborted) break;
                attachedImagePaths.add(available.path);
                writer.write(available);
              }
            }
            if (imageService !== null && message.type === "tool_activity") {
              const imagePath = readImagePath(message.activity);
              if (imagePath !== null && !attachedImagePaths.has(imagePath)) {
                const available = await imageService.makeAvailable(imagePath, `read-${message.activity.id}`);
                if (available !== null && !ac.signal.aborted) writer.write(available);
              }
            }
          } catch (error) {
            ChatTailController.diag(`codex write failed at #${count}: ${String(error)}`);
            break;
          }
        }
      } finally {
        ChatTailController.diag(`codex tail stream ended (emitted ${count})`);
      }
    })();
  }

  /**
   * user 発話テキストから添付「画像」ファイルの絶対パスを抽出する（chat-attachments, TESTABLE）。
   * `@"/path with space.png"`（引用形式）、`@/path/to/file.png`（非引用）に加え、
   * iOS の添付チップが本文へ合成する裸の `~/.tailii/uploads/<name>` も対象にする。
   * 裸パスは Tailii 管理配下に限定し、通常本文の任意の画像パスを添付と誤認しない。
   */
  static attachmentImagePaths(text: string): string[] {
    return attachmentImagePaths(text);
  }

  /**
   * Read ツールの tool_activity が「画像ファイル」を対象にしているとき、その絶対パスを返す
   * （chat-inline-read-image, TESTABLE）。Read 以外・パス無し・非画像拡張子は null。
   */
  static readImagePath(activity: { name: string; file?: string }): string | null {
    return readImagePath(activity);
  }

  /** 現在 tail 中の会話 jsonl の絶対パスを解決して返す（usage 集計用）。未開始・未出現は null。 */
  currentTranscriptPath(): string | null {
    if (this.currentDir === null) return null;
    // codex / agy の usage 集計は claude 用パーサと非互換のため対象外（null）。open 中の agent で判定。
    if (this.openAgent === "codex" || this.openAgent === "agy") return null;
    const resolved = TranscriptTailer.resolveJsonl(this.currentDir, this.currentPreferred, this.currentNewerThanMs);
    if (resolved !== null || this.currentPreferred === null) return resolved;
    // 開いた後に会話ログが別の slug へ移った（`/cd` 等, session-workdir-change）。会話 id で探し直す。
    return locateClaudeTranscript(this.currentPreferred, null, { projectsDir: this.projectsRoot })?.path ?? null;
  }

  /**
   * 現在 tail 中の codex rollout の絶対パス（usage 集計用, codex-input）。
   * codex で tail 中かつ rollout 解決済みのときのみ返す。それ以外（claude/未解決）は null。
   */
  currentCodexRolloutPath(): string | null {
    if (this.openAgent !== "codex") return null;
    return this.currentResolvedPath;
  }

  /**
   * 現在 open 中の tail エージェント種別（usage/status の分岐用）。
   *
   * usage_request は「rollout が解決済みか」ではなく「開いている会話が codex か」で分岐する必要がある。
   * codex 会話で rollout 未解決のときに claude 分岐へ落ちると、Claude の OAuth プラン使用量
   * （＝Claude の状態）が codex 会話に表示されてしまうため（2026-07-07 ユーザー指摘）。
   */
  currentAgent(): ChatAgent {
    return this.openAgent;
  }

  /**
   * kill された tmux セッションのメタから、その会話を tail 中なら tail を停止する。
   *
   * tail を生かしたままだと、次の再オープン（session_start）の `open()` が
   * 「同一会話を tail 中」としてスキップして履歴を再生しない。kill 後の再オープンは
   * tmux 名が変わり得る（生存別名 → `cs-<id>`）ためクライアントのキャッシュも外れ、
   * 何も表示されなくなる。kill の全経路（session_kill / idle reaper / 処理完了時 kill）
   * から呼ぶこと。
   */
  stopIfSession(meta: { cwd: string; agent?: ChatAgent; claudeSessionId?: string } | null): void {
    if (meta === null || this.currentPump === null) return;
    if (this.openAgent === "agy") return;
    if (this.openAgent === "codex") {
      // codex は会話 id 束縛を持たないため cwd 一致で判定する（openCodex の解決単位）。
      if (meta.agent === "codex" && meta.cwd === this.currentDir) {
        ChatTailController.diag(`stopIfSession: codex tail 停止 cwd=${meta.cwd}`);
        this.stop();
      }
      return;
    }
    if (meta.claudeSessionId !== undefined && meta.claudeSessionId === this.currentPreferred) {
      ChatTailController.diag(`stopIfSession: claude tail 停止 claudeSessionId=${meta.claudeSessionId}`);
      this.stop();
    }
  }

  /** いま tail している Claude 会話の MCP スキル候補。 */
  mcpSkills(): readonly SlashCommandInfo[] {
    return this.openAgent === "claude" ? this.mcpSkillCatalog?.commands() ?? [] : [];
  }

  /** tail を停止する（engine チャネル断）。 */
  stop(): void {
    this.abortController?.abort();
    this.abortController = null;
    this.currentPump = null;
    this.currentSubagentPump = null;
    this.currentDir = null;
    this.currentPreferred = null;
    this.currentNewerThanMs = null;
    this.currentResolvedPath = null;
    this.mcpSkillCatalog = null;
  }

  /** 診断ログ（`~/.tailii/engine-tail.log` に追記）。失敗は握り潰す。 */
  static diag(message: string): void {
    try {
      const dir = path.join(os.homedir(), ".tailii");
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "engine-tail.log"), `[${new Date().toISOString()}] ${message}\n`);
    } catch {
      // 診断ログの失敗は無視。
    }
  }
}

/** その taskId の背景コマンドの出力ファイル（`…/tasks/<taskId>.output`）か。 */
export function isBackgroundOutputPathFor(taskId: string, outputPath: string): boolean {
  return path.isAbsolute(outputPath)
    && path.basename(outputPath) === `${taskId}.output`
    && path.basename(path.dirname(outputPath)) === "tasks";
}
