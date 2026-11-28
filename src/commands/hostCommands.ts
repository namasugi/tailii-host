// hook / serve の短命プロセスでは、使うサブコマンドの依存だけを読み込む。
export const hostCommands: Record<string, (args: string[]) => Promise<number>> = {
  "engine": async (args) => (await import("../engine/engine.js")).runEngineCommand(args),
  "launch": async (args) => (await import("../commands/launch.js")).runLaunchCommand(args),
  "serve": async (args) => (await import("../approval/broker.js")).runServeCommand(args),
  "hook": async (args) => (await import("../approval/hook.js")).runHookCommand(args),
  "kick": async (args) => (await import("../commands/kick.js")).runKickCommand(args),
  "push-token": async (args) => (await import("../commands/pushTokenCommand.js")).runPushTokenCommand(args),
  "setup": async (args) => (await import("../commands/setup.js")).runSetupCommand(args),
  "doctor": async (args) => (await import("../commands/doctor.js")).runDoctorCommand(args),
  "hub": async (args) => (await import("../hub/hubDaemon.js")).runHubCommand(args),
  "hub-wake": async (args) => (await import("../hub/taskWake.js")).runTaskWakeCommand(args),
  "quic-info": async (args) => (await import("../services/quicGateway.js")).runQuicInfoCommand(args),
  "self-update": async (args) => (await import("../commands/selfUpdate.js")).runSelfUpdateCommand(args),
  "claude-update-worker": async (args) => { await (await import("../updates/claudeUpdater.js")).runClaudeUpdateWorker(args[0] ?? ""); return 0; },
  "codex-update-worker": async (args) => { await (await import("../codex/codexUpdater.js")).runCodexUpdateWorker(args[0] ?? ""); return 0; },
  "api-agent": async (args) => (await import("../commands/apiAgentCommand.js")).runApiAgentCommand(args),
  // AI エージェント（Bot）・スクリプトから会話を始める・送る・読む（tailii-chat-cli）。
  "ops": async (args) => (await import("../ops/command.js")).runOpsCommand(args),
  "chat": async (args) => (await import("../commands/chat/chatCommand.js")).runChatCommand(args),
  "tailii-bot": async (args) => (await import("../commands/tailiiBotCommand.js")).runTailiiBotCommand(args),
  "task": async (args) => (await import("../commands/taskCommand.js")).runTaskCommand(args),
  "agent-guide": async () => (await import("../commands/chat/chatCommand.js")).runAgentGuideCommand(),
};
