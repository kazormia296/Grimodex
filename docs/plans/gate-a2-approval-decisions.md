# Write-Safety Gate A A2 判断記録（起案）

- 状態：**確定**（2026-11-28、利用者の回答。contracts の問 36「この範囲で確定」）。第 6 節の脅威モデルと第 3 節の設計。交換の service は #1232 で実装（当時は呼び手なし）。main への接続は旗を閉じたまま入れた（第 4 節）。実機の検証は未実施。
- 前提：Gate A の判断記録 DR-GA-3・6・7 と第 7 節の回答は確定事項として扱う。1 件ずつ承認し、削除は毎回承認する。画面操作の 3 本は承認なし。AWA/1 と同じ main の承認・Capability 方式を使い、Mastra 組込み承認を認可に使わない。承認待ちは 30 分で失効する。承認要求と `target_basis` は A3 の Interaction に保存し、保存済み承認を認可に使わない。
- 基点資料：Gate A 判断記録、ADR 008、A3 判断記録、AWA/1 起案、2026-11-28 の A3 port 型案。
- 実装・他文書の変更は行わない。

## 1. 範囲

Roadmap Gate A の A2、つまり AI の `mutate`／`destructive` 呼出しを、main が承認確認後にだけ一回限りの Capability へ交換する境界を決める。renderer executor にも承認前の dispatch を拒ませる。A1 の分類は DR-GA-6 を使い、`run_app_command`・`apply_layout_preset`・`propose_setting_change` は `ui / none`、`propose_scene_body` は `stage / none` のままとする。

Gate C／Release B の Task Grant、Gate B の Agent Auto、stage の accept／適用（Roadmap A3）、不正 AI policy の fail-closed 実装（Roadmap A4）、AWA/1-2 の MCP 経路、製品公開は本書の実装範囲に含めない。ただし A4 は、承認時に policy を安全に再検証して A2 を有効にするための前提とする。Task Grant が導入されるまでは、`mutate / task-scope` も個別承認する。

## 2. 確かめた事実

- ADR 008 §3〜5 と Invariants 2〜6 は、`mutate`／`destructive` の無承認実行禁止、承認確定後の Capability 発行、main での再検証、一回限りの使用を定めている。§9 は、不正 AI policy を書込み不可にする。
- 現行 main は provider 応答を受けた時点で変更系 15 tool の Capability を発行する。発行時に sender、project、tool／call ID、入力 digest、policy 等を束縛し、現行 TTL は 5 分。one-shot 消費時は検証前に token を削除し、不一致でも再利用できない（`electron/main/ipc.ts:238-295,1643-1731,1733-1775`）。
- 現行 `mastraTurnOwner` は `apply_ai_tree_plan` と `propose_scene_body` を UI tool 経路へ渡し、`update_codex_entry` の版をその書込み処理中に読む（`electron/main/mastraTurnOwner.ts:1575-1585,1621-1635`）。事前の事実調査では `apply_ai_tree_plan` の対象版取得と OCC 照合は未確認とされている。
- renderer の `agentLoop` は Capability が無い場合にも `executeTool` を呼ぶ（`src/features/chat/agent/agentLoop.ts:315-320`）。`executeTool` は writer を選んで呼び出すが、承認なしの protected call を入口で拒む検査は確認できなかった（`src/features/chat/agent/toolExecutors.ts:1341-1382`）。
- 現行 turn slot は turn が終了し、Native と read の処理も idle になるまで解放されない（`electron/main/mastraTurnOwner.ts:578-583`）。workspace identity の置換は `forceAbort("workspace-switch")` を呼ぶ（同 `:2219-2231`）。現行経路には承認待ちの実装がなく、待機中の slot 挙動はまだ実測できない。
- A3 の DR-A3-2・3・5・6・9・14・18 は、会話ごとの active Run を 1 件、root ごとの pending Interaction を 1 件に制限し、30 分 timeout 後は Run を中断して `pending` を残すこと、再開時に保存済み承認を認可に使わないこと、workspace／profile 切替・quit の中断処理を定める。2a の index は変えず、Release B 版で差し替える（DR-A3-18）。
- A3 port の型案では `targetBasis` は新規作成なら `null`、既存対象なら 1〜64 件・全体 32 KiB までで、各件は保存対象種別・`sourceId` と `version` または `contentHash` のどちらか一方を持つ。port 本体は A3 PR 4 で入り、型は変わりうる。
- [AWA/1 起案](nir1-agent-event-write-approval-proposal-1-draft.md)の A3〜A7 は main が承認要求を作り、承認時に policy・対象・引数を再検証し、新しい one-shot Capability に交換する。A13 は AI への固定応答、A16 は owner／lifecycle を定める。本書はこの main authority の形を参照するが、AWA/1 の一時 map、作者の出来事専用 probe、MCP 経路は A2 に持ち込まない。

## 3. 判断案

- **DR-A2-1 main を唯一の承認 authority とする。** 応答時に `mutate`／`destructive` の実行 Capability を出さない。main は A3 `approval` Interaction を開いて判断を待ち、承認後に限り、既存の main-owned binding を保つ one-shot Capability を新規発行する。Mastra runtime は待機・再開の運び手に限る。
- **DR-A2-2 一つの tool call ごとに承認する。** `mutate / task-scope` は Task Grant がまだ無い間も個別承認、`destructive / always` は常に個別承認とする。削除要求をまとめて免除する経路は置かない。
  - 承認の対象の 14 本（2026-11-28 の追記）：`create_codex_entry`・`update_codex_entry`・`create_foreshadow`・`update_foreshadow`・`create_snippet`・`create_event`・`update_event`・`delete_event`・`stamp_scene_event`・`unstamp_scene_event`・`set_event_participants`・`add_event_relation`・`remove_event_relation`・`apply_ai_tree_plan`。この一覧は manifest の分類（DR-GA-6）による技術判断で、コードの定数（`agentApprovalProtectedTools.ts`）と試験で固定する。利用者の問いが名指ししたのは、Codex の項目と出来事を作る・直すこと（contracts の問 40）と、章の構成の一括変更（問 36）。伏線・スニペットの作成、結び付けや関係の操作は問いに名指しが無く、2026-11-28 に画面の本文で伝えた。
- **DR-A2-3 承認要求は A3 Interaction と同時に待機状態へ移す。** main は対象の表示内容と同じ snapshot から入力 digest と `target_basis` を作り、Run を `running → waiting_approval`、Interaction を `pending` に同一 transaction で記録する。`interaction_id`、`tool_call_id`、tool 名、digest、project／sender／Run の束縛を維持する。target の本文は `target_basis` に保存せず、承認要求を A2 独自の永続表へ二重保存しない。
- **DR-A2-4 Capability 交換時に全束縛を再検証する。** main は承認を受けた時点で Run が生きていること、sender／project／workspace、tool と canonical args digest、未使用状態、現在の policy、対象の `target_basis` を再確認する。順序は再検証、A3 Interaction の `approved` 記録、one-shot Capability の発行と台帳への発行記録、Capability の使用、実行結果の記録とし、台帳への発行記録に失敗した Capability は使わない。どれかが欠ける・異なる・期限切れ・二重回答なら fail-closed とし、Capability を出さない。対象変更は自動 rebase せず Interaction を `superseded` にし、AI に提案し直させる。
- **DR-A2-5 対象版を読めなければ承認要求を開かない。** 既存対象は main が現在の `version` を読み、版のない対象に限り main が読んだ保存内容の canonical hash を使う。いずれも取れない対象は承認不能として書込みを止め、待機後に読めなくなった場合も `superseded` にする。モデルや renderer が渡す版・hash を根拠にしない。14 本すべてで `version` または `contentHash` のどちらかが取得できることを確かめてから、この判断を確定する。保存対象種別は tool 名と区別して表す。A3 port の最終的な種別語彙は未確定とする。
- **DR-A2-6 承認・質問待ちの間も turn の枠を持つ。** Gate A に子の Run は無いため、A2 は Gate A の判断記録第 4 節と DR-A3-9 に従い、承認・質問を待つ間も元の turn slot を保持し、30 分で切る。A3 DR-A3-2 の会話ごとに active Run は 1 件、DR-A3-3 の root ごとに pending Interaction は 1 件という制約を前提にする。2a の index は変えず、Release B 版で差し替える（DR-A3-18）。Release B では、返事を待つ間も同じ依頼の「ほかの手順は進める」と利用者が回答した（2026-11-28、contracts の問 32）。進める方式（子の Run、turn の枠の持ち方）は Release B で決める。
- **DR-A2-7 Stop だけが pending を取り消す。** Stop を受けた Run は `cancelled` とし、その pending Interaction も `cancelled` にして live wait を解き、Capability 発行を拒む。workspace／profile の切替、quit、30 分 timeout では Run を `interrupted` にし、pending Interaction は残す（DR-A3-5・DR-A3-14）。持ち越さないのは Capability と交換状態だけであり、保存済み `approved` は新しい live 承認なしに実行の認可へ使わない。
- **DR-A2-8 executor でも protected dispatch を拒む。** renderer executor は manifest の `mutate`／`destructive` 呼出しに main が返した有効な Capability がない場合、writer／IPC を呼ばず固定の失敗結果を返す。pending marker やモデルの `approved`、保存した Interaction の resolution は executor の許可条件にしない。main と Native の既存検証は別に維持する。
- **DR-A2-9 A4 と A3 がそろうまで protected write を有効にしない。** A2 は承認要求と交換の両方で現在の AI policy を確かめる。A4 の invalid parse fail-closed と A3 durable port の実体がない間は、fake port での開発・検証だけを許し、製品経路の書込みを開けない。承認後 Capability の TTL は AWA/1 の A7 と同じ 60 秒とする。これは現在の 5 分より厳しい期限であり、承認待ちの 30 分とは別である。

- **DR-A2-10 事実の確認（2026-11-28、技術判断）。** `apply_ai_tree_plan` は ops 全体を Native の 1 つの transaction で適用し、利用者の確認画面は今は無い。承認は `tool_call_id` ごとの 1 件（plan 全体）とする。`target_basis` は plan が触る node の版で、main が読み直す（renderer が渡す版を根拠にしない）。64 件か 32 KiB を超えるときは、触る node の版をまとめた内容の hash 1 件にする。変更系・削除の 14 本のうち main が今、版を読むのは `update_codex_entry`・`update_event`・`delete_event`・`set_event_participants` の 4 本で、残りの既存対象も保存内容の列があるので hash を作れる見込み（今の経路には hash を作る処理も照合も無い。読み口と照合を実装で足し、14 本すべてで確かめてから DR-A2-5 を確定する）。新しい経路（旗 L）では、承認待ちの turn が main の turn の slot（全体 8、sender ごと 4）と renderer の IPC の同時実行の枠（全体 4）を持ち続け、枠が埋まると後続の IPC と workspace の切替が待つ（Gate A の第 4 節のとおり。受け入れる残りに含める）。

- **DR-A2-11 `target_basis` の語（技術判断）。** `sourceKind` は保存する対象の種別で、`codex_entry`・`foreshadow`・`snippet`・`event`・`scene_event_link`・`event_relation`・`tree_node` を使う。`set_event_participants` と `add_event_relation` は関係する `event` の版を載せる。`apply_ai_tree_plan` で 64 件か 32 KiB を超えるときは `sourceKind=tree_node_set`、`sourceId=projectId`、`contentHash` は触る node の（ID、版）を ID の順に並べた canonical JSON の SHA-256 の 1 件にする。`delete_event` の子集合は `sourceKind=event_delete_children`、`sourceId=eventId` とし、DR-A2T-3 の 4 配列をそれぞれ ID 順に揃えた JSON の SHA-256 を保存する。対象 event の版は別の `event` 要素に保持する。足りない語が出たら本節に足し、A3 の担当に知らせる。

