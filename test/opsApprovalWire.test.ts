import { createHash, createPrivateKey, sign } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { registerAuthorizedKey, registerPairedDevice } from "../src/commands/setup.js";
import { startHubSocket } from "../src/hub/hubDaemon.js";
import { decodeHubServerLine, encodeHubMessage } from "../src/hub/hubProtocol.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { OpsApprovalChannel } from "../src/ops/approvalChannel.js";
import { OpsApprovalDevices, verifyApprovalSignature } from "../src/ops/approveDevice.js";
import { approvalDecisionBytes, approvalRegistrationBytes, type OpsApprovalRequest } from "../src/ops/approvalWire.js";
import { OpsLedger } from "../src/ops/ledger.js";
import { opsOwner } from "../src/ops/privateFiles.js";
import { decodeControlMessage, encodeControlMessage } from "../src/protocol.js";
import { PushDispatcher, pushCollapseId } from "../src/push/pushDispatcher.js";
import { openPushTp } from "../src/push/pushEnvelope.js";
import { recordHostNotice } from "../src/shared/hostNotices.js";
import { makeTempDir, makeTempStore, MockTmuxRunner, ok } from "./helpers.js";
import { resolvePushPrefs } from "../src/push/pushDeviceStore.js";
import { DEVICE_ID, MemoryDeviceStore, PUSH_KEY, RecordingTransport, sampleDevice, SECOND_DEVICE_ID } from "./pushTestHelpers.js";
import { connectUnixClient, SocketLineReader, tempSocketPath, writeLine } from "./socketHelpers.js";

const fixture = JSON.parse(fs.readFileSync(new URL("../protocol/ops-approval-signatures-v1.json", import.meta.url), "utf8"));
const privateKey = createPrivateKey({ key: Buffer.from("302e020100300506032b657004220420" + fixture.seedHex, "hex"),
  format: "der", type: "pkcs8" });
const publicKey: string = fixture.registration.publicKey;
const keyBlob = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.from(publicKey, "base64url")]);
const sshLine = `ssh-ed25519 ${keyBlob.toString("base64")} tailii-ios`;
const signature = (bytes: Buffer) => sign(null, bytes, privateKey).toString("base64url");
const pushKeyDigest = createHash("sha256").update(Buffer.from(PUSH_KEY, "base64url")).digest("hex");
const temp = new Set<string>();
const home = () => {
  const result = makeTempDir("ops-approval");
  temp.add(result);
  return result;
};
afterEach(() => {
  for (const directory of temp) fs.rmSync(directory, { recursive: true, force: true });
  temp.clear();
});

test("signature and NDJSON fixtures round-trip and reject cross-host signatures", () => {
  const registration = approvalRegistrationBytes(fixture.hostId, fixture.nonce, fixture.registration);
  expect(registration.toString("utf8")).toBe(fixture.registrationText);
  expect(signature(registration)).toBe(fixture.registration.signature);
  const decision = approvalDecisionBytes(fixture.hostId, fixture.decision);
  expect(decision.toString("utf8")).toBe(fixture.decisionText);
  expect(signature(decision)).toBe(fixture.decision.signature);
  expect(verifyApprovalSignature(publicKey, decision, fixture.decision.signature)).toBe(true);
  expect(verifyApprovalSignature(publicKey, approvalDecisionBytes(fixture.nonce, fixture.decision), fixture.decision.signature)).toBe(false);
  const lines = fs.readFileSync(new URL("../protocol/ops-approval-v1.ndjson", import.meta.url), "utf8").trim().split("\n");
  for (const line of lines) {
    expect(JSON.parse(encodeControlMessage(decodeControlMessage(line)))).toEqual(JSON.parse(line));
  }
  expect(() => decodeControlMessage(JSON.stringify({ ...fixture.decision, requestId: "invalid\n" }))).toThrow();
  expect(() => decodeControlMessage(JSON.stringify({ ...fixture.decision, expiresAt: 1.5 }))).toThrow();
});

