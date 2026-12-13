# H2・問246-2｜別窓のビート入力と本体のインライン AI（設計案・未承認）

**【読】推奨：Electron main が場面ごとに順番を決める。入力欄は打てるようにする前に許可を取り、AI は未変更の欄が入力を止めたと確認してから始める。** 一文字ごとには通信しない。
- 【読】対象は Grid の追加・編集と **Matrix の追加**。同じ場面の生成・提案表示の両方を守る。別の場面、開いているだけの窓は止めない。
- 【読】契約は増える。既存の通信口に命令 2 件、main から該当窓だけへの通知 1 種。新しい本文送信・保存形式・DB 変更・Native 命令なし。
- 【読】U1a-1 の後、**16 PR、本番加除計約 1,460 行**（U1a-2・Matrix 込み、試験のみ 2 本）。元の H2 の残りと他種の本文は別。起動時 JS 上限据置き。
- 【読】伺いたい点：①いつ待つか（§3）、②応答のない窓をどう閉じるか（§5）、③案内文（§6）、④マトリクスも守るか（§7）、⑤通信追加・守る範囲と費用（§9）。承認まで実装しない。
- 【未】実窓・日本語変換・遅延・容量は未実行。受理前の物理キーや、窓ごと失った未保存稿の復元は保証できない。

【確】＝コード上の事実、【読】＝推定・設計・見積り・受入れ案、【未】＝未確認。基点 `8a0d5e003`、U1a-1 は F＝`f5fe04e21` → G＝`6ead7cabc`（調査時 `pi/m2-h2-impl-u1a-grid-first` 先端）、P＝`ecb81338c:PI_PLAN.md`。一意な親は省略。D＝`useInlineAiDiff.ts`、S＝`useAgentProseStaging.ts`、Q＝`gridBeatMutationQueue.ts`。

## 1. 既存の仕組みで足りるか

**【読】三つとも単独では足りない。** 先に「空き」を見た二窓がどちらも始められる。使い回すのは窓の登録、宛先指定、各欄の印と保存経路。

|仕組み|【確】現状|【読】不足|
|---|---|---|
|通知の中継|`electron/preload/index.ts:150–175`、`electron/main/events.ts:70–81,439–450` は許可した名前の emit を送信元込みで全窓へ。壊れた宛先は飛ばす。`electron/shared/ipcContract.ts:369–373` は Codex の 3 件だけ|送信完了は相手の入力停止の証拠でない。遅延・起動前・購読前の抜け、送信者を自己申告できる問題がある。新名を使えば契約変更にもなる|
|Codex の lock|`codexWindowSync.ts:20–23,44–52`、`codexEditLockStore.ts:16–26,38–47,91–114` は自窓に先に反映し 3 秒ごとに延長、8 秒で失効。`codexEditLock.ts:47–85,99–119` は時刻・窓名で後から勝者を変更可|項目別の助言。競合解消前の打鍵・送信は戻せず、停止中の未保存も時間だけで奪える|
|窓があれば拒否|`projectSnapshotAdapter.ts:467–492` は別窓自身と scenes/grid/map/timeline/chronicle の存在で全体の静止を断る。`panelWindow.ts:104–130`、`windows.ts:435–438` はその時点の有無|一括処理の見送りには有用。照会後の開窓、AI 中の後着入力、Matrix を防げない。空の窓でも全場面を止める|

【確】`panelRegions.ts:51–72` → `layout/multiwindow/panelWindow.ts:38–62,84–95` → `electron/main/windows.ts:308–320,346–381` は本体とは別の BrowserWindow。同じ label は再利用。`PanelChromeMenu.tsx:110–117` は本体側を閉じる処理ではない。
【確】F `Q:5–23,27–65,74–96` の印・列・解消購読と `inlineAiStore.ts:76–123,131–164` は窓内。F `D:76–87,271,314–327,692–696,737–759` が生成と提供文の開始を止める。F `gridBeatAdmission.browser.test.tsx:295–347,487–519,650–705` は同じ実行環境の試験。【読】P:139–141,205–206,216–219 の先着・取消条件を引き継ぐ。

【確】後続 G `Q:5–24,36–54,74–96` は直列化を場面 ID のまま保ち、印と保存ごとの Promise を取得時の作品・世代・場面に結び、最後の解消を元の購読者に限る。G `S:66–70,347–378,392–430` は提案・面ごとの置換基準を保持し、世代差なら旧提案を失効させ再読を求める。【読】どちらも別窓には届かない。以下は **G を含めた上に**載せる案。

## 2. 通信の契約

|案【読】|増えるもの／判定|選ばない理由または採用条件|
|---|---|---|
|**main が場面の使用権を一元管理（推奨）**|取得・確定・返却を同じ表で順序付ける。未変更でも打てる欄にだけ返却を求める|窓を後で開いても同じ表を通る。通信と後始末は増えるが、打鍵済みを後から負けにしない|
|renderer 同士の中継|renderer の許可リスト、開始・解消・再同期通知と各窓の写し|同時開始を防げず、古い解除や偽通知を信用できない。既存 Codex 名の流用も不可|
|開始直前に他窓へ問い合わせ|照会・応答・相関番号・期限が必要|「空き」と答えた直後の打鍵や新しい窓に負ける。受付を閉じて動かなくするなら結局、誰がいつまで閉じるかを管理する必要がある|
|契約なしで Grid 別窓中は AI 停止|既存 `getPanelWindowHandle` だけ|見比べるだけでも全場面で使えない。逆順と照会後の開窓を塞げず、Matrix を足しても同じ。緊急回避なら利用者が先に別窓を閉じ、AI 終了まで開かない場合だけ|

