# Grimodex

AI統合デスクトップ小説執筆エディタ / AI-integrated desktop novel-writing editor.

---

## What is Grimodex? / Grimodexとは

Grimodex is a desktop novel-writing editor with AI chat and knowledge extraction built in. It's a Novelcrafter-like follower — same shape (manuscript + AI chat + Codex), different stack (Electron + React, local SQLite storage).

The core loop: chat with an AI, extract characters / worldbuilding / snippets from that chat, then pull them into your manuscript. Everything you insert keeps its origin (human / ai / unknown) so you can tell later what came from where.

Grimodexは、AIチャットとナレッジ抽出を組み込んだデスクトップ小説執筆エディタです。位置づけとしてはNovelcrafterライクなフォロワーで、形は同じ（本文 + AIチャット + Codex）ですがスタックが違います（Electron + React、ローカルSQLite保存）。

コアの流れは、AIと会話し、そこから登場人物 / 世界観 / スニペットを抽出して本文に取り込むこと。挿入したテキストは出所（human / ai / unknown）が記録されるので、あとから何がどこから来たか追えます。

---

## User guide / 利用ガイド

利用者向けの現行手順は、リポジトリ管理の[Grimodex User Guide](docs/user-guide/ja/Home.md)にまとめています。インストール、10分クイックスタート、AI接続、保存・復旧、トラブルシューティングを目的別に確認できます。

## Installation / インストール

