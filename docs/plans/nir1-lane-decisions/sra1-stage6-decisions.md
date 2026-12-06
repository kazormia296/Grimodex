# SRA/1 段 6：画面（節・承認の連鎖・ダイアログの整理）の分け方と、各 PR の判断

記録日：2026-12-06。範囲は、SRA/1 の設計（`docs/plans/nir1-chronicle-scene-review-apply-design-draft.md`）の §6 の 6「画面：節と、承認の連鎖、ダイアログの整理」（S1〜S6、A1〜A6、E1〜E3、U1）と、D9（年表の末尾の値の受け渡し）。この文書は段 6 の全体の分け方と、PR ごとの判断を足していく。PR 1 の判断は DR-SRA1-S6-3 以降に、後続の PR で追記する。

## 根拠と候補

- 利用者の回答（原文は `claude/nir1-contracts` の commit `a7bc9d493`、問 128、2026-12-06 19:10 JST）：(1) 画面に見える残る制限 2 件は「このまま、件数を先に出す」。(a) 根拠が複数の場面にまたがる提案や Scope が未設定の場面を根拠にする提案は、承認して年表に入れても「関連する過去シーン」には使われない。(b)「この場面の分を承認し直す」は節が読み込んだ分だけが対象で、押す前に「対象 50 件」のように件数を出す。(2) 一部だけ取り込んだ組は、未取り込みの提案だけを「まとめて承認」の対象にして続ける。取り込み残しを 1 件ずつ取り込める画面と一緒に入れる。範囲外：ペインの幅の既定、段 5。
- 決定 17（提案カードの「secret」チェックの撤去。設計 :66・:221・:311）と、評価の凍結済みの手順文は編集しない（確認 128 の案 A。`docs/plans/nir1-lane-decisions/chronicle-event-secret-retire-decisions.md` :221）。
- 基点：master `8ec27024d`。段 1〜4 は master に入っている（取り込みの単位と調べ直し、取り消しのための決定、場面から提案を引く読み取り、年表の出来事の印）。段 5（既定を `manual-apply` にする）は入っていない。段 6 は既定が `review-only` のままでも、明示の `manual-apply` で検証できる。
- 調査：コードと記録を読んだだけの読み取りの調査（実行はしていない）で、段 6 の各項目の変更先と依存を洗った。

## 信頼境界

- 画面が出す判定（重複の疑い、承認の可否、取り込みの順）は信頼しない。Native が取り込みの直前に、年表に対して重複を調べ直し、末尾の並びの値を検査し、版から操作を組み立て直す（段 1、D3・D4a）。段 6 は、この検査に頼って画面の処理を組む。画面の処理が誤っても、Native が拒むか、拒むべき状態を作らない側に倒れる。
- 段 6 は新しい書き込みの権限・送信先・保存する内容を増やさない。呼ぶのは、段 1〜4 までに master に入った既存の命令だけ。

## DR-SRA1-S6-1　段 6 を 3 本に分ける（技術判断）

| PR                      | 範囲                                                                                | 呼び手 | 利用者に見える変更 |
| ----------------------- | ----------------------------------------------------------------------------------- | ------ | ------------------ |
| 1　個別取り込みの下支え | D9、書き込み用の対象の取得、A1・A2・A4〜A6 の処理。画面から呼ばれない処理と試験だけ | 無い   | 無い               |
| 2　場面の節             | S1〜S6、U1（RA7）の節と再読込。節を未接続のまま置く                                 | 無い   | 無い               |
| 3　画面の接続           | A1 と決定 17（チェックの撤去）、E1〜E3、節を有効化。journey 7 本と digest の追従    | 有る   | 有る               |

- 分ける理由：1 と 2 は呼び手が無いまま master に入れられ、利用者に見える変更が無いので、journey と起動時 JS の gate を動かさず、独立に点検できる。利用者に見える変更と、journey・digest の追従は、3 に集める。
- 3 の前に、1 と 2 が master にあること。3 は、既定が閉じたまま（`review-only`）で master に入れられ、`manual-apply` で承認→取り込みが画面で見える。
- 段 5 を先に master に入れる場合も、段 6 が完了するまで公開しない（段 1 の記録の「残る制限」と同じ）。

## DR-SRA1-S6-2　決定 17 は A1 と同時に入れる（技術判断）