### 推奨案の境界【読】（名称・上限も案）

- 対象 K＝Native が現在開いている作品の束縛＋projectId＋DB の sceneId。窓ごとの path/openRevision はキーにしない。持ち主 O＝main の登録窓＋送信元 WebContents＋主文書の世代。K と O は別。判定表は main のメモリだけ。
- K ごとに、入力許可 B の集合（同じ窓の複数欄は一組）、AI の仮予約または所有 A 一つ、発行済み保存の数、変更番号を持つ。**有効な B と確定 A は同居しない。** B 同士のマージはしない。対象の全窓で、相手がまだいなくても登録する。B は「打てる」の意味で、入力済みかどうかは窓内で判定する。
- `grim:invoke` に main 実装の `scene_edit_begin({request,kind,expectedBinding,projectId,sceneId,version})`。kind は `beat` / `ai` / `probe`（保存準備専用）。request は文書内の単調増加番号、version は読み込んだ版。申告は照合用。返答は `offered{ticket}` / `checking{ticket}` / `blocked{reason,revision}`。理由は grid / matrix / ai / stale / unavailable。ticket は main 発行の再使用しない番号。
- `scene_edit_step` は操作ごとに厳密な形：`take(ticket)`、`answer(ticket,round,busy|sealed|clear)`、`quiet(ticket)`、`end(request)`、`check(request,revision)`。応答は `owned` / `clear` / `checking` / `blocked{reason,revision}` / `changed` / `done` の該当形だけ。例外は既存 Envelope。
- `end` は自分の試行・待ち・許可だけを冪等に撤去。最初の await 前に O ごとに request を登録し、先に end が着いた番号も使用済みにする。後着の begin、旧 ticket、既に終えた回への返事で所有が復活・消失しない。
- `grim:event` に **main 専用** `scene-edit:notice` だけ追加。`seal{ticket,round}` / `inspect{ticket,round}` は B の本人、`wake{request,revision}` はその要求元だけ。入力・提案の本文、パス、別窓の識別子を渡さない。起床の合図は許可でない。先に購読し、返事より早い通知は番号で合流。受取時も形を検証。
- 分割・提案等で AI のために保存を前倒しする入口だけ、保存前にも `probe`。全 B に `inspect` で印を尋ねる。`busy` なら前倒し 0。`take` で全員 `clear` かつ B 集合不変なら照会を終了し準備可。不明・入替えなら見送り。**この段階では欄を閉じず、所有も与えない**。照会後の入力は次の本判定で勝てる。
- 本判定では main は `begin` の検証後、同期区間で仮予約。A を仮予約したら新規 B を閉じ、未確定 B は失効、既に打てる全 B に同じ回の `seal`。まだ返事がなければ `checking` を**直ちに返す**。一件でも busy なら A だけ拒否。全員が sealed（自分で受付を閉じて返却）または実退場、かつ保存残なしでだけ A を確定できる。
- 本判定の `take` は再検証後、同じ予約・回・版・所有集合・保存残を一息に検査して確定。空き照会→別命令で無条件開始、にはしない。B の `take` と A の仮予約の前後もここで決まる。応答前に B の `seal` が届けば欄を開かず返却。拒否・中断後も返した許可は復活させず、必要なら新規取得。
- 通知待ちで IPC の実行枠を占有しない。同窓への問い合わせも同じ。`offered` なら `take`、`checking` なら一度直ちに、以後は回答集約時の `wake` で `take` を再検査。仮予約の待ちは発端から計 2 秒案、期限前に最終照会。期限超過・送達失敗・不明なら今回の開始を断る。遅着で開始せず本人が `end`。確定済みには時間だけの解除なし（§5）。
- `quiet` は入力済み→未変更・保存残なしへの遷移で送る。拒否時に残した待ちには変更番号を進めて `wake`。`check` は番号の差だけを見る。通常の拒否は直ちに `end`、保留提案だけ待ちを残す。別の B が拒否して A が成立しなかった時も、既に返した欄は編集再開時に再取得する。
- `busy` で拒否した後に同じ回の `sealed` が遅着しても無視する。返却側は封鎖時に古い B を使用不能にし、`answer` の成否にかかわらず自分の `end` も完了させる。別の回を含め B の残数を再評価する。これで返したつもりの B が残らない。
- `electron/shared/ipcContract.ts` の型・検査・`ShellCommandHandlers` / `SHELL_COMMAND_NAMES` と `MAIN_EVENT_CHANNEL_ALLOWLIST`（listen の和集合にも反映）、`main/ipc.ts` の送信元付き配線、`profileEgress.ts` の内部命令台帳を更新。限定通知を全窓配信関数では拒否。`src/lib/` の型付き wrapper から既存 `invoke` / `listen`。preload 公開メソッド・生 IPC channel・renderer 発／backend 発 allowlist・`NAPI_COMMANDS` は増やさない。
- 保存命令の引数、DB schema、移行、作品・設定・復旧ファイルの形式、AI の送信先・認可は不変。新しい入力履歴やロックの永続化なし。Matrix の未確定分も自動で書き出さない。実データの再読は元の窓の既存読取だけ。

