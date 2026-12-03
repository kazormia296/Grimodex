# MCP の全拒否を外す：判断の記録（準備 PR ① の mutation の前に記録）

standalone の MCP server（`src-tauri/crates/grimodex-mcp`）は、`server.rs` の `call_tool` が全 40 tool を `D2A_EGRESS_DENIED` で拒む（#588、2026-09-15 の仮の措置）。公開版 v2.0.10 にはこの拒否が無い。2026-12-02 に利用者が「拒否を外して全部開ける」（A）を選んだ。この文書は、その実装の判断と信頼境界を、実装の前に残す。

- 記録の置き場：この文書と PR 本文。GDX-PRECHECK-001（外部 egress・security-sensitive）に従う。MCP の再開は NIR-1 の列挙レーンの外なので、技術判断の委任は効かない。判断の根拠は、利用者の回答の記録（下の確認の記録）に置く。
- 設計の正本（起案時の草稿）：`fusion-eval-data/handoff/mcp-reopen-design-20261202.md`（本体）、`mcp-profile-contract-design-20261202.md`（契約）。この文書が repo の中の正本で、草稿は経緯。
- 基点：origin/master `0b33f170d`（#1336）。

## 確認の記録（利用者の回答。contracts は `claude/nir1-contracts` の commit で、hash で引く）

記録は `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`。

| 問 | contracts | 回答（原文） | 確認の範囲 |
|---|---|---|---|
| 62 | `82745363f` | 「A：全部開ける」 | 方針（A）まで。実装の着手・hidden と制限モードの扱い・文言・版は含まない |
| 63 | `d42f499b6` | Q1「ライセンスファイルの隣から推定」、Q2「許容しない」、Q3「5 件とも塞ぎ、広く隠す」、Q4「Aってなんでしたっけ？」（回答になっていない） | Q1〜Q3 の方針まで |
| 64 | `3f4e0781b` | 差「そのまま開ける」、脅威モデル「この範囲でよい」、文言「足さない」 | 3 点の方針まで。実装の着手・契約の中身は含まない |
| 65 | `bb112e264` | 案 E、「3 点とも進める」、Main だけの unavailable は「閉じない」、準備 PR ① は「始めてよい」 | 案 E の選択、E に付く 3 点、準備 PR ① の着手まで。**K3/2 の改訂の本文、契約の実装の着手、拒否を外すこと、版の作成と公開は含まない** |
| 66 | `0691cdb1b` | K3/2 の改訂 draft の行の確認 3 問とも「確認する (推奨)」。H3 は「H3 は完全解決（別 PR）、一覧も広く隠す (推奨)」 | draft の 5 行の確認、H3 の方針、一覧の隠し方まで。契約の実装の着手は台帳に載せた後（台帳 K3/2MP-1）。断りの理由の利用者向けの文言、拒否を外すこと、版・公開は含まない |

## この PR（準備 PR ①）の範囲

- **やる**：profile の状態ファイルの読み（純関数、まだ呼ばれない）、hidden の Codex の穴のうち H1・H2・H4・H5、既存の一覧・検索・関連・子・名前指定を「広く隠す」形にすること（問 66）、router 経由の試験の足場、この文書。**H3（`get_writing_context` の Phase 解決）は別 PR ①b**（問 66。完全解決）。
- **やらない**：**拒否は外さない**（`call_tool` は `deny_tool_call` のまま。外すのは契約が merge された後の PR ③）。lock（Native が MCP に状態を出す契約）、CLI の引数と main の `argsPrefix`、K3/2 の改訂、旗・権限・閾値、新しい送信先・保存範囲、README・設定・設計書の文言。
- 契約（lock 1 本・待たない）は問 65 で案 E が選ばれ、K3/2 の改訂の行は問 66 で確認済み（台帳 K3/2MP-1）。契約の実装は別の PR ②（DR-MCP-8）。

## 脅威モデル（問 64 で確認。契約の追加分は、契約の確認で再確認する）

- **信頼する者**：利用者（設定 JSON を書き、MCP を起動する引数を決める）、Grimodex 本体（Electron main・Native）。
- **信頼しない者**：外部の AI のモデル（tool の引数と、読んだ文書の中の指示で動く。prompt injection を含む）。
- **守るもの**：hidden の Codex 項目（名前・件数・tag 数を含む派生情報）、制限モード（Restricted の profile）、書き込みの整合（readonly・license・AI 方針・OCC・作品の範囲）。
- **範囲内の攻撃**：hidden の派生情報の漏れ、制限モードでも MCP が開くこと、書き込みの守りの迂回、固定した 1 作品から他の作品への越境。
- **範囲外**：同じ OS ユーザーの別 process（DB も状態ファイルも直接書ける）、設定 JSON を書き換えられる者（argv を決められる＝`--readonly` も外せる＝利用者と同じ権限）。PR 本文に範囲外として明記する。
- **契約で加わるもの（問 65。未確認の再確認が要る）**：守るものに lock file、範囲内の攻撃に「呼び出しの保持による activation の妨害」（可用性。安全は損なわない）。

## 判断

### DR-MCP-1 拒否を外す（A）。ただし契約の後

- 出所：問 62。拒否を外すのは PR ③で、**契約（PR ②）が merge された後**。契約の前に開けると、利用者が「許容しない」とした窓（切り替わる途中・実行中の呼び出し・Native の unavailable。問 63 Q2）が開く。
- この PR は拒否を残す。`every_routed_tool_is_denied_before_handler_dispatch` は変えない。

### DR-MCP-2 v2.0.10 との差を受け入れる

- 出所：問 64。v2.0.10 は secret の年表の出来事・secret の伏線を返さなかった（`secret = 0` の絞り込み）。今の master は絞り込みが無い（ADR 013 の追補：年表は CSR/1・確認 135、伏線は FSR/1。守る印は Codex の hidden だけ）。`update_event` の承認免除（AWA/1、#1323）は v2.0.10 に無い。どちらも「そのまま開ける」。
- 拒否を外す PR ③の本文に、v2.0.10 との差の表を載せる。この PR では挙動を変えない。

### DR-MCP-3 profile の状態ファイルの読み（Restricted なら全 tool を閉じる）

- 出所：問 63 Q1、本体の設計 §3。MCP は別 process で、Native の `ProfileEgressState` は napi crate の private な型なので呼べない。共有 crate に読み出しの既存関数は無い。MCP 側に**読むだけ**の純関数を別実装する（書かない）。この PR ではまだ呼ばない（拒否が残るため）。
- 判定の表（Native の `ProfileEgressState::new`、DR-DA2-8 と対応。行番号は Native の受理条件の表）：

| 行 | file の状態 | Native | MCP |
|---|---|---|---|
| 1 | 無い（NotFound） | 新しい unrestricted | **開く**（path が確かなときだけ） |
| 2・3 | `restricted: true`（v2 の完全形、v1、bit 欠落） | restricted | **閉じる** |
| 4 | `restricted: false` | unrestricted として読む | 開く |
| 5 | 壊れた JSON・未知の版・不正な profileId | 新しい restricted | **閉じる** |
| 6 | 読めない（NotFound 以外の I/O error） | Backend を作らない | **閉じる** |
| M（MCP のみ。Native の行 7〔state-file-unwritable〕とは別） | path が無い・相対・導出できない・親のディレクトリが無い | — | **閉じる** |

