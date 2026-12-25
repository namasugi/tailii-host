// codexAutoReview.ts
// Codex の自動レビュー（承認の要る操作を、利用者の代わりに別のモデルが審査する）の結果を操作カードへ載せる
// （codex-auto-review）。設計は docs/codex-auto-review.md。
//   - live: App Server の item/autoApprovalReview/*。対象の項目が終わるまで控えて、そのカードに付ける
//   - rollout: 審査の通知は保存されない。断られた操作について Codex がモデルへ返す文から読む
// 断られた操作のカードは、両方で同じ番号・同じ見出しにする。chatContentKey は番号で照合するので、違うと切断後の
// 読み直しで二重に出る。

import { createHash } from "node:crypto";
import { notRunToolLabel } from "../chat/notRunToolLabel.js";
import type { ToolActivity, ToolAutoReview, ToolDenialKind } from "../protocol.js";

const REASON_LIMIT = 2_000;
const TARGET_LIMIT = 200;
const RESULT_LIMIT = 64;

const DENIED_TEXT = "This action was rejected due to unacceptable risk.";
const FAILED_PREFIX = "Automatic approval review failed: ";
const TIMED_OUT_TEXT = "The automatic permission approval review did not finish before its deadline.";
/** 利用者が決めたときの文。 */
const USER_DECISIONS: Readonly<Record<string, ToolDenialKind>> = {
  "rejected by user": "user-rejected",
  "patch rejected by user": "user-rejected",
  "user rejected MCP tool call": "user-rejected",
  "user cancelled MCP tool call": "cancelled",
  "MCP tool call cancelled before approval": "cancelled",
};

/** 操作が実行されなかった理由。 */
export interface CodexRefusal {
  denial: ToolDenialKind;
  autoReview?: ToolAutoReview;
}

/** 審査の結果。`aborted` は、審査中に利用者が止めたもの。 */
export type CodexReviewResult = ToolAutoReview | "aborted";

// MARK: - カード

/** 実行されなかった操作のカードにする。 */
export function refusedActivity(activity: ToolActivity, refusal: CodexRefusal): ToolActivity {
  const refused: ToolActivity = { ...activity, label: notRunToolLabel(activity.label), ...refusal };
  if (activity.name === "MCP") {
    // 断られただけで、接続や操作の失敗ではない。エラーの文は理由と同じなので出さない。
    delete refused.outcome;
    delete refused.description;
    refused.descriptionTruncated = false;
    delete refused.mcpErrorMiddleTruncated;
    delete refused.mcpErrorFingerprint;
  }
  return refused;
}

/** 終わった項目が実行されなかったなら、その理由（実行された項目は null）。 */
export function codexItemRefusal(status: unknown, review: CodexReviewResult | undefined): CodexRefusal | null {
  if (status === "completed") return null;
  if (review === "aborted") return { denial: "cancelled" };
  if (review !== undefined && review.status !== "approved") return { denial: "auto-review", autoReview: review };
  return status === "declined" ? { denial: "user-rejected" } : null;
}

/**
 * スクリプトから呼んで断られたコマンドの番号。live の番号（exec-…）は記録に残らないことがあるので、どちらからも
 * 作れるもので揃え、開き直したときに二重にしない。同じターンで同じコマンドがまた断られたら、同じカードになる。
 */
export function refusedCommandId(turnId: unknown, activity: ToolActivity): string {
  if (typeof turnId !== "string") return activity.id;
  return `codex-refused-${createHash("sha256").update(`${turnId}\n${activity.command ?? ""}`).digest("hex").slice(0, 24)}`;
}

// MARK: - 記録（rollout）に残る文

