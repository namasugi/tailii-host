// terminalHolds.ts — 会話の端末を Web クライアントのターミナルで開いている間の、利用者の打鍵と hub の打ち込みの調停
// （docs/web-terminal.md 8.7・8.8）。
import { sleep } from "../shared/sleep.js";
import { PANE_CONTROL_FRAME_TTL_MS, PANE_CONTROL_LEASE_MS, type HubServerMessage } from "./hubProtocol.js";

/** 最後に打ってからこの間は、書きかけの文があれば hub の打ち込みを待たせる。 */
export const TERMINAL_DRAFT_MS = 10_000;
/** 待たせている間に、書きかけの文が残っているかを見直す間隔。 */
export const TERMINAL_DRAFT_RETRY_MS = 1_000;
/** 打鍵を止めた返事を待つ上限。答えない相手に、発言を止められ続けない。 */
const PAUSE_REPLY_MS = 1_000;
/** 最後の打鍵が入力欄に出るまでの余裕。 */
const RENDER_MS = 300;
const MANUAL_SESSION_LIMIT = 128;
/** 閉じてから大きさを戻すまで。スマホの画面が消えたり電波が途切れたりするたびに、描き直させない。 */
export const RESTORE_SIZE_DELAY_MS = 15_000;

interface HeldSession {
  /** 開いている端末（hub への接続）と、打鍵を止めたと答えたいちばん新しい番号。 */
  terminals: Map<object, number>;
  lastInputAtMs: number | null;
  /** 打ち込み中の数。重なりうる。 */
  typing: number;
  pauseId: number;
  pauseChecks: Set<() => void>;
  restoreTimer: NodeJS.Timeout | null;
}

interface ManualInput {
  client: object;
  id: string;
  done: Promise<void>;
  finish: () => void;
  timer: NodeJS.Timeout;
}

interface ManualState {
  client?: object;
  lastAt: number;
  active?: ManualInput;
}

/** hub が会話へ打ち込む間、端末の側の打鍵を止めている状態。 */
export interface TypingPause {
  /** 手が止まり、打った文字が画面に出そろうまで。端末を開いていなければ、待つものが無いので null。 */
  ready: Promise<void> | null;
  /** 打ち終えた。何度呼んでもよい。 */
  resume: () => void;
}

export interface TerminalHoldsOptions {
  nowMs: () => number;
  send: (client: object, message: HubServerMessage) => void;
  /** 入力欄に何も書かれていないと言い切れるか。 */
  composerEmpty: (session: string) => Promise<boolean>;
  /** 会話の端末を、ホストの画面での大きさに戻す。 */
  restoreSize: (session: string) => Promise<void>;
  log?: (message: string) => void;
}

export class TerminalHolds {
  private readonly sessions = new Map<string, HeldSession>();
  private readonly manualInputs = new Map<string, ManualState>();

  constructor(private readonly options: TerminalHoldsOptions) {}

  begin(client: object, session: string, idleMs: number | undefined): void {
    const held = this.sessionOf(session);
    if (held.restoreTimer !== null) clearTimeout(held.restoreTimer);
    held.restoreTimer = null;
    held.terminals.set(client, 0);
    this.noteInput(held, idleMs);
    if (held.typing > 0 || this.manualInputs.get(session)?.active !== undefined) {
      this.options.send(client, { type: "terminal_typing", session, on: true, id: held.pauseId });
    }
  }

  input(client: object, session: string): void {
    const held = this.sessions.get(session);
    if (held?.terminals.has(client)) this.noteInput(held, 0);
  }

  paused(client: object, session: string, id: number, idleMs: number | undefined): void {
    const held = this.sessions.get(session);
    if (!held?.terminals.has(client)) return;
    this.noteInput(held, idleMs);
    held.terminals.set(client, id);
    for (const check of [...held.pauseChecks]) check();
  }

  /** 接続が切れたら、押さえも外れる。 */
  dropClient(client: object): void {
    for (const [session, state] of this.manualInputs) {
      if (state.active?.client === client) this.endManualInput(client, session, state.active.id);
      // 別接続の古いフレームを拒む時刻だけ残す。切断済みクライアントは保持しない。
      if (state.client === client) delete state.client;
    }
    for (const [session, held] of this.sessions) {
      if (!held.terminals.delete(client)) continue;
      for (const check of [...held.pauseChecks]) check();
      if (held.terminals.size === 0) this.restoreSizeLater(session, held);
    }
  }

  /** 同じ画面から別接続が重ねて操作しない。通常の端末が開いている間と hub の打ち込み中は譲る。 */
  beginManualInput(client: object, session: string, id: string, capturedAt: number): number | undefined {
    const now = this.options.nowMs();
    if (capturedAt > now || now - capturedAt > PANE_CONTROL_FRAME_TTL_MS || this.isOpen(session) ||
      (this.sessions.get(session)?.typing ?? 0) > 0) return undefined;
    for (const [name, state] of this.manualInputs) {
      if (state.active === undefined && now - state.lastAt > PANE_CONTROL_FRAME_TTL_MS) this.manualInputs.delete(name);
    }
    const previous = this.manualInputs.get(session);
    // 同じ engine はフレームを消費してから応答し、同じ hub 接続に end を先に流す。
    // その直後の再取得は、時計の精度や hub が end を処理するまでの時間で古いと扱わない。
    if (previous?.active !== undefined || (previous !== undefined && previous.client !== client && capturedAt <= previous.lastAt) ||
      (previous === undefined && this.manualInputs.size >= MANUAL_SESSION_LIMIT)) return undefined;
    let finish = (): void => {};
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const timer = setTimeout(() => this.endManualInput(client, session, id), PANE_CONTROL_LEASE_MS);
    timer.unref();
    this.manualInputs.set(session, { client, lastAt: now, active: { client, id, done, finish, timer } });
    return now + PANE_CONTROL_LEASE_MS;
  }

