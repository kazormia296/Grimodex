# Mastra 移行 MP-4c-2 の判断記録（renderer の engine 分岐）

- 状態：**草稿**。コード・確定した脅威モデルは変更しない。
- precheck 記録（2026-11-27、ユーザー確認済み、4c-2 PR①）：確定脅威モデルに Q5 の停止通知までの窓と、会話・表示対象・model／接続先・scene の変更時も開始時の値で継続する条件を追記した。途中本文の逐次表示も承認済みだが、契約・実装・脅威モデルへの追記は PR③で行う。新しい送信先・保存先・authority は追加しない。
- precheck 記録（2026-12-23、4c-2 の途中の本文の表示）：表示すること、開始した窓だけに送ること、脅威モデルに追記することは 2026-11-26・27 にユーザー確認済み。停止ボタンで止めて失敗した回の保存は、利用者の回答（2026-12-23）による。契約・実装・追記を同じ PR に入れた（DR-MP4C2-8）。新しい送信先・保存先・authority は追加しない。
- 基点：`origin/master`（作業依頼の指定）。
- 前提：[移行計画](mastra-migration-plan.md) の MP-4、[MP-4 判断](mastra-mp4-decisions.md) DR-MP4-26・29・31・57・58、[脅威モデル](mastra-migration-threat-model.md)。

## 1. 範囲

4c-2 は renderer 側の接続を 3 PR に分ける。宣言する tool の集合が main の集合内に収まる MP の直前に merge する（[移行計画](mastra-migration-plan.md:362)）。旗 L は閉じたまま。

1. engine 分岐、Mastra start の前の scene write flush、audit export registry の予約・完了。
2. authority watcher、quiescence lease 通知での cancel、進行中の send の abort。
3. `send-accepted` の表示位置、`finishReason: "length"` の結果値と画面表示、start 時に確定した会話への保存。

PR 3 は MP-5 の 5c と `chatTurnStoreActions.ts` を共有する。5c が turn の closure を callback で受け渡す形を先に確定し、その後に PR 3 を実装・merge する。並行する場合も、同ファイルの変更を先に統合する。

## 2. 確かめた事実

- 4c-2 の renderer 範囲は engine 分岐、Mastra 分岐に限る flush、authority watcher／lease cancel、pending start の直列化、audit export registry（[MP-4 判断](mastra-mp4-decisions.md:98-103)）。
- workspace 切替の drain は start の終了を期限なしで待つ。main の forced は drain 後。cancel は workspace lease 中も拒否されない（[MP-4 判断](mastra-mp4-decisions.md:766-772)）。
- watcher は workspace、project、AI 方針、license の変化で停止し、会話・表示対象・model／接続先・scene の切替では続行する。Q5 の停止通知までの窓と開始時 context の継続は2026-11-27にユーザー確認済みで、確定脅威モデルへ追記済み。
- 実行中状態は `(chatSessionId, turnId)` で束ね、完了時に開いている会話でなく start 時の会話へ保存する要件（[MP-4 判断](mastra-mp4-decisions.md:2000-2003)）。
- 進捗の通知は数値・識別子だけを運ぶ。例外は途中の本文（response-text）だけで、回を始めた窓へ送る（DR-MP4C2-8。元の約束は [MP-4 判断](mastra-mp4-decisions.md:1956)、画面に見える差の記録は[同](mastra-mp4-decisions.md:2043)）。
- Chat Completions の `finish_reason: length` は現行経路で `end_turn` にまとめられる（[移行計画](mastra-migration-plan.md:295-299)）。
- 調査資料 `.codex-jobs/mp4c2-survey.out.md` はこの作業ディレクトリに無く、内容は未確認。

## 3. 判断（案）

