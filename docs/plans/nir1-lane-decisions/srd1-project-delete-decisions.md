# SRD/1 Z　作品の削除の判断記録

確認 140 と [SRD/1 §2.5・§5 の 3](../nir1-chronicle-scene-review-apply-delta-proposal-1-draft.md) に基づく。調査時の HEAD は `8ef5ba0ee`、`origin/master` は `0780560fd`。起案の SHA-256 は `bb7bfbb90ca9dece6e409fc70c73ae7a378742f31b129da371419230b5518c4b`。

## 実装前の読み取り検査

既存の Native バイナリで作った空の一時ワークスペース（schema v51）を read-only で開き、`sqlite_schema`、`pragma_table_info`、`pragma_foreign_key_list` を照合した。現行の `migrate.rs` の再作成・追加列と v52 の `SESSION_WORK_TABLES` も読み、v52 の追加分に対象列・対象参照がないことを確認した。複合 FK は参照列の数でなく 1 辺と数えた。

対象 5 列のいずれかを持つ表は **12 表**（列の出現は 18、`decision_id` は 0）。`compensates_application_id`、`current_revision_id`、JSON といった別名の参照も、下記の同じ行とともに消える。

| 表（`narrative_` 省略） | 対象列 | 作品削除時 |
| --- | --- | --- |
| `proposal_applications` | `commit_id`、`proposal_id`、`revision_id` | 新規 DELETE。通常・補償・commit を失った孤児を対象にする |
| `projection_freshness`、`projection_dependencies` | 各 `application_id` | 既存 DELETE。Application と同じ選び方にそろえる |
| `apply_operations` | `commit_id` | 既存 DELETE。commit から引く |
| `proposal_decisions` | `proposal_id`、`revision_id` | 既存 DELETE。Application を先に消す |
| `proposal_revisions` | `proposal_id` | 既存 DELETE。決定・根拠を先に消す |
| `revision_source_basis` | `revision_id` | 既存 DELETE。版から引く |
| `commit_journals` | `commit_id` | 既存 DELETE。作品 cascade もある |
| `application_contributions` | `application_id`、`commit_id`、`proposal_id`、`revision_id` | 作品 cascade |
| `change_transactions` | `commit_id` | 作品 cascade。`commit_id` と `application_ids_json` に FK はない |
| `temporal_projections` | `application_id` | 作品 cascade |
| `nir1_chronicle_vectors` | `revision_id` | 作品 cascade |

`narrative_semantic_epochs(id)` または `narrative_extraction_runs(id)` への **NO ACTION は 7 表・9 辺**。

| 表（`narrative_` 省略） | NO ACTION の参照 | 作品削除時 |
| --- | --- | --- |
| `change_cursors` | `active_run_id` → Run、`semantic_epoch_id` → Epoch | 作品 cascade。Run を単独の文で先に消すと、終端 Run を参照する予約が残っている場合に FK 違反 |
| `extraction_runs` | `superseded_by_run_id` → Run、`semantic_epoch_id` → Epoch | 作品 cascade に移す。子の artifact／attempt／task edge／task は既存 DELETE |
| `consumer_freshness` | `semantic_epoch_id` → Epoch | 作品 cascade |
| `dependency_edge_states` | `evaluated_at_epoch_id` → Epoch | 作品および dependency edge から cascade |
| `maintenance_finding_observations` | `semantic_epoch_id` → Epoch | 作品 cascade |
| `maintenance_finding_lifecycle` | `semantic_epoch_id` → Epoch | 作品 cascade |
| `maintenance_repair_leases` | `semantic_epoch_id` → Epoch | 作品 cascade |

Epoch、dependency edge、Semantic Index metadata も作品 cascade。提案・提案の組・commit・field authority・旧 schema の校正辞書には既存 DELETE がある。旧 schema からの Run の再作成でも作品への cascade が付く。

