import { randomBytes } from "node:crypto";
import type { OpsApprovalDevices } from "./approveDevice.js";
import { verifyApprovalSignature } from "./approveDevice.js";
import {
  approvalDecisionBytes, approvalRegistrationBytes, OPS_APPROVAL_PAGE_SIZE,
  type OpsApprovalRequest, type OpsApprovalResponse,
} from "./approvalWire.js";
import type { OpsApprovalSnapshot } from "./contract.js";
import type { OpsLedger } from "./ledger.js";

type SendApproval = (response: OpsApprovalResponse) => void;
interface ApprovalConnection {
  challenge?: { nonce: string; expiresAt: number };
  publicKey?: string;
  send: SendApproval;
  version: number;
}

const CHALLENGE_MS = 60_000;

export class OpsApprovalChannel {
  private readonly connections = new Map<object, ApprovalConnection>();

  constructor(private readonly devices: OpsApprovalDevices, private readonly ledger: OpsLedger,
    private readonly now: () => number = Date.now) {}

  disconnect(client: object): void {
    this.connections.delete(client);
  }

  handle(client: object, message: OpsApprovalRequest, send: SendApproval): void {
    const hostId = this.devices.hostId;
    const reply = (status: string, fields: Partial<Omit<Extract<OpsApprovalResponse, { type: "ops_approval_result" }>,
      "type" | "v" | "id" | "status" | "hostId">> = {}) =>
      send({ type: "ops_approval_result", v: message.v, id: message.id, status, hostId, ...fields });
    try {
      const connection = this.connections.get(client);
      if (message.type === "ops_approval_challenge") {
        const nonce = randomBytes(32).toString("base64url");
        this.connections.set(client, { challenge: { nonce, expiresAt: this.now() + CHALLENGE_MS }, send, version: message.v });
        return reply("ok", { nonce });
      }
      if (message.type === "ops_approval_register") {
        const challenge = connection?.challenge;
        if (connection === undefined || challenge === undefined) return reply("unauthorized");
        delete connection.challenge;
        if (this.now() >= challenge.expiresAt || !this.devices.isPaired(message.publicKey) ||
            !verifyApprovalSignature(message.publicKey, approvalRegistrationBytes(hostId, challenge.nonce, message), message.signature)) {
          return reply("unauthorized");
        }
        this.devices.register(message.publicKey, message.version, message.push);
        // A signed downgrade disables existing subscriptions of the same device as well.
        if (message.version === 0) {
          for (const [key, peer] of this.connections) {
            if (peer.publicKey === message.publicKey) this.connections.delete(key);
          }
          this.connections.delete(client);
        } else {
          connection.publicKey = message.publicKey;
        }
        return reply("ok");
      }
      if (connection?.publicKey === undefined || !this.devices.capable(connection.publicKey)) {
        this.connections.delete(client);
        return reply("unauthorized");
      }
      if (message.type === "ops_approval_decide") {
        if (!verifyApprovalSignature(connection.publicKey, approvalDecisionBytes(hostId, message), message.signature)) {
          return reply("unauthorized");
        }
        const result = this.ledger.decideApproval(message.requestId, message.digest, message.expiresAt, message.decision);
        const approval = this.ledger.getApproval(message.requestId);
        return reply(result.status, approval === undefined ? {} : { approval });
      }
      if (message.requestId !== undefined) {
        const approval = this.ledger.getApproval(message.requestId);
        return approval === undefined ? reply("not_found") : reply("ok", { approvals: [approval] });
      }
      const after = message.after ?? "";
      const matching = this.ledger.listApprovals().filter((item) => item.requestId > after)
        .sort((a, b) => a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0);
      const approvals = matching.slice(0, OPS_APPROVAL_PAGE_SIZE);
      const nextAfter = matching.length > approvals.length ? approvals.at(-1)?.requestId : undefined;
      reply("ok", { approvals, ...(nextAfter === undefined ? {} : { nextAfter }) });
    } catch {
      reply("unavailable");
    }
  }

  publish(approval: OpsApprovalSnapshot): void {
    for (const [client, connection] of this.connections) {
      if (connection.publicKey === undefined) continue;
      if (!this.devices.capable(connection.publicKey)) {
        this.connections.delete(client);
        continue;
      }
      try {
        connection.send({ type: "ops_approval_update", v: connection.version, hostId: this.devices.hostId, approval });
      } catch {
        this.connections.delete(client);
      }
    }
  }
}
