# H2 計画：作者の未保存分を誰が保存するか

**結論【読】**　作者の保存予約を AI 開始時に取り消すのが根。Codex の広い中央からもコード上は届く。
- 推奨 A＋：作者の最新稿の保存を確認できなければ AI を始めない。未採用の間は同じ本文への変更を防ぎ、予約を取り消さない。
- 開始時の master から 8 単位（本番 6、加除 410–550 行）、pi 9–15 回。旧枝からは試験のみ選ぶ。静止の拒否は増やさない。
- 次版の前に実画面経路を試験し、修正は原則版の後。通常操作で消失を確認したら版より修正を優先。
- 要確認：版との順序・前倒し保存と待ち方・操作制限・不足時の案内・既存問題の先行修正。

**根拠の凡例（表も同じ）**　【確】確認済み（コード・試験の記述／過去報告の観測。今回の再実行ではない）、【読】読み（未再現。提案・見積り・将来の受入れもこちら）、【未】未確認。行番号は版ごとに記載。

【確】M＝調査開始時の cwd＝origin/master `b92460dfe`、T＝旧枝 `3f04b4104`（T0＝その祖先、527 `93576c40b`）、V＝v2.0.10 `eeaf8b14f`。以下 **版を省いた印は M**。パスは原則 `src/`、editor は `features/editor/`（AI はその `inlineAi/`）、一意なファイル名は親を省略。試験 F＝`features/codex/retainedEditorDraft.browser.test.tsx`。静止＝strict quiescence、控え R＝`retainedRecoveryDrafts`、面＝1 編集欄、投影＝今その面に読み込んだ対象。着手後に origin/master は `d0843127c` に進んだ。年表関連で `treeStore.ts` の export 等に差分、下記の保存・静止処理に差分なし。M の行と混ぜず、取込みはしない。

## ① 根本原因

**【読】破れは、未確定の作者の最新世代を保存する仕事を、保存確定・同じ稿への引継ぎ・本人の破棄のどれもないまま、AI の非 idle 化だけで取り消せること。** dirty と予約は別。面がある間は本文が残り、消えるのはまず予約。後の `onUpdate` は必ずしも来ず、面の登録も外れると R が唯一の写しになる。R の一括消去は最後の引き金であって、そこで稿を推定し直すのは遅い。

### 予約と控えの流れ

【確】M の `src`（試験を除く）で `useAutoSave\(|createAutoSave\(|onRetire|\.retire\(`、`schedule|cancel|pause|resume|flush` と alias/ref、`retainEditorRecoveryDraft\(`、AI の `startGeneration|reset|showProvidedText` を逆引き。R を作る面は下の 2 種だけ。AS＝`hooks/useAutoSave.ts`、S＝`useEditorPaneSave.ts`、L＝`LinearSceneBlock.tsx`、DIF＝`useInlineAiDiff.ts`、REG＝`editorSaveRegistry.ts`、LOAD＝`useEditorPaneDocumentLoad.ts`。全行【確】、末列の帰結の推定は【読】。

|対象|呼出点（行）、失う／失わない条件|
|---|---|
|共通|AS:697–729,741–802,851–868。`schedule` は lease 等で false、通常 pending。`pause` は timer だけ止める。`resume` は pending があれば再武装。`cancel` は timer・pending・failed・隔離・許可を落とす（in-flight は止めない）。`flush` は実行中を待ち、停止/隔離＋仕事なら拒否、仕事なしなら **dirty を見ず成功**。|
|退役|S:559–567 / L:533–540 → AS:884–917 で onRetire（保存セッションの境界固定）→退役登録→flush。成功で finalize、失敗で保持。AS:193–310,394–448 は全件/種別/対象/退役 flush、全体・文書破棄 cancel、復元時の旧面 pause/cancel。`hasRetiringSave` (127–134) と未解決判定 (330–348,378–385,811–822) は別。|
|中央 schedule|`useEditorPaneTipTap.ts:269–335`（docChanged、書込可、非 rollback・所有 AI 外、staged 確定は別）、`useEditorPaneLiveSync.ts:185–189,248–280`（mirror/未配置ビート）、S:614,638,757,910,1132（事前保存、戻す、分割失敗の再調整、peer 採用、保持）。通常入力は戻り値未確認、復元は成立してから旧 R を外す。|
|中央 cancel / pause|`EditorPane.tsx:1308,1318–1320` → `useEditorPaneInlineAi.ts:109–123`（所有者の非 idle で cancel）、帯は pause/resume。S:903（保存済み peer）、1001–1006（明示破棄で dirty も解除）、1172–1174（再読込）、LOAD:297–308,325–328,355–369（外部 reload は流さず取消、文書/同文書再投影は flush 後に取消）。|
|中央 flush|`EditorPane.tsx:1065–1096` 手動、`useEditorPaneTitle.ts:107` 題名保存時、LOAD 上記、S:606–618 条件付き handler。REG:468–521,563–570 → S:604–608 通常の外部 `saveScene` 等は dirty なら予約なしでも直接 saveFn。AI 所有中は S:299–309 で拒否。`TabBar.tsx:745`、`moveTabAfterSave.ts:59–65`、`ChatPanel.tsx:193–215` 等で救える場合あり。**自動的に全離脱で呼ばれない**。|
|中央と詳細の引渡し|LOAD:213 → `useCenterBodyPaneClaims.ts:51–73,101–126`。面が外れると登録済みの対象 AS を流し、失敗でも claim は解除する。再読込時は詳細の登録・退役保存も待つ。`useCenterBodyHandoff.ts:144` も entity flush。`previousSceneSave.ts:60–93` は退役書込みの完了待ち。いずれも無主の R から予約を作らない。|
|Linear|L:543–565,598–649,713–735（帯 pause/resume、保持、入力、未配置ビート）、829（所有 AI で cancel）、868–894（通常の直接 handler・layout cleanup の R、base なし）、974–994（破棄・dirty 解除）、554,1156,1301–1308（再読込）。L:410–420 も AI 中は保存拒否。`useLinearInlineAi.ts:90–108,199–222,236–254` で投影変更・旧所有・離脱時に rollback。|
|別の AS|残る 9 個は詳細等。`CodexDetailContent.tsx:844–986,1128–1237,1276–78,1577–98`、`DetailsTab.tsx:554–665,887–925,999–1030`、`useDetailValueSave.tsx:154–307`、`SnippetDetailContent.tsx:476,594,651,818–844,911–913,1024–27,1191`、`ChronicleInspector.tsx:249–311`、`ChronicleDetailField.tsx:345–374,434–487,549`、`{codex,phase,snippet}DraftRestore.ts:132–133/138–180/116–128`。各自の予約・停止・破棄であり本文 R の作成者でも引受先でもない。|

### 無主になる分岐（同じ版・本文・出典 mark を保持する仕事で判定する）

