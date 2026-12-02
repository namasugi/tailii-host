import { stripInvisibleForComparison } from "../shared/invisibleText.js";

export type OpsPermissionMode = "default" | "acceptEdits" | "plan";

export function isOpsNormalPermissionMode(mode: unknown): mode is OpsPermissionMode {
  return mode === "default" || mode === "acceptEdits" || mode === "plan";
}

/** 端末が通常の発話として扱えない制御入力は、文字の正規化後も拒否する。 */
export function opsTerminalPromptSafe(text: string): boolean {
  return !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text) &&
    !/^[!/]/.test(stripInvisibleForComparison(text.normalize("NFKC")).trimStart());
}

export const OPS_PERMISSION_CHANGED = "ops_permission_changed";
/**
 * 端末の Claude への送信で「どの許可モードでもよい」を表す期待値。利用者がアプリのタスクの設定
 * 「承認なしの実行設定を許可」をオンにしている間の `ops chat` の送信で使う（オートの会話にも送れる）。
 */
export const OPS_ANY_PERMISSION_MODE = "*";
export const OPS_LITERAL_REQUIRED = "ops_literal_required";
