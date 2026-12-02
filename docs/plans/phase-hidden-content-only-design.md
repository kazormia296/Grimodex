# Phase の hidden を「その Phase の内容だけ隠す」規則に直す設計

状態：**方針と確認 1〜7、実装の着手は利用者が確認済み**（問 68・問 69・問 71）。規則の**条文の細部**（§2 の 2〜5）と PR の分け方は起案者の読みで、実装の各 PR の共通 fixture と試験で固定する（承認ではない）。実装はこの文書の時点で未着手（P-4 は P-2 の共通 fixture の形が決まってから着手する）。
起案：2026-12-02（Pub-G Gap。統合の依頼）。同日、問 69 の回答を受けて更新した。draft の版は commit `c3d168490`（枝 `claude/phase-hidden-content-only-design`、旧名 `phase-hidden-content-only-design-draft.md`）。
判断の記録（DR-PHC-1〜10。置き換える DR の一覧と v2.0.10 との差）：[phase-hidden-content-only-decisions-2026-12.md](phase-hidden-content-only-decisions-2026-12.md)。
対象：アプリ本体（アプリ内の AI）と外部向けの MCP の両方。NIR-1 の A3 は今の厳しい規則のまま別 lane（確認 4）。

## 0. 要約

- 利用者は 2026-12-02 に「Phase を hidden にしたら、その Phase の内容だけを AI に出さず、項目（基本設定と hidden でない Phase）は AI に出す」を選び、「本体側の実装も直したい」と付けた（問 68）。問 69 で、既存データは**全作品を一括で読み替える**（作品ごとの設定は作らない）、最新の Phase が hidden のときは**直前の公開状態を印なしで見せる**、「この場面以降、また隠す」は**廃止**、細部 4 点は推奨どおりと決まった。
- 規則：**hidden（または不明値）の Phase を、畳み込みの前に列から取り除く**。その Phase の label・summary・content・mode・詳細欄の上書きは、どの経路でも AI に出ない。項目が見えるかは、base の mode と、hidden でない Phase が解決する mode だけで決まる（§2）。
- これは**守りを弱める変更**（§3 の `+`）。更新だけで、hidden の Phase を持つ既存の項目の base と公開 Phase が AI に出る（v2.0.10 の利用者も対象）。問 69 で、この点を明記して伺い、利用者が選んだ。
- 本体（P-2・P-3）と MCP（P-4）は**同じ版**で出す。MCP を開ける PR ③は P-4 を待たない（暫定の厳しい規則は P-4 まで安全側）。リリースノートに「更新で、hidden の Phase を持つ項目の見え方が変わる」を書く（統合が持つ）。
- 厳しくなる側もある（§3 R10・R12、確認 6：本体の同種の穴）。

## 1. 出典と確認の状態

| 区分 | 内容 |
|---|---|
| 確認済み（利用者） | **問 71**（`d316c2426`）：「この形で始めてよい」＝手元の Codex に小分けして任せ、本体（P-2・P-3）と MCP（P-4）を同じ版にそろえて出す。版の作成と公開・リリースノートの文面は別に伺う。**問 69**（contracts `0cb276529`）：確認 1 既存データ＝「全作品を一括で読み替える」、確認 2 見せ方＝「直前の公開状態を見せる、印なし」、確認 3＝「廃止してよい」、確認 4〜7＝「4 点とも推奨どおり」。**問 68**（`04be2af49`）：方針（Phase の内容だけ隠し、項目は返す。本体も直す）。問 67（`2bf2c8a79`）：送出の窓は許容、年表の書き込みは MCP 側で拒む。問 62〜66（`82745363f`・`d42f499b6`・`3f4e0781b`・`bb112e264`・`0691cdb1b`）：MCP を開ける・広く隠す・契約。 |
| 確認の範囲外 | 条文の細部（§2 の 2〜5。MCP の Phase 行の扱いを含む）、版の作成と公開、リリースノートの文面、NIR-1 の A3 を変えること（問 71 の確認の範囲は「上の形での実装の着手まで」。PR を出す順は担当の判断）。 |
| 調査（read-only、commit `007ad071b`。静的。試験は未実行） | `fusion-eval-data/codex-jobs/phase-hidden-survey-a-ts.out.md`（本体 TS）、`-b-docs.out.md`（文書・契約・評価）、`-c-rust.out.md`（Rust）。**B は `007ad071b` を読んだので、#1347 の DR-MCP と問 63〜68 は見ていない**（contracts の原文と #1347 の記録で補った）。ja 以外の locale は未調査。 |
| 起案者の読み | §2 の 2〜5、§3 の評価、§5 の「残る危険」、§8 の PR の分け方と順序。 |

