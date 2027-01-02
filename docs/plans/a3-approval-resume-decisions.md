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
  4. 台帳の全行が第 5 節の表で「再開できる」行に当たる。当たらない行が 1 つでもあれば `not_resumable`（I3）。**この判定は claim の前に決まる行だけで行う**（commit 証跡の照会は現在の owner に限られ、claim の前は読めない。第 12 節の DR-A3R-6）。
  5. 起点の user 行が保存済み。assistant 行は「無い」か「部分保存」（第 7 節）。**完全保存なら `not_resumable`**（今の「内容は会話に残っています」の帯のまま。DR-A3-31 の 7）。
  6. **5-3d の「記録がそろっている」の判定を通る。** 未対応の道具（`search_codex`・Chronicle の読み 4 本・`run_research`・Codex の作成更新の応答。A3 DR の 5-3d の「未対応」の項）を手前で呼んだ回や、表に無い道具を呼んだ回は、続けられない。この条件で、問 122・127 の「続ける」が実際に届く範囲が決まる（第 9 節の V7）。**追補：列挙した道具は DR-A3R-28〜30・32 で、必要な記録がそろえば続けられるようになった。**
- 既存の gate（`checkGates`：provider・license・AI 方針・接続先の変化・鍵）はそのまま通す。「作者の Stop・権限が変わった回」を変えない（問 127 の範囲）。
- **帯の分類は 2 か所にある。** 帯の分類（`agentRunInterrupted.ts` の `classify`。`checkpoint.beforeResponse` なら phase `resumable`）と、再開の判定（`agentRunResume.ts` の `beforeResponse`）。`batch_resume` は**両方**に足し、同じ判定を共有する（片方だけ通ると「続ける」が出て押すと拒まれる、または出ない）。
- **wire の形（実装の PR 4 で足す）：** 帯の状態（`agentRunResumeWire.ts` の `isStatusResult`。キーは `exactKeys` で固定）に `resumeKind: "before_response" | "batch_resume" | null` を足し、`resumable` の時だけ語、それ以外は `null`。phase は増やさない（`resumable === (phase === "resumable")` の不変条件は保つ）。今の検証は `resumable` に `waitingFor === null` を求めるので、`batch_resume` の時だけ `waitingFor` が `null` か `"approval"` を許し（`user_question`〔Q10・5-3g〕は含めない）、`before_response` は今のまま `null` を求める。`contentAvailable === true` は両方で求める。
- 結果は帯の状態の `resumeKind`（`before_response`／`batch_resume`）として返す。wire の語が 1 つ増える。**技術判断（2026-12-07、統合が了承）：** main と renderer の間の内部の語で、送信先・保存範囲・認可を広げず、新しい authority にならない。`resumeKind` は main が導いた値を返すだけで、再開の IPC は main が判定し直し、renderer が渡す値は受けない。承認・実行の可否は変えない（変えるなら PR の前に統合へ知らせる）。

## 4. 再開の流れ（legacy）

1. 作者が「続ける」を押す（4c、新しい操作 ID）。
2. main が第 3 節の判定を通し、台帳を第 5 節の表で突き合わせる（`reconcileApprovalLedger`、純関数）。
3. 通れば claim。pending があれば `waiting_approval`、無ければ `running`。通らなければ `not_resumable`（帯は破棄だけ）。main は claim 後の状態として `waiting_approval` も受ける（第 12 節の DR-A3R-9）。
4. 突き合わせの結果に従い、道具ごとに：カードの出し直し、固定の結果、止めて見せる、のどれか。**commit 照会はこの段では行わない**（claim の後の別の段。第 12 節の DR-A3R-6）。
5. 作者の回答は Gate A の交換へ（I1）。承認なら capability が出て、loop が元の順で実行する。

## 5. 台帳と承認の突き合わせ（DR-A3R-2）

道具 1 件ごとに、Interaction の状態を主に、capability と実行の状態を従に見る（capability は `not_issued → awaiting_approval → issued → consumed`、実行は `pending → committed／failed`）。順は checkpoint の最後の応答の順。**表の全行は `batch_resume` で届く**（pending が無い行では claim は `running`）。

| Interaction                                     | capability／実行                                       | 動作                                                                                                                   | 出典・理由                                                                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| なし                                            | `not_issued`／`pending`                                | 通常どおり実行へ（承認が要る道具は関門が新しく開く）。結果が checkpoint にある道具は実行しない                         | 5-3b の `resume` の規則                                                                                                                    |
| なし                                            | `awaiting_approval`／`pending`                         | 未実行の固定結果                                                                                                       | DR-A2W-8 の末文                                                                                                                            |
| なし                                            | `issued`・`consumed`                                   | 止めて見せる                                                                                                           | 起きない形。I3                                                                                                                             |
| `pending`                                       | `not_issued` か `awaiting_approval`／`pending`         | **カードの出し直し**（第 6 節）                                                                                        | DR-A2W-4・8。`open_approval` は台帳の capability を動かさないので `not_issued` も起きる（承認の交換の多段の窓、DR-A3-26、A3 DR の 707 行） |
| `pending`                                       | `issued`・`consumed`                                   | 止めて見せる                                                                                                           | 承認の記録の前に許可は出ない。I3                                                                                                           |
| `resolved`（approved）                          | `not_issued`・`awaiting_approval`・`issued`／`pending` | 未実行の固定結果。承認は再利用しない                                                                                   | DR-A2W-8。I1                                                                                                                               |
| `resolved`（approved）                          | `consumed`／`pending`                                  | **止めて見せる**（claim の前は commit 証跡を読めない。claim 後の照会で「実行済み」「未実行」を分ける段は別、DR-A3R-6） | DR-A3-6、DR-A2W-8、I4                                                                                                                      |
| `resolved`（approved）                          | 実行が `committed`／`failed`                           | 台帳の状態から固定の結果（commit 済みは本文なしの「実行済み」、失敗は失敗）                                            | DR-A3-6。checkpoint に結果が無い場合                                                                                                       |
| `resolved`（rejected）・`superseded`・`expired` | `pending`                                              | その語の固定文を返す（実行していないことが決まっている）                                                               | DR-A3-15 の「落ちた後の再開」（A3 DR の 495–497 行）。文言は A2                                                                            |
| 上のどれにも当たらない（`cancelled` を含む）    |                                                        | 止めて見せる                                                                                                           | I3                                                                                                                                         |

**訂正（2026-12-09、DR-A3R-23）：** 上の表の「なし・`issued`／`consumed`＝起きない形」は誤り。依頼の無い書き換えの行は、DR-A3R-23 の表で読み替える。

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

実装前の調査（Codex の read-only、2026-12-07。第 12 節）で、当初の 3・4 を次のとおり組み直した。順は依存の順。

| 順  | 内容                                                                                                                                                                                                                                                                              | 担当                          | 備考                                                                                                    |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | この DR（docs だけ）                                                                                                                                                                                                                                                              | Mastra                        | #1534 で merge 済み                                                                                     |
| 2   | Native：`assistant_partial` の足しと `assistant_message_complete` の狭め、TS の R2・R4・R5、実 Native の spec                                                                                                                                                                     | Mastra                        | #1537。帯は部分保存の回を claim と同じ判定にそろえる                                                    |
| 3   | **判定の準備（5-3d／5-3e）**：`ledgerCoveredByCheckpoint` の呼び手、claim 時の計数の下限（結果がそろった応答の `tool_use` 合計 ≤ `totalCalls + userQuestionCalls`）、注入の判定の入口（欠落は「判定できない」）                                                                   | Mastra                        | 第 12 節の DR-A3R-7・8。`agentRunCheckpoint`・`agentRunInterrupted`・`agentRunResume` と試験            |
| 4   | **wire の先行：`resumeKind` の型と検証だけ**（main は当面 `before_response` か `null` だけを返す）、renderer の fixture（`exactKeys` に依存する試験）                                                                                                                             | Mastra                        | Pub-G Gap の PR-2b がこの型を待つ。renderer の gzip を前後で測る（第 12 節の DR-A3R-10）                |
| 5   | **第 3 段の adopt**：台帳から道具名・計数の下限を作り直す（#1548 で merge 済み。呼び手は 7）。claim の世代の扱いは 5b                                                                                                                                                             | Mastra                        | `agentRunRecorder`・`agentRunAdoptBatch`。3 に依存                                                      |
| 5b  | **注入の記録に「何回目の再開か」を足す**：checkpoint の注入の各到着に claim の世代を記録し、adopt した回の通知を許す（V8 の A）。保存は `agent_runs` の行の中の 1 欄                                                                                                              | Mastra（main と通知の送り手） | 5 に依存、7 の前。保存の形がそれを超えるなら先に統合へ（DR-A3R-8）                                      |
| 6   | **突き合わせ**：Interaction の読み、`reconcileApprovalLedger`（第 5 節の表を、道具の種別の軸を足して総当たり。commit 照会は含めない）                                                                                                                                             | Mastra                        | 3・5 に依存                                                                                             |
| 6b  | **claim の結果に保存済みバッチを載せる**（DR-A3R-11・13）。**6b-1** main 内の純関数（checkpoint・台帳・突き合わせ・判定から `batch` を畳む。wire なし）、**6b-2** wire の足し（`batch` は省略可。gzip を前後で測る）、**6b-3** claim への接続（claim に成功した持ち主にだけ返す） | Mastra（main）                | 3・5・6 に依存、5b と 7 の前。条件 4 つを PR 本文に書く。`canonicalArgs` の往復は 10 の spec で確かめる |
| 7   | **両入口の接続**：`classify` と `beforeResponse` に `batch_resume` を足し、`resumeKind` を `batch_resume` まで返す。`waiting_approval` の受理、`hasResponseAudit` の置き換え（DR-A3R-7・9）、`readInterruptedOrigin` から adopt への台帳の受け渡しもここ                          | Mastra                        | 4・5b・6b に依存。5b が間に合わない時は「2 回目の再開は止める」守りを入れる                             |
| 8   | 待ちの結び直しとカードの作り直し（第 6 節の `opened`／`superseded`／`unavailable`）                                                                                                                                                                                               | SessionTasks                  | 実 main の往復は第 3 段                                                                                 |
| 9   | `validAssistant` の緩和、`resuming` の印の書き込み・破棄時の除去、最終の保存で metadata を置き換える、loop の再開の結果の受け取り                                                                                                                                                 | Pub-G Gap                     | PR-2b。4 の型の後                                                                                       |
| 9b  | **破棄の時の行の特定**：main の Run close が、計画に assistant 行の参照（Run の `originAssistantMessageId`）を入れる。`resuming` の除去の対象を renderer の推測に頼らない（DR-A3R-12）                                                                                            | Mastra（main）                | 9 の前提。9 は Pub-G Gap（PR-2b）がこの参照を使う                                                       |
| 10  | 実 Native の往復の spec：中断（承認 pending）→ claim → 出し直し → 回答 → capability → 実行が 1 回                                                                                                                                                                                 | Mastra と SessionTasks        | 旗は閉じたまま。実機は旗の前                                                                            |

- 起動時 JS（renderer の gzip）：2・3・5・6・7 は main と Native なので増えない。**4 は `agentRunResumeWire.ts`（`electron/shared`）を変えるが、renderer（`src/lib/agentRunResumeApi.ts`・`src/lib/tauri.ts`・`ipcQueue.ts`・`src/application/chat/*`）も import しているので増えうる。** 前後を測り、余りが 500 を切るなら先に統合へ相談する（第 12 節の DR-A3R-10）。9 は Pub-G Gap の PR で、遅延読み込みの chunk に置く。
- main.cjs の byte は、3・5・6・7 で純関数と分類を足す分だけ増える。実装の PR ごとに前後を測って書く。
- GDX-PRECHECK-001：新しい送信先・保存範囲の拡大・閾値の変更は無い。記録は既存の `agent_runs`・`agent_run_interactions` の範囲で、`assistant_partial` は既存の行を読む欄の足しだけ。A3 は NIR-1 の委任の外。wire の語の足し（`resumeKind`）は main と renderer の間の内部の語で、送信先・保存範囲・認可を広げず、技術判断として統合が了承した（2026-12-07）。画面に見える点は V0〜V6 が確認済み。

## 9. 画面に見える点（V0〜V6・V8 は確認済み、V7 は測定）

問 137（V0〜V4）と問 138（V5・V6）は、2026-12-07 01:24〜01:26 に利用者が全て推奨の選択肢を選んだ（原文は contracts `f007b0705` の `user-confirmation-2026-11-26-integrator-s11-leftovers.md`。統合者が会話記録から機械的に取り出した）。確認の範囲は legacy 経路の再開の見え方だけで、旗を開けるかは範囲外。

- **V0 再起動・切替・窓閉じの後も出し直す（確認済み）。** 止まった会話に「続ける」が出て、押すと承認カードがもう一度出る。承認すれば変更は 1 回だけ実行される。承認は使い回さない。A3 DR の表 5・14 の「旗の前に提示する」は、この問で提示済み。（12-30 18:40 の回答で置き換え：再起動で持ち主の消えた承認待ちは閉じ、状態だけ cancelled にし、request・target_basis は終端まで残す。引数の全文が台帳に無い行だけは空にする。）
- **V1 実行できたか分からない時は、詳しい文言で止める（確認済み）。** カードは出さず、AI にも続けさせない。「この変更を実行できたか確認できませんでした。対象を開いて確かめてから、必要ならもう一度頼んでください。」（承認 DR 154 行の未決を、この文言で閉じる。持ち主は④）。
- **V2 承認の後に落ちた回は、AI に未実行と返す（確認済み）。** AI が提案し直したら新しいカードが出る。「承認したのにもう一度聞かれる」ことがある。これは**残る制限として公開の説明に書く**（release notes の草稿 ④ に 1 行足した）。「同じカードをすぐ出す」（承認の記録の取引の変更を含む）は選ばれていないので、**承認の取引は変えない**。
- **V3 対象が変わっていたら、カードを出さない（確認済み）。** 「対象が変わったため、この変更は実行しませんでした。」と出す。
- **V4 出し直したカードの期限は、新しい 30 分（確認済み）。** 前のカードの満了は引き継がない。
- **V5 止まってからの期間に上限は置かない（確認済み）。** 止まった回が残っている限り続けられる。古さによる事故は、対象の版の照合ともう一度の承認で防ぐ。
- **V6 同じ会話に別の動いている回がある時は、続けられない（確認済み）。** 「続ける」は押せず、「別の回が実行中のため続けられません。終わってから続けられます」と出す（claim は `AGENT_RUN_ACTIVE_SESSION_EXISTS` で拒まれる。帯の文言は 4c が持つ）。
- **V8 一度続けた回が再び止まった時に、また続けられるか（確認済み：問 141、2026-12-07、contracts `028704daf`。回答 A「何度でも続けられる」）。** 注入の保存値に claim の世代が無く、続けた回（adopt 済み）は注入を送らないので、そのままでは 2 回目の中断で注入の到着を確かめられず続けられない。何度でも続けられるように、注入の記録に「何回目の再開か」を足す PR を第 8 節の 5b に置く。保存の形の足しは `agent_runs` の行の中の 1 欄で、送信先・保存範囲は変えない、という読みで記録された。**それを超える形（新しい列・表・保存先）になるなら、先に統合へ知らせる。** V4（再び満了すれば同じ形でもう一度中断する）と問 127 の「両方できるように作る」に合う。第 12 節の DR-A3R-8。
- **V7 続けられない回の範囲。** 承認待ちで止まった回でも、手前で `search_codex` などの未対応の道具を呼んでいた回は続けられない（第 3 節の 6）。書き換えの前に `search_codex` を呼ぶ回は多いので、「続ける」が届く範囲が狭い恐れがある。旗の前に、合成会話の代表的な書き換えの回で、未対応の道具が手前にある割合を測り、狭ければ 5-3d の対応の優先順位を統合と決める。
- **まとめ調べを含む回を「続ける」ときの制限（DR-A3R-32）。** 同じ応答の中で、承認待ちの書込みより先にまとめ調べをやり直す必要がある回は、続けられません。調査回数は、ひとまとまりの作業がすべて完了した時点で保存されます。途中で中断すると、最後に保存した回数から数えるため、すでに終えた調査を同じ AI サービスにもう一度送ることがあります。中断の前後を合わせると、実際の調査は 4 回を超え、追加料金がかかることがあります。

## 10. 試験の合格条件（実装の PR で満たす）

- 第 5 節の表の全行（Interaction の 7 状態〔なし・`pending`・approved・rejected・`superseded`・`expired`・`cancelled`〕×capability の 4 状態×実行の 3 状態の直積）を `reconcileApprovalLedger` の試験で総当たりにし、表に無い組が「止めて見せる」になる。
- `reconcileApprovalLedger` の総当たりに、**道具の種別の軸**を足す（台帳に載る書き換え 14 種・`propose_scene_body`・`ask_user`・画面状態の道具〔`run_app_command`・`apply_layout_preset`〕・読み取りの道具。第 12 節の DR-A3R-9）。
- `batch_resume` の分類：第 3 節の 1〜6 の各条件を 1 つずつ外した時に `not_resumable` になる（変異で確かめる）。
- 実 Native：中断（承認 pending）→ claim → `waiting_approval` → 出し直し → 回答 → 承認 → 実行が 1 回。古い owner のカードへの回答は拒まれる。製品の記録器を通した回で `resumable` が 1 のまま残る。
- `assistant_partial`：満了の印・`resuming`・印なし・metadata が JSON でない・assistant 行なしの 5 通りを実 Native で。印の無い行の `assistant_message_complete` の値は変わらない。部分保存の行の `finalizing` の回収が終端にならない（R1）。
- 5-3e の合格条件（計数の下限、ledger の被覆）は A3 DR の 5-3a の項のとおり。

