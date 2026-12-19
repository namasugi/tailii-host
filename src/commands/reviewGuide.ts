export const REVIEW_USAGE = `使い方
  tailii-host review put [--conversation <会話名か会話ID>] [--add] --json
  tailii-host review show <組のID> --json
  tailii-host review list [--conversation <会話名か会話ID>] --json
  tailii-host review guide
`;

export const REVIEW_GUIDE = `確認カード

利用者が iPhone で目で確かめる点を、1 枚に 1 つの判断で出します。3〜12 枚が目安です。
見出しを 1 行、見てほしい点を 1〜2 文で書いてください。テストや型で確かめられることはテストや型で確認し、好みや目で見る判断をカードにします。
見た目には画像、動きには録画、ページには HTML や動いている URL を添えます。撮れなかったときは、そのことをカードに書いてください。

${REVIEW_USAGE}
put は UTF-8 の JSON を標準入力から読みます。登録できた時点で返るので、利用者の答えを待たずにターンを終えてください。
会話は --conversation、TAILII_CONVERSATION、登録済みの Codex 会話と一致する CODEX_THREAD_ID、同じ作業フォルダで Tailii が動かしている唯一の会話、の順で決まります。決まらない場合は候補から会話名か会話 ID を明示してください。
put は同じ会話の開いている組を閉じて新しい組を作ります。--add は開いている組に追加します。開いている組が必要です。
指摘を直したら、変わったカードだけを同じ id で出し直してください。直したことで見た目が変わったほかのカードも、同じ id で出します。
結果は会話へ発話として届き、show で記録を読めます。

入力
- 組の title は任意で、1 行・60 字までです。cards は 1〜24 枚です。標準入力の上限は 1 MiB です。
- カードの id は任意で、英数字と - の 40 字までです。省略時は c1、c2… が付きます。
- kind は look（見た目）、text（文言）、change（変更）、behavior（動き）、decision（判断）のいずれかです。
- title は 60 字、ask は 200 字までで、いずれも必須です。
- show は 1〜4 件、before は変更前の見せるもの 1 件（任意）です。切り替え用の label は 1 行・60 字までです。
- options はカード独自の指摘候補を 4 件まで（各 30 字）、refs は関連するパス:行を 4 件まで指定できます。
  options には、そのカードに合う具体的な直し方を 2〜3 件入れてください（例「もう少し深く重ねる」「少し浅くする」「元に戻す」）。

見せるもの
- image は path（PNG / JPEG / GIF / WebP / BMP、20 MiB まで）。video は path（MP4 / MOV、100 MiB まで）。
- text は text（Markdown、2,000 字まで）。
- diff は patch（unified diff）、または file と range（working / staged）。差分は先頭の 200 行、20,000 UTF-16 コード単位まで載せます。
- html は path（.html、5 MiB まで）。比べて見せたいときに使います。CSS と画像を中に埋めた 1 ファイルで完結させ、JS・外部通信・フォーム・外部参照は使いません。相対参照があれば登録結果の warnings を確認してください。
- url は url（ポート付きの HTTP ループバック URL）。サーバーを止めると開けなくなるので、残したい姿は画像か動画も付けてください。
- html と url は描画幅を width で指定できます（1〜4096）。
- ファイルは絶対パスか会話の作業フォルダからの相対パスで指定します。ホストは登録時に写しを保存します。1 組の写しの合計は 300 MiB までです。

HTML のひな型（画像は data: URL で埋めます）
<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>今回の変更</title><style>body{margin:0;padding:16px;background:#0a0908;color:#f2ede4;font:16px/1.5 system-ui}h1{font-size:1.2rem}img{max-width:100%;height:auto}figure{margin:0 0 16px}figcaption{color:#ff78ab}</style><main><h1>今回の変更</h1><figure><figcaption>今回</figcaption><!-- 実物の画像や比較内容をここに配置 --></figure></main></html>

例（一つの判断を会話に出す）
tailii-host review put --conversation s-example --json <<'JSON'
{"cards":[{"id":"finish-label","kind":"text","title":"保存のボタン","ask":"この文言で保存後の動作が伝わりますか。","show":[{"type":"text","text":"保存して閉じる"}],"options":["言い回しを変える"]}]}
JSON

--json では標準出力に JSON 1 個を返します。成功は 0、入力の誤りや会話の候補が絞れない場合は 2、対象が見つからない場合は 3、ホストに接続できない場合は 6、応答の時間切れは 7 です。
put の応答が途切れたら、打ち直す前に list で登録結果を確認してください。
エージェントのツール承認は通常どおりです。Codex のサンドボックスで hub ソケットに接続できないときは、当該コマンドのサンドボックス外実行について利用者に明示承認を求めてください。許可を得られなければ入力の下書きを残し、登録できなかったことを伝えてください。
`;