## 2. 新しい規則

確認済みの部分は括弧に出所を示す。出所の無い項は起案者の読み。

1. **hidden の Phase は存在しないものとして畳む**（問 68〔3〕、問 69 確認 2）。`resolveCodexState`（`phaseResolver.ts` の `applyPhase`）で、`context_mode_override` が hidden または不明値の Phase を適用しない。summary・content・mode・詳細欄の上書き・`activePhaseLabel`・`appliedPhaseIds` のどれにも寄与しない。後続の NULL の Phase は、飛ばした Phase ではなく、その前の公開状態から継承する。
2. **hidden の Phase は位置を要しない**。起点が NULL でも読む順に無くても、飛ばすだけで済む。今の「起点を失った hidden Phase は全場面で項目を閉じる」（DR-MP4-46）は不要になり、その警告 UI は廃止する（確認 7）。
3. 項目の可否は、base の mode（hidden または不明値なら閉じる）と、**hidden でない** Phase が解決した mode で決まる。base hidden の項目を公開 mode の Phase が解除する仕組みは今のまま。
4. 場面が分からない文脈（場面なし・読む順に無い場面）：base が hidden なら閉じる。そうでなければ項目を返し、Phase は適用しない（Codex スコープの `latest` は hidden でない全 Phase を適用）。今の「hidden の Phase を持つ項目を全部隠す」（DR-MP4-41）は不要になる。
5. 変えないもの：解決モードが不明のとき全て閉じる（infrastructure の失敗は閉じる側）。base が不明値の項目は閉じる。Phase の位置の解決（`resolveApplicablePhases`。読む順・作中順・`auto`）。`suppress` の扱い。**NIR-1 の A3（Rust）は今の規則のまま**（確認 4）。
6. **印は付けない**：hidden の Phase が存在することを AI に示さない（確認 2。MCP の DR-MP4-45 の「外した印は付けない」と同じ）。
7. **「この場面以降、また隠す」は廃止**（確認 3）。**内容は隠し、mode は always にしたい**は書けない（確認 5。必要なら内容を持たない別の公開 Phase を使う）。

## 3. 新旧の突き合わせ（本体の規則表〔調査 A §1〕の行ごと）

読む順の軸。`+` は新しく AI に出る側（守りが弱まる）、`−` は新しく出なくなる側（強まる）。

| 行 | 条件 | 今（旧） | 新 | 差 |
|---|---|---|---|---|
| R1 | 解決モードが不明 | 全て閉じる | 同じ | なし |
| R2 | 起点が NULL／読む順に無い hidden Phase | 場面を問わず項目全体を閉じる（DR-MP4-46）。画面に警告 | 項目は出る。その Phase の内容だけ出ない。警告は廃止 | **+** |
| R3 | 場面なし／読む順に無い場面、base 公開、hidden の Phase を持つ | 項目全体を閉じる（DR-MP4-41） | base の summary を返す（Phase は適用しない） | **+** |
| R4 | 場面あり、hidden Phase の起点が現在より後ろ | 未適用。base の文 | 同じ | なし |
| R5 | 場面あり、hidden Phase の起点が現在と同じか前（最新の適用 Phase が hidden） | 項目全体を閉じる | その Phase を飛ばし、**直前の公開状態**（base または前の公開 Phase の累積）を返す | **+** |
| R6 | hidden の後に mode NULL の Phase | hidden を継承して閉じたまま | 前の公開状態から継承（その Phase の summary があれば出る） | **+** |
| R7 | hidden の後に公開 mode の Phase | 再び出る（released） | 最初から出ている | **+**（hidden 期間の分） |
| R8 | base hidden、公開 mode の Phase で解除、その後にまた hidden の Phase | 再び閉じる | 閉じない（解除後の状態のまま）。**再び隠す手段が消える**（確認 3 で廃止と確認済み） | **+** |
| R9 | base hidden で解除なし | 閉じる | 同じ | なし |
| R10 | Codex スコープの履歴（再公開後に過去の hidden Phase の label・summary を整形） | 出る（調査 A §2） | 出ない | **−** |
| R11 | 不明な値の Phase | hidden と同じ扱い | 同じ（飛ばす） | なし |
| R12 | 解除時の累積本文（DR-MP4-48c／49c：hidden 期間の上書きを含みうる） | 含む | hidden の Phase の分は含めない（NULL mode の Phase の上書きは含む） | **−** |

