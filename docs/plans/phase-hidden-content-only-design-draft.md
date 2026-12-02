# Phase の hidden を「その Phase の内容だけ隠す」規則に直す設計（draft）

状態：**draft**（利用者の確認前。起案者の読みを含む。承認ではない）。2026-12-02 起案（Pub-G Gap。統合の依頼）。
対象：アプリ本体（アプリ内の AI）と外部向けの MCP の両方。NIR-1 の A3 は §9 の確認の行で別に扱う。

## 0. 要約

- 利用者は 2026-12-02 に「Phase を hidden にしたら、その Phase の内容だけを AI に出さず、項目（基本設定と hidden でない Phase）は AI に出す」を選び、「本体側の実装も直したい」と付けた（問 68。contracts `04be2af49`。確認の範囲は方針まで）。
- 案：**hidden（または不明値）の Phase を、畳み込みの前に列から取り除く**。その Phase の label・summary・content・mode・詳細欄の上書きは、どの経路でも AI に出ない。項目が見えるかは、base の mode と、hidden でない Phase が解決する mode だけで決まる。
- これは**守りを弱める変更**（§3）。特に、既存データの hidden の Phase は、今は「その場面以降、項目全体を隠す」の意味で保存されている。**更新だけで、既存の項目の base と公開 Phase が AI に出うる**。最初に決めること（§9 確認 1）。
- 推奨：プロジェクトごとの設定で切り替える（既存プロジェクトは作者が確認するまで旧い意味のまま）。本体と MCP が同じ設定を読むので、「MCP だけ先に緩い期間」が構造上生じない。代償は、規則が 2 つ並ぶこと。
- 厳しくなる側もある（§3 R10：Codex スコープの履歴が、過去の hidden Phase の要約を出していた）。

## 1. 出典と確認の状態

| 区分 | 内容 |
|---|---|
| 確認済み（利用者） | 問 68（contracts `04be2af49`）：方針（Phase の内容だけ隠し、項目は返す。本体も直す）。問 67（`2bf2c8a79`）：送出の窓は許容、年表の書き込みは MCP 側で拒む。問 62〜66（`82745363f`・`d42f499b6`・`3f4e0781b`・`bb112e264`・`0691cdb1b`）：MCP を開ける・広く隠す・契約。 |
| 確認の範囲外 | 具体の規則、本体と MCP の実装、既存データの扱い、NIR-1 の扱い、版の作成と公開。 |
| 調査（read-only、commit `007ad071b`。静的。試験は未実行） | `fusion-eval-data/codex-jobs/phase-hidden-survey-a-ts.out.md`（本体 TS）、`-b-docs.out.md`（文書・契約・評価）、`-c-rust.out.md`（Rust）。**B は `007ad071b` を読んだので、#1347 の DR-MCP と問 63〜68 は見ていない**（contracts の原文と #1347 の記録で補った）。他言語の locale（ja 以外）は未調査。 |
| 起案者の読み | 本文の「案」「推奨」「§3 の評価」。確認 1〜7 で伺う。 |

## 2. 新しい規則（案）

1. **hidden の Phase は存在しないものとして畳む**。`resolveCodexState`（`phaseResolver.ts` の `applyPhase`）で、`context_mode_override` が hidden または不明値の Phase を適用しない。summary・content・mode・詳細欄の上書き・`activePhaseLabel`・`appliedPhaseIds` のどれにも寄与しない。後続の NULL の Phase は、飛ばした Phase ではなく、その前の公開状態から継承する。
2. **hidden の Phase は位置を要しない**。起点が NULL でも読む順に無くても、飛ばすだけで済む（今の「起点を失った hidden Phase は全場面で項目を閉じる」〔DR-MP4-46〕は不要になる）。
3. 項目の可否は、base の mode（hidden または不明値なら閉じる）と、**hidden でない** Phase が解決した mode で決まる。base hidden の項目を公開 mode の Phase が解除する仕組みは今のまま。
4. 場面が分からない文脈（場面なし・読む順に無い場面）：base が hidden なら閉じる。そうでなければ項目を返し、Phase は適用しない（Codex スコープの `latest` は hidden でない全 Phase を適用）。今の「hidden の Phase を持つ項目を全部隠す」（DR-MP4-41）は不要になる。
5. 変えないもの：解決モードが不明のとき全て閉じる（infrastructure の失敗は閉じる側）。base が不明値の項目は閉じる。Phase の位置の解決（`resolveApplicablePhases`。読む順・作中順・`auto`）。`suppress` の扱い。
6. 印は付けない（hidden の Phase が存在することを AI に示さない。MCP の DR-MP4-45 の「外した印は付けない」と同じ）。**確認 3 で伺う**。

