# B1b brief 用の事実調査：概要（summary／summary_override）の書き手・往復・生の値・送り直し

調査日 2026-12-10。読んだ場所は `/home/grimodex/worktrees/Grimodex/pi-m3-authorship-b1a`（HEAD 78b542a66）。行番号はこの worktree のもの。
`grimodex_core::summary_document`（`src-tauri/crates/grimodex-core/src/summary_document.rs`）には、この worktree の時点で `summary_plain`・`summary_doc_from_plain`・`normalize_summary_for_storage`（`SummaryOrigin::{Unmarked, Ai}`）が既にある（B1a）。呼び手は無い。
略記：`DB`＝`src-tauri/crates/grimodex-db/src`、`CORE`＝`src-tauri/crates/grimodex-core/src`、`MCP`＝`src-tauri/crates/grimodex-mcp/src`。
lane の番兵：`__lane_summary__`（概要）、`__lane_content__`（本文）。

読み取りの注意（共通の事実）：
- 人の保存（`codex_create`／`codex_update`）は `surface: "manual"`。create は `authorshipSpans: []`（`src/features/codex/api.ts:318`）、update は `authorshipSpans: null`・`authorshipSpanLanes: null`（同 `:487-488`）。
- `merge_codex_authorship_spans`（`DB/agent_writes.rs:2110-2170`）の動き：create は常に `update_summary && update_content` で、そのエントリの**全行**（`phase_id IS NULL`）を消してから渡された span を入れる（`:2130-2133`、呼び出し `:2351-2362`、`lanes: None`）。update は**`authorship_spans` が Some の時だけ**呼ばれ（`:2681`）、`update_summary` は「`effective_summary.is_some()`」。summary だけの更新なら `model='__lane_summary__'` の行だけを消す（`:2135-2139`）。`authorship_spans` が None なら**行は一切触らない**（古い行が残る）。
- create の span の model は `lane_model(None, span.model)`＝span 自身の model（lane の番兵に潰れない）。update は `authorshipSpanLanes` で "summary" を渡された span だけが `__lane_summary__` になる（`:2092-2098`）。

---

## S1 書き手の表

### S1-a Rust の書き手（概要の列を INSERT／UPDATE する経路。試験専用・診断用 fixture は S1-c）

「今の行」は `authorship_spans`（`phase_id IS NULL`、概要の lane は `model='__lane_summary__'`）の書き方。「新形」は 1:1 で写した時の origin。

