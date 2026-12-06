# A3 ④：承認待ちの回の中断後の再開と、承認カードの出し直し（決定記録・案）

2026-12-07、Mastra の担当の起案。状態は**案**で、コードは変えない（docs だけの PR）。画面に見える点 V0〜V6 は**利用者が確認済み**（問 137・138、2026-12-07、contracts `f007b0705`。全て推奨の選択肢）。残る確認は V7 の測定だけ（第 9 節）。
関連：[A3 の決定記録](a3-durable-agentrun-decisions.md)（DR-A3-6・8・15・21・26・31、5-3 系、PR 5）、[A2 の承認](gate-a2-approval-decisions.md)（DR-A2W-4・7・8・12）、[A2 の loop 配線](gate-a2-loop-wiring-decisions.md)（DR-A2L-7・9）、[A2 のカード](gate-a2-card-decisions.md)。
問 127 の回答（「両方できるように作る」）は `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md` の「問 127」に記録がある（commit `9d0409c15`）。

## 0. 範囲と前提

- **対象は legacy 経路だけ。** Mastra 経路はこの DR では決めない。今は `resumable=false`（DR-A3-8、DR-A3-15 の「Mastra の経路」の項、A3 DR の 501 行）で、承認待ちの出し直しと生成途中からの再開は、旗 L の条件として [移行計画](mastra-migration-plan.md) の 13a「再入の実装と実証」が持つ。ここで「破棄だけ」とは決めない。
- 旗（A3 の記録・A2 の承認・4c の再開）は閉じたまま。実装は各旗の内側に置き、旗を開けるのは利用者に伺ってから。
- 前提の PR：#1529（PR-2a：満了の回の行と理由の印）、A3 の 5-3d（記録がそろっているかの判定。4 本とも merge 済み：#1465、#1486・#1490、#1502、#1511）・5-3e（`ledgerCoveredByCheckpoint` の呼び手）と第 3 段の adopt、SessionTasks の第 3 段（実 main の往復）。
- 担当：再開の判定・突き合わせ・Native の読み＝Mastra（A3）。待ちの結び直しとカードの作り直し＝SessionTasks（共通の main）。loop の再開と本文の保存の分岐＝Pub-G Gap（承認 DR の分担、130 行）。

## 1. 不変条件

- **I1 保存した承認は認可に使わない。** 再表示したカードへの作者の回答は、Gate A の交換（main が対象を読み直して照合し、一回限りの capability を memory に出す）を通る。
- **I2 再開の入口は claim（`claim_run`）だけ。** claim は pending の承認があれば Run を `waiting_approval` に、無ければ `running` に戻す。Interaction は触らない。承認の回答を claim に載せることは拒まれる（`AGENT_RUN_APPROVAL_ANSWER_NOT_ALLOWED`）。
- **I3 突き合わせで決められない状態は「止めて作者に見せる」。** 再開せず、破棄の道は残す。AI に「未実行」を返して先へ進めない（DR-A2W-8）。
- **I4 実行したか分からない書き換えを二度実行しない。** claim の前に台帳と checkpoint を突き合わせ（`ledgerCoveredByCheckpoint`）、必要なら main の commit 照会で閉じてから `resume` を呼ぶ（5-3b・5-3e）。
- **I5 行の metadata は助言で、権限ではない。** renderer が書く行の印は、再開の権限の根拠にしない。権限は Run の行（status・owner・version・`resumable`）と Gate A だけが持つ。行の印は「この行は途中の保存か」を読むためだけに使い、誤っても再開は gate・台帳・claim を通らなければ起きない。

## 2. 既に決まっていること・実際に確かめたこと