- **読む順**：版と profileId を `restricted` より先に検証する（壊れた file に `restricted: false` が入っていても開かない。Native の行 5 と同じ順）。
- Native との対応のずれは、行ごとの試験と、この表で見張る。Native 側に同じ入力の表を読ませる試験を足すかは契約（PR ②）で決める。
- **Native との非対称（安全側）**：未知の欄の中の不正な UTF-8 を、MCP は壊れた file として閉じる（Native は `serde_json::from_slice` に任せるため、受理しうる）。MCP の方が閉じる側に倒れる。

### DR-MCP-4 hidden の Codex の穴を塞ぐ。規則は「広く隠す」

> **注記（2026-12-03）**：「広く隠す」は問 63 Q3・問 66 で選ばれた暫定の厳しい規則で、問 68・69 の方針（DR-PHC-1・5・10）により、P-4（#1363）で「base の判定＋hidden でない不明な override の Phase を持つ項目は閉じる」に置き換わる。id 指定の get／update は引き続き base だけで判定し、base hidden・不明の項目は閉じたまま。

- 出所：問 63 Q3。対象は ADR 013 の「残る漏れ」のうち MCP に関わる 5 件：
  - **H1** `list_codex_tags` の `usage_count` が hidden を数える。
  - **H2** `get_project_stats` の Codex の件数（`codex_entry_count`、`codex_by_type`）が hidden を数える。
  - **H3** `get_writing_context` が Phase の override による hidden を見ない（base の `context_mode` だけ）。
  - **H4** hidden の id への `update_codex_entry` の応答。
  - **H5** 年表の参加者名（除外済みの見込み。既存の試験 `chronicle_tools_omit_hidden_codex_ids_and_names` があり、足りなければ試験を足す）。