| # | 書き手（関数 file:line） | 入口 | 今 `authorship_spans` に書く行 | 新形（1:1） |
|---|---|---|---|---|
| R1 | `apply_codex_entry_create_in_tx` `DB/agent_writes.rs:2322`（INSERT `:2329`、summary `:2343`）←`agent_codex_create_internal` `:3840`（summary 既定 `''` `:3899`、呼び出し `:3975-4003`）←`renderer_codex_create_impl` `:3810`（N-API `agent_codex_create` `electron/native/grimodex-node/src/lib.rs:15497-15506`） | **agent の tool**（renderer の `create_codex_entry`＝`src/features/chat/agent/toolExecutors.ts:495-560`→`agentCreateCodexEntry` `src/features/agent-writes/codex.ts:253`、および Mastra の `create_codex_entry`＝`electron/main/mastraTurnOwner.ts:171`）。main が capability を束ねる時に span を作り直す：`bindMainOwnedRichTextFields`／`bindMainOwnedAgentMutation` `electron/main/ipc.ts:1040-1075`（`mainOwnedCodexAuthorship`）、束ね `:1286-1300` | summary が非空なら **1 行**：`[0, summary の UTF-16 長]`、source=`ai`、model=`capability.model ?? "__lane_summary__"`（create は lane を外して送る `ipc.ts:1296` ので、capability に model があれば**実モデル名**、無ければ番兵）、timestamp=`capability.issuedAt`、chat_msg_id=`capability.chatMessageId`、trace_id=`capability.mainOwnedProvenanceId`。空なら行なし（全行削除のみ） | `Ai`（model＝capability.model〔番兵は入れない〕、timestamp、chat_message_id、trace_id）。1:1 で決まる |
| R2 | `apply_codex_entry_patch_in_tx` `DB/agent_writes.rs:2504`（SET summary `:2600-2602`、span の merge `:2681-2692`）←`agent_codex_update_internal` `:4143`（patch 呼び出し `:4254-4290`）←`renderer_codex_update_impl` `:4107`（N-API `agent_codex_update` `lib.rs:15508-15517`） | **agent の tool**（`update_codex_entry`：`toolExecutors.ts:566-630`→`agentUpdateCodexEntry` `agent-writes/codex.ts:350`、Mastra `mastraTurnOwner.ts:172`）。束ね `ipc.ts:1286-1300`（summary か content を送る時だけ span の配列と lane の配列を付け、無ければ両方 null） | summary 非空：**1 行** `[0,len]` ai、model=**`__lane_summary__`**（update は lane を渡すので実モデル名が番兵に潰れる）、timestamp=issuedAt、chat_msg_id、trace_id。summary が `''`：span なし（配列は空で merge は走り、概要 lane の行を消す）。summary を送らない：行を触らない | `Ai`（空なら `''`）。1:1 で決まる。**新形は model が今より増える**（今は update で番兵に潰れる） |
| R3 | R1 と同じ `apply_codex_entry_create_in_tx`（`agent_codex_create_with_tags_impl` `DB/agent_writes.rs:3801`） | **MCP `create_codex_entry`** `MCP/tools/codex.rs:196-330`（summary は `sanitize_summary`＝制御文字除去・trim・2,000 UTF-8 byte `MCP/sanitize.rs:28-34`、空は `''`） | summary 非空なら **1 行** `[0, utf16 長]`、ai、model=`__lane_summary__`（MCP が明示 `codex.rs:253-261`）、timestamp=Native が now（`span.timestamp` None→now `agent_writes.rs:2163`）、chat_msg_id=None、trace_id=None（payload の model・chat・trace も None `codex.rs:296-298`）。空なら行なし | `Ai`（model None、timestamp=now、chat・trace None）。1:1 で決まる |
| R4 | R2 と同じ `apply_codex_entry_patch_in_tx`（`agent_codex_update_with_request_impl` `:4098`） | **MCP `update_codex_entry`** `MCP/tools/codex.rs:330-478` | summary が非空：span 1 行（lane `summary`→model `__lane_summary__`、ai、timestamp=now、chat・trace None）。summary が `''` で content を送らない：**span が空なので `span_ref=None`（`codex.rs:431-435`）→merge が呼ばれず、古い概要 lane の行が残る**。content も送る場合は merge が走り概要 lane の行は消える | `Ai`／`''`。1:1 で決まる（「空にしても古い行が残る」今の癖は新形では起きない） |
| R5 | R1 と同じ `apply_codex_entry_create_in_tx`（`renderer_codex_create_wire_impl` `:3830`、N-API `codex_create` `lib.rs:15530-15540`） | **人の renderer 保存の create**（`createCodexEntry` `src/features/codex/api.ts:263-352`）。呼び手：`codexStore.create`（新規、`src/features/codex/codexStore.ts:483-`）、複製（`CodexManagementPanel.tsx:851-864`、raw の summary をそのまま渡す）、メッセージからの作成（`useChatMessageActions.ts:146-152`：summary＝メッセージ全文、`sourceChatMessageId` 付き）、抽出 dialog（`CodexExtractionDialog.tsx:55-63`→`useChatMessageActions.ts:208-218`）、scan import（`scanImportOperations.ts:187-197`：summary と本文の両方に同じ文）、テンプレ複写（`seedCodexTypes.ts:195-206`：元プロジェクトの raw を複写）、create の redo（`codexStore.ts:542-`：`captured.summary` raw）、delete の undo の「古い journal」分岐（R14 参照）、TS のゴミ箱復元（`trash-bin/restorers/codex.ts:13-45`。呼び手なし） | `authorshipSpans: []` で呼ぶので **行は書かない**（全行削除のみ。新規 id なので元々無い）。`chat_msg_id` の既定（`source_chat_message_id`）は span が無いので使われない | `Unmarked`。1:1 で決まる |
| R6 | R2 と同じ `apply_codex_entry_patch_in_tx`（`renderer_codex_update_wire_impl` `:4126`、N-API `codex_update` `lib.rs:15542-15552`） | **人の renderer 保存の update**（`updateCodexEntry`＝`api.ts:`の `commitCodexEntryUpdate`）。呼び手：デスクトップ詳細の debounce（`CodexDetailContent.tsx:815-833`、打った下書きだけ）、モバイル（`codexStore.saveTypeAndSummary` `codexStore.ts:726-`）、undo／redo（`codexStore.ts:638-756, 800-850`）、`updateText` | `authorshipSpans: null` なので **行を触らない**（AI が書いた概要を人が直しても、古い `__lane_summary__` の AI 行が位置のずれたまま残る） | `Unmarked`（`current` 付き。同じ平文なら保存値を変えない）。機械的には決まるが、**意味が変わる**（S1-d の曖昧 A1） |
| R7 | `restore_deleted_codex_entry_from_snapshot` `DB/agent_writes.rs:2818`（INSERT `:2851`、summary `:2868`＝journal の `entry.summary` を `as_str`）、phase の INSERT `:2956`（`summaryOverride` `:2965`）←`restore_renderer_codex_delete_cascade_in_tx` `:3677`（renderer の create に undo の context が付き、journal が cascade 形式の時）。redo の delete 側は `delete_codex_entry_cascade` `:3406` | **delete の undo**（renderer の履歴 `codexStore.ts:1061-1085`、`create` の replay） | `restore_codex_authorship_spans`（`:2892`→`CORE/snapshots.rs:125`）を呼ぶが、**delete の journal の `entry` に `authorshipSpans` が付いていない**（`collect_codex_entry_snapshot`→`canonical_codex_entry_snapshot` は span を持たない。`attach_codex_spans` を通るのは create／update の journal だけ）ので何もしない。削除時に FK cascade（`authorship_spans.codex_entry_id ... ON DELETE CASCADE` `DB/migrate.rs:1092`）で行は消えている → **復元後は概要 lane の行が無い（今は AI の印が失われる）** | `Unmarked`（raw の写し）。1:1 で決まる（新形は mark が値に入っているので今より保たれる） |
| R8 | core の `restore_codex_entry_fields` `CORE/undo_journal.rs:238`（UPDATE `:278`、summary は snapshot の `summary`＝明示 null は NULL、キー欠落は `''` `:252-256`）と `insert_codex_from_snap` `:361`（INSERT `:398`、同じ規則） | **undo／redo**（`agent_apply_undo_journal`←`src/features/agent-writes/undoJournal.ts:37`→`agent_undo_journal_impl` `DB/agent_writes.rs:6292`→`revert_undo_journal_in_tx` `CORE/undo_journal.rs:820`／`apply_undo_journal_in_tx` `:1034`） | snapshot の `authorshipSpans` が使えれば（`codex_snapshot_spans_usable` `CORE/snapshots.rs:90-114`）そのまま**行を置き換える**（`restore_codex_authorship_spans`、source・model・chat・trace は snapshot の値、timestamp は復元時刻 `:163-193`）。使えない（Phase を持ち scope 印が無い古い journal）か、live が snapshot と違う場合は `restore_unknown_codex_authorship_spans`（`CORE/snapshots.rs:139-161`）：概要が非空なら **1 行 `[0, utf16_text_len(summary)]`、source=`unknown`、model=`__lane_summary__`**（本文も同様に `__lane_content__`）。redo create で snapshot に `authorshipSpans` が無い時も同じ（`undo_journal.rs:1050-1056`） | 通常（行を snapshot から写す）：`Unmarked`（raw の写し。mark は値の中）。fallback の `unknown` 行：`Unmarked` でも `Ai` でもない → **曖昧 A2** |
| R9 | NEX の Apply create：`apply_codex_entry_create` `DB/narrative_extraction/codex_operations.rs:375`（summary `:386`、`payload.summary` 無しは `''`）→`apply_codex_entry_create_in_tx`（`authorship_spans: &[]` `:413`） | **NEX の Apply**（`narrative_extraction_apply_commit_with_control` `DB/narrative_extraction/commit.rs:930`、`OP_KIND_ENTRY_CREATE` `:1165-1190`、N-API `narrative_extraction_apply_commit`） | **行は書かない**（空 span で全行削除のみ）。提案の summary は AI の抽出を人が承認した値 | `Unmarked`。1:1 で決まる |
| R10 | NEX の Apply patch：`apply_codex_entry_patch` `codex_operations.rs:430`（`set` は現在が空白の時だけ許す `:485`＝known；`fill-if-empty` は `agent_writes.rs:2566-2582`）→`apply_codex_entry_patch_in_tx`（`authorship_spans: None` `:539`） | NEX の Apply（`OP_KIND_ENTRY_PATCH` `commit.rs:1194-1205`） | **行を触らない** | `Unmarked`。1:1 で決まる（現在が空の時だけ書くので、既存の mark と衝突しない） |
| R11 | NEX の undo／redo：`restore_codex_entry_patch` `DB/narrative_extraction/codex_snapshots.rs:152`（UPDATE `:175`、summary は before の snapshot の `summary`、**無い・null は `''`** `:165-169`）、`reapply_codex_entry_create_snapshot` `:291`（INSERT `:320`、同じく `unwrap_or("")` `:300-303`）、redo の patch `DB/narrative_extraction/undo.rs:494-519`（UPDATE `:511`、同じ） | NEX の undo／redo（`narrative_extraction_undo_commit` `undo.rs:70`／`narrative_extraction_redo_commit` `:77`） | **行を書かない・復元しない**（`authorship_spans` を一切読み書きしない） | `Unmarked`（raw の写し）。1:1 で決まる。ただし **NULL を `''` に変える**（S2 で再掲） |
| R12 | `apply_codex_rename_updates_in_tx` `DB/domain_writes.rs:840`（`codex-summary` の UPDATE `:957-966`、`undo_codex_rename` `:1145` も同じ関数を使い before の値を書く）←`apply_codex_rename` `:1273` | **rename**（`codex_rename_apply`／`codex_rename_undo`←`src/features/codex/rename/renameEngine.ts:557, 611`）。値は renderer が組む：`listCodexEntriesForRename` の **raw の summary** を平文として `applyReplacementsToString`（`renameEngine.ts:186-192, 385-424`） | **行を書かない・触らない** | `Unmarked`（機械的）。ただし AI の mark を保つ設計（計画書 B4）と衝突 → **曖昧 A3** |
| R13 | `restore_codex_in_tx` `DB/trash_bin.rs:574`（INSERT `:611`、summary `:630`＝`optional_string(payload,"summary")`）、phase `DB/trash_bin/phases.rs:79-117`（INSERT `:105`、`summaryOverride` `:116`） | **ゴミ箱の復元**（`trash_bin::restore` `trash_bin.rs:904`、N-API `trash_bin_restore` `lib.rs:13350`） | **行を書かない**（payload に span が無い。新 id `restore_id`） | `Unmarked`（raw の写し）。1:1 で決まる |
| R14 | `apply_project_snapshot_restore` `DB/project_snapshots.rs:2828`→`build_canonical_restore_plan` `:1508`（Codex 行は `project_snapshot_codex_entries` の `SELECT *` を `summary: snapshot_value(&row,"summary")` で写す `:1295-1326`。Phase は aux の `codex_entry_phases`、`payload_json` の `rows[].summary_override`）。TS の計画 `src/features/revision/projectSnapshotApi.ts:445-489` も同じ形（INSERT） | **project snapshot の復元**（N-API `project_snapshot_restore`、`lib.rs:11567`）。取り込み側の capture は TS `projectSnapshotApi.ts:225-246`（`entry.summary` raw を `summary` 列へ） | `authorship_spans` は **aux `authorship_spans`（owner=Body）** として表ごと写され、**Body の scope を選んだ時だけ**戻る（`project_snapshots.rs:347, 1604-1620`）。Codex の scope だけを選ぶと、Codex 行の入れ替えで FK cascade により行は消え、戻らない | `Unmarked`（raw の写し）。1:1 で決まる |
| R15 | `phase_create` `DB/codex_writes.rs:965`（INSERT `:991-1013`、`summaryOverride` は `optional_string`＝null→NULL、`''`→`''`）←`renderer_codex_mutate_impl` `:1591`（`operation: "phase.create"` `:1664`） | **Phase 作成**（`createPhase`＝`src/features/codex/phaseApi.ts:130-195`）。呼び手：PhaseDialog の新規（`PhaseDialog.tsx:182-187`）、scan import（`scanImportOperations.ts:259-275`）、phase 削除の undo／redo の再作成（`phaseStore.ts:436-441, 728-740`：`cap.phase.summaryOverride` raw） | **行を書かない**（`codex_writes.rs` は `authorship` を一切扱わない） | `Unmarked` |
| R16 | `phase_patch` `DB/codex_writes.rs:1049`（現在値の SELECT `:1059`、`nullable_sql_string(fields,"summaryOverride", current.3)` `:1086`、UPDATE `:1093-1110`）←`operation: "phase.update"`／`"phase.aggregate"` `:1665` | **Phase 更新**（`updatePhase` `phaseApi.ts:209-`／`patchPhaseAggregate` `:398-`）。呼び手：PhaseDialog（変えた項目だけ `PhaseDialog.tsx:131-178`）、DetailsTab の debounce（打った時だけ `DetailsTab.tsx:530-548, 848-860`）、phaseStore の undo／redo（`phaseStore.ts:560-626`：`data` の key だけ、before は raw） | **行を書かない・触らない**。キー無し＝現在値を保つ、null＝NULL（継承）、`''`＝空に上書き | `Unmarked`（`current` 付き）。NULL／`''`／値の 3 意味は Native 側で保つ |
| R17 | NEX の Phase：`apply_phase_create_in_tx` `DB/narrative_extraction/phase_operations.rs:164`（INSERT `:195`、`summary_override`＝payload の `summaryOverride`、content／context は NULL 固定）、`apply_phase_patch_in_tx` `:217`（SELECT `:229`、UPDATE `:264`、`Leave`＝現在の raw、`Set{value}`）。undo／redo：`restore_phase_patch` `DB/narrative_extraction/phase_snapshots.rs:96`（UPDATE `:101`）、`reapply_phase_create_snapshot` `:307`（INSERT `:331`）、redo の patch `DB/narrative_extraction/undo.rs:617-640`（UPDATE `:630`） | NEX の Apply／undo／redo（`OP_KIND_PHASE_CREATE`／`OP_KIND_PHASE_PATCH` `commit.rs:1281-1312`） | **行を書かない**。ただし undo は、その Phase を指す `authorship_spans`（`phase_id`）が 1 行でもあれば**拒否**する（`phase_snapshots.rs:10-39`＝`ensure_no_external_phase_dependencies`）。この行を書く product 経路は無い（R20 参照）が、読む側の条件として残っている | `Unmarked`（NULL は NULL を保つ。NEX の phase は `as_str` で NULL を保つ） |
| R18 | `sample_seed.rs:292`（INSERT、`entry.summary`＝seed JSON）＋ SQL の Phase（`src-tauri/resources/sample_project/v2.sql:89-90`、`v2_en.sql` に各 2 行、`summary_override`） | sample project の seed | **行を書かない**（seed の `authorship_spans` は `node_id` だけ `:398-412`） | `Unmarked`（seed の平文は文書にして保存） |
| R19 | `tracked_codex_create_in_tx` `CORE/writes/codex.rs:207`（INSERT `:216`）／`tracked_codex_update_in_tx` `:301`（動的 SET `:361`）。span は `AuthorshipSpanInput.lane`（"summary"→番兵）で `merge_codex_authorship_spans` `:136-190` | **呼び手なし**（`tracked_codex_create(_in_tx)`／`tracked_codex_update(_in_tx)` を呼ぶのは core 自身の試験と `DB/tests/narrative_scope_storage_authority.rs:182,189`（名前の確認）だけ。production の呼び手は `git grep` で 0 件） | （呼ばれない） | 対象外。B1b で触らず、削除候補として報告 |
| R20 | `replace_authorship_lane` `DB/domain_writes.rs:277-374`（`phase` lane は `WHERE phase_id = ?1` の DELETE＋INSERT `:309-312`、`codex` lane は `phase_id IS NULL AND detail_value_id IS NULL`） | N-API `authorship_replace_lane`（`lib.rs:11270`） | 値（`summary` 列）は書かない。行だけを書く IPC。renderer で呼ぶのは scene 用の `saveAuthorshipSpans`（`src/features/attribution/api.ts:128`）だけ。`replaceOwnerLaneAuthorshipSpans`（Codex／Phase 用 `api.ts:90`）は**呼び手なし** | 対象外（行の撤去 D の側） |