MCP（調査 C。#1347 の DR-MCP-4 を含む）：
- 今は「広く隠す」（base または**どれかの** Phase が hidden なら一覧・検索・関連・子・名前指定・件数・年表から除く。id 指定の取得・更新は base のみ）。新しい規則では、これらが base だけの判定（`CODEX_BASE_VISIBLE`）になる。
- `get_codex_entry` の `phases[]`：hidden（と不明）の行は今も除く。**NULL override の行**は、今は「同じ項目に hidden の Phase があれば落とす」（DR-MP4-45a／j、確認済み）が、新しい規則では返る（飛ばす規則と整合。起案者の読み）。
- base hidden で公開 Phase があっても、MCP の id 指定は「見つからない」のまま（場面が無いので解除を判定できない。厳しい側を保つ。問われていない点）。
- `get_writing_context` は今も Phase を読まず base だけ返すので、新しい規則の下でそのまま成り立つ（①b は不要）。

## 4. 具体例（場面は読む順に S1〜S5）

**例 1（典型）**：項目「黒衣の騎士」、base は mentioned、summary「黒衣の騎士。素性は不明」。Phase P1：起点 S3、label「正体判明」、mode hidden、summary「正体は王弟アルト」。

| 文脈 | 今 | 新 |
|---|---|---|
| S1・S2 の AI | base の summary | 同じ |
| S3・S4 の AI | 項目ごと出ない（AI は騎士を知らない） | base の summary「黒衣の騎士。素性は不明」。P1 の label・summary は出ない |
| 場面なし（アプリ内の一覧・検索、MCP の一覧・id 指定） | 出ない | base の summary |
| Codex スコープ（latest） | 出ない | base の summary |

**例 2（hidden の後の Phase）**：例 1 に、P2：起点 S5、mode は NULL、summary「王弟アルトとして玉座を奪った」。
S3・S4：今は出ない／新は base。S5：今は出ない（P2 の NULL mode は hidden を継承）／新は **P2 の summary**。→ **作者は、hidden の Phase の後ろに置いた mode が空の Phase の内容が AI に出ることに注意**（§5 の危険 3）。

**例 3（base hidden と解除、再 hidden。確認 3 で廃止と確認済み）**：項目「王弟アルト」、base hidden。P1：S2、mode always、summary「騎士団を率いる王弟」。P2：S4、mode hidden、summary「黒衣の騎士の正体」。
S1：出ない（同じ）。S2・S3：P1 の状態（同じ）。S4・S5：今は**また出なくなる**／新は P1 の状態のまま（P2 の内容は出ない）。→ 「S4 以降はまた隠す」ができなくなる。

**例 4（起点を失った hidden Phase。確認 7）**：P1 が hidden で、起点の場面を削除した。今：全場面・場面なしで項目ごと閉じ、画面に「この Codex は AI に渡りません」の警告。新：項目は出る（P1 の内容だけ出ない）。警告は廃止する。

**例 5（内容は隠し、mode は always にしたい。確認 5）**：S3 から項目を常に出したいが、その Phase の内容は隠したい。今の欄は「この Phase 以降の mode」なので、hidden にするとその Phase は mode を決められない（新しい規則では飛ばされる）。always にしたいなら、内容を持たない別の公開 Phase を使う。

**例 6（厳しくなる側）**：base hidden、P1（S2、hidden、summary「秘密」）、P2（S4、always）。Codex スコープ（latest）：今は項目が出て、履歴に P1 の label・summary も出る。新は P1 が出ない（R10）。

## 5. ネタバレの観点と v2.0.10 との差

**今も、base が公開の項目は、どの場面でも**名前・別名・base の summary・base の詳細欄・タグ・親子が AI に出る（base には位置の制限がない）。新しい規則で**新しく出る**のは、§3 の `+` の行だけ：hidden の Phase の起点以降の場面（R5・R6・R7）、起点を失った場合（R2）、場面が分からない文脈（R3）。いずれも出るのは「hidden でない部分」（base と公開 Phase）で、hidden の Phase の内容（label・summary・content・mode・詳細欄）は出ない。

