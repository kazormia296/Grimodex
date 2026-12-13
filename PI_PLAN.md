# H2｜別ウィンドウのビートと本体のインライン AI（設計・第1回改訂）

- **【読】推奨：Electron main が場面ごとに順番を決める。欄を開く時と AI 開始時だけ待つ。入力中なら AI を断り、全対象欄の受付が閉じるまで前倒し保存も許さない。**
- 【確】決定 `decisions.md:435–438,445–453,473–476`：版の前に Grid の追加・編集と Matrix の追加を守り、別窓の古い配列による上書きを防ぐ。窓を分けても編集できるままにする。
- 【読】新契約は各窓から main への命令 2 件と main から対象窓だけへの通知 1 種。外への送信、保存データ、DB 形式、Native 命令は増やさない。
- 【読】**計 16 PR・本番加除約 1,550 行**＝別窓 14 本・1,335 行（試験のみ 2 本込み）＋W1（U1a-2）75 行＋W2（Matrix の守りと開通）140 行。U1a-3・U5 等の外部前提は別計。起動時 gzip 配分計 +1,450 B。
- **【読】残る問いは 1 件（§9）：比較で選んだ候補と押した回を最後まで確かめるため、画面内の受け渡しを変えてよいか。** U5 の別承認事項。解決前に W13 を接続しない。
- 【未】試験・build・Electron 起動・実機・容量実測は今回未実行。設計の点検が通るまで別窓の実装に進まない。

【確】＝コード・決定・既報（file:行）、【読】＝推定・設計・受入れ・見積り、【未】＝未確認。コードは `origin/master`＝`392339a52`（一意な親を省略）。J＝`decisions.md`、H＝`ecb81338c:PI_PLAN.md`、D＝`useInlineAiDiff.ts`、S＝`useAgentProseStaging.ts`、Q＝`gridBeatMutationQueue.ts`。

## 1. 既存の仕組みで足りるか

**【読】三つとも単独では足りない。** 「空き」を見た二窓を順序付けられない。既存の窓登録・宛先指定、欄の印・保存経路は使う。

|仕組み|【確】現状|【読】不足|
|---|---|---|
|通知の中継|`electron/preload/index.ts:150–175`、`electron/main/events.ts:70–81,439–450` は許可した名前の emit を送信元込みで全窓へ。`electron/shared/ipcContract.ts:369–373` は Codex の 3 件だけ|送信は入力停止の証拠でない。遅延・購読前の抜け・送り元の自己申告がある。新名にも契約変更が要る|
|Codex の lock|`codexWindowSync.ts:20–23,44–52`、`codexEditLockStore.ts:16–26,38–47,91–114` は自窓に先に反映し 3 秒ごとに延長、8 秒で失効。`codexEditLock.ts:47–85,99–119` は時刻・窓名で勝者を変更可|後から収束する助言。打鍵・送信は戻せず、固まった窓の未保存分を時間だけで奪える|
|窓があれば拒否|`projectSnapshotAdapter.ts:467–492` は別窓自身と scenes/grid/map/timeline/chronicle の存在で全体の静止を断る。`panelWindow.ts:104–130`、`windows.ts:435–438` はその時点の有無|一括処理の見送りには有用。照会後の開窓、AI 中の後着入力、Matrix を防げない。空の窓でも全場面を止める|

【確】`panelRegions.ts:51–72` → `layout/multiwindow/panelWindow.ts:38–62,84–95` → `electron/main/windows.ts:308–320,346–381` は別の BrowserWindow。同じ label は再利用。`PanelChromeMenu.tsx:110–117` は本体側を閉じる処理ではない。
【確】`Q:1–29` の保存列と `inlineAiStore.ts:76–123,131–164` は窓内。先行試作 `f5fe04e21` の `Q:5–23,27–65,74–96` の印・購読、同 `D:76–87,271,314–327,692–696,737–759` の拒否も窓を越えない。
【確】J:455–457,468–471 で分割。**U1a-1（job 622）は Grid 先の通常生成と比較採用の拒否だけ**。専用提案は基点通り。見送り・解消後の再提示は **U1a-1b**、AI 先の **U1a-2 は Grid だけ**（J:466）。【読】分割後の受入れ済み成果を前提とし、点検不通過の試作の購読や置換判定を既成事実にしない。

## 2. 通信の契約

|案【読】|必要なもの|判定|
|---|---|---|
|**main が場面の使用権を一元管理**|取得・確認・返却を同じ表で順序付ける|推奨。後から開く窓も表を通る。打鍵済みを後から負けにしない|
|renderer 同士の中継|renderer の許可リスト、開始・解消・再同期の通知と各窓の写し|同時開始を防げず、古い解除や偽通知を信用できない。Codex 名の流用も不可|
|開始直前に main 経由で他窓へ問い合わせ|照会・応答・相関番号・期限|「空」と答えた直後にも打てる。返答を集めるだけでは同時に空とは限らない。受付を閉じ続ける管理が必要|
|契約なしで Grid 別窓中は AI 停止|既存の窓の有無の照会だけ|見るだけでも全場面で使えない。逆順・照会後の開窓を塞げず、Matrix を足しても同じ。手で開閉を避ける運用にしかならない|

### 2.1 誰の何を記録するか【読】