## 3. 新旧の突き合わせ（本体の規則表〔調査 A §1〕の行ごと）

読む順の軸。`+` は新しく AI に出る側（守りが弱まる）、`−` は新しく出なくなる側（強まる）。

| 行 | 条件 | 今（旧） | 案（新） | 差 |
|---|---|---|---|---|
| R1 | 解決モードが不明 | 全て閉じる | 同じ | なし |
| R2 | 起点が NULL／読む順に無い hidden Phase | 場面を問わず項目全体を閉じる（DR-MP4-46）。画面に警告 | 項目は出る。その Phase の内容だけ出ない。警告は不要 | **+** |
| R3 | 場面なし／読む順に無い場面、base 公開、hidden の Phase を持つ | 項目全体を閉じる（DR-MP4-41） | base の summary を返す（Phase は適用しない） | **+** |
| R4 | 場面あり、hidden Phase の起点が現在より後ろ | 未適用。base の文 | 同じ | なし |
| R5 | 場面あり、hidden Phase の起点が現在と同じか前（最新の適用 Phase が hidden） | 項目全体を閉じる | その Phase を飛ばし、**直前の公開状態**（base または前の公開 Phase の累積）を返す | **+** |
| R6 | hidden の後に mode NULL の Phase | hidden を継承して閉じたまま | 前の公開状態から継承（その Phase の summary があれば出る） | **+** |
| R7 | hidden の後に公開 mode の Phase | 再び出る（released） | 最初から出ている | **+**（hidden 期間の分） |
| R8 | base hidden、公開 mode の Phase で解除、その後にまた hidden の Phase | 再び閉じる | 閉じない（解除後の状態のまま）。**再び隠す手段が消える** | **+** |
| R9 | base hidden で解除なし | 閉じる | 同じ | なし |
| R10 | Codex スコープの履歴（再公開後に過去の hidden Phase の label・summary を整形） | 出る（調査 A §2） | 出ない | **−** |
| R11 | 不明な値の Phase | hidden と同じ扱い | 同じ（飛ばす） | なし |
| R12 | 解除時の累積本文（DR-MP4-48c／49c：hidden 期間の上書きを含みうる） | 含む | hidden の Phase の分は含めない（NULL mode の Phase の上書きは含む） | **−** |

MCP（調査 C。#1347 の DR-MCP-4 を含む）：
- 今は「広く隠す」（base または**どれかの** Phase が hidden なら一覧・検索・関連・子・名前指定・件数・年表から除く。id 指定の取得・更新は base のみ）。案では、これらが base だけの判定（`CODEX_BASE_VISIBLE`）になる。
- `get_codex_entry` の `phases[]`：hidden（と不明）の行は今も除く。**NULL override の行**は、今は「同じ項目に hidden の Phase があれば落とす」（DR-MP4-45a／j、確認済み）が、案では返る（飛ばす規則と整合）。
- base hidden で公開 Phase があっても、MCP の id 指定は「見つからない」のまま（場面が無いので解除を判定できない。厳しい側を保つ）。
- `get_writing_context` は今も Phase を読まず base だけ返すので、案の下でそのまま成り立つ（①b は不要になる）。

## 4. 具体例（場面は読む順に S1〜S5）

**例 1（典型）**：項目「黒衣の騎士」、base は mentioned、summary「黒衣の騎士。素性は不明」。Phase P1：起点 S3、label「正体判明」、mode hidden、summary「正体は王弟アルト」。