- 分担と再表示の持ち主：承認 DR 130 行。DR-A2W-7（claim と台帳・待ちの照合は Mastra、カードの作り直しは共通の main、loop が元の順で進める）、DR-A2W-8（落ちた時の 4 つの場合）、DR-A2W-4（待つ相手が無い状態 `suspended`。保存した `target_basis` が今も合う時だけ作り直す）、DR-A2L-9（30 分満了は `abandoned` を 1 回だけ送り、pending を残す）。
- **Native に新しい取引は要らない（`claim_run`・`decide_approval`・`invalidate_approval` の確認）。** `claim_run`（`agent_runs.rs`）は pending の承認があると Run を `waiting_approval` に、無ければ `running` にし、`interrupt_reason` を消し、`execution_owner` を新 owner にして `version` を 1 つ進める。`decide_approval`・`invalidate_approval` は新 owner と新 version で通る。`request`・`target_basis` を空にするのは終端の遷移だけ（`CLEAR_TERMINAL_INTERACTIONS_SQL`）で、`interrupted` では残る。Rust の試験が「中断（承認 pending）→ 回答つき claim は拒否 → claim → claim 後の承認／失効」まで固定している（`agent_runs_schema_tests.rs`）。この確認は **Native の関数に限る**（試験は素の `start_run`）。
- **製品の記録器は、承認待ちの回を `resumable=1` のまま残す。** `agentRunMarkNotResumable` の呼び手は 4 つで、理由は `checkpoint_write_failed`・`hidden_source_read`・`ledger_write_failed` の 3 つだけ（`agentRunRecorder.ts`）。製品の通しは第 10 節の実 Native の spec で確かめる。
- 再開の今の判定：`agentRunResume.ts` の `beforeResponse` は、台帳が 0 件・`waitingFor` が無い・`checkpointStep ≥ 1`・route が legacy・`resumable`・保存済みの assistant 行が完全でない、の全部を求める。台帳のある回は `not_resumable` になる。
- カードの作り直しの入力は checkpoint でなく**台帳と Interaction**にある：台帳の行（`canonical_args`・`args_digest`・`name`・`execution_id`）と、`get_pending_approval` の戻り（`interaction_id`・`version`・`execution_id`・`tool_call_id`・`tool_name`・`args_digest`・`target_basis`）。Interaction の行には `request`（要約）も残るが、`get_pending_approval` は返さない。checkpoint の応答は `toolUseIds` だけを持つ。phase `approval` は検証が受理するが書き手が無く、型にも無い。④は使わない（局面は `batch`／`awaiting_response`）。

## 3. 再開の分類（DR-A3R-1）

`agentRunResume.ts` の判定を 2 種にする。

- `before_response`：今のまま。
- `batch_resume`（新）：台帳のある回の再開。承認待ちの回はこの一部（pending が 1 件ある場合）で、pending が無い場合（承認が済んだ後・使用の途中・結果待ちの途中）も同じ分類で届く。次の**すべて**を満たす回。
  1. Run が `interrupted`（中断の語は問わない。`interrupted` は終端でなく、承認の記録は残る）、route が legacy、`resumable=1`。
  2. pending の Interaction が 0 件か 1 件。1 件なら承認で、第 5 節の「出し直し」の行に当たる。
  3. checkpoint の局面が `batch` か `awaiting_response` で、`ledgerCoveredByCheckpoint`（5-3e）が真。`terminal`（応答だけで終わった）と `question`（Q10・5-3g）はここに含めない。
  4. 台帳の全行が第 5 節の表で「再開できる」行に当たる。当たらない行が 1 つでもあれば `not_resumable`（I3）。
  5. 起点の user 行が保存済み。assistant 行は「無い」か「部分保存」（第 7 節）。**完全保存なら `not_resumable`**（今の「内容は会話に残っています」の帯のまま。DR-A3-31 の 7）。
  6. **5-3d の「記録がそろっている」の判定を通る。** 未対応の道具（`search_codex`・Chronicle の読み 4 本・`run_research`・Codex の作成更新の応答。A3 DR の 5-3d の「未対応」の項）を手前で呼んだ回や、表に無い道具を呼んだ回は、続けられない。この条件で、問 122・127 の「続ける」が実際に届く範囲が決まる（第 9 節の V7）。