- K＝Native の現作業場の束縛＋projectId＋場面 ID。窓ごとの path/openRevision はキーにしない。O＝main 登録窓＋送信元 WebContents＋主文書世代。**AI と競合する DB 場面だけ**この表に入れる（§7）。
- K ごとに打てる欄の許可 B の集合、排他的な準備 P または AI 所有 A 一つ（仮予約を含む）、実保存の残数、変更番号。main のメモリのみ。B は欄単位、同窓の別欄も独立。入力済みかはその窓で判定。**確定 P/A と有効 B は共存しない**。B 同士の上書きは別に防ぐ（W10a）。
- `grim:invoke` に `scene_edit_begin({request,kind,expectedBinding,projectId,sceneId,version})`。kind は `beat` / `prepare` / `ai`。request は文書内の単調増加番号。返答は `offered{ticket}` / `checking{ticket}` / `blocked{reason,revision}`。ticket・照会回 round は main 発行、再使用しない。理由は grid / matrix / ai / stale / unavailable。
- `scene_edit_step` は `take(ticket)`、`answer(ticket,round,clear|busy|sealed)`、`quiet(ticket)`、`end(request)`、`check(request,revision)`。返答は操作別に `owned` / `prepared` / `checking` / `blocked{reason,revision}` / `changed` / `done` のみ。例外は既存 Envelope。
- 最初の await 前に O ごとに試行を登録。`end` は自分の試行・待ち・許可だけを冪等に撤去し、先着した終了番号も消費済みにする。遅着 begin・旧 ticket・旧 round・二重 take で所有を復活・移動させない。
- `grim:event` に main 専用 `scene-edit:notice` だけ追加。`inspect{ticket,round}` / `seal{ticket,round}` は B の本人、`wake{request,revision}` は要求元だけ。購読を先に作り、返事より早い通知も番号で合流。本文・提案・パス・他窓の識別子なし。受取時も形を検査。wake 自体は許可でない。
- `electron/shared/ipcContract.ts` の型・検査・`ShellCommandHandlers` / `SHELL_COMMAND_NAMES` と `MAIN_EVENT_CHANNEL_ALLOWLIST`（listen の和集合にも反映）、`main/ipc.ts` の送信元付き配線、`profileEgress.ts` の内部命令台帳を更新。限定通知は全窓配信関数で拒否。`src/lib/` の型付き wrapper から既存 `invoke` / `listen`。
- preload 公開メソッド、生 IPC channel、renderer 発／backend 発 allowlist、`NAPI_COMMANDS`、既存保存命令の引数、DB schema・移行・作品・設定・復旧ファイル、AI の送信先・認可は不変。新しい入力履歴・使用権を保存しない。

【確】`ipcContract.ts:325–341,479–522,14235–14270,14399–14423`、`events.ts:288–297,320–344`、`ipc.ts:2260–2275,2387–2394,2515–2529`、`profileEgress.ts:359–362,819`、`src/lib/tauri.ts:486–497,736–783`、`ipcQueue.ts:189–224`。

### 2.2 前倒し保存を許す一点と AI 開始【読】

1. `prepare` と `ai` は同じ手順。main は検証後に K を仮予約し、新規 B の確定を止め、未確定 B を失効させる。B の `take` が先なら返事未着でも対象に含める。別の K は独立。最初の `inspect` は打てる欄を無駄に閉じないための早期拒否専用。**全員 clear でも保存不可**。
2. 全員 clear なら同じ B 全件に別の round で `seal`。各窓は §3 の同期処理で未変更欄だけ受付を閉じてから `sealed`。返答後は元の B で再開できない。どちらの回でも一件の `busy` で当回拒否。対象の入替え、返却前の離脱、版差、不明も拒否。既に返した B は拒否後も復活させない。
3. **前倒し保存を許す唯一の時点は、main が `take(prepare の ticket)` を `prepared`（P 確定）に変える同期区間。** 再読後に同一 O・K・要求・予約・回・版、対象 B 全件の返却、未回答・有効 B・実保存がすべて 0、切替なしを一括検査。B が初めから 0 でも同じ。先に閉じた欄は最後の返答時にも閉じている。
4. P はその要求の既存の保存処理一回だけに使い、**発行前に解かない**。本体でも直前・保存列の先頭で元要求、両面の現稿・変換・予約・静止を再検査。既発行分には P 取得前に合流して版を取り直し、保存不要なら書込み 0。P の間も新規 B は不可。保存成功・失敗・中断で後続発行を止め、当該処理の決着後に P を返す。再試行は新しい P から。通常の入力・自動保存・静止のための保存は P 不要。
5. P は AI 所有ではない。保存後の確定版で改めて `ai` を要求し、同じ手順で `take` → A 確定。間に開いた欄の入力なら AI を断る。既発行保存は巻き戻さない。保存不要の開始は A だけ。比較を開くための前倒しも P、枠の実行だけで A は取らない。
6. IPC 実行枠を占有せず `checking` を即返す。`offered` 時と回答集約の `wake` 時に `take`、通知先着にも直後の再検査。仮予約の待ちは 1 回計 2 秒案、期限前に最終確認。送達失敗・期限超過は今回だけ拒否。確認済みの所有や返事を失った確定分は時間だけで解かない（§5）。
7. `busy` 後に遅れた `sealed` は許可に使わない。返却側は封鎖時に B を失効させ、回答失敗でも自分の `end` を完了させる。入力から未変更・保存残なしへの遷移は `quiet`。照会前に控えた変更番号と拒否時の解消待ちを結び、回答と前後した解消は `check` でも拾う。通常の拒否は `end`、保留提案だけ待ちを残す。

【確】`prepareSplitInlineAi.ts:97–152` は両面の変換待ち→保存→再判定→同期 start。`S:444–455,497–522` に単面・連鎖の保存、`editorSaveRegistry.ts:468–495,563–570` に保存の配分・dirty 判定。`scene_body.rs:658–679` は書込みで版を進める。【読】後から A を拒否するだけでは遅い。

## 3. 両順と同時操作

**【読】開いた欄では最初の入力イベントと受付終了をその窓が処理した順、開く前は main の確定順。** AI ボタンの時刻は優先権ではない。

1. 【読】対象と番号を固定して読込後、対象欄を打てるようにする前に B。待つ間は自動フォーカスせず準備中を表示。許可後も対象・版・世代・静止・同窓の AI を確認。B の返事より seal が先なら開かない。再表示・新窓でも同じ。
2. 【読】文字操作の keydown（変換キーを含む）、貼付・切取・drop・beforeinput・compositionstart を capture で同期に印付け。input/change で値・世代へ引き継ぐ。IME 中の Enter・Esc は変換に使う。変換終了だけで最後の input より先に解かず、確定／取消・DOM と下書きの一致を確認。変更不成立の仮印だけ外す。
3. 【読】印・変換・未反映の DOM 差・保存列・未取消失敗の一つでもあれば `busy`。入力を止めず元の保存予定も維持。その時点からの新規前倒し・AI 所有・送信・挿入・予約取消 0。通常生成は再操作、専用提案は保留。別欄の印を一つの取消で外さない。
4. 【読】逆順は未変更を確認し、同じ処理内で受付フラグと実 DOM を読取専用にして値・印・世代を再検査。差があれば同じ処理内で受付を戻し、返却せず `busy`。差がなければ欄を閉じて返す。描画待ちなし。再フォーカス・遅着 onChange・確定も旧 B なら変更・保存 0。値を reset して消さない。
5. 【読】問249-1 と両立：**打ち始めた欄を止めて返事を待つことはない**。確認は開く時と AI 開始時（保存準備を含む）だけ。閉じた未変更欄は開き直す。届く前のキーは再生しない。受理済みの一文字でも落ちれば停止。
6. 【読】A の返事後に中央・Linear で面、読込世代、範囲・選択、文書、版、方針・許可、静止、他 AI、両面と同窓の印を再照合。待ち中の本文入力は維持し元要求を失効。`generate` と `showProvidedText` の最終同期検査から `startGeneration` まで await なし。成功時だけ同じ session に A を渡し、拒否は自分の A だけ返す。

