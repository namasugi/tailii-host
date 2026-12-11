// panePreviewPump.ts
// tailii (TS host) — foreground tmux pane のライブプレビュー配信。

import type { LineWriter } from "../shared/lineWriter.js";
import { ENTER_TO_CONFIRM, ENTER_TO_SELECT } from "../shared/claudeDialogFooter.js";
import { parsePermissionMode } from "../shared/permissionMode.js";
import { parseUsageLimitWait, sameUsageLimitWait, type UsageLimitWaitState } from "../shared/usageLimitWait.js";
import {
  extractInputBoxSuggestion, inputResidueExcerpt, type ClaudeInputPreview,
  screenShowsDraftBlockedDialog, screenInLoginFlow, screenShowsApprovalDialog, screenShowsCancellableChoice, screenShowsConfirmDialogFooter,
  screenShowsPersonOnlyApproval, stripSgr,
} from "../backend/tmux.js";
import { PROTOCOL_V2 } from "../protocol.js";
import { abortableSleep } from "../shared/sleep.js";
import { performance } from "node:perf_hooks";
import { periodicWorkLimiter, restAfterWorkMs, type KeyedLimiter, type LoadShedPriority } from "../shared/loadShed.js";

export type PanePreviewCapture = (session: string) => Promise<string>;
export type PanePreviewMode = "claude_status" | "codex_terminal";

export interface PanePreviewPumpOptions {
  writer: LineWriter;
  capture: PanePreviewCapture;
  /**
   * pane capture のポーリング間隔（ms）。既定 250ms。
   * 関数を渡すと毎周期評価する（前面購読あり=250ms / 一覧 watch のみ=低頻度、の動的切替用）。
   */
  pollIntervalMs?: number | (() => number);
  /** 定期取得の共有枠。既定はプロセス全体で同時 2 件。 */
  limiter?: KeyedLimiter;
  /** 待機中も再評価する優先度。前面購読の追加・解除に追随する。 */
  priority?: () => LoadShedPriority;
  /** 変化停止後に inactive を送るまでの閾値（ms）。既定 2.5s。 */
  quietThresholdMs?: number;
  /** negotiated protocol version。未指定は v2。 */
  protocolVersion?: () => number;
  /**
   * Claude TUI の permission mode が変わったとき（と pump 開始後の初回判定時）に呼ばれる。
   * tmux 側の Shift+Tab 切替をクライアント表示へ反映するための通知で、
   * claude_status モードのときだけ判定する（codex に permission mode は無い）。
   */
  onPermissionMode?: (mode: string) => void;
  /**
   * 使用量制限の自動再開待ち（Claude Code 2.1.234〜のフッター行）の遷移通知（usage-limit-wait）。
   * claude_status モードのときだけ判定し、状態が変わったフレームでだけ呼ぶ（null = 待機表示なし）。
   */
  onUsageLimitWait?: (state: UsageLimitWaitState | null) => void;
  /** 診断ログ（選択ダイアログフレームの emit 遷移など。既定は無効）。 */
  log?: (message: string) => void;
  /**
   * プロンプト提案と残留通知用の viewport ANSI キャプチャ（省略時はどちらも配信しない）。
   * claude_status モードのときだけ `suggestionIntervalMs` 間隔で呼び、薄字(faint)の提案文を
   * 抽出して変化時に `input_suggestion` を流す（prompt-suggestion-chip）。
   */
  captureInputPreview?: (session: string) => Promise<ClaudeInputPreview>;
  /** 提案抽出のポーリング間隔（ms）。既定 1000ms（提案はターン間 idle 時のみ現れるため低頻度で足りる）。 */
  suggestionIntervalMs?: number;
  /**
   * 会話が待機中（処理中でない）か（input-residue）。真の間だけ、入力欄に残った実テキストを
   * `input_residue` で知らせる（処理中の打ち込みは CLI のキューへ入る通常操作なので知らせない）。
   * 省略時は知らせない。判定は提案抽出と同じ ANSI キャプチャで行う（追加の capture は無い）。
   */
  isIdle?: () => boolean;
  /** 入力欄の実テキストがこの時間変わらず残ったら知らせる（ms）。既定 3000ms（打鍵中を拾わない）。 */
  residueStableMs?: number;
  /**
   * 初回 capture を送るかの判定（emitInitial=false のとき）。静止した入力待ちダイアログ
   * （選択 / /login）で始まる pane は、変化しないため従来の「初回は黙って基準保持」だと
   * 会話を開き直しても転写カードが出ない（2026-08-25 実障害）。
   */
  emitInitialIf?: (text: string) => boolean;
  /** 同じ会話で PermissionRequest が iPhone の承認を待っているか。 */
  hasPermissionRequest?: (session: string) => boolean;
  /**
   * 静止していても消灯しないフレームの判定（claude_status のみ）。端末側で上へスクロールされた
   * 処理中の Claude はスピナーが画面外に出て画面が動かなくなるため、静止を処理の終わりと
   * 読まない（scroll-pill）。保持中は直前のフレームを 1 秒おきに送り直す。
   */
  holdActiveIf?: (text: string) => boolean;
  /**
   * 端末側で上へスクロールされた画面を最新位置へ戻す（jump-to-latest, claude_status のみ）。
   * `armJumpToLatest()`（iPhone が会話を開いたとき）の後の最初のフレームで `jumpToLatestIf` が
   * 真なら送る。戻ったら（案内が消えたら）終わり。戻らなければ 5 秒おきに 3 回まで。最初のフレームで
   * 案内が無ければ何もしない。いずれも次に開くまで送らない（Mac 側での読み返しを奪わない）。
   */
  jumpToLatest?: (session: string) => Promise<void>;
  jumpToLatestIf?: (text: string) => boolean;
}