- 既存の gate（`checkGates`：provider・license・AI 方針・接続先の変化・鍵）はそのまま通す。「作者の Stop・権限が変わった回」を変えない（問 127 の範囲）。
- **帯の分類は 2 か所にある。** 帯の分類（`agentRunInterrupted.ts` の `classify`。`checkpoint.beforeResponse` なら phase `resumable`）と、再開の判定（`agentRunResume.ts` の `beforeResponse`）。`batch_resume` は**両方**に足し、同じ判定を共有する（片方だけ通ると「続ける」が出て押すと拒まれる、または出ない）。
- **wire の形（実装の PR 4 で足す）：** 帯の状態（`agentRunResumeWire.ts` の `isStatusResult`。キーは `exactKeys` で固定）に `resumeKind: "before_response" | "batch_resume" | null` を足し、`resumable` の時だけ語、それ以外は `null`。phase は増やさない（`resumable === (phase === "resumable")` の不変条件は保つ）。今の検証は `resumable` に `waitingFor === null` を求めるので、`batch_resume` の時だけ `waitingFor` が `null` か `"approval"` を許し（`user_question`〔Q10・5-3g〕は含めない）、`before_response` は今のまま `null` を求める。`contentAvailable === true` は両方で求める。
- 結果は帯の状態の `resumeKind`（`before_response`／`batch_resume`）として返す。wire の語が 1 つ増える。**技術判断（2026-12-07、統合が了承）：** main と renderer の間の内部の語で、送信先・保存範囲・認可を広げず、新しい authority にならない。`resumeKind` は main が導いた値を返すだけで、再開の IPC は main が判定し直し、renderer が渡す値は受けない。承認・実行の可否は変えない（変えるなら PR の前に統合へ知らせる）。

## 4. 再開の流れ（legacy）

1. 作者が「続ける」を押す（4c、新しい操作 ID）。
2. main が第 3 節の判定を通し、台帳を第 5 節の表で突き合わせる（`reconcileApprovalLedger`、純関数）。
3. 通れば claim。pending があれば `waiting_approval`、無ければ `running`。通らなければ `not_resumable`（帯は破棄だけ）。
4. 突き合わせの結果に従い、道具ごとに：カードの出し直し、固定の結果、commit 照会、止めて見せる、のどれか。
5. 作者の回答は Gate A の交換へ（I1）。承認なら capability が出て、loop が元の順で実行する。

## 5. 台帳と承認の突き合わせ（DR-A3R-2）

道具 1 件ごとに、Interaction の状態を主に、capability と実行の状態を従に見る（capability は `not_issued → awaiting_approval → issued → consumed`、実行は `pending → committed／failed`）。順は checkpoint の最後の応答の順。**表の全行は `batch_resume` で届く**（pending が無い行では claim は `running`）。

| Interaction                                     | capability／実行                                       | 動作                                                                                                       | 出典・理由                                                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| なし                                            | `not_issued`／`pending`                                | 通常どおり実行へ（承認が要る道具は関門が新しく開く）。結果が checkpoint にある道具は実行しない             | 5-3b の `resume` の規則                                                                                                                    |
| なし                                            | `awaiting_approval`／`pending`                         | 未実行の固定結果                                                                                           | DR-A2W-8 の末文                                                                                                                            |
| なし                                            | `issued`・`consumed`                                   | 止めて見せる                                                                                               | 起きない形。I3                                                                                                                             |
| `pending`                                       | `not_issued` か `awaiting_approval`／`pending`         | **カードの出し直し**（第 6 節）                                                                            | DR-A2W-4・8。`open_approval` は台帳の capability を動かさないので `not_issued` も起きる（承認の交換の多段の窓、DR-A3-26、A3 DR の 707 行） |
| `pending`                                       | `issued`・`consumed`                                   | 止めて見せる                                                                                               | 承認の記録の前に許可は出ない。I3                                                                                                           |
| `resolved`（approved）                          | `not_issued`・`awaiting_approval`・`issued`／`pending` | 未実行の固定結果。承認は再利用しない                                                                       | DR-A2W-8。I1                                                                                                                               |
| `resolved`（approved）                          | `consumed`／`pending`                                  | main の commit 照会：commit 済みなら実行済みとして返す、無ければ未実行の固定結果、**不明なら止めて見せる** | DR-A3-6、DR-A2W-8、I4                                                                                                                      |
| `resolved`（approved）                          | 実行が `committed`／`failed`                           | 台帳の状態から固定の結果（commit 済みは本文なしの「実行済み」、失敗は失敗）                                | DR-A3-6。checkpoint に結果が無い場合                                                                                                       |
| `resolved`（rejected）・`superseded`・`expired` | `pending`                                              | その語の固定文を返す（実行していないことが決まっている）                                                   | DR-A3-15 の「落ちた後の再開」（A3 DR の 495–497 行）。文言は A2                                                                            |
| 上のどれにも当たらない（`cancelled` を含む）    |                                                        | 止めて見せる                                                                                               | I3                                                                                                                                         |