【確】`GridSceneCard.tsx:160–195,432–453`、`GridCardBody.tsx:430–472,541–553` は読込後に開く。`D:245–345,628–665,672–782`、`useEditorPaneInlineAi.ts:45–55,71–91,109–125` は両開始と所有後の予約取消。`prepareSplitInlineAi.test.ts:110–144` は単面の同期開始を要求。
【読】Electron の対象だけ単面の提供文も非同期。非対象の同期対照を残す。一窓でも許可ごとに begin と take の最低 2 往復。前倒し時は P と A で最低 4 往復に返却、B があれば各回の照会・封鎖分も加わる。文字ごとの通信なし。

### 比較候補と採用操作：U5 が先、別承認まで接続停止

【確】`useAbComparison.ts:61–72,83–107,215–223,252–280` は無効化しても履歴待ち前に取った本文を返し得る。`AbInlineDialog.tsx:35,110–117,128–155` → `EditorPaneOverlays.tsx:51,124–134` → `EditorPane.tsx:1678–1714` は本文のみ。文書とダイアログの一致だけでは枠も連打も分からない。`D:694,734–782` は単面では同期。H:246–248、J:457 は接続と採用受付を停止事項にしている。
- 【読】**別承認案（W の契約・見積りに含めない）**：U5 で `onAdopt` → `onAdoptAb` の契約に、本文だけでなく現在も有効かを確かめる関数を加える必要がある。元のダイアログ・枠 ID・成功した項目の参照・採用を押した回を捕捉。後から受け付けた採用で前回を同期失効。再実行開始でも失効。`chosenId` の描画値、同文、同枠だけでは不可。
- 【読】履歴待ち後・前倒し前後・A の返事後の所有公開直前に、`!runningRef.current && lastRunRef.current?.byId[id] === entry`、最新の採用回・選択枠、元の面と範囲を同じ `isCurrent` で確認。挿入直前も再入を検査。古い完了で新しい画面を閉じない。現候補の開始拒否は同期／非同期とも false を返し残す。
- 【読】単面・分割で履歴／保存／許可を各々保留し、選択枠の変更・削除・同枠再実行（実行中／完了、同文再利用含む）・別枠採用・同枠連打を差し込む。返事の両順で**旧候補の表示 0・挿入 0**、有効な採用は最大 1 回。再実行後は再選択まで 0。無関係な枠だけの変更は妨げない。閉じて再開・本文交替も旧表示 0。

### Linear：開始成功がツールバーの所有も決める

【確】`useLinearInlineAi.ts:70–72,166–173,198–228,243–253` は生成前に `inlineAiOwnerSceneId` を設定し、離脱にも使用。`LinearSceneBlock.tsx:1491–1498` はそれでツールバーを選ぶ。`inlineAiStore.ts:89–125` の本当の開始は idle の時だけ。H:118,213 は早い指名の取り残しを禁止。
- 【読】U6 の条件を W11 でも維持。slash・引数欄・送信準備・許可待ちで指名しない。**開始成功と同じ同期区間でだけ**場面・editor・読込世代・session の組を公開。ツールバーの主は `inlineAiStore` の `activeEditor`・`projectionKey`・`sessionId` と当該ブロックの一致から決め、`inlineAiOwnerSceneId` の先行設定に頼らない。描画・キー・採否・再生成・離脱時も実所有との一致が必要。
- 【読】拒否・例外・古い finally は当該試行だけ片付け、他人の主を変更・解除しない。隣接 X→Y の許可応答を両順にし、X 成功／Y 拒否と逆、両拒否、旧 X 離脱後の同場面再開も試す。成功側だけツールバーとキー処理各 1、採否・再生成・離脱も本人だけ。両拒否は双方 0。旧処理から新 session の巻戻し 0。

## 4. 信頼境界（A3 に沿う設計案・draft）

- 【確】`windows.ts:93–102,383–398` の登録、`windowChrome.ts:108–133` の label 構文・URL 生成、`ipc.ts:2321–2358,2523–2529` の主枠照合例。`workspaceIdentity.ts:1–27` は窓ローカル。`panelWorkspaceFollow.ts:168–198` は Native の束縛を照合。`workspaceLifecycleView.ts:13–20` は projectId を含まない。
- 【読】信頼するのは main と Native。renderer の時刻・窓名・dirty・保存成功・本文・権限を証拠にしない。`event.sender` から登録実体を逆引きし、`senderFrame === mainFrame`、未破棄・非 detached・現文書・正規 URL を確認。P/A は本体、B は本体 / panel-grid / panel-matrix のみ。窓種は登録から、同窓の欄種は案内専用。子枠・未知 label・旧文書・他人の返却を拒否。
- 【読】加工前の引数で余分なキーも拒否。ID は空・前後空白・制御文字なし、上限案 256。番号は安全な整数。遷移・相関・期限を main で検査。窓別の生存数・未決数・頻度を制限し、超過は新規だけ拒否。解放を流量制限で落とさない。入力値はログに出さない。
- 【読】`expectedBinding` は照合用。`getWorkspaceLifecycleView` の ready・現束縛と、main 固定の引数付き読取で `tree_nodes` の所属・種別・非退避・保存方式・版を検証。§7 の対象だけ許可し結果は合否のみ。既存の利用制限を通し、各 await 後も世代・所有を検査。起動途中・別作品・不明なら開始不可。内部読取が許されなければ制限を外さず停止。
- 【確】`workspaceLifecycleProjection.ts:193–207`、固定読取例 `ipc.ts:608–636`、Native `electron/native/grimodex-node/src/lib.rs:10505–10566,11941`、列 `grimodex-db/src/domain_writes.rs:3030–3067`。実保存は `tree/api.ts:728–774,1275–1295` → `ipcContract.ts:10829` → 同 `lib.rs:11437–11458` → `domain_writes.rs:4312–4326` の対象・版条件。
- 【読】`sealed` は自分の許可返上であって保存証明ではない。実保存残があれば通さない。使用権は書込みや AI 利用を認可しない。なりすまし・再送・遅着・無応答・過大登録を検査。改造した正規画面が自分の未保存を隠す、既存の別経路を直接使う場合まで守れない。
- 【読】偽の「入力中」も本物と区別できない。期限を延ばさず今回の開始を断り、同じ K だけ保護。繰り返す場合は該当窓の確認を案内。正常返却か実退場まで放置すればその場面の AI は使えない。時間で奪わない。

