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

- **許すこと**：読み取り専用の command を 1 件（仮名 `narrative_extraction_codex_carryover_source`）足し、`own-data-read` の区分に入れる。作者が「解析」を押した時と構造抽出の画面を開き直した時に、同じ作品・同じフォルダの前の構造抽出の解析から、下の §2 の欄だけを画面（renderer）へ返す。外部送信の制限（restricted）を有効にしている作者にも、`own-data-read` の条件（Main が発行した caller identity がある、activation の途中でも unavailable でもない）を満たす時は返す。
- **許さないこと**：書き込み（関数の本体に書き込みを置かない）。AI への送信、Packing、履歴、書き出し、audit に載せること。新しい送信先、保存範囲の拡大。根拠の引用や本文、Codex の項目の名前を返すこと。汎用 SQL や表の区分（closed／read-open）を変えること。ほかの command の区分を変えること。
- **条件**：実装で、返す欄が §2 の通りであることと、本体に書き込みが無いことを試験で固定する。欄を増やす場合は、新しい draftRef にする。

## 2. 返す欄と返さない欄

入力は `{ projectId, folderId }` と workspace の binding（DR-CSX-1 の読み取りと同じ固定の形）。

返す欄：
- `latestRunId`：範囲の直近の構造抽出の run の ID（全件拒否した解析を含む）。
- `judgments[]`（表記と提案の形ごとに最新の作者の判断を 1 件）：
  - 鍵：提案の最初の版の表記、結び方（新規作成／結び先の Codex 項目の ID／未解決なら候補の ID の集合）、種類（種類の参照値／候補の集合／未確定）
  - 判断：決定（拒否・保留・承認・なし）
  - 作者が直した項目：結び先の ID、名前、要約、種類の参照値、別名、「別名として足す」の指定（直していない項目は返さない）
  - 由来：run の ID、提案の ID、写しかどうかの印
- 打ち切りの印（上限：新しい順に run 20 件、提案 2,000 件）。

返さない欄：根拠の引用と本文、reconciliation envelope、Codex の項目の名前（ID だけ）、AI の応答や prompt。

非表示（hidden）の扱い：返す表記・名前・要約・別名は、提案の中身（本文から取った表記と、作者が入力した直し）なので、Codex の非表示の項目の名前と同じ文字列を含むことはある。同じ中身は、今の提案の読み出し（`narrative_extraction_get_run_review_bundle`、`own-data-read`。`electron/main/profileEgress.ts:222`）でも返している。この command は Codex の表の名前の欄を読んで返すことはしない。

## 3. 区分と受け付けの条件

- `electron/main/profileEgress.ts` の `OWN_DATA_READ_COMMANDS`（`:177`）に 1 件足し、`electron/main/d2aRouteClasses.test.ts` の固定の件数（`:221`、現行 46）と組の数を合わせる。
- `own-data-read` の条件は K3/2 の表のとおり（`docs/plans/nir1-d2a-activation-proposal-2-draft.md:427`）。typed の読取に Native の再認可は課さない（Q-1。ほかの typed の読取と同じ）。
- `internal` にしない理由：`internal` は restricted と unavailable でも通り、平文の作者の提案を返すこの読み取りには当たらない。

## 4. 現行の一覧についての事実

現行の `own-data-read` の 46 件のうち、`identity_correction_rules_list`（#1207）と `identity_correction_resolve_surfaces`（#1250）の 2 件は、足した時の draftRef と利用者の確認の記録が見つからない（担当 M3 の調査。M3 が利用者に扱いを伺っている）。この draft は、その 2 件の扱いを決めない。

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
