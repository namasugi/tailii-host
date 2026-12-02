import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ensureOpsDirectory, writeOpsFile } from "./privateFiles.js";
import { readHostNotices } from "../shared/hostNotices.js";
import { base64urlBytes, OPS_APPROVAL_VERSION } from "./approvalWire.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SSH_ED25519_PREFIX = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
const PUBLIC_KEY_FILENAME = /^[A-Za-z0-9_-]{43}$/u;

function opsPath(home: string, name: string): string {
  return path.join(home, ".tailii", "ops", name);
}

export function recordPairedApprovalKey(home: string, publicKeyLine: string): void {
  const blob = Buffer.from(publicKeyLine.split(" ")[1] ?? "", "base64");
  if (blob.length !== SSH_ED25519_PREFIX.length + 32 || !blob.subarray(0, SSH_ED25519_PREFIX.length).equals(SSH_ED25519_PREFIX)) {
    throw new Error("invalid paired approval key");
  }
  const key = blob.subarray(SSH_ED25519_PREFIX.length).toString("base64url");
  savePairedApprovalKey(home, key);
}

function savePairedApprovalKey(home: string, publicKey: string): void {
  const directory = opsPath(home, "paired-keys");
  ensureOpsDirectory(directory);
  writeOpsFile(path.join(directory, publicKey), "");
}

export function verifyApprovalSignature(publicKey: string, message: Buffer, signature: string): boolean {
  const raw = base64urlBytes(publicKey, 32);
  const signed = base64urlBytes(signature, 64);
  if (!raw || !signed) return false;
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
  return verify(null, message, key, signed);
}

interface ApprovalCapability {
  version: typeof OPS_APPROVAL_VERSION;
  push?: { deviceId: string; keyDigest: string };
}

export class OpsApprovalDevices {
  readonly hostId: string;
  private readonly directory: string;

  constructor(private readonly home: string) {
    this.directory = opsPath(home, "approval-devices");
    ensureOpsDirectory(this.directory);
    const identity = opsPath(home, "approval-host");
    let hostId: string;
    try { hostId = fs.readFileSync(identity, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      hostId = randomBytes(32).toString("base64url");
      writeOpsFile(identity, hostId);
    }
    if (!base64urlBytes(hostId, 32)) throw new Error("invalid operation approval host identity");
    this.hostId = hostId;
  }

  isPaired(publicKey: string): boolean {
    const raw = base64urlBytes(publicKey, 32);
    if (raw === undefined) return false;
    const enrolled = path.join(opsPath(this.home, "paired-keys"), publicKey);
    const sshKey = Buffer.concat([SSH_ED25519_PREFIX, raw]);
    const blob = sshKey.toString("base64");
    try {
      const authorized = fs.readFileSync(path.join(this.home, ".ssh", "authorized_keys"), "utf8");
      const active = authorized.split("\n").some((line) => {
        const [type, key] = line.trim().split(/\s+/u, 2);
        return type === "ssh-ed25519" && key === blob;
      });
      if (!active) return false;
      if (fs.existsSync(enrolled)) return true;
      // Earlier hosts recorded this fingerprint only after authenticated pairing.
      const fingerprint = "SHA256:" + createHash("sha256").update(sshKey).digest("base64").replace(/=+$/u, "");
      if (!readHostNotices(this.home).some((row) => row.kind === "device_registered" && row.subject === fingerprint)) {
        return false;
      }
      savePairedApprovalKey(this.home, publicKey);
      return true;
    } catch { return false; }
  }

  register(publicKey: string, version: 0 | 1, push: ApprovalCapability["push"]): void {
    if (!this.isPaired(publicKey)) throw new Error("operation approval key is not paired");
    this.save(publicKey, version === OPS_APPROVAL_VERSION ? { version, ...(push === undefined ? {} : { push }) } : null);
  }

  private save(publicKey: string, capability: ApprovalCapability | null): void {
    writeOpsFile(path.join(this.directory, publicKey), JSON.stringify(capability));
  }

  capable(publicKey: string): boolean {
    return this.readActive(publicKey) !== undefined;
  }

  private readActive(publicKey: string): ApprovalCapability | undefined {
    if (!PUBLIC_KEY_FILENAME.test(publicKey)) return undefined;
    try {
      const value: unknown = JSON.parse(fs.readFileSync(path.join(this.directory, publicKey), "utf8"));
      if (value === null || typeof value !== "object" ||
          (value as Partial<ApprovalCapability>).version !== OPS_APPROVAL_VERSION) return undefined;
      if (!this.isPaired(publicKey)) {
        this.save(publicKey, null);
        return undefined;
      }
      return value as ApprovalCapability;
    } catch { return undefined; }
  }

  hasApprover(): boolean {
    return fs.readdirSync(this.directory).some((key) => this.capable(key));
  }

  allowsPush(device: { deviceId: string; pushKey: string }): boolean {
    const key = base64urlBytes(device.pushKey, 32);
    if (key === undefined) return false;
    const digest = createHash("sha256").update(key).digest("hex");
    return fs.readdirSync(this.directory).some((publicKey) => {
      const push = this.readActive(publicKey)?.push;
      return push?.deviceId === device.deviceId && push.keyDigest === digest;
    });
  }
}