## 5. 窓の寿命と後始末

【確】`ApplicationBootstrapHost.tsx:134–168,204–223` → `closeQuiescenceController.ts:137–184,193–231,247–316` は同期拒否後に静止し、失敗時は再試行／戻る／書出し／破棄。`quiescenceCoordinator.ts:203–220`、`quiescenceParticipants.ts:23–39,68–70`、`useQuiescentDraftParticipant.ts:73–112` は窓内。欄離脱後の失敗保持は窓を越える保管ではない。
【確】`windows.ts:211–228,316–320,399–414`、`windowChrome.ts:211–219,261–281` は未登録なら即通過、応答なしなら 1.5 秒で再 close。`closeUnload.ts:8–22` は全欄の保存証明でない。`panelWorkspaceFollow.ts:15–16,211–255` の切替待ちは 10 秒。`mainGrant.ts:315–323,429–431` に送信元消滅・遷移の監視例。

### 入口 × 所有・終端表【読】（GDX-PRECHECK-001）

|入口|開始と持ち主|再入・受付停止|離脱・失敗|後始末・証拠|
|---|---|---|---|---|
|読込・仮予約・確定待ち|窓が試行、main が回と期限を保持|同じ試行は一回。予約後は同じ K の新規取得不可|2 秒・対象変更・静止・送信失敗で当回失効|main は仮だけ撤去。確定返事喪失にも同じ request で end。本人の返却確認まで再利用せず遅着で開始しない|
|B の入力・変換|窓内で欄・controller・世代別に印|別欄・再編集分を古い終了で消さない|仮想行離脱も dirty なら参加者へ。変換中の blur で先に確定しない|未変更・列なしなら quiet。未変更のまま欄が外れた時も変換印を外す。打てなくなり残務もなければ end|
|Grid の Enter・blur・取消|同じ保存に合流。main は実保存を別に数える|Escape 中の先行書込と元値への戻しまで保持|未取消失敗は再試行／明示破棄まで B。取消は DB 復元成功ではない|同じ取消世代の save と当該保存列の遅い方。先行／戻し失敗でも取消分の印は外し、再試行を新設しない|
|Matrix 追加|元の場面・新番号・欄の世代を固定|未確定は外押し・別メニューで捨てない。Enter 二重発行なし|失敗は同じ番号で再試行、未確定のまま静止なら拒否|成功または明示取消で本人だけ解放。発行済みは決着まで保持。閉鎖・切替のために勝手に保存しない|
|前倒し P|本体の一要求。実保存は既存の列|開始待ちを延長せず、再入で再発行しない|最長 10 秒（J:352）・離脱・変更で元の開始と未発行分を失効|列内の遅着も発行不可にして決着後 end。既発行分は通常決着、期限で保存を取り消さない|
|生成・再生成・提供文|面の試行から session へ A を一回移す|再生成は旧所有終了後に新規。中止→部分差分、error、採否待ちは保持|面離脱は旧処理を無効化。専用反映不明の既存離脱例外を維持|本人の reset と同期編集・専用反映終了後に end。中止要求だけで解かない。通信の done/error・監査終端は既存経路|
|保留提案・再提示|同じ提案につき一つの解消待ち|quiet／end／実保存終端で wake。自分の試行終了では起こさない|通知欠落は復帰で再照合。置換元が変われば旧座標を捨て再読|表示成功まで先消しせず、同じ提案・範囲だけ 1 回。拒否直後の再帰・再送なし。成功・交替・離脱で購読と待ちを撤去|
|通常 close・本体終了・作品切替|各窓は既存の静止へ。新規を閉じ、既発行保存と再試行は妨げない|二重 close は合流、切替中の新窓も受付不可|未取消失敗は窓を残す。戻る・書出しだけでは保持。切替期限は切替拒否|再試行成功なら通常解消。明示破棄終了は trusted な pagehide（persisted=false）で自窓が破棄し、main は closed で回収。閉鎖取消なら保持|
|再読込・移動|主枠の別文書への did-start-navigation で受付停止・旧試行無効|同一文書移動と子枠を除く。未保存時は beforeunload も拒否|中断・拒否は旧文書を確認し保持。開始通知だけで解かない|主文書交替確定（did-navigate）で旧世代回収、新世代は再取得。旧ページ復帰も再検証前に打たせない|
|クラッシュ・強制終了|main が closed / destroyed / render-process-gone を監視|旧 O だけ一度失効。同名の新窓を消さない|メモリの未保存分は復元不能。破棄承認・保存成功に数えない|入力印は撤去。実保存は別管理し終端後に現版を再確認|
|固まり・返事なし|unresponsive・照会期限で不明扱い|仮待ちは外すが K の再許可は禁止|復帰後は同世代で再照合。応答だけで未保存を消さない|正常返却か、下記の確認後に実退場して回収。タイマー解除なし|
|実保存|main が受付時に K と処理を記録。`tree_node_patch` のビート更新、`save_scene_body_bundle`、`agent_apply_prose_stage` / `agent_revert_prose_stage`|窓の終了・早い end と独立。旧文書の遅延受付は拒否|画面の timeout・通信拒否は DB 終端でない。未決なら当回拒否|発行前拒否か Native の実決着で減算。不明は照合まで隔離。全終了で監視・待ち・タイマー破棄、再起動は DB から|

