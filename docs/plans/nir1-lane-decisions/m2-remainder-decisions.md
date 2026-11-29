# M2-D1 の残り（移行の証跡と Retrieval への参加）— 判断の記録（DR-M2R）

この文書は、M2-D1 の残り 2 項目の判断と信頼境界を残す。この版は docs だけで、製品のコード・データ・送信は変えない。
委任の根拠は、ユーザーの決定（contracts `user-confirmation-2026-11-24-m4-pullforward.md`。M2 の残りを別のセッションの担当にしたのは追記 13）：
M4 と同じ範囲で技術判断を任され、新しい契約・authority、保存範囲の拡大、AI への新しい送信、閾値の緩和、公開、製品の認可の削除、
feature-private な要約や Freshness の store の削除は個別に伺う。

## 出所

| 項目           | 内容                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------- |
| 設計           | [M2-D1 の残りの起案](../m2-d1-remainder-design-draft.md)                                 |
| 調査           | read-only、基点は origin/master `ada7d3527`（2026-11-26）。根拠の file:line は起案の §1  |
| ユーザーの確認 | M2 の残りを別のセッションの担当にすること（contracts の追記 13）だけ。下の判断は確認の前 |
| 実装           | なし                                                                                     |

## 判断

- **DR-M2R-1（M2-D1 で消すもの）**：消す候補は 0 件。Codex の要約（`codex_entries.summary`）は作者が書く正本で、共通の層から導出できない。FTS・embedding・言及の索引は共通の Freshness と対象が違い、重複でない。`staleBind` は共有の台帳から作る表示の状態。feature を横断する旧い dependency の store（`narrative_projection_dependencies`）は、Codex 専用でなく片付けが Gate C2 の cutover の範囲なので、M2-D1 の候補に数えない。「移行の証跡」は M2-D1 では「対象なし」とし、完了の印は付けない。
- **DR-M2R-2（消す前の証跡の規則、全 wave 共通）**：(1) データの種類ごとに中身を集合か digest で比べる（件数だけでは足りない）。(2) 古い store を読む製品の経路が 0 件になったことを、静的な走査と試験で示す。(3) 公開版の workspace と保存済みの Artifact が収束するまで互換 adapter を残す。公開版の fixture に行を足すことは「互換 adapter」の証跡として分けて書く。(4) 消すこと自体はユーザーに伺う。D2〜D4 の起案（M4）はこの規則を参照する。
- **DR-M2R-3（Retrieval への参加の今の形）**：承認済みの typed ER は、NIR-1 の Graph の index（#596）を通じて Related Scenes の Graph の経路にだけ参加する。#1108 より前からあり、同一性の宣言には依らない。経路は `NIR1_GRAPH_UI_ENABLED`／`PRODUCT_GRAPH_PUBLISHED` で閉じ、PUB-G で開く。M2-D1 の実装とは数えない。
- **DR-M2R-4（この版で新しい経路を足すか）**：検索結果の印（案 A）は、新しい契約が要るのに役に立つ根拠が無いので見送る。Related Scenes の Graph の経路（案 C）は現状のまま。Chat の候補の並べ替え（案 B）は、ユーザーの回答「案 B も検討する」（contracts の追記 15）を受けて起案の §3.4 で検討した。起案者の勧めは B1（選び終えた後の並べ替えだけ、旗を閉じて入れて測る）。B1〜B3 はどれも AI への送信の変更と新しい読み口の契約にあたるので、**形と送信をユーザーに伺うまで実装しない**。
- **DR-M2R-5（公開版の fixture）**：v2.0.10 の `migrate()` は `codex_relations`・`change_events`・`undo_journal` を開くたびに作る（tag の `migrate.rs:1135`・`:1495`・`:2037`）。しかし Gate A2 の fixture は seed（見本データ用の部分集合）から作るので、この 3 表の行を覆っていない。3 表は M2 が別の product PR（試験だけ）で覆う（統合者と合意）。seed に無い残りの 26 表は、この版では覆わず、公開の前に扱いを決める（未決）。（最初は「seed に無いので足す行は無い」と書いたが、M4 の指摘で v2.0.10 の migration を確かめて改めた。） 3 表は #1171 で merge 済み（2026-11-27、master `7d46cfbf1`）。