**DR-A3-26（A3 DR の 707 行）との読み替え（DR-A3R-3）。** 707 行の「承認が完了していない台帳は、実行せずに承認を出し直す」は、`resolved` の行にも当たる読みだった。DR-A2W-8（承認の記録の後、使用の記録の前は未実行の固定結果）を採り、707 行の「出し直す」は **Interaction が `pending` の行にだけ**当てる。理由：`resolved` の行を出し直すと保存した承認の再利用に近づく（I1）。作者が承認していたのに、AI が提案し直すまで何も起きない見え方（「もう一度聞かれる」）は、V2 として利用者が確認済み（問 137、残る制限として公開の説明に書く）。

## 6. カードの出し直し（DR-A3R-4）

- **入力：** claim 後の `get_pending_approval`（第 2 節の欄）と、台帳の行。
- **作るのは共通の main（SessionTasks）。** ④が渡す：`{ runId, interaction, ledgerEntry }`。返り値は `opened`（カードと期限）／`superseded`／`unavailable`。
- **照合：** 保存した `target_basis` を今の対象の読みと比べる。合わなければ `invalidate_approval(superseded)` で Interaction を閉じ、固定文を返す（DR-A2W-4）。合えば同じ Interaction のカードを新しい待ちとして開く。
- **期限：** 出し直したカードは新しい 30 分。前のカードの満了は引き継がない。再び満了すれば、同じ形でもう一度中断する（問 127：再開した回の 2 回目の放置の印の置き場）。
- **古いカード：** 前の process・前の owner のカードへの回答は拒まれる。`close_approval`（`agent_runs.rs`）の CAS は、Interaction の行（`interaction_id`・`run_id`・`kind='approval'`・`status='pending'`・Interaction の version）と、Run の行（`execution_owner`・`status='waiting_approval'`・**Run の version**）を比べる。Interaction に owner の列は無い。`claim_run` は Run の owner を新 owner にして Run の version を +1 するので、古いカードは同じ process でも Run の version の違いで拒まれる。一方 Interaction の version は claim で動かない（`user_question` に回答を載せる時だけ動く）。
  - 出し直したカードに持たせる値：Run の version＝claim の返り値（`ClaimResult`）の version、Interaction の version＝claim 後の `get_pending_approval` の version、owner＝新 owner。Run の version に Interaction の version を入れると必ず拒まれる。
  - 承認待ちの間に Run の version は動かない（`touch_activity` は上げない）。`decide_approval`・`invalidate_approval` は同じ引数で、閉じると Run は `running` に戻って version が +1 され、返り値の `RunState` を loop へ渡す。
  - `superseded` の判定（共通 main）は返すところまで。`invalidate_approval(superseded)` の呼び出しは claim を持つ④（A3）が行う（共通 main は Run の claim を持たない。SessionTasks の提案、2026-12-07）。
  - カードの材料は台帳の `canonical_args` だけ（モデルが再送した args は使わない）。`canonical_args` から `args_digest` を再計算し、Interaction と台帳の両方と合わなければ `unavailable`（整合が崩れた扱い）。`target_basis` が今の対象と合わない時だけ `superseded`。対象が読めない時は `unavailable`。
  - 期限は main 側のタイマーだけ（`agent_run_interactions` に期限の列は無い）。出し直しは「既存の Interaction ID と version を待ちの Map に登録し、タイマーを 30 分で始め直す」で足り、Native の口は増えず、`open_approval` も呼ばない（pending は 1 件で重複して開けない）。
