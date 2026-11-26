import { botCommandActions, botCommandError, type BotCommandAction } from "./service.js";
import { record } from "./store.js";

export const tailiiBotDynamicTool = {
  type: "function",
  name: "tailii_bot",
  description: "Use the current Tailii bot's permitted memory, avatar, and task operations. Proposals remain drafts.",
  inputSchema: {
    type: "object",
    properties: {
      token: { type: "string" },
      operation: { type: "string", enum: botCommandActions },
      data: { type: "object", additionalProperties: true },
    },
    required: ["token", "operation", "data"],
    additionalProperties: false,
  },
} as const;

export interface TailiiBotDynamicCall {
  threadId: string;
  token: string;
  operation: BotCommandAction;
  payload: Record<string, unknown>;
}

export async function botDynamicToolResponse(
  input: unknown,
  rootThreadId: string | undefined,
  dispatch: ((call: TailiiBotDynamicCall) => Promise<unknown>) | undefined,
): Promise<{ success: boolean; contentItems: { type: "inputText"; text: string }[] }> {
  const reply = (success: boolean, value: unknown) => ({
    success, contentItems: [{ type: "inputText" as const, text: JSON.stringify(value) }],
  });
  try {
    const request = record(input);
    if (!dispatch || rootThreadId === undefined || request.threadId !== rootThreadId ||
        request.tool !== tailiiBotDynamicTool.name || request.namespace != null) throw new Error("operation_denied");
    const args = record(request.arguments);
    const { token, operation, data } = args;
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) ||
      !botCommandActions.includes(operation as BotCommandAction)) throw new Error("operation_denied");
    const payload = record(data);
    if (Buffer.byteLength(JSON.stringify(payload)) > 256_000) throw new Error("invalid_request");
    return reply(true, await dispatch({ threadId: rootThreadId, token, operation: operation as BotCommandAction, payload }));
  } catch (error) {
    return reply(false, botCommandError(error));
  }
}
