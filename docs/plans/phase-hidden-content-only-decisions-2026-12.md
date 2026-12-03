# Phase の hidden を「その Phase の内容だけ隠す」に直す：判断の記録

アプリ本体（アプリ内の AI）と外部向けの MCP で、Codex の Phase を hidden にしたときの規則を、「その場面以降、項目全体を隠す」から「その Phase の内容だけ隠す」へ直す。この文書は、その判断と、置き換える既存の DR の一覧、v2.0.10 との差を、実装の前に残す。

- 設計（具体例・新旧の突き合わせ・PR の分け方）：[phase-hidden-content-only-design.md](phase-hidden-content-only-design.md)。判断の根拠は、下の確認の記録（利用者の回答）に置く。
- 記録の置き場：この文書と、P-2〜P-5 の PR 本文。守りを弱める変更なので、各 PR の本文に「v2.0.10 との差」（DR-PHC-10）を書く。
- 基点：origin/master `1c0877e29`（#1347）。**この文書の時点で、コードの規則は変わっていない**。置き換えは、P-2・P-3・P-4 が merge されるまで効かず、それまでは現行の DR（DR-MP4-41 ほか、DR-MCP-4）が有効。
- 番号：DR-PHC-n。既存の DR-MP4・DR-MCP の番号とは別系列（他の lane が番号を取り合っているため）。

## 確認の記録（利用者の回答。contracts は `claude/nir1-contracts` の commit で、hash で引く）

記録は `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`。MCP を開ける方針の問 62〜66 は [mcp-reopen-decisions-2026-12.md](mcp-reopen-decisions-2026-12.md) の確認の記録の表（`82745363f`・`d42f499b6`・`3f4e0781b`・`bb112e264`・`0691cdb1b`）。

| 問 | contracts | 回答（原文） | 確認の範囲 |
|---|---|---|---|
| 67 | `2bf2c8a79` | 送出の窓は許容。年表の書き込み（create_event・update_event・set_event_participants）は MCP 側の入口で hidden の id を存在しない id と同じ応答にする。id 指定も隠す（Q2「id指定も隠す。すいません、Phaseだけhiddenの場合、そのPhaseだけ隠したいんですができますか？」） | 窓の扱いと年表の書き込みの方針まで |
| 68 | `04be2af49` | 「3で、本体側の実装も直したい」（選択肢 3＝hidden の Phase の中身だけ除き、項目は返す） | **方針まで**。具体の規則・実装の着手・拒否を外すこと・版と公開は含まない |
| 69 | `0cb276529` | 問い 1「全作品を一括で読み替える」／問い 2「直前の公開状態を見せる、印なし (推奨)」／問い 3「廃止してよい (推奨)」／問い 4「4 点とも推奨どおり進める (推奨)」 | 既存データの扱い・見せ方・「また隠す」の廃止・細部 4 点。**条文の細部、実装の着手、版と公開は含まない** |
| 71 | `d316c2426` | 「この形で始めてよい (推奨)」（手元の Codex に小分けして任せ、本体 P-2・P-3 と MCP P-4 を同じ版にそろえて出す） | **上の形での実装の着手まで**。PR を出す順は担当の判断。版の作成と公開・リリースノートの文面・NIR-1 の A3 の変更は含まない（別に伺う） |

## DR-PHC-1 hidden の Phase は、位置の解決の後、AI 向けの畳み込みの入口で飛ばす

- 出所：問 68（選択肢 3）、問 69 問い 2。条文の細部は**統合の決定**（2026-12-02。Mastra の洗い出し `fusion-eval-data/handoff/phase-hidden-p2-review-20261202.md` の A1〜A4。利用者の確認ではない）。
- **A1 規則**：Phase の `context_mode_override` が `hidden` のとき、位置の解決（`resolveApplicablePhases`。読む順・作中順・`auto`）の後、畳み込み（`resolveCodexState` の `applyPhase`）の入口で、その Phase を適用しない（summary・content・mode・詳細欄の上書き・`activePhaseLabel`・`appliedPhaseIds` に寄与しない）。後続の mode NULL の Phase は、その前の公開状態から継承する。項目が見えるかは、base の mode と、hidden でない Phase が解決する mode で決まる。base hidden を公開 mode の Phase が解除する仕組みは今のまま。
  - 起点を失った（NULL・読む順に無い）hidden の Phase は、位置の解決で適用されないので、項目を閉じる理由にならない（DR-MP4-46 は不要）。残る性質：hidden の Phase の起点に作中時刻が無いと、その項目の軸（story／auto）が読む順へ戻り、公開 Phase の選択に影響する（内容は漏れない）。
  - `resolveApplicablePhases` を変えないので、NIR-1 の A3 の位置の parity（`phase-cases.json`・`nir1PhaseParity.test.ts`）は変わらない。畳み込み（`applyPhase`）の parity は無い。
