export type OpsArgs = Record<string, unknown>;

export interface OpsResult {
  status: string;
  reason?: string;
  [key: string]: unknown;
}

export interface OpsPlan {
  target?: OpsArgs;
  apply: (context?: OpsApplyContext) => Promise<OpsResult>;
  turn?: true;
  approval?: { summary: OpsApprovalSummary; stages?: readonly string[] };
}

export interface OpsApprovalSummary {
  target: string;
  impact: string;
  detail?: string;
}

export interface OpsApplyContext {
  stage<T extends OpsResult>(name: string, action: () => Promise<T>): Promise<T>;
}

export const opsApprovalOperations = [
  "chat.new", "chat.send", "chat.stop", "chat.take-over", "chat.delete", "chat.set-model",
  "worktree.delete", "settings.set-backend",
] as const;

export type OpsApprovalOperation = typeof opsApprovalOperations[number];

export function isOpsApprovalOperation(operation: string): operation is OpsApprovalOperation {
  return opsApprovalOperations.some((candidate) => candidate === operation);
}

export interface OpsApprovalSnapshot {
  requestId: string;
  operation: OpsApprovalOperation;
  digest: string;
  acceptedAt: number;
  expiresAt: number;
  revision: number;
  status: string;
  summary: OpsApprovalSummary;
  result?: OpsResult;
}

export type OpsHandler = (operation: string, args: OpsArgs, requestId?: string) => Promise<OpsResult | OpsPlan>;
export type OpsTurnReader = (receipt: OpsResult) => Promise<OpsResult>;

export const opsReads = new Set(["chat.list", "task.list", "task.show", "task.settings", "request.status"]);
export const opsWrites = new Set([
  "chat.new", "chat.send", "chat.interrupt", "chat.stop", "chat.take-over", "chat.delete", "chat.set-model",
  "worktree.delete", "settings.set-backend",
  "task.create", "task.edit", "task.register", "task.cancel", "task.resume", "task.retry", "task.reopen",
  "task.review", "task.pause", "task.unpause",
]);

export function validOpsRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value);
}
