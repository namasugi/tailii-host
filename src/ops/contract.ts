export type OpsArgs = Record<string, unknown>;

export interface OpsResult {
  status: string;
  reason?: string;
  [key: string]: unknown;
}

export interface OpsPlan {
  target?: OpsArgs;
  apply: () => Promise<OpsResult>;
  turn?: true;
}

export type OpsHandler = (operation: string, args: OpsArgs, requestId?: string) => Promise<OpsResult | OpsPlan>;
export type OpsTurnReader = (receipt: OpsResult) => Promise<OpsResult>;

export const opsReads = new Set(["chat.list", "task.list", "task.show", "task.settings", "request.status"]);
export const opsWrites = new Set([
  "chat.new", "chat.send", "chat.interrupt",
  "task.create", "task.edit", "task.register", "task.cancel", "task.resume", "task.retry",
]);

export function validOpsRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value);
}
