# Phase 概要の取り込みと保存の検査表

基点 `d0843127c`。行番号は変更前。`src/features/codex/components/` を省略。`rg -n 'summaryOverride|resolvePhaseEditState|setPhaseSummaryLocal|phaseSummaryLocal' src electron/shared/readDomain` から、詳細・プレビュー・年表・ダイアログに届く経路を追った。履歴・API の生値を表示用の値で置き換えない。

## 取り込みの入口

| file:line | 入る値・平文化 | 比較の土台を更新するか |
|---|---|---|
| `DetailsTab.tsx:182–192,521–535,1119` | 初期値・Phase 切替・プレビュー開閉。`electron/shared/readDomain/features/codex/context/resolveApplicablePhases.ts:64–76` は直近の非 null（前段も含む）を生で返す。これだけを `summaryPlain` 1 回＋LF。Base だけを継承する時は prop を再解釈しない | 表示する Phase ごとに更新。保留中は下書きを表示して土台は維持。Base 継承中の未編集欄は継承元の変更を反映 |
| `DetailsTab.tsx:539–547` | `bodyReloadToken` による同一 Phase の取り込みも上と同じ。store の同一 ID 更新だけでは差し替えない | 既存の表示差し替え時だけ更新。保留中は更新しない |
| `DetailsTab.tsx:704–738,805–811,862–869` | 再読み込み・保持で未編集の欄を取り直す。対象が一致すれば解決値、異なれば `latest.summaryOverride` を平文化＋LF | 欄に反映した時だけ更新。本文・版・競合の条件は維持 |
| `DetailsTab.tsx:680–685,979–999`、`phaseDraftRestore.ts:39–57,169–190` | 退避・保留・入力は平文。再変換なし。`phaseDraftBase` の生値は照合専用 | 変更しない |
| `DetailsTab.tsx:561–577,880–888` | 保存した下書きは平文。再変換なし | 成功時に送った平文で更新。失敗・省略時は維持。中央が本文を持つ時の保持の直送は変更しない |
| `DetailsTab.tsx:210–240,939–945,1101–1114` | プレビューは `electron/shared/readDomain/features/codex/phaseResolver.ts:133–135` で既に平文化。表示は LF のみ | 読むだけ |
| `TimelineTab.tsx:93–104,187–195,218,454–456,513–519,620–623` | 一覧の引用は生値から 1 回＋LF。露出量計算は `phaseResolver.ts:270–271` で別に 1 回。編集 state と dialog prop は行そのもの（生） | 年表は土台なし |
| `PhaseDialog.tsx:60–68,102–110,131–165,299–325` | 開いた写し／store の行の `summaryOverride` を 1 回＋LF。null は無効、空は有効。入力・チェックの往復は平文 | 未編集時は表示とともに追従。触った時の表示を比較用、行の生値を競合判定用に保持 |
| `../phaseStore.ts:311–355,484–566`、`../phaseApi.ts:212–260` | 読み直し・patch・履歴は生値のまま。表示用の変換なし | store 更新自体では詳細の土台を動かさない |

## 保存入口 × 状態

各セルの ID がパラメーター試験の名前。A/F/U/S は `pendingDraftReload.test.tsx`、D は `PhaseDialog.staleContent.test.tsx`。P＝平文（CRLF・CR を含む）、M＝出典付き文書、N＝継承、E＝明示空。`=` は触って復元、`≠` は変更。`無`＝概要キー無し、`値`＝変更した平文、`0`＝完了時 dirty なし（他の保留なし）。詳細の `無` は書込み自体がなく、ダイアログの `=` は label だけ変更して概要キーが無いことも検査する。

| 入口 | P 同 | P 違 | M 同 | M 違 | N 同 | N 違 | E 同 | E 違 |
|---|---|---|---|---|---|---|---|---|
| 自動 A | AP= 無/0 | AP≠ 値/0 | AM= 無/0 | AM≠ 値/0 | AN= 無/0 | AN≠ 値/0 | AE= 無/0 | AE≠ 値/0 |
| 明示 flush F | FP= 無/0 | FP≠ 値/0 | FM= 無/0 | FM≠ 値/0 | FN= 無/0 | FN≠ 値/0 | FE= 無/0 | FE≠ 値/0 |
| 離脱 flush U | UP= 無/0 | UP≠ 値/0 | UM= 無/0 | UM≠ 値/0 | UN= 無/0 | UN≠ 値/0 | UE= 無/0 | UE≠ 値/0 |
| Phase 切替後 S | SP= 無/0 | SP≠ 値/0 | SM= 無/0 | SM≠ 値/0 | SN= 無/0 | SN≠ 値/0 | SE= 無/0 | SE≠ 値/0 |
| ダイアログ D | DP= 無/0 | DP≠ 値/0 | DM= 無/0 | DM≠ 値/0 | DN= 無/0 | DN≠ `''`/0 | DE= 無/0 | DE≠ `null`/0 |

- T1：M の往復・未入力で生値、mark、版、履歴、store を維持。T2：DM= と名前だけの確定で端の空白も維持。T3：N の往復後も Base を継承。T4：DN≠ と DE≠ は空と null を区別。
- T5：P の両側を LF にそろえ、改行差で書かない。T6：文書内の `{"type":"doc"}` を再解釈しない。切替・読み直し・同一項目更新・保存後に旧値を打っても、古い土台で省かない。
- 自動・明示・離脱は既存の `useAutoSave` が予約・直列化・停止・再試行を管理。切替では元の Phase の Map に残って次の保存で処理。新しい待機・再取得・終了処理・窓間状態は作らない。

## S1 の既存期待の置換

| `DetailsTab.test.tsx` | 変更前 | 変更後 | 理由 |
|---|---|---|---|
| 653,672–674（preview=false） | `toHaveValue(summaryDocFromPlain('{"type":"doc"}'))` | `toHaveValue('{"type":"doc"}')` | 直接上書きの入力欄は外側の文書だけを開く。fixture とプレビュー期待は維持 |
| 202–216,1042,1084（競合後の読み直し） | `getByDisplayValue(markedSummary)` | `getByDisplayValue('{"type":"doc"}')` | 出典付きの保存値から取り込んだ文字列を検査。本文・競合・dirty・書込みなしの検査は維持 |

`:602` は生値の検査、`:606–622` は Base prop の検査なので変更しない。