## 11. 未確認（実装の前に確かめる）

- #1529 が書く metadata の欄名（`stopped`・`stop_reason`）と、PR 本文の記述が一致すること（PR は未 merge）。
- `updateToolCall` による capability の更新と `open_approval` の順（第 5 節の `pending`／`not_issued` の窓を実 main で再現できるか）。
- 台帳の `committed`／`failed` で checkpoint に結果が無い行を、固定の結果にする文言の持ち主（A2 と相談）。
- 問 118・122・125 の回答の原文との照合。この起案で読んだのは問 127 だけ。
- 第 12 節の調査は静的な読み取りで、クラッシュ注入・実機の再々開は実行していない（旗は閉じている）。DR-A3R-7 の不変条件は、第 10 節の実 Native の spec で（監査だけが先行した回・研究の子の監査・台帳追記の失敗の 3 つを）確かめる。
- 第 3 節の 6 の入口で足りない道具が見つかれば、V7 の測定の結果と一緒に統合へ知らせる（5-3d の 4 本は merge 済み）。

## 12. 追補（2026-12-07）：実装前の調査で分かったこと（DR-A3R-6〜10）

advisor の指摘と、Codex（gpt-6.2-sol、read-only）の 2 回の調査（`codex-jobs/a3-5-3e-survey.out.md`・`a3-batch-resume-facts.out.md`。静的な読み取りで、試験は未実行）で、第 3・4・5・8 節を直した。判断の ID と根拠は次のとおり。

### DR-A3R-6 commit 照会は claim の後の別の段（この段では「止めて見せる」）

- 事実：`agent_run_read_tool_commit_evidence`（N-API）は owner に**現在の process の owner**を使い、`read_tool_commit_evidence`（`commit_evidence.rs:90–129`）は `execution_owner = ?` で行を絞る。再起動の後に他 owner の中断回を claim の前に読むと、常に `unknown` になる。
- 決定：台帳の `consumed`／`pending`（承認済み・使用済みで書込みの結果が不明）の行は、この段では**claim の前に決まる行として「止めて見せる」**（V1 の文言。利用者が確認済み）。commit 照会で「実行済み」「未実行」を分ける段は、claim の後・loop の再開の前の別の PR とする。その段で `unknown` だった時の出口（再び中断し、「続ける」が二度と出ない印）は、既存の `notResumableReason` の語（`checkpoint_write_failed`・`ledger_write_failed`・`hidden_source_read`・`route_unsupported`・`restored_from_copy`）では表せないので、**語の追加（wire・DB の語彙）として統合へ伝えてから**実装する。
- 影響：旗の前の一覧の「問 127 (c)」の範囲で、この窓（使用の記録の後・実行の記録の前）の回は破棄だけになる。窓は狭い（書込みの commit から台帳の `committed` までの間に落ちた時だけ）。
- `propose_scene_body` は `writer()` の照会対象外（`commit_evidence.rs`）で、承認カードの対象 14 種にも含まれないが、main の capability は必要で、`consumed` の後に `prose_staging` に提案行を書く。`consumed`／`pending` の行は、照会の段が入っても「照会対象外」として「止めて見せる」。

### DR-A3R-7 監査 ID の守りの置き換え（`batch_resume` だけ。`before_response` は変えない）

- 事実：`hasResponseAudit`（`agentRunResume.ts`）は、監査 ID（`audit_execution_ids`）が 1 件でもあれば応答前の再開を拒む。台帳のある回は必ず監査があるので、`batch_resume` ではこの守りを外す。代わりに「監査の件数と checkpoint の応答数の一致」を不変条件にすることは**できない**。反例：(1) 監査 ID の commit の後・checkpoint の commit の前に落ちると、監査だけが先行する。(2) 台帳の追記が失敗すると監査 ID もロールバックされるのに、`ledger_write_failed` を付けて応答の checkpoint は書かれる。(3) **クラッシュ不要**：研究サブエージェントの応答は監査 ID だけを足す（既存の試験が、監査 2 件〔親・子〕・checkpoint の応答 1 件を期待している。`agentRunRecorder.pipeline.spec.ts`）。
- 決定：`batch_resume` の不変条件は、**台帳と checkpoint の被覆**で置く。(a) `ledgerCoveredByCheckpoint` が真（台帳の `executionId` が全て checkpoint の応答に記録され、最後より前の応答の各 `tool_use` に結果がある）。(b) 台帳に無い監査 ID は許す（本文だけの応答・研究の子の応答。再実行しても副作用が無く、費用だけが再発生する）。(c) 有効な `tool_use` を含む応答の監査 ID は、同じ transaction で台帳の行も書かれる（`agent_runs.rs`）ので、checkpoint に無い台帳の `executionId` があれば (a) が偽になって止まる。
- 試験：第 10 節の実 Native の spec に、監査だけが先行した回・研究の子の監査がある回・台帳の追記が失敗した回を足す。

### DR-A3R-8 注入の到着と、一度続けた回の再中断（V8）

- 事実：注入の保存値（`checkpoint.injection` の `{items, unrecorded}`）に claim の世代（Run の version・step・応答の番号・到着順）は無く、`operationId` も残らない（`agentRunCheckpoint.ts:229`）。続けた回（adopt 済み）は注入の通知を送らない（`agentRunNotifier.ts:316`。A3 DR の 1098・1112 行）。
- 帰結：A3 DR の 5-3e の前提（「claim で main だけが立てる印を足してから判定する」）は、印をメモリだけに持つと、claim の commit の後・印の書込みの前に落ちた時に閉じる側（判定できない）へ倒れない。印を保存するには保存の形（checkpoint の注入の各到着に claim の世代）を足す必要がある。また、続けた回が再び止まった時に、続けた後の注入の到着を確かめられないので、そのままでは**2 回目の再開は出ない**。
- 決定：(1) 第 3 節の条件 6 の注入の判定は、到着を確かめられない回を「判定できない」（続けられない）側に倒す（安全側）。(2) 一度続けた回は**何度でも続けられる**（V8、問 141 で A が確認された）。注入の各到着に claim の世代（何回目の再開か。claim の後の Run の version か、再開の回数かは PR で決める）を記録し、adopt した回の通知を許す。claim の時に main だけが立てる印は、メモリだけに持たず、この記録の世代で判定する（claim の commit の後・印の書込みの前に落ちても、世代の合う到着が無い回は「判定できない」側に倒れる）。保存は `agent_runs` の行の中の 1 欄（checkpoint の注入の欄の中）に収める。**列・表・保存先を増やす形になるなら、実装の前に統合へ知らせる。** PR は第 8 節の 5b。
- 追記（2026-12-09、DR-A3R-24。統合が了承）：決定 (2) の「claim の commit の後・印の書込みの前に落ちても、世代の合う到着が無い回は『判定できない』側に倒れる」は、DR-A3R-24 が置き換える。止める境界は「ACK の成功前」で、claim の commit から ACK の永続化までは AI へ何も送られないので止めない。上の文は経緯として残す。

### DR-A3R-9 claim 後の状態と、道具の種別

- 事実：Native の claim は、pending の承認があれば Run を `waiting_approval` にする（`agent_runs.rs:1280–1300`）が、main の再開（`agentRunResume.ts` の claim 後の検査）は `running` だけを受け、未 adopt なら中断に戻す。
- 決定：`batch_resume` の claim は `waiting_approval` も受ける。adopt が済んでから、SessionTasks の結び直し（第 6 節）でカードを開く。adopt に失敗した時の戻し先は、既存の `interruptClaim` とする。Native の `interrupt_run` は `waiting_approval` からも中断へ移せる（`agent_runs.rs` の状態集合）。TS の `interruptClaim` が同じ口を通ることは、第 8 節の 5 の試験で確かめる（未確認）。`hasResponseAudit` の claim 前後の 2 か所は DR-A3R-7 の被覆の判定に置き換える。
- 道具の種別（第 5 節の表の 1 行目「Interaction なし・`not_issued`・`pending` は通常どおり実行へ」の前提）：台帳に載る書き換え 14 種は、書込みの前に capability の発行と `consumed` を必ず通る（`ipc.ts`・`agentLedgerSettle.ts`。`not_issued`／`awaiting_approval` のまま作品の本文・項目を書く経路は見つからなかった）。通らない道具は `ask_user`（質問の表示。checkpoint の `question`）、画面状態の道具（`run_app_command` のパネル切替・`apply_layout_preset`。レイアウトの設定を保存する）、読み取りの道具で、台帳の行は `not_issued`／`pending` のまま実行が起きうる。これらの再実行は作者の作品の本文・項目を書き換えないので、「通常どおり実行」でよい（画面状態の道具は冪等。質問は Q10 に従って再表示する）。ただし**道具の種別の軸を第 10 節の総当たりに足す**。
- 未確認：`create_codex_entry`・`create_snippet` は、grant を受けた後・消費の前に、出典用の空の assistant 行を別経路で予約する。再実行が同じ行を更新するか（`replaceReservedAssistant`）は、第 8 節の 6 の試験で確かめる。`apply_layout_preset` がゴミ箱パネルを新規に mount し、パネルの effect が期限切れの行を削除する別 IPC を走らせうる（調査の推測）。保持期限の規則の範囲内の動きで、④の安全の範囲外だが、画面状態の道具の再実行で起きうるので、第 8 節の 6 の試験で確かめる。
- 追記（2026-12-08、DR-A3R-18。統合が旗の閉じた間の途中の形として了承）：`waiting_approval` の受理は 7b では**未実装**。段 8 と一緒にする。

### DR-A3R-10 wire の先行と起動時 JS

- Pub-G Gap の PR-2b が待つのは `resumeKind` の型だけなので、型と検証（`isStatusResult` の `exactKeys`、`waitingFor` の条件の緩め方、renderer の fixture）だけを先に 1 本で出す（第 8 節の 4）。main は当面 `before_response` か `null` だけを返し、`batch_resume` は 7 で返す。
- `agentRunResumeWire.ts` は renderer も import する（`src/lib/agentRunResumeApi.ts`・`src/lib/tauri.ts`・`src/lib/ipcQueue.ts`・`src/application/chat/*`）ので、第 8 節の「増えない」は誤りだった。renderer の試験が `exactKeys` に依存する fixture（`chatAgentResumeStoreActions`・`agentRunInterruptionEntry`・`ChatPanel.interruption`・`ChatHistoryCut`）を持つので、同じ PR で直す。起動時 JS の余りは僅少（2026-12-04 の問 94 の緩和〔#1454〕の後の上限は gzip 1,236,703。余りは PR の時点の master で測り直す）なので、前後を測って PR に書き、余りが 500 を切るなら先に統合へ相談する。

### DR-A3R-11 claim の結果に保存済みバッチを載せる（DR-INT-A3B-1）

- 事実（Pub-G Gap の下調べを Mastra が確認、2026-12-07）：claim の結果の bundle は `{ userMessage, assistantMessage, turn }`（`agentRunResumeWire.ts` の `isClaimResult`、`exactKeys`）で、loop の再開（`rebuildAgentLoopResume`）が要る `turns`・`counters`・`phase`・`savedLimits` は無い。checkpoint は `toolUseIds` だけを持ち、道具名は台帳、引数は台帳の `canonicalArgs`（元の `input` と同じ値かは未確認）。
- 決定（技術判断、統合、DR-INT-A3B-1）：**main が checkpoint と台帳から `batch` を組み、claim の結果に載せる。** 理由：legacy の loop は renderer で動き、保存済みの tool の結果は元々 renderer が作って main に預けたもの。同じ回の同じ持ち主に返すだけで、新しい送信先・保存範囲・認可にならない。判定（5-3d／5-3e の `judgeResume`、`judgeBatchResumeRecords`）は main に一本化し、renderer は判定しない。
- **条件（PR 本文にも書く）**：(1) claim に成功した持ち主（同じ owner）にだけ返す。(2) 同じ project・session・run のものだけを返す。(3) main で形と大きさを検証する（上限を置く）。(4) API key などの秘密や、hidden の本文を新たに含めない（保存済みの結果に元からある範囲を超えない。版が古い結果は判定で外す。露出済みの項目や適用 Phase が hidden になった場合は、結果を外すのでなく回全体を止める。DR-A3R-13 の 2）。
- 載せるのは `batch_resume` の時だけ（`before_response` の bundle は変えない）。`isClaimResult` の `exactKeys` に `batch`（省略可）を足し、`resumeKind` と同じく main が導いた値を返すだけにする。`batch` の中身は DR-A3R-13 で `{ turns, counters, phase, savedLimits }` に絞る（道具ごとの突き合わせの動作は載せない）。

### DR-A3R-12 破棄の時に `resuming` を外す行の特定

- 事実（Pub-G Gap の下調べ、Mastra が確認）：破棄の経路の計画は `assistantMessage: null`（`agentRunPreservation.ts`）で、`preserveInterruptedRun` は assistant 行に触れない。一方、Run の行（`RunView`）は `originUserMessageId` と `originAssistantMessageId` を持つ（`agentRunInterrupted.ts:406`。Native の `TurnPersistence` もこの id で行を読む）。
- 決定（統合、2026-12-07）：**main の Run close が、計画に assistant 行の参照を入れる。** 行の特定を renderer の推測（「その会話の最新の部分保存の行」）に頼らない。担当は Mastra の main。第 8 節の 9b。Pub-G Gap の PR-2b（第 8 節の 9）が、この参照を使って `resuming` を外す。契約（行の metadata の限定的な書き換え）の追加は Pub-G Gap が統合を通して担当する。

- 契約の追記：`agent_run_interrupted_content` の `next: "discard"` に限り、`scope: "user_and_assistant"` は `userMessage` と `assistantMessage: { id, createdAt, content }` を必須とする。返答本文は空白だけを認めず UTF-8 で 8 MiB 以下。この範囲以外では返答本文を返さず、`user_only` の `assistantMessage` は従来どおり部分保存行の参照または `null`。

### DR-A3R-13 `batch` の畳み込みと DR-A3R-11 の訂正（2026-12-07、6b の調査から）

- 事実：loop の再開（`rebuildAgentLoopResume`、`runAgentLoop`）は、最後の途中バッチの `done` に無い道具を実行する。だから突き合わせの動作（`reconcileApprovalLedger`）をそのまま renderer に渡すと、却下済み・実行済みの書き換えが再実行の候補になる。`judgeResume` は、版の不一致を `strip`（その結果だけ外す）、露出済みの項目や適用 Phase の hidden 化を `blocked_hidden`（回全体を止める）と返す（`agentRunResumeJudge.ts:193-240`）。
- 決定（Mastra の起案。DR-INT-A3B-1 の中身を安全側に絞るので統合へ通知する）：
  1. **突き合わせの動作は main で畳み、renderer に渡さない。** `batch` は `{ turns, counters, phase, savedLimits }` だけ。`reuse_result` は保存した結果、`fixed_*` は固定結果を `done` に入れ、`execute`・`reissue_card` は `done` に入れない（loop が通常どおり実行し、書き換えは capability と承認を新しく通る）。外した結果も固定結果で tool_use との対を保つ。
  2. **`stop_and_show` が 1 件でもあれば `batch` を返さない。** `judgeResume` の `blocked_hidden`・`unverifiable`・`unavailable` も同じ。DR-A3R-11 の条件 4 の「Phase が hidden になった結果は判定で外す」は誤りで、露出済みなら回全体を止める。
  3. **組み立てと形・byte の検証は claim の前に行い、返すのは claim 成功後（既存の step／digest の再照合を通った時）だけ。** 上限は `deriveCheckpointByteCap` と台帳の上限に合わせ、超えたら既存の語で止める。新しい語が要るなら先に統合へ知らせる。
  4. **再利用しない結果の扱い：** 本文を保存しない結果（`search_events`）は、`fold` が必ず外す（最後の応答なら `done` に入れず loop が再実行、完了済みの応答なら tool_use との対を保って固定文に置き換える。A3 DR-A3-6）。露出の欄が無い Codex の結果は「判定できない」ので止める（`agentRunBatchResumeRecords` と同じ）。**basis が無い・版が古い結果の `toolCallId` を `strip` に足すのは、判定の入力を作る段（6b-3）。** `fold` は `strip` の ID を外すだけで、basis の欠落（検索の該当が 0 件で元から無い場合と、容量超過で落ちた場合）は結果の形から区別できないため、ここでは判定しない。
  5. **解決済みの `ask_user` が最後の応答にある回は、この段では止めて見せる**（Interaction の `user_question` 行を `cancelled` に写すので、突き合わせの「Interaction なし」を満たさない）。残る制限として公開の説明に書く。応答をまたいで同じ `toolCallId` がある場合も止める側。
  6. **固定結果の文言は A2 の担当の決定に従う**（第 5 節）。6b-1 は文言を引数で受け、仮の文言を置かない。
  7. **`canonicalArgs` の往復**：`serde_json` は `preserve_order`（`grimodex-db`・`src-tauri` の `Cargo.toml`）なので、台帳の引数のキー順は保たれる見込み（ソースの確認。実測は 10 の実 Native の spec で、元の `input` と深い等価を確かめる）。照合に args のキー順を使わない。
