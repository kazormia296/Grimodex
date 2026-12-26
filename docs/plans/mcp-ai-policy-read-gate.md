# MCP の AI ポリシーとツール範囲

## 判定方針

プロジェクトを指定する読み取りは、現在のプロジェクトの有効な AI ポリシーがすべての利用軸を無効にしている場合、既存の書込みポリシー拒否文で拒否する。書込みの既存判定は変更しない。無効・未設定のポリシーに対する従来の読み取り挙動も維持する。

`list_projects` は複数作品を返す横断一覧のため、AI ポリシーがすべて無効の作品だけを結果から除外する。ほかの作品の一覧結果は維持する。`select_project` は対象 ID を明示するため、横断一覧ではなく対象作品のプロジェクト指定操作として扱い、対象作品が Off なら同じ拒否文で拒否する。

## ツール一覧

| ツール | 分類 | 対象・扱い |
| --- | --- | --- |
| `list_projects` | 一覧・横断 | Off の作品を一覧から除外 |
| `select_project` | 作品指定・操作 | 指定した作品が Off なら拒否 |
| `get_project` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_project_stats` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `list_tree` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `read_scene` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `read_scenes_batch` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `list_codex_entries` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_codex_entry` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `list_codex_tags` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `find_related_entries` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `search_codex_by_tags` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_chapter_summaries` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `list_open_foreshadows` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_foreshadow_detail` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `create_foreshadow` | 作品指定・書込み | 既存判定を維持 |
| `update_foreshadow` | 作品指定・書込み | 既存判定を維持 |
| `get_scene_timeline_neighbors` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `search_project` | 作品指定・読み取り | 現在の作品内検索。Off なら拒否 |
| `list_chat_sessions` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `read_chat_history` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `list_snippets` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `create_snippet` | 作品指定・書込み | 既存判定を維持 |
| `get_attribution_report` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `create_codex_entry` | 作品指定・書込み | 既存判定を維持 |
| `update_codex_entry` | 作品指定・書込み | 既存判定を維持 |
| `get_writing_context` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `propose_scene_body` | 作品指定・書込み | 既存判定を維持 |
| `list_events` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_event_detail` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_character_timeline` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `get_chronicle_state` | 作品指定・読み取り | 現在の作品。Off なら拒否 |
| `create_event` | 作品指定・書込み | 既存判定を維持 |
| `update_event` | 作品指定・書込み | 既存判定を維持 |
| `delete_event` | 作品指定・書込み | 既存判定を維持 |
| `stamp_scene_event` | 作品指定・書込み | 既存判定を維持 |
| `unstamp_scene_event` | 作品指定・書込み | 既存判定を維持 |
| `set_event_participants` | 作品指定・書込み | 既存判定を維持 |
| `add_event_relation` | 作品指定・書込み | 既存判定を維持 |
| `remove_event_relation` | 作品指定・書込み | 既存判定を維持 |