**残る危険は 3 つ**（新しい規則に固有。起案者の読み）：
1. 項目の base が秘密を含んでいると、hidden の Phase に隠したつもりでも base から出る。作者が「秘密は hidden の Phase に、base には公開してよい内容だけ」を守る前提になる（問 68 の選択肢 3 が示した「ネタバレの恐れ」）。
2. **古い状態が出る**（整合性）：hidden の Phase が「死亡」を記していると、S4 以降も AI は「生きている」状態の項目を見る。AI が矛盾した文を書きうる（秘密の漏れではない）。印を付けて見せる案は、問 69 の確認 2 で採らないと決まった。
3. **既存データで、hidden の Phase の後ろの mode が空の Phase の内容が出る**（R6）。今は hidden を継承して項目ごと閉じるので、作者は「どうせ見えない」前提でその Phase に内容を書いている可能性がある。更新（案 A）で、それが S5 以降の AI に出る。影響を受ける項目の一覧は作らない（案 A の選択。問 69）。リリースノートで、「hidden の Phase を持つ項目の、base と、その後ろの mode が空の Phase の内容が AI に出る」を作者に伝える（統合）。

**v2.0.10 との差**（詳細は DR-PHC-10）：
- 本体：v2.0.10 は、hidden の Phase を畳み込みの mode として扱い、hidden に着いたら項目全体を閉じる（`phaseResolver.ts` の `contextModeOverride` の上書き、`codexVisibilityPolicy.ts`「hidden は全 trigger で閉じる」）。場面なし・読む順に無い・起点喪失の扱い（DR-MP4-41・46）は日付から v2.0.10（2026-08-01）の後に足されたもので、**v2.0.10 のコードでの扱いは未読**。新しい規則は、場面が分かる文脈では v2.0.10 より緩い（R5〜R8）。
- MCP：v2.0.10 は `get_codex_entry` が**全 Phase の行**（hidden の Phase の content_override を含む）を返し（`db.rs` の `FROM codex_entry_phases WHERE entry_id = ?1`、確認済み）、一覧は base だけで判定していた。新しい規則では hidden の Phase の行を返さず（DR-MP4-45。今の master ですでに）、一覧は base だけで判定する。→ 一覧は v2.0.10 と同じ、`phases[]` は v2.0.10 より狭い。
- Codex スコープの履歴：過去の hidden の Phase の label・summary・解除時の累積本文が出なくなる（R10・R12）。これは今の master も同じ。

## 6. 影響する文書・契約・経路（調査 A・B・C から。行は `007ad071b`）

