# NIR-1 D2a 契約提案 proposal/1（draft）: 構造抽出の引き継ぎの読み取り 1 件を `own-data-read` に足す

Status: 確認前（起案 2026-11-29）。確認後はこの bytes の SHA-256 を台帳に記録し、本文は編集しない。内容を変えるときは新しい draftRef にする。

| 項目               | 値                                                                                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| draftRef           | `nir1-d2a-codex-carryover-read-proposal/1`                                                                                                                                                                                    |
| contractId         | `caller-profile-egress`（K3/2 `nir1-d2a-activation-proposal/2#caller-profile-egress` の「区分の構成」への command の追加）                                                                                                    |
| 置き換えるもの     | なし。K3/2 の「区分の規則」の「`own-data-read` の command と表は、この draft の表が名指すものに限り、加えるには新しい draftRef が要る」（`docs/plans/nir1-d2a-activation-proposal-2-draft.md:436`）に従う追加                 |
| 基点               | `origin/master` `ed983a68e`。行番号はこの commit のもの。read-only で調べ、実 Native の挙動は一時の試験で確かめた（commit していない）                                                                                        |
| 前提の利用者の決定 | 2026-11-29、「解析し直した時に前の解析の判断を引き継ぐ」設計の確認（読み取り専用の機能を 1 つ足す）。原文は `fusion-eval-data/handoff/m2-briefs/readset-stale/user-answers-carryover-20261129.md`（contracts の追記は統合者） |

## 1. 確認する内容

- **許すこと**：読み取り専用の command `narrative_extraction_codex_carryover_source` を 1 件足し、`own-data-read` の区分に入れる。作者が「解析」を押した時と構造抽出の画面を開き直した時に、同じ workspace・作品で、保存されたフォルダが一致する前の構造抽出の解析から、下の §2 の欄だけを、呼び出した画面（renderer）への応答として返す。外部送信の制限（restricted）を有効にしている作者にも、`own-data-read` の条件（Main が発行した caller identity がある、activation の途中でも unavailable でもない）を満たす時は返す。restricted では解析の提案と結果の保存が `narrative_extraction_claim_task`（`plaintext-publication`、`electron/main/profileEgress.ts:318`）の拒否で止まる（その前に作られた run は取り消しを試みる）ので、引き継ぎの写しは起きない。restricted でこの読み取りを使うのは、開き直し（直近の解析の特定と印）の時である。
- **許さないこと**：書き込み（関数の本体に書き込みを置かない）。AI への送信、Packing、履歴、書き出し、audit に載せること。新しい送信先、保存範囲の拡大。根拠の引用と本文の欄を読んで返すこと。現行・保存時のどちらの目録（catalog）からも、Codex の項目の名前や別名を転記すること。汎用 SQL や表の区分（closed／read-open）を変えること。ほかの command の区分を変えること。
- **条件**：実装で、返す欄が §2 の通りであることと、本体に書き込みが無いことを試験で固定する。欄を増やす場合は、新しい draftRef にする。実装の前の確認で、版や決定の中身が §2 の想定と食い違うことが分かった場合は、実装を止めて改めて伺う。

## 2. 返す欄と返さない欄

入力は `{ projectId, folderId }` と workspace の binding（DR-CSX-1 の読み取りと同じ固定の形）。

対象の run：workspace・作品・保存されたフォルダ（`scopeJson.folderId`）がすべて一致する構造抽出の run だけ。フォルダが分からない run は、`latestRunId` と判断の両方から除く（今の画面の開き直しは候補に残すが、この読み取りは残さない）。

対象は `codex.entity.bind` の提案だけ（関係の提案の直しは扱わない）。版の中身は `{ reviewPayload, compiledOperation, … }` の包み（`reviewRevisionEnvelope.ts:23-34`）で、読み取りは **`reviewPayload` の下の表の場所だけ**を読み、`compiledOperation`（承認の版では今の Codex の既存の別名から作る）、reconciliation envelope、根拠の artifact は読まない。包みの無い旧形式の版は対象外。

作者の判断として数えるもの（由来が確定できないものは返さない）：

- **決定**：その提案の**今の版に付いた最新の決定だけ**（決定の `revision_id` が `current_revision_id` と一致するもの。版を足すと提案は未確認に戻るので、古い版の決定は数えない）。`actor_kind='human'` で `decisionJson.reason` が `stale-bind`・`already-satisfied` でないもの、または引き継ぎが写した決定（`decisionJson.source='carryover'`。この機能の画面の PR で入れる予定の印）。
- **直し**：版と**その直前の版との差**のうち、版の種類（`created_by`）ごとに次の欄だけ。
  - 結び先の選び直し（`codex-structure-extract`）：結び方と結び先だけ。選び直しで自動で入る結び付けの中の別名・要約（`reviewEditPayload.ts` の `resolveBindCodexEntityPayload`）は数えない。
  - 画面の直し（`codex-structure-extract-dialog`）：名前・要約・種類・別名・「別名として足す」。名前を直した版で自動で外れる「別名として足す」は数えない。
  - 引き継ぎが写した版（`codex-structure-carryover`。この機能の画面の PR で入れる予定の名前）：写した欄だけ。
- 最初の版（`system`）と、訂正の規則の版（`identity_correction_applications` の output。`identity-correction-extraction`。`identity-correction-reapply` は未 merge の当て直しの PR の予定の名前）の差は数えない。

返す欄と、読む場所（すべて `reviewPayload` の下）：

