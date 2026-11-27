import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { canonicalPath } from "../shared/paths.js";
import { gitMergeCheck, parseWorktreeList, recordVerifiedSquash, runGit, runMergeTree } from "../services/gitService.js";

import type { TaskMergeCheckpoint, TaskMergeFailure, TaskMergeResult } from "../tasks/types.js";
import type { GitMergeCheckResult } from "../protocol.js";

const PREFIX = "Tailii-Worktree-Merge: ";

export type MergeOptions = {
  target: string;
  method: "merge" | "squash";
  onConflict: "stop" | "resolve";
  endAfter: boolean;
  allowTargetAdvance?: boolean;
};
export type MergeCheck = Exclude<GitMergeCheckResult, { error: string }>;
export type MergeIntent = MergeOptions & { sourceHead: string; targetHead: string; sourcePath?: string; targetPath?: string | null; commitTemplate?: string };

export function parseMergeIntent(text: string): MergeIntent | null | undefined {
  if (!text.startsWith(PREFIX)) return undefined;
  try {
    const value = JSON.parse(text.slice(PREFIX.length).split("\n", 1)[0] ?? "");
    return typeof value.target === "string" && value.target.length > 0 &&
      (value.method === "merge" || value.method === "squash") &&
      (value.onConflict === "stop" || value.onConflict === "resolve") &&
      typeof value.endAfter === "boolean" &&
      (value.allowTargetAdvance === undefined || typeof value.allowTargetAdvance === "boolean") &&
      (value.commitTemplate === undefined || typeof value.commitTemplate === "string") &&
      (value.sourcePath === undefined || typeof value.sourcePath === "string") &&
      (value.targetPath === undefined || value.targetPath === null || typeof value.targetPath === "string") &&
      /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value.sourceHead) && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value.targetHead)
      ? value : null;
  } catch { return null; }
}

export function mergeCheckError(check: GitMergeCheckResult): string | undefined {
  if ("error" in check) return check.error;
  if (check.busy !== undefined) return "merge_target_busy";
  if ((check.targetLocation.stagedCount ?? 0) > 0 || (check.targetLocation.overlapPaths?.length ?? 0) > 0) return "merge_target_dirty";
  if (check.aheadCount === 0 && check.uncommittedCount === 0) return "merge_nothing_to_do";
  return undefined;
}

/** 自動取り込みだけは予測できた競合を送信前に止め、要対応に理由を残す。 */
export function autoMergeCheckFailure(check: GitMergeCheckResult, onConflict: MergeOptions["onConflict"]): TaskMergeFailure | undefined {
  if ("error" in check) return check.targetOperation === undefined ? { error: "merge_incomplete" } : {
    error: "merge_target_operation", targetPath: check.targetOperation.path, targetName: check.targetOperation.name,
  };
  if (check.busy !== undefined) return undefined;
  const { targetLocation } = check;
  const targetPath = targetLocation.path;
  const targetName = targetLocation.kind === "worktree" ? targetLocation.name : undefined;
  const location = { targetPath, targetName };
  const paths = targetLocation.overlapPaths ?? [];
  if ((targetLocation.stagedCount ?? 0) > 0) return {
    error: "merge_target_staged", pathCount: targetLocation.stagedCount, paths: targetLocation.stagedPaths, ...location,
  };
  if (paths.length > 0) return {
    error: "merge_target_overlap", paths: paths.slice(0, 3), pathCount: paths.length, ...location,
  };
  const conflict = onConflict === "stop" ? mergeConflictFailure(check) : undefined;
  if (conflict !== undefined) return conflict;
  if (check.aheadCount === 0 && check.uncommittedCount === 0) return { error: "merge_nothing_to_do" };
  return undefined;
}

/** 衝突の見込みか、取り込み後に Git に残った競合を記録する。 */
export function mergeConflictFailure(check: MergeCheck, paths = check.conflictPaths): TaskMergeFailure | undefined {
  if (paths === undefined || paths.length === 0) return undefined;
  return {
    error: "merge_conflict", paths: paths.slice(0, 3), pathCount: paths.length,
    targetPath: check.targetLocation.path, targetName: check.targetLocation.kind === "worktree" ? check.targetLocation.name : undefined,
  };
}