- **DR-A2-12 台帳の状態（技術判断）。** 台帳の行は記録の側が応答の時点で追記し（A3 の DR-A3-4）、交換は、状態と、発行の時の `mainOwnedProvenanceId` を書き足す。承認の待ちの間は capability を `awaiting_approval`、発行で `issued`、実行の後は `consumed` と実行の状態。却下と `superseded` は実行していないので実行の状態を `failed` にする。時間切れと中断は台帳を変えない（Run の側）。
- **DR-A2-13 承認の時の版を main が束ねる（技術判断。#1232 で照合と束ね、#1236 で main の対象の読み口を実装。製品への接続は後続）。** 承認の時に main が読んだ版と期待状態を、交換由来の Capability の record に束ね、消費の時に main が payload を上書きする（画面とモデルの値を使わない）。モデルが版を引数で渡す tool は、承認を開く前に main の読みと一致することを確かめる。呼び手は応答の時点の `observed` に同じ読み口の結果を渡す。開く直前の読みと違えば開かない。`summary` の各対象には種別と id だけを入れる。版を要る tool で版が無ければ開かず束ねない（`apply_ai_tree_plan` は作成だけの plan なら版は不要。create・move・rename のほかの op と、形の分からない op は拒む）。Stop と失敗の記録で、未消費の Capability を失効させる。[対象の読み口の正本](gate-a2-target-read-decisions.md)
- **DR-A2-14 版の列の無い対象（技術判断、問 36 の範囲内）。** `stamp_scene_event`・`unstamp_scene_event`・`add_event_relation`・`remove_event_relation` は、Native の writer が同じ transaction の中で期待状態（関係の有無と、関係する event の版など）を照らす。期待値を渡さない呼び手は今のまま。期待値は main が作り、画面の値は捨てる。 4 本の Native 照合は #1234 で入った。期待状態の形は [Native の照合の正本](gate-a2-target-check-decisions.md) に従う。
- **DR-A2-15 実接続の PR で必須。**（呼び手を付けるのは、DR-A2-14 の Native の照合が入ってから。）(1) 交換で発行した Capability は main の IPC と Mastra のいずれで消費する場合も、Native に渡す直前に現在の作品の AI 利用方針を読み直す。同じ方針行で tool に必要な軸を確認し、待つ間に開始時の窓や workspace が失効した場合は書き込まない。(2) 画面の executor の拒否（DR-A2-8）。(3) 応答の時点の対象を呼び手が読んで交換に渡す。(4) 承認カードは何を書くか（今の値と新しい値）を示し、待ちの間に対象を開いて確かめられるかを実機で確かめる。(5) 同じ requestId の再送は同じ期待状態を送る（DR-A2-14 の Native の実装では、期待状態が request hash に入る）。(6) 実 main の往復の spec で、期待状態の欄が契約と Native を通ることを確かめる。(7) 交換由来でない呼び出しでも、画面が付けた期待状態を main が捨てる。
- **DR-A2-18 Mastra の許可を消費する直前の方針の読み直し。** 実装側の技術判断で、利用者の回答ではない。第 6 節の境界は狭める側だけに変わる。旗の閉じた Mastra の経路で、保護対象 14 本の許可にも消費の直前の方針の読み直しを掛ける。この項で足すのは方針の読み直しで、直前の検査（`stillApproved`）ではない。直接の入口に直前の検査を足すのは、交換由来の許可に切り替える変更で行う。交換由来の許可に切り替わった後も、この方針の読み直しは同じ判定を引き継ぐ。待ちの後に、送信元・窓・caller identity の有効性（workspace の切替も反映される）・profile を確認し、通らなければ書込みへ進まず、同じ許可は再利用できない。読みには既存の上限を掛け、超えたら拒否する。読みの追跡は足さない。上限で拒否した読みは、終了の後も Native に残り得る（読み取り専用）。

- **DR-A2-16 承認カードの表示。** 書き換える欄は、今の内容と書き換え後の内容を並べて表示する。削除では、対象そのものと、一緒に消えるものをすべて示す。削除の影響を全件表示できる場合だけ承認ボタンを出す。この条件は、承認カードを出し直すときにも適用する。
- **DR-A2-17 出来事の削除の合格条件（contracts の問 43、2026-11-29）。** `delete_event` では、出来事の版に加え、参加者、場面との結び付き、ほかの出来事との関係（両方向）を、承認カードを開く時点で main が確かめる。既存の上限内で全件を確かめられない場合は承認要求を開かない。承認時と、削除を行う Native の transaction の中で、カードを開いた時点の状態と照合する。どちらの照合でも、出来事の版が変わった場合や、参加者・結び付き・関係に追加・削除・変更があった場合は、削除を実行せず、AI に提案し直させる。

## 4. owner と lifecycle

| 経路 | owner／開始 | 停止・失効 | error／再開・終端 |
| --- | --- | --- | --- |
| tool response と Interaction 作成 | main turn owner が対象 basis を読む。A3 port が Run と `pending` approval を同じ transaction で記録 | この時点で実行 Capability は無い | basis 不明なら Interaction を開かず固定エラー。二件目の pending は A3 が拒否し、同じ root Run の write は直列化 |
| 承認／質問の live wait | Interaction の owner は A3 recorder、live answer の受け口は main | Gate A では承認・質問待ちも turn slot を保持し、30 分で切る | 承認・質問への応答で元の checkpoint を再開。wait 自体を cancel／timeout signal で必ず settle する |
| approve／reject | main が `interaction_id` と sender／project／Run／tool call を束縛して受ける | 二重回答、別 sender、別 project、終了 Run は拒否 | `approved`／`rejected` を記録。保存 resolution 単独では発行しない。reject は固定 tool result で終える |
| approved write dispatch | 承認の後、main が digest／basis／policy／未使用を再確認 | policy off・project change・OCC mismatch は `superseded`。Stop は pending を `cancelled` にする。一度きりの Capability は既存 consumer で消費 | 確認成功後にだけ Capability を発行し、台帳の発行・消費・execution 状態を記録。失敗時は fail-closed |
| 30 分 timeout | main の有限 timer | wait を settle。Run は `interrupted (approval_timeout)` | Interaction は `pending` のまま。後の再開は A3 の gates を通し、保存承認を使わず新しい明示承認を求める |
| Stop | 該当 Run の owner | pending Interaction を `cancelled` にして live wait を解放。未消費 Capability があれば失効させる | Stop 後の承認・dispatch を拒む。Run 終端時は A3 の規則で `request`／`resolution` を空にする。Native dispatch 済み処理の終端 receipt は MP-6 の lifecycle で別途確認する |
| workspace／profile 切替、app quit | 該当 Run の owner | Run は `interrupted`。pending Interaction は残す | workspace／profile をまたいで live 承認を続けない。Capability と交換状態は持ち越さない |
| app restart／resume | A3 recorder が durable Run／Interaction を保持。main が再開時に gates と basis を再確認 | memory 上の Capability／交換状態は復元しない | Mastra 経路の Run は当面 `resumable=false` のため、再起動後に承認を出し直すのは legacy 経路だけ。target が変わった場合は `superseded` とし、保存した `approved` は認可に使わない |

### 共通の main が持つ memory（実接続の分。編集の前の確認、GDX-PRECHECK-001）

持ち主は main の 1 つの module（`agentApprovalRuns`）。回の鍵は送り元・操作 ID・作品で、応答を記録する側と停止を受ける側が同じ値を持つ。持つのは memory だけで、保存も timer も持たない。待ちの時間の上限は交換（30 分）と許可（60 秒）の既存の値。

| 経路                                               | 入口と持つもの                                                                                                                                                                                                                                                                                                                                                                            | 閉じる・取り消す                                                                                                                                                                                                              | 終わりの確認と失敗                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 応答の時点の読みを預かる                           | 記録に成功した応答の道具呼び出しごとに「承認を開く関数」を預かる。回ごとに中断の合図を 1 つ                                                                                                                                                                                                                                                                                               | 閉じた回、預かり中の同じ呼び出しの 2 件目、まとめて閉じている間、上限（開いている回 64、呼び出し 512）を超える分は預からない                                                                                                  | 預からなければ許可は出ない                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 開始（begin）                                      | 送り元・実行 ID・道具の呼び出し ID で引き、関数を 1 回だけ呼ぶ。回の合図を渡す                                                                                                                                                                                                                                                                                                            | 2 回目、閉じた回、別の送り元、まとめて閉じている間は開かない                                                                                                                                                                  | 関数が返るまで保持し、返ってから外す。中断の合図を出しただけでは終わりとみなさない（記録の書込みの列に期限は無く、返らない呼び出しは枠を持ち続ける。超える分は許可を出さない側に倒れる。記録器はこの列に期限を持たない（取り消せない Native の書込みを期限で見切ると状態が割れる、という記録の担当の答え）。開始の側で書込みと中断の合図を競わせるかは、配線の本で決める）。例外は拒否（合図の後なら中断）にする。合図の後に返った承認は捨てる。返した後の中断は、許可の失効と画面の側の破棄で守る |
| 承認を開いた知らせ                                 | 交換が開いた承認の ID を呼び出しに結ぶ                                                                                                                                                                                                                                                                                                                                                    | 外れた呼び出しの知らせは無視                                                                                                                                                                                                  | 画面への通知（`changed`）の失敗は握りつぶす                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 回を閉じる（`stopped`／`interrupted`／`finished`） | 回の合図を出し、まだ開いていない読みを捨てる。閉じた印と直前の結果 1 件を残す（印は 256 件まで、古い順に落とす）                                                                                                                                                                                                                                                                          | 2 回目以降は理由を問わず何もしない（最初の理由が残る）。印がある間は、その回の後からの預かりと開始を拒む。印が落ちた後は、承認を開く記録の「回が実行中」の条件が拒む（`open_approval` の取り合わせの更新で確認）              | 合図で、回答待ちは解け、未使用の許可は同期で失効する。使用済みの許可には影響しない。保存の結果は A3 の記録が持つ                                                                                                                                                                                                                                                                                                                                                                                   |
| 窓が失われた・作業場所の切替・終了                 | 送り元ごと、または全部の回を `interrupted` で閉じる                                                                                                                                                                                                                                                                                                                                       | 呼び手は A3 の記録器（Mastra の担当の #1495、merge 済）。何も預かっていない回には印が残らない（遅れて預かっても、承認を開くには回が実行中であることが記録の側で要る、という読み。配線の spec で確かめる）                     | memory だけなので、再起動の後は何も残らず、`get` は `unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| profile の制限の有効化（A3 の側で未着手）          | master の実装に、この時に回を中断する呼び手は無い（#1495 の接続も呼ばない）。A3 の側（Mastra の担当）が旗の前の一覧に持つ：egress の参加者で transport の停止を確かめてから、記録器の `interruptAll("profile_switched")` を呼ぶ想定。`interruptAll` は先頭で `closeAll` を呼ぶ（#1495、merge 済）。承認は記録の口を通らないと開かないので、この共通の配線の本は別の `closeAll` を足さない | 許可は承認の監視が拒む（制限中・有効化中は発行しない）。待ちは、次に監視が呼ばれた時（画面の回答、30 分の満了など）に中断で決着する。画面の停止の通知は制限中も受け付ける区分（いずれもコードの読み。配線の spec で固定する） | それが入るまで記録の回は中断にならず、§6 の「profile 切替で Run を中断して pending を残す」は満たさない（境界は変えていない）。旗を開ける前に、A3 の本と、許可が出ないことと待ちが解けることの spec で解く                                                                                                                                                                                                                                                                                         |