### S1-b renderer（TS）から概要を送る経路：何を送るか

| 経路 | 送る物 | 平文か | span の配列を伴うか | 変えていない概要を送り直すか | file:line |
|---|---|---|---|---|---|
| 人の create（新規・複製・メッセージ→項目・抽出 dialog・scan import・テンプレ複写・redo） | `summary` 文字列（`data.summary ?? null`） | 今は平文。新形では呼び手が raw（JSON）を渡す箇所がある（複製・redo・テンプレ複写・delete の undo） | `authorshipSpans: []`（常に空） | create なので「現在値」が無い。複製・redo は元の値を全部送る | `src/features/codex/api.ts:291-318`、`codexStore.ts:542-560, 1067-1085`、`CodexManagementPanel.tsx:851-864`、`seedCodexTypes.ts:195-206` |
| 人の update（デスクトップ詳細） | `summary: summaryRef.current`（打った時の下書き。`nativeNullable`） | 今は平文（textarea の値）。ただし textarea の初期値は raw（`useState(entry.summary ?? "")` `CodexDetailContent.tsx:225`） | `authorshipSpans: null`、lanes null | **送らない**。debounce は打った時だけ予約（`handleSummaryChange` `:1542-1549`→`scheduleSummarySave`）。flush は pending の分だけ（`useAutoSave`）。打って元に戻した場合は同じ値を送る | `CodexDetailContent.tsx:678-731, 815-835, 1140-1190`、`api.ts:451-488` |
| 人の update（モバイル） | `{ type, summary }` の**両方** | 平文（`summaryDraft.trim()`）。初期値は raw（`PhoneCodexNavigator.tsx:66`、`MobileWorkspaceSurfaces.tsx:322`） | null | **送る**。type だけ変えても、`type` と `summary` を両方送る（`updateCodexEntry(projectId, id, { type, summary }, …)` `codexStore.ts:744-749`。`changedFields` は履歴の見出し用で、送る内容は絞らない）。さらに `.trim()` で末尾の空白が変わる | `codexStore.ts:726-756, 800-850`、`PhoneCodexNavigator.tsx:72-79` |
| 人の undo／redo（codexStore の update 履歴） | `undoPatch`＝`data` の key だけ。値は `before[key]`（raw。null は undefined に変えて**キーを送らない** `:649`） | raw（今は平文、新形では JSON） | null | 変えた key だけ。ただし before が NULL の概要は undo で送られず戻らない | `codexStore.ts:638-756`、`api.ts:451-488`（`undefined` は省く） |
| 人の undo／redo（Phase） | `undoPatch`／`redoPatch`＝`data` の key だけ（`before[key] ?? null`） | raw | — | 変えた key だけ | `phaseStore.ts:560-626` |
| Phase の作成 | `summaryOverride`（null か文字列。PhaseDialog は `trim() || ""`、無効は null） | 平文（今） | — | create なので常に送る。phase の削除 undo は raw を全部送る | `PhaseDialog.tsx:131, 182-187`、`phaseStore.ts:436-441, 728-740`、`phaseApi.ts:161-175` |
| Phase の更新（PhaseDialog） | 変えた項目だけ（`take()` が現在値と同じなら送らない） | 平文（下書き）。ただし比較相手は raw の `row[key]` | — | **送らない**（同じなら送らない） | `PhaseDialog.tsx:131-178` |
| Phase の更新（DetailsTab の debounce） | `{ summaryOverride: snapshot.value }`（打った下書き） | 平文 | — | 打った時だけ | `DetailsTab.tsx:530-548, 848-860` |
| Phase の aggregate patch | `summary` を持つ入力の時だけ `summaryOverride` | — | — | **product の呼び手は `summary` を渡さない**（`usePhaseOverrideSave.ts:36-60`＝`upsertDetailOverride`、`phaseStore.ts:764-776` の detail override 復元）。API は受けるが未使用 | `phaseApi.ts:398-460, 521, 554` |
| rename | 変わった項目だけ（`newValue === oldValue` は送らない `renameEngine.ts:415-418`）。値は raw の summary を文字列置換した物 | 今は raw=平文。新形では raw が JSON になるので JSON 文字列を置換することになる | — | 変わった時だけ | `renameEngine.ts:186-192, 385-430, 557` |
| agent の tool（create／update） | tool の `summary`（`params["summary"]`）。renderer の旧経路は `syntheticAiSpans` も作る | 平文 | main が capability を束ねる時に span を**作り直す**（`ipc.ts:1292-1300`）。create は常に配列、update は summary か content を送る時だけ | create は常に送る。update は tool が `summary` を渡した時だけ（モデルが同じ文を渡せば送り直し） | `toolExecutors.ts:519-529, 586-598`、`agent-writes/codex.ts:253-330, 350-470`、`ipc.ts:1040-1075, 1286-1300` |
| scan import／通常 import | scan：`summary`（create）、Phase の `summaryOverride`。通常 import：create に summary を渡さず、`content` の fallback に使う | 平文 | `[]` | scan は create のみ。通常 import は更新で summary を送らない（`content`・`icon`・`contextMode` だけ） | `scanImportOperations.ts:187-197, 259-275`、`importApi.ts:409-430` |
| ゴミ箱の capture／project snapshot の capture | `entry.summary`・phase 行を**全列そのまま** | raw | — | capture は読み取り。復元は raw 全部 | `src/features/trash-bin/captureHooks.ts:278`、`codexPhaseSnapshot.ts:36-44`、`projectSnapshotApi.ts:244` |