/** tmux pane の画面内容が変化したときだけ pane_preview を流す。 */
export class PanePreviewPump {
  private readonly writer: LineWriter;
  private readonly capture: PanePreviewCapture;
  private readonly pollIntervalMs: () => number;
  private readonly limiter: KeyedLimiter;
  private readonly priority: () => LoadShedPriority;
  private readonly quietThresholdMs: number;
  private readonly protocolVersion: () => number;
  private abortController: AbortController | null = null;
  private restAbort: AbortController | null = null;
  private refreshRequested = false;
  private task: Promise<void> | null = null;
  private seq = 0;
  private lastText: string | null = null;
  /** 直前に送ったフレームで、ツール承認の転写を抑えたか（フックの待ちの始まり・終わりを見分ける）。 */
  private lastSuppressed = false;
  private lastChangeAt = 0;
  private lastEmitAt = 0;
  private pendingText: string | null = null;
  private hasEmitted = false;
  private active = false;
  private inactiveSent = false;
  private session: string | null = null;
  private mode: PanePreviewMode = "claude_status";
  private readonly onPermissionMode: ((mode: string) => void) | null;
  private readonly onUsageLimitWait: ((state: UsageLimitWaitState | null) => void) | null;
  private lastUsageLimitWait: UsageLimitWaitState | null = null;
  private readonly log: ((message: string) => void) | null;
  private readonly emitInitialIf: ((text: string) => boolean) | null;
  private readonly hasPermissionRequest: ((session: string) => boolean) | undefined;
  private readonly holdActiveIf: ((text: string) => boolean) | null;
  private readonly jumpToLatest: ((session: string) => Promise<void>) | null;
  private readonly jumpToLatestIf: ((text: string) => boolean) | null;
  /** iPhone が会話を開いてから、最新位置へ戻す判定をまだ終えていないか。 */
  private jumpArmed = false;
  private lastJumpAt = 0;
  /** 今回の準備で送った回数。 */
  private jumpAttempts = 0;
  private readonly captureInputPreview: ((session: string) => Promise<ClaudeInputPreview>) | null;
  private readonly suggestionIntervalMs: number;
  /** 直近に配信した提案文（null=未配信・"" =提案なし）。変化時だけ流す。 */
  private lastSuggestion: string | null = null;
  private readonly isIdle: (() => boolean) | null;
  private readonly residueStableMs: number;
  /** 直近に配信した残留テキスト（null=未配信・"" =残留なし）。変化時だけ流す（input-residue）。 */
  private lastResidue: string | null = null;
  /** 静止判定中の残留テキストと、その値になった時刻。 */
  private residueCandidate = "";
  private residueSince = 0;
  private residueGeneration = 0;
  private lastSuggestionAt = 0;
  private lastPermissionMode: string | null = null;
  private lastEmittedDialog = false;
  private emitInitial = false;
  private static readonly minEmitIntervalMs = 500;
  /**
   * 静止中も処理中とみなすフレーム（`holdActiveIf`）を送り直す間隔。iOS の完了触覚の取り消し猶予
   * （1.5 秒）に収まるよう 1 秒（前面購読の 250ms 周期と合わせて最大 1.25 秒で点き直す）。
   */
  private static readonly holdResendIntervalMs = 1000;
  /** 最新位置へ戻すキーを送る最小間隔と、戻らないときに諦めるまでの回数（jump-to-latest）。 */
  private static readonly jumpIntervalMs = 5000;
  private static readonly maxJumpAttempts = 3;