/** 断られた操作について Codex がモデルへ返す文から、理由を読む。断られた文でなければ null。 */
export function codexRefusalFromText(message: string): CodexRefusal | null {
  const text = message.trim();
  if (Object.hasOwn(USER_DECISIONS, text)) return { denial: USER_DECISIONS[text]! };
  if (text.startsWith(DENIED_TEXT)) {
    // 最後の行はモデルへの指示なので外す。
    const reason = /\nReason: ([\s\S]*)\n/u.exec(text)?.[1];
    return { denial: "auto-review", autoReview: { status: "denied", ...reasonField(reason) } };
  }
  if (text.startsWith(FAILED_PREFIX)) {
    const [reason] = text.slice(FAILED_PREFIX.length).split("\n", 1);
    return { denial: "auto-review", autoReview: { status: "failed", ...reasonField(reason) } };
  }
  return text.startsWith(TIMED_OUT_TEXT) ? { denial: "auto-review", autoReview: { status: "timed_out" } } : null;
}

const EXEC_REJECTED_RE =
  /^(?:exec_command failed: CreateProcess \{ message: "Rejected\(\\"([\s\S]*?)\\"\)" \}|approval policy is [^;]+; reject command)/u;
/** 決まり（execpolicy）や承認の設定で断られた文。Codex は起動の失敗も `Rejected` で返すので、知らない文は断りと数えない。 */
const POLICY_REJECTED_RE = /^(?:`[\s\S]*` rejected: |approval required by policy|rejected by configuration$)/u;

/**
 * コマンドの呼び出しの結果から、断られた理由を読む。結果がその文で始まるものだけを数える。出力の途中にある文は、
 * スクリプトが断りを受け止めて続けたものか、同じ文の入ったファイルを表示しただけかを、見分けられない。
 */
export function codexExecRefusal(output: string): CodexRefusal | null {
  const match = EXEC_REJECTED_RE.exec(output.startsWith("Script failed\n")
    ? output.slice(output.lastIndexOf("Script error:\n") + "Script error:\n".length)
    : output);
  if (match === null) return null;
  if (match[1] === undefined) return { denial: "permission-rule" };
  const message = unescapeDebug(unescapeDebug(match[1]));
  return codexRefusalFromText(message) ?? (POLICY_REJECTED_RE.test(message) ? { denial: "permission-rule" } : null);
}

/** Rust の Debug 表記（`\"`・`\\`・`\n` など）を元の文字へ戻す。 */
function unescapeDebug(text: string): string {
  return text.replace(/\\(?:u\{([\da-f]{1,6})\}|([\s\S]))/gu, (whole, hex: string | undefined, char: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return char === "n" ? "\n" : char === "t" ? "\t" : char === "r" ? "\r" : char ?? whole;
  });
}

// MARK: - live

/** 会話 1 つぶんの審査の控え。 */
export class CodexAutoReviews {
  private readonly results = new Map<string, CodexReviewResult>();
  private readonly running = new Set<string>();

  /** 審査が進んでいるか（同じ内容の英語の警告を省く判定に使う）。 */
  get isRunning(): boolean {
    return this.running.size > 0;
  }

  started(params: Record<string, unknown>): void {
    const id = params["reviewId"];
    if (typeof id !== "string") return;
    if (this.running.size >= RESULT_LIMIT) this.running.clear();
    this.running.add(id);
  }

  /** 審査の結果を控える。カードにならない操作（接続先など）が止められたときは、注記にする内容を返す。 */
  completed(params: Record<string, unknown>): { reviewId: string; text: string } | null {
    const reviewId = params["reviewId"];
    if (typeof reviewId === "string") this.running.delete(reviewId);
    const result = reviewResult(params["review"]);
    if (result === null) return null;
    const action = asRecord(params["action"]);
    const target = params["targetItemId"];
    if (typeof target === "string" && ["command", "applyPatch", "mcpToolCall"].includes(String(action?.["type"]))) {
      if (this.results.size >= RESULT_LIMIT) this.results.delete(this.results.keys().next().value!);
      this.results.set(target, result);
      return null;
    }
    if (result === "aborted" || result.status === "approved" || typeof reviewId !== "string") return null;
    return { reviewId, text: unlinkedReviewText(actionSummary(action), result) };
  }

  /** 終わった項目の審査の結果を取り出す。 */
  take(itemId: string): CodexReviewResult | undefined {
    const result = this.results.get(itemId);
    this.results.delete(itemId);
    return result;
  }