- **「広く隠す」**＝場面を持たない一覧・件数では、base が hidden、または**どれかの Phase の override が hidden（または不明値）**の項目を除く（ADR 013 の DR-MP4-43 の先例。正本は `codexVisibilityPolicy.ts`・`codexAiVisibility.ts`。判定は「hidden または不明値なら閉じる」）。共通の SQL 部品 `CODEX_VISIBLE_WITHOUT_SCENE`（`db.rs`。別名 `e`）を 1 か所に置いて使う。
- **範囲（問 66 で確定）**：「既存の一覧 tool も『どれかの Phase で hidden』まで広く隠す」（回答「H3 は完全解決（別 PR）、一覧も広く隠す」）。実装した対象（`db.rs`）：`list_codex_entries`、`get_codex_entry` の子の取得と**名前指定**（`find_codex_by_name`）、`search_fts`（Codex の LIKE と FTS）、`search_codex_by_tags`、`find_related_entries`（関連を探す起点と候補）。**id 指定の個別取得（`get_codex_entry` の `entry_id`）と `update_codex_entry`（H4）は base の判定のまま**。名前・検索・関連・子を入れ、id 指定を外したのは**起案者の読み**（問 66 の文言は「既存の一覧 tool（`list_codex_entries`・`find_related_entries` など）」。名前は推測しやすい識別子で、Phase だけ hidden の項目の存在を当てられる。id は推測しにくく、一覧から得る）。v2.0.10 から、Phase だけが hidden の項目は一覧・検索・関連・子・名前指定に出なくなる。**PR 本文に差を書く**。既存の試験 `get_codex_entry_omits_hidden_phases_by_id_and_by_name` の名前指定の期待を、「その項目は返らない（空）」に直した。
- **タグ名の一覧は変えない**：H1 は `usage_count` の数え方だけを直す。hidden の項目にしか付かないタグも一覧には出て、`usage_count` は 0 になる（未使用のタグと区別できない）。タグ名を隠すかは別の判断（問われていない）。小さな変化：項目の行が無い（ぶら下がった）タグの付与は、`usage_count` に数えなくなった（項目を結合で引くため）。
- **H3**：場面を持つ tool。問 66 で「完全解決（別 PR ①b）」。Codex の read-only 調査（`codex-jobs/mcp-prep-h3-survey-r2.out.md`）の要点：正本（`decideCodexAiVisibility`）は、項目の base と全 Phase、現在の場面、場面の位置（読む順・作中順・`projects.phase_resolution_mode`）を入力に、現在位置以前の Phase を base から順に上書き（NULL は継承）して最終の mode を決め、現在の場面が読む順に無いとき・秘匿の Phase の anchor が無いときは閉じる。MCP の `get_writing_context`（`collect_codex_layer`）は base の `context_mode` だけで、Phase の取得経路が無い。`get_codex_entry_full` の Phase の SQL は詳細の公開フィルタ用で再利用できない。Rust で場面ごとに有効な mode を解決する（木と全 Phase を読み、軸の選択・継承・解決不能時の秘匿を Rust で行う）。正本との parity の fixture が要る。別 PR ①b で設計・実装する。
- **H4**：base が hidden の項目の `update_codex_entry` は、更新せず、**存在しない id への `update_codex_entry` と完全に同じ応答**（`Err`、code `-32603`、message "internal error"、data なし。実測）を返す。判定は `get_codex_entry` の id 指定と同じ base の判定（許可値 always／mentioned／suppress の allowlist の否定＝hidden と不明な値の両方で閉じる。`CODEX_BASE_VISIBLE`。独立点検〔2026-12-02〕で、初版の denylist `= 'hidden'` が正本〔不明値は閉じる〕と食い違うと指摘され、id 指定の `get_codex_entry` も含めて allowlist にした。実 DB は CHECK 制約で不明値を入れられないので、今の実データでは挙動は変わらない）。gate と入力検証の後、DB の更新の前。Phase だけ hidden の項目は従来どおり更新できる。**訂正**：この文書の前の版と Codex への依頼文は「`get_codex_entry` は不在・hidden の id に空配列を返す」としたが誤り。id 指定の不在は `internal_err`、名前指定の不在が空配列。**残る点**：判定と更新が別の DB 操作で、作者が同時に hidden へ切り替える競合は未検証（稀。更新自体は AI が普通にできた操作）。
- **H5**：年表の `chronicle_hidden_codex_ids`（年表の 4 tool が伏せる Codex の集合）は、すでに base hidden と Phase hidden を伏せていた（既存の試験 `chronicle_tools_omit_hidden_codex_ids_and_names`）。不明な値（hidden でも公開の 3 値でもない）だけが伏せられず、正本（hidden または不明値は閉じる）と差があったので、共通条件の否定に載せ替えた。試験 `chronicle_tools_omit_codex_ids_and_names_with_unknown_context_modes`。
- **H6**（Codex の id の入手経路の調査で見つけた。`codex-jobs/mcp-prep-id-exposure-survey.out.md`）：可視の子の `parent_id` に、見えない親の id が出ていた。`list_codex_entries` と `get_codex_entry`（id・名前指定）の項目自身の `parent_id` を、親が共通条件を通らないとき NULL にした（親を `LEFT JOIN`。`codex_visible_without_scene_for`）。`children[].parent_id` は取得した項目自身の id なので変えない。
- **H7**（独立点検〔2026-12-02〕の P1。H6 と同じ基準）：`get_codex_entry` の `detail_values` のうち `field_type = 'codex_reference'` の欄は、値が**参照先の項目 id**そのもの。可視の項目 A の欄が hidden の項目 H を指すと、A の応答から H の id が出て、H が Phase だけ hidden なら id 指定の `get_codex_entry(H)` で base と公開 Phase まで取れた。アプリ内の文脈（`sceneContextSource.ts` の `if (!referenced) continue`。コメントは「rejected な参照先の name／id を otherwise visible な項目に持ち込まない」）は塞いでいるので、MCP も同じにした：参照先が共通条件を通らない（base／Phase が hidden・不明値、存在しない、別プロジェクト）行は返さない。値が NULL の `codex_reference` の行も返さなくなる（アプリ内は NULL を飛ばす）。見える参照先の値は従来どおり id のまま（名前への置換はしない。応答の形を変えない）。Phase ごとの詳細の上書き（`codex_phase_detail_overrides`）は MCP が読まないので、こちらからは漏れない。試験 `codex_reference_details_omit_references_to_entries_that_are_not_visible`（db 層）と `get_codex_entry_tool_omits_references_to_entries_that_are_not_visible`（tool 層。id 指定と名前指定）。
- **H8**（同 P2）：`get_attribution_report` の全体集計（`scene_id` 無し）の Codex の span が、hidden の項目の分も `char_count`・`span_count` に数えていた（H2 と同じ種類の件数）。共通条件を通る項目の span だけを数える。場面を指定した集計（`scene_id` あり）は場面の span だけなので変えない。試験 `get_attribution_report_excludes_spans_on_entries_that_are_not_visible`。
- **id の入手経路の調査の結果（残る点。PR 本文に書く）**：hidden の項目（Phase だけ hidden のもの、base が hidden のものを含む）の id や、その項目に紐づく情報が MCP の応答に出る経路は、(1) `get_writing_context` の Codex 層（`codex.mentioned[].id`・`codex.always[].id`。Phase を読まない。**H3＝別 PR ①b で解決**）、(2) チャット履歴 `read_chat_history` の `metadata.extractedCodex` に実 id が保存されうる（配列。抽出の後で hidden にした項目や、hidden の項目に抽出した項目の id＝**base が hidden の id も残りうる**）。さらに `chat_sessions.codex_anchor_id` で hidden（不明な base を含む）の項目に紐づく会話の題名と全文が、`list_chat_sessions`・`read_chat_history`・`search_project`（scope chat）で**絞られていない**（#1377 の独立の点検で見つけた。v2.0.10 にもあった経路。**別 PR ③b〔DR-MCP-11〕で会話の読みから除いた。版を切る前の必須だった**。下の DR-MCP-10 (14)）。**id 指定で得られるのは、base が見える項目の base と公開 Phase だけ**（hidden の Phase の中身は `get_codex_entry` が返さない。base hidden は id 指定でも閉じる）。(3) 場面の本文・snippet：エディタの `data-codex-entry-id` は表示用の装飾属性で保存されず、Markdown 変換でも `codexId`／`entryId` の属性は出ない（コード上は経路なし。実データは未確認）。(4) 伏線・年表・チャットの保存文字列に id が書かれていれば残りうる（確認できず）。(5) 可視の項目の `codex_reference` の詳細欄の値（**独立点検で見つけた。H7 で塞いだ**。初版のこの文書は「経路は (1)(2) だけ」と書いたが、反例だった）。
- **残る点（id 指定の扱い。統合の指示で PR 本文に明記）**：id 指定の `get_codex_entry` と `update_codex_entry` は base のまま。Phase だけ hidden の項目（base は見える）も、id を知っていれば返る／更新できる。得られるのは「見せてよい部分」（base と公開 Phase）。上の入手経路は (1)(2)(4) が残り、(1) は H3 で解決する。
- **残る点（年表の書き込みでの id の存在の区別。独立点検の P2。PR 本文に明記）**：`create_event`・`update_event`（primary・location）・`set_event_participants` は `grimodex-db` の `ensure_codex_in_project`（`agent_writes.rs`）で項目の**存在だけ**を確かめる。hidden の id を渡すと書き込みが成功し（hidden の参加者は読み側が伏せる）、存在しない id だと内部エラーになる。id を知っていることが前提で、id は推測しにくく、得られるのは「その id の項目がある」だけ。`grimodex-db` の書き込みは Native のアプリ内 AI の経路と共有しているので、判定の追加は影響が広く、この PR では変えない。拒否を外す PR ③の前に、扱い（hidden の id を書き込みでも存在しない id と同じに扱うか）を判断する。応答時間の差（hidden は軽い検査で返り、存在しない id は書き込みの tx を通って失敗する）も同じ根（弱い）。
- **残る点（hidden の 2 つの定義）**：`grimodex-db` の `codex_entry_hidden_for_surface_sql`（`agent_writes.rs`）は、不明な値の項目を hidden に含めない（読み側のこの PR は含める）。AI が年表の参加者を置き換えるとき、読み側が伏せる不明値の参加者を、書き側が保存し直さず消す余地がある。実 DB は CHECK 制約で不明値を入れられないので、今は到達しない。定義を揃えるかは、`grimodex-db` の共有の判定を触る別の判断。

### DR-MCP-5 文言は足さない

- 出所：問 64。制限モードで閉じる旨を README・設定画面に足さない（未公開の機能の開示になる。足すなら公開文言の承認 C-1）。この PR は文言に触れない。

### DR-MCP-6 Main だけの unavailable は閉じない

- 出所：問 65。Native が状態を確認できているのに Main だけが AI を止める経路（起動時の status 不正・backend 無し・method 欠落）は、MCP は Native の状態（file）に従い、閉じない。新しい N-API は足さない。残る点は PR ③の本文に書く。この PR には関係しない。

### DR-MCP-7 router 経由の試験の足場

- 拒否が残る間、router の `call_tool` は handler に届かない。この PR の足場は、`GrimodexServer` の tool メソッドを seed DB（hidden を混ぜる）の上で直接呼ぶ形にする。拒否を外す PR ③で、router 経由（in-process の duplex）に置き換える。
- 台帳の性質（router の全 tool が分類済みで、分類の無い新しい tool は失敗する）は、この PR でも変えない。

### DR-MCP-8 Native が MCP に状態を出す契約（PR ②で実装。拒否は外さない）