- 設計の A1（承認を押すと、印を外した子の版を作り、承認を記録し、年表に入れる）が、チェックの代わりの経路である。今の master には A1 が無く、チェックだけを先に外すと、チェックで版の印を外している実機の手順（`chronicle-edited-apply`・`chronicle-current-scene`・`nir1-reviewed-child` の journey、`nir1-multi-window-cold-fixture`、retrieval・recovery の setup）が止まる。
- したがって、チェックの撤去は PR 3 で A1 の接続と同時に行い、その PR で手順 7 本を新しい承認の経路に替える。評価の凍結済みの定義（`evals/nir1-retrieval/manifest.json`、`recovery-workload.json`）の手順文と SHA は動かさず、実際の手順との違いを、PR 本文と setup の受領書に記録する（確認 128 の案 A）。S4 が pin する file は、製品の PR に入れない（設計 :270）。
- PR 1 の A1 は、既存の改版・決定の関数の意味を変えず、別の入口として足す（設計 A2）。評価の道具 `cp4-harness.ts` が import する名前（`loadChronicleExtractionScenes`、`startChronicleExtraction`、`reviseChronicleProposal`、`decideChronicleProposal`、`recordChronicleProposalDecision`、`useChronicleExtractionStore`、`listEvents`、`buildLiveChronicleExistingEventCatalog`）の名前・引数・意味・export の場所は変えない。

## DR-SRA1-S6-3　PR 1：個別取り込みの下支え（技術判断）

呼び手の無い処理と試験だけ（`src/features/chronicle/extraction/chronicleProposalActions.ts`）。画面・文言・journey は PR 3。

- **場面一覧の応答に `runId` を足す（DR-SRA-3 の「返すもの」への加算）。** 書き込み用の対象（組・現行の版・取り込み用データ）は、既存の Run bundle の取得（`projectId` と `runId` を要求し、Native が project の一致を確かめる）から取る。場面一覧の応答は `proposalId` と `revisionId` しか持たず、`runId` が無いと bundle を引けない。代案の「提案 id から run を引く新しい命令」は、自分のデータを読む命令の一覧を増やすので採らない。応答に足す欄は同じ project の Run の id だけで、H4 の防御（project の束縛を Native が確かめる、ページと上限、返すのは引用まで）は変わらない。`proposalSetId` は引き続き返さない（試験で固定）。新しい権限・送信先・保存は増えない。
- **対象の照合。** Run bundle の組・提案・現行の版が、呼び手の `projectId`・`runId`・`proposalId`・`revisionId` と一致しなければ「古い」を返す（組の種類は `chronicle.extract.review@1`、版は提案の現行の版）。作品の切替は、変更の権威（`mutationAuthority`）で、書き込みの前と後に確かめる。
- **承認済み・未取り込みを `approved-not-applied` で返す。** 既定は `review-only` で、承認後に設定で取り込みが拒まれても、承認は正常に記録されている。画面は PR 3 で「承認済み・年表への取り込みは設定で止まっています」と伝える。
- **D9。** 取り込みの準備の直前ごとに、作品の年表の末尾の並びの値を `listEvents(projectId)` の最後の行から読む（空なら `null`）。`listEvents` の並びは `ordinal`、`id` の昇順で、Native の末尾の問い（`ORDER BY ordinal DESC, id DESC LIMIT 1`、`chronicle_operations.rs`）と同じ行を指す。`NEX_ORDER_NEIGHBOR_CHANGED` の時だけ、読み直して 1 回だけ準備し直し、2 回目の拒みは失敗として返す。操作の `afterOrdinal: null` は、Native が版から組み立て直す形（`placement: append-tail`、`commit.rs`）と同じ。
- **A1。** 印の付いた現行の版だけ、`secret: false` の子の版を作り（既存の `recordChronicleProposalRevision`）、その版に作者の承認を記録し（既存の `recordChronicleProposalDecision`）、その 1 件を取り込む。印が無ければ改版しない。既存の関数の名前・引数・意味は変えない（`plannedProposalKey` の export を足しただけ）。組のほかの提案が未決・保留でも取り込める（D1・D5）。
- **A4。** 拒否と保留は、既存の作者の決定を記録するだけ。
- **A5。** 抽出の時点で付いた疑い（`probable-duplicate`）と、題を直した版は、承認の前に選択（別の出来事として入れる／同じものとして入れない／保留）を求める。題を直した版は、疑いの有無にかかわらず常に選択が要る。これは Native の規則（`current_chronicle_revision_requires_probable_duplicate_review`：現行の版の題が、計画の時点で封をした題と違えば選択が必要）と、既存の画面の再照合（`rematchHumanTitleRevision`：題を直した版は候補が無くても `probable-duplicate` 扱い）に合わせたもので、画面だけで省くと Native が承認を拒む。取り込みの時点で Native が新しく見つけた疑い（`NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED`）は「選択が要る」として返し、選択つきの決定を足して続ける。画面の判定は事前のもので、最終は Native が決める。
- **A6。** 結果は判別付きの型：取り込み済み／承認済み・未取り込み／選択が要る／決定の記録だけ／古い／失敗。失敗は、段（対象・改版・決定・準備・取り込み）、承認の記録の有無（不明を含む）、取り込みの有無（不明を含む）、再試行の方法、根拠の場面が変わったか、を持つ。承認の記録は取り消さず、取り込みだけやり直せる。結果の不明（IPC の outcome が unknown）は、年表に入ったと断定せず、再読み込みを勧める側に倒す。
- 失敗の文言は作らない（PR 3）。呼び手も無い。
- **作品の照合の補足。** 書き込みの前後は、現在の選択作品（`getCurrentProjectId`）と作業場の識別で確かめる。切り替えた後の古い参照は何も書かずに「古い」を返す。完了時に古いと判定されても、書けた結果があればそれを返す（書いた事実を報告する）。
- **競合の制限。** 承認の記録の後、取り込みの準備の前に、別ウィンドウが同じ版を保留すると、Native は現行の承認が無いとして拒む。結果は「取り込みだけやり直す」を案内するが、再試行は保留を読んで「古い」で終わる（1 回余分で、誤って入ることはない）。