【確】`latestValueDraftController.ts:69–127`、`sceneBodyBundleApi.ts:52–86`、`inlineAiStore.ts:130–164`、`D:502–530,565–583`（reset が編集より先）、`pendingGuard.ts:55–63`、`inlineAiStreaming.ts:185–306,325–404`、`exportRecoveryDrafts.ts:19–34`。取消の条件は H:139–141,216–219。
【読】保存の受付・終端で変更番号を進める。DB 照合中に変化したら再検査。表の行は所有・試行・待ち・実処理が全てなくなれば削除。窓生成時から監視し、切替失敗なら同じ束縛の生存窓だけ再開。静止中の end 拒否は解除時に再送。実退場なら main が回収する。
【読】問249-2：**固まった窓は待つ**。本体からの連鎖終了を含め、閉じようとした時だけ main が §6 の確認を出す。本体・対象パネルでは B の有無にかかわらず、未登録や 1.5 秒経過を無応答窓の自動終了の根拠にしない。「待つ」・取消・確認失敗では閉じず、本人の「それでも閉じる」だけで当該窓を閉じる。遅い旧返事では閉じない。復帰時は未確認 end を再送し、B を新しい回で確認、P/A は本人の決着まで保持する。

## 6. 画面の文

- 【確】J:353、H:316–317 の AI 先「この場面の AI 編集が終わってから、もう一度ビートを編集してください。」／“Finish AI editing in this scene, then try editing the beat again.”
- 【確】J:353、H:317 の Grid 先「グリッドのビート編集が終わっていません。保存または取り消しが完了してから、もう一度 AI をお試しください。」／“A beat edit is pending in the grid. Once saving or cancellation finishes, try AI again.”
- 【読】この 2 件は実際の相手が分かる時に使う。準備中・Matrix・不明・終了は次の承認済み 4 件（問250-1、J:451–452）。再提示の再検査ごとには出さない。版競合・保存失敗は既存の案内を使う。

|場面|日本語|英語|
|---|---|---|
|開く前|入力の準備中です。欄が開いてから入力してください。|Please wait for the field to open before typing.|
|Matrix 先|マトリクスでビートの編集を終えてから、もう一度 AI をお試しください。|Finish editing the beat in the matrix, then try AI again.|
|確認不能|編集の状態を確認できません。ほかのウィンドウを確認してから、もう一度お試しください。|Couldn't check the edit status. Check the other windows and try again.|
|終了確認|このウィンドウを閉じると、保存していない変更が失われることがあります。〔待つ／それでも閉じる〕|Closing this window may lose unsaved changes. [Wait / Close anyway]|

## 7. 範囲と後続の穴

### Grid の実際のカードと保存先

【確】`tree/api.ts:100–102` の種別は folder / scene / note。`gridSelectors.ts:70–101,126–156` は直下列に scene だけ、章列に展開中の全子孫を渡す。集計が scene だけでも `GridColumn.tsx:216–235,398–429` は絞込みを通る非 folder をカードにする。`GridLooseColumn.tsx:146`、`GridContainerSceneColumn.tsx:156` も同じカード。folder は別表示。
【確】`GridSceneCard.tsx:129–139,373–429` はファイル連携時のドラッグを止めるが、ビート追加・編集は止めない。`GridCardBody.tsx:401–412,430–449` は未配置のみ、ルビは拒否。`addUnplacedBeatFromGrid.ts:29–47,76–124` と `editUnplacedBeatFromGrid.ts:47–60,74–122` に種別・保存方式の除外なし。
【確】`externalRootStore.ts:77–82` は sourceUri ありで末尾 `/.mount` 以外をファイル扱い。`mountManager.ts:1334–1345` は scene を作る。`EditorPane.tsx:815–817,1292–1305`、`LinearSceneBlock.tsx:850–856` はファイルの AI を外し、専用提案は DB 場面のみ。`documentKey.ts:11–17,56–60` の tree キーだけでは note と scene を区別できない。

|表示対象・本文の保存方式|【読】守るもの|【読】従来のままにするもの|
|---|---|---|
|scene・DB（直下／章配下）|Grid 追加・編集、開通後の Matrix 追加に B。中央・Linear の P/A と両順。W10a の配列・版照合|別場面、題・あらすじ、配置済み・ルビの制限|
|scene・ファイル連携（同じ列）|ビートの保存先は DB 行。W10a は適用。Matrix 開通時は同じ下書き保護|競合する AI なし。B/P/A 不要。Grid 追加・編集・保存を可能なままにし、ドラッグ禁止・ファイル書戻しの範囲も不変|
|note・DB（章配下。直下列には出ない）|問249-4 の場面外。重なりは下記の別記録。場面用の B/P/A・W10a を誤適用しない|Grid 追加・編集・保存、ノートの既存 AI 条件を維持。開かない Matrix の欄をノートに新設しない|
|note・ファイル扱いの行があれば（章配下）|同じく場面外。【未】通常の作成経路からの出現は未確認|表示判定は非 folder。既存の Grid 操作とファイルの AI 除外を維持|

【読】窓は元の読込と現行の行（`tree/api.ts:406–409,1377–1398`）で所属・種別・保存方式を照合してから分岐。対象外は初めから既存経路へ。B の拒否・不明・読込中の交替を対象外とみなして迂回しない。既存操作の一律禁止は提案しない。
【確】`document/saveEditorDocument.ts:185–220` → `persistSceneBody.ts:445–463,505–548` → `grimodex-db/src/scene_body.rs:254–258,658–679` は note でも本文保存が `unplacedBeatsDoc` と同じ行に届き得る。`tree/api.ts:1263–1295` の Grid も同じ列。試作 `f5fe04e21` の `D:76–87` は note を除外。
【読】従ってノートで別窓の保存が競合しないとは言えない。既存の版条件を維持し、重なりを対照で記録して版前一覧へ。新たな喪失・拒否を生むなら停止し、場面の許可を無断で広げない。

### Matrix は現状では開かない