  endManualInput(client: object, session: string, id: string): void {
    const state = this.manualInputs.get(session);
    const active = state?.active;
    if (state === undefined || active?.client !== client || active.id !== id) return;
    clearTimeout(active.timer);
    delete state.active;
    state.lastAt = this.options.nowMs();
    active.finish();
    const held = this.sessions.get(session);
    if (held !== undefined && held.typing === 0) this.tellTyping(session, held, false);
  }

  isOpen(session: string): boolean {
    return (this.sessions.get(session)?.terminals.size ?? 0) > 0;
  }

  openSessions(): string[] {
    return [...this.sessions.keys()].filter((session) => this.isOpen(session));
  }

  /** 端末で打ったばかりか。接続が切れた直後も、打ってからの時間だけで決める（電波が途切れた隙に、書きかけを消さない）。 */
  typedRecently(session: string): boolean {
    const at = this.sessions.get(session)?.lastInputAtMs ?? null;
    return at !== null && this.options.nowMs() - at < TERMINAL_DRAFT_MS;
  }

  /** 端末で書きかけの文があるか。画面を読めなければ「ある」に倒す（待つのは、最後に打ってから 10 秒まで）。 */
  async draftInProgress(session: string): Promise<boolean> {
    const held = this.sessions.get(session);
    if (held === undefined || !this.typedRecently(session)) return false;
    await this.rendered(held);
    return !await this.options.composerEmpty(session).catch(() => false);
  }

  pause(session: string): TypingPause {
    const held = this.sessionOf(session);
    held.typing += 1;
    if (held.typing === 1) {
      held.pauseId += 1;
      this.tellTyping(session, held, true);
    }
    const manual = this.manualInputs.get(session)?.active?.done;
    const terminalReady = (): Promise<void> | null =>
      held.terminals.size === 0 ? null : this.allPaused(held).then(() => this.rendered(held));
    let resumed = false;
    return {
      ready: manual === undefined ? terminalReady() : manual.then(terminalReady).then(() => {}),
      resume: () => {
        if (resumed) return;
        resumed = true;
        held.typing -= 1;
        if (held.typing === 0) this.tellTyping(session, held, false);
        this.forgetIfUnused(session, held);
      },
    };
  }

  close(): void {
    for (const [session, state] of this.manualInputs) if (state.active !== undefined) this.endManualInput(state.active.client, session, state.active.id);
    this.manualInputs.clear();
    for (const { restoreTimer } of this.sessions.values()) if (restoreTimer !== null) clearTimeout(restoreTimer);
    this.sessions.clear();
  }

  private tellTyping(session: string, held: HeldSession, on: boolean): void {
    for (const client of held.terminals.keys()) this.options.send(client, { type: "terminal_typing", session, on, id: held.pauseId });
  }

  private async allPaused(held: HeldSession): Promise<void> {
    const paused = (): boolean => [...held.terminals.values()].every((id) => id === held.pauseId);
    if (paused()) return;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        held.pauseChecks.delete(check);
        resolve();
      };
      const check = (): void => { if (paused()) finish(); };
      const timer = setTimeout(finish, PAUSE_REPLY_MS);
      held.pauseChecks.add(check);
    });
  }

  /** 最後に打った文字が画面に出るまで待つ。 */
  private async rendered(held: HeldSession): Promise<void> {
    const wait = (held.lastInputAtMs ?? -Infinity) + RENDER_MS - this.options.nowMs();
    if (wait > 0) await sleep(wait);
  }

  private restoreSizeLater(session: string, held: HeldSession): void {
    held.restoreTimer = setTimeout(() => {
      // 打ち込みの途中で大きさを変えると、送信できたかの確かめが乱れる。
      if (held.typing > 0) {
        this.restoreSizeLater(session, held);
        return;
      }
      held.restoreTimer = null;
      this.forgetIfUnused(session, held);
      this.options.restoreSize(session).catch((error: unknown) =>
        this.options.log?.(`端末の大きさを戻せませんでした session=${session}: ${String(error)}`));
    }, RESTORE_SIZE_DELAY_MS);
    held.restoreTimer.unref();
  }

  private noteInput(held: HeldSession, idleMs: number | undefined): void {
    if (idleMs !== undefined) held.lastInputAtMs = Math.max(held.lastInputAtMs ?? 0, this.options.nowMs() - idleMs);
  }

  private sessionOf(session: string): HeldSession {
    let held = this.sessions.get(session);
    if (held === undefined) {
      held = { terminals: new Map(), lastInputAtMs: null, typing: 0, pauseId: 0, pauseChecks: new Set(), restoreTimer: null };
      this.sessions.set(session, held);
    }
    return held;
  }

  private forgetIfUnused(session: string, held: HeldSession): void {
    if (held.terminals.size === 0 && held.typing === 0 && held.restoreTimer === null && this.sessions.get(session) === held) {
      this.sessions.delete(session);
    }
  }
}