【確】配線の根拠：`ipcContract.ts:325–341,479–522,14235–14270,14399–14423`、`events.ts:288–297,320–344`、`ipc.ts:2260–2275,2387–2394,2515–2529`、`profileEgress.ts:359–362,819`、`src/lib/tauri.ts:486–497,736–783`、`ipcQueue.ts:189–224`。【読】未分類の新命令を勝手に通さない。

## 3. 同時ならどうなるか

**【読】時計や最後に届いた通知でなく、既に打てる欄では「入力開始」と「欄を閉じて返す」のどちらをその窓が先に処理したかで決める。** まだ打てない欄では main の確定順。AI ボタンを押した時点には優先権はない。

1. 【読】Grid の追加・既存編集と Matrix の追加は対象を固定して読込後、欄を開く前に B を取る。待つ間は自動フォーカスせず、準備中を示す。許可後も対象・版・世代・静止・現在の AI を再検査。新窓、再表示、同場面の追加欄も同じ。未変更の欄を開いただけなら AI に返せる。
2. 【読】B の下では最初の文字操作の keydown（変換キーを含む）、貼付・切取・drop・beforeinput・compositionstart を capture で同期に印付け。input/change で実値と世代へ引き継ぐ。IME 中の Enter・Esc は変換に使い、保存・欄の取消にしない。中身を変えない操作は不成立の確認で印を外す。変換終了だけで最後の input より先に外さず、DOM・下書きの一致、確定／取消まで守る。通信待ちも文字の再生もなし。
3. 【読】入力が先なら、その場で `busy`。印・変換・未反映の DOM 差・保存列・未取消失敗のどれか一つで十分。AI は store 変更、予約取消、送信、挿入 0。入力も元の保存予定もそのまま。通常生成は再操作、提案だけは保留。複数の窓や欄で最後の一つまで判定する。
4. 【読】逆順は、同じイベント処理内で全対象欄の受付を閉じ、実 DOM を readOnly にし、値・印・世代を再点検してから `sealed`。React の次の描画を待たない。差があれば返さず `busy`。開きかけ・再フォーカス・onChange・確定直前も検査。後着は編集不可を示し、`markDirty`、書込み、後日の自動挿入 0。既存の値を reset して帳尻を合わせない。
5. 【読】AI の事前保存をするなら §2 の照会から始める。保存準備・分割準備の**後**、`generate` と `showProvidedText` の両 `startGeneration` の直前に A を取る。準備中の先着なら既発行の保存は通常通り決着させ、AI だけ断る。取得待ちに本体で打たれたら元要求だけ失効。面・読込世代・範囲／選択・文書・版・方針／許可・静止・他 AI・同窓の印を再照合し、最後の同期検査から所有公開まで await なし。既存の分割両面検査もやり直す。失敗時は A を返す。
6. 【読】`owned` 後に同じ AI session に引き渡す。再生成は旧所有を閉じて新規。単面の提供文も対象なら非同期。比較は実行だけで本文を所有せず、採用失敗で候補を閉じない。元提案は表示成功まで消さず、解除時に同じ提案・範囲だけ一回再照合。置換元が動けば旧座標を捨て再読。通知で生成を再送しない。

【確】F `GridSceneCard.tsx:162–204,438–458`、F `GridCardBody.tsx:430–481,549–561` は読込後に欄を開く。`prepareSplitInlineAi.ts:97–152` は保存後に同期 start。F `D:298–365,648–687,692–773`、`useLinearInlineAi.ts:117–173`、`EditorPane.tsx:1677–1715`（同期 false でも閉じる）、F `S:319–336,368–409,467–496`（単面の専用経路なしでは先に消す）、`useEditorPaneInlineAi.ts:71–91,109–125`（Electron の DB 場面は専用経路あり）。

【確】`prepareSplitInlineAi.test.ts:110–144` は単面での同期開始を要求する。【読】通信を通す Electron の DB 場面だけが変更点。窓が一枚でも最低 2 往復、事前保存の照会があればさらに 2 往復、返却時は通知・応答が要る。ブラウザ等の同期対照は残し、Electron は返事前に開始しない試験を別に置く。

**【読】① どこで待ちますか。** 推奨は「欄を開く時と AI の開始時だけ」。受付済みの文字は守る。まだ欄に届いていないキーや受付停止後の打鍵まで拾う保証はなく、案内後に再入力が要る。変換中の文字を取り消して打ち直させる方式は採らない。「空欄でも閉じるまで AI を止める」なら境目は単純だが、欄を開いて離れただけで AI が使えなくなる。実機で受付済みの一文字でも落ちれば停止。

## 4. 信頼境界（A3 に沿う案・draft）

