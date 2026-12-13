# H2 計画：作者の未保存分を誰が保存するか
**結論【確 U0】**　Codex の広い中央（パレットの `sceneBeat` 含む）・場面単面・Linear で作者の未保存分が消えた。喪失した実入口 12 件に共通するのは AI 所有開始での予約取消。最後は作品切替の境界呼出（⑦）。同一文書の左右表示は製品の再現に使わない。
- 条件付き推奨 A＋：最新稿の確定後だけ本文を AI に渡す。列は変えず、所有前と採否後を別々に M と比較（④）。帯の手動レビューを維持し、静止拒否は増やさない。**① E36・④ E16/28 の停止事項は合計外。実装には進めない。** 【読】M から 11 単位（本番 9、加除 760–1000 行）、pi 19–30 回。U0 実施済み（④）。版より修正を優先する提案と確認事項は⑦。

**根拠の凡例（表も同じ）**　【確】確認済み（コード・試験の記述／過去報告の観測。今回の再実行ではない）、【読】読み（未再現。提案・見積り・将来の受入れもこちら）、【未】未確認。行番号は版ごとに記載。
- 【確 U0】観察枝（基点 `c9b7e14ef`）の `features/codex/h2Observation.browser.test.tsx`（以下 O試）:490–525,528–558,571–633 と同枝 `PI_REPORT.md`「観察結果」表の S 番号。X＝作者入力、Y＝未採用文、控＝R、書＝書出し対象、候＝base 付き復元候補。t1＝所有開始直後、t2＝旧欄/投影離脱直後、t3＝静止成功後の一括消去直後。
- 【確】M＝前回の調査開始時の origin/master `b92460dfe`（今回も計画書以外の追跡内容は同じ）、T＝旧枝 `3f04b4104`（T0＝その祖先、527 `93576c40b`）、V＝v2.0.10 `eeaf8b14f`。以下 **版を省いた印は M**。パスは原則 `src/`、editor は `features/editor/`（AI はその `inlineAi/`）、一意なファイル名は親を省略。試験 F＝`features/codex/retainedEditorDraft.browser.test.tsx`。静止＝strict quiescence、控え R＝`retainedRecoveryDrafts`、面＝1 編集欄、投影＝今その面に読み込んだ対象。着手後の origin/master の既調査点は `d0843127c`、U0 基点は `c9b7e14ef`。後者と M の差に `treeStore.ts`、`phaseProjection.ts` 等あり。`features/editor/`、AS、`phaseStore.ts` に差分なし。行は M で取り、取込みなし。
## ① 根本原因
**【読】破れは、未確定の作者の最新世代を保存する仕事を、保存確定・同じ稿への引継ぎ・本人の破棄のどれもないまま、AI の非 idle 化だけで取り消せること。** dirty と予約は別。面がある間は本文が残り、消えるのはまず予約。後の `onUpdate` は必ずしも来ず、面の登録も外れると R が唯一の写しになる。R の一括消去は最後の引き金であって、そこで稿を推定し直すのは遅い。
### 予約と控えの流れ
【確】M の `src`（試験を除く）で `useAutoSave\(|createAutoSave\(|onRetire|\.retire\(`、`schedule|cancel|pause|resume|flush` と alias/ref、`retainEditorRecoveryDraft\(`、AI の `startGeneration|reset|showProvidedText` を逆引き。R を作る面は下の 2 種だけ。AS＝`hooks/useAutoSave.ts`、S＝`useEditorPaneSave.ts`、L＝`LinearSceneBlock.tsx`、DIF＝`useInlineAiDiff.ts`、REG＝`editorSaveRegistry.ts`、LOAD＝`useEditorPaneDocumentLoad.ts`。全行【確】、末列の帰結の推定は【読】。

|対象|呼出点（行）、失う／失わない条件|
|---|---|
|共通|AS:697–729,741–802,851–868。`schedule` は lease 等で false、通常 pending。`pause` は timer だけ止める。`resume` は pending があれば再武装。`cancel` は timer・pending・failed・隔離・許可を落とす（in-flight は止めない）。`flush` は実行中を待ち、停止/隔離＋仕事なら拒否、仕事なしなら **dirty を見ず成功**。|
|退役|S:559–567 / L:533–540 → AS:884–917 で onRetire（保存セッションの境界固定）→退役登録→flush。成功で finalize、失敗で保持。AS:193–310,394–448 は全件/種別/対象/退役 flush、全体・文書破棄 cancel、復元時の旧面 pause/cancel。`hasRetiringSave` (127–134) と未解決判定 (330–348,378–385,811–822) は別。|
|中央 schedule|`useEditorPaneTipTap.ts:269–335`（docChanged、書込可、非 rollback・所有 AI 外、staged 確定は別）、`useEditorPaneLiveSync.ts:185–189,248–280`（mirror/未配置ビート）、S:614,638,757,910,1132（事前保存、戻す、同一文書の複数面用の失敗対策、peer 採用、保持。到達性は c2）。通常入力は戻り値未確認、復元は成立してから旧 R を外す。|
|中央 cancel / pause|`EditorPane.tsx:1308,1318–1320` → `useEditorPaneInlineAi.ts:109–123`（所有者の非 idle で cancel）、帯は pause/resume。S:903（保存済み peer）、1001–1006（明示破棄で dirty も解除）、1172–1174（再読込）、LOAD:297–308,325–328,355–369（外部 reload は流さず取消、文書/同文書再投影は flush 後に取消）。|
|中央 flush|`EditorPane.tsx:1065–1096` 手動、`useEditorPaneTitle.ts:107` 題名保存時、LOAD 上記、S:606–618 条件付き handler。REG:468–521,563–570 → S:604–608 通常の外部 `saveScene` 等は dirty なら直接 saveFn。`post-effect/api.ts:44–51` も同じ。成功後も debounce（遅延保存予約）が残り得る（②1）。AI 所有中は S:299–309 で拒否。`TabBar.tsx:745`、`moveTabAfterSave.ts:59–65`、`ChatPanel.tsx:193–215` 等で救える場合あり。**自動的に全離脱で呼ばれない**。|
|Grid の未配置ビート|`features/grid/GridSceneCard.tsx:78–88,160–203,220–235,445–453`（追加）、`GridCardBody.tsx:401–412,430–478,490–505,549–553`（編集）。読込→局所下書き→確定/静止で保存。本文 AS と別で、`beat/addUnplacedBeatFromGrid.ts:76–80`、`editUnplacedBeatFromGrid.ts:74–79` のロック検査は保存時の非同期読込**後**。|
|中央と詳細の引渡し|LOAD:213 → `useCenterBodyPaneClaims.ts:51–73,101–126`。面が外れると登録済みの対象 AS を流し、失敗でも claim は解除する。再読込時は詳細の登録・退役保存も待つ。`useCenterBodyHandoff.ts:144` も entity flush。`previousSceneSave.ts:60–93` は退役書込みの完了待ち。いずれも無主の R から予約を作らない。|
|Linear|L:543–565,598–649,713–735（帯 pause/resume、保持、入力、未配置ビート）、829（所有 AI で cancel）、868–894（通常の直接 handler・layout cleanup の R、base なし）、974–994（破棄・dirty 解除）、554,1156,1301–1308（再読込）。L:410–420 も AI 中は保存拒否。`useLinearInlineAi.ts:90–108,199–222,236–254` で投影変更・旧所有・離脱時に rollback。|
|別の AS|残る 9 個は詳細等。`CodexDetailContent.tsx:844–986,1128–1237,1276–78,1577–98`、`DetailsTab.tsx:554–665,887–925,999–1030`、`useDetailValueSave.tsx:154–307`、`SnippetDetailContent.tsx:476,594,651,818–844,911–913,1024–27,1191`、`ChronicleInspector.tsx:249–311`、`ChronicleDetailField.tsx:345–374,434–487,549`、`{codex,phase,snippet}DraftRestore.ts:132–133/138–180/116–128`。各自の予約・停止・破棄であり本文 R の作成者でも引受先でもない。|
### 無主になる分岐（同じ版・本文・出典 mark を保持する仕事で判定する）
- **(a) 所有中に外れる。**【確】DIF:244–345,674–784 の start はストリーム（挿入/replace）、提供済み文（A/B・agent）共通の非 idle 入口。上記 effect が走った時点で pending/failed が消える。`editorEventPolicy.ts:13–42` は所有中の更新を捨てる。S:621–633,920–950,979–990 は dirty で生きた editor なら R を採り登録を外す。採取時点でも所有中なら base なし。`EditorPane.tsx:620,853–864` の後続 cleanup の巻戻しより先に採り得る。【確 T0】F:1055–1111 は帯あり・混在・二択なし・静止成功→掃除の直接呼び。【確 T】F:1592–1643 は帯なし含む混在（T の静止結果は別）。【確 U0】O試:635–669 S1（帯なし/あり/Phase）は差分中に幅 1400→1199→1400、S2 は広いまま B へ。t2 は控・書に X＋Y、S1 再表示で二択なし、S2 は⑤。【読】生成中・部分中止後・error のままも同じ。最初の chunk がなくてもよい。外れた時に書き出し画面へ自動遷移はしない。
- **(b) idle に戻っても仕事なし。**【確】DIF:210–214,428–466,561–626。初回前の中止→却下（⑥）、空応答、無生成の error を閉じると、範囲なし/空で装飾更新だけになり得る。`onUpdate` に必要な実変更がない。【確 T】F:1375–1431 `rejectBeforeFirstChunk`/P0-1 は dirty・予約なし→同一面 A→B→A。【確 U0】O試:671–712 S3 は初回応答前に中止→却下しても予約は戻らず B→A で二択、未選択のまま t3 で候補も消失。直 reject 対照と却下後の所在は同じ。【読】binding が残れば base が付き得るが「保存済みを開く」は旧稿を保存しない。
- **(c1) 採用・却下・再生成。**【確】DIF:480–555,561–667 は reset 後の実変更（採用の元文削除/出典付与、却下の生成範囲削除）が通れば通常再予約。空範囲、印なし、投影失効、`rollbackInlineAiSession` (115–166、preventUpdate)、hidden 拒否・書込失効 (408–466) では保証なし。retry は reject→50 ms 後に再生成、間に中止/変更もある。`inlineAiDrift.ts:6–16,45–69` は不一致時に両文を残し、一意なら印を付ける。【読】変更なしは (b)、出直せばまた (a)、印が付けば逆に却下した文ごと保存し得る。全文選択 replace は⑤。cancel 前に idle に戻っただけなら既存の仕事が残る場合もある。
- **(c2) 到達できる入口と既存の防御。**【確】DIF:320–345,781–828 は同じ DB tree 本文の複数面でなければ既存の分割準備を通らない。通常の場面・Linear・Codex 中央にもこの直行経路がある。【確 U0】O試:714–778 S5 で slash 続き・既定キー→▶・パレット `sceneBeat`→▶ は喪失、slash `sceneBeat` は構造挿入・送信 0・予約維持。S6 は比較 2 送信中も予約あり、候補選択で取消・喪失。【読】他の未確定稿も (a)(b) の候補。詳細・file は⑥。
  - 【確】**実画面**：別文書の左右表示、タブ替え、面間移動。`TabContextMenu.tsx:88–102,232–274` → `moveTabAfterSave.ts:39–65,78–120,140–148` → `tabStore.ts:638–713`。移動可かつ未保存なら対象の予約を流し、まだ dirty の面があれば `saveScene` 後に再確認。失敗は通知し移さず、待ち中に元のタブがなくなれば移さない。成功は複製でなく移動。
  - 【確】**同一文書二面は製品では不可**（問 135、`docs/plans/prose-apply-atomic-draft.md:185`）。`tabGroupInvariant.ts:31–92`、`tabStore.ts:312–329,934` が重複を除き、`tree/SceneEditor.tsx:419–427,474–477,541–544` も重複側を空枠にする。`prepareSplitInlineAi.ts:40–47,97–152` の防御は維持。`prepareSplitInlineAi.test.ts:58–75,192–216` は editor を直接登録する合成試験に限る。
  - 【確】**slash で直接 `sceneBeat`**：中央 `EditorPane.tsx:1357–1367`、Linear `useLinearInlineAi.ts:185–198` は構造挿入して return。生成・比較なし。【確】**パレットで `sceneBeat` を選択**：中央の通常送信と Linear の引数画面からは `generate`。中央の A/B は比較実行で送信、候補採用で差分開始。本文生成許可等が条件（⑥）。命令名で対象外にしない。
  - 【確】`useEditorPaneInlineAi.ts:73–108`、`useAgentProseStaging.ts:301–338,401–476,501–519`。Electron の DB 場面は ports（専用の保存・再読込口）あり。未保存なら事前保存、`captureStagedBase` 付きの提案は専用適用、連鎖にも保存あり。ports なしの単面は pending を先に外し plain（専用適用なし）表示。比較採用も plain。**比較と agent は別入口**。`features/agent-writes/autoApplyProse.ts:176–183,208–225` の直接保存→版違いの帯→`features/concurrency/externalWriteFeed.ts:394–420` の未適用提案の enqueue に対し、`useAgentProseStaging.ts:332–338` は帯中も dirty は数え、残予約を数えない。
  - 【確】**保存からの再入**：提案の手動反映→Undo→次の保存で、提案を `proposed` に戻して再提示を求め得る（③）。【読】自動保存前に別の AI を押すと、前倒し保存自身がこの入口になる。
- **(c3) 表示中の変更。**【確】`InlineAIDiffPlugin.ts:129–158` は生成/差分/error の所有面で通常打鍵・paste を止めるが、非 staged では `addToHistory:false`（履歴外）**だけ**で本文挿入を通す（`InlineAIDiffPlugin.test.ts:209–218`）。`reorder/ParagraphReorderExtension.ts:175,213,224,262`、`reorderHistorySession.ts:59,113`、`inlineAiPeerGuard.ts:21–50,53–65` は peer と所有面が別。未配置ビートは中央と Linear の条件も違う（上表）。【読】並べ替え等が通れば予約だけでなく dirty すら立たず R なしにもなる。中央のビート等が途中で再予約しても次の status 変更で再取消の余地。開始前保存だけでは覆えない。【未】表示中の実操作別の通過は U0 対象外。
- **(c4) 実行中・競合。**【確】AS:518–587,596–668。延期は通常 pending に戻るが cancelEpoch を跨げば戻らず、隔離/失敗は仕事を持つ。S:397–426,539–547、`document/mutationGate.ts:118–141`、L:500–527、`document/editorSaveResult.ts:17` は最新世代の確定時だけ dirty/R を解く。【読】旧世代の書込中に追加入力→cancel→旧成功だけでは最新稿は無主。反対にその稿が確定すれば消失なし。`documentWriteNotification.ts:25–41` は dirty/AI なら競合、clean なら再読込。帯の pause 自体は原因でなく、仕事があれば退役後も拒否（H1）、取消後なら止める仕事なし。外部ファイルの書戻しも R の再予約ではない。【確 U0】S1-banner は取消後の模擬外部更新（保存中ではない）。S7 の設定保存拒否は⑤。
- **(c5) AI 外で同じ終状態になり得る境界。**【確】LOAD:306–308,355–369,599,744–758,762–837、S:637–641,928–976、L:1150–1171,1292–1308。再読込中断、失敗復帰/単なる依存変更の重複 R、`schedule=false` のまま dirty、未確定結果の後続なしも区別。明示破棄や保存済みの重複は作者の唯一の未保存稿とは限らない。【読】再読込失敗時に旧 binding/面を失うケース、lease と入力の隙間、直接保存と未解決の R の共存は独立の候補。**【未】** 実到達・唯一の写しかは U0 で網羅せず。AI のない同型喪失を検出しても今回の入口対策で直ったとしない。
- 【確】並べ替えの overlay は `EditorPane.tsx:819–822` で entry では停止。`beat/insertBeatStream.ts:104–105,157` は所有者も検査し、実際の追記は所有中なら拒否、挿入時は専用の印も付ける（:154–159,192–201）。対して `inlineAiPeerGuard.ts:53–77` の未配置ビート停止は同じ key かつ同一文書の複数面（合成）または staged（専用の提案差分）の時だけ。`inlineAiStore.ts:121` は `editorDocumentRegistry.ts:8–43` に依存し、`EditorPane.tsx:685–704` は tree を登録するが L:1069 は別の registry。中央 `useEditorPaneLiveSync.ts:248–280` は変更で予約、L:713–735 は AI 中なら予約しない。【読】U1（前段 U1a＝Grid、後段 U1b＝所有面全体）は `isEditorBusyWithInlineAi` と `blockUnplacedBeatEditing` を活用。未配置ビートの生成が先なら本文 AI を始めず、無期限待ち/結果喪失なら停止。
- **E36 で停止。**【確】あらすじ→未配置ビートの `isGenerating` は `BeatsHeader.tsx:74,87–97,144` の局所値。`beat/generateBeatsFromSynopsis.ts:82–106` は `beginBeatStream` 未登録、同 `beat/generateBeatsFromSynopsis.ts:126–146` は結果追加前に解除を待つ。パネル離脱による取消なし。`inlineAiPeerGuard.ts:69–77` は期限なし。【読】読込中にパネルを閉じ（`LinearEditorView.tsx:430–433,594–613`）、同場面で本文 AI を開始→生成完了。単面のロック拡大で M にはない待ちが生じる。待ちを外すだけでは `unplacedBeatsStore.ts:117–126` が追加を拒む。`insertBeatStream.ts:10–30` は editor 別で再装着も覆えない。**停止事項（合計外）**：先着の印は足さない。M と同じ結果保持を優先し、必要なら scope・場面別にパネル外でも最初の await 前から追加/失敗まで先着を示す別の先行修正を推奨（本番加除 20–35 行、pi 1–2 回、要再承認）。
- 【確 T】F:1281–1300 `生きた差分表示中の面は予約なしでも作品切替の静止を拒む` と 557 報告の本番変更前の観測（`056781fd9`）：広幅のまま lease＋strict を直接開始すると、生きた面の dirty で `unresolved-editor` 1 件、巻戻し後の作者文を書き出せた。T0 F:1100,1106 の `[再現しなかった]` は「離脱後に**拒否する**」という予想が外れた意味で、消失鎖を否定しない。いずれも実切替 UI 通しではない。
### 何が面を外すか・版差
|入口|ガードと実際の境界|
|---|---|
|Codex|【確】`CodexManagementPanel.tsx:634–658,1149–1163,1182–1206` は **コンテナ** 幅 <1200px で無条件に wide を外し、<400px は stack 分岐自体が中央なし。選択なし・centerTab/claimed も外す。`:585,721–727,764,830–863,875–914`（要求、クリック/キー、作成・削除・複製・参照等）→ `codexStore.ts:353–362` は異なる選択に外部競合ガードのみ。別項目は同じ pane で投影/登録を替える（真の unmount 不要）。Phase・時点/nonce も `EditorPane.tsx:501–549,726–743`。|
|枠・親|【確】`layoutStore.ts:648–701,935–948,1602` の editor 閉鎖・preset 等には pending ガード、**ツールの toggle は別分岐**。`CenterContent.tsx:60–82,200`、`AnimatedSlotPanel.tsx:69–110` は非表示と親ごと外れる場合が別（最大化だけで unmount としない）。`workspace/store.ts:188–189` は直接 launcher へ。【読】slot 消滅/移動・親再構築・ロックや scope 切替で面/投影が外れる。全操作が無条件とは言わない。|
|本文・Linear|【確】`tabStore.ts:359,402–422,462–479,540–598,645`、`treeStore.ts:1294,1310`、`ExternalEditConflictBanner.tsx:56,72` にガード。`toggleLinearModeAfterSave.ts:30–62` は分割から入る時には追加保存、単面/戻りは別。`SceneEditor.tsx:229,369–418,469–544` は通常/別文書の分割・phone/zen で投影が変わり、AI 所有側を選ぶ配慮あり。`LinearEditorView.tsx:149–178,507–536` は dirty/競合を仮想行に固定。**スクロールだけで dirty が消えるとは言えない**。【確 U0】O試:798–873 S7 の差分中は単面⇄Linear・タブ替えを AI が拒否、strict 未実行。(b) 後の別タブと切替後 500 ms 待つ両方向は喪失。【読】枠閉鎖・一覧脱落・親破棄も候補。|
|静止成功後|【確】`quiescenceCoordinator.ts:208–239` は AS 等と生きた dirty を検査、REG:335–341 の R 自体は検査しない。`projectStore.ts:389–392`、`workspaceOpenLifecycle.ts:165,406`、`backupRestoreAuthority.ts:137–142` が clear。終了はメモリ寿命。pending のまま直接切り替えるガードは③。【確 U0】S1–3・S5 の生成・S6・上記 S7 と直呼び対照では静止成功直後まで控・書に X があり、t3 で DB・控・書・候とも X なし。|
|公開版|【確 V】`EditorPane.tsx:1848–1852,848–856`、L:614–616,672、DIF:457–496、AS:410–425、`CodexManagementPanel.tsx:637`、REG:64,263–269,302–303、`projectStore.ts:531–532`、`workspace/store.ts:234–237`。取消→dirty 控え→空 flush→静止後消去と幅条件は同じ。base/二択はなく、作業場は native open **前**に消す。【確】M は hook 分離、LOAD:441–445,547–569 の二択、作業場の消去が後段、復元にも clear。【未】V の復元での同じ消去（`src` の同名 clear 呼出は作品/作業場のみ）、両版の実機頻度。【読】新規回帰ではない。|
## ② 方式の比較と推奨
【読】M からの本番加除計、試験別。①の記号を使用。Q＝④の静止の全呼び手。窓＝`scene-writes` 等の待ち中／最後の検査後から破壊的操作までの離脱。**後者は検査を一段ずらしても消えない**（【確】`quiescenceProviders.ts:116–125` は段内並列、`quiescenceCoordinator.ts:208–239`、`workspaceOpenLifecycle.ts:164–199,318–323,406`）。