- **DR-MP4C2-1 分割。** 第1節の3 PR とする。PR 1 は start の入口と登録、PR 2 は取消し lifecycle、PR 3 は結果・画面・保存を担う。
- **DR-MP4C2-2 identity と保存。** 実行状態を `(chatSessionId, turnId)` で管理し、保存先 conversation は start 時に固定する。終了時の現在選択値で上書きしない。
- **DR-MP4C2-3 lease と abort。** watcher が失効を検知したら既存 cancel 経路を呼ぶ。lease 取得時にも cancel し、start 時点で lease active なら start しない。drain の対象や意味は変えない（[DR-MP4-29](mastra-mp4-decisions.md:784-791)）。
- **DR-MP4C2-4 進捗・結果。** `send-accepted` は audit begin と送信直前の再確認が成功した後、provider 呼出しの直前に出す。begin 待ち中に Stop された未送信 request の通知を残さない。`finishReason: "length"` は通常完了と区別できる結果値として保持し、画面に途中終了を示す。途中の本文の表示は DR-MP4C2-8 で定める。
- **DR-MP4C2-5 共有部。** MP-5 5c の callback が closure を渡す形を先に統合し、PR 3 はその呼出し形に合わせる。handler 前後の authority 確認を維持する（[MP-5 判断](mastra-mp5-decisions.md:85)）。
- **DR-MP4C2-6 Stop の未配達窓。** 旗 L が開いた後、`send-accepted` 後の Stop は `chatTurnLifecycle.ts` の `agentTransportWillFinalize` により main への cancel が飛ばない。軽微事項として記録し、PR②で必ず修正する。
- **DR-MP4C2-7 旗 L が閉じた最初の turn。** transport の前に phase を `agent-running` に遷移して start IPC を呼び、start が throw した場合は fallback せず失敗させる（`chatTurnMastraEngine.ts:498-506`）。
- **DR-MP4C2-8 途中の本文の表示。** provider の応答 1 回が監査に完了として記録された後、その応答の本文（text の部分だけ）を、進捗の通知の新しい種類 `response-text` で、回を始めた窓へ 1 回送る。画面は受けた順に足す。回が失敗したときは、利用者が停止ボタンで止めた回に限り、途中の本文を「停止しました」の印つきで保存する（利用者の回答、2026-12-23）。停止ボタンを使わずに止まった回（場面・作品・ワークスペースの切替、窓を閉じること、権限の変化、止めた理由が分からない停止）が失敗したときは、本文を画面から外し、保存・次の送信・要約に入れない。強制中断の回は、失敗したときも外す。ただし、今の回で束縛が現在で、画面が他の停止の合図を受ける前に停止ボタンを受けた時は、画面に残す。失敗せずに終わった停止の回は、今の停止の処理に従う。今のチャットとの差：停止ボタンを使わずに失敗した回の本文は、今のチャットでは画面に残って次の送信で AI に渡るが、この表示では外す。道具を使った回は、道具の記録を残さない。再生成を止めた回は、元の返答を残す（今は途中の文で置き換える）。1 文字ずつの表示は含めない（provider からの受け取りは応答ごとのまま）。進捗の通知が「数値と識別子だけ」（[MP-4 判断](mastra-mp4-decisions.md:1956)）である約束は、この種類だけ変える。main は送る直前に、回の終わり・強制中断・Stop・profile・窓・identity・合計の量を確かめ、一つでも外れたらその回は以後送らない。判定と送出は回の終わり方を変えない。作品・AI の方針・license の変化は画面側の watcher が停止の合図にし、画面は合図の後の通知を表示しない。完了した応答は、今と同じく監査の記録に残る。通知は保存も記録もしない。ユーザーの確認は、表示の選択（2026-11-26）、開始した窓だけに送ること（2026-11-27）、追記（2026-11-27）、保存の選択（2026-12-23）まで。ここに書いた細部は、その範囲の中の技術判断で、ユーザーの回答ではない。
- **DR-MP4C2-9 停止で送信を切る（2027-01-02）。** 利用者の停止は、進行中の送信を、その送信の `executionId` で Native の `abort_chat_stream` を呼んで切る。Agent の有無で同じにする。回を始める条件に、この口があることを足す。
  - 監査：Native が停止の印（`AI_REQUEST_STOPPED_BY_USER` だけの失敗、または逐次送信の `stopped`）を返せば `execution.cancelled`。停止の後に別の失敗が届けば `execution.failed`。停止と行き違いに応答が最後まで届けば `execution.succeeded` とし、使った量を記録する。取り消しの理由の文は、送信の前と送信の途中で分ける。
  - 回の結果：停止の後に届いた応答は、道具・書込みの許可・画面・返答の保存・記憶のどれにも使わない。最初の送信なら取り消し、2 回目以降の送信なら、済んだ送信までの `aborted` の集約結果で終わる。停止の後に別の失敗が届いた時、監査の終わりの行を書けない時、応答が先に届いた後に停止した時の回の結果は、この決定では定めない。
  - 停止に数えるもの：停止のボタンと、画面が回を止める条件（第 7 節：workspace・project・AI の方針・license の変更）。
  - 強制中断（制限・切替・終了・窓を閉じる）の扱いは DR-MP3-6 のまま。記憶の要約の送信は対象に含まない。
- **DR-MP4C2-8 の制限。** 作品・ワークスペースの束縛が外れた後に回が完了すると、完了の枝は途中の本文を開始時の値にそろえず、画面の列に残る。場面の切替で止めた回では、途中の本文は列から外れる。

## 4. owner／lifecycle の表（GDX-PRECHECK-001）

