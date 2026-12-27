// terminalBackends.ts — 端末の収容先（herdr / tmux）をまとめて、1 つの TerminalHost に見せる。
//
// 会話は、会話自身の収容先で開く。新しいシェルは、いま選んでいる収容先に作る。足したシェルは、設定を変えた後も
// 見失わないよう、動いている両方から探す。
import { AgyPaneControl } from "../backend/agyPaneControl.js";
import { isApiAgentMeta } from "../backend/apiAgentBackend.js";
import { defaultTmuxPath, processTmuxCommandRunner } from "../backend/tmux.js";
import { resolveSessionBackendKind, type SessionBackendKind } from "../backend/sessionBackend.js";
import { SessionMetadataStore } from "../sessions/sessionMetadataStore.js";
import { HerdrTerminalHost } from "./herdrTerminalHost.js";
import type { TerminalHost, TerminalTarget } from "./terminalHost.js";
import { CONVERSATION_TAB_ID } from "./terminalProtocol.js";
import { terminalBackendRunning } from "./terminalSupport.js";
import { TmuxControl } from "./tmuxControl.js";
import { TmuxTerminal } from "./tmuxTerminal.js";
import { TmuxTerminalHost } from "./tmuxTerminalHost.js";

type BackendHost = Pick<TerminalHost, "createShell"> & {
  /** 開く邪魔にはならないが探せなかった所があれば、理由を `missed` へ渡す。 */
  targets(request: { cwd: string; session: string | undefined }, missed: (error: unknown) => void): Promise<TerminalTarget[]>;
  restoreConversationSize(session: string): Promise<void>;
};

export interface TerminalBackendsOptions {
  store?: SessionMetadataStore;
  /** テストでは差し替える。 */
  hosts?: Record<SessionBackendKind, BackendHost>;
  running?: (kind: SessionBackendKind) => boolean;
  log?: (message: string) => void;
}

export class TerminalBackends implements TerminalHost {
  private readonly store: SessionMetadataStore;
  private readonly hosts: Record<SessionBackendKind, BackendHost>;
  private readonly running: (kind: SessionBackendKind) => boolean;

  constructor(private readonly options: TerminalBackendsOptions = {}) {
    const store = this.store = options.store ?? new SessionMetadataStore();
    const shared = { store, ...(options.log !== undefined ? { log: options.log } : {}) };
    this.hosts = options.hosts ?? { herdr: new HerdrTerminalHost(shared), tmux: new TmuxTerminalHost(shared) };
    this.running = options.running ?? terminalBackendRunning;
  }

  async targets({ cwd, session, tab }: Parameters<TerminalHost["targets"]>[0]): Promise<TerminalTarget[]> {
    const owner = session === undefined ? null : this.owner(session), main = owner ?? resolveSessionBackendKind();
    let trouble: unknown;
    const found = await Promise.all((["herdr", "tmux"] as const).map(async (kind) => {
      const request = { cwd, session: kind === owner ? session : undefined };
      const missed = (error: unknown): TerminalTarget[] => {
        this.options.log?.(`${kind} のシェルを探せませんでした: ${String(error)}`);
        trouble = error;
        return [];
      };
      if (kind === main) return this.hosts[kind].targets(request, missed);
      // もう片方にあるのはシェルだけ。探せなくても、開く邪魔はしない。
      return this.running(kind) ? this.hosts[kind].targets(request, missed).catch(missed) : [];
    }));
    const targets = found.flat();
    // 戻りたいシェルは、探せなかった側にあるかもしれない。無いと答えると、終わったことになる。
    if (trouble !== undefined && tab !== undefined && tab !== CONVERSATION_TAB_ID && !targets.some(({ id }) => id === tab)) throw trouble;
    return [...targets.filter(({ kind }) => kind === "conversation"), ...targets.filter(({ kind }) => kind === "shell")];
  }

  async agyTarget(session: string, agySessionId: string, open: boolean, current: () => boolean): Promise<TerminalTarget | null> {
    const pane = await new AgyPaneControl(this.store).capture(session, agySessionId, open, current);
    if (pane === null || !current()) return null;
    const tmux = processTmuxCommandRunner(defaultTmuxPath, undefined, null);
    return {
      id: CONVERSATION_TAB_ID,
      kind: "conversation",
      attach: (size, events, take) => new TmuxTerminal({
        session: pane.tmuxSession, paneId: pane.target, size, events, take, conversation: true,
        connect: (listener) => new TmuxControl(pane.tmuxSession, listener, defaultTmuxPath(), pane.serverArgs),
        run: (args, input) => tmux([...pane.serverArgs, ...args], input),
        guard: { format: pane.tmuxGuard, verifyForeground: pane.verifyForeground },
        ...(this.options.log !== undefined ? { log: this.options.log } : {}),
      }),
      title: async () => "agy",
      end: async () => {},
    };
  }

  createShell(cwd: string): Promise<TerminalTarget> {
    return this.hosts[resolveSessionBackendKind()].createShell(cwd);
  }

  /** 会話の端末を、開く前の大きさに戻す（docs/web-terminal.md 8.8）。 */
  async restoreConversationSize(session: string): Promise<void> {
    const owner = this.owner(session);
    if (owner !== null) await this.hosts[owner].restoreConversationSize(session);
  }

  /** 会話の収容先。端末の無い会話（API 作業・Antigravity）は null。 */
  private owner(session: string): SessionBackendKind | null {
    const meta = this.store.get(session);
    if (isApiAgentMeta(meta) || meta?.agent === "agy") return null;
    return meta?.backend === "herdr" ? "herdr" : "tmux";
  }
}