|案|効く・残る|作者の文・未採用 AI・見える変化|本番目安と主ファイル／文言|Q と窓|
|---|---|---|---|---|
|A 事前保存|全 start で確認すれば (a)(b)(c1–2,4) の**開始前**。途中の変更 c3、既存の無主 c5 は別|作者分だけを先に保存。単なる await、古い入力で送信、再試行の強制、既存混在稿の再予約は不可。保存時間分待つ|約 350–460、AS・S・L・EditorPane・両 AI hook・DIF・比較/提案。既存表示優先|拒否追加なし。開始済みなら保存済み、準備中なら元の予約。c3 と lease 競合に追加条件が必要|
|B (i) idle 再予約|空却下等 (b) の一部だけ。非 idle 離脱 (a)、c1 の曖昧な終了、c3–5 は残る|idle は本文の証明でない。混在稿に書込権を与える。非 idle のまま再予約すると拒否/退役失敗。見た目が同じでも危険|25–55、`useEditorPaneInlineAi.ts`, S, L。追加文なし|Q の途中で schedule 不成立。待ち・最終後とも不可|
|C (ii)(iii) 離脱ガード|選択前に guard、幅縮小を所有解除まで待つと (a) の一部。idle の (b)、他面・投影変更・親撤去は残る|狭いまま広幅、操作不能や toolbar が隠れるリスク。生成文は保存しないが孤立リスクは残る|45–90、`codexStore.ts`, `CodexManagementPanel.tsx`、既存 pending 通知。<400 の stack も同時に遅らせる必要|Q は不変。lease で rollback→idle になれば遅延が解ける。両窓不可|
|D 拒否を作り直す|R になった (a)(b)(c) の後段。R 不採取、混在の識別は解けない|旧稿も新稿も別に保護しない限り、別稿消去・JSON 欠落。混在は復元不可。launcher/復元/各操作に出口が要る|計 480–760 程度、下記。文言/破棄方針の確認が必要になり得る|全 Q に拒否を増やす。段内検査だけでは待ちも最終後も不可。離脱を含む変更受付の封鎖まで必要|
|E 退役時 pause（B′）|既存仕事ありの H1 には有効。消えた (a)(b) を戻せず、同一面交換はそもそも退役しない|停止だけなら混在保存は避けるが解消の出口なし。再開なら混在・競合上書き。D と同じ行き止まり|素案 20–40、AS・S・L、追加文なし。成立させるには引継ぎ 100–170＋D 相当|Q を拒ませる方式。後付け予約は両窓不可|
|F 提案を doc 外に描く|プレビューだけ別表示にすれば (a)(b) と混在自体をなくせる。c5 は独立|予約を消さずに済む。段落境界・縦書き・選択・Undo・出典・時間記録・staged の原子適用まで見直し。表示と採用の不一致リスク|当初 600–1000 以上（比較用の再見積りは報告）、`InlineAIDiffPlugin.ts`, DIF, `stagedProsePreview.ts`, `applyStagedProse.ts`, 中央・Linear・装飾 CSS ほか。新文は必須でない|通常保存が続けば両窓の AI 由来分を防げる。Q の書込禁止条件を分離。A の前提不成立時の再設計候補|

【確】B/E の限界：DIF:130–162 は消さず reset し得る。DIF:505–538,577–600 の reset は実変更**前**、drift なら未採用文が残る。`inlineAiDrift.ts:45–69`。AS:709–729 は単一の paused を帯と共用。**中央は** S:559 で登録した AS の passive cleanup（AS:888–915）が S:920–950 の passive cleanup より前に退役・flush を開始する順。空なら AS:780 で即返り、`.then` の finalize 自体は後続 microtask。**Linear は逆**に L:868–894 の layout cleanup が passive より先。【読】どちらも pause に生成能力はない。onRetire に前倒ししても AS:722 と base なしの出口問題は残る。E は現行のままでは成立しない。
- 【確 T】557 点検 `verdict.json`（tip `3f04b4104`）は REG:384,440、`workspaceOpenLifecycle.ts:476`, `BackupRestoreSection.tsx:102` を不合格とした。【確】M の REG:284–309,344–367、`EditorPane.tsx:347`、LOAD:563–569 は (文書,instance) と生きた稿優先・旧稿維持。【読】D なら少なくとも (1) 読込世代を live/退役/復元/保存完了/個別破棄まで貫通（REG,S,LOAD,L,AS 150–220）、(2) 異世代を両方 export、書出し中の変更を全参加者含め照合、変化時は破棄も再実行もしない（REG,`exportRecoveryDrafts.ts`,`switchBlockedNotice.ts`,`closeUnload.ts` 等 120–200）、(3) launcher と復元元の通知・取消・再試行、他 Q の退路（上記 UI と `LauncherScreen.tsx` 等 110–180）、(4) `quiescenceCoordinator.ts` で待ち後の同時検査と lease 中の引継ぎ保護 100–160。どれかを省くと別の消失か恒久拒否に替わる。JSON 形式変更・新しい破棄は決めない。
### 推奨 A＋：作者の保存後にプレビューを始め、作者の変更を入口で止める
【読】**作者の最新世代が確定してから AI が本文を借り、所有中は確認した編集入口を閉じる**。待つのは AI 開始側。保存・静止側は AI 準備を待たない。B+C でも (b) の離脱直前と c3 が残る。A＋は C の表示変更、D の拒否・識別変更、cleanup での本文加工を要さない。
1. **予約と未確定稿を分ける。**【確】REG:468–495,563–570 → S:604–618。通常の外部直接保存は dirty なら `saveFn`、条件付き `saveDocument` は dirty なら schedule、clean でも単発 flush。前者は予約を残し、S:515–547 自体に dirty 条件はない。L:513–540,868–882 も直接保存。AS:721–729,780–785,800–821 は予約を畳み、pending なら書き、status は失敗と区別しない。
   - 【読】本人の AS で未確定の通常入力だけ `flush({editorStaysOpen:true, canSaveBeforeInlineAi})` を一度早める。実行中は既存 drain の結果だけ待つ（AS:752–769 は次の予約まで取り得る）。停止中は書かない（表示の特例は下記）。失敗・旧 R あり・無予約 dirty は書かず開始しない。別文書に `saveScene(id)` を広げない。ports の既存保存と合流し、同一文書二面の防御（合成）にも二重に flush しない。
   - 【確】S:397–426,498、`document/mutationGate.ts:112–141`、L:441,500–511 は保存した世代の確定を判別できる。一方、保持は S:1097–1132（tree のみ dirty を立てる）、L:548–551（版更新→予約）。**dirty=false＋pending だけでは重複と断定できない**。
   - 【読】**確定済みの通常予約**＝面内で理由と受理通番を記録し、通常入力の予約を直接保存の本文捕捉時に固定、`persisted && committed` と対応し、同じ面・読込・編集世代・確定版・本文・通番で dirty=false、再予約・取消・保持の混在・失敗・実行中なし。この予約に限り、次の条件で本人の timer と pending だけを同期解消（書込み 0、包括 `cancel` 不使用）。
   - 【読】本文所有直前の同期最終条件を G とする。**通常 G**（生成・retry・比較候補の採用・plain）は帯/停止中なら解消も開始も不可。**提案 G**（agent/MCP の専用差分）は同じ場面の帯とそれによる停止だけを除外。帯中は保存済みで予約なし、または上の**確定済みの通常予約**だけを解消した場合に限る。`saveDocument` で流さず、帯・pause を維持。保持・未保存・識別不能な予約や停止理由が不明なものにはこの例外を使わず、仕事を残す。
2. **成功判定は Promise でない。**【確】AS:539–555,621–645 は `SaveDeferredError` を再武装して resolve し得る。S:397–426 と L:500–511 の dirty 解除は世代確定。`documentSaveCoordinator.ts:151–158,276–307` には AS 外の列もある。【読】開始要求で対象面、読み込み（中央は `loadedDocumentKeyRef` のオブジェクト、Linear は `loadGenerationRef`）、投影・scope、編集世代、doc/選択、要求 ID を固定。保存に伴う版進行は許すが、A→B→A、世代変更、失効、IME、検知済みの他の書込・隔離、未完の直接保存なら始めない。帯は②1。**生きた面の同期 dirtyRef=false、同文書の AS と面の保存列に仕事なし、同じ世代の確定**が必要。登録なしや通知の boolean、画面の saving 消滅だけを証明にしない。保存済みで仕事のない通常ケースは待ちも書込みも 0。
3. **入口・所有開始・実送信を分ける。**【確】DIF:308,734 が所有開始の 2 点。`sendWhenFresh.ts:75–108` は context 構築時だけの鮮度。【読】通常・Linear・比較は送信可否を準備前にも検査し、準備後に context 構築。途中の変更で作り直さない。DB の比較を開く時は通常の準備と対象照合まで。実行・再実行に G はなく、採用時に準備し直し通常 G。現受取面で `captureStagedBase` が成立する専用表示だけ提案 G。準備前と両 start 直前に対象・世代・選択/replace 元・IME・busy・Beat（③の Grid を含む）・ライセンス・方針・lease・再提示優先を同期検査し、次の await 前に所有者を公開。移動・投影交替で失効、隣の別文書に保存を求めない。
   - 【確】`document/saveEditorDocument.ts:321–331` → `features/codex/phaseStore.ts:533–543` で `contentOverride` が入る。`inlineAiPhaseBody.ts:47–95,126–149` は上書き済みなら :71 で継承元の検査前に戻り、prompt に束縛するのは DocumentKey だけ。`EditorPane.tsx:1557–1559` → `EditorContentArea.tsx:265–268` は Codex でもビートにキーを渡す。
   - 【確】E34 は `SceneBeatNodeView.tsx:251–266` の局所状態だけ。`beat/generateBeatAlternative.ts:41–85` は `beginBeatStream` に登録せず DIF:257 で見えない。E33 も `useBeatGeneration.ts:291,321,363,395–405` の登録前に待つ。共通の `beat/buildBeatContext.ts:98–103,123–141` は待つ前の doc から指示・直前の本文を取る。【読】prompt 作成時では既に遅い。先行要求を探して保存を止める案 (A) には別の追跡が要る。
   - 【読】**(B) 継承本文を使う各要求で出所を固定**。通常・比較は A 前、E33/34 は初回の許可検査時（本文捕捉・最初の await 前）。【確】`document/loaders/loadCodexDocument.ts:83–114` → LOAD:582–590 → `inlineAiPhaseBody.ts:15–44,73–95` に読込元と現在の解決元がある。【読】同じ検査から両 ID（本体は null）を受け、継承要求の未追跡・不明は進めない（`UNTRACKED_PEER_BODY_SOURCE` も不可）。キー単体の既存判定（`inlineAiPhaseBody.test.ts:313–326`）は変えない。進行中は他要求の上書き・通常保存・保存側の失効後も維持。既に上書き済みで始めた別要求は M 通り（`inlineAiPhaseBody.test.ts:305–311`）。
   - 【読】通常は DIF の `lastCallRef`（:297–308,628–665、同じ対象・選択の retry にも引継ぎ）→`inlineAiApi.ts:55–58`、比較は `EditorPane.tsx:1643–1668`、E33/34 は各関数のローカル変数→既存 `bindInlineAiPrompt`。先頭メッセージをキーに既存 WeakMap の値で渡す。共有文書キーを書き替えず、要求一覧・保存印・待ちなし。本文・監査・IPC・永続データには足さない。
   - 【確】E33 は stream 解除後も役割推論へ（`useBeatGeneration.ts:462,487–497,118–123,152–157,183–199`→`inferMentionRoles.ts:67–86`→`chatApi.ts:278–279`→`singleShotTransport.ts:742,815–823,879–884`）。【読】同じ固定元の照合を既存 `isDocumentCurrent` の閉包に含める。世代・投影・指示・生成文・言及先の検査を残し、読込後・経路決定時・IPC の `allow` にも届かせる。
   - 【確】A/B は `useAbComparison.ts:158–183`、`abHarness.ts:104–110,221,312–329` が先頭の参照を保って逐次実行。`abDispatchers.ts:103–132` → `beat/streamInlineAiText.ts:75–82` も通常と同じ `inlineAiStreamLoader.ts:8–11` へ参照を渡す。
   - 【読】通常・retry・E33/34 も対象要求は送信口に渡す前に束縛を照合（現行 :85 の必須は A/B のみ。同じ `beat_generation` の E35 まで一律に必須化しない）。開始・retry 前から `inlineAiPhaseBody.ts:71` の早期 return とは別に固定元も検査。通常・retry・A/B 各枠・E33/34 で `inlineAiStreaming.ts:85–102,315–355` の監査前後と **IPC 待ち後の `allow`**（`lib/tauri.ts:665–680,736–749,774–778`、bridge 呼出直前）に方針・ライセンス、現行判定と固定した各出所の最新の可視性を検査。`allow` でもキーだけでなく当該 prompt の束縛を使う。通常・retry は既存 signal と所有 session の失効も対象（:349–355 の `allow` を当該要求では非 Codex にも適用）。不許可・hidden・削除・不明・束縛漏れは以降の実送信 0。既発行分を取り消せたとは数えない。
4. **所有中の保存禁止は残し、破壊的 cancel は外す。**【確】S:299–309/L:410–420 と `editorEventPolicy.ts:13–42` は別の防御。【読】取消だけ先に外すと所有中の保存失敗→巻戻し後の混在保存を招く。**履歴外は入口で止める案 (A)。①c3 の既存試験を正本**とし、非 staged では `addToHistory:false` だけの本文変更もプラグインで通す。並べ替え（キー・ドラッグ・離鍵での積み直し）、Beat・Grid・パレットは変更前の入口で止め、並べ替えの履歴処理中も AI を始めない。staged の凍結・専用確定、通常採用後の保存を維持。却下/中止/離脱に再保存の経路を足さない。範囲誤りは⑤。
   - 【確】未配置欄は別の TipTap。`UnplacedBeatItem.tsx:151–164,189–212,235` は変換中も置き場へ書き、外の変更には確定 30 ms 後にも戻す。`beat/unplacedBeatsStore.ts:142–153` はロック時に更新・通知なし。欄は `UnplacedBeatItem.tsx:80–92,241–252,253–255` で生存・置き場との差を登録済み（`useEditorPaneSceneVersionHandoff.ts:25–39,66–70,173`）。`useLicenseEditableSync.ts:92–115` は静止 lease で同期的に編集不可。`editorFocusAutosaveFence.browser.test.tsx:237–255` ではその間の end を PM が無視し、解除・blur 後も `view.composing` が真。M の DIF:250–275 は欄を検査せず、欄の追従用の生値（`UnplacedBeatItem.tsx:45`）を開始条件に転用すると悪化する。
   - 【読】**O8→O10→O6**。欄の DOM 装着後、入力受付前に `holds` と、本文と同じ `installCompositionIdleListener` を欄自身に登録。読取専用でも外さず、欄交替・離脱時に解除。AI 照会にだけ `isEditorComposing(欄)` を使う。【確】`pendingForeshadowRefresh.ts:58–66` は渡した editor だけを見る。同 :29–43,58–87,191–256 は editor ごとに記録。真でも**編集可に戻り、最後が end（以後 start/update なし）**なら固着と判別できる。本文の登録（`EditorPane.tsx:1327–1339`、L:1136）だけでは欄の証拠にならない。
   - 【読】**A 前、条件付き保存の捕捉前、通常 G（中央・L）と提案 G（中央）の直前**に同場面全欄の `active` を同期照会。実変換は同文でも止め、終了後も欄と置き場の同じ ID が `compareShown` で一致するまで止める。欠落・判読不能も不可。証拠なしの変換を時間・blur で解かず、強制反映・新しい印や待ちは不要。所有・ロックせず M の反映・予約に任せ、引数なしの版引継ぎ・読込用登録（LOAD:410）は不変。提案の再照合は③E28。
   - 【確】履歴外の他の発行元は DIF:149,229,758、`dispatchAsOneUndoStep.ts:67–83`、`inlineAiDrift.ts:45–65`（AI 自身）、`saveAnchors.ts:318–338`、`foreshadowHistoryVersions.ts:96–105`（伏線の版補正）、`useTrashBinCapture.ts:44–50`（本文変更なし）。【読】入口を限定できるので、試験の期待と各発行元の印を変える案 (B) は採らない。残る制限は⑦。
5. **待ち方。**【読】保存待ち中は通常編集可、生成表示・送信・差分・自動再送なし。追加入力なら次の通常予約を残し元の AI 操作は終了。帯と既存の自動保存エラーを優先。**【確】**`locales/ja.json:4175–4177,4382–4387,4908–4912`, `en.json:4390–4395`。**【未】** 延期・期限超過・仕事なしを未保存表示から判別できるか（特に Linear）。未通知なら⑦の案を使い、単面で「左右」と案内しない。
## ③ 入口 × ライフサイクル（GDX-PRECHECK-001 の前提表）
【読】M に対する実装前提。P＝pending（停止含む、dirty とは独立）、I＝in-flight、F＝failed（隔離含む）、C＝登録済み clean かつ仕事なし、Ø＝absent。**C は単独で保存の証明でない**。A＝②の準備、単記の G＝通常 G（提案 G との差は②1）、所有＝生成/表示/error、R は①。以下の「失効」は AI の開始権だけを捨て、作者の保存を cancel しない。成功後に消すのは**その保存が確定した稿のみ**、失敗時に仕事/R を消さない。
- 【確】`paneSessionBinding.ts:11–15`、`EditorPane.tsx:357–389`、L:319–327,352–372,560、`quiescenceLease.ts:397–414,433–460,499–504`。React の readOnly 反映より早い準備中にも `canScheduleQuiescenceMutation()` は false になり得る。`editorSessionStore.ts:79–109` は生きた dirty の集計で R の集計ではない。
- **持ち主の定義【読】**　独立して先着できる可視性と作者操作も分けた 10 者。保持は O7 の判断→O2 の受付→O1 の予約、Grid 入力は O10 の操作→O4 の下書き。別の仕事を二重計上しない。専用適用は O6 の決定から O2 の列へ、監査・通信は O5/O6 または O10（ビート等）の発行分で、別の本文開始権を持たない。付録 2 表が順序・門の正本（O＝持ち主、E＝入口、U＝④の単位）。以下の個別例はその展開。