- **A2 AI 向けだけ**：`resolveCodexState` に「AI 向け」の option を足し、AI の経路（core の可視性判定、チャット 2 系統、Agent、影響確認・整合性チェックなど）だけが指定する。作者が見る画面（`DetailsTab`・`PhaseResolutionPreview`・`phaseStore`・`relationInjectionEval`・`resolveCodexStatesFor`）は今のまま（作者には hidden の Phase も見える）。
- **A4 不明な値は現行どおり閉じる側**：不明な値の override の Phase は飛ばさず、現行どおり畳み込みに入り、解決モードが不明なら項目を閉じる（旧案の「不明 override を飛ばす」は撤回）。base が不明値の項目も現行どおり（hidden と同じ扱いで、公開 Phase が解除できる）。fail-closed の単位は項目のまま。MCP は、base が hidden／不明、または不明な override の Phase を持つ項目を閉じたままにする（場面が無く解除を判定できない。P-4 の共通条件）。DB の CHECK 制約（`context_mode_override IN ('always','mentioned','suppress','hidden')`）で通常は到達しない防御。
- 場面が分からない文脈（場面なし・読む順に無い場面）：base が hidden（または不明）なら閉じる。そうでなければ項目を返し、Phase は適用しない（起案者の読み）。
- 変えないもの：解決モードが不明のとき閉じる、`suppress` の扱い。

## DR-PHC-2 既存データは、全作品を一括で読み替える（作品ごとの設定は作らない）

- 出所：問 69 問い 1（推奨〔作品ごとの設定〕とは違う回答）。
- 今保存されている hidden の Phase は「その場面以降、項目全体を隠す」の意味で書かれている。更新だけで、hidden の Phase を持つ既存の項目の base と公開 Phase が AI に出る（守りが弱まる。v2.0.10 の利用者も対象）。問 69 の問いの文でこれを明記して伺い、利用者が選んだ。
- 帰結：`projects.phase_hidden_scope`・migration・設定 UI は作らない。本体・MCP・関連の経路（P-2・P-3・P-4）を**同じ版**で出す。リリースノートに「更新で、hidden の Phase を持つ項目の見え方が変わる」を書く（統合が持つ）。
- 起案者の読み（設計 §5 の危険 3）：hidden の Phase の後ろに置かれた mode が空の Phase の内容は、今は「項目ごと隠れている」前提で書かれている可能性があり、更新で AI に出る。リリースノートで作者に伝える。

## DR-PHC-3 最新の Phase が hidden のときは、直前の公開状態を見せる。印は付けない

- 出所：問 69 問い 2（推奨どおり）。hidden の Phase を飛ばし、base または前の公開 Phase の累積を返す。hidden の Phase があること自体を AI に示さない（「非公開の変更あり」の印は付けない）。
- **A3 出力の契約**（統合の決定）：公開 base の項目の本文・要約は、Agent の一覧・検索・詳細では現行の延長（公開 Phase が適用されていても base の要約。base が hidden／不明で解除された項目だけ解決後の値）。チャットの文脈は累積した要約（現行の延長）。MCP は base の要約。利用者が確認した見せ方（累積）は AI が書くときの文脈（チャット）の話で、hidden と無関係な Agent の挙動までは変えない。共通 fixture は経路別（chat／agent）の期待値を持つ。
- 残る危険（起案者の読み）：hidden の Phase が状態の変化（例：死亡）を記していると、AI は古い状態の項目を見て、矛盾した文を書きうる（秘密の漏れではない）。

## DR-PHC-4 「この場面以降、また隠す」は廃止する。内容は隠し、mode は always、は書けない

- 出所：問 69 問い 3（推奨どおり）、問い 4(b)。hidden は「その Phase の内容だけ」の意味に統一する。「この場面以降、項目をまた隠す」はできなくなる（base hidden → 公開 Phase で解除 → hidden の Phase、の形でも、解除後の状態のまま）。「内容は隠し、mode は always」は書けない（必要なら内容を持たない別の公開 Phase を使う）。
- 値を増やさない：DB の CHECK 制約（`context_mode_override IN ('always','mentioned','suppress','hidden')`）は変えない。