- 順番：6b-1（純関数）→ 6b-2（wire）→ 6b-3（claim への接続）。5b は 7 の前。wire の PR の前に renderer の gzip を測る（DR-A3R-10）。

### DR-A3R-14 6b-3② 現在値の読み口と信頼境界（2026-12-07、6b-3 の調査から）

- 事実（Codex の調査と GDX-PRECHECK-001 の確認）：`batch_resume` は露出（結果・注入）を持つので、`judgeResume` の入力 `now`（項目の版と `context_mode`、Phase、シーン順、解決モード）と、結果の basis の現在の版を、main が**今の DB から**読む必要がある。今の `before_response` は露出が空なので現在値を読まない。再利用できる Mastra 経路の読み（`createMainReadDb` ほか）は表単位の許可で全 project・全列を読めて旗 L の後ろにあり、判定に本文は要らない（`decideCodexAiVisibility` は本文を通すだけで、可視性は `context_mode`・Phase の上書きの印・アンカー・順序だけで決まる。`codexAiVisibility.ts:361-409`）。
- 決定（Mastra の起案。DR-INT-A3B-1 の 4 条件の範囲内。新しい送信先・保存・閾値の変更・契約・authority を足さないので GDX-PRECHECK-001 の前提確認は不要。統合へ通知する）：
  1. **読み手は照合済みの Run の持ち主の main だけ。** project・session・run・workspace の束縛は既存の `reader`（`readyRead`）の内側で行い、renderer は `runId`／`expectedVersion` 以外を渡さない。読みは `checkGates` と同じ形（`reader.read(() => backend.dbExecute(sql, params, mode, identity))`）で、各読みの前後に束縛を確かめる。
  2. **読みは列を明示した SQL で行い、本文・要約・上書き本文を取り出さない。** 項目は `id`・`version`・`context_mode`、Phase は `id`・`entry_id`・`anchor_node_id`・`version`・`context_mode_override`・`created_at` と、上書き欄の**有無だけ**（`CASE WHEN … IS NULL THEN NULL ELSE '' END`。本文は DB の外へ出さない）。`judgeResume` へは中立値（本文 `""`）を渡す。中立値で判定が変わらないことは、本物の値と中立値の両方で同じ判定表を回す試験で固定する。
  3. **全ての読みに project 条件を付ける。** 項目は `project_id = ? AND id IN (…)`（露出の項目 ID だけ）、Phase は**project 条件で読めた項目の ID だけ**から `entry_id IN (…)`（`codex_entry_phases` に `project_id` が無いため。その項目の現在の全件を読む。保存済みの Phase ID だけでは `story` のフォールバックが変わる）、シーン順は `tree_nodes` の `project_id = ? AND archived_at IS NULL` と `projects.id = ?` の解決モード。basis の版は `tree_nodes`（`project_id`・`archived_at IS NULL`）、`codex_entries`（項目と同じ読み）、`codex_detail_definitions`（`project_id`）、`codex_detail_values`（親の `codex_entries.project_id` を結合）。Phase・詳細値を、別 project の項目の ID で引かない。
  4. **件数の上限は読む前に課す。** 露出の項目 ID の異なり数と basis の異なり数が上限（`MAX_EXPOSURE_ITEMS` 4096 を目安。実装で定数にする）を超える回は、読まずに「判定できない」（止める）。IN の ID は 500 個ごとに分ける。外側の期限は既存の 5 秒に従う。
  5. **失敗は止める側。** 読みの失敗（SQL の例外・行の形の不正・重複）と件数超過・未知の basis 種別は `unverifiable`。project 条件で**見つからない**（消えた）項目・basis は失敗ではなく「無い」として扱う（項目は `entries` に入れず `judgeResume` が tool 結果を外す。basis の版は `null` で `collectBasisStrips` が外す）。束縛の変化は握りつぶさず投げ直す：`ReadFailure` と、reader の close admission が投げる素の `Error`（`AGENT_RUN_QUIESCING`・`AGENT_RUN_WORKSPACE_CHANGED`・`AGENT_RUN_NOT_RECORDING`。呼び手が `conflict` などに写す）。値はログに出さない。
  6. **読みの結果は main の中だけで使う。** `judgeResume` と `collectBasisStrips` の入力にして捨て、renderer には畳み込み済みの `batch` だけを返す（DR-A3R-13）。保存しない。
  7. **claim の前後の読みは一時点の像でない**（別々の SELECT）。接続の段（6b-3③）は、claim 後に読み直した判定が、`strip` の集合まで同じでなければ中断へ戻す。
- 残る制限：複数の SELECT は一時点の DB 像を保証しない。claim 後から loop の初回送信までの変化は、既存の step／digest の再照合と、送信前の再照合の範囲を超えて確かめない。
- 順番：6b-3①（純関数、#1560）→ **6b-3②（この読み口。呼び手なし）** → 6b-3③（claim への接続。利用者に見える段なので、出す前に統合へ知らせる）。

### DR-A3R-15 ゴミ箱に入った hidden の項目は止める（2026-12-07、統合の技術判断）

- 事実：露出した Codex 項目が削除されると、現在値の読み（DR-A3R-14）では「見つからない」になり、`judgeResume` は tool の結果を外すだけで、注入は `continue` になる（DR-A3-6「消えた source は外す」）。DR-A3-6 が hidden で止める理由に挙げる「結果を外しても assistant の文に内容が写っている」は、項目がゴミ箱にあっても当てはまる。
- 決定：**露出した項目が `codex_entries` に無く、ゴミ箱（`trash_items`、`sub_kind='codex-entry'`、`payload.originalId`）で隠されていれば `blocked_hidden`。** ゴミ箱にも無い（完全に消えた）項目は今のまま（tool の結果は外し、注入は続ける）。消える前に hidden だったかを確かめる手段が無いため。
- 隠されているとする条件（同じ項目の行のどれか 1 つでも当てはまれば止める）：基本の `contextMode` が欠落・非文字列・`hidden`・未知の値／`phasesUnreadable` があって `false` でない（復元と同じ条件）／Phase の上書きのどれかが `hidden` か未知の値／`phases` の形が不正。ゴミ箱の項目は適用中の Phase を解決できないので、露出時の `released` にかかわらず止める（止める側に倒す）。
- 信頼境界（DR-A3R-14 の追加の読み）：読むのは見つからない露出の項目がある時だけ。`project_id` と `sub_kind` で絞り、DB の外へ出すのは元の項目 ID と、基本の mode・`phasesUnreadable` の有無・Phase の上書きの mode だけ（32 byte を超える値は未知の値に置き換える）。本文・要約・名前・プレビューは取り出さない。壊れた JSON の行は照合できないので無視する。
- **画面の削除は必ずゴミ箱を通るわけではない**（2026-12-07 の静的な調査）。次の場合は行が無く、tool の結果は外し、注入は続ける。旗を開ける前に利用者へ見せる「残る制限」の候補にする。
  - 概要と本文が空で、付箋も Phase も無い項目（名前や hidden の指定だけでは保存されない）。
  - AI の道具・MCP・削除の IPC の直接の呼び出し、作成の Undo／削除の Redo、取り込み失敗の後始末、スナップショットの復元。
  - ゴミ箱への書き込みは削除とは別の取引（通常 1.5 秒後）で、失敗・停止中・キャプチャ OFF なら行ができない。
  - 完全削除・期限切れの掃除（既定 60 日、10,500 件超）の後。ゴミ箱からの復元は新しい ID になり、元の ID の行は消える。
- 残る制限：画面の削除の Undo や再削除で同じ項目の古い行が残ると、後で隠すのをやめた項目でも止まることがある（止める側）。同じキーが重複する `payload`（画面は作らない。保存の IPC へ直接書いた時だけ）は、SQLite が最初の値を読むので、後の値を使う復元の判定と食い違うことがある。
- 注入と公開の削除記録の照合は DR-A3R-35 を参照。

### DR-A3R-16 台帳のある回の「候補」の読みと、残りの段の切り直し（2026-12-08、6b-3③b）

- 事実：`resumeInterruptedRun` は台帳のある回を `beforeResponse` の `ledgerEntryCount !== 0` で止める。adopt は台帳を受け取らないので、claim の流れだけを先に入れると、後の checkpoint の書き込みが失敗して回が再開できなくなる。Native の `agentRunReadResumeState` が返す台帳を解析する処理は main に無かった。
- 決定（Mastra の起案。DR-INT-A3B-1 の 4 条件と DR-A3R-14 の範囲内。新しい送信先・保存・閾値の変更・契約・authority を足さない）：
  1. 6b-3③b は **claim をしない候補の読み**だけにする（呼び手なし。claim・adopt・`interruptClaim`・`markHidden` を呼ばず、非同期の寿命を変えない）。`markHidden` が要ることは返り値で伝える。
  2. `fixedTexts` が無い回は、何も読まずに止める。claim の流れでも gate より前に置く（gate の失敗は `claim(blocked)` を呼ぶため）。必須にするのは台帳のある回だけで、`before_response` の経路は見ない。
  3. 台帳の行は境界で厳密に解析する（Native の 10 欄ちょうど、状態の語は一覧の値だけ、件数は上限まで）。1 件でも不正なら `unavailable`。
  4. 候補の条件：view が `resumable`・`legacy`・step が 1 以上・終端処理なし・台帳あり・待ちは無しか承認だけ。checkpoint の phase は `awaiting_response`／`batch`／`approval` で質問なし。assistant の完了・部分保存がある回は止める。起点と digest を照合する。
  5. 上限は `deriveCheckpointByteCap(tokenBudget)` と `AGENT_RUN_LEDGER_MAX_BYTES` の和。組み立てた `batch` の形は、画面が受け取る時と同じ検査（`isAgentRunResumeBatch`）で、main が claim の前に確かめる（DR-A3R-13 の 3）。
  6. claim の前後の一致の基準は、step・digest・`batch` 全体・台帳全体・台帳の各行の承認の状態・待っている承認の ID と版・strip の ID の集合（順不同）。DR-A3R-14 の 7（strip の集合まで）より厳しい側。使うのは claim の流れの段で、返すのは claim の後に組んだ方。Native の claim は回答を渡さない限り承認の行を書き換えない（コードの読み。実測は claim の流れの段）。
- 残りの段の切り直し（第 8 節の 7 を 2 つに分ける）：
  - **7a**：adopt の側。台帳を adopt へ渡す、固定の結果も保存した結果として持つ、再実行する道具の保存結果を除く、counters、injection を落とす。候補の `checkpoint` は未加工（injection と、strip で外した結果の本文が残る）なので、adopt に渡す前に落とす。
  - **7b**：claim の流れ（`waiting_approval` の受理はこの段が持つ。`markHidden` には実際の状態を渡す。再送の扱いを決める）と、`classify`・`beforeResponse` の入口、`hasResponseAudit` の置き換え。**7b の編集の前に、GDX-PRECHECK-001 の持ち主と寿命の一覧表を本書に書く。**
  - 追記（2026-12-08、DR-A3R-18）：`waiting_approval` の受理は 7b では**未実装**。段 8 と一緒にする。
- 残る制限と未確認：候補の読みは複数の SELECT で、DB の 1 時点の写しではない（DR-A3R-14）。この段の試験は偽の reader を使い、実 Native で確かめたのは台帳の解析だけ。候補の読みの全体を本物の `readyRead` と実 Native で通すこと（承認の読みを含む）は 7b の合格条件にする。`RunView` は project・session を持たないので、view と要求の組は呼び手が同じ `reader` で作る（run の ID は関数が照合する）。

### DR-A3R-17 adopt に渡す checkpoint は、候補の読みの中で作る（2026-12-08、7a）

- 事実：`adoptResume` は台帳を受け取る口を持つ（`buildAgentRunAdoptBatch`）。adopt はメモリの checkpoint を置くだけで、次の記録があるまで保存は変わらない。`buildAgentRunCutCheckpoint` は、前の注入の記録が無いと、後で届いた記録の項目と `unrecorded` の値だけで作る（以前の分の欠けは表れない）。
- 決定（Mastra の起案。新しい送信先・保存の種類・閾値の変更・契約・authority を足さない。記録器・claim・入口は変えない）：
  1. adopt 用の checkpoint は **claim の前**に、`batch`（fold の結果）から作る。別の判定は足さない。候補の返り値は未加工の checkpoint の代わりにこれを持ち、前後の一致の比較にも入れる。
  2. 各応答の結果は `batch` の同じ応答の結果と同じ集合・順にする。中身が保存と同じ行はそのまま（版・露出を残す）。固定の結果と、外して固定の文に置き換えた行は、露出を残して版を落とす。再実行・出し直しをする道具の結果は持たない。
  3. 注入の記録は**落とさず**、項目を残して `unrecorded: true` にする。DR-A3R-16 の「injection を落とす」を置き換える。落とすと、後で注入の記録が届いた時に、以前の項目を欠いた「揃っている」記録ができるため。
  4. 大きさの上限は記録する時と同じ関数で確かめ、超えれば止める。版や露出を削って詰めない。
- 帰結と残る制限：
  - **一度再開して何かを記録した回は、次の再開が `records_incomplete` で止まる**（注入の記録が `unrecorded` のため）。V8=A（何度でも続ける）は、再開した回の注入を記録し直す段（5b 以降）まで満たさない。旗を開ける前の項目。
  - adopt の後、記録が 1 つも無いまま中断した回は、保存が adopt 前のままなので、台帳の状態から改めて判定する。
  - 固定の文は保存される（作成時の画面の言語。次に読むのは AI）。
  - 固定の結果だけで最後の応答が埋まる回は、計数の記録の前の形では下限の判定で止まる。通常の流れの「最後の結果の記録と計数の記録の間」と同じ扱い。adopt の後に注入の記録が先に届けば、adopt の形がそのまま保存され得るが、`unrecorded` なので次の再開は止まる。
  - 画面の通知（`agentRunNotifier.ts`）は、adopt した回の記録を**種類を問わず**送らない（DR-A3R-8 の事実は注入にだけ触れている）。今のままだと製品の経路では、adopt の後は main が受ける応答だけが記録され、結果と計数は残らない（次の再開は止まる側）。5b でこの条件を外す。
- 未確認：adopt の後の質問の記録を通す試験は無い。再開→完了→計数→再中断の往復は、記録器を直接呼ぶ実 Native の試験で確かめる。画面からの製品の経路は 5b と 7b の後。

### DR-A3R-18 7b の claim の流れ：範囲・順序・持ち主と寿命（2026-12-08、コードの編集の前）

- 事実：段 8（カードの出し直し）は master に無い。記録器は adopt の後を `running` の前提で扱う（再送の照合、ACK の受理、timer、初回送信）。`revokeAgentRunCapabilities` には今は空の集合を渡している。画面は 5b まで、adopt した回の記録を送らない。
- 決定（Mastra の起案。新しい送信先・保存の種類・閾値の変更・契約・authority・脅威モデルの変更は無いので、GDX-PRECHECK-001 の利用者の確認が要る変更ではない）：
  1. 分岐は「再送でなく、`ledgerEntryCount > 0`」。台帳が空の回（`before_response`）と再送の経路は変えない。
  2. **未回答の承認がある回は claim の前に `not_resumable`**。DR-A3R-9・16 の「この段が `waiting_approval` を受ける」を狭め、受理は段 8 と同じ時にする。claim の後の検査は `running` のままで、記録器は変えない。
  3. claim の前の順：`fixedTexts` が無ければ何も読まずに止める → 一覧の読みが承認待ちなら止める → 候補の読み（`readBatchResumeCandidate`。止まる回は、隠す印が要れば実際の状態で付ける）→ 候補に待ちの承認があれば止める → 門（拒否は今と同じく `claim(blocked)`）→ claim。`hasResponseAudit` と起点だけの可視性の検査はこの経路で使わない（DR-A3R-7。台帳と checkpoint の被覆は候補の読みが判定する）。
  4. claim の後の順：状態と版の検査 → 一覧の読み直し → 候補の読み直し（隠す印は `running` で付ける）→ `isSameBatchCandidate` が違えば中断へ戻す → 門 → 送信先の方針 → **`batch.turns` の全 `executionId` の古い許可を失効** → adopt（後で読んだ `adopted`・step・台帳）→ 後で読んだ `batch` を束に載せて返す。失効から adopt の間に await を置かない。
  5. 再送：台帳のある回の再送は、今のコードのまま `not_resumable`（claim も中断も書込みもしない）。画面が最初の束を受け取れなければ ACK が来ず、15 秒で中断に戻る。
  6. 一覧の分類が `batch_resume` を返す結線は別の commit にする。分類は `fixedTexts` を持たないので、帯の判定と claim の判定が食い違わない形をそこで決める。PR を作る前に統合へ予告する。
- 持ち主と寿命（足すのは claim の流れの中の await だけ。新しい timer・子 process・外部通信・保存の欄は無い）：