|持ち主|対象・終端（失敗と取消を区別）|既存動作の根拠【確】（付録の＝も参照）|
|---|---|---|
|O1 保存|AS の P/I/F/C/Ø、前倒し・退役。最新確定、延期 P、失敗・隔離 F、明示取消|AS:518–587,596–668,697–802,884–917、①退役|
|O2 直接保存|外部 `saveScene`、自動適用、L の直 handler、保持。列の決着と版の確定を分離|REG:468–521,563–570、S:515–583,604–618,1097–1132、L:515–551,868–881、`documentSaveCoordinator.ts:276–307`|
|O3 取消と再提示|Undo の監視・取消書込・通知・優先・redo 抑止。表示/抑止/失敗/期限で優先終了|`proseRevertWatch.ts:12–28`、`proseRedoGuard.ts:8–25`、S:457–462、下記問 167|
|O4 Grid|追加/編集、読込・入力・確定・失敗。未取消の再試行と明示取消後の実保存は別|`GridSceneCard.tsx:160–245,445–453`、`GridCardBody.tsx:430–515,549–553`、下記先着判定|
|O5 比較|開く、実行/再実行、枠の再利用/送信、選択。閉鎖で候補の適用先を失う|`EditorPane.tsx:726–743,1609–1716`、`AbInlineDialog.tsx:64–117,128–158`、`useAbComparison.ts:56–107,158–282`|
|O6 本文 AI|準備と期限、生成・表示・error・retry・提供文。中止は決定前、所有終了は reset/離脱|DIF:115–166,244–466,480–828、`inlineAiStore.ts:89–164`、①c2|
|O7 競合|外部通知、帯、pause、保持/再読込。解決失敗は帯を残す|`documentWriteNotification.ts:25–41`、`ExternalEditConflictBanner.tsx:35–81`、S:1024–1174、L:543–554|
|O8 静止・離脱|lease/strict、文書の排他、面・投影・scope 変更、終了。拒否/取消は元の仕事|①面の離脱、④Q1–7・R1–5（各呼出行）、`quiescenceLease.ts:397–414`、`documentSaveCoordinator.ts:143–158,281–285`|
|O9 可視性・許可|Codex 本体/Phase/各要求の継承元（E33/34 含む）、方針・ライセンス。制限成立/不明/撤回は今の値で判定|`inlineAiPhaseBody.ts:47–95,126–149`、DIF:250–266,678–700、`abDispatchers.ts:103–132`|
|O10 作者操作|履歴外の並べ替え、中央・L の未配置ビート（欄の変換・置き場への反映まで）、Grid の入力。変更受理なら O1/O4、未変更なら予約なし|①c3・②4 の全入口、`reorderHistorySession.ts:36–37,59,113`、L:713–735、O4 の入力行|

|入口・開始|持ち主と受付|再入・割込み|離脱・失敗|後始末・終端の条件|
|---|---|---|---|---|
|【読】準備共通、制限確認後・本文捕捉前|面が開始要求を持つ。未確定の通常 P→本人の I、I→合流、F 維持、C→該当する G、Ø/未読込は不可|同じ要求は一つ。違う面も所有公開時に一人だけ。別要求が所有→解除まで進んでも古い要求を復活させない|編集・選択/投影・権限・帯（②1 を除く）・IME・lease・離脱・期限で失効。IPC 拒否・延期・隔離・未確定では送信も挿入も 0|元要求の監視を全出口で解除。実保存・再提示優先は下記。再起動への持越しなし|
|【読】直接保存→前倒し要求|列中は開始なし。確定後 dirty=false＋P は②1 の重複だけ書かず C へ|帯中は提案 G だけ。保持・再予約を消さない|失敗・不明なら仕事を維持|通常は新操作、pending は下記 E28。旧 timer 後も直保存直後から版差 0|
|【読】前倒し I→外部直接保存|dirty 時の受付は列に残す。I のみで合流扱いしない|後続は列頭で本文・版を再取得。別の列仕事が残れば G 不可|先行失敗でも後続は走り得る。後続失敗は呼出元へ|所有前の比較は④(1) U2/6。列は変えない|
|【読】Grid の未配置ビート追加・編集|同一 scope・場面の所有中は開く前、読込後、開いた欄の入力前と `onChange` の `markDirty` 前で止める。読込だけ・未変更欄は未受理。途中で所有/対象交替なら古い読込で開かない|逆順は下記の受理済み・確定中なら両 G 不可。別場面は編集続行|未取消の失敗だけ既存参加者が保持。AI から確定/破棄しない|確定中の明示取消は下記の独立終端。静止の拒否を増やさない|
|【読】Codex 本体/Phase、snippet、年表、DB 場面/ノートの選択メニュー・slash・キー/引数パレット|通常/replace は A→context→G。slash 削除後の世代が対象|待ち中の打鍵・二重起動で送信しない|保存失敗は F/帯、context/秘匿失敗は開始なし。離脱は通常退役|確定 C で start。未採用中の本文書込なし|
|【確】slash → `sceneBeat`（中央・Linear）|構造挿入のみ|パレットを経由しない|生成・A/B なし|【読】通常編集の予約を維持|
|【確】パレット → `sceneBeat`（中央・Linear）|両方 `generate`。Linear は引数付き slash から選び直す|【読】通常と同じ A→context→G|未確定なら送信・開始なし|構造挿入への変更なし|
|【確】同じ選択 → A/B（中央のみ）|比較実行時に AI へ。Linear に比較ボタンなし|【読】比較前に A、各枠は②3|不可なら以後送信なし|採用は下の比較行|
|【読】実画面：別文書の左右表示・タブ替え・面間移動|各面が自分の P/I を持つ。移動の保存は①c2|移動待ちの離脱・投影変更で旧要求失効|失敗は元の稿と仕事を維持。消えたタブを再移動しない|成功先は新しい読込。隣の文書に保存・編集禁止を広げない|
|【読】合成限定：同じ tree の二面を直接登録|`prepareSplitInlineAi` の両面保存・確認を維持|構成変更・変換中の有限再判定|片面失敗なら開始不可|防御の回帰試験。実画面の証拠にしない|
|【読】A/B を開く→実行・再実行|DB は A→context→対象照合、開くだけ。ボタンごとに既存の bodyWrite、各実送信は②3 の出所・許可だけ|枠変更・連打・再利用は E11–15。帯・他 AI は送信の拒否理由にしない|投影変更で閉鎖、旧ボタンなし。閉鎖を発行済み run の中止としない|G 不要。比較の結果・履歴・監査だけで、本文所有も予約取消もない（④U5）|
|【読】各候補採用→plain|履歴選択後と A 完了後の通常 G 直前に同じ候補・対象 doc/範囲を照合（④E16）|二重決定・閉鎖・旧候補を拒否|同期/非同期 false は閉じない。対象変更時は既存の失効動作|差分開始成功で閉じる。履歴選択も差分表示も本文確定でない|
|【読】再入：反映→Undo→即 AI|`proseReverted` なら通知前に元要求失効、版取込後 `requestResurface`|優先中だけ所有枠を空ける。元要求の待ち開始から最長 10 秒|未決着・応答未着でも期限で優先解除。離脱・scope 変更は即解除|遅着成功は既存の通知・再読込へ。元要求の復活なし（下記）|
|【読】agent/MCP の mount・再表示通知・連鎖、insert/append/replace|pending は提案側。ports 有は②1 を保存前にも適用→提案 G、無は A→通常 G。stagingId 単独は専用扱いしない|一時抑止は先消し・失敗固定前に E28。実失敗の failedAttempt は維持。置換元が動けば座標を再利用しない|先に pending を消して非同期失敗を無視しない。古い置換は再読込時に取り直し、保存失敗で DB 提案を破棄しない|同一 pending のみ渡し、単面 plain の同期引渡しは④U5。離脱時に購読/試行解除、勝手に finalize/再送しない|
|【読】Linear の各 DB block の slash・引数・再生成|L の本人が②1 で P/I を分類し A→G。`documentKey` と読込世代を明示（pane の ref がない）|他 block の生成、先行 palette、仮想行の再利用で toolbar の主を取り違えない|F/帯/離脱で旧 block の開始なし。所有前の owner 指名だけ残さない|成功時の sceneId・editor・session 一致、解除は同じ主だけ。file は生成対象外|
|【読】通信開始・chunk・中止・error|確定 C。session が AbortController を持つ。設定読取後・実送信直前も失効と②3 の出所を確認|遅着 chunk は所有者/投影/session/status を照合。所有面への打鍵/paste/並べ替え等は変更前に止める|中止は部分結果で diffShown、error も所有を保持。離脱後の callback は他面に触らない|UI の終了と transport の実終端を分離。差分待ち C、R なし。監査は下記|
|【読】採用/却下（空・部分・全文 replace 含む）|④(2) 空の却下/変更なしは C。実採用は確定 tr で C→P。非空却下の通常削除も既存予約を維持|二重決定・失効 session は無効。lease 時は確定 tr 自体を開始しない|不明範囲・drift は新規再予約/強制保存に使わない。確定後の IPC 失敗は F|採用後の本文・印・Undo と次回保存を照合。混在/元文消失なら⑤で停止。空却下は AS の仕事/R なし（登録 C）|
|【読】retry・差分なしで終了・巻戻し|元 session を閉じた後、再生成は改めて A。元の要求の継承元も維持|50 ms 内の入力/再入、元範囲・選択の変化、別 session 後は送信不可|失敗/期限で再送なし。巻戻し失敗を保存成功としない|旧 timer を無効化/解除。通常入力 P は残し、cleanup に削除処理を増やさない|
|【読】提案の反映・破棄・あとで|開始前 C。専用反映だけ O2・再照合、延期は同場面・session で閉じ連鎖なし|専用反映・延期の `applying` は既存。破棄と ID 付き plain 反映は U5 で再入抑止・返答照合を補う（下記）|専用反映不明は uncertain の離脱例外を維持。延期失敗は閉じず、破棄失敗時の現差分の終了は M 通り|専用投影確定/再読込/再提示、連鎖は E29→②1→該当 G。②1 の重複以外の AS 予約を消さない|
|【読】Codex 幅 <1200 / <400、選択解除、中央タブへの引渡し|準備中なら P/I/F の通常退役、dirty の時だけ R 採取。所有中なら C で本文 R なし|往復や再作成は別の要求。旧予約を新面に見せかけない|帯/失敗中の退役は保持、既存の復元/保持を使う|成功なら同じ稿の R のみ消え Ø。所有中なら旧 session を閉じるだけ|
|【読】別項目・Phase/時点・同一面のタブ変更・nonce 更新|旧登録 cleanup と LOAD の切替前 flush。A は失効。所有中 C なら混在 R を作らない|A→B→A でも前の要求を使わない。保存失敗で戻る同じ投影も別要求|F は元 binding/復帰手順を維持。外部再読込は元の選択条件のみ|新しい load 確定で別の C。戻した稿は P 成立後に旧仕事を解く。保存済み選択は旧 R を消さない|
|【読】枠/タブ閉鎖・別文書との分割・親 slot 消滅、zen/phone、launcher、Linear 切替・仮想行/一覧からの離脱|①のガードが先。通った場合は実 unmount で P/I/F は退役、同面再利用なら前行、C は Ø|保存確認中の別操作、再 mount、StrictMode の再登録でも旧要求失効|保存失敗は既存の拒否・復帰。単に非表示なら unmount と仮定しない|成功なら R なし。明示の保存せず閉じるは現面だけで、旧 R を掃除しない|
|【読】外部書込通知・peer・競合帯・保持/再読込|dirty/AI 中の競合で pause、P/F 温存。直接保存は別 I、成功後の残予約は②1。自動 reload で旧要求失効|帯で通常 G 不成立。提案 G は②1 のみ。保持後は再予約、版照合前の上書き禁止。反映・破棄・巻戻しで帯を消さない|競合/IPC/書戻し失敗は既存 AS・列の失敗。明示 reload と衝突した要求は捨てる|通常成功で自分の R 解消。file 書戻しは静止既存段だけ。破棄範囲不変|
|【読】作品切替/作成/削除・作業場 open（launcher 含む）|既存 veto/lease、P/I/F は strict、C は保存不要。開始権は失効|待ち中の幅変更も上記退役扱い。workspace 後段で旧稿を新 DB へ流さない|拒否なら native 操作前に止まる。新しい拒否/出口を作らない|成功の各 clear 時に H2 の R はない。失敗時は旧仕事を保持し lease 解放|
|【読】バックアップ復元|画面ガード→lease→strict、P/I/F を元の DB で扱う|復元中は開始不可、再試行は別操作|静止失敗なら clear 前。native 失敗時は既に clear 済みの場合あり|置換確定は teardown、非成立は既存の再束縛。旧面への遅着なし|
|【読】終了・取消・明示破棄|即時 veto→lease・権限待ち・strict。C/Ø は H2 分なし|重複要求なし。終了取消でも開始要求を復活させない|F なら通常の失敗画面。異常終了は⑤。abort は終了証拠でない|通常終了でメモリ消滅、明示破棄は既存 pagehide。取消は lease 解放|
|【読】監査書出し・会話履歴消去・profile 再試行|前二者は lease 下の既存 strict、後者は自前 lease なし。P/I/F を通常通り扱う|監査は実行中なら busy。profile は他 lease 中は skip。後者の並行開始も G が必要|拒否なら読取/消去しない。再試行枠を AI の再送に使わない|前二者 finally 解放、後者は最大 4 回。scope clear 非該当（本文の交換なし）|

**E28 の解除契機（O2→O6）**　【確】S:416–426 の dirty 解除は `saveLatestFn` 内。`documentSaveCoordinator.ts:285–307`（以下 DC）が末尾を消す前で、S:539–547,604–615 の直接保存は AS 外。REG:468–495,563–570 の戻りは呼出元だけ。`useAgentProseStaging.ts`（ST）:332–338,380–396,461–478 は列を購読せず、`EditorPane.tsx:1317–1320`、AS:709–719 で帯中は timer もなく、resume 自体も通知しない。
- 【確】DC:162–189 は各周の末尾を `allSettled` で待ち、先行失敗を観測すると後続成功・列空でも `AggregateError`。50 周上限も同型。後続は先行失敗でも走り、S:319–323 の `noteSaveResult(true)` が失敗の印を消す（`splitLineage.ts:157–164`、S:757 は peer 受取時の消費）。AS:533–536,556 の `lastFailed` は直保存では変わらない。
- 【読】drain を始めるのは ST の受取・購読の入口だけ。先消し・失敗固定・保存より前に `isExclusiveDocumentLeaseActive` なら見送り、列中なら `attempting` 下で既存 `awaitCoordinatedDocumentMutationsForDocuments([key])`。通知時の `tryShow` は試行中なら戻るため、ST:369–370 の Beat 同様、`then` の成否とも `attempting` を外し ST:462 の `retry` を 1 回だけ呼ぶ。集約結果・文言で分岐せず、新しい印不要。この継続では microtask 内で下記を一度検査するだけで、保存・再 drain を始めない。未着で開始権・優先を延長せず、列内・静止側から待たない。
- 【読】直保存後は **DC:151–158 `hasPendingCoordinatedDocumentMutation` 偽**と **U2 の直保存確定**を別に要求。S:254–255,397–426,498,539–547 の捕捉世代と `persisted && committed`（`document/mutationGate.ts:112–141`）を②1 の同じ面・読込・現世代・版・本文・予約通番で照合。dirty=false や `didPersist`→`recordSuccessfulSave`（DC:250–262,296–298、旧世代も記録）だけでは不可。②1 の重複だけ解消後、`hasPendingOrFailedAutoSaveForDocument` 偽（対象 AS の `autoSavePendingWorkChecks` が全て偽、AS:330–343,814–817）、失敗固定なし・変換/Beat/本文 transaction 外・idle・各 G で一度だけ表示。実失敗の通知・再試行制限は維持。
- 【読】ST:339–379,462–489 の `cancelled`・`isCurrent`（同じ pending 参照・受取面）と同一読込・投影・scope（`mutationAuthority.ts:21–46`）を再確認。単面 plain は :353–354 の両面条件でなく :299–328＋通常 G。交替・離脱は継続無効、他の pending に触れず、replace は元 doc が動けば旧座標を捨て再読。一時抑止は `failedAttempt` にせず、解除済みなら終了時に検査。列が残れば後続の dirty 解除が改めて入口に届く場合だけ（④）。排他は `subscribeExclusiveDocumentLease` の解放通知（DC:131–140,191–205、成否とも DC:345–347）、静止は準備取消も `waitForQuiescenceMutationAdmission` の true（`quiescenceLease.ts:381–387,397–414,551–580`）と編集可の再登録（`EditorPane.tsx:712–725,816–817`→`useEditorPaneInlineAi.ts:102–108`）。O1 は AS:653–667,794–796 の成否両通知、O7 は帯も effect 依存に含め pause/resume 反映後の microtask で全条件を再検査。
- 【読】本文の変換終了・履歴終了（`ReorderInteractionExtension.ts:136–138,593–605`）・Beat 終了は ST:462–476 の購読を単面 plain にも適用。未配置欄の `onIdle`（同文の変換終了も）と `holds` 解除後は U1a で予定済みの同場面の Grid 解消と同じ `retry` 接続を使う。欄の反映は transaction と置き場の更新（`unplacedBeatsStore.ts:106–115,142–153`、`useEditorPaneLiveSync.ts:248–280`）。U3.2 の優先解除時も残る pending を再照合。旧生成の再送・新しい通知機構なし。
- 【確】**E30/31**：ST:530–559,603–647 と違い :562–601 の plain 反映・提案破棄は `applying` を取らず返答時の元 session 照合なし。`InlineAIToolbar.tsx:109–130,174–183` は再受付可、DIF:480–494,611–626 は呼出時の差分を操作。【読】優先は所有を奪わないが、旧応答が残る間に別決定→Undo→前倒しで M より早く再提示し得る。古い返事でそれを閉じないよう U5 で補う。破棄の DB 処理・成否の扱いは変えない。
- **Grid の先着判定**　【確】`latestValueDraftController.ts:18–27,69–127` の `inFlight` は非公開。保存中の reset は世代を進め dirty を維持。先行成功なら元値への戻しも同じ `save` で処理し、失敗なら dirty が残り得る。`gridBeatMutationQueue.ts:10–30` は各書込みを場面別に直列化するが、戻しまでの一連の決着は示さない。【確】O4 の `cancelBeat`/`cancel` は編集中 ref を下ろす。`useQuiescentDraftParticipant.ts:51–64,86–112` は `isDirty()` が偽なら解除。未取消の離脱失敗は保持するが、取消後の controller の dirty だけでは再試行されない。`quiescenceParticipants.ts:76–90,116–121` の照会は欄別でもない。
- 【読】参加者だけに頼らず、前版の欄別の印（scope・場面・controller・世代、本文なし）を使う。入力受理（`markDirty` 後 dirty）・変換中・確定中の印が一つでもあるか `isGridBeatMutationRunning(sceneId)` なら両 G を止める。未保存の通常離脱は参加者へ引継ぎ、再試行成功/明示破棄で外す。元値に戻り clean、未確定操作の取消も即解除。
- 【読】**Enter/blur 確定中の Escape・明示破棄**は印を reset 後の取消世代に更新し、参加解除後も当該 `commitBeat`/`commit` の `save` が決着するまでだけ残す。`finally` で同じ欄・controller・取消世代なら、先行失敗／成功後の戻し成功・失敗／途中離脱の全てで外す。取消を DB 復元成功とせず、再試行を新設しない。別欄・再編集分を旧完了で解かない。最後の印の解除と `gridBeatMutationQueue.ts:19–25` の末尾削除の両順で、後の解消時に E28。【確】`GridSceneCard.tsx:160–170` は dirty だけでも追加を断る。【読】解除するのは AI の抑止だけで、M の追加欄の再開条件は変えない。
### 保存から再提示への引渡し（問 167）
- 【確】`applyStagedProse.ts:316–325` → `proseRevertWatch.ts:12–23` → `document/saveEditorDocument.ts:190–205,220–228`。Electron の DB 場面で反映後最初の通常保存が記録を消費し、反映前 JSON と完全一致かつ版ありなら提案取消を書き込む。`persistSceneBody.ts:143–166,534–543` → `sceneBodyBundleApi.ts:77–85` の書込みに呼出側の時間上限なし（`lib/tauri.ts:283–329,438–452,736–775`）。S:457–462 は成功かつ現 binding なら通知。【確】`src-tauri/crates/grimodex-db/src/scene_body.rs:1244–1252,2601–2649`、`agent_writes.rs:5251–5271` は本文と同じ取引で `accepted`→`proposed` と「あとで」の印を保存。`useAgentProseStaging.ts:207–211,244–296,301–306,519–522` は初読後に非 idle なら中断。既に pending なら idle 待ち。再マウント/場面変更・決定後の連鎖で最新の対象を再読する（`features/agent-writes/prose.ts:151–175`）。
- 【読】**元要求の期限**は保存待ち（要求ごと 1 回）の開始から 10 秒とする案（比較用の既存値【確】`document/previousSceneSave.ts:9–10`。既存閾値は不変）。【読】**実保存の所有**は既存 AS と保存列。**再提示の優先権**は全画面で一つの所有枠（`inlineAiStore.ts:89–125`）を空け、他の開始を見送る権利。取消候補の前倒し直前に同期取得し、合流・通知・読込で当初の期限を延長しない。通常保存なら解除し、有効な要求だけ該当する G へ。
- 【読】取消成功なら S の通知前に合流分も含め元要求を失効。期限内で優先が残る時だけ場面・投影・scope・通知番号（`proseStagingStore.ts:30–46`）で引き渡す。既存の自動適用除外→最新 `proposed` の同一 ID 再照合→pending→保存列確定後の提案 G→所有公開。enqueue だけで解除せず、既に pending/表示中の同じ ID は重ねない。別 ID に交替したら旧優先だけ解放し、旧通知で新 pending を消さない（単一枠 `proseStagingStore.ts:30–51`）。
- 【読】**優先解除**：表示成立／対象なし／既存の抑止／保存・読込・表示失敗／未決着の期限切れ（応答未着・読込中含む）／離脱・投影/scope 変更・lease。元要求の失効後も応答とは独立の timer と各入口の時刻照合で期限を守る。期限で元要求も優先も終了。同じ保存で再取得せず、各終端で当該監視だけ外し、古い完了で新しい優先を解かない。期限後は別文書の開始可、実保存は AS の drain と coordinator の settle に任せる。未着を成功扱いせず、strict と相互待ちしない。
- 【読】解除後の遅着成功も現対象・scope なら既存通知へ。進行中の読込と pending は優先なしで通常の受取を続け、各読込の前後と表示前に再照合。初読後に別 AI で中断しても DB から消えず、次の再選択・再マウント等で idle かつ最新の対象なら一度表示（`editorPaneStagedProse.test.tsx:671–706,839–846`、`useAgentProseStaging.test.ts:108–127,184–203,272–316`）。M と同じで、即時表示は保証しない。初読中断では enqueue されず、idle 復帰だけで拾うには新たな待ち列が要るので作らない。
- 【読】`docs/plans/prose-apply-atomic-draft.md:226–230`、`proseRedoGuard.ts:8–25` 通り、取消送信中から成功後の次の編集まで古い redo を止め、失敗・通常保存への切替時は解除。確定的な対象外のみ通常保存 1 回、競合・結果不明の再送なし。
- 【読】以下は同じ表の例外・復帰側。M の AS:394–448,535–586,620–667、REG:371–422、LOAD:547–569、`retainedEditorDraft.tsx:6–52`、S:637–642、L:974–994 が根拠。T の F:1281–1373,1464–1489 が原型。F は表内の状態では failed、ファイル参照では試験名。

