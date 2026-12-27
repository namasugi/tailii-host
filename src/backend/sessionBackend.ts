// sessionBackend.ts
// tailii (TS host) — セッション端末バックエンドの抽象（tmux / herdr）。
//
// 既定は従来どおり tmux。`~/.tailii/backend` に `herdr` と書くと、新規セッションを
// herdr（terminal workspace manager）の pane として起動する。切替後も既存 tmux
// セッションを操作できるよう、稼働系は Composite（メタデータの backend 欄で
// per-session ルーティング）で両バックエンドを併存させる。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HERDR_DEFAULT_SESSION, HerdrSessionManager, isValidHerdrSessionName } from "./herdr.js";
import { ApiAgentSessionBackend, isApiAgentMeta } from "./apiAgentBackend.js";
import { AgyPaneControl } from "./agyPaneControl.js";
import type { SessionInfo, TerminalBackendKind } from "../protocol.js";
import { SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { paneControlAgent, type PaneControlCapture } from "./paneControl.js";
import {
  captureClaudeInputPreview,
  TmuxSessionManager,
  type CapturePaneOptions,
  type ClaudeInputPreview,
  type ReattachResult,
  type SendQueuedNowOutcome,
  type SendTextSubmitOptions,
} from "./tmux.js";

/** セッションを収容する端末バックエンド種別（ワイヤーの TerminalBackendKind と同一）。 */
export type SessionBackendKind = TerminalBackendKind;

/** hub へ agy の稼働一覧を問い合わせられなかったことを表す（停止中と区別する）。 */
export class AgySessionsUnavailableError extends Error {
  constructor(message = "agy の稼働一覧を取得できません") {
    super(message);
    this.name = "AgySessionsUnavailableError";
  }
}

/**
 * セッション端末バックエンドの共通面。TmuxSessionManager の公開面をそのまま interface 化した。
 * 呼び出し側（engine / hub / hook）はこの面だけに依存する。
 */
export interface SessionBackend {
  readonly store: SessionMetadataStore;
  list(): Promise<SessionInfo[]>;
  /**
   * list の、片方の backend が答えられなくても答えた方の分を返す形（任意実装。Composite だけが持つ）。
   * 答えられなかった backend を `unavailable` に入れる。そこで会話が動いているかは分からない（tmux は socket
   * ファイルだけが消えてサーバが動いていることがある）ので、呼び出し側はその backend の会話を「止まっている」と
   * 決めつけない（開き直しで二重に起動しない）。
   */
  listAvailable?(): Promise<{ sessions: SessionInfo[]; unavailable: SessionBackendKind[]; agyUnavailable?: boolean }>;
  /**
   * list の、どれかの backend が答えられなければ投げる形（任意実装。Composite だけが持つ）。herdr の list は
   * pane 一覧を取れないと 0 件として返すので、「使っている会話が無い」ことを確かめて消す判断（worktree の
   * 片付け）ではこちらを使う。
   */
  listStrict?(): Promise<SessionInfo[]>;
  reattach(name: string): Promise<ReattachResult>;
  kill(name: string): Promise<void>;
  sendKeys(name: string, keys: string[], literal?: boolean, beforeSend?: () => boolean): Promise<void>;
  /**
   * 本文入力と送信確定（Enter）を 1 操作で行う（chat 注入・kick 用）。
   * tmux は従来どおり literal 送出 → 150ms → Enter。herdr は本文+CR を単一コールで送る
   * （分割すると Ink のペースト取り込み窓に CR が飲まれ送信されない。実測 2026-07-22）。
   */
  sendTextSubmit(name: string, text: string, options?: SendTextSubmitOptions): Promise<void>;
  /**
   * 処理中の claude が CLI 側のキューに溜めている発話を、今すぐ届ける（chat-send-now）。
   * CLI の `chat:sendNow`（ctrl+enter / ctrl+x ctrl+s）と同じ操作。入力欄が空で、キュー済みの
   * 発話のヒントが見えているフレームでだけキーを送る（それ以外は 1 キーも送らない）。
   */
  sendQueuedNow(name: string, onSent?: () => void): Promise<SendQueuedNowOutcome>;
  /**
   * claude TUI の入力欄を C-u で空にする（中断で書き戻された配送済み発話の破棄用,
   * restored-prompt-discard）。空にできたら true。入力欄不可視 / ダイアログ表示中 / 上限回数で
   * 空にならない / capture 失敗は false（何も壊さず諦める）。
   */
  clearInputBox(name: string): Promise<boolean>;
  /**
   * `/login` の OAuth コードをコード入力欄へ渡して確定する（login_code_send）。
   * コード入力待ちの画面でなければ何も送らず throw する。
   */
  sendLoginCode(name: string, code: string): Promise<void>;
  capturePane(name: string, options?: CapturePaneOptions): Promise<string>;
  /**
   * viewport 全体を ANSI エスケープ付きで取る（faint 属性でプロンプト提案/プレースホルダーを
   * 実テキストと見分ける用。inputBoxHasRealPendingText / extractInputBoxSuggestion）。
   */
  captureVisibleAnsi(name: string): Promise<string>;
  /** 会話内の手動操作用。所属や生存を確かめられなければ返さない。 */
  capturePaneControl?(name: string): Promise<PaneControlCapture | null>;
  captureAgyPaneControl?(name: string, agySessionId: string, open: boolean, current: () => boolean): Promise<PaneControlCapture | null>;
  /** プロンプト提案と残留通知用。送信未確定の自分の本文を残留通知から外す。 */
  captureInputPreview?(name: string): Promise<ClaudeInputPreview>;
  /** ペインの終了時に送信未確定の本文を忘れる。 */
  forgetOwnUnsubmittedInput?(name: string): void;
  agentProcessAlive(name: string): Promise<boolean>;
  /** pane の前面プロセスの pid 群（herdr のみ。取得不能・非対応は null / 未実装）。 */
  agentProcessIds?(name: string): Promise<number[] | null>;
  /**
   * 会話カスタムタイトルの端末表示追随（session-title）。herdr はタブラベルへ反映、
   * tmux はセッション名自体が識別子のため no-op。title=null/空はセッション名へ戻す。
   */
  setDisplayTitle(name: string, title: string | null): Promise<void>;
}

/** backend 設定ファイルの既定パス（`~/.tailii/backend`。`~/.tailii/agent` と同じ流儀）。 */
export function defaultBackendFilePath(): string {
  return path.join(os.homedir(), ".tailii", "backend");
}

/**
 * 新規セッションを起動するバックエンドを host 側設定から解決する。
 * ファイル内容が `herdr` なら herdr、それ以外/不在は tmux（完全後方互換）。
 * launch 毎に呼び直すことで、アプリ（backend_set）からの切替が engine 再起動なしで反映される。
 */
export function resolveSessionBackendKind(
  backendFilePath: string = defaultBackendFilePath(),
): SessionBackendKind {
  try {
    const value = fs.readFileSync(backendFilePath, "utf8").trim().toLowerCase();
    if (value === "herdr") return "herdr";
  } catch {
    // 不在/読取失敗は既定 tmux。
  }
  return "tmux";
}

/**
 * backend 設定を永続化する（backend_set の実体）。tmp+rename の atomic 書き込み。
 * `tmux` の明示書き込みも許す（不在と等価だが、切替 UI の状態を素直に映す）。
 */
export function writeSessionBackendKind(
  kind: SessionBackendKind,
  backendFilePath: string = defaultBackendFilePath(),
): void {
  fs.mkdirSync(path.dirname(backendFilePath), { recursive: true, mode: 0o700 });
  const tmp = backendFilePath + ".tmp";
  fs.writeFileSync(tmp, `${kind}\n`);
  fs.renameSync(tmp, backendFilePath);
}

/** 新しい会話を入れる herdr セッション名の設定ファイル（`~/.tailii/herdr-session`, herdr-session-setting）。 */
export function defaultHerdrSessionFilePath(): string {
  return path.join(os.homedir(), ".tailii", "herdr-session");
}

/**
 * 新しい会話を入れる herdr セッション名を設定から解決する。不在・空・herdr が受け付けない名前は
 * herdr の既定セッション `default`。launch 毎に呼び直すので、アプリからの変更は再起動なしで次の起動から効く。
 */
export function resolveHerdrSessionName(filePath: string = defaultHerdrSessionFilePath()): string {
  try {
    const value = fs.readFileSync(filePath, "utf8").trim();
    if (isValidHerdrSessionName(value)) return value;
  } catch {
    // 不在/読取失敗は既定。
  }
  return HERDR_DEFAULT_SESSION;
}

/**
 * herdr セッション名の設定を永続化する（backend_set の `herdrSession`）。tmp+rename の atomic 書き込み。
 * 既定（`default`）はファイルを消して表す。受け付けない名前は書かずに throw する。
 */
export function writeHerdrSessionName(name: string, filePath: string = defaultHerdrSessionFilePath()): void {
  if (!isValidHerdrSessionName(name)) throw new Error(`invalid herdr session name: ${name}`);
  if (name === HERDR_DEFAULT_SESSION) {
    fs.rmSync(filePath, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + ".tmp";
  fs.writeFileSync(tmp, `${name}\n`);
  fs.renameSync(tmp, filePath);
}

/** tmux と herdr の一覧を名前順にまとめる。名前空間はメタの backend 欄で分割済み。万一の重複は tmux 優先。 */
function mergeSessionInfos(tmuxInfos: SessionInfo[], herdrInfos: SessionInfo[]): SessionInfo[] {
  const seen = new Set(tmuxInfos.map((info) => info.name));
  const merged = [...tmuxInfos, ...herdrInfos.filter((info) => !seen.has(info.name))];
  return merged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * メタデータの backend 欄で tmux / herdr へ per-session ルーティングする合成バックエンド。
 * list は両方の和（各バックエンドが自分の担当メタだけを列挙するので重複しない）。
 * メタ未記録の名前は tmux 扱い（後方互換: 既存セッションはすべて tmux 由来）。
 */
export class CompositeSessionBackend implements SessionBackend {
  readonly store: SessionMetadataStore;
  private readonly tmux: SessionBackend;
  private readonly herdr: SessionBackend;
  /** 端末なしの会話（API 作業, api-agent）。メタの executionRoute 欄が "api" の会話をここへ送る。 */
  private readonly api: SessionBackend | null;
  private readonly agyPane: AgyPaneControl;

  constructor(options: {
    tmux: SessionBackend;
    herdr: SessionBackend;
    store: SessionMetadataStore;
    api?: SessionBackend;
    agyPane?: AgyPaneControl;
  }) {
    this.tmux = options.tmux;
    this.herdr = options.herdr;
    this.store = options.store;
    this.api = options.api ?? null;
    this.agyPane = options.agyPane ?? new AgyPaneControl(options.store);
  }

  private backendFor(name: string): SessionBackend {
    const meta = this.store.get(name);
    if (this.api !== null && isApiAgentMeta(meta)) return this.api;
    return meta?.backend === "herdr" ? this.herdr : this.tmux;
  }

  private async apiInfos(): Promise<SessionInfo[]> {
    if (this.api === null) return [];
    try { return await this.api.list(); } catch { return []; }
  }

  async list(): Promise<SessionInfo[]> {
    const [tmuxInfos, herdrInfos, apiInfos] = await Promise.all([this.tmux.list(), this.herdr.list(), this.apiInfos()]);
    return mergeSessionInfos(mergeSessionInfos(tmuxInfos, herdrInfos), apiInfos);
  }

  private async listHerdrStrict(): Promise<SessionInfo[]> {
    const herdr = this.herdr as SessionBackend & { listLive?: () => Promise<SessionInfo[] | null> };
    if (herdr.listLive === undefined) return herdr.list();
    const live = await herdr.listLive();
    if (live === null) throw new Error("herdr の会話一覧を取得できません");
    return live;
  }

  async listStrict(): Promise<SessionInfo[]> {
    const [tmuxInfos, herdrInfos, apiInfos] = await Promise.all([
      this.tmux.list(), this.listHerdrStrict(), this.api === null ? Promise.resolve([]) : this.api.list(),
    ]);
    return mergeSessionInfos(mergeSessionInfos(tmuxInfos, herdrInfos), apiInfos);
  }

  async listAvailable(): Promise<{ sessions: SessionInfo[]; unavailable: SessionBackendKind[]; agyUnavailable?: boolean }> {
    const [tmux, herdr, api] = await Promise.allSettled([this.tmux.list(), this.listHerdrStrict(), this.apiInfos()]);
    const unavailable: SessionBackendKind[] = [];
    if (tmux.status === "rejected") unavailable.push("tmux");
    if (herdr.status === "rejected") unavailable.push("herdr");
    return {
      sessions: mergeSessionInfos(mergeSessionInfos(
        tmux.status === "fulfilled" ? tmux.value : [], herdr.status === "fulfilled" ? herdr.value : []),
        api.status === "fulfilled" ? api.value : []),
      unavailable,
    };
  }

  reattach(name: string): Promise<ReattachResult> {
    return this.backendFor(name).reattach(name);
  }

  kill(name: string): Promise<void> {
    return this.backendFor(name).kill(name);
  }

  sendKeys(name: string, keys: string[], literal = false, beforeSend?: () => boolean): Promise<void> {
    return beforeSend === undefined ? this.backendFor(name).sendKeys(name, keys, literal)
      : this.backendFor(name).sendKeys(name, keys, literal, beforeSend);
  }

  sendTextSubmit(name: string, text: string, options?: SendTextSubmitOptions): Promise<void> {
    return this.backendFor(name).sendTextSubmit(name, text, options);
  }

  sendQueuedNow(name: string, onSent?: () => void): Promise<SendQueuedNowOutcome> {
    return this.backendFor(name).sendQueuedNow(name, onSent);
  }

  clearInputBox(name: string): Promise<boolean> {
    return this.backendFor(name).clearInputBox(name);
  }

  sendLoginCode(name: string, code: string): Promise<void> {
    return this.backendFor(name).sendLoginCode(name, code);
  }

  capturePane(name: string, options: CapturePaneOptions = {}): Promise<string> {
    return this.backendFor(name).capturePane(name, options);
  }

  captureVisibleAnsi(name: string): Promise<string> {
    return this.backendFor(name).captureVisibleAnsi(name);
  }

  capturePaneControl(name: string): Promise<PaneControlCapture | null> {
    if (paneControlAgent(this.store.get(name), name) === null) return Promise.resolve(null);
    return this.backendFor(name).capturePaneControl?.(name) ?? Promise.resolve(null);
  }

  captureAgyPaneControl(name: string, agySessionId: string, open: boolean, current: () => boolean): Promise<PaneControlCapture | null> {
    return this.agyPane.capture(name, agySessionId, open, current);
  }

  captureInputPreview(name: string): Promise<ClaudeInputPreview> {
    const backend = this.backendFor(name);
    return backend.captureInputPreview?.(name) ?? captureClaudeInputPreview(name, () => backend.captureVisibleAnsi(name));
  }

  forgetOwnUnsubmittedInput(name: string): void {
    // 退役時にはメタが削除されていてもよいので、両方のバックエンドから消す。
    this.tmux.forgetOwnUnsubmittedInput?.(name);
    this.herdr.forgetOwnUnsubmittedInput?.(name);
  }

  agentProcessAlive(name: string): Promise<boolean> {
    return this.backendFor(name).agentProcessAlive(name);
  }

  agentProcessIds(name: string): Promise<number[] | null> {
    return this.backendFor(name).agentProcessIds?.(name) ?? Promise.resolve(null);
  }

  setDisplayTitle(name: string, title: string | null): Promise<void> {
    return this.backendFor(name).setDisplayTitle(name, title);
  }
}

/**
 * 稼働バックエンドを構築する。常に Composite（per-session ルーティング）。
 * 設定が tmux でも herdr メタのセッションを操作でき、稼働中にアプリから backend_set で
 * 切り替えても engine/hub の再起動なしに両方のセッションへ届く。
 * herdr メタが 1 つも無ければ herdr 側 list は CLI を呼ばず空を返すため、
 * 純 tmux 環境（herdr 未導入含む）では従来と同じ挙動・コストになる。
 */
export function makeSessionBackend(options: { store: SessionMetadataStore; api?: SessionBackend }): CompositeSessionBackend {
  return new CompositeSessionBackend({
    tmux: new TmuxSessionManager({ store: options.store }),
    herdr: new HerdrSessionManager({ store: options.store }),
    store: options.store,
    // 端末なしの会話（API 作業）。指定が無ければ記録を読むだけの既定（送信は hub だけが持つ）。
    api: options.api ?? new ApiAgentSessionBackend({ store: options.store }),
  });
}

/**
 * 単一セッション名からそのセッションの属するバックエンドを構築する（hook / kick 用の軽量経路）。
 * メタデータの backend 欄が権威。メタ無しは tmux。
 */
export function makeBackendForSession(
  session: string,
  store: SessionMetadataStore = new SessionMetadataStore(),
): SessionBackend {
  const meta = store.get(session);
  if (isApiAgentMeta(meta)) return new ApiAgentSessionBackend({ store });
  if (meta?.backend === "herdr") return new HerdrSessionManager({ store });
  return new TmuxSessionManager({ store });
}
