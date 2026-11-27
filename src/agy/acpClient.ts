// acpClient.ts
// ACP（Agent Client Protocol: JSON-RPC 2.0、改行区切り JSON over stdio）の汎用クライアント。
// agy 固有の仕様には依存せず、任意の Readable / Writable ストリーム対で動作する。

import type { Readable, Writable } from "node:stream";
import { NdjsonLineSplitter } from "../shared/lineSplitter.js";

export type AcpRequestId = number | string;

export interface AcpNotification {
  method: string;
  params: unknown;
}

export interface AcpRequest extends AcpNotification {
  id: AcpRequestId;
}

export interface AcpRequestOptions {
  timeoutMs?: number;
}

export interface AcpClientOptions {
  input: Readable;
  output: Writable;
  /** request ごとの timeoutMs 未指定時に使う既定タイムアウト（ミリ秒）。未指定はタイムアウトなし。 */
  defaultTimeoutMs?: number;
  /** 非 JSON 行や内部エラーの記録先。 */
  onLog?: (message: string) => void;
}

export const ACP_METHOD_NOT_FOUND = -32601;
export const ACP_INTERNAL_ERROR = -32603;

/**
 * 同一メソッドに複数登録されたハンドラ（例: 同一プロセス上の複数セッション）が
 * 「自分の担当ではない」と次のハンドラへ委譲するための印。
 */
export const ACP_UNHANDLED = Symbol.for("tailii.acp.unhandled");

export type AcpMethodRequestHandler = (
  params: unknown,
  context: { id: AcpRequestId; method: string },
) => unknown | Promise<unknown>;

export type AcpGenericRequestHandler = (
  request: AcpRequest,
) => unknown | Promise<unknown>;

/** JSON-RPC 2.0 の error オブジェクトを表す例外。 */
export class AcpJsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpJsonRpcError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * JSON-RPC 2.0 over NDJSON (stdio) クライアント。
 */
export class AcpClient {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly defaultTimeoutMs: number | undefined;
  private readonly onLog: ((message: string) => void) | undefined;
  private readonly splitter = new NdjsonLineSplitter();

  private nextId = 1;
  private readonly pending = new Map<AcpRequestId, PendingRequest>();
  private readonly notificationHandlers = new Set<(notification: AcpNotification) => void>();
  private readonly methodNotificationHandlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly methodRequestHandlers = new Map<string, Set<AcpMethodRequestHandler>>();
  private readonly genericRequestHandlers = new Set<AcpGenericRequestHandler>();
  private readonly closeHandlers = new Set<(error?: Error) => void>();

  private closed = false;
  private closeReason: Error | undefined;

  constructor(options: AcpClientOptions) {
    this.input = options.input;
    this.output = options.output;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.onLog = options.onLog;

    this.input.on("data", this.handleData);
    this.input.on("end", this.handleInputEnd);
    this.input.on("close", this.handleInputClose);
    this.input.on("error", this.handleStreamError);
    this.output.on("error", this.handleStreamError);
  }

