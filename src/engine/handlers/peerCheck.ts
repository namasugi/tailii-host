// engine/handlers/peerCheck.ts
// 既存の会話を開く前に、他所で動いている同じ会話を確かめ、確認のうえで開き直す（peer-takeover）。
// 判定の本体は services/peerTakeover.ts。ここは session_start / session_reattach との結線と、会話ごとの排他。

import { acquireOperationLock, type OperationLock } from "../../shared/operationLock.js";
import {
  classifyPeers,
  defaultPeerProbe,
  takeoverToken,
  terminateTakeoverTarget,
  verifyTakeover,
  type PeerClassification,
  type PeerProbe,
  type TakeoverTarget,
} from "../../services/peerTakeover.js";
import {
  defaultHerdrPath,
  isValidHerdrSessionName,
  parseHerdrForegroundPids,
  processHerdrCommandRunner,
} from "../../backend/herdr.js";
import type { LaunchTakeover } from "../../commands/launch.js";
import type { ControlMessage } from "../../protocol.js";
import { HERDR_PANE_ID_PATTERN, type SessionMetadataStore } from "../../sessions/sessionMetadataStore.js";

type PeerConflict = Extract<ControlMessage, { type: "session_peer_conflict" }>;

export type PeerCheckOutcome =
  | { kind: "proceed" }
  | { kind: "conflict"; conflict: Omit<PeerConflict, "type" | "v" | "id"> }
  | { kind: "takeover"; takeover: LaunchTakeover };

/** herdr の pane の前面にその pid が居るか（環境変数の手がかりの検証。配置にだけ使う, Fable A-14）。 */
export async function herdrPaneHasPid(session: string, paneId: string, pid: number): Promise<boolean> {
  if (!isValidHerdrSessionName(session) || !HERDR_PANE_ID_PATTERN.test(paneId)) return false;
  try {
    const result = await processHerdrCommandRunner(defaultHerdrPath(), session, 3_000)(
      ["pane", "process-info", "--pane", paneId],
    );
    return result.exitCode === 0 && parseHerdrForegroundPids(result.stdout).includes(pid);
  } catch {
    return false;
  }
}

export function classifyConversationPeers(
  conversationId: string,
  probe: PeerProbe,
  store: SessionMetadataStore | null,
): Promise<PeerClassification> {
  return classifyPeers(
    conversationId,
    probe,
    (name) => store?.get(name)?.name === name,
    herdrPaneHasPid,
  );
}

