# Codex が適用した権限 v1

`channel_hello` の `codexConfirmedPermissions: 1` を host とアプリが双方で通知する。host の公告はワイヤーへの対応を示す。実行中の Codex App Server が古い、または会話が履歴表示だけの場合、会話の権限は未確認になる。

対応したアプリが開いている Codex 会話へ、host は `codex_confirmed_permissions` を送る。必須欄は `type`、`v: 1`、会話の購読名 `session`、`state`。アプリの編集や応答は無い。

| `state` | 意味 |
| --- | --- |
| `confirmed` | 下記の欄のうち一つ以上を App Server の現行購読で確認できた |
| `unconfirmed` | 表示できる値が得られない |
| `disconnected` | 確認に使用した接続が切れた |

`confirmed` の欄はすべて省略可能。毎回全体を置き換える。その他の状態では値を消す。欠損・未知の値はその欄だけ省略する。

| 欄 | 値 |
| --- | --- |
| `approvalPolicy` | `untrusted`、`on-request`、`never`、`granular` |
| `approvalsReviewer` | `user`、`auto_review`、`guardian_subagent` |
| `sandboxType` | `readOnly`、`workspaceWrite`、`dangerFullAccess`、`externalSandbox` |
| `profileKind` | `builtin`、`custom`、`tailiiStorageProtection` |
| `profileName` | 組み込み名は `:read-only`、`:workspace`、`:danger-full-access`。カスタムは安全に表示できる場合だけ、最大 80 Unicode スカラーの単一行名。Tailii ストレージ保護では省略する |

`sandboxType` は Codex の互換用の種別。組み込み名がある場合は種別と整合するときだけ標準のサンドボックスとして扱う。カスタムの名前が無くても由来は `custom` のまま扱う。プロファイルからファイルシステムやネットワークの制限を推定しない。

Hub は購読と現在の App Server スレッドを照合して、初回の履歴取り込みが終わった後、ライブ更新時、途中参加の履歴取り込みを終えた時に現在値を送る。初回ターンの前は履歴ファイルが未作成のため、作成元の購読で確認した値があれば履歴完了を待たずに送る。切断は履歴取り込み中も直ちに伝える。新しい購読の値が来るまで、アプリ側は確認中とする。値は会話の制御接続ごとにメモリで管理し、履歴や端末キャッシュには保存しない。送信時の指定や個別の承認の判断には使わない。

[ワイヤー例](codex-confirmed-permissions-v1.ndjson)