- **(a) 所有中に外れる。**【確】DIF:244–345,674–784 の start はストリーム（挿入/replace）、提供済み文（A/B・agent）共通の非 idle 入口。上記 effect が走った時点で pending/failed が消える。`editorEventPolicy.ts:13–42` は所有中の更新を捨てる。S:621–633,920–950,979–990 は dirty で生きた editor なら R を採り登録を外す。所有中は base なし。`EditorPane.tsx:620,853–864` の後続 cleanup の巻戻しより先に採り得る。【確 T0】F:1055–1111 は帯あり・混在・二択なし・静止成功→掃除の直接呼び。【確 T】F:1592–1643 は帯なし含む混在を確認（T の静止結果は別）。【読】生成中・部分中止後・error のままも同じ。最初の chunk がなくてもよい。外れた時に書き出し画面へ自動遷移はしない。
- **(b) idle に戻っても仕事なし。**【確】DIF:210–214,428–466,561–626。初回前の中止→却下（⑥）、空応答、無生成の error を閉じると、範囲なし/空で装飾更新だけになり得る。`onUpdate` に必要な実変更がない。【確 T】F:1375–1431 `rejectBeforeFirstChunk`/P0-1 は dirty・予約なし→同一面 A→B→A。【読】その後の打鍵/外部保存なしなら AI ガードも既に解け、通常の離脱で発生。binding が残れば (a) と違い base 付きにもなるが、「保存済みを開く」は旧稿を保存しない。
- **(c1) 採用・却下・再生成。**【確】DIF:480–555,561–667 は reset 後の実変更（採用の元文削除/出典付与、却下の生成範囲削除）が通れば通常再予約。空範囲、印なし、投影失効、`rollbackInlineAiSession` (115–166、preventUpdate)、hidden 拒否・書込失効 (408–466) では保証なし。retry は reject→50 ms 後に再生成、間に中止/変更もある。`inlineAiDrift.ts:6–16,45–69` は不一致時に両文を残し、一意なら印を付ける。【読】変更なしは (b)、出直せばまた (a)、印が付けば逆に却下した文ごと保存し得る。全文選択 replace は⑤。cancel 前に idle に戻っただけなら既存の仕事が残る場合もある。
- **(c2) 適用済みの防御と穴。**【確】`prepareSplitInlineAi.ts:40–47,97–152` は同じ DB tree 本文を開いた複数面だけ。DIF:320–345,781–828 の他は直行可能。`useEditorPaneInlineAi.ts:73–108`、`useAgentProseStaging.ts:301–338,401–476,501–519,588–637`：Electron DB 場面の ports ありは単面未保存時に事前保存、分割は既存準備、連鎖にも保存あり。非分割・ports なしは pending を先に外し plain 表示、A/B 採用も plain。`captureStagedBase` 付きは専用適用/再読込であり plain でない。**比較と agent は同じ入口ではない**。【読】事前保存済みなら開始前の喪失なし。場面単面・Linear の普通の生成にはそれがなく (a)(b) が成立し得る。file・詳細・構造挿入はこの連鎖外。
- **(c3) 表示中の変更。**【確】`InlineAIDiffPlugin.ts:129–158` は生成/差分/error の所有面で通常打鍵・paste を通さないが、非 staged で `addToHistory:false` を通す。`reorder/ParagraphReorderExtension.ts:175,213,224,262`、`reorderHistorySession.ts:59,113`、`inlineAiPeerGuard.ts:21–50,53–65` は peer と所有面が別。未配置ビートは中央と Linear の条件も違う（上表）。【読】並べ替え等が通れば予約だけでなく dirty すら立たず R なしにもなる。中央のビート等が途中で再予約しても次の status 変更で再取消の余地。開始前保存だけでは覆えない。【未】実操作別の通過は U0。
- **(c4) 実行中・競合。**【確】AS:518–587,596–668。延期は通常 pending に戻るが cancelEpoch を跨げば戻らず、隔離/失敗は仕事を持つ。S:397–426,539–547、`document/mutationGate.ts:118–141`、L:500–527、`document/editorSaveResult.ts:17` は最新世代の確定時だけ dirty/R を解く。【読】旧世代の書込中に追加入力→cancel→旧成功だけでは最新稿は無主。反対にその稿が確定すれば消失なし。`documentWriteNotification.ts:25–41` は dirty/AI なら競合、clean なら再読込。帯の pause 自体は原因でなく、仕事があれば退役後も拒否（H1）、取消後なら止める仕事なし。外部ファイルの書戻しも R の再予約ではない。
- **(c5) AI 外で同じ終状態になり得る境界。**【確】LOAD:306–308,355–369,599,744–758,762–837、S:637–641,928–976、L:1150–1171,1292–1308。再読込中断、失敗復帰/単なる依存変更の重複 R、`schedule=false` のまま dirty、未確定結果の後続なしも区別。明示破棄や保存済みの重複は作者の唯一の未保存稿とは限らない。【読】再読込失敗時に旧 binding/面を失うケース、lease と入力の隙間、直接保存と未解決の R の共存は独立の候補。**【未】** 実到達・唯一の写しかは U0 の対照。AI のない同型喪失を検出しても今回の入口対策で直ったとしない。

【確】並べ替えの overlay は `EditorPane.tsx:819–822` で entry では停止。`beat/insertBeatStream.ts:104–105,157` は所有者も検査済み。対して `inlineAiPeerGuard.ts:53–77` の未配置ビート停止は同じ key かつ分割または staged の時だけ。`inlineAiStore.ts:121` は `editorDocumentRegistry.ts:8–43` に依存し、`EditorPane.tsx:685–704` は tree を登録するが L:1069 は別の registry。中央 `useEditorPaneLiveSync.ts:248–280` は変更で予約、L:713–735 は AI 中なら予約しない。**【読】** U1 は既存の `isEditorBusyWithInlineAi` と `blockUnplacedBeatEditing` を生かし、L は分割登録ではなく本文キーだけを対応付ける。`beat/generateBeatsFromSynopsis.ts:126–146` は解除まで結果を待つ。新たに無期限の待ちを広げない。競合する処理の進行中は AI を始めない方を優先し、無期限待ち/結果喪失なら停止。

【確 T】F:1281–1300 `生きた差分表示中の面は予約なしでも作品切替の静止を拒む` と 557 報告の本番変更前の観測（`056781fd9`）：広幅のまま lease＋strict を直接開始すると、生きた面の dirty で `unresolved-editor` 1 件、巻戻し後の作者文を書き出せた。T0 F:1100,1106 の `[再現しなかった]` は「離脱後に**拒否する**」という予想が外れた意味で、消失鎖を否定しない。いずれも実切替 UI 通しではない。

### 何が面を外すか・版差

|入口|ガードと実際の境界|
|---|---|
|Codex|【確】`CodexManagementPanel.tsx:634–658,1149–1163,1182–1206` は **コンテナ** 幅 <1200px で無条件に wide を外し、<400px は stack 分岐自体が中央なし。選択なし・centerTab/claimed も外す。`:585,721–727,764,830–863,875–914`（要求、クリック/キー、作成・削除・複製・参照等）→ `codexStore.ts:353–362` は異なる選択に外部競合ガードのみ。別項目は同じ pane で投影/登録を替える（真の unmount 不要）。Phase・時点/nonce も `EditorPane.tsx:501–549,726–743`。|
|枠・親|【確】`layoutStore.ts:648–701,935–948,1602` の editor 閉鎖・preset 等には pending ガード、**ツールの toggle は別分岐**。`CenterContent.tsx:60–82,200`、`AnimatedSlotPanel.tsx:69–110` は非表示と親ごと外れる場合が別（最大化だけで unmount としない）。`workspace/store.ts:188–189` は直接 launcher へ。【読】slot 消滅/移動・親再構築・ロックや scope 切替で面/投影が外れる。全操作が無条件とは言わない。|
|本文・Linear|【確】`tabStore.ts:359,402–422,462–479,540–598,645`、`treeStore.ts:1294,1310`、`ExternalEditConflictBanner.tsx:56,72` にガード。`toggleLinearModeAfterSave.ts:30–62` は分割から入る時には追加保存、単面/戻りは別。`SceneEditor.tsx:229,369–418,469–544` は通常/分割・phone/zen で投影が変わり、AI 所有側を選ぶ配慮あり。`LinearEditorView.tsx:149–178,507–536` は dirty/競合を仮想行に固定。**スクロールだけで dirty が消えるとは言えない**。【読】(b) 後の表示切替・枠閉鎖・タブ替え、場面一覧からの脱落、親破棄が候補。|
|静止成功後|【確】`quiescenceCoordinator.ts:208–239` は AS 等と生きた dirty を検査、REG:335–341 の R 自体は検査しない。`projectStore.ts:389–392`、`workspaceOpenLifecycle.ts:165,406`、`backupRestoreAuthority.ts:137–142` が clear。終了はメモリ寿命。pending のまま直接切り替えるガードは③。|
|公開版|【確 V】`EditorPane.tsx:1848–1852,848–856`、L:614–616,672、DIF:457–496、AS:410–425、`CodexManagementPanel.tsx:637`、REG:64,263–269,302–303、`projectStore.ts:531–532`、`workspace/store.ts:234–237`。取消→dirty 控え→空 flush→静止後消去と幅条件は同じ。base/二択はなく、作業場は native open **前**に消す。【確】M は hook 分離、LOAD:441–445,547–569 の二択、作業場の消去が後段、復元にも clear。【未】V の復元での同じ消去（`src` の同名 clear 呼出は作品/作業場のみ）、両版の実機頻度。【読】新規回帰ではない。|

## ② 方式の比較と推奨

### 比較

【読】M からの本番加除計、試験別。①の記号を使用。Q＝④の静止の全呼び手。窓＝`scene-writes` 等の待ち中／最後の検査後から破壊的操作までの離脱。**後者は検査を一段ずらしても消えない**（【確】`quiescenceProviders.ts:116–125` は段内並列、`quiescenceCoordinator.ts:208–239`、`workspaceOpenLifecycle.ts:164–199,318–323,406`）。

