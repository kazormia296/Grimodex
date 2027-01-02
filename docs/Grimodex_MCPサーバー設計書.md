# Grimodex MCP サーバー設計書

## 1. 概要

### 目的

Grimodex のプロジェクトデータ（シーン本文、Codex、チャット履歴等）を
**MCP (Model Context Protocol)** サーバーとして公開し、
Claude Code などの AI エージェントから自然言語で操作できるようにする。

### ユースケース

```
ユーザー → Claude Code → MCP Server → Grimodex DB
              ↓
  「第3章のキャラ名を全シーンで置換して」
  「Codexに未登場のキャラがいないか確認して」
  「伏線を整理して未回収のものをリストにして」
  「全体の文体を統一して」
```

### 棲み分け

| 操作タイプ | 担当 |
|-----------|------|
| 1シーンの執筆・対話 | Grimodex 内蔵 AI チャット |
| プロジェクト横断の分析・一括操作 | Claude Code + MCP Server |

### スコープ

- **v1**: 読み取り中心 + Codex・スニペット・伏線・年表の書き込みと、シーン本文の提案
- **v2**: シーン書き込み（ファイル監視連携が前提）
- **v3**: AI チャット履歴の活用、スナップショット操作

---

## 2. アーキテクチャ

### 全体構成

```
┌──────────────────────┐
│    Claude Code       │
│  (MCP Client)        │
└────────┬─────────────┘
         │ stdio (JSON-RPC 2.0)
         │
┌────────▼──────────────────────────────┐
│ shell 別 launcher                     │
│ Tauri: Grimodex 本体 + `mcp`          │
│ Electron: standalone grimodex-mcp     │
└────────┬──────────────────────────────┘
         │ 共通 grimodex-mcp::run_blocking
         │ 直接アクセス
    ┌────┘
    │
┌───▼───┐
│SQLite │
│(WAL)  │
└───────┘
    ▲
    │  ← GUI 起動時の本体と同じ DB を共有
┌───┴────────────────┐
│  Grimodex GUI      │
│  (Tauri/Electron)  │
└────────────────────┘
```

### 設計判断

| 決定事項 | 選択 | 理由 |
|---------|------|------|
| 配置形態 | 実行コア共通・shell 別 launcher | Tauri は本体 + `mcp`、Electron は standalone sidecar + main-owned `--license-file`・`--profile-egress-file`。どちらも GUI 未起動で動作し、同じ `run_blocking` を呼ぶ |
| トランスポート | stdio | ローカル用途、設定がシンプル、MCP 標準 |
| DB 同時アクセス | WAL モード + busy_timeout | 読み取り中心。書き込みは Codex・スニペット・伏線・年表と本文の提案 |
| シーン書き込み | v1 では直接の書き込みは不可（`propose_scene_body` の提案だけ） | エディタ内バッファとの競合を回避 |
| コンテンツ形式 | Markdown テキスト | Claude Code が処理しやすい。ProseMirror JSON は返さない |
| Rust SDK | `rmcp` クレート | 公式 Rust SDK、tokio ベース |

### Cargo ワークスペース構成

**現状の実装** (`src-tauri/crates/grimodex-mcp/`):

```
src-tauri/
├── Cargo.toml          ← workspace root (members は crates/ の 9 クレート)
├── src/                ← 既存の Tauri アプリ
├── crates/
│   ├── grimodex-core/        ← 共有ドメイン
│   ├── grimodex-db/          ← 共有 DB 実装
│   ├── grimodex-mcp/         ← lib + bin の二段構成
│   │   ├── Cargo.toml        ← [lib] grimodex_mcp + [[bin]] grimodex-mcp
│   │   └── src/
│   │       ├── lib.rs         ← 本体 (pub Cli / run / run_blocking + ログ設定)
│   │       ├── main.rs        ← standalone bin の薄い shim (run_blocking を呼ぶだけ)
│   │       ├── server.rs      ← rmcp `ServerHandler` (`GrimodexServer`)
│   │       ├── license_gate.rs     ← write ツールのライセンスゲート
│   │       ├── chronicle_snapshot.rs ← `get_chronicle_state` の組み立て
│   │       ├── tools/
│   │       │   ├── mod.rs
│   │       │   ├── project.rs
│   │       │   ├── tree.rs
│   │       │   ├── scene.rs
│   │       │   ├── codex.rs
│   │       │   ├── foreshadow.rs
│   │       │   ├── timeline.rs
│   │       │   ├── search.rs
│   │       │   ├── chat.rs
│   │       │   ├── snippets.rs
│   │       │   ├── stats.rs
│   │       │   ├── chronicle.rs
│   │       │   ├── context.rs
│   │       │   └── lint.rs    ← Linter DTO（型のみ Phase 1 で凍結、コマンドは未実装）
│   │       ├── db.rs          ← DB 接続 (rusqlite + WAL) + 型付きクエリ
│   │       ├── convert.rs     ← ProseMirror JSON → Markdown 変換
│   │       └── sanitize.rs    ← Phase 3 書き込みツール向け入力検証
│   └── grimodex-lint/         ← Lint エンジン（別設計書参照）
```

※ 現状未実装: `content.rs`（シーン本文はファイルではなく `tree_nodes.content` から読む。後述 §5 参照）。

MCP が依存する共有クレートは `grimodex-core` と `grimodex-db` で、書き込みは主に `grimodex-db` の共有実装を呼ぶ。
読み取りの SQL は主に MCP 側の `db.rs` にある。

### エントリポイント（実行コア共通・shell 別起動）

MCP の実行コアは `grimodex-mcp` crate の `run_blocking()` に統一する一方、外部 MCP
client が spawn する実行ファイルと先頭引数は desktop shell ごとに異なる。

- **Tauri**: 本体アプリバイナリを `mcp` サブコマンド付きで起動する。
  `src-tauri/src/main.rs` が Tauri 初期化の**前**に argv を見て分岐し、
  `argv[1] == "mcp"` のとき `grimodex_mcp::run_blocking()` を呼ぶため GUI は開かない。
  本体 `grimodex` crate から `grimodex-mcp` への依存は一方向。
- **Electron**: 本体 GUI ではなく、package に同梱した standalone sidecar を直接起動する。
  macOS / Windows は `resources/bin/grimodex-mcp[.exe]`、packaged Linux は起動時に更新する
  `<userData>/bin/grimodex-mcp` を使う。Electron main が sidecar の絶対 path と
  `<userData>/license.json`・`<userData>/profile-egress.json` の絶対 path を決定し、
  `--license-file <absolute-path> --profile-egress-file <absolute-path>` として先頭引数へ固定する。
  renderer はこれらの path を選べない。