| 観点                     | 台帳のある回の claim の流れ                                                                                                                                                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 入口・開始・再送・再入   | 「続ける」の要求。同じ sender と operation の直列の後、同じ Run の直列（`enqueueResume`）。再送は書き込まない（決定 5）。**回収**（状態の照会と切替で呼ぶ）はこの列を通らず、自分の持ち主の残りを中断に戻す（DR-A3R-19 で再開中の回を飛ばす）                          |
| 受付の閉鎖               | 切替・終了で記録器が受付を止め、`conflict`。読みの前後で window・権限・workspace の binding・受付・期限を確認する。sender の世代は各段の後の外側の確認で見る。候補の読みの途中で世代が変わると読みは続き得るが、書込み（隠す印・claim・adopt）の前の外側の確認で止まる |
| 開始前の仕事             | 候補の読み（複数の SELECT と動的 import）を claim の前後で 2 回。書くのは隠す印と `claim(blocked)` だけ。件数と byte は台帳の上限で有界                                                                                                                                |
| 持っているもの           | claim の後は DB の持ち主と版。adopt の後は記録器のメモリの状態と ACK の timer（claim の応答から 15 秒）                                                                                                                                                                |
| 取り消し                 | sender の破棄・再読込・切替で確認が失敗する。claim の後で adopt の前なら `finally` の `interruptClaim`                                                                                                                                                                 |
| 有界の待ち               | 呼び手へは 5 秒で `unavailable`。処理は打ち切らず、同じ列で後始末まで待つ。期限の後に adopt が成立した時は、ACK が来ないので 15 秒で中断                                                                                                                               |
| 終了の証拠               | 戻しは Native の中断の返り値（版が進んだ `interrupted`）。失敗は記録器が再試行の登録を残す。adopt の後は ACK・終わりの通知・timer の中断                                                                                                                               |
| エラーと期限切れの持ち主 | `resumeInterruptedRun` の catch が wire の状態に写す。claim の後の失敗は `finally`                                                                                                                                                                                     |
| 再起動で残るもの         | claim が書くのは持ち主・版・状態で、checkpoint と台帳は変わらない。落ちた回は、中断した回の読みと切替で呼ぶ回収（`agent_run_recover`。前の持ち主の lock が取れる時）が中断へ戻し、候補を同じ保存から読み直せる                                                         |

- 合格条件（実装の PR で満たす。P2 も merge の前に解消する）：
  - 実 Native と本物の `readyRead` で：台帳のある回の中断 → claim → `batch` → ACK → 記録 → 再中断。
  - claim の前に止まる各条件（`fixedTexts` なし、承認待ち、隠した項目、候補の停止）で、版が変わらず `claim(blocked)` を呼ばない。
  - claim の後に候補が違えば中断へ戻る。再送は書き込まない。古い許可が失効する。
  - 承認待ちで止めた回は、版・状態・checkpoint・台帳・承認の行が変わらず、段 8 の後にそのまま再開できる（実 Native）。
  - claim の後・adopt の前に持ち主が消えた回を回収して、候補を読み直せる。
  - 正常な claim で、前後の比較の欄が変わらないことを実測する（今は SQL の読みだけ）。
- 残る制限：画面は 5b まで adopt した回の記録を送らない。承認待ちの回は段 8 まで再開できない。**承認待ちの回の受理と試験 10 は、A3 の旗を開ける前の必須。**

### DR-A3R-19 7b の点検の指摘：回収が claim と adopt の間に割り込む（2026-12-08、編集の前）

- 事実（Codex の点検、コードで確認）：記録器の回収の掃除は、自分の持ち主の active な回のうち、記録器に登録が無く開始中の操作でもないものを中断に戻す。claim してから adopt するまでの回はどちらにも当たる。回収は Run の列を通らない。台帳が空の経路では adopt の直前の監査の読みが版と状態で絞るので窓はその読みの後だけだが、台帳のある経路はそれを外し、claim の後の門の読みが最後なので、中断済みの回を `claimed` として返せる。
- 決定（Mastra の起案。送信先・保存・閾値・契約・authority・脅威モデルは変えない）：
  1. 記録器は `enqueueResume` で実行中の Run を覚え、回収の掃除はそれを飛ばす（後の回収が拾う）。両方の経路に効く。DR-A3R-18 の「記録器は変えない」の例外で、承認の扱いと adopt は変えない。
  2. 台帳のある経路は、失効と adopt の直前に版・状態・持ち主を読み直し、違えば adopt しない。
- 持ち主と寿命：覚えるのは列の中の処理の開始から、`finally` の中断を含めて終わるまで。外すのは `finally`。workspace の切替では scope ごと捨てる。adopt の後は記録器の登録が引き継ぐ。
- 合格条件：claim の後の門の読みの最中に回収を走らせる実 Native の試験が、直す前は落ち、直した後は通る。各守りを外すと対応する試験が落ちる。
- 実測（2026-12-08、実 Native と製品の承認の交換）：承認を**却下**した回は、Interaction が `resolved`（rejected）、capability が `awaiting_approval`、実行状態が `failed` になる（交換が却下と `superseded` の後に `failed` を書く）。第 5 節の表は `pending` の行だけを固定文にするので、この回は「止めて見せる」で `not_resumable`（claim せず版も変わらない。結果の記録の有無に依らない）。コードは表どおりで、表の行が製品の書く値に無い。**7b では表を変えない。**一覧の結線と旗を開ける前に決める（案：`rejected`・`superseded` で `failed` かつ capability が `not_issued`／`awaiting_approval` なら、その語の固定文）。決まるまでは止まる側。
- 残る限界（Codex の再点検）：`interruptSender` だけの呼び出しは sender の世代を変えないので、まだ登録の無い claim を止めない（前からの動き。sender の喪失・再読込は世代の確認が adopt を止める）。実 Native の試験のうち、承認の回答は交換の直接呼び、実行済みの状態は台帳の直接更新、持ち主が消える試験の claim は Native の直接呼びで、画面からの一連の操作は 5b の後まで未確認。
- 決定（2026-12-08、統合の回答。A3 の旗を開ける前に実装する。**今は実装しない**）：`rejected`・`superseded` の Interaction で実行状態が `failed` の行は、**許可が一度も出ておらず、書込みを始めていないと記録で確かめられる場合だけ**、その語の固定文にする（再実行しない）。許可が出た後の `failed` と、書込みの有無が分からない行は、今までどおり再開させない。実装の時に、台帳の capability の状態（`not_issued`／`awaiting_approval`）だけで「一度も出ていない」と言えるか（状態が後戻りする経路が無いこと、発行の時に付く `mainOwnedProvenanceId` との関係）を確かめる。言えない行は止める側のままにする。

### DR-A3R-20 再開した回で道具を書けるようにする順（2026-12-08、SessionTasks の指摘と読み取りの調査）

- 事実：`adoptResume` は保存した応答の `executionId` を `scope.executions` に登録しないので、再開した回の `resolveRun` は `unrecorded`。記録が有効なら許可が出ず、書き込みは拒まれる（安全側）。登録だけでは保存済みの道具に許可は出ない（束は許可を持たず、古い許可は claim の流れで失効する）。
- 事実（コードで確認、未実測）：Native の台帳の更新は、capability と実行状態を別々に検査する（`agent_runs.rs` の `update_tool_call`）。実行状態が `committed`／`failed` でも、capability が `not_issued`／`awaiting_approval` の行は、発行と消費へ進める。今は回が引けないので再開した回からは届かない。
- 決定（順。①の前に②③を入れない）：① Native の台帳の更新で、`awaiting_approval`・`issued`・`consumed` への遷移に、同じ取引で実行状態 `pending` を要求する。② 記録器は、claim の後に照合した台帳から**再実行の対象の道具の `executionId` だけ**を、ACK の成功の時に登録する（衝突の `null` は保つ）。新しい許可は `(executionId, toolCallId, 道具名, 引数の digest)` が一致する行に限る。③ 許可の出し直し（承認の要る道具は段 8 のカード）。
- ②で確かめる点（調査の指摘。自分では未確認）：`resolveRun` の `transact` の列の中の検査に `interruptRequested` が無い／`isCurrent`・`transact` は ACK を条件にしない／`propose_scene_body` は Native で `requestId` を使わず、届くたびに提案の行を作る（書いた後・台帳の更新の前に落ちると、再実行で提案が 2 件になり得る）。
- 元の試行が書き込み済みで台帳が `pending` のまま落ちた時、Codex と木の書き手は provenance も照合するので、出し直した許可では「違う内容の再利用」で拒まれる（二重には書かない。画面には失敗に見える）。扱いは commit の証跡の段で決める。

### DR-A3R-21 ②の登録の範囲と、段 8 の口を呼ぶ位置（2026-12-09、コードの編集の前）

- 登録する `executionId`：`batch` の `phase` が `batch` で、最後の応答に結果の無い道具が 1 つ以上ある時の、その応答のものだけ。**初回の** ACK の成功の時にだけ登録する（再 ACK では何もしない）。別の回の登録があれば `null`。
- 段 8 の口を呼ぶ位置を改める（`adoptResume` の直後 → ACK の成功の処理の中。登録の後、返事を返す前に、claim ごとに 1 回）。口は `resolveRun` が `recorded` でなければ `unavailable` を返すので、ACK の前に呼ぶと必ず失敗する。画面は ACK の返事を待ってから loop を始めるので、「`begin` の前に口が返る」は守れる。claim で読んだ Interaction と台帳の行は、ACK まで Main が持つ。SessionTasks は異論なし（コードの読み、2026-12-09）。
- `unavailable` は中断に戻すだけで、承認の待ちは残す。`invalidate_approval` を呼ぶのは `superseded` の時だけ（第 6 節のまま）。
- 組み立てで満たすこと（SessionTasks の指摘、コードの読み。未実測）：
  - `resume_ack` は毎回 handler に届き、2 回目の ACK も成功を返す。claim ごとに口の実行中／済みを持ち、2 本目は 1 本目の結果を返す（2 本目の `unavailable` を失敗にすると、1 本目のカードを壊す）。
  - 通知は 5 秒で打ち切られる。打ち切りの後に口が `opened` を返す場合を試験にする。
  - 承認待ちの claim は、ACK の受理の条件（`running` だけ）と、`running` 以外で ACK の timer を消す扱いの両方に当たる。
  - `runs` と `waits` は IPC の配線と同じ instance を渡す。
- ③（許可の出し直し）の条件の追加：固定の結果にした行には、実行状態が `pending` のままのものがある（`fixed_unexecuted` など）。①の守りだけに頼らず、claim が結果を持たせなかった道具の行に限る。書き込みの行が `execute`／`reissue_card` になるのは、許可が未発行か承認待ちの時だけ（`agentRunReconcileApproval.ts`）。
- 残る限界：`transact` の列の中の検査に `interruptRequested` は足さない（7b では変えない。③の配線の時に確かめる）。③が無いので、①②だけでは再開した回の書き込みはまだ通らない。

### DR-A3R-22 一覧の分類が `batch_resume` を返す結線（2026-12-09、7b。コードの編集の前）

- 事実：
  - 一覧の分類（`agentRunInterrupted.ts` の `classify`）は、台帳のある回を `not_resumable` にする。claim は 7b で台帳のある回を受ける。
  - 今の製品では利用者はこの経路に届かない。帯は `AGENT_RUN_NOTIFY_ENABLED`（`InterruptedRunSlot.tsx`）、main の再開の依存は記録の旗（`ipc.ts` の `agentRunResumeDeps`）の内側で、どちらも閉じている。
  - 分類の呼び手は 3 つ。状態の照会は phase と `resumeKind` を返す。本文の読みと、閉じる前の照合は `plan` だけを使う。
- 決定（Mastra の起案。新しい送信先・保存・閾値の変更・契約・authority・wire の欄の追加は無い）：
  1. claim の前の判定（待ちが無い → 候補の読み → 待っている承認の ID と版が空）を 1 つの関数にして、claim と状態の照会の両方から呼ぶ。条件を別々に書かない。
  2. 分類は書かない。候補が「隠す印が要る」と返しても、印を書くのは claim だけ。
  3. 呼ぶのは状態の照会だけ。台帳のある回で、今の順（保存済み → 終端処理 → 再開不可の理由 → checkpoint の欠落 → 止めた理由）を過ぎた時に限る。
  4. 通れば phase は `resumable`、`resumeKind` は `batch_resume`、`plan` は今の破棄の計画のまま。通らなければ今と同じ `not_resumable`。
  5. 固定の結果の文：照会は画面の文を持たないので、main の代わりの文（上限の 1,024 byte）で判定する。大きさの上限の際では、claim が通る回でも「続ける」を出さない側になる。大きさは JSON にした後の byte 数で測るので、これが成り立つのは、画面の文が引用符・バックスラッシュ・制御文字（改行を含む）を含まず、上限より十分短い場合だけ。含む文では、帯が「続ける」を出して claim が `not_resumable` を返すことがあり得る（claim が拒む側）。今の日本語と英語の文は含まない（`chatAgentResumeFixedTexts.test.ts` で固定）。
  6. 候補の読みが壊れた形で失敗した時は、`not_resumable` に落とす（今の帯と破棄の操作を壊さない）。版・窓の変化と期限は今の扱いのまま。
  7. 承認待ちは、claim と同じく再開不可（DR-A3R-18 の 2）。段 8 は共有の関数を直して、両方を同時に変える。
  8. 部分保存の行がある回は、claim と同じく再開不可（DR-A3R-16 の 4）。第 3 節の 5 の「部分保存は可」は、まだ満たさない。
  9. 起点の user 行の保存は、claim も照会も条件にしない（画面が保存し直す。`chatAgentResumeStoreActions.ts` の `userMessageAlreadySaved`）。第 3 節の 5 の前半とは異なる（実装の時に確認）。
- **DR-A3R-13・22 技術追補（固定文）**：wire の5欄と各欄の上限は変えない。実 claim は指定された全欄が同梱の日本語または英語の一組とキーごとに完全一致するときだけその正本を使う。保存済み結果の言語でなく現在の要求の言語で畳む。`fixed_executed` は「実行済み」の本文＝要約・非エラー、`fixed_failed` は「失敗」、`fixed_rejected` は「拒否」、`fixed_unexecuted`・`fixed_superseded`・`fixed_expired` は「未実行」、`stripped` は「古い結果」。後の6種は要約に `Error: ` を前置した本文・エラー、7種とも 0 token。返却と採用には同じ fold の結果を使う。
- **照会との分離**：上記 5 の仮文は main のサイズ見積もり専用。実 claim と同じ容量・pending の判定を通した可否（または注入待ち）だけを返し、仮文・batch・採用候補は引き渡さず、DB には書かない。表示が通っていても実 claim は前後で独立に候補を読み直す。承認、Codex の分類、保存欄、送信先および採用後の送信要求の信頼境界は変えない。
- 持ち主と寿命：状態の照会に、候補の読み（複数の SELECT と動的 import）が加わる。書込み・timer・子 process・外部通信は無い。照会の期限と、窓・権限・workspace の確認の中で動く。呼ぶ回は、台帳のある中断の回だけ。
- **旗を開ける前の必須**（DR-A3R-18 の「承認待ちの回の受理と試験 10」に加える。利用者の回答と食い違うので、**3 つとも残る制限に回さない**。統合の指示、2026-12-09）：
  - 承認が満了した回の再開（問 127「両方できるように作る」）。満了した回は部分保存になる（#1529）ので、部分保存の回を一律に止める DR-A3R-16 の 4 を、満了で止まった回に限って通す形に直す。作者の Stop と権限の変更で止まった回は問 127 の対象外で、今のまま。
  - ③ 許可の出し直し。再開した回の書き換えは、保存済みの道具でも必ず新しい承認カードを通し、前の許可を使い回さない。識別が残っていない時は、問 122 の問い 4 のとおり「未実行」を返して AI に提案し直させる。
  - 5b（問 141「何度でも続けられる」）。2 回目の再開を止める守りで代えて旗を開けることはしない（第 8 節の 7 の「5b が間に合わない時は…」の守りは、5b までの間の安全のためなら入れてよい）。
  - 保存の欄を増やすか承認の境界を変える場合は、実装の前に統合へ知らせる。
- 残る制限：帯を出した後に状態が変わると、claim が拒み、画面は何も表示せずに戻る（帯と破棄の操作は残る）。候補の読みは 1 時点の写しではない（DR-A3R-14）。照会は 1 回分の期限の中で候補の読みが増えるので、期限を超えると照会全体が `unavailable` になる。

### DR-A3R-23 依頼の無い書き換えの行の突き合わせの直し（2026-12-09、コードの編集の前。統合が了承）

- 事実（コードの読み）：
  - 第 5 節の「依頼（Interaction）なし・`issued`／`consumed`」は起きる。旧い発行は AI の応答を受けた時に台帳へ `issued` を書き、書込みの直前に `consumed`、成功で `committed` を書く。承認の旗が閉じた時の全部の書き換えと、旗が開いていても本文の提案（カードが要らない）がこれに当たる。
  - 保存済みの書き換えには、新しいカードも許可も出ない（発行は AI の応答を受けた時だけ）。DR-A3R-20・21 の「再実行する書き換え」は、実際には main が拒む。
  - 保存した結果の成否の欄は `isError` の真偽だけ。失敗の中には、書けた後の例外が混じる（画面の再読込の例外、Native の commit 後のエラー）。
  - 台帳に `failed` を書く所（`agentLedgerSettle.ts` の実行前の失敗 2 つ、`ipc.ts` の実行前の弾き 2 つ、`agentApprovalExchange.ts` の却下・superseded と許可の監視の開始失敗）は、すべて writer の前。