- 【確】`windows.ts:93–102,383–398` の登録、`windowChrome.ts:108–133` の label 構文・URL 生成、`ipc.ts:2321–2358,2523–2529` の主枠照合例。`workspaceIdentity.ts:1–27` は窓ローカル。`panelWorkspaceFollow.ts:168–198` は Native の束縛を照合。`workspaceLifecycleView.ts:13–20` は projectId を含まない。
- 【読】信頼するのは main と Native。renderer の時刻・窓名・dirty・保存成功・本文・権限を証拠にしない。main は加工前の引数で余分なキーも拒否。窓は `event.sender` から登録実体を逆引きし `senderFrame === mainFrame`、未破棄・非 detached・現文書と正規 URL を照合。A と probe は本体、B は本体 / panel-grid / panel-matrix だけ。相手の種類は登録から、本体内の欄の区別だけは手元の案内に使う。未知 label、子枠、旧文書、他人の返却・前回の応答を拒否。
- 【読】ID は空・前後空白・制御文字なし、長さ上限（案 256）、番号は安全な整数、操作・状態遷移・送信元・相関・期限を main で検査。窓別の生存数・未決数・頻度を制限し、超過は新規だけ拒否。解放を流量制限で落とさない。拒否は固定理由、入力値をログに出さない。
- 【読】`expectedBinding` は読込時の Native の束縛を照合するためだけに使う。`getWorkspaceLifecycleView` の ready と現在の束縛を確認し、main 固定の引数付き読取で `tree_nodes` の所属、場面種、非退避、非ファイル、版を照合。返すのは合否だけ。呼出者と既存の利用制限を通し、各 await 後に切替世代と所有を再検査。別作品・不明・起動途中なら開始不可。内部読取が許されない環境では制限を外さず停止。
- 【確】場面の区別 `EditorPane.tsx:1293–1307`、束縛の反映 `workspaceLifecycleProjection.ts:193–207`。既存の main 固定読取例 `ipc.ts:608–636`、Native `electron/native/grimodex-node/src/lib.rs:10505–10566,11941`、列 `grimodex-db/src/domain_writes.rs:3030–3067`、`externalRootStore.ts:77–82`。実保存は `tree/api.ts:728–774,1275–1295` → `ipcContract.ts:10829` → 同 `lib.rs:11437–11458` → `domain_writes.rs:4312–4326` の対象・版条件。
- 【読】`sealed` は本人の許可返上であって保存証明でない。main が観測した実保存が残る限り返上だけでは通さない。許可は DB 書込みや AI 利用を認可しない。別窓へのなりすまし・再送・遅着・無応答・過大登録は防ぐ。正規窓が自分の未保存を隠す、入力処理を改変する、既存の別経路を直接使う場合まで完全排除する設計ではない。
- 【読】偽の「入力中」も本物と区別できない。要求ごとに有限時間で拒否し、同じ場面だけを保留。main が同じ許可による繰り返し拒否を検出したら、その K での許可の追加を止め、対象窓の確認・終了を案内する。`busy` の連投で待ち期限は延びない。正常返却か実退場で制限を解く。正しい未保存分を奪わない代わり、放置すればその場面は使えない。

## 5. 閉鎖・異常終了・静止と後始末

【確】`ApplicationBootstrapHost.tsx:134–168,204–223` → `closeQuiescenceController.ts:137–184,193–231,247–316` は同期拒否後に静止し、失敗時は再試行／戻る／書出し／破棄。`quiescenceCoordinator.ts:203–220`、`quiescenceParticipants.ts:23–39,68–70` はその窓の登録。`useQuiescentDraftParticipant.ts:73–112` は欄離脱後の失敗を保持するが、窓を越える保管ではない。
【確】`windows.ts:211–228,316–320,399–414`、`windowChrome.ts:211–219,261–281` は未登録なら即通過、応答なしなら 1.5 秒で再 close。`closeUnload.ts:8–22` の判定は AI と editor の未解決印で、Grid 全欄の保存証明でない。`panelWorkspaceFollow.ts:15–16,211–255` の切替待ちは 10 秒。`mainGrant.ts:315–323,429–431` に送信元消滅・遷移の監視例。

### 入口 × 所有・終端表【読】（GDX-PRECHECK-001）

