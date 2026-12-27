import { createHash, randomBytes, randomUUID } from "node:crypto";
import { botCommandPrompt } from "../tailiiBot/service.js";
import { tailiiBots, type TailiiBotStore } from "../tailiiBot/store.js";
import { botCliTokenEnv, claudeBotPermissions, claudeBotSandboxPaths, captureClaudeBotSnapshot, saveClaudeBotSnapshot, type ClaudeBotSnapshot, type TailiiBotLaunch } from "../tailiiBot/runtime.js";
// launch.ts
// tailii (TS host) — tmux 上での claude 起動（launchCore）と engine 用 launcher の組み立て
// Swift 版 Launch.swift の移植。
// 指定 dir で tmux 上に claude をデタッチ起動し、承認フックは起動時 `--settings '<json>'` で
// この起動プロセス限定に渡し（settings.json は書かない）、SessionMetadataStore に cwd を権威記録
// する。SSH exec は非ログインシェルのため PATH を明示注入する。

import { readObservedClaudeVersion } from "../shared/claudeVersionRecord.js";
import { spawn } from "node:child_process";
import { execFileActive, execFileActiveAsync } from "../shared/execActive.js";
import { conversationPath, defaultInjectedPath, findCommand } from "../shared/executablePath.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodexAppServerManager, type CodexThreadStartOptions } from "../codex/codexAppServer.js";
import { CODEX_START_UNCERTAIN, CODEX_START_UNCERTAIN_MESSAGE, CODEX_TERMINAL_FAILED, CodexThreadStartUncertainError, codexTerminalFailedMessage } from "../codex/threadStart.js";
import type { CodexReasoningSummary } from "../codex/codexReasoningSummarySettings.js";
import { herdrSessionSocketPath, socketHerdrCommandRunner } from "../backend/herdrSocket.js";
import {
  HERDR_TIMEOUT_MS,
  type HerdrCommandResult,
  HERDR_LAUNCH_GRACE_SECONDS,
  HERDR_DEFAULT_SESSION,
  type HerdrPane,
  herdrRestartNeededMessage,
  herdrSessionOfMeta,
  defaultHerdrPath,
  envWithoutTmux,
  herdrErrorCode,
  herdrExitCode,
  HERDR_TIMEOUT_EXIT_CODE,
  parseHerdrForegroundCommand,
  parseHerdrPaneList,
  parseHerdrCreatedTabPaneId,
  parseHerdrCreatedTerminalId,
  resolveHerdrSessionPane,
} from "../backend/herdr.js";
import { claudeHookLaunchSettings, removeCodexHookSettings } from "./hookSettings.js";
import { tailiiWorktreeRepoRoot } from "../services/gitService.js";
import { isTerminalShellName } from "../terminal/terminalShellName.js";
import { locateClaudeTranscript, moveClaudeTranscript } from "../sessions/claudeTranscriptLocator.js";
import { claudeProjectSlug, isInsideBase, missingWorktreeFallback, standardize, expandTilde } from "../shared/paths.js";
import {
  resolveHerdrSessionName,
  resolveSessionBackendKind,
  type SessionBackendKind,
} from "../backend/sessionBackend.js";
import { SessionMetadataStore, type SessionMeta } from "../sessions/sessionMetadataStore.js";
import { sleep } from "../shared/sleep.js";
import { agentClampArgv, agentClampShellPrefix, withAgentClampShellCommand } from "../shared/agentPriority.js";
import { defaultTmuxPath, paneCommandLooksLikeAgent } from "../backend/tmux.js";
import { loginBootstrapLost, loginSessionKind, type LoginSessionKind } from "../shared/loginSession.js";
import { ensureHubDaemonAsync } from "../hub/hubDaemonClient.js";
import { requestHerdrServerSpawn, type HerdrServerSpawnResult } from "../hub/herdrServerSpawn.js";

/** tmux 内で起動する既定コマンド（claude TUI）。テストでは無害な値に差し替える。 */
export const DEFAULT_INNER_COMMAND = "claude";

/**
 * codex（OpenAI Codex CLI）モードの既定コマンド。
 * 承認統合は後続 Milestone のため、本スライスでは端末で承認応答できない前提で
 * `-a never -s workspace-write`（workspace 内サンドボックスで承認プロンプトを出さず自律実行）にする。
 */
export const DEFAULT_CODEX_COMMAND = "codex -a never -s workspace-write";

/**
 * codex の既存会話 resume 用フラグ（サブコマンド `resume <SESSION_ID>` に前置）。
 * `-a`/`-s` は resume サブコマンドでも有効（`codex resume --help` で確認済み, agent-tag）。
 * resume は cwd+mtime で rollout を解決する tail の性質上、厳密な per-session 追尾は保証しない
 * （同一 cwd の新しい rollout があるとそちらを追い得る。既知の制約）。
 */
export const CODEX_RESUME_FLAGS = "-a never -s workspace-write";

/** codex サンドボックスモード（承認要求は App Server の JSON-RPC で処理する）。 */
export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";

/** モデル slug の安全文字（コマンド注入防止。カタログ由来だが二重に検証する）。 */
const CODEX_MODEL_SAFE = /^[A-Za-z0-9._-]+$/;

/** claude の permission mode 既知値（--permission-mode に安全に渡せる値のみ）。 */
const CLAUDE_PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "auto"]);

/** claude の effort 既知値（--effort に安全に渡せる値のみ。claude 2.1.234 で確認）。 */
const CLAUDE_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/**
 * `--worktree` に渡す PR / MR 参照（claude 2.1.233〜: `#123` / GitHub PR URL / GitLab MR URL。
 * origin のホストで fetch 先を選び `.claude/worktrees/pr-<n>` を作る）。decode 側で採用済みの形だけ
 * 通し、裸の数字は `#` を補う。不正は null（フラグを付けない）。
 */
