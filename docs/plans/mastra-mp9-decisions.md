# Mastra 移行 MP-9 判断記録（草稿）

状態：2026-11-27 の U-12 回答と、2026-11-29 の M turn の段保存の承認を第 7 節に記録した。旗 M は閉じている。

## 1. 範囲

旗 M が開いた turn における要約、関連する過去会話、pin、prompt の控え、embedding の移行。旗 M が閉じた legacy 経路では、これらと `chat_message_chunks` を MP-14 まで維持する。

## 2. 確かめた事実

- R-2 の基準値。実 Mastra と一時 DB で、`generate` の tool 1・2 往復と `stream` の 2 往復を測った。各 tool の結果本文は次のモデル呼び出しに届いた。どの呼び出しの直前も、別の adapter で同じ thread を読み戻すと 0 行で、`saveMessages` も 0 回だった。完了時に 1 回の保存で user と assistant が 1 行ずつ残り、両方の ID が SDK の保存要求と一致した。各 tool の呼び出し ID、引数、結果の SHA-256 は同じ assistant 行に残った。[Native 結合試験](../../electron/main/mastraMemory.pipeline.spec.ts)
- DR-MP9-9 の段ごとの保存は、次のモデル呼び出しに入る前に、確定した tool の呼び出しと結果本文を DB から読み戻せれば合格とする。SDK の終端保存だけではこの条件を満たさない。R-2 は通常履歴の保存を測る。A3 の Run と段の対応は、第 7 節の DR-MP9-10 で扱う。
- Mastra が履歴を持ち、renderer は新規 user message を渡す案。既存保存との二重化を避ける（`docs/plans/mastra-migration-plan.md:481-484`）。送る履歴をどちらから取るかは、DR-MP9-4 の 2027-01-02 の追記で回ごとに決める。
- 要約・過去会話・pin は system／context で渡し、cache の volatile tail に置く案（`docs/plans/mastra-migration-plan.md:482`）。
- MP-7 案の表は全て closed。`mastra_message_parts`、`mastra_thread_metadata`、`mastra_resources`、`mastra_observational_memory`、`mastra_memory_vectors`（`docs/plans/mastra-migration-plan.md:428-431`）。
- 2026-11-27 の回答で、要約は OM、過去会話は Mastra 検索、pin と prompt の控えは Mastra、二重 embedding は直ちに Mastra に寄せる方針。DR-MP9-2（目的欄）は取り下げ済み。

## 3. 判断案

- **DR-MP9-1 保存境界（2026-12-27 決定）。** M turn では、main が保存応答の `saved.messages` で今回の SDK の返答 ID を確認できたときだけ、完了結果の `memorySaved` を `true` にする。印は返答の保存だけを表す。画面は `true` のときだけ完了時の返答と prompt の保存を省く。印がない場合と `false` の場合は従来どおり画面が保存する。例外として、本体の保存に失敗した返答も画面が従来の会話履歴に残す。画面は `mastra_message_parts` を書かないため、この完了処理で返答が新しい記憶に入ることはない。従来の会話履歴の読み取りは変えない。作者の行が省かれた回の扱いは未実装。
  - 旗 M を開ける前の必須項目（未解決）。次の 4 点を解く。(1) 画面の予約 ID と DB の返答 ID の不一致を解消する。出典と削除に影響し得るため、必須とする。(2) 作者の行が省かれた回の扱いを決める。作者の行を本体が保存する形と、画面が存在を確かめて保存する形のどちらも、この単位では未実装。(3) 失敗・停止の経路で、画面が作者の行を確認なしに追加しないこと（ID の衝突で返答が保存できなくなり得る）。(4) 再生成・自動再送で、既存行の ID をモデルに渡す経路の入力順を確かめる。加えて、作者の行に付く指定シーン等の控えが本体の保存で失われない扱いを決める。これらは全寄せの作業で画面側の保存を通らなくする時に、まとめて解く見込み。