|入口|開始と持ち主|再入・受付停止|離脱・失敗|後始末・証拠|
|---|---|---|---|---|
|読込・準備照会・仮予約・確定待ち|窓が試行、main が回と期限を保持|同一試行は一回。新規の同場面 A は拒否。別場面は独立|2 秒、対象変更、静止、送信失敗で試行失効|main は仮だけ撤去。確定返事喪失にも同じ request で end、本人の返却確認まで再利用せず、遅着で開始しない|
|B の入力／変換|窓内で欄・controller・世代別の印。許可は共有|別欄・再編集の印を古い終了で消さない|仮想行離脱も dirty なら参加者へ。変換中の blur で先に確定しない|全印・列が空なら quiet。未変更のまま実際に欄が外れた時も変換印を外す。打てる欄がなければ end、残れば次の seal に応答|
|Enter・blur・取消|同じ保存へ合流。main は実書込を別に数える|Escape 中の先行書込と元値への戻しまで保持|未取消失敗は再試行／明示破棄まで B。取消は DB 復元成功とみなさない|同じ取消世代の save と G の同じ世代の全保存印の遅い方。先行／戻し失敗でも取消分の印は外し、再試行を新設しない|
|生成・再生成・提供文|面の試行から session へ A を一回移す|開始拒否・例外は移譲の有無で解放。中止→部分差分、error、採否待ちは保持|面離脱は旧処理を無効化。適用不明の既存離脱例外を維持|本人の reset と同期編集・専用反映終了後に end。中止要求だけで解かない。通信の done/error・監査終端は既存経路|
|保留提案・再提示|同じ提案につき一つの解消待ち|拒否時に main で待ちと変更番号を同時登録。quiet／end／保存終端で wake|直前解消は check で回収。通知欠落は再表示・復帰で再照合。旧提案は失効|自分の試行終了では起こさない。拒否時の即時再帰なし。成功・交替・離脱で待ちと購読を撤去。本文保存を勝手に再発行しない|
|通常 close・本体終了・作品切替|各窓は既存の静止へ。新規を閉じ、既発行保存と再試行は妨げない|二重 close は合流。切替中の新窓も受付不可|未取消失敗は窓を残す。戻るなら同じ B、書出しだけでも保持。切替期限は切替拒否|再試行成功なら通常解消。明示破棄終了は trusted な pagehide（persisted=false）で自窓が破棄、main は closed で回収。閉鎖取消なら保持し受付を戻す|
|再読込・移動|main が主枠の別文書への did-start-navigation で受付停止・旧試行無効|同一文書移動と子枠は除外。未保存時は beforeunload も拒否|中断・拒否は旧文書を確認し保持。開始通知だけで解かない|主文書交替確定（did-navigate）で旧世代回収、新世代は再取得。旧ページ復帰も再検証前に打たせない|
|クラッシュ・強制終了|main が closed / destroyed / render-process-gone を監視|旧 O だけ一度失効。同名の新窓を消さない|メモリの未保存分は復元不能。破棄承認・保存成功に数えない|入力中は撤去。下記の実保存だけ別管理し、終端後に現版を再確認|
|固まり・返事なし|main が unresponsive または照会期限で「不明」に移す|入力中の表示と仮待ちは外すが K の再許可は禁止。延命通知で解除しない|responsive 後に同世代で再照合。応答だけでは未保存を消さない|正常返却か、利用者が終了を選び実退場後に回収。タイマーだけで生きた窓の入力権を他へ渡さない|
|Native に渡した保存|main が受付時に K と実処理を記録。`tree_node_patch` のビート更新、`save_scene_body_bundle`、`agent_apply_prose_stage` / `agent_revert_prose_stage`|窓の終了・早い end と独立。旧文書からの遅延受付は拒否|画面側の timeout・通信拒否は DB 終端でない。未決なら当回拒否|実処理の完了／確定失敗で減算。不明なら再読・照合できるまで隔離。全終了時は監視・待ち・タイマーも破棄。再起動は表なし、DB から開始|

【確】`latestValueDraftController.ts:69–127`、G `Q:40–58,84–89`、`sceneBodyBundleApi.ts:52–86`、`inlineAiStore.ts:130–164`、`D:502–530,565–583`（基点の reset は編集より先）、`pendingGuard.ts:55–63`、`inlineAiStreaming.ts:185–306,325–404`。`exportRecoveryDrafts.ts:19–34` はその窓が集めたものだけ。

【読】保存は main の受付で仮計上し、発行前の拒否か Native の実決着で外す。DB 読取を待つ間に保存が完了した場合も取りこぼさないよう、受付・終端で変更番号を進め、版確認をやり直す。実決着と確認できない拒否を空き扱いしない。表の行は所有・試行・待ち・実処理が全てなくなれば削除する。

【読】登録・監視は窓生成時から。開いた作品の交替前に main が新規受付を閉じ、旧世代の全待ちを失効。切替失敗なら同じ束縛の生存窓だけ再開する。通常の終了要求で無応答やハンドラ未登録を保存成功扱いしない。静止で end が拒否されたら窓側に残し、解除時に再送、実退場なら main が代行。世代交替で監視・購読・期限を片付ける。

【読】復帰時は main が保留中の B に新しい回の seal を送り直し、busy なら元の保護、返却なら解除。A は同じ session の決着か退場まで保護する。窓側は未確認の end を復帰・次回操作時にも再送。固まり検出は自動破棄の根拠ではない。操作の待ち時間を有限にすることと、書きかけの保護期間は分ける。

**【読】② 応答のない窓をどうしますか。** 推奨は「待つ」が既定。編集中の窓を自動では閉じず、利用者が閉じようとした時に、アプリ側で危険を示し「それでも閉じる」を選んだ時だけ強制終了する。別案の「待つだけ」なら復帰しない限りその場面が止まる。「時間で自動解除」は復帰した下書きと衝突するため勧めない。本体を先に閉じても別窓の保存成功とはしない。

## 6. 画面の文

- 【確】P:316「この場面の AI 編集が終わってから、もう一度ビートを編集してください。」／“Finish AI editing in this scene, then try editing the beat again.”
- 【確】P:317、F `src/locales/ja.json:4398`、F `src/locales/en.json:4406`「グリッドのビート編集が終わっていません。保存または取り消しが完了してから、もう一度 AI をお試しください。」／“A beat edit is pending in the grid. Once saving or cancellation finishes, try AI again.”
- 【読】承認済みの前者は AI 先で入力を断った窓に、後者は Grid 先で AI を断った本体にそのまま使える。窓の位置を決めつけていない。待っているだけ・相手不明を「編集中」と断定しない。マトリクス先をグリッドとも言わない。保留提案の再検査ごとには表示しない。

**【読】③ 次の追加案を使いますか（いずれも未承認）。** 推奨は下記の区別。2 件だけなら Matrix・応答なし・未準備を正しく案内できず、その部分は実装を保留する。既存の保存失敗・版競合・再試行の案内は流用する。