## DR-PHC-5 変えないもの

- **NIR-1 の A3**（IR・Graph・Related Scenes の開示。Rust。有効 mode が公開でなければ Revision 全体を開示不可）は、今の厳しい規則のまま（問 69 問い 4(a)）。Gold・開示の確認と合わせて別 lane で決める。`resolveApplicablePhases`（位置の解決）と、TS・Rust の位置の parity も変えない。
- **MCP の id 指定の `get_codex_entry`・`update_codex_entry`**：base だけの判定（今のまま。DR-MCP-4）。base hidden で公開 Phase があっても、場面が無いので解除を判定できず「見つからない」のまま（厳しい側。問われていない点＝起案者の読み）。
- **年表の書き込みの入口のガード**（問 67。PR ③の先頭）：共通条件（`CODEX_VISIBLE_WITHOUT_SCENE`）を読む形にするので、P-4 で条件が base だけに変わると自動で追従する。P-4 でそのガードの試験の期待を更新する。

## DR-PHC-6 本体の同種の穴も、同じ作業で直す（厳しくなる側）

- 出所：問 69 問い 4(c)。アプリ内 Agent の `get_codex_entry` が `codex_reference` の詳細値の参照先を可視性判定していない点（MCP の H7 と同じ種類）、`list_codex_tags` の使用件数に項目の可視性が無い点（MCP の H1 と同じ種類）。
- 厳しくなる側で、規則の緩和（P-2・P-3・P-4）と独立なので、先に出してよい（設計 §8 の P-2c）。

## DR-PHC-7 起点を失った hidden の Phase の警告 UI は廃止する

- 出所：問 69 問い 4(d)。新しい意味では、起点を失った hidden の Phase は項目を閉じない（飛ばすだけ）ので、「この Codex は AI に渡りません」の警告（DR-MP4-46 の画面側）は要らない。`PhaseDialog.tsx` の「hidden はどの経路でも AI に渡りません」の文言は、「その Phase の内容は AI に渡りません」の意味に直す（文言は P-3 で決める）。

## DR-PHC-8 出し方：同じ版、順序、MCP の拒否を外す PR との関係

- 出所：問 69 問い 1 の帰結（同じ版）、統合の指示（2026-12-02）。
- **P-2・P-3（本体）→ P-4（MCP）の順で merge する**。どの master の commit でも、MCP が本体より緩い状態を作らない（本体が緩くなる側が先）。P-4 は P-2 の共通 fixture（`phase-hidden-scope-cases.json`）が master にあることが前提。
- **P-2・P-3・P-4 は同じ版**に入れる。版を作る前に、統合が 3 本の merge を確かめる。
- MCP の拒否を外す PR ③は、P-4 を待たずに出してよい。MCP は拒否中、かつ ③の後も P-4 までは暫定の「広く隠す」（厳しい側）で、安全側。
- NIR-1 の A3 は別 lane（DR-PHC-5）。

## DR-PHC-9 置き換える既存の DR（効くのは実装の merge 後。注記は P-5）

| 既存の DR | 置き換える点 | 状態 |
|---|---|---|
| DR-MP4-41（場面を解決できないとき、Phase が hidden にする項目は hidden に倒す）・DR-MP4-42（chat の通常の文脈）・DR-MP4-43（地図の AI 枝） | 「hidden の Phase を持つ項目を、場面なし／読む順に無い場面で閉じる」「地図の種から外す」→ 項目は出し、hidden の Phase の内容だけ出さない（DR-PHC-1） | P-2・P-3 の merge で置き換わる |
| DR-MP4-44（影響確認の `no-candidates`） | hidden の Phase を持つ項目を閉じて候補から外す → 項目は候補に残し、hidden の Phase の内容だけ渡さない | P-3 |
| DR-MP4-45（MCP の `get_codex_entry` の `phases[]`）の 45a／j | 「同じ項目に hidden の Phase があれば NULL override の行も落とす」→ NULL override の行は返す。hidden（と不明）の行を返さない点は変えない | P-4 |
| DR-MP4-46（起点を失った hidden の Phase は項目を閉じる） | 廃止（DR-PHC-1・7） | P-2・P-3 |
| DR-MP4-48c／49c（解除時の累積本文） | hidden の Phase の分を累積に含めない（NULL mode の Phase の上書きは含む） | P-2 |
| DR-MCP-4（広く隠す） | base の判定に戻す。ただし id 指定の取得・更新は今のまま（DR-PHC-5） | P-4 |
| ADR 013（J2・J4 と、Phase の hidden に触れる行） | 同上の方針に合わせて追補 | P-5 |