- 決定：
  1. 保存済みの書き換えは実行しない。結果が無く、書いていないと台帳で言える行には「未実行」の固定結果を返し、AI に提案し直させる（問 122 の問い 4 と同じ向き）。発行の入力は広げない。
  2. 対象は、台帳で許可を通す書き換えの道具（`agentRunToolKind.ts` の `write`）の、依頼の無い行。読み取り・質問・画面の道具は変えない。承認待ちの依頼がある行は第 6 節のまま。承認済み（解決済み）の行には、食い違いの 2 つの規則だけを当てる（統合の回答、2026-12-09。偽の失敗を AI に渡さないため）：実行が `committed` で結果が失敗なら実行済みの固定結果、実行が `committed` でないのに結果が成功なら止める。最後の応答と前の応答の両方に当てる。ほかは第 5 節のままで、承認済み・未実行は「未実行」の固定結果（承認は再利用しない）。却下・superseded・満了の行は変えない。
  3. 最後の応答の行（「結果」は checkpoint に保存した同じ `executionId`・`toolUseId` の結果。成否は `isError` で見て、文では見ない）：

     | capability／実行               | 結果なし                                 | 結果が成功 | 結果が失敗                               |
     | ------------------------------ | ---------------------------------------- | ---------- | ---------------------------------------- |
     | `not_issued`／`pending`        | 未実行の固定結果                         | 止める     | 結果を返す                               |
     | `awaiting_approval`／`pending` | 未実行の固定結果                         | 止める     | 未実行の固定結果                         |
     | `issued`／`pending`            | 未実行の固定結果                         | 止める     | 結果を返す                               |
     | `consumed`／`pending`          | 止める                                   | 止める     | 止める                                   |
     | `issued`・`consumed`／`failed` | 止める                                   | 止める     | 結果を返す                               |
     | `consumed`／`committed`        | 実行済みの固定結果（本文の提案は止める） | 結果を返す | 実行済みの固定結果（本文の提案は止める） |
     | 上のどれにも当たらない         | 止める                                   | 止める     | 止める                                   |

  4. 前の応答の行（結果が無い行は今も `malformed`）：

     | capability／実行                                       | 結果が成功 | 結果が失敗                               |
     | ------------------------------------------------------ | ---------- | ---------------------------------------- |
     | `not_issued`・`awaiting_approval`・`issued`／`pending` | 止める     | 結果を返す                               |
     | `consumed`／`pending`                                  | 止める     | 止める                                   |
     | `issued`・`consumed`／`failed`                         | 止める     | 結果を返す                               |
     | `consumed`／`committed`                                | 結果を返す | 実行済みの固定結果（本文の提案は止める） |
     | 上のどれにも当たらない                                 | 止める     | 止める                                   |

  5. `consumed`／`pending` は、保存した結果があっても止める。失敗の結果では「何も書いていない」と言えないため。統合の指定していた「版の食い違いの後に続けられる」は外し、止めて見せることを試験で固定する。
  6. ACK で前の `executionId` を結び直すのは、最後の応答にカードを出し直す行がある時だけにする（DR-A3R-20 の②と DR-A3R-21 の 1 項目目の訂正）。読み取りのやり直しはこの結び直しを使わない。「結果の無い道具がある」を条件にすると、同じ応答の「未実行」にした書き換えの ID が引けるまま残る。
  7. claim と `consumed` の記録の排他は、Native には無い（Native の台帳の更新は中断中の回も受け、版を進めない）。main の記録器の回ごとの列、追跡している回の同一性、claim の前後の台帳の照合が守る。

- 信頼境界：新しい送信先・保存の欄・内部通信・許可の発行の入力は増えない。checkpoint の結果は画面から届いた値なので、台帳と食い違う時は台帳の側（固定の文か、止める）を採る。書き換えの道具の結果の露出の区分は `none` で、当たる hidden の検査は無い。
- 残る制限：
  - 書き換えが writer で失敗し（版の食い違いなど）、その後に中断もした回は、続けられない。直し（巻き戻りを言える符号つきの失敗を台帳に書く）は旗の前の必須にせず、版の後の候補（統合の判断）。
  - 確定の記録だけが失敗した回は止める。中断の後に `consumed` だけが書かれ writer に進まない回も、書いていないのに続けられない。
  - 本文の提案で結果が無いか失敗の、確定の行は止める。
  - 「未実行」を返した回は、AI の応答が 1 回増える。
  - **Codex の項目の作成・更新**などの未対応の道具を含む回は、結果の有無に関係なく続けられない（5-3d のまま。今回は変えない）。**（作成・更新は DR-A3R-30 で置き換え済み。保存された受領は台帳と一致する場合に限り再利用する。）**この製品で AI に頼む書き換えの中心なので、見える残る制限の一覧の上の方に置き、旗を開ける前の V7 の測定でその回の割合を必ず出す。多ければ、旗の前に対応するかを利用者に伺う（統合の指示、2026-12-09）。

- **実装済み（#1668）**：決定 1（依頼の前に止まった書換えは「未実行」の固定結果にして、AI に提案し直させる）。`electron/main/agentRunReconcileApproval.ts` の `fixed_unexecuted` の分岐。

### DR-A3R-24 5b：再開した回の注入の到着と、止める境界の移動（2026-12-09、コードの編集の前。DR-A3R-8 の決定 (2) を置き換える）

- 事実：
  - 実 Native の一時の試験（2026-12-09、試験は戻した）：ACK が `recorded` を返した直後の DB の checkpoint は claim 前の値のまま（`injection.unrecorded: false`、version・step も変わらない）。ACK の後に画面の通知なしで AI が提案し直し、書込みが `committed` になってから再中断すると、次の候補は `stop`／`records_incomplete`。前の書き換えが再び「未実行」になる形ではなく止まる。
  - adopt 用 checkpoint の `injection.unrecorded: true`（`agentRunResumeAdopted.ts:55`）は main の追跡中の値（メモリ）で、次の記録が届くまで DB に出ない。`unrecorded` の merge は OR で、到着では下がらない（`agentRunCheckpoint.ts:235`）。
  - 画面は再開した回に注入の通知を送らない。再開の側に `onCheckpoint` の接続は無く、adopt 済みの notifier は結果・counters の cut も捨てる（`agentRunNotifier.ts` の `checkpoint()` の `adopted` の早期 return。Codex の調査、2026-12-09）。
  - `writeCheckpoint` は成否を返さず、失敗時は `agentRunMarkNotResumable` を試みる（`agentRunRecorder.ts:909`）。画面の loop が動くのは ACK の `recorded` を受けた後だけ。
- 決定（Mastra の起案。保存の欄は checkpoint の JSON の中だけで、列・表・新しい送信先・認可の変更は無い。DR-A3R-8 の「保存の形に再開の世代を足す」と問 141 の範囲）：
  1. **印が守るもの**：書込みの二重実行ではなく、再開後に AI へ送った文脈（注入）の記録の欠け。書込みは台帳が守る（DR-A3R-23）。読み取りと最初の送信の再実行は作品を書かない。
  2. **境界**：止める境界を「claim の commit」から「ACK の成功前」へ移す。loop は ACK の `recorded` の後にしか始まらないので、claim の commit から ACK の永続化の間は AI へ何も送られていない。その間に落ちた回は、claim 前の checkpoint から同じ候補を読み直せる（止めない）。
  3. **保存**：`checkpoint.injection` に `awaiting?: number`（到着待ちの claim の世代）を足す。世代は claim の結果の `version`（既存・検証済み）。adopt は `unrecorded: true` ではなく `awaiting` を立てる。`unrecorded` は「画面が記録できなかったと申告した」だけを表し、今のまま OR で下ろさない。`awaiting` が無ければ未再開として扱う。
  4. **ACK の処理**（main。Run ごとの列の中で直列）：権限・Run の状態・期限を確かめる → adopt 用 checkpoint（`awaiting` あり）を、保存の大きさの検査に通して `step + 1` で永続化する（成否を返す口を足す）→ 成功した時だけ ACK のタイマーを解除し、`executionId` を登録し、`recorded` を返す。永続化の失敗・期限後の完了は ACK を成立させず中断へ戻す。同じ ACK の再送は、成功済みなら再び書かずに同じ応答を返す。
  5. **到着**：画面は、文脈の準備の完了後・loop に入る前に、注入の cut（`items` は `prepared.injectionExposure`。空でも送る。`generation` に claim の版）を 1 回送る。main は世代が adopt の時に控えた値と一致する時だけ取り込み、`awaiting` を下ろす。不一致は取り込まない（`awaiting` を残す）。画面はこれを読み取りの再実行・カードの待ち・最初の送信のどれより前に**積む**（IPC の列で順に並ぶ）。main の受理・永続化の完了までは待たないので、「届く」順までは保証しない。遅れて落ちた回は `awaiting` が残って止まる側（下の「止まる経路」）。
  6. **結果・counters**：adopt した回でも既存の cut を通す（notifier の `adopted` の早期 return を外し、再開の側に `onCheckpoint` を接続する）。これが無い間は、再開した回が再び中断すると 2 回目の再開は止まる（V8「何度でも続けられる」が満たされない）。
  7. **判定**：`judgeBatchResumeRecords` は `awaiting` が残っていれば止める（理由 `injection_awaiting`）。`unrecorded !== false` と `injection` の欠落は今のまま。`injection` が undefined の回（露出オブジェクトなし）は印の対象外（adopt は `injection` がある時だけ印を立てる、今の動き）。counters の下限の判定は独立して残る。
  8. **ACK の処理の順**：[権限・状態・期限] → [印の永続化] → [タイマー解除・`executionId` の登録] → [承認待ちの回の claim の組み立て＝段 8 の呼び出し、DR-A3R-21] → `recorded`。PR の順：突き合わせの直し → 5b → 承認待ちの回の claim → 満了の回 → 段 10。
- 止まる経路として残るもの：
  - ACK の永続化が commit した後、`recorded` の応答が画面に届く前に落ちた回（loop は始まっていなくても止まる）。
  - 再開の後、最初の注入の到着が届く前に落ちた回。
  - 世代が合わない到着、または画面が「記録できなかった」と申告した回。
  - ACK の再送・期限（15 秒）の後に永続化が終わった回（ACK を成立させず中断へ戻す）。
  - 世代の欄が無い古い形：欄なしは未再開として扱う。adopt の印が DB に残らなかった古い形とは区別できないが、再開は旗の裏で未公開なので、実データは無い。
  - 6 が入る前の間の、再開した回の 2 回目の再開（確認済み）。
- 試験（実 Native。advisor の条件）：再開 → カードの待ちで中断 → もう一度再開できる／ACK の再送で世代が二重に進まない／期限後の永続化で ACK が成立しない／世代の不一致の到着は取り込まない／古い形（`unrecorded: true` のまま）は止まる。
- 確認済み（実 Native、2026-12-09）：固定の結果だけで応答が揃う batch（書き込み 1 件の「実行済み」）は、注入と計数の cut が届いた後に再中断すれば次の再開が通り、計数の前に落ちた回は止まる（理由は問わない）。再開した loop は固定の batch を AI の呼び出しなしで処理した直後に計数を送るので、止まる窓は一瞬。結果が揃っていない batch への counters の cut は main が受理せず、保存失敗扱い（`checkpoint_write_failed`）になる（既存の動き。画面の loop は batch の完了後にだけ計数を送る）。
- 未確認：再発行のカードを含む batch（承認待ちの回の claim）での同じ往復は、その段の試験で確かめる。起動時 JS（新しい静的 import は不要の見込み。実測は PR の時点）。ACK の永続化と中断の競合（遅延した書込みが実際に commit した場合）。

#### 追記（2026-12-09、5b の点検。DR-A3R-24 の置き換え）

- **ACK の返事の期限を 8 秒にする**：画面は追跡付きの変更の返事を 10 秒で諦める（`src/lib/tauri.ts`、`IPC_TIMEOUT_MS`）。5b-1 で main の ACK の IPC 待ちを 15 秒にしたため、10〜15 秒の間に誰も受け取らない `recorded` が成立して `awaiting` が残り得た。`AGENT_RUN_RESUME_ACK_REPLY_MS = 8_000` を足し、(1) route の `resume_ack` の返事、(2) recorder が ACK を受けてから永続化を終えるまで、の両方をこの期限にする（claim の応答から ACK が届くまでの 15 秒は変えない）。過ぎた永続化は成立させず中断へ戻す（置き換え：止まる経路の「ACK の再送・期限（15 秒）の後」は、「ACK を受けてから 8 秒の後、または claim から 15 秒の後」）。
- `before_response` の adopt も `checkpoint.value` を持つ（adopt が起点を読む）ので、ACK の永続化で checkpoint が無い回は生じない。ACK は同じ checkpoint を `step + 1` で書き直すだけで、大きさの上限は元の保存と同じ。

### DR-A3R-25 承認待ちの回の claim の組み立て（2026-12-09、コードの編集の前。DR-A3R-21 の「段 8 の口の位置」と DR-A3R-24 の 8 を置き換える）

- 事実（コードの読み。Codex の調査と自分の確認、2026-12-09。実測は無い）：
  1. recorder の `interruptRun`（1 つの Run）は承認の待ち（`approvalRuns`）を閉じない。閉じるのは route の `closed`／`finalizing`、`interruptAll`／`interruptSender`／切替だけ。段 8 が開いた待ちを ACK の失敗の枝で中断へ戻すと、待ちが開いたまま残る。
  2. 段 8 の口（`createAgentApprovalResume`）は `recorder.resolveRun`（同期）と、port を通して Run の列に積む交換（`reopen`）を使う。ACK の列の中で await すると、同じ列へ積み直して詰まる。
  3. 印の永続化（DR-A3R-24）を段 8 より前に置くと、段 8 が `unavailable`／`superseded` を返した回に `awaiting` が残り、その回は二度と続けられない。印が守るのは loop が始まった後の注入の記録だけで、loop は `recorded` の後にしか始まらない。
  4. Native の claim は承認待ちの回を `waiting_approval` の状態で返す（`agent_runs.rs` の claim）。ACK の生存判定、adopt の timer の発火条件、保存時の timer 解除は `running` だけを見ている。
  5. 画面は ACK の返事を 10 秒で諦める（5b の点検で main を 8 秒にした）。
- 決定（Mastra の起案。新しい送信先・保存の欄・閾値・契約・authority の変更は無い。承認の境界は変えない：カードは今までどおり利用者が決める）：
  1. **ACK の順（DR-A3R-24 の 8 の置き換え）**：[列 1：権限・状態（`running` か `waiting_approval`）・期限の確認 → `executionId` の登録] → [列の外：段 8 の口。承認待ちの回だけ] → [列 2：状態・期限の再確認 → 印の永続化 → timer 解除] → `recorded`。**印の永続化は、`recorded` を返す直前の、最後に失敗し得る段**にする（DR-A3R-24 の「印の永続化 → 登録 → 段 8」を置き換える）。
  2. **失敗の扱い**：段 8 が `opened` 以外、または列 2 が失敗した時は、開いた待ちがあれば `approvalRuns.close(key, "interrupted")` で閉じ、Run を中断へ戻す。承認の Interaction は DB に残す（待ちは残す）。この時点で印は書かれていないので、同じ候補を読み直せる（止めない）。`superseded` も同じに扱う（この段では承認を無効にしない：無効化と、その後に固定の結果〔却下・superseded で failed の行〕で続ける道は、旗の前の必須の別の段でまとめて作る。無効化だけを先に入れると、台帳の行と Interaction の状態が食い違う候補が出る）。その間 `superseded` が続く回は再開できず止まる側（旗は閉じている）。
  3. **段 8 を呼ぶ側**：recorder は段 8 に依存しない。route が `acknowledgeResume` へ口（claim に控えた Interaction と台帳の行を渡して `opened／unavailable／superseded` を返す関数）を渡す。口を渡さない配線で承認待ちの回を ACK した時は、中断へ戻す（開けない）。
  4. **ACK の再送・競合**：claim ごとに ACK 全体（列 1 から列 2）の Promise と結果を 1 つ持ち、2 本目はそれに合流する（`timer === undefined` を成功の印に使い回さない）。返事の期限（8 秒）が先に切れた後に `opened` が返った場合は、待ちを閉じて中断へ戻す（誰も受け取らない `recorded` を残さない）。
  5. **claim の組み立て**：claim の前の判定（待ちなし：ID・版とも空／承認待ち：ID・版が揃い、最後の未完了 batch に対応する `reissue_card` の行が一意）を 1 つの関数にして、claim と一覧の分類の両方から呼ぶ（DR-A3R-22 の 1）。claim の後は、候補が示す状態（`running`／`waiting_approval`）を要求し、adopt に実状態を渡す。claim の後に `get_pending_approval` の詳細を読み、候補の ID・版と台帳の `(executionId, toolCallId)・道具名・digest` を照合して adopt に控える。質問待ちと `fixedTexts` なしは今のまま止める。
  6. **PR の割り方（小さい順）**：① 下支え：ACK の生存判定・timer・保存時の解除を `waiting_approval` まで広げる、adopt に承認の控えを持たせる（事前判定はまだ開けない＝承認待ちは claim の前に止まる）。② 段 8 の組み立て：2 段の ACK、口の配線、結果の共有、期限後の掃除、失敗時に待ちを閉じる。実 Native の試験が通ってから ③ 事前判定を開く（claim と一覧）。
- 試験（実 Native。advisor の条件）：
  - 承認待ちの回を再開 → 段 8 が待ちを開く → カードの待ちで再中断 → もう一度再開できる（受入れの試験の 1 つ）。
  - 段 8 が `unavailable`／`superseded`／例外の時、印が書かれておらず（`awaiting` なし）、待ちが残らず、同じ候補を読み直せる。
  - 返事の期限の後に `opened` が返った時、待ちが閉じて中断に戻る。
  - 2 本目の ACK が段 8 を 2 回呼ばず、1 本目の結果を返す。
  - 出し直すカードと旧式の `issued`／`pending` の行が同じ batch にある時（旧式の許可は拒まれ、出し直しは新しいカードだけ）。
  - 承認待ちの回の claim の再送は、書き込みなしで `not_resumable`（DR-A3R-18 の 5）。
