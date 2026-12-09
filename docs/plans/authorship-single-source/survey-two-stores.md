# authorship mark と authorship_spans の二重保存の調べ（12-09、Explore Sonnet、read-only）

行番号は origin/master（2eb056856）のもの。パスは /home/grimodex/Grimodex 基準。試験・seed・mock と `#[cfg(test)]` の中は除いた。

## 1. 本文に mark が保存されるか
結論：場面、Codex の本文、Phase、詳細欄、断片、付箋のすべてで、保存する JSON に mark が入る。保存の前に mark を外す処理は無い。DB の行は別に持つ。
- 場面：
  - 本文は `contentJson: JSON.stringify(doc.toJSON())`（src/features/editor/sceneBodySnapshot.ts:290）。
  - 同じ関数が text ノードごとに span の行を作る（:184）。保存は persistSceneBody.ts:426・:487 から。
  - Rust は content と span を同じ取引で DELETE＋INSERT する（src-tauri/crates/grimodex-db/src/scene_body.rs:618-636）。span と content が合っているかは検証しない。見るのは範囲と source だけ（:302-309）。
- 読み込み：content の中の mark はそのまま読み込まれ、その後、行があれば addMark で貼り直す（src/features/editor/document/sceneSidecars.ts:93-112、LinearSceneBlock.tsx:1258-1278）。行から mark を貼り直すのは node_id（場面）だけ。spansToMarkData を呼ぶのはこの 2 か所だけ。
- Codex の本文、Phase、詳細欄、断片：AuthorshipMark を含む拡張を使う（src/features/editor/detailEditorExtensions.ts:39、extensions.ts:224）。CodexContentEditor.tsx:226-227 は getJSON を丸ごと保存する。legacyEvidence.ts:1170-1184 も content・value・contentOverride を mark の置き場として扱う。summary と summary_override は平文で、mark が無い。
- 付箋：extensions.ts:283-294 に mark があり、StickyBodyEditor.tsx の onUpdate が getJSON を保存する。
- 未配置ビート：unplaced_beats_doc に mark が入る（createUnplacedBeatExtensions.ts:80）。persistSceneBody.ts:426 は `deriveSceneBodySnapshot(doc, [], …)` と空の配列を渡すので、この部分の行は作られない。
- 人の保存が行に触るか：
  - Codex の作成は `authorshipSpans: []` で行を全部消す（src/features/codex/api.ts:319）。更新は null で行に触らない（:503）。
  - 断片、付箋、Phase、詳細欄では、人の保存の側から行を書く呼び出しは見つからない（保存先での変化は未確認）。

## 2. 行を書く所（本番のコードだけ）
- 場面：
  - scene_body.rs:618-636。人の保存と apply_prose_stage（:440-）が共通に使う。
  - Electron 以外の分岐：persistSceneBody.ts:569 → api.ts:62 → domain_writes.rs:280-360。
- AI の書き込み（Codex と断片）：
  - agent_writes.rs:2131-2160 が合流させる（create は :2350、update は :2680）。断片は :4690-4710。
  - 付与元は electron/main/ipc.ts:1294-1311。main が mark と span を同時に作り直す（ipc.ts:1068-1100、agentToolInputDigest.ts:364-480）。
  - MCP は stamp_mcp_body（agent_writes.rs:1630）と tools/codex.rs:256-268・407-422。
  - core/writes/codex.rs:136-190 は agent_writes.rs と同じ合流の複製。
- undo／redo：core/snapshots.rs:163-215、undo_journal.rs:316・430・743・782。Codex の削除の復元は agent_writes.rs:2891。
- スナップショットの復元：project_snapshots.rs:347・746-770・2676・2912、TS 側は projectSnapshotApi.ts:566。
- 付箋：
  - map_writes.rs:586 は、作成と undo で行を丸ごと戻す。
  - :921・:1122 は、昇格の時に所有者の列を付け替える。:1047 は AI の枝を消す。
- phase_id と detail_value_id の行：
  - 書くのは `authorship_replace_lane`（domain_writes.rs:280）だけ。TS から呼ぶのは node のレーンだけ（api.ts:62 ← persistSceneBody.ts:569）。`replaceOwnerLaneAuthorshipSpans` は定義だけ（api.ts:90）。
  - そのため本番のコードでは、Phase と詳細欄の行を書く所が無い。
  - phase_snapshots.rs:26-37 は、行がある前提で undo を拒む。
- 書かない所（場面の削除の取り消し、ゴミ箱からの復元、リビジョンの復元では、行が戻らないか古いまま）：
  - trash_bin.rs の復元の INSERT（:458・537・611・684・751）。
  - revision_restore.rs:267-285。
  - TreeNodeRestoreState（domain_writes.rs:2550-2589）。
  - 行は ON DELETE CASCADE（migrate.rs:1095）。