### 待ちの対応表（interactionId → 持ち主の交換）の owner/lifecycle（A2 の実接続 3-3、GDX-PRECHECK-001）

交換は呼び手ごと（送り元・作品・workspace の identity）に作る（`createMainAgentApprovalExchange`）ので、窓の `answer` と `get` は interactionId から「その待ちを持つ交換」を引く対応表（`agentApprovalWaits`）を通る。持ち主は main の 1 つの module で、持つのは memory だけ（保存・timer・DB は持たない）。`agentApprovalRuns` は A3 と共有なので、この対応表は Runs に欄を足さず別に持つ。対応表は「経路を引く表」で、待ちそのものの終了は交換の settle（回答・timeout・abort）が決める。

| 項目                         | 決め                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 登録（entry）                | 交換の `onPending`（3-4 の呼び手）が interactionId で 1 件登録する。入口は 1 つだけ。登録するのは `{senderId, projectId, executionId, toolCallId, resolve, getAwaiting, registeredAt}`。カード・名前・summary は持たない（交換の live wait が持つ）                                                                                                                                                                       |
| 重複・再入                   | interactionId は main が採番した UUID で、交換が重複を拒む。同じ ID の 2 度目の登録は無視する（先の持ち主を残す）。登録の中から交換・Runs を呼ばない                                                                                                                                                                                                                                             |
| 受付の閉鎖（admission）      | 対応表自身は閉じる状態を持たない。profile の制限・有効化・利用不能の間は、IPC の入口が実体を呼ばずに閉じた結果を返し、交換の `onPending` も `isLive()` で閉じる（新しい登録が起きない）。切替・quit は A3 が `closeAll` で回を閉じる（ここでは足さない）                                                                                                                                         |
| 引く（answer／get）          | `answer` は ID が無いか持ち主の窓でなければ `unknown`、持ち主の窓なら交換の `resolve`（project の不一致は `mismatch`、決着済みは `unknown`）。`get` は ID があれば交換の `getAwaiting`、無ければ Runs の `closedState`、どちらも無い時、`begin` がまだ結果を返していない承認は持ち主の窓と作品に限って例外にし（`unavailable` は画面がカードを消すため。回答を受理してから結果が決まるまでがこれ）、それ以外は `unavailable`。call キー引き（画面が `changed` を取りこぼした時の polling）は sender・project・実行 ID・道具呼び出し ID が一致する 1 件の `getAwaiting` だけ（閉じた状態は ID 引き）。**対応表の整合は信頼しない**（持ち主の交換が sender・project・期限・決着を必ず再検査し、対応表が古くても fail-closed） |
| 取消（cancellation）         | Stop・切替・窓喪失・quit は A3／Runs が回を閉じて live wait を abort し、交換が settle して `changed` を出す。対応表は取消を起こさない                                                                                                                                                                                                                                                           |
| 落とす（termination の証拠） | `changed` を受けた時に、同じ interactionId の `Runs.closedState` が閉じた状態を返し、登録の持ち主が通知の窓なら落とす。加えて、登録から 31 分（交換の待ち 30 分＋余裕）を過ぎた件を、登録と `changed` のたびに掃く。件数の上限を超えたら登録の古い順に落とす（落とされた待ちの `answer` は `unknown` で、待ちは交換の 30 分の timeout で決着する＝fail-closed）                                                          |
| 待ち（bounded wait）         | 対応表は待たない。`answer` は同期で返る。待ちの上限は交換の 30 分と許可の 60 秒の既存の値                                                                                                                                                                                                                                                                                                        |
| 誤り・timeout の持ち主       | `resolve`・`getAwaiting`・`closedState` が throw したら wiring は丸めずに外へ出す（返し方は IPC の入口が持つ。画面の担当との取り決め）。結果の前の例外は `Runs` の預かりに結ぶので、`begin` がどの結末で終わっても残らない。`changed` の送信失敗は承認に影響しない（配信は保証せず、画面は `get` で確かめる）                                                                                                                                                                               |
| 窓の再読込・別窓             | `changed` は `senderId` の窓だけに、wire の parser を通した `{projectId, interactionId}`（senderId は載せない）で送る。窓の喪失・再読込で `closeSender` するのは 3-4 が `hold` の入口で `watchSender` に乗せる。対応表は窓を知らない                                                                                                                                                             |
| 保存・再起動                 | 持たない。再起動後は空で、`answer` は `unknown`。durable な Interaction は A3 recorder が持ち、再起動後の承認の出し直しは legacy 経路の別の手順（上の表）                                                                                                                                                                                                                                        |

3-3 の接続による `main.cjs` の増分は 4,352 byte（4,341,580 → 4,345,932、gzip -9 で +923）。旗は閉じたままで、増えるのは対応表・wiring と、それが静的に import する交換の module。

持ち主でない窓への `answer` と `get` は、その ID が回答待ちでも存在しなくても同じ返り（`unknown`／`unavailable`）にする（独立の点検の指摘と統合の判断、2026-12-09）。返りに差があると「その ID が回答待ちか」が分かるため。持ち主の窓が別の作品で答えた時の `mismatch` は残す。旗が閉じている間は承認を預からないので、受け口の `begin`・`answer`・`get` は何も変えず、許可も出さず、閉じた返りだけになる（`agentApprovalLegacyHold.test.ts` で固定）。

### 応答の時点の読みを預ける呼び手（legacy）の owner/lifecycle（A2 の実接続 3-4①、GDX-PRECHECK-001）

legacy の送信（`send_agent_message`）で、応答の記録が成功した後・応答を画面へ返す前に、保護された道具の呼び出しごとの「承認を開く関数」を `agentApprovalRuns` へ預ける。持ち主は main の 1 つの module で、`index.ts` が組み立てて渡す（`agentApprovalMainReads` が `ipc.ts` を import するので、`ipc.ts` はこの module の値を import しない）。旗は `index.ts` の閉じた定数（`LEGACY_AGENT_APPROVAL_ENABLED = false`）で、閉じている間は呼び手を作らず、観測の読みも起きない。担当の技術判断で、利用者の回答ではない。第 6 節の境界は変えない。

| 項目                      | 決め                                                                                                                                                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 入口（entry）             | 送信の記録の直後の 1 か所だけ。保存済みバッチの再開はこの入口を通らない（結び直しの口は別の本）。同じ invoke の中で `hold` まで待ってから応答を返す（画面は invoke の後に `begin` を呼ぶので順が決まる）。裏で後回しにしない                                                                         |
| 受付（admission）         | 次の全部が真の時だけ：旗が開いている／記録が有効で記録が成功した／経路が `chat_agent_main`（調査の下位の実行は対象外）／道具が保護の一覧（main の `AGENT_APPROVAL_PROTECTED_TOOLS`）にある／`resolveRun` が `recorded`／profile が制限・有効化・利用不能でない                                       |
| 預ける直前の再確認        | 観測の await の後、`hold` の直前に、窓の世代・回がまだ今の回か（`isCurrent`）・profile を同期で確かめる。窓の世代は**送信の受付（provider を呼ぶ前）**に `watchSender` で捕まえる（直前に初めて付けると送信中の再読込を見落とす）                                                                    |
| 再入・再試行              | 同じ鍵（送り元・実行 ID・道具の呼び出し ID）の 2 度目の `hold` は false で、先の預かりを残す。呼び手は再試行しない                                                                                                                                                                                   |
| 持つもの                  | 呼び手は応答ごとの交換と閉包だけ。預けた後の持ち主は `agentApprovalRuns`（`hold` の閉包）で、開いた後は対応表（`agentApprovalWaits`）。呼び手に表・timer・保存は無い                                                                                                                                 |
| 開いた知らせ（onPending） | 対応表へ `register` してから `Runs.opened`（画面が `changed` を受けて `get` した時に引けるように）。`register` が false なら throw し、交換は通知の失敗で決着する（答えられない待ちを残さない）                                                                                                      |
| 取消                      | Stop は経路が `Runs.close` を同期で呼び、閉じた印が残るので後の `hold` は false。窓の喪失は記録器の `interruptSender` → `closeSender`（何も預けていない回に印は残らないので、上の世代の確認が要る）。切替・quit・profile は A3 の `interruptAll`／`closeAll`。観測の読み自体は中断せず、結果を捨てる |
| 待ち（bounded wait）      | 観測は呼び出しごとに順に読み、各読みは main の読みの時間上限を持つ。1 回の応答の観測の合計は 10 秒（`IPC_TIMEOUT_MS`）までで、過ぎたらその呼び出しと残りは預けない（Native の読みは中断せず、結果を捨てる）。承認の待ちは交換の 30 分、許可は 60 秒の既存の値                                        |
| 終わりの証拠              | invoke が返った時点で呼び手の仕事は残らない（観測と `hold` は await 済み）。預けた閉包は `begin` が 1 回使って外すか、回を閉じる時に外れる                                                                                                                                                           |
| 誤り・timeout の持ち主    | 観測の null・throw、`hold` の false は、その呼び出しを預けないだけで、送信は失敗させない。窓の監視の登録が投げた時は、その送信では預けない。預かっていない呼び出しの `begin` は `unavailable`（許可は出ない）。旧い発行を止めるのは 3-4② の同じ旗                                                    |
| 応答の直前の profile      | 承認の 3 本の内部通信は、待ちの後にも profile を確かめ、閉じていれば閉じた結果を返す（`begin` の許可を返さない）                                                                                                                                                                                     |
| 保存・再起動              | memory だけ。再起動の後は `begin` が `unavailable`                                                                                                                                                                                                                                                   |

旗を開ける前に残るもの：旧い発行の停止と、保護の道具が交換由来の許可を必須にする分岐（3-4②）。記録が有効な時は、許可の消費の後に台帳の更新の await があり、その間に main が Stop を受けても書込みが進み得る（`agentLedgerSettle` の `dispatch` の静的な読み。実行では確かめていない）。3-4② で、交換由来の許可は「回がまだ開いているか・窓の世代」を、Native を呼ぶ直前の同期の検査に足す。開始（`begin`）の側で記録の書込みと中断の合図を競わせるかは未決のまま（上の表）。実の通知を通した Stop・再読込・作品／workspace／profile の切替・quit、`changed` の直後の `get`、失効の後の `answer`、再起動の後の `begin` は、実 main の往復の spec（3-5）で固定する。今の試験は呼び手と router の単体まで。

3-4① の呼び手による `main.cjs` の増分は 84,230 byte（4,345,932 → 4,430,162、gzip -9 で +16,977）。外部の依存は足していない。増えるのは呼び手と、main の対象の読み口・承認カードの builder（旗は閉じたままだが、bundler は定数を畳まないので取り込まれる）。

追記（2026-12-09）：この呼び手は年表の列挙 3 つを schema の module から読んでいて、bundle に既にある drizzle-orm と temporal-polyfill が main の起動時の読み込みに入っていた（`mastraTurnOwner.bundle.test.ts` が落ちる。「外部の依存は足していない」は、起動時の読み込みについては誤りだった）。列挙の値を `electron/shared/chronicleEventValues.ts` に置き、schema の定義との一致を `chronicleEventValues.test.ts` で固定した（2027-01-02 に、書き込みの引数の検査と共有する置き場へ移した）。直した後は、起動時の読み込みから禁止の依存へ入る静的な辺は無い。

