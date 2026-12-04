import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeLocalDirs } from "../commands/chat/defaultModel.js";
import { claudeConfigDir } from "../shared/claudeKeybindings.js";
import { versionAtLeast } from "../shared/cliVersions.js";

type Settings = Record<string, unknown>;
type ConfiguredWindow = "auto" | number;

export interface ClaudeAutoCompactInput {
  model: string | null;
  version: string | null;
  cwd: string | null;
  api: boolean;
}

export type ClaudeAutoCompactResolver = (input: ClaudeAutoCompactInput) => number;

function record(value: unknown): Settings | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Settings : undefined;
}

function readSettings(file: string): Settings {
  // FIFO で hub を止めないよう非ブロッキングで開き、通常のファイルだけを読む。
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Unreadable Claude settings");
    const raw = fs.readFileSync(fd, "utf8").trim();
    if (raw === "") return {};
    const parsed = record(JSON.parse(raw));
    if (parsed === undefined) throw new Error("Invalid Claude settings");
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}

function readManaged(dir: string, model: string): Settings {
  const dropIns = path.join(dir, "managed-settings.d");
  let names: string[];
  try {
    names = fs.readdirSync(dropIns).filter((name) => !name.startsWith(".") && name.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    names = [];
  }
  // 管理設定の分割ファイルではモデルの項目と env を個別に合成する。
  const result: Settings = {};
  let modelSettings: Settings = {};
  let env: Settings = {};
  for (const file of [path.join(dir, "managed-settings.json"), ...names.map((name) => path.join(dropIns, name))]) {
    const layer = readSettings(file);
    if (Object.hasOwn(layer, "autoCompactEnabled")) result.autoCompactEnabled = layer.autoCompactEnabled;
    if (Object.hasOwn(layer, "autoCompactWindow")) result.autoCompactWindow = layer.autoCompactWindow;
    env = { ...env, ...record(layer.env) };
    modelSettings = { ...modelSettings, ...record(record(layer.modelSettings)?.[model]) };
  }
  return { ...result, env, modelSettings: { [model]: modelSettings } };
}

function numericWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 100_000 ? value : undefined;
}

function envWindow(value: string | undefined, supportsSuffix: boolean): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(value?.trim() ?? "");
  if (match === null) return undefined;
  const unit = match[2]?.toLowerCase();
  if (unit !== "" && !supportsSuffix) return undefined;
  const tokens = Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1);
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined;
  return Math.max(100_000, Math.round(tokens));
}

function enabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? "");
}

function transcriptModel(model: string): { id: string; provider: boolean } {
  const bedrock = /^(?:(?:us|eu|apac|global)\.)?anthropic\.(claude-.+?)-v\d+:\d+(\[1m\])?$/i.exec(model);
  if (bedrock?.[1] !== undefined) return { id: bedrock[1] + (bedrock[2] ?? ""), provider: true };
  const vertex = /^(claude-.+?)@\d{8}(\[1m\])?$/i.exec(model);
  if (vertex?.[1] !== undefined) return { id: vertex[1] + (vertex[2] ?? ""), provider: true };
  return { id: model, provider: false };
}

function nativeModel(model: string): { fullWindow: number; native1M: boolean } | undefined {
  const match = /^claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(model);
  if (match === null) {
    return /^claude-3(?:-\d{1,2})?-(?:haiku|sonnet|opus)(?:-\d{8})?$/.test(model)
      ? { fullWindow: 200_000, native1M: false } : undefined;
  }
  const [, family, majorString, minorString, extended] = match;
  const major = Number(majorString);
  const minor = Number(minorString ?? 0);
  const native1M = (family === "fable" || family === "mythos") && major >= 5
    || family === "opus" && (major >= 5 || major === 4 && minor >= 7)
    || family === "sonnet" && major >= 5
    || family === "haiku" && (major > 5 || major === 5 && minor >= 5);
  const selectable = (family === "opus" || family === "sonnet") && major === 4 && minor === 6;
  const fullWindow = native1M || (selectable && extended !== undefined) ? 1_000_000 : 200_000;
  return { fullWindow, native1M };
}

