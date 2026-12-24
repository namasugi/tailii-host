import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TmuxSessionManager } from "../src/backend/tmux.js";
import { ImageService } from "../src/chat/imageService.js";
import { ApiDelegateJobs } from "../src/hub/apiDelegateJobs.js";
import { connectHubSocket } from "../src/hub/hubClient.js";
import { startHubSocket } from "../src/hub/hubDaemon.js";
import { SessionHub } from "../src/hub/sessionHub.js";
import { decodeControlMessage, type ApiDelegateJobRequest, type ControlMessage } from "../src/protocol.js";
import { delegateJobDirectory } from "../src/services/apiDelegateJobFiles.js";
import type { ClaudeApiDelegateRequest } from "../src/services/claudeApiDelegate.js";
import { makeTempDir, makeTempStore, ok, startEngine, type EngineHarness } from "./helpers.js";
import { canListenUnixSocket, tempSocketPath } from "./socketHelpers.js";

const claudeKey = "sk-ant-api03-fake-job-key-test-only";
const openaiKey = "sk-proj-fake-job-key-test-only";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
const claude: ClaudeApiDelegateRequest = {
  provider: "claude", model: "claude-sonnet-5-5", apiKey: "", useHostApiKey: true,
  prompt: "保管しない依頼本文", context: "", budgetCents: 50,
};
const openai: ClaudeApiDelegateRequest = { ...claude, provider: "openai", model: "gpt-6.1-sol" };
const image: ClaudeApiDelegateRequest = {
  ...openai, model: "gpt-image-2.6-sunburst",
  imageOptions: { quality: "medium", count: 1, size: "1024x1024", format: "png", background: "transparent" },
};

function newJob(request = claude): Extract<ApiDelegateJobRequest, { action: "start" }> {
  return { type: "api_delegate_job_request", id: "start", v: 1, jobId: randomBytes(16).toString("hex"), action: "start", request };
}

function jobQuery(job: ApiDelegateJobRequest, action: "status" | "cancel", id = action): ApiDelegateJobRequest {
  return { type: job.type, v: job.v, jobId: job.jobId, id, action };
}

function hostKey(request: ClaudeApiDelegateRequest, key?: string): ClaudeApiDelegateRequest {
  const path = join(makeTempDir("api-key"), "key");
  if (key !== undefined) writeFileSync(path, key, { mode: 0o600 });
  return { ...request, keySource: { mode: "file", path } };
}

function claudeAnswer(): Response {
  return Response.json({ content: [{ type: "text", text: "応答本文" }], model: claude.model,
    usage: { input_tokens: 100, output_tokens: 50 }, stop_reason: "end_turn" });
}

async function send(engine: EngineHarness, message: ControlMessage, reply: ControlMessage["type"]): Promise<ControlMessage> {
  engine.writeLine(JSON.stringify(message));
  return decodeControlMessage(await engine.lines.nextOfType(reply));
}

afterEach(() => vi.unstubAllEnvs());

