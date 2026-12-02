export type CodexTurnErrorKind = "usage_limit" | "spend_limit" | "other";
export type CodexSpendScope = "apiKey" | "project" | "organization";

export interface CodexTurnError {
  errorKind?: CodexTurnErrorKind;
  spendScope?: CodexSpendScope;
}

/** App Server の camelCase と、rollout に保存される snake_case の両方を読む。 */
export function codexErrorKind(info: unknown): CodexTurnError & { errorKind: CodexTurnErrorKind } {
  const keys = typeof info === "object" && info !== null && !Array.isArray(info) ? Object.keys(info) : [];
  const kind = keys.length === 1 ? keys[0] : info;
  switch (kind) {
    case "usageLimitExceeded":
    case "usage_limit_exceeded":
      return { errorKind: "usage_limit" };
    case "apiKeySpendLimitExceeded":
    case "api_key_spend_limit_exceeded":
      return { errorKind: "spend_limit", spendScope: "apiKey" };
    case "projectSpendLimitExceeded":
    case "project_spend_limit_exceeded":
      return { errorKind: "spend_limit", spendScope: "project" };
    case "organizationSpendLimitExceeded":
    case "organization_spend_limit_exceeded":
      return { errorKind: "spend_limit", spendScope: "organization" };
    default:
      return { errorKind: "other" };
  }
}

export function codexTurnError(error: unknown): CodexTurnError & { errorKind: CodexTurnErrorKind } {
  if (typeof error !== "object" || error === null) return codexErrorKind(undefined);
  const record = error as Record<string, unknown>;
  return codexErrorKind(record["codexErrorInfo"] ?? record["codex_error_info"]);
}

const SPEND_SCOPE_LABELS: Record<CodexSpendScope, string> = {
  apiKey: "API キー",
  project: "プロジェクト",
  organization: "組織",
};

export function codexLimitMessage(error: CodexTurnError, resetsAt?: string): string | null {
  if (error.errorKind === "spend_limit") {
    const scope = error.spendScope === undefined ? "" : `${SPEND_SCOPE_LABELS[error.spendScope]}の`;
    return `${scope}支出上限に達しました`;
  }
  if (error.errorKind !== "usage_limit") return null;
  const reset = resetsAt === undefined ? null : new Date(resetsAt);
  const when = reset !== null && Number.isFinite(reset.getTime())
    ? `（${reset.getMonth() + 1}月${reset.getDate()}日${reset.getHours()}時${reset.getMinutes()}分に回復）`
    : "";
  return `使用量の上限に達しました${when}`;
}