| 返す欄               | 読む場所                                                                                                                                                                                                     | 返す形                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| 最初の版の表記（鍵） | 最初の版の `canonicalName`                                                                                                                                                                                   | 文字列（根拠の引用と同じ文字列になることがある）                 |
| 名前の直し           | `canonicalName`                                                                                                                                                                                              | 文字列                                                           |
| 要約の直し           | 新規作成は `binding.entry.summary`（消すと `null`）、既存への結び付けは `binding.enrichment.summary` の `fill-if-empty` の `value`（空欄の入力は保存されない）。未解決の結び付けでは要約の入力は保存されない | 文字列か `null`                                                  |
| 種類                 | `typeResolution`（確定の参照、候補の参照、未確定）                                                                                                                                                           | 保存時の目録で解決した**種類の slug**（参照番号は返さない）      |
| 別名の直し           | `aliases[]` の `status='explicit'` の `surface`。直しは一覧を丸ごと置き換えるので、作者が残した本文由来の別名も含む                                                                                          | 文字列の列                                                       |
| 「別名として足す」   | 既存への結び付けで、`canonicalName` が空でなく、`binding.enrichment.aliasesToAdd` にあり、明示の別名でない（`hasSurfaceAlias` と同じ条件）                                                                   | 真偽だけ（一覧は返さない）                                       |
| 結び方と結び先       | `binding.kind`、既存への結び付けは `binding.entityRef`、未解決は `binding.candidates[].ref`                                                                                                                  | 保存時の目録で解決した **Codex 項目の ID**（未解決は ID の集合） |

そのほかに返すもの：

- `latestRunId`：対象の run のうち、提案の組と、開き直しに必要な根拠の成果物が保存されている直近の run の ID（全件拒否した解析を含む。提案の無い run と取り消した run は除く）。
- 判断は、鍵（最初の版の表記・結び方・種類）ごとに最新の作者の判断を 1 件。決定（拒否・保留・承認・なし）、上の直し、由来（run の ID、提案の ID、写しかどうか）。直していない欄は返さない。
  - 2026-12-06 追記：鍵の結び方だけは、作者の直しが記録される前に訂正の規則の版（`identity-correction-extraction`／`identity-correction-reapply`）があれば、その版のものを使う（「同じ中身にだけ写す」に合わせる直し。表記と種類は最初の版のまま。返す欄は変えない）。
- 解決できない参照を含む判断は返さない。
- 打ち切りの印。run と提案の上限の値は実装で決める（返す欄ではない）。

最初の版の表記は、根拠の引用を表記にしたもの（`entityCandidatePrepass.ts`）なので、その引用と同じ文字列を返すことがある。

返さない欄：根拠の引用と本文の欄、`compiledOperation`、reconciliation envelope、目録の名前や別名、AI の応答や prompt。

本文や非表示（hidden）の項目の名前が混じる経路：

- 表記（最初の版の名前）は本文から取った文字列。作者が直した名前・要約は作者の入力で、直した別名の一覧には本文から取った別名も残る。作者が本文を貼れば本文の一部が返る。どれも非表示の項目の名前と同じ文字列を含み得る。
- 結び先の ID は、非表示の項目のものも返す（ID だけ。名前は返さない）。
- 目録（現行・保存時）の名前と別名は読んで返さない。

## 3. 区分と受け付けの条件

- `electron/main/profileEgress.ts` の `OWN_DATA_READ_COMMANDS`（`:177`）に 1 件足し、`electron/main/d2aRouteClasses.test.ts` の固定の件数（`:221`、現行 46）と組の数を合わせる。
- `own-data-read` の条件は K3/2 の表のとおり（`docs/plans/nir1-d2a-activation-proposal-2-draft.md:427`）。条件は invoke の時点で検査し、受け付けた typed の読取は、その後に activation が始まっても返る（完了時の再照合は無い）。typed の読取に Native の再認可は課さない（Q-1。ほかの typed の読取と同じ）。
- 結果は呼び出し元の invoke への応答としてだけ返し、平文を含む event を窓へ送らない（同 `:437`）。
- `internal` にしない理由：`internal` は restricted と unavailable でも通り、平文の作者の提案を返すこの読み取りには当たらない。

## 4. 現行の一覧についての事実

現行の `own-data-read` の 46 件のうち、`identity_correction_rules_list`（#1207）と `identity_correction_resolve_surfaces`（#1250）の 2 件は、足した時に draftRef と確認が無かった。2026-11-29 に利用者が「このまま認める」と回答した（原文 `fusion-eval-data/handoff/m3-user-answers-20261129b.md`）。この回答はその 2 件だけで、この draft の command は含まない。

## 5. 変わるものと変わらないもの

- 変わるもの：IPC の command が 1 件増え、`own-data-read` の件数が 1 増える。Native（`grimodex-db`）に読み取りの関数、napi、`ipcContract.ts`、`ipc.ts`、`profileEgress.ts`、writer の台帳の「読み取りとして無視する」一覧。
- 変わらないもの：外へ出す経路の台帳、表の区分、汎用 SQL の早期分類、ほかの command の区分、restricted の activation の順序、保存の範囲、AI への送信。

## 6. 実装の PR の範囲と受入れ

- 上の §5 の file と、試験（返す欄の形、書き込みが無いこと、restricted の条件、実 Native の pipeline 試験）。
- renderer の引き継ぎ（写し、開き直し、印と通知）は別の PR で、この draft の範囲外。
- 順序：M3 の訂正の規則の当て直しの PR の merge の後に実装する。

## 7. 未確認

- 実装の前なので、読み取りの時間は測っていない。
- 版や決定の表の中身に、この draft が想定しない値（例：ほかの経路の `created_by`）があるかは、実装の前に確かめる（食い違えば §1 の条件）。
