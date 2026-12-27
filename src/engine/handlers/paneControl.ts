import { createHash, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as timeout } from "node:timers/promises";
import { isConversationUuid } from "../../apiAgent/workerProtocol.js";
import { AgyPaneControlError } from "../../backend/agyPaneControl.js";
import { defaultApprovalsBase, listPendingApprovals, pendingPlanApprovalId } from "../../approval/approvalMailbox.js";
import {
  PANE_CONTROL_COMMAND_TIMEOUT_MS, UnsupportedPaneControlKeyError, isExtendedPaneControlKey, paneControlAgent, type PaneControlCapture,
} from "../../backend/paneControl.js";
import {
  extractClaudeInputBox, inputBoxIsShellMode, planApprovalDialogVisible, screenDialogInputBlocked, screenInLoginFlow, screenShowsApprovalDialog,
  screenShowsCancellableChoice, screenShowsPersonOnlyApproval,
} from "../../backend/tmux.js";
import { PANE_CONTROL_FRAME_TTL_MS, type HubServerMessage } from "../../hub/hubProtocol.js";
import { PANE_CONTROL_KEYS, validPaneControlInput, validPaneControlModifiedCharacter, validPaneControlModifiers, validPaneControlRepeat, type ControlMessage, type PaneControlCursor, type PaneControlKey } from "../../protocol.js";
import { claudeAccountDialogVisible } from "../../shared/claudeAccountDialog.js";
import { screenShowsHeldMessageDialog } from "../../shared/heldPeerMessage.js";
import { sleep } from "../../shared/sleep.js";
import type { EngineState, HandlerContext, HandlerRegistry } from "../context.js";
import { readyApprovalSelection } from "./mode.js";

type Request = Extract<ControlMessage, { type: "pane_control" }>;
type Result = Extract<ControlMessage, { type: "pane_control_result" }>;
type Frame = { id: string; session: string; agySessionId?: string; capturedAt: number; digest: string; cursor?: PaneControlCursor };
type ConnectionState = { busy: boolean; frame?: Frame };

const connections = new WeakMap<EngineState, ConnectionState>();
const MAX_RAW_BYTES = 256 * 1024;
const MAX_TEXT_BYTES = 32 * 1024;
const SGR = /\x1b\[[0-9;:]*m/gu;
const KEY_RENDER_MS = 150;
const FOLLOWUP_FRAME_MS = 200;
const RENDER_SAMPLE_MS = 24;
const UNAVAILABLE = "pane_control_unavailable";
const REFRESH = "pane_control_stale";
const BUSY = "pane_control_busy";
const PROTECTED = "pane_control_protected";
const APPROVAL = "pane_control_approval";
const UNCLEAR = "pane_control_unclear";
const TOO_LARGE = "pane_control_too_large";

// OSC・DCS 等の引数を先に落とす。リンク先や本来見えない制御文字列が平文に変わらないようにする。
const TERMINAL_STRINGS = /(?:\x1b\]|\x9d)[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x9c|\x1b\\|$)/gu;
const LINE_DRAWING = "◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";
const CONTROL_CHARACTERS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const PERSISTENT_GRANT = /\b(?:bypass permissions|don.t ask|never ask|disable (?:the )?(?:sandbox|approvals|permissions)|full access|always (?:allow|approve)|allow all|without (?:asking|confirmation))\b/iu;
const AUTH_SOURCE_SCREENS = [
  /\b(?:detected|found) (?:an? )?(?:custom |existing )?(?:api key|auth(?:entication)? token)\b/iu,
  /\b(?:do you want|would you like) to (?:use|replace|remove) (?:this |your |the )?(?:api key|auth(?:entication)? token)\b/iu,
  /\b(?:select|choose|change|switch) (?:an? |your |the )?(?:authentication|auth|sign-in|login) (?:method|source|account)\b/iu,
  /\b(?:switch|change) (?:to |your )?(?:another |a different )?(?:account|organization)\b/iu,
  /\b(?:continue with (?:chatgpt|google|github)|sign in (?:in|via) (?:a |your )?browser)\b/iu,
];
const BILLING_SCREENS = [
  /\b(?:enable|activate|turn on|use) (?:paid )?extra usage\b/iu,
  /\b(?:select|choose|change|switch|set up) (?:a |your |the )?(?:billing|payment) (?:method|source|account|plan)\b/iu,
  /\b(?:do you want|would you like) to use (?:this |your |the )?(?:billing|payment) (?:method|account|plan)\b/iu,
  /\b(?:upgrade|subscribe) to (?:a paid plan|claude (?:pro|max)|chatgpt (?:plus|pro))\b/iu,
];
const CREDENTIAL_VALUE = /\b(?:ANTHROPIC_(?:API_KEY|AUTH_TOKEN)|CLAUDE_CODE_OAUTH_TOKEN|(?:OPENAI|CODEX|GOOGLE|GEMINI)_API_KEY)\s*[:=]\s*[^\s│|]|\bauthorization\s*:\s*bearer\s+[A-Za-z0-9._~-]{12,}|\bsk-(?:(?:ant-|proj-|svcacct-)(?:[\w-]{12,}|\.{3}|…)|[A-Za-z0-9_-]{32,})/iu;
const AUTHORIZATION_URL = /https?:\/\/[^\s]+(?:\/oauth(?:2)?\/authorize\b|\/oauth2\/v2\/auth\b|\/(?:codex\/device|deviceauth|device-auth)\b|[?&](?:code|user_code|access_token|client_secret)=[^\s&]+)/iu;