### S1-c 書き手ではない物（確認済）

- 概要を**書かない**Codex の INSERT／UPDATE：`map_writes.rs:885`（付箋→Codex の昇格、summary 列は指定せず）・`:1115`（同、`UPDATE authorship_spans SET codex_entry_id` で**本文の行**を付け替える）、`chronicle.rs:551`、`chronicle_bulk.rs`、`integrity.rs:354`（`source_chat_message_id` の NULL 化）、`domain_writes.rs:549`（`tags_cache`）、`agent_writes.rs:1762`（`apply_renderer_codex_create_fields`：context_mode・icon・notes のみ）。
- 診断用・非利用者 DB：`DB/narrative_extraction/nir1_capacity_fixtures.rs:508, 767`（NIR の capacity 測定用 fixture の builder／drift 用 UPDATE）。
- 試験専用の書込みは除外した（`#[cfg(test)] mod tests`、`*_tests.rs`、`tests/`、`test-support/`）。
- TS の mock／seed（B6）：`src/lib/browser-mock.ts`（概要 lane の行を読み書き。定数 `BROWSER_CODEX_SUMMARY_LANE_MODEL` `:3306`、INSERT／UPDATE `:4630, 4681, 7156, 7423, 5106, 5252, 8289, 8804`）、`src/lib/browser-mock/tutorialSeed.ts:163`、`scripts/seed-sample-ja.py`・`seed-sample-en.py`。