  constructor(options: PanePreviewPumpOptions) {
    this.writer = options.writer;
    this.capture = options.capture;
    const pollIntervalMs = options.pollIntervalMs ?? 250;
    this.pollIntervalMs = typeof pollIntervalMs === "function" ? pollIntervalMs : () => pollIntervalMs;
    this.limiter = options.limiter ?? periodicWorkLimiter;
    this.priority = options.priority ?? (() => "foreground");
    this.quietThresholdMs = options.quietThresholdMs ?? 2500;
    this.protocolVersion = options.protocolVersion ?? (() => PROTOCOL_V2);
    this.onPermissionMode = options.onPermissionMode ?? null;
    this.onUsageLimitWait = options.onUsageLimitWait ?? null;
    this.log = options.log ?? null;
    this.emitInitialIf = options.emitInitialIf ?? null;
    this.hasPermissionRequest = options.hasPermissionRequest;
    this.holdActiveIf = options.holdActiveIf ?? null;
    this.jumpToLatest = options.jumpToLatest ?? null;
    this.jumpToLatestIf = options.jumpToLatestIf ?? null;
    this.captureInputPreview = options.captureInputPreview ?? null;
    this.suggestionIntervalMs = options.suggestionIntervalMs ?? 1000;
    this.isIdle = options.isIdle ?? null;
    this.residueStableMs = options.residueStableMs ?? 3000;
  }

  /**
   * 直近フレームを再送する（前面購読者の（再）参加時）。pump が動いていても pane が静止して
   * いれば変化フレームは出ないため、入力待ちダイアログの転写が開き直しで出ない。
   * 送るのは `emitInitialIf` が真のフレームだけ（静止 pane の古い status 行で誤点灯しない）。
   */
  resendLastIfInteractive(): void {
    // 入力欄に残った文字（input-residue）は変化時だけ流すので、後から加わった前面購読者（再接続した
    // engine・別端末）には届かない。解消も含めて参加のたびに知らせ直す。
    const session = this.session;
    if (session !== null && this.lastResidue !== null) {
      if (this.lastResidue !== "" && this.isIdle?.() === false && !screenShowsDraftBlockedDialog(this.lastText)) this.invalidateResidue();
      else this.emitResidue(session, this.lastResidue);
    }
    const text = this.lastText;
    if (session === null || text === null || this.emitInitialIf === null) return;
    if (!this.emitInitialIf(text)) return;
    this.lastChangeAt = Date.now();
    this.inactiveSent = false;
    this.emitActive(session, text, Date.now(), this.mode);
  }