function localSettingsDirs(cwd: string, rootSettings: boolean): string[] {
  if (!rootSettings) return [cwd];
  const dirs = claudeLocalDirs(cwd).reverse();
  const uid = process.getuid?.();
  return dirs.filter((dir) => {
    if (dir === cwd) return true;
    if (dir === os.homedir() || uid === undefined) return false;
    return [dir, path.join(dir, ".git"), path.join(dir, ".claude")].every((entry) => {
      try { return fs.statSync(entry).uid === uid; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    });
  });
}

export function createClaudeAutoCompactResolver(options: {
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  managedDir?: string;
} = {}): ClaudeAutoCompactResolver {
  const env = options.env ?? process.env;
  const configDir = options.configDir ?? claudeConfigDir(env);
  const globalConfig = path.join(env.CLAUDE_CONFIG_DIR ? configDir : path.dirname(configDir), ".claude.json");
  const managedDir = options.managedDir ?? (process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code");
  return ({ model, version, cwd, api }) => {
    if (model === null || version === null || cwd === null) return 0;
    const atLeast = (patch: number): boolean => versionAtLeast(version, `2.1.${patch}`) === true;
    if (versionAtLeast(version, "0.0.0") === null) return 0;
    const { id, provider } = transcriptModel(model.toLowerCase());
    const native = nativeModel(id);
    if (native === undefined) return 0;
    const modelKey = id.replace(/(?:-\d{8})?(?:\[1m\])?$/, "");
    try {
      const localDirs = localSettingsDirs(cwd, atLeast(211));
      const layers = [
        readManaged(managedDir, modelKey),
        ...localDirs.map((dir) => readSettings(path.join(dir, ".claude", "settings.local.json"))),
        readSettings(path.join(cwd, ".claude", "settings.json")),
        readSettings(path.join(configDir, "settings.json")),
      ];
      // Tailii の起動時 --settings はフック・更新・出力スタイル等に使う。自動圧縮の起動設定は持たない。
      const settingEnv = (name: string): string | undefined => {
        for (const layer of layers) {
          const value = record(layer.env)?.[name];
          if (typeof value === "string") return value;
        }
        // API 作業はこれらの環境変数をワーカーに引き継がない。
        return api ? undefined : env[name];
      };
      const compactEnabled = layers.find((layer) => typeof layer.autoCompactEnabled === "boolean")?.autoCompactEnabled;
      if (compactEnabled === false || enabled(settingEnv("DISABLE_AUTO_COMPACT")) || enabled(settingEnv("DISABLE_COMPACT"))) return 0;

      const fullWindow = enabled(settingEnv("CLAUDE_CODE_DISABLE_1M_CONTEXT")) ? 200_000 : native.fullWindow;
      let configured: ConfiguredWindow | undefined = envWindow(settingEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW"), atLeast(304));
      for (const layer of layers) {
        if (configured !== undefined) break;
        const modelWindow = atLeast(288)
          ? record(record(layer.modelSettings)?.[modelKey])?.autoCompactWindow : undefined;
        const layerWindow = layer.autoCompactWindow;
        configured = modelWindow === "auto" ? "auto" : numericWindow(modelWindow) ??
          (layerWindow === "auto" ? "auto" : numericWindow(layerWindow));
      }
      if (typeof configured === "number") return Math.min(configured, fullWindow);
      if (!native.native1M || fullWindow !== 1_000_000 || !atLeast(334)) return fullWindow;
      // 直結時はモデル単位の数値キャッシュを参照する。契約・実行経路ごとの値はログで判別できない。
      if (!provider && !settingEnv("ANTHROPIC_BASE_URL") &&
          !["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((name) => enabled(settingEnv(name)))) {
        try {
          const cached = numericWindow(record(readSettings(globalConfig).autoCompactWindowsCache)?.[modelKey]);
          if (cached !== undefined) return Math.min(cached, fullWindow);
        } catch { /* キャッシュが読めなければ既定値を使う。 */ }
      }
      return 400_000;
    } catch {
      // 設定を読み取れない間は現在値を出さない。
      return 0;
    }
  };
}