- 出所：問 63 Q2（「許容しない」）、問 65（案 E）、問 66（K3/2 の 5 行の確認）。台帳 K3/2MP-1（draftRef `nir1-d2a-mcp-profile-lease-proposal/1`、SHA-256 `f0e0d8b6cb5567eefdcd48b7286bb33ccbf31f9d50c40be32ad5f019a4a06cb2`）。docs PR #1343。
- 中身：lock 1 本（`<userData>/.grimodex-profile.lock`）。MCP は呼び出しの間 shared、Native は段 1 で grant の消費の前に排他を `try_lock`（待たない）、取れなければ「MCP の使用中」で断る。消費が成功したら予約（`activation_reserved`）と同じ寿命で保持。共有 crate `grimodex-db` の `profile_lease` に実装を 1 つ置く。
- Main から renderer への断り：既存の `busy` に写せる（`profileActivationStatusForError` は `lifecycle-busy` と `MAIN_GRANT_BUSY` をすでに `busy` に写す）。renderer の閉じた状態の集合は変わらない。lock を作れない内部の理由は default（`refused`）に落ちる。利用者向けの文言は公開時に別に確認する。
- **拒否を外す PR ③は、この契約（PR ②）の merge の後**。
- **PR ②の実装**（4 層）：
  - `grimodex-db::profile_lease`：`try_acquire_exclusive`／`try_acquire_shared`（待たない）、`ensure_lock_file`、`ProfileLease`（drop で解放）、`ProfileLeaseError::{Busy, Unavailable}`。lock file は truncate しない（中身を壊さない）。呼び出しごとに新しい handle で開く（同じ process の中でも、別の呼び出しが同じ open file description を共有しない）。別 process の排他は、試験 binary を子として起動して確かめる（exclusive・shared・この process が持つ lease・殺された process の lease の 4 件）。
  - Native（`profile_activation.rs` の `consume`、段 1）：**既存の断り（grant の検証など）を lock の前に置く**（lock の取得は grant の消費の直前。既存の断りの理由が、MCP の使用中に隠れない）。新しい断りは 2 つ：`mcp-in-use`（Main → renderer では `busy`）、`lease-unavailable`（lock を作れない・開けない。renderer では default の `refused`）。消費が成功したら、取れた lock を予約と同じ寿命で保持する。
  - Main（`mcpSidecar.ts`・`index.ts`）：設定 JSON の `argsPrefix` に `--profile-egress-file <userData>/profile-egress.json`（絶対パス）を**明示**する（ライセンスファイルの隣からの推定〔問 63 Q1〕は、引数が無いときの代替）。`mcp-in-use` を `busy` に写す。
  - MCP（`profile_gate.rs`・`lib.rs`・`server.rs`）：`call_tool` の入場で、shared lease を取ってから状態ファイルを読む（`admit`）。状態ファイルの場所が決まらない・lease が取れない・状態が Restricted／読めない場合は閉じる。**通っても `deny_tool_call` が残るので、この PR では全 tool が拒否のまま**。
- 残る点（PR 本文に書く）：(1) 応答の送出の窓（DR-MCP-9）。(2) 公開版 v2.0.10 の sidecar は lock を知らず取らない（旧い MCP を新しい Native と組み合わせると、その呼び出しの最中の activation は断られない。v2.0.10 の MCP は拒否が無く全 tool を開けているので、この窓は今もある。PR ②・③で新しくできる窓ではない）。(3) Native が動いていない間に userData が書き込めないと、MCP は lock を作れず閉じる（`lease-unavailable` 相当。安全側）。(4) network FS 上の userData の lock の意味は保証しない（flock／LockFileEx の意味は OS とファイルシステムに依る）。(5) Main だけの unavailable は閉じない（問 65）。

### DR-MCP-9 応答の送出の窓（残る窓として進める）

- 出所：draft §3.7・§6、問 66（問い 3 の (1)）、rmcp 3.9.0 の調査（`codex-jobs/mcp-contract-rmcp-survey.out.md`）。標準の `call_tool` と stdio では、応答の stdout への送出（flush）まで lock を保持できない（`CallToolResponse` は guard を載せられない enum。送出は別 task。送出完了の通知が無い）。塞ぐには、rmcp の service と writer の変更、または独自の `Transport<RoleServer>`（要求 ID で guard を受け渡す。複雑さは高い）が要る。
- 統合の判断（2026-12-02）：**② は残る窓として進める**（窓は「`call_tool` の戻りから stdout の flush まで」。通常 µs〜ms の見込み。実測なし）。独自 Transport で塞ぐ案（②b）を利用者が望むかは、統合が伺う。回答まで着手しない。PR 本文に「見送った」と書く。
- **利用者の回答（問 67、contracts `2bf2c8a79`）**：この窓は**許容**する。PR 本文に「flush まで保持するには独自の通信層か rmcp の変更が要り、見送った」と明記する。**制限モードを公開する前に再評価する**。②b は作らない。
- 取消通知や stdin の EOF でも、handler の future は強制 drop されず完了まで走る（EOF 後の drain は最大 5 秒）。同期の DB 処理が長いと lock が長く保持され、activation が断られ続けうる（可用性。安全は損なわない）。PR 本文に書く。

### DR-MCP-10 拒否を外す（PR ③）：入場を通った呼び出しを router へ流す

