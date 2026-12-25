// conversationHold.ts — 会話の端末を開いている間の、hub との打ち合わせ（docs/web-terminal.md 8.7）。
//
// hub への接続 1 本が、押さえ 1 つ。切れれば外れるので、どう終わっても残らない。会話が進まないときの逃げ道でもあるので、
// hub につながらなくても端末は使える（つながるまで裏で試し続ける。hub を起こすのは engine の役目）。
import type { HubLink } from "../hub/hubClient.js";

/** 打っていることを hub へ知らせる間隔。 */
const INPUT_NOTICE_MS = 1_000;
/** 「打ち終えた」の知らせが来ないとき、打鍵を流し始めるまで。 */
export const MAX_PAUSE_MS = 20_000;

export interface ConversationHoldOptions {
  session: string;
  /** hub が打ち込んでいる間は true。返すのは、送り始めていた分が端末へ届くまで。 */
  onPause: (paused: boolean) => Promise<void>;
  connect?: () => Promise<HubLink>;
}

export class ConversationHold {
  private link: HubLink | null = null;
  private closed = false;
  private typedAt: number | null = null;
  private noticedAt = -Infinity;
  private pauseTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: ConversationHoldOptions) {
    void (options.connect ?? connectHub)().then((link) => {
      if (this.closed) {
        link.close();
        return;
      }
      this.link = link;
      const { session } = options;
      link.onMessage = (message) => {
        if (message.type !== "terminal_typing" || message.session !== session) return;
        const settled = this.pause(message.on);
        if (message.on) void settled.then(() => { link.send({ type: "terminal_hold_paused", session, id: message.id, ...this.idle() }); });
      };
      link.onDisconnect = () => { void this.pause(false); };
      link.onReconnect = () => { link.send({ type: "terminal_hold_begin", session, ...this.idle() }); };
    });
  }

  /** 利用者が打った。 */
  typed(): void {
    this.typedAt = performance.now();
    if (this.typedAt - this.noticedAt < INPUT_NOTICE_MS) return;
    this.noticedAt = this.typedAt;
    this.link?.send({ type: "terminal_hold_input", session: this.options.session });
  }

  close(): void {
    this.closed = true;
    void this.pause(false);
    this.link?.close();
  }

  private idle(): { idleMs?: number } {
    return this.typedAt === null ? {} : { idleMs: Math.round(performance.now() - this.typedAt) };
  }

  private pause(paused: boolean): Promise<void> {
    if (this.pauseTimer !== null) clearTimeout(this.pauseTimer);
    this.pauseTimer = paused ? setTimeout(() => { void this.pause(false); }, MAX_PAUSE_MS) : null;
    return this.options.onPause(paused);
  }
}

/** シェルだけを開くときに要らないので、使うときに読み込む。 */
async function connectHub(): Promise<HubLink> {
  const { connectHubSocket } = await import("../hub/hubClient.js");
  return connectHubSocket({ ensureDaemon: () => {} });
}