- **複数の道具：** 1 本ずつ元の順で（DR-A2L-7）。出し直しの対象は最初の `pending` の 1 件で、続きは回答の後に進める。
- **claim の前にカードを作らない。** カードは claim を通った回にだけ作る（DR-A2W-7）。

## 7. 本文を残した再開（問 127 (c)、DR-A3R-5）

- 満了の回は、#1529 により assistant 行が**部分保存**（本文＋`stopped: true`・`stop_reason: "approval_timeout"`）される。今は、保存済みの行を見ると再開させない読み手が複数ある。**既存の意味のまま足すだけでは、再開した回の取りこぼしが残る**ので、読み手を洗い出して決める。
- **部分保存の定義。** assistant 行があり、metadata が JSON として読め、`stop_reason == "approval_timeout"` または `resuming == true`。
- **読み手と、部分保存の行での結果**（`assistant_message_complete` は今「本文あり、または metadata あり」）：

| 読み手                 | 場所                                                                                                     | 今                                                                            | 部分保存の行で要る結果                                                                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 `finalizing` の回収 | Rust `recover_run_in_tx`（`FinalizingEvidence`）。記録器の中断（`readTurnPersistence`）と他 owner の回収 | user と assistant が完全保存なら終端（finalized）にする                       | **終端にしない。** 再開した回が `finalizing` で落ち、最終の保存の前だと、途中の本文だけで回を完了にしてしまう                                                                 |
| R2 帯の分類            | `agentRunInterrupted.ts` の `assistantContentPresent`（`saved_pending_discard`）                         | 本文があれば「保存済みで破棄待ち」                                            | 部分保存なら「保存済み」にしない。応答前の再開の帯（`resumable`）にも使わず `not_resumable`（claim の `beforeResponse` と同じ判定。台帳のある回は `batch_resume` が別に扱う） |
| R3 閉じる前の照合      | 同 `readPersistence` の `finish_replay`（`userMessageComplete && assistantMessageComplete`）             | 完全保存なら閉じてよい                                                        | 部分保存は閉じない                                                                                                                                                            |
| R4 再開の判定          | `agentRunResume.ts` の `beforeResponse`（`saved.assistantMessageComplete`）                              | 完全保存なら再開しない                                                        | `before_response` は変えない。`batch_resume` は部分保存を許す                                                                                                                 |
| R5 TS の検査           | `agentRunInterrupted.ts` の `readPersistence`、5-4b-2 の `createNativeTurnPersistenceReader`             | `assistantContentPresent && !assistantMessageComplete` は不正な形として投げる | 部分保存なら有効（欄 `assistantPartial` を見て通す）                                                                                                                          |

- **決定：** Native の `read_turn_persistence` で、**`assistant_message_complete` から部分保存の行を外し**（部分保存は「完全保存ではない」）、**欄 `assistant_partial` を足す**。R1・R3 は欄を変えるだけで正しく動く。R2 は `assistantContentPresent && !assistantPartial` に、R5 は不正な形の条件を `… && !assistantPartial` に直す。印の無い行（本文なし＋metadata の行を完全保存と数える）の意味は変わらず、5-4b-2 の実 Native の spec は通り続ける。
- **`resuming` の印。** 再開の claim が通った後、renderer が同じ行（同じ ID）の metadata から満了の印を外して `resuming` を付ける（帯の「中断しました」を消すため）。claim と印の書き込みの間で落ちても、満了の印が残るので部分保存のまま。最終の保存は metadata を**置き換え**（混ぜない）、印は消えて完全保存になる。
- **後始末：** 再開した回が承認待ち以外の形で落ち、作者が破棄を選んだ時は、破棄の経路（Pub-G Gap の PR-2b）が `resuming` を外す。
- **残る穴：** 最終の保存が済み、Run の終端の通知が届く前に落ちると、Run は `interrupted`・行は完全保存で、再開できない（今の「内容は会話に残っています」と同じ。二重実行を避ける向き）。
- **renderer の `validAssistant`：** 緩めるのは Pub-G Gap の PR-2b。根拠は main の分類（`resumeKind === "batch_resume"`）で、行の metadata ではない（I5）。
- 作者の Stop（`cancelled`）と権限が変わった回は対象外のまま（問 127 の範囲）。
- **以前の案との違い：** 旗の前の一覧の問 127 (c) の行と loop DR の 75 行は「A3 は既存の保存済みの条件で足りる」と読める書き方だった。上の R1・R2 の穴があるので、**Native の狭めと欄の足しを A3 の Rust で行う**に改める。Pub-G Gap には変更として明示する。