| 文脈 | 今 | 案 |
|---|---|---|
| S1・S2 の AI | base の summary | 同じ |
| S3・S4 の AI | 項目ごと出ない（AI は騎士を知らない） | base の summary「黒衣の騎士。素性は不明」。P1 の label・summary は出ない |
| 場面なし（アプリ内の一覧・検索、MCP の一覧・id 指定） | 出ない | base の summary |
| Codex スコープ（latest） | 出ない | base の summary |

**例 2（hidden の後の公開 Phase）**：例 1 に、P2：起点 S5、mode は NULL、summary「王弟アルトとして玉座を奪った」。
S3・S4：今は出ない／案は base。S5：今は出ない（P2 の NULL mode は hidden を継承）／案は **P2 の summary**。

**例 3（base hidden と解除、再 hidden）**：項目「王弟アルト」、base hidden。P1：S2、mode always、summary「騎士団を率いる王弟」。P2：S4、mode hidden、summary「黒衣の騎士の正体」。
S1：出ない（同じ）。S2・S3：P1 の状態（同じ）。S4・S5：今は**また出なくなる**／案は P1 の状態のまま（P2 の内容は出ない）。→ 「S4 以降はまた隠す」ができなくなる（確認 3）。

**例 4（起点を失った hidden Phase）**：P1 が hidden で、起点の場面を削除した。今：全場面・場面なしで項目ごと閉じ、画面に「この Codex は AI に渡りません」の警告。案：項目は出る（P1 の内容だけ出ない）。警告の文言は直すか廃止する。

**例 5（内容は隠し、mode は always にしたい）**：S3 から項目を常に出したいが、その Phase の内容は隠したい。今の欄は「この Phase 以降の mode」なので、hidden にするとその Phase は mode を決められない（案では飛ばされる）。always にしたいなら、内容を持たない別の公開 Phase が要る。欄を分ける案は確認 5。

**例 6（厳しくなる側）**：base hidden、P1（S2、hidden、summary「秘密」）、P2（S4、always）。Codex スコープ（latest）：今は項目が出て、履歴に P1 の label・summary も出る。案は P1 が出ない。

## 5. ネタバレの観点（Phase の前に出る範囲）

- 今も、base が公開の項目は、**どの場面でも**名前・別名・base の summary・base の詳細欄・タグ・親子が AI に出る（base には位置の制限がない）。案で新しく出るのは、§3 の `+` の行だけ：**hidden の Phase の起点以降の場面**（R5・R6・R7）、**起点を失った場合**（R2）、**場面が分からない文脈**（R3）。
- いずれも出るのは「hidden でない部分」（base と公開 Phase）で、hidden の Phase の内容（label・summary・content・mode・詳細欄）は出ない。
- **残る危険は 2 つ**（案に固有）：
  1. 項目の base が秘密を含んでいると、hidden の Phase に隠したつもりでも base から出る。作者が「秘密は hidden の Phase に、base には公開してよい内容だけ」を守る前提になる（問 68 の選択肢 3 が示した「ネタバレの恐れ」）。
  2. **古い状態が出る**（整合性）：hidden の Phase が「死亡」を記していると、S4 以降も AI は「生きている」状態の項目を見る。AI が矛盾した文を書きうる（秘密の漏れではない）。印を付けて見せる案は確認 3。
- 反対に、今の規則にあった漏れが 1 つ塞がる（R10）。

## 6. 影響する文書・契約・経路（調査 A・B・C から。行は `007ad071b`）

