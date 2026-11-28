import { randomUUID } from "node:crypto";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import type { OpsApprovalRequest } from "../../ops/approvalWire.js";
import type { HandlerContext, HandlerRegistry } from "../context.js";

async function relayApproval(message: OpsApprovalRequest, ctx: HandlerContext): Promise<void> {
  const v = ctx.state.negotiatedVersion;
  const id = randomUUID();
  try {
    const result = await ctx.hubRpc<Extract<HubServerMessage, { type: "ops_approval_control_result" }>>(
      { type: "ops_approval_control", id, payload: { ...message, v } }, id, 5_000,
    );
    ctx.writer.write(result.payload);
  } catch {
    ctx.writer.write({ type: "ops_approval_result", v, id: message.id, status: "unavailable" });
  }
}

export const opsApprovalHandlers: HandlerRegistry = {
  ops_approval_challenge: relayApproval,
  ops_approval_register: relayApproval,
  ops_approval_list: relayApproval,
  ops_approval_decide: relayApproval,
};