|入口・開始|持ち主と受付|再入・割込み|離脱・失敗|後始末・終端の条件|
|---|---|---|---|---|
|旧世代の保存が成功、`persisted && !committed`|古い I だけ成功。追加入力に新 P|新 P は通常追従、元 AI は失効|後続がなければ dirty/R を成功扱いにしない|最新世代が確定した時だけ dirty/R を解く。後続なしなら停止調査|
|C-query 隔離、通知済み拒否|隔離は P＋F、`AlreadyNotifiedSaveError` は F、帯なら pause|隔離は再試行禁止、通常の失敗は既存の明示 flush。AI から再試行なし|退役失敗は仕事/R を保持、既存 strict で拒否|通常の成功確定か既存の明示破棄。隔離は再起動まで、R は永続化なし|
|`SaveDeferredError`、cancel 競合|背景・AI 条件付き flush は P に戻る。通常 flush の例外は F|延期は 300 ms で再武装、回数上限なし。AI は自動再送なし|取消世代を跨ぐと P に戻らない。AI 都合で cancel しない|通常の保存に任せる。明示取消後の遅着は再武装せず R 単独の解消とはみなさない|
|切替前保存失敗・旧面へ戻る|旧 binding、F と live、重複 R の可能性|失敗からの復帰を新しい開始要求と混ぜない|保存・読込の失敗を理由に R を消さない|元の安全な確定経路を使う。再登録だけで旧 R を消さない|
|二択「戻す」/「保存済みの本文を開く」|base・scope 一致が必要、選択中は開始不可|retiring と R の同一性を再確認、変われば再読込|選択中の離脱は abort。保存済み選択では旧仕事を pause、旧 R は残す|戻す時は元版の JSON と新 P が先、成功後に旧 R・退役仕事を解消。旧稿と別の C を混同しない|
|group・外部文書・全体破棄|各既存の明示対象のみ受け付け、該当要求失効|古い I の返事で開き直した面の版を進めない|書出し取消/失敗なら切替用破棄なし。成功後の競合は⑤|group は表示中の handler、外部は当該キー、全体は全件。R の削除範囲は R4 のまま|

- 【確】同一文書二面の防御（合成のみ）は `prepareSplitInlineAi.ts:93–152` で変換待ち上限 30 秒・初回＋再判定最大 3 回。AS:119,205,450,604–645 は登録再走最大 50 周・drain 20 回、延期は再武装。全 IPC の実時間上限を意味しない。`inlineAiApi.ts:92–115,149–160` の UI abort 後も `inlineAiStreaming.ts:185–306,325–404` の相関する done/error・監査終端は別。新規の transport/onClosed 担当は作らない。`inlineAiStreaming.ts:114–146,312–355,369–404` の listener 設定・送信拒否・監査失敗時は既存側が解放・記録を担当し、UI の reject や中止要求だけを実通信終了の証拠にしない。監査の記録以外に AI 開始要求を再起動へ持ち越さない。`applyStagedProse.ts:175–184,201–220,272–305,328–393` の専用処理と、`AbInlineDialog.tsx:110–117` → `useAbComparison.ts:265–282` が挿入前に記録する選択を変更しない。
- **【読】P0-2 の扱い**：待ちに入る前から A のままなら旧 P/I/F を維持して既存 strict が回収、既に所有中/空却下後なら C。最終検査後も lease 中は両 G を通さず、②4 の入口で作者変更を止めるため、**この AI 起因の R** を生まない（U1–U6、U7 で双方を試験）。lease を取らない profile はそもそも clear なし。一般の `schedule=false`、既存 R、検査後の任意の新規編集まで閉じる保証ではない。【未】lease と React 再描画の間に確定操作/作者変更だけ通るなら、U7 で止めて別途入力受付境界を再設計。
## ④ 単位への分割
**影響一覧（実装前に単位ごとに更新）**　【確】M の `flushStrictQuiescence` の import・注入先・wrapper と REG の関数名/Map への全参照。各行は【確】。各 U で書込順と消去の前提を検査。【読】Q全＝Q1–7（新たな拒否・呼出側変更は各 0）、R全＝R1–5。下表は回帰点、直接の編集先とは別。

|記号|呼出点・影響境界|
|---|---|
|Q1 作品|`projectStore.ts:224–235,345–394,665,673–695,760,772–816,842–848`。切替で strict 直後 clear（新作品の読込完了前）。作成/削除の事前 flush 自体では消さず、切替で再検査。|
|Q2 作業場|`workspaceOpenLifecycle.ts:96,122,164–168,197–209,288–323,395–407,476–494`。native 前に静止、旧面を swap 後に再 flush せず、hydrate 後 clear。`WorkspaceMenuOtherSection.tsx:60–64` → `workspace/store.ts:188–189` → `WorkspaceViewHost.tsx:47` は launcher。復旧通知は editor 条件、`LauncherScreen.tsx:114–117` は error 表示。|
|Q3 復元|`BackupRestoreSection.tsx:92–116` → `backupRestoreAuthority.ts:109–152,232–244`。strict 後、native 復元の**前**に clear。失敗は一般通知。|
|Q4 監査|`ai-audit/exportBoundary.ts:194–224`。busy/lease、実 IPC、strict、再 drain、読取、解放。clear なし。|
|Q5 profile|`profileActivationWriteRetry.ts:22–24,36–42,61–80`。lease 中 skip、最大 4 試行と失敗通知。clear なし。|
|Q6 終了|`ApplicationBootstrapHost.tsx:137–164,204–221` → `closeQuiescenceController.ts:111–168,192–270,301–310`。strict 前後に authority idle 待ち、seal、close。通常 clear なし。`pendingGuard.ts:45–63` の uncertain 例外は Q1/Q2/Q6 の入口、Q3 画面は通常 guard。|
|Q7 会話履歴|`application/chat/chatSessionStoreActions.ts:120–156,175–178`。削除前 strict、finally 解放、本文 clear なし。**依頼の 6 系統に追加**。|
|非 Q|`quiescenceCoordinator.ts:264–327`、`ProjectSnapshotModal.tsx:90–98,229–236`、`genesisQuiescence.ts:35–49` は部分 drain。AS:254–310 の個別 flush も strict と別。|
|R1 中央|REG:74–98,255–330 で live 登録・R キー・base。S:621–644,920–953 が登録/採取/解除・復元引継ぎ、546 が確定消去。LOAD:441–445,547–569,744–758 が探索/再確認・旧面停止・再読込消去。|
|R2 Linear|L:523–527,868–894 が同じ登録/採取/確定消去。M は再読込 L:1301–1308 に T の R 掃除なし。|
|R3 読取・書出し|REG:323–329,344–367。`mountManager.ts:1373` が存在確認、`exportRecoveryDrafts.ts:19–46` が列挙。呼び手 `switchBlockedNotice.ts:28–43,55–69` と `ApplicationBootstrapHost.tsx:216`。|
|R4 明示破棄|REG:226–252,371–422。`TabBar.tsx:745–752`/`TabContextMenu.tsx:314` は group handler のみ（S:996–1015。L:971–983 は group なし）。`mountManager.ts:2282–83,2311–12` は文書、`closeUnload.ts:8–12` は全体。REG:402–404 は試験用。|
|R5 scope|REG:340–342 の全 clear は Q1–3 の 3 点だけ。Q6 の通常終了は R のある renderer 自体がなくなる。|

【確】静止末尾は生きた dirty の同期検査→実 IPC→timelapse→実 IPC（`quiescenceCoordinator.ts:214–239`）。Q1 切替/Q3 は strict 復帰後に追加の await なしで消去、Q2 は native open 発行後に応答・準備・作品解決・設定・両 hydrate を待って消去、Q6 は authority の再待機後に close。Q4 は再 drain、Q7 は直後に履歴削除、Q5 は戻るだけ。【読】解決済み Promise の継続だけに通常のリサイズ割込みを仮定しない。実 IPC や別 lifecycle が保留中なら待ち時間は不定。最後の段に並列 provider を置くだけではこの窓は残る。

|単位|Q の影響|R の読書き・非対象|
|---|---|---|
|U0（実施済み 585/589）|【確 U0】Q1 の境界を実行。Q全ではない|R1/2・R3 の収集・R5 の clear 前後。R4 や実ファイル出力は未観察|
|U1a・U1b|Q全の Grid 参加者と dirty 発生条件、Q4/5 中の再入|Grid は R と別。R1/2 の採取元、R3–5 の出力・消去不変|
|U2|Q全の AS 共用、帯中も非 Q も通常 flush 不変|R1/2 の保存確定、R3–5 の操作を増やさない|
|U3|Q全の両 G 失効、Q5 の同時実行|R1/2 の発生前、R3 存在照合、R4/5 は期限と競合|
|U3.1 出所|Q全の送信失効、Q4 の監査終端|R1 の Phase。R2–5 の読書き不変|
|U3.2 再提示|Q全の実保存と期限後の再入、Q6 の離脱|R1 の提案。R2–5 に新規保存なし|
|U4|Q全の中央・別文書の左右表示、Q1–3/6 の待ち|R1/3–5。R2 は同じ tree の対照|
|U5|Q全の比較・提供文・帯中の受取・再提示、Q4 実行中/ Q6 uncertain|R1/3–5。R2 に agent/A/B の表示入口なし|
|U6|Q全の Linear、Q5 並行|R2/3–5。R1 は通常表示への復帰先|
|U7|Q全・非 Q の実呼出順。試験のみ|R全。旧稿・新稿の本文と出典を別々に照合|

**基点・試験の移植**　【確】M は `0d5582182`（T0 の親）に対し F・S・REG・AS・L・`EditorPane.tsx`・`inlineAi/` に差分なし。`git diff 93576c40b 3f04b4104` は F と本番 4 ファイル。T では T0 の H2 2 件は既に置換されている。【確 U0】観察枝は O試のみ追加、F 不変。**【読】以後は M＋受入済み先行分**。T の本番は使わない。
- 【読】T0 `93576c40b` の F 差分（11 件、H2 以外の 9 件は期待不変）は移植済みとせず各対象の対照に使う。T の F:953–1165 の補助・正常系、1166–1247 の生成/提案スタブ、1281–1517 の生稿・追加入力・失敗・`rejectBeforeFirstChunk`・P0-1/2・debounce/I・別項目、1519–1643 の交換・staged・rewrite、1644–1826 の破棄・再読込の操作を**必要な単位で選択移植**。`627734f17`,`dafd42b72` の commit 一括適用や T 版 F への全置換はしない。
- 【読】hook 直呼び＋偽投影を UI 成功の根拠にしない。U0 の生の対照と、実 production 配線を通す受入れを分ける。T の provider 名・拒否 2 件・旧掃除・`pending=false` 単独を正解にしない。T0 の 2 件は U5 で同じ順序の **実 plain 入口**に差し替え、従来の混在/消失から、差分開始**前**の作者 JSON 確定・R なしへ期待を反転。先に M で赤を保存。帯ありは外の更新を実際の新しい版に対して行い、更新前の作者保存と更新後の外の版の非上書きを別に見る。外の更新後も作者文が DB 最新とは要求しない。
- 【読】539 `c6994112d` の live rollback、550 `056781fd9` の仮削除/一致推定は不採用。T の S の `retainedKeyRef`/`dirtyEditor`（再登録掃除）、REG の group 破棄掃除/静止 provider、AS の `hasAutoSaveForEditor`、L の `detachedOwner`/再登録・再読込掃除も**全不採用**。拒否のための後始末を入れず、同じキーの別稿を消さない。M に元々ある S:566 の detachedOwner、通常の確定掃除と `base.scope` は残す。
**投入順と合否**　【読】直前までの受入れを前提に直列。1 回＝pi の実装/試験 job（独立点検は別）。**各単位で**変える挙動の失敗を先に確認、修正後に同じ試験と `pnpm test:browser run src/features/codex/retainedEditorDraft.browser.test.tsx`（F、実 Chromium）＋下記対象を一つずつ。Node 22、模擬境界・合成文・メモリ内 DB、実送信なし。`pnpm exec vitest run <対象>`、tsc、変更 eslint/prettier、diff、必要な architecture 検査。後続仕様を先取りして常時赤にしない。【読】付録の全セルを各層で検査（「なし」は不呼出と結末、合成は実画面と区別）。U0 は観察済みの対照だけ。

|M 系単位・依存|対象と見込み（本番加除）|受入れ（F に追加する実 Chromium 操作を含む）|停止条件／pi 回数／確認|
|---|---|---|---|
|U0 観察・実施済み（job 585/589、枝 `pi/m2-h2-u0-observe`、tip `57213e1b7`）|【確 U0】O試のみ、製品 0|実 Chromium 24 場面×最終 3 回で全観測値一致。各回、静止成功 19、設定拒否 2、AI 離脱拒否 3。喪失は実入口 12＋直呼び対照 1（①、⑦）。F は別に 27/27|期待反転なし。限界は⑦／見積 2–3（実績 2）／不要|
|U1a Grid の先着判定・U0|`GridSceneCard.tsx`, `GridCardBody.tsx`, `gridBeatMutationQueue.ts`, `inlineAiPeerGuard.ts`, DIF, L, `EditorPane.tsx`, `useAgentProseStaging.ts`、承認後の日英。90–120|実 Chromium で追加・編集各々、AI 先（読込途中・未変更欄も入力 0）／Grid 先（入力済み・確定中・未取消の失敗は AI 開始 0）。取消は下記。静止は AI なしと同じ成否、未取消離脱後も再試行。別場面は編集続行|共通ロック拡大前に両順を守れない、入力消失、静止の拒否増、案内未承認なら停止／2–3／⑦操作制限・案内|
|U1b 所有中の変更境界・U1a|`ParagraphReorderExtension.ts`, `ReorderInteractionExtension.ts`, `reorderHistorySession.ts`, `inlineAiPeerGuard.ts`, `BeatsHeader.tsx`, `generateBeatsFromSynopsis.ts`, `UnplacedBeatItem.tsx`, `useEditorPaneSceneVersionHandoff.ts`, ST, DIF、承認後の日英。70–95|実 Chromium の欄変換＋AI（静止 lease 中の終了を含む）、U1a の両順を共通ロック拡大後も確認。並替キー/ドラッグ/途中で開始、打鍵、paste、Undo、ビート、パレット、L。`useBeatDragDrop.browser.test.tsx`、`InlineAIDiffPlugin.test.ts:209–256` の印だけの履歴外挿入・通常入力拒否・生成、版補正を維持。実 Beat は `inlineAiBeatRace.test.ts:138–185` 通り|① E36 先着は未解決で停止。入口の漏れ、履歴外の一律禁止・期待変更が必要、別場面停止、受理済み欄の反映拒否・Beat の保存破壊なら停止／2–3／⑦操作制限・案内|
|U2 既存保存の前倒し・U1b|AS・S の予約識別・直接保存確定・帯の判別、ST の E28 列決着接続、95–120|(1) 通常 P は一度、I は合流、C は書込 0。直保存両順・保留中に帯＋提案・保持は下記。失敗/隔離/延期は不可。退役・競合・I 中入力、`useAutoSave.test` の通常手動/全体 flush 不変|(1) 所有前の対応仕事が AI なし M の同順序より書込み・版増、必要な予約消失、他 AS の再試行・許可・timer 変更、離脱で延期消失、明示破棄後の書込みなら停止／1–2／⑦保存|
|U3 開始権・U2|`inlineAi/prepareInlineAi.ts`（仮の局所関数）、DIF の両 G、承認後の日英。85–110|遅い保存で二重、IME、期限、lease、取消、Grid/別面先着、A→B→A、登録なし/直列保存中。実 Chromium で直接保存直後の AI、帯で通常 G 拒否、別文書の左右表示・移動・失敗・離脱。合成の防御は下記|dirty だけで通す、(1) の上限超過、二重 start/残 timer、scope 比較不能、同一文書二面の防御低下・問 135 変更なら停止／1–2／⑦待ち方|
|U3.1 出所と実送信・U3|`inlineAiPhaseBody.ts`, `inlineAiApi.ts`, `inlineAiStreaming.ts`, `generateBeatAlternative.ts`, `useBeatGeneration.ts`。②3 の要求別束縛と `allow`、70–85|下記 E33/34。監査待ち・IPC 待ちとも別案送信 0、公開維持・通常保存後の別要求は許可、拒否時の監査・listener 解放を固定|出所の脱落、保存後の別要求への波及、新契約・IPC 等が必要なら停止／2–3／⑦送信|
|U3.2 再提示の優先・U3.1|S、`useAgentProseStaging.ts`、元要求の失効と優先の引渡し・解除、承認後の日英。75–110|③の全出口・再入、下記 U3.2/4/5 の期限超過・未着・離脱/scope 変更。`editorPaneStagedProse.test.tsx:671–796` の redo、通常保存への切替と再送禁止を維持|提案消失、二重表示、優先の延長・解除漏れ、問 167 の変更が必要なら停止／2–3／⑦再提示|
|U4 通常生成・U3.2|`EditorPane.tsx`, `useEditorPaneInlineAi.ts`, DIF→`inlineAiApi.ts`、必要時 `sendWhenFresh.ts`。出所引継ぎ・再提示優先を接続、90–120|UI ストリーム版 (a)(b)、保存 (1)(2)。Codex/Phase・場面・ノート・他 entry、選択/キー/slash/パレット `sceneBeat`、空・部分・error・retry・replace。禁止時は通常/再試行の送信 0、即生成で下記 U3.2/4/5 の期限・未着・離脱/scope 変更|許可外/古い送信、別文書適用、採用文/mark 喪失、却下文保存、③の再提示・再読不能なら停止。提供文対応まで cancel は残す／2–3／⑦送信・再提示・案内|
|U5 比較・提供文・U4|`EditorPane.tsx`, `useAbComparison.ts` の inline 選択、`useAgentProseStaging.ts`, DIF, `useEditorPaneInlineAi.ts`。105–130（うち E30/31 共用の再入・遅着対策 15–20）。両 start を守って中央 AI cancel 撤去|T0 **H2 2 件**を赤→緑。保存 (1)(2)。実 A/B（`sceneBeat` 含む）初回・再実行・枠・候補は下記。帯・保持・直保存中の提案、即比較で再提示、別文書の左右、plain/ports、決定連打・遅着・連鎖・適用不明・あとで、別項目で混在 base なし|許可外送信、同期 false で閉じる、候補/提案消失・誤適用、再入ループ、専用保存二重化、問 135/167 変更なら停止／3–4／⑦送信・再提示・案内|
|U6 Linear・U5|L、`useLinearInlineAi.ts`、必要時 DIF。80–110。②1 の直接保存識別、列内の本文捕捉前検査と G 後に L の AI cancel 撤去|DB の slash/引数パレット→`sceneBeat`、(1) 所有前・直接保存の両順、(2) 採用・部分/非空却下・retry 後と空却下追加 0、隣の block、load 交替、仮想行と実表示切替、競合。`linearSceneBlockFocusAutosave.browser.test.tsx:378–457`、`LinearSceneBlock.inlineAiBake.test.tsx:180–301` の未採用非保存・採用 Undo 不変|別 scene への書込み、(1) 上限超過・(2) 同じ AI 操作の M と不一致・必要な予約消失、早い owner 指名の取り残し、file 生成、履歴/時間記録の破壊なら停止／1–2／⑦保存・案内|
|U7 結合・U6|F と各境界の試験のみ、0|T の P0-1/2 を UI から再現。準備中・生成中・空却下後・採用直後に Q 全を駆動。`scene-writes`、最後の IPC、strict 復帰後の native open/hydrate、close の authority 待ちを個別に保留して離脱。先行失敗→後続確定でも strict は観測した失敗・上限で当回拒否、次回は再収集（DC:351–378）。launcher 再 open、復元画面、実 controller、通知/復旧 JSON、同面旧稿と別面も検査|新しい拒否、未保存なのに成功、書出し漏れ/別稿消去を誘発、lease 中の無予約発生、前提と違う呼び手なら停止。本番修正を同梱しない／1–2／不要|