【確】J:464–466,473–476 の実 Chromium 既報：行見出し「Add beat to this scene」とセル「Add beat (with @…)」は実右クリック→クリックで**入力欄が各 0**、順を一時的に逆にした対照は各 1。`SceneRowHeaderMenu.tsx:48,65–68`、`SceneCellMenu.tsx:69,92–95` の `item.action()` 直後の `onClose()` が `MatrixTable.tsx:133–136,193–208,444–455,502–511` の `closeAll`。開いた popover まで消す。公開版 `v2.0.10` も同順（同メニュー:62–64,89–91、同 Table）。
【確】`MatrixPanel.tsx:45,158–175,278–280`、`deriveRows.ts:87–100` は非 folder 行を含む。`MatrixTable.tsx:224–229,599–606` は確定時に行位置を再参照。`BeatPopover.tsx:23–60,72–80` は局所値と外押し・Esc で閉じる処理。【読】欄を直接描画した場合の読みにすぎず、現行画面で入力競合を再現できたとはしない。
【読】W2 で scene 行の 2 項目だけ、メニューを閉じる処理と欄の破棄を分ける。右クリック時の場面・列を照合し、開く時に場面と新ビート番号を固定。初期の @ 候補だけなら未変更、確定だけでも印を取る。**打ち始めから AI 不可、外押しで捨てず、Enter 保存・Esc 取消**。入力後に初期値に戻しただけでは欄を返さない。未確定・失敗は欄離脱後も保持し再表示。静止拒否が増え得る（問249-3）。
【読】問251：守りのない開通を作らないため W2 は W13 後、守りと開通を同一 PR にする。「場面を追加」3 項目（章のセル 2、行見出し 1）は job 623 で別、本数・行数に含めない。5 項目とも版の前、直るまで一覧に残す。

### 切り離せる全 17 種と H2 の後続

【確】`EditorWorkspaceController.tsx:24–39` → `EditorWorkspaceShell.tsx:231–235` → `LayoutShell.tsx:278–301` → `SlotView.tsx:12–29` → `panelComponents.tsx:172–191`。`editor` 自体は対象外。grid・matrix は上記、残りは次の通り。

|panel|【確】入力・経路|【読】H2 との関係|
|---|---|---|
|codex|`CodexManagementPanel.tsx:521–529,638–660,1191–1206`、`DetailsTab.tsx:606–625,1244–1268`|項目・時点別本文。幅 1200 以上等で中央と同じ EditorPane が載り、別窓も AI 側になり得る|
|snippets、chronicle|`SnippetPanel.tsx:666` → `SnippetDetailContent.tsx:651–686,838–905`、`ChronicleInspector.tsx:820` → `ChronicleDetailField.tsx:345–366,494–531,598–606`|断片本文・出来事詳細も本人の稿。中央の同じ文書と重なり得る|
|scenes、map、timeline|`TreeNodeItem.tsx:327–350`、`VirtualTree.tsx:190`、`SceneNode.tsx:420–433,563–585`、`TimelineInspector.tsx:37–43,91–106`|題・あらすじ・作中時間等。静止対象でも本文や未配置ビートではない|
|codex-quick、command-center-results、chat-history、attribution、writing-stats|`SceneContextPanel.tsx:53–64` → `CodexQuickSection.tsx:72–80`、`CommandCenterResultsPanel.tsx:22–40`、`ChatHistoryPanel.tsx:99–110`、`AttributionReport.tsx:81–101`、`WritingStatsPanel.tsx:50–75`|参照・検索・移動・集計。独立した同じ本文の入力欄ではない|
|chat、kouetsu、foreshadow、trash-bin|`editorStore.ts:76–86`、`triage/issueActions.ts:163–180`、`foreshadowStore.ts:1070–1135`、`pickupHandlers.ts:112–131`|会話・校閲・伏線・復元。挿入等は実 editor を要する。別の DB 更新まで安全とは言わない|

- 【確】`centerBodyClaims.ts:14–29,43–79` は窓別の Map、`documentKey.ts:56–69` は種別・Phase を区別。【読】Codex・断片・年表は U2～U5 で別窓の保存を見落とし得る。中央と詳細の引渡し・時点・継承元まで別設計（問249-4）。
- 【読】U1a-2 は Grid を開く前・読込後・既存欄・書込みで AI 先を検査。`inlineAiPeerGuard.ts:53–77` の複数面／専用だけでは不足。Linear は registry に頼らず実キーで判定。U1b の本体の未配置欄・並替え・変換は別途必要。`generateBeatsFromSynopsis.ts:82–106,126–146` の生成先着・無期限待ちは本案では直らない。
- 【読】H:207–214 の U2・U3 の前倒し・列は他窓の静止ではない。前倒しする各入口に P、実際の開始に A が要る。U3.1・U4 は実送信直前にも失効確認。U3.2・U5 は提案の優先と採用・反映・破棄の返事、U6 は Linear の面再利用、U7 は終了・切替・復旧を実窓で再検査。
- 【確】`addUnplacedBeatFromGrid.ts:29–47,76–124`、`editUnplacedBeatFromGrid.ts:47–60,74–122` は版を取り直しても既読の配列を再利用。`sceneVersionHandoff.ts:31–50,56–80` は窓内。`sceneBodySaveRetry.ts:77–116` は本文とビートの両一致が再試行条件。
- 【読】**許可返却は版の引渡しではない。** W10a は開く時に確定配列・版・対象番号を固定し、保存列内の変更前に再読。基点・手元・DB の全配列（順序・番号・内容・印）を同じ形で照合。自窓の対応する成功だけ基点を進める。古い配列に最新版だけ付けない。読取後の競合は同じ読取版での条件付き更新で拒否。差異時は下書きと既存の競合処理を維持。AI 側も版差なら clean は再読後に新規要求、dirty は競合へ。

## 8. 分割・順序・受入れ