| 区分 | 変える／確かめるもの |
|---|---|
| 本体の規則（TS） | `codexAiVisibility.ts`（`decideCodexAiVisibility`・`listEntryIdsClosedForAi`・`listOrphanedHidingPhases`・`closeResolvedCodexForUnresolvableScene`）、`phaseResolver.ts`（`applyPhase`）、`codexVisibilityPolicy.ts`、core の `codexVisibility.ts`・`codexTools.ts`・`codexEntryTools.ts`・`codexReaders.ts`・`readInputs.ts`、`mastraRead/ports.ts` |
| 「どれかの Phase で hidden」を使う経路 | 地図の種（`aiBranchContext.ts`・`codexHiddenAnyPhase.ts`）、読み推定（`codexYomi.ts`）、候補評価（`candidateJudgment.ts`）、影響確認（DR-MP4-44 の `no-candidates`）、整合性チェック、ビート、インライン AI、伏線 |
| チャットの文脈 | `sceneContextSource.ts`、`nonSceneContextSource.ts`（履歴＝R10）、`codexReadContext.ts` |
| UI の文言と画面 | `PhaseDialog.tsx`（「hidden はどの経路でも AI に渡りません」）、`OrphanedHidingPhaseNotice.tsx`・`DetailsTab.tsx:789`・`TimelineTab.tsx`・`ContextBar.tsx`（起点喪失の警告＝廃止。確認 7）、`ja.json` ほか |
| MCP と DB（Rust） | `grimodex-mcp/src/db.rs`（`CODEX_VISIBLE_WITHOUT_SCENE`・`chronicle_hidden_codex_ids`・`get_codex_entry_full` の Phase 行）、`tools/codex.rs`・`tools/chronicle.rs`、`grimodex-db/src/agent_writes.rs`（`codex_entry_hidden_for_surface_sql`。surface で規則が分かれる。アプリ内の Agent の年表の書き込みが使う） |
| 本体の同種の穴（確認 6） | アプリ内 Agent の `get_codex_entry` が `codex_reference` の詳細値の参照先を可視性判定していない（MCP の H7 と同じ種類）。`list_codex_tags` の使用件数に項目の可視性が無い（MCP の H1 と同じ種類）。調査 A §3 |
| 確認済みの契約・決定 | ADR 013（J2・J4 と、行 60・66・124・176・192・429〜443）、DR-MP4-39b/d・41a/42・43・44・45a/j・46・48c/49c、DR-SRX-33/39・確認 149・152、DR-CJH-2、DR-CPL-1/2・確認 82、年表の確認 109・127・154・155、11-05 の NIR 抽出の確認（Phase・ネタバレ防止を引き継ぐ）、問 63 Q3・問 66（広く隠す）・DR-MCP-4。**置き換える項の確定は、各 PR（P-5）が各 DR を読み直して注記する**（DR-PHC-9） |
| 文書 | `CONTEXT_INJECTION.md`（66・114・116）、`SPEC.md:1100`、旧実装計画（`2026-07-11-chat-context-pipeline-refactor.md`） |
| Gold・評価・digest | 調査 B：今回の方針だけで Gold・閾値・manifest を変える根拠は見つからなかった（推測）。直接の固定は回帰試験（`codexAiVisibility.test.ts`・`codexTools.test.ts`・`mastraReadParity.pipeline.spec.ts`）と golden（`legacyReadGolden/search_codex.golden.txt`・`codexReadCalls`）。A3 は今回変えない（確認 4）ので G-07・K2/5 には当たらない |

## 7. 試験と parity の方針

- **共通 fixture**（新規。例：`phase-hidden-scope-cases.json`。**P-2 が作り、P-4 が読む**）：項目の base mode、Phase の列（起点・mode・summary）、場面（あり／なし／読む順に無い）を入力に、「見える項目」と「その summary」を期待値にする。TS（`decideCodexAiVisibility`）と Rust（MCP の `get_codex_entry_full`・一覧）の両方が読む。MCP は場面を持たないので、場面なしの行と Phase 行の絞り込みを比べる。置き場は P-2 と P-4 で合わせる（既存の `phase-cases.json`〔grimodex-db の下で TS が読む〕の作法に倣う案）。
- 今の parity（`phase-cases.json`／`nir1PhaseParity.test.ts`）が通るのは位置の解決（`resolveApplicablePhases`）で、畳み込み（`applyPhase`）ではない。**畳み込みの変更は、この parity に当たらない**。`resolveApplicablePhases` は変えない。
- 各行 R1〜R12 に 1 件ずつ。例 1〜6 は試験の名前にする。
- 実 Chromium：警告の廃止・文言変更（`OrphanedHidingPhaseNotice.browser.test.tsx`）。pipeline：`mastraReadParity.pipeline.spec.ts` の期待を R5・R6 に合わせる。
- 同種の穴（確認 6）：`codex_reference` の参照先が hidden のとき値を返さない試験、タグの使用件数が hidden を数えない試験（MCP の H7・H1 の試験が見本）。
- 年表の書き込みのガード（問 67。PR ③の先頭）は共通条件（`CODEX_VISIBLE_WITHOUT_SCENE`）を読むので、P-4 で条件が base だけになると自動で追従する。P-4 でそのガードの試験の期待を更新する。

## 8. 作業量と PR の分け方

案 A（全作品を一括で読み替え）なので、設定・migration・設定 UI の PR（draft の P-1）は**要らない**。代わりに、P-2・P-3・P-4 を**同じ版**で出す必要がある。担当は統合の割り当て（問 69 の後）。