- 【読】U1a（O4→O4/6/8）：実 Chromium の追加・編集双方で Enter→保存保留→blur 重複・Escape→先行失敗／先行成功→戻し成功・失敗を、在席/途中離脱で確認。決着前の開始 0、決着後は他の印がなければ両 G 可。参加解除・再試行の有無、DB・欄の値、同場面の別欄と再編集も照合。取消なしの失敗は逆に印が必要。
- U1a/U1b（Grid 取消）：同じ場面の未配置欄を表示→Grid で既存ビートを編集→欄が追従→保存中に Escape→書込み失敗。置き場・欄・DB の `unplacedBeatsDoc`・離脱再読後を照合し、取消分の表示残りだけなら決着後に両 G を解放。欄での追加入力は失わず、未反映中は開始 0。取消分の保存・不一致だけによる拒否の固着は不可。既存の編集順・欄の入力記録で区別不能なら**停止**（識別は足さず別途確認を推奨、別 20–35 行・pi 1–2 回、U5 と共通）。
- U1b（O8→O10→O6、U3–6 で本配線）：実 Chromium、中央・L の実ロックで①変換開始→打鍵→外から更新→確定→30 ms 後反映（`UnplacedBeatItem.follow.test.tsx:442–453`、同 :41–47,92–111 は模擬）、②変換中→静止 lease で読取専用→DOM end→解除→blur 後も生値は真。①反映前も②読取専用中も、逆に準備中に変換開始でも、新規前倒し・所有・後着ロック 0。既発行分は通常決着。終了証拠なし・再 start/update・不一致は時間経過でも不可。編集可・一致・保存後は同じ場面で通常生成（中央・L）／比較準備／提案表示（後二者は中央）を別々に通す。欄・置き場・DB の `unplacedBeatsDoc`・離脱再読後の値と印は AI なしと一致。別場面は止めない。
- U1b（外部更新の読み直し）：同じ場面の未配置欄（中央・L）を開いたまま、変換中／入力受理済み（未反映）／編集可で未変更の各々で同じビート ID の外部更新（Grid 編集・版引継ぎ）を `unplacedBeatsStore` に読み直す→作者の未反映入力・変換中の生値を守り、追従・確定 30 ms 後の反映を維持。読み直しだけで新規前倒し・所有・後着ロック 0。欄・置き場・DB の `unplacedBeatsDoc`・離脱再読後の値と印は AI なしの M と一致。旧表示だけなら外部版を上書きせず、変換終了・反映後と同じく他の印がなければ同じ場面で AI 開始・提案表示可→読み直し・時間経過・blur だけでの変換解除、欄の生値の開始条件化、毎回の強制反映、新しい印・待ちは不可。
- U1b/5：Grid 実書込みも別に重ね、版を渡せない時は DB の Grid 分を上書きせず、作者稿と失敗の出口を M 通り維持（`sceneVersionHandoff.ts:58–80`、`sceneBodySaveRetry.ts:90–112`）。同文での変換終了、反映遅延、欄離脱、本文の変換・履歴終了、静止準備取消・strict 拒否後の解放、文書排他の成功・失敗後の解放でも同じ pending を先消し・失敗固定せず E28。解除順を入れ替え、編集可・全条件成立後だけ他入力なしで 1 回。
- U2（旧 R）：保存失敗で離脱→別 instance で「保存済みの本文を開く」→現稿を保存・確定→AI 開始要求。旧 R と旧稿の停止済み退役 AS はそのまま、現稿の仕事は決着済みとして追加書込み 0 で準備可。旧稿の再試行・消去、旧仕事だけでの拒否継続、逆に現稿だけ未確定での開始は不可。既存の文書・instance で区別不能なら**停止**（識別は足さず別途確認を推奨、別 20–35 行・pi 1–2 回、U3/5/7 と共通）。
- U2/5（O2→O6/E28）：`editorPaneStagedProse.test.tsx:1535–1579`（打鍵・帯を残して反映/破棄）、`:1615–1664`（保持後の予約維持）を維持。①直接保存 A を捕捉後保留→帯・手動 pending→A の drain 開始→dirty 中に直保存 B 追加→A 失敗→B が同じ最新世代を確定。dirty 解除時はまだ列中で表示 0、集約拒否後に他入力なしで同じ提案を 1 回表示（U2 は②1・再照合、U5 は実表示）。帯・pause 維持、再発行 0、本文書込成功・版増は B の 1 回だけ。⑥ A 単独成功も同様に 1 回。
- U2/5：② A 失敗・B なし、③両失敗は表示・再発行 0、失敗通知は M 通り。④ B 成功後、再検査前に追加入力なら表示 0、次の最新稿確定後だけ表示。後続列・交替・離脱・scope 変更時の旧表示、通常生成・比較・plain への例外漏れも 0。⑤周回上限はその場で表示 0・自動反復なしを検査。**停止**：DC:167–188,305–307 は 50 周目の末尾削除後も空を再検査せず拒否。先行失敗あり・全条件成立なら既存判定で①と区別不能。一律 0 の保証には上限識別の別契約が必要（文言判別せず、別 8–15 行・pi 1 回）。（⑤は次の行が優先）
- U2/5（E28 ⑤）：周回上限の最終周が決着→列・排他が空で現世代が確定済み、他の提案条件も成立なら同じ提案を表示 1 回。列・排他が残るか未確定なら 0。例外の文言・失敗件数での区別、自動反復は不可。最終周自体の識別が必要なら**停止**（追加せず別契約の確認を推奨、前行の別 8–15 行・pi 1 回）。
- U2/5 **残る制限・実機対照**：残列・上限後に後続が dirty→clean なら再入、通知済み・既に clean・後続失敗なら次の解除通知なし（`editorSessionStore.ts:79–107`、DC:305–307）。M も列削除を通知しないが先に表示し得る。M にない固着なら停止、解消通知は足さず別 15–25 行・pi 1–2 回。
- U2/5（O1→O2→O6）：AS 失敗/上限→直保存成功＋帯で F が残る順、ST:371–396 の失敗記録前後に確定する両順を M（帯中は AS 残を数えない）と対照。F を消さず、通常回復後の表示 1 回。M で表示できた提案の固着なら停止。
- U2/5（O7→O6）：【確】帯の保持は `ExternalEditConflictBanner.tsx:71–80` の入口検査後、S:1092–1132 で版待ち。【読】待ち中に専用差分が先着したら、版適用直前も同じ所有面を検査し既存の通知済み拒否で帯を残す。保持が先に予約した逆順は表示 0。別面と通常の直保存は変えない。
- (1) U2（準備処理）・U3（実操作）・U6（Linear）：帯なし、入力→`saveScene` 直接成功→元の debounce 発火前に AI 起動。開始直前に重複 P がなく、応答保留中に旧期限を過ぎても保存 1 回のまま、直接保存直後から版差 0。保持・通番変更・失敗残り・識別不能は書かず開始せず予約維持、通常処理による必要な保存は別に確認。
- **(1) U2（中央）/U6（Linear）逆順 O1→O2**：【確】REG:563–570 の dirty 検査は受付時。S:225–264,285–309,397–426,515–547,604–608（:288 は古い本文の印がある時だけ）、L:397–445,500–530,868–881。`documentSaveCoordinator.ts:285–307` は先行失敗でも次を呼び、列頭で dirty は再検査しない。`persistSceneBody.ts:505–545`→`scene_body.rs:658–679` は同一本文でも版を進める。
- 【読】(1) AI なし M の通常 AS と前倒しを同じ DB 場面・同じ順で対照。先行の本文捕捉後に `saveScene`（`autoApplyProse.ts:176–183` からも）→両成功・追加入力なしは各 2 回・版＋2。追加入力を直保存の捕捉前後に分け、追従 P 込みで最新稿まで保存し M より増やさない。先行失敗→後続成功でも F は別、後続失敗は呼出元へ（先行の確定は戻さず、未確定の追加入力は P）、両失敗は未保存維持。列保留中・未確定時・先行失敗時は開始 0。確定後 clean で直保存受付なら追加 0。
- U2/5/6（O2↔O6）：【確】`autoApplyProse.ts:279–295,310–354` の無人適用本体は面の直保存とは別（`persistSceneBody.ts:481–491`、`pendingSceneWrites.ts:42–65`）。【読】所有先着なら適用せず手動へ。先に発行した無人書込みは M 通り、`useEditorPaneSceneVersionHandoff.ts:115–200` の解除後再照合・dirty なら競合を試す。面の列だけで無人書込みも止めたとはしない。
- U1a/2/4/6/7：O1 確定の前後で O4 読込・O7 通知を差し込む。`tree/api.ts:1263–1295,1377–1384` の場面列・版条件を維持し、Grid 先着中は両 G 不可。①c4 通り dirty/所有中は帯、確定後 clean・AI なしなら再読込で旧要求失効（再描画前も `EditorPane.tsx:485–487,541`、L:264–272 の投影の nonce を照合）。O8 移動も現予約で再判定。U5 の E37 あらすじは `tree/api.ts:1240–1248` で既に確定した稿だけ（空→非空も）。U1b の E35/36 は `EditorPane.tsx:1201–1204`、`SceneMetaPanel.tsx:91–96`、`LinearEditorView.tsx:604` の非 entry。いずれも前倒しを跨いで未採用文の送信 0。E36 前者は①で停止、M との対照は読込中・応答中にパネルを閉じた順も必要。
- U3：実 Chromium で 2 文書を開きタブメニューから右へ移す。未保存なら保存後に移動、失敗なら元面に残る。移動待ちでのタブ替え・離脱、戻った後の旧要求不発、隣の編集可を確認。**合成のみ** `prepareSplitInlineAi.test.ts:58–75,110–289,340–477` の単面同期、両面保存・変換待ち・再判定上限、版補正、古い置換と受取先を維持。
- U3（旧 R）：保存失敗で離脱→別 instance で保存済みを開く→現稿を確定→単面で AI 開始。旧 R・旧稿の停止済み AS を残したまま通常 G を通り、現稿で 1 回だけ開始。旧稿の消去・旧仕事による拒否の固着は不可。現稿だけ未確定なら送信・開始 0。既存の識別で判別不能なら**停止**（追加せず U2 と共通の別途確認を推奨、別 20–35 行・pi 1–2 回）。
- U4/5/6：U0 の中央パレット経路に加え L の引数 slash→`sceneBeat` に選び直し。A の確定前に生成・比較を開く・差分開始は 0。直接 slash の構造挿入は両画面で送信・start 0。退役順・実 Alt+Shift・未配置ビート・旧 R 衝突も対照。開いた後の比較は下記。応答を保留し、旧 I→追加入力、前倒し保存の直前/直後で競合・hidden 化・投影変更・離脱も検査。
- U3.1（O9→O6/5）：`generateBeatAlternative.test.ts:270–311,313–337,339–355` は対象自身の対照。:201–207 の簡易データでなく `contentOverride: null`・公開の先行 Phase・読込元記録を用意し、継承・打鍵→E34→同一 Phase の後着の通常生成／比較準備で上書き確定→元だけ hidden→別案 dispatch。通常 debounce 前、context・監査・IPC の各待ちで別案だけを保留（同 :35–44 の `allow` 直前等、保存は通す）。上書きなしの M と同じく別案の `send_inline_ai_stream` の bridge 呼出・断片作成 0、監査開始済みなら取消 1・listener 残り 0。公開維持／通常保存後に元が hidden のまま同じキーで始めた別要求は各 1 送信。U3.1 は保存口まで、U4/5 は後着も実入口。
- U3.1：E33 の登録前にも同じ上書き（後着は比較を開くだけ、所有なし）、元 hidden で生成送信 0。解除後の役割推論にも同じ割込み。`inferMentionRoles.dispatch.test.ts:100–154` に倣い監査・IPC 待ちとも `send_chat_message` 0。E34 とも読込元≠解決元で片方ずつ hidden・削除・不明、同時要求の混同なし。U5 は保存不要で開いた比較→別の入力・前倒し→元 hidden→再実行も送信 0。
- U4（通常・retry）/U5（A/B 各枠）：公開の継承元→前倒し上書き後、監査待ち・IPC 待ちの各々で元を hidden 化。retry は初回成功後の再試行中、U5 は先行枠の実行中と再実行前も試す。方針・ライセンス失効も同じ位置で確認。**以降の `send_inline_ai_stream` の bridge 呼出 0**（先行分は数えない）。`inlineAiStreaming.dispatch.test.ts:107–176` に倣い枠の再利用なしで測り、公開維持と通常保存後の許可（同じキーの別要求）も確認。Linear に Phase 本文はない。
- U3.2（保存・受取の結合）/U4（実生成入口）/U5（実比較入口）：実 Chromium、Electron 境界を模擬。反映→Undo→自動保存前にキーから要求。取消応答・初読・再読の前後を別々に止め、保存待ち解除と読込完了の両順を試す。期限内成功なら取消 1 回、反映前本文・`proposed`・同一差分 1 回。閉じても旧 redo 不可、次の編集後は新履歴可。
- U3.2/4/5 **各々**で ①期限超過→別文書の生成→取消成功（反映前本文・`proposed`・延期印・旧 redo 不可）→初読後に中断→idle で再マウントし同じ提案 1 回、②応答未着でも期限で別文書は開始可・元の I は残る、③離脱/scope 変更で旧面への表示 0。読込途中の期限・重複通知・別 ID への交替も試し、全出口で優先解除、元の送信/復活・二重表示・再送 0。問 167 を保てなければ停止。
- 【読】U1：投影付きの実所有に同じ場面のロックを足す（`EditorPane.tsx:382–389,531–549`、L:356–373,851–856、DIF:276,317,706,745）。製品で投影や本文キーが不明なら開始不可。投影なしの直接登録は既存の分割・staged 条件を維持（`useBeatDragDrop.test.ts:106–176` の peer 解除後も含む）。`post-effect/liveReaderRuntime.ts:166–183` も registry を読むので、L は分割登録せず AI 内だけで本文キーを対応付ける。
- U2/3/6：`isDirtyRef` は同期で読む。AS の paused 一つで帯由来と推定せず、現面の帯と停止理由を照合。`mutationGate.captureSave()` の `editGeneration`、L の編集/読込世代を使い、保存済み初期 load と今回の確定を区別。予約・R・世代が整合しない既定値で始めない。
- U2/6（O8→O1）：AS:539–555 は文書排他時の再武装を背景保存に限る。前倒しの列登録直前に排他を取り、既存の `SaveDeferredError` で P 維持・開始 0 を試す。**列頭**でも自分の列を他者と誤認せず要求・対象を再検査。捕捉前の失効は延期、発行後は③。AI に `preexistingDraft` を渡さない。
- U4/6：`sendWhenFresh.ts:75–108` は非同期 build、DIF:353–364 は所有後にも `getProject` 待ちがある。前者は要求、後者は所有 session で失効を判定。再生成の既存 context も同じ門を通す。U0 の直 hook からの迂回、`EditorBubbleMenu.browser.test.tsx`, `InlineAIToolbar.browser.test.tsx`、`useInlineAiDiff.test.ts:259,336` も検査。
- U3.1/4/5/6（E09/32）：DIF:298–308,628–665,734–748 の再試行元 session 一致を単面でも reject 前に検査。前回生成→比較/提案表示→retry は旧送信・現差分の破棄とも 0。`inlineAiApi.ts:92–113` は中止済みでも送信口を呼べるため、設定・監査・IPC 各待ち中の中止/失効は未発行の bridge 呼出 0 を確認。
- U5（E10–16）：【確】`EditorPaneOverlays.tsx:124–134`→`AbInlineDialog.tsx:98–108,128–158` の `handleRun` は bodyWrite→`useAbComparison.ts:56–107,158–259` の run→②3。本文 start・AS 操作なし。【読】開いた後に帯/別 AI を挟み、出所・許可が有効なら初回・設定変更後の再実行は送信可否・回数が M 同等、所有・予約変化 0、採用開始 0。対象変更は閉鎖、旧採用 0。O9 禁止なら両実行で新規送信 0、再利用だけの run も区別。
- U5（E16）：【確】`useAbComparison.ts:84–101,265–282` は変更・削除（`AbConfigForm.tsx:45–55`）で該当項目を除く。同 hook:106–107,215–223,252–255 は再実行中 `runningRef` が真、完了で再利用枠も新しい項目。【読】inline だけ選択時の成功 `entry` と `id` を使い、`!runningRef.current && lastRunRef.current?.byId[id] === entry`（同文・同枠でも run を識別）と `EditorPane.tsx:1674–1698` の `isCurrent` を合わせた同じ関数を履歴後と A 後の所有公開直前（DIF:694,734）に同期検査。印・待ち不要。**接続で停止**：`AbInlineDialog.tsx:35,110–117`→`EditorPaneOverlays.tsx:51,124–134`→`EditorPane.tsx:1678–1704` は本文しか渡せない。`showProvidedText` の既存 `isCurrent` へ判定を渡す契約は足さず別承認（別 10–20 行・pi 1 回）。
- U5：履歴待ち中と、履歴完了→A の保存保留→選択枠の変更・削除・同枠再実行（進行中/完了・再利用含む）→保存成功の双方で旧候補の表示・挿入 0、新候補は再選択時だけ。保存中の閉鎖・再開、本文変更、投影変更も表示 0。他枠だけの無効化は選択項目を維持。
- U5（E16 接続停止の対照）：同じ run で履歴待ち中・A の保存待ち中にそれぞれ別枠を採用／同一枠を連打→両順で決着。採用受付を一つに限るか、履歴後と A 後の所有公開直前の両方で現在の採用操作（`chosenId` 含む）との一致を要求。表示は有効な選択だけ、旧候補の先取り・二重取得は不可。【確】`useAbComparison.ts:61–72,265–280` の `chosenId` は state のみで最新値の同期照会不可。枠 ID だけでは連打も区別不能。**停止**（接続・受付の別承認を推奨、既出 10–20 行・pi 1 回に別 8–15 行・pi 1 回を加算、合計外）。
- U5：`EditorPane.tsx:1699–1715` は**同期の false でも閉じる**。`AbInlineDialog.tsx:112–114` に false を返すところまで検査。`useAgentProseStaging.test.ts:389` は連鎖前の保存、合成の `prepareSplitInlineAi.test.ts:373` は clean の単面提案の先消しを明示。先消しのまま非同期化せず、待ちが必要なら先に保存、対象が同じで成功可能な同期区間に入ってから引き渡す。従来の同期仕様と両立できなければ期待を緩めず確認。
- U5（E30/31）：提案破棄・plain 提案反映も既存 `applying` と表示用 `applyingSession` を決定前に取得。破棄応答保留中の連打・Esc・反映・延期で発行計 1。成否とも元 session・提案 ID・面/投影・scope の照合後だけ現差分を処理。別 session 成立後の遅着（既処理エラー含む）では閉鎖・適用・連鎖 0。反映・破棄・延期とも入口の抑止と `finally` 解除は当該 session のみ（ST:531,558–559,589,607,640–646）、新決定を塞がず解かない。専用反映の再読上限→不明は再操作で照合し二重確定 0。延期の遅着は同場面の記録と現差分の閉鎖を分け、別 session の閉鎖・連鎖 0。
- U5（E29）：ID なしの中止/却下と `useAgentProseStaging.test.ts:318–412` の連鎖を維持。連鎖保存拒否→後続確定でも未 enqueue 分の自動再開は M 同様なし、次の再読で確認。
- U5（旧 R）：保存失敗で離脱→別 instance で保存済みを開く→現稿を確定→AI 開始を比較採用と専用提案で別々に試す。旧 R・旧稿の停止済み AS を保ち、現稿で各 1 回表示。旧稿消去・旧仕事だけでの表示拒否継続は不可。現稿だけ未確定なら開始・表示 0。既存の識別で判別不能なら**停止**（追加せず U2 と共通の別途確認を推奨、別 20–35 行・pi 1–2 回）。
- U5（Grid 取消）：同じ場面の未配置欄を表示→Grid で既存ビートを編集→欄が追従→保存中に Escape→書込み失敗。取消分の表示残りだけなら決着後に比較採用可・保留提案は再照合で 1 回表示（別試行）。未反映の欄入力は失わず、反映・確定前の開始、取消分の書戻し・拒否の固着は不可。置き場・欄・DB の `unplacedBeatsDoc`・離脱再読後を照合。既存の識別で判別不能なら**停止**（追加せず U1a/U1b と共通の別途確認を推奨、別 20–35 行・pi 1–2 回）。
- U7（旧 R）：保存失敗で離脱→別 instance で保存済みを開く→現稿を確定→AI 開始→離脱→静止時の書出し対象を確認。旧稿の停止済み AS だけでは開始を拒み続けず、現稿の本文・出典は DB、旧稿は R・書出し対象に残る。旧稿消去・M の静止拒否の迂回は不可。現稿だけ未確定なら開始 0。既存の識別で判別不能なら**停止**（追加せず U2 と共通の別途確認を推奨、別 20–35 行・pi 1–2 回）。
- U7（出荷判定）：U0 喪失の実入口 12＋hook 直呼び対照で AI 開始→離脱→切替境界。外部更新なしは開始後も t3 の後も作者稿・出典を DB または R に保持。S1-banner は外部更新直前に作者稿・出典が確定し、更新後の外部版を上書きしないことを t3 後にも照合。新たな喪失・M にない拒否の固着は不可。