|案|効く・残る|作者の文・未採用 AI・見える変化|本番目安と主ファイル／文言|Q と窓|
|---|---|---|---|---|
|A 事前保存|全 start で確認すれば (a)(b)(c1–2,4) の**開始前**。途中の変更 c3、既存の無主 c5 は別|作者分だけを先に保存。単なる await、古い入力で送信、再試行の強制、既存混在稿の再予約は不可。保存時間分待つ|約 350–460、AS・S・L・EditorPane・両 AI hook・DIF・比較/提案。既存表示優先|拒否追加なし。開始済みなら保存済み、準備中なら元の予約。c3 と lease 競合に追加条件が必要|
|B (i) idle 再予約|空却下等 (b) の一部だけ。非 idle 離脱 (a)、c1 の曖昧な終了、c3–5 は残る|idle は本文の証明でない。混在稿に書込権を与える。非 idle のまま再予約すると拒否/退役失敗。見た目が同じでも危険|25–55、`useEditorPaneInlineAi.ts`, S, L。追加文なし|Q の途中で schedule 不成立。待ち・最終後とも不可|
|C (ii)(iii) 離脱ガード|選択前に guard、幅縮小を所有解除まで待つと (a) の一部。idle の (b)、他面・投影変更・親撤去は残る|狭いまま広幅、操作不能や toolbar が隠れるリスク。生成文は保存しないが孤立リスクは残る|45–90、`codexStore.ts`, `CodexManagementPanel.tsx`、既存 pending 通知。<400 の stack も同時に遅らせる必要|Q は不変。lease で rollback→idle になれば遅延が解ける。両窓不可|
|D 拒否を作り直す|R になった (a)(b)(c) の後段。R 不採取、混在の識別は解けない|旧稿も新稿も別に保護しない限り、別稿消去・JSON 欠落。混在は復元不可。launcher/復元/各操作に出口が要る|計 480–760 程度、下記。文言/破棄方針の確認が必要になり得る|全 Q に拒否を増やす。段内検査だけでは待ちも最終後も不可。離脱を含む変更受付の封鎖まで必要|
|E 退役時 pause（B′）|既存仕事ありの H1 には有効。消えた (a)(b) を戻せず、同一面交換はそもそも退役しない|停止だけなら混在保存は避けるが解消の出口なし。再開なら混在・競合上書き。D と同じ行き止まり|素案 20–40、AS・S・L、追加文なし。成立させるには引継ぎ 100–170＋D 相当|Q を拒ませる方式。後付け予約は両窓不可|
|F 提案を doc 外に描く|プレビューだけ別表示にすれば (a)(b) と混在自体をなくせる。c5 は独立|予約を消さずに済む。段落境界・縦書き・選択・Undo・出典・時間記録・staged の原子適用まで見直し。表示と採用の不一致リスク|600–1000 以上、`InlineAIDiffPlugin.ts`, DIF, `stagedProsePreview.ts`, `applyStagedProse.ts`, 両面・装飾 CSS ほか。新文は必須でない|通常保存が続けば両窓の AI 由来分を防げる。Q の書込禁止条件を分離。A の前提不成立時の再設計候補|

【確】B/E の限界：DIF:130–162 は消さず reset し得る。DIF:505–538,577–600 の reset は実変更**前**、drift なら未採用文が残る。`inlineAiDrift.ts:45–69`。AS:709–729 は単一の paused を帯と共用。**中央は** S:559 で登録した AS の passive cleanup（AS:888–915）が S:920–950 の passive cleanup より前に退役・flush を開始する順。空なら AS:780 で即返り、`.then` の finalize 自体は後続 microtask。**Linear は逆**に L:868–894 の layout cleanup が passive より先。【読】どちらも pause に生成能力はない。onRetire に前倒ししても AS:722 と base なしの出口問題は残る。E は現行のままでは成立しない。

【確 T】557 点検 `verdict.json`（tip `3f04b4104`）は REG:384,440、`workspaceOpenLifecycle.ts:476`, `BackupRestoreSection.tsx:102` を不合格とした。【確】M の REG:284–309,344–367、`EditorPane.tsx:347`、LOAD:563–569 は (文書,instance) と生きた稿優先・旧稿維持。【読】D なら少なくとも (1) 読込世代を live/退役/復元/保存完了/個別破棄まで貫通（REG,S,LOAD,L,AS 150–220）、(2) 異世代を両方 export、書出し中の変更を全参加者含め照合、変化時は破棄も再実行もしない（REG,`exportRecoveryDrafts.ts`,`switchBlockedNotice.ts`,`closeUnload.ts` 等 120–200）、(3) launcher と復元元の通知・取消・再試行、他 Q の退路（上記 UI と `LauncherScreen.tsx` 等 110–180）、(4) `quiescenceCoordinator.ts` で待ち後の同時検査と lease 中の引継ぎ保護 100–160。どれかを省くと別の消失か恒久拒否に替わる。JSON 形式変更・新しい破棄は決めない。

### 推奨 A＋：作者の保存が終わってから、変更できないプレビューに入る

【読】入口ごとのガードや R 回収ではなく、**AI が本文を借りられるのは、作者の最新世代が確定済みで、所有中に別の作者変更を受けない間だけ**とする。待つのは AI 開始側。保存・静止側は AI 準備を待たない。B+C でも (b) の離脱直前と c3 が残る。A＋は C の表示変更、D の拒否・識別変更、cleanup での本文加工を要さない。

1. **既存の仕事だけ流す。**【確】S:604–618 は `saveDocument(key, canSave)` の時だけ dirty なら schedule→単発 flush。REG:478–495 は全 handler を呼び、未登録なら何も保存しない。S:518–531 は実際の本文捕捉直前にも確認、L:513–540,868–882 の通常 handler は同等でない。AS:800–821,875–876 の status は failed と pending を区別しない。【読】新規の単面準備は本人の AS に限定。通常の未処理 debounce を `flush({editorStaysOpen:true, canSaveBeforeInlineAi})` で一度早める。AS 内の timer/pending・inFlight・lastFailed を読んで、進行中は既存 drain の結果だけ待つ（AS:752–769 の通常 flush は合流後に次の pending まで取り得るので使い分ける）。停止/失敗なら再送しない（`flush` はそのままだと AS:781–785 で再送するので内部で分ける）。他面を `saveScene(id)` で巻き込まない。**dirty なのに仕事なしは自動再予約しない**。混在や旧 R を保存成功で消さないため、既に R のある同一文書には新しい前倒しを書かず通常処理に任せる。新規の静止拒否にはしない。既存の分割/ports でも予約の有無・旧 R と失敗を先に照合し、既存の保存手順を重ねず最終条件を共有。
2. **成功判定は Promise でない。**【確】AS:539–555,621–645 は `SaveDeferredError` を再武装して resolve し得る。S:397–426 と L:500–511 の dirty 解除は世代確定。`documentSaveCoordinator.ts:151–158,276–307` には AS 外の列もある。【読】開始要求で対象面、読み込み（中央は `loadedDocumentKeyRef` のオブジェクト、Linear は `loadGenerationRef`）、投影・scope、編集世代、doc/選択、要求 ID を固定。保存に伴う版進行は許すが、A→B→A、世代変更、失効、IME、他の書込・帯・隔離、未完の直接保存なら始めない。**生きた面の同期 dirtyRef=false、当該 AS と同文書に仕事なし、同じ世代の確定**が必要。登録なしや通知の boolean、画面の saving 消滅だけを証明にしない。保存済みで仕事のない通常ケースは待ちも書込みも 0。
3. **入口を二段で守る。**【確】DIF:308,734 が所有開始の 2 点。`sendWhenFresh.ts:75–108` は context 構築時だけの鮮度、`inlineAiPhaseBody.ts:47–95` は継承元の秘匿も検査、`saveEditorDocument.ts:321–331` は Phase の上書きを作る。【読】通常/Linear/比較は準備後に現行の context 構築と権限検査を通し、送信前の build 中に変更なら再入場せず中止。**準備前にも元の本文の送信可否を確認**し、保存で継承元の秘匿判定が変わっても不可を可にしない。retry は既存 prompt の対象/選択が保てる時だけ。A/B は比較開始前と採用時、agent は表示直前。DIF の両 start 直前に再び同期で全条件（対象・世代・選択/replace 元・IME・busy・Beat・ライセンス・方針・lease・分割面構成も）を検査、**次の await より前に** owner 公開。単面から分割になったら中止。raw hook への迂回も U0 で捕捉。
4. **所有中の保存禁止は残し、破壊的 cancel は外す。**【確】S:299–309/L:410–420 と `editorEventPolicy.ts:13–42` は別の防御。【読】単に cancel だけ先に外すと AI 中に走る予約が失敗し、rollback 後の再試行が混在を保存し得る。先に所有面の履歴外の利用者操作（並べ替え等）・未配置ビートを開始前で止め、プラグインでも限定。許すのは当該プレビューと必要な非本文変更・検証済みの版補正のみ。既存 staged の専用確定は維持。採用後の実変更は通常保存。却下/中止/離脱で生成文を消して再保存する新経路は作らない。既存の範囲誤りは⑤の独立条件。
5. **待ち方。**【読】保存待ち中は通常編集可、生成表示・送信・差分・自動再送なし。追加入力なら次の通常予約を残し元の AI 操作は終了。帯と既存の自動保存エラーを優先、変化/変換/競合する生成は既存の対応する通知。黙った保留や「左右」を単面に使わない。**【確】**`locales/ja.json:4175–4177,4382–4387,4908–4912`, `en.json:4390–4395`。**【未】** 未通知の延期・期限超過・仕事なし等を既存の未保存表示だけで判別できるか（特に Linear）。不足時の案は⑦。

## ③ 入口 × ライフサイクル（GDX-PRECHECK-001 の前提表）