| 区分 | 変える／確かめるもの |
|---|---|
| 本体の規則（TS） | `codexAiVisibility.ts`（`decideCodexAiVisibility`・`listEntryIdsClosedForAi`・`listOrphanedHidingPhases`・`closeResolvedCodexForUnresolvableScene`）、`phaseResolver.ts`（`applyPhase`）、`codexVisibilityPolicy.ts`、core の `codexVisibility.ts`・`codexTools.ts`・`codexEntryTools.ts`・`codexReaders.ts`・`readInputs.ts`、`mastraRead/ports.ts` |
| 「どれかの Phase で hidden」を使う経路 | 地図の種（`aiBranchContext.ts`・`codexHiddenAnyPhase.ts`）、読み推定（`codexYomi.ts`）、候補評価（`candidateJudgment.ts`）、影響確認（DR-MP4-44 の `no-candidates`）、整合性チェック、ビート、インライン AI、伏線 |
| チャットの文脈 | `sceneContextSource.ts`、`nonSceneContextSource.ts`（履歴＝R10）、`codexReadContext.ts` |
| UI の文言と画面 | `PhaseDialog.tsx`（「hidden はどの経路でも AI に渡りません」）、`OrphanedHidingPhaseNotice.tsx`・`DetailsTab.tsx:789`・`TimelineTab.tsx`・`ContextBar.tsx`（起点喪失の警告）、`ja.json` ほか |
| MCP と DB（Rust） | `grimodex-mcp/src/db.rs`（`CODEX_VISIBLE_WITHOUT_SCENE`・`chronicle_hidden_codex_ids`・`get_codex_entry_full` の Phase 行）、`tools/codex.rs`・`tools/chronicle.rs`、`grimodex-db/src/agent_writes.rs`（`codex_entry_hidden_for_surface_sql`。surface で規則が分かれる） |
| 確認済みの契約・決定 | ADR 013（J2・J4 と、行 60・66・124・176・192・429〜443）、DR-MP4-39b/d・41a/42・43・44・45a/j・46・48c/49c、DR-SRX-33/39・確認 149・152、DR-CJH-2、DR-CPL-1/2・確認 82、年表の確認 109・127・154・155、11-05 の NIR 抽出の確認（Phase・ネタバレ防止を引き継ぐ）、問 63 Q3・問 66（広く隠す）・DR-MCP-4 |
| 文書 | `CONTEXT_INJECTION.md`（66・114・116）、`SPEC.md:1100`、旧実装計画（`2026-07-11-chat-context-pipeline-refactor.md`） |
| Gold・評価・digest | 調査 B：今回の方針だけで Gold・閾値・manifest を変える根拠は見つからなかった（推測）。直接の固定は回帰試験（`codexAiVisibility.test.ts`・`codexTools.test.ts`・`mastraReadParity.pipeline.spec.ts`）と golden（`legacyReadGolden/search_codex.golden.txt`・`codexReadCalls`）。A3 を変える場合は G-07・K2/5 に当たりうる（§9 確認 4） |

## 7. 試験と parity の方針

- **共通 fixture**（新規。例：`phase-hidden-scope-cases.json`）：項目の base mode、Phase の列（起点・mode・summary）、場面（あり／なし／読む順に無い）、設定（旧／新）を入力に、「見える項目」と「その summary」を期待値にする。TS（`decideCodexAiVisibility`）と Rust（MCP の `get_codex_entry_full`・一覧）の両方が読む。MCP は場面を持たないので、場面なしの行と Phase 行の絞り込みを比べる。
- 今の parity（`phase-cases.json`／`nir1PhaseParity.test.ts`）が通るのは位置の解決（`resolveApplicablePhases`）で、畳み込み（`applyPhase`）ではない。**畳み込みの変更は、この parity に当たらない**。ただし `resolveApplicablePhases` を変えるなら TS と Rust（A3）の両方を直す。案は変えない。
- 各行 R1〜R12 に 1 件ずつ。例 1〜6 は試験の名前にする。
- 実 Chromium：警告の廃止・文言変更（`OrphanedHidingPhaseNotice.browser.test.tsx`）。pipeline：`mastraReadParity.pipeline.spec.ts` の期待を R5・R6 に合わせる。
- 既存データの設定（案 2）：旧→新の切替で、一覧が変わることの試験。

## 8. 作業量と PR の分け方

案 2（プロジェクトの設定）で、各 PR が独立に merge できる（既定は旧い規則のまま）。