|場面|日本語案|英語案|
|---|---|---|
|開く前|入力の準備中です。欄が開いてから入力してください。|Please wait for the field to open before typing.|
|Matrix 先|マトリクスでビートの編集を終えてから、もう一度 AI をお試しください。|Finish editing the beat in the matrix, then try AI again.|
|確認不能|編集の状態を確認できません。ほかのウィンドウを確認してから、もう一度お試しください。|Couldn’t check the edit status. Check the other windows and try again.|
|終了確認|このウィンドウを閉じると、保存していない変更が失われることがあります。〔待つ／それでも閉じる〕|Closing this window may lose unsaved changes. [Wait / Close anyway]|

## 7. 範囲と後続の穴

【確】別窓は `EditorWorkspaceController.tsx:24–39` → `EditorWorkspaceShell.tsx:231–235` → `LayoutShell.tsx:278–301` → `SlotView.tsx:12–29` → `panelComponents.tsx:172–191`。`editor` 自体は対象外。以下は全 17 種。**【読】同じ保存対象の作者稿**と、別の欄・既存 editor への操作を分ける。

|panel|【確】入力・経路|【読】H2 との関係|
|---|---|---|
|grid|F `GridSceneCard.tsx:79–90,199–238`、F `GridCardBody.tsx:402–412,475–510`。配置済みは編集対象外|同じ場面の未配置ビート追加・編集が対象。題・あらすじは別|
|matrix|`MatrixTable.tsx:193–208,224–229,448–455,504–511,599–606` → `menu/BeatPopover.tsx:23–59,72–80` → `MatrixPanel.tsx:278–280` → `addUnplacedBeatFromGrid.ts:57–76`|行見出し・セルから追加。Enter 前は局所値だけ、外クリック／Esc で閉じる。確定後に初めて同じ列。**同窓でも F の印では不足**|
|codex|`CodexManagementPanel.tsx:521–524,638–660,1108–1117,1191–1206`、`DetailsTab.tsx:604–614,1240–1258`|項目本体・時点別本文。幅 1200 以上等の条件で中央と同じ EditorPane 自体が載り、別窓も AI 側になり得る|
|snippets、chronicle|`SnippetPanel.tsx:666` → `SnippetDetailContent.tsx:651–686,838–905`、`ChronicleInspector.tsx:820` → `ChronicleDetailField.tsx:345–366,494–531,598–606`|断片本文・出来事詳細も本人の稿。中央の同じ文書と重なり得る。場面ビート用の K で止めない|
|scenes、map、timeline|`TreeNodeItem.tsx:327–350`、`VirtualTree.tsx:190`、`SceneNode.tsx:420–433,563–585`、`TimelineInspector.tsx:37–43,91–106`|題・あらすじ・作中時間等。静止対象でも本文や未配置ビートではない|
|codex-quick、command-center-results、chat-history、attribution、writing-stats|`SceneContextPanel.tsx:53–64` → `CodexQuickSection.tsx:72–80`、`CommandCenterResultsPanel.tsx:22–40`、`ChatHistoryPanel.tsx:99–110`、`AttributionReport.tsx:81–101`、`WritingStatsPanel.tsx:50–75`|参照・検索・移動・集計。独立した同じ本文の入力欄ではない|
|chat、kouetsu、foreshadow、trash-bin|`editorStore.ts:76–86`、`triage/issueActions.ts:163–180`、`foreshadowStore.ts:1070–1135`、`pickupHandlers.ts:112–131`|会話・校閲・伏線・復元。挿入等は実 editor を要する。別窓の同じ作者下書きではない。別の DB 更新まで安全とは言わない|

**【読】④ マトリクスも一緒に守りますか。** 推奨は含める。初めから入っている候補だけなら未変更。書き始めたら欄の外を押しても捨てず、Enter で保存、Esc で取消。決めるまで窓を閉じたり作品を切り替えたりできない場面が増える。グリッドだけなら今の操作は変わらないが、マトリクスから同じ競合を起こせる。

【読】Matrix は行番号ではなく開いた場面と新しいビート ID を固定。候補だけでも確定操作時に印を取る。確定前は無断で保存せず、未確定・失敗を欄より長く保持して再表示できるようにする。確定済み操作の失敗だけ同じ ID で再試行。静止時の拒否増は P:205 の Grid の条件と区別して承認を求める。

### 後続へ渡す条件【読】（単位名は P:205–214）