function conflictFor(
  conversationId: string,
  classification: Exclude<PeerClassification, { kind: "none" }>,
  reason?: string,
): Omit<PeerConflict, "type" | "v" | "id"> {
  if (classification.kind === "takeover") {
    const target = classification.target;
    return {
      conversationId,
      holder: target.herdr !== null ? "herdr" : "terminal",
      holderName: target.name,
      busy: target.busy,
      canTakeOver: true,
      token: takeoverToken(target),
      ...(target.herdr !== null ? { herdrSession: target.herdr.session } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  if (classification.kind === "parallel") {
    return {
      conversationId,
      holder: classification.holder,
      holderName: classification.name,
      busy: classification.busy,
      canTakeOver: false,
      reason: classification.reason,
    };
  }
  return { conversationId, holder: "unknown", busy: false, canTakeOver: false, reason: classification.reason };
}

const VERDICT_REASON = {
  expired: "確認から時間が経ちました。もう一度確かめてください。",
  changed: "相手の状態が変わりました。もう一度確かめてください。",
  busy: "相手が処理中になりました。中断して開き直すか確かめてください。",
  malformed: "確認の内容を読めませんでした。もう一度確かめてください。",
} as const;

/**
 * session_start（既存の会話の再開）の前の判定。旧アプリ（peerCheck も takeOver も無い）と並走の同意（allowParallel）は
 * 確かめずに進める（従来どおり）。
 */
/**
 * 掴んでいるのが、この会話の Tailii のセッション自身か（開こうとしている名前そのもの、またはメタがこの会話 id を
 * 記録している Tailii のセッション）。そうなら確認は要らない（起動はその pane を使い回す / 別名として再利用する）。
 * Tailii の会話の中で `/resume` して別の会話に切り替えた Claude（メタの会話 id が違う）だけが確認の対象。
 */
function isOwnTailiiHolder(
  classification: PeerClassification,
  conversationId: string,
  requestedName: string | undefined,
  store: SessionMetadataStore | null,
): boolean {
  if (classification.kind !== "parallel" || classification.holder !== "tailii") return false;
  const name = classification.tailiiSession;
  if (name === undefined) return false;
  if (name === requestedName) return true;
  const meta = store?.get(name);
  return meta?.providerSessionId === conversationId || meta?.claudeSessionId === conversationId;
}

export async function checkPeersBeforeResume(options: {
  conversationId: string;
  /** 開こうとしている会話名（その名前の Tailii のセッションが掴んでいるなら確認しない）。 */
  requestedName?: string;
  peerCheck: boolean;
  takeOver: { token: string; interrupt?: boolean } | undefined;
  allowParallel: boolean;
  store: SessionMetadataStore | null;
  probe?: PeerProbe;
  log?: (line: string) => void;
}): Promise<PeerCheckOutcome> {
  const { conversationId, takeOver } = options;
  if (options.allowParallel || (!options.peerCheck && takeOver === undefined)) return { kind: "proceed" };
  const probe = options.probe ?? defaultPeerProbe();
  const classification = await classifyConversationPeers(conversationId, probe, options.store);
  options.log?.(`peer check conversation=${conversationId} kind=${classification.kind}`);
  if (classification.kind === "none") return { kind: "proceed" };
  if (isOwnTailiiHolder(classification, conversationId, options.requestedName, options.store)) return { kind: "proceed" };
  if (classification.kind !== "takeover" || takeOver === undefined) {
    return { kind: "conflict", conflict: conflictFor(conversationId, classification) };
  }
  const verdict = verifyTakeover(takeOver.token, classification.target, takeOver.interrupt === true);
  if (!verdict.ok) {
    return { kind: "conflict", conflict: conflictFor(conversationId, classification, VERDICT_REASON[verdict.reason]) };
  }
  const confirmed = classification.target;
  return {
    kind: "takeover",
    takeover: {
      herdr: confirmed.herdr,
      // 終了の直前にもう一度分類し、同じ相手で同意の範囲内（処理中への変化は中断の同意が要る）なら SIGTERM する。
      terminate: async () => {
        const again = await classifyConversationPeers(conversationId, probe, options.store);
        if (again.kind === "none") return true;
        if (again.kind !== "takeover" || !sameTarget(again.target, confirmed) ||
          (again.target.busy && takeOver.interrupt !== true)) {
          options.log?.(`peer takeover 見送り（直前の再確認で不一致） conversation=${conversationId} kind=${again.kind}`);
          return false;
        }
        const ok = probe.terminate !== undefined
          ? await probe.terminate(again.target)
          : await terminateTakeoverTarget(again.target);
        options.log?.(`peer takeover terminate pid=${again.target.pid} ok=${ok}`);
        return ok;
      },
    },
  };
}

function sameTarget(a: TakeoverTarget, b: TakeoverTarget): boolean {
  return a.pid === b.pid && a.procStart === b.procStart && a.conversationId === b.conversationId;
}

/**
 * 自動の再起動（session_reattach で pane が無いとき）の前の判定。他所で同じ会話が動いていれば再起動しない
 * （確認なしに 2 つ目を起動しない, Fable A-3）。判別できないときも再起動しない。
 */
export async function peerBlocksAutoRestart(
  conversationId: string,
  store: SessionMetadataStore | null,
  probe: PeerProbe = defaultPeerProbe(),
  requestedName?: string,
): Promise<boolean> {
  void requestedName;
  // 再起動しようとしている名前そのものの Claude が生きていても塞ぐ: pane の解決が外れただけなら、ここで再起動すると
  // 同じ会話 id の 2 つ目になる（レビュー指摘 2）。アプリには peer_running を返し、開き直しは一覧から確かめて行う。
  return (await classifyConversationPeers(conversationId, probe, store)).kind !== "none";
}

export type TakeoverLock = OperationLock;

/** 会話ごとの排他（接続ごとの engine と hub で共有）。 */
export function acquireTakeoverLock(conversationId: string, dir?: string): TakeoverLock | null {
  const safeId = conversationId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
  return acquireOperationLock(`takeover-${safeId}`, dir);
}
