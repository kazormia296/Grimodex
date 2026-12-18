# 構造の健全性・段 1：同じ表記の点検（実装前の決定）

GDX-PRECHECK-001 / 改版 2。指定基点・開始 HEAD は `a623e58ddbcb99603be06159e74dd5c8fb8a51f4`（tree `ee1e3f9e39a577f70ba515551fa2a54ec6a62321`、作業枝 clean）。pi は実装・commit まで。候補の hash は PR 本文に書く。検査結果は末尾の「検査結果」節に書く。freeze・独立受入れ・統合はここでは行わない。

- 確認 1・2：v54 の既存の表と `structure_health.rs` だけが注意・履歴を書く。表記は作品ごと、根拠は理由・検出器版・異なる項目 ID の集合。平文・新しい状態は保存せず、契約、台帳、脅威モデル、送信先、認可は変えない。対象は現在の名前と除外されていない別名（hidden を含む）。
- 確認 3(a)：`narrative_maintenance_inbox_list` は `OWN_DATA_READ_COMMANDS`。N-API の `with_db_state` → `with_conn` → `with_conn_mut` → `lock_conn` の接続上で `build_maintenance_inbox` は読むだけ。attention set/clear と異なり書込みの門を通らない。画面の点検は行わない。

| 入口・開始 | 所有者と取引 | 失敗、取消し、終了 | 再開時の状態 |
| --- | --- | --- | --- |
| 名前・別名の保存（直接・一括・履歴・復元）、初期項目の作成 | 既存の認可済み writer が確定を確認してから、ロックを返す前に同じ接続で作品単位の別取引を同期実行 | 保存の失敗・取消しなら開始しない。点検は全件を一度走査、既存 SQLite 待ちの範囲で commit または rollback して戻る。点検の失敗は保存の結果にせず、内容をログに出さない | 確定済み注意と履歴のみ。中断・失敗で古ければ次の対象保存時に再計算 |
| 削除・復元 | ID 付き対象の既存の解決は元の取引。表記対象は確定後に上と同じ点検 | 元の取消しなら点検なし。点検の取消し・失敗は点検の取引だけを取り消す | 解決・再発の履歴 |
| 作品切替・削除 | 保存の所有者・接続ロックに従う。作品 ID は保存元に固定し、切替後の作品を参照しない | 終了後の再入・保留・別ハンドル・自動再試行なし。削除失敗時は元の取引に従う | 削除確定で両表とも FK cascade |
| 全体の復元（作品の復元・DB の復元） | 点検はしない。判断と履歴は同じ DB の表にあり、そのまま残る | 復元の取引に従う。点検は関係しない | 判断・履歴はそのまま（DR-M3-53・55） |
| 取り込み（作成・更新の入口を通る保存） | 作成・更新の経路と同じ。保存の後に作品単位の点検を同期実行 | 保存の失敗なら開始しない。点検の失敗は保存の結果にしない | 確定済みの注意と履歴のみ |
| 画面を開く | 既存の読取りのみ | 既存の読取りに従う | なし |

新しい worker、接続、ATTACH、外部送信、非同期の開始待ち、タイマー、onClosed はない。検証は Node 22・指定 cargo-fast（直列）で実行し、プロセスの終了値を記録する。

## 費用（記録のみ・閾値なし）

- 点検は作品の全項目（現在の名前と除外されていない別名）を一度走査する。時間の試験は環境で揺れるため、閾値は設けない。
- 手動計測（`same_surface_scan_cost`、`#[ignore]`。試験ビルド・非最適化・走査のみ）の中央値は、100 項目 1.475 ms、1,000 項目 15.576 ms、5,000 項目 81.496 ms。
- 保存ごとに全件を走査し、そのあいだ接続のロックを握る。N 回に分かれる操作は N 回走査し、一括の保存は 1 回走査する。
- 正規化名の索引など、走査を減らす最適化は後続の候補とし、今は入れない。

## 発火の試験