- **DR-MP9-3 検証。** M を閉じたまま入口 journey から最小の 2 turn 保存・再読込を試し、legacy の挙動を維持する。M は開かない。
- **DR-MP9-4 要約。** M turn の要約は Mastra OM（`mastra_observational_memory`）に移し、観察・反映（reflection）で thread の記憶を更新する。OM の設定は MP-8 adapter の provider／model 設定に合わせ、現行の窓・予算制約内で扱う。同じ会話の旧要約を重ねて注入せず、作者向けの要約表示も OM の内容を元にする。M turn では要約の旧保存・読込を止め、記録先が Mastra に変わる。legacy は MP-14 まで従来どおり。
  - **2027-01-02 追記（適用する回）。** 旧要約の読込を止めるのは、OM の要約が働く回（作者の設定が入で、観察か反映の送信が回の始めに認められた回）だけとする。Agent を使い、OM の要約が働かない回は、記憶の無い回と同じ範囲（画面の会話の履歴と旧要約）を送る。本体は今回の発言と返答だけを保存し、保存済みの行を送る履歴には使わない。画面の履歴は、記憶の無い回と同じく、画面が選んだ会話のものとして受け取る。要約が働く回で旧要約の読込を止める実装は別の単位とし、旗 M を開ける前に済ませる。