| 経路                  | owner                                                          | entry・終了／取消し                                                                                                                | 失敗・有限性                                                                                             |
| --------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| start と実行状態      | renderer の turn coordinator。key は `(chatSessionId, turnId)` | Mastra 分岐のみ。start 前 flush 後に登録し、terminal で解除                                                                        | start 失敗も登録を解放。start は turn の終端まで settle                                                  |
| audit export registry | renderer の execution registry                                 | start 前に予約、terminal で完了。export の drain が待つ                                                                            | reservation の失敗時は start しない                                                                      |
| watcher／lease        | renderer の turn coordinator                                   | authority 変化または lease 取得で cancel。terminal で購読解除                                                                      | cancel が失敗したら黙って継続しない。workspace drain を期限なしに延ばさない                              |
| provider send         | main の turn owner                                             | send 中は abort signal を保持。forced／Stop は既存の owner lifecycle に従う                                                        | native の進行中処理は signal で止まるとは限らない。結果は既存の終端処理で閉じる                          |
| 結果表示・保存        | renderer の start 時 closure                                   | 受理済み send を表示し、固定した会話へ保存。terminal 後に callback を破棄                                                          | length は別結果。遅延 callback が別会話を書かない                                                        |
| 途中の本文の通知      | main の turn owner（送り手は回を始めた窓の id に固定）         | 応答の完了の記録の後に同期で 1 通。回の終わり・強制中断・Stop・profile・窓・identity・合計の量のどれかで閉じ、その回は以後送らない | 返事を待たない。判定や送出の例外で回を失敗にしない。届かない分は終わりの本文でそろう。保存・再送はしない |

## 5. 影響と PR の分け方

| PR              | 主な範囲                                                                | 主な受入れ                                                                                 |
| --------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 4c-2a           | engine 分岐、Mastra start 前 flush、pending start、audit registry       | legacy の呼出し順維持、flush 失敗時に start しない、registry の予約・完了・drain           |
| 4c-2b           | watcher、lease cancel、in-flight abort                                  | 条件ごとの購読、lease active 時 start 拒否、terminal で解除、切替 drain が高々1 sendを待つ |
| MP-5 5c → 4c-2c | closure callback の先行統合後、send 表示、length 結果、固定会話への保存 | begin 待ち中の Stop では accepted を出さない、length を区別表示、会話移動中の保存先を固定  |

N-API／Rust の新規経路はこの案に含めない。3 PR の各々で既存の wire と authority を確認し、追加契約が必要なら第7節の確認まで止める。

## 6. 脅威モデルへの影響

Q5 と開始時 context の継続は2026-11-27にユーザー確認済みで、確定文書へ反映済み。watcher の遅延中に対象が変わる窓、scene 切替後の表示、進行中 request の abort 到達性を残るリスクとする。途中の本文の表示は、契約・実装・追記を DR-MP4C2-8 のとおり入れた。Q5 のうち確定文書へ足したのは停止の合図が届くまでの窓だけで、ほかの時間差（DB が古い間のずれ、本文を読む時点、途中の並び替え、年表の cache）は旗 L を開ける前に改めて確認して足す（2026-11-28、独立レビューの指摘で追記を絞った）。新しい送信先・保存先・authority は増やさない。

## 7. ユーザーに確認する点

回答（2026-11-26、2026-11-27訂正）：停止の条件＝止める：workspace・project・AI の方針（projects.ai_policy の chat）・license。続ける：会話の切替（応答は start の会話に保存）、会話の対象の表示の移動、model と接続先の変更（その turn は始めた model のまま、次の turn から新しい model）、**場面の切替（送信時点の scene で処理する。送信の後に、より前の scene へ移ると、その scene の位置では hidden になる情報が応答に含まれうる。閲覧者は作者本人）**。途中本文の逐次表示と開始した窓だけへの送信も承認済み。Q5 の追記は PR①、途中の本文の契約・実装・追記は DR-MP4C2-8 で入れた。

| ID  | 問い                                                                                                                        | 推奨                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | 確認事項：停止条件と継続条件。                                                                                              | 回答済み：workspace・project・AI 方針・license の変更で停止。会話・表示対象・model／接続先・scene の変更では継続し開始時の値に固定（2026-11-27、本 PR）。 |
| Q2  | 確認事項：W2 の「本文を含めない」を変えて途中本文を逐次表示するか。                                                         | 承認済み：開始した窓だけに送る。契約・実装・脅威モデルの追記は DR-MP4C2-8 で入れた。                                                                      |
| Q3  | 送信先・保存範囲・authority・IPC／wire 契約・既存閾値に変更が必要と判明した場合、変更案を別途確認してから進めてよいですか。 | 個別確認                                                                                                                                                  |

## 8. 採らなかった案と、未確認

- start を drain 対象から外す、start を即返して結果を event にする案：quiescence／wire の契約を変える。必要になれば C-17 に従って停止し確認する（[MP-4 判断](mastra-mp4-decisions.md:784-790)、[同](mastra-mp4-decisions.md:1586)）。
- scope の全変化を無条件に無視する案：DR-MP4-26 が守る対象変更後の開示ずれを広げるため採らない。
- 途中本文を進捗の通知に含める案：2026-11-26・27 の確認の後に採った（DR-MP4C2-8）。
- 未確認：調査資料の内容、実装時の `finishReason: length` の既存結果型との対応、audit begin 後に send-accepted を出す正確な境界、lease watcher と abort の実際の到達・終端証跡。C-17：drain 対象の変更が必要なら作業を止める。