Download the installer for your platform from the [latest public release](https://github.com/kazormia296/Grimodex/releases/latest).

| Platform | File                           |
| -------- | ------------------------------ |
| Windows  | `.exe`                         |
| macOS    | `.dmg`                         |
| Linux    | `.AppImage`, `.deb`, or `.rpm` |

No runtime required — just install and launch. AI chat works with a cloud API key (OpenRouter / OpenAI / Anthropic), a local Ollama model, or an agentic CLI — see Features below.

最新リリースのページからお使いのOSに合わせたインストーラーを取得してください。ランタイム不要です。AIチャットはクラウドのAPIキー（OpenRouter / OpenAI / Anthropic）、ローカルのOllama、エージェント型CLIのいずれかで利用できます（詳細は下記の機能を参照）。

---

## Screenshots / スクリーンショット

![Write — editor, AI chat, and Codex side-by-side](docs/screenshots/screenshot-write.png)
_Write — エディタ・AIチャット・Codex を並べた執筆ビュー（日本語サンプル「朱の記憶」）_

![Plan — story grid with scene cards](docs/screenshots/screenshot-plan.png)
_Plan — シーンをカードで俯瞰するプランニングビュー_

![Chat — AI chat with conversation history](docs/screenshots/screenshot-chat.png)
_Chat — AIチャットと会話履歴を並べたビュー_

---

## Features / 機能

- **Chapter / scene editor** — Independent TipTap instance per scene, rich text with attribution tracking.
- **Japanese novel typesetting** — Ruby (furigana), emphasis dots (傍点), and a vertical-writing preview.
- **Prose linter** — Deterministic Japanese text checks backed by UniDic morphological analysis.
- **AI chat per scene** — Separate conversation history for each scene.
- **Flexible AI backends** — Bring your own cloud API key (OpenRouter / OpenAI / Anthropic), use an OpenAI-compatible endpoint or supported provider, run a local model via Ollama, or drive an agentic CLI you already use (Claude Code / Codex CLI / OpenCode).
- **MCP server** — Grimodex ships an MCP server, so external agents can read and edit your project.
- **Codex** — Characters, worldbuilding, items, whatever. Extract from chat and reference in-editor.
- **Snippets** — Reusable fragments pulled from chat.
- **Source attribution** — Every inserted range is tagged human / ai / unknown.
- **Local storage** — SQLite (WAL mode) + FTS5 on disk. No account required. Manuscripts leave the device only when you explicitly send context to a configured AI; Electron may also contact services for license validation (paid editions only), update checks, semantic-model downloads, and (in the packaged app only) a fetch of public model information (context lengths and capabilities) from `raw.githubusercontent.com` shortly after each launch and every 24 hours while the app is running (up to 3 attempts per cycle if a request fails); the last one sends no manuscript, settings, or keys and can be turned off under AI settings ("Auto-update model information"), after which only the information bundled with the app is used.

- **チャプター / シーンエディタ** — シーンごとに独立したTipTapインスタンス、帰属追跡つきリッチテキスト。
- **日本語小説向け組版** — ルビ（ふりがな）、傍点、縦書きプレビュー。
- **文章リンター** — UniDic形態素解析ベースの決定論的な日本語文章チェック。
- **シーン単位のAIチャット** — シーンごとに独立した会話履歴。
- **柔軟なAIバックエンド** — クラウドのAPIキー持ち込み（OpenRouter / OpenAI / Anthropic）、OpenAI互換エンドポイントや対応プロバイダー、Ollamaによるローカルモデル、または手持ちのエージェント型CLI（Claude Code / Codex CLI / OpenCode）。
- **MCPサーバー** — GrimodexはMCPサーバーを同梱。外部エージェントからプロジェクトを読み書きできます。
- **Codex** — 登場人物・世界観・アイテムなど。チャットから抽出してエディタ内で参照。
- **スニペット** — チャットから拾った再利用可能な断片。
- **出所追跡** — 挿入されたテキストは human / ai / unknown でタグづけ。
- **ローカル保存** — SQLite（WALモード）+ FTS5。アカウントは必須ではありません。原稿本文が端末外へ出るのは、設定したAIへユーザーが明示的にコンテキストを送る場合です。Electron版では、これとは別にライセンス検証（有償版のみ）、更新確認、意味検索モデル取得、および（配布版だけ）公開のモデル情報（文脈長や機能）を `raw.githubusercontent.com` から、起動のしばらく後と、起動中は24時間ごと（失敗したときは同じ周期の中で最大3回まで）に取得する通信が発生する場合があります。最後の通信は原稿・設定・キーを送らず、AI設定の「モデル情報の自動更新」で止められます（止めると、アプリに同梱の情報だけを使います）。

---

## Stack / 技術スタック

- **Desktop shell:** Electron (Chromium)
- **Frontend:** React 19 + TypeScript (strict)
- **Native bridge:** typed preload IPC + N-API (Rust)
- **Editor:** TipTap / ProseMirror
- **State:** Zustand (global) + Jotai (local)
- **DB:** Drizzle ORM + SQLite/rusqlite, WAL mode, FTS5 enabled
- **Semantic search:** Ruri v3 embeddings (ONNX Runtime) + UniDic morphology (lindera)
- **MCP:** standalone Rust sidecar sharing the application crates
- **Test:** Vitest + Playwright Electron smoke tests

The supported runtime is Electron. The Tauri app package at the `src-tauri` root remains in the tree as frozen legacy code for v1 compatibility and migration validation; active Rust domain crates under `src-tauri/crates/` are shared by the Electron N-API module and the standalone MCP server.

サポート対象のランタイムは Electron です。`src-tauri` 直下の Tauri app package は v1 互換・移行検証用の frozen legacy として残しています。一方、`src-tauri/crates/` の Rust ドメイン実装は Electron の N-API モジュールと standalone MCP サーバーから引き続き共用します。

---

## Development / 開発

Prerequisites: Node.js 22+, pnpm, and a stable Rust toolchain. Python 3 is needed only when regenerating the embedding model. Electron bundles Chromium, so an external web-engine SDK is not required.

```sh
pnpm install
pnpm napi:build          # build the Rust N-API module (first run / after Rust changes)
pnpm electron:dev       # full desktop app in dev
pnpm dev                # frontend only
pnpm electron:build     # production JavaScript build
pnpm electron:package   # native release artifacts + platform package
pnpm test               # frontend tests (Vitest)
pnpm test:electron --run
pnpm electron:smoke
pnpm lint:fix
node --max-old-space-size=6144 node_modules/typescript/bin/tsc --noEmit  # TypeScript 6

cargo check --manifest-path electron/native/grimodex-node/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml --workspace --exclude grimodex --features grimodex-semantic/semantic-embedding
```

### デスクトップ版のライセンス設定

無償版では、`package.json` の `napi:build:release` と `mcp:build:release` の両方で Cargo の `licensing` を指定しません。既存の `license.json` はお礼を表示するために読み取るだけで、試用日数も消費しません。

全面的に有償版へ戻す場合は、両方に `licensing` を追加し、N-API の `legacy-keyring-migration` は維持します。`electron/scripts/verify-release-native.mjs` の期待値、`electron/main/packagingConfig.test.ts` と `scripts/quality/nir1-graph-eval/native-architecture.mjs` の配布条件、`.github/workflows/ci.yml` と `scripts/local-ci-registry.json` の native の段（固定する試験と割り当て表の照合値を含む）も合わせて更新し、`pnpm electron:native:release` で検証します。旧版の試用日数や失効状態も再び判定対象になります。一部の機能のみを有料化する場合は、既存の編集制限と分けて対象機能ごとに利用可否を判定します。

### 型検査

依存を初めて導入した後や共有パッケージの変更後は、先に `pnpm build:workspace:dependencies` を実行します。
TypeScript 6 の初回検査には、上記のとおり CI と同じヒープ上限を指定してください。
移行中は CI の `frontend-static` で TypeScript 6 と 7 の両方の合格を求めます。
普段の編集では次の手順で TypeScript 7 だけを使って確認できます。

```sh
# 初回と tools/typecheck の依存更新時のみ
pnpm --dir tools/typecheck install --ignore-workspace --frozen-lockfile --ignore-scripts
pnpm --dir tools/typecheck run check
```

ESLint やビルド用スクリプトは引き続きルートの TypeScript 6 を使います。
両方の型検査は同じ `tsconfig.json` を読み、差分情報を `.cache/typecheck/` に版ごとに分けて保存します。
CI と同じ設定の照合は `node --test tools/typecheck/config.test.mjs` で実行できます。

### Working with coding agents / コーディングエージェントとの開発

[AGENTS.md](AGENTS.md) is the shared project entrypoint; [CLAUDE.md](CLAUDE.md) loads it for Claude Code.
Task-specific procedures live in [.agents/skills](.agents/skills). Read the references relevant to the
change. Validation scope and PR/release evidence requirements are maintained in the
[quality policy](policies/quality/iron-laws.md#agent-validation) and [local CI runbook](docs/local-ci-runner.md).

共通の入口は [AGENTS.md](AGENTS.md)、個別作業の手順は [.agents/skills](.agents/skills) です。
依頼する際は、期待する結果、変更してよい範囲、完了条件を伝えてください。
調査・文書修正・実装・commit・PR・release は、それぞれ必要な検証と操作範囲が異なります。
この案内は開発手順の参照であり、下記のコントリビューション条件を変更するものではありません。

### First-build setup / 初回ビルドの準備

- **N-API, ONNX Runtime & UniDic** — Run `pnpm napi:build` before the first Electron launch and after native Rust changes. The first Rust build downloads the ONNX Runtime binaries (`ort`) and the UniDic dictionary (`lindera`, embedded for the Japanese prose linter). Network access is required, so the first build is slow.
- **Embedding models** — Large ONNX model files are neither committed nor bundled. The packaged app downloads the language-specific, SHA-256-pinned `model_int8.onnx` from the `semantic-models-v1` GitHub Release on first use; tokenizer files are bundled. Normal development does not require a local model. Only when updating a published model asset, regenerate it from the upstream weights and update the pinned URL/hash:

  ```sh
  pip install "optimum[onnxruntime]" sentencepiece protobuf
  python3 scripts/export-ruri-onnx.py
  ```

  The files are written to `src-tauri/resources/semantic/ruri-v3-30m/` for verification and upload; the ONNX file is not included in the desktop package. Passing `--no-default-features` to a targeted Cargo command remains available for pure-logic work, while the active CI gate explicitly enables `grimodex-semantic/semantic-embedding`.

初回起動前と native Rust 変更後は `pnpm napi:build` を実行してください。初回のRustビルドでは ONNX Runtime バイナリ（`ort`）と UniDic 辞書（`lindera`、日本語リンター用に同梱）がダウンロードされます（ネットワーク必須・初回は時間がかかります）。大きな埋め込みモデルはリポジトリにもデスクトップパッケージにも含めず、言語別の `model_int8.onnx` を初回利用時に `semantic-models-v1` GitHub Release から取得して、固定SHA-256で検証します。tokenizerは同梱済みなので、通常の開発でモデル生成は不要です。配布モデルを更新するときだけ上記exportを実行し、assetのURL/hashも更新してください。pure-logicだけを対象にする個別Cargoコマンドでは`--no-default-features`も使えますが、現行CIは`grimodex-semantic/semantic-embedding`を明示して実経路を検証します。

---

## Contributing / コントリビューション

Bug reports and non-code feedback via Issues are welcome, though response time
isn't guaranteed. Grimodex is not accepting external code contributions or pull
requests at this time. Do not submit patches unless the maintainer has requested
them and separate written contribution terms are in place.

Public source availability and GitHub's in-service fork permission do not grant
permission to reuse, modify, distribute, or commercialize Grimodex. See
[LICENSING.md](./LICENSING.md) for the boundary and contribution policy.

Issue による不具合報告やコードを含まないフィードバックは歓迎します（返信が
遅れる場合があります）。現在、外部からのコードコントリビューションおよび Pull
Request は受け付けていません。メンテナから依頼があり、個別の書面による条件が
整備されている場合を除き、パッチを送付しないでください。

ソースが公開され、GitHub 上で fork できることは、Grimodex を再利用、改変、配布、
または商用化する権利を付与するものではありません。境界とコントリビューション
方針は [LICENSING.md](./LICENSING.md) を参照してください。

---

## License / ライセンス

**Proprietary — All Rights Reserved / プロプライエタリ — 全権利留保。**

The desktop build from this revision requires no purchase or license activation and has no trial time limit. Third-party AI services may charge separately. [Terms of Use v2.1](public/TERMS_en.md) take effect when you accept them in the updated app, even if you previously accepted v2.0.

The source is publicly viewable for reference, security review, and Issue
reporting only. Official binaries may be used under the applicable Grimodex
Terms of Use. See [LICENSE](./LICENSE) and [LICENSING.md](./LICENSING.md).
Third-party components remain under their respective licenses.

このリビジョンからビルドするデスクトップ版には、購入やライセンス認証は不要で、試用期限もありません。外部 AI サービスの利用料は別途かかる場合があります。[利用規約 v2.1](public/TERMS_ja.md) は、更新後のアプリで同意した時点から適用されます。v2.0 に同意済みの場合も再同意が必要です。

ソースは参照、セキュリティ監査および Issue 報告のために公開されています。
公式バイナリは適用される Grimodex 利用規約に基づいて利用できます。詳細は
[LICENSE](./LICENSE) と [LICENSING.md](./LICENSING.md) を参照してください。
第三者コンポーネントには、それぞれのライセンスが引き続き適用されます。
