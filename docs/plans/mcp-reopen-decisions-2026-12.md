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

## この PR（準備 PR ①）の範囲

- **やる**：profile の状態ファイルの読み（純関数、まだ呼ばれない）、hidden の Codex の 5 件の穴、router 経由の試験の足場、この文書。
- **やらない**：**拒否は外さない**（`call_tool` は `deny_tool_call` のまま。外すのは契約が merge された後の PR ③）。lock（Native が MCP に状態を出す契約）、CLI の引数と main の `argsPrefix`、K3/2 の改訂、旗・権限・閾値、新しい送信先・保存範囲、README・設定・設計書の文言。
- 契約（lock 1 本・待たない）は問 65 で案 E が選ばれたが、K3/2 の改訂の行の確認が済むまで実装を始めない。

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
| 7（MCP のみ） | path が無い・相対・導出できない・親のディレクトリが無い | — | **閉じる** |

- **読む順**：版と profileId を `restricted` より先に検証する（壊れた file に `restricted: false` が入っていても開かない。Native の行 5 と同じ順）。
- Native との対応のずれは、行ごとの試験と、この表で見張る。Native 側に同じ入力の表を読ませる試験を足すかは契約（PR ②）で決める。

### DR-MCP-4 hidden の Codex の穴 5 件を塞ぐ。規則は「広く隠す」

- 出所：問 63 Q3。対象は ADR 013 の「残る漏れ」のうち MCP に関わる 5 件：
  - **H1** `list_codex_tags` の `usage_count` が hidden を数える。
  - **H2** `get_project_stats` の Codex の件数（`codex_entry_count`、`codex_by_type`）が hidden を数える。
  - **H3** `get_writing_context` が Phase の override による hidden を見ない（base の `context_mode` だけ）。
  - **H4** hidden の id への `update_codex_entry` の応答。
  - **H5** 年表の参加者名（除外済みの見込み。既存の試験 `chronicle_tools_omit_hidden_codex_ids_and_names` があり、足りなければ試験を足す）。
- **「広く隠す」**＝場面を持たない一覧・件数では、base が hidden、または**どれかの Phase の override が hidden（または不明値）**の項目を除く（ADR 013 の DR-MP4-43 の先例。正本は `codexVisibilityPolicy.ts`・`codexAiVisibility.ts`。判定は「hidden または不明値なら閉じる」）。共通の SQL 部品を 1 か所に置き、5 件で使う。
- **範囲の解釈（起案者の読み。利用者の言葉ではない）**：問 63 Q3 の「5 件」の塞ぎ方に、この規則を使う。**既存の一覧系**（`list_codex_entries`、`find_related_entries`、`search_codex_by_tags`、`search_project` の Codex 検索など。今は base の `context_mode != 'hidden'` だけ）は**変えない**。変えると v2.0.10 から見える一覧が減り、5 件の範囲を超えるため。一覧系にも広げるかは統合を通して利用者に伺う（未確認）。
- **タグ名の一覧は変えない**：H1 は `usage_count` の数え方だけを直す。hidden の項目にしか付かないタグも一覧には出て、`usage_count` は 0 になる（未使用のタグと区別できない）。タグ名を隠すかは別の判断（問われていない）。
- **H3**：場面を持つ tool。Phase の完全な解決（場面の位置と Phase の anchor による継承）が正本で、保守的に「どれかの Phase で hidden を除く」と、現在の場面で見えるはずの項目まで隠す（執筆の文脈が欠ける）。実装の前に、TS の正本の解決規則と MCP の `context.rs` の選び方を read-only で調べ、Rust での最小の実装を決める（この文書に追記する）。
- **H4**：hidden の id への応答は、`get_codex_entry` の not-found と同じ形にする（存在を示さない）。hidden の項目は更新しない。

### DR-MCP-5 文言は足さない

- 出所：問 64。制限モードで閉じる旨を README・設定画面に足さない（未公開の機能の開示になる。足すなら公開文言の承認 C-1）。この PR は文言に触れない。

### DR-MCP-6 Main だけの unavailable は閉じない

- 出所：問 65。Native が状態を確認できているのに Main だけが AI を止める経路（起動時の status 不正・backend 無し・method 欠落）は、MCP は Native の状態（file）に従い、閉じない。新しい N-API は足さない。残る点は PR ③の本文に書く。この PR には関係しない。

### DR-MCP-7 router 経由の試験の足場

- 拒否が残る間、router の `call_tool` は handler に届かない。この PR の足場は、`GrimodexServer` の tool メソッドを seed DB（hidden を混ぜる）の上で直接呼ぶ形にする。拒否を外す PR ③で、router 経由（in-process の duplex）に置き換える。
- 台帳の性質（router の全 tool が分類済みで、分類の無い新しい tool は失敗する）は、この PR でも変えない。

## 検証（この PR）

- 実装の前に、各バッチで失敗する試験を先に書き、通ることを確かめる。
- push の前：`cargo +1.100.0 clippy --workspace --exclude grimodex --all-targets --features grimodex-semantic/semantic-embedding -D warnings`、`cargo test -p grimodex-mcp` の全件、`cargo test -p grimodex-db`（触れた場合）、`verify:quality`（Node 22）。重い cargo は `cargo-fast.sh`、`heavy-build.lock`。
- Quick と ci.yml は PR の head で。拒否を外さないので、公開版・次の版の MCP の挙動は変わらない（全 tool 拒否のまま）。