export function claudeWorktreeArgument(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (/^\d{1,8}$/.test(trimmed)) return `#${trimmed}`;
  if (/^#\d{1,8}$/.test(trimmed)) return trimmed;
  if (/^https?:\/\/[A-Za-z0-9._~:/?#\[\]@!$&()*+,;=%-]{1,300}$/.test(trimmed) &&
      /\/(pull|merge_requests)\/\d{1,8}\/?$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/** 出力スタイル名（`--settings '{"outputStyle":…}'`）。decode 側と同じ採用規則。 */
const CLAUDE_OUTPUT_STYLE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;

/**
 * フック・出力スタイル・自動起動の設定を、起動限定の `--settings` JSON に合成する。
 * 有効な上書きがなければ元のフック設定（なければ null）を返す。Claude Code の
 * `/output-style` コマンドは v2.1.91 で削除済みで、起動後の
 * 切替は `/config outputStyle=<name>`（iOS が注入）で行う。
 */
export function mergeClaudeLaunchSettings(
  hookSettingsJson: string | null,
  outputStyle: string | null | undefined,
  overrides: { env?: Readonly<Record<string, string>>; disableRemoteControlAtStartup?: true } = {},
): string | null {
  const style = outputStyle && CLAUDE_OUTPUT_STYLE.test(outputStyle.trim()) ? outputStyle.trim() : null;
  if (style === null && !overrides.env && !overrides.disableRemoteControlAtStartup) return hookSettingsJson;
  let base: Record<string, unknown> = {};
  if (hookSettingsJson !== null) {
    try {
      const parsed = JSON.parse(hookSettingsJson) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      base = {};
    }
  }
  if (style !== null) base["outputStyle"] = style;
  if (overrides.env) {
    const value = base["env"];
    const env = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
    base["env"] = { ...env, ...overrides.env };
  }
  if (overrides.disableRemoteControlAtStartup) base["remoteControlAtStartup"] = false;
  return JSON.stringify(base);
}

/**
 * `claude --worktree <PR/MR>` が会話を始める worktree のパス（`<git 最上位>/.claude/worktrees/pr-<n>`,
 * worktree-from-pr）。メタデータの cwd（transcript slug / ファイル・Git 画面の起点）に記録する。
 * 参照が無い・不正・番号が取れない場合は null（従来どおり起動 dir を記録）。git の最上位が取れなければ
 * 起動 dir を最上位とみなす（テストのモック runner はここに落ちる）。
 */
export async function claudeWorktreeRecordCwd(
  cwd: string,
  baseDir: string | null,
  worktree: string | null,
  runner: ProcessRunner,
): Promise<string | null> {
  const argument = claudeWorktreeArgument(worktree);
  if (argument === null) return null;
  const number = /(\d{1,8})\/?$/.exec(argument)?.[1] ?? null;
  if (number === null) return null;
  const resolved = resolveWorkdir(cwd, baseDir, () => {});
  if (resolved === null) return null;
  // git の最上位が取れなければ推測しない（サブディレクトリ起動で別 slug を刻むと tail が空になる）。
  // null = 従来どおり起動 dir を記録する。
  try {
    const result = await runner("git", ["-C", resolved, "rev-parse", "--show-toplevel"], {});
    const line = result.stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (result.exitCode !== 0 || !line.startsWith("/")) return null;
    return path.join(line, ".claude", "worktrees", `pr-${number}`);
  } catch {
    return null;
  }
}

/** Task/Todo ツールを新しいモデルでも有効にする環境変数（claude 2.1.232〜で既定無効化）。 */
export const CLAUDE_TODO_TOOLS_ENV = "CLAUDE_CODE_ENABLE_TODO_TOOLS=1";

/** `ANTHROPIC_DEFAULT_MODEL` の安全な値（tmux / herdr 内の claude へ前置で引き継ぐ）。 */
const DEFAULT_MODEL_ENV_SAFE = /^[A-Za-z0-9._-]+(\[[A-Za-z0-9]+\])?$/;

/**
 * inner コマンドへ前置する環境変数群（純ロジック, TESTABLE）。
 * - `todoTools` で `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`
 * - engine プロセスの `ANTHROPIC_DEFAULT_MODEL` は、model 指定の無い claude 起動へそのまま引き継ぐ
 *   （pane の非ログインシェルには届かないため。settings.json の env は claude 自身が読む）。
 */
export function claudeLaunchEnvPrefix(options: {
  todoTools?: boolean;
  defaultModel?: string | null;
  hasModelFlag?: boolean;
}): string {
  // Tailiiからの起動では更新を通知と明示操作に集約する。会話の再起動は行わない。
  const parts: string[] = ["DISABLE_AUTOUPDATER=1"];
  if (options.todoTools === true) parts.push(CLAUDE_TODO_TOOLS_ENV);
  const model = options.defaultModel?.trim() ?? "";
  if (!options.hasModelFlag && model.length > 0 && DEFAULT_MODEL_ENV_SAFE.test(model)) {
    parts.push(`ANTHROPIC_DEFAULT_MODEL=${model}`);
  }
  return parts.join(" ");
}

/**
 * claude の resume/continue は古く大きいセッションで TUI 専用設問
 * `Resume from summary?` を出してブロックする。この設問は transcript にもフックにも乗らず
 * リモートから見えないため、閾値を実質無効化して常に従来どおりフル resume にする。
 * claude 2.1.207 で確認した環境変数。
 */
const CLAUDE_RESUME_THRESHOLD_ENV =
  "CLAUDE_CODE_RESUME_THRESHOLD_MINUTES=525600 CLAUDE_CODE_RESUME_TOKEN_THRESHOLD=1000000000";

/**
 * claude 新規起動の inner コマンドを組み立てる（起動前モデル/モード選択の反映）。
 * @param model 省略/不正文字は無視（アカウント既定モデル）。alias（'opus' 等）と完全 id の両方可。
 * @param permissionMode 既知 4 値のみ採用。"default" も明示して渡す — Claude Code 2.1.27x から
 *   フラグ無しの既定はアカウント設定しだいでオートモードになり得るため、利用者が「確認モード」を
 *   選んだ意図（承認カードを出す）はフラグで固定する。nil（未選択）だけがフラグ無し。
 * @param effort 既知 5 値のみ採用（起動前の工数選択。TUI 未起動のため `/effort` は届かない）。
 */
export function claudeInnerCommand(opts: {
  model?: string | null;
  permissionMode?: string | null;
  effort?: string | null;
  /** PR / MR からの worktree 起動（`--worktree`, worktree-from-pr）。不正値は付けない。 */
  worktree?: string | null;
}): string {
  let cmd = DEFAULT_INNER_COMMAND;
  if (opts.model && CODEX_MODEL_SAFE.test(opts.model)) cmd += ` --model ${opts.model}`;
  const worktree = claudeWorktreeArgument(opts.worktree);
  if (worktree !== null) cmd += ` --worktree ${shellSingleQuote(worktree)}`;
  if (opts.permissionMode && CLAUDE_PERMISSION_MODES.has(opts.permissionMode)) {
    cmd += ` --permission-mode ${opts.permissionMode}`;
  }
  if (opts.effort && CLAUDE_EFFORT_LEVELS.has(opts.effort)) cmd += ` --effort ${opts.effort}`;
  return cmd;
}

/**
 * codex 新規起動の inner コマンドを組み立てる（codex-input）。
 * 承認は App Server の JSON-RPC で処理する。ここでは TUI 単体起動用のsandboxとモデルを組み立てる。
 * @param model 省略/不正文字は無視（既定モデル）。
 * @param sandbox TUI 単体起動では省略時 workspace-write。remote resume ではこの文字列を使わない。
 */
export function codexInnerCommand(opts: { model?: string | null; sandbox?: CodexSandbox | null }): string {
  const sandbox: CodexSandbox = opts.sandbox ?? "workspace-write";
  let cmd = `codex -a never -s ${sandbox}`;
  if (opts.model && CODEX_MODEL_SAFE.test(opts.model)) cmd += ` -m ${opts.model}`;
  return cmd;
}

/** 起動対象エージェント種別（claude=既定 / codex=Codex CLI / agy=Antigravity CLI）。 */
export type LaunchAgent = "claude" | "codex" | "agy";

export { defaultInjectedPath };

/** 起動コマンドを動かすシェル。 */
export interface LaunchShell {
  file: string;
  /** ログインシェルとして動かすか。 */
  login: boolean;
}

/**
 * 起動コマンドを動かすシェルを選ぶ。zsh があればログインシェルで動かす。無いホスト（Linux に多い）は bash、それも無ければ
 * sh にして、ログインシェルにはしない。Debian などの `/etc/profile` は PATH を丸ごと書き換えるので、ログインシェルに
 * すると、渡した PATH も、pane のシェルが利用者の設定から読み終えた PATH も消える。
 */
export function resolveLaunchShell(searchPath: string = conversationPath(), zsh = "/bin/zsh"): LaunchShell {
  if (findCommand(path.basename(zsh), path.dirname(zsh)) !== null) return { file: zsh, login: true };
  return { file: findCommand("bash", searchPath) ?? "/bin/sh", login: false };
}

const commandFlag = (shell: LaunchShell): string => shell.login ? "-lc" : "-c";

/** `shell` は herdr の pane で起動コマンドを動かすシェル。tmux は null（claude を直接起動する）。 */
async function probeLaunchClaudeVersion(cwd: string, env: NodeJS.ProcessEnv, shell: LaunchShell | null): Promise<string | null> {
  try {
    // herdr の pane と同じシェルの PATH で claude を解決する。
    const { stdout } = await execFileActiveAsync(shell?.file ?? DEFAULT_INNER_COMMAND,
      shell !== null ? [commandFlag(shell), "exec claude --version"] : ["--version"], {
        cwd, env: shell !== null ? envWithoutTmux(env) : env, timeout: 1_500, hardLimitMs: 2_000,
        maxBuffer: 16 * 1024, killSignal: "SIGKILL",
      });
    return /^([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?) \(Claude Code\)$/iu.exec(stdout.trim())?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * `session_start` を launch へ橋渡しする注入可能な実行子（Swift 版 EngineLauncher と対）。
 * 返値は launch の終了コード（0 = 成功）と、失敗時に error 封筒へ載せる説明。
 */
export type EngineLauncher = (
  cwd: string,
  name: string,
  baseDir: string | null,
  resumeSessionId: string | null,
  /** 新規起動（resume なし）で claude の会話 id を固定する uuid（`--session-id`）。null なら claude 生成。 */
  newSessionId?: string | null,
  /** Claude の表示名（`claude --name`。会話名を付けた新規起動のみ, lazy-session）。null なら付与しない。 */
  title?: string | null,
  /** Codex 新規threadのApp Server設定（Claude/resumeでは無視）と、Claude/Agy 起動の追加設定。 */
  launchOptions?: {
    model?: string | null;
    /** Agy: 開いた直後に切り替えるモード（ACP の modeId）。 */
    agyMode?: string | null;
    /** Agy: 開いた直後に切り替える工数（ACP の thought_level）。 */
    agyEffort?: string | null;
    codexModel?: string | null;
    tailiiBot?: TailiiBotLaunch;
    codexSandbox?: CodexSandbox | null;
    codexReasoningSummary?: CodexReasoningSummary;
    codexStartId?: string;
    codexRecoverThreadId?: string;
    startCodexThread?: (options: CodexThreadStartOptions, recoverThreadId?: string) => Promise<string | null>;
    /** Claude: 起動限定 `--settings` に載せる出力スタイル（output-style）。 */
    outputStyle?: string | null;
    /** Claude: Task/Todo ツールを有効化する env を前置する（todo-tools）。 */
    todoTools?: boolean;
    /**
     * Claude: `--worktree` の PR / MR 参照（worktree-from-pr）。claude は `<repo>/.claude/worktrees/pr-<n>`
     * で会話を始めるため、メタデータの cwd（tail 対象 transcript の slug / ファイル・Git 画面の起点）も
     * その worktree パスで記録する。inner コマンド自体は起動時に `claudeInnerCommand` で組む。
     */
    worktree?: string | null;
    /**
     * 他所で動いている同じ会話を終了させて開き直す（peer-takeover）。`terminate` は起動の直前（herdr なら新しい pane を
     * 作って名前を付けた後）に呼ぶ。false なら起動しない。相手が herdr のタブなら、その herdr セッション・ワークスペースへ。
     */
    takeover?: LaunchTakeover | null;
    /**
     * 起動先の明示（`tailii-host chat new --backend / --herdr-session`）。設定より優先する。開き直しの起動先が先。
     */
    placement?: { backend?: SessionBackendKind; herdrSession?: string } | null;
  },
) => Promise<{ exitCode: number; errorText: string; providerSessionId?: string; errorCode?: typeof CODEX_START_UNCERTAIN | typeof CODEX_TERMINAL_FAILED }>;

/** 開き直しの起動先と、相手を終了させる手順（peer-takeover）。 */
export interface LaunchTakeover {
  /** 相手が herdr のタブなら、その herdr セッションと pane（同じワークスペースに新しいタブを作る）。 */
  herdr: { session: string; paneId: string } | null;
  /** 相手を終了させ、終わったのを確かめる。false なら起動しない。 */
  terminate: (cwd?: string) => Promise<boolean>;
}

/** makeSessionLauncher が必要とする共有App Serverの最小境界。 */
export interface CodexAppServerRuntime {
  readonly remoteEndpoint: string;
  prepareThreadResume(threadId: string, cwd: string): Promise<string | null>;
  startThread(options: CodexThreadStartOptions): Promise<string>;
  hasBootstrapThread?(threadId: string): boolean;
}

/** シェル single-quote で安全に包む（内部の `'` は `'\''` へ）。tmux new に渡す inner コマンド用。 */
export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** 子プロセス実行の注入点（テストは実 tmux を起動しないモックを注入する）。 */
export type ProcessRunner = (
  executable: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<{ exitCode: number; stdout: string; stderr?: string }>;

function defaultProcessRunner(herdrPath: string = defaultHerdrPath()): ProcessRunner {
  const cli = (executable: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }, timeout?: number): Promise<HerdrCommandResult> =>
    new Promise((resolve, reject) => {
      execFileActive(
        executable,
        args,
        { cwd: options.cwd, env: options.env, maxBuffer: 16 * 1024 * 1024, timeout },
        (error, stdout, stderr) => {
          if (error && typeof (error as NodeJS.ErrnoException).code === "string") {
            reject(error);
            return;
          }
          resolve({ exitCode: herdrExitCode(error), stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  return (executable, args, options) => {
    if (executable !== herdrPath || args[0] !== "--session" || args[1] === undefined) {
      return cli(executable, args, options);
    }
    const sessionName = args[1];
    return socketHerdrCommandRunner(
      (commandArgs, remainingMs) => cli(executable, ["--session", sessionName, ...commandArgs], options, remainingMs),
      { sessionName, timeoutMs: HERDR_TIMEOUT_MS, env: options.env },
    )(args.slice(2));
  };
}

/** launch サブコマンドのエントリポイント（`--dir <path> --session <name>`）。 */
export async function runLaunchCommand(args: string[]): Promise<number> {
  let dirArg: string | null = null;
  let sessionArg: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--dir" && i + 1 < args.length) {
      dirArg = args[i + 1]!;
      i += 1;
    } else if (args[i] === "--session" && i + 1 < args.length) {
      sessionArg = args[i + 1]!;
      i += 1;
    }
  }
  if (!dirArg) {
    process.stderr.write("tailii launch: --dir <path> が必要です\n");
    return 2;
  }
  if (!sessionArg) {
    process.stderr.write("tailii launch: --session <name> が必要です\n");
    return 2;
  }
  return launchCore({
    dir: dirArg,
    session: sessionArg,
    baseDir: null,
    binaryPath: currentBinaryPath(),
    tmuxPath: defaultTmuxPath(),
    // エージェント側の優先度の固定（agent-priority）。engine を通らないこの経路でも同じに揃える。
    innerCommand: `${agentClampShellPrefix()}${DEFAULT_INNER_COMMAND}`,
    probeClaudeVersionOnLaunch: true,
    path: conversationPath(),
    store: new SessionMetadataStore(),
    now: () => Math.floor(Date.now() / 1000),
    errorSink: (message) => process.stderr.write(message),
    backend: resolveSessionBackendKind(),
    herdrSession: resolveHerdrSessionName(),
  });
}

/**
 * `session_start` を `launchCore` へ橋渡しする EngineLauncher を組み立てる。
 * `store` は TmuxSessionManager と同一インスタンスを渡すこと（起動直後の一覧に cwd が反映されるように）。
 */
export function makeSessionLauncher(options: {
  store?: SessionMetadataStore;
  tailiiBotStore?: TailiiBotStore;
  innerCommand?: string | null;
  /** 複数の引数を持つ場合に、host が組み立てた既定の claude コマンドであることを示す。 */
  probeClaudeVersionOnLaunch?: boolean;
  tmuxPath?: string | null;
  runner?: ProcessRunner;
  codexAppServer?: CodexAppServerRuntime;
  /** agy 会話を Hub 経由で開いて providerSessionId を返すコールバック（agent="agy" 用）。 */
  openAgySession?: (
    session: string,
    cwd: string,
    providerSessionId: string | null,
    model?: string | null,
    mode?: string | null,
    effort?: string | null,
  ) => Promise<string>;
  /** 起動対象エージェント（既定 claude）。codex / agy は claude 固有処理を行わない。 */
  agent?: LaunchAgent;
  /**
   * 新規セッションの端末バックエンド（既定 tmux。テスト決定性のためここでは設定ファイルを読まない）。
   * 関数を渡すと launch 毎に解決する（engine は resolveSessionBackendKind を渡し、
   * アプリの backend_set が engine 再起動なしで次の起動から反映される）。
   */
  backend?: SessionBackendKind | (() => SessionBackendKind);
  /**
   * herdr backend で新しい会話を入れる herdr セッション名（herdr-session-setting。既定は herdr の `default`）。
   * 関数を渡すと launch 毎に解決する（engine は resolveHerdrSessionName を渡す）。
   */
  herdrSession?: string | (() => string);
  herdrPath?: string | null;
  /** `~/.claude/projects` の場所（deleted-worktree-resume の transcript 移設用）。テスト注入用。 */
  claudeProjectsDir?: string;
  /**
   * エージェントの CLI を utility の優先度に固定する argv 接頭辞（agent-priority）。テスト注入用。
   * 省略時は起動のたびに `agentClampArgv()`（macOS で taskpolicy があり `TAILII_AGENT_CLAMP=off` でなければ
   * `/usr/sbin/taskpolicy -c utility`、それ以外は空 = 今までと同じコマンド）。
   */
  agentClamp?: readonly string[];
} = {}): EngineLauncher {
  const store = options.store ?? new SessionMetadataStore();
  const botStore = options.tailiiBotStore ?? tailiiBots;
  const agent: LaunchAgent = options.agent ?? "claude";
  const inner =
    options.innerCommand ?? (agent === "codex" ? DEFAULT_CODEX_COMMAND : DEFAULT_INNER_COMMAND);
  const backendOption = options.backend ?? "tmux";
  const binary = currentBinaryPath();
  const codexAppServer =
    agent === "codex" ? (options.codexAppServer ?? new CodexAppServerManager({ tailiiBotStore: botStore })) : null;
  return async (cwd, name, baseDir, resumeSessionId, newSessionId, title, launchOptions) => {
    let errorText = "";
    const herdr = options.herdrPath ?? defaultHerdrPath();
    const runner = options.runner ?? defaultProcessRunner(herdr);
    const backend = launchOptions?.takeover?.herdr != null
      ? "herdr"
      : launchOptions?.placement?.backend ?? (typeof backendOption === "function" ? backendOption() : backendOption);
    const selectedHerdrSession = launchOptions?.takeover?.herdr?.session ?? launchOptions?.placement?.herdrSession ??
      (typeof options.herdrSession === "function" ? options.herdrSession() : options.herdrSession ?? HERDR_DEFAULT_SESSION);
    // resume 先の worktree が削除済みなら repo ルートへフォールバック（deleted-worktree-resume）。
    // session_start(resume) と session_reattach の両経路がこの閉包を通る。
    if (agent !== "agy" && resumeSessionId !== null && resumeSessionId !== undefined) {
      const rescued = rescueMissingWorktreeCwd({
        cwd,
        claudeSessionId: agent === "claude" ? resumeSessionId : null,
        ...(options.claudeProjectsDir !== undefined
          ? { projectsDir: options.claudeProjectsDir }
          : {}),
      });
      if (rescued !== null) cwd = rescued;
      // 会話中に作業フォルダが移った会話は、会話ログが今いるフォルダで resume する（session-workdir-change）。
      if (agent === "claude") {
        const relocated = relocatedResumeCwd({
          cwd,
          claudeSessionId: resumeSessionId,
          ...(options.claudeProjectsDir !== undefined ? { projectsDir: options.claudeProjectsDir } : {}),
        });
        if (relocated !== null) cwd = relocated;
      }
    }
    // resume: claude は `<inner> --resume <id>`。resume でない新規起動は
    // `<inner> --session-id <uuid>` で会話 id を固定し、host が tail 対象 jsonl を
    // 事前に確定できるようにする（同一 cwd の別会話ログの流入を防ぐ）。会話名を付けた
    // 新規起動は `--name '<title>'`（/resume ピッカー等に出る表示名, lazy-session）を添える。
    // codex はこれらの制御を持たないため従来どおり素の inner（resume 指定も本スライスでは無視）。
    let effectiveInner: string;
    let effectiveProviderSessionId: string | null =
      agent === "claude" ? (resumeSessionId ?? newSessionId ?? null) : resumeSessionId;
    let effectiveCwd = cwd;
    let effectiveBaseDir = baseDir;
    let recordCwd: string | null = null;
    if (agent === "agy") {
      const resolved = resolveWorkdir(cwd, baseDir, (message) => {
        errorText += message;
      });
      if (resolved === null) return { exitCode: 1, errorText };
      if (options.openAgySession === undefined) {
        return { exitCode: 1, errorText: "Agy session opener が構成されていません。" };
      }
      let providerSessionId: string;
      try {
        providerSessionId = await options.openAgySession(
          name,
          resolved,
          resumeSessionId ?? null,
          launchOptions?.model ?? null,
          launchOptions?.agyMode ?? null,
          launchOptions?.agyEffort ?? null,
        );
      } catch (error) {
        return { exitCode: 1, errorText: `Agy 起動失敗: ${String(error)}` };
      }
      try {
        store.put({
          name,
          cwd: resolved,
          createdAt: Math.floor(Date.now() / 1000),
          agent: "agy",
          ...(providerSessionId ? { providerSessionId } : {}),
        });
      } catch (error) {
        return { exitCode: 1, errorText: `tailii launch: メタデータ保存失敗: ${String(error)}\n` };
      }
      return {
        exitCode: 0,
        errorText: "",
        ...(providerSessionId ? { providerSessionId } : {}),
      };
    }
    let prepareClaudeBot: (() => ClaudeBotSnapshot | undefined) | undefined;
    let createdClaudeBotLink: string | undefined;
    let claudeProcessLaunched = false;
    let codexStart: ReturnType<SessionMetadataStore["beginCodexThreadStart"]> = null;
    // エージェント側の優先度の固定（agent-priority）。pane のサーバではなく、pane で起動するコマンドの側に
    // 付ける（サーバがどの優先度で動いていても、エージェントとその子だけが utility に留まる）。
    const agentClamp = options.agentClamp ?? agentClampArgv();
    if (agent === "claude") {
      // 判定するのは利用者の起動コマンドだけ。host が引用して足すタイトル等はシェル構文ではない。
      const clampedInner = withAgentClampShellCommand(inner, agentClamp);
      if (resumeSessionId) {
        effectiveInner = `${clampedInner} --resume ${resumeSessionId}`;
      } else if (newSessionId) {
        effectiveInner = `${clampedInner} --session-id ${newSessionId}`;
        if (title) effectiveInner += ` --name ${shellSingleQuote(title)}`;
      } else {
        effectiveInner = clampedInner;
      }
      // カスタム inner が環境変数代入で始まる場合も、接頭辞は代入の後ろ・コマンド名の直前に置く。
      // taskpolicy は claude を exec するので、pane の前面プロセス・pid・コマンド行は付けないときと同じに
      // 見える（シェルを 1 段挟む形にはしない: 前面がシェル名になると「エージェント終了」と誤判定される）。
      effectiveInner =
        `${CLAUDE_RESUME_THRESHOLD_ENV} ${effectiveInner}`;
      // Task/Todo ツール有効化 env（todo-tools）と、engine 環境の ANTHROPIC_DEFAULT_MODEL の引き継ぎ
      // （default-model。model フラグ付き起動では付けない）。
      const envPrefix = claudeLaunchEnvPrefix({
        todoTools: launchOptions?.todoTools === true,
        defaultModel: process.env["ANTHROPIC_DEFAULT_MODEL"] ?? null,
        hasModelFlag: inner.includes(" --model "),
      });
      if (envPrefix.length > 0) effectiveInner = `${envPrefix} ${effectiveInner}`;
      if (effectiveProviderSessionId !== null) {
        const sessionId = effectiveProviderSessionId;
        prepareClaudeBot = () => {
          const bot = launchOptions?.tailiiBot;
          if (bot && !resumeSessionId) {
            botStore.linkConversation({ ...bot, sessionId });
            createdClaudeBotLink = sessionId;
          }
          return captureClaudeBotSnapshot(sessionId, "claude", botStore);
        };
      }
      // `--worktree` 起動（worktree-from-pr）: claude は `<repo>/.claude/worktrees/pr-<n>` で会話を始め、
      // transcript もその slug 配下に書く。メタデータの cwd をそこへ揃えないと tail が永久に空になる。
      if (resumeSessionId === null || resumeSessionId === undefined) {
        const worktreeCwd = await claudeWorktreeRecordCwd(cwd, baseDir, launchOptions?.worktree ?? null, runner);
        if (worktreeCwd !== null) recordCwd = worktreeCwd;
      }
    } else {
      if (codexAppServer === null) {
        return { exitCode: 1, errorText: "Codex App Server が構成されていません。" };
      }
      // App Serverのthread/startには絶対cwdが必要。launchCoreと同じ規則で先に解決する。
      const resolved = resolveWorkdir(cwd, baseDir, (message) => {
        errorText += message;
      });
      if (resolved === null) return { exitCode: 1, errorText };
      effectiveCwd = resolved;
      effectiveBaseDir = null;
      let resumedWorktreeCwd: string | null = null;
      try {
        if (resumeSessionId !== null) {
          // 一覧や hub は先に cwd を戻すことがあるため、App Server の現在値から判断する。
          resumedWorktreeCwd = await codexAppServer.prepareThreadResume(resumeSessionId, resolved);
          effectiveProviderSessionId = resumeSessionId;
        } else {
          const bot = launchOptions?.tailiiBot;
          const link = bot ? { ...bot, sessionId: "", token: randomBytes(32).toString("hex") } : undefined;
          const snapshot = link ? botStore.captureSnapshot(link, () => botCommandPrompt(link, botStore, true)) : undefined;
          const threadOptions: CodexThreadStartOptions = {
            cwd: resolved,
            model:
              launchOptions?.codexModel && CODEX_MODEL_SAFE.test(launchOptions.codexModel)
                ? launchOptions.codexModel
                : null,
            sandbox: launchOptions?.codexSandbox ?? null,
            ...(launchOptions?.codexReasoningSummary !== undefined ? { reasoningSummary: launchOptions.codexReasoningSummary } : {}),
            developerInstructions: snapshot?.prompt,
          };
          const fingerprint = createHash("sha256").update(JSON.stringify([
            resolved, threadOptions.model, threadOptions.sandbox, threadOptions.reasoningSummary,
            backend, selectedHerdrSession, title, bot,
          ])).digest("hex");
          codexStart = store.beginCodexThreadStart(name, launchOptions?.codexStartId ?? name, fingerprint, resolved,
            launchOptions?.codexRecoverThreadId);
          if (codexStart === null) {
            return { exitCode: 1, errorCode: CODEX_START_UNCERTAIN, errorText: CODEX_START_UNCERTAIN_MESSAGE };
          }
          if (codexStart.threadId !== undefined) {
            // 確定した ID だけを回復する。初回の発話前は通常の resume ができないため、作成元接続も必要。
            effectiveProviderSessionId = codexStart.threadId;
            const existingMeta = store.get(name);
            const sameBot = !bot || botStore.conversation(effectiveProviderSessionId)?.botId === bot.botId;
            const sameRuntime = existingMeta === null ||
              (existingMeta.agent === "codex" && existingMeta.providerSessionId === effectiveProviderSessionId && existingMeta.cwd === resolved);
            if (!sameBot || !sameRuntime) throw new Error("Codex の作成時の設定を照合できません。");
            const confirmed = await launchOptions?.startCodexThread?.(threadOptions, effectiveProviderSessionId);
            const available = confirmed === effectiveProviderSessionId ||
              (confirmed == null && codexAppServer.hasBootstrapThread?.(effectiveProviderSessionId) === true);
            if (!available) {
              throw new Error("Codex の作成元接続がありません。");
            }
          } else {
            effectiveProviderSessionId = await launchOptions?.startCodexThread?.(threadOptions) ??
              await codexAppServer.startThread(threadOptions);
            codexStart.confirm(effectiveProviderSessionId);
            if (link && snapshot) {
              botStore.linkConversation({ ...link, sessionId: effectiveProviderSessionId, snapshotVersion: snapshot.version }, link.token);
            }
          }
        }
      } catch (error) {
        try {
          if (resumeSessionId === null && effectiveProviderSessionId !== null) {
            return { exitCode: 1, errorCode: CODEX_TERMINAL_FAILED, providerSessionId: effectiveProviderSessionId,
              errorText: codexTerminalFailedMessage(effectiveProviderSessionId) };
          }
          if (error instanceof CodexThreadStartUncertainError) {
            return { exitCode: 1, errorCode: CODEX_START_UNCERTAIN, errorText: CODEX_START_UNCERTAIN_MESSAGE };
          }
          try { codexStart?.reject(); } catch { /* 印を残し、次の起動も安全側で止める。 */ }
          return { exitCode: 1, errorText: `Codex App Server 起動失敗: ${String(error)}` };
        } finally {
          codexStart?.release();
        }
      }
      const selectedInner =
        launchOptions?.codexModel !== undefined || launchOptions?.codexSandbox !== undefined
          ? codexInnerCommand({
              model: launchOptions.codexModel ?? null,
              sandbox: launchOptions.codexSandbox ?? null,
            })
          : inner;
      effectiveInner = codexRemoteResumeCommand(
        selectedInner,
        effectiveProviderSessionId,
        codexAppServer.remoteEndpoint,
        agentClamp,
        resumedWorktreeCwd,
      );
    }
    const coreOptions: Parameters<typeof launchCore>[0] = {
      dir: effectiveCwd,
      session: name,
      baseDir: effectiveBaseDir,
      binaryPath: binary,
      tmuxPath: options.tmuxPath ?? defaultTmuxPath(),
      // 開き直しで相手が herdr のタブなら、設定に関係なくその herdr セッションへ（同じ場所で続ける）。
      backend,
      herdrSession: selectedHerdrSession,
      ...(launchOptions?.takeover != null
        ? {
            beforeRun: launchOptions.takeover.terminate,
            ...(launchOptions.takeover.herdr !== null ? { herdrPlacementPaneId: launchOptions.takeover.herdr.paneId } : {}),
          }
        : {}),
      herdrPath: herdr,
      innerCommand: effectiveInner,
      probeClaudeVersionOnLaunch: agent === "claude" && options.runner === undefined &&
        (inner === DEFAULT_INNER_COMMAND || options.probeClaudeVersionOnLaunch === true),
      outputStyle: launchOptions?.outputStyle ?? null,
      prepareClaudeBot,
      tailiiBotStore: botStore,
      requireNewTerminal: !resumeSessionId && (agent === "codex" || launchOptions?.tailiiBot !== undefined),
      onClaudeProcessLaunched: (snapshot) => {
        claudeProcessLaunched = true;
        if (effectiveProviderSessionId !== null && snapshot !== undefined) {
          botStore.recordSnapshot(effectiveProviderSessionId, snapshot.token, snapshot.version, "claude");
        }
      },
      recordCwd,
      path: conversationPath(),
      store,
      now: () => Math.floor(Date.now() / 1000),
      errorSink: (message) => {
        errorText += message;
      },
      runner,
      agent,
      resumeSessionId,
      // resume は同一会話 id の jsonl に書き続ける（engine の tail 束縛と同じ前提）ため、
      // resume 起動でも実効会話 id を権威記録し、以後の reattach で厳密束縛できるようにする。
      claudeSessionId: agent === "claude" ? (resumeSessionId ?? newSessionId ?? null) : null,
      providerSessionId: effectiveProviderSessionId,
      displayTitle: title ?? null,
    };
    let exitCode: number;
    try {
      exitCode = await launchCore(coreOptions);
    } catch (error) {
      if (agent === "codex" && resumeSessionId === null && effectiveProviderSessionId !== null) {
        return { exitCode: 1, errorCode: CODEX_TERMINAL_FAILED, providerSessionId: effectiveProviderSessionId,
          errorText: codexTerminalFailedMessage(effectiveProviderSessionId) };
      }
      throw error;
    } finally {
      codexStart?.release();
      if (!claudeProcessLaunched && createdClaudeBotLink) botStore.forgetConversation(createdClaudeBotLink);
    }
    // `--worktree` 起動の事後検証（worktree-from-pr）: claude が worktree を作れなかった（PR 不在 / origin 無し /
    // fetch 失敗）ときは起動 dir に留まるため、記録した worktree パスが現れなければ起動 dir へ書き戻す
    // （実在しない cwd を刻んだまま tail が永久に空になるのを防ぐ）。
    if (exitCode === 0 && recordCwd !== null) {
      const launchDir = resolveWorkdir(effectiveCwd, effectiveBaseDir, () => {}) ?? effectiveCwd;
      void reconcileWorktreeRecordCwd(store, name, recordCwd, launchDir, (message) => {
        process.stderr.write(`[tailii-host launch] ${message}\n`);
      });
    }
    return {
      exitCode,
      errorText,
      ...(effectiveProviderSessionId !== null
        ? { providerSessionId: effectiveProviderSessionId }
        : {}),
    };
  };
}

/** worktree ディレクトリの出現を待つ上限と間隔（fetch + checkout に十分な窓）。 */
const WORKTREE_APPEAR_TIMEOUT_MS = 45_000;
const WORKTREE_APPEAR_POLL_MS = 2_000;

/**
 * 記録した worktree パスが現れなければメタデータの cwd を起動 dir へ戻す（worktree-from-pr）。
 * 現れたら何もしない。`sleeper` はテスト注入用。
 */
export async function reconcileWorktreeRecordCwd(
  store: SessionMetadataStore,
  session: string,
  worktreeCwd: string,
  launchDir: string,
  log: (message: string) => void,
  sleeper: (ms: number) => Promise<void> = sleep,
  exists: (dir: string) => boolean = (dir) => fs.existsSync(dir),
  timeoutMs: number = WORKTREE_APPEAR_TIMEOUT_MS,
  pollMs: number = WORKTREE_APPEAR_POLL_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (exists(worktreeCwd)) return true;
    if (Date.now() >= deadline) break;
    await sleeper(pollMs);
  }
  const meta = store.get(session);
  if (meta === null || meta.cwd !== worktreeCwd) return false;
  try {
    store.put({ ...meta, cwd: launchDir });
    log(`worktree ${worktreeCwd} が現れないため cwd を起動 dir へ戻しました session=${session}`);
  } catch (error) {
    log(`worktree cwd の書き戻し失敗 session=${session}: ${String(error)}`);
  }
  return false;
}

/** Codex TUIを共有App Serverの同一threadへ接続する安全なresumeコマンド。 */
export function codexRemoteResumeCommand(
  _innerCommand: string,
  sessionId: string,
  remoteEndpoint: string,
  /** エージェントを utility の優先度に固定する argv 接頭辞（agent-priority）。空なら付けない。 */
  agentClamp: readonly string[] = agentClampArgv(),
  /** 削除済み worktree を救済した thread にだけ、TUI の再開先を明示する。 */
  resumedWorktreeCwd: string | null = null,
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("invalid Codex session ID");
  if (!/^unix:\/\/[A-Za-z0-9_./-]*$/.test(remoteEndpoint)) {
    throw new Error("invalid Codex App Server endpoint");
  }
  // model/sandbox/approval は thread/start/thread/resume の App Server 側を権威にする。
  // TUI の resume 引数で `-a never` 等を再指定すると native approval 設定を上書きするため、
  // remote TUI は同一 thread の表示クライアントとして必要最小限の引数だけで接続する。
  // thread/start 直後は最初の user turn まで TUI の thread/resume が成立しない（旧版は
  // `no rollout found`、0.153.4+ の paginated thread は `list_turns is not supported yet`）。
  // 0.153.4+ は hub の thread/read を契機に turn より前でも session_meta だけの rollout を書くため、
  // ファイルの存在ではなく最初の turn 記録（event_msg `task_started`。tailer の処理中判定と同じ
  // マーカー）が書かれるまで pane を生かしたまま待ち、その後に TUI を同じ thread へ接続する。
  // 実行中 turn への attach は問題なく、進行中の出力もそのまま描画される（0.153.4 実測）。
  // シェル変数を使わないのは、herdr の起動用のシェル / tmux の `sh -c` どちらでも
  // 外側の展開に依存しないため。
  // 待機マーカーは task_started（event_msg）と turn_context（response 直前の文脈記録）のどちらか。
  // 記録種別の位置（`"type":"…"`）に固定し、session_meta の指示文など本文中に同じ語が現れても
  // 誤発火しないようにする（rollout は compact JSON。コロン後の空白は許容）。
  // 版によって記録名が変わっても、下の再試行ループが bootstrap 失敗を吸収する。
  // 再試行するたびに TUI 自体を utility で起動する。rollout 待機と再試行を制御するシェルは包まない。
  const clamp = agentClampShellPrefix(agentClamp);
  const sessionsRoot = '"${CODEX_HOME:-$HOME/.codex}/sessions"';
  const waitForFirstTurn =
    `while ! find ${sessionsRoot} -type f -name '*${sessionId}*.jsonl'` +
    ` -exec grep -Eq -e '"type": ?"task_started"' -e '"type": ?"turn_context"' {} \\; -print -quit 2>/dev/null` +
    " | grep -q .; do sleep 0.2; done";
  // TUI の bootstrap 失敗（起動 15 秒未満の非 0 終了）はやり直す: 20 回までは 2 秒間隔、その後は
  // 15 秒間隔で pane が生きている限り続ける。App Server の判定文言や rollout の記録名が版で
  // 変わっても、TUI が一度失敗しただけで pane ごと消える（pane not found 連打・ライブビュー消失）
  // 事態にしない。長時間動いた後の終了（利用者操作・kill）は再試行しない。exec せず shell を
  // 親に残すのはこのループのため。
  // 表示用 TUI が更新確認で止まると App Server の作業は進んでもライブビューを取得できない。
  // この起動だけ更新確認を無効にし、利用者の config.toml や通常の Codex 起動は変えない。
  const cd = resumedWorktreeCwd === null ? "" : ` --cd ${shellSingleQuote(resumedWorktreeCwd)}`;
  const resume = `${clamp}codex resume --remote ${remoteEndpoint} --no-alt-screen -c check_for_update_on_startup=false${cd} ${sessionId}`;
  const retryBootstrap =
    `n=0; while :; do s=$(date +%s); ${resume}; rc=$?;` +
    " if [ $rc -ne 0 ] && [ $(( $(date +%s) - s )) -lt 15 ];" +
    " then n=$((n+1)); if [ $n -le 20 ]; then sleep 2; else sleep 15; fi; continue; fi; exit $rc; done";
  return `${waitForFirstTurn}; ${retryBootstrap}`;
}

export const RESUME_NAME_CONFLICT = "同じ名前で別の会話が開いています。会話一覧から開き直してください。";

export function resumeNameConflict(
  existing: Pick<SessionMeta, "agent" | "providerSessionId" | "claudeSessionId"> | null,
  agent: LaunchAgent,
  resumeSessionId: string | null | undefined,
): boolean {
  if (existing === null || resumeSessionId == null) return false;
  const currentId = existing.providerSessionId ?? existing.claudeSessionId;
  return (existing.agent ?? "claude") !== agent || (currentId !== undefined && currentId !== resumeSessionId);
}

/**
 * launch の純ロジック（プロセス起動とパス類を注入できるためテスト可能）。
 * 1. cwd 解決 + base 配下限定自動作成 → 2. フォルダ事前信頼 → 3. `--settings` へ承認フックを合成 →
 * 4. 死んだ同名セッション掃除 → 5. tmux デタッチ起動 → 6. cwd 権威記録。
 */
export async function launchCore(options: {
  dir: string;
  session: string;
  baseDir: string | null;
  binaryPath: string;
  tmuxPath: string;
  innerCommand: string;
  path: string;
  store: SessionMetadataStore;
  now: () => number;
  errorSink: (message: string) => void;
  runner?: ProcessRunner;
  /** 新規セッションの端末バックエンド（既定 tmux）。 */
  backend?: SessionBackendKind;
  /** 新しい会話を入れる herdr セッション名（backend=herdr のときのみ使用。既定は herdr の `default`）。 */
  herdrSession?: string;
  /**
   * 起動の直前に呼ぶ（peer-takeover の相手の終了）。herdr は新しい pane を作って名前を付けた後、tmux は起動の前。
   * false なら起動しない（作った pane は閉じる）。
   */
  beforeRun?: (cwd: string) => Promise<boolean>;
  /** herdr: この pane と同じワークスペースに新しいタブを作る（peer-takeover の相手のタブ）。 */
  herdrPlacementPaneId?: string;
  /** herdr セッションのソケットのファイルがあるか（テスト注入用。既定は実ファイル）。 */
  herdrSocketExists?: (herdrSession: string) => boolean;
  /** herdr 実行ファイルの絶対パス（backend=herdr のときのみ使用）。 */
  herdrPath?: string | null;
  /** detached プロセス起動の注入点（herdr セッションサーバーの起動用）。 */
  spawnDetached?: (executable: string, args: string[]) => void;
  /** herdr ensure のポーリング待機 ms（テストは 0 に差し替え可能）。 */
  ensurePollMs?: number;
  /** herdr の長い起動コマンドを書き出す一時スクリプトの置き場（テスト注入用。既定 ~/.tailii/run）。 */
  herdrLaunchScriptDir?: string;
  /** 起動対象エージェント（既定 claude）。codex は claude 固有の事前信頼/フック注入を行わない。 */
  agent?: LaunchAgent;
  /** 同名の端末を再利用できる会話 ID。resume のときだけ指定する。 */
  resumeSessionId?: string | null;
  /** host が `--session-id` で固定した Claude 会話 id。新規 claude 起動だけに記録する。 */
  claudeSessionId?: string | null;
  /** provider 共通の論理会話 ID（Claude UUID / Codex thread ID）。 */
  providerSessionId?: string | null;
  /** 会話の表示タイトル（session-title）。herdr 起動時のタブラベルに使う（未命名は session 名）。 */
  displayTitle?: string | null;
  /** `~/.claude.json`（事前信頼記録）の場所。テスト注入用。省略時は実ホーム。 */
  claudeJsonPath?: string;
  /** フックのグローバル無効化マーカーの場所。テスト注入用（実マシンのマーカーに左右されない密閉性）。 */
  hookGlobalMarkerPath?: string;
  /** claude 起動限定の出力スタイル（`--settings '{"outputStyle":…}'`, output-style）。null は付けない。 */
  outputStyle?: string | null;
  tailiiBotStore?: TailiiBotStore;
  prepareClaudeBot?: () => ClaudeBotSnapshot | undefined;
  onClaudeProcessLaunched?: (snapshot: ClaudeBotSnapshot | undefined) => void;
  /** 新規 bot 会話には別の会話の端末を使わない。 */
  requireNewTerminal?: boolean;
  /**
   * メタデータへ記録する cwd（省略時は起動 dir）。`claude --worktree` は起動 dir とは別の worktree で
   * 会話を始めるため、transcript slug / 画面の起点をそちらに揃える（worktree-from-pr）。
   */
  recordCwd?: string | null;
  /**
   * host が起動した claude の版（hub が transcript で観測した最新の値。StopFailure hook の出し分け, push v1）。
   * テスト注入用。既定は `~/.tailii/host/claude-version.json` を読む（同期の読み込み 1 回）。
   */
  claudeVersion?: () => string | null;
  /** 既定の claude コマンドでは今回起動する版を確認し、未対応版に Interrupt を渡さない。 */
  probeClaudeVersionOnLaunch?: boolean;
  /** 起動コマンドを動かすシェル（テスト注入用。既定はこのホストにあるもの）。 */
  launchShell?: LaunchShell;
  platform?: NodeJS.Platform;
}): Promise<number> {
  const { session, binaryPath, tmuxPath, store, now, errorSink } = options;
  const shell = options.launchShell ?? resolveLaunchShell(options.path);
  const agent: LaunchAgent = options.agent ?? "claude";
  const runner = options.runner ?? defaultProcessRunner(options.herdrPath ?? defaultHerdrPath());
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: options.path };

  // --- 1. cwd 解決 + base 配下限定自動作成 ---
  const dir = resolveWorkdir(options.dir, options.baseDir, errorSink);
  if (dir === null) return 1;

  // エージェント別の起動前準備。
  // claude: 「フォルダを信頼しますか?」の事前回避（~/.claude.json）と settings.json フック注入。
  // codex: Claude 固有処理は行わない。App Server が承認要求を JSON-RPC で配信するため、
  //        旧版 Tailii の Codex hook を除去し、プロジェクト信頼だけを起動引数で付与する。
  let snapshot: ClaudeBotSnapshot | undefined;
  /** 今回 Claude をフック付きで起動したか（起動しなかった = 既存の pane の再利用では未定, review-cards 15.2）。 */
  let launchedClaudeHooks: boolean | undefined;
  const onProcessLaunched = (): void => {
    if (agent !== "claude") return;
    try {
      options.onClaudeProcessLaunched?.(snapshot);
    } catch (error) {
      errorSink(`tailii launch: bot の指示の版を保存できませんでした: ${(error as NodeJS.ErrnoException).code ?? "error"}\n`);
    }
  };
  let prepareCommand = async (): Promise<string> => options.innerCommand;
  if (agent === "codex") {
    // App Server の native approval と二重化しないよう、旧版が追加した hook だけを消す。
    // 併せて `-c` で信頼を事前付与しトラストダイアログを回避（config.toml は書き換えない）。
    try {
      removeCodexHookSettings({ dir, binaryPath });
    } catch (error) {
      errorSink(`tailii launch: 旧 Codex hook の除去失敗: ${String(error)}\n`);
      return 1;
    }
    // App Server thread/start が cwd/permission を構造化設定する。remote TUI は表示購読者なので、
    // CLI 側の trust/approval override を重ねず thread 設定をそのまま使う。
  } else {
    // --- 1.5. claude の初回「フォルダを信頼しますか?」プロンプトを事前回避する ---
    preTrustFolder(dir, options.claudeJsonPath);

    prepareCommand = async () => {
      let innerCommand = `TAILII_CONVERSATION=${shellSingleQuote(session)} ${options.innerCommand}`;
      snapshot = options.prepareClaudeBot?.();
      if (snapshot !== undefined && options.claudeSessionId) {
        const snapshotFile = saveClaudeBotSnapshot(options.claudeSessionId, snapshot, options.tailiiBotStore);
        innerCommand += ` --append-system-prompt-file ${shellSingleQuote(snapshotFile)} --system-prompt-snapshot off`;
      }
      const botToken = snapshot?.token;
      // --- 2. 承認フックを settings.json へは書かず、この起動限定で `--settings` 経由で渡す ---
      //   （settings.json に書くと同 dir の「tailii 非経由の通常 claude 起動」もフックを拾い、
      //     承認ブローカー不在で全ツールがハングするため。2026-07-07 ユーザー指摘の根治）
      const hookOptions = {
        dir,
        binaryPath,
        session,
        ...(options.hookGlobalMarkerPath !== undefined && {
          globalMarkerPath: options.hookGlobalMarkerPath,
        }),
        claudeVersion: (options.claudeVersion ?? (() => readObservedClaudeVersion()))(),
      };
      let hookSettings = claudeHookLaunchSettings({ ...hookOptions, interruptClaudeVersion: options.claudeVersion === undefined
        ? null : hookOptions.claudeVersion });
      launchedClaudeHooks = hookSettings !== null;
      if (hookSettings !== null && options.claudeVersion === undefined && options.probeClaudeVersionOnLaunch === true) {
        const interruptClaudeVersion = await probeLaunchClaudeVersion(dir, env, options.backend === "herdr" ? shell : null);
        if (interruptClaudeVersion !== null) {
          hookSettings = claudeHookLaunchSettings({ ...hookOptions, interruptClaudeVersion });
        }
      }
      // shellのenvだけではsettings.jsonで上書きされるため、自動更新停止も起動限定設定へ合成する。
      // フック無効時も有効。出力スタイル・他のenvは保ち、設定ファイルへは書かない。
      // 全画面表示の幅の広い表は、2.1.354 から右側が「…」で切れ、マウスで横に送って読む形になった。画面を写す
      // ライブ表示と設問の直前の本文では送れないので、以前どおりセルの中で折り返させる（実測 2.1.358）。
      // Remote Control の起動時確認で最初の本文が選択肢に入らないよう、Tailii の端末起動では自動接続を外す。
      // 利用者・管理者の設定ファイルには書かない。起動後に使う /remote-control は引き続き利用できる。
      let launchSettings = mergeClaudeLaunchSettings(hookSettings, options.outputStyle ?? null, {
        env: { DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_HORIZONTAL_SCROLL: "0" },
        disableRemoteControlAtStartup: true,
      });
      if (botToken || fs.existsSync(tailiiBots.root)) {
        const parsed = JSON.parse(launchSettings ?? "{}") as Record<string, unknown>;
        const hooks = parsed["hooks"] as Record<string, unknown> | undefined;
        const lifecycle = botToken ? { hooks: { ...hooks, SessionStart: [{
          hooks: [{ type: "command", command: `${shellSingleQuote(binaryPath)} hook --session ${shellSingleQuote(session)}`, timeout: 10 }],
        }] } } : {};
        launchSettings = JSON.stringify({ ...parsed, ...lifecycle, permissions: claudeBotPermissions(botToken !== undefined),
          sandbox: claudeBotSandboxPaths(botToken !== undefined) });
      }
      if (botToken) innerCommand = `${botCliTokenEnv}=${shellSingleQuote(botToken)} ${innerCommand}`;
      if (launchSettings !== null) {
        innerCommand = `${innerCommand} --settings ${shellSingleQuote(launchSettings)}`;
      }
      return innerCommand;
    };
  }

  // --- herdr backend: tmux セッションの代わりに herdr pane としてデタッチ起動する ---
  if ((options.backend ?? "tmux") === "herdr") {
    return launchHerdrPane({
      session,
      dir,
      prepareCommand,
      onProcessLaunched,
      claudeHooks: () => launchedClaudeHooks,
      requireNewTerminal: options.requireNewTerminal,
      agent,
      ...(options.resumeSessionId !== undefined ? { resumeSessionId: options.resumeSessionId } : {}),
      herdrPath: options.herdrPath ?? defaultHerdrPath(),
      herdrSession: options.herdrSession ?? HERDR_DEFAULT_SESSION,
      ...(options.beforeRun !== undefined ? { beforeRun: options.beforeRun } : {}),
      ...(options.herdrPlacementPaneId !== undefined ? { placementPaneId: options.herdrPlacementPaneId } : {}),
      ...(options.herdrSocketExists !== undefined ? { herdrSocketExists: options.herdrSocketExists } : {}),
      injectedPath: options.path,
      shell,
      env,
      runner,
      store,
      now,
      errorSink,
      ...(options.claudeSessionId !== undefined ? { claudeSessionId: options.claudeSessionId } : {}),
      ...(options.recordCwd !== undefined && options.recordCwd !== null ? { recordCwd: options.recordCwd } : {}),
      ...(options.providerSessionId !== undefined
        ? { providerSessionId: options.providerSessionId }
        : {}),
      ...(options.displayTitle !== undefined ? { displayTitle: options.displayTitle } : {}),
      ...(options.spawnDetached !== undefined ? { spawnDetached: options.spawnDetached } : {}),
      ...(options.ensurePollMs !== undefined ? { ensurePollMs: options.ensurePollMs } : {}),
      ...(options.herdrLaunchScriptDir !== undefined
        ? { launchScriptDir: options.herdrLaunchScriptDir }
        : {}),
    });
  }

  const runTmux = async (args: string[]): Promise<{ code: number; out: string }> => {
    try {
      const result = await runner(tmuxPath, args, { env });
      return { code: result.exitCode, out: result.stdout };
    } catch {
      return { code: 127, out: "" };
    }
  };

  // --- 2.5. 既存の「死んだ」同名セッションを掃除する（同名再利用を可能にする） ---
  // herdr と違い起動直後の猶予は設けない: tmux は `new-session -d -s <name> '<inner>'` で
  // コマンドを直接走らせる（対話シェルへのタイプ注入も rc 読込も無い）ため、前面がシェルに
  // 見える窓は claude の exec までの数十 ms に限られ、iOS の reattach（prepare ack の
  // 0.5〜1 秒後）と競合しない。
  if ((await runTmux(["has-session", "-t", session])).code === 0) {
    const panes = await runTmux(["list-panes", "-t", session, "-F", "#{pane_dead}"]);
    const hasLive = panes.out.split("\n").some((line) => line.trim() === "0");
    if ((hasLive || panes.code !== 0) && resumeNameConflict(store.get(session), agent, options.resumeSessionId)) {
      errorSink(RESUME_NAME_CONFLICT);
      return 1;
    }
    // Claude が終了してシェルだけ残った pane も stale。これを生存扱いすると --resume を
    // 起動せず、iOS からの会話入力がシェルへ送られて無反応になる。
    // Codex は App Server がターンを駆動し、rollout 待ち中の TUI が shell に見えるため除外する。
    let hasAgent = true;
    if (hasLive && agent === "claude") {
      const current = await runTmux([
        "display-message", "-p", "-t", session, "#{pane_current_command}",
      ]);
      hasAgent = current.code !== 0 || paneCommandLooksLikeAgent(current.out);
    }
    if (!hasLive || !hasAgent) {
      if (hasLive && resumeNameConflict(store.get(session), agent, options.resumeSessionId)) {
        errorSink(RESUME_NAME_CONFLICT);
        return 1;
      }
      await runTmux(["kill-session", "-t", session]);
    }
  }

  // 開き直し（peer-takeover）: tmux は作成と起動が 1 手なので、起動の前に相手を終了させる。シェルだけの残骸は上で掃除した
  // 後で判定する（2 周目レビュー 6）。同じ名前の tmux セッションがまだ生きていれば、相手を終了させても新しく起動しない
  // （使い回す）ことになるので、何もせずに確認からやり直させる（レビュー指摘 5）。
  // --- 3. tmux で claude をデタッチ起動 ---
  // まだ存在するなら生きた pane がある（claude 稼働中）＝再作成不要。
  // `-A` は付けない（sshd exec に TTY が無く attach 試行が非0終了するため）。
  const alreadyLive = (await runTmux(["has-session", "-t", session])).code === 0;
  if (alreadyLive && (options.requireNewTerminal || resumeNameConflict(store.get(session), agent, options.resumeSessionId))) {
    errorSink(RESUME_NAME_CONFLICT);
    return 1;
  }
  if (alreadyLive && options.beforeRun !== undefined) {
    errorSink("tailii launch: 同じ名前の会話がまだ動いているため開き直していません。もう一度開いてください\n");
    return 1;
  }
  if (!alreadyLive) {
    let innerCommand: string;
    try {
      innerCommand = await prepareCommand();
    } catch (error) {
      errorSink(`tailii launch: 起動コマンドを準備できませんでした: ${(error as NodeJS.ErrnoException).code ?? "error"}\n`);
      return 1;
    }
    if (options.beforeRun !== undefined && !await options.beforeRun(dir)) {
      errorSink("tailii launch: 他所で動いている同じ会話を終了できませんでした（起動していません）\n");
      return 1;
    }
    let status: number;
    try {
      const result = await runner(tmuxPath, ["new", "-d", "-s", session, ...tmuxLaunchCommand(innerCommand, shell, options.platform)], {
        cwd: dir,
        env,
      });
      status = result.exitCode;
    } catch (error) {
      errorSink(`tailii launch: tmux 起動失敗 (${tmuxPath}): ${String(error)}\n`);
      return 1;
    }
    if (status !== 0) {
      errorSink(`tailii launch: tmux が非0終了 (${status})\n`);
      return status;
    }
    onProcessLaunched();
  }

  // session名はrenameやmulti-pane化で曖昧になるため、以後の入出力target用に安定pane IDを保存する。
  const paneResult = await runTmux(["display-message", "-p", "-t", session, "#{pane_id}"]);
  const paneIdCandidate = paneResult.code === 0 ? paneResult.out.trim() : "";
  const tmuxPaneId = /^%\d+$/.test(paneIdCandidate) ? paneIdCandidate : null;
  if (alreadyLive && resumeNameConflict(store.get(session), agent, options.resumeSessionId)) {
    errorSink(RESUME_NAME_CONFLICT);
    return 1;
  }

  // --- 4. cwd を権威記録（tmux は起動 cwd を安定に返さないため本ストアを権威とする） ---
  try {
    // 任意メタは必要なときだけ記録する（古いメタ形式との後方互換を保つ）。
    const claudeLaunchId = agent === "claude"
      ? alreadyLive ? store.get(session)?.claudeLaunchId : randomUUID()
      : undefined;
    // 既存の pane の再利用では起動していないので、前の記録を保つ。
    const claudeHooks = agent === "claude"
      ? launchedClaudeHooks ?? (alreadyLive ? store.get(session)?.claudeHooks : undefined)
      : undefined;
    store.put({
      name: session,
      cwd: options.recordCwd ?? dir,
      createdAt: now(),
      ...(agent === "codex" ? { agent } : {}),
      ...(claudeHooks !== undefined ? { claudeHooks } : {}),
      ...(claudeLaunchId !== undefined ? { claudeLaunchId } : {}),
      ...(agent === "claude" && options.claudeSessionId
        ? { claudeSessionId: options.claudeSessionId }
        : {}),
      ...(options.providerSessionId ? { providerSessionId: options.providerSessionId } : {}),
      ...(tmuxPaneId !== null ? { tmuxPaneId } : {}),
    });
  } catch (error) {
    errorSink(`tailii launch: メタデータ保存失敗: ${String(error)}\n`);
    return 1;
  }

  return 0;
}

/**
 * herdr のワークスペースを分ける単位（herdr-project-workspace）。会話の作業フォルダそのもの。
 * ただし `.claude/worktrees/` 配下の worktree は本体の repo ルートへまとめる（worktree ごとに
 * ワークスペースが増えてサイドバーが埋まらないように）。
 */
export function herdrWorkspaceKey(dir: string): string {
  const resolved = path.resolve(dir);
  return tailiiWorktreeRepoRoot(resolved) ?? resolved;
}

/** ワークスペースの表示名。キーの末尾のフォルダ名（ホームは `~`）。 */
export function herdrWorkspaceLabel(key: string, home: string = os.homedir()): string {
  if (path.resolve(key) === path.resolve(home)) return "~";
  return path.basename(key) || key;
}

/**
 * キー `key` の会話を入れるワークスペースを、生存 pane から探す（不在は null）。
 * 1. Tailii が起動した pane（メタの名前と端末の帰属を照合）が 1 つ以上あり、その全部が同じキーのワークスペース。
 *    全会話を 1 つに入れていた頃のワークスペース（キーが混ざっている）は採らず、新しい会話からフォルダごとに分かれる。
 * 2. 無ければ、利用者が自分で開いた pane（メタの無い label）の今の作業フォルダが同じキーのワークスペース
 *    （利用者が同じフォルダで開いているワークスペースへ合流する。`default` など利用者も使うセッション向け）。
 *    ほかのキーの Tailii の pane が居るワークスペースは採らない。複数あれば同じキーの pane が多い方。
 *    pane の `cwd` は herdr が実パス（`/tmp` → `/private/tmp`）で返すので、`keyOfPanePath` で揃えて比べる。
 * どちらも、別フォルダの利用者 pane が混在するワークスペースは採らない（company に code0630 が混ざった
 * ワークスペースを、code0630 の入れ先として繰り返し選ばない）。cwd 不明の利用者 pane は判定から外す。
 * ターミナルで足したシェル（web-terminal）は、中で `cd` しただけで「別フォルダ」に見えるので、混在には数えない。
 * ID ではなく生存 pane から毎回引くので、サーバーの状態削除で ID が振り直されても取り違えない。
 */
export function findHerdrProjectWorkspace(
  panes: readonly HerdrPane[],
  key: string,
  keyOfSession: (label: string, pane: HerdrPane) => string | null,
  keyOfPanePath: (cwd: string) => string | null = herdrWorkspaceKey,
): string | null {
  const tailiiKeys = new Map<string, Set<string>>();
  const userMatches = new Map<string, number>();
  const foreignUserWorkspaces = new Set<string>();
  for (const pane of panes) {
    if (pane.workspaceId === null) continue;
    const sessionKey = pane.label !== null ? keyOfSession(pane.label, pane) : null;
    if (sessionKey !== null) {
      const keys = tailiiKeys.get(pane.workspaceId) ?? new Set<string>();
      keys.add(sessionKey);
      tailiiKeys.set(pane.workspaceId, keys);
      continue;
    }
    if (pane.cwd !== null) {
      if (keyOfPanePath(pane.cwd) === key) {
        userMatches.set(pane.workspaceId, (userMatches.get(pane.workspaceId) ?? 0) + 1);
      } else if (pane.label === null || !isTerminalShellName(pane.label)) {
        foreignUserWorkspaces.add(pane.workspaceId);
      }
    }
  }
  for (const [workspaceId, keys] of tailiiKeys) {
    if (keys.size === 1 && keys.has(key) && !foreignUserWorkspaces.has(workspaceId)) return workspaceId;
  }
  let best: { workspaceId: string; count: number } | null = null;
  for (const [workspaceId, count] of userMatches) {
    if (foreignUserWorkspaces.has(workspaceId)) continue;
    const keys = tailiiKeys.get(workspaceId);
    if (keys !== undefined && [...keys].some((other) => other !== key)) continue;
    if (best === null || count > best.count) best = { workspaceId, count };
  }
  return best?.workspaceId ?? null;
}

/** pane の作業フォルダ（herdr が返す実パス）を、`key`（実パスに直したもの）と比べられる形にする。 */
function realHerdrWorkspaceKey(dir: string): string {
  // 起動前の worktree 自体はまだ無いことがある。本体のキーへまとめてから実パスに直す。
  const key = herdrWorkspaceKey(dir);
  try {
    return herdrWorkspaceKey(fs.realpathSync(key));
  } catch {
    return key;
  }
}

/** `dir` の会話や足したシェルを入れるワークスペースを、生存 pane から選ぶ（不在は null = 新しく作る）。 */
export function chooseHerdrWorkspace(options: {
  panes: HerdrPane[];
  dir: string;
  herdrSession: string;
  store: Pick<SessionMetadataStore, "get">;
}): string | null {
  const { panes, dir, herdrSession, store } = options;
  const workspaceKey = herdrWorkspaceKey(dir);
  const realWorkspaceKey = realHerdrWorkspaceKey(dir);
  const isTailiiName = (label: string) => store.get(label)?.name === label;
  return findHerdrProjectWorkspace(
    panes,
    workspaceKey,
    (label, pane) => {
      const meta = store.get(label);
      if (meta === null || meta.name !== label || meta.backend !== "herdr" || herdrSessionOfMeta(meta) !== herdrSession) return null;
      // 復元された別の端末が古い label を引き継いでも、古い cwd でワークスペースを選ばない。
      const owned = resolveHerdrSessionPane(panes, label, meta.herdrPaneId, isTailiiName, {
        terminalId: meta.herdrTerminalId,
        herdrSession,
      });
      return owned?.paneId === pane.paneId ? herdrWorkspaceKey(meta.cwd) : null;
    },
    // 利用者の pane の作業フォルダは実パスで返るので、実パスどうしで比べて一致したら `workspaceKey` として数える。
    (cwd) => (herdrWorkspaceKey(cwd) === realWorkspaceKey ? workspaceKey : null),
  );
}

/** SSH などから herdr サーバーを起こすときは、デスクトップ側のログインにいる hub へ先に頼む。 */
export async function ensureHerdrServerStarted(options: {
  herdrSession: string;
  herdrPath?: string;
  platform?: NodeJS.Platform;
  loginKind?: () => Promise<LoginSessionKind>;
  bootstrapLost?: () => Promise<boolean>;
  ensureHub?: () => void | Promise<void>;
  requestSpawn?: (herdrSession: string) => Promise<HerdrServerSpawnResult>;
  spawnLocal: () => number | void;
  guiWitness?: {
    current: () => Promise<number | null>;
    ready: (session: string) => Promise<boolean>;
    record: (session: string, pid: number, auditSessionId: number) => Promise<void>;
  };
}): Promise<void> {
  const platform = options.platform ?? process.platform;
  const readLoginKind = options.loginKind ?? loginSessionKind;
  let kind = platform === "darwin" ? await readLoginKind() : undefined;
  const witness = kind === "screen"
    ? options.guiWitness ?? (options.herdrPath === undefined ? undefined : localHerdrGuiWitness(options.herdrPath))
    : undefined;
  const auditSessionId = await witness?.current().catch(() => null);
  if (witness !== undefined) kind = await readLoginKind();
  if (platform === "darwin" && kind !== "screen") {
    await (options.ensureHub ?? ensureHubDaemonAsync)();
    if (await (options.requestSpawn ?? requestHerdrServerSpawn)(options.herdrSession) === "started") return;
    // SSH からの従来の起動は残すが、古い GUI ログインに取り残された場合は同じ場所に起こさない。
    if ((kind === "unknown" || witness !== undefined) && await (options.bootstrapLost ?? loginBootstrapLost)()) return;
  }
  const pid = options.spawnLocal();
  if (kind === "screen" && typeof pid === "number" && auditSessionId != null && witness !== undefined) {
    void (async () => {
      const deadline = performance.now() + 5_000;
      do {
        if (await witness.ready(options.herdrSession)) {
          if (await witness.current() === auditSessionId) await witness.record(options.herdrSession, pid, auditSessionId);
          return;
        }
        await sleep(150);
      } while (performance.now() < deadline);
    })().catch(() => {});
  }
}

function localHerdrGuiWitness(herdrPath: string): NonNullable<Parameters<typeof ensureHerdrServerStarted>[0]["guiWitness"]> {
  return {
    async current() {
      const uid = process.getuid?.();
      if (uid === undefined) return null;
      const { readHerdrGuiAuditSession } = await import("../hub/staleHerdrServer.js");
      return readHerdrGuiAuditSession(uid);
    },
    async ready(session) {
      try {
        await execFileActiveAsync(herdrPath, ["--session", session, "pane", "list"], { timeout: 1_000, env: envWithoutTmux() });
        return true;
      } catch { return false; }
    },
    async record(session, pid, auditSessionId) {
      const { recordHerdrGuiServer } = await import("../hub/staleHerdrServer.js");
      await recordHerdrGuiServer(session, pid, auditSessionId);
    },
  };
}

/**
 * herdr backend の起動実体。tmux の「死んだ同名セッション掃除 → デタッチ起動 → pane ID 記録」に対応する。
 * 1. 収容先の herdr サーバーを確認（停止中ならヘッドレス起動）→
 * 2. stale pane 掃除（claude が終了してシェル化した pane）→
 * 3. `tab create --cwd --env` で新タブ+pane 生成 → 4. `pane rename` で label=session 名 →
 * 5. `pane run "exec env -u HERDR_ENV /bin/zsh -lc '<inner>'"` で起動（長いときは一時スクリプト経由。zsh が無ければ bash） → 6. backend/herdrPaneId 込みでメタ権威記録。
 * （herdr 0.7.5 で `agent start` の pane 生成/cwd/env 指定が廃止されたため tab create 方式）
 */
async function launchHerdrPane(options: {
  session: string;
  dir: string;
  prepareCommand: () => Promise<string>;
  onProcessLaunched: () => void;
  /** 今回 Claude をフック付きで起動したか（`prepareCommand` が決める。未定は undefined, review-cards 15.2）。 */
  claudeHooks?: () => boolean | undefined;
  requireNewTerminal?: boolean;
  agent: LaunchAgent;
  resumeSessionId?: string | null;
  herdrPath: string;
  /** 新しい会話を入れる herdr セッション名。前の pane が別のセッションで生きていればそちらを使う。 */
  herdrSession: string;
  /** 新しい pane を作って名前を付けた後、`pane run` の前に呼ぶ（peer-takeover）。false なら pane を閉じて起動しない。 */
  beforeRun?: (cwd: string) => Promise<boolean>;
  /** この pane と同じワークスペースに新しいタブを作る（peer-takeover の相手のタブ）。 */
  placementPaneId?: string;
  /** herdr セッションのソケットのファイルがあるか（テスト注入用。既定は実ファイル）。 */
  herdrSocketExists?: (herdrSession: string) => boolean;
  injectedPath: string;
  /** 起動コマンドを動かすシェル。 */
  shell: LaunchShell;
  env: NodeJS.ProcessEnv;
  runner: ProcessRunner;
  store: SessionMetadataStore;
  now: () => number;
  errorSink: (message: string) => void;
  claudeSessionId?: string | null;
  providerSessionId?: string | null;
  /** メタデータへ記録する cwd（`claude --worktree` の worktree パス）。省略時は起動 dir。 */
  recordCwd?: string | null;
  /** 会話の表示タイトル（session-title）。新規タブのラベルに使う（未命名は session 名）。 */
  displayTitle?: string | null;
  /** detached プロセス起動の注入点（herdr セッションサーバーのヘッドレス起動用）。 */
  spawnDetached?: (executable: string, args: string[]) => void;
  /** ensure のポーリング待機（テストは 0ms に差し替え可能）。 */
  ensurePollMs?: number;
  /** 長い起動コマンドを書き出す一時スクリプトの置き場（既定 ~/.tailii/run）。 */
  launchScriptDir?: string;
}): Promise<number> {
  const { session, dir, agent, store, now, errorSink } = options;
  const runHerdrIn = async (
    herdrSession: string,
    args: string[],
  ): Promise<{ code: number; out: string; err: string }> => {
    try {
      const result = await options.runner(
        options.herdrPath,
        ["--session", herdrSession, ...args],
        // herdr server の起動元になり得るので TMUX を持ち込まない（envWithoutTmux）。
        { env: envWithoutTmux(options.env) },
      );
      return { code: result.exitCode, out: result.stdout, err: result.stderr ?? "" };
    } catch (error) {
      errorSink(`tailii launch: herdr 起動失敗 (${options.herdrPath}): ${String(error)}\n`);
      return { code: 127, out: "", err: "" };
    }
  };
  const isTailiiName = (label: string) => store.get(label)?.name === label;
  const herdrSocketMissing = (name: string): boolean => {
    if (options.herdrSocketExists !== undefined) return !options.herdrSocketExists(name);
    const socket = herdrSessionSocketPath(name);
    return socket !== null && !fs.existsSync(socket);
  };
  // サーバーが動いていないと確定できるか: `server_not_running`（0.9.5 実測）か、そのセッションのソケットのファイルが無い
  // （旧版はエラーコードの形が違いうる。レビュー指摘 4）。
  // 時間切れ・強制終了に見える失敗では、ソケットの不在を根拠にしない（場所の食い違いで止まっていると誤認しない。2 周目レビュー 8）。
  // 時間切れは runner が 124 にして返す（execFile の打ち切り・socket の残り時間切れ。3 周目レビュー 4）。
  const looksLikeTimeout = (result: { code: number; out: string; err: string }): boolean =>
    result.code === HERDR_TIMEOUT_EXIT_CODE || result.code === 137 || result.code === 143 || /timed? ?out|timeout|ETIMEDOUT/i.test(`${result.err} ${result.out}`);
  // エラーコードが読めたときはそれだけで判定する（`protocol_mismatch` などはサーバーが動いている証拠。ソケットの場所の
  // 食い違いで上書きしない。4 周目レビュー 低1）。ソケットの有無は、コードが読めないときだけの手がかり。
  const serverNotRunning = (result: { code: number; out: string; err: string }, name: string): boolean => {
    const code = herdrErrorCode(result.err) ?? herdrErrorCode(result.out);
    if (code !== null) return code === "server_not_running";
    return herdrSocketMissing(name) && !looksLikeTimeout(result);
  };

  // --- 0. 入れる herdr セッションを決める（herdr-session-setting）。前に起動した pane が別のセッション
  //     （設定を変える前のセッション・未記録なら専用の `tailii`）で生きていれば、そのセッションで続ける:
  //     設定の変更は「次に起動する会話」から効き、動いている会話を動かさない（同じ会話 id の二重起動を作らない）。 ---
  const recordedMeta = store.get(session);
  let herdrSession = options.herdrSession;
  if (recordedMeta?.backend === "herdr" && herdrSessionOfMeta(recordedMeta) !== herdrSession) {
    const recordedSession = herdrSessionOfMeta(recordedMeta);
    const listed = await runHerdrIn(recordedSession, ["pane", "list"]);
    // 記録したセッションが答えられない（時間切れ・旧版のまま = protocol_mismatch など）なら、そこで会話が動いているかを
    // 確かめられない。設定のセッションへ黙って切り替えると同じ会話 id の 2 つ目を起動しうるので、起動しない（レビュー指摘 2）。
    // 止まっている（server_not_running）だけなら、そこには居ないと確定できるので設定のセッションへ進む。
    if (listed.code !== 0 && !serverNotRunning(listed, recordedSession)) {
      errorSink(
        herdrErrorCode(listed.err) === "protocol_mismatch"
          ? `tailii launch: ${herdrRestartNeededMessage(recordedSession)}\n`
          : `tailii launch: herdr セッション '${recordedSession}' に問い合わせできませんでした（前の起動先。同じ会話を二重に起動しないため起動していません）\n`,
      );
      return 1;
    }
    if (
      listed.code === 0 &&
      resolveHerdrSessionPane(parseHerdrPaneList(listed.out), session, recordedMeta.herdrPaneId, isTailiiName, {
        terminalId: recordedMeta.herdrTerminalId,
        herdrSession: recordedSession,
      }) !== null
    ) {
      herdrSession = recordedSession;
    }
  }
  const runHerdr = (args: string[]) => runHerdrIn(herdrSession, args);

  // --- 1. herdr セッションのサーバーの ensure（`pane list` が通れば稼働中） ---
  let paneList = await runHerdr(["pane", "list"]);
  if (paneList.code !== 0 && herdrErrorCode(paneList.err) === "protocol_mismatch") {
    // herdr 更新後、旧版サーバーが動いたまま（新しい CLI は全コマンドを拒否する）。
    // ここで server を起動し直そうとしても既存ソケットに阻まれ「起動できません」と誤案内に
    // なるので、原因をそのまま伝える。止めると実行中の会話が終わるため自動では止めない。
    errorSink(`tailii launch: ${herdrRestartNeededMessage(herdrSession)}\n`);
    return 1;
  }
  if (paneList.code !== 0 && !serverNotRunning(paneList, herdrSession)) {
    // サーバーが動いていないと確定したときだけ起動する（herdr-session-setting）。同じ名前のセッションが
    // 動いているのに応答が遅れただけ（時間切れ・一時的な失敗）で 2 つ目のサーバーを起こさない。
    // `server_not_running` は、名前が未作成・止まっている・異常終了でソケットだけ残った、のどれでも返る
    // （0.9.5 実測）。止まっている既存のセッションは、起動すると保存状態から復元される（作り直さない）。
    const detail = (paneList.err || paneList.out).trim().slice(0, 200);
    errorSink(
      `tailii launch: herdr セッション '${herdrSession}' に問い合わせできませんでした` +
        `${detail.length > 0 ? `: ${detail}` : ` (${paneList.code})`}\n`,
    );
    return 1;
  }
  if (paneList.code !== 0) {
    const args = ["--session", herdrSession, "server"];
    const { spawnDetached } = options;
    if (spawnDetached !== undefined) {
      spawnDetached(options.herdrPath, args);
    } else {
      await ensureHerdrServerStarted({
        herdrSession,
        herdrPath: options.herdrPath,
        spawnLocal: () => {
          const child = spawn(options.herdrPath, args, { detached: true, stdio: "ignore" });
          child.unref();
          return child.pid;
        },
      });
    }
    const deadline = Date.now() + 5000;
    const pollMs = options.ensurePollMs ?? 150;
    while (Date.now() <= deadline) {
      await sleep(pollMs);
      paneList = await runHerdr(["pane", "list"]);
      if (paneList.code === 0) break;
    }
    if (paneList.code !== 0) {
      errorSink(`tailii launch: herdr セッション '${herdrSession}' を起動できませんでした\n`);
      return 1;
    }
  }

  // --- 2. 既存 pane の解決と stale 掃除（tmux の dead-session 掃除に対応） ---
  const panes = parseHerdrPaneList(paneList.out);
  // 記録 pane ID は、記録したのと同じ herdr セッションのときだけ使う（pane ID はセッションごとに振られる）。
  const recordedPaneId =
    recordedMeta?.backend === "herdr" && herdrSessionOfMeta(recordedMeta) === herdrSession
      ? recordedMeta.herdrPaneId
      : undefined;
  let existing = resolveHerdrSessionPane(panes, session, recordedPaneId, isTailiiName, {
    terminalId: recordedMeta?.herdrTerminalId,
    herdrSession,
  });
  if ((existing !== null || panes.some((pane) => pane.label === session)) &&
      resumeNameConflict(store.get(session), agent, options.resumeSessionId)) {
    errorSink(RESUME_NAME_CONFLICT);
    return 1;
  }
  let closedStalePaneId: string | null = null;
  if (existing !== null && agent === "claude") {
    // Claude が終了してシェルだけ残った pane は入力先として無効なので閉じて作り直す。
    // ただし launch 直後の猶予窓（HERDR_LAUNCH_GRACE_SECONDS, メタ createdAt 起点）は
    // 起動中でシェル前面に見えるため閉じない（HerdrSessionManager.agentProcessAlive と
    // 同じ規約。連打・再接続直後の二重 prepare で起動中の pane を殺して作り直さない）。
    const launchedAt = recordedMeta?.createdAt;
    const elapsed = launchedAt !== undefined ? now() - launchedAt : -1;
    const withinGrace = elapsed >= 0 && elapsed < HERDR_LAUNCH_GRACE_SECONDS;
    if (!withinGrace) {
      const info = await runHerdr(["pane", "process-info", "--pane", existing.paneId]);
      const hasAgent =
        info.code !== 0 || paneCommandLooksLikeAgent(parseHerdrForegroundCommand(info.out));
      if (!hasAgent) {
        if (resumeNameConflict(store.get(session), agent, options.resumeSessionId)) {
          errorSink(RESUME_NAME_CONFLICT);
          return 1;
        }
        await runHerdr(["pane", "close", existing.paneId]);
        closedStalePaneId = existing.paneId;
        existing = null;
      }
    }
  }

  // 開き直し（peer-takeover）で同じ名前の pane が残っていたら、使い回すと相手を終了させずに「開き直した」ことになる。
  // 何もせずに確認からやり直させる（レビュー指摘 5）。
  if (existing !== null && options.beforeRun !== undefined) {
    errorSink("tailii launch: 同じ名前のタブが残っているため開き直していません。もう一度開いてください\n");
    return 1;
  }
  if (existing !== null && options.requireNewTerminal) {
    errorSink(RESUME_NAME_CONFLICT);
    return 1;
  }
  let herdrPaneId: string | null = existing?.paneId ?? null;
  let herdrTerminalId: string | null = existing?.terminalId ?? null;
  if (existing === null) {
    // --- 3. 会話の作業フォルダのワークスペースに新タブ+pane を生成（herdr-project-workspace,
    //     2026-11-14）。同じフォルダの会話が生きているワークスペースがあれば `tab create --workspace`
    //     でそこへ足し、無ければフォルダ名のラベルで `workspace create` する（root pane を使う。
    //     出力の root_pane 形は tab create と同じ）。最後の pane を閉じるとワークスペースも消えるので
    //     空のワークスペースは残らない。タブラベルは付けず herdr 既定表示（連番）に任せる
    //     （会話タイトルは hub tick が書く）。0.7.5 で agent start の pane 生成/cwd/env 指定が
    //     廃止されたため tab / workspace create で作る。 ---
    const placement = ["--cwd", dir, "--env", `PATH=${options.injectedPath}`, "--no-focus"];
    const workspaceKey = herdrWorkspaceKey(options.recordCwd ?? dir);
    const createWorkspace = () =>
      runHerdr(["workspace", "create", ...placement, "--label", herdrWorkspaceLabel(workspaceKey)]);
    // 上の stale 掃除で閉じた pane は数えない（そのワークスペースは消えているかもしれない）。
    const livePanes = panes.filter((pane) => pane.paneId !== closedStalePaneId);
    const placementWorkspaceId = options.placementPaneId !== undefined
      ? livePanes.find((pane) => pane.paneId === options.placementPaneId)?.workspaceId ?? null
      : null;
    const workspaceId = placementWorkspaceId ??
      chooseHerdrWorkspace({ panes: livePanes, dir: options.recordCwd ?? dir, herdrSession, store });
    let created =
      workspaceId !== null
        ? await runHerdr(["tab", "create", "--workspace", workspaceId, ...placement])
        : await createWorkspace();
    if (workspaceId !== null && created.code !== 0 && herdrErrorCode(created.err) === "workspace_not_found") {
      // 一覧を読んだ後に最後の pane が閉じてワークスペースが消えた。
      created = await createWorkspace();
    }
    if (created.code !== 0) {
      errorSink(`tailii launch: herdr が非0終了 (${created.code})\n`);
      return created.code === 0 ? 1 : created.code;
    }
    herdrPaneId = parseHerdrCreatedTabPaneId(created.out);
    herdrTerminalId = parseHerdrCreatedTerminalId(created.out);
    if (herdrPaneId === null) {
      errorSink("tailii launch: herdr が作った pane の pane_id を解決できませんでした\n");
      return 1;
    }

    // --- 4. pane label = session 名（セッション解決の権威: findPane fallback / list 生存判定） ---
    const renamed = await runHerdr(["pane", "rename", herdrPaneId, session]);
    if (renamed.code !== 0) {
      await runHerdr(["pane", "close", herdrPaneId]);
      errorSink(`tailii launch: herdr pane rename が非0終了 (${renamed.code})\n`);
      return renamed.code;
    }

    // 起動スクリプトの書き出しも失敗しうる準備なので、相手を終了させる前に済ませる（レビュー指摘 6）。
    const scriptDir = options.launchScriptDir ?? path.join(os.homedir(), ".tailii", "run");
    let runCommand: string;
    try {
      runCommand = herdrPaneRunCommand(await options.prepareCommand(), session, scriptDir, options.shell);
    } catch (error) {
      await runHerdr(["pane", "close", herdrPaneId]);
      errorSink(`tailii launch: 起動スクリプトを書き出せませんでした: ${String(error)}\n`);
      return 1;
    }
    // --- 4.5 開き直し（peer-takeover）: 失敗しうる準備（server・ワークスペース・pane の作成と命名）を済ませてから、
    //     他所の同じ会話を終了させる（Fable レビュー A-4）。終了を確かめられなければ作った pane を閉じて起動しない。 ---
    if (options.beforeRun !== undefined && !await options.beforeRun(dir)) {
      removeHerdrLaunchScript(session, scriptDir, options.shell);
      await runHerdr(["pane", "close", herdrPaneId]);
      errorSink("tailii launch: 他所で動いている同じ会話を終了できませんでした（起動していません）\n");
      return 1;
    }

    // --- 5. innerCommand を起動。pane run はタイプ注入で argv のクォートを保持しないため
    //     単一文字列で渡す。exec 前置で claude 終了と同時に pane が閉じる
    //     （旧 agent start の「コマンド終了 = pane close」と同義。stale shell を残さない）。
    //     HERDR_ENV を外すのは herdr の claude 連携フックに会話 id を申告させないため:
    //     申告があると herdr ≥0.8 はサーバー再起動後に `claude --resume <id>` を自前で打ち、
    //     Tailii の `--settings`（承認・Stop などのフック）も環境も無い claude で会話が
    //     黙って再開される（実測 2026-09-30, 0.9.3）。申告が無ければ pane は素のシェルで
    //     復元され、次に開いたとき Tailii が stale 掃除 → 自前の起動で resume する（0.7.5 と同じ）。
    //     フックは HERDR_ENV=1 を必須条件にしている（連携 v7 / v10 とも）。herdr の状態検出
    //     （agent_status）と HERDR_PANE_ID / HERDR_SOCKET_PATH はそのまま残る。 ---
    const ran = await runHerdr(["pane", "run", herdrPaneId, runCommand]);
    if (ran.code !== 0) {
      // 書き出した起動スクリプト（`--settings` 入り）は実行されないので消す。
      removeHerdrLaunchScript(session, scriptDir, options.shell);
      await runHerdr(["pane", "close", herdrPaneId]);
      errorSink(`tailii launch: herdr pane run が非0終了 (${ran.code})\n`);
      return ran.code;
    }
    options.onProcessLaunched();
  }

  // --- cwd と backend を権威記録（tmux 版の store.put と同じ役割） ---
  // createdAt は実際に pane を起動した時刻。既存 pane の再利用では保つ（猶予窓の起点を
  // 再利用のたびに更新すると、シェル化した pane を 20 秒ごとに開き直す限り窓が閉じず
  // 自己修復（stale 掃除→再起動）が永遠に走らない）。同名重複の新旧判定（liveSessionJoin）
  // にとっても「同じ pane は同じ時刻」が正しい。
  try {
    // 同じ pane・会話を開き直すときは、自動命名と人為リネームを区別する記録も保つ。
    // 起動準備中に hub が命名した可能性があるので、保存の直前に読み直す。
    const currentMeta = store.get(session);
    if (existing !== null && resumeNameConflict(currentMeta, agent, options.resumeSessionId)) {
      errorSink(RESUME_NAME_CONFLICT);
      return 1;
    }
    const currentSessionId = currentMeta?.providerSessionId ??
      (agent === "claude" ? currentMeta?.claudeSessionId : undefined);
    const nextSessionId = options.providerSessionId ??
      (agent === "claude" ? options.claudeSessionId ?? undefined : undefined);
    const autoTabTitle = existing !== null && currentMeta !== null &&
      currentMeta.backend === "herdr" && currentMeta.herdrPaneId === herdrPaneId &&
      herdrSessionOfMeta(currentMeta) === herdrSession &&
      (currentMeta.agent ?? "claude") === agent && currentSessionId === nextSessionId
      ? currentMeta.autoTabTitle : undefined;
    const claudeLaunchId = agent === "claude"
      ? existing !== null ? currentMeta?.claudeLaunchId : randomUUID()
      : undefined;
    const claudeHooks = agent === "claude"
      ? options.claudeHooks?.() ?? (existing !== null ? currentMeta?.claudeHooks : undefined)
      : undefined;
    store.put({
      name: session,
      cwd: options.recordCwd ?? dir,
      createdAt: existing !== null && recordedMeta !== null ? recordedMeta.createdAt : now(),
      backend: "herdr",
      ...(autoTabTitle !== undefined ? { autoTabTitle } : {}),
      ...(agent === "codex" ? { agent } : {}),
      ...(claudeHooks !== undefined ? { claudeHooks } : {}),
      ...(claudeLaunchId !== undefined ? { claudeLaunchId } : {}),
      ...(agent === "claude" && options.claudeSessionId
        ? { claudeSessionId: options.claudeSessionId }
        : {}),
      ...(options.providerSessionId ? { providerSessionId: options.providerSessionId } : {}),
      ...(herdrPaneId !== null ? { herdrPaneId } : {}),
      ...(herdrTerminalId !== null ? { herdrTerminalId } : {}),
      herdrSession,
    });
  } catch (error) {
    errorSink(`tailii launch: メタデータ保存失敗: ${String(error)}\n`);
    return 1;
  }
  return 0;
}

/**
 * `pane run` は新しい pane のシェルへコマンドを**タイプ注入**する。シェルの行編集が立ち上がる前の
 * 入力は端末の行バッファ（macOS は 1024 バイト）に溜まり、超えた分は黙って捨てられて起動しない
 * （実測 2026-09-30: 0.7.5 / 0.9.3 とも 940 バイトは起動・1040 バイト以上はシェルのまま）。
 * 0.9.4+ のサーバーは macOS で上限（Enter 込み 1024 バイト）超えを `pane_send_failed` で拒否する
 * （黙って切れない。実測 2026-10-22, 0.9.5）。拒否されても呼び出し側は pane を閉じて起動失敗にする。
 * フックの付いた claude 起動は、承認フックの `--settings` がパスを 6〜9 回（Claude の版による）含むので、たいてい超える。
 * 長いときは inner を一時スクリプトへ書き出して短いコマンドで起動する（スクリプトは実行と同時に自分を消す）。
 */
export const HERDR_TYPED_COMMAND_LIMIT = 900;

function herdrLaunchScriptPath(session: string, scriptDir: string, shell: LaunchShell): string {
  return path.join(scriptDir, `herdr-launch-${session}.${path.basename(shell.file)}`);
}

/** 実行されなかった起動スクリプトの後始末（無ければ何もしない）。 */
function removeHerdrLaunchScript(session: string, scriptDir: string, shell: LaunchShell): void {
  try {
    fs.rmSync(herdrLaunchScriptPath(session, scriptDir, shell), { force: true });
  } catch {
    // 後始末の失敗は起動失敗の報告を妨げない（次の起動で上書きされる）。
  }
}

/**
 * `pane run` へ渡すコマンド。長いときと、`\` か `!` を含むときは、一時スクリプトを書き出す（打ち込む先は利用者の
 * シェルで、fish は引用の中の `\` を、csh は `!` を、ほかのシェルとは違う意味で読む）。
 */
export function herdrPaneRunCommand(
  innerCommand: string,
  session: string,
  scriptDir: string,
  shell: LaunchShell = resolveLaunchShell(),
): string {
  // HERDR_ENV を外す理由は launchHerdrPane の手順 5 を参照。
  const run = `exec env -u HERDR_ENV ${shell.file}`;
  const direct = `${run} ${commandFlag(shell)} ${shellSingleQuote(innerCommand)}`;
  if (Buffer.byteLength(direct) <= HERDR_TYPED_COMMAND_LIMIT && !/[\\!]/.test(innerCommand)) return direct;
  fs.mkdirSync(scriptDir, { recursive: true, mode: 0o700 });
  const script = herdrLaunchScriptPath(session, scriptDir, shell);
  fs.writeFileSync(script, `rm -f -- "$0"\n${innerCommand}\n`, { mode: 0o600 });
  return `${run}${shell.login ? " -l" : ""} ${shellSingleQuote(script)}`;
}

/**
 * tmux へ渡すコマンド。1 つの文字列なら、tmux は利用者の既定のシェルに `-c` で渡す。macOS 以外ではそのシェルがさまざまで、
 * csh や ksh は起動したコマンドの親に残って前面に見え（会話が終わったと見なされる）、csh と fish は引用や代入の読み方も
 * 違う。引数に分けて渡すと、tmux はシェルを通さず、そのまま動かす。
 */
function tmuxLaunchCommand(innerCommand: string, shell: LaunchShell, platform: NodeJS.Platform = process.platform): string[] {
  return platform === "darwin" ? [innerCommand] : [shell.file, "-c", innerCommand];
}

/**
 * `~/.claude.json` の `projects[<dir>].hasTrustDialogAccepted` を true にしておく。
 * claude は canonical パス（シンボリックリンク解決後）をキーに信頼を記録する。失敗は握り潰す。
 */
export function preTrustFolder(dir: string, claudeJsonPath?: string): void {
  try {
    const target = claudeJsonPath ?? path.join(os.homedir(), ".claude.json");
    let key: string;
    try {
      key = fs.realpathSync.native(dir);
    } catch {
      key = standardize(dir);
    }

    let root: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      // 不在/壊れは空から作る。
    }
    const projects =
      typeof root["projects"] === "object" && root["projects"] !== null
        ? (root["projects"] as Record<string, unknown>)
        : {};
    const entry =
      typeof projects[key] === "object" && projects[key] !== null
        ? (projects[key] as Record<string, unknown>)
        : {};
    if (entry["hasTrustDialogAccepted"] === true) return; // 既に信頼済み

    entry["hasTrustDialogAccepted"] = true;
    projects[key] = entry;
    root["projects"] = projects;
    const tmp = target + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(root));
    fs.renameSync(tmp, target);
  } catch {
    // 失敗時は claude 側プロンプトへフォールバック。
  }
}

/**
 * cwd 入力を baseDir 基準で実パスへ解決し、baseDir 配下限定で未存在を自動作成する。
 * `/` 始まり → 絶対採用 / `~` 始まり → ホーム展開 / 相対（空含む）→ `baseDir/<入力>`。
 * `..` 脱出は拒否。不在 + 相対（= base 内側）のみ自動作成。失敗は errorSink へ出し null。
 */
export function resolveWorkdir(
  cwd: string,
  baseDir: string | null,
  errorSink: (message: string) => void,
): string | null {
  let resolved: string;
  let isRelative: boolean;

  if (cwd.startsWith("/")) {
    resolved = standardize(cwd);
    isRelative = false;
  } else if (cwd.startsWith("~")) {
    resolved = standardize(expandTilde(cwd));
    isRelative = false;
  } else {
    if (!baseDir) {
      errorSink(`tailii launch: 相対パスにはベースディレクトリの設定が必要です: '${cwd}'\n`);
      return null;
    }
    const joined = cwd === "" ? baseDir : baseDir + "/" + cwd;
    const candidate = standardize(joined);
    if (!isInsideBase(candidate, baseDir)) {
      errorSink(`tailii launch: 解決先がベースディレクトリの外側です: ${candidate}\n`);
      return null;
    }
    resolved = candidate;
    isRelative = true;
  }

  // 存在チェック。
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(resolved);
  } catch {
    stat = null;
  }
  if (stat !== null) {
    if (!stat.isDirectory()) {
      errorSink(`tailii launch: 作業ディレクトリがファイルです: ${resolved}\n`);
      return null;
    }
    return resolved;
  }

  // 不在: base 配下（相対）のみ自動作成。絶対/`~` の不在は作成せず error。
  if (!isRelative) {
    errorSink(`tailii launch: 作業ディレクトリが存在しません: ${resolved}\n`);
    return null;
  }
  try {
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  } catch (error) {
    errorSink(
      `tailii launch: 作業ディレクトリの作成に失敗しました: ${resolved}: ${String(error)}\n`,
    );
    return null;
  }
}

/**
 * resume 対象の cwd（絶対/`~`）が削除済みの Tailii worktree なら repo ルートへ振り替える。
 * 公式 Claude Code CLI の「worktree が消えていたら起動元ディレクトリで再開」と同じ挙動
 * （deleted-worktree-resume）。振り替え不要・不能なら null。
 * claude の `--resume <id>` はカレントプロジェクトの slug に閉じて検索するため、
 * transcript jsonl を repo ルート側 slug へ移設してから振り替える。
 * 移設に失敗しても振り替え自体は行う（claude 側の未検出エラーの方が dir 不在より情報が多い）。
 */
export function rescueMissingWorktreeCwd(options: {
  cwd: string;
  /** claude の resume 会話 id（transcript 移設用）。codex 等は null。 */
  claudeSessionId: string | null;
  /** `~/.claude/projects` の場所。テスト注入用。 */
  projectsDir?: string;
}): string | null {
  const { cwd, claudeSessionId } = options;
  const root = missingWorktreeFallback(cwd);
  if (root === null) return null;
  const resolved = standardize(cwd);

  if (claudeSessionId !== null) {
    // 会話ログと付帯ディレクトリ（`<slug>/<id>/`、/rewind のファイルスナップショット等）を repo ルート側 slug へ移す
    // （session-workdir-change と共通。移設失敗は claude の resume エラーに委ねる。上のコメント参照）。
    // 移設先に同名の会話ログが既にあれば触らない（上書きも行の書き足しもしない）。
    const projectsDir = options.projectsDir ?? path.join(os.homedir(), ".claude", "projects");
    if (!fs.existsSync(path.join(projectsDir, claudeProjectSlug(root), `${claudeSessionId}.jsonl`))) {
      moveClaudeTranscript({ conversationId: claudeSessionId, toCwd: root, fromCwd: resolved, projectsDir });
    }
  }
  return root;
}

/**
 * resume する会話の会話ログが、渡された cwd の slug に無く別の slug にある（会話中の `/cd`・`EnterWorktree` /
 * `ExitWorktree` で移った、session-workdir-change）なら、会話ログが指す今のフォルダを返す。claude の
 * `--resume <id>` は今のフォルダの slug の中しか探さないため、古い cwd で起動すると会話が見つからない。
 * 今のフォルダが分からない・消えているときは、会話ログを渡された cwd の slug へ移してそのまま使う（null）。
 * 振り替え不要（記録どおり・会話ログが無い）も null。
 */
export function relocatedResumeCwd(options: {
  cwd: string;
  claudeSessionId: string;
  projectsDir?: string;
}): string | null {
  const { cwd, claudeSessionId } = options;
  if (!cwd.startsWith("/") && !cwd.startsWith("~")) return null;
  const resolved = standardize(cwd);
  const projects = options.projectsDir !== undefined ? { projectsDir: options.projectsDir } : {};
  const located = locateClaudeTranscript(claudeSessionId, resolved, projects);
  if (located === null || !located.moved) return null;
  if (located.cwd !== null) {
    try {
      if (fs.statSync(located.cwd).isDirectory()) return located.cwd;
    } catch {
      // 移った先のフォルダが消えている。下で渡された cwd へ戻す。
    }
  }
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  moveClaudeTranscript({ conversationId: claudeSessionId, toCwd: resolved, fromCwd: null, ...projects });
  return null;
}

/** THIS 実行中エントリスクリプトの絶対パスを解決する（フック command 埋め込み用）。 */
export function currentBinaryPath(): string {
  const argv1 = process.argv[1];
  if (argv1 && argv1.length > 0) {
    return standardize(argv1);
  }
  return "tailii";
}
