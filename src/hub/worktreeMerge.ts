import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { canonicalPath } from "../shared/paths.js";
import { gitMergeCheck, parseWorktreeList, recordVerifiedSquash, runGit, runMergeTree } from "../services/gitService.js";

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

export function mergePrompt(check: MergeCheck, options: MergeOptions, commitTemplate?: string): string {
  const intent: MergeIntent = { ...options, sourceHead: check.sourceHead, targetHead: check.targetHead,
    sourcePath: check.sourcePath, targetPath: check.targetLocation.path ?? null,
    ...(commitTemplate?.trim() ? { commitTemplate } : {}) };
  const location = check.targetLocation.path;
  return [
    PREFIX + JSON.stringify({ ...intent, aheadCount: check.aheadCount }),
    `${check.branch} を ${check.target} へ取り込んでください。取り込むコミットは ${check.aheadCount} 件です。`,
    "本体やほかのワークツリーのブランチを切り替えず、既存の未コミットの変更に触れないでください。stash と push は行わないでください。",
    ...(check.uncommittedCount > 0
      ? [commitTemplate?.trim() || "先に会話のワークツリーで git status と差分を確認し、作業内容に合ったメッセージで変更をコミットしてください。"] : []),
    location !== undefined ? `取り込み先の作業フォルダ ${JSON.stringify(location)} で取り込んでください。`
      : "OS の一時フォルダに tailii-merge- で始まる一意のパスを用意し、git worktree add <パス> <取り込み先> で取り込み先を出してください。そこで取り込み、最後に git worktree remove <パス> で片付けてください。",
    "未追跡や無視対象の内容も含め、既存の作業を消さないでください。reset --hard や強制削除は行わないでください。",
    `取り込み元の確認時 HEAD は ${check.sourceHead}、取り込み先の確認時 HEAD は ${check.targetHead} です。`,
    "先行コミット後に改めて、マージ直前の対象ブランチ・作業フォルダ・HEAD が確認時のままか調べてください。共通祖先からの取り込み側の変更パス（改名の前後を含む）を、取り込み先の staged・unstaged・untracked のパスと突き合わせ、親子ディレクトリも重複扱いにしてください。対象が動いた場合、重複がある場合、既にステージされた変更がある場合は中止して知らせてください。",
    options.method === "squash"
      ? "git merge --squash --no-overwrite-ignore で取り込み、取り込みによる差分だけを 1 コミットにまとめてください。既にステージされた変更があれば中止してください。"
      : "git merge --no-ff --no-overwrite-ignore で、元のコミットを保ったまま取り込んでください。",
    options.onConflict === "resolve" ? "衝突したら取り込みによる変更だけを解決してください。"
      : options.method === "merge" ? "衝突したら git merge --abort で取り込みを中止し、衝突したファイルを知らせてください。"
        : "スカッシュでは git merge --abort が使えません。実行前に git merge-tree で競合を確認し、競合時は実行せずにファイルを知らせてください。スカッシュ中に予期せぬ競合が生じた場合は、取り込みで触れたパスだけを開始時の HEAD から復元して中止してください。",
    options.method === "squash"
      ? "取り込み先のコミットのツリーにマージ結果が入ったことを確認し、そのコミットのハッシュを報告してください。"
      : "取り込み先に無いコミットが 0 件になったことを確認し、マージコミットのハッシュを報告してください。",
  ].join("\n");
}

export async function verifyMerge(cwd: string, before: MergeCheck, method: MergeOptions["method"]): Promise<MergeCheck | undefined> {
  const after = await gitMergeCheck(cwd, before.target);
  if ("error" in after || after.repoRoot !== before.repoRoot || after.branch !== before.branch ||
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

export async function removeTemporaryMergeWorktree(before: MergeCheck): Promise<void> {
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