export function mergePrompt(check: MergeCheck, options: MergeOptions, commitTemplate?: string): string {
  const intent: MergeIntent = { ...options, sourceHead: check.sourceHead, targetHead: check.targetHead,
    sourcePath: check.sourcePath, targetPath: check.targetLocation.path ?? null,
    ...(commitTemplate?.trim() ? { commitTemplate } : {}) };
  const location = check.targetLocation.path;
  const conflictHandling = options.method === "merge"
    ? "取り込み先で予期せず競合した場合は、直ちに git merge --abort で元に戻してください。"
    : "スカッシュでは git merge --abort が使えません。予期せず競合した場合は、取り込みで触れたパスだけを開始時の HEAD から復元してください。";
  return [
    PREFIX + JSON.stringify({ ...intent, aheadCount: check.aheadCount }),
    `${check.branch} を ${check.target} へ取り込んでください。取り込むコミットは ${check.aheadCount} 件です。`,
    "本体やほかのワークツリーのブランチを切り替えず、既存の未コミットの変更に触れないでください。stash と push は行わないでください。",
    "Git のパスやブランチ名はリテラルとして引数に渡し、シェルで安全に引用してください。",
    `最初に取り込み元が ${JSON.stringify(check.sourcePath)} の ${JSON.stringify(check.branch)} で HEAD が ${check.sourceHead} と一致することを確かめてください。違っていたら中止してください。`,
    ...(check.uncommittedCount > 0
      ? [commitTemplate?.trim() || "先に会話のワークツリーで git status と差分を確認し、作業内容に合ったメッセージで変更をコミットしてください。"] : []),
    "未追跡や無視対象の内容も含め、既存の作業を消さないでください。reset --hard や強制削除は行わないでください。",
    `取り込み元の確認時 HEAD は ${check.sourceHead}、取り込み先の確認時 HEAD は ${check.targetHead} です。`,
    ...(options.onConflict === "resolve" ? [
      "コミットが必要なら済ませ、取り込み先に変更を加える前に、確認時の取り込み先 HEAD と現在の取り込み元 HEAD を git merge-tree --write-tree で比較してください。競合の見込みがある場合は最初から次の手順で解決してください。競合かどうか確かめられなければ中止してください。",
      "取り込み元のワークツリーがクリーンであることと、取り込み先の HEAD が確認時のままであることを確かめ、取り込み元で git merge --no-ff --no-commit --no-overwrite-ignore <確認時の取り込み先 HEAD> を実行してください。",
      "競合箇所を変えた取り込み先のコミットを読み、両方の変更の意図を残して解決してください。プロジェクトの決まりに従って関係するテストだけを流してください。両方の変更を残せない場合やテストが通らない場合は、取り込み元で git merge --abort を実行し、理由と競合ファイルを知らせて中止してください。",
      "解決とテストが済んだら取り込み元でマージをコミットし、その HEAD を取り込みに使ってください。",
    ] : []),
    location !== undefined ? `取り込み先の作業フォルダ ${JSON.stringify(location)} で取り込んでください。`
      : "取り込み先での作業が必要になってから、OS の一時フォルダに tailii-merge- で始まる一意のパスを用意し、git worktree add <パス> <取り込み先> で取り込み先を出してください。そこで取り込み、最後に git worktree remove <パス> で片付けてください。",
    "解決した場合も競合がなかった場合も、最後に確認した取り込み元 HEAD のコミット ID を取り込みの引数として使ってください。取り込み直前に取り込み先のブランチ・作業フォルダ・HEAD が確認時のままか調べてください。共通祖先からの、最終的な取り込み元 HEAD の変更パス（改名の前後を含む）を、取り込み先の staged・unstaged・untracked のパスと突き合わせ、親子ディレクトリも重複扱いにしてください。対象が動いた場合、重複がある場合、既にステージされた変更がある場合は中止して知らせてください。",
    ...(options.method === "squash" && options.onConflict === "stop"
      ? ["スカッシュを実行する前に git merge-tree で競合を確認し、競合時は実行せずにファイルを知らせてください。"] : []),
    options.method === "squash"
      ? "git merge --squash --no-overwrite-ignore で取り込み、取り込みによる差分だけを 1 コミットにまとめてください。既にステージされた変更があれば中止してください。"
      : "git merge --no-ff --no-overwrite-ignore で、元のコミットを保ったまま取り込んでください。",
    conflictHandling,
    options.onConflict === "resolve"
      ? "取り込み先を元の状態に戻し、その HEAD が確認時のままであることを確かめられ、まだ取り込み元で解決していなければ、上の取り込み元での解決手順を行ってください。取り込み先の状態を改めて確認し、1 度だけ取り込み直してください。元に戻せない場合や再び競合した場合は中止して知らせてください。"
      : "競合で中止した場合は、競合したファイルを知らせてください。",
    options.method === "squash"
      ? "取り込み先のコミットのツリーにマージ結果が入ったことを確認し、そのコミットのハッシュを報告してください。"
      : "取り込み先に無いコミットが 0 件になったことを確認し、マージコミットのハッシュを報告してください。",
  ].join("\n");
}