### legacy の旧い発行の停止と、交換由来の許可の必須（A2 の実接続 3-4②）

担当の技術判断で、利用者の回答ではない。第 6 節の境界は狭める側にだけ変わる。timer・保存・待ちは足さない。

- **条件は旗の定数だけ**：`index.ts` の `LEGACY_AGENT_APPROVAL_ENABLED` から直接決め、記録の有無や呼び手の有無に結ばない（記録を作れなかった起動で旧い許可が戻ると、画面は承認を呼ばずに書く）。
- **発行**：旗が開いていれば、legacy の応答の発行は保護の道具に許可を付けない。観測や預けの成否によらない。保護でない道具（本文の提案など）は今のまま。
- **消費**：旗が開いていれば、保護の道具で交換由来（`origin: "approval-exchange"`）でない record は拒む。判定は一度きりの削除の直後で、台帳に渡す前。交換由来でも、直前の検査の関数を持たない record は拒む。例外は、発行の時に発行元が Mastra と指定された record だけ（同じ発行器と消費を共有し、`apply_ai_tree_plan` は画面へ委譲されて同じ内部通信に戻る）。指定の無い発行は legacy 扱い（拒む側）。
- **書込み直前の検査**：交換由来の record は、「承認を開いた回の中断の合図が出ていない」「送信の受付で捕まえた窓の世代が同じ」「交換の持ち主が生きている」を同期で返す関数を持つ。承認の後の 60 秒の期限も同じ検査で見る。呼ぶ所は 2 つ：台帳の `dispatch` に渡す閉包（`assertInvoke`。落ちると失敗が記録される）と、router の実行の閉包の中の Native の直前（台帳の有無や分岐によらない）。台帳の `consumed` の await の間の Stop・再読込・期限切れを拒める。最後の検査から Native の呼びまで await は無い。`agentLedgerSettle` は変えない。
- **拒んだ時の台帳**：検査は台帳の `dispatch` に渡す閉包の中にあるので、通常は実行の失敗（`failed`）が記録される。`consumed` で結果の無い行が残るのは、失敗を記録する時点で回が今の回でない場合、記録そのものの失敗、検査の直後の `isCurrent` で落ちた場合。再開の claim は、書込みで `consumed`・結果なしの行を止めて見せる（再実行しない）。`failed` の行は、承認済みの Interaction があれば固定の「実行に失敗」で続けられる（Mastra の担当の静的な読み。実行はしていない）。
- **終わりの証拠と持ち主**：関数は record の中にあり、record と一緒に消える（一度きり、期限 60 秒）。確認 133 (3) の「承認してから 60 秒で使えなくなる」は、受付だけでなく書込みの直前にも当てる（閉じる側の読み）。
- **Mastra の直接の書込みの入口**：`consumeAndBindAgentAuthorityCapability` は main の中だけの入口で、呼び手は Mastra の 1 か所（静的な試験で固定）。渡すのは Mastra 自身が発行した許可なので、旗の判定と直前の検査はこの入口に置かない。呼び手を増やす時は、両方を足す。
- **残り**：Mastra の回から画面への委譲を経た往復の試験は無い（発行元の指定は静的な試験、指定のある record が通ることは router の試験）。実 Electron での再読込・profile 切替は 3-5。A3 の記録の旗が開いていると、Mastra の画面への委譲 2 つは台帳の文脈が無いので拒まれる（直しは Mastra の担当。記録の旗を開ける前の項目）。
- **画面の旗との関係**：画面の旗だけ開くと承認が飛ばされ、main の旗だけ開くと保護の書き換えが全部使えない。2 つは同じ PR で同時に開け、値の一致を静的な試験で固定する（2026-12-07 の統合の技術判断。利用者の回答ではない）。開ける順は版の前の旗の計画に置き、開ける前に利用者に伺う。

### 実 main の往復の spec（A2 の実接続 3-5、1 回目）

`electron/main/agentApprovalLegacy.pipeline.spec.ts` は、実の Native・router・profile の gate・記録の組み立て・承認の部品を通す（差し替えは electron の module、provider の応答、API key だけ）。旗は閉じたままで、spec の中で開いた時の配線を組む。

- 固定したこと：伏線の作成と版つきの更新が、承認の後に実の DB に書かれ台帳が `committed` になる／カードを出した後の作者の変更は `superseded`／拒否は書かない／保護の呼び出しに旧い許可が付かない／回答前の手動の Stop（`finalizing` → `finalized`）は Run と Interaction が `cancelled`／作品の切替の語は Run が `interrupted` で Interaction が `pending` のまま／承認の後の Stop と再読込は書かない／終わった・知らない承認の `answer` と `get` は閉じた結果。
- この spec は、router の直前の検査を単独では固定しない（同じ状況を台帳も拒む）。直前の検査は単体の試験の変異で固定する。
- 残り：quit、workspace と profile の切替、再起動の後の `begin`、年表などほかの版つきの対象（reader の接続の後）、`begin` と記録の書込みの競合、画面を通した往復。
- 待ちの回に `closed` の終端の語を送ると記録されない（Native の終端は `running` からだけ）。今の画面の手動の Stop はこの順を送らない。A3 の担当に 2026-12-07 に伝えた。

DR-A3-9 の `ask_user` slot 保持を前提にする。Stop では pending Interaction が取消され、workspace／profile 切替・quit・timeout では Run が中断し pending Interaction を残す。2a の index は維持し、Release B 版に差し替える。

## 5. 影響と PR の分け方

| 順 | レーン | 対象／出口 |
| --- | --- | --- |
| 1 | A2 の main logic（fake port） | issuer／consumer を承認交換へ分け、Interaction port を引数に取る main service と負試験を作る。fake は開閉・二重回答・失効・CAS 拒否を再現する試験用で、製品の durable 性を主張しない |
| 2 | A3 port と wait lifecycle | A3 PR 4 の実 port に接続する。DR-A3-2・3 の active／pending 制約と DR-A3-9 の turn slot 保持に従い、Stop は pending を取消し、workspace／profile 切替・quit・timeout は Run を中断して pending を残す。2a の index を維持して Release B 版に差し替える（DR-A3-18）。port 型案の変更を吸収する |
| 3 | A2 の実接続 | 実装済みの main の対象の読み口、UI card／answer 経路、executor fail-closed、tool result、A3 Interaction と台帳を結ぶ。AWA/1 を A2 の交換と A3 の記録に合わせる別 PR は、年表の担当が持つ。MCP は含めない |
| 4 | A4 の policy fail-closed | `missing` と `invalid` を区別し、invalid なら書込みを拒む。A2 の再検証との接続を確認する |
| 5 | Gate A activation | A2 実接続、A3 port／lifecycle、A4 の証跡がそろってから有効化し、その後 MP-6 を接続する。A2 完了前に flag L を開かない |

A3 PR 4 より前に進められるのは、main の pure decision／exchange logic、executor の拒否条件、fake port を使う race／failure の確認まで。Recorder transaction、再起動後の durable resume、port が保証する `target_basis` の保存は fake では受け入れない。Mastra 経路の Run は当面 `resumable=false` であり、再起動後の承認の出し直しは legacy 経路だけとする。A4 前は policy が欠けた場合も含めて拒否し、製品の書込み path を有効化しない。

## 6. 脅威モデルへの影響

次の境界で確定した（2026-11-28、contracts の問 36）。広げる、減らす、残りが変わる場合は、利用者に改めて確認する。

- **信頼する主体：** main の承認 owner、A3 recorder が記録する Run／Interaction の同一性、Native writer の既存 Capability 検証。利用者の approve は、その場の一回限りの判断として main が受け取る。
- **信頼しない入力：** provider／model の tool name・arguments・approval 表明、renderer の state／target version／project 値、復元した `approved` resolution、Mastra の `resumeData`。これらだけで認可しない。
- **対象内の攻撃：** renderer executor の直接呼出し、偽造・再利用・二重決定、承認中の対象／project／policy 変更、読めない版、Stop／workspace 切替後の遅い answer、再起動後の承認 replay、tree plan basis 上限超過。
- **対象外：** MCP AWA/1-2、Task Grant の永続化・範囲変更、製品公開、画面操作 3 本への新たな承認、stage 提案作成。本文の提案の適用（accept）と、`ai.autoAcceptBodyProposals`（作品ごと、初期 off、bodyWrite の方針が on のときだけ。ADR 008 §3 が維持する opt-in）による自動適用は、承認なしで本文を書き換える今の動きのまま対象外（2026-11-28、利用者の回答「今のまま」）。A4 の実装は対象外だが、A4 完了前に write path を開けない。ボタンで作者が始める AI 生成（結果をそのまま適用する構成の再編を含む）も対象外のまま（2026-11-28、利用者の回答「対象外のまま」、contracts の問 42）。
- **受け入れる残り：** main は承認 IPC の呼び手が人かどうかを区別できない。乗っ取られた renderer は範囲外とする（ADR 008 の 2026-11-23 追補 §6）。Mastra 経路の Run は当面 `resumable=false` のため、再起動後の承認の出し直しは legacy 経路だけである（2026-12-28 追記：途中で止まった返事の続きは、Mastra の回でも再起動の後に続けられるようにする。承認の出し直しは変えない。[再入の決定](mastra-reentry-decisions.md)）。承認待ちは turn の中の待ちなので、今の製品の経路では生成中の turn がアプリ全体で 1 つ（`turnCoordinator.ts`）のため、待つ間はほかの会話にも送れない。新しい経路（旗 L）では main の turn の slot と renderer の IPC の同時実行の枠を持ち続け、枠が埋まるとほかの処理と workspace の切替が待つ。どちらも 30 分で中断する。旗 L は、承認待ちからの出し直しと、生成の途中からの再開の両方がそろってから開ける（2026-11-28、contracts の問 42。切り替えの許可ではない）。
- **必須防御／受入れ：** 承認前 capability なし、renderer と main の二重 gate、交換直前の digest／project／policy／basis 再検証、one-shot 消費、読めない basis と stale basis の拒否、保存 resolution を認可に使わない、Stop が pending を取消すこと、workspace／profile 切替・quit・timeout で Run を中断して pending を残すこと、30 分で live wait が終わること。どれかの負試験が欠ける状態では A2 を完了扱いにしない。
- 新しい data recipient、secret の送信先、永続保存範囲は提案しない。承認要求・判断・`target_basis` は A3 Interaction 内に限定する。

## 7. 利用者に確認した点

回答（2026-11-28、contracts の問 36）：脅威モデルと画面の変化を問いに示し、「この範囲で確定」。回答は、この境界と設計への回答である。

## 8. 採らなかった案

- model response 時点で Capability を発行し、後から承認で守る：承認前に main の認可 token が存在し、ADR 008 §4 と一致しない。
- renderer の確認 UI だけで書込みを止める：renderer から executor を迂回でき、main の authority 境界にならない。
- Mastra 組込み `requireApproval`、model の `approved`、resume data、保存済み resolution を認可に使う：main の再検証と one-shot Capability を置き換えられない。
- A2 の承認・質問待ちの間に turn slot を解放し、Gate A で別 Run を進める：Gate A に子の Run はなく、Gate A 判断記録第 4 節と DR-A3-9 の turn slot 保持に反する。ほかの手順を進める方式は Release B で決める（同じ依頼のほかの手順を進めることは問 32 で回答済み）。
- target basis の取得失敗を `null`／空配列として通す、64 件超を黙って切り捨てる、承認後に自動 rebase する：対象の変更を見逃す。
- Gate A に Task Grant、A4 の実装、MCP 経路、製品公開を混ぜる：別の gate／lane の authority と順序を越える。