【読】共通の判定：`作者入力→保存受付→保存結果と世代確定→start→最初の挿入→採否→離脱→strict→破壊操作` を latch で分離。DB の版・本文・ProseMirror JSON/出典、送信回数、通常/退役仕事、live dirty、R（base 有無と export の両方）、二択・採用後 Undo を照合。**静止の成否だけで緑にしない。必要な予約を消して回数を合わせない**。書込発行数と確定版の増分を各区間で別々に比較し、相殺しない。所有中の未採用本文の書込みは 0。
- **(1) 前倒し・直接保存**（U2/3/3.2、U4–7 の所有前）：所有開始までの対応仕事だけ **AI なし M の同順序以下**（今回の開始要求だけを除き、直前の Undo 等は共通）。前倒し 1 回を通常 AS 1 回に置換し、本文捕捉・直保存受付・追加入力・成否の順を揃える。開始なし（比較を開くだけ・失効含む）はその仕事の決着まで。追加入力で開始をやめても最新稿まで保存。成功でその R・仕事 0、真の失敗は元の仕事と出口を維持。
- **(2) 採用・非空却下・retry 後**（U4–7、U5 の専用・連鎖も同じ方式同士）：同じ確定稿 C から **M の同じ AI 操作**で予約・書込み・版増分を一致させる。【確】DIF:30,574–600 の `META_SKIP` は Trash Bin 用で `editorEventPolicy.ts:34–42` の除外ではない。reset 後の実削除は `useEditorPaneTipTap.ts:269–335`、L:598–649 で通常の P へ。【読】同じ DB 場面、成功・他操作なしで旧期限と採否後の debounce を過ぎるまで測り、作者入力→前倒し (1) 1 回→生成→通常の非空却下 (2) 1 回（実採用も 1 回）、空却下なら (2) 追加 0。
- **retry の境界**（E32）：DIF:628–665 の却下から次の A までは (2)。50 ms 後の次の A に引き継ぐ P/I は、予約成立を (2) で確認し、実保存は次の (1) にだけ帰属（対照は M で次の生成だけ発火させず通常保存）。既に決着または次の A なしなら (2) のみ。再生成開始後の採否はまた (2)。M の次の cancel による消失を正解にしない。
- 【読】同一条件の成功は再利用。本番目安は U5 の上限 130 行、他は各 120 行以内。**各 150 行到達、合計 1000 行超、単位・状態・印・待ち・通知機構の追加や列変更が必要と分かったら足さずに停止**。新しい破棄・許可・文言等も同様。H2 以外の特性化を変えず、途中単位の単独出荷なし。実装前に統合が基点・候補/検証台帳を固定、実装と独立受入れを分離し P2 以上を解消。今回の計画は承認/実行記録ではない。
## ⑤ 既存の P0・P1 との関係
【確】550 `verdict.prev.json`（`056781fd9`）と 557 `verdict.json`（T）の **preexisting** を M で引き直した。U0 の観測も併記。P は点検の区分。右列は【読】。**既存の破棄対象・送信先・生成範囲の仕様は変更しない。既存でも H2 の安全条件を破るなら当該 U の前で独立に直す。**

|既存問題|根拠・観測の限界|推奨との関係／別件での赤|
|---|---|---|
|P0 AI 所有開始で予約取消|【確】`useEditorPaneInlineAi.ts:109–123`／L:825–832。採否後の再予約を見込むが、【確 U0】喪失した実入口 12 件すべてで予約・timer が消え、以後本文書込 0。S3 でも復活せず|**H2 の根本原因、修正対象**。U4 で通常入口を守り、U5 で提供文も守って中央の cancel を外す。L は U6。|
|P0 書出し中の追加入力を全破棄|【確】`exportRecoveryDrafts.ts:19–38` は先に直列化、`electron/main/shellCommands.ts:676–681` で選択/書込待ち、`switchBlockedNotice.ts:32–43` → `closeUnload.ts:8–12` は成功後に世代照合なし。取消/失敗とは別。【未】実待ち中の入力|A＋はこの出口に新しく誘導しない。旧失敗の解消は保証しない。独立して JSON 作成後に別欄も変更し、未収録稿が一つでもあれば破棄も再実行もしない試験。D/E を選ぶなら先行必須。|
|P0 R だけなら Main に未保存なし|【確】AS:144–155,378–385,697–708 → `unsavedEditsBootstrap.ts:21–24` → `electron/main/unsavedEditsGuard.ts:75–97`。他の仕事もなければ fatal exit の確認対象にならない。通常の Q6 と別。【未】実異常終了|A＋は H2 分の報告空白を作らない。既存 R や他の無予約には効かない。独立して最後の仕事→R 単独→解消の boolean 通知を試す。本文や ID の追加送信は不要。|
|P0 plain 却下が作者の文を削り得る|【確】`inlineAiStore.ts:106–115,126–129`、DIF:755–778 は plain で `appendChunk` なし。`inlineAiDrift.ts:6–16` は空なら通し DIF:574–600 が旧範囲を削除。rollback:130–162 も位置だけで削り得る。【確 T】F:1508–1517,1592–1642 は交換まで、実却下は【未】|U1 で変更経路を閉じても削除の正しさは証明されない。位置が動いたまま実却下、rollback、retry を試す。作者と生成文の同じ末尾、異なる mark も含める。別の範囲修正では生成前 doc と挿入の来歴で確認、文字一致だけで削らない。**U5 前**に通常操作で残れば先に解決。|
|P1 投影変更で混在 R が復元候補|【確】`EditorPane.tsx:726–742` の layout → DIF:130–162 は削除不能でも reset → S:928–942 の passive が base を付け得る。【確 T】F:1490–1507 は B 移行時に base あり。【確 U0】S2（O試:571–585,635–669、S:937）で B 表示中に A の X＋Y が A の復元候補（base 版 0）。B の本文になった意味ではない|**既存 P1・記録のみ**。base や layout 順は直さない。発生源の対策で新しい混在 R が出ないことは U4/5 で A→B→A の表示・DB まで検査。|
|P1 表示切替直後の設定保存拒否|【確 U0】S7 単面⇄Linear の中止・却下後（O試:798–873）。幅 `editor.sceneMetaPanelWidth` の保存（300 ms 遅延）を `project-load` lease 下で流すと `get_global_settings` 拒否で静止失敗。控を検査しての拒否ではない。500 ms 待つ別試行は成功・喪失|**既存 P1・記録のみ**。`EditorPane.tsx:1214–1223`／`LinearEditorView.tsx:439–448`→`settingsStore.ts:172–190,303–323`→`lib/globalSettings/repository.ts:22–31,43–51`、`quiescenceLease.ts:300`、`ipcQueue.ts:200–209`。実切替一般に広げない（⑦）。|
|P1 全文選択 replace の範囲不足|【確】DIF:224–233,353–354,389–394 は mapping の結果でなく文字数で進む。【確 T】F:1603–1615 は「乙。」のうち「乙」のみ。DIF:518–538,582–589 の drift へ進む読み。実際の採否結果は【未】|事前保存により消失前の版は残せても、却下後の mark 付与→混在の再保存を正当化しない。単/複数 chunk、複数段落、末尾、空の replace（DIF:428–439,508–525、`stagedProsePreview.ts:84–92` は範囲が空でも元範囲の削除に進み得る）、採否・Undo・retry・再読込を検査。**U4 前**に実操作で不成立なら、実挿入位置と逆操作を別単位で先に直す。|

- 【読】特に **次の AI で前回の未採用文を前倒し保存しないこと**。【未】U0 未観察の「交換/全文置換→却下・中止・rollback→再試行または別の AI」は U4/5 前に予約発火より早く試す。前回の混在が通常予約に残るなら A はその予約の中身を区別できない。保存を早める前に上記の別修正が必要。新しい永続フラグでごまかさない。
- 【確 T】557 の introduced/unmet は、group の旧稿削除、別稿の JSON 漏れ、launcher の袋小路、復元画面の案内なし。後三者には M にも前提があるが、T の拒否/掃除そのものは M にない。**【読】** U7 では (i) AI 操作から発生しないこと、(ii) 旧 R を独立に用意した同じ面での別入力→AI 要求→保存せず閉じる/新規保存/書出しで、前倒し・新しい消去・新しい拒否を発生させないことを別に比較。M 自体の異世代重複排除や通常成功時消去は未解決。**旧 R を救済する計画とはしない**。H3/Z′・H6 も別件。
### 範囲外の既存の問題
【確】点検が見つけた P0：場面の生成後に関連 Codex を hidden にして保存しても、retry で以前の要約を再送し得る（`inlineAiContext.ts:108–123`、DIF:363,628–665、`inlineAiPhaseBody.ts:47–50`）。H2 には取り込まず、統合が別単位にするか利用者に伺う。
## ⑥ Codex 項目の画面からインライン AI に届くか
**【確 U0】実画面から届いた。** O試:440–488,635–712,714–778 の S1–3・S5・S6 で広い中央から選択バブル・slash・既定キー・パレット・A/B 候補選択を実行。S7（:798–873）は場面単面のバブル・Linear の slash。**【確】** DB-native は場面限定ではない。

|段|確認した接続と条件|
|---|---|
|広い中央|【確】`layout/panelComponents.tsx:84–86,151,174` → `CodexManagementPanel.tsx:521–524,638–660,1182–1206`。選択あり、中央タブ／確保済みでなく、`useCodexEditLock` が編集可（`codexEditLockStore.ts:91–114`）なら `contentType="codex"`、standalone、readOnly=false。詳細欄とは別。|
|対象|【確】`EditorPane.tsx:221–234,298–301,462–472,533–549,708–725,816–817`。entry では activeNode=null、`externalRootStore.ts:77–81` で file でない。読込完了・対象/スコープ一致・mount・書込可なら **dbNativeEditor は実 editor**。`useLicenseEditableSync.ts:65–70` の制限・lease・fence 等では不可。|
|選択メニュー|【確】`EditorPane.tsx:1563,1804–1814` → `EditorPaneViewport.tsx:38` → `EditorContentArea.tsx:271–276` → `EditorBubbleMenu.tsx:122,178–185,438–439`（通常は設定 ON、編集可、focus、空でない文字選択）→ `BubbleAiMenu.tsx:28–41,84–87`（表示可な選択コマンドがある時だけ）。|
|slash 直選択|【確】`useEditorPaneTipTap.ts:123–139` → `extensions.ts:246` → `SlashCommandExtension.ts:44–74`（設定、スラッシュ部分を消してイベント）→ `EditorPane.tsx:1357–1428`。`sceneBeat` は `insert-node` で構造挿入のみ。Linear も `useLinearInlineAi.ts:185–198` で同じ。|
|パレットを開く|【確】引数あり、または中央の `useEditorKeyboard.ts:52–60,80–92`（面内 focus、設定 ON、既定 Mod+Shift+Space＝`keybindings.ts:178–180`）→ `EditorPane.tsx:1098–1108,1828–1844` → `EditorPaneOverlays.tsx:112–146`。`inlineAiCommands.ts:23–29,57–60` と `InlineAIPalette.tsx:40–47,72–79,113–127,150–165` は `sceneBeat` を含む選択をそのまま渡す。表示と生成許可は別。|
|中央で `sceneBeat` を選び送信|【確】通常は `EditorPane.tsx:1574–1604` → `generate`。A/B は :1609–1668 → `AbInlineDialog.tsx:99–117` で比較を実行（②3）、採用時だけ `EditorPane.tsx:1679–1715` → `showProvidedText`。どちらの送信口にも `insert-node` 分岐なし。|
|Linear で `sceneBeat` を選び送信|【確】`LinearEditorView.tsx:530,631` → L:377–388,850–855,1478–1498。`useLinearInlineAi.ts:119–174,222–228` は引数付き slash で開き、選び直して `runGenerate` → `generate`。選択メニュー・中央のキー・A/B 配線なし。|
|生成・書込み|【確】`EditorPane.tsx:1380–1403,1575–1606` → `buildInlineAiContextForPane.ts:14–32`（tree node なしでも可）、鮮度確認 → `useEditorPaneInlineAi.ts:44–50` → `useInlineAiDiff.ts:244–275,296–345,363–394`。方針・ライセンス・投影・他 AI 等の検査後、**送信の前**に startGeneration。`inlineAiApi.ts:56–61,113–123`、`inlineAiPhaseBody.ts:50–95`、`inlineAiStreaming.ts:157–185,318–355`（上書き後は継承元を見ない。②3）→ `electron/shared/ipcContract.ts:13871–13887` → `electron/native/grimodex-node/src/lib.rs:17881`。応答 chunk で `useInlineAiDiff.ts:224–233,390–394` が TipTap 本文に挿入。DB は別経路（`useEditorPaneSave.ts:192,299–320` → `document/saveEditorDocument.ts:255,314–373`、Phase/本体の元版付き更新）。|
|他画面・到達性|【確】`tree/SceneEditor.tsx:378,419–427,474–477,541–544` の通常・別文書の左右表示も同じ pane。重複側は空枠（①c2）。file は中央・Linear とも diff hook の editor が null（`EditorPane.tsx:816–817,1292–1298`、L:854）。中央の比較準備自体は :1609–1619 で別判定。|

**【確 T】試験との差**：F:1166–1247,1375–1405 は実中央でも hook の `generate`/`showProvidedText`/`reject` を直接呼ぶ。**【確】画面で生成中の却下は一度では idle にしない**。`InlineAIToolbar.tsx:109–130,175–183` → `useAgentProseStaging.ts:588–600` → `useInlineAiDiff.ts:611–626` → `inlineAiStore.ts:144–149` でまず中止→diffShown、次の却下で reject。error からの却下は直接。【確 U0】S3 は「破棄」1 回目で中止・2 回目で idle、直呼び対照も①b。S8（O試:875–915）で hidden は送信 0・予約維持、別窓ロック・期限切れは編集不可、選択・キーで起動せず。【読】他の応答前却下も同型の可能性。【未】応答競合、全設定・頻度。**【確 V】** `CodexManagementPanel.tsx:1139–1170` → `EditorPane.tsx:297,364–367,1285,1375–1376,1822,1927–1983,2849,2860–2933,3068–3072` も entry 除外ではない。
## ⑦ リスクと版との順序
**【確 U0】標準設定で作者文を喪失。【読】版より修正を優先する提案。** Linux Chromium・sql.js メモリ内 DB・試験用 bridge・模擬ストリーム、既定 2000 ms、実時間。3 回は発生率でない。【未】実機・実 DB/AI・復旧書出しの案内/実ファイル・V 実行。macOS は試験の `shortcut()` が Control 固定（O試:714–715）で S5-key／S5-beat／S6／S8 のキー経路不可（hidden はキーなし）。【確 U0】t3 は `projectStore.ts:224–235,348–392` 順の**境界呼出**（O試:600–633、実関数で lease→AI 離脱ガード→strict→成功時のみ clear）。【確】lease 前の設定等（`genesisQuiescence.ts:28–53`、`quiescenceCoordinator.ts:251–275,315–333`）・切替要求の直列化は通さず。【未】切替 UI から次作品読込完了まで。
- 【確】`design.md` §10.1–3 は版前 40–80 行だが「拒否すれば書出しで守れる」は⑤と T で崩れた。`h2-opinions-20261212.md` の A＝見送りと②の A＝事前保存は別。【読】M での新規回帰でなく V にも同型の重大な危険。頻度・対象者数は【未】。【読】下表は④の対象を重複排除（日英 2・U3 仮新規 1 込み、幅は U4 `sendWhenFresh.ts` の要否）。① E36・④ E16/28 の停止事項、⑤別修正、再点検・判断待ちは別。成立しなければ停止し F または先行修正を再見積り、D/E に戻さない。