- 未確認：段 8 の `opened` の後に列 2 が失敗した時の `reservation` の後始末（`approvalRuns.close` が `reservation.signal` を中止して交換の完了まで進めるか）。画面側で必要な変更は、承認専用の分岐は不要の見込み（ACK を待って loop が既存の道具の `begin` でカードを出す）。

#### 追記（2026-12-09、①②③の点検。DR-A3R-25 の補足）

- **`executionId` の登録の位置**：DR-A3R-20 は「ACK の成功の時」に登録するとしたが、段 8 の `resolveRun` が登録済みの claim を要るので、列 1（印の永続化より前）に移した。失敗した ACK は自分の登録を外す（`registeredExecution`。別の claim の登録は外さない）。その間に書込みが通らない理由：loop は `recorded` の後にしか始まらず、登録だけでは許可は出ない。許可は `(executionId, toolCallId, 道具名, 引数の digest)` が一致する行に、段 8 のカードの回答（利用者の承認）の後にだけ出る。承認の控えが無い回は、登録と永続化を 1 つの列に戻しても同じ（未実施）。
- **カードの鍵**：出し直すカードは元の `(executionId, toolCallId)` で予約される。再開した画面の loop は `parentAuditExecutionId` を batch の最後の応答の `executionId` で初期化する（`chatAgentResumeBatch.ts`、`chatAgentResumeStoreActions.ts` の `continuation?.parentAuditExecutionId`。単体の試験は `chatAgentResumeBatch.test.ts`）。画面から実際にカードが開くところまでの試験は未実施（実 Native の試験は元の鍵で `begin` を手で呼ぶ）。
- **実測**（実 Native）：`reopen` は Run の版を進めない（claim 時の版のまま、列 2 の `run.state.version === version` を満たす）。
- **受入れの試験の範囲**：「再開 → カードの待ちで中断 → もう一度再開できる」は、2 回目の ACK で段 8 が開き直り、回答して書込みが 1 回だけ通るところまで通す（`agentRunResumeClaim.pipeline.spec.ts`）。

### DR-A3R-26 承認が満了した回の再開（2026-12-09、コードの編集の前。問 127 の「両方できるように作る」、DR-A3R-16 の 4 を満了に限って緩める。実装は pi、brief は `pi-jobs/queue/`）

- 事実：
  - 満了した回の assistant 行は部分保存（metadata に `stop_reason: "approval_timeout"`。再開した回は `resuming`）。Rust の `read_turn_persistence` は、この 2 つを `assistant_partial` として完全保存から分けている（第 7 節の決定。Rust・napi の変更は要らない）。
  - 台帳のある回の候補の読み（`agentRunResumeBatchCandidate.ts`）は、`assistantMessageComplete || assistantPartial` で `assistant_persisted` として止める。第 7 節の R4（`batch_resume` は部分保存を許す）が、ここだけ未実装。claim の前後の読みは同じ関数を通る。
  - 満了（30 分）では、Run を `approval_timeout` で中断するだけで、**Interaction は `pending` のまま保持される**（`agentApprovalExchange.ts` の `completeWait` → `interruptForApprovalTimeout`。`agentRunRecorderPort.ts` の注記「pending を保持する」）。`expired` を書く呼び手は main に無い（突き合わせの関数の `fixed_expired` の行は、その経路ができた時のため）。つまり満了した回は、承認待ちの回（DR-A3R-25）と同じ形で、再開の入口が部分保存の行で止まっているだけである。
- 決定：
  1. 候補の停止条件から `assistantPartial` を外す（`assistantMessageComplete` は残す）。`before_response`（`agentRunResume.ts`）は変えない。
  2. 作者の Stop（`cancelled`。完全保存扱い）と権限の変更で止まった回は、今のまま止める。
  3. `resuming` の部分保存（満了から再開した回が再び中断した行）も `batch_resume` を許す（V8「何度でも」）。
  4. 満了した回はカードを**出し直す**（第 6 節・V4：出し直したカードは新しい 30 分。再び満了すれば同じ形でもう一度中断する）。固定の結果にはしない。利用者が「続ける」を押した時にだけカードが出る。
- 信頼境界：新しい送信先・保存の欄・認可の変更は無い。部分保存の行を完全保存として扱うことは無い。承認は再利用せず、出し直したカードへの利用者の回答だけが書込みの許可になる（DR-A3R-25 と同じ）。
- 持ち主と寿命：読みの条件を 1 つ外すだけ。書込み・timer・子 process・外部通信は増えない。
- 試験：満了の回の往復（部分保存の行＋承認 pending の中断 → 一覧が `batch_resume` → claim → ACK で段 8 がカードを開く → 回答して 1 回だけ書ける）、部分保存の 5 通り（満了の印・`resuming`・印なし・JSON でない・assistant 行なし）、完全保存・Stop の回が止まること（実 Native）。
- 未確認：画面側（`chatAgentResumeStoreActions.ts`）が満了の行の再開を受け付けるか。受け付けなければ別の段にする（この DR の範囲外）。

### DR-A3R-27 却下・superseded で failed の行の固定の結果と、再開の ACK での superseded の無効化（2026-12-09、コードの編集の前。DR-A3R-25 の決定 2 の「別の段」、実装は pi）

- 事実：
  - 却下・superseded は、Interaction を閉じた後に台帳の実行を `failed` にする（`agentApprovalExchange.ts` の `markFailed`）。突き合わせの関数は `rejected`／`superseded`／`expired` を実行が `pending` の行にしか当てないので、`failed` の組は「止めて見せる」になる。
  - カードの出し直し（`reopen`）は、保存した対象が今と違えば何も更新せず `superseded` を返す。ACK はこれを中断に戻すだけで、承認は `pending` のまま残るため、その回は何度「続ける」を押しても再開できない。
- 決定：
  1. 突き合わせの関数に、`rejected`／`superseded` ＋ 実行 `failed` ＋ capability `not_issued`／`awaiting_approval` の行を足し、`fixed_rejected`／`fixed_superseded` を返す。`issued`／`consumed` の組は止めるまま。`expired`＋`failed` は、その組を作る経路があれば同じ扱い、無ければ変えない。
  2. `reopen` が `superseded` を返す時、Interaction を `invalidateApproval(superseded)` で閉じ、台帳の実行を `failed` にする（`markFailed` の `superseded` と同じ 2 段。共有できる最小の関数に切り出す）。失敗した時は `unavailable`（承認は `pending` のまま中断）。
  3. ACK は無効化の後も中断へ戻し、**次の「続ける」で `fixed_superseded` の回として通す**（1 回で最後まで続ける形は採らない）。
- 信頼境界：承認の境界は変えない。却下・superseded の承認を実行にも再利用にも使わず、新しいカードも出さない。無効化は DR-A2W-4（対象が変わった承認は閉じる）の範囲。新しい IPC command・保存の欄・送信先は無い。
- 持ち主と寿命：無効化は ACK の列の外の段 8 の中で、Native の既存の command を 2 回呼ぶ（待ちも timer も増えない）。
- 画面に見える制限（統合へ一覧で）：対象が変わった承認待ちの回は、1 回目の「続ける」で止まり、2 回目で固定の結果として続く（1 回余分に押す）。
- 試験：却下・superseded で failed の回の往復（実 Native）、対象が変わった承認待ちの回の 2 回の「続ける」、突き合わせの総当たりの表。

#### 作成・更新が許可の発行前に閉じたときの固定結果（DR-A3R-30 の受領とは別扱い）

| 道具                 | 承認の記録             | main の判定        | 固定文        |
| -------------------- | ---------------------- | ------------------ | ------------- |
| `create_codex_entry` | `resolved`・`rejected` | `fixed_rejected`   | `rejected`    |
| `create_codex_entry` | `superseded`           | `fixed_superseded` | `notExecuted` |
| `update_codex_entry` | `resolved`・`rejected` | `fixed_rejected`   | `rejected`    |
| `update_codex_entry` | `superseded`           | `fixed_superseded` | `notExecuted` |

- 同じ回の呼び出しに承認行が一意に対応し、応答・呼び出しに対応する台帳の許可が `not_issued`／`awaiting_approval`、実行が `pending`／`failed` のときだけ、未実行と判断する。片方の欠落、矛盾、発行後や実行の成否が不明な行には適用しない。
- 保存された結果に露出欄がなくてもよい。本文・要約・`isError`・結果のトークン数は根拠にも送信にも使わず、履歴でも途中の応答でも main が再開時の言語で固定文を作る。`Error: ` と固定文を本文、固定文を要約とし、`isError: true`、計数 0 とする。非空の露出、`basis`、`contentOmitted` は従来どおり拒む。
- 承認を押した後に AI の利用方針や対象の読みで閉じた行も `superseded` に含み、この例外の対象にする（書込みの前に閉じたことは台帳で確かめる）。続ける時は、今の利用方針と対象の可視を送る前に改めて確かめる。
- 台帳は更新せず、カードの再提示も書込みもしない。承認行の無い権限エラーや読み取り失敗で露出欄がない結果は通さない。成功受領の `consumed`・`committed` と出所の照合、ほかの道具の扱いは変えない。
- 固定文で続ける Codex の項目と木の操作は、claim の前と後で対象の可視を読み直す。

### DR-A3R-28 `search_codex` の露出を記録して承認待ちの回を再開する（2026-12-10、5-3d の 5 本目、実装は pi）

- 経緯：V7 の合成測定（`a3-v7-measurement-20261210.md`）では、典型の読みが手前にあると「続ける」が届く範囲が狭かった。12-10 の統合指示の順は ① `search_codex`、② Chronicle の読み 4 本、③ Codex の作成・更新、④ `run_research`。今回は ① のみ。
- 事実：
  - dense の名前・型は Rust の `codex_chunks`（索引の控え）から、概要は検索 cache に載せた時点の `codex_entries.summary` から来る。どちらも現行 DB の値とずれることがある。
  - 融合は、同じ ID が sparse にもあっても dense の値を優先する。dense が空なら sparse をそのまま使う。
  - `exposure.read` は版なしも含めて先勝ちで、`dropHiddenCodexRows` は先頭で版のない候補を渡す。
- 決定：
  1. `search_codex` を既存の `codexExposureExecutor` で包む。
  2. 露出を求められた時だけ、融合・切り詰め後の候補（最大 20 件）を project ID で絞って一括で照合する。名前・型・平文化した概要がすべて一致した場合だけ DB の版を先に記録する。版は AI が見た内容より新しくならないよう、可視性の読みより前に照合する。不一致・欠落は版なしで記録し、その候補が結果に残れば露出欄を付けず、今と同じく続けられない。候補が隠れて落ちれば影響せず、索引が追いついた後に照合できた回は続けられる。
  3. 台帳の `search_codex` の分類を `codex` にする。再開時は既存の照合を使う。
  4. 画面と Mastra の呼び出しは変えない。AI に返す内容・要約・トークン数は変えず、結果の `content` に版を載せない。
- 保存の範囲・信頼境界：問 107 の「道具で読んだ項目の ID・版」と適用 Phase の ID・版・解除の真偽だけを既存の欄に保存する。新しい送信先・保存の種類・契約はない。
- 限界：dense の値が DB と異なり結果に残る回は続けられない。V7 の数は道具の軸だけの上限で、注入の `unrecorded` でも再開が止まる。Mastra は `includeExposure` を渡さず、露出を記録しない（別の本）。

### DR-A3R-29 Chronicle の読み 3 本の Codex 露出を記録する（2026-12-10、5-3d の 6 本目、PR 1／2）

- 経緯：V7 の合成再測定を受けた統合指示の優先順位 ②（Chronicle の読み 4 本）。この PR は `list_events`・`get_event_detail`・`get_character_timeline` のみ。
- 事実：一覧は主役名、詳細は主役名・場所名・参加者の ID と名前、年表は対象の名前（なければ ID）を返す。従来の port は名前の Map と hidden 集合だけを返すが、`listHiddenCodexIds` の判定は既に適用 Phase も解決している。
- 決定：
  1. 共有 executor は `includeExposure` が真のときだけ既存の recorder を動的 import する。renderer は `includeSourceBasis` を渡す。Mastra の呼び出しは変えない。
  2. renderer と Main は同じ project 条件の 1 SELECT で `id`・`name`・`version` を読み、同じ cache から従来の名前 Map と版つきの行を提供する。cache の寿命と無効化は変えない。
  3. 露出を求めるときも可視性判定は 1 回で、同じ判定から可視かどうか・解除・適用 Phase の ID と版を得る。renderer の epoch と Main の project 照合を保つ。
  4. 名前の版を可視性の読みより先に recorder へ渡す。予算適用後に残る一覧の主役、詳細に載る主役・場所・参加者、年表の見出しだけを記録する。ID だけが出て名前の行がなければ、可視性の読みの版を使う。hidden・出力外・出来事側の文や関係、役割は数えない。判定済みの `Character not found` は `[]`、版・証拠の欠落や上限超過、project 不明や実行失敗は欄なし。
  5. 後段で本文を切り詰めても既存の露出欄を保持し、見落としを避ける。AI に返す内容・キー順・要約・トークン数は不変。
  6. 上記 3 本を `codex` にする。`search_codex` と同じく出来事の `basis` は追加しない。再開時は露出を照合し、hidden なら停止、保存された読み結果は固定文に置き換える。
  7. 起動時の Chronicle tool/core に DB・可視性・Phase store の静的依存を追加しない。
- 保存の範囲・信頼境界：既存の露出欄に項目・適用 Phase の ID と版、解除の真偽だけを保存する。名前・本文を加えず、新しい送信先・保存の種類・契約はない。
- 限界：名前を読んだ後の改名では古い版を記録し、再開時は保存結果を再利用しない側に倒す。証拠が上限を超えると欄が落ち、その回は続けられない。後段の切り詰めで多めに記録することがある。Mastra は露出を記録しない。V7 の数は道具の軸だけの上限。PR 1 では `get_chronicle_state` を `unsupported` のままとし、PR 2 に分けた。

**追補：② PR 2 の前提（12-10 22:00 の統合決定 ①、文書のみ）**

- 基点は #1706（`98d9fd4bf`）と #1710（`5c72037f5`）を含む master。150 の枝には積まない。V7 は合成の道具軸だけの上限で、再測定・本番データの確認はしない。
- 現状：`get_chronicle_state` は `unsupported` で、#1710 の露出 wrapper は既存 3 本のみ。core は project 確定後、指定・active の両方に場面 ID がない場合と、project の出来事の読み取りが成功して 0 件の場合に、それぞれ `content: null` を返す。
  それ以外は名前と可視性を読み、人物を選んで snapshot を返す。最終の `characters` に出るのは人物の ID と名前（名前がなければ ID）、最新所在地の名前（引けなければ `null`）で、選定前の候補や所在地の ID は出ない。
- 将来の記録：分類を変えるのはこの道具だけ（既存の `codex` へ）。記録を求められたときだけ #1710 の wrapper と既存の露出欄を使い、名前と版は同じ名前の行から取り、可視性は同じ判定 1 回から証拠を得る。
  記録する参照は、最終出力に残る人物の ID と、最新所在地として実際に名前が出た Codex 項目の ID だけ。所在地の ID は出力と同じ選定から得る。名前の逆引きも別ルールでの再選定もしない。
  他の候補・hidden・出力外・名前が引けなかった所在地・出来事側の本文や関係は数えない。可視性の読みより先に登録した名前の版が先勝ちし、名前の行がなく ID だけを出す場合は PR 1 と同じく可視性の読みの版を使う。証拠の確定は出力に残った ID に限る。
- 正常空と欄なし：記録が要求され、正しい project と照合できている場合に限り、上の 2 つの既存分岐に `exposure: []` を付ける。
  指定場面の不一致や project の確認不能を「場面なし」に読み替えない。指定場面の不一致、project 不明・切替・照合不能、読みの失敗、証拠欠落、上限超過、記録要求なしは欄なし。通常の有効な snapshot の参照が 0 件なら、既存 recorder の規則に従う。
- 不変：AI 向けの `content`（キー順、最近の出来事や日付が後の出来事の出力を含む）、`summary`、トークン数、場面・人物・所在地の選定、可視性、読み回数、cache の寿命、既存 3 道具、Mastra の呼び方は変えない。
  #1706 と重なる `chronicleSnapshot.ts` の出来事の投影（因果の原因・所在地に使う日時の判定を含む）と、自動のまとめの日付が後の結び付き出来事の扱いを維持する。
- 保存と照合：renderer の project／epoch、Main の project 照合、適用 Phase の扱いは PR 1 のまま。出来事の `basis` は追加しない。承認待ち再開には既存の照合を使い、保存された読み結果は従来どおり固定文に置き換える。
  記録は項目・適用 Phase の ID と版、解除の真偽のみ。名前・本文は記録せず、wire／IPC／authority、保存範囲、送信先、公開、旗、schema は変えない。
- 後続の合成試験：2 つの正常空と欄なしの対照、出力人物と名前が出た所在地の ID 集合の一致（同名の別 ID、非選定・hidden を含む）、名前と可視性の読みの間で版が変わっても古い版を使うことを確かめる。
  記録の有無で既存出力・読み回数が同じこと、露出欄のない旧結果では承認待ち再開を拒むこと、#1706 の自動のまとめが変わらないことも確かめる。実装時は先に失敗する試験を確認する。