## 9. 未確認

- `apply_ai_tree_plan` の版を main が読み直す読み口（承認の単位と hash の扱いは DR-A2-10。1 transaction の適用と Native の版の照合は事前の確認で読んだ）。
- A3 port の最終保存対象種別語彙、Interaction の再開 API、保存済み `approved` を再表示して新しい live 判断にする具体的 transaction。port 案は A3 PR 4 まで変わりうる。
- Release B で、返事を待つ間に同じ依頼のほかの手順を進める方式（進めることは問 32 で回答済み）。
- Release B の「まとめて任せる承認」で、新規作成をどう扱うか（SessionTasks の起案の持ち主が利用者に伺う）。
- 現行 SessionTasks scheduler の turn slot 保持、wait 再入時の所有権、Stop・workspace／profile 切替・quit・timeout 後の wait settle 証跡。現行調査では承認待ち経路は未実装。
- A4 の fail-closed policy parser と、A2 交換時の実 policy reread がつながった証跡。
- 全ての既存対象種別について、要求表示時と承認時に同じ `version`／canonical `contentHash` を main が読める API。Codex／event 更新の一部に版読取りの証拠はあるが、15 tool の対象種別は全面確認していない。
- 実接続、実機と runtime の検証は未実施（交換の service の単体の試験は #1232）。本書は A2 の実装の完了または A3／A4 の完了を主張しない。

## 10. 実接続の分担で決めたこと（2026-12-06）

担当の技術判断と、担当どうしの合意。利用者の回答ではない。第 6 節の境界は変えない。利用者の回答で決まっているのは、内部通信 4 本と区分、表示の差分を保存しないこと（contracts の問 111）。

**分担**（統合者の決定）：共通の main と legacy は SessionTasks、Mastra の経路と中断後のカードの再表示は Mastra、承認カードと executor と loop は Pub-G Gap。

**内部通信**（型は `electron/shared/agentApprovalWire.ts`）

- **DR-A2W-1** begin は legacy の経路だけが使う。引数は `executionId` と `toolCallId`。main は応答の時点で、道具の引数と対象の読みを持つ「あとで承認を開く関数」（`createMainAgentApprovalExchange` の `observeResponse` の戻り）を memory に持ち、begin はそれを引く。持っていなければ拒む（`unavailable`）。画面の値から観測を作らず、観測を保存もしない。
- **DR-A2W-2** begin は決着まで返らず、承認なら grant を呼び手に返す（今の応答で grant を返すのと同じ相手）。answer は受理の結果だけを返す。begin は画面の IPC の同時実行の枠に入れず、切替・終了の drain も begin を待たない。中断の合図の後は画面の wrapper が `aborted` を返し、遅れて届いた許可を捨てる。main の待ちは、今の順の通知（`finalizing`／`closed`）と main の監視で解く。main の abort の口は、Run を指定して、応答の時点の読み・回答待ち・未使用の許可をまとめて片付け、理由（Stop か中断か）を受ける。窓の再読込と消滅で宛先の無い許可が出ないことを、配線の spec で固定する。
  - 残る競合：画面の Stop から main の abort までに届いた回答は受理され、承認が記録されて許可が出るが、画面は捨て、abort で失効するので書き込みは起きない。承認の直後の abort で許可の使用が拒まれることを spec にする。切替では承認済みの記録が残り、再開では未実行の固定の結果にする（DR-A2W-8）。第 6 節の「Stop／切替の後の遅い answer」は、main に届くのが main の知った時点より後の回答と読む（担当の読み。2026-12-06 の統合の判断でもこの読みでよい。利用者の回答ではない）。知る前に受理した回答は、承認の記録の確定が知った後になることがある。その時も許可は出さず、中断で返る（交換のコードの読み。これも spec にする）。通知が届かない時は、待ちが最長 30 分残り、その会話に書き換えの道具が出ない（問 77 の見える制限と同じ形）。
- **DR-A2W-3** Mastra の経路は画面の begin の通信を使わない。main の中では同じ `agentApprovalRuns` の `hold` と `begin` を関数として通し、別の中断の合図は持たない。`begin` で呼ぶ関数が交換を合図つきで呼び、開いたら `opened` に承認の ID を渡し、許可は main の中で受ける。`hold` が false なら拒否として扱い、実行しない。実体は main に 1 個だけ作り、旧経路の記録・画面の answer と get・停止の口・Mastra の持ち主が同じものを見る（別の実体では close が効かない）。作るのは配線の本で、置き場は `index.ts` の見込み。画面は changed・get・answer の 3 本。上の待ちを解く条件は同じに満たす（Mastra の担当と合意）。
- **DR-A2W-4** get のカードは、開いた時点で照合の値と同じ読みから main が作る（DR-A2-3）。待ちの間は変わらず、対象の変化は回答の時の照合で分かり `superseded` になる。カードと期限を返すのは回答待ちの時だけで、ほかの状態はカードを返さない。満了・切替・終了の後は、承認は `pending` のままだが待つ相手が無い状態（`suspended`）で、出し直しは再開の判定を通った回に、保存した `target_basis` が今も合う時だけ作り直す。
- **DR-A2W-5** answer の戻りは今の交換の 3 値のまま。二重の回答と失効は分けず、`get` の状態で読む。決着の後は、保存した記録から承認か却下かを読めない（port の読みは `pending` だけで、Run の終端で記録の中身は空になる）。main は回ごとに直前の結果 1 件を memory に持って返し（閉じた回は 256 件まで）、持っていなければ `unavailable`（通常の結果）。`suspended` も、同じ process が承認と Run の対応を覚えている間だけ返せる。`changed` は開いた時と回答待ちでなくなった時に出し、配送は保証しない。
- **DR-A2W-6** カードの欄の名前は main の照合の許可キーから取る（退役した `secret` を除く）。AI の経路が残す hidden の参加者は、置き換え後の一覧に印を付けて出す。外れる参加者は、画面も main の TypeScript も計算し直さず、書き込みの Native と同じ hidden の判定を使う読みで作る。

**中断と結果**（Mastra の担当と合意）

- **DR-A2W-7** 同じ応答に道具が複数ある回の再開は、中断後の再表示の担当が claim と台帳・待ちの照合を持ち、共通の main は待ちの結び直しとカードの作り直し、loop の担当が元の順で進める。claim は非公開の判定を通った後で、カードは通った回にだけ作る。応答の時点の観測が残らない未処理の書き換えは、固定の結果で提案し直させる。
- **DR-A2W-8** 落ちた時：承認の記録の前は `pending` のままカードを出し直して回答を取り直す。承認の記録の後、使用の記録の前は、未実行の固定の結果にする。使用の記録の後で結果が無い時は main の commit の照会で判定し、不明は AI に「未実行」と返さず、止めて作者に見せる。台帳が `awaiting_approval` で Interaction の無い行は、未実行の固定の結果にする。
- **DR-A2W-9** 実行の結果は main の `createAgentLedgerSettle` が確定する。内部通信は増やさない。Mastra の直接の書き込みをつなぐのは Mastra の担当。

**停止と切替**

- **DR-A2W-10** main に停止・切替を届ける口は A3 の `agent_run_notify` を使う（4 本の通信に取消しは無く、却下で代用すると Stop が却下と記録される）。旗は A3 → A2 の順で開けるので、legacy の A2 は A3 の通知が前提。通常の Stop は `finalizing` → `finalized` で承認待ちの回も受け、`pending` は `cancelled` になる。切替と窓は中断で `pending` が残る（Mastra の担当のコードの読み。中断で口が呼ばれて承認の行が `pending` のまま残ることは、#1495 の実 Native の試験が固定した（口は mock）。こちらの手元では実行していない）。共通の main は「Run を指定して待ちを abort する」口を出し、route と記録器の接続と main 起点の中断は Mastra の担当。route は状態を変える前に abort を呼ぶ。
- **DR-A2W-12** abort の口は、閉じる理由を 3 つ受ける（`stopped`：作者の停止、`interrupted`：切替・窓・終了、`finished`：自然な終わり）。理由は保存の結果に合わせる：`pending` が `cancelled` になる語（`author_stop`）は `stopped`、`pending` が残る語（`project_switch`・`workspace_switch`・`window_close`・`abandoned`）は `interrupted`、ほかの終端の語は `finished`（Mastra の担当と合意）。例外：続けた回の `closed` の `provider_error`・`timeout`・`context_window_exceeded` は、記録器が中断に写して `pending` が残るが、口の理由は `finished` になる。今の画面はこの 3 語を、loop の前の準備が失敗した時と loop が投げた時に出し、承認の待ちは tool の実行の中なので待ちの最中には出ない、という読み（記録の担当の読みに、準備の失敗の分を足した。#1495 の A3 の記録）。承認を loop に入れる本は、承認の口の失敗を tool の結果にし、待ちを残したまま回の失敗にしない。守れなければ、理由の決め方を見直す。もう 1 つの例外：経路が作者の停止の語で `stopped` に閉じた後、その通知が記録器に届く前に窓が失われると、記録器は中断にして `pending` が残り、口の理由は `stopped` のままになる（静的な読み。先の通知が詰まっている時だけ起きる）。配線の本は、記録に `pending` が残る行を memory の `cancelled` だけで取消しと見せない。`get` の `cancelled` は「main が停止を知った」の意味で、保存の結果ではない。`finished` で閉じた回の、中断で返った呼び出しは結果を残さない。呼び手は、回の最初の `finalizing` か `closed` の時に語から理由を決める（後の呼びは効かないので、それ以上の順の取り決めは要らない）。中断した回の「続ける」は新しい操作 ID を結ぶので、閉じた印は再開を塞がない（`adoptResume` は同じ鍵を拒み、画面は新しい ID を作る）。上限（開いている回 64・呼び出し 512・閉じた印 256）は仮置きで、超える分は許可を出さない側に倒す。
- **DR-A2W-11** 作品の切替は中断（contracts の問 60、A3 の DR-A3-28）。workspace・profile の切替と同じく pending は残る。

**まだ決めていない**：表示が大きすぎて開けない時の上限と見せ方、「結果が分からない」の表示と文言（持ち主は中断後の再表示の担当で合意済み）、旗の名前と開ける順、AI に返す固定の文字列、main の今の読み口が hidden の参加者を読めるか（未確認）。同じ応答で同じ対象を 2 回書き換えると、2 件目は応答の時点の読みと合わず拒まれる（交換の照合の読み。画面に見える制限の候補）。画面に見える点は利用者の確認の対象。配線の前に、第 4 節の owner と lifecycle の表を、begin の待ちと memory の観測の分まで足す。

## 11. 契約登録（配線の第 1 段）の owner と lifecycle（2026-12-06）

担当の判断。利用者の回答ではない。第 6 節の境界は変えない。この段は実体を持たず、実体が無い間は 3 本とも固定の閉じた結果を返す（旗は閉じたまま、画面も保存も変わらない）。実体と待ちの持ち主は第 3 段で、その前に第 4 節の表へ足す。