- **DR-M2R-6（B1 の入力と並べ替えの位置）**：ユーザーの回答「B1 を旗の裏で」（contracts の追記 16）を受ける。`buildSystemPrompt` は同期で、L4 もその中で選ぶ（`contextBuilder.ts:2307`、`:1868-1879`）ので、読み口は「選び終えた id」でなく、builder の前の候補の id（今の並びの先頭から最大 64 件）を受ける。返すのは入力の部分集合だけで、入力の順を保つ（renderer が既に知っている id 以外を返さない）。並べ替えは最後の予算の補正（`:2111-2134`。毎回 `candidateL4Items` から選び直し、その後に L4 を削る処理は無い）の後に、同じ kind の群の中・同じ stability の区分の中だけで、承認済みを先にする安定な並べ替えとして行い、もう一度 materialize する。選ぶ処理には印を使わない。不変条件「承認済みの集合の有無によらず、選ばれる id の集合が一致する」を、scene と scene でない文脈の両方で、いちばん外の入口から試験する。
- **DR-M2R-7（「承認済みで今も有効」の定義と読み方）**：Codex の項目 `X` が印を得るのは、`X` を Entity に持つ typed ER の revision のうち少なくとも 1 つが、(a) 既存の A2 の判定で current かつ最新の Decision が人（`actor_kind = 'human'`）の `approved`（`nir1_entity_relation.rs:2796` の判定を再利用）で、(b) その revision の依存の辺に記録した token（`read_set_json`）が、今の token（`resolve_typed_source_token`、`:1296`。hidden や消えた項目は解決しない）と一致するとき。読み方は `narrative_dependency_edges` の index `(project_id, source_object_identity)`（`migrate.rs:3878`）で id ごとに新しい順に最大 16 本まで引く。16 本を超える分は見ず、その中に当たりが無ければ印を付けない（付けない側に倒す）。schema は変えない。`MAX_PACKING_ITEMS`（512）による project 全体の列挙は、長い作品で常に上限を超えうるので使わない。
- **DR-M2R-8（旗と失敗時）**：renderer の旗 `CHAT_APPROVED_CODEX_RANK_ENABLED = false as const` を置く。旗が閉じている間は読み口を呼ばない。読み口が失敗・使えないを返したら、並べ替えずに今の挙動のままにする。builder は承認済みの集合を引数で受け、旗に依らず試験と評価から注入できる形にする。
- **DR-M2R-9（PR の分け方と測定）**：B1a は Rust の reader・N-API・IPC の契約・`src/lib` の wrapper だけで、呼び手なし。B1b は旗・2 つの context の source・builder の並べ替え。`contextBuilder.ts` は `evals/impact-map.yaml` の `localized-prompts`（suite `prompt-contract`）に当たるので、B1b は AI の挙動の資産の変更として impact gate を通す。Chat の L4 の順序の効果を typed ER つきで測る既存の評価は無い（evals の中で typed ER を使うのは NIR-1 の Packing と Graph だけ）。旗を開ける前に、小さな評価を新しく作り、その結果でユーザーに伺う。 B1a は #1179 で merge 済み（2026-11-27、master `be6eae0cb`）。B1b は枝 `claude/m2-b1b-approved-codex-rank` で待ち行列にある。

- **DR-M2R-10（B1a の読み口の脅威モデル、委任の範囲内の技術判断）**：主体は今の境界のまま。renderer は信頼しない入力の出し手で、main が引数を再検証し、Native も再検証する。Native と DB は信頼する。新しい受け手・保存・送信先は無い。攻撃の範囲：(1) 任意の id による承認の有無の探り：返すのは入力の部分集合だけで、renderer は元から Codex の項目を読めるので、新しく漏れる情報は承認の有無の 1 bit だけ。作者本人の workspace の中の情報で、範囲の外へ出ない。(2) hidden の項目：今の token の解決（`resolve_typed_source_token`）で外れ、返らない。(3) 別の project・別の workspace：`projectId` と `expectedWorkspacePath` の束縛（既存の `nir1_entity_relation_revision_read` と同じ）で閉じる。(4) 大量の入力・重い読み：入力 64 件・id ごとに辺 16 本の上限で閉じる。(5) 承認の偽装：判定は既存の A2 の人の Decision の判定を再利用し、新しい承認の経路を作らない。範囲の外：作者本人の端末の上での DB の直接の改ざん（既存の脅威モデルと同じ）。必須の防御は (2)〜(5)。受入れ：既存の承認の authority を読むだけで、変えない。新しい契約は追記 16 で確認済み。これは個別のユーザーの承認の主張ではなく、委任の範囲内の技術判断。