  /**
   * 対象セッションの preview を開始/切替する。同一セッションの二重 start は無視する。
   * emitInitial=true は初回 capture も active フレームとして送る（処理中会話を一覧 watch で
   * 開いた直後、pane が静止していてもカードを空にしないため）。
   */
  start(
    session: string,
    mode: PanePreviewMode = "claude_status",
    opts?: { emitInitial?: boolean },
  ): void {
    if (this.session === session && this.mode === mode && this.task !== null) return;
    this.stop();
    this.refreshRequested = false;
    this.session = session;
    this.mode = mode;
    this.emitInitial = opts?.emitInitial ?? false;
    this.lastPermissionMode = null;
    this.lastText = null;
    this.lastSuppressed = false;
    this.lastChangeAt = 0;
    this.lastEmitAt = 0;
    this.pendingText = null;
    this.hasEmitted = false;
    this.active = false;
    this.inactiveSent = false;
    this.lastSuggestion = null;
    this.lastSuggestionAt = 0;
    this.resetResidue();
    this.jumpArmed = false;
    this.lastJumpAt = 0;
    this.jumpAttempts = 0;
    const ac = new AbortController();
    this.abortController = ac;
    this.task = this.run(session, mode, ac.signal);
    this.task.catch(() => {});
  }

  /** preview を停止する。active 中なら UI 側の表示を消すため inactive を一度だけ流す。 */
  stop(): void {
    this.abortController?.abort();
    this.restAbort?.abort();
    this.abortController = null;
    this.task = null;
    if (this.session !== null && this.active && !this.inactiveSent) {
      this.emit(this.session, false, "");
    }
    // 提案チップを残さないよう、離脱時に提案があればクリアを一度流す。
    if (this.session !== null && this.lastSuggestion !== null && this.lastSuggestion !== "") {
      this.emitSuggestion(this.session, "");
    }
    this.lastSuggestion = null;
    this.lastSuggestionAt = 0;
    // 残留の表示も離脱時に消す（前面でなくなった会話のバナーを残さない）。
    if (this.session !== null && this.lastResidue !== null && this.lastResidue !== "") {
      this.emitResidue(this.session, "");
    }
    this.resetResidue();
    this.session = null;
    this.mode = "claude_status";
    this.emitInitial = false;
    this.lastPermissionMode = null;
    this.lastText = null;
    this.lastSuppressed = false;
    this.lastChangeAt = 0;
    this.lastEmitAt = 0;
    this.pendingText = null;
    this.hasEmitted = false;
    this.active = false;
    this.inactiveSent = false;
  }

  /** 前面購読が付いた。休止中なら起こし、取得中なら完了直後に次の取得へ進む。 */
  requestRefresh(): void {
    this.refreshRequested = true;
    this.limiter.prioritiesChanged();
    this.restAbort?.abort();
  }

  /** 発話の注入を始める前にバナーを解消し、開始前に撮り始めた表示も残留判定には使わない。 */
  invalidateResidue(): void {
    this.residueGeneration += 1;
    this.residueCandidate = "";
    this.residueSince = 0;
    const session = this.session;
    if (session !== null && this.lastResidue !== null && this.lastResidue !== "") {
      this.lastResidue = "";
      this.emitResidue(session, "");
    }
  }