export async function verifyMerge(cwd: string, before: TaskMergeCheckpoint, method: MergeOptions["method"]): Promise<MergeCheck | undefined> {
  const after = await gitMergeCheck(cwd, before.target);
  if ("error" in after || after.repoRoot !== before.repoRoot || after.branch !== before.branch || after.sourcePath !== before.sourcePath ||
    after.uncommittedCount !== 0 || after.targetHead === before.targetHead) return undefined;
  const basePreserved = await runGit(after.repoRoot, ["merge-base", "--is-ancestor", before.targetHead, after.targetHead]);
  const sourcePreserved = await runGit(after.repoRoot, ["merge-base", "--is-ancestor", before.sourceHead, after.sourceHead]);
  if (!basePreserved.ok || !sourcePreserved.ok) return undefined;
  if (after.aheadCount === 0) return after;
  if (method !== "squash") return undefined;
  const [expected, actual] = await Promise.all([
    runMergeTree(after.repoRoot, before.targetHead, after.sourceHead, []),
    runGit(after.repoRoot, ["show", "-s", "--format=%P%n%T", after.targetHead]),
  ]);
  const [parent, tree] = actual.stdout.trim().split("\n");
  if (expected?.ok !== true || !actual.ok || parent !== before.targetHead || tree !== expected.stdout.trim()) return undefined;
  return await recordVerifiedSquash(after.sourcePath, after.branch, after.sourceHead, after.target, after.targetHead)
    ? after : undefined;
}

export function taskMergeCheckpoint(check: MergeCheck, resolve: boolean): TaskMergeCheckpoint {
  const { target, targetHead, sourceHead, sourcePath, repoRoot, branch, aheadCount } = check;
  const { kind, path, name } = check.targetLocation;
  const conflicts = resolve ? check.conflictPaths ?? [] : [];
  return { target, targetHead, sourceHead, sourcePath, repoRoot, branch, aheadCount, targetLocation: { kind, path, name },
    ...(conflicts.length > 0 ? { conflictPaths: conflicts.slice(0, 3), conflictCount: conflicts.length } : {}) };
}

export async function verifiedTaskMergeResult(
  before: TaskMergeCheckpoint, after: MergeCheck, mergedAtMs: number,
): Promise<TaskMergeResult> {
  const range = await runGit(before.repoRoot, ["rev-list", "--count", `${before.targetHead}..${after.sourceHead}`]);
  const count = range.ok ? Number(range.stdout.trim()) : before.aheadCount;
  return {
    target: before.target, aheadCount: 0, state: "merged", commit: after.targetHead,
    commitCount: Number.isSafeInteger(count) && count >= 0 ? count : before.aheadCount, mergedAtMs,
    resolvedPaths: before.conflictPaths,
    resolvedCount: before.conflictCount,
    targetPath: before.targetLocation.path,
    targetName: before.targetLocation.kind === "worktree" ? before.targetLocation.name : undefined,
  };
}

export async function removeTemporaryMergeWorktree(before: TaskMergeCheckpoint): Promise<void> {
  if (before.targetLocation.kind !== "none") return;
  const result = await runGit(before.repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  if (!result.ok) return;
  const tmp = canonicalPath(tmpdir());
  for (const entry of parseWorktreeList(result.stdout)) {
    if (entry.branch !== before.target || entry.lockReason !== null || !basename(entry.path).startsWith("tailii-merge-") ||
      dirname(canonicalPath(entry.path)) !== tmp) continue;
    // Non-forced removal preserves any unfinished or uncommitted work.
    await runGit(before.repoRoot, ["worktree", "remove", "--", entry.path]);
  }
}