| 経路                                        | owner／開始                                                                                                                                   | 停止・失効                                                                                                                                                               | error／終端                                                                                                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 画面の wrapper：begin                       | 呼んだ画面の関数。旗 `AGENT_APPROVAL_ENABLED` が偽か bridge が無ければ invoke しない。IPC のキューの外で呼ぶ                                  | 呼び手の `AbortSignal`。中断した瞬間に `aborted` で解決し、後で届いた結果は承認でも捨てる。中断済みなら invoke しない。解決後に listener を外す                          | invoke の失敗・不正な戻りは `refused/unavailable`。中断の後は常に `aborted`。main へ取消しは送らない（main の待ちは第 4 節の route が実体の `close` で解く） |
| 画面の wrapper：answer・get・changed の購読 | 同上（キューの外）                                                                                                                            | answer・get は呼び手が待つだけ。購読は戻りの解除関数                                                                                                                     | 失敗・不正な戻りは `unknown`／`unavailable`。changed の payload は検査して不正なら捨てる                                                                     |
| main の入口：`dispatchAgentApprovalInvoke`  | `registerIpcRouter` の `dispatchAgentRunInvoke` の直後。送り元は `event.sender.id` だけから作る（画面が `senderId` を足した要求は検査で拒む） | 実体が無い・profile が制限中／有効化中／利用不能・要求が不正・送り元が破棄済み・実体が投げた・戻りが不正は、実体を呼ぶ前か戻った後に固定の閉じた結果。エラー文は返さない | 実体が返らない場合の終わりの持ち主は第 3 段の `hold`／`close`／満了。この段では実体が無く、その状態は起きない                                                |
| `changed` の通知                            | この段では allowlist に登録するだけで、main は送らない                                                                                        | 第 3 段で送信元の window にだけ送る（配送は保証しない、DR-A2W-5）                                                                                                        | 画面は payload を検査して不正なら捨てる                                                                                                                      |

- **DR-A2W-13** 3 本は `INTERNAL_COMMANDS` に置き、`own-data-read` には足さない（A3 の `agent_run_notify` と同じ区分。読み取り区分の追加は別に伺う対象で、足していない）。profile の分類では内部の命令は制限中も通るので、制限中・有効化中・利用不能は入口で閉じた結果にする（begin だけでなく get・answer も。カードを返さず、実体を呼ばない）。第 3 段の spec でも固定する。
- **DR-A2W-14** begin は画面の IPC のキューの枠に積まない（決着まで分単位で返らず、枠と切替・終了の drain を占有しないため。DR-A2W-2）。main 側に、実行中の invoke を数えて切替・終了を待つ処理は `ipc.ts` に見つからなかった（grep。切替の lease は保守と Mastra の turn だけ）。begin が居ても切替・終了は止まらず、承認の待ちは第 4 節の route が `close` で解く。
- **DR-A2W-15** 画面の `get` が返すカードは、`layout` と `toolName` の組が 14 本のどれかであることまで検査し、内側は検査しない（main が作った値）。知らない組のカードには承認のボタンを出さない。
- **DR-A2W-16** `get` は、`{ projectId, interactionId }` に加えて `{ projectId, executionId, toolCallId }`（呼び出しで引く形）を受ける（Pub-G Gap の質問への担当の判断。通信は 4 本のままで、利用者が決めた区分は変えない）。`changed` が届かない時（購読の前に開いた、窓の読み込み中）に、画面が begin の途中で `interactionId` を引き直すため。戻りは今の `AgentApprovalGetResult` のまま（`awaiting` が `interactionId` を含むので、以後の `answer` に使える）。`changed` の payload は `interactionId` の形だけで変えない。実体は第 3 段で、送り元の窓が自分で `hold` した呼び出しだけを引け、別の窓・見つからない・制限中・有効化中は `unavailable`（カードを返さない）。
- **DR-A2W-17** 承認の対象 14 本の道具名は `electron/shared/agentApprovalChannel.ts` の `AGENT_APPROVAL_PROTECTED_TOOL_NAMES` を唯一の定義にする。`AgentApprovalCard` の union と layout の表（`CARD_LAYOUTS`）のキーに一致することを型で固定し、main の `AGENT_APPROVAL_PROTECTED_TOOLS` はそこから作る。「発行を止める集合＝交換が守る集合＝カードの `toolName`」を 1 つの定義にして、食い違いを作れなくする。
- **DR-A2W-18**（2026-12-08、担当の技術判断。進め方は統合が確認した。利用者の回答ではない）`get` と `answer` は、呼び出しの失敗を main の通常の返答に写さない。上の表の 2 行（画面の wrapper：answer・get、main の入口）の失敗の扱いを改める。main の入口は、実体が投げた・戻りが不正の時、固定の文 1 つの失敗を返す（例外の中身は載せない）。画面の wrapper は、invoke の失敗・不正な戻りを reject にする。実体が無い・profile が閉じている・要求が不正・送り元が破棄済みの時の閉じた結果と、`begin` は変えない。理由：写すと、カードの決定（`gate-a2-card-decisions.md` DR-A2C-2 の「呼び出しの失敗は再送できる形に戻す」）の分岐に届かず、一時的な失敗でカードが消えるか固まる。**第 3 段の実体の条件**：一時的に読めない時は投げる（`unavailable` を返すとカードは消える）。回答を受理してから結果が決まるまでの間もこれに含む（持ち主の窓と作品に限って投げ、ほかの窓・作品は `unavailable` のまま。配線の担当と合意）。回答を受けた後の `get` は回答待ちを返さない。

## 12. カードの値と照合（配線の第 2 段）（2026-12-06）

担当の技術判断と事実。利用者の回答ではない。第 6 節の境界は変えない。この段は呼び手が無く、旗は閉じたまま、画面も保存も変わらない。「断る」か「制限つきで出す」かが分かれる点（12.4）は、統合の返事を待ってから実装する。

### 12.1 前提（確かめた事実。静的調査）

- カードは main が、`exchange.request` の開始時の再読と照合の直後、`updateToolCall` の前に作る。入力は main が持つ記録済みの道具の引数（model 射影）。begin の引数は `executionId` と `toolCallId` だけで、画面の値からカードを作らない（DR-A2W-1）。
- **書込みの IPC は、承認時の入力と renderer の引数を照合してから通す**（`ipc.ts` の `bindMainOwnedAgentMutation`・`agentMutationProjectionMatches`、`agentToolInputDigest.ts`）。能力（capability）が持つ model 射影の入力を正とし、renderer の引数は正準形で比べる：`type`・`name`・`title`・`id` と aliases は **trim して比べる**（前後の空白だけの違いは同じと扱う）。model が値を持つ欄を renderer が省略すると**照合で落ちる**（既定値で補えるのは model も省略した欄だけ）。content は main が model の Markdown から作り直し、renderer の出典 mark は使わない。保存されるのは、通った renderer の引数（main が上書きする欄を除く）。
- **経路で書込み前の処理が違う**。Mastra は共有の `normalizeMastraAgentWriteInput` までで、型・名前・題を trim せず、`sceneId: ""` は参照検査で拒否される。legacy の renderer の executor（`toolExecutors.ts`）は、書込みの前に `type`・`name`・`title` を trim して空を拒否し、`summary`・`parentId`・`sceneId`（伏線は `intent`・`notes`）の空文字を省略に変え、content を ProseMirror JSON にしてから書込みの IPC に渡す。**legacy では、model が空文字を送った optional 欄は、executor が省略するので承認の後の照合で拒否される**（今もそう。カードの有無に関わらない）。trim は照合が吸収する。**legacy の executor は作成だけ trim し、更新（update_codex_entry・update_foreshadow の name・title）は trim しない**ので、更新の保存値は生の値になる（Mastra も trim しない）。
- 保存値を作るのは Native（Rust）で、共有 TS（`agentWriteNormalization.ts`）が決めるのは aliases の整形・content の変換・`typeSlug` への改名まで。日時の正規化・粒度の推定・参加者の保持は Native だけにあり、共有 TS には無い。第 2 の実装は作らない。
- `set_event_participants` の Native の書込みは `events.version` を +1 し、書込み前に base_version と照合する。`codex_entries.context_mode` の切替と Codex の削除（FK cascade）は `events.version` を上げない。Native が書込みの時に見るのは `baseVersions` と `expected` だけ。
- `target_basis` は保存される（`agent_run_interactions.target_basis`、JSON 配列 1〜64 件、`sourceKind` 1〜64 byte、`sourceId`・revision 各 1〜256 byte、全体 32 KiB 以下）。`sourceKind` は任意の文字列なので、`contentHash` の種別を 1 つ足すだけなら Rust・保存の schema は変わらない（`event_delete_children`・`tree_node_set` と同形）。

### 12.2 表示する値と守る照合

凡例：**出どころ**＝入力（model 射影）／共有 TS／開始時の読み。**守る照合**＝書込みの前に再観測して一致を確かめるもの（版・hash）。**表示専用**＝名前・題。守らない（作者に見せるだけで、開いた後に変わりうる）。**一致**＝(a) 入力のまま保存／(b) 共有 TS が保存値を決める／(c) 入力と開始時の読みだけでは保存値を確定できない。

| 道具                                      | 欄                                                                           | 出どころ                                                                    | 守る照合                                         | 一致                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| create_codex_entry                        | type・name・summary                                                          | 入力                                                                        | なし（対象が無い）                               | (a)。legacy は type・name を trim                                                                                              |
| 同                                        | content                                                                      | 保存される本文の text（`prosemirrorToText(agentMarkdownToProseMirrorJson(入力))`、書式は出ない。更新の before は保存済みの JSON の text）                                                | なし                                             | 文書としての同値は `canonicalModelRichText` の水準（出典 mark を除く）まで。保存 JSON 文字列の一致は主張しない                 |
| 同                                        | aliases                                                                      | 共有 TS の整形後（trim・空を除く・順序と重複は維持、100 件・64,000 byte）   | なし                                             | (b)                                                                                                                            |
| 同                                        | parentId                                                                     | 入力の非空 ID を ref に。空文字・省略は「なし」                             | なし。名前は表示専用                             | (a)。存在・同一 project・循環は Native が書込みで検査（承認の後に失敗しうる）                                                  |
| update_codex_entry                        | name・summary・content・aliases                                              | before＝開始時の読み、after＝入力。省略した欄は出さない                     | 版（今のまま）                                   | 上と同じ                                                                                                                       |
| create_foreshadow／update_foreshadow      | title・intent・notes・loadBearing・payoffConfirmed・abandoned                | 作成は入力、更新は before＝読み／after＝入力                                | 更新は版                                         | (a)。作成の `payoffConfirmed`・`abandoned` は false 固定でカードに出さない。legacy は title を trim、空の intent・notes を省略 |
| create_snippet                            | title・content・sceneId                                                      | 入力。sceneId は ref                                                        | なし。名前は表示専用                             | (a)。legacy は `sceneId: ""` を省略、Mastra は拒否                                                                             |
| create_event／update_event                | title・note・kind・precision・primaryCodexId・locationCodexId・revealSceneId | 入力（更新は before＝読み）                                                 | 更新は版                                         | (a)。参照の名前は表示専用                                                                                                      |
| 同                                        | startTime・endTime・startMinute・endMinute・startGranularity・endGranularity | 入力。更新の before＝読み                                                   | 更新は版（日時・粒度は版と同じ SELECT から読む） | **(c)**（12.4 の①）                                                                                                            |
| delete_event                              | before・removals                                                             | 既存の読み                                                                  | 版＋`event_delete_children` の hash（今のまま）  | 既存                                                                                                                           |
| stamp_scene_event／unstamp_scene_event    | scene・event・linkedBefore                                                   | 既存の読み                                                                  | 既存（`scene_link`）                             | 既存                                                                                                                           |
| add_event_relation／remove_event_relation | cause・effect・relatedBefore                                                 | 既存の読み                                                                  | 既存（`event_relation`）                         | 既存                                                                                                                           |
| set_event_participants                    | before・after（retained の印を含む）                                         | before＝開始時の読み、after＝要求の集合＋「要求外で今 hidden の既存参加者」 | 版＋**新しい hash**（12.3）                      | **(c)**（12.4 の②）                                                                                                            |
| apply_ai_tree_plan                        | changes                                                                      | 入力と既存の読み                                                            | 既存（`tree_node_set`）                          | (a)                                                                                                                            |