- 実装は今回は行わない。③ Codex の作成・更新の後、かつこの追補が master に merge された後に、別 brief で扱う。起動時 JS を増やさず、本番コード 300 行以内に収まる根拠を得てから実装 brief を出す。未証明なら出さない。

**追補：② PR 2（実装、12-12）**

- `get_chronicle_state` を `codex` にし、PR 1 と同じ記録器と project 照合を使う。最終出力の人物 ID と、最新所在地の名前が出た項目の ID だけを記録する。`deriveLastKnownLocationRef` の 1 回の選定から名前と ID を得て、`deriveChronicleSnapshotWithRefs` は ID を出力とは別に返す。名前が引けないときは以前の所在地に戻らない。
- 問216：年表の 4 道具は、記録要求時だけ `withExposure` で記録器の動的 import より前に状態の印を取る。project・読み込み済みの project と workspace の世代・nodes・active 場面（turn 固定時も画面の移動を含む）・Phase の projectEpoch と sceneTimeIndex と解決モード・言語を、結果を返す直前に 1 回照合する。違っていれば結果は返すが空配列も含め露出欄を付けない。印は保存しない。
- 問220：印は露出欄の可否にだけ使い、Phase の追加も `phasesByEntry` の参照で検出する。場面・読む順・言語と可視性は記録なしと同じ時点で読み、Phase の取得後にその時点の索引と解決モードを使う。turn が指定した場面は維持し、モデル指定の場面は snapshot の基準だけに使う。読み込み前の `default-project` は未確認とし、状態の読みの途中で検出した作品・指定場面の失効は復元後も取り消さない。
- 記録要求と照合がそろえば、場面なし・出来事 0 件は `exposure: []`。ただし指定された `sceneId` が通常のツリーの場面に一致しなければ、出来事 0 件でも露出欄を付けない。アーカイブ済みの場面は通常のツリー取得に含まれず、その ID を指定した回は続けられない。別の存在確認は行わない。
- 露出欄のない旧結果では続けられない。Mastra は引き続き記録しない。AI 向けの内容、出来事の投影、保存・送信の範囲は変えない。

### DR-A3R-30 legacy Codex 書き込みの受領：作成・更新

- 再開で送る引数は、基本と、その場面で解決した段階の両方が見せる時だけ送る。通常の会話の決まり（段階が公開なら項目を渡す）は変えない。
- 作成の対象は、通常承認・再提示とも `includeSourceBasis === true` の呼び出しだけ。承認と行予約を変えず、書き直しはしない。期待 ID は main と同じ `codex-entry:${requestId}`。Native の commit 応答から、この呼び出しだけに ID と版を控える。
- 問194：一覧の更新は記録の有無によらず基点どおり。パネルと同じ取得に相乗りし、索引・IME・条件付き Undo の順序を保つ。一覧の失敗、検索・再読込による追い越し、表示行の有無は受領の根拠にせず、採否の監視や追加取得はしない。
- writer が正常に返り本文 fence を解放した後、元の作品・workspace（同一 path の openRevision を含む）で個別に版だけを読む。所有者を読みの前後で照合し、期待 ID と Native ID が一致し正の安全な整数版が完全一致するときだけ確認済みとする。欠落の 0・他の版・読取り失敗などでは成功にも再試行にもせず、露出欄を付けない。
- 所有者は request ID の計算前に固定する。未読込を実在する `default-project` と同一視せず、作品・workspace の path・openRevision が揃わなかった開始を後から補わない。受領照合に失敗した場合は既存の `common.error` を返し、項目の不在や Native の未実行を断定しない。
- 成功は `{id,name,type}`（この順。名前と種別は承認入力の trim 値）、`Created codex entry '<name>' (<type>)`、本文 JSON の既定計数、`exposure: []`。`basis` は付けない。確定後でも Stop が先なら loop は結果を記録しない。版・journal・DB 側の名前や本文を受領に含めず、新しい保存・送信先は作らない。
- 更新も通常承認・再提示の `includeSourceBasis === true` に限り同じ照合を使う。承認対象 ID の一覧内事前条件と書込み前の OCC は従来どおり。成功の根拠はその更新の Native 応答と確定後の個別版であり、事前の版・投影・別 execution の応答ではない。検索中の Undo／Redo や通知の順序は変えない。
- 更新の記録付き成功は改名に関係なく `{id}`、`Updated codex entry <id>`、本文 JSON の既定計数、`exposure: []` のみ（`basis` なし）。照合失敗は本文 fence の確定・解放後のエラーで、露出欄も再書込みもない。確定後・結果記録前に Stop した場合は結果を積まず、受領を後から補わない。
- 記録付きの作成・更新で writer・Native・個別確認が失敗した場合、`error` と `summary` はともに既存の `common.error` とする。通常・再提示ともモデル本文・checkpoint・画面要約へ例外の詳細を渡さない。
- 記録なし・偽は追加の版照会なし、従来の DB 行由来の結果・失敗時の診断を保つ。受領の生成だけでは再開を許可しない。
- 作成・更新を `codex` にする。成功受領保存済みなら、未完了応答・履歴ともに、同じ作品・execution・call の台帳が `consumed`・`committed` で、正規引数から再構成した本文と要約、非エラー、非負安全整数の計数、空露出、`basis` なしを満たすことを main で確かめる。未完了応答で承認の action が `fixed_executed` なら正規受領を固定文に置換し、採用時に元の `[]` を引き継ぐ。再々開では、同じ行の action が裏付ける同梱の日英いずれかの `alreadyExecuted`（本文＝要約・非エラー・計数 0）も受理する。履歴の正規受領は置換せず再利用する。
- 更新は改名の有無を問わず、同じ `executionId`・`toolCallId` の `update_codex_entry` の正規引数から、生成時と同じ `String(args.id ?? "").trim()` で対象 ID を確定する。空または不正な Unicode の ID は受理しない。本文 `JSON.stringify({ id })` と要約 `Updated codex entry <id>` の両方を全文一致で照合し、余分なキーや名前を含む旧結果は置換前に拒む。確定後の改名・Undo にかかわらず、現在の名前・種別・版で受領を作り直さない。別の読みや注入が hidden なら回全体を止める。
- 作成・更新の `alreadyExecuted` は main の採用専用で、renderer の新規 cut では保存しない。ACK で保存する既存の checkpoint digest は、正規受領から空露出を引き継いだ固定行がある時だけ、checkpoint 全体と run・その call 群を一緒に照合する。後続の cut は採用時の call 群を増やさない。旧 digest の固定行は正規受領を経たか識別できないので、初回・再々開とも候補にしない。新しい保存欄・永続タグは設けない。
- 作成・更新の中断試験（DR-A3R-23）：通常承認では同じ応答の別 ID の承認待ちで止める。カードを再提示した場合、同じ応答の未承認の別書込みは `fixed_unexecuted` のまま。同じ応答の読み取り中、または次の応答の承認待ちで止め、どちらも再々開まで元の writer は累計 1 回とする。
- 作成・更新結果の非空露出や `basis` は送信歴の根拠にならない。(1) 保存済みの記録：台帳が読み取り以外（作成・更新を含む書込み・質問・UI）の呼び出しで、その結果が非空の `exposure` か `basis` を持てば、照会・claim 前後とも可視性判定や `hidden_source_read` の保存より前に拒む。(2) 保存前（問206）：`create_codex_entry`・`update_codex_entry` の結果にこれらの欄が付いた切れ目は、容量の余裕に関係なく保存せず、再開できない側（`checkpoint_write_failed`）に倒す。（(2) の保存前の拒否のあと、「再開できない」の印の保存（`agentRunMarkNotResumable`）が一時的な DB エラーで失敗した場合は、結果未着の古い checkpoint が残る。その checkpoint に禁止欄は無く再送されない。確定済みの作成・更新と未完了の別呼び出しがあれば、次の中断後に固定文で再開できる。この印は既存の best-effort の扱いのまま、この例外を残る制限として記録する。）**この 2 道具以外の書込み系の結果に付いた欄は、容量上限付近の切れ目で脱落し得る**（脱落後は欄なしに見え、(1) では拒めない。master でも同じ動きで、この単位が悪化させたものではない。残る制限として記録し、強めるなら別の単位で扱う）。
- **範囲と制限（問203、2026-12-12）：** 対象は作成・更新の受領の照合に限る。読みの記録（`get_codex_entry` の詳細欄・子項目・切り詰め、`list_events`／`get_event_detail` の主役・場所 ID など）について、保存本文と `exposure`／`basis` の内容が一致するかを main が突き合わせる検査は、DR-A3R-28／29 のまま（`codex` 分類の読みに `exposure` の配列があることだけを見る）で、この単位では強めない。強めるなら「ID 集合の完全一致を判定できる読みだけ再利用し、それ以外は保存本文を再送しない」形の別単位で、DR と利用者の確認を経る。信頼境界（A3 §5.1）は変えていない。
- commit 後・結果保存前の中断は、台帳から初回の `fixed_executed` を作れても、採用行に露出欄を新設しない。その後の再開は `records_incomplete`。保存済みの `common.error` や容量制限で露出欄が脱落した結果は、初回から候補にしない。

#### 作成・更新の承認が却下・対象変更で閉じた場合

- DR-A3R-27 の表に限り、再開のたびに承認行と台帳から固定結果を作る。保存結果がなく、fold が固定結果を作った呼び出しだけ、採用時に `exposure: []` を記録する。既存の結果に露出欄は補わず、受領用の `adoptedCreateIds` に含めない。受領なしの `fixed_executed` も変えない。

### DR-A3R-31 Mastra が発行した画面委譲の 2 道具を、記録の旗が開いても台帳の入口で拒まない（2026-12-12、旗の前の必須、実装は pi）

- 経緯：記録の旗（`AGENT_RUN_RECORDING_ENABLED`、index.ts:730、false）が開くと、`createAgentLedgerSettle`（ipc.ts:2121-2127）が作られ、`AGENT_TOOL_COMMANDS` の全 command（`ai_tree_plan_apply`・`agent_propose_scene_body` を含む）の invoke が台帳の `beginInvoke` を通る。`assertAdmitted`（agentLedgerSettle.ts:147-157）は、許可が台帳の呼び出しに束ねられていない（`bound` が無い）かつ `authorityRoute` が `history-replay` でない invoke を `AGENT_LEDGER_RUN_UNAVAILABLE` で拒む。`bindCapability`（:138-146）が束ねるのは `capability.ledgerCall` がある許可か、`origin === "approval-exchange"` の許可だけ。
- 事実（確認済み）：
  1. Mastra の発行（index.ts:677-693 の `issueWriteCapabilities`）は `{ issuer: "mastra" }` だけを渡し、`ledger` を渡さない（legacy の発行 ipc.ts:2558-2572 は渡す）。したがって Mastra の許可は `ledgerCall` を持たない。#1642 は許可の record に `issuer: "mastra"` を足した（ipc.ts:282・509・553）。承認の旗の側（ipc.ts:1515-1523。保護の道具は「交換の許可か、Mastra の発行」だけ通す）は #1642 で対応済み。**台帳側は `issuer` を一切見ない**（agentLedgerSettle.ts に issuer の語なし。`ConsumedCapability` :19-22 に欄なし）。
  2. Mastra が renderer に委譲する書込みは 2 つだけ（mastraTurnOwner.ts:1823-1840。`apply_ai_tree_plan`→`ai_tree_plan_apply`、`propose_scene_body`→`agent_propose_scene_body`）。renderer が許可つきで invoke し、Main が消費する。他の Mastra の書込み 13 本は main が直接 Native に書き（`spec.run`、:1802-1935）、台帳の入口を通らない（今も台帳の外）。
  3. Mastra の許可は main の発行と消費の両方が main の持つ record（`agentAuthorityCapabilities` の Map）にある。`issuer` は main が発行時に書く欄で、画面・AI の payload からは入らない。
  4. 台帳つきの Mastra 試験は無い。ipc.test.ts:757 の fixture は第 4 引数 `enabled=false`（台帳が無効）。
- 決定：
  1. `bindCapability` が受ける record の `issuer === "mastra"` かつ道具名が `apply_ai_tree_plan`／`propose_scene_body` の時だけ、`assertAdmitted` の対象外にする。**判定に使うのは main が持つ record の `issuer` と `toolName` だけ**で、payload の値（画面・AI が渡す欄）は使わない。他の 13 道具は Mastra 発行でも対象外にしない。許可なし・legacy 発行・承認交換以外は今のまま拒む。
     この免除は画面に委譲する 2 道具（`apply_ai_tree_plan`／`propose_scene_body`）だけで、Mastra の書込みの直接発行を止める「②Mastra の本」とは独立している（②が入れば許可の発行もこの 2 本に狭まり、入らなくても免除は 2 本のまま）。
  2. 対象外の呼び出しは、記録が無効な時（`ledger` が無い時）と同じ経路を通る：`ledger.dispatch` の unbound 分岐（agentLedgerSettle.ts:160-176）は `dispatch()` をそのまま呼び、台帳への書込み（consumed／committed）は行わない。それ以前の検査（`profileEgress.assertInvoke`、ipc.ts の consume の照合、`agentMutationProjectionMatches`、`bindMainOwnedAgentMutation`）は台帳の有無と無関係に走る。台帳の bound 経路が足す `assertInvoke` の再実行と `ownerIsCurrent` の確認は、対象外の経路では走らない（記録が無効の時と同じ）。受入れ条件に、対象外の経路が記録無効の時と同じ検査を通ることを入れる。
  3. 台帳に Mastra の許可を載せる形（比較案）は採らない：Mastra の発行に ledger を渡すと、`resolveRun`（agentRunRecorder.ts:2264-）が `recorded` を返さない限り `issueAgentAuthorityCapabilitiesForSender` の `if (ledger && !ledgerCall) continue`（ipc.ts:1455）で許可自体が出ず、Mastra の書込み 15 本が全部止まる。`resolveRun` は `scope.executions` に登録された legacy の応答だけを `recorded` にする（読み。Mastra の応答を登録する結線は無い）。載せるには Mastra の応答ごとの登録（新しい結線・契約）が要り、Mastra の記録（mastra\_\* 表）と二重になる。さらに台帳の consumed／committed は **再開の突き合わせ**（DR-A3R-23）のためにあり、Mastra の回は再開しない（下）ので消費者がいない。
- 二重実行しない根拠（統合の条件 (2)。台帳の外で何が守るか）：

| 場面                                           | 守り                                                                                                                                                                                                                                                                      | 根拠（file:line、origin/master 288e74d02）                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 同じ許可の再送（画面が同じ許可で 2 回 invoke） | 許可は 1 回限り。**消費は検査より前に Map から削除する**ので、不一致・拒否でも再利用できない。台帳の有無・記録の旗と無関係                                                                                                                                                | ipc.ts:1515（`agentAuthorityCapabilities.delete`。`consumeAgentAuthorityCapability` は :1502） |
| Mastra 側の二重 execute                        | `writeCapabilities.get(toolCallId)` の直後に `delete`。2 回目は `MASTRA_AGENT_WRITE_CAPABILITY_MISSING`                                                                                                                                                                   | mastraTurnOwner.ts:1800-1801                                                                   |
| 木の適用の書込み側                             | writer が `requestId` と payload の hash で冪等（同じ requestId は保存した応答を返し、payload が違えば `AI_TREE_PLAN_APPLY_REQUEST_CONFLICT`）                                                                                                                            | domain_writes.rs:5934-（`IdempotencyRequest`、`load_idempotent_response`）                     |
| **本文の提案の書込み側**                       | **writer は冪等でない**。呼ぶたびに新しい `staging_id`（uuid）と `prose_staging` の行を作る。したがってこの道具の二重実行の守りは**許可の 1 回限りだけ**に依る（上 2 行）。提案時点では本文を変えないが、提案は後から個別の手動承認なしで自動適用されることがある（下記） | agent_writes.rs:5052-5135                                                                      |
| 1 つの tool_use に許可が 2 つ出る              | 許可は応答の tool_use ごとに 1 回。`requestId` は道具名・作品（`projectId`）・`executionId`・`toolCallId` で決まり、応答ごとに `executionId` が違うため別になる。`chatMessageId` は含めず、消費時に payload と Main の record を別途照合。同じ toolCallId の許可は上書き  | agentToolRequestId.ts:8-14、ipc.ts:1402-1495・1549、mastraTurnOwner.ts:1033                    |
| 再開（中断した回を「続ける」で戻す）           | **Mastra の回は legacy の再開に届かない**：Native は route が Mastra の回を再開の対象にしない（`Released => route != Mastra`）、main も `checkpoint.route !== "legacy"` を弾く。許可は main のメモリ上の Map で、再起動後は残らない                                       | agent_runs.rs:187-190、agentRunInterrupted.ts:499-503、ipc.ts の `agentAuthorityCapabilities`  |
| 同じ toolCallId を別の応答が再び使う           | **この DR の範囲外**（引き継ぎの項目 2＝「Mastra の toolCallId の重複排除が粗すぎる」。mastraTurnOwner.ts:2140・2172・2194・1027-1033・1800）。別の許可で増えた提案も自動適用の候補になる。木の適用は応答ごとに requestId が違い、同じ内容でも新しい適用になり得る        | 項目 2 の直しで扱う                                                                            |