- 出所：問 62（A「全部開ける」）、問 63 Q2・問 65・問 66（契約）、問 64（v2.0.10 との差・脅威モデル）、問 67（応答の送出の窓を許容。年表の書き込みで hidden の id を「存在しない id と同じ応答」で拒む）、問 68・69・71（Phase hidden の新しい規則）、問 77（公開版 v2.0.10 は「次の版で直し、リリースノートで知らせる」。contracts `0cdfb3490`）。
- **前提がそろったこと**：契約 #1355（lock と状態ファイル）・CI の #1359、MCP の Phase hidden の読みと書き込みの伏せ判定 #1363（P-4）、年表の書き込みのガード（#1372。下の「年表の書き込みのガード」）。拒否を外すのは、これらが master に入った後だけ。
- **やること（本体）**：`server.rs` の `call_tool` は、`profile_gate::admit`（共有 lease の取得と状態ファイルの読み）が通ったときだけ router の handler へ流し、**lease は handler の完了まで保持する**。通らないとき（場所が決まらない・lease が取れない・Restricted・壊れた状態）は、今までと同じ応答（`INVALID_PARAMS`、message が `D2A_EGRESS_DENIED:` のみ、data なし、要求の中身を写さない）で閉じる。`deny_tool_call` は request を取らない `deny_unadmitted_call` にした。文言は足さない（DR-MCP-5）。
- **台帳**（試験専用の `PROFILE_TOOL_LEDGER`）は、各 tool に読み／書きの分類を持つ。router の全 tool が分類済みであること、分類の無い新しい tool は試験が落ちることは変えない（DR-MCP-7）。書き 14 本は `tools/policy_gate_tests.rs` の書き込みの行列と一致することを試験で見張る。
- **試験を router 経由に置き換えた**（DR-MCP-7）：入場を通らない 4 状態（場所なし・Restricted・壊れた JSON・別の handle が排他 lease を保持）で全 tool が拒否され、handler に届かない（正しい payload の `create_codex_entry` も DB を変えない）。入場を通る 2 状態（状態ファイル無し・`restricted: false`）で全 tool が router に届き、呼び出しの後に lease が解放される。**handler が DB の書き込み lock を待っている最中に、別の handle が排他 lease を取れない**ことを試験で確かめる（`let _lease` を `let _` にすると落ちる）。readonly の server は書き 14 本すべてを router 経由でも拒否する。hidden の Codex の内容が router 経由で出ないこと（id 指定・一覧・検索・関連・件数・タグ・更新・年表の書き込み）を、本番 schema の DB で確かめる。DR-MCP-4 の独立点検で「tool 層の試験が無い」とした 3 点（`get_codex_entry` の `parent_id`、id 指定で不明な base、年表の書き込み）をここで足した。
- **`get_writing_context` の揃え**：`collect_codex_layer` が、`hidden`／`suppress` の文字列の拒否リストで項目を除いていた（base が不明な値の項目、hidden でない不明な override の Phase を持つ項目が、名前が一致すれば文脈に載った）。他の MCP の読みと同じ共通条件 `CODEX_VISIBLE_WITHOUT_SCENE` で SELECT を絞り、許可リストに揃えた。`suppress` は共通条件を通るが文脈には載せない（従来どおり）。Phase を読んで場面ごとの mode を解決する「①b」は、新しい規則の下で不要（設計 §5）なのでやらない。
- **年表の書き込みのガード（#1372）の置き場**：当初の案は MCP 側の入口だったが、`grimodex-db` の書き込み層（`ensure_codex_referenceable`。書き込みの transaction の中）に置いた。判定と書き込みが別の操作にならず（競合の窓が無い）、MCP の surface（`Some("mcp")`）だけが対象で、in-app-agent・manual・import・省略・未知の surface は変わらない。hidden の人物・不明な base・不明な override の人物の id は、`create_event`（primary・location・参加者）、`update_event`（primary・location）、`set_event_participants` のどれでも、存在しない id と**文面まで同じ**エラー（`codex entry '<id>' not found in project '<project>'`）になり、何も書かれない。hidden の Phase だけを持つ人物は参照できる（新しい規則）。DR-MCP-4 の「残る点（年表の書き込みでの id の存在の区別）」は、これで解消。
  - **利用者の選択肢との差（統合の判断、2026-12-03）**：問 67 Q3 の選択肢は「MCP 側で拒む（共有関数は変えない）：MCP の tool の入口で事前に検査し、存在しない id と同じ応答にする。影響は MCP に限られる」。実装は検査を MCP の入口でなく書き込み層に置き、`surface == Some("mcp")` のときだけ働かせた。理由は上の 3 点（transaction の中で判定できる＝競合の窓が無い、文面が 1 か所、迂回できない）。確認の目的は「アプリ内の AI など、他の経路の挙動を変えない」ことで、(1) 既存の `ensure_codex_in_project`・`codex_entry_hidden_for_surface_sql` の本体は変えない、(2) 新しい検査は MCP の surface だけ、(3) 他の surface が 6 経路とも従来どおりであることを試験（`event_writes_do_not_add_hidden_codex_rejections_to_other_surfaces`）で確かめている、ので範囲に収まると統合が判断した（利用者への再確認はしない）。
  - 小さな変化：`update_event` で、primary／location に hidden の id を**同じ値のまま**指定した場合（変更なし）も、MCP の surface では「見つからない」で拒む。以前は変更なしとして通っていた。
- **最終 head の独立の点検（read-only。別の目として Opus の別 agent。統合の指示）**：観点は (a) 入場（admit）を通らない呼び出しが handler に届く経路、(b) lease が handler の完了まで保持されるか、(c) hidden の内容・id・件数・親 id が router 経由のどの tool にも出ないか、(d) 書き 14 本の gate（readonly・license・AI 方針・制限モード・作品スコープ）の迂回。**結果：P1 なし**。(a)：`call_tool` が先に admit し、Err は必ず `deny_unadmitted_call`。`#[tool_handler]` の展開は既存の `call_tool` があれば生成せず、rmcp の handle_request が handler を呼ぶ入口は `CallToolRequest` だけ。状態ファイルが読めない・壊れ・版違い・場所なしは全て閉じる。(b)：`let _lease` が `.await` をまたぎ、tools・server・db の本番コードに spawn は無い。(c)：db.rs と tools の Codex の SELECT を全部見て、共通条件の抜けは無い。(d)：14 本とも handler の中で readonly → license → AI 方針 → 作品固定を通り、年表の書き込みは transaction の中で hidden を拒む。P2 の 3 件と P3 の 3 件の扱いは、下の (11)〜(15) と次の 1 点。
  - **router 経由の件数・タグの試験が空振りだった**（点検の P2。文字列の照合だけで数字に効かず、fixture にタグも無かった）→ 直した：タグ付きの fixture と数値の assert（`codex_entry_count`・`codex_by_type` の合計・タグの `usageCount`）を足し、`get_project_stats` と `list_codex_tags` の SQL から共通条件を外す mutation 2 本で落ちることを確認。

#### v2.0.10（公開版）との差（DR-MCP-2・問 64・問 77）

基準は v2.0.10（commit `eeaf8b14f`。`772add8aa` は annotated tag のオブジェクトの hash で、以前の版のこの行は取り違えていた）と、この PR の後の master。

| 項目 | v2.0.10 | この PR の後 |
|---|---|---|
| tool の入場 | 無条件（profile の状態も lock も見ない） | `admit` を通ったときだけ（共有 lease＋状態ファイルが Open）。Restricted・壊れた・場所不明・lease 不可は閉じる |
| base が hidden の Codex 項目 | **一覧・検索・id 指定・名前指定・子・関連・件数で返った**（`db.rs` の `list_codex_entries`〔286〜297 行〕・`get_codex_entry_full`〔349〜360 行〕・`find_codex_by_name`〔475〜486 行〕は `context_mode` を WHERE に使わない。除いていたのは `tools/context.rs:422` の `get_writing_context` だけ） | 閉じる（id 指定の get／update も、存在しない id と同じ応答） |
| base が不明な値、hidden でない不明な override の Phase を持つ項目 | 返った | 閉じる（id 指定は base だけで判定。不明な override だけの項目は id 指定で返るが、その Phase の行は出ない） |
| hidden の Phase の行（label・summary_override・content_override・anchor） | **返った**（`get_codex_entry_full` の Phase の SELECT〔`db.rs:410〜418`〕は `FROM codex_entry_phases WHERE entry_id = ?1` で、`context_mode_override` を見ない） | 返さない。項目は返る（DR-PHC-1） |
| 件数（`get_project_stats`・`list_codex_tags`）・作品全体の帰属集計 | hidden を数えた | hidden の項目・hidden の Phase の分を数えない |
| 年表の secret の出来事・secret の伏線 | 返さなかった（`secret = 0` の絞り込み。`db.rs:1573・1951・2277・2305`） | 絞り込みなし（守る印は Codex の hidden だけ。CSR/1・FSR/1。ADR 013 の追補） |
| `update_event` の承認 | 要承認 | 作品を 1 つに固定した書き込み可の接続は、author-owned の項目を承認なしで更新できる（AWA/1、#1323）。`--all-projects` では従来どおり保護 |
| 年表の書き込みで hidden の Codex の id を指定 | 書き込みが成功した（`ensure_codex_in_project` は存在確認だけ） | 存在しない id と同じ応答で拒む |