- U1a-2：AI 先の入力抑止を開く前・読込後・開いた欄・書込みで。【確】`inlineAiPeerGuard.ts:53–77` は今は複数面か専用提案だけ。【読】`editorDocumentRegistry.ts:8–43` に頼り切らず、Linear は F `LinearSceneBlock.tsx:356–363` の実キーで判定。G の印のキーは窓内用で別窓比較に使わない。AI の判定を場面 ID だけの `isGridBeatMutationRunning` に戻さない。
- U1b：本体の未配置欄・並替え・変換・生成の保護は必要。場面の中央エディタ自体は外せないが Grid/Matrix の書込みとは重なる。`generateBeatsFromSynopsis.ts:82–106,126–146` の生成先着・無期限待ち（P:38）は本案で直らない。AI 所有中の一律拒否で既に受けた保存を壊さない。
- U2・U3：保存前倒し、dirty、文書別の列、版の引渡しは他窓の静止ではない。将来増える AI 用の前倒し・比較準備にも probe、実際の開始には A が必要。作者の通常の保存や静止のための保存をこれで止めない。
- U3.1・U4 は通常・再送の直前も失効を確認。U3.2・U5 は提案再提示・比較採用・反映／破棄の返事、U6 は Linear の面再利用、U7 は終了・切替・復旧を実窓で再検査。専用の保存前に行う照会は G `S:473–484` も対象。別窓で見送った時も G の置換基準を使い、地元の印だけで即座に再試行せず、別窓の解消も待つ。
- 【確】`centerBodyClaims.ts:14–29,43–79` は窓別の Map、`documentKey.ts:56–69` は種別・Phase を区別。`document/saveEditorDocument.ts:247–344` は各本文に保存する。【読】Codex・断片・年表は U2～U5 で別窓の保存を見落とし得る。中央と詳細の引渡し・時点・継承元まで別設計とし、今回で解決済みにしない。
- 【確】`addUnplacedBeatFromGrid.ts:29–47,76–124`、`editUnplacedBeatFromGrid.ts:47–60,74–122` は版を取り直しても既読の配列を再利用。`sceneVersionHandoff.ts:31–50,56–80` は窓内。`sceneBodySaveRetry.ts:77–116` は本文とビートの両一致が再試行条件。
- 【読】したがって**許可返却は版の引渡しではない**。各窓で入力基点の確定済み配列・対象 ID を保持し、開く時と書込直前に既存読取で照合。古い配列に新しい版だけ付けて書かない。自窓の成功時だけ対応する基点を進める。差異時は下書きを保持し競合扱い。AI 取得時も読込版の差を検出し、clean は再読後に新規要求、dirty は既存の競合表示へ。採否後の再保存・再読結果まで照合する。

## 8. 分割と受入れ

【読】上から 1 単位 1 PR。行数は本番の追加＋削除（型・日英込み、試験除外）。新規ファイル名は仮。W0 の再現を先行し、各実装 PR で失敗例→成功を確認。W1–2 は同窓対策。別窓の新経路は W13 まで製品の呼出しに接続せず、片方向だけを出さない。150 行を超えそうなら接続前に再分割する。

|順|行|主に触るファイル|その単位の合格条件【読】|
|---|---:|---|---|
|W0 観測|0|新 `electron/scripts/h2-panel-window.mjs`、`gridBeatAdmission.browser.test.tsx`|G の同窓対照と別窓の両順、Matrix 確定前の漏れを固定。実経路が違えば再設計|
|W1 U1a-2|75|`GridSceneCard.tsx`、`GridCardBody.tsx`、`inlineAiPeerGuard.ts`、`LinearSceneBlock.tsx`、日英|同窓の AI 先で読込・既存欄・変換からの変更 0、別場面可。G 逆順維持|
|W2 Matrix|115|`MatrixTable.tsx`、`BeatPopover.tsx`、`MatrixPanel.tsx`、Q、`addUnplacedBeatFromGrid.ts`|行／セル、並替え、IME、外クリック、失敗・二重 Enter・取消、静止時に誤保存／消失 0|
|W3 通信型|100|`ipcContract.ts`、新 `sceneEditWire.ts`、`events.ts`、`profileEgress.ts`|余分なキー・偽通知・全窓送信を拒否。未配線は許可を返さない|
|W4 判定表|130|新 `main/sceneEditGate.ts`|同時両順、複数 B、一窓だけ拒否、二重 take、失効・遅着、解消順の全入替えで二重所有 0|
|W5 送信元・所属|110|`ipc.ts`、新 `main/sceneEditHandlers.ts`、`windows.ts`|異なる窓・枠・作品・場面・版、切替中、読取失敗・過大要求を拒否。正規二窓だけ通る|
|W6 実保存|95|`ipc.ts`、新 `main/sceneEditWrites.ts`、`sceneEditGate.ts`|保存到着直後のクラッシュ・破棄・返答消失でも実決着前の開始 0。既存命令の保存結果不変|
|W7 窓の寿命|105|`windows.ts`、`windowChrome.ts`、`panelWorkspaceFollow.ts`、`sceneEditGate.ts`、日英|§5 の監視と回収、終了確認、再読込取消、同名再開、切替拒否、固まり復帰。二重解放 0|
|W8 窓内の通信|115|新 `src/lib/sceneEdit.ts`、`src/lib/tauri.ts`|型付き呼出、購読競合・遅着・期限、静止中の拒否と解除後の end 再処理。待ちによる相互停止 0|
|W9 打鍵の門|115|新 `beat/beatInputPermit.ts`、Q、両 Grid 欄、`BeatPopover.tsx`、`closeUnload.ts`|実 DOM と同時に封鎖。通知と最初の文字の前後、IME、複数欄、未取消失敗の離脱も保持|
|W10a 版|95|`addUnplacedBeatFromGrid.ts`、`editUnplacedBeatFromGrid.ts`、`GridCardBody.tsx`、`MatrixTable.tsx`|旧配列・同じ位置の別 ID の上書き 0。自窓の変更・保存中取消の戻しも壊さない|
|W10b 事前保存の照会|85|`sceneEditGate.ts`、`sceneEdit.ts`、S、`prepareSplitInlineAi.ts`|入力済みなら前倒し 0。準備中の先着でも欄を閉じず、既存の保存は続行。照会だけでは AI 開始不可|
|W11 AI 開始|120|D、`prepareSplitInlineAi.ts`、`useLinearInlineAi.ts`、新 `inlineAi/sceneAiPermit.ts`|両 start、中央・Linear、分割、再生成、旧選択と面交替。許可失敗で送信・挿入・所有・保存取消 0|
|W12 提示と解放|115|S、`EditorPane.tsx`、`useEditorPaneInlineAi.ts`、`sceneAiPermit.ts`|拒否時に比較・保留提案を保持、解消で 1 回。再入・中止・error・採否・離脱とも該当 session だけ解放|
|W13 両端接続|85|`ipc.ts`、`sceneEdit.ts`、`sceneAiPermit.ts`、`beatInputPermit.ts`、`LinearSceneBlock.tsx`、`src/locales/{ja,en}.json`|両端同時に有効化。版差時の再読／競合表示、承認文、起動予算。未対応シェル不変|
|W14 結合|0|W0 と `gridBeatEditorPane.browser.test.tsx`、新 `sceneEditGate.test.ts`|下記の実窓、故障注入、H2 後続でも使える再現手順・独立受入れ|