- 点検が保存の経路から実際に呼ばれることを、test-failpoints の機能で確かめる。点検の中で一度だけ消費される失敗の印を立て、経路が成功した後で印が消費されていることを見る。対象は、項目の作成、commit の適用（項目の別名の変更）、地図からの抽出、ゴミ箱からの復元、snapshot の復元、sample の作成の六経路と、commit の undo・redo、項目の履歴の undo・redo（名前の変更の取消し・やり直し）。snapshot の復元は、呼び出しが二か所あるため二本で確かめる。no-op の枝は、項目のない作品への復元（戻り値の no_op が真）。本線の枝は、項目を外して feed が変わる復元（no_op が偽）。印は、各試験で対象の呼び出しの直前に立てる。commit の undo・redo は、要求 ID を変えて一度ずつ確かめる。同じ要求 ID の再実行（replay）では点検が走らないことも、同じ試験で確かめる。
- commit の undo の判定（codex_entry の変更で、bind の操作ではないもの）は、否定の試験で確かめる。bind だけの commit と、relation だけの commit を undo しても点検が走らない。判定の節を一つずつ外すと、それぞれの試験が落ちる（bind の節は bind だけの試験、codex_entry の節は relation だけの試験）。
- feed が変わると判定された復元は、project-restored の印を立てる（build_snapshot_restore_feed_events）。二関数（narrative_extraction/change_feed.rs の is_epoch_reset_marker_event、narrative_extraction/restore_rebuild.rs の rotate_epoch_for_restore_in_tx）は、復元が epoch を切り替えることを示す。no-op にならない理由は未確認。項目を持つ作品では、変更がなくても no-op にならない場合がある（観測は一件。製品の行での挙動は未確認）。
- 作品の分離は、同じ表記の項目が別の作品にある場合に、片方の走査がもう片方の項目を数えないことを一本で確かめる。各作品に一件ずつある表記を足し、絞り込みが外れると件数が変わる形にしている。

## 未確認の候補

- `narrative_runtime_policy::tests::typed_setter_cas_updates_mode` は、初回の既定の全件試験で一度だけ失敗した。失敗は、apply が NARRATIVE_ENGINE_DISABLED（engine の強制無効）で拒まれたもの。この試験は env_lock を取らずに apply し、環境変数 GRIMODEX_DISABLE_NARRATIVE_ENGINE を立てる別の試験（env_lock の下で動く）と並行に走ると、この拒否が出得る。ソースからの推定で、再現は確かめていない。単独では通る。その後の既定・failpoints の全件では通った。今は追わず、CI で再び出たら確かめる。

## 検査結果

検査の対象は、この文書と試験ファイルの変更を含む、追補の枝の状態である。候補の hash は PR 本文に書く。

- 既定の全件試験（`cargo-fast` の `test -p grimodex-db --no-fail-fast`）：テストの結果行 108 本（doc-tests を含む）、成功 5,309、失敗 0、ignored 81。すべての結果行が ok で、最後の doc-tests の結果行まで ok。終了値 0。
- failpoints の全件（`test -p grimodex-db --features test-failpoints --no-fail-fast`）：テストの結果行 110 本（doc-tests を含む）、成功 5,353、失敗 0、ignored 81。終了値 0。
- 焦点（`same_surface` の試験）：成功 14、ignored 1（`same_surface_scan_cost`、手動計時の試験）、失敗 0。数は failpoints の全件の結果から、same_surface の試験を数えたもの。
- clippy（`+1.100.0 clippy -p grimodex-db --all-targets`）：終了値 0、警告 0。
- clippy（同、`--features test-failpoints`）：終了値 0、警告 0。
- 発火の試験：failpoints の全件で、六つの経路（項目の作成、commit の適用、地図からの抽出、ゴミ箱からの復元、snapshot の復元、sample の作成）と、commit の undo・redo、作品の分離の試験がすべて ok（snapshot の復元は no-op と本線の二本。commit の undo・redo は、要求 ID を変えて一度ずつ確かめ、同じ要求 ID の再実行では点検が走らないことも確かめる）。判定の否定の試験（bind だけの commit、relation だけの commit）も ok。既定の全件では作品の分離の試験が ok。
- 所有権：`pnpm test:narrative:native-ownership` 終了値 0（active=85、scanned=597）。
- scope：`node --test scripts/ci-change-scope.test.mjs` 52 本中 52 本成功、終了値 0。
- arch：`node --test scripts/validate-architecture.test.mjs` 23 本中 23 本成功、`node scripts/validate-architecture.mjs` 終了値 0。
- 基点との差：`policies/narrative` と `src/db/generated/schema-contract.json` は基点 a623e58dd と差がない（終了値 0）。ledger（`policies/narrative/protected-writers.json`）も差がないため、sha の食い違いは 0。
- 整形：`rustfmt --check`（試験ファイル、edition 2021）終了値 0。
- 空白：`git diff --check a623e58dd` 終了値 0。