| RESTRICT の参照元 → 参照先（合計 14 辺） | 作品削除時 |
| --- | --- |
| `narrative_change_transactions(project_id, source_change_event_uid)` → `change_events` | 既存の作品 cascade。Application の DELETE は参照先に触れない |
| `narrative_change_events(project_id, canonical_change_event_uid)` → `change_events` | 既存の作品・transaction からの cascade。Application の DELETE は参照先に触れない |
| `codex_detail_definitions(project_id, type_slug)` → `codex_types` | 既存の作品 cascade。Z の削除文はこの辺に触れない |
| `codex_entries(project_id, type)` → `codex_types` | 既存の作品 cascade。Z の削除文はこの辺に触れない |
| `codex_entries.source_chat_message_id` → `chat_messages` | 既存のメッセージ削除 trigger が provenance を先に外す |
| `snippets.source_chat_message_id` → `chat_messages` | 同じメッセージ削除 trigger が provenance を先に外す |
| `nir1_chat_input_captures.project_id` → `projects` | 既存の作品削除 trigger が capture を先に消す |
| `nir1_chat_input_captures.chat_session_id` → `chat_sessions` | 既存の作品・セッション削除 trigger が capture を先に消す |
| `nir1_chat_input_captures.message_id` → `chat_messages` | 既存の作品・メッセージ削除 trigger が capture を先に消す |
| `nir1_chat_input_captures.message_version_id` → `nir1_generation_message_versions` | 既存の作品・メッセージ削除 trigger が capture を先に消す |
| `project_snapshot_entries.version_id` → `content_versions` | 既存の snapshot cascade と参照中の版を残す cleanup trigger |
| `project_snapshot_tree_nodes.body_version_id` → `content_versions` | 同じ snapshot cascade と cleanup trigger |
| `project_snapshot_codex_entries.body_version_id` → `content_versions` | 同じ snapshot cascade と cleanup trigger |
| `project_snapshot_snippets.body_version_id` → `content_versions` | 同じ snapshot cascade と cleanup trigger |

v51 の検査用スキーマをメモリへ複製し、終端 Run・Epoch・予約付きカーソルを用意すると、Run の単独 DELETE は FK 違反になり、作品を削除する 1 文では 3 表とも消え、`foreign_key_check` は 0 件だった。

## 技術判断

- **DR-SRD-Z-1** — 既存の Native 作品削除だけに例外を許す。既存の lifecycle permit・予約・実行中 Run の検査に通った作品を、単一 transaction で削除する。Application は commit の作品で束縛する。commit が無い場合は提案の組の作品で束縛し、freshness と dependencies にも同じ条件を使う。
- **DR-SRD-Z-2** — Application があるときだけ、`sqlite_master.sql` を読み、削除 trigger 1 個を DROP → Application DELETE → 保存した SQL で再作成する。一般 SQL の保護と作品間の境界は commit 後も維持する。途中の失敗は SQLite の transaction で DML と DDL を巻き戻す。削除側には新たな権限、送信先、保存先を設けない。
- **DR-SRD-Z-3** — カーソルと Run は同じ `DELETE FROM projects` の cascade で消す。先に作品の Run に属する FK のない子を手で消す。cascade の後に、作品の id で Run をもう一度消す（製品の定義では 0 件。試験専用の `ensure_test_schema` のように Run の表に作品の外部キーが無い形でも、行を残さない。表の定義に頼らないためで、この行だけの回帰試験は無い）。Change Feed、Epoch、IR の cache にも既存の cascade を使う。
- **DR-SRD-Z-4** — 削除した作品の proof は、現行でないとして扱う。検索の途中で削除が commit すると、以前は proof の完全な確認が作品の言語の読み取りで失敗し、内部エラーになった（古い結果は返らない）。取り込みの記録がある作品の削除はこの変更で初めて通るので、`nir1_chronicle_index/canonical.rs` の読み取りを「行が無ければ現行でない」に直した。製品でこの確認を通るのは、関連シーン検索（開始・採点・再確認）と chat の IR 検索である。再構築の判定（`rebuild_requested`）は、もとから作品の実在を確かめて、削除した作品を作り直さない。削除した作品の proof は、runtime の状態が変わるか process が終わるまでメモリに残る（その作品の id を指定した検索だけが触り、どれも無効を返す）。全部の proof を照合し直す関数（`reconcile_chronicle_index_runtime`）には、製品の呼び手が無い。取り込みの記録が無い作品の削除でも proof があれば同じ失敗が起きていたかは、確かめていない。
- **DR-SRD-Z-5** — Z7（AI と MCP は作品を削除できない）の固定は、アプリ内 AI の道具の定義 4 つを `electron/shared/projectDeleteNotExposed.static.test.ts` が見る。MCP は、道具名の一覧を固定する grimodex-mcp の `standalone_mcp_tool_names_are_pinned_without_identity_correction` が見る。共有 Rust の試験から renderer や electron の file を読むと CI の対象の選び方（`ci-change-scope`・`ci-cross-os-scope`）が崩れるので、Rust には置かない。
- **DR-SRD-Z-6** — commit を失った Application が残る場合、その commit の操作の行（`narrative_apply_operations`。作品の列も外部キーも無い）も、Application を手がかりに消す（Z2）。commit も Application も失った操作の行は、どの作品の分かを辿れないので消せない。その commit を指す Application がすべてこの作品の分だと提案から確かめられ、ほかの作品の寄与の記録も指していない時だけ消す（壊れたデータで確かめられない場合は残す）。
- **DR-SRD-Z-7** — 画面の確認の文と失敗の表示は、利用者の回答（問 113 の問い 3・4。contracts `108a8bd55`）のとおり。内部の拒みの符号 `NEX_PROJECT_DESTRUCTIVE_BUSY` と `deletion is not admitted` の時は、何も消えていないので、「残っています」と「処理が終わってから」を出す。ほかの失敗では、同じ workspace の作品の一覧を読み直して、その作品があった時だけ「残っています」を出し（削除が確定した後の手順で失敗することがあるため）、そうでなければ今までの「削除に失敗しました」。「最後のプロジェクトは削除できません」の判定は変えていない（同じ作品の削除が重なると、消えた後にこの文が出得るのは以前から）。残る制限：抽出の実行の記録が実行中のまま取り残された作品では、待つだけでは削除できないことがある（起こる条件と直り方は確かめていない）。