- 本文への反映（問208 の判断根拠の訂正）：**提案と適用は別の処理だが、適用に個別の手動承認が必要とは限らない。**
  - 自動適用には、利用者が作品ごとに有効にする `ai.autoAcceptBodyProposals`（既定 off）と、作品の AI 方針 `bodyWrite` の両方が必要。免除がなくても、同じ設定で MCP などの提案は自動適用され得る（settings/types.ts:228・530、autoAcceptGate.ts:64-78）。
  - 両方が有効な作品を開いて外部書込みの監視が始まると、`drainProposedProse` が発行元を問わずその作品の未確定（`proposed`）行を古い順に読む。別セッションの `prose.propose` を受けた時も、該当場面の最新の未確定行について同じ自動適用の条件を調べる（projectRuntimeComposition.ts:88-96、autoAcceptFeed.ts:41-65・90-117、prose.ts:152-209、externalWriteFeed.ts:394-420）。
  - Mastra の委譲で対象になるのは追記（`append`）。`insert` の自動適用には挿入先が一意に決まるアンカーが必要で、この道具は付けない。「あとで」の印がある行（取り消しで未確定に戻した行を含む）や空の提案文は対象外。対象作品の操作権限が有効で、DB の場面の本文を読み取れ、その場面でインライン AI が動作中でないことも必要（toolExecutors.ts:1108-1128、autoApplyProse.ts:144-184・230-249・275-296）。
  - renderer は未保存の編集を保存してから提案時の `base_version` と場面の版を 1 回照合し、不一致なら手動確認に回す。Electron の自動適用（`agent_apply_prose_stage`）では、同じ作品・場面の行が未確定で「あとで」の印がないことを先に確かめ、本文を組み立てた時に読んだ版を条件に、本文の保存と提案の確定（`accepted`、`prose.accept`）を同じ取引で行う。照合後に版の競合で拒まれた時は本文を読み直して当て直す（初回を含め 3 回まで。autoApplyProse.ts:113・208-225・296-346、sceneBodyBundleApi.ts:66-75、[DR-PAA-1〜4](prose-apply-atomic-draft.md)）。
- 残る制限：
  1. 記録の旗が開いた時、**免除により Mastra の追記提案も既存の opt-in の自動反映の対象に加わる**。許可の 1 回限りが破れて増えた行も、`ai.autoAcceptBodyProposals` と `bodyWrite` が有効な作品を開いた時に未確定で「あとで」の印がなく、版などの条件を満たせば、個別の手動承認なしで本文に反映され得る。同じ場面の同じ版に対する提案を順に処理する場合、先の適用で版が進むと後の行は版が合わない。
  2. 台帳の外なので、Mastra の 2 道具には consumed／committed の行が残らない（再開しないので使い道が無い。2026-12-28 追記：途中で止まった返事の続きだけは Mastra の回でも再開するが、承認の許可は再開しない。この行は変えない）。
  3. この DR は Mastra の経路そのものを開けるものではない（旗 L、`mastraTurnReadBindings`、露出の記録は別。項目 5・7）。
- 旗が閉じている間の挙動：不変。`createAgentLedgerSettle` は記録の旗が開いた時だけ作られ（ipc.ts:2121）、記録が無効なら `ledger` は `undefined` で `assertAdmitted` は呼ばれない。Mastra の許可は Mastra の経路が開いた時だけ発行される。
- 保存の範囲・信頼境界：新しい欄・schema・IPC・契約・送信先は無い。`ConsumedCapability` に `issuer?: "mastra"` を型として足すだけ（main の内部）。信頼の表：`issuer` を書く＝main の `issueWriteCapabilities`（index.ts）だけ／持つ＝main の `agentAuthorityCapabilities` の record／読む＝台帳の `bindCapability`。画面・AI・MCP は書けず、読めない。
- 他の呼び手（初回調査は origin/master 0d5582182、人手の通常適用は 7a0296291 で再確認。この DR では直さない）：
  - AGENT_TOOL_COMMANDS の 15 command のうち、画面から許可なしで呼ばれる入口は `ai_tree_plan_apply` の 1 つだけ。利用者が自分で押す「AI でアウトライン生成／構成を再編」（ScenesPanel.tsx:412・:188 → AiTreeDialog.tsx:58 → runAiTreeGeneration.ts:94 → applyPlan.ts:386）。他の 14 command は agent の道具の実行（toolExecutors.ts）からだけ呼ばれる（`agentProposeSceneBody` の呼び手は toolExecutors.ts だけ。インライン AI の `useAgentProseStaging` が扱う提案後の手動適用・破棄は台帳の対象ではない）。
  - 人手の通常適用（`redo: false`）では、`runAiTreeGeneration.ts:94-100` の ctx に `agentAuthorityCapability` が無く、`applyPlan.ts:312-327・341-386` は `createCanonicalWriteContext` の `origin` も payload に写さない。Main は `interactive-agent-command` として許可を調べるが、`consumeAgentAuthorityCapability` が `null` を返す。`bindRendererAuthorityForIpc` は `authorityRoute: ""` に書き換えてすぐに返すため、`bindCanonicalAuthorityContext` による `origin` の補完に進まない（ipc.ts:1491-1498・1686-1714・1909-1923・1943、ipcContract.ts:4784-4792）。
    - 記録の旗が閉じている今は `ledger` が無い。Main の `dispatch()` → `dispatchInvoke` で IPC 契約の `requireAiTreePlanApplyPayload` → `requireCanonicalWriterIdentity` に進むと、**`requireString` が `origin` の欠落を先に拒む**（ipc.ts:2714・2476、ipcContract.ts:14393・10770-10777・5316-5323・4531・1796-1804）。`ipc.test.ts:254` の補助関数 `agentCapabilityPayload` は `origin: "ai-apply"` を入れるため、実画面の入力とは異なる。人手の入力にその `origin` だけを補っても、次に `requireCanonicalAuthorityContext` の `requireNonEmptyString` が空の `authorityRoute` を拒み、Native には届かない（ipcContract.ts:4568・4701・3388-3399）。
    - 記録の旗が開くと、許可が無く Mastra の免除にも当たらず、空の route は `history-replay` でもないので、IPC 契約の検査より前に台帳の受付 `ledger?.assertAdmitted(canonicalArgs)` が `AGENT_LEDGER_RUN_UNAVAILABLE` で拒む（ipc.ts:2374、agentLedgerSettle.ts:158-168）。
  - 台帳との関係：記録の旗で拒否地点と理由は変わるが、**どちらでも人手の通常適用は通らない（コードの読み。実画面と同じ入力での往復は未確認。537 の spec で確認する）。** したがって **6 の対象外に人手を足す必要はない／足してはいけない**（新しい authority になる）。ただし「画面の人手の適用を通す」直しを将来入れる（Main が人手用の許可を発行する等）なら、その許可は台帳の `bound` を持たないので、記録の旗が開く前に台帳の免除の設計が要る。
  - 別件（A3 の外、製品の不具合の疑い）：AGENT_TOOL_COMMANDS への `apply_ai_tree_plan` の登録は #532（2026-08-16）。人手の通常適用の確認には、許可も `origin` も付けずに実際の画面から Main に渡る入力を使う。

**追記（12-28）**：決定 2 と「残る制限」2 の「台帳の外」は、Mastra が直接発行する `issuer: "mastra"` の許可についての記述。Mastra の構成案（`apply_ai_tree_plan`）を承認したときは、`agentApprovalMainReads.ts` が `origin: "approval-exchange"` で `issuer` のない許可を発行する。記録が有効なら `agentLedgerSettle.ts` の `bindCapability` がこの許可を記録済みの呼び出しに束ね、画面からの `ai_tree_plan_apply` で同じ台帳行が `capabilityState: "consumed"`、`executionState: "committed"` になる。

[実 addon の往復試験](../../electron/main/mastraRunRecord.pipeline.spec.ts)「承認した構成案を画面から一度だけ適用する」で、書込みは 1 回、同じ許可の再送は拒否、承認後・invoke 前に Stop した場合は書込み 0 回を確認した。

### DR-A3R-32 最後のまとめ調べ（`run_research`）で子が読んだ Codex の露出を束ねる

- 経緯：これまでは `run_research` が一度でもあると `unsupported` のため `records_incomplete` で続けられなかった。子の読みを照合できる回は他の読みと同じ条件で続けられるようにする。`none` では露出欄の検査を通らず、後から隠した項目を見落とすので採らない。
- 決定：
  1. `run_research` を `codex` にする。通知が有効なときだけ、露出分類が `codex` の子の読み取りに限って `includeSourceBasis: true` を渡す。`none` の読み方は変えない（例：`get_scene` は本文の書込み待ち後に題名を読み直さない）。各結果を子のループ内で集める。
  2. 親の結果の `exposure` は子が読んだ全件の和集合とする。項目 ID ごとにまとめ、適用 Phase も ID ごとにまとめる。`none` の道具は加えず、露出がなければ `[]` とする。
  3. `codex` の読みで配列が無い場合（失敗を含む）、未対応・表に無い道具、版の欠落、同一項目の解除の真偽・版の食い違い、同一 Phase の版の食い違い、4,096 項目超または 1 項目あたり 512 Phase 超のいずれかで、親の欄ごと省く。後の読みが成功しても補わない。子のループ自体の失敗も欄なし。
  4. 子の `sourceBasis` は束ねない。親の結果は従来どおり版の根拠が無い読みとして扱い、保存本文を再利用しない。Main は、`run_research` の結果が `basis` の欄（空配列を含む）を持つ記録を `records_incomplete` で止め、保存本文を再利用しない。読み取りが成功したときにモデルに返す本文・要約・トークン数は変えない。`search_codex` の記録専用の版照合だけが失敗した場合も、通常の可視性判定を必ず通して検索結果を返し、露出欄は省く。通知が有効な間は、記録指定の有無にかかわらず、親・子の読み取り道具の例外を型によらず共通の出口で既存の `common.error` に置き換える。通知無効時の扱いは変えない。
  5. 承認待ちでは、書込みに到達して承認が決着するまで main は `waiting_approval` のままで子も送信できない。書込みを読みより先に実行したり、許可を子の送信中に保持したりしない。照会・claim 前後とも、最後の応答を再開用に組み立てた後、再提示する書込みより前に結果のない `run_research` があれば停止する（保存済みで外した結果・未着の両方）。逆順や履歴だけの調査はこの条件で止めない。
- 外部送信・保存の範囲：子は親と同じ agent ロールの provider・endpoint を使う。既存の露出欄だけを使い、送信先・送信の種類・schema・IPC を増やさない。Mastra は対象外。記録・通知の旗がともに閉じている間はこの分類は使われず、子への指定も親の欄も増えない。
- 見える制限：
  1. **最後の未完了のバッチ**では `run_research` が再実行の対象になり、子のループが再び走ると provider に再送信する。履歴のバッチでは固定文に置き換える。結果は個別に保存するが、調査の計数は**完了済みのバッチまで**しか復元しない。4 回の上限は復元値に加算して判定するため、**中断をまたぐ実際の調査は累計 4 回を超え、追加費用が生じ得る**。例えば 3 回まで保存し、次のバッチで 4 回目の調査結果を記録後、続く読み取り中に中断すると、再開時の計数は 3 のまま。同じ調査を再実行すると実際には 5 回になる。一方、同じ応答でその調査より後の書込みが承認待ちのままなら、決定 5 により続けられない。
  2. `get_chronicle_state` の読みの途中で場面・状態が変わり、状態の印（DR-A3R-29、528）により露出欄を省いた回や、子の Codex の読みが失敗した回は続けられない。読み直すには利用者が再度送る。
  3. 子のまとめに残った項目だけを判別できない。読んだだけでまとめに残らなかった項目の版の変化でも、続けられなくなることがある。
  4. まとめ調べの起点の場面（`activeSceneId`）と再開判定の起点の場面（`effectiveSceneId`）が異なる回は、調査結果に露出欄を付けないため、続けられない。

### DR-A3R-33 人手の「AI でアウトライン生成」の初回適用

- **決定（利用者の回答、問214）：** 初回適用は専用の入口 `ai_tree_dialog_apply` で通す。確認ダイアログは足さず、取り消しは undo。新しい画面の文言はない。
- **事実：** 画面の初回適用は `origin` を転記せず、許可（`agentAuthorityCapability`）もない。Main の契約検査が `origin` の欠落で拒み、Native（Rust）には届かない。記録の旗とは無関係に起きる（証跡：CI の Electron native）。公開版 v2.0.10 には `ai_tree_plan_apply` がなく、画面が直接書いていたので公開版には出ていない。master の載せ替え（Gate C1・#532）で人手の入口だけが許可の経路を持たないまま残った。次の公開版の前に直す必要があり、A3 の旗の前提ではない。
- **Main の扱い：** route（`interactive-agent-command`）・origin（`ai-apply`）・caller・controls・surface は Main が command 名から決める。許可は要求・消費しない。AI ポリシー（structureWrite、概要つきは bodyWrite も）は Main が検査する。許可つきの `ai_tree_plan_apply` と比べて失うものは、許可（1 回限りの印）、Main の計画の投影照合、Main 発行の provenance への置換。残るものは Native の `ops` からの再計算と field authority（route が同じため）、OCC、冪等。
- **台帳：** `AGENT_TOOL_COMMANDS` に入れず、台帳の対象外とする。DR-A3R-31 の追補は不要。agent の経路（許可つきの `ai_tree_plan_apply`）は変えない。
- **別の undo／redo と重なる場合（問225）：** 人手・agent とも、先行する再生があれば木の変更枠を取らずに終了を待ってから適用を始める。生成中は保持せず、適用中（Timelapse 待ち・書込み・再読込・履歴登録）だけ新しい undo／redo を始めさせない。通常の改名の redo は元から Native の OCC の版を進めないため、移動の確定と履歴登録の間に改名をやり直せると、移動の undo で改名まで戻りうる。
- **残る制限（利用者に見せる）：** (a) command 名を選ぶのは画面側のコードであり、Main はボタンから来たかを自分では確かめられない。許可なしで AI 由来の木の書込みを起こせる入口が画面側の全コードに開く。agent の実行が呼ばないことは画面側のコードと試験が守る。(b) AI の計画の範囲（`AiTreeScope`）を再検査するのは画面側だけで、Main は見ない。範囲は、生成時に編集可とした集合と、適用の直前の木の配下との積で検査する（生成待ち中の移動を拾う）。人手の初回適用では、要求の予約前と `invoke` の直前にも、生成時と同じく `hidden` のメモを編集対象から除く（問219・227）。`invoke` の IPC キューの中で先行する移動は、renderer の木にはまだ見えないので、送信直前の検査でも検出できない。同じく、`invoke` を呼んでから実際に送られるまでの IPC の順番待ち（同時に送れるのは 4 件まで）の間に保存が完了した「hidden にする」設定も検出できない（`contextMode` の更新は版を進めず、Native も可視性を見ない）。その場合、hidden にした直後のメモの名前・場所を AI の案の反映が変える。メモの本文・内容は漏れない。直さず制限として記録する（利用者の決定、問229：6 回目は行わない）。根本は Native が rename・move の直前に「hidden でない」を確かめる新しい契約で、この DR の外の別の単位にする。Native の rename の検査は祖先を見ない。(c) 確認の段はなく、押下で即適用する。(d) 結果不明（応答が返らない）エラーの後の再押下は、新しい計画を生成して適用する（先の要求の回収は行わない）。先の書込みが確定済みなら重複しうる（undo で戻せる）。公開版 v2.0.10 と同じ。

| 箇所                                                                             | `ai_tree_dialog_apply` の扱い          |
| -------------------------------------------------------------------------------- | -------------------------------------- |
| 履歴 journal の登録、`commandRequiresRendererAuthority`、`INTERNAL_COMMANDS`     | 入れる                                 |
| route の選択・束縛                                                               | 許可を要求せず Main が決める分岐を足す |
| Change Feed の書き手の検査と試験、IPC 契約の command 表・型                      | 入れる                                 |
| `AGENT_TOOL_COMMANDS`・`AGENT_AUTHORITY_COMMANDS`、agent の承認の表・Mastra の表 | 入れない                               |
| redo の束縛                                                                      | 変えない                               |

### DR-A3R-34 再開した回の送信前の照合

- 送る前の照合は、読みの前後で作品の状態が同じ時の結果を使う。
- ゴミ箱の記録が無い削除済みの項目を読んだ後に AI の出力がある回は、続けない。

### DR-A3R-35 再開時の注入と削除の記録の照合

- claim の時にあった注入の項目と欄の定義が、送信の時にそろっていなければ送らない。
- 削除の記録は、今の削除に対応する物だけを公開の記録に数える。

### DR-A3R-36 非公開にした時に再開を止める対象の注入

- 非公開にした時に再開を止める対象に数える注入は、AI に送った、または送った可能性がある組み立ての分にする。
- 保留の道具がある再開の 1 回目の注入の通知は、項目を載せない（DR-A3R-24 の到着の扱いは同じ）。

### DR-A3R-37 会話の対象に応じた再開時の照合

- 場面の会話はその場面、章とスニペットの会話は回の控えの場面で照合する。Codex の会話と控えに場面がない回は場面なしで照合する。
- 控えの場面を使う再開のうち、`chat_sessions` の `node_id`・`codex_anchor_id`・`snippet_anchor_id` がすべて NULL の会話だけは、控えの場面で見えることに加え、起点を置ける段階を最後まで畳んだ作者向けの状態が非公開でないことも確かめる。作品全体の会話と対象を削除した会話を同じに扱う。判定できない時は送らない。
- AI 向けの共通の判定は [DR-PHC-1](phase-hidden-content-only-decisions-2026-12.md) のまま、非公開の段階の中身だけを出さない。
