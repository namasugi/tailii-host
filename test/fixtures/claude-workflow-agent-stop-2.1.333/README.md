# Claude Code 2.1.333 のワークフロー内エージェントの個別停止

使い捨て会話で「ワークフローを使って」と指示し、同じフェーズに 2 体を並べた。各エージェントは前面 Bash の `python3 -c` で短時間待ち、自分の名前を返す。`taskstop` はメイン会話の `TaskStop`、`tui` は `/workflows` の先頭エージェントを選んで `x` で止めた記録。どちらも止めた側の結果は `null` で、もう一方は名前を返してワークフローが完了した。

- サブエージェントの meta・transcript・`journal.jsonl` は `session/subagents/workflows/<run-id>/` にある。journal は停止を `failed`、成功を `result` と記録する。停止した側の transcript には Bash の中断と `[Request interrupted by user for tool use]` が残る。
- メイン会話の `TaskStop` 結果は `task_type: "workflow_agent"`、`task_id` は対象エージェントの ID。`<task-notification>` はワークフロー全体の完了時に届く。停止した 1 体の通知は届かず、全体の通知の集計は `agents_done=1`、`agents_error=0`、`agents_skipped=1`。
- `taskstop/hooks.jsonl` には両方の `SubagentStart` と、完走した側の `SubagentStop` がある。停止した側の `SubagentStop` は発火しなかった。`agent_type` が空の終了イベントは内部の別エージェントで、停止した側とは ID が異なる。

会話から関係する行とフック入力を抽出した。ローカルパスと会話 ID は置換し、API リクエストやアカウント識別子を含む行は除いた。
