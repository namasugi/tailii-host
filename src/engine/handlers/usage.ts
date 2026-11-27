// engine/handlers/usage.ts
// 使用量応答: tail 中会話のエージェント種別で分岐する。codex は rollout 集計
// （rate_limits 含む）、claude は transcript 合算 + OAuth プラン使用量 API。

import { CodexRolloutTailer } from "../../codex/codexRolloutTailer.js";
import { aggregateCodexUsage, type CodexUsage } from "../../codex/codexUsage.js";
import { claudeTranscriptDir } from "../../sessions/claudeTranscriptLocator.js";
import { isPlanUsageFailure } from "../../services/planUsageFetcher.js";
import { aggregateUsage, emptyUsageTotals } from "../../services/usageAggregator.js";
import { TranscriptTailer } from "../../chat/transcriptTailer.js";
import type { HandlerRegistry } from "../context.js";

export const usageHandlers: HandlerRegistry = {
  usage_request: async (message, ctx) => {
    const { writer, state, metadataStore } = ctx;
    const v = state.negotiatedVersion;
    // 開いている会話が codex なら常に codex 集計で応答する（rate_limits を含む, codex-input）。
    // 分岐は「rollout が解決済みか」ではなく「tail 中の会話が codex か」で行う。rollout 未解決でも
    // Claude の OAuth プラン使用量 API へは絶対に落とさない（codex 会話に Claude の状態が出る不具合
    // の防止, 2026-07-07 ユーザー指摘）。codex は OAuth プラン使用量非対応なので planUsage は使わない。
    // ドラフトは activeChatSession をまだ持たないため、iOS が画面上の agentType を明示する。
    // 旧クライアント（agentType 欠落）は従来どおり tail metadata / host 既定へフォールバックする。
    const tailAgent = message.agentType
      ?? (ctx.activeChatSession.name === null
        ? ctx.defaultAgent
        : metadataStore?.get(ctx.activeChatSession.name)?.agent ?? ctx.defaultAgent);
    if (tailAgent === "agy") {
      const empty = emptyUsageTotals();
      try {
        writer.write({
          type: "usage_response",
          v,
          id: message.id,
          inputTokens: empty.inputTokens,
          outputTokens: empty.outputTokens,
          cacheReadTokens: empty.cacheReadTokens,
          cacheCreationTokens: empty.cacheCreationTokens,
          turns: empty.turns,
        });
      } catch {
        // 応答の書き込みはベストエフォート。
      }
      return;
    }
    if (tailAgent === "codex") {
      const currentMeta = ctx.activeChatSession.name === null ? null : metadataStore?.get(ctx.activeChatSession.name) ?? null;
      const codexRollout = currentMeta === null ? null : new CodexRolloutTailer().resolve(
        currentMeta.cwd, null, currentMeta.providerSessionId ?? null,
      );
      // rollout 未解決（起動直後等）は空集計で返す。Claude 分岐へは落とさない。
      const cu: CodexUsage =
        codexRollout !== null ? aggregateCodexUsage(codexRollout) : { ...emptyUsageTotals() };
      // レート制限は rollout の最終イベントより App Server のアカウント値を優先する。
      // ドラフトにも値を返せ、primary/secondary の位置が固定でないプランも正しく分類できる。
      let accountUsage: Awaited<ReturnType<typeof ctx.codexAccountUsage>> = null;
      try {
        accountUsage = await ctx.codexAccountUsage();
      } catch {
        accountUsage = null;
      }
      const fiveHourUtilization = accountUsage?.fiveHourPercent ?? cu.fiveHourUtilization;
      const fiveHourResetsAt = accountUsage?.fiveHourResetsAt ?? cu.fiveHourResetsAt;
      const sevenDayUtilization = accountUsage?.weeklyPercent ?? cu.sevenDayUtilization;
      const sevenDayResetsAt = accountUsage?.weeklyResetsAt ?? cu.sevenDayResetsAt;
      try {
        writer.write({
          type: "usage_response",
          v,
          id: message.id,
          inputTokens: cu.inputTokens,
          outputTokens: cu.outputTokens,
          cacheReadTokens: cu.cacheReadTokens,
          cacheCreationTokens: cu.cacheCreationTokens,
          turns: cu.turns,
          ...(fiveHourUtilization !== undefined && { fiveHourUtilization }),
          ...(fiveHourResetsAt !== undefined && { fiveHourResetsAt }),
          ...(sevenDayUtilization !== undefined && { sevenDayUtilization }),
          ...(sevenDayResetsAt !== undefined && { sevenDayResetsAt }),
        });
      } catch {
        // 書込失敗は握り潰す。
      }
      return;
    }
    // 使用量（claude）: プラン使用率（OAuth 使用量 API, ベストエフォート）+ tail 中会話の usage 合算。
    const currentMeta = ctx.activeChatSession.name === null ? null : metadataStore?.get(ctx.activeChatSession.name) ?? null;
    const conversationId = currentMeta?.providerSessionId ?? currentMeta?.claudeSessionId ?? null;
    const transcript = currentMeta === null ? null : TranscriptTailer.resolveJsonl(
      // 会話中の `/cd` 等で移った会話は、会話ログが今ある slug を見る（session-workdir-change）。
      claudeTranscriptDir(conversationId, currentMeta.cwd),
      conversationId,
      null,
    );
    const totals = transcript !== null ? aggregateUsage(transcript) : emptyUsageTotals();
    // 会話スコープの usage_response は plan 系フィールドを省略するだけ（理由文は account_usage が担う）。
    const planResult = await ctx.planUsage();
    // 前回値（stale）は取得時刻を出せないこの応答では今の値に見えるため載せない。
    const plan = isPlanUsageFailure(planResult) || planResult?.stale !== undefined ? null : planResult;
    try {
      writer.write({
        type: "usage_response",
        v,
        id: message.id,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheCreationTokens: totals.cacheCreationTokens,
        turns: totals.turns,
        ...(plan?.fiveHourUtilization != null && { fiveHourUtilization: plan.fiveHourUtilization }),
        ...(plan?.fiveHourResetsAt != null && { fiveHourResetsAt: plan.fiveHourResetsAt }),
        ...(plan?.sevenDayUtilization != null && { sevenDayUtilization: plan.sevenDayUtilization }),
        ...(plan?.sevenDayResetsAt != null && { sevenDayResetsAt: plan.sevenDayResetsAt }),
        ...(plan?.sevenDayFableUtilization != null && {
          sevenDayFableUtilization: plan.sevenDayFableUtilization,
        }),
        ...(plan?.sevenDayFableResetsAt != null && {
          sevenDayFableResetsAt: plan.sevenDayFableResetsAt,
        }),
      });
    } catch {
      // 書込失敗は握り潰す（Swift 版 try? と同じ）。
    }
  },
};
