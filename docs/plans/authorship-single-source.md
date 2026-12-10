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
3. それ以外：平文。全文字が `unmarked`。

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
決定（利用者の確認：問 171）：7 節の原則で、概要由来の食い違いは起きない。食い違うのは、行から mark を写して保存値（`content`・詳細値・断片の本文）が変わる項目だけ。**鎖（head）を持つその項目だけ、移行の中で標準の書き手（`append_narrative_change_transaction_in_tx`）を通して更新 event を 1 件追記する。追記が 1 件でも失敗したら、移行全体を巻き戻して起動を止める。** 副作用（了承済み）：その項目の NIR の未確認の抽出提案が古くなり、semantic はその項目だけ 1 回再埋め込みになる。head の直接更新、全 head を免除する marker、digest から mark を除く案は採らない。

**受入れは digest の一致でなく、保存の往復で確かめる**（A9 と C4 の試験）：実 Native で、(1) 変更前のコードで項目を作り head を作る、(2) 列を文書の形にする（または mark を写す）、(3) **次の保存が通る**（`NARRATIVE_CHANGE_FEED_DISCONTINUITY` が出ない）。次の種別ごとに行う。

- 本文または概要の保存値を snapshot に含む種別：場面（tree node の `content`）、Codex の項目（`summary`・`content`）、Phase（`summaryOverride`・本文）、断片（`content`）、詳細値（`value`）。**C4 の brief の前に、`canonical_*_snapshot` を `content`／`summary`／`value`／`summaryOverride` で grep して、この一覧に漏れが無いか、また、それらを子として含む親の snapshot（project・scope-registry・catalog 系）が無いかを確かめて確定する。** 親が含むなら、写した項目だけに event を足すと親の head が食い違うので、親にも event を足すか、親の digest の作りを直す。

## 10. 書き出し・MCP の新しい形（問 169 で了承）

数え方は 3 節。

- `reports/authorship-report.json`：`schema: "grimodex/ai-use-authorship-report/v2"`、`basis: "authorship-mark"`、`unit: "utf16-code-unit"`。chapters／scenes の骨格と totals の項目名（`human`・`ai`・`unknown`・`unmarked`・`total`・`humanRatio`）は保つ。totals に `aiByModel: {<model>: 文字数}` を足す。別枠 `knowledge: {codexContent, codexSummary, snippets}`（同じ totals の形）を足す。`scope` は `"body-text-only"` のまま（knowledge は別枠）。
- AI 監査の bundle：`grimodex/ai-use-audit-bundle/v2`。`legacy-evidence/authorship_spans.jsonl` を廃止（index は `…-index/v2`、他の表の schema は v1 のまま）。他の表の行の選択は「本文の AI の mark」だけで行う。limitations に `ai-origin-is-read-from-authorship-marks-in-content` を足し、`only-source-ai-spans-…` など旧 3 項目を外す。
- MCP `get_attribution_report`（ツール名と入力 `scene_id` は変えない）：出力は `{schemaVersion: 2, basis, unit, scope: "project"|"scene", totals: {chars, human, ai, unknown, unmarked, aiRatio}, byKind: {scene, note, codexContent, codexSummary, snippet}（project のみ、各 totals の形）, byScene: [{sceneId, sceneTitle, human, ai, unknown, unmarked, total}], byModel: [{model, chars}], note}`。`spanCount`・`bySource`・`totalCharCount` は廃止し、`note` に新旧の違いを 1 文で書く。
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

順の規則：A の全部が merge される前に、B の書く側（文書を書く PR）を merge しない。C は B の後。D9 より前に、移行を起動の経路へ配線しない。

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