## 起案との差と未確認事項

- 現行の §5 の 3 は 387 行。失敗試験が指定する `BEFORE INSERT` は削除中には単独で発火しないため、試験専用の削除 trigger から検査用の INSERT を起こす。
- 一時 fixture の WAL では、別接続から削除 commit 前に作品と元の trigger が見え、commit 後の読み取りで作品が消えた。IR の確認は commit をまたぐ問い合わせの再照合と削除後の maintenance の再発見を対象にする。別プロセスの MCP との同時実行、実環境での所要時間と schema cookie 変更の影響は未確認。
- 既存 Native で製品経路由来の一時 fixture を取り込み、Freshness を 1 周期実行した。Application と Feed 内の Application 参照は各 2 件、Epoch 1 件、dependency edge と state は各 18 件、contribution は 36 件。複製で変更後の削除 SQL を実行するとそれらは消え、`foreign_key_check` は 0 件だった。監査 15 件は残り、`payload` の文字列に取り込み済みの出来事 ID・提案 ID・版 ID を含む行は 0 件だった。staging project は 0 件。実利用ワークスペースの監査内容と staging の件数は未確認。
- trigger の複数行・1 行の復元と失敗時の巻き戻しは、v51 のスキーマを使う SQLite 検査で確認した。Native writer ownership、Change Feed writer、B2 ADR、Semantic Core／IR 契約の静的検査と、AI ツール一覧の Vitest 19 件は通過。取り込み後に IR を build した作品の削除は、Rust の通し試験（埋め込みは fixture）で確かめた。
- 棚卸し後に `origin/master` は `3b72429fa` に進んだ。作業ブランチの基点は調査時のもの。

## 別の目の点検で分かった残る制限（直していない）

- **監査に残る文。** 索引を作る時の埋め込みは、AI の監査の記録の `input.rawText` に解釈の文を残す（`grimodex-semantic` の `runtime_nir1_documents.rs`・`runtime.rs`）。監査の記録は Z10 のとおり残すので、削除した作品の解釈の文も残る。上の監査 15 件の確認は、IR を build する前のもの。
- **メモリに残る索引の状態。** 削除した作品の proof（解釈の文と埋め込みを持つ）は、process が終わるか索引の runtime の状態が変わるまで残る。照合は必ず無効を返し、作り直しも求めない。削除をまたいで終わった build が proof を登録することもあり得るが、同じく使われない。`nir1-binding-trace.md` の「project IR state を除く」は、DB の行（cascade）として満たす。
- **削除の直前に確かめ終えた検索。** 関連シーン検索と根拠の表示は、DB の最後の照合の後に削除が commit すると、照合の時点の内容を返し得る（読んでから返すまでの間は、本文の変更でも同じ）。
- **競合の試験の範囲。** 試験は、削除の前に作った snapshot と maintenance の予約が削除の後に無効になることと、削除の途中（保護の trigger を外している間）の別の接続が削除前の状態と trigger を読むことを確かめる。別 process の MCP との同時の書き込みと、途中の索引の検索そのものは、試験にしていない。
- **Z7 の試験の範囲。** アプリ内 AI の道具は 4 つの名前（`project_delete` など）の文字列を探すだけで、別の名前で足された道具は検出しない。