test("pairing lineage and registration survive restart and removed keys lose capability", () => {
  const directory = home();
  const devices = new OpsApprovalDevices(directory);
  registerAuthorizedKey(path.join(directory, ".ssh"), sshLine);
  expect(devices.isPaired(publicKey)).toBe(false);
  expect(() => devices.register(publicKey, 1, undefined)).toThrow();
  const fingerprint = createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/u, "");
  recordHostNotice("device_registered", `SHA256:${fingerprint}`, directory);
  expect(devices.isPaired(publicKey)).toBe(true);
  devices.register(publicKey, 1, { deviceId: DEVICE_ID, keyDigest: pushKeyDigest });
  const restarted = new OpsApprovalDevices(directory);
  expect(restarted.hostId).toBe(devices.hostId);
  expect(restarted.hasApprover()).toBe(true);
  expect(restarted.allowsPush({ deviceId: SECOND_DEVICE_ID, pushKey: PUSH_KEY })).toBe(false);
  expect(restarted.allowsPush({ deviceId: DEVICE_ID, pushKey: fixture.pushKey })).toBe(false);
  expect(restarted.allowsPush({ deviceId: DEVICE_ID, pushKey: PUSH_KEY })).toBe(true);
  fs.writeFileSync(path.join(directory, ".ssh", "authorized_keys"), "");
  expect(restarted.hasApprover()).toBe(false);
  registerAuthorizedKey(path.join(directory, ".ssh"), sshLine);
  expect(restarted.hasApprover()).toBe(false);
});

test("hub NDJSON requires proof on the same connection and relays live decisions", async () => {
  const directory = home();
  const devices = new OpsApprovalDevices(directory);
  registerPairedDevice(directory, sshLine);
  const applied = vi.fn(async () => ({ status: "completed" }));
  const plan = { target: {}, approval: { summary: { target: "外部会話", impact: "停止" } }, apply: applied };
  const ledger = new OpsLedger(path.join(directory, "requests"), async (receipt) => receipt, async () => undefined, Date.now, {
    hasApprover: () => devices.hasApprover(), reopen: async () => plan,
  });
  const channel = new OpsApprovalChannel(devices, ledger);
  ledger.subscribeApprovals((approval) => channel.publish(approval));
  const hub = new SessionHub({ runner: new MockTmuxRunner(() => ok("")).runner, heartbeatDir: directory,
    metadataStore: makeTempStore(), timeoutSeconds: 1800 });
  const socketPath = tempSocketPath("ops-appr");
  const server = await startHubSocket({ hub, socketPath, version: null, opsApprovalChannel: () => channel });
  if (server === null) throw new Error("could not start hub");
  try {
    const connect = async () => {
      const socket = await connectUnixClient(socketPath);
      const reader = new SocketLineReader(socket);
      const send = (payload: OpsApprovalRequest) => writeLine(socket, encodeHubMessage({ type: "ops_approval_control", id: "rpc", payload }));
      const next = async () => {
        const message = decodeHubServerLine(await reader.nextLine());
        if (message?.type !== "ops_approval_control_result" && message?.type !== "ops_approval_control_update") {
          throw new Error("invalid response");
        }
        return message.payload;
      };
      const request = async (payload: OpsApprovalRequest) => {
        send(payload);
        for (let index = 0; index < 5; index++) {
          const message = await next();
          if (message.type === "ops_approval_result") return message;
        }
        throw new Error("no response");
      };
      return { socket, next, request };
    };
    const a = await connect();
    const b = await connect();
    const challengeMessage = { type: "ops_approval_challenge", id: "hello", v: 1 } as const;
    const list = { type: "ops_approval_list", id: "list", v: 1 } as const;
    expect((await b.request(list)).status).toBe("unauthorized");
    const challenge = await a.request(challengeMessage);
    const registration = { ...fixture.registration };
    registration.signature = signature(approvalRegistrationBytes(challenge.hostId!, challenge.nonce!, registration));
    await b.request(challengeMessage);
    expect((await b.request(registration)).status).toBe("unauthorized");
    expect((await a.request(registration)).status).toBe("ok");

    const result = await ledger.execute(opsOwner(), "chat.stop", {}, "wire-1", async () => plan);
    expect(result.status).toBe("approval_required");
    const pending = await a.next();
    expect(pending).toMatchObject({ type: "ops_approval_update", hostId: devices.hostId, approval: { status: "approval_required", revision: 1 } });
    expect((await a.request(list)).approvals).toEqual([pending.approval]);
    const row = pending.approval!;
    const decision = { ...fixture.decision, requestId: row.requestId, expiresAt: row.expiresAt, digest: row.digest };
    decision.signature = signature(approvalDecisionBytes(fixture.hostId, decision));
    expect((await a.request(decision)).status).toBe("unauthorized");
    decision.signature = signature(approvalDecisionBytes(devices.hostId, decision));
    expect((await b.request(decision)).status).toBe("unauthorized");
    const changed = { ...decision, digest: fixture.decision.digest };
    changed.signature = signature(approvalDecisionBytes(devices.hostId, changed));
    expect((await a.request(changed)).status).toBe("invalid_arguments");
    expect((await a.request(decision)).status).toBe("in_progress");
    const latest = await a.next();
    expect(latest).toMatchObject({ type: "ops_approval_update", approval: { status: "completed" } });
    expect((await a.request(decision)).status).toBe("already_decided");
    expect(applied).toHaveBeenCalledTimes(1);

    const downgradeChallenge = await b.request(challengeMessage);
    const downgrade = { ...registration, version: 0, push: undefined };
    downgrade.signature = signature(approvalRegistrationBytes(devices.hostId, downgradeChallenge.nonce!, downgrade));
    expect((await b.request(downgrade)).status).toBe("ok");
    expect((await a.request(list)).status).toBe("unauthorized");
    expect(devices.hasApprover()).toBe(false);
  } finally {
    await server.close();
    hub.close();
  }
});