【読】M に対する実装前提。P＝pending（停止含む）、I＝in-flight、F＝failed（隔離含む）、C＝登録済み clean、Ø＝absent。**C は単独で保存の証明でない**。A＝②の準備、G＝同期最終条件、所有＝生成/表示/error、R は①。以下の「失効」は AI の開始権だけを捨て、作者の保存を cancel しない。成功後に消すのは**その保存が確定した稿のみ**、失敗時に仕事/R を消さない。

【確】`paneSessionBinding.ts:11–15`、`EditorPane.tsx:357–389`、L:319–327,352–372,560、`quiescenceLease.ts:397–414,433–460,499–504`。React の readOnly 反映より早い準備中にも `canScheduleQuiescenceMutation()` は false になり得る。`editorSessionStore.ts:79–109` は生きた dirty の集計で R の集計ではない。

|入口・開始|持ち主と受付|再入・割込み|離脱・失敗|後始末・終端の条件|
|---|---|---|---|---|
|【読】準備共通、制限確認後・本文捕捉前|面が開始要求を持つ。P→本人の I、I→共有、F はそのまま、C→G、Ø/未読込は不可|同じ要求は一つ。違う面も所有公開時に一人だけ。別要求が所有→解除まで進んでも古い要求を復活させない|編集・選択/投影・権限・帯・IME・lease・離脱・期限で失効。IPC 拒否・延期・隔離・未確定では送信も挿入も 0|ID/期限/購読を全出口で解除。遅着は保存だけ既存所有者が処理。新しい再起動状態なし|
|【読】Codex 本体/Phase、snippet、年表、DB 場面/ノートの選択メニュー・slash・キー/引数パレット|構造挿入は AI 外。通常/replace とも A→context→G。slash の削除後の世代も対象|二重起動・保存待ちの打鍵は新規送信しない。対象が変われば再構築で新稿に乗り換えない|保存失敗は F/帯、context/秘匿失敗は開始なし。待ち中の外れは通常の退役|確定 C にだけ start。要求を session に渡し、未採用中の本文書込なし|
|【読】同一 tree 分割/相手の増減|既存 `prepareSplitInlineAi` が両側 P/I を処理し両面 C＋G。片方だけの成功不可|再構成・別面編集・変換中は既存の有限再判定。追加の二重 flush なし|片面 F/帯/離脱/期限なら中止、各面の仕事維持|両面確定後に owner 一人。別文書は凍結しない|
|【読】A/B 比較開始→選択→plain 提供|準備後に比較を開く。比較だけは本文の所有なし。候補採用時も対象 doc/範囲・G を検査|選択連打・dialog 閉鎖・比較中の変更で古い候補を入れない|false で適用不可。保存待ちで黙って閉じない。変更済みなら既存の失効動作。履歴選択は本文確定扱いしない|比較側の実行/監査は既存担当、差分開始成功で比較を閉じる。本文はまだ C|
|【読】agent/MCP の mount・再表示通知・連鎖、単面/分割、insert/append/replace|pending は提案側。ports（専用の保存・再読込口）有は既存準備＋G、無は A＋G。stagingId のみを原子保存扱いしない|既存の受取面、failedAttempt、Beat/IME 待ちを維持。置換座標が動けば再利用しない|先に pending を消して非同期失敗を無視しない。古い置換は再読込時に取り直し、保存失敗で DB 提案を破棄しない|成功時のみ同一 pending を渡す。離脱時に購読/試行解除、勝手に finalize/再送しない|
|【読】Linear の各 DB block の slash・引数・再生成|L の本人の P/I→A→G。`documentKey` と読込世代を明示（pane の ref がない）|他 block の生成、先行 palette、仮想行の再利用で toolbar の主を取り違えない|F/帯/離脱で旧 block の開始なし。所有前の owner 指名だけ残さない|成功時の sceneId・editor・session 一致、解除は同じ主だけ。file は生成対象外|
|【読】通信開始・chunk・中止・error|確定 C。session が AbortController を持つ。設定読取後・dispatch 前にも失効を確認|遅着 chunk は所有者/投影/session/status を照合。所有面への打鍵/paste/並べ替え等は変更前に止める|中止は部分結果で diffShown、error も所有を保持。離脱後の callback は他面に触らない|UI の終了と transport の実終端を分離。差分待ち C、R なし。監査は下記|
|【読】採用/却下（空・部分・全文 replace 含む）|空の却下/変更なしは C。実採用は確定 tr で C→P。通常削除の実更新も既存予約を維持|二重決定・失効 session は無効。lease 時は確定 tr 自体を開始しない|不明範囲・drift は新規再予約/強制保存に使わない。確定後の IPC 失敗は F|採用後の本文・印・Undo と次回保存を照合。混在/元文消失なら⑤で停止。空却下は AS の仕事/R なし（登録 C）|
|【読】retry・差分なしで終了・巻戻し|元 session を閉じた後、再生成は独立に A。初期分は確定済み|50 ms 内の入力/再入、元範囲・選択の変化、別 session 後は送信不可|失敗/期限で再送なし。巻戻し失敗を保存成功としない|旧 timer を無効化/解除。通常入力 P は残し、cleanup に削除処理を増やさない|
|【読】staged の採用/却下/あとで・次候補|開始前 C、専用保存が I を持つ（通常 AS と別）。決定中の操作抑止|session・scope が一致した返事のみ反映。採用後の次行も G|IPC 不明なら専用再照合、uncertain の既存離脱例外を維持。却下/延期失敗を採用扱いしない|専用の投影確定/再読込/再提示。次候補のために AS 予約を消さない|
|【読】Codex 幅 <1200 / <400、選択解除、中央タブへの引渡し|準備中なら P/I/F の通常退役＋R。所有中なら C で本文 R なし|往復や再作成は別の要求。旧予約を新面に見せかけない|帯/失敗中の退役は保持、既存の復元/保持を使う|成功なら同じ稿の R のみ消え Ø。所有中なら旧 session を閉じるだけ|
|【読】別項目・Phase/時点・同一面のタブ変更・nonce 更新|旧登録 cleanup と LOAD の切替前 flush。A は失効。所有中 C なら混在 R を作らない|A→B→A でも前の要求を使わない。保存失敗で戻る同じ投影も別要求|F は元 binding/復帰手順を維持。外部再読込は元の選択条件のみ|新しい load 確定で別の C。戻した稿は P 成立後に旧仕事を解く。保存済み選択は旧 R を消さない|
|【読】枠/タブ閉鎖・移動/分割・親 slot 消滅、zen/phone、launcher、Linear 切替・仮想行/一覧からの離脱|①のガードが先。通った場合は実 unmount で P/I/F は退役、同面再利用なら前行、C は Ø|保存確認中の別操作、再 mount、StrictMode の再登録でも旧要求失効|保存失敗は既存の拒否・復帰。単に非表示なら unmount と仮定しない|成功なら R なし。明示の保存せず閉じるは現面だけで、旧 R を掃除しない|
|【読】外部書込通知・peer・競合帯・保持/再読込|dirty/AI 中の競合で pause、P/F 温存。直接保存は別 I、clean 時の自動 reload は旧要求失効|帯が出たら G 不成立。保持後の再予約、版照合前の上書き禁止。巻戻しで帯を解除しない|競合/IPC/書戻し失敗は既存 AS・列の失敗。明示 reload と衝突した要求は捨てる|通常成功で自分の R 解消。file 書戻しは静止既存段だけ。破棄範囲不変|
|【読】作品切替/作成/削除・作業場 open（launcher 含む）|既存 veto/lease、P/I/F は strict、C は保存不要。開始権は失効|待ち中の幅変更も上記退役扱い。workspace 後段で旧稿を新 DB へ流さない|拒否なら native 操作前に止まる。新しい拒否/出口を作らない|成功の各 clear 時に H2 の R はない。失敗時は旧仕事を保持し lease 解放|
|【読】バックアップ復元|画面ガード→lease→strict、P/I/F を元の DB で扱う|復元中は開始不可、再試行は別操作|静止失敗なら clear 前。native 失敗時は既に clear 済みの場合あり|置換確定は teardown、非成立は既存の再束縛。旧面への遅着なし|
|【読】終了・取消・明示破棄|即時 veto→lease・権限待ち・strict。C/Ø は H2 分なし|重複要求なし。終了取消でも開始要求を復活させない|F なら通常の失敗画面。異常終了は⑤。abort は終了証拠でない|通常終了でメモリ消滅、明示破棄は既存 pagehide。取消は lease 解放|
|【読】監査書出し・会話履歴消去・profile 再試行|前二者は lease 下の既存 strict、後者は自前 lease なし。P/I/F を通常通り扱う|監査は実行中なら busy。profile は他 lease 中は skip。後者の並行開始も G が必要|拒否なら読取/消去しない。再試行枠を AI の再送に使わない|前二者 finally 解放、後者は最大 4 回。scope clear 非該当（本文の交換なし）|