- **DR-MP9-5 関連する過去会話。** M turn は Mastra semantic recall を使い、現行 chatRecall と同じ対象範囲の別会話だけを検索する（現在の thread や対象外の会話へ範囲を広げない）。検索結果は system／context の volatile tail に渡す。作者からは自動参照が続くが、検索元と選ばれる結果が変わる。M turn は旧検索と `chat_message_chunks` を読まず、Mastra memory vectors を使う。legacy の索引・検索は MP-14 まで残す。
- **DR-MP9-6 pin。** M turn の pin は、作者が pin した内容を出典 ID 付きの resource として Mastra memory（`mastra_resources`）へ写し、作者指定であることと元の参照を保つ。AI が抽出した記憶と混ぜず、context に同じ内容を旧 pin 経路から重ねて渡さない。作者には pin が引き続き会話に反映される想定だが、追加・解除の反映方法と表示元は第 7 節で確認する。M turn の pin 保存・読込は Mastra に移し、legacy は MP-14 まで現行保存を続ける。
- **DR-MP9-7 prompt の控え。** M turn で実際に送った確定 prompt は `mastra_message_parts` の独立した記録として当該 message／turn に結び付けて保存し、過去メッセージから見返す控えにする。作者には送信時の内容を確認できる状態を保つ想定だが、画面の表示元は第 7 節で確認する。M turn の `chat_message_prompts` 保存・読込は Mastra に移し、legacy は MP-14 まで現行保存を続ける。
- **DR-MP9-8 embedding。** M turn は Mastra の `mastra_memory_vectors` を使い、旧 `chat_message_chunks` との二重 embedding を直ちに止める案。作者には M turn の semantic recall が Mastra の索引から返る。legacy の旧索引は MP-14 まで保持する。M turn が Mastra vectors のみを使う契約は第 7 節で確認する。
- <a id="dr-mp9-9"></a>**DR-MP9-9 A3 durable AgentRun との保存合意（2026-11-27）。** (1) 旗 M の turn では tool の呼び出しと結果を段ごとに `mastra_message_parts` に本文付きで保存する（問 14。引数の扱いは下記追記を参照）。A3 checkpoint は MP-9 message への参照と未解決 1 件だけを持ち、本文を重複保持しない（DR-A3-8）。(2) 各 tool 結果には、場面 revision や Codex 版など、読み取り元 source の印を parts に持たせる。値は read core が返す版を使い、設計は実装 PR で決める。(3) 段ごとの本文は Run 終端まで残し、終端時に MP-8 の DR-MP8-4 と同じ digest に置き換える。完了 turn の本文は残さず、A3 port の終端記録から置き換えを呼べる口を設け、Mastra 経路は owner が呼ぶ。(4) backup、復元前退避、migration 前 snapshot では未完了 Run の途中段本文を空にする（問 19・21、A3 脅威モデル確定）。grimodex-db の backup 写し処理で行い、復元された中断 Run は続行不可とする。(5) 実 Mastra の保存回数（計画 R-2、1〜8 回は未確認）と各段が確実に残ることを試験で確かめる。MP-9 と再入の実証までは A3 が Mastra Run を `resumable=false` で記録する。

  - **2026-12-23 改訂。** (1) の「参照と未解決 1 件だけ」を改める。旗 M は閉じたまま、`agent_runs.checkpoint` に開始時の起点（依頼文・active/effective の場面 ID・言語・tokenBudget/maxToolCalls/maxUserQuestions・injectedItems）と段ごとの数（tokensUsed・limitNoticeSend）を併合する。段には順序付きの文・考え（content/summary/signature）・呼び出し ID、道具名・引数・結果・sourceBasis・exposure を残す。読んだ項目は ID と版・適用 phase の ID と版・released だけ。終端で checkpoint と応答を消し、引数・結果は digest にする。写しには checkpoint も未終了回の段も残さない。
  - **2026-12-31 追記（利用者の回答 A）。** 段に引数の全文を残すのは承認の要る道具だけとし、ほかの道具は名前・呼び出し ID・引数の照合用の値だけを記録する。作品の記憶の設定が 3 つとも off の回は段の控えを残さない。回の終端で道具の台帳は空にするが、段に記録した読んだ項目の ID と版、適用 phase の ID と版、released は消さない。
  - `writtenMessageIds` は記憶が実行中・質問待ち・承認待ち・終了処理中に新規作成した会話行の ID。中断時は保持し、終端では同じ取引で控えを読み、同じ会話の対象行を処理してから控えを消す。依頼文の起点は除く。破棄・置き換えでは行を削除し、要約に含まれるか判別できない場合も含め、影響する要約を消す。完了・失敗・停止では考えだけを除き、本文と道具の呼び出し・引数・結果の digest を保つ。観察の入力からも考えを除く。
  - 「考えは会話の履歴には残らず、控えと一緒に消える」という利用者への説明に基づき、控えが読めない終端では同じ会話の Mastra の返答から考えを除く。再開可能な別の回は保護し、切り分けられない時はその回の終端に委ねる。この場合と、破棄・置き換えで控えを読めないか別の会話の行を指す場合に限り `messageCleanupIncomplete: true` を返す。
  - 写しでは未終了の回に破棄と同じ処理を適用する。控えが読めない会話の考えと、旗 M の回がある会話で区画を判別できない Mastra の返答は、写しから除く。索引の縮小は行の処理後に行う。
  - **2026-12-24 追記（引数）。** 道具の引数の全文を段に残すことは、「作品の記憶を使う時は、AI が道具で調べた内容と結果も会話の記録に残る」という確認の範囲と読む。問 14 の回答だけで引数の全文まで承認済みとはしない。**旗 M を開ける前に、引数の全文を段に残すことを名指しして利用者に確認する。**
  - **呼び手の PR の要件。** 段 0 でも、開始時の起点がある時や、起点なしで記憶が ID を控えた時は checkpoint が非 NULL になり得る。`electron/main/agentRunInterrupted.ts` の 221 行付近（段とバイト数の整合）、473 行付近（中断時の起点の読み出し）、595 行付近（停止時の保存の再試行）の 3 か所で、段 0 だけを根拠に本文がないと判断しない。221 行付近だけを直すと、起点に頼んだ文があっても「本文なし」と扱い、頼んだ文を会話に残さずに破棄する計画になり得る。

## 4. owner／lifecycle（案）

| 対象                                                    | owner                                                   | 終了・失敗                                                                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| M turn の buffer／commit                                | main adapter                                            | terminal で Mastra に commit し receipt を記録。abort 時は未 commit の buffer を破棄（`docs/plans/mastra-migration-threat-model.md:337-348`） |
| OM 要約                                                 | Mastra OM。adapter が設定・参照                         | thread の OM として更新。thread 削除に追随して削除。M turn では旧要約を読まない                                                               |
| semantic recall／vectors                                | adapter が検索し、Mastra memory vectors が索引を所有    | 現行 chatRecall と同じ対象範囲に限定。thread 削除時は対象 vector を削除。M turn は旧索引へ書かない                                            |
| pin の反映                                              | adapter が Mastra memory へ同期                         | pin 追加・解除の同期と表示元は第 7 節の確認事項。thread 削除時に写しも削除                                                                    |
| prompt の控え                                           | adapter が送信確定内容を Mastra の message／turn に記録 | turn の commit と一緒に保存。thread 削除に追随。表示元は第 7 節の確認事項                                                                     |
| legacy の要約・recall・pin・控え・`chat_message_chunks` | 現行 legacy 経路                                        | M が閉じた turn で MP-14 まで現行の保存・削除 lifecycle を維持                                                                                |