## DR-SRA1-S6-4　PR 2：場面の節（技術判断）

範囲：`SceneInterpretationSection`（軽い殻）、`SceneInterpretationPanel`（遅延する本体）、`useSceneProposals`（読み込み）、`sceneProposalPresentation`（状態の文言）、翻訳 module、共有部品 `CollapsibleSection` の `min-w-0`。`SceneMetaPanel` には接続しない（呼び手なし、利用者に見える変更なし）。

- **S1。** 既定で閉じ、開くまで IPC を呼ばない（試験で固定）。一度読んだ後に閉じても、結果は保つ。
- **S2。** 要求した場面を根拠に持つ提案（既存の `narrativeExtractionListSceneProposals`）。複数の場面にまたがる提案は、根拠のある各場面の節に出て、ほかの場面名を示す。
- **S3。** 3 つの状態は「確認／参照元／年表」の語つきの別の印にし、色に頼らない。引用は 2 件まで、残りは「ほかにも引用があります」と言う。場面名はツリーの題（呼び元が `sceneTitleOf` で渡す）。
- **S4。** Native の理由コードを文言にするだけで、画面で計算しない。「まだ承認されていません」だけが理由の時は出さない（承認前の通常の状態で、承認すれば変わる）。ほかの理由が 1 つでもあれば、理由をすべて並べる。
- **S5。** 到着の合図は `refreshKey` の変化。一度読んだ場面だけを、静かに取り直す（`status` は ready のまま）。節を開かない・通知しない・フォーカスを動かさない（試験で固定）。閉じた後でも、読んだ場面は件数を更新する。合図の出どころは PR 3 で決める（未接続）。別ウィンドウの到着の検知は確かめていない（残る制限）。
- **S6。** 画面の語に NIR・IR・Revision を出さない。ja と en で、全部の理由と状態を描画して検査する。
- **U1／RA7。** 「この場面の分を承認し直す（対象 N 件）」。N は、節が読み込んだ分のうち Native が `reapproval.available` とした件数で、押す前に出す（問 128）。続きのページがある時は「読み込んだ分だけが対象」と言う。押すと、既存の `reapproveInChunks`（既存の命令 `narrative_extraction_reapprove_applied_proposals`）にその組を送る。Native が書く直前に再判定する。新しい命令・権限・保存は増えない。
- **殻と本体（起動時 JS）。** 節は、閉じた見出しだけの殻と、遅延する本体に分ける。殻が静的に import するのは react・react-i18next・lucide-react の `Loader2`・`CollapsibleSection`・翻訳 module だけで、hook・Native の呼び出し・カード・翻訳は本体の chunk に閉じる。最初のクリックで殻が本体に入れ替わり、以後は保つ（本体が hook を持つので、閉じても読み込み済みの場面の件数を静かに更新できる。`CollapsibleSection` は閉じると子を unmount するため、hook は `CollapsibleSection` の外の本体に置く）。
- **文言の置き場。** 辞書 JSON（`src/locales/*.json`）には何も足さない。題・読み込み中を含む全文言は翻訳 module（`sceneInterpretationTranslations.ts`。`bodyDeclaration` と同じ方式で、`i18next.addResourceBundle` で遅延登録）に置く。節は呼び手（PR 3 の `SceneMetaPanel`）が遅延 import するので、殻と翻訳 module も起動時 JS には入らない。全部を辞書 JSON に入れると ja だけで gzip 約 +800 になり、起動時の余りを使うため。`i18n.localeOrder.test.ts` の登録表に追加した。
- **focus。** 殻から本体への入れ替えで、根の要素の種類が変わると押した見出しのボタンが作り直され、キーボード利用者の focus が document の先頭へ落ちる。殻は常に同じ根の div を返し、開く直前に見出しに focus があった時だけ、読み込み中と本体の mount 後に見出しへ戻す（focus が無かった時は奪わない）。実 Chromium で、見出しに focus → Enter → 本体の表示後も focus が残ることを固定した（復元を無効にすると単体・実 Chromium の両方の試験が落ちることを確認）。
- **共有部品の修正。** `CollapsibleSection` の見出しのボタンに `min-w-0` を足した。題が縮まず、右端の操作（件数）が幅の外へ出ていた（実 Chromium の 82px・130px で確認）。他の利用箇所（関連シーン、シーンコンテキスト）の unit・browser 試験は通る。
- **幅。** 82・130・200・320px で、カード・印・ボタン・見出しが幅の外へはみ出さないことを実 Chromium で固定した。ペイン幅の既定は変えない（実測後に判断、問 128）。
- **残る制限。** 82〜130px でカードが読みやすいかは、PR 3 で接続した実際の画面で見て判断する。