  private async run(session: string, mode: PanePreviewMode, signal: AbortSignal): Promise<void> {
    // pane 消滅（reaper kill 等）後も購読が残る間はポーリングが失敗し続けるため、
    // 連続失敗は初回と約1分ごとだけログする（250ms 間隔の連打でログを埋めない）。
    let consecutiveFailures = 0;
    while (!signal.aborted) {
      this.refreshRequested = false;
      // 順番待ちは作業時間に含めない。通常 capture と ANSI capture の実作業を合算する。
      let workMs = 0;
      const capture = <T>(read: (session: string) => Promise<T>): Promise<T> => this.limiter.run(
        `preview:${session}`, this.priority, async () => {
          const startedAt = performance.now();
          try { return await read(session); }
          finally { workMs += Math.max(0, performance.now() - startedAt); }
        }, signal,
      );
      let text: string | null = null;
      try {
        text = await capture(this.capture);
        if (signal.aborted) return;
        consecutiveFailures = 0;
      } catch (error) {
        if (signal.aborted) return;
        consecutiveFailures += 1;
        if (consecutiveFailures === 1 || consecutiveFailures % 240 === 0) {
          process.stderr.write(
            `[tailii-host engine] pane_preview capture 失敗` +
              (consecutiveFailures > 1 ? `（連続${consecutiveFailures}回目）` : "") +
              `: ${String(error)}\n`,
          );
        }
      }

      if (text !== null && mode === "claude_status" && this.onPermissionMode !== null) {
        // ダイアログ表示中は null（判定不能）になるため、直前の確定値を保持して揺れを抑える。
        const permissionMode = parsePermissionMode(text);
        if (permissionMode !== null && permissionMode !== this.lastPermissionMode) {
          this.lastPermissionMode = permissionMode;
          this.onPermissionMode(permissionMode);
        }
      }
      if (text !== null && mode === "claude_status" && this.onUsageLimitWait !== null) {
        // 使用量制限の待機フッター（usage-limit-wait）。遷移したフレームでだけ通知する。
        const wait = parseUsageLimitWait(text);
        if (!sameUsageLimitWait(wait, this.lastUsageLimitWait)) {
          this.lastUsageLimitWait = wait;
          this.onUsageLimitWait(wait);
        }
      }
      // 遷移通知の中で見張りが解除され、pump 自身が stop されることもある。
      if (signal.aborted) return;

      const now = Date.now();
      if (text !== null && mode === "claude_status") this.maybeJumpToLatest(session, text, now);
      if (text !== null && this.suppressesApproval(session, text, mode) !== this.lastSuppressed) {
        // フックの待ちが始まった・終わった。間引きを待たずに出し直す（始まり: 転写済みのカードを閉じる /
        // 終わり: 画面が静止したままでも転写を戻す）。`lastText` は画面そのものを持ち、差し替えは送るときに決める。
        this.lastText = text;
        this.lastChangeAt = now;
        this.inactiveSent = false;
        this.emitActive(session, text, now, mode);
      }
      if (text !== null && text !== this.lastText) {
        if (this.lastText === null) {
          this.lastText = text;
          // Claude は従来どおり初回を基準フレームとして黙って保持する。
          // Codex は接続時点ですでに turn が進行中の場合があるため、初回 capture も送り、
          // iOS 側で現在の処理中ステータスだけを抽出する。
          // emitInitial 指定時（処理中会話の watch 開始）は Claude も初回から送る。
          const interactive = this.emitInitialIf !== null && this.emitInitialIf(text);
          if ((mode === "codex_terminal" || this.emitInitial || interactive) && text.trim().length > 0) {
            this.lastChangeAt = now;
            this.inactiveSent = false;
            this.queueActive(session, text, now, mode);
          }
        } else {
          this.lastText = text;
          this.lastChangeAt = now;
          this.inactiveSent = false;
          this.queueActive(session, text, now, mode);
        }
      }

      if (
        this.pendingText !== null &&
        now - this.lastEmitAt >= PanePreviewPump.minEmitIntervalMs
      ) {
        this.emitActive(session, this.pendingText, now, mode);
      } else if (
        mode !== "codex_terminal" &&
        this.active &&
        !this.inactiveSent &&
        this.hasEmitted &&
        this.lastChangeAt > 0 &&
        now - this.lastChangeAt >= this.quietThresholdMs
      ) {
        if (this.lastText !== null && this.holdActiveIf !== null && this.holdActiveIf(this.lastText)) {
          // 静止していても処理中（scroll-pill）。消灯せず、直前のフレームを間隔を空けて送り直す:
          // iOS は確定応答（assistant eof）で表示を消すため、画面が動かないままだと次の変化まで
          // 点かない。
          if (now - this.lastEmitAt >= PanePreviewPump.holdResendIntervalMs) {
            this.emitActive(session, this.lastText, now, mode);
          }
        } else {
          this.emit(session, false, "");
          this.inactiveSent = true;
          this.active = false;
        }
      }

      // プロンプト提案（薄字ゴースト）の抽出・配信（claude_status のみ・低頻度・変化時だけ）。
      if (
        mode === "claude_status" &&
        this.captureInputPreview !== null &&
        // 低頻度の見張り（制限待ち, usage-limit-wait）中は提案抽出を行わない（数時間の静止画面で毎周回
        // 2 回 capture しない）。
        this.pollIntervalMs() < 5000 &&
        now - this.lastSuggestionAt >= this.suggestionIntervalMs
      ) {
        this.lastSuggestionAt = now;
        try {
          const residueGeneration = this.residueGeneration;
          const { ansi, residueText } = await capture(this.captureInputPreview);
          if (signal.aborted) return;
          const suggestion = extractInputBoxSuggestion(ansi) ?? "";
          // 未配信（null）から「提案なし("")」への遷移は流さない（購読開始のたびの無駄打ちを避ける）。
          // 以降は変化時だけ流す。baseline は常に更新して後続の遷移検出を成立させる。
          const firstEmptyBaseline = this.lastSuggestion === null && suggestion === "";
          if (suggestion !== this.lastSuggestion && !firstEmptyBaseline) {
            this.emitSuggestion(session, suggestion);
          }
          this.lastSuggestion = suggestion;
          if (residueGeneration === this.residueGeneration) this.trackResidue(session, residueText, now, screenShowsDraftBlockedDialog(ansi));
        } catch {
          // capture 失敗は無視（次周期で再試行。提案は補助機能なので表に出さない）。
        }
      }

      if (this.refreshRequested || signal.aborted) continue;
      const rest = new AbortController();
      const stopRest = (): void => rest.abort();
      this.restAbort = rest;
      signal.addEventListener("abort", stopRest, { once: true });
      try {
        await abortableSleep(restAfterWorkMs(
          this.pollIntervalMs(), workMs, this.priority() === "foreground" ? 5_000 : 10_000,
        ), rest.signal);
      } finally {
        signal.removeEventListener("abort", stopRest);
        if (this.restAbort === rest) this.restAbort = null;
      }
    }
  }