- `ref.label`（名前・題）は、読めない時は `null`、題が空の項目は空文字（wire の定義のとおり）。切り詰めない。
- 上限：問 118 で決まっている（承認を開かずに断り、文言も確定）。値の案はカード全体で 20 万字（text・texts・`ref.label`・role・tree の題と synopsis を UTF-16 の `.length` で数える）で、仮の値。画面につなぐ時に実測し、変えるなら統合へ。配列は件数にも上限を置く（aliases は 100 件、参加者は 64 件）。**超えても切り詰めず `request_too_large` で開かない。**

### 12.3 観測の足し方

- `update_event` の読みは、版に加えて日時・粒度・`precision`・`kind`・参照を**同じ SELECT** から取る（版と表示値が別の読みにならないこと）。
- `set_event_participants` の読みは、参加者（ID・role）と各 Codex の base hidden を同じ読みで取り、カードと照合の hash を**その 1 回の読みから**作る。hash は `codex_entry_id` 昇順の `(id, role, hidden)` の列で、イベントごとに 1 件の `contentHash`（`sourceKind` は新しい種別）。名前は入れない（`target_basis` は保存される）。base hidden は Native と同じ判定（in-app-agent の `c.context_mode = 'hidden'` だけ。Phase だけの hidden と作者の surface は残さない）。
- この hash は `target_basis` に入る**値の種類を 1 つ増やす**（保存の schema と上限は変えない）。**統合の判断 DR-INT-A2H-1（2026-12-06、問 111 の範囲、利用者の回答ではない）で了承された**。理由：①hidden の Codex の ID は既存の `event_delete_children` の hash の入力にすでに入っていて、増えるのは hidden かどうかの 1 bit だけ。②出力は hex だけ。③保存先は `agent_run_interactions.target_basis`（D2a の closed の表）で、読む所は main の中だけ（model・画面・MCP・ログへ出る経路は無い）。④Run の終端で NULL にされ、バックアップ・スナップショットの複製も `scrub_snapshot_copy` で NULL にされる。**条件**：(1) 段 1b の ZIP 書き出しに `agent_run_interactions` を含めないことを確かめる（段 1b の側で）。(2) 例外のログに `target_basis` の値（hash を含む）を入れない。

### 12.4 カードが保存値と確定できない点（統合の判断 2026-12-06 を反映）

規則：**カードは、保存で変わる値を全部出すか、出せない入力は断る**（変更を実際より小さく見せない）。固定の注記だけで通す形は採らない（承認の境界を弱めるので、採るなら利用者に伺う）。断る時は `input_unsupported`（問 122 ②で「許可が無い」の案内に流れる。AI は理由を知らされない）。ただし、`update_event` でロックした項目に触れる時と、変わる項目が無い時は、DR-A2L-13 の理由の語で断る。

1. **日時（create_event／update_event）**：粒度を省略した時の推定が現値に依存し、通常の日時変更は**両端**を正規化するので、頼んでいない終了側の古い分が消えうる（`endGranularity: "none"` は終了日と分も消す）。旧データの修復（現在の開始日が無効、または開始日なしで `precision` を変えるなど）は、他のイベント・シーンの日付に依存する仮日付を置く。決定：**Native と同じ code で、正規化後の値を読み取りだけで返す口（書かない、同じ関数を通す）を作る**。「断る」は**第 2 段の間のつなぎだけ**（日時を動かす入力を断る。日時の欄が無い・現値と同じ update_event は日時を触らないので出せる）。create_event は開始日が必須なので、口が入るまでは A2 が開いていると AI がイベントを作れない。これは旗を開ける前の状態として受け入れられない（統合の判断）ので、口は旗の前の必須。口が入った後は、仮日付も口が出せるなら断らず出す（出せない形だけ断る）。口の規模（Codex の read-only 調査 3、静的調査・概算）：日時（A）と参加者（B）は Rust の書込みの処理から読み取りだけで保存予定値を出せ、書込み取引の組み替えは要らない。規模は A・B とも「中」（変更 6〜8 file、実装 80〜180 行＋Rust 試験 70〜150 行、Rust 共有計算→`#[napi]`→main の 3 層）。既存の `agent_event_write_probe`（`agent_event_write_probe.rs`）が update_event／delete_event 用に、書込みと同じ `derive_interactive_event_update` を通す読み取り口として既にあり、1 回の Native 呼び出しの `with_read_transaction` で版・before・after・参照を同じ時点で取れる。今のプローブは修復の欄を除いた後の差分でカードを作るので、仮日付の保存値は除く前の値を返す拡張が要る。create_event の共有ヘルパーは narrative commit も呼ぶので回帰の試験が要る。(C) は入力だけで決まる固定値なので Rust の口は作らず、main の定数で再現し、実 Native の pipeline spec（CI のみ）で保存値との一致を固定する。仮日付の根拠（他のイベント・ライブシーンの日付）と hidden の判定は版・指紋に入らないので、承認の後の厳密な一致には書込みの取引内の再計算・照合が別に要る（新しい契約。作らず、12.5 の窓に含める。**旧データの修復（仮日付）は、口が読み取りだけで保存値を出せるなら断らずにカードに出す**（統合の判断 12-06）。承認から書込みまでの間に他の行が変わる窓は、12.5 の窓と同じく新しい契約を作らない窓として残す。口で出せない形が見つかった時だけ、その形を断る）。
2. **参加者（set_event_participants）**：公開引数に role が無いので、要求に入れた既存参加者の role は `NULL` になる。要求外の可視の既存参加者は消える。要求外の hidden は旧 role ごと残る。要求に hidden の ID を入れると `retained: false` で role は `NULL`。決定（統合了承）：before と after に role と retained を必ず出す。hidden の判定が読めない時は開かない（`input_unsupported`）。
3. **Rust だけの変換と経路の差**：`parentId: ""`→`NULL`、作成時の summary 省略→`""`、content 省略→`"{}"`、aliases 省略→`NULL`は、入力から決まるのでカードに「なし」「空」と出せる。経路の差は 2 つ：(i) 前後の空白（type・name・title）：**作成**はカードに照合の正準形と同じ trim した値を出す（保存は legacy が trim、Mastra は trim しない。空白だけの差）。**更新**は legacy も Mastra も trim せずに保存するので、カードも生の値で出す（空白だけの値は断る。統合了承）。(ii) model が送った空文字の optional 欄：legacy の executor は**作成**の道具（create_codex_entry の summary・parentId、create_foreshadow の intent・notes・loadBearing、create_snippet の sceneId）で空文字の欄を省略するので、承認の**後**に照合で必ず拒否される。更新の道具（update_codex_entry・update_foreshadow）は空文字をそのまま渡すので通る。`null` を送る欄は、どの道具でも legacy が欄を落とすか `"null"` の文字列にして照合で落ちる。既定：承認を取った後に必ず拒否される入力は開く前に断る（作成の道具の空文字の optional 欄と、どの道具でも `null`。trim 後に空の type・name・title・id も同じ。経路は区別せず `input_unsupported`）。AI に理由が伝わらず同じ入力を繰り返す懸念は、固定の拒否の文字列（第 10 節の「まだ決めていない」）で決める。頻度は未確認。
   決定（統合）：書込み前の整形を共有の正規化（`agentWriteNormalization.ts`）へ寄せることは**しない**。理由は、書込みの照合が trim した正準形で比べること、寄せると Mastra の保存値（trim しない、`sceneId: ""` は拒否）が変わること、digest の入力（model の生の入力）と書込みの入力（正規化後）を同時に変えると A3 の記録と承認の突き合わせが影響を受けること（Mastra の指摘）。前後の空白は、カードに**trim した値**を出す。`input_unsupported` の文言は「許可が無い」の案内のまま。旗の前の一覧に「空文字で断る件数を実際の AI の出力で見て、AI がやり直せない文言が問題になるなら専用の文言を利用者に伺う」を足した。
4. **content**：欄が `text` のカードは、保存 JSON との一致を主張しない（上の表）。

5. **event 2 本の legacy の整形**（`chronicleWriteTools.ts`）：update_event の `title`・`primaryCodexId`・`locationCodexId` は空文字を落とす（Native の「`""`＝NULL に解除」は legacy では使えず、承認の後の照合で拒否される）。create_event の `note: ""`・`revealSceneId: ""` は null にして渡すので、照合で拒否される。`kind`・粒度は列挙値でなければ欄が落ちて照合で拒否される。event の layout は、作成・更新とも**空文字の欄と null は開く前に断る**（他の道具と同じ規則。update_event の `note`・`revealSceneId` の空文字は executor が通すので断らない）。
6. **AWA/1 の `humanApproval`（人が書いた欄の update_event）**：Native の update_event（in-app-agent）は、変更する欄に人が書いた欄が含まれると `NEX_FIELD_AUTHORITY_DENIED` で拒む。承認を渡す口は `humanApproval`（承認する欄・event_version・fingerprint）だが、`AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED` で閉じている。TS の製品コードは、承認が立つ時に `humanApproval` を渡す。Native は、更新の旗が閉じている間、この欄の付いた更新を拒む（`event update approval is closed`）。**A2 の承認だけでは、人が書いた欄を含む update_event は書込みで必ず拒否される**。delete_event も `AI_AUTHOR_EVENT_DELETE_ENABLED = false` で別に閉じている。結線（A2 の承認を AWA の承認とみなして Native に渡す）と delete の閉じた旗は**年表 lane（Chronicle）の持ち分**で、A2② には取り込まない（DR §5 行 3、`awa1-decisions.md` 4。統合の判断 2026-12-06）。口 A は Chronicle の `agentEventWriteProbe` の snapshot に保存予定値の全欄（修復の欄を含む）を足す形でよく、probe の戻りの形を Chronicle と合わせてから依頼する。更新の旗が閉じている間は、読み口が承認の要る下見を項目が無いため断る。旗を開ける時は、下見の項目 `updateApprovalEnabled` が `true` の時だけ通す（DR-AWA-17）。

### 12.5 残る窓

- **仮日付**（旧データの修復で置く日）の根拠は、同じ project の他のイベントの開始・終了とライブシーンの日付で、版・指紋に入らない。承認から書込みまでの間にそれらが変わると、書き込まれる日がカードと違いうる（読み取りの口は承認時の値を返し、書込みで再計算される）。塞ぐ契約は作らない。
- Native が書込みの時に見るのは `events.version` だけ。main の再観測から書込みの取引までの間に起きる hidden の切替と Codex の削除（cascade）は拾えない。起きると、書き込まれる参加者がカードの retained の一覧と違いうる（hidden の既存行が残る・外れるだけで、新しいデータは出ない）。塞ぐには書込みの取引内で参加者・hidden を照合する契約が Native に要る。**新しい契約なので作らない（統合が了承）。** 残る制限として、release notes の草稿 §④ と旗の前の一覧の ### A2 に記録した。
- 名前・題（`ref.label`）は表示専用で、開いた後に変わりうる。参照の存在・同一 project・種別は Native が書込みの時に検査するので、承認の後に拒否で終わりうる。
- 同じ応答で同じ対象を 2 回書き換えると 2 件目は拒まれる（第 10 節）。