【読】以下は同じ表の例外・復帰側。M の AS:394–448,535–586,620–667、REG:371–422、LOAD:547–569、`retainedEditorDraft.tsx:6–52`、S:637–642、L:974–994 が根拠。T の F:1281–1373,1464–1489 が原型。F は表内の状態では failed、ファイル参照では試験名。

|入口・開始|持ち主と受付|再入・割込み|離脱・失敗|後始末・終端の条件|
|---|---|---|---|---|
|旧世代の保存が成功、`persisted && !committed`|古い I だけ成功。追加入力に新 P|新 P は通常追従、元 AI は失効|後続がなければ dirty/R を成功扱いにしない|最新世代が確定した時だけ dirty/R を解く。後続なしなら停止調査|
|C-query 隔離、通知済み拒否|隔離は P＋F、`AlreadyNotifiedSaveError` は F、帯なら pause|隔離は再試行禁止、通常の失敗は既存の明示 flush。AI から再試行なし|退役失敗は仕事/R を保持、既存 strict で拒否|通常の成功確定か既存の明示破棄。隔離は再起動まで、R は永続化なし|
|`SaveDeferredError`、cancel 競合|背景・AI 条件付き flush は P に戻る。通常 flush の例外は F|延期は 300 ms で再武装、回数上限なし。AI は自動再送なし|取消世代を跨ぐと P に戻らない。AI 都合で cancel しない|通常の保存に任せる。明示取消後の遅着は再武装せず R 単独の解消とはみなさない|
|切替前保存失敗・旧面へ戻る|旧 binding、F と live、重複 R の可能性|失敗からの復帰を新しい開始要求と混ぜない|保存・読込の失敗を理由に R を消さない|元の安全な確定経路を使う。再登録だけで旧 R を消さない|
|二択「戻す」/「保存済みの本文を開く」|base・scope 一致が必要、選択中は開始不可|retiring と R の同一性を再確認、変われば再読込|選択中の離脱は abort。保存済み選択では旧仕事を pause、旧 R は残す|戻す時は元版の JSON と新 P が先、成功後に旧 R・退役仕事を解消。旧稿と別の C を混同しない|
|group・外部文書・全体破棄|各既存の明示対象のみ受け付け、該当要求失効|古い I の返事で開き直した面の版を進めない|書出し取消/失敗なら切替用破棄なし。成功後の競合は⑤|group は表示中の handler、外部は当該キー、全体は全件。R の削除範囲は R4 のまま|

- 【読】新設の**保存待ち**は要求ごと 1 回、上限案 10 秒（比較用の既存値【確】`document/previousSceneSave.ts:9–10`。既存閾値は変更しない）。unmount/投影変更で同期無効化。lease 開始で失効、解除後に遅れて始めない。待ちのタイマーと監視を finally/離脱で外す。時間切れは AI を取りやめるだけで、実保存の完了・失敗は AS の drain と coordinator の settle に任せる。pending を握って strict を待つ相互待ちは作らない。
- 【確】既存の分割は `prepareSplitInlineAi.ts:93–152` で変換待ち上限 30 秒・初回＋再判定最大 3 回。AS:119,205,450,604–645 は登録再走最大 50 周・drain 20 回、延期は再武装。全 IPC の実時間上限を意味しない。`inlineAiApi.ts:92–115,149–160` の UI abort 後も `inlineAiStreaming.ts:185–306,325–404` の相関する done/error・監査終端は別。新規の transport/onClosed 担当は作らない。`inlineAiStreaming.ts:114–146,312–355,369–404` の listener 設定・送信拒否・監査失敗時は既存側が解放・記録を担当し、UI の reject や中止要求だけを実通信終了の証拠にしない。監査の記録以外に AI 開始要求を再起動へ持ち越さない。`applyStagedProse.ts:175–184,201–220,272–305,328–393` の専用処理と、`AbInlineDialog.tsx:110–117` → `useAbComparison.ts:265–282` が挿入前に記録する選択を変更しない。
- **【読】P0-2 の扱い**：待ちに入る前から A のままなら旧 P/I/F を維持して既存 strict が回収、既に所有中/空却下後なら C。最終検査後も lease 中は G を通さず、所有中の新たな作者変更も通さないため、**この AI 起因の R** を生まない（U1–U6、U7 で双方を試験）。lease を取らない profile はそもそも clear なし。一般の `schedule=false`、既存 R、検査後の任意の新規編集まで閉じる保証ではない。【未】lease と React 再描画の間に確定操作/作者変更だけ通るなら、U7 で止めて別途入力受付境界を再設計。

## ④ 単位への分割

### 先に固定する影響一覧（各単位の実装前に更新）

【確】M の `flushStrictQuiescence` の import・注入先・wrapper と REG の関数名/Map への全参照。各行は【確】。下の各 U はこの一覧を参照し、変更がなくても書込順と消去の前提を検査する。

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

【読】次の対応が各 U の事前リスト。Q全＝Q1–7（新たな拒否・呼出側変更は各 0）、R全＝R1–5。記号は通過・回帰点で、直接編集するファイルとは別。

|単位|Q の影響|R の読書き・非対象|
|---|---|---|
|U0|Q全の現状を採る。試験のみ|R全を観測、clear 前後を分ける|
|U1|Q全の dirty 発生条件。特に Q4/5 中の再入|R1/2 の採取元、R3–5 は出力・消去不変|
|U2|Q全の AS 共用、非 Q も通常 flush 不変|R1/2 の保存確定、R3–5 の操作を増やさない|
|U3|Q全の準備失効、Q5 の同時実行|R1/2 の発生前、R3 存在照合、R4/5 は期限と競合|
|U4|Q全の中央/分割、Q1–3/6 の待ち|R1/3–5。R2 は同じ tree の対照|
|U5|Q全の提供文、Q4 実行中/ Q6 uncertain|R1/3–5。R2 に agent/A/B の表示入口なし|
|U6|Q全の Linear、Q5 並行|R2/3–5。R1 は通常表示への復帰先|
|U7|Q全・非 Q の実呼出順。試験のみ|R全。旧稿・新稿の本文と出典を別々に照合|

### 基点・試験の移植

【確】M は `0d5582182`（T0 の親）に対し F・S・REG・AS・L・`EditorPane.tsx`・`inlineAi/` に差分なし。`git diff 93576c40b 3f04b4104` は F と本番 4 ファイル。T では T0 の H2 2 件は既に置換されている。**【読】全単位は M 系**（U0 は M そのもの、以後は M＋下記の受入済み先行分）。T の本番を含む枝をベースにしない。

- 【読】U0 で T0 `93576c40b` の F の差分だけを移植（11 件。H2 以外の 9 件は期待不変。H3/Z′・H6 の解決は本件と関係なし）。T の F:953–1165 の補助・正常系、1166–1247 の生成/提案スタブ、1281–1517 の生稿・追加入力・失敗・`rejectBeforeFirstChunk`・P0-1/2・debounce/I・別項目、1519–1643 の交換・staged・rewrite、1644–1826 の破棄・再読込の操作を**必要な単位で選択移植**。`627734f17`,`dafd42b72` の commit 一括適用や T 版 F への全置換はしない。
- 【読】hook 直呼び＋偽投影を UI 成功の根拠にしない。U0 の生の対照と、実 production 配線を通す受入れを分ける。T の provider 名・拒否 2 件・旧掃除・`pending=false` 単独を正解にしない。T0 の 2 件は U5 で同じ順序の **実 plain 入口**に差し替え、従来の混在/消失から、差分開始**前**の作者 JSON 確定・R なしへ期待を反転。先に M で赤を保存。帯ありは外の更新を実際の新しい版に対して行い、更新前の作者保存と更新後の外の版の非上書きを別に見る。外の更新後も作者文が DB 最新とは要求しない。
- 【読】539 `c6994112d` の live rollback、550 `056781fd9` の仮削除/一致推定は不採用。T の S の `retainedKeyRef`/`dirtyEditor`（再登録掃除）、REG の group 破棄掃除/静止 provider、AS の `hasAutoSaveForEditor`、L の `detachedOwner`/再登録・再読込掃除も**全不採用**。拒否のための後始末を入れず、同じキーの別稿を消さない。M に元々ある S:566 の detachedOwner、通常の確定掃除と `base.scope` は残す。

### 投入順と合否

【読】全て直前までの受入れを前提に直列。1 回＝pi の実装/試験 job（独立点検は別）。**各単位で**変える挙動の失敗を先に確認、修正後に同じ試験と `pnpm test:browser run src/features/codex/retainedEditorDraft.browser.test.tsx`（F、実 Chromium）＋下記対象を一つずつ。Node 22、模擬境界・合成文・メモリ内 DB、実送信なし。`pnpm exec vitest run <対象>`、tsc、変更 eslint/prettier、diff、必要な architecture 検査。テストのみの U0/U7 は現状/統合の観測が目的、製品差分なし。試験は以後の新規仕様を先取りして常時赤にしない。