|版前に成立する最小構成と危険|【読】採否の境界|
|---|---|
|出荷条件案（未承認・利用者判断）|U0 喪失の実入口 12＋hook 直呼び対照のうち、外部更新なしは AI 開始後も切替境界 t3 の後も作者稿・出典を DB または R に保持。S1-banner は外部更新直前に作者稿・出典が確定し、更新後の外部版を上書きしない。新たな喪失・M にない拒否の固着なし。A＋は書込み時点を早める（確認 2）。全件で過去稿の永続保持まで求めるなら既存の保存範囲では保証できず、別途利用者判断が必要。|
|核だけは不可|U2・U3・U4–6（5 単位、本番 13–14 ファイル、加除 455–590 行、pi 8–13 回）は中央・Linear 生成 E08/18、比較採用 E16、提供文 E25–27 の開始前を守る部分。所有中の変更、継承元の見落とし、Undo 後の再提示競合が残り、依存を外して投入できない。|
|最小候補＝④全体（停止解決・受入れ後のみ）|核＋U1a/b（Grid・所有中の変更）、U3.1（E09/11–14/32–34）、U3.2（E24/28）、観察 U0・結合 U7。**11 単位／本番 9・28–29 ファイル／加除 760–1000 行／pi 19–30 回**。S1–3・S5 生成・S6・S7 喪失分と直呼びの予約取消を塞ぐ。既存 R・AI 外 c5・⑤の別件は残る。停止分込みの成立規模は【未】。|
|表示だけ clean、実は未確定／巻戻し失敗|発行した保存の世代確定と `hasPendingCoordinatedDocumentMutation` 偽を別に検査。ports でも `saveDocument` 前に R・無予約 dirty・失敗・帯を確認。`useAgentProseStaging.ts:333–338` の手動レビューは帯を解かず②1 で維持。本文・mark が戻らなければ次の保存を早めず、⑤の判定不能なら U4/5 前で停止。|
|入力・履歴外の制限|②4・③の先着を守り提案だけ E28、生成は自動再開しない。非 staged で入口を経ない直接 dispatch や履歴外・`inlineAiInsert` の印だけの新規拡張は防げない。製品操作で通れば U1 で停止。|
|継承元の検査漏れ|②3 の全進行要求で監査後・IPC 待ち後も元の Phase を照合。hidden/不明なら以後送信 0。別要求の許可・監査終端を維持。新しい権限・送信先・本文ログ・プロセスなし。|
|対象が広く、単独では緑でも組合せで破綻|【確 T】旧報告の F 73 件と H2 3 並列は合格、指定 9 領域の完了は未確認、それでも点検不合格。【読】U7 は変更 H2 をポート別の Chromium 3 並列、hooks/editor/application/lib/project/workspace/settings/ai-audit/profile-egress の関連試験と組み合わせる。実画面の操作を含まない緑、テストの順序依存は不可。|
### 利用者に先に確認すること（すべて提案、未承認）
統合が一括確認（問 222・236）。⑤の別修正・問 135/167・受取先・既存試験の期待・旧 R 回収・保存範囲や寿命・復元 JSON・不可逆操作・権限や送信先・契約/schema/IPC・閾値緩和・信頼境界の弱化・静止条件の変更は含めない。必要が生じた時だけ止めて別途確認する。
1. **版・方式**：U0 の限界を踏まえ上記の順序・出荷条件と A＋を選ぶか。未修正で出す場合は消失リスクと⑧の制約を受け入れるか。
2. **保存と待ち方**：通常保存の対象の作者稿だけを AI 操作時に前倒ししてよいか。比較・提案の表示前にも版が進み、その後の実採否で通常保存も起こり得る。②1 の重複だけは書かない。待ち中の編集は許し、変化・上限（案 10 秒）で元要求を取りやめる。
3. **送信中止**：継承時に始めた要求は、誰の保存で上書きされても継承元が禁止・不明なら、retry・比較の残り枠・ビート生成・役割推論・別案を含め以後の送信を止めてよいか。通常保存後の別要求には広げない。
4. **再提示優先**：Undo 後の前倒しでは上記期限まで他の開始を見送り、取消成功なら元の AI を自動再開せず再操作に委ねてよいか。期限後は M と同じで、別の AI が進行中なら次の再読込まで差分が出ないことがある。
5. **操作制限**：所有中は同じ本文の並べ替え・未配置ビート（Grid の追加・編集も）を入口で止め、下書き・確定・未配置欄の変換や置き場への反映が先なら AI を見送ってよいか。裏で確定/破棄しない。
6. **案内**：次の日英案を使ってよいか（すべて未承認。実装者は決定しない）。
   - AI 先、Grid 入力を止めた時：「この場面の AI 編集が終わってから、もう一度ビートを編集してください。」／“Finish AI editing in this scene, then try editing the beat again.”
   - Grid 先：「グリッドのビート編集が終わっていません。保存または取り消しが完了してから、もう一度 AI をお試しください。」／“A beat edit is pending in the grid. Once saving or cancellation finishes, try AI again.”
   - 保存未確認・期限超過で他の通知なし：「本文の保存を確認できず、AI を開始しませんでした。保存を確認してから、もう一度お試しください。」／“AI didn’t start because the text couldn’t be confirmed as saved. Check that it’s saved, then try again.”
   - 同じ本文の並べ替え・未配置ビートを止めた時：「AI 編集が終わってから、もう一度操作してください。」／“Try again after AI editing ends.”
   - 再提示優先で別の開始を止めた時：「前の提案を確認中です。少し待ってから、もう一度お試しください。」／“Checking the previous suggestion. Please wait a moment and try again.”

【確】`ja.json:4393–4398`、`en.json:4401–4406` は左右前提で Grid 先・生成中も説明せず、`ja.json:4386`、`en.json:4394` も単面に不適。【確】`ja.json:4908,4912`、`en.json:4920,4924` は実失敗と切替用で延期には不適。【読】変更（欄未反映含む）・他の生成・変換は `ja.json:4383–4385`、`en.json:4391–4393`、【読】E36 先着は `ja.json:4394`、`en.json:4402`、出所不明は `ja.json:4381`、`en.json:4389` 等②3 の既存理由で足りる。比較再実行は G で止めない。
## ⑧ 直さない場合に画面について言える事実
**【読】失いうるのは AI の候補だけでなく、最後の保存後に作者が入力した本文・修正と出典。** その場で入力欄から即消えるとは限らない。「離脱後に画面から取り出せない」「最後のメモリ上の写しまで消える」を分ける。以下は掲載文ではなく、統合が案内を判断するための事実。

|問い|どこまで言えるか|
|---|---|
|どこで、いつか|【確】⑥の編集可能な Codex 管理画面の広い中央。本体/Phase の本文が対象。詳細欄・一覧・AI チャット一般ではない。通常の自動保存の遅延は設定可、既定 2000 ms（`useEditorSettings.ts:49`, `EditorCategory.tsx:174`）。【確 U0】未保存で生成/差分表示→予約取消。DB 場面でも①b を確認。【読】毎回発生、2 秒待てば必ず安全、とは言えない。|
|離脱のきっかけは何か|【確】広い表示でパネル自体の表示域が 1200px 未満になると中央が外れる。ウィンドウ幅の閾値ではない。別項目選択も旧本文を外す。帯は必須でない。通常の editor 枠閉鎖にはガードがある（①）。【確 T0】F:1055–1111 は差分を入れて帯→幅縮小→再表示。【確 T】F:1490,1592 は帯なしの項目変更・幅縮小も含む。親ごとの破棄は通常の閉じる操作の証拠ではない。|
|採用または却下すれば十分か|【確】生成中の却下はまず中止。差分表示後の却下とは別。【確 U0】初回応答前の中止→却下では新予約なし（S3・S7、①b、⑥）。【読】見た目から差分が消えても、そのまま離脱してよいとは言えない。部分結果・error・retry・採用後は実際の保存を別に確認する。|
|広げ直すと戻せるか|【確】M では所有中と判定した R は base なしで二択に出ない。idle 後等で有効な base が残れば二択に出る場合もある。**「保存済みの本文を開く」は旧稿を保存する操作ではない**。V はこの二択なし。【確 U0】S1 は幅往復で二択なし。S2 は混在候補（⑤）。S3 は A に戻ると二択、t3 でボタンが残っても候補なし。|
|書き出しで必ず守れるか|【確】M で復旧書出しは終了失敗画面と切替拒否後の通知から（④R3）。R だけでは静止を拒まない。成功は拒否通知の経路に入らず、失敗時にも常設の取り出し口ではない（⑤）。【未】案内の実表示。【読】二択にも出ない稿は、離脱時点で利用者が取り出せるとは約束できない。|
|何で最後の写しが消えるか|【確】M では作品/作業場の切替・バックアップ復元で R を全消去する点がある（④Q1–3）。復元は成功前にも消す。終了するとメモリは残らない。AI 中に直接これらの操作が常にできるわけではなく、先に幅変更等で外れた後ならガード対象がなくなる。【確 U0】喪失時は t2 でなく静止成功後の clear で控・書からも消滅（⑦の境界）。V の作品/作業場は①、復元は【未】。|
|Ctrl+S / ⌘S は有効か|【確】既定 `Mod+S`、面内 focus が必要（`keybindings.ts:176`, `useEditorKeyboard.ts:52–60`）。`EditorPane.tsx:1064–1096` は所有 AI 中は拒否、idle 後も `flush({editorStaysOpen:true})` のみ。P なら前倒し可能、I は待ち、帯等なら失敗し得る。**予約・実行中・失敗が全てない (b) では AS:753–785 は保存を発行しない**。entry は直後に return、場面の手動 revision は本文保存とは別。外部の `saveScene` とも別。【確 V】同 `useEditorKeyboard.ts:58–60`、`EditorPane.tsx:1601–1624` と AS:425 も空なら同じ。|
|何を確認できるか|【確】`EditorPane.tsx:1814–1824` → `EditorPaneStatusBar.tsx:152–162` は entry でも保存中→未保存→保存済みの優先順（`ja.json:4175–4177`）。予約表示ではない。`useEditorPaneTipTap.ts:104–106,325–335` で dirty、S:397–423 で世代確定時に解除、AI の cancel だけでは解除しない。【確 V】`EditorPane.tsx:3057–3058`、同 status bar:152–161 も表示。【読】(b) では未保存表示が続き得る。再表示後の「保存済み」は今の面の状態で、消えた旧稿の証明ではない。|
### 避け方の限界
- 【確 U0】S4-saved（O試:635–669）は 2200 ms 待ち AI 前に版 1、X は DB に残り Y なし。S4-clean は未入力。【読】この原因を避けるには、未保存分がある間はその本文でインライン AI を開始しない。**AI を呼ぶ前**に、打ち終えた同じ本文が表示されたまま、競合や失敗がなく、未保存から「保存済み」になったことを確かめる。確認できなければ使わない。本文を変えない選択/キー操作を選ぶ。`/` は入力と削除自体で新たな変更を作り得る。既に不安な状態なら幅・項目を変える前に見えている作者文を別途手元に控える。これは mark や履歴の復旧ではない。
- 【読】①(b) 後でも、同じ書込可能な面で次の実編集が正常に `schedule` されれば保存が再開し得る。ただし却下後の混在、帯、書込制限、lease もある。**空白を足して戻す・Ctrl+S・採用/却下だけを確実な復旧手段にしない**。AI を使わないことは H2 の回避であって他の消失防止の保証ではない。
- 【未】⑦の限界に加え、他 entry、実際の終了・交換・復元の最終結果。hook 直呼びや境界呼出を実機 UI 通しの再現と書かない。
## 付録：持ち主の全組合せ／入口ごとの門

**表 1【読】**　行は進行中 X→後着 Y。列は X の決着（③の持ち主に帰属）、セルはその順での Y の処置（無記名は Y が担当、数字付き O は引渡先）。＝は M の規則を維持（根拠は③の X・Y 両行）、＋は H2 の条件・前倒しで変わる分岐。試験 ID は④の U 列の各番号＋行＋列。両表とも保存は④(1) 所有前、(2) 採否・retry 後を別計上。
同じ対象を優先し、別対象は独立（O3 の優先と O6 の所有枠は全体）。「止」は見送り、解除後は新操作のみ。例外は受取中の提案（E28 で再照合、旧開始権は使わない）。発行済みは元の主が決着まで持つ。t は期限では権利だけ、離脱では旧面も失効。O5 は開く時と採用時、実行だけは表 2 の送信条件。O8 の受付停止は lease 中のみ。

|X→Y|U|s 成功|f 失敗・不明|c 取消・撤回|t 期限切れ・離脱|
|---|---|---|---|---|---|
|O1→O1|2/6|＋(1) 既存 I は合流のみ、次 P は通常追従|＝F、延期 P|＝取消世代を再武装せず|＝退役 flush、失敗保持|
|O1→O2|2/6|＋(1) dirty で受けた後続は再捕捉（同稿計 2 回）、確定後 clean 受付なら追加 0|＝列続行、F は別|＝取消は直列を消さない|＝発行分は旧 session 照合|
|O1→O3|3.2/4/5|＋取消成立なら通知へ|＋優先解放、再送なし|＝未消費なら監視のまま|＋現対象の遅着は通常通知|
|O1→O4|1a/2/6/7|＋前倒し後の版で読込、確定中は両 G 止|＝本文 F と分離、旧版の拒否は O4|＝下書きを消さない|＝欄が外れれば O8|
|O1→O5|5|＋確定後だけ開く|＋開かず候補適用も止|＋旧要求止|＋開かず旧候補は失効|
|O1→O6|2/3/4/5/6|＋同世代確定なら G、提案は AS 決着通知→E28|＋失敗・上限でも通知。F・延期・隔離は止、後続の直保存で F は消えない（U2/5）。AS 回復時 E28|＋未確定は止|＋開始権だけ失効|
|O1→O7|2/4/6/7|＋確定後 clean・AI なしの通知は reload、dirty/AI なら帯、既存帯は維持|＝帯と F を維持|＝帯は解かない|＝退役失敗も保持|
|O1→O8|3/7|＋確定分だけ解消、移動時も現 dirty・残予約で判定|＝strict 再試行か拒否|＝明示対象だけ除外|＝退役 I を追う|
|O1→O9|3.1/4/5|＋上書き前から進行する各要求の出所を照合|＋保存依頼元は送信止、別要求は自身の出所で判定|＋元の許可で再開せず|＋遅着確定でも別要求の出所は残る|
|O1→O10|1b/2/6|＋捕捉後の変更は次 P/O4、旧開始止|＝入力を F と別に保持|＝新入力は新予約|＝生きた面だけ受付|
|O2→O1|2/6|＋(1) AI 準備時だけ確定済み通常 P 解消、追加 0|＋P/F 維持、前倒し止|＋照合不能なら P 維持|＝元の退役条件で処理|
|O2→O2|2/6|＝各受付を順に再捕捉|＝後続は列で独立|＝後続を巻き込まない|＝旧 session 照合|
|O2→O3|3.2/5|＝中央の通常直保存で取消成立かつ現 binding なら通知。現面への専用反映成功は監視を設定、L は通知元でない|＝失敗で redo 解放|＝非該当なら通常保存|＝旧面に表示しない|
|O2→O4|1a/7|＝下書きは別、場面の書込列・版照合は共通|＝下書きは独立|＝欄を捨てない|＝外れた欄だけ O8|
|O2→O5|5|＋直列中は開く/採用止、後は再判定|＋未確定で止|＋版不明で止|＋旧面へ採用止|
|O2→O6|2/3/5/6|＋面の列中は止。提案は排他を除き③の drain 決着（成否とも）→`attempting` 解除→E28 で 1 回検査。列・排他なし、最新世代確定・②1 なら帯維持、追加書込 0、専用表示 1。無人は別途版照合|＋A 失敗→B 同世代確定も同じ。B なし・両失敗・再入力・列/排他残りは表示 0、上限含め再 drain なし。次の通知なし・最終周空も④U2/5①–⑥|＋証拠なしで止、交替先を消さない|＋旧要求止、旧面・旧 scope の継続無効|
|O2→O7|2/5|＝版違いなら帯|＝保持失敗は帯継続|＝勝手に帯を解かない|＝旧応答で新面を解かない|
|O2→O8|7|＝列の決着を確認|＝strict は観測した失敗・上限で拒否。後続確定で当回を成功にせず、次回は再収集|＝列を勝手に中断しない|＝退役の鮮度を照合|
|O2→O9|3.1|＝通常保存後に始めた別要求は現行判定、＋進行中は固定元も照合|＝元の出所で判定|＝上書き済みとしない|＝別要求へ引き継がない|
|O2→O10|1b/2/6|＝捕捉後の変更は O1/O4|＝最新稿を残す|＝新入力は独立|＝旧面には入れない|
|O3→O1|2/3.2|＋取消保存に合流、再送なし|＝F、通常再試行だけ|＝確定的対象外のみ通常へ|＋未着 I は残す|
|O3→O2|2/3.2|＝後続は通常列、監視再消費なし|＝後続は別決着|＝通常列のまま|＝発行分を止めない|
|O3→O3|3.2/5|＋同一 ID 一度、別 ID は再照合|＋失敗分だけ解放|＋置換済みの優先を解放|＋旧完了で新優先を解かない|
|O3→O4|1a/5|＋入力先着なら表示止|＝下書き保持|＝下書き独立|＋優先解除、欄に干渉せず|
|O3→O5|3.2/5|＋元の比較止、採用も優先に譲る|＋旧比較再開なし|＋通常保存なら有効分のみ|＋旧要求止、新操作可|
|O3→O6|3.2/4/5|＋優先中は同じ再提示だけ提案 G。優先解除で残る pending は E28|＋優先解除、失敗分止|＋通常保存なら元の G|＋期限で新開始可、遅着は通常受取、離脱先へ移さない|
|O3→O7|3.2/5|＋帯維持、表示は提案 G|＝競合保持、再送なし|＝帯に従う|＋優先だけ解放|
|O3→O8|3.2/7|＋優先解放、実保存は strict|＝失敗保持|＋開始権は戻さず|＋応答待ちと優先を分離|
|O3→O9|3.1/3.2|＋再提示も現権限照合|＋不許可なら表示止|＋通常移行も再照合|＋遅着に旧許可を使わない|
|O3→O10|1b/3.2|＝次編集まで旧 redo 禁止|＝redo 解放|＝通常移行なら解放|＝実保存中は抑止継続|
|O4→O1|1a/2/6|＋先着中は前倒し止、解消後再判定|＋未取消なら止|＋実決着まで止|＋再試行分だけ止|
|O4→O2|1a/7|＝直保存は通常の版照合|＝下書きの失敗とは別|＝書戻しとも場面単位に直列|＝旧面への版反映なし|
|O4→O3|1a/3.2/5|＋解消後だけ再提示可|＋未取消は表示止|＋実決着後に再照合|＋優先の延長なし|
|O4→O4|1a|＝Enter/blur 合流、別欄は直列|＝未取消は再試行可|＋旧取消で別欄を解かない|＋旧完了で新世代を解かない|
|O4→O5|1a/5|＋確定後に開く/採用可|＋未取消なら止|＋実決着まで止|＋再試行中も止|
|O4→O6|1a/3/5/6|＋未入力か最新確定後なら両 G へ。最後の印・場面列の両方が解けた時に E28|＋未取消は止、取消済みは解放|＋先行・戻しの成否決着で解放|＋取消済みは決着後解放、他は再試行へ|
|O4→O7|1a/7|＝版引継ぎ、帯は独立|＝失敗分を帯で捨てない|＝取消書戻しも版照合|＝別面の帯を解かない|
|O4→O8|1a/7|＝既存 flush へ合流|＋未取消は参加者、取消済みは決着で解放|＋参加解除後も実決着で印終了|＋未取消の失敗だけ参加者保持|
|O4→O9|1a/3|＝設定は別、保存を許可扱いせず|＝許可と下書きは独立|＝設定に触れない|＝新対象で読み直す|
|O4→O10|1a/1b|＝次入力は新世代|＝変更は O4 に残す|＝閉じた欄に入力なし|＝新欄は別の主|
|O5→O1|2/5|＋開く前・採用前は (1)、実行は不干渉|＝枠失敗は予約不変|＝閉鎖は保存取消でない|＝旧面は通常退役|
|O5→O2|2/5|＋準備の前倒しと直保存は (1) 両順、実行は列に不干渉|＝枠と別決着|＝直保存は継続|＝旧列で決着|
|O5→O3|3.2/5|＋採用は優先に譲る|＝再提示は独立|＝閉鎖で優先を消さない|＋元比較は復活なし|
|O5→O4|1a/5|＋欄が先なら採用止|＝下書き独立|＝下書き保持|＝欄が外れれば O8|
|O5→O5|5|＋再実行も各枠照合、選択再検査|＋失敗枠は採用止、再実行は再照合|＋旧選択止、再利用は送信なし|＋閉じた候補は適用止|
|O5→O6|3/5|＋候補は履歴後と A 後の G 直前に同じ選択項目・対象を照合（E16）。他 AI は独立|＋失敗枠は開始止、履歴記録の失敗だけでは止めない|＋未採用なら所有なし|＋旧面で開始止|
|O5→O7|5|＋実行は不干渉、帯で採用止|＝帯保持|＝閉鎖で帯を消さない|＝旧面の処理は O8|
|O5→O8|5/7|＋投影変更で閉鎖、旧採用止|＝監査の終端は別|＝閉鎖は通信終了でない|＝発行済みは監査側|
|O5→O9|3.1/5|＋他要求が上書きしても開く前の出所で各新規枠を照合|＋不明なら後続送信止|＋次の実送信で再照合|＋別比較へ出所を流用せず|
|O5→O10|1b/5|＋変更後は旧候補止|＝編集は独立|＝編集の予約を残す|＝旧面への変更なし|
|O6→O1|2/4/5/6|【確 U0】喪失全場面で予約→所有時取消、以後本文書込 0。＋(1) 所有時 C、(2) 通常の実採用 P、専用は O2|＋error 中も C|＋(2) 空却下追加 0、非空削除 P、retry は次 A と区分|＋準備中は元の仕事、所有中 C|
|O6→O2|2/5/6|＋前倒し後 clean なら通常直保存は素通り。所有中は通常書込・無人適用 0、専用反映は E31|＝error 中も通常本文を拒否|＝通常直保存は解除後 dirty 時のみ。＋連鎖は E29（延期なし）|＝元の列で決着|
|O6→O3|3.2/5|＋取消成功で元要求失効|＋失敗で優先解放|＝専用反映前なら監視を作らない|＋遅着に優先を戻さない|
|O6→O4|1a/6|＋所有中は読込後も入力止|＋error 中も止|＋解放後は新操作|＋旧読込で開かない|
|O6→O5|3/5|＋別所有なら開く/採用止|＋error 中も止|＋旧開始権は復活なし|＋新要求のみ可|
|O6→O6|3/4/5/6|＋先着一人。idle 復帰で pending は E28、次候補は E29|＋retry は同じ生成だけ|＋中止は表示、通常却下後は新要求。提案の破棄・延期は E30/31|＋旧 timer・chunk・決定の遅着で新差分を閉じない|
|O6→O7|2/5/6|＋準備中は O1→O7、所有中は clean でも帯と pause|＝error でも帯あり|＝却下で帯を消さない|＋準備失効、仕事は O1|
|O6→O8|3/5/7|＋(1) 所有 C、(2) 通常の実採否後 P、専用保存は O2 を検査|＋error は所有、保存 F は別|＋空却下 C のまま|＋旧開始失効、I は O1|
|O6→O9|3.1/4/5/6|＋先行 E33/34 も含め上書き前の各出所と現許可を照合|＋不明なら送信止|＋旧送信を再開せず|＋所有終了で別要求の束縛を解かない|
|O6→O10|1a/1b/5/6|＋準備中の欄入力は可、両 G で再検査、所有後は変更前に止|＋error 中も止|＋中止中は止、解除後可|＋旧面へ遅着適用せず|
|O7→O1|2/6|＋保持後 P は重複解消不可、解決まで pause|＝帯と P/F 維持|＝明示再読込は対象だけ取消|＝退役の失敗保持|
|O7→O2|2/5/6|＋版取得後に所有再検査、保持予約|＝保持失敗は帯継続|＝勝手な上書きなし|＝旧 binding 照合|
|O7→O3|3.2/5|＋帯だけなら提案 G|＋未保存なら表示止|＋再読込なら旧表示止|＋優先解放、DB 提案保持|
|O7→O4|1a/7|＝欄の版照合を維持|＝欄の失敗は別管理|＝帯操作で欄を捨てない|＝未取消は参加者へ|
|O7→O5|5|＋通常の開く/採用止|＋帯中は採用止|＋解決後も旧稿を照合|＋旧候補適用止|
|O7→O6|2/3/5/6|＋帯だけ提案 G、先着保持 P は止、後着保持は拒否。帯・pause 反映後と解除後、保存決着は別に E28|＋理由不明なら両 G 止|＋再読込で失効|＋新投影で再判定|
|O7→O7|2/7|＝解決した帯だけ外す|＝失敗した帯を残す|＝再読込確定までは保持|＝別面の帯を解かない|
|O7→O8|7|＝解決後の予約を検査|＝未解決仕事は拒否|＝再読込結果を検査|＝退役 P/F は保持|
|O7→O9|3.1/5|＝許可変更は独立|＝帯の失敗で許可せず|＝現設定を維持|＝新対象の設定で判定|
|O7→O10|1b/6|＝編集可なら停止中 P|＝受理分を保持|＝明示再読込は O7|＝旧面には入れない|
|O8→O1|2/6/7|＋strict は既存分だけ、文書排他で前倒し延期|＝失敗保持|＝解放後通常受付|＝退役で決着|
|O8→O2|2/7|＝列を静止対象に含む|＝新しい許可を出さない|＝解放後に通常受付|＝旧列の鮮度検査|
|O8→O3|3.2/7|＋優先なし、取消保存は継続。別件の R は O8→O8（Q1 成功→clear）|＋優先復活なし|＋次の受取は再照合|＋旧通知で表示なし|
|O8→O4|1a/7|＋読込後に受付再検査|＋参加者が未取消分保持|＋旧読込は再開せず|＋取消済みは決着で解放|
|O8→O5|5/7|＋開始権失効、旧採用止|＋古い要求を再開せず|＋新操作で再判定|＋旧面の候補失効|
|O8→O6|1b/3/5/7|＋静止準備・lease・文書排他中は両 G 止。解除→編集可で同じ提案のみ E28、欄は O8→O10|＋拒否でも最終解放・受付復帰で同じ再検査、旧開始なし|＋準備取消も受付復帰を確認、新操作可|＋旧 session 失効、移行・終了先に表示なし|
|O8→O7|7|＝元の競合判定|＝失敗と帯を保持|＝解除後も帯は別|＝旧面に再読込なし|
|O8→O8|7|＝各 Q の専有・終了条件。【確 U0】Q1 境界の静止成功→clear 直後 t3 で X は DB・控・書・候の 4 か所から消滅（DB は元から未反映）|＝拒否、旧仕事維持|＝権限を解放|＝次の scope へ旧稿を流さない|
|O8→O9|3.1/7|＝新対象は現設定|＝権限を付け足さない|＝設定を戻さない|＝旧許可を持ち越さない|
|O8→O10|1a/1b/5/7|＋実 Chromium：未配置欄の変換→静止 lease で読取専用（新受付止）→終了を DOM で記録→解除・編集可→O10→O6。欄・置き場・保存済みビートを照合|＋静止拒否後も解除時に同じ判定|＋旧操作を再生せず|＋欄の監視解除、離脱先へ遅着させず|
|O9→O1|2/3.1|＋依頼元の送信不可なら前倒し止、別要求の出所は個別保持|＋不明も止|＋新要求だけ再判定|＝発行済み保存は継続|
|O9→O2|2/6|＝通常の書込権を検査|＝送信判定で直保存を代替せず|＝元の許可条件|＝元の列で決着|
|O9→O3|3.2/5|＋表示不可なら優先解放|＋不明も解放|＋自動再送なし|＋旧権限で表示なし|
|O9→O4|1a|＝AI 許可と欄は別|＝欄を捨てない|＝再送を生まない|＝未取消は参加者へ|
|O9→O5|3.1/5|＋比較準備の上書きでも先行 E33/34 の元を維持|＋不明・束縛なしも止|＋禁止後の新規枠は止|＋別要求は別の束縛|
|O9→O6|3.1/4/5/6|＋E34 先着→同一 Phase の O6/O5 前倒し→継承元 hidden→別案 dispatch 0|＋生成・retry も禁止・不明なら止|＋撤回後は監査・IPC 待ちとも止|＋保存側の失効後も先行要求は固定元を検査|
|O9→O7|7|＝帯は許可と独立|＝帯を維持|＝自動解決なし|＝元対象で処理|
|O9→O8|7|＝既存 strict|＝設定不明を新拒否にせず|＝権限を緩めない|＝旧 scope の終処理|
|O9→O9|3.1|＋本体・対象・各出所を再検査|＋一つ不明でも送信止|＋最新値を再検査|＋古い判定結果を使わない|
|O9→O10|1b/3.1|＝編集権と送信権を分離、＋E33/34 は各固定元も照合|＋禁止・不明なら未発行分 0|＋撤回後の役割推論も止|＝旧対象へ適用なし|
|O10→O1|1b/2/6|＋未配置欄の変換・未反映中は前倒し止、反映は通常 P|＝受理済み分は残す|＝未変更なら予約を足さない|＝元の予約を退役|
|O10→O2|2/6|＝dirty 時に列へ|＝未確定を成功扱いせず|＝clean なら書かない|＝旧面の handler 解除|
|O10→O3|1b/3.2|＝次の編集で redo 解放|＝失敗操作で新しい取消なし|＝未変更は監視継続|＝面解除で監視を外す|
|O10→O4|1a|＋入力受理と同時に抑止|＋未受理分で塞がない|＋取消は O4 の決着へ|＋未取消は参加者へ|
|O10→O5|1b/5|＋履歴処理・欄の変換/未反映中は開く/採用止、実行は別|＋不明な範囲へ採用止|＋変化なしなら再判定|＋旧候補を捨てる|
|O10→O6|1a/1b/3/4/5/6|＋欄別 `isEditorComposing`・反映未完了は A 前・捕捉前・両 G で止。O8 後も最後が end なら固着を除外、一致・保存確定で同場面の通常生成・比較準備・提案表示可。E36 は①で停止|＋終了証拠なしの変換・再開・不一致・不明は時間で解かず、受理分はロックしない|＋解消後は新操作、提案は欄終了・反映・履歴終了→E28|＋旧開始なし、反映済み P は通常退役|
|O10→O7|1b/2/6|＝dirty は帯と pause、欄不一致時は版引継ぎの既存条件を維持|＝受理済み分保持|＝clean は既存の再読込|＝旧面への反映なし|
|O10→O8|1a/1b/7|＝予約・参加者を検査|＝未解決なら拒否|＝明示対象のみ除外|＝元の主で退役|
|O10→O9|3.1/4/5|＋E33 登録前・役割推論、E34 先着→同一 Phase の前倒し→元 hidden でも dispatch 0|＝編集失敗で許可しない|＝撤回前の許可を流用せず|＝別対象で再判定|
|O10→O10|1a/1b|＝同じ履歴単位、未配置欄の遅延反映は O10、Grid は O4|＝先の受理分を維持|＝未変更は履歴を増やさず|＝旧操作を次の面に渡さない|