test("operation push requires verified binding and preference while tool approvals retain their routing", async () => {
  const directory = home();
  const devices = new OpsApprovalDevices(directory);
  registerPairedDevice(directory, sshLine);
  devices.register(publicKey, 1, { deviceId: DEVICE_ID, keyDigest: pushKeyDigest });
  const dev = sampleDevice({ prefs: resolvePushPrefs({ approval: true, showBody: false }) });
  const store = new MemoryDeviceStore([dev, sampleDevice({ deviceId: SECOND_DEVICE_ID })]);
  const transport = new RecordingTransport("relay");
  const now = 1_800_000_000_000;
  const ping = vi.fn(async () => true);
  let foreground = true;
  const dispatcher = new PushDispatcher({ store, loadApnsConfig: () => null, nowMs: () => now, createTransport: () => transport,
    presence: { connections: () => foreground ? [{ deviceId: DEVICE_ID, state: "foreground", viewing: true, ping }] : [] },
  });
  const event = { kind: "ops_approval", session: devices.hostId, id: "op-1",
    operationApproval: { expiresAt: now + 1_000_000, permitsDevice: (device: typeof dev) => devices.allowsPush(device) },
  } as const;
  expect(await dispatcher.notify(event)).toMatchObject({ status: "sent", devices: [{ deviceId: DEVICE_ID, status: "sent" }] });
  expect(ping).not.toHaveBeenCalled();
  const request = transport.requests[0]!;
  expect(JSON.parse(openPushTp(Buffer.from(PUSH_KEY, "base64url"), request.tp)!)).toEqual({
    v: 1, kind: "ops_approval", session: devices.hostId, id: "op-1", title: "操作の承認待ち",
    body: "Tailiiを開いて操作内容を確認してください", ts: now / 1000,
  });
  expect(request.expiration).toBe(event.operationApproval.expiresAt / 1000);
  expect(request.collapseId).not.toBe(pushCollapseId("ops_approval", fixture.hostId, event.id));
  await dispatcher.notify({ ...event, operationApproval: undefined });
  expect(transport.requests).toHaveLength(1);
  const off = new PushDispatcher({ store: new MemoryDeviceStore([sampleDevice({ prefs: resolvePushPrefs({ approval: false }) })]),
    loadApnsConfig: () => null, nowMs: () => now, createTransport: () => transport });
  await off.notify(event);
  expect(transport.requests).toHaveLength(1);
  fs.writeFileSync(path.join(directory, ".ssh", "authorized_keys"), "");
  expect(request.isStillValid?.()).toBe(false);
  await dispatcher.notify(event);
  expect(transport.requests).toHaveLength(1);

  foreground = false;
  const tool = { kind: "approval", session: devices.hostId, id: event.id, body: "Bash · ls", bodyComplete: true } as const;
  expect(await dispatcher.notify(tool)).toMatchObject({ status: "sent", devices: [
    { deviceId: DEVICE_ID, status: "sent" },
    { deviceId: SECOND_DEVICE_ID, status: "sent" },
  ] });
  expect(transport.requests).toHaveLength(3);
  expect(transport.requests[1]!.collapseId).not.toBe(request.collapseId);
  expect(JSON.parse(openPushTp(Buffer.from(PUSH_KEY, "base64url"), transport.requests[1]!.tp)!))
    .toMatchObject({ kind: "approval", session: devices.hostId, id: event.id });
});