- **公開版の利用者への影響（問 77）**：v2.0.10 の MCP を外部 AI に設定している場合、base が hidden の Codex 項目（名前・summary・content・全 Phase。hidden の Phase の本文を含む）が外部 AI に返っていた。「次の版で直し、リリースノートで知らせる」（利用者の回答）。公開版だけの緊急の版は作らない。リリースノートの文面と版は統合が別に伺う。この PR が merge された後の版から、MCP は上の表の挙動になる。
- 「v2.0.10 の MCP は設定しない限り動かない」かは、MCP の db／tools のコードの確認の範囲外（設定の既定値は未確認）。

#### 範囲外・残る点（PR 本文にも書く）

- **範囲外**（脅威モデル。問 64）：同じ OS ユーザーの別 process（DB も状態ファイルも直接書ける）、設定 JSON を書き換えられる者（argv を決められる＝`--readonly` も外せる＝利用者と同じ権限）。
- (1) 応答の送出の窓（DR-MCP-9）：`call_tool` の戻りから stdout の flush までは lease を保持できない。利用者が**許容**（問 67）。制限モードを公開する前に再評価する。②b は作らない。
- (2) 公開版 v2.0.10 の sidecar は lock を取らない。旧い MCP と新しい Native の組み合わせでは、呼び出しの最中の activation は断られない。この窓は PR ②・③で新しくできたものではない。
- (3) Native が動いていない間に userData が書き込めないと、MCP は lock を作れず閉じる（安全側）。(4) network FS 上の userData の lock の意味は保証しない。(5) Main だけの unavailable は閉じない（問 65。MCP は Native の状態ファイルに従う）。
- (6) id 指定の `get_codex_entry`・`update_codex_entry` は base だけで判定する（DR-PHC-5）。Phase だけ hidden の項目（base は見える）は、id を知っていれば base と公開 Phase が返る。hidden の Phase の中身は返さない。
- (7) 取消通知や stdin の EOF でも handler の future は強制 drop されず完了まで走る（EOF 後の drain は最大 5 秒）。同期の DB 処理が長いと lock が長く保持され、activation が断られ続けうる（可用性。安全は損なわない）。
- (8) 判定と書き込みの競合：`update_codex_entry` は、base の hidden の判定と更新が別の DB 操作（作者が同時に hidden へ切り替える競合は未検証。稀）。年表の書き込みのガードは、書き込みの transaction の中で判定する。
- (9) Timeline の本文の複製（設計 §5 の 4）：hidden の Phase の本文が複製されて mode が NULL の Phase に保存されていれば、その複製が MCP から見える（コードでは防げない。リリースノート）。
- (10) 製品 journey `mcp-d2a-pre-dispatch-denial`（`electron/scripts/product-journeys.mjs`）は、起動引数に `--profile-egress-file` が無く、拒否を外した後も「場所が決まらない」ので通る（意味が変わる）。実 main の設定（`argsPrefix`）で開く・Restricted で閉じる journey に直した（別 PR ③c。DR-MCP-12）。activation と MCP の競合（DR-MCP-8）の実機確認は、制限モードの公開前の確認項目（DR-MCP-12）。
- (11) **`update_event` の primary／location が hidden か否かの 1 bit**（独立の点検の P2。**許容**〔統合の判断〕）：primary／location を変える要求は、現在の値が hidden の event だけが「変更できない」で失敗し、primary なしの event は成功する（読みは hidden も無しも `null`）。原因は `validate_event_update_references` の既存の guard（AI が見えない hidden の値を上書きしない。N8）で、アプリ内 AI と共有。弱い（書き込み可の接続が要り、探る操作が event を変える）。直すなら共有の guard の変更になるので別 PR。
- (12) hidden の項目にしか付いていないタグの名前が `usageCount: 0` で出る（タグは作品単位の行。タグ名自体が秘密を含む使い方は未対応）。
- (13) `db.rs` の古い年表の書き込み関数（`chronicle_create_event` など。`#[allow(dead_code)]`、呼び手は `lib.rs` の試験だけで router から届かない）には hidden の参照検査が無い（`ensure_chronicle_codex_in_project` は存在の確認だけ）。**router に将来つなぐなら、hidden の参照検査が要る**。
- (14) **hidden の項目に紐づく会話（別 PR ③b〔DR-MCP-11〕で除いた。版を切る前の必須だった）**：`list_chat_sessions`・`read_chat_history`・`search_project`（scope chat）は、`chat_sessions.codex_anchor_id` が hidden（不明な base を含む）の項目に紐づく会話の題名と全文を絞らず、`metadata.extractedCodex` に保存された実 id（base が hidden の項目の id を含む）も返す（v2.0.10 にもあった経路）。利用者の方針（問 62〜69：守る印は Codex の hidden だけ・hidden の項目の情報は外部 AI に渡さない）と同じ向きで、**会話の読みから除く**（`codex_anchor_id` が hidden／不明な base の会話を一覧・読み・検索から除く。`extractedCodex` の hidden の id を除く）。閉じる側だけの変更で、既存の方針の範囲と統合が判断した（2026-12-03。利用者への再確認はしない）。拒否を外した master が版を切るまでの間に外へ出ることは無いので、③の merge は先でよい。
- (15) #1377 の点検が読み切れなかった範囲のうち、**③b の点検で読んだもの**：`grimodex_core` の foreshadow の update（`project_id`・`base_version` で WHERE。再生の照合も project と entity）・create（INSERT に `project_id`）、snippet の create（場面と抽出元の会話を作品で絞り、MCP は抽出元を渡さない。MCP に snippet の更新・削除の tool は無い）、年表の event の作成の transaction（primary・location・参加者を `BEGIN IMMEDIATE` の中で `ensure_codex_referenceable` にかけ、失敗は ROLLBACK）、`lib.rs` の 1〜100 行（`resolve_profile_paths` はパスが無い・相対・親が無いと None で全拒否）、`db/tests/` の 3 ファイル（本番の関数と本番の schema を使い、hidden の規則と矛盾する期待は無い。弱い点：`is_err()` だけの期待、`phase_hidden_fixture.rs` が親の無い Phase を `eprintln` だけで飛ばす）。**まだ読めていない範囲**：`phase_detail_hidden.rs` の seed の部分、`archived_reads.rs` の本体、fixture JSON の `expectedMcp`、event の update・delete・participants・scene link・relation の再生の後の本体（冪等性の鍵の部分だけ読んだ）。
- (16) **`request_id` の再生が surface をまたぐ**（③b の点検の P3。**DR-MCP-13 で直した**）：再生の鍵は `undo_journal.id = request_id`、または `idempotency_requests` の `(domain, request_id)`（`project_id` の列はあるが照合に使わない）。hash は作品を含むので、別の作品の要求とは一致せず conflict になるが、surface は hash から外れている（または payload に無い）ため、同じ作品で同じ payload なら、アプリ内の要求の結果（id・version）を MCP が再生できる。request_id（UUID）を知ることが前提で、MCP の応答に undo_journal の id は出ない（grep で確認）。共有の層（`grimodex-db`・`grimodex-core`）の性質で、MCP だけでは直せない。