【確】M と同じ `src` の試験外で `rg 'startGeneration|showProvidedText|generate\(|showAgentProse|requestResurface|dispatchAb|runAb|sendInlineAiStream|streamInlineAiText|send_inline_ai_stream'` から props・別名・enqueue 元へ逆引き。`showAgentProse`・`dispatchAb` という実名はなく E20–29・E11–16 が該当。
**表 2**　【確】M の呼出行、【読】入口から到達する門。＋は M に足す検査（A/G は単面に相当する門なし）、＝は維持、なしはその段では行わない。出＝②3、決＝面・session・投影・編集権・lease と採用範囲、専＝専用適用。試験は U＋E 番号＋列。EP＝`EditorPane.tsx`、ST＝`useAgentProseStaging.ts`、LI＝`useLinearInlineAi.ts`、PA＝`InlineAIPalette.tsx`、AB＝`AbInlineDialog.tsx`、比較 hook＝`useAbComparison.ts`。

|入口・M の呼び手|準備|所有直前|送信直前|採用時|結末・接続先|U|
|---|---|---|---|---|---|---|
|E01 選択→即時 `BubbleAiMenu.tsx:32–41,84–87`→EP:1563,1357–1403|＋A|＋G|＋出|＋決|rewrite/shorten/expand→E08。【確 U0】S1–3 書直|0/4|
|E02 選択→引数 tone/translate、EP:1368–1373|なし|なし|なし|なし|開くだけ、E06/07/10|0/4/5|
|E03 slash クリック/Enter `SlashCommandPopup.tsx:74–76,101–103,182`→`SlashCommandExtension.ts:61–74`→EP:1417–1428,1357–1403|＋A|＋G|＋出|＋決|即時は削除後 E08。引数ありは E02 と同じ。【確 U0】S5-slash 続き生成|0/4|
|E04 slash 直選択 `sceneBeat` EP:1359–1367、LI:185–198|なし|なし|なし|なし|構造挿入のみ、作者操作 O10。【確 U0】中央 S5-insert 送信 0・予約維持|0/1b/6|
|E05 設定キー `useEditorKeyboard.ts:52–60,80–92`→EP:1098–1108,1828–1834|なし|なし|なし|なし|パレットを開くだけ。既定は⑥。【確 U0】S5-key 既定キー→E06|0/4|
|E06 中央パレット Enter/▶ PA:72–75,135–165→EP:1574–1606|＋A|＋G|＋出|＋決|全通常コマンド→E08。【確 U0】S5-key ▶で続き生成|0/4|
|E07 同じボタン/Enter で `sceneBeat` PA:40–47,113–127→EP:1603|＋A|＋G|＋出|＋決|構造挿入でなく E08。【確 U0】S5-beat で到達|0/4|
|E08 中央・L `generate` EP:1401,1603、LI:160、DIF:665→244–345,364|＋A|＋G|＋出|＋決|同じ準備を重ねず :308 で所有→E09|3/4/6|
|E09 `generateInlineAi`→`sendInlineAiStream` `inlineAiApi.ts:38–58,92–123`、`inlineAiStreamLoader.ts:8–11`|なし|なし|＋出|なし|所有済み。`inlineAiStreaming.ts:85–102,315–355` で実送信、遅い中止も照合|3.1/4/6|
|E10 パレット A/B（通常・`sceneBeat` 各々）PA:77–80,150–156→EP:1609–1668|＋A 前に出所固定|なし|なし|なし|DB の比較準備・束縛・開くまで。後着保存を跨いでも E11 以降へ同じ出所。【確 U0】S6 `sceneBeat`→比較 2 送信、予約あり|0/5|
|E11 初回実行 `EditorPaneOverlays.tsx:124–134`→AB:98–108,150–158|なし|なし|＋出|なし|唯一の実行ボタン、bodyWrite→run→E13|5|
|E12 同じボタン再実行、設定変更/枠増減 AB:128–158、`AbConfigForm.tsx:45–62`、比較 hook:84–108|なし|なし|＋出|なし|二重 run は runningRef で抑止、失効枠も E13|5|
|E13 `runAbComparison` 比較 hook:108–187→`abHarness.ts:209–248,312–329`|なし|なし|＋出|なし|逐次。新規各枠は E14、再利用は E15|3.1/5|
|E14 `createInlineAbDispatcher` AB:63–71→`abDispatchers.ts:103–132`→`streamInlineAiText.ts:75–82`|なし|なし|＋出|なし|各枠の bodyWrite と E09 の送信口。開始権を取らない|3.1/5|
|E15 再利用枠 比較 hook:114–155、`abHarness.ts:248–305`|なし|なし|なし|なし|監査はあるが dispatch なし。選択は E16|5|
|E16 各枠の採用 `AbCompareColumn.tsx:111–114`→`AbComparePanel.tsx:48–51`→AB:110–117→比較 hook:265–282→EP:1679–1715|＋履歴後照合→A|＋A 後・公開直前も同じ枠/run・対象照合→G|なし|＋候補・決|接続は④U5 で停止。現候補だけ E26、本文確定は E30。【確 U0】S6 候補選択で差分・予約取消|5|
|E17 中央 file のキー→PA→EP:816–817,1574–1619,1829–1834|なし|なし|＋出|なし|通常/採用は DIF:249–251,672–675 の null で止。比較だけ開ける条件なら E11–15、file 保存を足さない|0/5|
|E18 Linear slash 直生成 LI:185–230,117–160|＋A|＋G|＋出|＋決|DB block→E08、構造挿入は E04。【確 U0】S7-linear 系 slash で続き生成|0/6|
|E19 Linear 引数→選び直し→Enter/▶（`sceneBeat` 含む）L:1478–1498、LI:166–174,222–228|＋A|＋G|＋出|＋決|E08。比較ボタンなし、file は L:854, LI:119,199|0/6|
|E20 agent `propose_scene_body` `toolExecutors.ts:1092–1137,1333`|なし|なし|なし|なし|insert/append を enqueue するだけ→E25/26|5|
|E21 MCP 等の live `externalWriteFeed.ts:394–420`、`autoAcceptFeed.ts:42–93`|なし|なし|なし|なし|無人適用は O2、未適用だけ enqueue→E25/26|2/5|
|E22 起動時の未処理分 `projectRuntimeComposition.ts:88–96`→`autoAcceptFeed.ts:101–132`|なし|なし|なし|なし|現 scope の未適用分だけ→E25/26|5|
|E23 mount/再選択 ST:190–280、`prose.ts:151–175`|なし|なし|なし|なし|抑止・最新 ID 再読後 enqueue→E25/26|5|
|E24 Undo→保存→`requestResurface` S:457–462→`proseStagingStore.ts:42–46`→ST:280–296|なし|なし|なし|なし|③の優先と期限。通知自体は表示でなく E23→E25|3.2/4/5|
|E25 pending→ports あり ST:301–306,332–459、`useEditorPaneInlineAi.ts:73–108`|＋A|＋提案 G|なし|E31 別判定|insert/append/replace、事前保存は一度、E27→E31|1a/5|
|E26 ports なし ST:309–328、比較 EP:1699–1715|＋A|＋G|なし|＋決|plain。提案は非同期の先消し禁止、単面も E28（両面表示は不要）。比較は pending なし。E27→E30|5|
|E27 `showProvidedText` ST:316,418、EP:1699→DIF:672–828|＋A|＋G/提案 G|なし|＋決/専|提供文は無送信。専用捕捉成立時だけ例外、:734 で所有|3/5|
|E28 再照合 ST:347–396,462–476、③O2–4/8/10|＋A|＋G/提案 G|なし|E30/31|本文 transaction・変換終了・dirty・AS・Beat 終了、欄 idle/反映・Grid 解消・帯/lease/優先解除→`retry`。直保存中は先消し・失敗固定前に `awaitCoordinatedDocumentMutationsForDocuments([key])`。成否とも `attempting` 解除→`retry` 1 回。列・排他・AS 残なし、U2 の最新世代確定（先行失敗→後続確定も可）、同一 pending 参照・受取面・scope で E25/26。表示は一度、失効・交替・離脱で終了。保存再発行・再 drain なし、上限・次の契機なしは④U2/5|1a/1b/2/3.2/5|
|E29 決定後の連鎖 ST:501–522,536–600、`applyStagedProse.ts:233–239,325,346–352,393–401`|＋A|＋G/提案 G|なし|E30/31|(2) 現対象だけ連鎖保存（ports は条件付、plain は直）→再読。拒否で当該連鎖終了、未 enqueue 分に E28 なし。次の A (1) と二重計上しない。専用競合の再提示は再読込後 E25、replace 再利用なし。延期・旧応答から連鎖なし|3.2/5|
|E30 通常/比較/plain の反映ボタン・Tab、破棄/中止・Esc EP:1838–1842、L:1493–1495、`InlineAIToolbar.tsx:109–130,157–183`|なし|なし|なし|＋決|DIF:480–626、ST:552–600。中止はまだ所有。(2) 通常の実採用・非空却下 P、空却下追加 0。ID 付き plain だけ反映・破棄の非同期決定も＋E31 と同じ再入・返答照合→E29、延期は E31|4/5/6|
|E31 専用の反映/再照合・破棄・あとで 同 toolbar:157–199、ST:530–640|なし|なし|なし|＋再入抑止を元 session に限定。＝専用反映/再照合、＝延期、＋破棄|反映だけ (2) 専用保存・不明時再照合 `applyStagedProse.ts:201–305,328–401`。読取上限でも不明なら反映操作で再照合、破棄・延期不可。延期は同場面で記録、現 session だけ閉じ、連鎖なし（ST:625–639）。破棄 ST:588–601 は M にない `applying` 取得と成否両方の返答時照合を U5 で追加。元 session・提案・面・scope 一致時だけ閉じて E29、連打・旧応答は無効|5|
|E32 両 toolbar の retry（差分/error）同 :199–208、EP:1842、L:1495、LI:264→DIF:628–665|＋A|＋G|＋出|＋決|同じ生成 session のみ (2) 却下→50 ms 後 E08 (1)→再生成後 (2)。提供文で前の生成を拾わない|3.1/4/5/6|
|E33 Beat 生成/再生成/再試行 `SceneBeatNodeView.tsx:78–85,203–233,473–474,597–598,670–673`→`useBeatGeneration.ts:283–291,395–427`|＋:291 で出所固定、A なし|なし|＋出（役割推論も）|なし|O10。登録前と解除後 :462,487–497→`inferMentionRoles.ts:67–86` も O9。本文 AI の所有なし|1b/3.1|
|E34 同メニュー別案 `SceneBeatNodeView.tsx:253–266,458–460`→`generateBeatAlternative.ts:41–43,66–85,111–119`|＋:43 で出所固定、A なし|なし|＋出|なし|O9→O6/5：E34 先着→同一 Phase の生成/比較準備の前倒し→継承元 hidden→別案 dispatch 0、断片作成 0|1b/3.1|
|E35 末尾配置と生成 `UnplacedBeatItem.tsx:262–265,409–411`→`generateBeatOnce.ts:40–48,111–115`|なし|なし|＝場面の別送信|なし|O10。配置後の保存を跨いでも Phase なし、`insertBeatStream.ts:104–105,157` を検査|1b|
|E36 あらすじ相互生成 `BeatsHeader.tsx:87–93,142–144`→`generateBeatsFromSynopsis.ts:77–106,126–146`、`SynopsisHeader.tsx:47–73,108–127`→`generateSynopsisFromBeats.ts:57–67`|なし|なし|＝場面の別送信|なし|Phase なし。前者は結果追加までの O10 先着を保証できず①で停止。後者は配置済み指示からあらすじへ|1b|
|E37 別系統の同名呼出 `synopsisSuggestionStore.ts:63,76–98`、`AbChatDialog.tsx:83–86,142,221`|なし|なし|＝chat 側|なし|`chatContentGeneration.ts:22–69` は保存後の場面 DB 本文、`abDispatchers.ts:46–63` は入力 prompt。Phase・本文 start なし|0/5|
