// 旧 `tailii-host task` は廃止した（2026-12-01）。タスクの操作は `tailii-host ops task` にまとめた。
// 古い手順やスクリプトから呼ばれたときに、移った先が分かるように案内だけを返す。

const MOVED = `tailii-host task は廃止しました。tailii-host ops task を使ってください（tailii-host ops --help）。
  task add                  → ops task create（下書きにして利用者の登録を待つなら --draft）
  task list / show / settings → ops task list / show / settings
  task cancel <タスクID>     → ops task cancel <タスクID>
  task review <タスクID> ... → ops task review <タスクID> (--pass|--redo|--ask) [--attempt <試行番号>] [--note <理由>]
  task resume <タスクID>     → ops task resume <タスクID>
  task pause / task resume   → ops task pause / ops task unpause
`;

/** 終了コードは引数の誤り（2）。`--json` には JSON 1 個を返す。 */
export async function runTaskCommand(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const text = json ? JSON.stringify({ ok: false, error: "task_command_removed", message: MOVED }) + "\n" : MOVED;
  const stream = json ? process.stdout : process.stderr;
  await new Promise<void>((done) => stream.write(text, () => done()));
  return 2;
}
