# 出典の正本を本文の authorship mark 1 か所にする作り直し（M3、2026-12-09）

この文書は、pi が実装する各 brief の「決定の正本」です。brief は、この文書の該当節だけを読ませます（全文は読ませない）。
決定記録は `nir1-lane-decisions/m3-decisions.md` の DR-M3-60〜64。調査（事実）は `authorship-single-source/` の 4 文書です。

## 1. 決定（利用者の回答。原文の方針）

- 方針（原文）：「対処療法よりどちらか 1 か所だけを正本にする作り直しの方向が良くないでしょうか？AIの割合が高速で集計できる旨味はほぼありません」「別に保存するなら割合だけを保存すれば良い話です。どちらかから書き戻して等の動作は複雑過ぎます」「版の前にやってください」。
- 正本は本文の TipTap `authorship` mark だけ。DB は、割合を保存しない（読む時に本文から数える）。行（`authorship_spans`）から mark を貼り直す処理、mark から行を作る処理、行を控えて戻す処理は無くす。
- 問 168：①Codex の概要も mark の持てる文書の形にする ②更新時に 1 回だけ、行を本文の mark に写す（mark の無い文字だけ。mark がある所は mark が正本）。schema 55 を使う ③AI 監査の書き出しと MCP の報告の形を作り直して版を上げる ④codeBlock の text にも mark を許す。
- 問 169：③の形の案は了承（knowledge を `authorship-report.json` に別枠で足す。MCP の旧項目の別名は付けない）。
- 問 170：①の書き方は **Y**：`codex_entries.summary` と `codex_entry_phases.summary_override` の**列そのもの**を TipTap JSON（mark 付き）にし、平文の列は残さない。
- 統合の決定：行は写した後に全部消し、表の定義は残す（DROP は次の版以降）。A3（`codex_field`）・A2・A5 は不要。
- 問 171（記録の鎖の連続性）：9 節の案で了承された。

## 2. 用語と定義

- **mark**：TipTap の `authorship`（`src/features/attribution/AuthorshipMark.ts`）。属性は `source`（human／ai／unknown）・`timestamp`・`model`・`chatMessageId`・`traceId`・`toolName`・`toolVersion`・`manualOverride`・`originalLength`。
- **行**：`authorship_spans` の行。この作り直しで、写した後に全部消し、以後は読み書きしない。
- **文書の形**：TipTap の JSON 文字列（`{"type":"doc",...}`）。

## 3. 数え方（共通の定義。実装は TS と Rust の 2 つ、共通 fixture で一致）

入力は文字列と、**呼び手が渡す「許す形式」の集合**。判定の規則は 1 つ。

1. 文字列を JSON として parse でき、オブジェクトの `type` が `"doc"`：TipTap JSON。先頭の文字や key の順には頼らない（Rust の `serde_json` は `preserve_order` が有効で、組み立てた文書の key の順は変わりうるが、parse すれば同じ）。
2. 上に当たらず、許す形式に HTML があり、先頭（空白を除く）が `<`：HTML（断片の詳細欄は `editor.getHTML()` で保存する。`<span data-authorship="ai" ...>`）。
3. それ以外は、次の例外を除いて平文。全文字が `unmarked`。
   - 先頭（空白を除く）が `{` で JSON として読めない値は、壊れた文書として数えない（`uncounted`）。件数は `uncountedRows` に記録し、その場面の文字数は `null` とする。
   - 本文・断片の値が列の既定値 `{}` なら 0 字と数える。概要の `{}` は平文として 2 字と数える。

これらの例外について、TS の `countJsonOrPlain`・`countStoredAuthorship` と Rust の数え方は後続の単位で揃える。

列ごとの許す形式：場面・ノート・Codex の本文・詳細値・Phase の本文＝JSON と平文、断片＝JSON・HTML・平文、**概要（`summary`／`summary_override`）＝JSON と平文だけ**（平文の概要が `<` で始まっても HTML と読まない）。

規則：

- text ノードの長さは **UTF-16 code unit**。段落・改行・ノードの境界は数えない。
- 区分は `human`／`ai`／`unknown`／`unmarked`。mark が無い、または `source` がそれ以外：`unmarked`。`total` は 4 区分の和。割合は `humanRatio = (human + unmarked) / total`（`total` が 0 なら 0）、`aiRatio = ai / total`。AI は `model` 別にも数える（`model` が無ければ `__unknown_model__`）。
- 数えない：`sceneBeat` ノードの配下、未配置ビート（別の列）。数える：`generatedProseBlock`、`codeBlock`（mark を許す。決定 4）。
- HTML：タグは数えず、実体参照（`&amp;` `&lt;` `&gt;` `&quot;` `&#39;` `&#x...;` `&nbsp;` など）は 1 文字として数える。`span` の入れ子では、内側の `data-authorship` を優先する。
- 割合は保存しない。読む時に本文から数える。

場面の通常保存の文字数（`charCountForBody.ts`）と同じ定義であることを、試験で確かめる（定義が違えば、その差をこの文書に追記して止める）。

## 4. 概要の文書化（Y）

保存値は TipTap JSON の文字列。許す node は `doc`・`paragraph`・`hardBreak`・`text` だけ、mark は `authorship` だけ。許さない node・mark が来たら、text だけを残して段落にする（正規化。保存時に Native が行う）。