  /** iPhone が会話を開いた。次のフレームで上へスクロールされていれば 1 回だけ最新位置へ戻す。 */
  armJumpToLatest(): void {
    if (this.jumpToLatest === null || this.jumpToLatestIf === null) return;
    this.jumpArmed = true;
    this.jumpAttempts = 0;
    this.lastJumpAt = 0;
  }

  private maybeJumpToLatest(session: string, text: string, now: number): void {
    if (!this.jumpArmed || this.jumpToLatest === null || this.jumpToLatestIf === null) return;
    // 案内が無い（最初から最新位置・戻せた）なら終わり。以後は次に開くまで送らない。
    if (!this.jumpToLatestIf(text) || this.jumpAttempts >= PanePreviewPump.maxJumpAttempts) {
      this.jumpArmed = false;
      return;
    }
    if (now - this.lastJumpAt < PanePreviewPump.jumpIntervalMs) return;
    this.lastJumpAt = now;
    this.jumpAttempts += 1;
    this.log?.(`audit jump-to-latest session=${session} attempt=${this.jumpAttempts}`);
    this.jumpToLatest(session).catch((error: unknown) => {
      this.log?.(`audit jump-to-latest-failed session=${session} error=${String(error)}`);
    });
  }

  /**
   * 入力欄に残った実テキスト（input-residue）を追う。待機中に同じ文字が `residueStableMs` 以上
   * 残ったら知らせ、消えた（送られた・消された・処理が始まった）らすぐ解消を流す。
   * 入力欄が見つからない・先頭がプロンプト記号でないフレーム（選択ダイアログ表示中など）は「残留なし」とみなす。
   */
  private trackResidue(session: string, residueText: string, now: number, waiting: boolean): void {
    if (this.isIdle === null && !waiting && this.lastResidue === null) return;
    const text = waiting ? residueText.trim() : this.isIdle?.() === true ? inputResidueExcerpt(residueText) : "";
    if (text !== this.residueCandidate) {
      this.residueCandidate = text;
      this.residueSince = now;
    }
    if (!waiting && text !== "" && now - this.residueSince < this.residueStableMs) return;
    // 未配信（null）から「残留なし」への遷移も 1 回だけ流す: pump が作り直された（hub の再起動・購読の
    // 切り替え）後、アプリに前の pump が出したバナーが残っていれば消す。
    if (text !== this.lastResidue) {
      this.emitResidue(session, text);
    }
    this.lastResidue = text;
  }