### S1-d 曖昧（今の書き方から 1:1 に決まらない経路）

| ID | 経路 | 理由 |
|---|---|---|
| A1 | R6 の「人が AI 作成の概要を編集」（デスクトップ debounce、モバイル、codexStore の undo／redo） | 今は `authorshipSpans: null` で行を触らず、AI の行が（位置がずれたまま）残る。新形の `Unmarked`＋「平文が違えば `summary_doc_from_plain`」は、**編集した瞬間に全文の AI mark を消す**（変えていない部分の mark を残す差分計算はこの関数に無い）。機械的な写し（行を書かない→Unmarked）はできるが、「AI 行が残る」今の挙動とは違う結果になる。どちらを意図するかは B1b の判断 |
| A2 | R8 の `restore_unknown_codex_authorship_spans`（journal の復元で、snapshot に span が無い／使えない時の fallback） | 今は概要全体に `source='unknown'`・`model='__lane_summary__'` の 1 行を書く。新形の origin は `Unmarked` と `Ai` の 2 つだけで、「`unknown` の mark を全 text に付ける」を表す物が無い。`Unmarked`（mark なし）にすると 4 区分の `unknown` の数が 0 になる（`humanRatio` の分子は `human + unmarked` なので、unknown 扱いと unmarked 扱いで割合が変わる） |
| A3 | R12 の rename（`codex_rename_apply`／`undo`） | 今は行を触らない。renderer は raw を平文として置換する（新形では raw が JSON なので、そのままでは JSON の文字列を置換してしまう）。計画書 B4 は「文書に位置を対応させて mark を保つ」とあり、Native の `normalize_summary_for_storage` に渡す入力が「置換後の平文」なのか「置換後の文書」なのか、現行の書き方からは決まらない。`Unmarked` の平文を渡せば AI の mark は全て落ちる |

---

## S2 往復：undo journal／ゴミ箱／project snapshot／NEX の journal／影響レビューの baseline／Feed の snapshot

概要を「生の列の値」で持つか「平文」で持つかと、復元時の書き戻し。

