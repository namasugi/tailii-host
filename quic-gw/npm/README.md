# @tailii/quic-gw-darwin-\*

macOS 向け prebuilt `tailii-quic-gw` バイナリを配布する platform package 群
（[napi-rs](https://napi.rs/) / esbuild と同じパターン）。

- `@tailii/quic-gw-darwin-arm64` — Apple Silicon (arm64)
- `@tailii/quic-gw-darwin-x64` — Intel (x64)

`tailii-host` の依存には入っていない。`tailii setup` と host の自己更新が、host と同じ版・
実行環境の CPU に合う 1 つを registry から取り、integrity を確かめて
`~/.tailii/quic-gw-prebuilt/<版>-darwin-<arch>/tailii-quic-gw` に置く。

**手で編集しない。** `bin/tailii-quic-gw` は CI（`.github/workflows/release.yml`）が
`scripts/stage-prebuilt.mjs` 経由でビルド成果物から配置する。ローカルでの動作確認は
モノレポの `quic-gw/target/release/` からの cargo フォールバックが担う。

QUIC ゲートウェイ本体の設計・ワイヤー仕様は本体リポの `docs/quic-transport.md` を参照。