## DR-SRA1-S6-5　PR 3：E3 の Native 側（一部だけ取り込んだ組の一括承認、技術判断）

利用者の決定（統合の問 128 の (2)）の実装。「一部だけ取り込んだ組の『まとめて承認』は、未取り込みだけを対象にし、残りを取り込む画面を出す」。この記録は Native の資格判定の変更だけで、画面（残りを取り込む画面）は次の記録に書く。

- **外すもの。** 一括承認の資格判定の、組単位の拒否（理由コード `set-applied`：同じ組の提案が 1 件でも取り込み済みなら、組の全部を対象外にする）。`BulkApprovalReason::SetApplied`、`ProposalFacts.set_applied`、組の問い合わせ（`set_has_application`）、書く直前の検査にあった同じ分岐、を削除する。`approve_one` に、組の別の提案の取り込みを理由に拒む別個の検査は無かった（Codex の確認。`git grep` でも理由コードの参照は残っていない）。
- **変えないもの。** その提案自身の `application_count > 0`（理由 `applied`）による除外、状態（承認済み・却下・保留・見送り・その他）、封印された Envelope・根拠の対応・Scope・重複の疑い・順序の検査、提案単位の transaction、書く直前の再判定。つまり「取り込み済みの提案は対象外のまま、同じ組の未取り込みの提案は対象になる」だけを変える。
- **新しい authority・送信先・保存は足さない。** 承認の書き込みの対象は今までと同じ提案単位で、変わるのは「組の途中でも、未取り込みの提案が対象になる」ことだけである。取り込み（年表への書き込み）は、この変更では行われない。取り込みは次の記録のとおり、提案ごとに既存の Prepare／Apply を通り、Native が現行の版・承認・重複・末尾の並びを毎回確かめる。
- **wire。** `set-applied` を理由の語彙から外す（Native は出さなくなる）。TS の理由の型（`nativeApi.ts`）・表（`chronicleBulkApprovalReasons.ts`）・試験も同時に外す。同梱される Native と renderer だけが対応するので、古い Native との組み合わせは無い。locale に該当の文言は無かった。
- **試験。** 組に取り込み済みの提案が 1 件あっても、同じ組の未取り込みの提案が eligible になり、一括承認で承認される。取り込み済みの提案自身は、読み取り（`bulkApproval` の判定）でも書き込み（`chronicle_bulk_approve`）でも `applied` で除外される。組の全部が取り込み済みなら全部が `applied`。

## 残る制限

- 問 128 の 2 件（上のとおり）。画面に出し、release notes の草稿に足した。
- 段 5 より後で、段 6 より前の master では、拒まれた時の選択の入口が画面に無い（段 1 の記録の「残る制限」のとおり。版は全部そろうまで出さない）。
- ペインの幅の既定は、実測の後に判断する（設計の 82〜130px は計算値）。読みにくければ、下限幅つきの案を実測と一緒に出す。