### DR-MCP-11 hidden の項目に紐づく会話と、hidden の項目の抽出元のメッセージを、MCP の会話の読みから除く（PR ③b）

- 出所：#1377（PR ③）の最終 head の独立の点検（Opus。P2。DR-MCP-10 (14)）と、この PR の独立の点検（別の Opus の agent。P2 の 2 件・P3）。統合の決定（2026-12-03）：既存の方針（問 62〜69：守る印は Codex の hidden だけ、hidden の項目の情報は外部 AI に渡さない）と同じ向きの、閉じる側だけの変更。利用者への再確認はしない。**版を切る前の必須**（拒否を外した master は、版を切るまでの間に外へ出ない）。
- **問題**：会話の読み（`list_chat_sessions`、`read_chat_history`〔`get_chat_messages`〕、`search_project` の scope `chat`／`all`）が、(1) `chat_sessions.codex_anchor_id` で hidden（base が不明な値、hidden でない不明な値の override の Phase を持つ項目を含む）の Codex 項目に紐づく会話の題名と全文、(2) hidden の項目の**抽出元のメッセージ**（アプリのクイック抽出は、メッセージの全文を項目の summary にし、`codex_entries.source_chat_message_id` と、メッセージの `metadata.extractedCodex` に `[entry.id]` を保存する。後でその項目を hidden にしても、紐づけなしの会話のそのメッセージが、hidden の項目の summary と同じ内容のまま出る）、(3) `metadata.extractedCodex` の実 id、(4) アプリ内 AI の発言の `metadata.tool_calls`（`{name, params, resultSummary}`。params に項目の id、resultSummary に `Updated codex entry '<名前>'`。呼んだ後で hidden にした項目の id と名前が残る）を、絞らずに返していた。v2.0.10（公開版）にもあった経路で、拒否を外す #1377 で router から届くようになった。
- **規則**：
  - **会話の紐づけ先の項目が、MCP の他の読みと同じ共通条件（`CODEX_VISIBLE_WITHOUT_SCENE`）を通らなければ、その会話は閉じる**。紐づけなし（`codex_anchor_id` が NULL。項目の削除で NULL になった会話を含む）は見える。紐づけ先が見える項目（hidden の Phase だけを持つ項目を含む）なら見える。紐づけ先が別の作品の項目なら見えない（閉じる側）。**閉じるとは、存在しない会話と同じ応答にすること**：一覧に出ない、`read_chat_history` が存在しない `session_id` と同じ空配列（`anchors_only` の真偽とも。本体の SQL の前に「会話が見えるか」を引いて偽なら空配列を返す。SQLite は `AND` の評価順を保証しないので、壊れた JSON の metadata でも、hidden の会話が存在しない会話と区別されないようにする）、検索に出ない。
  - **メッセージ単位の除外**：メッセージの id が、hidden（共通条件を通らない。`context_mode` が NULL も hidden 側）の Codex 項目の `source_chat_message_id` であるか、メッセージの `metadata.extractedCodex`（配列。文字列の要素と、`id` を持つオブジェクトの要素）に hidden の項目の id があれば、そのメッセージを、履歴・検索・`message_count` から除く（存在しないメッセージとして扱う）。見えるメッセージの `extractedCodex` は変えない。`anchors_only` の「抽出した発言」の枝は元の形のまま（hidden の id を持つメッセージは、除外で既に除かれる）。
  - **`metadata.tool_calls` は丸ごと除く**（アプリ内 AI の内部の呼び出しの記録で、外部の AI の読みには要らない）。v2.0.10 の MCP の出力の形が変わる点（リリースノートの項目）。除くものが無い・JSON として読めない metadata の文字列は変えない。
- **実装**（`grimodex-mcp/src/db.rs`）：断片 `chat_session_codex_visible()`（会話。共通条件を `codex_visible_without_scene_for` で再利用し、複製しない）を会話の読みの 6 つの SQL（一覧 2〔`node_id` の有無〕、履歴 2〔`anchors_only` の真偽〕、検索 2〔LIKE・FTS〕）に、断片 `chat_message_not_hidden_source(alias)`（メッセージ）を、履歴 2・検索 2・一覧の `message_count` の JOIN に入れる。メッセージの断片は、2 つの `NOT EXISTS`（`source_chat_message_id` の腕＝索引 `idx_codex_entries_src_msg` で引く、`extractedCodex` の腕＝`json_each` を外側・項目の主キー引きを内側にして `CROSS JOIN` で固定）に分け、`CASE WHEN json_valid(...)` で壊れた JSON でもエラーにならないようにした。**性能**：`OR` で 1 つにすると、メッセージごとに作品の全項目を走査する（2 万メッセージ・2 千項目の一覧で 3.4 秒）。`CROSS JOIN` で固定した形は同じ規模で 30 ミリ秒（履歴 1 ミリ秒、検索 35 ミリ秒以下）。`drop_internal_tool_calls` を `get_chat_messages` の戻りに掛ける。
- **試験**（router 経由。本番 schema の DB。`server/router_hidden_tests.rs`）：公開・Phase だけ hidden・hidden・不明な base・不明な override・紐づけなしの 6 会話に、hidden の項目の抽出元のメッセージ（`source_chat_message_id` の腕、`extractedCodex` の文字列とオブジェクトの要素）、`tool_calls` を持つメッセージ、hidden 側の会話の壊れた metadata の行を足した。一覧（`node_id` の有無、`message_count`）、履歴（hidden 側の 3 会話は壊れた metadata の行があっても存在しない会話と応答が一致。見えるメッセージの `extractedCodex` は不変、`tool_calls` だけ消える。`anchors_only`）、検索（長い語＝FTS、短い語＝LIKE。scope `chat`・`all`）、応答に hidden 側の id・題名・本文・`tool_calls` の中身が出ない、事前の空返しが本体の SQL より前で効く試験。**mutation 10 本**（メッセージの断片の 2 つの腕、履歴の 2 SQL、検索の LIKE・FTS、一覧の 2 つの JOIN、`drop_internal_tool_calls` の呼び出し、事前の空返し）で、該当の試験が落ちることを確認した。
- **範囲外**：会話の本文（利用者や AI が会話に書いた文章の中身）の検閲（機械的に特定できる範囲＝抽出元のメッセージ・hidden の項目に紐づく会話だけを除く）。`snippet_anchor_id` など Codex 以外の紐づけ。
- **残る点**：(1) 紐づけなし（または見える項目に紐づく）会話の本文に、hidden の項目の内容（名前・設定）が、抽出元でない形で書かれていれば、その会話は見える（コードでは防げない。Timeline の本文の複製〔DR-MCP-10 (6)〕と同じ種類）。(2) 会話の題名は、紐づけなしなら見える（自動付与の題名が hidden の項目の名前を含みうる）。(3) 見える項目の `source_chat_message_id` が、閉じた会話のメッセージを指すとき、その id が `get_codex_entry` に出る（id だけ。MCP にメッセージ id で読む tool は無い）。(4) 紐づけ先の項目をゴミ箱に入れている間は、紐づけが NULL になって（削除は物理削除で、`codex_anchor_id` は `ON DELETE SET NULL`）その会話が見える。戻すと紐づけも戻り、また閉じる。(5) `extractedCodex` の形：アプリが保存する形（id の文字列の配列）と `{"id": ...}` の要素だけを対象にする。