| 保存先 | 持ち方 | 書き戻し | file:line |
|---|---|---|---|
| undo journal（core `undo_journal`、agent_writes の journal）：create／update | `canonical_codex_entry_snapshot` の JSON（`'summary', summary` を `json_object` で**生の列の値**のまま入れる）＋`authorshipSpans`（`attach_codex_spans`＝概要・本文の全行、各行に `scope:"base"`） | `restore_codex_entry_fields`：`summary = ?3` に snapshot の値を**そのまま**（明示 null→NULL、キー欠落→`''`）。span は snapshot から全置換 | `DB/canonical_feed_snapshots.rs:160`、`CORE/snapshots.rs:66-83`、`CORE/undo_journal.rs:238-322, 361-432` |
| undo journal：delete | `{entry, cascade}`。`entry` は `canonical_codex_entry_snapshot`（生の summary、**`authorshipSpans` は付かない**）。`cascade.phases[].summaryOverride` は生 | `restore_deleted_codex_entry_from_snapshot`：`entry.get("summary").and_then(as_str)`（キー欠落・null は NULL。core の `''` とは違う）。Phase も `summaryOverride` の生を INSERT。span は戻らない（R7） | `DB/agent_writes.rs:2811-2814, 2818-2960, 3189` |
| renderer の undo／redo（`codexStore`／`phaseStore` の履歴） | その場の before／after の行（TS の `CodexEntry`／`CodexEntryPhase`＝生） | `undoPatch[key] = before[key]`（summary は null→undefined に変えるので NULL の概要の undo は**送られず戻らない**）。Native の通常の update を通る（`origin: undo` の context 付き）ので、新形では `Unmarked` で正規化される | `codexStore.ts:645-650`、`phaseStore.ts:565-575` |
| ゴミ箱 `trash_items.payload` | `summary: entry.summary`（**生**）、`phases[]`＝phase 行を全列そのまま（`summaryOverride` も生）。表示用の preview 判定だけ `summaryPlain` | Native `restore_codex_in_tx`：生の値を INSERT（`optional_string`）。Phase は `summaryOverride` の生。span は復元しない（payload に無い）。**byte 単位で戻る**（NULL も保つ） | `src/features/trash-bin/captureHooks.ts:256, 278`、`DB/trash_bin.rs:611-639`、`DB/trash_bin/phases.rs:105-116` |
| project snapshot `project_snapshots` | Codex：`project_snapshot_codex_entries.summary`（生。TS が `entry.summary` を渡す）。Phase：aux `codex_entry_phases` の行 JSON（生）。`authorship_spans` は aux で表全体（`owner=Body`） | Native の復元計画が `SELECT *` の値をそのまま INSERT。**byte 単位で戻る**。span は Body の scope を選んだ時だけ戻り、Codex の scope だけなら FK cascade で消えて戻らない | `DB/project_snapshots.rs:321-347, 1295-1326, 1575-1620`、`src/features/revision/projectSnapshotApi.ts:225-246, 445-489` |
| NEX の journal（`narrative_extraction/*_snapshots.rs`、`undo.rs`） | commit の entity ごとの before／after の snapshot＝`collect_codex_entry_snapshot`／`collect_phase_snapshot`（生。`authorshipSpans` は持たない） | Codex：`restore_codex_entry_patch`／`reapply_codex_entry_create_snapshot`／redo の patch が `summary` を `.and_then(as_str).unwrap_or("")` で書く（**NULL・欠落は `''` になり、byte 単位では戻らない**）。Phase：`as_str` で NULL を保つ（戻る）。span は一切触らない | `DB/narrative_extraction/codex_snapshots.rs:152-189, 291-338`、`undo.rs:494-519, 617-640`、`phase_snapshots.rs:96-141, 307-345` |
| 影響レビューの baseline | **平文**（`summaryPlain` を通した値。Phase の summary も `summaryPlainOrNull`）。DB の summary 列へは書き戻さない（比較専用） | 書き戻しなし | `src/features/impact-review/snapshot.ts:288-311`、`diff.ts:52-58` |
| Feed の snapshot（`narrative_change_events`） | snapshot の JSON ではなく **digest**。digest の前に `flatten_codex_summaries` が `summary`／`summaryOverride`（`rows` の生の表の行も）を `summary_plain` に通す。`authorshipSpans` は digest から外す | 書き戻しなし | `DB/narrative_extraction/change_feed.rs:3628-3690` |
| idempotency／request hash | 入力 payload の平文（`codex_create_request_hash` が `summary` を `unwrap_or_default`）。列の値ではない | 書き戻しなし | `DB/agent_writes.rs:1664-1681` |

### 「AI が作成→人が編集→undo」「削除→復元」の整理（新形の前提で、今の書き方から見た事実）

列が **byte 単位で元に戻る**経路（値は生の写し）：
- core の undo／redo（update・create の journal）：概要は snapshot の値そのもの。
- delete の undo（`restore_deleted_codex_entry_from_snapshot`）。
- ゴミ箱の復元（NULL も保つ）。
- project snapshot の復元。
- NEX の Phase の undo／redo（NULL を保つ）。

mark（または元の出所）が**落ちうる**経路：
- renderer の履歴の undo（`codexStore.update` の undo）：before が NULL の概要は `undefined` に変えるので、そのキーを送らない（戻らない）。
- renderer の履歴で、before が**旧形式（平文）**で live が文書の時：`normalize_summary_for_storage` の `Unmarked` は「平文が `current` と違う」ので `summary_doc_from_plain` に落ち、同じ平文でも byte は変わる（旧平文が文書になる）。逆に before が文書の JSON なら正規化されて保存される（`normalize_document` が自分の出力に対して冪等かは未確認）。
- NEX の undo／redo（Codex）：NULL を `''` に変える。
- project snapshot で Codex の scope だけを復元：今は span 行が消える（新形では値の中の mark が残る）。
- rename の undo：renderer が組む `oldValue`（raw を平文扱いした文字列）を書くので、raw が JSON になった後は JSON 文字列の置換結果が書かれる（A3）。
- journal の fallback（`restore_unknown_codex_authorship_spans`）：`unknown` を書く（A2）。

`authorshipSpans` を一緒に持ち、復元する経路：
- core の undo journal の create／update の `before_json`／`after_json`（`attach_codex_spans`。概要・本文の全行。`scope:"base"` の印つき）。復元は `restore_codex_authorship_spans`（全置換、timestamp は復元時刻）。
- Feed の digest では `authorshipSpans` を外す。
- delete の journal・ゴミ箱・NEX の journal は span を持たない。project snapshot は aux の表として持つ（Body の scope のみ戻る）。