【確】J:412–416,468–471。**【読】U1a-1 → 1b → W1＝U1a-2 → U1a-3**（1b と 2 は入替可。ここでは前者を先にし、W0 は W1 前の観測）。U1a-1・1b・3、U1b～U7、U5 の追加判断分は本表の外。W 番号は点検時の識別用で、投入順は表の上から。各 1 PR、本番の追加＋削除（型・日英込み、試験除外）。
【読】**W1 直後の独立前提 U1a-3** が、`GridCardBody.tsx:75–80,430–449` → `editUnplacedBeatFromGrid.ts:47–59` の位置指定を既存のビート番号に変更。renderer の `unplacedBeatIds` で運び、欠落時は置き場を一度だけ再読。番号未着・対象消滅なら開かず位置に戻さない（版前一覧）。W9 はその番号で欄を束縛し、W10a は同じ番号と配列で保存先を照合する。
【読】U1a-3 は IPC・schema・保存形式・新文言が必要、または**実測 gzip 残量が 500 B 未満なら停止・確認**。この単位では上限を上げず、問250-2 で停止線を回避しない。`loadBeatTextByIndex` の期待変更は番号特定分だけ、一覧と理由を報告する。
【読】各実装 PR は該当の失敗例を先に確認し、同じ試験で直しを確認。150 行を超える見込みなら分割前に停止。W3～W12 は単独で製品の片側だけを有効にしない。U5 の別承認・実装・受入れと U6 の所有条件を W11 前に満たす。未解決なら W13・W2 も進めない。W2 は識別名を残し、投入だけを W13 の後に移す。

|投入順|行|主に触るファイル（新規名は仮）|その単位の合格条件【読】|
|---|---:|---|---|
|W0 観測|0|新 `electron/scripts/h2-panel-window.mjs`、`gridBeatAdmission.browser.test.tsx`|まず実メニューで §7 の両項目が各 0、Grid は同窓と別窓で両順。欄直描画は現状再現に数えない|
|W1 U1a-2|75|`GridSceneCard.tsx`、`GridCardBody.tsx`、`inlineAiPeerGuard.ts`、`LinearSceneBlock.tsx`、日英|Grid のみ。AI 先で読込・既存欄・変換からの変更 0、逆順維持、別場面可。次は表外 U1a-3|
|W3 通信型|100|`ipcContract.ts`、新 `sceneEditWire.ts`、`events.ts`、`profileEgress.ts`|余分なキー・偽通知・全窓送信を拒否。未配線は許可を返さない|
|W4 判定表|135|新 `main/sceneEditGate.ts`|両順、複数 B、clear 後の入力、返却漏れ、二重 take、旧回・解消順の入替えで誤許可 0|
|W5 送信元・所属|110|`ipc.ts`、新 `main/sceneEditHandlers.ts`、`windows.ts`|他の窓・枠・作品・場面・版、切替中、読取失敗・過大要求を拒否。対象外との分岐は §7|
|W6 実保存|95|`ipc.ts`、新 `main/sceneEditWrites.ts`、`sceneEditGate.ts`|保存直後のクラッシュ・破棄・返答消失でも実決着前の開始 0。既存の保存結果不変|
|W7 窓の寿命|105|`windows.ts`、`windowChrome.ts`、`panelWorkspaceFollow.ts`、`sceneEditGate.ts`、日英|§5 の回収、確認の両選択・取消、再読込中断、同名再開、切替拒否、固まり復帰。自動強制終了 0|
|W8 窓内の通信|115|新 `src/lib/sceneEdit.ts`、`src/lib/tauri.ts`|型付き呼出、購読競合・遅着・期限、静止中の拒否と解除後の end 再処理。相互停止 0|
|W9 打鍵の門|115|新 `beat/beatInputPermit.ts`、Q、両 Grid 欄、`closeUnload.ts`|U1a-3 の番号で固定。実 DOM と同時に封鎖。通知と最初の文字の前後、IME、複数欄、未取消失敗の離脱も保持|
|W10a 版|115|`addUnplacedBeatFromGrid.ts`、`editUnplacedBeatFromGrid.ts`、`GridCardBody.tsx`、`tree/api.ts`|別窓の旧配列・同じ位置の別番号の上書き 0。自窓の変更・保存中取消の戻しを維持。下記 3 種の対照|
|W10b 事前保存|105|`sceneEditGate.ts`、`sceneEdit.ts`、S、`prepareSplitInlineAi.ts`|§2.2 の P を保存前に一度だけ。下記交差で前倒し 0・版差 0。P だけで AI を始めない|
|W11 AI 開始|140|D、`prepareSplitInlineAi.ts`、`useLinearInlineAi.ts`、`LinearSceneBlock.tsx`、新 `inlineAi/sceneAiPermit.ts`|両 start、中央・分割・再生成。§3 の隣接ブロックで主の不一致 0。拒否時に送信・挿入・所有・予約取消 0|
|W12 提示・解放|115|S、`EditorPane.tsx`、`useEditorPaneInlineAi.ts`、`sceneAiPermit.ts`|U5 の照合を許可待ち後も使用。拒否時に現候補・保留提案を保持、解消で提案 1 回。採否・離脱も本人だけ解放|
|W13 両端接続|85|`ipc.ts`、`sceneEdit.ts`、`sceneAiPermit.ts`、`beatInputPermit.ts`、`src/locales/{ja,en}.json`|Grid と AI を同時に有効化。§3 の比較 5 操作、版差時の再読／競合、承認文。未対応シェル不変|
|W2 Matrix 守り＋開通|140|`SceneRowHeaderMenu.tsx`、`SceneCellMenu.tsx`、`MatrixTable.tsx`、`BeatPopover.tsx`、`MatrixPanel.tsx`、Q、`beatInputPermit.ts`|W0 の実クリック各 0→1。§7 の両順、並替え、IME、外押し、失敗・二重 Enter・取消、静止と W10a。未保護の開通 0|
|W14 結合|0|W0 と `gridBeatEditorPane.browser.test.tsx`、`LinearSceneBlock.test.tsx`、新 `sceneEditGate.test.ts`|実窓・故障注入、後続の再現手順と独立受入れ|

### 具体的な対照【読】