  private resetResidue(): void {
    this.lastResidue = null;
    this.residueCandidate = "";
    this.residueSince = 0;
  }

  private emitResidue(session: string, text: string): void {
    const v = this.protocolVersion();
    if (v < PROTOCOL_V2) return;
    this.writer.write({ type: "input_residue", v, session, text });
  }

  private emitSuggestion(session: string, text: string): void {
    const v = this.protocolVersion();
    if (v < PROTOCOL_V2) return;
    this.writer.write({ type: "input_suggestion", v, session, text });
  }

  private queueActive(session: string, text: string, now: number, mode: PanePreviewMode): void {
    if (!this.hasEmitted || now - this.lastEmitAt >= PanePreviewPump.minEmitIntervalMs) {
      this.emitActive(session, text, now, mode);
      return;
    }
    this.pendingText = text;
  }

  private emitActive(session: string, text: string, now: number, mode: PanePreviewMode): void {
    this.pendingText = null;
    this.lastEmitAt = now;
    this.active = true;
    this.inactiveSent = false;
    // 選択ダイアログ（転写カード対象）のフレームが実際に流れたかを追える遷移ログ。
    const hints = stripSgr(text).toLowerCase();
    const dialogFrame = screenShowsDraftBlockedDialog(text) || hints.includes(ENTER_TO_SELECT) || hints.includes(ENTER_TO_CONFIRM);
    if (dialogFrame !== this.lastEmittedDialog) {
      this.lastEmittedDialog = dialogFrame;
      this.log?.(
        `pane_preview dialog-frame ${dialogFrame ? "開始" : "終了"} session=${session} bytes=${Buffer.byteLength(text, "utf8")}`,
      );
    }
    // 間引き中や再購読時に使うフレームも、配信する時点のフックの待ちで判定する（持っているのは画面そのもの）。
    // フッターだけのフレームは、iOS の既存の「転写できない承認」でカードを閉じる。
    // 画面と本文注入の門番は別の capture を読むので、端末からの回答と誤入力防止はそのまま働く。
    const suppressed = this.suppressesApproval(session, text, mode);
    this.lastSuppressed = suppressed;
    this.emit(session, true, suppressed ? "Esc to cancel" : text, mode);
  }

  /**
   * この画面のツール承認の転写を抑えるか（同じ会話で PermissionRequest が iPhone の承認を待っている間）。
   * 本人だけが答えられる承認（`screenShowsPersonOnlyApproval`）はフックの許可が効かないので抑えない。アプリは
   * フックの承認カードの代わりに転写カードを出し、そこでの答え（矢印 + Enter）が端末の確認に届く。
   */
  private suppressesApproval(session: string, text: string, mode: PanePreviewMode): boolean {
    return mode === "claude_status" && this.hasPermissionRequest !== undefined &&
      !screenShowsDraftBlockedDialog(text) && screenShowsApprovalDialog(text) && !screenShowsCancellableChoice(text) && !screenShowsConfirmDialogFooter(text) &&
      !screenInLoginFlow(text) && !screenShowsPersonOnlyApproval(text) && this.hasPermissionRequest(session);
  }

  private emit(
    session: string,
    active: boolean,
    text: string,
    mode: PanePreviewMode = this.mode,
  ): void {
    const v = this.protocolVersion();
    if (v < PROTOCOL_V2) return;
    this.seq += 1;
    this.hasEmitted = true;
    this.writer.write({
      type: "pane_preview",
      v,
      session,
      seq: this.seq,
      active,
      text,
      ...(mode === "codex_terminal" ? { mode } : {}),
    });
  }
}