---

## S3 生の値の使用（`summary_plain` を通さない空判定・長さ・位置・比較・hash）

方法：Rust は `#[cfg(test)]` の外の全 `.rs` を `summary|summary_override|summaryOverride` と空判定・長さ・比較・hash の語で走査し、SQL の `SELECT ... summary` も走査。TS は `.summary`／`summaryOverride`／`summary_override` を使う `src`・`electron/main`・`electron/shared` のうち `summaryPlain` を通さない物を 1 つずつ読んだ。**網羅の保証はしない**（変数名を変えて受けている箇所は、読んだ範囲でしか拾えていない）。

### 既知（brief で挙げられていた物の現状）

| 既知 | 現状 | file:line |
|---|---|---|
| agent_writes の fill-if-empty | **未対応**。`current_summary.as_deref().unwrap_or("").trim().is_empty()` | `DB/agent_writes.rs:2566-2582` |
| NEX の「非空なら拒否」 | **未対応**。`current_summary.trim().is_empty()`（`SELECT ... summary` の生の値 `:459-462`） | `DB/narrative_extraction/codex_operations.rs:459-488` |
| `utf16_text_len(summary)` | **未対応**。`restore_unknown_codex_authorship_spans` が生の summary の UTF-16 長で span を作る。呼び手：`CORE/undo_journal.rs:316`（restore）、`:1050-1056`（redo create）、`:268-316`（`live_summary` の SELECT） | `CORE/snapshots.rs:139-161`（`:146`） |
| semantic の `codex_index.rs` | **対応済**（A8）。`read_codex_for_index`（`:108-111`）と `upsert_codex_chunk`（`:159-160`）が `summary_plain` を通してから hash・embed text に使う | `src-tauri/crates/grimodex-semantic/src/codex_index.rs:59-135, 150-185` |

### 既知以外（生の値を平文として扱っている／生の値同士の比較）：10 件

| # | 場所 | 何をしているか |
|---|---|---|
| N1 | `CORE/undo_journal.rs:268-316` | undo 時、live の `summary`（生）と snapshot の `summary`（生）を `live_summary.as_deref() != summary` で比べ、違えば `restore_unknown_codex_authorship_spans`（上の `utf16_text_len`）へ進む。生同士の byte 比較なので、平文が同じで mark だけ違う場合も「違う」になる |
| N2 | `DB/narrative_extraction/codex_snapshots.rs:353-357`（`ensure_patch_pre_redo_matches_before`） | NEX の redo の前提検査で、live と before の `summary`（NULL は `''`）を生同士で比較。旧平文の journal と新形の live は平文が同じでも不一致になりうる |
| N3 | `src/features/codex/codexStore.ts:731-733`（`saveTypeAndSummary`） | `data.summary !== (before.summary ?? "")` で「概要が変わったか」を決める（`data.summary` は平文の下書き、`before.summary` は生）。`:800-802` の `undoPatch.summary = before.summary` も生 |
| N4 | `src/features/codex/components/codexDraftRestore.ts:19-53`（`textOf`）、`CodexDetailContent.tsx:1213-1222`（`draftBase.saved[field]` との比較）、`:1170`（`summaryRef.current === summary`） | 下書きの「保存済みの値」と DB の `summary` を生で比べる。取り戻した下書きの復元判定にも使う |
| N5 | `src/features/codex/components/CodexDetailContent.tsx:225, 392-393`＋`DetailsTab.tsx:1115, 1124` | 概要の textarea の状態を `entry.summary`（生）で初期化し、`summary === ""` で S5 のヒントと「AI で生成」ボタンを出す。生が JSON だと空の概要が空に見えない |
| N6 | `src/features/codex/components/PhaseDialog.tsx:68, 131, 165-166` | `current?.summaryOverride`（生）で初期化、`summaryValue.trim() || ""`、`take()` の `value === row[key]`（平文の下書き vs 生の行）で「変わったか」を決める |
| N7 | `src/features/codex/components/phaseDraftRestore.ts:39, 50`、`DetailsTab.tsx:493-499, 781, 839`（`latest.summaryOverride ?? ""`、`assertPhaseStillBased("summary", …)` `:536`） | Phase の概要の下書き・textarea の初期値・再読込の比較が生の `summaryOverride` |
| N8 | `src/features/codex/rename/renameEngine.ts:186-192`（`if (e.summary)`＝truthiness、`text: e.summary`）、`:385-424`（`applyReplacementsToString` と `buildRenameUndoUpdate`）、`detectOccurrences.ts:29`（`codex-summary` は plain と注記） | 生の `summary` を平文の source として検出・置換・undo の値に使う。生が JSON だと JSON の文字列そのものを置換する |
| N9 | `src/features/layout/adaptive/mobile/PhoneCodexNavigator.tsx:66, 76`＋`MobileWorkspaceSurfaces.tsx:322` | モバイルの下書きを `entry.summary`（生）で初期化し、保存時は `summaryDraft.trim()`。`.trim()` は保存のたびに値を変える |
| N10 | `src/features/codex/api.ts:383-386`（`codexUpdateCanonicalPayload`） | `computeBodyDiff(current.summary ?? "", data.summary ?? "")` で生の現在値と送る値の差分（位置）を作り、`canonicalPayload.diffs.summary` に入れて Native へ送る |

### 保存値を数える正しい使い方（そのままでよい）

