import { tailiiBotHandlers } from "./tailiiBot.js";
// engine/handlers/index.ts
// 全ドメインのハンドラを 1 つの registry に合成する。handleLine（engine.ts）は
// decode 済み ControlMessage の type でここから引く。1 type = 1 ハンドラ
// （重複キーは後勝ちになるため、追加時は既存ドメインとの重複に注意）。

import type { HandlerRegistry } from "../context.js";
import { createAccountUsageHandlers } from "./accountUsage.js";
import { agyHandlers } from "./agy.js";
import { authHandlers } from "./auth.js";
import { apiAgentHandlers } from "./apiAgent.js";
import { apiAgentHandoffHandlers } from "./apiAgentHandoff.js";
import { apiDelegateHandlers } from "./apiDelegate.js";
import { claudeModelHandlers } from "./claudeModels.js";
import { codexArchiveHandlers } from "./codexArchive.js";
import { codexHandlers } from "./codex.js";
import { claudeUpdateHandlers } from "./claudeUpdate.js";
import { codexUpdateHandlers } from "./codexUpdate.js";
import { conversationHandlers } from "./conversation.js";
import { coreHandlers } from "./core.js";
import { gitHandlers } from "./git.js";
import { modeHandlers } from "./mode.js";
import { officialAppHandlers } from "./officialApps.js";
import { paneControlHandlers } from "./paneControl.js";
import { previewHandlers } from "./preview.js";
import { opsApprovalHandlers } from "./opsApproval.js";
import { pushHandlers } from "./push.js";
import { selfUpdateHandlers } from "./selfUpdate.js";
import { reviewCardsHandlers } from "./reviewCards.js";
import { taskHandlers } from "./tasks.js";
import { sessionHandlers } from "./session.js";
import { sessionWorkdirHandlers } from "./sessionWorkdir.js";
import { usageHandlers } from "./usage.js";
import { workspaceHandlers } from "./workspace.js";

export const ENGINE_HANDLERS: HandlerRegistry = {
  ...apiDelegateHandlers,
  ...apiAgentHandlers,
  ...apiAgentHandoffHandlers,
  ...coreHandlers,
  ...sessionHandlers,
  ...sessionWorkdirHandlers,
  ...conversationHandlers,
  ...codexHandlers,
  ...codexArchiveHandlers,
  ...codexUpdateHandlers,
  ...claudeUpdateHandlers,
  ...agyHandlers,
  ...authHandlers,
  ...claudeModelHandlers,
  ...officialAppHandlers,
  ...modeHandlers,
  ...paneControlHandlers,
  ...usageHandlers,
  // TTL メモを閉包に持つため、registry 合成時に 1 インスタンスだけ作る（プロセス内で共有）。
  ...createAccountUsageHandlers(),
  ...workspaceHandlers,
  ...gitHandlers,
  ...previewHandlers,
  ...selfUpdateHandlers,
  ...pushHandlers,
  ...opsApprovalHandlers,
  ...taskHandlers,
  ...reviewCardsHandlers,
  ...tailiiBotHandlers,
};