**置き換える項は、各 PR（P-5）が各 DR を読み直して確定し、旧 DR に「DR-PHC-n で置き換え」と注記する**（この表は調査 B の索引で、DR-MP4-39b/d・DR-SRX-33/39・DR-CJH-2・DR-CPL-1/2 などは未読の項がある。設計 §6）。この文書の時点では、旧 DR に手を入れない（コードがまだ旧規則のため）。

## DR-PHC-10 v2.0.10 との差（P-2〜P-4 の PR 本文に書く）

基準は公開版 v2.0.10（tag）と、今の master（#1347 の後）。

**AI に出る範囲が広がる**（守りが弱まる。DR-PHC-2・3・4）：
- 場面が分かる文脈で、hidden の Phase の起点以降も、項目の base と、hidden でない Phase の内容が出る（v2.0.10 は、hidden に着いたら項目全体を閉じる）。
- hidden の Phase の後ろの mode が空の Phase の内容が出る。
- 「この場面以降、項目をまた隠す」ができなくなる。
- hidden の本文が公開 Phase にコピーされて保存されていると、元の hidden 行を飛ばしてもコピーが出る（Timeline が新しい Phase の本文欄を有効にするとき、直前の本文を解決して `contentOverride` に保存する。コードでは防げない。既存データにあるかは未確認。Mastra の洗い出し A5、調査のまま）。
- 起点を失った hidden の Phase が、項目を閉じなくなる（今の master の DR-MP4-46 より緩い。v2.0.10 のコードでの扱いは未読）。
- MCP の一覧・検索・関連・子・名前指定・件数・年表は、「どれかの Phase が hidden」では除かず、base だけで判定する（今の master の「広く隠す」より緩い）。

**AI に出なくなる**（守りが強まる）：
- MCP の `get_codex_entry` の `phases[]` から、hidden の Phase の行を返さない（v2.0.10 は全 Phase の行〔hidden の Phase の content_override を含む〕を返した）。これは今の master ですでに（DR-MP4-45）。
- MCP の一覧・検索・取得で base が hidden の項目を返さない（v2.0.10 は Codex の `context_mode` を WHERE に使わず、base hidden の項目も返した。#1347 で塞いだ）。
- Codex スコープの履歴に、過去の hidden の Phase の label・summary・解除時の累積本文が出ない。
- 本体の同種の穴（DR-PHC-6）：`codex_reference` の参照先が hidden の値、hidden の項目だけに付くタグの使用件数。

**変わらない**：NIR-1 の A3、MCP の id 指定の取得・更新（base だけ）、hidden の base の項目、年表の秘匿の廃止（CSR/1・FSR/1）。

## DR-PHC-11 既存の穴：インライン AI が編集中の Codex の全文を送る（この系列では直さない）

- 出所：Mastra の洗い出し B10（調査のまま。`loadCodexDocument.ts`・`inlineAiContext.ts`・`EditorPane.tsx`）、統合の判断（利用者に伺うのは統合）。
- Codex のエディタ（Phase の本文も読み込む）でインライン AI を使うと、編集中の全文（`editor.getText()`）がプロンプトに入る。hidden の Phase の本文を編集中なら、それも送られる。可視性の判定は関連 Codex の要約にだけ掛かる。
- 今回の規則変更では変わらない（P-2〜P-4 の範囲外）。ただし「hidden の Phase の内容は AI に出ない」という新しい意味と、より直接に食い違う（作者が自分で編集中の本文を AI に渡す操作ではある）。直すなら厳しくなる側で、確認 6（同種の穴）に含めるか、別に伺う。統合が利用者に伺い、リリースノートにも書く。

**訂正（2026-12-03）**：DR-PHC-10 の MCP 比較で「v2.0.10 と同じ」を改め、v2.0.10 は `context_mode` を WHERE に使わず base hidden 項目も返していた（#1347 で塞いだ）と記録し、設計 §5 の MCP 比較も同じ事実に合わせた。
