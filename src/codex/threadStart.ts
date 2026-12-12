/** 新規作成の応答まで、AGENTS.md を読む Codex の 5 分と起動処理の余裕を取る。 */
export const CODEX_THREAD_START_TIMEOUT_MS = 330_000;
export const CODEX_HUB_THREAD_START_TIMEOUT_MS = 375_000;
export const CODEX_SESSION_START_TIMEOUT_MS = 390_000;

export const CODEX_TERMINAL_FAILED = "codex_terminal_failed";

export function codexTerminalFailedMessage(threadId: string): string {
  return `Codex の会話 ${threadId} は作成されましたが、端末を開けませんでした。`;
}

export const CODEX_START_REJECTED = "codex_start_rejected";
export const CODEX_START_UNCERTAIN = "codex_start_uncertain";
export const CODEX_START_UNCERTAIN_MESSAGE = "Codex の会話が作られたか確認できません。会話一覧を確認してください。";

export class CodexThreadStartUncertainError extends Error {}