| PR | 内容 | 規模 |
|---|---|---|
| P-1 | `projects.phase_hidden_scope`（`entry-from-here`＝旧／`content-only`＝新）、migration（既存は旧）、設定 UI（切替の前に、影響を受ける項目の一覧）、IPC の契約 | 中 |
| P-2 | 本体の規則（§2。設定が新のときだけ）と共通 fixture、core と renderer の経路 | 大 |
| P-3 | 「どれかの Phase で hidden」を使う経路（地図の種・読み・候補評価・影響確認・整合性・ビート・伏線）と UI 文言 | 中 |
| P-4 | MCP（設定が新のとき base だけの判定。#1347 の「広く隠す」は旧のまま）、年表のガード（`agent_writes.rs`）、試験 | 中 |
| P-5 | ADR・DR・`CONTEXT_INJECTION.md`・`SPEC.md`・リリースノート | 小 |
| 別 lane | NIR-1 の A3（確認 4 の答えまで触らない） | — |

案 1（全プロジェクトを読み替え）では P-1 が要らず、小さい。ただし P-2〜P-4 を**同じ版**で出す必要があり、既存データが更新で変わる。

本体の同種の穴（調査 A §3）も同じ作業で直せる（確認 6）：アプリ内 Agent の `get_codex_entry` は `codex_reference` の詳細値の参照先を可視性判定していない（MCP の H7 と同じ種類）。`list_codex_tags` の使用件数に項目の可視性が無い（H1 と同じ種類）。

#1347（MCP の準備 PR）と ②・③ との関係：②・③は今の「広く隠す」（厳しい側）のまま進める。案 2 では、旧のプロジェクトでは #1347 の規則がそのまま残る。

## 9. 利用者に伺う点（行の確認の形、短く）

1. **既存データ（最初に決める）**：今の hidden の Phase は「その場面以降、項目全体を隠す」で保存されている。（A）全プロジェクトを新しい意味に読み替える：更新だけで、hidden の Phase を持つ項目の base と公開 Phase が AI に出る。（B・推奨）プロジェクトごとの設定。既存は作者が切り替えるまで旧い意味のまま、新規は新しい意味。切替の前に影響を受ける項目を一覧する。（C）hidden を 2 種の値に分ける：CHECK 制約の変更（表の再作成）と UI の選択肢が増え、問 68 の「hidden を内容だけに」とは別物になる。
2. **最新の Phase が hidden のときの見せ方**：（推奨）直前の公開状態（hidden の Phase を飛ばす。印なし）／基本設定だけ見せる（公開 Phase の上書きも出さない）／印を付けて見せる（「非公開の変更あり」。存在が AI に分かる）。
3. **「この場面以降、また隠す」（例 3）の扱い**：廃止してよいか。残すなら、別の値か欄が要る（確認 1 の C か、Phase に別の印を足す）。
4. **NIR-1 の A3**：今は有効 mode が公開でなければ Revision 全体を開示不可にする（IR・Graph・Related Scenes）。11-05 の確認は「観測の開示は Codex の Phase・ネタバレ防止を引き継ぐ」。（推奨）A3 は今の厳しい規則のまま（別 lane で、Gold・開示の確認と合わせて決める）／同じ規則に直す。
5. **内容は隠し、mode は always にしたい（例 5）**：書けなくてよいか（推奨）／mode を別欄にする（schema の変更）。
6. **本体の同種の穴**（`codex_reference` の詳細値・タグの件数）を同じ作業で直すか（厳しくなる側。推奨：直す）。
7. **起点を失った hidden Phase の警告 UI**：廃止（推奨。新しい意味では項目は出る）／「内容は AI に出ません」と文言を直して残す。

## 10. 確認できなかったこと

- 調査は静的（commit `007ad071b`）。試験の実行、AI へ実際に送られる内容の確認はしていない。
- `ja.json` 以外の locale、`src/help/`・リリースノートの草案の Phase 説明（調査 B：README・help・RELEASE_NOTES に Phase 固有の説明は見つからなかった）。
- TS の最終の可視性と Rust の最終の可視性を突き合わせる試験は今は無い（Phase の適用可否と軸だけ）。案は共通 fixture を新設する。
- 「新規規則で hidden の Phase を飛ばす」ことが、地図・読み推定・影響確認など各経路の既存の試験をいくつ変えるかの正確な件数。実装の前に、各 PR で数える。