- ゴミ箱の文字屑：payload が独自に spans を持ち（TrashBinCapturePlugin.ts:67-80）、挿入の時に mark を付け直す（trash-bin/editorInsert.ts:37-60）。これが 3 つ目の表現。

## 3. 行を読む所
- 集計：attribution/projectStats.ts:19-95（場面。human は total − ai − unknown で、total は tree_nodes.char_count）、:100-（Codex と断片）。
- 集計を使う所：
  - projectAuthorship.ts:97（場面だけ）。AttributionProjectView.tsx:114・159 と ai-audit/exportBundle.ts:231・948 が使い、reports/authorship-report.json に出る。
  - provenance.ts:352・415、writingStatsQuery.ts:133、treeStore の loadBatchAiRatio、mapApi.ts:1312。
- legacyEvidence.ts：698-760 で行を抜き出し、1160-1200 で本文の mark も別に検査する（2 本立て）。
- MCP の get_attribution_report：grimodex-mcp/src/db.rs:1107-1230、tools/stats.rs:24。
- change_feed.rs:2522-2540 は持ち主を調べるだけ。phase_snapshots.rs:28 は undo の拒否に使う。
- mark を直接読む所：
  - AttributionReport.tsx:90-122、attributionStats.ts:29（開いている場面の doc）。
  - agentTrace.ts:76（toolName なども出す）。
  - export/zipExport/marksExtractor.ts、timelapse/renderers/editorRenderer.ts:15-20。
- Mastra の readDomain：表の定義だけ（electron/shared/readDomain/db/schema.ts:804-847）。読む処理は無い。
- undo_journal の snapshot：Codex と断片の before／after に authorshipSpans を入れる（snapshots.rs:54-61・94-100）。
- 記録の鎖：
  - change_events の鎖のハッシュは authorship_spans を参照しない。
  - 場面の保存の payload は `{sceneId, foreshadowRootIds}`（scene_body.rs:1066-1073）。
  - Feed の場面の digest は content（mark 入り）を含み、行を含まない（canonical_feed_snapshots.rs:74）。
  - Codex の digest は authorshipSpans を除く（change_feed.rs:3634）。

## 4. 行と mark の違い
- 行にだけあるもの：
  - 所有者の列（node、codex、snippet、detail、sticky、phase）と、位置（from と to）。
  - 平文の summary の範囲。code block も、行だけで表す（agentToolInputDigest.ts:432）。
  - lane は、model の列に入れる番兵の値 `__lane_summary__`／`__lane_content__`（core/writes/mod.rs:7-8、agent_writes.rs:2088-2097）。部分更新は model の一致で DELETE する。
  - `codex_field` の列は master に無い（A3 の #1670 で足す予定、保留中）。
- mark にだけあるもの：toolName、toolVersion、manualOverride、originalLength（AuthorshipMark.ts:15-24）。行の列にあるのは source、timestamp、model、chatMessageId、traceId だけ。
- 座標：場面は ProseMirror の位置（sceneBodySnapshot.ts:184）。Codex と断片は 0 から数える文字の位置（ipc.ts:1008-1030、snapshots.rs:146-147）。
- 時刻：mark の timestamp が null なら、保存の時刻が入る（sceneBodySnapshot.ts:190-192）。undo の snapshot は timestamp を持たず、復元の時に now が入る。
- 第 3 の置き場：snippets.content_source（migrate.rs:829）、map_stickies.ai_derived（:1463）。

## 5. ファイル連携の場面
- 専用の schema に AuthorshipMark が無い（external-mount/fileBackedEditorExtensions.ts:122）。
- 保存は includeSidecars=false で、行を書きも消しもしない（persistSceneBody.ts:426・487）。

## 6. 公開版 v2.0.10（eeaf8b14f）
2 か所に分かれた形は同じ。違いは 3 つ。
- Codex の部分更新の DELETE に `phase_id IS NULL` が無い。
- ai-audit と readDomain が無い。
- codex/api.ts に authorshipSpans の引数が無い。

## M3 の実測（/tmp/claude-1000/s/810520903999/scratchpad/authorship-measure-report.md）
- 6 通り（Codex・場面・断片 × 削除の取り消し・ゴミ箱の復元）のすべてで、復元の直後の行は 0。mark は content JSON に残り、色も出る。
- 場面は次の保存で、mark から行が作り直される。
- Codex と断片は、行が戻らない（人の保存が行を書かないため）。
- Codex の概要（平文）は、行だけが AI の範囲を運ぶ。