## 8. 継ぎ目と PR の分け方

| 順  | 内容                                                                                                                                                                          | 担当                   | 備考                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------- |
| 1   | この DR（docs だけ）                                                                                                                                                          | Mastra                 | 先に SessionTasks・Pub-G Gap・統合へ送る |
| 2   | Native：`assistant_partial` の足しと `assistant_message_complete` の狭め（Rust と試験）、TS の R2・R5（`agentRunInterrupted.ts`・5-4b-2 の reader）、実 Native の spec の足し | Mastra                 | 印の無い行の意味は変えない               |
| 3   | 5-3d の判定の入口、5-3e（`ledgerCoveredByCheckpoint` の呼び手、計数の下限）、第 3 段の adopt（台帳から道具名・計数の下限を作り直す）                                          | Mastra                 | ④の前提。claim の前の突き合わせ          |
| 4   | main：`batch_resume` の分類、`reconcileApprovalLedger`（第 5 節の表を総当たりで試験）、`resumeKind` の wire                                                                   | Mastra                 | wire の語の足しは統合へ                  |
| 5   | 待ちの結び直しとカードの作り直し（第 6 節の `opened`／`superseded`／`unavailable`）                                                                                           | SessionTasks           | 実 main の往復は第 3 段                  |
| 6   | `validAssistant` の緩和、`resuming` の印の書き込み・破棄時の除去、最終の保存で metadata を置き換える、loop の再開の結果の受け取り                                             | Pub-G Gap              | PR-2b。#1529 の後                        |
| 7   | 実 Native の往復の spec：中断（承認 pending）→ claim → 出し直し → 回答 → capability → 実行が 1 回                                                                             | Mastra と SessionTasks | 旗は閉じたまま。実機は旗の前             |

- 起動時 JS（renderer の gzip）は、2・3・4 では増えない（main と Native）。6 は Pub-G Gap の PR で、遅延読み込みの chunk に置く。
- main.cjs の byte は、4 で純関数と分類を足す分だけ増える。実装の PR ごとに前後を測って書く。
- GDX-PRECHECK-001：新しい送信先・保存範囲の拡大・閾値の変更は無い。記録は既存の `agent_runs`・`agent_run_interactions` の範囲で、`assistant_partial` は既存の行を読む欄の足しだけ。A3 は NIR-1 の委任の外。wire の語の足し（`resumeKind`）は main と renderer の間の内部の語で、送信先・保存範囲・認可を広げず、技術判断として統合が了承した（2026-12-07）。画面に見える点は V0〜V6 が確認済み。

## 9. 画面に見える点（V0〜V6 は確認済み、V7 は測定）

問 137（V0〜V4）と問 138（V5・V6）は、2026-12-07 01:24〜01:26 に利用者が全て推奨の選択肢を選んだ（原文は contracts `f007b0705` の `user-confirmation-2026-11-26-integrator-s11-leftovers.md`。統合者が会話記録から機械的に取り出した）。確認の範囲は legacy 経路の再開の見え方だけで、旗を開けるかは範囲外。

