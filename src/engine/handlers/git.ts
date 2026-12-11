// engine/handlers/git.ts
// git ブラウズ/操作: status・diff・log・branch 一覧・checkout・discard・init・
// worktree 作成/削除。失敗は各 response の空/ok=false 形で返し error 封筒にしない。

import { randomUUID } from "node:crypto";
import {
  gitBranchList,
  gitCheckout,
  gitDiff,
  gitDiscard,
  gitInit,
  gitLog,
  gitStatus,
  gitWorktreeCreate,
  gitWorktreeRemove,
} from "../../services/gitService.js";
import { engineDiag, type HandlerRegistry } from "../context.js";
import { confirmUnusedWorktree, listWorktreesForApp, sweepOrphanWorktrees } from "../worktreeJanitor.js";
import { missingWorktreeFallback } from "../../shared/paths.js";

export const gitHandlers: HandlerRegistry = {
  git_merge_check_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const id = randomUUID();
      const result = await ctx.hubRpc<Extract<import("../../hub/hubProtocol.js").HubServerMessage, {
        type: "git_merge_check_result";
      }>>({
        type: "git_merge_check", id, path: message.path,
        ...(message.target === undefined ? {} : { target: message.target }),
      }, id, 15_000);
      const fields = "error" in result.result ? { error: result.result.error } : {
        ...result.result, targetLocation: { ...result.result.targetLocation, stagedPaths: undefined },
      };
      writer.write({ type: "git_merge_check_response", v, id: message.id, ...fields });
    } catch (error) {
      engineDiag(`git_merge_check_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({
        type: "git_merge_check_response", v, id: message.id,
        error: "取り込み先の状態を確認できませんでした。",
      });
    }
  },

  git_status_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    engineDiag(`git_status_request id=${message.id} path=${message.path}`);
    try {
      const status = await gitStatus(message.path);
      let mergeBusy: string | undefined;
      let mergeCanQueue: boolean | undefined;
      let mergeState: "queued" | "running" | undefined;
      if (status.repoRoot !== undefined) {
        const id = randomUUID();
        const result = await ctx.hubRpc<Extract<import("../../hub/hubProtocol.js").HubServerMessage, {
          type: "git_merge_busy_result";
        }>>({ type: "git_merge_busy", id, path: message.path, target: status.mergeTarget ?? "" }, id, 1_000).catch(() => undefined);
        mergeBusy = result?.busy;
        mergeCanQueue = result?.canQueue;
        mergeState = result?.mergeState;
      }
      writer.write({ type: "git_status_response", v, id: message.id, ...status,
        ...(mergeBusy === undefined ? {} : { mergeBusy }),
        ...(mergeCanQueue === true ? { mergeCanQueue } : {}),
        ...(mergeState === undefined ? {} : { mergeState }) });
    } catch (error) {
      engineDiag(`git_status_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({
        type: "git_status_response", v, id: message.id, isRepo: false,
        branch: "", upstream: null, ahead: 0, behind: 0, files: [],
      });
    }
  },

  git_diff_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitDiff(message.path, {
        file: message.file, staged: message.staged, commit: message.commit,
      });
      writer.write({ type: "git_diff_response", v, id: message.id, ...response });
    } catch (error) {
      engineDiag(`git_diff_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_diff_response", v, id: message.id, isRepo: false, diff: "", truncated: false });
    }
  },

  git_log_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitLog(message.path, message.limit);
      writer.write({ type: "git_log_response", v, id: message.id, ...response });
    } catch (error) {
      engineDiag(`git_log_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_log_response", v, id: message.id, isRepo: false, commits: [] });
    }
  },

  git_branch_list_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitBranchList(message.path);
      writer.write({ type: "git_branch_list_response", v, id: message.id, ...response });
    } catch (error) {
      engineDiag(`git_branch_list_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_branch_list_response", v, id: message.id, isRepo: false, branches: [] });
    }
  },

  git_checkout_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitCheckout(message.path, message.branch, message.create);
      writer.write({ type: "git_checkout_response", v, id: message.id, ...response });
    } catch (error) {
      engineDiag(`git_checkout_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({
        type: "git_checkout_response", v, id: message.id,
        ok: false, branch: message.branch, error: String(error),
      });
    }
  },

  git_discard_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitDiscard(message.path, message.files);
      writer.write({ type: "git_discard_response", v, id: message.id, ...response });
    } catch (error) {
      engineDiag(`git_discard_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_discard_response", v, id: message.id, ok: false, error: String(error) });
    }
  },

  git_init_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitInit(message.path);
      writer.write({ type: "git_init_response", v, id: message.id, ...response });
    } catch (error) {
      engineDiag(`git_init_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_init_response", v, id: message.id, ok: false, error: String(error) });
    }
  },

  git_worktree_create_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitWorktreeCreate(message.path, message.baseBranch);
      writer.write({ type: "git_worktree_create_response", v, id: message.id, ...response });
      // 同じリポジトリの孤児を掃除する。作成の応答（＝会話の開始）を待たせないよう応答の後に回す。
      // 作成と掃除は同じリポジトリの列で直列化され、今作ったものは作成直後の猶予で対象外になる。
      ctx.trackBackground(sweepOrphanWorktrees(ctx, message.path).catch((error: unknown) => {
        engineDiag(`孤児 worktree の掃除失敗 path=${message.path}: ${String(error)}`);
      }));
    } catch (error) {
      engineDiag(`git_worktree_create_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({
        type: "git_worktree_create_response", v, id: message.id,
        ok: false, branch: "", worktreePath: "", error: String(error),
      });
    }
  },

  git_worktree_list_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const listed = await listWorktreesForApp(ctx, message.path);
      writer.write(listed === null
        ? { type: "git_worktree_list_response", v, id: message.id, isRepo: false, worktrees: [] }
        : {
            type: "git_worktree_list_response", v, id: message.id, isRepo: true, worktrees: listed.worktrees,
            ...(listed.removedPaths.length > 0 ? { removedPaths: listed.removedPaths } : {}),
          });
    } catch (error) {
      engineDiag(`git_worktree_list_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_worktree_list_response", v, id: message.id, isRepo: false, worktrees: [] });
    }
  },

  git_worktree_remove_request: async (message, ctx) => {
    const { writer, state } = ctx;
    const v = state.negotiatedVersion;
    try {
      const response = await gitWorktreeRemove(message.path, message.force, undefined, confirmUnusedWorktree(ctx, { archivedOnly: true }));
      writer.write({ type: "git_worktree_remove_response", v, id: message.id, ...response });
      if (response.ok) {
        // 待機中の会話では Stop が来ない。記録と pc:cwd をその場で揃え、開いた会話にも反映する。
        // ここで記録を直せなくても、削除自体の成功を失敗へ変えない（一覧・hub の照合が補完する）。
        try {
          for (const meta of ctx.metadataStore?.all() ?? []) {
            const cwd = missingWorktreeFallback(meta.cwd);
            if (cwd === null) continue;
            ctx.metadataStore?.put({ ...meta, cwd });
            ctx.hubLink.send({ type: "session_cwd_set", id: randomUUID(), session: meta.name, cwd });
          }
        } catch (error) {
          engineDiag(`worktree 削除後の作業フォルダの通知失敗: ${String(error)}`);
        }
      }
    } catch (error) {
      engineDiag(`git_worktree_remove_response 失敗 id=${message.id}: ${String(error)}`);
      writer.write({ type: "git_worktree_remove_response", v, id: message.id, ok: false, error: String(error) });
    }
  },
};
