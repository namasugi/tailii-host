export type ClaudeApiDenial = "authentication" | "forbidden";

// 2.1.345 と 2.1.346 は 401 と一般の 403 の両方を authentication_failed と記録する。
// Claude Code が付けた行頭の形式だけを読み、API 本文中の数字や /login の引用は根拠にしない。
const API_ERROR_PREFIX = /^(?<lead>(?:(?:Failed to authenticate|Please run \/login)\s*[.·]\s+)?)API Error: (?<status>401|403)(?=\s|$)/u;
const LOGIN_REQUIRED = /^(?:Login expired|Not logged in) · Please run \/login(?:\s|$)/u;

export function claudeApiHttpStatusFromText(value: unknown): 401 | 403 | undefined {
  if (typeof value !== "string") return undefined;
  const status = API_ERROR_PREFIX.exec(value.trimStart())?.groups?.status;
  if (status === "401") return 401;
  if (status === "403") return 403;
  return undefined;
}

export function claudeApiDenial(value: unknown, status?: unknown): ClaudeApiDenial | undefined {
  if (status === 401) return "authentication";
  if (status === 403) return "forbidden";
  if (typeof value !== "string") return undefined;
  const textStatus = claudeApiHttpStatusFromText(value);
  if (textStatus === 403) return "forbidden";
  if (textStatus === 401 || LOGIN_REQUIRED.test(value.trimStart())) return "authentication";
  return undefined;
}

export const CLAUDE_OAUTH_ORG_GUIDANCE = "Claude Code の利用が制限されています。所属組織やアカウントの利用条件を確認してください";
export const CLAUDE_API_FORBIDDEN_GUIDANCE = "API がリクエストを拒否しました";
export const CLAUDE_API_AUTH_UNKNOWN_GUIDANCE = "API リクエストが通りませんでした。認証状態や利用条件を確認してください";

export function claudeApiForbiddenDetail(text: string | null): string | undefined {
  if (text === null) return undefined;
  const trimmed = text.trimStart();
  const prefix = API_ERROR_PREFIX.exec(trimmed)?.groups;
  return prefix?.status === "403" ? trimmed.slice(prefix.lead?.length ?? 0) : undefined;
}

export function claudeApiDenialTranscriptText(error: unknown, text: string, status: unknown): string {
  if (error === "oauth_org_not_allowed") return CLAUDE_OAUTH_ORG_GUIDANCE;
  if (error !== "authentication_failed") return text;
  const denial = claudeApiDenial(text, status);
  if (denial === "authentication") return text;
  if (denial === "forbidden") return claudeApiForbiddenDetail(text) ?? CLAUDE_API_FORBIDDEN_GUIDANCE;
  return CLAUDE_API_AUTH_UNKNOWN_GUIDANCE;
}