|M 系単位・依存|対象と見込み（本番加除）|受入れ（F に追加する実 Chromium 操作を含む）|停止条件／pi 回数／確認|
|---|---|---|---|
|U0 観察・M|F、必要なら editor の browser fixture、0|T0 を固定。実選択→bubble rewrite、`/`、既定キー、比較選択、場面/Linear、hidden/読取専用対照。実 toolbar 中止→却下と直 reject を分離。打鍵直後・帯有無・1199/1200/399・別項目・枠・親破棄で予約/登録/DB/mark/R を記録。I の追加入力、退役順・実 Alt+Shift、未配置ビート・旧 R 衝突も対照|画面で start しない、予約が消えない、既に別経路が保存する等なら対象を確定し直す。H2 期待はまだ反転しない／1–2／不要|
|U1 所有中の変更境界・U0|`ParagraphReorderExtension.ts`, `ReorderInteractionExtension.ts`, `reorderHistorySession.ts`, `inlineAiPeerGuard.ts`, L、必要時 `InlineAIDiffPlugin.ts`/`BeatsHeader.tsx`。60–90|所有中に並替キー/ドラッグ/途中から所有、打鍵、paste、Undo、ビートを試す。隣の場面は編集可。`useBeatDragDrop.browser.test.tsx`、`InlineAIDiffPlugin.test.ts:209–256` の正当な履歴外処理・版更新・生成を維持。L も対象の tree を同定|一律 `addToHistory:false` 禁止が必要、別面まで停止、既に受理した編集を捨てる、Beat 等の保存を壊すなら停止／1–2／⑦操作制限|
|U2 既存保存の前倒し・U1|AS と S の内部準備処理、55–75。通常 `flush` の再試行条件を変えず AI 準備からのみ利用|hook の赤→緑。P=一度、I=合流、C=書込 0、失敗/帯/隔離/延期=不許可、最新世代に仕事あり。F の退役・直接保存・競合・I 中入力、`useAutoSave.test` の通常手動/全体 flush 不変|他 AS の再試行・許可・timer が変わる、離脱で defer が失われる、明示破棄後の書込みなら停止／1／内部限定なら不要|
|U3 開始権・U2|`inlineAi/prepareInlineAi.ts`（仮の局所関数）、`prepareSplitInlineAi.ts`, DIF の共通検査。75–95|遅い保存を制御して二重、IME、期限、lease、取消、別面が先に完了、A→B→A、登録なし/直列保存中を赤→緑。実分割で両面保存・片面失敗・途中で単面化。`prepareSplitInlineAi.test.ts:110–272` の clean 同期開始、最大再試行、版更新を維持|「dirty なし」だけで通る、二重 start/残 timer、scope 比較不能、既存の分割防御を弱めるなら停止／1–2／期限・待ち方⑦|
|U4 通常生成・U3|`EditorPane.tsx`, `useEditorPaneInlineAi.ts`, DIF, 必要時 `sendWhenFresh.ts`。80–100|UI ストリーム版 (a)(b) 赤→緑。Codex/Phase・場面・ノート・他 entry、選択/キー/slash、空・部分・error・retry・replace。旧 I→追加入力、前倒し保存の直前/直後で競合・hidden 化・投影変更・離脱。`EditorBubbleMenu.browser.test.tsx`, `InlineAIToolbar.browser.test.tsx`、`useInlineAiDiff.test.ts:259,336`|許可外/古い送信、元の生成の別文書適用、採用済み文/mark 喪失、却下文の保存なら停止。提供文が未対応なので cancel はまだ撤去しない／1–2／文不足時⑦|
|U5 提供文・U4|`EditorPane.tsx`, `useAgentProseStaging.ts`, DIF, `useEditorPaneInlineAi.ts`。75–100。両 start が G を通ってから中央の AI cancel のみ撤去|T0 **H2 2 件**を赤→緑。実 A/B 比較→候補→差分、plain/ports 有無・split・連鎖・適用不明・あとで。失敗で候補/提案を失わず別 proposal に誤適用しない。実別項目の混在 base 不発。`useAgentProseStaging.test.ts:389`、`prepareSplitInlineAi.test.ts:373–401` の既存 clean/古い置換の扱いを検査|同期 false で dialog が閉じる、pending の先消しで行消失/自動ループ、専用保存の二重化、既存仕様変更が必要なら停止／2／文・提案の扱い変更時⑦|
|U6 Linear・U5|L、`useLinearInlineAi.ts`、必要時 DIF。65–90。L の保存列内の本文捕捉前検査と G 後に L の AI cancel 撤去|DB の slash/引数/空却下/部分/再生成、隣の block、load 交替、仮想行と実表示切替、競合。`linearSceneBlockFocusAutosave.browser.test.tsx:378–457`、`LinearSceneBlock.inlineAiBake.test.tsx:180–301` の未採用非保存・採用 Undo 不変|別 scene への書込み、早い owner 指名の取り残し、file 生成、履歴/時間記録の破壊なら停止／1–2／不足時⑦|
|U7 結合・U6|F と各境界の試験のみ、0|T の P0-1/2 を UI から再現。準備中・生成中・空却下後・採用直後に Q 全を駆動。`scene-writes`、最後の IPC、strict 復帰後の native open/hydrate、close の authority 待ちを個別に保留して離脱。launcher から再 open、復元画面、実 controller、通知/復旧 JSON、同面旧稿と別面も検査|新しい拒否、未保存なのに成功、書出し漏れ/別稿消去を誘発、lease 中の無予約発生、前提と違う呼び手なら停止。本番修正を同梱しない／1–2／不要|

**【読】実装時に見落としやすい分岐**

- U1：`post-effect/liveReaderRuntime.ts:166–183` も AI 用 registry のキーを読む。L のキー対応で別の読取対象が増えるならその変更は採らず、AI 内だけの対応に限定する。本文を読む範囲を変えない。
- U2/3：`isDirtyRef` は同期で読む。既存の `mutationGate.captureSave()` の `editGeneration`、L の編集/読込世代を使い、保存済み初期 load と今回の保存確定を区別する。予約の発行時点だけでなく**保存列の先頭**でも有効性を検査。失効は延期で元予約に戻す。lease 用の `preexistingDraft` を AI 側から付けない。予約・R・世代が整合しないまま開始できる既定値を用意しない。
- U4/6：`sendWhenFresh.ts:75–108` は非同期 build、DIF:353–364 は所有後にも `getProject` 待ちがある。前者は要求、後者は所有 session で失効を判定。再生成の既存 context を使う場合も同じ gate を通す。U0 の直 hook 対照から本番の gate を迂回できる口を残さない。
- U5：`EditorPane.tsx:1699–1715` は**同期の false でも閉じる**。`AbInlineDialog.tsx:112–114` に false を返すところまで検査。`prepareSplitInlineAi.test.ts:373` は clean の単面提案の先消しを明示。先消しのまま非同期化せず、待ちが必要なら先に保存、対象が同じで成功可能な同期区間に入ってから引き渡す。従来の同期仕様と両立できなければ期待を緩めず確認。

【読】共通の判定：時系列 `作者入力→保存受付→保存結果と世代確定→start→最初の挿入→離脱→strict→破壊操作` を latch で分離。DB の版・本文・ProseMirror JSON/出典、送信回数、通常/退役仕事、live dirty、R（base 有無と export の両方）、二択・採用後 Undo を照合。**静止成功または拒否だけで緑にしない**。既に保存済みなら AI のための余分な版増加 0。待ち中に打てば元の要求は終了し、その入力まで追従保存。成功で最新稿の R と仕事 0、真の失敗は旧仕事と既存の出口を保持。

【読】同一条件の成功は再利用。各 U で本番目安 120 行以内、**150 行到達見込みで分割して停止**。新しい破棄・許可・文言等も同様。H2 以外の特性化を変えず、途中単位の単独出荷なし。実装前に統合が基点・候補/検証台帳を固定、実装と独立受入れを分離し P2 以上を解消。今回の計画は承認/実行記録ではない。

## ⑤ 既存の P0・P1 との関係

【確】550 `verdict.prev.json`（`056781fd9`）と 557 `verdict.json`（T）の **preexisting** を M で引き直した。P は点検の区分。右列は【読】。**H2 と同時に既存の破棄・送信・生成範囲の仕様を変更しない。既存でも H2 の安全条件を破るなら当該 U の前で独立に直す。**