- **V0 再起動・切替・窓閉じの後も出し直す（確認済み）。** 止まった会話に「続ける」が出て、押すと承認カードがもう一度出る。承認すれば変更は 1 回だけ実行される。承認は使い回さない。A3 DR の表 5・14 の「旗の前に提示する」は、この問で提示済み。
- **V1 実行できたか分からない時は、詳しい文言で止める（確認済み）。** カードは出さず、AI にも続けさせない。「この変更を実行できたか確認できませんでした。対象を開いて確かめてから、必要ならもう一度頼んでください。」（承認 DR 154 行の未決を、この文言で閉じる。持ち主は④）。
- **V2 承認の後に落ちた回は、AI に未実行と返す（確認済み）。** AI が提案し直したら新しいカードが出る。「承認したのにもう一度聞かれる」ことがある。これは**残る制限として公開の説明に書く**（release notes の草稿 ④ に 1 行足した）。「同じカードをすぐ出す」（承認の記録の取引の変更を含む）は選ばれていないので、**承認の取引は変えない**。
- **V3 対象が変わっていたら、カードを出さない（確認済み）。** 「対象が変わったため、この変更は実行しませんでした。」と出す。
- **V4 出し直したカードの期限は、新しい 30 分（確認済み）。** 前のカードの満了は引き継がない。
- **V5 止まってからの期間に上限は置かない（確認済み）。** 止まった回が残っている限り続けられる。古さによる事故は、対象の版の照合ともう一度の承認で防ぐ。
- **V6 同じ会話に別の動いている回がある時は、続けられない（確認済み）。** 「続ける」は押せず、「別の回が実行中のため続けられません。終わってから続けられます」と出す（claim は `AGENT_RUN_ACTIVE_SESSION_EXISTS` で拒まれる。帯の文言は 4c が持つ）。
- **V7 続けられない回の範囲。** 承認待ちで止まった回でも、手前で `search_codex` などの未対応の道具を呼んでいた回は続けられない（第 3 節の 6）。書き換えの前に `search_codex` を呼ぶ回は多いので、「続ける」が届く範囲が狭い恐れがある。旗の前に、合成会話の代表的な書き換えの回で、未対応の道具が手前にある割合を測り、狭ければ 5-3d の対応の優先順位を統合と決める。

## 10. 試験の合格条件（実装の PR で満たす）

- 第 5 節の表の全行（Interaction の 7 状態〔なし・`pending`・approved・rejected・`superseded`・`expired`・`cancelled`〕×capability の 4 状態×実行の 3 状態の直積）を `reconcileApprovalLedger` の試験で総当たりにし、表に無い組が「止めて見せる」になる。
- `batch_resume` の分類：第 3 節の 1〜6 の各条件を 1 つずつ外した時に `not_resumable` になる（変異で確かめる）。
- 実 Native：中断（承認 pending）→ claim → `waiting_approval` → 出し直し → 回答 → 承認 → 実行が 1 回。古い owner のカードへの回答は拒まれる。製品の記録器を通した回で `resumable` が 1 のまま残る。
- `assistant_partial`：満了の印・`resuming`・印なし・metadata が JSON でない・assistant 行なしの 5 通りを実 Native で。印の無い行の `assistant_message_complete` の値は変わらない。部分保存の行の `finalizing` の回収が終端にならない（R1）。
- 5-3e の合格条件（計数の下限、ledger の被覆）は A3 DR の 5-3a の項のとおり。

## 11. 未確認（実装の前に確かめる）

- #1529 が書く metadata の欄名（`stopped`・`stop_reason`）と、PR 本文の記述が一致すること（PR は未 merge）。
- `updateToolCall` による capability の更新と `open_approval` の順（第 5 節の `pending`／`not_issued` の窓を実 main で再現できるか）。
- 台帳の `committed`／`failed` で checkpoint に結果が無い行を、固定の結果にする文言の持ち主（A2 と相談）。
- 問 118・122・125 の回答の原文との照合。この起案で読んだのは問 127 だけ。
- 第 3 節の 6 の入口で足りない道具が見つかれば、V7 の測定の結果と一緒に統合へ知らせる（5-3d の 4 本は merge 済み）。