| PR | 内容 | 担当 | 規模 |
|---|---|---|---|
| 本 PR（docs） | この設計と判断の記録（DR-PHC） | Pub-G Gap | 小 |
| P-2 | 本体の規則（§2）と**共通 fixture**、core と renderer の経路 | Mastra | 大 |
| P-2c | 本体の同種の穴（確認 6）。守りが厳しくなる側なので、P-2 を待たず先に出せる | Mastra（空きが無ければ Gap） | 小 |
| P-3 | 「どれかの Phase で hidden」を使う経路（地図の種・読み・候補評価・影響確認・整合性・ビート・伏線）と UI 文言、起点喪失の警告の廃止 | Mastra | 中 |
| P-4 | MCP（広く隠す→ base だけの判定。Phase 行の NULL override）、`agent_writes.rs` の判定、fixture を読む試験 | Pub-G Gap | 中 |
| P-5 | ADR 013・DR の注記・`CONTEXT_INJECTION.md`・`SPEC.md` | Pub-G Gap | 小 |
| リリースノート | 「更新で、hidden の Phase を持つ項目の見え方が変わる」ほか | 統合 | 小 |
| 別 lane | NIR-1 の A3（今の厳しい規則のまま。Gold・開示の確認と合わせて別に決める） | — | — |

**順序**（DR-PHC-8）：P-2c は先でよい。**P-2・P-3（本体）→ P-4（MCP）**の順で merge する。どの master の commit でも「MCP が本体より緩い」状態を作らない（本体が緩くなる側が先、MCP が後）。P-4 は P-2 の fixture が master にあることが前提。PR ③（MCP の拒否を外す）は P-4 を待たず、②の後に出す（暫定の厳しい規則は P-4 まで安全側）。**版**：P-2・P-3・P-4 は同じ版に入れる（リリースの前に、統合が 3 本の merge を確かめる）。

#1347（MCP の準備 PR）と ②・③ との関係：②・③は今の「広く隠す」（厳しい側）のまま進める。P-4 までは、MCP が本体より厳しい期間が続く（安全側）。

## 9. 利用者への確認の結果と、残る点

問 69（contracts `0cb276529`、2026-12-02 22:08 回答）で、draft の 7 点は次のとおり決まった。

| 確認 | 答え |
|---|---|
| 1 既存データ | **全作品を一括で読み替える**（推奨〔作品ごとの設定〕とは違う。更新だけで既存の項目の base と公開 Phase が AI に出る点は、問いの文で明記して伺った）。作品ごとの設定は作らない |
| 2 最新の Phase が hidden のときの見せ方 | 直前の公開状態を見せる、印なし |
| 3 「この場面以降、また隠す」 | 廃止してよい |
| 4 NIR-1 の A3 | 今の厳しい規則のまま（別 lane で決める） |
| 5 内容は隠し、mode は always | 書けなくてよい |
| 6 本体の同種の穴 | 同じ作業で直す（厳しくなる側） |
| 7 起点を失った hidden の Phase の警告 UI | 廃止 |

**残る点**（利用者の確認の範囲外。実装の PR で扱う。必要なら統合を通して伺う）：
- §2 の 2〜5 の条文の細部、MCP の NULL override の行が返ること、base hidden で公開 Phase があるときの MCP の id 指定が「見つからない」のままであること（起案者の読み）。共通 fixture（P-2）と P-4 の試験で固定する。
- リリースの版の組み合わせ（P-2・P-3・P-4 を同じ版）の確認は統合が持つ。版の作成と公開・リリースノートの文面は、問 71 の範囲外で、別に伺う。
- 本体の同種の穴の PR（P-2c）の担当は、統合の割り当て待ち。

## 10. 確認できなかったこと

- 調査は静的（commit `007ad071b`）。試験の実行、AI へ実際に送られる内容の確認はしていない。
- v2.0.10 の本体の、場面なし・読む順に無い場面・起点喪失の扱い（コードは未読。§5）。
- `ja.json` 以外の locale、`src/help/`・リリースノートの草案の Phase 説明（調査 B：README・help・RELEASE_NOTES に Phase 固有の説明は見つからなかった）。
- TS の最終の可視性と Rust の最終の可視性を突き合わせる試験は今は無い（Phase の適用可否と軸だけ）。共通 fixture を新設する。
- 「hidden の Phase を飛ばす」ことが、地図・読み推定・影響確認など各経路の既存の試験をいくつ変えるかの正確な件数。実装の前に、各 PR で数える。
- 既存の作品で、hidden の Phase を持つ項目がどれだけあるか（利用者のデータにあり、ここからは数えられない）。
