import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { defaultInjectedPath } from "../commands/launch.js";
import { xmlEscape } from "./quicGateway.js";

const TASK_WAKE_LABEL = "com.tailii.task-wake";
const TASK_WAKE_UNIT = "tailii-task-wake";
const exec = promisify(execFile);

type Run = (command: string, args: readonly string[]) => Promise<string>;
const runCommand: Run = async (command, args) => (await exec(command, args, { timeout: 15_000 })).stdout;

function systemdQuote(value: string): string {
  return JSON.stringify(value.replaceAll("%", "%%"));
}

function taskWakePlist(home: string, injectedPath: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${TASK_WAKE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(join(home, ".local/bin/tailii-host"))}</string>
    <string>hub-wake</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${xmlEscape(home)}</string>
    <key>PATH</key>
    <string>${xmlEscape(injectedPath)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>60</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(home, ".tailii", "hub.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(home, ".tailii", "hub.log"))}</string>
</dict>
</plist>
`;
}

interface InstallTaskWakeOptions {
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  injectedPath?: string;
  configHome?: string;
  run?: Run;
}

export async function installTaskWakeService(options: InstallTaskWakeOptions = {}): Promise<"launchd" | "systemd" | "systemd-login-only"> {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const injectedPath = options.injectedPath ?? defaultInjectedPath();
  const run = options.run ?? runCommand;
  const uid = options.uid ?? process.getuid?.() ?? 501;
  if (platform === "darwin") {
    const domain = `gui/${uid}`;
    const launchctl = (args: string[]) => run("/bin/launchctl", args);
    const service = `${domain}/${TASK_WAKE_LABEL}`;
    // 旧 gateway の同じ launchd ラベルからは予定タスクの起床対応を判断できない。明示設定では別のジョブを設置する。
    // 稼働中の hub がこのジョブなら、setup の再実行で停止しない。
    if (await launchctl(["print", service]).then(() => true, () => false)) return "launchd";
    const dir = join(home, "Library/LaunchAgents");
    const plist = join(dir, `${TASK_WAKE_LABEL}.plist`);
    await mkdir(dir, { recursive: true });
    await mkdir(join(home, ".tailii"), { recursive: true, mode: 0o700 });
    await writeFile(plist, taskWakePlist(home, injectedPath), { mode: 0o644 });
    await launchctl(["bootstrap", domain, plist]);
    await launchctl(["kickstart", service]);
    return "launchd";
  }
  if (platform !== "linux") throw new Error(`タスクの自動起動が未対応の OS です (${platform})`);

  const configHome = options.configHome ?? process.env["XDG_CONFIG_HOME"];
  const dir = join(configHome !== undefined && isAbsolute(configHome) ? configHome : join(home, ".config"), "systemd/user");
  await mkdir(dir, { recursive: true });
  // hub が起動した tmux/herdr のサーバは、hub のアイドル終了・版の入れ替えを越えて会話を維持する。
  await writeFile(join(dir, `${TASK_WAKE_UNIT}.service`), `[Unit]
Description=Tailii scheduled task hub
[Service]
Type=simple
ExecStart=:${systemdQuote(join(home, ".local/bin/tailii-host"))} hub-wake
Environment=${systemdQuote("PATH=" + injectedPath)}
KillMode=process
`);
  await writeFile(join(dir, `${TASK_WAKE_UNIT}.timer`), `[Unit]
Description=Check for Tailii scheduled tasks
[Timer]
OnActiveSec=1s
OnCalendar=*-*-* *:*:00
AccuracySec=1s
Persistent=true
[Install]
WantedBy=timers.target
`);
  await run("systemctl", ["--user", "daemon-reload"]);
  await run("systemctl", ["--user", "enable", "--now", `${TASK_WAKE_UNIT}.timer`]);
  const user = String(uid);
  const linger = await run("loginctl", ["show-user", user, "--property=Linger", "--value"]).catch(() => "");
  if (linger.trim() === "yes") return "systemd";
  // systemd --user を再起動直後（ログイン前）から使えるようにする。
  try {
    await run("loginctl", ["--no-ask-password", "enable-linger", user]);
    return "systemd";
  } catch {
    return "systemd-login-only";
  }
}