## 5. 影響と PR の分け方

MP-8 adapter を基点として、その後に MP-9 の PR を積む。MP-8 には戻り変更を入れない。MP-9a で M turn の保存境界と legacy 非干渉を置き、その後に DR-MP9-9 を (b) 段ごとの tool 本文保存、(c) tool 結果の source 印、(d) Run 終端での digest 置換、(e) backup・復元前退避・migration snapshot の本文消去に分ける。実 Mastra の保存回数と段ごとの永続性は該当 PR の試験で確認し、MP-9 と再入の実証までは A3 の Run を `resumable=false` にする。続けて (f) OM 要約、(g) semantic recall と Mastra vectors の単一利用、(h) pin 同期、(i) prompt 控えの保存・表示を分ける。第 7 節の契約確認が必要な pin・prompt・embedding は回答後に着手する。legacy の終了は MP-14 で別に扱う。各段階で入口 journey、削除・再生成、旧経路との二重保存がないことを確認する（`docs/plans/mastra-migration-plan.md:492-497`）。

## 6. 脅威モデルへの影響

旗 M のとき、OM、recall、pin、送信確定 prompt、vector の保存先を Mastra の既存テーブルへ移す。provider への送信先は既存の設定のまま。prompt 控えは送信時の確定内容を永続化するため、その保存範囲と thread 削除時の消去を確認する。新しい authority や送信先は追加しない。legacy の保存範囲は MP-14 まで維持する。

## 7. 利用者に確認する点

回答（2026-11-27）：(a) pin は **Mastra を正本にする**（作者の pin の操作を adapter が Mastra の memory に同期し、画面もその記録から表示する）。(b) prompt の控えは **Mastra に保存して表示**（Mastra の turn で実際に送った確定の prompt）。(c) 埋め込みは **Mastra の索引だけ**（Mastra の turn は mastra_memory_vectors だけ。今の経路の chat_message_chunks は MP-14 まで残す）。どれも旗 M の turn の扱いで、旗の閉じた今の経路は変えない。

### DR-MP9-10　段の保存と Run の対応（2026-11-29、利用者の承認）

旗 M の turn について、SDK の assistant message ID、A3 の Run、その作品・会話・段番号を同じ DB transaction で結び付ける。main が開始した Run と turn の対応を用いる。段には確定した tool の呼出しと返り値を実行順に保存し、次の provider 要求の前に commit を待つ。場面や Codex 項目の読み取りで得た版は、その行の出典として段に記録する。承認の交換は従来の Gate A が判断する。