|既存問題|根拠・観測の限界|推奨との関係／別件での赤|
|---|---|---|
|P0 書出し中の追加入力を全破棄|【確】`exportRecoveryDrafts.ts:19–38` は先に直列化、`electron/main/shellCommands.ts:676–681` で選択/書込待ち、`switchBlockedNotice.ts:32–43` → `closeUnload.ts:8–12` は成功後に世代照合なし。取消/失敗とは別。【未】実待ち中の入力|A＋はこの出口に新しく誘導しない。旧失敗の解消は保証しない。独立して JSON 作成後に別欄も変更し、未収録稿が一つでもあれば破棄も再実行もしない試験。D/E を選ぶなら先行必須。|
|P0 R だけなら Main に未保存なし|【確】AS:144–155,378–385,697–708 → `unsavedEditsBootstrap.ts:21–24` → `electron/main/unsavedEditsGuard.ts:75–97`。他の仕事もなければ fatal exit の確認対象にならない。通常の Q6 と別。【未】実異常終了|A＋は H2 分の報告空白を作らない。既存 R や他の無予約には効かない。独立して最後の仕事→R 単独→解消の boolean 通知を試す。本文や ID の追加送信は不要。|
|P0 plain 却下が作者の文を削り得る|【確】`inlineAiStore.ts:106–115,126–129`、DIF:755–778 は plain で `appendChunk` なし。`inlineAiDrift.ts:6–16` は空なら通し DIF:574–600 が旧範囲を削除。rollback:130–162 も位置だけで削り得る。【確 T】F:1508–1517,1592–1642 は交換まで、実却下は【未】|U1 で変更経路を閉じても削除の正しさは証明されない。位置が動いたまま実却下、rollback、retry を試す。作者と生成文の同じ末尾、異なる mark も含める。別の範囲修正では生成前 doc と挿入の来歴で確認、文字一致だけで削らない。**U5 前**に通常操作で残れば先に解決。|
|P1 投影変更で混在 R が復元候補|【確】`EditorPane.tsx:726–742` の layout → DIF:130–162 は削除不能でも reset → S:928–942 の passive が base を付け得る。【確 T】F:1490–1507 `広幅で差分のまま別項目…` は B へ移った時点で base あり|**同じ発生源**。所有中 dirty がなければ R 自体不要。U4/5 で A→B→A の表示・DB まで試し、新規の混在 R が出たら不合格。旧稿への base 付け直し、一般の layout 順変更はしない。|
|P1 全文選択 replace の範囲不足|【確】DIF:224–233,353–354,389–394 は mapping の結果でなく文字数で進む。【確 T】F:1603–1615 は「乙。」のうち「乙」のみ。DIF:518–538,582–589 の drift へ進む読み。実際の採否結果は【未】|事前保存により消失前の版は残せても、却下後の mark 付与→混在の再保存を正当化しない。単/複数 chunk、複数段落、末尾、空の replace（DIF:428–439,508–525、`stagedProsePreview.ts:84–92` は範囲が空でも元範囲の削除に進み得る）、採否・Undo・retry・再読込を検査。**U4 前**に実操作で不成立なら、実挿入位置と逆操作を別単位で先に直す。|

- 【読】特に **次の AI で前回の未採用文を前倒し保存しないこと**。U0 で「交換/全文置換→却下・中止・rollback→再試行または別の AI」を、意図して予約の発火より早く実行する。前回の混在が通常予約に残るなら A はその予約の中身を区別できない。保存を早める前に上記の別修正が必要。新しい永続フラグでごまかさない。
- 【確 T】557 の introduced/unmet は、group の旧稿削除、別稿の JSON 漏れ、launcher の袋小路、復元画面の案内なし。後三者には M にも前提があるが、T の拒否/掃除そのものは M にない。**【読】** U7 では (i) AI 操作から発生しないこと、(ii) 旧 R を独立に用意した同じ面での別入力→AI 要求→保存せず閉じる/新規保存/書出しで、前倒し・新しい消去・新しい拒否を発生させないことを別に比較。M 自体の異世代重複排除や通常成功時消去は未解決。**旧 R を救済する計画とはしない**。H3/Z′・H6 も別件。

## ⑥ Codex 項目の画面からインライン AI に届くか

**【確】コード上は届く。** 「DB-native」は「場面のみ」ではない。画面からの線と、試験で短絡した線を分ける。

|段|確認した接続と条件|
|---|---|
|広い中央|【確】`layout/panelComponents.tsx:84–86,151,174` → `CodexManagementPanel.tsx:521–524,638–660,1182–1206`。選択あり、中央タブ／確保済みでなく、`useCodexEditLock` が編集可（`codexEditLockStore.ts:91–114`）なら `contentType="codex"`、standalone、readOnly=false。詳細欄とは別。|
|対象|【確】`EditorPane.tsx:221–234,298–301,462–472,533–549,708–725,816–817`。entry では activeNode=null、`externalRootStore.ts:77–81` で file でない。読込完了・対象/スコープ一致・mount・書込可なら **dbNativeEditor は実 editor**。`useLicenseEditableSync.ts:65–70` の制限・lease・fence 等では不可。|
|選択メニュー|【確】`EditorPane.tsx:1563,1804–1814` → `EditorPaneViewport.tsx:38` → `EditorContentArea.tsx:271–276` → `EditorBubbleMenu.tsx:122,178–185,438–439`（通常は設定 ON、編集可、focus、空でない文字選択）→ `BubbleAiMenu.tsx:28–41,84–87`（表示可な選択コマンドがある時だけ）。|
|コマンド・キー|【確】`useEditorPaneTipTap.ts:123–139` → `extensions.ts:246` → `SlashCommandExtension.ts:44–74`（設定、スラッシュ部分を消してイベント）→ `EditorPane.tsx:1357–1428`。構造挿入は AI 外。引数ありはパレット。別に `useEditorKeyboard.ts:52–60,80–92`（面内 focus、設定 ON、既定 Mod+Shift+Space＝`keybindings.ts:178–180`）→ `EditorPane.tsx:1098–1108,1828–1844` → `EditorPaneOverlays.tsx:112–146`。パレットが開くことと生成可は別。|
|生成・書込み|【確】`EditorPane.tsx:1380–1403,1575–1606` → `buildInlineAiContextForPane.ts:14–32`（tree node なしでも可）、鮮度確認 → `useEditorPaneInlineAi.ts:44–50` → `useInlineAiDiff.ts:244–275,296–345,363–394`。方針・ライセンス・投影・他 AI 等の検査後、**送信の前**に startGeneration。`inlineAiApi.ts:56–61,113–123`、`inlineAiPhaseBody.ts:50–95`、`inlineAiStreaming.ts:157–185,318–355`（hidden/不明の防御あり）→ `electron/shared/ipcContract.ts:13871–13887` → `electron/native/grimodex-node/src/lib.rs:17881`。応答 chunk で `useInlineAiDiff.ts:224–233,390–394` が TipTap 本文に挿入。DB は別経路（`useEditorPaneSave.ts:192,299–320` → `document/saveEditorDocument.ts:255,314–373`、Phase/本体の元版付き更新）。|
|比較・他画面|【確】`EditorPane.tsx:1610–1715` で A/B 比較の選択結果を `showProvidedText` に渡す。`tree/SceneEditor.tsx:378,477,544` の通常・分割の DB 場面/ノート・各 entry も同じ pane。`LinearEditorView.tsx:530,631` → `LinearSceneBlock.tsx:377–388,850–855,1478–1498` → `useLinearInlineAi.ts:64,119–163,176–234` は DB 本文の slash/引数パレット。Linear には pane の選択メニュー・キー配線なし。file は両方で diff hook の editor が null。|

**【確 T】試験との差**：F:1166–1247,1375–1405 は実中央でも hook の `generate`/`showProvidedText`/`reject` を直接呼ぶ。**【確】画面で生成中の却下は一度では idle にしない**。`InlineAIToolbar.tsx:109–130,175–183` → `useAgentProseStaging.ts:588–600` → `useInlineAiDiff.ts:611–626` → `inlineAiStore.ts:144–149` でまず中止→diffShown、次の却下で reject。error からの却下は直接。**【読】** 初回未受信のまま中止→却下なら同型。**【未】** 実際のキー/クリック、応答競合、可視性設定別の到達と頻度は U0。**【確 V】** `CodexManagementPanel.tsx:1139–1170` → `EditorPane.tsx:297,364–367,1285,1375–1376,1822,1927–1983,2849,2860–2933,3068–3072` も entry 除外ではない。

## ⑦ リスクと版との順序

**【読】U0 を次版判断の前に、製品修正は原則として版の後の最優先にする提案。** ただし U0 で標準設定の通常操作だけで作者文を失う経路が確認できたら、**版を待たせてでも修正を先にする**。これは公開の許可ではない。再現に失敗しても「発生しない」とはしない。残すリスクを利用者が認めない場合も修正を先にする。

- 【確】`design.md` §10.1–3 の当初判断は「文が消える・保存できない」に該当し版の前、40–80 行。根拠の一つ「拒否すれば書出しで守れる」は⑤と T の点検で崩れた。`h2-opinions-20261212.md` の両意見の **A＝見送り** と②の **A＝事前保存** は別。【読】M で新設された喪失ではない一方、V にもあることは安全性の根拠ではない。重大度は高い。反復頻度・対象者数は【未】。事前保存も新たな書込み時点を作るため、短期の部分投入より、⑧の限界を明示した上で全体を独立に受け入れる方がよい。
- 【読】8 単位＝観察 1＋本番 6＋結合 1、**本番加除計 410–550 行、pi 9–15 回**（再点検・⑤の別修正・利用者判断待ちを除く）。①⑥の広さから U0 の結果で下げられるが、入口を推測で省かない。U1–U6 のいずれかが成立しなければ止め、別設計 F または原因別の先行修正を再見積り。D/E へ自動で戻らない。

