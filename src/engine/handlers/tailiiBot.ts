import { randomUUID } from "node:crypto";
import type { HubServerMessage } from "../../hub/hubProtocol.js";
import type { HandlerRegistry } from "../context.js";

export const tailiiBotHandlers: HandlerRegistry = {
  tailii_bot_request: (request, ctx) => {
    const v = ctx.state.negotiatedVersion;
    if (ctx.state.clientKind === "cli") {
      ctx.writer.write({ type: "tailii_bot_result", v, requestId: request.requestId, ok: false, error: "operation_denied" });
      return;
    }
    const id = randomUUID();
    void ctx.hubRpc<Extract<HubServerMessage, { type: "tailii_bot_control_result" }>>(
      { type: "tailii_bot_control", id, payload: request }, id, request.action === "ask_other" ? 620_000 : 20_000,
    ).then(
      (result) => ctx.writer.write({ ...result.payload, v }),
      () => ctx.writer.write({ type: "tailii_bot_result", v, requestId: request.requestId, ok: false, error: "unavailable" }),
    );
  },
};
