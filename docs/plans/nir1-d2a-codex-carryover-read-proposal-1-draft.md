# NIR-1 D2a 契約提案 proposal/1（draft）: 構造抽出の引き継ぎの読み取り 1 件を `own-data-read` に足す

Status: 確認前（起案 2026-11-29）。確認後はこの bytes の SHA-256 を台帳に記録し、本文は編集しない。内容を変えるときは新しい draftRef にする。

| 項目 | 値 |
| ---- | -- |
| draftRef | `nir1-d2a-codex-carryover-read-proposal/1` |
| contractId | `caller-profile-egress`（K3/2 `nir1-d2a-activation-proposal/2#caller-profile-egress` の「区分の構成」への command の追加） |
| 置き換えるもの | なし。K3/2 の「区分の規則」の「`own-data-read` の command と表は、この draft の表が名指すものに限り、加えるには新しい draftRef が要る」（`docs/plans/nir1-d2a-activation-proposal-2-draft.md:436`）に従う追加 |
| 基点 | `origin/master` `ed983a68e`。行番号はこの commit のもの。read-only で調べ、実 Native の挙動は一時の試験で確かめた（commit していない） |
| 前提の利用者の決定 | 2026-11-29、「解析し直した時に前の解析の判断を引き継ぐ」設計の確認（読み取り専用の機能を 1 つ足す）。原文は `fusion-eval-data/handoff/m2-briefs/readset-stale/user-answers-carryover-20261129.md`（contracts の追記は統合者） |

## 1. 確認する内容

- **許すこと**：読み取り専用の command を 1 件（仮名 `narrative_extraction_codex_carryover_source`）足し、`own-data-read` の区分に入れる。作者が「解析」を押した時と構造抽出の画面を開き直した時に、同じ workspace・作品で、保存されたフォルダが一致する前の構造抽出の解析から、下の §2 の欄だけを、呼び出した画面（renderer）への応答として返す。外部送信の制限（restricted）を有効にしている作者にも、`own-data-read` の条件（Main が発行した caller identity がある、activation の途中でも unavailable でもない）を満たす時は返す。
- **許さないこと**：書き込み（関数の本体に書き込みを置かない）。AI への送信、Packing、履歴、書き出し、audit に載せること。新しい送信先、保存範囲の拡大。根拠の引用と本文の欄を読んで返すこと。現行・保存時のどちらの目録（catalog）からも、Codex の項目の名前や別名を転記すること。汎用 SQL や表の区分（closed／read-open）を変えること。ほかの command の区分を変えること。
- **条件**：実装で、返す欄が §2 の通りであることと、本体に書き込みが無いことを試験で固定する。欄を増やす場合は、新しい draftRef にする。

## 2. 返す欄と返さない欄

入力は `{ projectId, folderId }` と workspace の binding（DR-CSX-1 の読み取りと同じ固定の形）。

対象の run：workspace・作品・保存されたフォルダ（`scopeJson.folderId`）がすべて一致する構造抽出の run だけ。フォルダが分からない run は、`latestRunId` と判断の両方から除く（今の画面の開き直しは候補に残すが、この読み取りは残さない）。

作者の判断として数えるもの（由来が確定できないものは返さない）：
- 決定：`actor_kind='human'` で `decisionJson.reason` が `stale-bind`・`already-satisfied` でないもの。または引き継ぎが写した決定（`decisionJson.source='carryover'`）。その決定が付いた版を対象にする。
- 直し：下の版と**その直前の版との差**のうち、版の種類ごとに次の欄だけ（自動で書き換わる欄を数えないため）。
  - 結び先の選び直しの版（`created_by = codex-structure-extract`）：結び方と結び先の ID だけ。選び直しで自動で入る結び付けの中の別名・要約（`reviewEditPayload.ts:100-137`）は数えない。
  - 画面の直しの版（`codex-structure-extract-dialog`）：名前・要約・種類・提案の別名の欄・「別名として足す」の指定。名前を直した版で自動で外れる「別名として足す」は数えない。結び付けの中の別名の一覧は読まない。
  - 引き継ぎが写した版（`codex-structure-carryover`）：写した欄だけ。最初の版（`system`）と訂正の規則の版（`identity_correction_applications` の output。`identity-correction-extraction`／`-reapply`）の差は数えない。

返す欄：
- `latestRunId`：対象の直近の run の ID（全件拒否した解析を含む）。
- `judgments[]`（表記と提案の形ごとに最新の作者の判断を 1 件）：
  - 鍵：提案の最初の版の表記、結び方（新規作成／結び先の Codex 項目の ID／未解決なら候補の ID の集合）、種類（種類の slug／候補の slug の集合／未確定）。ID と slug は**その run の保存時の目録で解決した値**を返し、run 内の参照番号（`T0001` など。目録の並びで付く）は返さない。解決できない参照を含む判断は返さない。
  - 判断：決定（拒否・保留・承認・なし）
  - 作者が直した項目：結び先の ID、名前、要約、種類の slug、別名、「別名として足す」の指定（直していない項目は返さない）
  - 由来：run の ID、提案の ID、写しかどうかの印
- 打ち切りの印（上限：新しい順に run 20 件、提案 2,000 件）。

返さない欄：根拠の引用と本文の欄、reconciliation envelope、目録の名前や別名、AI の応答や prompt。

本文や非表示（hidden）の項目の名前が混じる経路：
- 表記（最初の版の名前）は本文から取った文字列。作者が直した名前・要約・別名は作者の入力で、作者が本文を貼れば本文の一部が返る。どれも非表示の項目の名前と同じ文字列を含み得る。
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

- 実装の前なので、上限（run 20 件、提案 2,000 件）の範囲での読み取りの時間は測っていない。
- 版や決定の表の中身に、この draft が想定しない欄（例：作者以外の経路の版）がある場合の扱いは、実装の前に確かめる。