### 12.6 実装の順（呼び手なし）

1. (a)(b) だけで埋まる layout（Codex・伏線・スニペット）の純関数（`agentApprovalCard.ts`、layout ごとの試験、上限ちょうど・超過は切り詰めず `request_too_large`）。
2. 読みの拡張（道具ごとに `readDb` 1 回、LIMIT+1。更新は版と表示値を同じ SELECT から取る）。観測（`target_basis`）を変える commit は分けて独立レビュー。
3. Native の口 A（update_event を先、次に create_event の日時）と口 B（参加者の集合）。Rust の変更なので cargo-fast.sh と heavy-build.lock で包み、crate 全件の試験・clippy（rustc 1.100.0）・d.ts を確かめ、書込みの関数を割る PR は独立の受入れレビューを付ける。`agent_writes.rs`・`agent_event_write_probe.rs` は M3 の `m3-a2-delete-check` と重なりうるので、組む前に M3 へ知らせる。口が入るまでは日時を動かす入力と参加者を断る（12.4）。
4. event 2 本と参加者の layout。

カードの中身（hidden の名前を含む）が台帳 summary・AI への結果・記録に入らないことは第 3 段の spec で固定する。実 Native の保存値との一致は pipeline spec（CI のみ）で固定する。この表の `update_event`・`set_event_participants` は、書込みの許可の経路（承認後の `humanApproval` の flag が今の Native の更新側で false）を第 3 段で確かめる。

### 12.7 出来事の 3 道具の読み（3-1c、2026-12-08）

`create_event`・`update_event`・`set_event_participants` のカードの値は、main の中で Native の読みの口（12.6 の 3）を呼んで作る。観測（`summary`・`basis`・`baseVersions`・`expected`）と対象の拒否条件は変えない。口の失敗・拒否・版の不一致ではカードの値を付けず、`input_unsupported` で断る。ただし、`update_event` でロックした項目に触れる時と、変わる項目が無い時は、DR-A2L-13 の理由の語で断る。持ち主の確認（`assertLive`）は口の呼び出しの前後に当て、失敗は飲み込まない。

- **口に渡す入力は、承認の後に書かれる値と同じにする。** executor が欄を変える・落とす・失敗する入力はカードを作らない（`null`、前後の空白、列挙の外、有限でない数、`update_event` の `note`・`revealSceneId` 以外の空文字など）。`create_event` の題は trim して渡す。
- **`update_event` の題に前後の空白がある時は作らない（閉じる側の読み）。** 12.4 の「更新は生の値」は、出来事の executor が更新の題も trim するので当てはまらない（コードの読み）。保存はできる入力を断る制限が残る。
- **版**：`update_event` と参加者は、口の `eventVersion` が観測の行の版と同じ時だけ値を付ける。2 つの読みは別の取引なので、同じでない時は付けない。

残る点：

- 承認の経路（router と台帳）を通した、出来事の道具の往復の試験はまだ無い。実 Native の spec は、reader の値と、同じ形の入力で writer を直接呼んだ後の行の一致を固定する。
- 名前の対応は id から名前の 1 つの表なので、Codex と場面が同じ id だと名前が入れ替わる。id は UUID（reader の他の道具と同じ性質）。
- 書込みの `requestId` は道具名・作品・呼び出し ID の hash なので、別の応答が同じ呼び出し ID を使うと、違う内容の作成は書込みで断られる（承認の有無に関係なく前からある性質。コードの読み、未再現）。読みの口は再送の判定をしない。

## 13. 段 8：待ちの結び直しとカードの作り直し（A3 ④ の DR 第 6 節の実装。2026-12-08）

担当の技術判断。利用者の回答ではない。新しい送信先・保存範囲・閾値・Native の口は足さない。旗は閉じたままで、呼び手は A3 の 7b の後に足す。

**口（`electron/main/agentApprovalResume.ts`）**

- 入力 `{ sender, callerIdentity, senderIsCurrent, projectId, operationId, runId, interaction: PendingApproval, ledgerEntry: AgentRunLedgerEntry }`（窓の束は応答を預かる口と同じ形。12-08 に Mastra と確認）。返り値 `opened`（期限）／`superseded`／`unavailable`。
- executionId・toolCallId・道具名・引数は `ledgerEntry` から取る。`interaction` の値と合わなければ `unavailable`。
- `canonical_args` から digest を再計算し、台帳と Interaction の両方と合わなければ `unavailable`。保護の道具でない、台帳が実行済み・許可を発行済み・使用済み、対象が読めない、カードが作れない、方針が拒む時も `unavailable`。
- 対象が読めて、保存した `target_basis` と合わない時だけ `superseded`。`invalidate_approval` は呼ばない（呼び手が呼ぶ）。
- `open_approval` を呼ばず、既存の Interaction ID と版を待ちに登録して、30 分を始め直す。
- Run の handle（`resolveRun`）は、**結び直す時に 1 回だけ取り、待ちと一緒に持つ。回答の時に取り直さない**（Mastra の条件、12-08）。Run の版は、その handle の `transact` が渡す値を使う。handle は取った時の claim の世代に結び付き、adopt し直した後は `transact` が失敗するので、前の claim の**待ち**は何も書けない。取り直すと、新しい版で通ってしまう。古い**回答**は、下の不変条件が守る。
- 台帳の executionId → 採用した Run の対応の登録は、A3 が 7b に足す（Mastra、12-08）。それまで `resolveRun` は `unrecorded` で、口は `unavailable`。`superseded` の時の `invalidate_approval` は、呼び手が claim の返り値の版で呼ぶ。
- 口の中では、記録器の Run の待ち行列に何も積まない（`resolveRun` と対象の読みだけ）。
- 画面は変えない。画面の loop は通常どおり `begin(executionId, toolCallId)` を呼ぶ。結び直していない道具の `begin` は `unavailable`。
- `begin` が届くまで、回答は `unknown`、`get` は待ちを返さない。`begin` が届いた時に `changed` を 1 回出す。画面は `begin` を送った後にしかカードを知れないので、これより早い回答を受ける理由が無い（受けると、60 秒で失効する許可が `begin` より先に出る）。
- 同じ回の記録（窓・operationId・作品）で一度開いた呼び出しは、開き直さない（閉じた承認の古い控えで呼び直されても、2 つ目の待ちとタイマーを作らない）。
- 呼び手の約束：claim ごとに 1 回、claim の後の `get_pending_approval` の値で呼ぶ。operationId は再開の操作ごとに新しい。画面の loop が `begin` を呼ぶ前に、この口が返っている。
- 例外とログに `target_basis` の値と引数の本文を入れない。

**持ち主と寿命（新しい状態は「`begin` の前から開いている待ち」）**

持ち主：回答待ちとタイマーは交換（1 窓・1 作品・1 回）、`interactionId` → 交換は対応表、`(senderId, executionId, toolCallId)` → 待ちの結果は `agentApprovalRuns`。`begin` が結果を受け取れるのは 1 回だけ。

| 出来事                                 | 待ちとタイマー                     | 預かり                                              | Interaction                | Run                                      |
| -------------------------------------- | ---------------------------------- | --------------------------------------------------- | -------------------------- | ---------------------------------------- |
| 回答（承認・却下）                     | 決着、タイマーを消す               | `begin` が受け取って消える                          | resolved                   | running に戻る                           |
| `begin` が届く前の回答と `get`         | 決着させない                       | 変えない                                            | pending のまま             | 変えない                                 |
| 30 分（`begin` の有無によらない）      | timeout                            | `begin` が来れば timeout を返す。回が閉じれば消える | pending のまま             | 中断（approval_timeout）                 |
| 回答の時に対象が変わっていた           | 決着 superseded                    | 同上                                                | superseded（交換が閉じる） | running                                  |
| 登録の途中の失敗                       | 作ったものをすべて片づける         | 残さない                                            | pending のまま             | `unavailable` を返し、呼び手が中断へ戻す |
| Stop                                   | aborted                            | 消える                                              | 記録器の停止の扱い         | 記録器の停止の扱い                       |
| profile の切替・workspace の切替・quit | aborted（`closeAll`）              | 消える                                              | pending のまま             | 記録器が中断する                         |
| 窓の破棄・再読込                       | aborted（`closeSender`）           | 消える                                              | pending のまま             | 記録器の扱い                             |
| 回の終了・中断の通知                   | aborted（`close`）                 | 消える（対応表の登録も外す）                        | 変えない                   | 変えない                                 |
| 同じ鍵の二重の結び直し                 | 先の待ちを残し、後は `unavailable` | 増やさない                                          | 変えない                   | 変えない                                 |
| 前の `begin` が未決着の間の出し直し    | 作らない（`unavailable`）          | 前の預かりを残す                                    | pending のまま             | 呼び手が中断へ戻す。次の再開で通る       |
| 同じ回の記録で開いた呼び出しの出し直し | 作らない（`unavailable`）          | 増やさない                                          | 変えない                   | 変えない                                 |

結び直しの口は、待ちが決着した時に自分の登録を対応表から外す（`begin` の前後を問わない。自然な終了と拒否には閉じた状態が付かないため）。`changed` の掃除が外すのは、通知を受けた窓が持ち主の登録だけにする。同じ `interactionId` を別の窓が開き直した後に、前の窓の遅い決着が届くと、新しい待ちを消していた（最終の独立点検の指摘、2026-12-09）。応答の時点の読みを預ける呼び手の待ちは、閉じた状態の付かない終わりでは 31 分の掃除まで登録が残る（回答も `get` も閉じた返り。3-3 の表のとおり）。

**古いカードの回答が、新しい待ちに当たらないこと（不変条件）**

回答の内部通信は `interactionId` と判断だけを運び、出し直しは同じ `interactionId` を使う。次の 4 つで、前のカードの回答が新しい待ちに届かないようにする。

1. 画面が回答待ちを登録簿に入れるのは承認の関門だけで、関門は `begin` を送った後にしか回答待ちを知らない。カードはその `begin` の結果が届くまでしか無い。回答は利用者の操作でだけ送り、自動の再送は無い。
2. 内部通信の受け口は、受けてから待ちに回答を渡すまで `await` を挟まない。同じ窓の内部通信は送った順に処理される（Electron の前提）。
3. main は、ある呼び出し（窓・executionId・toolCallId）の `begin` が決着するまで、同じ呼び出しの出し直しを断る（試験で固定）。
4. 再開の要求は、画面が中断を受けた後にしか送られない。したがって前のカードの回答は、再開の要求より先に処理される。別の窓の回答は、持ち主が違うので受けない（試験で固定）。

表示ごとの ID は足さない。1〜4 のどれかを崩す変更（回答の再送、登録簿に入れる経路の追加、受け口の `await`、同じ呼び出しの預かりの上書き）をする時は、先に表示ごとの ID を決める。

**残る制限**

- `set_event_participants` の照合は、event の版に加えて参加者の hash（12.3）を使う（2026-12-09 に接続）。出し直しで参加者が読めない時は `unavailable` にする（`superseded` は呼び手が承認を無効にするので、一時的な読みの失敗で承認を消さない）。開く時の読みだけ参加者が読めないと、理由は `input_unsupported` でなく `target_changed` になる（開かないことは同じ）。