describe("常駐 Hub の API ジョブ", () => {
  test("空本文の結果は再起動後も保持し、照会ごとのクライアント対応状況に合わせて返す", async () => {
    const directory = join(makeTempDir("api-jobs"), "store");
    const model = "claude-opus-5-6";
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ input_tokens: 100 }))
      .mockResolvedValueOnce(Response.json({ model, content: [{ type: "thinking" }],
        usage: { input_tokens: 100, output_tokens: 8192 }, stop_reason: "max_tokens" }));
    const job = newJob(hostKey({ ...claude, model }, claudeKey));
    const jobs = new ApiDelegateJobs({ directory, fetcher });
    try {
      expect(jobs.handle(job)).toMatchObject({ state: "running" });
      await Promise.all(jobs.pendingWork());
      expect(jobs.handle(jobQuery(job, "status"))).toEqual({
        type: "api_delegate_job_response", v: job.v, id: "status", jobId: job.jobId, state: "unknown", error: "invalid_response",
      });
    } finally { jobs.close(); }
    const recovered = new ApiDelegateJobs({ directory, fetcher });
    try {
      for (const message of [jobQuery(job, "status"), jobQuery(job, "cancel"), job]) {
        const wire = { ...message, acceptsEmptyMaxTokensResult: true };
        const decoded = decodeControlMessage(JSON.stringify(wire));
        expect(decoded).toEqual(wire);
        expect(recovered.handle(decoded as ApiDelegateJobRequest)).toMatchObject({ state: "succeeded",
          result: { model, text: "", estimatedCostUsd: 0.16424, stopReason: "max_tokens" } });
      }
      expect(recovered.handle(jobQuery(job, "status"))).toMatchObject({ state: "unknown", error: "invalid_response" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { recovered.close(); }
  });

  test.each([true, false])("最初の engine が終了しても Hub が生成を続けて結果を回収できる (開始応答を受信=%s)", async (receiveStart, context) => {
    if (!await canListenUnixSocket()) context.skip();
    const socketPath = tempSocketPath("api-jobs");
    const directory = join(makeTempDir("api-jobs"), "store");
    const metadataStore = makeTempStore();
    const runner = async () => ok("");
    const hub = new SessionHub({ runner, metadataStore, heartbeatDir: makeTempDir("api-job-heartbeat"), timeoutSeconds: 1800 });
    const sessionManager = new TmuxSessionManager({ runner, store: metadataStore });
    let resolve!: (response: Response) => void;
    const generation = new Promise<Response>((done) => { resolve = done; });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ input_tokens: 100 }))
      .mockReturnValueOnce(generation);
    const jobs = new ApiDelegateJobs({ directory, fetcher });
    const socket = await startHubSocket({ hub, socketPath, apiDelegateJobs: jobs, version: null });
    const connect = () => startEngine({ hub, sessionManager, hubLink: connectHubSocket({ socketPath, ensureDaemon: () => {} }) });
    const first = connect();
    let second: EngineHarness | undefined;
    try {
      const job = newJob(hostKey(claude, claudeKey));
      const opts = await send(first, { type: "api_delegate_options_request", v: 1, id: "options", includeJobs: true,
        keySources: { claudeExecution: job.request.keySource, openaiExecution: { mode: "disabled" } } }, "api_delegate_options_response");
      expect(opts).toMatchObject({ supportsJobs: true, jobHostApiKeys: { claude: true, openai: false } });
      if (receiveStart) {
        expect(await send(first, job, "api_delegate_job_response")).toMatchObject({ state: "running", jobId: job.jobId, id: job.id });
      } else {
        first.writeLine(JSON.stringify(job));
      }
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      await first.teardown();
      await vi.waitFor(() => expect(hub.clientCount).toBe(0));
      expect(jobs.busy).toBe(true);
      expect(fetcher.mock.calls[1]![1]?.signal?.aborted).toBe(false);
      second = connect();
      expect(await send(second, { ...job, id: "replay" }, "api_delegate_job_response")).toMatchObject({ state: "running", id: "replay" });
      resolve(claudeAnswer());
      await Promise.all(jobs.pendingWork());
      expect(await send(second, jobQuery(job, "status"), "api_delegate_job_response"))
        .toMatchObject({ id: "status", jobId: job.jobId, state: "succeeded", result: { text: "応答本文", inputTokens: 100, outputTokens: 50 } });
      expect(fetcher).toHaveBeenCalledTimes(2);
      const raw = readFileSync(join(directory, "receipts.sqlite"));
      expect(raw.includes(claudeKey)).toBe(false);
      expect(raw.includes(job.request.prompt)).toBe(false);
      expect(raw.includes(job.jobId)).toBe(false);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(join(directory, "receipts.sqlite")).mode & 0o777).toBe(0o600);
    } finally {
      resolve(claudeAnswer());
      await first.teardown();
      await second?.teardown();
      await socket?.close();
      await Promise.all(jobs.pendingWork());
      jobs.close();
      hub.close();
    }
  });

  test("予算到達・認証の失敗と、送信後の応答喪失を区別し、Hub再起動でも再実行しない", async () => {
    const directory = join(makeTempDir("api-jobs"), "store");
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ input_tokens: 90_000 }))
      .mockResolvedValueOnce(Response.json({ input_tokens: 300 }))
      .mockRejectedValueOnce(new Error("応答が失われた"));
    vi.stubEnv("OPENAI_API_KEY", openaiKey);
    const noKey = newJob(hostKey(openai));
    const budget = newJob(hostKey({ ...openai, budgetCents: 1 }, openaiKey));
    const lost = newJob(hostKey(openai, openaiKey));
    const jobs = new ApiDelegateJobs({ directory, fetcher });
    try {
      for (const job of [noKey, budget, lost]) {
        jobs.handle(job);
        await Promise.all(jobs.pendingWork());
      }
      expect(jobs.handle(jobQuery(noKey, "status"))).toMatchObject({ state: "failed", error: "host_key_unavailable" });
      expect(jobs.handle(jobQuery(budget, "status"))).toMatchObject({ state: "failed", error: "budget_exceeded" });
      expect(jobs.handle(lost)).toMatchObject({ state: "unknown", error: "unavailable" });
    } finally { jobs.close(); }
    const recovered = new ApiDelegateJobs({ directory, fetcher });
    try {
      expect(recovered.handle(lost)).toMatchObject({ state: "unknown", error: "unavailable" });
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        "https://api.openai.com/v1/responses/input_tokens", "https://api.openai.com/v1/responses/input_tokens", "https://api.openai.com/v1/responses",
      ]);
    } finally { recovered.close(); }
  });

  test("並行数を制限し、取消の先着と処理中断のどちらでも同じ ID で再実行しない", async () => {
    const directory = join(makeTempDir("api-jobs"), "store");
    const fetcher = vi.fn<typeof fetch>((_, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const request = hostKey(image, openaiKey);
    const jobs = new ApiDelegateJobs({ directory, fetcher });
    const first = newJob(request), interrupted = newJob(request), earlierCancel = newJob(request);
    try {
      expect(jobs.handle(jobQuery(earlierCancel, "cancel"))).toMatchObject({ state: "cancelled" });
      expect(jobs.handle(earlierCancel)).toMatchObject({ state: "cancelled" });
      expect(jobs.handle(first)).toMatchObject({ state: "running" });
      expect(jobs.handle(interrupted)).toMatchObject({ state: "running" });
      expect(jobs.handle(newJob(request))).toMatchObject({ state: "failed", error: "busy" });
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
      jobs.handle(jobQuery(first, "cancel"));
      await jobs.pendingWork()[0];
      expect(jobs.handle(first)).toMatchObject({ state: "cancelled" });
      jobs.beginShutdown();
      expect(jobs.handle(newJob(request))).toMatchObject({ state: "unknown", error: "hub_unavailable" });
    } finally {
      const pending = jobs.pendingWork();
      jobs.close();
      await Promise.all(pending);
    }
    const recovered = new ApiDelegateJobs({ directory, fetcher });
    try {
      expect(recovered.handle(interrupted)).toMatchObject({ state: "unknown", error: "outcome_unknown" });
      expect(recovered.handle(first)).toMatchObject({ state: "cancelled" });
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { recovered.close(); }
  });

  test("生成原本を取得・再添付でき、保管期限が過ぎると原本とindexだけを消す", async () => {
    const imageService = new ImageService({ thumbnailer: async () => null });
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: png.toString("base64") }] }));
    let now = Date.now();
    const jobs = new ApiDelegateJobs({ imageService, fetcher, now: () => now });
    try {
      const first = newJob(hostKey(image, openaiKey));
      jobs.handle(first);
      await Promise.all(jobs.pendingWork());
      const succeeded = jobs.handle(jobQuery(first, "status"));
      expect(succeeded.state).toBe("succeeded");
      if (succeeded.state !== "succeeded") throw new Error("画像生成結果がありません");
      const original = succeeded.result.images![0]!;
      expect(original.path.startsWith(delegateJobDirectory() + "/")).toBe(true);
      expect(readFileSync(original.path)).toEqual(png);
      expect(await imageService.fetch(original.id)).toMatchObject([{ type: "image_fetch_response", id: original.id, eof: true }]);
      const edit = newJob({ ...first.request, attachments: [{ path: original.path, name: "original.png" }] });
      jobs.handle(edit);
      await Promise.all(jobs.pendingWork());
      expect(jobs.handle(jobQuery(edit, "status"))).toMatchObject({ state: "succeeded" });
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual(["https://api.openai.com/v1/images/generations", "https://api.openai.com/v1/images/edits"]);
      now += 7 * 24 * 60 * 60 * 1_000 + 1;
      jobs.sweep();
      expect(jobs.handle(first)).toMatchObject({ state: "unknown", error: "outcome_unknown" });
      expect(() => readFileSync(original.path)).toThrow();
      expect(await imageService.fetch(original.id)).toMatchObject([{ type: "error", id: original.id, code: "image_not_found" }]);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { jobs.close(); }
  });

  test("ワイヤー境界で不正なIDとインラインキーを拒否する", () => {
    const job = newJob(claude);
    expect(() => decodeControlMessage(JSON.stringify({ ...job, jobId: "../../wrong" }))).toThrow();
    expect(() => decodeControlMessage(JSON.stringify({ ...job, request: { ...job.request, apiKey: claudeKey } }))).toThrow();
    expect(() => decodeControlMessage(JSON.stringify({ ...job, request: { ...job.request, keySource: { mode: "custom", apiKey: claudeKey } } }))).toThrow();
    expect(() => decodeControlMessage(JSON.stringify({ ...job, request: { ...job.request, keySource: { mode: "automatic", apiKey: claudeKey } } }))).toThrow();
    expect(() => decodeControlMessage(JSON.stringify({ ...job, action: "status" }))).toThrow();
  });
});