【確】G `gridBeatAdmission.test.ts:24–71`、G `gridBeatAdmission.browser.test.tsx:734–792,839–875`、G `gridBeatEditorPane.browser.test.tsx:488–536` は元の世代・置換基準の試験。【読】W12・W14 では別窓の解消と交替の順も入れ替え、旧完了から新しい提案を消す・古い座標で差し込む・別作品を起こす回数が 0 であること。

- 【読】実物：隔離した合成作品、外部送信なしの固定応答で Electron 本体の各パネル見出しを右クリックして別窓を開く。`panel-ctx-open-window-grid`／`panel-ctx-open-window-matrix`（`PanelChromeMenu.tsx:110–117`）。別 WebContents と実 preload を確認。本体と別窓で同じ場面 X、対照に Y。本体にも欄を残して Grid と Matrix を切り離した三窓も試す。`renderer-isolation-probe-main.mjs:207,237–238` は実窓生成の参考だけ。
- 【読】中央と Linear で通常／再生成、中央は A/B 採用・提案も。最初のキー・貼付・実 IME 変換・blur 保存・失敗・戻しと許可返事を前後させる。窓移動の blur で先に保存され得るため、保存の実返事を保留した組も作る。入力先なら AI 開始 0、AI 先なら入力受理 0、各解除後は再操作可。採否後の再保存・開き直しで作者分は AI なし、採用文・印・版は同窓の同操作と比較。件数だけ記録する。
- 【読】未取消失敗で閉じる→再試行／戻る／明示破棄、再読込の中断と成功、異常終了、無応答→復帰、権限・作品の切替、古い返事、同じ場面 ID の再開。二重所有・別場面の停止・残った印・未採用文の保存は 0。Grid の静止成否・復旧対象は AI なしと一致。通信回数が文字数で増えないこと、欄表示・AI 開始の追加待ちを対照と測る。
- 【読】実窓不可なら別々のモジュール環境＋偽 WebContents 二～三個で実 main 判定と時刻・順序を制御し、別に Chromium で実欄・TipTap と G の試験を回す。実 IPC・OS の変換・終了は代替できず、実窓合格にしない。
- 【確】`scripts/check-performance-budgets.mjs:16–17,60,106,196–206,317–342`、`package.json:37,47`。**【読】依頼値は master gzip 残 2,258 B、U1a-1 後約 1,566 B（今回の実測ではない）。** G での残量は未確認。 main は別、Grid・Matrix は lazy（`panelComponents.tsx:125–139`）。Q と D は初期側として扱い、通信本体は初回操作時に動的 import、同期の印だけ残す。型は type import。日英・共有 chunk の移動も数える。
- 【読】初期 gzip 増分の配分目標は W1–2 に 250 B、W3–8 に 100 B、W9–10 に 200 B、W11–13 に 550 B、合計 1,100 B 以内（依頼値なら残り約 466 B）。各候補で同条件の `ci:build:desktop` → `perf:budget` の raw/gzip・遅延対象を比較。超過時は遅延読込・重複除去か再分割、収まらなければ停止。上限を上げない。

## 9. 残る制限と未確認

- 【読】これは同一 Electron main 内の先着対策。U2 以降の作者本文の保存保証、他プロセス・外部編集、作者同士の同時編集の統合、異常終了後の下書き復元を代替しない。AI のない場合にも残る問題と分ける。
- 【未】実窓の操作、OS ごとの変換終了順・非取消 input・再読込の終端、制限中の固定読取、他窓の版通知の網羅性、実行時間、行数と初期容量は未検証。試験・起動・build は未実行。取りこぼし、版を安全に照合できない場合、閉鎖・静止の既存条件を無断で変える必要があれば停止。
- **【読】⑤ 今回どこまで守りますか。** 推奨は「場面のビートを両方の窓で守り、項目・断片・年表は別に設計」。全部同時なら、どの本文を誰が保存してから渡すかも決め直すため上記見積りでは収まらない。通信を増やさないなら§2 の手動回避だけで、別窓保護済みとは言えない。
- 【読】P:261 の従来の総量・通知追加の停止線を超える**別枠案**。画面から届く申告を信用せず、偽の申告で止まった時は確認して閉じる範囲でよいかも伺う。画面そのものが不正に書き換えられても保存を守るなら、書込み口まで変更する別設計が必要。`policies/quality/iron-laws.md:59–96` に従い、対象・必須防御・対象外・受入れ、費用と文言の確認前は実装を `[precheck]` で止める。