|危険|【読】採否の境界|
|---|---|
|早い保存で古い本文・別稿・未採用文を確定する|保存前に同じ面の現行予約を確認。単面に S:614 の無条件の新規予約を持ち込まない。既存分割/ports でも R・無予約 dirty・失敗・帯の確認を **saveDocument より前**に行う。`useAgentProseStaging.ts:333–338` は帯の間に残る予約を無視する特例がある。提案の再表示不能/競合解決不能に変わるなら止める。⑤の再生成対照も必須。|
|早い保存で送信対象が変わる|継承元・本体の hidden/不明は準備前後とも遮断。保存で Phase の上書きができる場合、保存前の出所が引き続き許可されることも検証。不明なら送信 0。A/B の prompt 束縛、実送信時の検査、監査の実終端は維持。新しい権限・送信先・本文ログ・プロセスなし。|
|打鍵・選択・IME、期限、二重操作|効果の遅れを前提に同期で失効。開始権の期限後も保存は中断しない。`sendWhenFresh` の作り直しを、待ち中に変わった文を本人の意図として送るのに使わない。時系列に「保存確定」がなければ AI は始めない。AI 開始側の待ちを静止が待つ設計にしない。|
|表示だけ clean、実は未確定／巻戻し失敗|発行した保存の世代が確定したことと `hasPendingCoordinatedDocumentMutation` が偽であることを別に見る。プレビューの前後で本文・mark が戻らない限り次の保存を早めない。この判定自体ができなければ U4/5 前で停止。|
|対象が広く、単独では緑でも組合せで破綻|【確 T】旧報告の F 73 件と H2 3 並列は合格、指定 9 領域の完了は未確認、それでも点検不合格。【読】U7 は変更 H2 をポート別の Chromium 3 並列、hooks/editor/application/lib/project/workspace/settings/ai-audit/profile-egress の関連試験と組み合わせる。実画面の操作を含まない緑、テストの順序依存は不可。|

### 利用者に先に確認すること（すべて提案、未承認）

1. **版**：上記の順序、未修正で出す場合の消失リスクと⑧で示す制約を受け入れるか。U0 の結果を添えて統合が再確認する。
2. **保存と待ち方**：既に通常保存の対象になった作者稿だけを、AI を押した時点で前倒ししてよいか。比較・提案の表示時、後で AI を却下した場合にも版が進む。保存を確認できない時は開始しない。保存待ち中の編集は許し、変われば元の要求を取り消す。新しい単面待ちは上限 10 秒案。遅着で再開しない。
3. **操作制限**：差分の所有中、該当本文に対する並べ替え・未配置ビート等も変更前に止めてよいか。裏で勝手に確定/破棄しない。提案の受取・再提示が変わるなら U5 前にも確認。
4. **案内**：既存の保存表示・帯・通知で理由が伝わらない場合だけ、単面でも保存未確定のため AI を開始しなかったことと再操作の条件を案内してよいか。日英の文面は別承認。`ja.json:4386,4912` は左右の保存／作業場の切替専用で代用しない。
5. **範囲の追加は別判断**：⑤の先行修正が必要になった時の順序と対象。既存 R の回収、保存範囲・データ寿命・復元 JSON・破棄単位、権限/IPC/契約、静止の順や拒否条件を変える必要が出たら今回の設計を止める。変更を前提に承認を求めない。

## ⑧ 直さない場合に画面について言える事実

**【読】失いうるのは AI の候補だけでなく、最後の保存後に作者が入力した本文・修正と出典。** その場で入力欄から即消えるとは限らない。「離脱後に画面から取り出せない」「最後のメモリ上の写しまで消える」を分ける。以下は掲載文ではなく、統合が案内を判断するための事実。

|問い|どこまで言えるか|
|---|---|
|どこで、いつか|【確】⑥の編集可能な Codex 管理画面の広い中央。本体/Phase の本文が対象。詳細欄・一覧・AI チャット一般ではない。通常の自動保存の遅延は設定可、既定 2000 ms（`useEditorSettings.ts:49`, `EditorCategory.tsx:174`）。【読】未保存のままインライン AI の生成/差分表示に進み、予約が取り消された後の問題。毎回発生、2 秒待てば必ず安全、とは言えない。|
|離脱のきっかけは何か|【確】広い表示でパネル自体の表示域が 1200px 未満になると中央が外れる。ウィンドウ幅の閾値ではない。別項目選択も旧本文を外す。帯は必須でない。通常の editor 枠閉鎖にはガードがある（①）。【確 T0】F:1055–1111 は差分を入れて帯→幅縮小→再表示。【確 T】F:1490,1592 は帯なしの項目変更・幅縮小も含む。親ごとの破棄は通常の閉じる操作の証拠ではない。|
|採用または却下すれば十分か|【確】生成中の却下はまず中止。差分表示後の却下とは別。最初の応答前に中止→却下しても、本文が変化しないため新予約を作る保証がない（①b、⑥）。【読】見た目から差分が消えても、そのまま離脱してよいとは言えない。部分結果・error・retry・採用後は実際の保存を別に確認する。|
|広げ直すと戻せるか|【確】M では所有中と判定した R は base なしで二択に出ない。idle 後等で有効な base が残れば二択に出る場合もある。**「保存済みの本文を開く」は旧稿を保存する操作ではない**。投影交換時に混在したまま候補になる例もある（⑤）。V はこの二択なし。|
|書き出しで必ず守れるか|【確】M で復旧書出しは終了失敗画面と切替拒否後の通知から（④R3）。別の原因で止まらなければ、R だけでは静止成功で案内なし。失敗時にも常設の取り出し口ではない（⑤）。【読】二択にも出ない稿は、離脱時点で利用者が取り出せるとは約束できない。|
|何で最後の写しが消えるか|【確】M では作品/作業場の切替・バックアップ復元で R を全消去する点がある（④Q1–3）。復元は成功前にも消す。終了するとメモリは残らない。AI 中に直接これらの操作が常にできるわけではなく、先に幅変更等で外れた後ならガード対象がなくなる。V の作品/作業場は①、復元は【未】。|
|Ctrl+S / ⌘S は有効か|【確】既定 `Mod+S`、面内 focus が必要（`keybindings.ts:176`, `useEditorKeyboard.ts:52–60`）。`EditorPane.tsx:1064–1096` は所有 AI 中は拒否、idle 後も `flush({editorStaysOpen:true})` のみ。P なら前倒し可能、I は待ち、帯等なら失敗し得る。**予約・実行中・失敗が全てない (b) では AS:753–785 は保存を発行しない**。entry は直後に return、場面の手動 revision は本文保存とは別。外部の `saveScene` とも別。【確 V】同 `useEditorKeyboard.ts:58–60`、`EditorPane.tsx:1601–1624` と AS:425 も空なら同じ。|
|何を確認できるか|【確】`EditorPane.tsx:1814–1824` → `EditorPaneStatusBar.tsx:152–162` は entry でも保存中→未保存→保存済みの優先順（`ja.json:4175–4177`）。予約表示ではない。`useEditorPaneTipTap.ts:104–106,325–335` で dirty、S:397–423 で世代確定時に解除、AI の cancel だけでは解除しない。【確 V】`EditorPane.tsx:3057–3058`、同 status bar:152–161 も表示。【読】(b) では未保存表示が続き得る。再表示後の「保存済み」は今の面の状態で、消えた旧稿の証明ではない。|

**避け方の限界**

- 【読】この原因を確実に避けるには、未保存分がある間はその本文でインライン AI を開始しない。**AI を呼ぶ前**に、打ち終えた同じ本文が表示されたまま、競合や失敗がなく、未保存から「保存済み」になったことを確かめる。確認できなければ使わない。本文を変えない選択/キー操作を選ぶ。`/` は入力と削除自体で新たな変更を作り得る。既に不安な状態なら幅・項目を変える前に見えている作者文を別途手元に控える。これは mark や履歴の復旧ではない。
- 【読】①(b) 後でも、同じ書込可能な面で次の実編集が正常に `schedule` されれば保存が再開し得る。ただし却下後の混在、帯、書込制限、lease もある。**空白を足して戻す・Ctrl+S・採用/却下だけを確実な復旧手段にしない**。AI を使わないことは H2 の回避であって他の消失防止の保証ではない。
- 【未】M/V の実機 UI からの一連の発生・頻度、Linear/場面/他 entry での同じ画面症状、実際の終了・交換・復元での最終結果。既知の hook 試験と掃除関数の直接呼出を、製品上の一連の操作での再現と書かない。
