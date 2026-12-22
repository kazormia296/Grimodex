# 削除→取り消し／ゴミ箱復元での AI の出典の印 実測報告（2026-12-09）

実測環境：実 Native addon（electron/main/*.pipeline.spec 形式）、使い捨て workspace、枝 claude/m3-search-rules。
spec を複数回流し、2 回目と 3 回目を機械比較して値が一致した（生データ file は片付けで削除、値は下の表に転記）。
テスト本文は 3 段落。1 段落目に AI の印、2 段落目に人の印（source=human）、3 段落目は印なし。
Codex と断片は markCodexContentAsAi が「印のない文字」を全て AI にするため、3 段落目も AI になる。

## 結論（先に）
- 3 種 × 2 操作の全てで、authorship_spans の行は復元後 0 行になる。AI の色の元になる TipTap の mark は content JSON に残る。
- 「消えるのは行だけで、mark は消えない」。ただし Codex の概要（summary）は平文列で mark が無いため、その範囲の AI 行は運び手が無く戻らない（行数 3 と本文 AI mark 2 からの導出。概要の他の列は未確認）。
- 場面は、開いて編集・保存すると行が mark から再生成されて元に戻る。Codex と断片は、その後の保存でも 0 行のまま戻らない。
- 画面の AI 色は 3 種とも復元直後から出る（色は content JSON の mark だけで決まる）。AI% バッジ・統計は行を読むため、場面は復元直後 37→0、次の保存で 35 に戻る。

## 測定点の表（行 = authorship_spans の行数、mark = content JSON の authorship mark の件数）
| 対象・操作 | M0 削除前 | M1 削除直後 | M2 復元直後 | M3 開き直しの色 | M4a 末尾に 1 文字（場面は印なし段落、Codex・断片は AI 範囲の末尾） | M4b AI 本文の途中に 1 文字 |
|---|---|---|---|---|---|---|
| (B)場面 ① 取り消し | mark ai1(11字)/human1(10字)、行2(ai1,human1)、バッジ37 | 場面・行とも消える。journal 2件、before_json に authorship の語 2 件（mark 分）、authorshipSpans 欄なし | 同じ ID。mark ai1/human1 のまま、行0、バッジ0 | 色は付く（content の mark で）。行は読んでも0行 | 行2(ai1,human1)に戻る。model・chat_msg_id・trace_id・timestamp も元と同値。バッジ35 | 行3(ai2,human1)。AI は 1-4 と 5-13 に分かれる。打った字は mark なしで行も作られない |
| (B)場面 ② ゴミ箱 | 同上 | ゴミ箱 payload の body に mark ai1/human1、authorshipSpans 欄なし | 新 ID（restored-scene:trash-…）。元 ID は消える。mark ai1/human1、行0、バッジ0 | 同上 | 同上 | 同上 |
| (A)Codex ① 取り消し | mark ai2(20字)/human1(10字)、行3(ai3。範囲 0-11 が 2 本と 21-30) | journal の delete before_json は {entry,cascade}、authorship の語 3 件（mark 分）、authorshipSpans 欄なし | 同じ ID。mark ai2/human1 のまま、行0 | 色は付く（content JSON のみ。行は読まない）。概要は mark を持たない平文列で、AI の印の運び手は行だけ | 行0のまま（保存は authorshipSpans:null、Rust は Some の時だけ書く：writes/codex.rs:392）。mark ai2/human1 | 行0のまま。mark は ai3 ノード（20字）に分かれる |
| (A)Codex ② ゴミ箱 | 同上 | payload body に mark 3件、authorshipSpans 欄なし | 新 ID（restored-codex-entry:…）。mark 同じ、行0 | 同上 | 同上 | 同上 |
| (C)断片 ① 取り消し | mark ai2/human1、行2(ai2)、content_source='ai' | delete before_json に authorship の語 3 件（mark 分）、authorshipSpans 欄なし | 同じ ID。mark 同じ、行0、content_source='ai' のまま | 色は付く（content JSON のみ） | 行0のまま。content_source='ai' のまま | 行0のまま |
| (C)断片 ② ゴミ箱 | 同上 | payload body に mark 3件、欄なし | 新 ID（restored-snippet:…）。mark 同じ、行0、content_source='ai' | 同上 | 同上 | 同上 |

## M3 の根拠（読み）
- 場面：LinearSceneBlock.tsx:1217 の setContent(JSON) が mark ごと読み込み、AttributionPlugin.ts:15-66 が mark から色を決める。
  行は loadAuthorshipSpans（LinearSceneBlock.tsx:1258）で足すだけで、`spans.length > 0` の時だけ（:1259、sceneSidecars.ts:92-96）。
  復元後は 0 行なので足す処理は走らず、AI 色は content の mark だけで出る（実測：setContent 後の AI 11字、行の適用後も 11字）。
- Codex：CodexContentEditor.tsx:208（content: initialContent）と :256（useAttribution）。行を読む処理なし。
- 断片：SnippetDetailContent.tsx:370（content: initialContent）と :522（useAttribution）。行を読む処理なし。
- 行を使うのは集計側：projectStats.ts:27-28（場面）、:109-135（Codex・断片）、legacyEvidence.ts:698-756（AI 監査）。復元後は AI 0 と数える（バッジは場面で実測、他は読みだけ）。

## M4 の判定（「AI の範囲が人の文として固定されるか」＝ source が human になる／行が消えたまま確定する）
- 場面：固定されない。save_scene_body_bundle が全文の mark から行を作り直す（sceneBodySnapshot.ts:180-192）。ai の行は model・chat_msg_id・trace_id・timestamp ごと復元前と同値で戻り、source が human に変わる行もない。
- Codex・断片：source は human に変わらないが、「行が消えたまま確定する」。mark は AI のまま（M4 後も ai ノード 20字）だが、行は 0 のまま戻らず、行を読む集計（projectStats.ts:109-135、legacyEvidence.ts:698-756）では AI と数えられない。
  理由：updateCodexEntry は authorshipSpans:null（codex/api.ts:503-504。Rust は Some の時だけ書く：writes/codex.rs:392）、updateSnippet は行を送らない（snippets/api.ts:181-196）。

## 実測の方法と限界（要点）
- 実際に使った経路：場面は treeStore.deleteNode＋globalHistory.undo、保存は deriveSceneBodySnapshot の出力を router の save_scene_body_bundle へ。
  Codex は useCodexStore.remove、断片は useSnippetStore.remove。ゴミ箱は flushPendingTrashItemsStrict → restoreStructuralTrashItem。
- AI の元データ（Codex・断片）：Agent の capability を Main から発行する流れは model の模擬が要るので使わず、agentCreateCodexEntry／agentCreateSnippet（製品の関数）の
  window.grimodex.invoke を差し替え、agent_codex_create／agent_snippet_create だけ Backend の同名メソッドへ直接渡した（router の通過なし）。測定の操作は全て router 経由。
- M3 は実機の TipTap でなく、製品の schema（StarterKit＋AuthorshipMark）と製品の loadAuthorshipSpans・spansToMarkData・clampMarkRange を使った headless の再現。
  M4 の「打つ」は製品の createAiEditedPlugin を headless の EditorState に載せ、tr.insertText した。IME・AttributionPlugin の描画は未再現。
- ①は journal と trash を見るため、取り消しの前に trash を flush した。実機の素早い取り消しでは cancelPendingTrash で保存前に取り消される（trash 行が残るのは測定の副作用）。
- 注：brief の codex_field 列は存在しない。authorship_spans の列は id,node_id,codex_entry_id,snippet_id,detail_value_id,sticky_id,from_pos,to_pos,source,model,timestamp,chat_msg_id,trace_id,phase_id。
- 未測定：v2.0.10 の実測、Codex の phase／detail lane、file-backed 場面（schema に authorship mark が無い）、統計画面の実表示（Codex・断片）。

## 公開版 v2.0.10（eeaf8b14f）との比較（読みのみ・実測なし）。結論は同じ構造
- (2) mark は content JSON に保存される（eeaf8b14f）：Electron の保存は persistSceneBody.ts:344-346（deriveSceneBodySnapshot → nativeSnapshot.contentJson）、
  sceneBodySnapshot.ts:240（JSON.stringify(doc.toJSON())）、Rust は scene_body.rs:203-208（authorship_spans を DELETE＋INSERT）。:360 と :447 は非 Electron 分岐。
  Codex・断片の AI 作成は markCodexContentAsAi（agent-writes/codex.ts:78,125,221、snippet.ts:47）で content に焼き、行は snippet.ts:54-55 ほかで同時に書く。
  編集器は AuthorshipMark を持ち、content JSON から色を出す：CodexContentEditor.tsx:86,106、SnippetDetailContent.tsx:221-222,273。
- (1) 削除・取り消し・復元は行を保存・復元しない（file:line はすべて eeaf8b14f）：
  - 場面の取り消し：treeStore.ts:1489 createNode（content なし）＋ deleteTreeSubtree.ts:189 saveSceneContent。content のみ。
  - Codex の取り消し：codexStore.ts:986 createCodexEntry と :999 updateCodexEntry（content のみ）。codex/api.ts の create/update に authorship の語が無い。
  - 断片の取り消し：snippetStore.ts:429 createSnippet（contentSource は引き継ぐ）。snippets/api.ts に authorship の語が無い。
  - ゴミ箱復元：restorers/scene.ts:54,64（createNode＋saveSceneContent）、restorers/codex.ts:38,50、restorers/snippet.ts:39。どれも行を書かない。
- Rust 側に journal からの行の復元はある（undo_journal.rs:125,155,253 の restore_*_authorship_spans）が、これは journal 由来の undo 用。v2.0.10 の renderer の削除 undo は journal を使わず create 経路。
- authorship_spans は所有者への ON DELETE CASCADE（migrate.rs:393 付近、lib.rs:206 foreign_keys=ON）で、削除と同時に消える。v2.0.10 でも同じ。
- 以上から v2.0.10 でも「行は消え、mark は残る」と読める（読みのみ。v2.0.10 は実測していない）。

## 一時 spec
electron/main/zzAuthorshipMeasure.pipeline.spec.ts（untracked）。流れ：mkdtemp の workspace を seed → 作品を作って AI／人の本文を保存 → store の delete → undo または ゴミ箱復元 →
各点で SQL（authorship_spans・undo_journal・trash_items・各本体行）を SELECT → 開き直しと 1 文字入力を headless で再現して再保存。測定後に fs.rmSync で削除済み。