| 操作 | 持ち主と受入れ条件 |
| --- | --- |
| 段を保存する | main で現在の M turn と workspace を確かめ、Native が所有する Run、作品、会話、turn を照合する。同じ段と内容の再試行は1件となる。異なる内容、順序の飛び、失効した所有者を拒む。 |
| Run を終える | 確定・破棄・別 turn による置換・回収の各経路で、終端と同じ transaction で呼出しと結果の本文を DR-MP8-4 のダイジェストにする。 |
| コピーを作る | バックアップ、復元前の論理コピー、移行前 snapshot では、匿名一時 DB から途中本文を消してから名前付きファイルへ書き出す。復元した中断 Run は続行不可とする。破損で DB を読めない際の生の控えは問 35 の承認に従う。[DR-DBC-3 の匿名コピー](nir1-lane-decisions/db-connection-decisions.md#mp-9-の匿名コピー)／[A3 第 5.1 節の例外](a3-durable-agentrun-decisions.md) |
| 切替・中断・再起動 | 受付停止と開始済みの Native 操作は W1・W8 の有限待ちに従う。A3 の再開権は既存の claim に委ねる。 |

`get_scene` は場面行の版を持つ。`search_scenes` は全文検索・短語検索のどちらでも、返した場面の ID と版を表示順に記録する。[場面検索の試験](../../electron/shared/readDomain/core/searchTools.test.ts)

`get_codex_entry` は表示した項目と子項目の識別情報、結果に出した詳細定義、base から実際に採用した詳細値について、読んだ行の ID と版を記録する。値を phase で解決した詳細には、表示した定義の版を記録する。個々の phase の寄与、場面検索以外の検索・一覧の各行、注入済み Codex 項目の版の記録は残る。[Codex の読み取り試験](../../electron/shared/readDomain/core/codexEntryTools.test.ts)

製品で承認待ちを出し直す操作と、生成途中からの次の要求・副作用の実証には A3 の開始・終端・再開の接続が必要である。L 単独時の保存と 13a の開放条件は保留する。

#### 会話の行の保存

**統合の決定（2026-12-24）**　その回の新しい行の ID を控えるのは `running`、`waiting_user`、`waiting_approval`、`finalizing` の 4 状態。鍵付きの保存で新しい行を許すのは `running` だけ。鍵がない場合は、その回の起点または段の ID と役割が一致する行だけを控える。中断中は控えを増やさない。

保存の `runId`・`turnId` は Main が付け、renderer から受け取らない。記憶が読んだ行や保存結果で受け取った行が無くなっていれば、入れ直さない。回の鍵が付いた保存で新しい行を入れるときは、鍵と owner が合う実行中の回を確かめる。断ったときは本文を含めず、件数だけを記録する。

### (a) pin の編集と参照

pin を追加・解除したとき、Mastra memory への反映と表示の元をどうしますか？

- **推奨：**作者の pin 操作を adapter が Mastra memory に同期し、画面もその Mastra の記録を元に表示する。
- 現行 pin を編集・表示の正本として残し、Mastra memory は同期先にする。
- pin の Mastra 同期は保留し、M turn では pin を使わない。

### (b) prompt の控え

過去メッセージから送信内容を見る控えを、Mastra の送信記録から表示しますか？

- **推奨：**M turn で実際に送った確定 prompt を Mastra に保存し、その記録から表示する。
- 控えは現行 `chat_message_prompts` から表示し、Mastra には複製しない。
- M turn では控えを保存・表示しない。

### (c) embedding の寄せ方

旗 M の turn は `mastra_memory_vectors` だけを使い、`chat_message_chunks` への二重 embedding を直ちに止めますか？

- **推奨：**M turn は Mastra vectors のみを使う。`chat_message_chunks` は legacy turn 用に MP-14 まで残す。
- M turn でも移行期間は両方へ書き、検索結果を比べてから一本化する。
- M turn の semantic recall を一時停止し、Mastra vectors のみで使えることを確認してから再開する。

### DR-MP9-11 保存で作者が直した行（2026-12-26、統合の判断）

- 完了の文は、部品の無い assistant の行で、画面の本文で始まり、作者の停止の印（`stopped` が真で、`stop_reason` が `approval_timeout` でなく、`resuming` が真でない）が無い時だけ採る。作者が止めた行は止めた本文を残す。中断の印は今の条件のまま。
- 作者が直した行と完了の文を採った行は、本文を画面のまま（直した行）または完了の文にし、metadata は既存を残して中断の印（`stop_reason`・`stopped`・`resuming`）を外し `finalized` を足す。作者が止めた行は停止の印を残し `finalized` は足さない。空の本文と user の行は従来どおり飛ばす。

## 8. 採らなかった案

M turn でも旧要約・recall・pin・控えを併用する案（Mastra 経路で重複保存・注入になる）。M turn で旧 `chat_message_chunks` と Mastra vectors の両方を作る案（二重 embedding が続く）。目的欄を追加する案（不要との回答を受け、DR-MP9-2 を取り下げ済み）。