- **DR-M2R-11（B1a の独立レビューを受けた判断）**：Opus の read-only のレビュー（2026-11-27、P1 なし・P2 3 件）を受けて決めた。(1) main の前後の空白の判定は、Rust の `trim()` に合わせて U+0085 も拒否する（JS の `trim()` は削らない。main は Native より緩くしない）。(2) 同じ revision の A2 の判定は、1 回の呼び出しの中で 1 回だけにする（id ごとの繰り返しで、DB の唯一の接続を長く持たないため）。(3) この command は main の route の台帳でどの区分にも入れず、未分類のまま閉じる（先例 DR-M4PF-11 の `nir1_change_review_read`。restricted の profile では未分類の command を dispatch の前に拒否する）。K3/2 の区分の構成（`plaintext-publication` などの集合。確認済みの脅威モデル §3.7 で固定）は変えない。最初は denies（`plaintext-publication`）に入れたが、#1179 の ci.yml で `d2aRouteClasses.test.ts` の区分の固定に当たり、区分の構成を黙って変えることになるので改めた（2026-11-27）。呼び手をつなぐときにどの区分に入れるかは、B1b のときの台帳の判断にする。(4) 辺の読み取りの量：index は `(project_id, source_object_identity)` までで、`consumer_kind` と `created_at` を含まないので、その Codex の項目の辺を全部読んで並べ替えてから 16 本に絞る。読む量はその項目を含む revision の数に比例し、16 本は「判定に回す数」の上限で、読む量の上限ではない。schema は変えない（DR-M2R-7）。重さが問題になれば、index を足す案を schema の版とあわせて統合者と決める。

- **DR-M2R-12（B1b の独立レビューを受けた判断）**：Opus の read-only のレビュー（2026-11-27、P1 1 件・P2 2 件）を受けて決めた。(1) 並べ替えの枠を stability の値でなく **cache の区分**（`planContextCache` が位置で決める stable の prefix と volatile の tail）にする。stability の値ごとだと、session-stable の項目どうしが prefix と tail をまたいで入れ替わり、前の turn まで cache されていた項目が tail に落ちる（集合は同じでも「順序だけ」の約束を超える）。(2) 並べ替えの後に予算があるときは `systemTokens <= exactSystemBudget` を確かめ、超えたら元の順に戻す（heuristic の token の見積もりが segment ごとの切り上げで ±1 ずれうるため）。(3) 順序が変わらないときは materialize し直さない。(4) `contextBuilder.ts` の行数の上限（`policies/architecture/large-module-debt.json`、2389 行）は上げない（閾値の緩和で委任の外）。増える行は helper に移し、上限の内に収める。(5) 照会の時間の上限（main の handler が応答しないと文脈の収集が止まる）は、旗が閉じている間は影響しないので、旗を開ける PR で扱う。

- **DR-M2R-13（起動時の JS の上限に合わせた作り替え、2026-11-28）**：B1b を master に合わせて build すると、起動時の JS が raw +861 byte／gzip +311 byte 増え、上限（残り 88 byte）を超えた。上限は上げない（閾値の緩和で委任の外）。旗が閉じた／開いたときの振る舞いは変えずに、次のように作り替える。(1) builder は承認済みの id の集合でなく、並べ替えの関数（`ApprovedCodexRanker`）を任意の引数で受ける。builder は引き続き旗を読まず、試験と評価は関数を注入する。並べ替えの本体は source の側からだけ参照するので、旗が閉じた build では消える。(2) 旗の分岐は source の呼び出し側に置き、source は reader を静的 import する。消える分岐や使わない関数の中の `import()` も chunk の分割に数えられ、参照されない chunk と起動時の chunk の分離ができたため。(3) reader は読み口（`nir1EntityRelationRevisionApi`）を動的 import する。静的 import では、読み口の module が別の依存を持つので、旗が閉じた build にも依存が残る。作り替えの後は raw +177 byte／gzip +88 byte（`contextBuilder` の chunk +125、起動時の chunk の依存表 +52）。照会だけを別の module に分ければ raw +122 byte まで下がるが、`quality-manifest`／`impact-map` の登録まで広がるので採らない。旗の意味、AI に届く項目の集合、並べ替えの規則（DR-M2R-6〜9、12）は変えない。