- **平文化**（`summary_plain`。TS と Rust に 1 つずつ。共通 fixture）：値が NULL なら NULL。文書の形（3 節の 1）なら、段落を `\n` で連結し、`hardBreak` も `\n`。文書でなければ、値をそのまま平文として返す（古い形式の読み取りを残す）。
- **平文→文書**（`summary_doc_from_plain`）：`\n` で分割し、1 行を 1 段落にする（空行は text の無い段落、`\r` は行の中に残す）。平文→文書→平文が **1 byte も変わらない**ことを fixture で固定する。
- **判定の規則**：3 節と同じ 1 つの規則（parse できて `type` が `"doc"` のオブジェクト）。利用者が概要にその JSON 文字列そのものを平文として書いた場合だけ誤判定する（残る制限）。
- **Phase の `summary_override`**：NULL は継承、空（`''`、または平文が空の文書）は「空に上書き」、それ以外は上書き。この 3 つの意味を保つ。書く時、平文が空の入力は `''` に寄せる（DR-M3-66）。
- **長さ**：MCP の入力の制限（制御文字除去・trim 後 2,000 UTF-8 byte）は、平文に対して今のまま。画面の編集欄・Native の代入に、新しい上限は足さない。
- **AI の出所**：agent・MCP が概要を書く時は、Native が平文から文書を作り、全 text に `source: "ai"` の mark（`model`・`timestamp`・`chatMessageId`・`traceId` を付ける）を付ける。`__lane_summary__` の行は書かない。

## 5. 読む所・書く所

読む所（約 40 か所）と書く所の一覧は `authorship-single-source/survey-summary-readers-writers.md`（file:line つき）。方針：

- 平文として読む所はすべて `summary_plain` を通す。空判定・長さ・トークン計量・文字数の cap・検索・差分・書き出し・ツールチップの短縮は、通した後の平文に対して行う。
- 保存バイトの計量（NIR の capacity 診断の `length(CAST(summary AS BLOB))`、`octet_length`）は、保存値を数えるのでそのまま。平文の予算と混同している所だけ直す。
- 書く所は、Native（Rust）の 1 つの関数 `normalize_summary_for_storage(value, origin)` を通す。`value` が文書の形ならそれを検証・正規化して保存、平文なら文書を作って保存する（`origin` が AI なら全 text に AI の mark）。画面・agent・MCP・取込み・複製・rename・undo・復元は、この関数を通す。
- 古い形式（平文）の undo journal・ゴミ箱の payload・プロジェクトのスナップショット・影響レビューの baseline・抽出の journal は、読み取り（復元）を残す。復元時に `normalize_summary_for_storage` を通して文書にする。

## 6. 全文検索（FTS）

`codex_fts`（trigram、外部コンテンツ）と `codex_fts_en`（porter）の summary は、trigger から生の列を渡している（`migrate.rs` の 1262〜1303、9336〜9348、10137〜10162 付近。`fts.rs` の 141〜177、432〜438）。JSON の列からは trigger が平文を作れない。方式：

- 2 つの FTS 表を、自分の文字を持つ表（外部コンテンツでない）に作り直し、`name`・`aliases`・`summary`（平文）などを Rust が書く。旧 trigger は外す。
- 代わりに trigger は、`codex_entries` の変更ごとに `codex_fts_dirty(entry_id)` に印を 1 行足すだけにする（`INSERT OR IGNORE`、平文を作らない）。
- Rust の `flush_codex_fts_dirty(conn)` が、印のある項目の索引の行を平文で作り直し、印を消す。呼ぶ所：書き手の取引の終わり、検索の入口（結果を返す前）、DB を開いた後。書き手が漏れても、次の検索の前に直る。
- 移行（schema 55）で、2 つの表を作り直し、全項目を作り直し待ちの状態にする。
- LIKE を使う所（renderer の短い検索、DB の fallback、MCP の検索と関連項目、共有 readDomain）は、列を LIKE せず、平文を作って比べる。大きな作品で遅くなる所は、FTS を使うか、候補を絞ってから平文で比べる。

細部（索引表の形・dirty 表・flush を呼ぶ所・MCP の扱い・write clock・移行の判定・受入れの試験・PR の割り方）は `docs/plans/nir1-lane-decisions/m3-decisions.md` の DR-M3-65。

## 7. digest・semantic

原則：**hash・digest・索引・埋め込みが見る summary は、常に「文書から作った平文」。生の列の JSON は見ない。** 平文→文書→平文が一致するので、移行の前後で値が変わらない。

- 変えない：Feed の snapshot（`canonical_feed_snapshots.rs` の codex-entry・Phase）、NIR の source revision の summary の部分（`source_revision.rs`）、agent の入力 digest（tool の論理入力は平文）、スナップショット復元の digest 一致の判定、semantic の埋め込みの入力（`build_codex_embed_text` は平文の summary を取る）と content hash の summary の部分（`compute_codex_content_hash`）。既存の event・head は書き換えない。
- 実装：生の列を読んで hash する所は、読んだ値を `summary_plain` に通してから hash する。Feed の snapshot は SQL の `json_object` が生の列を入れているので、取り出した後で `summary` と Phase の `summaryOverride` を平文に置き換える。
- 本文（`content`）の JSON は今のまま（mark 込みで hash）。

## 8. 移行（schema 55）

保存の形式を 54 から 55 に上げる（DDL は 6 節の FTS の作り直しと dirty 表。A10a で入れる）。

**データの写しは、DB を開く経路への配線を D9 の 1 回だけにする。** C の PR は、写しの関数と試験（fixture）だけを入れ、起動の経路からは呼ばない。D9 が、全関数を **1 つの取引で順に 1 回だけ**流し、完了印（`meta` の `authorship_consolidation_done`）を同じ取引で立て、行を全削除する。理由：行から mark への写しは、写した後に人が編集した本文には再実行できない（古い行の位置が、人が足した文字に当たり、人の文字に AI を付ける）。流す回数を 1 回にして、再実行の問題そのものを無くす。