standalone `[[bin]]` は Electron の product sidecar に加え、dev / CI / headless の lean
実行経路としても残置する。本体バイナリが load-time link する `ort` や Linux の
`libwebkit2gtk` を必要としないため、GUI 非依存の検証にも使える（[[#6 設定]] 参照）。

### DB 接続

```rust
// grimodex-mcp/src/db.rs
use rusqlite::Connection;

pub fn open_db(workspace_path: &Path) -> Result<Connection> {
    let db_path = workspace_path.join("grimodex.db");
    let conn = Connection::open(&db_path)?;

    // Grimodex 本体と同じ PRAGMA 設定
    conn.execute_batch("
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
    ")?;

    Ok(conn)
}
```

---

## 3. MCP Tools

### 3.1 プロジェクト情報

#### `get_project`

プロジェクトの基本情報を取得する。

```json
{
  "name": "get_project",
  "description": "プロジェクトのタイトル、ジャンル、文体設定、AI指示などの基本情報を取得する",
  "inputSchema": {
    "type": "object",
    "properties": {},
    "required": []
  }
}
```

**戻り値:**
```json
{
  "id": "uuid",
  "title": "影の回廊",
  "genre": "ファンタジー",
  "pov": "一人称",
  "tense": "現在形",
  "language": "ja",
  "style_guide": "比喩は視覚的なものを優先...",
  "ai_instructions": "...",
  "created_at": "...",
  "updated_at": "..."
}
```

---

### 3.2 シーン・構造

#### `list_tree`

章・シーン・ノートのツリー構造を取得する。

```json
{
  "name": "list_tree",
  "description": "プロジェクトの章・シーン・ノートのツリー構造を階層的に取得する。各ノードのタイトル、種類(folder/scene/note)、ステータス、あらすじを含む",
  "inputSchema": {
    "type": "object",
    "properties": {
      "node_type": {
        "type": "string",
        "enum": ["folder", "scene", "note"],
        "description": "フィルタ: 指定した種類のノードのみ返す"
      },
      "status": {
        "type": "string",
        "enum": ["outline", "draft", "complete", "revision", "final"],
        "description": "フィルタ: 指定したステータスのノードのみ返す"
      }
    },
    "required": []
  }
}
```

※ `node_type`・`status` で絞ると、一致する行を読む順で返す。一致する行は、最も近い一致する祖先の
`children` に入り、無ければ最上位に出る。

**戻り値:**
```json
[
  {
    "id": "uuid",
    "node_type": "folder",
    "title": "第1章 目覚め",
    "synopsis": null,
    "status": null,
    "sort_order": "...",
    "children": [
      {
        "id": "uuid",
        "node_type": "scene",
        "title": "朝の教室",
        "synopsis": "主人公が異変に気づく場面",
        "status": "draft",
        "sort_order": "...",
        "children": []
      }
    ]
  }
]
```

#### `read_scene`

シーンの本文を Markdown で取得する。

```json
{
  "name": "read_scene",
  "description": "指定したシーンの本文をMarkdown形式で取得する。シーンIDまたはタイトル（部分一致）で指定可能",
  "inputSchema": {
    "type": "object",
    "properties": {
      "scene_id": {
        "type": "string",
        "description": "シーンのUUID"
      },
      "title": {
        "type": "string",
        "description": "シーンのタイトル（部分一致検索）"
      }
    },
    "required": []
  }
}
```

**戻り値:**
```json
[
  {
    "id": "uuid",
    "title": "朝の教室",
    "synopsis": "主人公が異変に気づく場面",
    "status": "draft",
    "parent_id": "uuid",
    "sort_order": "...",
    "created_at": "...",
    "updated_at": "...",
    "content": "　教室に入ると、いつもと空気が違った。\n\n..."
  }
]
```

※ `title` 指定は部分一致したノードをすべて返す。ID・タイトルの指定は種類を絞らないため、フォルダも返りうる（`read_scenes_batch` の `scene_ids` も同じ）。

#### `read_scenes_batch`

複数シーンの本文を一括取得する。

```json
{
  "name": "read_scenes_batch",
  "description": "複数シーンの本文を一括でMarkdown形式で取得する。章単位やステータスでフィルタ可能",
  "inputSchema": {
    "type": "object",
    "properties": {
      "scene_ids": {
        "type": "array",
        "items": { "type": "string" },
        "description": "取得するシーンIDの配列"
      },
      "parent_id": {
        "type": "string",
        "description": "指定した章(folder)の直下のシーンを取得"
      },
      "status": {
        "type": "string",
        "enum": ["outline", "draft", "complete", "revision", "final"],
        "description": "指定したステータスのシーンのみ取得"
      },
      "limit": {
        "type": "integer",
        "default": 20,
        "maximum": 50,
        "description": "最大取得シーン数（デフォルト20、上限50）"
      }
    },
    "required": []
  }
}
```

※ 現状の実装: `scene_ids` を渡した場合は先頭から最大 50 件、`parent_id`/`status` 指定で全シーン取得した場合も 50 件で切り詰める。`limit` パラメータは未実装（常に上限 50）。戻り値は `read_scene` と同じ形の配列。

---

### 3.3 全文検索

#### `search_project`

FTS5 トリグラムインデックスを使った横断検索。日本語対応。

※ ツール名は実装上 `search_project`（MCP クライアントが汎用 `search` と
衝突しないよう接尾辞を付けている）。

```json
{
  "name": "search_project",
  "description": "プロジェクト全体をFTS5全文検索する。シーン、Codexエントリ、スニペット、チャット履歴を横断的に検索。日本語対応（トリグラムトークナイザ）",
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": {
        "type": "string",
        "description": "検索クエリ（最大 500 バイト、`*` は 3 個まで。3 文字以上の語を OR で検索し、AND/OR/NOT などの演算子は解釈しない）"
      },
      "scope": {
        "type": "string",
        "enum": ["all", "scenes", "codex", "snippets", "chat"],
        "description": "検索対象を限定する。省略時は \"all\""
      },
      "limit": {
        "type": "integer",
        "default": 20,
        "description": "種類ごとの最大結果数（1-50）"
      }
    },
    "required": ["query"]
  }
}
```

**戻り値:**
```json
[
  {
    "source_type": "scene",
    "id": "uuid",
    "title": "朝の教室",
    "excerpt": "主人公が異変に気づく場面"
  },
  {
    "source_type": "codex",
    "id": "uuid",
    "title": "真田陽介",
    "excerpt": "主人公。22歳、魔法工学科の学生。"
  }
]
```

Codex（設定資料）の検索は、1 回の検索で読む件数を 5,000 件までにする。その上限に達し、さらに候補が残っている時だけ、応答の 2 つ目の text block に英語の 1 文で打ち切りを知らせる。1 つ目の block（上の配列）の形は変わらない。

※ `excerpt` は一致箇所の抜粋ではない。scene はあらすじ、codex は `summary`、snippet は `tags_cache`、
chat は本文の先頭 300 字。chat の `id` はメッセージの id で、`title` は会話の題名。
scene の検索にノート（`node_type = 'note'`）は含まない。

---

### 3.4 Codex（設定資料）

#### `list_codex_entries`

Codex エントリの一覧を取得する。

> **AI に秘匿（`context_mode = 'hidden'`）の Codex は、Codex の読み出し系 tool のどれにも返さない。**
> 一覧、`get_codex_entry`（名前指定と子の列挙を含む）、`find_related_entries`、`search_codex_by_tags`、
> `search_project` の Codex 検索、件数（`get_project_stats`・`list_codex_tags`）、作品全体の帰属集計、
> `get_writing_context` が対象で、base の `context_mode` が `always`・`mentioned`・`suppress` でない項目と、
> hidden でない不明な値の Phase 上書きを持つ項目を除く。
> `list_codex_tags` は、除いた項目だけに付いたタグを返さない（どの項目にも付いていないタグは 0 件で返す）。
> id 指定（`get_codex_entry` の `entry_id`、`update_codex_entry`）は base の `context_mode` だけで判定する。
> hidden の `entry_id` を渡した応答は、存在しない id と同じ（汎用の internal error）。
> 一覧と検索は、`suppress`・`mentioned`・`always` の項目を従来どおり返す。

```json
{
  "name": "list_codex_entries",
  "description": "Codex（設定資料）エントリの一覧を取得する。キャラクター、場所、アイテム等のカテゴリでフィルタ可能",
  "inputSchema": {
    "type": "object",
    "properties": {
      "type_slug": {
        "type": "string",
        "description": "エントリタイプのslugでフィルタ (例: character, location, item, lore)"
      },
      "tag": {
        "type": "string",
        "description": "タグ名でフィルタ"
      }
    },
    "required": []
  }
}
```

※ 現状の実装ではパラメータ名は `type_slug`（予約語 `type` を避けるため）。

**戻り値:**
```json
[
  {
    "id": "uuid",
    "project_id": "uuid",
    "parent_id": null,
    "type_slug": "character",
    "name": "真田陽介",
    "aliases": "[\"陽介\",\"真田\"]",
    "summary": "主人公。22歳、魔法工学科の学生。",
    "tags_cache": null,
    "context_mode": "mentioned",
    "created_at": "...",
    "updated_at": "...",
    "version": 3
  }
]
```

※ `aliases` は JSON 配列を文字列にした値。

#### `get_codex_entry`

Codex エントリの詳細を取得する。

```json
{
  "name": "get_codex_entry",
  "description": "指定したCodexエントリの完全な詳細を取得する。プロフィール項目、フェーズ情報、関連タグを含む",
  "inputSchema": {
    "type": "object",
    "properties": {
      "entry_id": {
        "type": "string",
        "description": "エントリのUUID"
      },
      "name": {
        "type": "string",
        "description": "エントリ名で検索（部分一致）"
      }
    },
    "required": []
  }
}
```

**戻り値:**
```json
[
  {
    "id": "uuid",
    "project_id": "uuid",
    "parent_id": null,
    "type_slug": "character",
    "name": "真田陽介",
    "aliases": "[\"陽介\",\"真田\"]",
    "summary": "主人公。22歳、魔法工学科の学生。",
    "tags_cache": null,
    "context_mode": "mentioned",
    "created_at": "...",
    "updated_at": "...",
    "version": 3,
    "content": "真田陽介は魔法工学科の3年生で...(Markdown)",
    "notes": "第8章で覚醒イベント予定 (Markdown)",
    "icon": null,
    "children_budget": "compact",
    "detail_values": [
      { "definition_name": "年齢", "field_type": "text", "value": "22" }
    ],
    "phases": [
      {
        "id": "uuid",
        "label": "覚醒後",
        "summary_override": "覚醒後の陽介は...",
        "content_override": null,
        "context_mode_override": null,
        "anchor_node_id": "uuid",
        "created_at": "...",
        "updated_at": "..."
      }
    ],
    "tags": ["主要キャラ", "工学科"],
    "children": [],
    "source_chat_message_id": null
  }
]
```

※ `name` 指定は部分一致した項目をすべて返す。`content`・`notes` は Markdown に変換し、`phases` の
`content_override` は保存値のまま返す。`detail_values` は `include_in_context` の項目だけ。
`children` の要素は一覧と同じ形。

> **`phases` は、hidden の Phase の分を返さない。** `context_mode_override` が `hidden`（または不明な値）の Phase は、
> 行ごと（id・label・要約／本文の上書き・mode・anchor）除き、外した印は付けない（Phase が元から無い項目と同じ形になる）。
> `context_mode_override` が空（NULL）の Phase と、`always`・`mentioned`・`suppress` を明示した Phase は返す。
> hidden の Phase は項目そのものを閉じない（DR-PHC-1）。
> tool の `description` と入出力の形は変えない（DR-MP4-45）。

#### `create_codex_entry`

新しい Codex エントリを作成する。

```json
{
  "name": "create_codex_entry",
  "description": "新しいCodexエントリを作成する。キャラクター、場所、アイテム、設定などの設定資料を追加",
  "inputSchema": {
    "type": "object",
    "properties": {
      "request_id": {
        "type": "string",
        "description": "書き込みの要求 ID（同じ書き込みの再送にだけ同じ値を使う）"
      },
      "name": {
        "type": "string",
        "description": "エントリ名（必須、UTF-8 で最大 255 バイト）"
      },
      "type_slug": {
        "type": "string",
        "description": "エントリタイプ slug (例: character, location, item, lore)"
      },
      "aliases": {
        "type": "array",
        "items": { "type": "string" },
        "description": "別名リスト（本文中のハイライト検出に使用、最大 50 個・各 100 バイト）"
      },
      "summary": {
        "type": "string",
        "description": "概要（AI コンテキストに注入される要約文、最大 2000 バイト）"
      },
      "content": {
        "type": "string",
        "description": "詳細な説明（プレーンな Markdown、最大 1 MB）。内部で ProseMirror JSON に変換して保存"
      },
      "tags": {
        "type": "array",
        "items": { "type": "string" },
        "description": "タグ名のリスト（未登録のタグは新規作成される）"
      }
    },
    "required": ["request_id", "name", "type_slug"]
  }
}
```

戻り値: `{ "id", "version", "message" }`

※ 現状未実装: `parent_id`（子エントリとして作成する経路）。  
※ 実装追加: `tags`（作成と同時にタグを付与）。

#### `update_codex_entry`

既存の Codex エントリを更新する。

```json
{
  "name": "update_codex_entry",
  "description": "既存のCodexエントリを更新する。指定したフィールドのみ更新される",
  "inputSchema": {
    "type": "object",
    "properties": {
      "request_id": {
        "type": "string",
        "description": "書き込みの要求 ID（同じ書き込みの再送にだけ同じ値を使う）"
      },
      "entry_id": {
        "type": "string",
        "description": "更新するエントリのUUID"
      },
      "base_version": {
        "type": "integer",
        "description": "読み取りか直前の書き込みが返した version"
      },
      "name": { "type": "string" },
      "aliases": {
        "type": "array",
        "items": { "type": "string" }
      },
      "summary": { "type": "string" },
      "content": { "type": "string", "description": "Markdown（最大 1 MB、内部で ProseMirror JSON に変換）" },
      "tags": {
        "type": "array",
        "items": { "type": "string" },
        "description": "タグ名のリスト（既存のタグを置き換える。[] で全部外す。（[] を除き）名前がすべて空か空白だけのリストは拒否する）"
      }
    },
    "required": ["request_id", "entry_id", "base_version"]
  }
}
```

戻り値: `{ "id", "version", "message" }`

---

### 3.5 チャット履歴

> **秘匿の Codex に紐づく会話は返さない。** `list_chat_sessions`・`read_chat_history`・
> `search_project` の chat 検索は、会話が紐づく Codex 項目（`codex_anchor_id`）が一覧に出ない条件
> （§3.4）に当たる会話を除く。`read_chat_history` にその `session_id` を渡すと空の配列を返す。
> その条件に当たる項目の抽出元のメッセージ（項目の `source_chat_message_id`、または
> `metadata.extractedCodex` がその項目を指すもの）も除き、`message_count` にも数えない。
> `metadata` の `tool_calls` は返さない。

#### `list_chat_sessions`

チャットセッション一覧を取得する。

```json
{
  "name": "list_chat_sessions",
  "description": "チャットセッションの一覧を取得する。シーン単位のセッションとその概要を確認できる",
  "inputSchema": {
    "type": "object",
    "properties": {
      "node_id": {
        "type": "string",
        "description": "特定のツリーノード（シーン等）に紐づくセッションのみ取得"
      }
    },
    "required": []
  }
}
```

※ パラメータ名は実装上 `node_id`（チャットセッションはシーン以外のノードにも紐づき得るため）。

#### `read_chat_history`

チャットセッションのメッセージ履歴を取得する。

```json
{
  "name": "read_chat_history",
  "description": "指定したチャットセッションのメッセージ履歴を取得する。AIとの過去の議論内容を確認できる",
  "inputSchema": {
    "type": "object",
    "properties": {
      "session_id": {
        "type": "string",
        "description": "チャットセッションのUUID"
      },
      "anchors_only": {
        "type": "boolean",
        "default": false,
        "description": "アンカーメッセージのみ取得 (Tier 1+2)。具体的には: role='user' のすべてのメッセージ、Codex/Snippet として抽出された AI メッセージ、Editor に挿入された AI メッセージ。汎用的な雑談や未採用の候補出力など Tier 3 のメッセージは除外される"
      },
      "limit": {
        "type": "integer",
        "default": 100,
        "maximum": 200,
        "description": "最大メッセージ数（1-200、デフォルト 100）"
      }
    },
    "required": ["session_id"]
  }
}
```

**互換性ノート (旧 `starred_only` パラメータ)**: v1 初期では `starred_only` (boolean)
パラメータが存在したが、⭐スター機能廃止に伴い `anchors_only` に置換された。
クライアント実装は `anchors_only` を使用すること。
サーバは互換性のため `starred_only` を受け付けた場合 `anchors_only` として
解釈するが、deprecation 警告をログに出す。

---

### 3.6 スニペット

#### `list_snippets`

スニペット（抽出されたテキスト断片）の一覧を取得する。

```json
{
  "name": "list_snippets",
  "description": "チャットやシーンから抽出されたスニペットの一覧を取得する",
  "inputSchema": {
    "type": "object",
    "properties": {
      "tag": {
        "type": "string",
        "description": "タグ名でフィルタ（部分一致）"
      },
      "limit": {
        "type": "integer",
        "default": 50,
        "maximum": 100,
        "description": "最大取得件数（1-100、デフォルト 50）"
      }
    },
    "required": []
  }
}
```

戻り値はスニペットの `content`（ProseMirror JSON）を Markdown に変換した形で返す。

---

### 3.7 統計・分析

#### `get_project_stats`

プロジェクトの統計情報を取得する。

```json
{
  "name": "get_project_stats",
  "description": "プロジェクト全体の統計情報を取得する。文字数、シーン数、章ごとの内訳、Codexエントリ数、ステータス分布を含む",
  "inputSchema": {
    "type": "object",
    "properties": {},
    "required": []
  }
}
```

**戻り値（現状の実装）:**
```json
{
  "scene_count": 42,
  "folder_count": 12,
  "status_distribution": [
    ["draft", 18],
    ["complete", 12],
    ["outline", 5],
    ["revision", 5],
    ["final", 2]
  ],
  "codex_entry_count": 41,
  "codex_by_type": [
    ["character", 15],
    ["item", 12],
    ["location", 8],
    ["lore", 6]
  ]
}
```

**将来拡張（未実装）**: `totalWordCount`、章単位の `chaptersBreakdown`、
プロジェクト全体の `attribution`（人間 vs AI 比率）。  
帰属比率は別ツール `get_attribution_report` で取得する。

#### `get_attribution_report`

帰属（AI/人間）の詳細レポートを取得する。

```json
{
  "name": "get_attribution_report",
  "description": "各シーンのAI/人間のテキスト寄与率を詳細に取得する",
  "inputSchema": {
    "type": "object",
    "properties": {
      "scene_id": {
        "type": "string",
        "description": "特定シーンのレポートのみ取得。省略時は全シーン"
      }
    },
    "required": []
  }
}
```

---

### 3.8 ツール一覧（サマリ）

| ツール名 | 読/書 | v1 | 概要 |
|---------|------|-----|------|
| `list_projects` | R | o | プロジェクト一覧（pinned 時は bound 1 件のみ・XPROJ） |
| `select_project` | — | o | current project 切替（`--all-projects` 必須・pinned 時拒否） |
| `get_project` | R | o | プロジェクト基本情報 |
| `list_tree` | R | o | ツリー構造一覧 |
| `read_scene` | R | o | シーン本文（Markdown） |
| `read_scenes_batch` | R | o | 複数シーン一括取得 |
| `search_project` | R | o | FTS5 横断検索 |
| `list_codex_entries` | R | o | Codex 一覧 |
| `get_codex_entry` | R | o | Codex 詳細 |
| `create_codex_entry` | W | o | Codex 新規作成（knowledgeWrite gate） |
| `update_codex_entry` | W | o | Codex 更新（knowledgeWrite gate） |
| `create_snippet` | W | o | Snippet 新規作成（knowledgeWrite gate） |
| `propose_scene_body` | W | o | シーン本文を accept/reject 用にステージ（bodyWrite gate） |
| `list_chat_sessions` | R | o | チャットセッション一覧 |
| `read_chat_history` | R | o | チャット履歴取得 |
| `list_snippets` | R | o | スニペット一覧 |
| `get_project_stats` | R | o | プロジェクト統計 |
| `get_attribution_report` | R | o | 帰属レポート |
| `list_codex_tags` | R | o | Codex タグ一覧（usageCount 付き） |
| `search_codex_by_tags` | R | o | タグ OR 検索で Codex エントリ取得 |
| `find_related_entries` | R | o | 起点エントリ名/別名から関連 Codex 探索 |
| `get_chapter_summaries` | R | o | folder 単位のシーン synopsis 一覧 |
| `list_open_foreshadows` | R | o | 未回収・未放棄伏線一覧（secret 値にかかわらず。`include_settled=true` で回収済みも含め、`settled: true` を表示。放棄は常に除外） |
| `get_foreshadow_detail` | R | o | 単一伏線の詳細（setups / payoff） |
| `create_foreshadow` | W | o | 伏線新規作成（knowledgeWrite gate・secret は schema 非公開。true は拒否、false／省略は 0・tracked: undo_journal+change_event を 1tx 記録） |
| `update_foreshadow` | W | o | 伏線更新（knowledgeWrite gate・project スコープ・secret 指定は true／false とも拒否・tracked 同上。`base_version` による版の照合） |
| `get_scene_timeline_neighbors` | R | o | story-time 前後シーン（最大各3件） |
| `get_writing_context` | R | o | curated context 一発集約（project / 章outline / storySoFar / シーン本文MD+intent / timeline近傍 / シーン伏線+未回収・未放棄伏線(secret 値にかかわらず) / codex mention+always。cap超過はdropped数で報告） |
| `list_events` | R | o | 作中年表イベント一覧（作中順・`events.secret` による除外なし・kind フィルタ可・primaryCharacter は codex 名解決）。任意の `scene_id`（執筆中の場面）を受け付ける。開示の場面は、作者の開示場面（`events.author_reveal_scene_id`）が空でなければそれを使い、空なら `reveal_scene_id` を使う。作者の開示場面が読む順に無い場合も `reveal_scene_id` には切り替えない。開示の場面が読む順にある出来事には `revealScene: {id, title, revealedToReader?}` を付与し、`scene_id` が開示場面と同じか後なら `revealedToReader: true`、前なら `false`。省略時は `revealedToReader` を省略する。指定した `scene_id` が読む順に無く、印の付く出来事がある場合は `revealSceneNote` を返す。 |
| `get_event_detail` | R | o | 単一イベント詳細（`events.secret` にかかわらず project 内の出来事を返す。参加者 / 紐づきシーン / 因果）。任意の `scene_id` を受け付け、開示の場面（作者の開示場面を優先する。決め方は `list_events` と同じ）が読む順にあれば `revealScene: {id, title, revealedToReader?}` として返す。`revealedToReader` の判定と `revealSceneNote` は `list_events` と同じ。 |
| `get_character_timeline` | R | o | 人物の作中経歴（primary/participant 関与イベントを作中順・secret 値による除外なし・各時点の ageAtEvent。存在しない・使えない codex_id は null）。任意の `scene_id` を受け付け、開示の場面（作者の開示場面を優先する。決め方は `list_events` と同じ）が読む順にあれば `revealScene: {id, title, revealedToReader?}` として返す。`revealedToReader` の判定と `revealSceneNote` は `list_events` と同じ。 |
| `get_chronicle_state` | R | o | シーン作中時刻の世界状態スナップショット（全イベントを入力。現在地と前後は日時で決める（`grimodex-core` の `chronicle_order`）。**in-app と同一 JSON schema**・fixture で TS↔Rust drift を gate） |
| `create_event` | W | o | 作中年表イベント作成（knowledgeWrite gate・tracked: change_event domain='event' + undo_journal surface='mcp'）。`secret` は廃止（`true` は拒否、`false` は無視）。`reveal_scene_id` は開示の場面として保存する場面 ID。省略・空文字は未指定。 |
| `update_event` | W | o | イベント更新（渡したフィールドのみ・project スコープ・tracked。XPROJ=他プロジェクト id は no-op→not found。**現在の主な人物・場所が AI に秘匿（hidden）の人物の出来事は、その欄を変更できない**〔ここでの hidden は、base が `always`・`mentioned`・`suppress` でないか、hidden でない不明な値の Phase 上書きを持つ人物。hidden の Phase だけの人物は含まない。他の欄の更新は通る。拒否は汎用の internal error〕）。`secret` は廃止（`true` は拒否、`false` は無視）。視点人物（`primary_codex_id`）・場所（`location_codex_id`）・開示の場面（`reveal_scene_id`）は、省略すると変更せず、空文字で解除する。この 3 欄の `null` は欄名付きの `invalid args` で拒否する。作者が入力した値は `--all-projects` 接続では保持し、書き込みを許可された固定作品接続では個別承認なしで更新・解除できる。明示ロックはどちらの接続でも適用される。この行の開示の場面は `reveal_scene_id` の欄で、作者の開示場面（`events.author_reveal_scene_id`）とは別の欄。作者の開示場面は、`create_event` を含む MCP の道具に引数が無く、固定作品接続でも設定・変更・解除できない。作者の開示場面がある間は、`reveal_scene_id` を変えても読みの `revealScene` は変わらない。 |
| `delete_event` | W | o | イベント削除（participants/scene/relation を cascade・削除前スナップショットを undo before に格納）作者の出来事の削除は拒否する。これとは別に、作者の開示場面（`events.author_reveal_scene_id`）がある出来事の削除も、固定作品接続を含めて拒否し、理由を `invalid_params` で返す。 |
| `stamp_scene_event` | W | o | シーンにイベントを stamp（scene/event とも active project 必須） |
| `unstamp_scene_event` | W | o | scene↔event の stamp 解除 |
| `set_event_participants` | W | o | イベント参加者集合を置換（全削除→再挿入。**AI に秘匿（`update_event` の行と同じ判定）の既存の参加者は、要求に無くても残す**〔読みが伏せる集合と同じ。MCP の AI は、見えない参加者を消せない〕） |
| `add_event_relation` | W | o | 因果エッジ追加（cause→effect。自己ループ禁止・両端 active project 必須） |
| `remove_event_relation` | W | o | 因果エッジ削除 |
| `write_scene` | W | v2 | シーン本文書き込み |
| `create_scene` | W | v2 | シーン新規作成 |
| `update_scene_metadata` | W | v2 | シーンメタデータ更新 |
| `semantic_search` | R | defer | セマンティック検索（§3.11・モデルパス解決が前提） |

**書き込みの必須引数と再送**: `propose_scene_body` を除く 13 の書き込みは `request_id` が必須。
`update_codex_entry`・`update_foreshadow`・`update_event`・`delete_event`・`set_event_participants` は
`base_version`（読み取りか直前の書き込みが返した `version`）も必須で、古い版は失敗する。
`create_event` の日付必須は撤回し、日付なしなら開始・終了の日と分を省き、両粒度を `none` または省略として置き場に追加できる（`precision` は日付がある場合のみ必須。DR-CED-26）。
`request_id` は同じ書き込みの再送にだけ使う。同じ内容の再送は前の結果を返し、内容が違う場合や
元の要求が MCP でない場合は失敗する（元の書き込みの後に対象の状態が変わった場合も失敗することがある）。
`create_event`・`update_event`・`set_event_participants` に秘匿の人物・場所（`update_event` の行と
同じ判定）の id を渡すと、存在しない id と同じ応答になる。作者の欄の保護と失敗の応答は §7。

**`tools/list` 件数（現行）**: プロジェクト管理 2（`list_projects` / `select_project`）
+ 読み取り 24 + 書き込み 14 = **40 ツール**
（write 14 = create_codex_entry / update_codex_entry / create_snippet / propose_scene_body
/ create_foreshadow / update_foreshadow / create_event / update_event / delete_event /
stamp_scene_event / unstamp_scene_event / set_event_participants / add_event_relation /
remove_event_relation。うち年表 8 種が 2026-06 追加（in-app agent の `agent_event_*` と
tracked-write parity）。read 24 = 従来 20 + 年表 read 4（list_events / get_event_detail /
get_character_timeline / get_chronicle_state）。
`select_project` は DB を書かずセッションの current project を切替えるだけ。
write_scene 等の scene 書き込みは v2 で未実装ゆえ tools/list に出ない。
`semantic_search` は defer（§3.11）ゆえ tools/list に出ない）。
クラウド LLM クライアント（Claude Desktop / Claude Code / Hermes Agent 等）では
**`--readonly` 付きで起動する**ことを推奨。ただし `--readonly` は **call-time gate** であり、
write 14 ツールは tools/list には**載る**が、呼び出すと「readonly mode」エラーを返す
（list-time で隠れるわけではない）。

AWA/1 の更新承認の免除は、`--readonly` なしでライセンスと `knowledgeWrite` が書き込みを許す固定作品接続に限る。手書き・承認して取り込んだ出来事や、以前「AI に秘匿」を付けていた出来事も更新の対象になる。免除で更新した欄の持ち主は作者のままで、変更記録には `humanFieldOverride: "mcp-no-approval"` と該当欄の `paths` が残る。これが SRA/1 決定 13・D6・H5・★5 の前提を満たす。作者の出来事の削除は、SRD/1 の X1〜X5 を満たして有効化するまで拒否する。有効化後の再承認は同案の RA に従って作者が画面から行う。公開版には、MCP の更新承認の免除とアプリ内 AI の更新承認を同じ版に収録する。MCP の出来事の更新・削除はアプリの「元に戻す」から戻せない。削除した出来事だけを戻すには、その出来事を含むスナップショットを復元する。承認は外れたままで、DB バックアップ全体を復元する場合は承認も当時の状態に戻る。2026-11-23 の確認 141（`nir1-agent-event-write-approval-proposal/1#agent-event-write-approval`）・確認 142（`nir1-agent-event-write-approval-proposal/1#mcp-author-event-write`）。

### 3.9 In-app チャット executor との能力パリティ

Grimodex 内蔵 Agent の read-only executor 14 種のうち、専用 MCP ツール名が
異なるものは既存 MCP で近似可能。2026-06 時点で不足していた 7 種を
専用ツールとして追加し、**意味的パリティ**を達成した。

| chat executor | MCP の対応 |
| --- | --- |
| `search_codex` | `search_project(scope="codex")` |
| `list_codex_by_type` | `list_codex_entries(type_slug=...)` |
| `get_codex_entry` | `get_codex_entry(entry_id=...)` |
| `list_chapters` | `list_tree(node_type=...)`（絞り込んだ行の並びは §3.2） |
| `get_scene` | `read_scene(scene_id=...)` |
| `search_scenes` | `search_project(scope="scenes")` |
| `search_snippets` | `search_project(scope="snippets")` または `list_snippets(tag=...)` |
| `list_codex_tags` | `list_codex_tags`（同名・新規） |
| `search_codex_by_tags` | `search_codex_by_tags`（同名・新規） |
| `find_related_entries` | `find_related_entries`（同名・新規） |
| `get_chapter_summaries` | `get_chapter_summaries`（同名・新規） |
| `list_open_foreshadows` | `list_open_foreshadows`（同名・新規） |
| `get_foreshadow_detail` | `get_foreshadow_detail`（同名・新規） |
| `get_scene_timeline_neighbors` | `get_scene_timeline_neighbors`（同名・新規） |
| `list_events`（chronicle read） | `list_events`（同名・新規） |
| `get_event_detail`（chronicle read） | `get_event_detail`（同名・新規） |
| `get_character_timeline`（chronicle read） | `get_character_timeline`（同名・新規） |
| `get_chronicle_state`（chronicle read） | `get_chronicle_state`（同名・新規） |

加えて in-app の **chronicle write 8 種**（`agent_event_*`）に対応する
`create_event` / `update_event` / `delete_event` / `stamp_scene_event` /
`unstamp_scene_event` / `set_event_participants` / `add_event_relation` /
`remove_event_relation` を追加し、tracked-write parity（change_event domain='event'
+ undo_journal、surface のみ in-app=`in-app-agent` / MCP=`mcp` で差異）を達成した。

**既知ドリフト（byte-for-byte 一致は要求しない）:**

- **章ノード**: 現行 DB の `tree_nodes.node_type` は `folder | scene | note`。
  チャット executor / 旧 docs の `chapter` / `part` は legacy 表現。
  MCP `get_chapter_summaries` は **`folder` を章として扱う**。
- **`list_open_foreshadows`**: `derivedLabel`（seeded / needs_strengthening / critical_weak /
  planned 等）を **JSON に含める**（`id`, `title`, `intent`, `loadBearing`, `setupCount`, `version`, `derivedLabel`）。
  `include_settled=true` では回収済み（`payoff_confirmed=1`）も含め、その行に `settled: true` を付ける。省略・`false` は従来どおり未回収のみで、この印を出力しない。
  チャット executor は最終出力から `derivedLabel` を落とすが、toolDefinitions の宣言契約と伏線整理
  ユースケースに合わせ MCP は返す。**意図的な差分**でありチャット出力との byte-for-byte parity は非対象。
- **`get_foreshadow_detail` setup.strength**: チャットは `strength ?? aiStrength ?? null`。
  MCP も同じ（`careful.strength` は見ない）。
- **`get_scene_timeline_neighbors`**: チャット executor は JS `cmpKeys` で全件ソート。
  MCP は `story_time_order COLLATE BINARY` の SQL 近傍クエリ（fractional key 文字列順は同等）。
  なお **target scene は `server.project_id` で必ず絞る**（単一 DB に全プロジェクトを持つため、
  他プロジェクトの scene_id でタイムラインを読まれないようにする XPROJ 防御）。
- **`get_chronicle_state`**: 現在地と前後の判定は `grimodex-core` の `chronicle_order`（日時。CED/1 の K・C・B）を使い、
  組み立ては TS の `deriveChronicleSnapshot` と同じ数え方（`grimodex-mcp/src/chronicle_snapshot.rs`）。
  読む順・場面の日付・暦の読み込みは `grimodex-db` の `chronicle_read`。
  **構造化 JSON は in-app と同一 schema** を要求し、両者が読む共有 fixture
  （`src/features/chronicle/fixtures/chronicle-snapshot/*.json`）で TS 側
  （`chronicleSnapshot.fixtures.test.ts`）・Rust 側（`chronicle_snapshot::tests`）が
  expected と deep-equal を assert する＝ derive drift を CI が gate する。
  **唯一の理論差分**: `truncate` の文字数カウントが JS=UTF-16 code unit / Rust=Unicode
  scalar value で、アストラル文字（絵文字等）でのみ乖離しうる。fixture は cap 内の
  title/note のみ使い truncation を発火させないため parity gate には現れない。
  MCP は in-app と違い「active scene」概念が無いため `scene_id` は実質必須
  （未指定 / events 0 件は `null` を返す）。

### 3.10 Linter 連携（Phase 1 で型のみ凍結）

詳細は `docs/Grimodex_Linter設計書.md` §「MCP サーバー連携」を参照。
実コマンド（`list_lint_diagnostics`, `run_lint`, `list_lint_rules`,
`apply_lint_fix`）は MCP v2 / v4 で実装予定だが、外部クライアントが
スキーマに対してコードを書けるよう、DTO 定義のみ Phase 1 で凍結済み
（`tools/lint.rs` の `LintDiagnosticDto` 他）。
座標系は LSP に合わせ `line` = 1-origin、`column` / `length` = 0-origin UTF-16 コードユニット。

### 3.11 セマンティック検索ツール（defer 判断 / 2026-06-08）

外部エージェントの retrieval を強化する `semantic_search`（読み取り専用）を MCP に
出す案を検討したが、**「公開するだけ」では実装できない**ことが判明したため defer する。

**フィージビリティの壁:**

- `grimodex-mcp` クレートは embedding 基盤に**依存していない**
  （`ort` / `tokenizers` / `ndarray` は `grimodex-semantic` クレートの optional 依存）。
- 本命のボトルネックは依存の重さではなく **スタンドアロン stdio バイナリでのモデルパス解決**。
  仮に embedding コードを共有クレートへ抽出しても、MCP バイナリには `tauri::AppHandle` が
  無く `model_int8.onnx` / `tokenizer.json` を**どこから読むか**が未解決のまま残る。
- `ort` を MCP バイナリに足すと、CLAUDE.md が警告する libort_sys の glibc symbol mismatch
  によるローカルリンク失敗が MCP 側にも再来する。

**選択肢（採用＝A）:**

| 案 | 内容 | 評価 |
|----|------|------|
| **A. defer（採用）** | 本ドキュメントに壁を記録し、別途設計で着手 | 最小リスク。foreshadow write を先に確定 |
| B. フル抽出 | `src-tauri/src/semantic` を共有クレート化＋MCP に ort 追加＋モデルパスを env/config で解決 | 大規模・ビルド重・glibc/ort 痛が MCP に再来 |
| C. アプリ委譲 | クエリ embedding を起動中アプリにローカル IPC で委譲 | アプリ起動中のみ動作・実行時結合とプロトコル追加が必要 |

着手時は **案 B のモデルパス解決サブ問題**を先に潰すこと。詳細は
`docs/Grimodex_セマンティック検索設計書.md`（本体側の embedding 経路）を参照。

---

## 4. MCP Resources

URI ベースで Grimodex のデータをリソースとして公開する。
Claude Code がコンテキストとして参照できる。

| URI パターン | 説明 |
|-------------|------|
| `grimodex://project` | プロジェクト情報 |
| `grimodex://tree` | ツリー構造全体 |
| `grimodex://scene/{id}` | シーン本文 (Markdown) |
| `grimodex://codex/{id}` | Codex エントリ詳細 |
| `grimodex://codex` | Codex 全エントリ概要 |
| `grimodex://stats` | プロジェクト統計 |

※ 現状未実装。`GrimodexServer::get_info` は `ServerCapabilities::builder().enable_tools()`
のみを宣言しており、`resources` capability は公開していない。すべて Tool 経由でアクセスする。

---

## 5. コンテンツ変換

### ProseMirror JSON → Markdown

Codex エントリの `content` と `notes` は ProseMirror JSON で保存されている。
MCP サーバーはこれを Markdown に変換して返す。

対応するノードタイプ:

| ProseMirror Node | Markdown 出力 |
|-----------------|---------------|
| `doc` のブロック間 | Codex エントリの `content` とスニペットの `doc` のみ空行で区切る。`notes`・シーン本文・執筆コンテキストは改行 1 つで区切る |
| `paragraph` | テキスト + 改行 |
| `heading` | `#` ~ `######` |
| `bulletList` / `listItem` | `- ` |
| `orderedList` / `listItem` | `1. ` |
| `codeBlock` | ` ``` ` |
| `blockquote` | `> ` |
| `horizontalRule` | `---` |
| `table` | GFM テーブル |
| `ruby` | `{漢字\|かんじ}` |
| `sceneBreak` | `***` |

対応するマーク:

| Mark | Markdown |
|------|----------|
| `bold` | `**text**` |
| `italic` | `*text*` |
| `strike` | `~~text~~` |
| `code` | `` `text` `` |
| `link` | `[text](url)` |
| `underline` | `<u>text</u>` |
| `emphasisDots` | `《《text》》` |

`authorship` マークは変換時に除去する（帰属情報は別途 API で取得）。

### シーン本文

**現状の実装**: シーン本文は DB の `tree_nodes.content` カラム（ProseMirror JSON）
から読み取り、`prosemirror_to_markdown` で変換して返す。Content Dir
からの直接読み取りは実装していない（`content.rs` モジュールも未作成）。
ProseMirror JSON 以外（プレーンテキスト）が入っていた場合はそのまま返す
フォールバックを持つ（`tools::scene::load_scene`）。

**将来拡張**: 別途 Content Dir に Markdown ファイルとして保存する運用に
切り替える場合、`content.rs` を追加してファイルパス解決とエンコーディング
処理をそこに集約する想定。

---

## 6. 設定

### ビルド

MCP core は共通だが、配布物と `.mcp.json` の `command` / 先頭引数は shell 別である。

| Shell | `command` | `args` prefix | ライセンス path |
|---|---|---|---|
| Tauri | installer が配る本体アプリの絶対 path | `mcp` | 省略時に従来の Tauri app-data から解決（引数の指定は「CLI オプション」を参照） |
| Electron | standalone `grimodex-mcp[.exe]` の絶対 path（packaged Linux は `<userData>/bin/grimodex-mcp`） | `--license-file`, `<absolute userData/license.json>`, `--profile-egress-file`, `<absolute userData/profile-egress.json>` | Electron main が所有・注入 |

Tauri shell は凍結した legacy（v1 互換・移行確認用）で、現行の配布は Electron。

Tauri 本体の path 例:

| OS | パス例 |
|----|--------|
| macOS | `/Applications/Grimodex.app/Contents/MacOS/Grimodex` |
| Windows | `C:\Program Files\Grimodex\Grimodex.exe` |
| Linux (deb/rpm) | `/usr/bin/grimodex` |
| Linux (AppImage) | AppImage ファイル自体（`Grimodex_x.y.z.AppImage`） |

配布する Electron sidecar は、release packaging 前に licensing feature なしで release build する。

```bash
# dev（licensing feature なし、debug build）
pnpm mcp:build
# Electron product sidecar（licensing feature なし、release build）
pnpm mcp:build:release
# product N-API の feature 検証も含めた配布前 build
pnpm electron:native:release
```

**Phase 4 実装済み**: packaged Linux は app 起動時に package 側 source を executable regular
non-symlink file として検証し、`<userData>/bin/grimodex-mcp` へ eager refresh する。source と
既存 destination の SHA-256 が同じなら mode を 0755 に補正し、異なる場合は 0600 の一時 file
へ copy → 0755 → fsync → 同一 directory 内 rename の順で置換する。copy 中に source identity /
size / mtime / ctime が変化した場合や更新に失敗した場合は未完成 file を削除し、既存の
known-good destination を置換しない。したがって AppImage の一時 mount が app 終了後に消えても、
コピー済み `.mcp.json` の `command` は安定している。これは AppImage に限らず packaged Linux
で同じ契約を使い、更新版 sidecar は次回起動時に設定画面を開かなくても反映される。

アプリ内（設定 → AI → MCP 連携）のコピーボタンは、実行 shell から返された
`command` / `argsPrefix` と、現在の workspace / project identity を組み合わせて
`.mcp.json` を出力する。スコープ（この作品＝`--project` / 全作品＝`--all-projects`）×
書込権限（読み取り専用＝`--readonly` / ポリシー準拠＝`--readonly` なし）を明示ボタンで
選ぶ。作者の出来事の更新を個別承認なしで許すのは、「この作品」を選び、ライセンスとポリシーが書き込みを許す接続に限る。workspace switch 中や、取得中に workspace / project が変わった場合はコピーしない。

`--project <ID>` は任意。省略時は `projects ORDER BY created_at LIMIT 1` の先頭を使用する。

dev / CI / headless では standalone bin を直接 build・実行してよい。Electron product と同じ
ライセンス authority を検証するときは `--license-file` に絶対 path を明示する。

```bash
cd src-tauri
cargo build --release -p grimodex-mcp
./target/release/grimodex-mcp \
  --license-file /absolute/app-data/license.json \
  --profile-egress-file /absolute/app-data/profile-egress.json \
  --workspace /abs/ws \
  --readonly

# Tauri 統合 path の dev 検証
cargo run -- mcp \
  --license-file /absolute/app-data/license.json \
  --profile-egress-file /absolute/app-data/profile-egress.json \
  --workspace /abs/ws \
  --readonly
```

### .mcp.json（Claude Code / Desktop）

**クラウド LLM では `--readonly` を必ず付ける**（write 14 ツールを call-time で無効化）。AWA/1 の更新・削除もこの制限に従う。

Tauri（本体アプリ + `mcp` subcommand）:

```json
{
  "mcpServers": {
    "grimodex": {
      "command": "/Applications/Grimodex.app/Contents/MacOS/Grimodex",
      "args": [
        "mcp",
        "--license-file",
        "/absolute/app-data/license.json",
        "--profile-egress-file",
        "/absolute/app-data/profile-egress.json",
        "--workspace",
        "/absolute/path/to/grimodex-workspace",
        "--project",
        "<project-id>",
        "--readonly"
      ],
      "env": {}
    }
  }
}
```

Electron Linux（stable standalone sidecar + main-owned license path）:

```json
{
  "mcpServers": {
    "grimodex": {
      "command": "/absolute/electron-user-data/bin/grimodex-mcp",
      "args": [
        "--license-file",
        "/absolute/electron-user-data/license.json",
        "--profile-egress-file",
        "/absolute/electron-user-data/profile-egress.json",
        "--workspace",
        "/absolute/path/to/grimodex-workspace",
        "--project",
        "<project-id>",
        "--readonly"
      ],
      "env": {}
    }
  }
}
```

Tauri の `args` prefix は `"mcp"`、Electron の prefix は
`"--license-file", "<absolute path>", "--profile-egress-file", "<absolute path>"` であり、
相互に置換できない。Electron の 2 つの path は renderer や MCP client の入力ではなく
Electron main が現在の `userData` から生成する。ローカルで書き込みも使う場合のみ末尾の `"--readonly"` を外す。固定作品で書き込みを許すと、外部 AI は作者の出来事も個別承認なしで更新できる。

### Hermes Agent `mcp_servers`

[Nous Hermes Agent](https://github.com/NousResearch/hermes-agent) 等の MCP クライアントでも
同じ stdio 設定を使う。`command` / `--workspace` / `--license-file` / `--profile-egress-file` は
**absolute path** を使う。次は Tauri の例であり、Electron では直前の JSON 例と同じ
standalone command / 先頭引数に置き換える。

```yaml
# Tauri 例: Hermes Agent 設定の mcp_servers 節（YAML 形式の場合）
mcp_servers:
  grimodex:
    command: /Applications/Grimodex.app/Contents/MacOS/Grimodex
    args:
      - mcp
      - --license-file
      - /absolute/app-data/license.json
      - --profile-egress-file
      - /absolute/app-data/profile-egress.json
      - --workspace
      - /absolute/path/to/grimodex-workspace
      - --readonly
    env: {}
```

接続後 `tools/list` が **40 ツール**（プロジェクト管理 2 + read 24 + write 14）を返すことと、読み取り tool を
1 回呼んで結果が返ることを確認する。write 14 種は
`--readonly` でも list には載るが、呼び出すと call-time でエラー応答する（list-time では隠れない）。

### .mcp.json（standalone dev / headless）

dev で standalone bin を直に指す例。`mcp` サブコマンドを**付けない**点は Electron と
同じだが、Electron product config では main が `--license-file` と `--profile-egress-file` を
必ず付与する。次の例の 2 つの path は、実在するディレクトリの下の絶対 path にする。
licensing feature を付けた build の write gate を確認する場合は実在する絶対 license path を使う。

```json
{
  "mcpServers": {
    "grimodex": {
      "command": "/absolute/repo/src-tauri/target/release/grimodex-mcp",
      "args": [
        "--license-file",
        "/absolute/app-data/license.json",
        "--profile-egress-file",
        "/absolute/app-data/profile-egress.json",
        "--workspace",
        "/path/to/your/novel-project",
        "--readonly"
      ],
      "env": {}
    }
  }
}
```

### CLI オプション

```
grimodex-mcp [OPTIONS]

Options:
  -w, --workspace <PATH>   Grimodex ワークスペースのパス（必須）
      --license-file <ABSOLUTE_PATH>
                           license.json の絶対パス。Electron product は main が
                           <userData>/license.json を注入。省略時は従来の Tauri
                           app-data path を使う
      --profile-egress-file <ABSOLUTE_PATH>
                           profile-egress.json の絶対パス。Electron product は main が
                           <userData>/profile-egress.json を注入
  -p, --project <ID>       プロジェクトID（省略時は最初のプロジェクトを使用。
                           --all-projects 時は初期 current として扱う）
      --readonly           書き込みツールを無効化（call-time gate）
      --all-projects       select_project でのプロジェクト切替を許可する。
                           ローカル/信頼クライアント専用（接続スコープが DB 全体に広がる）
      --verbose            デバッグログを stderr に出力
  -h, --help               ヘルプ表示
```

`--license-file` か `--profile-egress-file` の少なくとも一方は、絶対 path で明示する。Electron の
設定を手書きするときは、設定画面のコピーが出す値を使う。

**プロジェクトスコープ（既定 = ピン留め）**:

- 既定（`--all-projects` 無し）は **1 プロジェクトにピン留め**。全ツールが起動時の
  project に固定スコープし、`select_project` は拒否、`list_projects` はそのピン留め
  プロジェクト 1 件のみ返す（他プロジェクトの id/title を漏らさない）。`.mcp.json` の
  エントリ＝「この AI にはこの 1 作品だけ」という監査可能なアクセス許可になる。
- `--all-projects` は **明示オプトイン**。`select_project(project_id)` で current を
  切り替えられ、`list_projects` が全プロジェクトを列挙する。接続スコープが DB 全体に
  広がるため **ローカル/信頼クライアント専用**。クラウド用途では `--all-projects` を
  付けない（付けるなら最低限 `--readonly` と併用）。全作品接続は `select_project` の前後とも AWA/1 の更新承認の免除を持たず、作者所有の欄への更新は拒否される。
- read-by-id 系はモードに関わらず常に **current project でスコープ**する（`--all-projects`
  でも、別プロジェクトの id を読むには先に `select_project` で切り替える）。XPROJ 防御
  （[[#3.9]]）は不変。

### 起動時の検証

**現状の実装** (`grimodex-mcp/src/lib.rs::run`。Tauri 本体 subcommand と Electron
standalone sidecar はどちらも `run_blocking` に委譲する):

1. `--profile-egress-file` があれば絶対 path であることを検証する
2. ログ出力先（stderr ＋ `~/.grimodex/logs/` の `lint-mcp.log` の日次ローテーション）を初期化
3. `--license-file` があれば絶対 path であることを検証し、なければ従来の Tauri
   app-data path を解決する。Electron product では main が前者を必ず注入する
4. `--workspace` パスに `grimodex.db` が存在するか確認
5. workspace の共有 lease を取り、process の終了まで持つ。取れなければ起動に失敗する。
   MCP が動いている間、アプリの移行・復元は排他 lease を取れない（10 秒待って失敗する）
6. DB を WAL モードで開く（`busy_timeout = 5000`、`foreign_keys = ON`）
7. **スキーマ検証**: `PRAGMA user_version` が `grimodex_core::SCHEMA_VERSION` と一致し、
   現行スキーマの checkpoint が揃っているかを確認する。そうでなければ **readonly に降格**して
   `warn` ログを出す（`bail` はしない。書き込みを止めて破壊を防ぐ）
8. `--project` 未指定時は `SELECT id FROM projects ORDER BY created_at LIMIT 1` で先頭プロジェクトを採用
9. MCP サーバーを stdio で起動。write tool は呼出しごとに同じ license file を再読込する

※ 現状未実装: Content Dir パスの解決（§5 のとおりファイルを使わないため）。
DB スキーマの詳細は `docs/Grimodex_統合DBスキーマ.md` を参照。

---

## 7. セキュリティ

### データアクセス

- MCP サーバーは**ローカルのみ**で動作（stdio）。ネットワーク公開しない
- API キーにはアクセスしない（Tauri keyring / Electron safeStorage のどちらにも非依存）
- `--readonly` フラグで書き込みを完全に無効化可能
- **配布同梱に伴う到達面の変化**: MCP サーバは Tauri の installer 済み本体
  （`mcp` サブコマンド）または Electron の同梱 standalone sidecar として
  **エンドユーザーから到達可能**になった（旧: 別途ビルドが必要な非同梱 bin）。
  単一 `grimodex.db` に全プロジェクトを持つため、
  read-by-id 系ツールは `server.project_id` でスコープし、クライアントが渡す bare
  id で他プロジェクトを読めないようにすること（§3.9 XPROJ 防御参照）。新規 read-by-id
  ツールを足すときも project_id スコープを必須とする。
- **`--all-projects` のスコープ拡大**: このフラグは接続を **DB 全体**（全プロジェクト）に
  広げる明示オプトイン。`select_project` の許可ゲートは1箇所（pinned 時は拒否）に集約され、
  既定のピン留め＝接続単位の最小権限は壊れない。ただし `--all-projects` を付けた接続は
  全作品にアクセスし得るため **ローカル/信頼クライアント専用**。なおピン留めが守るのは
  「どの作品を見せるか」であり、見せた作品の本文がクラウドへ exfil されること自体は
  防げない（秘匿原稿はクラウド MCP に繋がない/ローカルモデルを使う）。
- **archived の場面・folder は読み系 tool の結果から外す（lane E2-c、DR-ARC-2）**:
  外部 Markdown のマウントがファイルの消失・重複で自動 archive した行（`tree_nodes.archived_at`）は、
  外部の AI クライアントに出さない。規則は**行単位**で、場面または folder 自身の `archived_at` だけを
  見る（祖先は見ない。アプリ内の agent tool と同じ）。対象は `list_tree`・`read_scene`・
  `read_scenes_batch`・`get_chapter_summaries`・`get_scene_timeline_neighbors`・
  `get_writing_context`（これまでのあらすじ・章の概要・前後の場面）・`search_project`（場面）・
  `get_foreshadow_detail`（payoff の場面・setups）・`list_open_foreshadows`（setup の数え方）。
  `list_tree` と `get_writing_context` では、archived の folder の下にある live の場面は
  archived の行の位置へ繰り上げて出す（読む順を保つ。archived の folder の章の概要は出さない）。
  `get_chapter_summaries` は folder ごとの一覧なので、その場面は出ない。tool の description・
  schema は変えない。変えないもの：`get_project_stats`・`get_attribution_report`・チャット履歴の
  場面名・年表系・書き込み系。`archived_at` 列が無い古い DB では、列の有無を調べず、読みが
  失敗するか空・not found を返す（archived の行は漏れない）。

### ライセンスゲート (Phase 2 / 2026-06-11)

このゲートは licensing feature を付けた build だけで働く。配布する MCP は licensing なしで、
`license.json` の状態によらず書き込みを許す（`--readonly` と AI ポリシーの検査は変わらない）。
以下は licensing を付けた build の動作を示す。

write 系ツールはライセンス状態でも制限する（`--readonly` とは独立した別ゲート）。
`GrimodexServer::ensure_license_allows_write()`（`server.rs`）が、14 の write ツール
（`create_codex_entry` / `update_codex_entry` / `create_snippet` / `propose_scene_body`
/ `create_foreshadow` / `update_foreshadow` / `create_event` / `update_event` /
`delete_event` / `stamp_scene_event` / `unstamp_scene_event` / `set_event_participants`
/ `add_event_relation` / `remove_event_relation`）の冒頭で呼ばれ、制限状態なら
`invalid_params` エラーで一括ブロックする。ライセンス状態では read 系ツールを制限しない（Phase 2 決定）。

- **制限状態**: `grimodex_core::license::LicenseStatus::is_write_restricted()` が
  `true` を返す `TrialExpired`（試用期限切れ） / `LicenseStale`（最終検証から猶予超過）
  / `Revoked`（キー失効）の 3 状態。`Trial` / `Licensed` / `Grace` では許可。
- **再読み込み**: 呼び出しごとに `license.json` を読み直す（`reload_policy` と同じ思想。
  アプリ側での再アクティベートを MCP 再起動なしで反映する。write 呼び出しは低頻度ゆえ I/O 許容）。
- **パス解決**: `license_gate::resolve_license_file_path()` は、明示された
  `--license-file` が絶対 path であることを検証する。Electron product は main が Backend と
  同じ `<userData>/license.json` を明示注入する。Tauri subcommand / dev で省略した場合だけ、
  `dirs::data_dir()` ＋ `grimodex_core::license::APP_IDENTIFIER` の従来 path に fallback する。
- **fail-soft**: `licensing` feature 無効ビルド（無償版・開発版）は常に許可する。licensing を
  付けた build でも、`license.json` の欠損・破損とパス解決不能は **許可側に倒す**
  （read は default = 試用初期状態を返すため）。
- **ゲート順序**: 各 write ツールの処理の中では、`--readonly`（call-time）→ `ensure_license_allows_write()`
  → 各ツールの AI ポリシー（`knowledgeWrite` / `bodyWrite`）の順に検査する。
- **AI ポリシーを読めない場合**: ポリシーが壊れていれば `AI policy is invalid; write tools are disabled`、
  作品が無ければ `Project is unavailable; write tools are disabled`（`invalid_params`）で
  書き込みを拒否する。

### 書き込み制限 (v1)

- シーン本文の直接の書き込みは v1 では無効
  - エディタの in-memory バッファとの競合を回避
  - v2 でファイル監視（`notify` クレート）を導入後に解禁
  - `propose_scene_body` は本文の提案をステージする（bodyWrite gate）。通常はアプリ内で
    accept / reject する。作品の設定 `ai.autoAcceptBodyProposals`（既定 off）が on で
    bodyWrite が off でなければ、アプリは `append` と `anchor_text` 付きの `insert` を
    人の確認なしで適用する（提案の後に場面の版が変わった場合は適用しない）
- Codex・スニペット・年表の書き込みは許可（条件付き）
- 伏線（foreshadow）の書き込みは許可（条件付き）
  - `create_foreshadow` / `update_foreshadow` は Codex と同じ `knowledgeWrite` gate
    （伏線は構造化メタデータ＝知識のため新ポリシーキーを設けず流用）
  - **XPROJ ハードニング**: 本体の `foreshadow_update_impl` は `WHERE id = ?` のみで
    project スコープしない（アプリ内なら安全）。外部ライターである MCP では
    cross-project 書き込みの穴になるため、MCP 版 `update_foreshadow` は
    `WHERE id = ? AND project_id = ?` で必ず絞る。対象が無い場合も版が古い場合も、
    応答は汎用の `internal error`
  - `secret` は互換入力として読み続けるが schema には出さない。create の `true` と update の指定値（`true`／`false`）は拒否し、create の `false`／省略は `false` として保存する
  - payoff 位置アンカー（`payoff_from_pos` 等）はエディタ座標が必要なため MCP では非公開
- DB の `busy_timeout` を 5000ms に設定し、`SQLITE_BUSY` をエラーとして返す

### 作者の欄の保護

MCP の更新と削除は、触る欄の持ち主を書き込みの transaction の中で検査する
（`narrative_field_authority`）。持ち主の記録が人（`human`）の欄、明示ロックの欄、
記録が無く値が入っている欄は変更できない。対象は `update_codex_entry`・`update_foreshadow`・
`update_event`・`delete_event`・`set_event_participants`・`stamp_scene_event`・
`unstamp_scene_event`・`add_event_relation`・`remove_event_relation`。例外は、固定 1 作品で
書き込み可の接続の `update_event` だけで、持ち主が人の欄と、記録が無く値が入っている欄を変更できる
（明示ロックの欄は変更できない。AWA/1。§3.8）。

### 失敗の応答

- 理由を示す `invalid_params` を返す主なもの：入力検査、`--readonly`、ライセンス、AI ポリシー、
  年表の書き込みの `event not found`、`propose_scene_body` の `scene not found in project`。
- 汎用の `internal error` だけを返す主なもの：版の不一致、作者の欄の保護、`request_id` の衝突、
  `update_codex_entry`・`update_foreshadow` の対象が無い場合、年表の書き込みで参照する人物・場所の
  id が無いか秘匿の場合。詳細はサーバーのログに出る。

### コンテンツサニタイズ (Stored XSS 防止)

MCP サーバーという外部ライターの追加により、DB 内コンテンツを暗黙的に
信頼できなくなる。Grimodex 本体は DB から読み取ったコンテンツを
Tauri webview 内で描画するため、悪意ある HTML/JS が混入すると
Stored XSS が成立する。

**多層防御:**
- **MCP サーバー側（書き込み時）**: 制御文字の除去と長さの検査だけをする
  （`sanitize.rs`）。HTML の除去はしない。Codex・スニペットの本文は、
  空行で区切った段落のテキストとして保存する。`propose_scene_body` の `text` は
  前後の空白を除き、空なら拒否し、そのほかはサイズだけを検査する
- **Grimodex 本体側（表示時）**: 本文は JSON の doc として editor の schema で読み、
  そのほかの文字列は画面にテキストとして表示する（HTML・script として解釈しない。
  2026-12-04 のコードの確認）。外部ライターが存在する前提で扱う

### FTS5 クエリ制限 (DoS 防止)

`search_project` はユーザー入力を FTS5 `MATCH` に渡す。
3 文字以上の語を 1 語ずつ引用して OR で結ぶため、`AND`/`OR`/`NOT` などの
FTS5 の演算子は解釈されない。3 文字以上の語が無いクエリは `LIKE` で検索する。

**対策:**
- クエリ文字列の長さ制限: 最大 500 バイト（UTF-8）
- ワイルドカード `*` の使用回数制限: 最大 3 個

### 入力バリデーション

- SQL インジェクション防止: パラメータ化クエリのみ使用（`db_execute` パターン踏襲）
- パストラバーサル防止:
  - `scene_id` は DB の id として照合し、ファイルパスには使わない
  - `title` ベースの検索は**必ず DB ルックアップ経由で UUID を解決**し、
    ファイルパスへの直接結合は行わない
- 入力サイズ制限（UTF-8 のバイト数）: `content` は 1MB、名前・タイトルは 255 バイト、
  `summary` は 2000 バイトまで
- Codex `aliases` バリデーション:
  - 1エイリアスあたり最大 100 バイト
  - エイリアス数は最大 50 個
  - C0 制御文字（NULL バイトを含む。tab・改行・復帰を除く）は除去して受け付ける。
    除去すると空になる別名は拒否する

---

## 8. 実装フェーズ

### Phase 1: 基盤 + 読み取りツール

1. Cargo ワークスペース構成を作成
2. `rmcp` で stdio MCP サーバーの骨格を実装
3. DB 接続を実装
4. ProseMirror JSON → Markdown 変換器を実装
5. 読み取りツール（20個）を実装:
   - プロジェクト・ツリー: `get_project`, `list_tree`, `read_scene`, `read_scenes_batch`, `get_project_stats`
   - 検索: `search_project`
   - Codex: `list_codex_entries`, `get_codex_entry`, `list_codex_tags`, `search_codex_by_tags`, `find_related_entries`
   - 構成: `get_chapter_summaries`
   - 伏線: `list_open_foreshadows`, `get_foreshadow_detail`
   - タイムライン: `get_scene_timeline_neighbors`
   - チャット: `list_chat_sessions`, `read_chat_history`
   - スニペット: `list_snippets`
   - 統計: `get_attribution_report`
   - コンテキスト集約: `get_writing_context`
6. 書き込みツール（6個）を実装:
   - `create_codex_entry`, `update_codex_entry`
   - `create_snippet`
   - `propose_scene_body`
   - `create_foreshadow`, `update_foreshadow`
7. Claude Code で接続テスト

### Phase 2: 検索 + チャット

1. FTS5 検索ツール `search_project` を実装（クエリ長制限含む）
2. チャット履歴ツール `list_chat_sessions`, `read_chat_history` を実装
3. スニペット `list_snippets` を実装
4. `get_attribution_report` を実装
5. MCP Resources を実装

### Phase 3: Codex 書き込み

1. コンテンツサニタイズ層を実装（制御文字の除去、aliases バリデーション）
2. `create_codex_entry` を実装
3. `update_codex_entry` を実装
4. FTS5 インデックスの同期更新を実装
5. Stored XSS テスト（悪意ある HTML を書き込んで Grimodex 側で無害化されることを確認）
6. 書き込み時の排他制御テスト

### Phase 4: シーン書き込み (v2)

1. Grimodex 本体にファイル監視（`notify` クレート）を追加
2. 外部変更検出時のエディタ再読み込み UI を実装
3. `write_scene`, `create_scene`, `update_scene_metadata` を実装
4. 書き込み時の Content Dir + DB 両方の整合性を保証

---

## 9. 依存クレート（追加分）

```toml
[dependencies]
grimodex-core = { path = "../grimodex-core" }
grimodex-db = { path = "../grimodex-db" }
rmcp = { version = "3.9", features = ["server", "transport-io", "macros"] }
schemars = "1"
rusqlite = { version = "0.41", features = ["bundled"] }
serde = { version = "1", features = ["derive"] }
serde_json = { version = "1", features = ["preserve_order"] }
tokio = { version = "1", features = ["full"] }
clap = { version = "4", features = ["derive"] }
anyhow = "1"
uuid = { version = "1", features = ["v4"] }
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
tracing-appender = "0.2"
dirs = "6"
chrono = "0.4"
```

※ `rmcp` は当初 0.1 系を想定していたが、現状 3.9 系を使用。`macros` フィーチャを
有効化して `#[tool_router]` / `#[tool_handler]` マクロでハンドラを定義している。  
※ ファイルロギング (`tracing-appender`) と HOME ディレクトリ解決 (`dirs`)、
タイムスタンプ整形 (`chrono`) は設計書段階では未列挙だった追加分。

---

## 10. テスト計画

### 単体テスト

- ProseMirror JSON → Markdown 変換の各ノードタイプ
- DB クエリの正確性（テスト用 in-memory DB）
- 入力バリデーション（制御文字の除去、サイズ制限）

### 統合テスト

- テスト用ワークスペースを作成し、全ツールの動作を確認
- Grimodex 本体と MCP サーバーの同時アクセス（WAL 動作確認）
- `SQLITE_BUSY` 発生時のエラーハンドリング

### E2E テスト

- Claude Code から `.mcp.json` 経由で接続
- 自然言語での操作テスト:
  - 「このプロジェクトの構成を教えて」→ `list_tree` + `get_project`
  - 「田中というキャラを検索して」→ `search_project` or `list_codex_entries`
  - 「新しいキャラをCodexに追加して」→ `create_codex_entry`
