import { compact, optionalString, ProtocolDecodeError, requireObject, requireString } from "./common.js";
import type { ApiUsageCredential, ApiUsageCredentials } from "./messages.js";

/** 常駐ジョブへ端末内のAPIキーを渡さず、明示した取得元も切り替えない。 */
export function jobKeySources(sources: ApiUsageCredentials | undefined): ApiUsageCredentials | undefined {
  if (sources === undefined) return undefined;
  const hostSource = (source: ApiUsageCredential | undefined): ApiUsageCredential | undefined =>
    source?.mode === "custom" ? { mode: "disabled" } : source;
  return compact({ claudeExecution: hostSource(sources.claudeExecution), openaiExecution: hostSource(sources.openaiExecution) });
}

export function decodeApiUsageCredentials(value: unknown): ApiUsageCredentials | undefined {
  if (value == null) return undefined;
  const obj = requireObject(value, "apiCredentials");
  return compact({ openai: decodeApiUsageCredential(obj["openai"]), claude: decodeApiUsageCredential(obj["claude"]), openaiExecution: decodeApiUsageCredential(obj["openaiExecution"]), claudeExecution: decodeApiUsageCredential(obj["claudeExecution"]) });
}

export function decodeApiUsageCredential(value: unknown): ApiUsageCredential | undefined {
  if (value == null) return undefined;
  const record = requireObject(value, "apiCredentials.provider");
  const mode = requireString(record, "mode");
  if (!["automatic", "custom", "disabled", "file", "environment"].includes(mode)) throw new ProtocolDecodeError("missing-field", "apiCredentials.mode");
  const apiKey = optionalString(record, "apiKey");
  if (apiKey !== undefined && (apiKey.length > 4096 || /[\r\n]/.test(apiKey))) throw new ProtocolDecodeError("missing-field", "apiCredentials.apiKey");
  const path = optionalString(record, "path"), environmentVariable = optionalString(record, "environmentVariable");
  const workspaceId = optionalString(record, "workspaceId");
  if (workspaceId !== undefined && (!/^wrkspc_[A-Za-z0-9_-]{1,128}$/.test(workspaceId) || /\s/.test(workspaceId))) throw new ProtocolDecodeError("missing-field", "apiCredentials.workspaceId");
  if (mode === "file" && (!path || path.length > 4096 || (!path.startsWith("/") && !path.startsWith("~/")) || /[\x00-\x1f]/.test(path))) throw new ProtocolDecodeError("missing-field", "apiCredentials.path");
  if (mode === "environment" && (!environmentVariable || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(environmentVariable) || /\s/.test(environmentVariable))) throw new ProtocolDecodeError("missing-field", "apiCredentials.environmentVariable");
  return compact<ApiUsageCredential>({ mode: mode as ApiUsageCredential["mode"],
    workspaceId, ...(mode === "custom" ? { apiKey } : {}), ...(mode === "file" ? { path } : {}), ...(mode === "environment" ? { environmentVariable } : {}) });
}