- `DB/narrative_extraction/nir1_capacity_diagnostics.rs:1025, 1032`（`length(CAST(COALESCE(summary,'') AS BLOB))`）、`nir1_entity_relation_index.rs:2084`・`nir1_graph/input.rs:475`（`octet_length(summary)`）：保存バイトの計量。
- `electron/main/agentRunResumeNow.ts:243-277`：`summary_override` は `IS NULL` かどうかの有無だけを取り出す（NULL＝継承）。値は読まない。
- `src/features/trash-bin/captureHooks.ts:256`：空判定は `summaryPlain` 後。`:278` の payload は生を写す（往復用）。
- `src/features/impact-review/snapshot.ts:288-311`／`impactPending.ts:48`：baseline は平文。
- Feed：`change_feed.rs:3628-3690` が平文化してから digest。
- 入力側（呼び手が渡す平文）：`MCP/sanitize.rs:28-34`（2,000 byte）、`MCP/tools/codex.rs:251-254, 417-424`（`is_empty`／`utf16_text_len`）、`electron/main/ipc.ts:1044-1048`（`payload.summary.length`）、`agent-writes/codex.ts`（`syntheticAiSpans` の `text.length`）。これらは**列の値ではなくツール入力**で、B1b で span を作らなくなる（`Ai` の mark を Native が付ける）時に消える。
- 提案側の summary（列の値ではない）：`codex/extraction/carryover.ts:149-157`、`reviewEditPayload.ts:40-59`、`proposalPlanner.ts:115-130`、`CodexEntityProposalReview.tsx:126-131`、`DB/narrative_extraction/codex_carryover.rs:623-644, 722-726`。

### 生の値を空判定せず通すだけ（参考。読み取りの A 系で扱う物）

`electron/shared/readDomain/core/codexEntryTools.ts:110`（子項目の `summary` を生で出力）、`readDomain/features/codex/context/resolveApplicablePhases.ts:71-72`・`codexAiVisibility.ts:402`（`summaryOverride ?? base.summary` を生で解決結果へ）、`src/features/settings/exportUtils.ts:24`（JSON 書き出しが生の `summary`）、`src/features/export/NovelExportDialog.tsx:106`（生を渡すが `novelExport.ts:267` が `summaryPlain` を通す）、`DB/narrative_extraction/phase_operations.rs:229-240`・`DB/codex_writes.rs:1059, 1086`（Phase の現在値の生を `Leave`／キー無しで書き戻す）。

---

## S4 同じ概要の送り直し（変えていない概要を書き込みの入力に再び入れる経路）

| 経路 | `summary` を送る条件 | 根拠（file:line） |
|---|---|---|
| モバイルの type＋summary の更新 | **常に送る**（保存が起きれば `{type, summary}` の両方。type だけ変えても summary を送る。`.trim()` も通る） | `PhoneCodexNavigator.tsx:72-79`、`codexStore.ts:744-749` |
| デスクトップ詳細の summary の debounce | **変わった時（打った時）だけ**。打って元に戻した場合は同じ値を送る。flush も pending の分だけ | `CodexDetailContent.tsx:815-835, 1140-1190, 1542-1549`、`useAutoSave.ts` |
| デスクトップ詳細の他の保存（name・type・aliases・タグ・icon 等） | 送らない（`persistStructuralPatch` は触った key だけ） | `CodexDetailContent.tsx:726-731` |
| rename | **変わった時だけ**（`newValue === oldValue` は送らない） | `renameEngine.ts:415-418` |
| rename の undo | 変わった項目の before だけ（raw 文字列） | `renameEngine.ts:421-422, 611` |
| codexStore の update の undo／redo | `data` に入っていた key だけ（before は raw。NULL の概要はキーごと送らない） | `codexStore.ts:638-756` |
| codexStore の create の redo／delete の undo（古い journal の分岐） | **常に送る**（元の `summary` を全部。raw） | `codexStore.ts:542-560, 1067-1085` |
| 複製 | create に **常に送る**（raw） | `CodexManagementPanel.tsx:851-864` |
| テンプレ複写 | **常に送る**（元プロジェクトの raw） | `seedCodexTypes.ts:195-206` |
| import（通常） | create に summary を渡さない。更新は `content`・`icon`・`contextMode` のみ | `importApi.ts:409-430` |
| scan import の再実行 | create のみ（`summary`＋本文）。同じ id の更新は `parentId`・`notes` のみで summary は送らない | `scanImportOperations.ts:187-224` |
| agent の `update_codex_entry`（renderer／Mastra） | **tool が `summary` を渡した時だけ**。同じ文を渡し直されれば送り直しになる | `toolExecutors.ts:586-598`、`ipc.ts:1292-1300` |
| MCP の `update_codex_entry` | **param に `summary` がある時だけ**（trim 後の空は `''`） | `MCP/tools/codex.rs:373-395, 409-435` |
| NEX の Apply | create は常に（summary または `''`）。patch は `set`／`fill-if-empty` の時だけ | `codex_operations.rs:386-390, 459-520` |
| Phase の aggregate patch | **送らない**（product の呼び手が `summary` を渡さない） | `phaseApi.ts:398-460`、`usePhaseOverrideSave.ts`、`phaseStore.ts:764-776` |
| Phase の更新（PhaseDialog） | 変えた項目だけ（同じなら送らない） | `PhaseDialog.tsx:131-178` |
| Phase の更新（DetailsTab の debounce／undo／redo） | 打った時だけ／`data` の key だけ | `DetailsTab.tsx:530-548, 848-860`、`phaseStore.ts:560-626` |
| Phase の作成・削除の undo | **常に送る**（`summaryOverride` を create の入力に全部。raw） | `phaseStore.ts:436-441, 728-740` |
| Native 側：journal／ゴミ箱／project snapshot の復元 | 行の値を**全部**書き戻す（送り直しではなく raw の写し） | S2 |

---

## 曖昧とした行の一覧

1. **A1**（R6）：人が AI 作成の概要を編集する経路（デスクトップ debounce・モバイル・codexStore の undo／redo）。今は行を触らず AI の行が残る。新形の `Unmarked` では編集した瞬間に全文の mark が消える。
2. **A2**（R8）：journal 復元の `restore_unknown_codex_authorship_spans`。今は `source='unknown'` の行を書く。新形の origin（`Unmarked`／`Ai`）では表せない。
3. **A3**（R12）：rename。今は行を触らず、renderer が raw を平文として置換する。mark を保つ設計（B4）と、Native に渡す入力の形が現行から決まらない。

曖昧 3 件。S3 の既知以外は 10 件（N1〜N10）。