- **DR-M2R-14（Codex 構造抽出の引き継ぎの読み取りの実装、2026-11-29）**：契約はユーザーの確認を取った `nir1-d2a-codex-carryover-read-proposal/1`（K3/2CR-1、#1263）で、返す欄は変えない。下書きが定めていない点を次のように決めた。(1) 判断を集める上限は新しい順に解析 20 件・提案 2,000 件で、超えたら打ち切りを返す。数えるのは判断を持ちうる提案（決定があるか、2 つ目以降の版がある）とその解析だけで、作者が触っていない提案や解析し直しの回数は上限を使わない。`latestRunId` はこの上限と独立に引く。版は `reviewPayload` の下だけを SQL で取り出す。版の表に提案ごとの索引が無いので、版は提案ごとに読まず、表の走査を 2 回（判定と読み出し）にする。判定は版の番号だけを見て、保存した JSON のページを辿らない。開発用ビルドのメモリ上の DB で、解析 60 回・提案 18,000 件・1 件 20KB の時に 1 回約 30ms（版の由来で判定すると約 51ms）。schema と索引は変えない。(2) 取り消した解析は判断の元からも除く。(3) 今の版の最新の決定を取ってから名義と理由を判定する（古い決定を復活させない）。(4) 鍵の表記は trim・NFC・ASCII の大小を無視して比べ、未確定の種類の候補は集合として比べる。(5) 解決できない参照を含む直しは返さず、その鍵は使用済みにする。(6) 名前の直しで「別名として足す」が自動で外れた版では、それまでのその直しも取り消す。(7) `carried` は、採った決定と直しがすべて写し由来の時だけ true。(8) 包みの無い版や型に合わない版がある提案は対象外。受入れ：返すキーの固定と書き込みが無いことの Rust の試験、制限モードで読める N-API の試験、実 main と実 Native の pipeline 試験。呼び手（画面の写し）は別の PR。

- **DR-M2R-15（引き継ぎの画面の実装、2026-11-30）**：写す範囲・時点・相手・開き直し・印・打ち切りの文はユーザーの確認の通り（設計第 4 版と 11-30 の回答）。実装で次を決めた。(1) 写しは解析の task の中で、訂正の規則の後、関係の引き直しの前に行う。(2) 直しは版を 1 つ足し、拒否・保留は自動の名義の決定にする（両方ある時は 1 回で書く）。(3) 前の解析を読めない時は何も写さず知らせ、1 件の書き込みの失敗は写さなかった件数に数えて解析を続ける。(4) 件数は 3 つに分ける（ユーザーの確認 11-30）。写した数。直前の解析の判断のうち、同じ提案が無いか中身が変わって写さなかった数（0 でも知らせに出す。承認だけの判断は数えない）。保存の失敗と別名の安全確認で写せなかった数（直前に限らず数え、0 なら出さない）。件数と打ち切り・読めなかった印は解析の記録（開き直しに使う成果物）に残し、開き直しでも同じ知らせを出す（ユーザーの確認。本文と名前は残さない）。(5) 印は解析の直後は手元の結果、開き直しは読み取りの写しの印から付け、作者が手を加えたら外す。読み直しでは版と状態が変わらない提案に残す。(6) 写した提案は保存した内容から組み直す。受入れ：計画の関数と適用の試験、開き直しの経路と表示の試験、実 main と実 Native の pipeline 試験。

## 信頼境界

- 送信：旗が閉じている間は変えない。旗を開けると、AI に届く Codex の項目の集合は変わらず、prompt の中の順序だけが変わる（DR-M2R-6）。可否の判定は今の `codexVisibilityPolicy` のまま。
- 読み口：入力の id の部分集合だけを返し、新しい情報を renderer に出さない。上限は入力 64 件・id ごとに辺 16 本。main で引数を再検証する。
- 保存：変えない。消すものは無い。
- 引き継ぎ（DR-M2R-15）：AI などへの送信は変えない。今の版と決定の表に行が増える（版 1 つと決定 1 つまで／写した提案）。schema は変えない。
- 公開：Graph の経路は閉じたまま。