- 各関数は、写した行を**同じ取引で消す**（再実行しても、行が無いので何も変わらない）。試験に「写す→人が 5 字足す→もう一度流す→人の文字に AI が付かない」を必ず入れる。
- 完了印があれば何もしない。取引が失敗したら巻き戻して起動を止める（利用者の DB を中途半端にしない）。
- C の PR が merge されても、読む側・書く側（A・B）は、平文と文書の両方を読めるので、写す前の DB でも壊れない。D1〜D3（出典の読み手を mark に切り替える）から D9 までの間の master では、行にしか出典が無い項目（MCP 作成の Codex など）は、AI として数えられない。**この間の master は版にしない**（版は D9 の後）。

| 関数                               | 内容                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 概要                               | 平文の `summary`／`summary_override` を文書にする。行（`codex_entry_id` で `phase_id` が NULL、概要の lane）の範囲を mark にする。範囲は平文の UTF-16 の位置で、段落をまたぐ時は `\n` を 1 と数える。実モデル名は lane の番兵（`__lane_summary__`）で失われているので、`model` は付けない。`timestamp`・`chat_msg_id`・`trace_id` は行から写す |
| Codex の本文・詳細値・Phase の本文 | 行を、本文の text の累積位置（0 から）で mark にする。**mark の無い text だけに付ける**（既に mark がある所は mark が正本）。codeBlock の text にも付ける                                                                                                                                                                                      |
| 断片                               | JSON なら同じ。HTML なら、実体参照を数えた位置で `<span data-authorship="ai" ...>` を足す。安全に写せない形（壊れた HTML）は写さず、件数を `meta` に残す                                                                                                                                                                                       |
| 付箋・場面                         | 付箋の本文は断片と同じ。場面（同梱サンプルの場面が主。本文に mark が 1 つも無く行がある場合だけ）は ProseMirror の位置（ノードの開き・閉じを 1 と数える）から写す。mark が既にある場面は何もしない                                                                                                                                             |
| Feed                               | 鎖（head）を持つ項目で、本文または概要の保存値を変えたものは、標準の書き手で更新 event を 1 件追記する（9 節）。追記が失敗したら移行ごと巻き戻す                                                                                                                                                                                               |
| 完了                               | 完了印を立て、残った `authorship_spans` の全行を削除する（表の定義は残す）                                                                                                                                                                                                                                                                     |

写せない物（不正な範囲、孤立した行、所有者が無い行）は捨て、件数を `meta` に残す。

## 9. 記録の鎖（Change Feed）— 問 171 で了承

事実：公開版 v2.0.10（2026-08-01、保存の形式 2）には Feed の表が無く、Feed は 2026-08-14（#530）以降。公開版から更新する利用者には鎖が無い。鎖を持つのは、導入後のビルドで作った DB だけ。Feed は、項目の head の after と今の before が食い違うと、保存を `NARRATIVE_CHANGE_FEED_DISCONTINUITY` で拒否する（`change_feed.rs` の 1680〜1760 付近）。
決定（利用者の確認：問 171）：7 節の原則で、概要由来の食い違いは起きない。対象は、行から mark を写した結果、下記の正規 snapshot の digest が実際に変わる既存 key に限る。**鎖（head）を持つその項目だけ、移行の中で標準の書き手（`append_narrative_change_transaction_in_tx`）を通して更新 event を 1 件追記する。追記が 1 件でも失敗したら、移行全体を巻き戻して起動を止める。** 副作用（了承済み）：その項目の NIR の未確認の抽出提案が古くなり、semantic はその項目だけ 1 回再埋め込みになる。head の直接更新、全 head を免除する marker、digest から mark を除く案は採らない。

**受入れは digest の一致でなく、保存の往復で確かめる**（A9 と C4 の試験）：実 Native で、(1) 変更前のコードで項目を作り head を作る、(2) 列を文書の形にする（または mark を写す）、(3) **次の保存が通る**（`NARRATIVE_CHANGE_FEED_DISCONTINUITY` が出ない）。次の種別ごとに行う。

<a id="c4-feed-decision-addendum"></a>

### C4 の決定記録追補

DR-M3-64／問 171 と統合の 12-10 22:00 の決定 C4＝①：**既存の exact object key ごとに、既存 head があり、移行前後でその key の正規 snapshot の digest が変わる場合だけ、標準 append で `update` を 1 件追記する。** 列や子の変更件数ではなく key の数を数える。同じ行を別 key が見る場合も head は別（`canonical_feed_snapshots.rs:657–673`、`narrative_extraction/change_feed.rs:328–350,574–605`）。親・子とも既存 head があり、両方の正規 digest が変わることを確認できれば各 1 件。参照だけの親、digest 不変、head 無しは 0 件。元の event／head の直接書換え、親 digest の方式変更、免除 marker は採らない。

下表のソースは断りがなければ [`src-tauri/crates/grimodex-db/src/`](../../src-tauri/crates/grimodex-db/src/) 相対。`K(kind, field, id)` は `{"kind":kind,"<field>":id}`、`C(id)` は `{"kind":"component","componentId":id}` の略記。**対象**は上の条件付き。**未決**は、既存の key・正規形・writer で鎖を説明できるまで C4 の実装に進めない箇所であり、除外を決めたものではない。