### DR-MCP-12 製品 journey を、実 main の設定で Restricted の拒否と Open の反映・衝突に直す（PR ③c）

- 出所：DR-MCP-10 (10)。拒否を外した後の journey は、起動引数に `--profile-egress-file` が無く「場所が決まらない」ので通るだけになっていた（意味が変わる）。統合の了承（2026-12-03）。版を切る前に入れる。
- journey `mcp-external-write-conflict`（id は変えない。journey の件数と shard の台帳を増やさない）：実 main の `get_mcp_config` の `argsPrefix`（`--license-file`・`--profile-egress-file`）で MCP を起動する（`product-journey-mcp-client.mjs` に `argsPrefix` を足した）。
  - 相 1（Restricted）：状態ファイルに Restricted を書き、`propose_scene_body` が `-32602`／`D2A_EGRESS_DENIED:` で拒まれ、シーンの行・`prose` の change_events・editor の衝突が変わらないこと（今の assertion を保つ。timeline `mcp-d2a-pre-dispatch-denial`、`reason: "restricted"`）。
  - 相 2（Open）：状態ファイルを消し（MCP は呼び出しごとに読むので起動し直さない）、拒否の前（#588 より前）の journey の、clean な外部書き込みの自動反映と、editor が dirty のときの衝突を戻した（`mcp-clean-external-write-reloaded`・`mcp-dirty-external-write-conflict`）。
- 台帳・試験：catalog の名前・説明を直し、契約 `mcp:external-write:open` を足した（`d2a:mcp:pre-dispatch-denial` は残す）。`electron-product-journeys.test.mjs` は 3 つの timeline と、実 main の設定・状態ファイルの操作を要求する（`prose_staging` の禁止は、戻した helper が結果の確認に読むので外した）。catalog の sizing digest（`local-ci-full-workload-allocation.json`）を更新した。
- 確認の範囲：実機の journey は CI の `ci.yml` でだけ走る。
- **含めない**：DR-MCP-8 の「activation と MCP の競合の実機確認」。統合の決定（2026-12-03）：今の版の必須にしない（制限モードへ入る画面は閉じていて〔`PROFILE_ACTIVATION_UI_ENABLED=false`〕到達せず、lease は 3 OS の別 process の試験〔#1359 以降の master push〕で確認済み）。**制限モードの公開前の確認項目**（応答の送出の窓の再評価〔DR-MCP-9〕、Windows の UNC の実機、外部マウントのネットワーク共有、activation と MCP の競合の実機）に入れる。

### DR-MCP-13 MCP の再送は、元の要求も MCP のときだけ前の結果を返す

- 出所：DR-MCP-10 (16)。統合の依頼（2026-12-04：閉じる側だけの小さい直し。共有の層の性質の確認が先）。
- **性質の確認**：request の hash は作品を含むが surface を外している（理由のコメントは無い。アプリの中に、同じ `request_id` を MCP に切り替えて再送する経路は無い。既存の試験の「既定 → manual」の再送は MCP を含まない）。元の surface は `undo_journal.surface`（NOT NULL）に残る。gate（readonly・license・AI 方針・secret の入力の拒否）は再生より前、年表の hidden の参照検査は再生より後（自分の再送に同じ結果を返すため）。
- **規則**：再送の surface が `mcp` のとき、元の要求の journal の surface が `mcp` でなければ（journal が無い場合も）、今の「同じ `request_id` を別の中身で使った」と同じ conflict にし、何も書かない・receipt を返さない。mcp → mcp の再送と、mcp でない surface の再送は今のまま。schema・文面・IPC は変えない。
- **実装**：`undo_journal` を照合する経路（`grimodex-db` の `existing_request_result`、`grimodex-core` の伏線の `existing_request_result`・`existing_update_request_result`）は `uj.surface` を読んで確かめる。`idempotency_requests` を照合する経路（Codex の更新、年表の更新・削除・参加者）は、receipt の `undoJournalId` から journal を引く（`ensure_mcp_replay_surface`）。MCP の書き込み tool はすべて surface に `mcp` を渡している。MCP から届かない照合（renderer の経路の Codex の作成・削除、prose の承認、undo の適用）は変えない。
- **残る点**：MCP が書いた要求の journal が prune された後の同じ再送は conflict になる（二重の書き込みはしない側）。

## 検証（この PR）

- 実装の前に、各バッチで失敗する試験を先に書き、通ることを確かめる。
- push の前：`cargo +1.100.0 clippy --workspace --exclude grimodex --all-targets --features grimodex-semantic/semantic-embedding -D warnings`、`cargo test -p grimodex-mcp` の全件、`cargo test -p grimodex-db`（触れた場合）、`verify:quality`（Node 22）。重い cargo は `cargo-fast.sh`、`heavy-build.lock`。
- Quick と ci.yml は PR の head で。拒否を外さないので、公開版・次の版の MCP の挙動は変わらない（全 tool 拒否のまま）。
- **独立点検（read-only。2026-12-02、統合の merge 条件）**：hidden の SQL の差分を、(a) 派生情報が他の経路から漏れないか、(b) 試験が実コードの経路を通っているか、で点検した。P1 が 1 件（H7：`codex_reference` の詳細欄から hidden の id）、P2 が 3 件（年表の書き込みでの id の存在の区別・id 指定の判定が denylist・`get_attribution_report` の集計）。P1 と、P2 のうちコードで直せる 2 件（H8、allowlist）は直し、新しい試験が修正前に落ちることを確かめた（修正の hunk を外して 4 件が落ち、戻して通る）。直さない P2 と P3 は「残る点」に書いた。(b) の結果：試験は tool 関数まで通るが、fixture は簡略（CHECK・外部キー・trigger が無い）。`get_codex_entry` の `parent_id` の tool 層、id 指定で不明な base、年表の書き込みは、tool 層の試験が無い（db 層は有る）。拒否を外す PR ③で、router 経由の試験に置き換えるときに足す。