- **W0→W2**：実 Chromium で Matrix の場面行見出しと項目セルをそれぞれ右クリックし、実際の「Add beat…」ボタンをクリック。描画決着後に入力欄数・初期値・フォーカスを確認。修正前に「各 1」が落ちることを見てから直す。開通後は本体・別窓双方で入力から再読まで。順を変えた対照は出荷しない。
- **W10b→W14**：通常の保存タイマーをまだ発火させず、前倒し対象の本文を 1 件用意。まず本体と別窓の Grid で同じ場面の欄を各 1 個開く。乙は変換中、甲が clear → 甲が入力を受理 → 乙が変換を取り消して clear。全員 clear でも甲の seal は busy。両窓を入れ替え、最初の文字・貼付・変換開始、分割保存・専用提案の各入口で繰り返す。W2 後は別窓 Grid と別窓 Matrix の三窓でも行う。
- 保存呼出・Native への発行数・DB 版を前後で数え、**交差時は前倒し 0 件、版増分 0、AI 開始 0、甲の入力は残る**。後で通常保存は AI なしと一致。全員未変更のまま返却なら当該 1 件を 1 回だけ発行・成功で版 +1、保存不要なら 0／+0。甲の sealed 後と P 中の再取得では入力受理 0、P 返却後に新入力が先なら A だけ拒否し再発行 0。
- **W9・W10a→W14**：合成の DB 場面・ファイル連携場面・章配下の DB ノートを同じ Grid に出し、実際の追加・ダブルクリック編集・確定・取消・再読を対照。正常時に全種で開け、後二者は場面用許可の要求 0。ファイルは AI 開始 0、ノートの本文保存との競合は基点とも比較。場面両種で別窓の追加・並替え・削除を読込前後と書込直前に挟み、他のビートの消失 0。
- **W11～14**：隔離した合成作品、外部送信なしの固定応答。Electron 本体の各パネル見出しを右クリックし `panel-ctx-open-window-grid`／`panel-ctx-open-window-matrix`（`PanelChromeMenu.tsx:110–117`）から開く。別 WebContents・実 preload を確認。本体にも欄を残す三窓、同じ場面と別場面の対照。照会の処理を窓別に保留して順序を制御。窓移動で blur が先に保存・閉鎖する場合は別に数え、交差を作れなければ模擬の結果と分ける。
- 中央と Linear の通常／再生成、中央の比較・提案で §3 の順を実行。`LinearSceneBlock.test.tsx:1069–1086,1145–1194` の早い指名だけを成功の証拠にしない。実 IME・blur 保存・失敗・戻しも前後させる。入力先なら AI 開始 0、AI 先なら後着入力 0、解消後は再操作可。再保存・再読して作者分は AI なし、採用文・印・版は同窓の同操作と比較。
- 未取消失敗で閉じる→再試行／戻る／明示破棄、再読込の中断と成功、異常終了、無応答→復帰、権限・作品の切替、同じ ID の再開。二重所有・別場面の停止・印残り・未採用文の保存・旧提案による新提案の消去は 0。Grid の静止成否・復旧対象は AI なしと一致。文字数で通信が増えないことと、欄表示・AI 開始の待ちを測る。本文は記録しない。
- 実窓不可なら独立したモジュール環境＋偽 WebContents 二～三個で実 main 判定と順序を制御。別に Chromium の実メニュー・欄・TipTap を使う。実 IPC・OS の変換・終了の合格に代えない。

### 規模と起動時の量

【読】H:261 の従来の総量・通知の停止線とは別枠（J:435–438,445–449）。前案 `0c418f711:PI_PLAN.md:161–176` 比で W4 +5、W10a +20、W10b +20、W11 +20、W2 +25、計 +90 行。別窓分は問249-4 の概算 1,270 行から +65 行。U5 の別案は H:246,248 の 10–20＋8–15＝18–35 行で合計外。
【確】`scripts/check-performance-budgets.mjs:16–17,60,106,201–215,317–342` は基準＋許容量と絶対上限の小さい方。gzip は 1,195,200＋41,503＝1,236,703 B。`panelComponents.tsx:125–139` は Grid・Matrix を遅延読込。
【読】配分目標：W1 150、W2 150、W3～8 150、W9～10b 300、W11～13 700、試験のみ 0、計 **+1,450 B**（前案比 +350 B。受付停止・版照合・所有の再検査を含む）。main は別。Q・D は初期側として、同期の印だけ残し通信本体は初回操作時に動的 import。型は type import、日英・共有 chunk の移動込み。
【読】問250-2：各単位の前後で同条件の `ci:build:desktop` → `perf:budget` の raw/gzip・遅延対象を比較。**H2 分だけ累計 +4,096 B、最大 1,240,799 B**。必要になった単位でのみ実測を添え、許容量と絶対上限の必要分を独立 commit、都度報告。raw 等は据置き。超過・他用途は停止。今回上限変更なし。
【未】最新基点・分割後の余りは未実測。旧試作の余りを流用しない。実際の余り＝その時の有効上限－実測値。表外の先行単位や他の変更も取り込んだ候補で再計算し、U1a-3 の固有条件を先に確認する。

## 9. 残る制限・停止事項・問い

- 【読】**版の前の一覧**（問249-4）：固まった・落ちた窓の書きかけ（強制終了で失い得る）、欄に届く前の打鍵、画面側の破損・改造、実機未確認。番号未着・対象消滅時に欄が開かないこと、修正までの Matrix 5 項目・古い配列の上書き・比較の拒否時に候補が消える制限（J:389,414,438,476）も区別して載せる。
- 【読】同じ Electron main 内の先着対策であり、他プロセス・外部編集、同時編集の統合、異常終了後の復元、U2 以降の作者本文の保存保証を代替しない。点検の既存 P0 2 件（J:458）は別記録、本設計の対象外。
- 【未】実窓・OS ごとの IME・非取消 input・終了順・制限下の固定読取・版通知の網羅性・待ち時間・実装行数は未確認。試験・build は未実行。受理済み入力の喪失、版照合不能、未承認の契約・操作制限が必要なら停止。`policies/quality/iron-laws.md:59–96` に従い、実装前に前提と境界を確認し、独立受入れを分ける。
- **【読】残る問い（U5、ここで停止）：比較で「採用」を押してから画面に出るまで、どの候補を何回目に選んだかも画面の中で伝えてよいですか。**
  - **推奨：伝える。** 候補を変更・削除したり作り直したりしたら、前の文は入れません。押し直した時は最後の選択だけを有効にします。外へ送るものや保存項目は増えません。
  - **伝えない。** 同じ文でも作り直す前の候補かどうかを判別できません。古い文を入れないため、比較を含む別窓の保護はつなげず、版を出す前に別の方法を設計します。