function paneControlDisplay(ansi: string, styled: boolean): string {
  let lineDrawing = false;
  const renderText = (text: string) => stripVTControlCharacters(text).replace(/[\x0e\x0f`-~]/gu, (character) => {
    if (character === "\x0e" || character === "\x0f") {
      lineDrawing = character === "\x0e";
      return "";
    }
    return lineDrawing ? LINE_DRAWING[character.charCodeAt(0) - 0x60]! : character;
  }).replaceAll("\r\n", "\n").replaceAll("\t", "        ").replace(CONTROL_CHARACTERS, "");
  const content = ansi.replace(TERMINAL_STRINGS, "");
  if (!styled) return renderText(content);
  return content.split(/(\x1b\[[0-9;:]*m)/gu)
    .map((segment, index) => index % 2 === 0 ? renderText(segment) : segment)
    .join("");
}

export function paneControlText(ansi: string): string {
  return paneControlDisplay(ansi, false);
}

function paneControlAnsi(raw: string, text: string, trailingRows: string): string | undefined {
  const styled = paneControlDisplay(raw, true) + trailingRows;
  if (styled === text || styled.replace(SGR, "") !== text || Buffer.byteLength(styled, "utf8") > MAX_TEXT_BYTES) return undefined;
  return styled;
}

function concealedText(ansi: string): boolean {
  for (const [, params] of ansi.matchAll(/(?:\x1b\[|\x9b)([\d;:]*)m/gu)) {
    const codes = params!.split(";");
    for (let index = 0; index < codes.length; index += 1) {
      const [parameter, colorForm] = codes[index]!.split(":");
      const code = Number(parameter);
      if (code === 8) return true;
      // 8 は色番号・RGB 成分にも合法。コロン形式の色は 1 引数なので読み飛ばし不要。
      if (colorForm === undefined && (code === 38 || code === 48 || code === 58)) {
        const mode = Number(codes[index + 1]);
        if (mode === 5) index += 2;
        else if (mode === 2) index += 4;
      }
    }
  }
  return false;
}

function protectedScreen(ansi: string, text: string): boolean {
  if (screenInLoginFlow(ansi) || claudeAccountDialogVisible(ansi) || screenShowsHeldMessageDialog(ansi)) return true;
  // 起動中のログインや、折り返しなどで既存のダイアログ検出が成立しない画面も守る。
  const joined = text.normalize("NFKC").replace(/\s+/gu, " ");
  if (AUTH_SOURCE_SCREENS.some((marker) => marker.test(joined)) || BILLING_SCREENS.some((marker) => marker.test(joined)) ||
    CREDENTIAL_VALUE.test(joined) || AUTHORIZATION_URL.test(text)) return true;
  return /\b(?:select login method|choose (?:a |your )?(?:login|sign-in) method|login successful|login failed|sign in (?:with|to continue)|this session belongs to another (?:account|organization)|continue this session as|copy this session to|logged in as|started as .{1,80} logged in as|do you trust (?:the files|this folder|this workspace)|do you (?:want to )?trust|always deliver(?: held messages| in every session))\b/iu.test(joined) ||
    /\b(?:trusting it loads \.claude\/settings\.json|is this a directory you created or one you trust)\b/iu.test(joined) ||
    /\b(?:paste|enter|copy)\b.{0,55}\b(?:password|authentication code|authorization code|verification code|device code|api key|access token)\b/iu.test(joined);
}

function keyGuard(session: string, key: PaneControlKey, ansi: string, text: string, homeDir: string, extended: boolean): string | undefined {
  if (screenDialogInputBlocked(ansi)) return APPROVAL;
  const base = defaultApprovalsBase(homeDir);
  const plan = planApprovalDialogVisible(ansi);
  const personOnly = screenShowsPersonOnlyApproval(ansi);
  const lines = text.split("\n").filter((line) => line.trim() !== "").slice(-20);
  const body = lines.join(" ").replace(/\s+/gu, " ");
  const claudeApproval = screenShowsApprovalDialog(ansi) && !screenShowsCancellableChoice(ansi) &&
    /\b(?:tab to amend|do you want to (?:proceed|allow|make|create|edit|overwrite)|would you like to (?:allow|proceed)|permission required)\b/iu.test(body);
  const codexApproval = /\b(?:would you like to run the following command|approve this (?:command|action)|approval is required)\b/iu.test(body);
  if ((listPendingApprovals(session, base).length > 0 && !personOnly) ||
    (pendingPlanApprovalId(session, base) !== undefined && !plan)) return APPROVAL;
  if (extended || key === "Space" || key === "Tab" || key === "Left" || key === "Right" || key === "Backspace") {
    // Space で即時に確定する承認・権限画面もある。通常の設問の移動や選択には打鍵を通す。
    if (plan || personOnly || claudeApproval || codexApproval || PERSISTENT_GRANT.test(body) ||
      /\b(?:esc to reject all|change (?:approval mode|permissions)|select (?:approval mode|permissions)|permission required)\b/iu.test(body)) {
      return APPROVAL;
    }
    return inputBoxIsShellMode(extractClaudeInputBox(text)) ? PROTECTED : undefined;
  }
  if (key !== "Enter") return undefined;
  if (inputBoxIsShellMode(extractClaudeInputBox(text))) return PROTECTED;
  let selectedIndex = lines.length - 1;
  while (selectedIndex >= 0 && !/^\s*[❯›▶>]\s+\S/u.test(lines[selectedIndex]!)) selectedIndex -= 1;
  const selection = selectedIndex < 0 ? "" : lines.slice(selectedIndex, selectedIndex + 3)
    .filter((line, index) => index === 0 || /^\s{4,}\S/u.test(line) && !/^\s*\d+\./u.test(line))
    .join(" ").replace(/\s+/gu, " ");
  if (PERSISTENT_GRANT.test(selection) || (selection === "" && PERSISTENT_GRANT.test(body))) return APPROVAL;
  if (plan && readyApprovalSelection(ansi) === null) return UNCLEAR;
  if (claudeApproval && !plan && !personOnly && readyApprovalSelection(ansi, true) === null) return UNCLEAR;
  if (codexApproval && selection === "") return UNCLEAR;
  return undefined;
}

function frameDigest(capture: PaneControlCapture): string {
  return createHash("sha256").update(capture.identity).update("\0").update(capture.screenState).update("\0").update(capture.ansi).digest("hex");
}

function cursorMoved(before?: PaneControlCursor, after?: PaneControlCursor): boolean {
  return before !== undefined && after !== undefined &&
    (before.x !== after.x || before.y !== after.y || before.on !== after.on);
}

async function processPaneControl(message: Request, ctx: HandlerContext, connection: ConnectionState): Promise<Result> {
  const { id, session, key, input, typed, modifiers, repeatCount, agySessionId, closeAgy, openAgy } = message;
  const result = { type: "pane_control_result", v: ctx.state.negotiatedVersion, id, session } as const;
  const fail = (error: string): Result => ({ ...result, ok: false, error });
  const previous = connection.frame;
  delete connection.frame;
  const capturedAt = Date.now();
  const epoch = ctx.state.paneControlHubEpoch;
  const current = () => !ctx.paneControlSignal?.aborted && epoch === ctx.state.paneControlHubEpoch &&
    !ctx.state.modeSetInFlight.has(session);
  if (session.length > 200 || /[\p{Cc}]/u.test(session) || ctx.paneControlSignal?.aborted) return fail(UNAVAILABLE);
  const meta = ctx.metadataStore?.get(session) ?? null;
  if (input !== undefined && !validPaneControlInput(input)) return fail(UNAVAILABLE);
  if (modifiers !== undefined && (!validPaneControlModifiers(modifiers) ||
    (key === undefined && (input === undefined || typed !== true || !validPaneControlModifiedCharacter(input))))) return fail(UNAVAILABLE);
  if (repeatCount !== undefined && !validPaneControlRepeat(key, modifiers, repeatCount)) return fail(UNAVAILABLE);
  const extended = repeatCount !== undefined || modifiers !== undefined || (key !== undefined && isExtendedPaneControlKey(key, 0));
  if (agySessionId !== undefined) {
    if (agySessionId.length !== 36 || !isConversationUuid(agySessionId) || meta?.agent !== "agy" || meta.providerSessionId !== agySessionId ||
      ctx.sessionManager.captureAgyPaneControl === undefined) return fail(UNAVAILABLE);
  } else if (ctx.sessionManager.capturePaneControl === undefined || paneControlAgent(meta, session) === null) {
    return fail(UNAVAILABLE);
  }

  type ReadFrame = { capture: PaneControlCapture; text: string; startedAt: number };
  const readFrame = async (): Promise<ReadFrame | string> => {
    const startedAt = Date.now();
    const capture = agySessionId === undefined
      ? await ctx.sessionManager.capturePaneControl!(session)
      : await ctx.sessionManager.captureAgyPaneControl!(session, agySessionId, openAgy === true, current);
    if (capture === null || ctx.paneControlSignal?.aborted) return UNAVAILABLE;
    if (Buffer.byteLength(capture.ansi, "utf8") > MAX_RAW_BYTES) return TOO_LARGE;
    // SGR conceal の文字は画面を見ている人にも見えない。平文化して返さない。
    if (concealedText(capture.ansi)) return PROTECTED;
    const text = paneControlText(capture.ansi);
    if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return TOO_LARGE;
    if (text.trim().length === 0) return UNAVAILABLE;
    return protectedScreen(capture.ansi, text) ? PROTECTED : { capture, text, startedAt };
  };
  const frameResult = (frame: ReadFrame): Result => {
    const frameId = randomUUID();
    const cursor = frame.capture.cursor;
    const trailingCount = Math.max(0, (cursor?.y ?? 0) + 1 - frame.text.split("\n").length);
    const tailFits = trailingCount <= MAX_TEXT_BYTES - Buffer.byteLength(frame.text, "utf8");
    const trailingRows = tailFits ? "\n".repeat(trailingCount) : "";
    const text = frame.text + trailingRows;
    connection.frame = { id: frameId, session, ...(agySessionId === undefined ? {} : { agySessionId }),
      capturedAt: frame.startedAt, digest: frameDigest(frame.capture), ...(cursor === undefined ? {} : { cursor }) };
    const ansi = paneControlAnsi(frame.capture.ansi, text, trailingRows);
    return { ...result, ok: true, text, ...(ansi === undefined ? {} : { ansi }),
      ...(cursor === undefined || !tailFits ? {} : { cursor }), paneControlKeys: 1, paneControlMove: 1, frameId };
  };
  if (key === undefined && input === undefined && closeAgy !== true) {
    const frame = await readFrame();
    return typeof frame === "string" ? fail(frame) : frameResult(frame);
  }
  if ((key !== undefined && !PANE_CONTROL_KEYS.includes(key)) || previous === undefined || previous.id !== message.frameId ||
    previous.session !== session || previous.agySessionId !== agySessionId ||
    capturedAt - previous.capturedAt > PANE_CONTROL_FRAME_TTL_MS) return fail(REFRESH);

  const leaseId = randomUUID();
  try {
    if (await ctx.hubLink.waitUntilReady?.(1_000) === false || !current()) return fail(BUSY);
    const lease = await ctx.hubRpc<Extract<HubServerMessage, { type: "pane_control_begin_result" }>>({
      type: "pane_control_begin", session, id: leaseId, capturedAt: previous.capturedAt,
    }, leaseId, 1_500).catch(() => undefined);
    if (lease?.type !== "pane_control_begin_result" || lease.leaseUntil === undefined || !current()) return fail(BUSY);
    const frame = await readFrame();
    if (typeof frame === "string") return fail(frame);
    if (frameDigest(frame.capture) !== previous.digest || cursorMoved(previous.cursor, frame.capture.cursor)) return fail(REFRESH);
    if (key !== undefined || input !== undefined) {
      const blocked = keyGuard(session, key ?? "Space", frame.capture.ansi, frame.text, ctx.homeDir, extended);
      if (blocked !== undefined) return fail(blocked);
      if (input !== undefined && /^\s*!/u.test(input)) return fail(PROTECTED);
      if ((input !== undefined || extended) && (screenShowsCancellableChoice(frame.capture.ansi) ||
        /\b(?:permission request|requires your approval|allow (?:once|for this session)|always allow|approve (?:and|this)|run this command)\b|\[(?:y\/n|yes\/no)\]/iu
          .test(frame.text.split("\n").slice(-20).join(" ")))) return fail(APPROVAL);
    }
    const active = () => current() && Date.now() + PANE_CONTROL_COMMAND_TIMEOUT_MS < lease.leaseUntil!;
    if (!active()) return fail(BUSY);
    const send = async () => {
      if (key !== undefined) return frame.capture.send(key, active, modifiers, repeatCount);
      if (input !== undefined) return modifiers === undefined
        ? frame.capture.input?.(input, active, typed)
        : frame.capture.send(input, active, modifiers);
      return frame.capture.close?.(active);
    };
    try {
      if (!await send()) return fail("pane_control_unconfirmed");
    } catch (error) {
      return fail(error instanceof UnsupportedPaneControlKeyError ? "pane_control_unsupported_key" : "pane_control_unconfirmed");
    }
    if (message.returnFrame === true && closeAgy !== true) {
      // 送信が確定した後の読み直しは任意。新しい画面が保護対象・別端末・時間切れでも送信結果は成功のまま。
      const withinLease = () => current() && Date.now() < lease.leaseUntil!;
      const controller = new AbortController();
      const deadline = timeout(FOLLOWUP_FRAME_MS, UNAVAILABLE, { signal: controller.signal }).catch(() => UNAVAILABLE);
      try {
        // 画面が変わるまでは同じフレームを配り直さない。端末から入力の反映を待って、新しい ID を発行する。
        for (let attempt = 0; attempt < 3 && withinLease(); attempt += 1) {
          await sleep(RENDER_SAMPLE_MS);
          if (!withinLease()) break;
          const updated = await Promise.race([readFrame().catch(() => UNAVAILABLE), deadline]);
          if (!withinLease() || typeof updated === "string" || updated.capture.identity !== frame.capture.identity) break;
          if (frameDigest(updated.capture) !== previous.digest || cursorMoved(previous.cursor, updated.capture.cursor)) {
            return frameResult(updated);
          }
        }
      } finally {
        controller.abort();
      }
    } else {
      await sleep(KEY_RENDER_MS);
    }
    return { ...result, ok: true };
  } finally {
    try { ctx.hubLink.send({ type: "pane_control_end", session, id: leaseId }); }
    catch { /* hub は接続終了か期限で押さえを放す。 */ }
  }
}

export const paneControlHandlers: HandlerRegistry = {
  pane_control: (message, ctx) => {
    const connection = connections.get(ctx.state) ?? { busy: false };
    connections.set(ctx.state, connection);
    const fail = (error: string): Result =>
      ({ type: "pane_control_result", v: ctx.state.negotiatedVersion, id: message.id, session: message.session, ok: false, error });
    if (connection.busy) {
      ctx.writer.write(fail(BUSY));
      return;
    }
    connection.busy = true;
    const task = processPaneControl(message, ctx, connection)
      .catch((error) => fail(error instanceof AgyPaneControlError ? error.code : UNAVAILABLE))
      .then((result) => { if (!ctx.paneControlSignal?.aborted) ctx.writer.write(result); })
      .finally(() => { connection.busy = false; });
    ctx.trackBackground(task);
  },
};