  /** ストリームが閉じているか。 */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * client → agent の JSON-RPC request を送信し、result を返す。
   * error 応答・タイムアウト・プロセス終了時は reject する。
   */
  request<T = unknown>(
    method: string,
    params?: unknown,
    options?: AcpRequestOptions,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(this.closeReason ?? new Error(`ACP client is closed (${method})`));
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request timed out after ${timeoutMs}ms: ${method}`));
        }, timeoutMs);
      }

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const payload: Record<string, unknown> = {
        jsonrpc: "2.0",
        id,
        method,
      };
      if (params !== undefined) {
        payload["params"] = params;
      }

      try {
        this.writeLine(payload);
      } catch (error) {
        if (timer !== null) clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** client → agent の JSON-RPC notification を送信する（id なし）。 */
  notify(method: string, params?: unknown): void {
    if (this.closed) {
      throw this.closeReason ?? new Error(`ACP client is closed (${method})`);
    }
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) {
      payload["params"] = params;
    }
    this.writeLine(payload);
  }

  /**
   * agent → client の通知を購読する。
   * - `onNotification((notification) => ...)` で全通知を購読
   * - `onNotification("session/update", (params) => ...)` で特定メソッドのみ購読
   */
  onNotification(handler: (notification: AcpNotification) => void): () => void;
  onNotification(method: string, handler: (params: unknown) => void): () => void;
  onNotification(
    methodOrHandler: string | ((notification: AcpNotification) => void),
    maybeHandler?: (params: unknown) => void,
  ): () => void {
    if (typeof methodOrHandler === "function") {
      this.notificationHandlers.add(methodOrHandler);
      return () => {
        this.notificationHandlers.delete(methodOrHandler);
      };
    }
    const method = methodOrHandler;
    const handler = maybeHandler!;
    let set = this.methodNotificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.methodNotificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.methodNotificationHandlers.delete(method);
      }
    };
  }

  /**
   * agent → client の request ハンドラを登録する。
   * 戻り値を `result` として返し、例外が投げられた場合は `error` 応答を返す。
   * 未登録メソッドには `-32601 Method not found` を返す。
   */
  onRequest(method: string, handler: AcpMethodRequestHandler): () => void;
  onRequest(handler: AcpGenericRequestHandler): () => void;
  onRequest(
    methodOrHandler: string | AcpGenericRequestHandler,
    maybeHandler?: AcpMethodRequestHandler,
  ): () => void {
    if (typeof methodOrHandler === "function") {
      this.genericRequestHandlers.add(methodOrHandler);
      return () => {
        this.genericRequestHandlers.delete(methodOrHandler);
      };
    }
    const method = methodOrHandler;
    const handler = maybeHandler!;
    let set = this.methodRequestHandlers.get(method);
    if (!set) {
      set = new Set();
      this.methodRequestHandlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) {
        this.methodRequestHandlers.delete(method);
      }
    };
  }

  /** クライアント終了時のコールバックを登録する。 */
  onClose(handler: (error?: Error) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  /** クライアントを閉じ、保留中の request をすべて reject する。 */
  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const error = reason ?? new Error("ACP client closed");
    this.closeReason = error;

    this.input.off("data", this.handleData);
    this.input.off("end", this.handleInputEnd);
    this.input.off("close", this.handleInputClose);
    this.input.off("error", this.handleStreamError);
    this.output.off("error", this.handleStreamError);

    for (const pending of this.pending.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();

    for (const handler of this.closeHandlers) {
      handler(reason);
    }
  }

  private readonly handleData = (chunk: Buffer | string): void => {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.splitter.push(buffer, (lineBuf) => {
      this.handleLine(lineBuf.toString("utf8"));
    });
  };

  private readonly handleInputEnd = (): void => {
    // 末尾に改行なしで残っている行があれば改行を補って処理してから閉じる。
    if (this.splitter.pendingBytes > 0) {
      this.splitter.push(Buffer.from("\n"), (lineBuf) => {
        this.handleLine(lineBuf.toString("utf8"));
      });
    }
    this.close(new Error("ACP input stream ended"));
  };

  private readonly handleInputClose = (): void => {
    this.close(new Error("ACP input stream closed"));
  };

  private readonly handleStreamError = (error: Error): void => {
    this.onLog?.(`ACP stream error: ${error.message}`);
    this.close(error);
  };

  private handleLine(rawLine: string): void {
    const line = rawLine.trim();
    if (line.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.onLog?.(`ACP ignored non-JSON line: ${line.slice(0, 200)}`);
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.onLog?.(`ACP ignored non-object JSON line: ${line.slice(0, 200)}`);
      return;
    }

    const message = parsed as Record<string, unknown>;
    const method = message["method"];
    const id = message["id"];

    // 双方向 JSON-RPC: method があるメッセージは agent → client の request または notification。
    // agent 側の request id（例: "1" や 1）は client 側の request id と名前空間が別なので先に判定する。
    if (typeof method === "string") {
      const params = message["params"];
      if (typeof id === "string" || typeof id === "number") {
        void this.dispatchIncomingRequest({ id, method, params });
      } else {
        this.dispatchNotification({ method, params });
      }
      return;
    }

    // method が無く id があるメッセージは client → agent request への応答。
    if (typeof id === "string" || typeof id === "number") {
      this.handleResponse(id, message);
      return;
    }

    this.onLog?.(`ACP ignored unrecognized JSON-RPC message: ${line.slice(0, 200)}`);
  }

  private dispatchNotification(notification: AcpNotification): void {
    const methodHandlers = this.methodNotificationHandlers.get(notification.method);
    if (methodHandlers) {
      for (const handler of methodHandlers) {
        handler(notification.params);
      }
    }
    for (const handler of this.notificationHandlers) {
      handler(notification);
    }
  }

  private async dispatchIncomingRequest(request: AcpRequest): Promise<void> {
    const methodHandlers = this.methodRequestHandlers.get(request.method);
    try {
      if (methodHandlers && methodHandlers.size > 0) {
        for (const handler of methodHandlers) {
          const result = await handler(request.params, { id: request.id, method: request.method });
          if (result !== ACP_UNHANDLED) {
            this.sendResponse(request.id, result);
            return;
          }
        }
      }
      if (this.genericRequestHandlers.size > 0) {
        for (const handler of this.genericRequestHandlers) {
          const result = await handler(request);
          if (result !== ACP_UNHANDLED) {
            this.sendResponse(request.id, result);
            return;
          }
        }
      }
      this.sendErrorResponse(
        request.id,
        ACP_METHOD_NOT_FOUND,
        `Method not found: ${request.method}`,
      );
    } catch (error) {
      const code =
        error instanceof AcpJsonRpcError
          ? error.code
          : typeof (error as { code?: unknown })?.code === "number"
            ? ((error as { code: number }).code)
            : ACP_INTERNAL_ERROR;
      const message = error instanceof Error ? error.message : String(error);
      const data = error instanceof AcpJsonRpcError ? error.data : undefined;
      this.sendErrorResponse(request.id, code, message, data);
    }
  }

  private handleResponse(id: AcpRequestId, message: Record<string, unknown>): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (pending.timer !== null) clearTimeout(pending.timer);

    const rawError = message["error"];
    if (typeof rawError === "object" && rawError !== null) {
      const errorObj = rawError as Record<string, unknown>;
      const code = typeof errorObj["code"] === "number" ? errorObj["code"] : ACP_INTERNAL_ERROR;
      const text =
        typeof errorObj["message"] === "string"
          ? errorObj["message"]
          : `ACP request failed: ${pending.method}`;
      pending.reject(new AcpJsonRpcError(code, text, errorObj["data"]));
      return;
    }

    pending.resolve(message["result"]);
  }

  private sendResponse(id: AcpRequestId, result: unknown): void {
    if (this.closed) return;
    try {
      this.writeLine({
        jsonrpc: "2.0",
        id,
        result: result ?? null,
      });
    } catch (error) {
      this.onLog?.(`ACP failed to send response for id=${String(id)}: ${String(error)}`);
    }
  }

  private sendErrorResponse(
    id: AcpRequestId,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    if (this.closed) return;
    const errorObj: Record<string, unknown> = { code, message };
    if (data !== undefined) {
      errorObj["data"] = data;
    }
    try {
      this.writeLine({
        jsonrpc: "2.0",
        id,
        error: errorObj,
      });
    } catch (error) {
      this.onLog?.(`ACP failed to send error response for id=${String(id)}: ${String(error)}`);
    }
  }

  private writeLine(payload: Record<string, unknown>): void {
    if (this.output.destroyed || !this.output.writable) {
      throw new Error("ACP output stream is not writable");
    }
    this.output.write(JSON.stringify(payload) + "\n");
  }
}