| 種別／exact object key | 正規 snapshot と digest に効く値 | 所有の確認・既存 writer／合成往復の入口 | C4 の判定 |
| --- | --- | --- | --- |
| 場面 `K(scene, sceneId, id)` | `canonical_scene_snapshot` は `nodeType=scene` の `canonical_tree_node_snapshot`。`tree_nodes.content` は mark 込み。`parentId` は参照、子の行・本文は入らない（`canonical_feed_snapshots.rs:25–35,56–95,419–426`）。 | `tree_nodes.project_id`。`tree_node_create` または Map 昇格で head、`save_scene_body_bundle` で次の本文保存（`domain_writes.rs:3030–3086,3283–3291,3641–3669`、`scene_body.rs:444–461,598–616,1114–1219`、`map_writes.rs:1581–1599`）。 | 対象。body だけの変更で scene-scope や Map の参照先の head は動かさない。 |
| ノート `C(tree-node:<id>)` | 同じ `canonical_tree_node_snapshot` の `content`（`canonical_feed_snapshots.rs:56–95,644–648`）。 | `tree_nodes.project_id`、`nodeType=note`。`tree_node_create`／`tree_node_patch`、本文は `save_scene_body_bundle` → `note_body_save::body_feed_event` → `tree_feed_event`（`domain_writes.rs:3283–3358,3641–3669,4189–4211,4666–4679`、`note_body_save.rs:8–35`、`scene_body.rs:598–605,1141–1157`）。 | 対象。Map 上の同じノートでも通常の本文保存は `tree-node`。`map-note` を同一視しない。 |
| Codex 本体 `K(codex-entry, entryId, id)` | `canonical_codex_entry_snapshot` は `codex_entries` 1 行。`summary` は平文化、`content` は mark 込み。`parentId`・`tagsCache` 等は入るが、Phase・詳細値の行は入らない（`canonical_feed_snapshots.rs:141–171,466–473`）。 | `codex_entries.project_id`。`agent_codex_create`／`agent_codex_update` の正規形（`agent_writes.rs:2783–2793,3793–3807,4091–4112,4239–4333`、`agent_writes/codex_history_feed.rs:27–46`）。Map の昇格／frame 抽出も同じ key（`map_writes.rs:1434–1459,1581–1599,1616–1624`）。 | 対象。概要だけで平文が同じなら 0。詳細値／Phase だけを変えた場合も本体は 0。 |
| Phase `K(codex-phase, phaseId, id)`／子 `codex_phase_detail_overrides` | `collect_phase_snapshot` は `summary_override → summaryOverride`（平文）、`content_override → contentOverride`、さらに `definition_id` 順の `detailOverrides[].{definitionId,value}` を含む。anchor と親 Codex は ID だけ（`narrative_extraction/phase_operations.rs:96–139`）。 | `phase.entry_id → codex_entries.project_id`、詳細定義も同じ project。`agent_codex_mutate` の `phase.create` → `phase.update`（`phase.aggregate` も同じ）で本文／子を保存。NIR apply、定義／anchor の cascade も Phase key（`canonical_feed_snapshots.rs:482–502`、`codex_writes.rs:76–108,262–279,1014–1114,1663–1667`、`narrative_extraction/commit.rs:1280–1314`、`phase_cascade_feed.rs:96–125`）。 | 対象。本文と複数の子が変わっても Phase head に計 1 件。子の独立 key／writer は見つからず、復元の子行も Phase key に属する（`project_snapshots.rs:594–601`）。同じ定義を使う base 詳細値・Codex 本体・他 Phase の head は 0。 |
| Codex base 詳細値 `K(codex-detail-value, valueId, id)` | `canonical_codex_detail_snapshot`：`codex_detail_values.value` と行 ID／定義 ID／entry ID／version・時刻。`valueId` は保存行の `id`。検索時に `(entry_id, definition_id)` に解決する（`canonical_feed_snapshots.rs:214–237,514–525`）。 | entry・definition とも同じ project。`agent_codex_mutate` の `detail.value.upsert` で作成→再 upsert。rename／NIR apply も同じ行 ID（`codex_writes.rs:301–324,780–800,1690–1696`、`domain_writes.rs:743–771`、`narrative_extraction/nir_feed_canonical.rs:65–105,120–131`）。 | 対象。base `value` の変更では Phase の override は変わらない。復元集約の `C(codex-detail-value:<entryId>:<definitionId>)` は ID を `:` で連結し、loader は `split_once(':')` で分ける（`project_snapshots.rs:573–585,924–937`、`canonical_feed_snapshots.rs:633–637`）。ゴミ箱から復元した `restored-codex-entry:<itemId>` に詳細値を保存すると、`valueId` では読めても複合 key から元の組を復元できず、集約の読み出しは失敗し得る（`trash_bin.rs:129–131,581`）。この場合の正規形の対応は**未決**。復元用 loader は C4 の根拠にしない。現行復元はこの key の個別 head を作らず、通常 upsert も継がない。既存 head があれば生成元と連続性も未決。 |
| 断片 `C(snippet:<id>)` | `canonical_snippet_snapshot` は `snippets.content`（JSON／HTML の保存値）を含む。`sceneId` は参照、場面本文は入らない。`contentSource` 列は digest に入るが移行しない（`canonical_feed_snapshots.rs:194–212,623–625`、§12）。 | `snippets.project_id`。`snippet_writes::create` → `update`、key と digest は `append_change_result`（`snippet_writes.rs:311–317,345–405,435,537`）。 | 対象。Map 昇格の key は別。 |
| Map 昇格ノート／断片 `C(map-note:<id>)`／`C(map-snippet:<id>)` | `capture_map_feed_state` は note に `canonical_tree_node_snapshot`、snippet に `canonical_snippet_snapshot`。本文を含む別 head だが共通 key loader はこれらを解決しない（`map_writes.rs:1424–1450`、`canonical_feed_snapshots.rs:623–649`）。 | `apply_map_write` の `promote-sticky` が昇格先に `create`。所有の検査は元の行の project（`map_writes.rs:1580–1606,1751–1765,1800–1834`、`narrative_extraction/change_feed.rs:2355–2364`）。通常のノート／断片保存は上記の本体 key のみ。参照 cascade と断片の chat source unlink は、削除対象を参照する行を選び、別 head の version・digest が現在行と一致するときだけ別 key にも追記する（`reference_cascade_feed.rs:99–110,193–202,302–311`、`chat_source_unlink_feed.rs:88–96,119–128`）。 | 昇格による別 head の生成は確認できるが、次の実 writer による継続は**未決**（受入れ 2）。本体と別 key の両方で往復を構成でき、両 digest が変われば計 2 件、片方だけなら 1 件（不在側は作らない）。本体 key の保存成功は別 key の証拠にならない。 |
| Map sticky `C(map-sticky:<id>)`／Trash `C(map_sticky:<id>)` | 前者は `sticky.*` の生行で `map_stickies.body` を含む（`canonical_feed_snapshots.rs:375–393`、`map_writes.rs:1424–1432`、`migrate.rs:1421–1437`）。後者は Trash の別 key、`s.*` に position の `x,y,pinned,z_index` を足す別の形（`trash_bin.rs:721–806,880–900,996–1047`）。 | `sticky.board_id → map_boards.project_id`（両 prefix とも同じ owner 検査、`narrative_extraction/change_feed.rs:2443–2451`）。Map bundle の `promote-sticky` は前者に `delete` のみ。branch 作成／復元／消去は付箋の行も扱うが branch の event だけ（`map_writes.rs:1544–1606,1751–1765`）。通常の [`mapApi.ts:651–743`](../../src/features/map/mapApi.ts#L651-L743) `createSticky`／`updateSticky` は Drizzle とタイムラプス（`change_events`）、Narrative head は作らず進めない。 | `body` は digest を変える候補だが**未決**。前者の削除 head の after は空で、生きた行への通常保存の鎖にはならない。後者は `trash.restore` で live head を作れるが、共通 loader にこの prefix はなく、その形・key を継ぐ通常本文 writer も確認できない。`updateSticky` の成功や、昇格で別 key の削除が通るだけでは往復の代わりにならない。board／branch／position の head で代用しない。 |

| 負例候補／exact object key | 正規 snapshot・所有・既存 writer／合成での確認点 | C4 の判定 |
| --- | --- | --- |
| Map `C(map-board:<id>)`・`C(map-ai-branch:<id>)`・`C(map-frame:<id>)`・`C(map-position:<id>)`・`C(map-edge:<id>)` | `canonical_map_component_snapshot` は各 `SELECT *` の単一行。board は project 直結、他は `board_id` で owner を確認するだけ。branch の prompt／seed IDs、position の各 FK、edge の端点はあるが、sticky／note／断片等の本文や詳細値は入らない（`canonical_feed_snapshots.rs:375–393,646–647`、`migrate.rs:1385–1415,1494–1584`）。`apply_map_write` の board 作成・branch 作成等・frame 抽出（frame 削除と position 作成）・edge 昇格（edge 削除）で記録（`map_writes.rs:1532–1666`）。 | 対象外。Map の子本文だけを変えたとき、ある親／参照 head はすべて 0。bundle の payload／journal が子を扱うことは親 digest に子を含む根拠ではない。 |
| Project `K(project, projectId, id)` | `canonical_project_snapshot` は `projects` の設定・outline 等の 1 行のみ。`project_patch`（`project.meta.update`）が project の通常 head をつなぐ。`project_create` の組込み type は別 key の event（`canonical_feed_snapshots.rs:38–54,408–418`、`domain_writes.rs:1611–1638,1735–1769,1933–2038`）。 | 対象外。子の本文・詳細値を含まない。通常の project head と下記の復元 marker は別扱い。 |
| `K(scene-scope, sceneId, id)`／`K(scope-registry, projectId, id)` | `canonical_scene_scope_snapshot` は registry と binding の型（registry revision／token、timeline 等の参照、principal、binding version／token）。`canonical_scope_registry_snapshot` は registry と自分の metadata。project 所有の scene／registry を検査し `update_narrative_scene_scope`／`update_narrative_scene_scope_registry` が書く（`narrative_extraction/scene_scope.rs:41–52,411–495,730–755,1698–1757,1843–1982`、[`narrative_scene_scope.rs:42–100`](../../src-tauri/crates/grimodex-core/src/narrative_scene_scope.rs#L42-L100)・[同 176–200](../../src-tauri/crates/grimodex-core/src/narrative_scene_scope.rs#L176-L200)）。 | 対象外。scene-scope は registry を入れ子にするが、scene 本文は読まない。本文だけの通常保存で Scope token を進めるわけではない（`domain_writes.rs:4517–4532`）。 |
| `K(scene-body-declaration, sceneId, id)` | project／scene 所有の binding の宣言用 2 cell を読む `canonical_scene_body_declaration_snapshot`。Scene 本文の写しでない。宣言／撤回の writer が append（`canonical_feed_snapshots.rs:435–444`、`narrative_extraction/scene_body_declaration.rs:459–495`、`narrative_extraction/scene_body_declaration/writer.rs:199–251`）。 | 対象外。この key 固有の継続性の扱いも C4 に転用しない（`narrative_extraction/change_feed.rs:1708–1719`）。 |
| Codex catalog の個別 head：`C(codex-type:<id>)`、`C(codex-tag:<id>)`、`K(codex-detail-definition, definitionId, id)`／復元入力 `C(codex-detail-definition:<id>)`、`C(codex_semantic_binding:<id>)`、`K(codex-relation, relationId, id)` | project 所有の type・tag・定義・binding・relation の正規行。`fieldConfig` や `definitionId`、relation の両端の ID はあるが本文・詳細値の行はない。個別の Codex mutation／NIR semantic binding、復元時の key 対応（`canonical_feed_snapshots.rs:173–192,239–303,474–481,504–513,625–639`、`codex_writes.rs:58–76,109–146,162–224`、`narrative_extraction/semantic_bindings.rs:46–65`、`narrative_extraction/commit.rs:1318–1330`、`project_snapshots.rs:548–571`）。タグ付けの通常 writer は `tagsCache` 入りの本体／断片 key、tag 行と子本文の結合ではない（`domain_writes.rs:404–425,549–609`）。 | 対象外。定義や binding の head を詳細値の head と混ぜない。 |
| `project:codex-catalog:<projectId>`（NIR `sourceKey`、Feed key ではない） | `resolve_codex_catalog_in_snapshot` の project 集約 revision token には、本体 `content`、Phase `contentOverride`、base `detailValues[].value` と `phaseDetailOverrides[].value` が入る。概要は平文（`narrative_extraction/source_revision.rs:897–969,996–1080,1125–1158`）。 | Feed として対象外。入れ子の本文・詳細値で source revision が変わっても、catalog 親 head に event は足さない。 |
| 実 snapshot restore の root／`rows`：各行の key、スコープ用 `C(project-snapshot:<snapshotId>:<scope>)`、marker `K(project, projectId, id)` | `capture_snapshot_feed_state` は project／scope 内の生 SQL 行（`table:primaryKey`）、各 root の `canonicalSnapshot`、version 等を集める。Phase の子は Phase の `rows` にも入る。`authorship_spans` や表示専用の `editor_stickies`（Map 付箋とは別）は個別 root でなくスコープ成分。実 restore はこれらの**集約** digest で差を判定し、差があれば `project-restored`／`requiresFullRebuild` marker を 1 件作る（`project_snapshots.rs:473–601,693–719,815–991,3245–3354`）。`flatten_codex_summaries` は再帰先の各オブジェクトで、① `contextMode` を持つ場合だけ `summary`、② その有無によらず `summaryOverride`、③ 復元 `rows` では `codex_entries:` 行の `summary` と `codex_entry_phases:` 行の `summary_override` を平文化する。Phase の正規形は `contextModeOverride` を持ち、②により同じ平文の概要だけの差なら 0 件。本文・詳細値の mark は残る（`narrative_extraction/change_feed.rs:3651–3685`、`narrative_extraction/phase_operations.rs:96–107`）。 | 対象外。root の正規形の参照は使えるが、復元の集約形は通常 head の digest ではない。実 restore の event は marker と Scene Scope 再結合等で、`rows` の key ごとには append しない。marker は通常 project head を進めない（`narrative_extraction/change_feed.rs:3327–3344`）。 |

**標準 append と過去の復元。** `append_narrative_change_transaction_in_tx` は呼び手の取引内で `Normal`。対象があれば、候補値の保存と同じ取引で C4 用の新しい監査行（`change_events` の新規 UID と対象 head より後の sequence）を確保し、その UID を指定した Narrative transaction に対象 key ごとの event を結び付ける。標準 append は `(project_id, event_uid)` で sequence を引き、`op_type = source_domain` を検査する。`(project_id, source_change_event_uid)` は Narrative transaction ごとに一意なので、head を作った通常保存の UID は再利用できない。head は `(canonical_sequence, event_ordinal)` が進む場合だけ更新される（`migrate.rs:3755–3760`、`narrative_extraction/change_feed.rs:574–593,2971–2994`）。C4 に使える既存の `op_type`／`source_domain` は未特定で、書き込み brief 前の**未決**事項。対象判定は `narrative_change_object_heads`、件数の検証は `narrative_change_events` で行う。対象が 0 件なら空の Narrative append は呼ばない（`narrative_extraction/change_feed.rs:2921–2994,3252–3344`）。例えば sticky の `recordMapEvent` は recorder → Native `timelapse_append_batch` → `append_renderer_change_events` で、ここには Narrative append が無い（[`mapApi.ts:59–71`](../../src/features/map/mapApi.ts#L59-L71)、[`recorder.ts:2067`](../../src/features/timelapse/recorder.ts#L2067)、[`lib.rs:12649–12676`](../../electron/native/grimodex-node/src/lib.rs#L12649-L12676)、`change_events.rs:925–941`）。

- `Normal` は通常 head の `(after_version, after_digest)` と今回の正規 `(before_version, before_digest)` を比較する。既存の実 restore marker（同一 project の `restore`／`project.snapshot.restore` 取引の `project-restored` event）の sequence が DB にある head より**厳密に新しい**場合だけ、比較不一致でも既存の例外で通り得る。head が marker 以降、他 project の marker、または同じ append 内で直前の event が作った head には効かない。通った event が head を進めれば、次はまた厳密な比較になる（`narrative_extraction/change_feed.rs:354–399,1660–1758`）。marker の存在だけでは C4 の対象に加えない。例外なしにはつながらない形は**未決**として記録する。
- `append_snapshot_restore_in_tx` は実 restore 専用の `SnapshotRestoreBatch`。通常の歴史上の marker 判定に加え、復元バッチ自身の Scene Scope 再結合について DB にある head との不一致を許す。C4 はこの入口・origin／source domain の偽装・marker・継続性の例外を使わない。通常 key と writer で説明できない head は、生成元と必要な判断を記録して止める（`narrative_extraction/change_feed.rs:1660–1758,2779–2800,2921–2940`）。

**後続 C4 の受入れ（この追補では実行も実装もしない）。** 上表の入口を実 Native で呼び、短い合成文だけを使う。C4 書き込み brief はこの追補の merge と §11 の段順の後。D9 は別。

1. 変更前の既存 writer で生きた対象と head を作る。その writer と同じ正規形で投影前の値を読み、C1–C3 の候補値を保存した後の正規 snapshot を取る。両 digest が異なる既存 key にだけ、同じ SQLite 取引で標準 append して `update` 1 件。旧 event を保持し、head が新 event の after を指すことを確認する。**同じ種別の次の通常保存が通り、その Feed event が C4 の after からつながること**まで観測する（本文だけの試験では余分な関連更新を起こさない）。digest 一致だけ、手製 head、reset では代用しない。
2. 場面・ノート・Codex 本文・断片・base 詳細値は各 1 件。Phase は本文だけ／子だけ／同じ Phase の複数箇所で各 1 件、同じ定義の base 詳細値・Codex 本体・別 Phase の既存 head は不変。Map は昇格直後に `map-note`／`map-snippet` の `create` と別 head を確認する。これは次の event の確認とは別。昇格ノートには POV・場所、断片には場面・チャットの参照がなく（`map_writes.rs:826–840,868–879`）、参照 cascade／unlink はその行を選ばない。通常保存で参照を足すと本体 head だけが進み、別 head は現在行と一致しなくなる。既存のノート試験は SQL で本体 head を複製している（`reference_cascade_feed_tests.rs:364–382`）。手製 head なしで昇格から別 key の次の event に至る操作列を示すまで、その往復と両 head を揃えるケースは**未決**。親 board／branch／frame／position 等の既存 head は不変。sticky の本文も実 writer で往復できるまでは合格扱いしない。
3. 否定試験：同じ平文のままの概要の形式／mark 差（Codex／Phase）は既存 head があっても 0 件。本文の正規 digest が変わっても head が無ければ 0 件、新規 head も無し。既存 marker 無し／実 restore marker 有りの両方で marker の件数・sequence と通常 project head が増減しないことを確認。後者の正の往復も before が連なる head で行い、古い head の不一致が既存例外で通り得るケースと区別する。上下の sequence を手製の head／marker で作らない。
4. 2 key 以上の合成ケースで、保存値を書いた後、標準 append の失敗を試験側から起こす（例：後続の Narrative event の insert を失敗させる）。取引を抜けて読み直し、本文・概要・子の詳細値、同じ取引で変更した旧出典行等、`change_events`、Narrative transaction／event／head がすべて取引前のままで、先に成功した分も残らないことを確認する。起動停止・完了印は §8／D9 の受入れであり、この追補では配線しない。

## 10. 書き出し・MCP の新しい形（問 169 で了承）

数え方は 3 節。

- `reports/authorship-report.json`：`schema: "grimodex/ai-use-authorship-report/v2"`、`basis: "authorship-mark"`、`unit: "utf16-code-unit"`。chapters／scenes の骨格と totals の項目名（`human`・`ai`・`unknown`・`unmarked`・`total`・`humanRatio`）は保つ。totals に `aiByModel: {<model>: 文字数}` を足す。別枠 `knowledge: {codexContent, codexSummary, snippets}`（同じ totals の形）を足す。`scope` は `"body-text-only"` のまま（knowledge は別枠）。
- AI 監査の bundle：`grimodex/ai-use-audit-bundle/v2`。`legacy-evidence/authorship_spans.jsonl` を廃止（index は `…-index/v2`、他の表の schema は v1 のまま）。他の表の行の選択は「本文の AI の mark」だけで行う。limitations に `ai-origin-is-read-from-authorship-marks-in-content` を足し、`only-source-ai-spans-…` など旧 3 項目を外す。
- MCP `get_attribution_report`（ツール名と入力 `scene_id` は変えない）：出力は `{schemaVersion: 2, basis, unit, scope: "project"|"scene", totals: {chars, human, ai, unknown, unmarked, aiRatio}, uncountedRows, byKind: {scene, note, codexContent, codexSummary, snippet}（project のみ、各 totals の形）, byScene: [{sceneId, sceneTitle, uncounted, human, ai, unknown, unmarked, total}], byModel: [{model, chars}], note}`。
  - 最上位の `uncountedRows` は読めない値の数で、0 件でも出力する。Codex と Phase では、同じ行の本文と概要が両方読めなければ 2 件と数える。読めない値だけを `totals` から除き、同じ行の読めた値は合計に含める。`byScene` の `uncounted` が true の行は、`human`・`ai`・`unknown`・`unmarked`・`total` が null。
  - `scene_id` で指定した場面の本文が壊れているときは、`totals` は 0、`byScene` は空で、`uncountedRows` が 1 になる。
  - `spanCount`・`bySource`・`totalCharCount` は廃止し、`note` に新旧の違いを 1 文で書く。読めない値についても `note` に「Unreadable values are excluded from the totals and counted in uncountedRows.」と書く。
- **信頼境界**（MCP）：hidden の項目・hidden の Phase は数えない。別作品の `scene_id` は拒否する。今の SQL（`codex_visible_without_scene_for`、`tn.project_id` での絞り込み）と同じ規則を、本文から数える形でも保ち、否定試験を付ける。

## 11. PR の段階と順

1 PR は本番コード 300 行以内を目安にする。**途中の master は版にしない**（版は D9 の後）。各 PR は単体で master の試験を通す。brief は、段階ごとに、前の段階の merge の後に queue へ置く（統合の指示）。

**A：両形式を読める（全データは平文のまま。挙動は変わらない）**

- A1a 概要の平文化 `summary_plain` と平文→文書 `summary_doc_from_plain`（Rust と TS、共通 fixture。判定は 3 節の 1 つの規則）。**A2〜A9 が要るのはこれだけ**
- A1b-1 数える関数（3 節）の JSON 版（呼び手が許す形式を渡す。Rust と TS、共通 fixture。`sceneBeat` 配下を除く）、A1b-2 同じく HTML 版（断片の詳細欄。`<span data-authorship>` と実体参照。新しい依存を足さず、小さな字句解析を Rust と TS に 1 つずつ。共通 fixture）
- A1c codeBlock の text に mark を許す editor の schema（組み立てる全箇所：場面、Codex の本文、断片、agent-writes の `richTextInput`、未配置ビート、外部ファイル連携の editor、詳細値の codec）と、その往復の試験
- A2〜A6 TS の読む所を `summary_plain` に通す（文脈・AI の他用途・表示・Mastra の readDomain〔Mastra へ先に知らせる〕・書き出しとゴミ箱と baseline）
- A7 Rust MCP の読み、A8 semantic・identity search・source revision・NIR の証拠、A9 Feed の snapshot と phase snapshot（9 節の保存の往復の試験）
- A10b-R（Rust の LIKE を、SQL のスカラー関数 `grimodex_summary_plain` で平文比較）、A10b-T（TS の LIKE。非文書の概要は今の SQL、`{` で始まる概要は TS で比べる）
- A10a-1 schema 55 の核（DDL、`codex_fts_dirty`、FTS を自分の文字を持つ表に作り直し、`flush_codex_fts_dirty`、検索の入口、固定値・契約・seed）、A10a-2（MCP の検索の fallback、起動時の flush、backup restore、handoff の残り）、A10a-3（書き手の取引末尾の 14 境界。DR-M3-65）

**B：書く側を文書に**

- B1 Native の `normalize_summary_for_storage`（DR-M3-66。B1a 関数と fixture／B1b Codex 本体の呼び手〔画面・agent・MCP・取込み・複製〕／B1c Phase の上書き列）、B2 画面の入力（概要）、B3 Phase・Timeline・モバイル・抽出 dialog、B4 AI 生成ボタンの出所と rename、B5 undo・ゴミ箱・スナップショット・baseline の旧形式、B6 seed（sample・Python・ブラウザ mock）

**C：移行の関数（code と試験だけ。起動の経路には配線しない。8 節）**

- C1 概要、C2 Codex の本文・詳細値・Phase、C3 断片・付箋・場面、C4 Feed の追記（9 節。brief の前に種別を確定する）

**D：出典の読み手と行の撤去**

- D1 画面の統計・バッジ・provenance 系、D2 MCP の報告 v2、D3 書き出し v2 と監査 bundle v2
- D4 行から mark を貼り直す処理の撤去、D5〜D8 書き手の撤去（場面の保存、agent_writes、core の writes・snapshots・undo_journal、project_snapshots・map・domain、main の ipc・digest、MCP の stamp）
- D9 **移行を起動の経路に配線して 1 回流す**（8 節）＋完了印＋行の全削除＋`phase_snapshots` の undo 拒否の撤去＋受入れ spec（今回の 6 通り〔Codex・場面・断片 × 削除の取り消し・ゴミ箱の復元〕＋リビジョン復元・スナップショット復元で、「復元の直後の表示値＝本文から数えた値」）

順の規則：A の全部が merge される前に、B の書く側（文書を書く PR）を merge しない。D9 より前に、移行を起動の経路へ配線しない。

C の順（統合の 2026-12-11 の決定で、当初の「C は B の後」から変えた）：

- 呼び手の無い純粋な関数（C1〜C3 の概要・Codex 文書・断片の HTML の投影と、その前の範囲の判定）は、B と並行して master に入れてよい。製品の読み書きに接続しないので、挙動は変わらない。作り直しの設計は、`projection-range-plan` →（`codex-pm-domain` → `codex-pm-projection`）と（`snippet-html-map` → `snippet-html-projection`）の 5 単位に切ってある。
- C4（記録の鎖への追記）の**書き込み**は、保存値と記録の鎖に触れるので、B の後に作る（9 節の C4 追補の受入れ）。C4 の決定記録の追補は merge 済みで、実装の依頼はそれには含まれない。
- どの C も、起動の経路・IPC・MCP・renderer には配線しない（D9 だけが配線する）。

## 12. 残る制限

- 概要に、`type` が `"doc"` の JSON オブジェクトとして parse できる文字列を平文として書いた場合だけ、文書と誤判定する。
- ファイル連携（external-mount）の場面は、出典を持たないまま（今も同じ）。未配置ビートは数えない。
- ゴミ箱の文字屑（別の仕組み）、`snippets.content_source`、`map_stickies.ai_derived` は今回の範囲外。
- 移行で写せない物（不正な範囲・孤立行）と、概要の実モデル名（lane の番兵で失われている）は残らない。
- 公開版（v2.0.10）へ戻すことは対応しない。概要が JSON の文字列として見え、古い行は残るが使われない。
- 数字が数 % 動く作品がある（行の位置の足し算＋ `char_count` から、本文から数える形に変わるため）。利用者には伝え済み。

## 13. 守ること（全 brief 共通）

- CP-4 の pin（`scripts/quality/nir1-graph/observation-prep.mjs` の `SOURCE_PINS` の 74 path）と S4 の harness に当たる file は触らない。触る必要が出たら、`grep -n "<path>" scripts/quality/nir1-graph/observation-prep.mjs evals/nir1-graph/observation-prep.v1.json` で確かめ、当たるなら止めて報告する。`electron/native/grimodex-node/src/nir1_final_request_eval/harness/workspace.rs` は pin 外だが、`authorship_spans` の payload を持つ（D の撤去の PR で扱う）。
- 新しい IPC command・権限・送信先を作らない。`electron/shared/ipcContract.ts` を変える時は、型と main の検証の両方。
- 作品の本文・作者のデータは、試験にも報告にも書かない（合成の短い文を使う）。
- `electron/shared/readDomain` に触る PR（A5、D の一部）は、Mastra へ先に知らせてから queue に置く。