  /** 終わらなかった審査を忘れる。結果は残す（許可されたコマンドが、ターンの後まで動くことがある）。 */
  turnEnded(): void {
    this.running.clear();
  }
}

/**
 * App Server の guardianWarning を会話の注記の文にする。出さないものは null。
 * 審査の結果はカードで見せるので、許可は常に、拒否・失敗・時間切れは審査の通知が来ているあいだだけ省く
 * （通知を送らない版では、この警告が唯一の知らせになる）。
 */
export function codexGuardianWarningText(message: string, reviewRunning: boolean): string | null {
  if (/^Automatic approval review approved\b/u.test(message)) return null;
  if (reviewRunning && /^Automatic approval review (?:denied|failed|timed out)\b/u.test(message)) return null;
  const stopped = /^Automatic approval review rejected too many approval requests for this turn(?: \((\d+) consecutive)?/u
    .exec(message);
  if (stopped === null) return `⚠️ Codex セキュリティ警告: ${message}`;
  const count = stopped[1] === undefined ? "" : `（${stopped[1]} 回連続）`;
  return `⚠️ 自動レビューの拒否が続いたため、Codex がターンを中断しました${count}。`;
}

const RISK_LABELS = { low: "低", medium: "中", high: "高", critical: "重大" } as const;

function unlinkedReviewText(action: string, review: ToolAutoReview): string {
  const verdict = review.status === "timed_out" ? "が時間内に終わりませんでした"
    : review.status === "failed" ? "が判定を返せませんでした" : "が止めました";
  const risk = review.risk === undefined ? "" : `（リスク ${RISK_LABELS[review.risk]}）`;
  return `⚠️ Codex の自動レビュー${verdict}: ${action}${risk}${review.reason === undefined ? "" : `\n${review.reason}`}`;
}

function actionSummary(action: Record<string, unknown> | null): string {
  const text = (key: string): string | null => {
    const value = action?.[key];
    return typeof value === "string" && value.length > 0 ? clip(value, TARGET_LIMIT) : null;
  };
  switch (action?.["type"]) {
    case "networkAccess": return `${text("host") ?? text("target") ?? "外部"} への接続`;
    case "execve": {
      const argv = action["argv"];
      return Array.isArray(argv) && argv.length > 0
        ? clip(argv.map(String).join(" "), TARGET_LIMIT) : text("program") ?? "コマンド";
    }
    case "writeStdin": return "動いているコマンドへの入力";
    case "requestPermissions": return "権限の追加";
    default: return text("command") ?? "操作";
  }
}

function reviewResult(value: unknown): CodexReviewResult | null {
  const review = asRecord(value);
  const risk = isReviewRisk(review?.["riskLevel"]) ? { risk: review["riskLevel"] } : {};
  const rationale = typeof review?.["rationale"] === "string" ? review["rationale"] : undefined;
  switch (review?.["status"]) {
    case "approved": return { status: "approved", ...risk, ...reasonField(rationale) };
    case "denied":
      // 判定を読み取れなかったときも denied で届く。危険と判断されたわけではないので分ける。
      return rationale?.startsWith(FAILED_PREFIX) === true
        ? { status: "failed", ...reasonField(rationale.slice(FAILED_PREFIX.length).split("\n", 1)[0]) }
        : { status: "denied", ...risk, ...reasonField(rationale) };
    case "timedOut": return { status: "timed_out" };
    case "aborted": return "aborted";
    default: return null;
  }
}

function reasonField(value: string | undefined): { reason?: string } {
  const reason = value?.trim();
  return reason === undefined || reason.length === 0 ? {} : { reason: clip(reason, REASON_LIMIT) };
}

function isReviewRisk(value: unknown): value is NonNullable<ToolAutoReview["risk"]> {
  return typeof value === "string" && Object.hasOwn(RISK_LABELS, value);
}

function clip(text: string, limit: number): string {
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit).join("")}…` : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
