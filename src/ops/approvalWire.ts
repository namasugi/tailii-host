import { validOpsRequestId, type OpsApprovalSnapshot } from "./contract.js";

export const OPS_APPROVAL_VERSION = 1;
export const OPS_APPROVAL_PAGE_SIZE = 32;

export type OpsApprovalRequest =
  | { type: "ops_approval_challenge"; v: number; id: string }
  | { type: "ops_approval_register"; v: number; id: string; version: 0 | 1; publicKey: string;
      signature: string; push?: { deviceId: string; keyDigest: string } }
  | { type: "ops_approval_list"; v: number; id: string; requestId?: string; after?: string }
  | { type: "ops_approval_decide"; v: number; id: string; requestId: string; digest: string;
      expiresAt: number; decision: "allow" | "deny"; signature: string };

export type OpsApprovalResponse =
  | { type: "ops_approval_result"; v: number; id: string; status: string; hostId?: string;
      nonce?: string; approvals?: OpsApprovalSnapshot[]; approval?: OpsApprovalSnapshot; nextAfter?: string }
  | { type: "ops_approval_update"; v: number; hostId: string; approval: OpsApprovalSnapshot };

export function base64urlBytes(value: unknown, size: number): Buffer | undefined {
  if (typeof value !== "string" || value.length !== Math.ceil(size * 8 / 6) ||
      !/^[A-Za-z0-9_-]+$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === size && bytes.toString("base64url") === value ? bytes : undefined;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function decodeOpsApprovalRequest(raw: Record<string, unknown>, v: number): OpsApprovalRequest | undefined {
  const { type, id } = raw;
  if (!validOpsRequestId(id)) return undefined;
  if (type === "ops_approval_challenge") return { type, v, id };
  if (type === "ops_approval_register") {
    const { version, publicKey, signature } = raw;
    if ((version !== 0 && version !== 1) || typeof publicKey !== "string" || !base64urlBytes(publicKey, 32) ||
        typeof signature !== "string" || !base64urlBytes(signature, 64)) return undefined;
    let push: Extract<OpsApprovalRequest, { type: "ops_approval_register" }>["push"];
    if (raw.push !== undefined) {
      if (version === 0 || raw.push === null || typeof raw.push !== "object") return undefined;
      const { deviceId, keyDigest } = raw.push as Record<string, unknown>;
      if (typeof deviceId !== "string" || !/^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/u.test(deviceId) ||
          !isDigest(keyDigest)) return undefined;
      push = { deviceId, keyDigest };
    }
    return { type, v, id, version, publicKey, signature, ...(push !== undefined ? { push } : {}) };
  }
  if (type === "ops_approval_list") {
    const { requestId, after } = raw;
    if (requestId !== undefined && (!validOpsRequestId(requestId) || after !== undefined)) return undefined;
    if (after !== undefined && !validOpsRequestId(after)) return undefined;
    return { type, v, id, ...(requestId !== undefined ? { requestId } : {}), ...(after !== undefined ? { after } : {}) };
  }
  if (type === "ops_approval_decide") {
    const { requestId, digest, expiresAt, decision, signature } = raw;
    if (!validOpsRequestId(requestId) || !isDigest(digest) || typeof expiresAt !== "number" ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || (decision !== "allow" && decision !== "deny") ||
        typeof signature !== "string" || !base64urlBytes(signature, 64)) return undefined;
    return { type, v, id, requestId, digest, expiresAt, decision, signature };
  }
  return undefined;
}

export function approvalRegistrationBytes(hostId: string, nonce: string,
  registration: Extract<OpsApprovalRequest, { type: "ops_approval_register" }>): Buffer {
  return Buffer.from([
    "tailii-ops-approval-registration-v1", hostId, nonce, String(registration.version), registration.publicKey,
    registration.push?.deviceId ?? "", registration.push?.keyDigest ?? "",
  ].join("\n"), "utf8");
}

export function approvalDecisionBytes(hostId: string,
  decision: Extract<OpsApprovalRequest, { type: "ops_approval_decide" }>): Buffer {
  return Buffer.from([
    "tailii-ops-approval-decision-v1", hostId, decision.requestId, decision.digest, decision.decision,
    String(decision.expiresAt),
  ].join("\n"), "utf8");
}
