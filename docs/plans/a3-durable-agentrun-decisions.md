# A3：durable な AgentRun と確認待ち、途中からの再開（F0-lite・R1 を含む）の判断記録

- 状態：**草稿・第 3 版（2026-11-27）**。第 2 版の独立レビュー（Fable の再諮問、4 観点の敵対レビュー）の指摘を入れた（第 8 節）。
  - 第 9 節の「画面で見える挙動」をユーザーに見せるまで、PR 4・5 に入らない。
    - 2026-11-28 20:31 に、第 9 節の全項目を本文で示した（第 9 節の「提示」）。PR 4 は旗を閉じたまま進める。旗を開ける前に改めて伺う。
  - PR 2 の列は、この版で決めた（[GDX-PRECHECK-001](../../policies/quality/iron-laws.md#GDX-PRECHECK-001)）。
- 担当：A3 の lane（grimodex-59）。統合者「統合」の引き継ぎ（2026-11-27）による。
- 根拠のユーザー決定：
  - 問 10（2026-11-26）：A3 は「新しい lane で実装まで」。
  - 問 11〜13、範囲の拡張の発言、問 14〜17（2026-11-27、第 7 節）。
  - 記録は `claude/nir1-contracts` の `docs/plans/nir1-pubg-records/`（問 11〜13 は `0de2aed37`）。
- 委任：この lane は NIR-1 の残レーンではないので、AGENTS.md の事前委任は及ばない。
  - 問 10 が委ねた「起案から実装まで」の技術判断は、この文書に記録する。
  - 保存の範囲、新しい authority、DR-MP5-11 と W12 の変更は、第 7 節の回答の範囲の内側でだけ行う。
- 正本：
  - [agent-collaboration-roadmap.md](agent-collaboration-roadmap.md) の F0-lite・R1・A3。
  - [ADR 007](../adr/007-agent-collaboration-execution-boundary.md) §2〜§5。
  - [ADR 008](../adr/008-agent-default-mode-and-write-approval.md) §4・§5。
  - [SessionTasks の判断](session-tasks-decisions-2026-11.md)。
  - [MP-5 の判断](mastra-mp5-decisions.md) の DR-MP5-5・DR-MP5-11、[脅威モデル](mastra-migration-threat-model.md) の W12。

## 1. 範囲

- 含む：
  - F0-lite のうち A3 が使う型（F0-lite-A）：
    - `TransportExecutionHandle`、`AgentRunStatus`、`AgentRunInteractionStatus`、`ExecutionAuthority`、`ProjectionAttachment`。
    - `AnalysisReadBasisEntryV1`。途中再開の選り分けに使うので、Release B に回さない。
  - R1：legacy の API と CLI の stream の handle を、subscribe／unsubscribe／detach／cancel／result に分ける。
  - A3：Run と Interaction の durable な記録、中断の検出と回収、起点の会話での再表示。
  - **A3 の拡張（2026-11-27）**：中断した Run を、保存した途中の状態から、読み直しなしで同じ Run として再開する（以下「途中再開」）。
- 途中再開の対象の経路：
  - **legacy の API の agent loop**：画面の agent loop で、今の本番の経路。A3 が持つ。
  - **Mastra の経路**：今は画面からつながっていない。
    - 段ごとの message の保存は MP-9 が持ち、A3 は Run・Interaction と再開の判断を持つ（DR-A3-8）。
    - MP-9 と再入の実証が済むまでは、中断を記録して「続けられない」と出す。
  - **CLI と Codex App Server**：途中再開しない。中断を `cancelled`（`resume_unsupported`）の終端として記録し、画面には「続けられない」と出す。
    - CLI は provider 側に続きが無い。
    - Codex App Server は、確定した turn の後からしか続けられない設計（`manager.ts:54-57` の pending sentinel）。
- 含まない：
  - R0（CLI の timeout）。A3 の State は「R1 と F0-lite の state contract で Blocked」で、R0 は前提に入らない。
  - A4a 以降（Background Session、UI の全体、hardening）。
  - Gate A（A1・A2。担当は Mastra）。
  - Release B の部分：子の Run、grant の受け渡し、Task の表。
- F0-lite のうち `WorkTaskStatus`・`minimal TaskContractSnapshotV1`（F0-lite-B）は、Release B の lane に回す（DR-A3-13）。

## 2. 確かめた事実（基点 origin/master `c063a0803`）

### 2.1 保存と schema

- schema の版は 48（`grimodex-core/src/lib.rs:3`）。
  - 版ごとの migration は、`grimodex-db/src/migrate.rs` の `migrate_impl` に `if current < NN` の区画で足す。
  - CED/1 が 49 を取る。A3 は、merge の直前に、次に空いている番号を確かめて取る（統合者）。
- 今の保存は、完了した turn の分だけ：
  - `chat_messages`：user と assistant の本文。
  - assistant の行の `metadata.tool_calls`：name、params、resultSummary（要約）、tokensUsed。
  - `thinking_blocks`。
  - `chat_message_prompts`：送った system prompt の snapshot。
  - 書くのは画面の Drizzle で、turn の完了の時点（`chatTurnStoreActions.ts:1149-1215`）。
- turn の途中の状態は、どこにも永続化されていない。
  - 対象：AI の出力、tool の結果の本文、未解決の確認待ち、loop の計数。
  - 途中の状態は、memory の Zustand と loop の局所の変数にあるだけ（`chatTurnStoreActions.ts:1077-1095`）。
- `mastra_message_parts` は、tool の結果を sha256 の digest に置き換えて保存する（`mastra_memory.rs:954-1007`）。今は turn の途中には書かない（MP-9 から）。
- AI Audit（`ai_audit_events`）：
  - 追記だけの hash chain で、会話や作品の削除に追随しない（forward-only）。
  - 再開の状態の置き場には使わない。使うと、会話の削除の後も本文が残る。
- 会話の削除は `chat_sessions` の削除で、子の表は FK の cascade で消える（`chat_typed_writes.rs:328,346`）。
- OCC と冪等性の既存の形：
  - OCC：`WHERE id=? AND version=?`（`plot_threads.rs:1508`）。
  - 冪等性：`idempotency_requests` と `run_atomic_create`（`idempotency.rs`）。
- 起動時の回収の前例は `post_effect_runs` だけ（`migrate.rs:8854`）。
- standalone MCP も同じ DB を開く（`grimodex-mcp/src/lib.rs:75` の共有 lease）。
- DB は、アプリの起動時ではなく `open_workspace` で開く（`electron/main/ipc.ts:2533`）。
- dev 版と packaged 版は、単一起動の lock が別（`electron/main/userData.ts:156-166`）。同じ workspace を 2 つの main が開きうる。

### 2.2 経路

- **本番の turn**：画面の `runAgentLoop`（`chatTurnStoreActions.ts:65,968`）が `sendAgentMessage`（`chatApi.ts:164`）を呼ぶ。
- **Mastra の経路**：`startMastraAgentTurn` の呼び手は、試験の外には無い（未接続）。
- **legacy の loop の状態**：
  - messages は純 JSON。
  - `runAgentLoop` の `options.messages` から、途中の会話を渡して入り直す入口がある。
  - 計数を注入・取り出しする継ぎ目は無い。計数は totalCalls、userQuestionCalls、totalTokens、limitMessageInserted、toolCallRecords、citations、cost。
  - 送信・tool 実行・route・abort の closure は、約 2,470 行の send の関数の中にある。
- **保存できる切れ目**は「その step の tool の結果がすべてそろった時点」と、「ask_user の保留の時点」。
  - ask_user の保留の spec（`PendingUserQuestion`）は純 JSON。
  - 同じ batch で先に終わった tool の結果は、局所の配列にある。
- **turn の開始時に一度だけ決まる値**：system prompt、Codex の注入、route、tools、tokenBudget。
- **hidden と Phase の判定**：prompt を組むときと、tool を実行するときの状態で決まる。
- **変更系の tool の冪等性**：`requestId = agent-tool:sha256(tool\0project\0toolCallId)` が決定的で、Rust の `idempotency_requests` で二重にならない。
  - 冪等の台帳が無い tool がある：`run_app_command`、`apply_layout_preset`。
- **capability**：main の memory にあり、TTL 5 分・一回限り。main が受けた provider の応答の tool_use だけから発行する（`electron/main/ipc.ts:1657-1723`）。再起動で消える。
- **検査の時点**：chat の policy と profile の egress は送信のたび、license は turn の preflight だけ。
- `requiresUserConfirmation` は manifest の宣言だけで、実行時に読む箇所は無い。

### 2.3 合意と材料

- **Mastra の担当（2026-11-27）**：
  - Run の記録は `mastra_*` と別の表に置く。
  - 段ごとの message の正本は MP-9 が持つ。A3 は、未解決の 1 件と再開の判断を持つ。つなぎは `turn_id` と `tool_call_id`。
  - Mastra の suspend／resume と snapshot は使わない。再開は、保存した message の列から新しい `generate()` を呼ぶ形で、未実証。
- **SessionTasks の担当の材料（DR-ST-1、Haiku 5.5、各 3 本）**：
  - 前の回の tool の結果を全部残す形（arm4）は、読み直しを 0 にした。
  - 一方で、検出は 9 件中 3 件（今の方式は 7 件）に下がった。
  - 3 本中 2 本は、入力が約 11 万 token になったところで、thinking だけで上限に達する回を繰り返した。
  - 途中再開は「同じ turn の中」の結果だけを戻すので、arm4（turn をまたいで残す）とは形が違う。それでも測定は入れる（DR-A3-12）。

### 2.4 第 2 版のレビューで確かめた事実

- **作者の発言の行**：user の行は、turn の完了時にだけ保存される（`chatTurnStoreActions.ts:1202-1210`）。中断の間は、DB に作者の発言が無い。
- **確認待ちの期限**：legacy の ask_user には期限が無い（`chatUserQuestionRuntime.ts:18-35`）。30 分の期限は Mastra の経路だけ（`mastraAgentTurnWire.ts:149`）。
- **checkpoint を取れる時点**：
  - assistant の tool_use は、実行の前に memory の conversation に積まれる（`agentLoop.ts:259-270`）。
  - tool_result は、batch が終わってから積まれる（`agentLoop.ts:348-378`）。
  - そのため、今の切れ目では、実行中だった tool_use が残らない。
- **tool_use と tool_result の対**：loop は対を崩さない。欠けると次の API の呼出しが壊れるので、失敗も error の tool_result で埋める（`agentLoop.ts:282-284`）。
- **読んだ版の記録**：`ToolResult` には、読んだ source や版の欄が無い（`agentTypes.ts:161-172`）。検索や一覧の tool は、複数の source を束ねて返す。
- **冪等の再実行で結果が返らない**：
  - codex 系の書込みの指紋には provenance が入る（`agent_writes.rs:1559-1584`）。
  - `mainOwnedProvenanceId` は、発行のたびの乱数（`ipc.ts:1691`）。
  - そのため、再発行した capability で再実行すると hash が合わず、拒否になる（`idempotency.rs:57`）。二重にはならないが、結果も返らない。
- **capability に束ねる値**：`executionId`・`chatMessageId`・`model` を、画面の `auditContext` と引数から取る（`ipc.ts:1646-1655,1695-1712`）。
- **backup**：
  - 自動の backup は `VACUUM INTO` で DB 全体を写す（`grimodex-db/src/lib.rs:715-748`）。
  - 写しの slim が消すのは chunk と FTS だけ（`lib.rs:219-228`）。
  - そのため、途中再開の状態も backup に入る。
- **workspace の lease**：`workspace_lease`（`workspace_lease.rs:61-132`）は shared／exclusive で、握っている相手を区別できない。

## 3. 判断（案）

- DR-A3P4-1：Mastra の非終端 Run は起動所有者の追跡有無にかかわらず残りとして扱い、30 分未満は回収待ち・書換え禁止とする。信頼境界：Native の終端記録または DB 終端だけを解放証拠とする。
- DR-A3P4-2：送信・続行・再生成は同じ interruption gate を通し、状態不明でも Mastra 限定にし、旧経路の書換え道具境界でも拒否する。信頼境界：renderer の印だけを認可根拠にしない。
- DR-A3P4-3：保存 outcome は refused／failed を終端失敗、skipped のみを成功可能として owner が判定する。信頼境界：保存側の一回限りの集計結果を終端記録前に検証する。


### DR-A3-1 置き場所と authority（問 13、条件つきの承認）

- grimodex-db に新しい module（`agent_runs.rs`）と、表 2 本（`agent_runs`、`agent_run_interactions`）を置く。Run、Interaction、途中再開の状態の唯一の正本にする。
  - 途中再開の状態と、tool 呼出しの台帳は、`agent_runs` の列に持つ（DR-A3-4）。表は 2 本のまま。
- D2a closed で、generic SQL を通さない。
  - 書くのは typed N-API（main 専用）だけ。
  - renderer は、typed の IPC で読み書きを頼む。main は、行の束縛（DR-A3-5）を照らしてから Native を呼ぶ。
- ADR 003 の手当ても同じ PR に入れる：
  - Drizzle parity の native-only の allowlist。
  - schema-contract の再生成。
  - D2a の台帳の写し（`electron/main/d2aSqlPolicyFixture.ts`）。
  - 件数の試験（`execute.rs`・`own-data-read.test.mjs`）。
  - CI でだけ走る `d2aOwnDataRead.pipeline.spec.ts` を、`napi:build` の後に手元で回す。

### DR-A3-2 Run の列と状態

- **列**：
  - ID：`run_id`（main が発番）、`root_run_id`（v1 では自分）。
  - 対象：`project_id`、`chat_session_id`、`turn_id`、`route`（legacy｜mastra｜cli｜codex_app）。
  - 起点：`origin_user_message_id`。画面が turn の開始時に発番する user の行の ID で、FK にしない（中断の間は行が無いので）。
  - model の snapshot：provider の ID、model の ID、endpoint の識別子（URL の hash）。API の key は保存しない。
  - 実行の権限：`execution_owner`（DR-A3-5）。
  - 状態：`status`、`terminal_reason`、`interrupt_reason`、`resumable`（真偽）、`not_resumable_reason`、`version`（OCC）。
  - 再開の門：`resume_block_detail`、`resume_blocked_at`。門で止まったことは、ここにだけ書く（status と `interrupt_reason` は変えない）。
  - 保存中：`finalizing_target_status`、`finalizing_target_reason`、`origin_assistant_message_id`（DR-A3-11）。
  - 時刻：`activity_at`、`created_at`、`updated_at`。
  - AI Audit とのつなぎ：`audit_execution_ids`（JSON の配列）。
    - Run から AI Audit の `execution_id` を 1 対多で持つ。
    - `ai_audit_events` は変えない。`operation_id` は NOT NULL で、意味も別なので使わない（Fable の K2）。
  - Release B 用に今は空で置く：`continuation_of`、`task_id`。
- **status は 9 つ**：
  - 非終端の 5 つ：`running`、`waiting_user`、`finalizing`、`interrupted`、`waiting_approval`。
    - `waiting_approval` は、承認待ちで止まっている（DR-A3-14）。
  - 終端の 4 つ：`completed`、`failed`、`cancelled`、`discarded`。
  - `interrupted` は非終端で、`resumable` が真なら途中再開の候補になる。
- **`resumable` と `interrupt_reason` は、別の列にする**：
  - `resumable` が偽のとき：途中再開できない。理由は `not_resumable_reason` に書き、画面に出す。
    - `checkpoint_write_failed`、`ledger_write_failed`：途中の状態や台帳を書けなかった。
    - `hidden_source_read`：hidden になった source を読んでいた（DR-A3-6）。
    - `restored_from_copy`：backup などの写しから戻した（DR-A3-7）。
    - `route_unsupported`：Mastra の経路の当面の扱い（DR-A3-8）。
    - 回収では真に戻さない。
  - `interrupt_reason`：なぜ止まったか。再開の門の結果では変えない。
    - `app_shutdown`、`renderer_lost`、`workspace_switched`、`profile_switched`。
    - `question_timeout`（Mastra の質問の 30 分）、`approval_timeout`（Gate A の承認の 30 分）。
    - `copied_snapshot`：写しの中で、非終端の行を中断に倒した（DR-A3-7）。
- **terminal_reason と status の対応**は、CHECK で固定する：
  - `completed`：`completed`、`limit_tokens`、`output_truncated`、`context_window_exceeded`。
  - `failed`：`provider_error`、`record_failed`、`timeout`。
  - `cancelled`：`user_stop`、`policy_revoked`、`license_restricted`、`permission_denied`、`authority_lost`、`resume_unsupported`（CLI・Codex App Server）。
  - `discarded`：`discarded_by_author`、`superseded_by_new_turn`。
- **一回性**：
  - 状態の変更は、「今の status が期待どおり」と version の両方を条件にする。
  - version を上げるのは、状態の変更だけ（Fable の K1）。
    - `activity_at`、台帳、checkpoint の書込みは version を上げない。
    - checkpoint の書込みの条件は、`execution_owner` が自分、非終端、`checkpoint_step` が今の値より大きいこと。台帳は step を使わず、`tool_call_id` の重複を拒む（DR-A3-16）。
    - main の台帳と画面の checkpoint が同じ version を競って、`resumable` が不必要に偽になることを避けるため。
- **会話ごとの active の制約**：
  - `chat_session_id` ごとに、active（`running`・`waiting_user`・`waiting_approval`・`finalizing`）の Run は 1 つまで（部分 unique index）。
    - `waiting_approval` は、承認待ち（DR-A3-14）が使う。index には初めから入れ、Gate A で作り直さない（Fable の K3）。
  - 新しい turn の開始と途中再開の claim が競っても、勝つのは 1 つ。

### DR-A3-3 Interaction

- **列**：
  - ID と対象：`interaction_id`、`run_id`、`root_run_id`、`chat_session_id`。
  - 種類：`kind`。
  - 呼出し：`tool_call_id`、`tool_name`、`args_digest`。
  - 中身：`request`（表示文。上限の長さを置く）、`resolution`（作者の回答）。
  - 承認の対象の版：`target_basis`（DR-A3-17）。
  - 状態：`status`、`version`。
- **kind**：
  - v1 で使うのは `user_question`（ask_user）と `approval`（DR-A3-14）。
  - `plan_amendment`・`permission` は、値だけ予約する。
  - Mastra の UI 系 6 本（10 秒）は記録しない。
- **status と遷移**：
  - `pending` → `resolved`：作者が答えた。質問は、live の回答でも、claim と一緒の回答でもよい。承認は DR-A3-15。
  - `pending` → `cancelled`：Run が終端（Stop、破棄、`superseded_by_new_turn` を含む）になった。
  - 承認の Interaction では、`resolution` に `approved` か `rejected` だけを書く（DR-A3-15）。
  - `superseded`：承認の対象が変わり、Gate A の交換で確かめ直しに通らなかった。
  - `expired`：Gate A の交換で失効と判定された。live の 30 分の期限そのものでは使わない（DR-A3-14）。
- **期限で閉じない**：
  - Mastra の 30 分の期限が切れても、Interaction は `pending` のままにする。
  - Run は `interrupted`（`question_timeout`）にする。live の保留は今どおり消費し、遅い live の回答は捨てる（DR-MP5-5）。
- **pending の制約**：`root_run_id` ごとに 1 件まで（部分 unique index）。Run の状態と Interaction は、同じ tx で変える。
- **回答の受け口**：main が、live の保留があるかどうかで振り分ける。
  - live の保留があれば、live の回答として受ける。
  - なければ、質問は claim と一緒の回答（DR-A3-6）として受ける。承認は、claim の後に「決める」で受ける（DR-A3-15）。
- **live の回答の後に落ちたとき**（`user_question` に限る。承認は DR-A3-15）：
  - Interaction が `resolved` で、checkpoint の未解決の spec に結果が無いことがある。
  - 再開のときは、`resolution` を元の `tool_call_id` の tool_result として入れる。

### DR-A3-4 途中再開の状態（checkpoint）と tool 呼出しの台帳

- **置き場所**：`agent_runs` の列。1 つの Run に 1 組で、切れ目ごとに上書きする。
  - `checkpoint`（JSON）、`checkpoint_step`、`checkpoint_digest`。
  - `tool_call_ledger`（JSON）。
- **tool 呼出しの台帳**：書き手は main だけ（第 2 版のレビューの N1・F1）。
  - main は、model の応答から tool の呼出しを受け取った時点で、tool_use を台帳に書く。
    - capability の発行の時点には結ばない。Gate A（A2）で発行が「承認が確定した後」に動いても、台帳の時点は動かない（Mastra の担当の指摘、2026-11-27）。
    - Mastra の経路では、owner が tool の呼出しを受け取る所（binding の execute の入口）から、port の台帳の操作を呼ぶ。
  - 書くもの：`tool_call_id`、名前、引数の正規形と digest、`executionId`、`chatMessageId`、`mainOwnedProvenanceId`、model。
  - 状態は 2 つを別に持つ：
    - capability の状態：`not_issued`／`awaiting_approval`／`issued`／`consumed`。
    - 実行の状態：`pending`／`committed`／`failed`。
  - 台帳は、main が見た provider の応答だけから作る。画面から受け取らない。
- **画面から受け取るもの**：
  - tool_result の本文と、その basis。
  - 計数（下記）。
  - main は、tool_result の `tool_call_id` が台帳にあることを確かめてから書く。
- **checkpoint の中身**（問 14 の回答の範囲）：
  - 作者の発言：本文、添付の参照、`mentioned_scene_ids` などの metadata、`createdAt`、`origin_user_message_id`。
    - 中断の間に作者の発言を再表示し、再開で保存するため。
  - その turn の中の、provider に依らない形の message の列：assistant の text・thinking と署名・tool_result の本文。
    - assistant の tool_use は台帳から組む。
  - loop の計数：
    - totalCalls、userQuestionCalls、totalTokens、limitMessageInserted、limitReason。
    - tokensIn と tokensOut。
    - toolCallRecords、citations、cost。
    - 画面に累積している assistant の本文、parentAuditExecutionId、token の drift の合計。
    - checkpoint は、上限の判定の後に書く。
  - 同じ batch の途中で止まっている場合：batch の tool_use の一覧と、先に終わった結果、未解決の ask_user の spec。
  - 読んだものの basis（`AnalysisReadBasisEntryV1`）。tool_result ごとに、読んだ source の種類・ID・版または内容の hash を持つ。
    - 検索と一覧の tool は、結果に載ったすべての source を持つ。
    - get_codex_entry の「注入済み」の stub は、その項目を basis に持つ。
- **中身に入れないもの**：
  - system prompt、Codex の注入、tools の manifest、route。再開のときに今の状態で組み直す。
  - API の key。
- **書く時点**：
  - 応答の直後、tool の実行の前（台帳の書込み）。
  - batch の tool の結果がすべてそろった時点。
  - ask_user の保留を開いた時点。
- **書けなかったとき**：
  - 台帳を書けなければ、その応答の変更系の tool を実行しない。読む tool は実行してよい。Run は `resumable` を偽にする（Run が `running`・`waiting_user`・`waiting_approval` の間だけ。DR-A3-25）。
    - 台帳の無い変更系の実行は、二重の書込みの元になるため。
  - checkpoint を書けなければ、`resumable` を偽にし、生成は止めない。
- **生成の途中で落ちたとき**：
  - 最後の切れ目から再開し、その後の生成をやり直す。
  - 途中まで出ていた出力は失われ、provider への送信と費用は、もう一度かかる。
- **大きさ**：tool の結果の累計は、今の `limit_tokens`（文脈の窓の 30%）の内側にある。checkpoint の上限は、文脈の窓から決める。

### DR-A3-5 実行の権限、束縛、中断の検出と回収

- **execution_owner**：main の起動ごとの ID（owner ID）。
- **owner の lock**：
  - main は、workspace を開いたら、owner ごとの lock file を握る。置き場所は workspace の `.grimodex/agent-run-owners/<owner ID>.lock`。
  - lock を握るのは Native。既存の `workspace_lease`（`workspace_lease.rs:63・110`）と同じ Rust の std の `File::try_lock` を使い、main の process の中で file を閉じずに持ち続ける。
  - 順序：lock を握る → owner ID を行に書く。手放すのは、自分の Run を interrupted にした後。
  - 同期フォルダの上の workspace で、lock が効かないことがある。
    - 回収は、行の `activity_at` が十分に古い（既定は 24 時間）owner だけに行う。（DR-A3-30：活動時刻は main が 30 秒ごとに進め、他の PC からの引き継ぎの下限は 30 分〔案 1〕。適用範囲は未決。）（適用範囲の後続の確認）同じ PC の異常終了後も、他 owner の回収下限は一律 30 分とし、帯の状態を読むときに間引いて 1 回再試行する（問 77-2、DR-A3-31 の Q4）。
    - 画面に「中断の検出が遅れることがある」と出す。
    - 孤児の行が active の index を塞いで、その会話で新しい turn を始められなくなることを避けるため。
- **すべての書込みの CAS に `execution_owner` を入れる**（B2）。
- **束縛**：
  - Run の開始と claim のたびに、main が sender（webContents）と navigation の世代に束縛し直す。束縛は memory に持つ。
  - 以後の IPC は、`project_id`・`chat_session_id`・`run_id` を行から引く。画面が送った値は、行と照合して違えば拒む。
  - capability に束ねる `executionId`・`chatMessageId`・`model` は、台帳の値を使う。
  - 開始時に、Native が同じ tx で、会話がその project に属することを検査する。
- **同じ起動の中の中断**：
  - main は、sender の destroyed・render-process-gone・navigation・窓の close と、workspace・profile の切替を見張る。
  - 見張りが当たったら、main の側の provider の transport と、main が実行中の tool を止める。
    - transport の終端を確かめてから、その Run を `interrupted` にする。
    - checkpoint は残す。
  - quit は、5 秒の上限の内側で自分の Run を `interrupted`（`app_shutdown`）にしてから、lock を手放す。
  - 強制中断（profile・workspace の切替・quit）は終端でなく `interrupted` にする。Mastra の担当の条件「終端を一度だけ記録」は、「中断を一度だけ記録」と読み替えて合わせる（第 8 節）。
- **回収**：
  - main が workspace の DB を開いた後に行う。
  - 非終端の行の owner ごとに、その lock を非 blocking で取ってみる。取れた owner は死んでいるので、その非終端の Run を `interrupted`（`app_shutdown`）にする。
  - 生きている別の main の Run は、lock が取れないので触らない。
  - `finalizing` の Run は DR-A3-11 で扱う。
  - MCP は回収しない。孤児の `running` を成功として扱わない。
- **削除**：
  - Run の行は、会話と作品の削除で cascade に消える。
  - 生きている Run の行が消えた後の書込みは、「行が無い」で失敗する。main はその Run の transport を止める。

### DR-A3-6 途中再開の手順

- **きっかけ**（問 16）：
  - 作者が、起点の会話で「続ける」を押したとき。
  - または、確認待ちの質問に答えたとき。
  - 起動時に自動では続けない。
- **門**（claim の前に、状態を変えずに検査する）：
  - license、AI policy、profile の egress、route と provider が有効なこと、model が使えること。
  - endpoint の識別子が snapshot と同じこと。違えば再開しない（送信先を変えないため）。
  - 通らないときは、`resume_block_detail` と `resume_blocked_at` だけを書き、理由を画面に出す。status、`interrupt_reason`、回答は変えない。
- **claim**（門の後に、1 つの tx で行う）：
  - `interrupted` を active の状態（既定は `running`。`pending` があるときは DR-A3-15）に変え、`execution_owner` を今の自分にし、sender に束縛し直す。
  - 質問（`user_question`）への回答があるときは、pending の消費と回答の記録も同じ tx で行う。
  - claim の後の status は、pending の種類で決まる（DR-A3-15）。
  - 冪等の key は、既存の `idempotency_requests` に置く（domain は `agent_run_claim`、Fable の K4）。
  - 勝つのは 1 つ。2 つの窓や 2 つの起動が、同じ Run を取らない。
- **組み直し**：
  - system prompt と Codex の注入は、今の状態で組み直す。
- **選り分け**（問 17）：checkpoint の結果を、今の状態に照らして選り分ける。
  - **hidden になった source**：その source を読んでいた Run は、途中再開しない。`resumable` を偽にし、「非公開にした項目を読んでいたため続けられない」と出す。
    - 外しても、その後の assistant の text と thinking に内容が写っていて、送り直すと漏れるため（第 2 版のレビューの F4・懸念 6）。
    - 判定には、Phase を含めた今の可視性を使う。
  - **版が変わった source、消えた source、basis の無い結果**：
    - tool_use との対は残し、本文だけを「中断の間に変わったため外した」に置き換える。
    - AI は、必要ならそこだけ読み直す。
  - **注入の集合が変わった場合**：get_codex_entry の「注入済み」の stub も、同じ扱いにする。
- **loop に入り直す**：
  - 保存した計数を戻す。上限は数え直さない（閾値の緩和にしない）。
  - batch の途中なら、残りの tool_use から入り直す。`runAgentLoop` に、この入口を足す（PR 5）。
- **未解決の ask_user**：
  - 同じ Run の続きなので、回答は元の `tool_call_id` の tool_result として渡す。
  - 質問は、起点の会話に再表示する。
- **落ちたときに実行中だった tool**：台帳で `tool_call_id` が分かる。
  - 読む tool は、同じ `tool_call_id` でもう一度実行する。最後の 1 件だけの読み直しになる。
  - 変更系の tool は、Gate A の前は再実行しない（第 2 版のレビューの N4）。
    - 台帳の元の `mainOwnedProvenanceId` と `requestId` で、commit 済みかだけを照会する。
    - 照会の結果（commit 済み／未実行）を、tool_result として AI に返す。
  - 冪等の台帳が無い tool（`run_app_command`、`apply_layout_preset`）も再実行しない。AI には「中断で結果が分からない」と返す。
- **capability の発行**：
  - 再開の後の新しい tool_use は、今どおり、main が受けた provider の応答から発行する。
  - 台帳の tool_use から capability を発行し直す経路は置かない。
    - capability を使うのは、変更系（14 本）と stage（`propose_scene_body`）の tool だけ（`ipc.ts:237-`、`:1663-1670`）。
    - 読む tool は capability を使わないので、台帳の `tool_call_id` でそのまま再実行できる。
  - stage の tool も、変更系と同じく再実行しない。同じ提案を二重に作らないため。台帳で、作られたかだけを照会する。
  - 変更系の承認の後の交換は、Gate A で決める。保存した resolution は、認可の根拠にしない。

### DR-A3-7 保持と削除（問 15）

- checkpoint と台帳は、Run が終端になった時点で消す。終端は `completed`・`failed`・`cancelled`（Stop を含む）・`discarded`。
- `interrupted` の Run の checkpoint は、期限なしで残す。
  - 作者は、起点の会話の「破棄」で捨てられる。捨てると `discarded`（`discarded_by_author`）になり、checkpoint を消す。
  - 破棄の置き場所と文言は、画面の PR の前にユーザーに見せる（第 9 節）。
- 同じ会話で、`interrupted` の Run があるのに新しい turn を始める操作：
  - 【改訂】この手順のうち送信・再生成の破棄は、問 78-2(b)（DR-A3-31）で「保存→破棄→入口の操作」に改められた。以下は当時の案。
  - 対象の操作：送信、再生成、message の削除、会話の消去。
  - 先に確認を出す（「中断した実行を破棄して進めますか」）。
  - 進めたら、新しい turn の開始と同じ tx で、その Run を `discarded`（`superseded_by_new_turn`）にする。preflight で止まったら、破棄も行わない。
  - 再表示した質問に、入力欄から答えた場合：送信でなく回答として扱う（DR-A3-3 の受け口）。
- 会話と作品の削除では、cascade で消える。
- **backup とその他の写し**（問 19）：
  - 対象：アプリが作る DB の写しのすべて。
    - 自動の backup（slim の段）。
    - 復元の前の退避（`backup_restore.rs:434-488`）。
    - migration の前の snapshot（`migration_supervisor.rs:925-944`。今は slim をしない）。
  - 写しでは、次のものを空にする。
    - checkpoint と台帳の列、Interaction の `request`、`resolution`、`target_basis`（DR-A3-17）。
    - slim の最後の VACUUM（`lib.rs:277`）の前に置く。そうすれば、本文は物理的にも残らない。
  - 非終端の行は、`interrupted`（`copied_snapshot`）に倒し、`resumable` を偽（`restored_from_copy`）にする。
  - 作者が破棄した後も写しに本文が残ることを防ぎ、保持を問 15 の範囲に収めるため。
  - 写しから戻した中断の実行は「続けられない」になる（第 9 節）。
  - export（作品の書き出し）に Run の表が入るかは、PR 4 の前に確かめる。入るなら、同じく空にする。

**DR-A3-7 追補（2026-12-12、利用者の決定 問211：移行で中断中の実行を残す）**

- 原因（529 で再現）：`shadow_migrate` が、消し込み済みの退避コピー（S）を複製して移行し、本番にしていた（`fs::copy(S→staged)`）。S は「利用者に残る写し」と「本番の入力・失敗時の戻し先」を兼ね、DR-A3-7 の「backup とその他の写し」はこの 2 つ目の役を見落としていた。
- 決定：1 回の capture から、消し込まない作業用の像（W＝staged）と、消し込む退避コピー（S）を作る。移行は W で行い、本番は W から作る。S は今まで通り消し込み、失敗時の戻し先も S のまま。他の写し（自動 backup、復元の前の退避、復元する backup）は変えない。
- W の基準となる初回ハッシュを取る前に、非終端の `agent_runs` の行と、それに紐づく `agent_run_interactions` の行を、それぞれ全列にわたって capture と照合する。完了済み・失敗・取消済み・破棄済みの実行とその対話、他の `agent_run*` 表、`mastra_message_parts` の未完ステップを含む他の表は件数のみの照合で、件数が変わらない内容の変更は検出しない。
- Unix では `VACUUM INTO` の直後に W が予約した通常ファイルと同じ実体（`(dev, ino)`）で、権限が `mode & 0o077 == 0` を満たすことを検査し、不一致なら本番の置換前に移行を中断する（Windows では検査しない）。退避コピー S（`PendingSnapshot`）にも従来から予約したファイルを閉じて `VACUUM INTO` が開き直すまでの間があるが、この検査の対象外とする。
- 初回照合（上の 1 項目）の追加時間は、`cargo-fast.sh test`（test profile、最適化なし）・1 スレッドの計測で、ダミーの 1 万 run（各 checkpoint 10,240 バイト、各 run に interaction 1 件）のうち非終端 200 件（`interrupted` 150・`waiting_approval` 50）・完了 9,800 件の分布で 0.187 秒（上限 5 秒）。全 1 万件が `interrupted` の最悪値は 6.56 秒で上限 5 秒を**超える**が、合否の対象としない。`idx_agent_runs_one_active_session` により active の状態（`running`・`waiting_user`・`waiting_approval`・`finalizing`）は chat session ごとに 1 件以下である。release profile は未測定。
- 予約名（`grimodex.db.migration-<UUID>`）を本番ファイルのハードリンクなどの別名として作った場合、孤児の掃除でその別名だけに属する副ファイル（`-wal`・`-journal`）が先に列挙されると、別名を検出して `MIGRATION_LIVE_ALIAS` で移行を拒否する前に、単独リンクの通常ファイルとして削除されうる。`canonicalize` はハードリンクの別名を解決せず、その別名の副ファイルは保護の一覧に入らないためである。その別名を本番として使っていた場合に限り、WAL にしかない確定済みの変更や、rollback journal にしかない復旧情報を失いうる。K の制限（予約名は作業用ファイルとして扱い、本番の別名として作った場合は保証しない）の延長として、利用者の決定（問226）により直さず記録する。通常の使い方では起きない。
- 失敗・異常終了：移行に失敗したときは `Cleanup` が今回の W と副ファイルの削除を試みる。孤児の掃除は旗の状態によらず、移行（`shadow_migrate`）の排他 lease の下でだけ行う。同一版の通常 open（shared lease）では消さない。削除に失敗しても警告を残して移行を続け、次の移行で再試行する。
- 掃除の対象は作品フォルダ直下の `grimodex.db.migration-<UUID>` と、その `-wal`・`-shm`・`-journal` だけ。本番の `grimodex.db`・`-wal`・`-shm`・`-journal` と同一実体のもの、`nlink > 1` のもの、シンボリックリンク、通常ファイルでないものは削除しない。本番の置換前の安全確認は省かない。
- 作品フォルダの `grimodex.db.migration-<UUID>[-wal|-shm|-journal]` の名前のファイルは Grimodex の作業ファイルとして扱い、利用者が本番の別名として作った場合は保証しない（本番が `nlink==2` の別名を持つ間の移行は `MIGRATION_LIVE_ALIAS` で拒否する）。
- 診断・評価用の別プロセス（`nir1-*` の CLI・examples・評価用 N-API）は workspace lease を経ずに作品を読みうるため、移行中の同じ作品に同時に使わない前提とする。
- 見える制限（利用者の確認済み 問212：受け入れる）：①移行そのものが失敗して S から戻した場合、中断中の実行は消し込まれる（作品の本文は消えない）。②異常終了から次に `shadow_migrate` に入る open まで、作品フォルダに W が残りうる（live と同じ内容）。DR-A3-7 の条件「異常終了の後にも残さない」との差として記録する。
- ②の補足：権限などのために W を削除できない場合、次の移行後も W が残りうる。残っている間は、作者が破棄した実行の checkpoint・台帳・Interaction が W の中に残る。
- 版をまたいだ再開：利用者の確認済み 問212：**今の検査だけで許す（A）**。中断中の実行を残すので、続けてよいかは今の検査だけで決める（checkpoint の `v`、道具の表、承認待ちの整合、provider・model・endpoint）。記録の形・台帳の意味を非互換に変える版は checkpoint の `v` を上げる。道具の表は fail-closed のまま。道具の入力形の変化は検査されない（読む道具の再実行はエラーとして返るだけ）。承認を適用する時の `target_basis` と現在の行の版の照合は未確認。更新を挟んだ「続ける」は版の前の実機で確かめる（M4 の手順）。
- **以後の移行の前提**：これからの schema の移行は、checkpoint つきの非終端の実行を持つ DB を初めて移行する。`agent_runs`・`agent_run_interactions`・`mastra_message_parts` を変える移行の段は、本試験（`agent_runs_survive_schema_upgrade_migration`）と同じ形の保持の試験を足す。
- 試験：`agent_runs_survive_schema_upgrade_migration`（529）ほか（移行失敗時の W の削除、孤児の掃除、削除失敗時の警告と再試行、実プロセスの異常終了）。

### DR-A3-8 Mastra の経路

- electron/main に `AgentRunRecorder` の port を置く。操作は、開始、Interaction の開閉、台帳と checkpoint、中断、終端。
- Mastra の担当が、`mastraTurnOwner.ts` から呼ぶ。条件（第 8 節）：
  - 開始の記録は admission の後、audit の begin の前に置く。
  - 失敗は、wire の既存の拒否の理由に写す。
  - 中断と終端は、すべての終わり方で一度だけ記録する。
  - quit の 5 秒の上限の内側に収める。
- 段ごとの message の正本は MP-9（`mastra_message_parts`）が持つ。
  - **2026-12-24 追記。** 旗 M の回では「MP-9 の message への参照（`turn_id`、最後の段）と、未解決の 1 件だけ」という制限を改める。checkpoint には開始時の起点、各段で更新する `counts`（`tokensUsed`・`limitNoticeSend`）、記憶が新規作成した会話行の ID（`writtenMessageIds`）も持たせる。保存する項目と寿命は [DR-MP9-9 の改訂・追記](mastra-mp9-decisions.md#dr-mp9-9) を参照。
  - source の印は、MP-9 の parts が持つ（Mastra の担当）。
- MP-9 と再入の実証が済むまでは、Mastra の Run は `resumable` を偽で記録する。
  - **2026-12-28 追記（利用者の回答、2026-12-28）。** 途中で止まった Mastra の返事は、アプリの再起動の後も続けられるようにする。この追記は「返事の続き」だけを対象にし、承認待ちからの出し直し、保留中の問い合わせ、その回答は今のまま閉じる（復元しない）。質問・画面の操作・本文の提案の途中で止まった回は、今と同じく続けられない。段と台帳の正本は MP-9 と A3 の記録が持つ（[再入の決定](mastra-reentry-decisions.md)）。
- W12 と DR-MP5-11 の改訂は、Mastra の担当の PR で行う。

### DR-A3-9 live の保留を伸ばさない

- durable な記録は、live な保留の寿命を変えない。
  - Mastra の `ask_user` の 30 分、書込み行列の枠は今のまま。
  - recorder の書込みが、自分の書込み行列の枠を待たないこと。
- Mastra の期限が切れたら、live の保留は消費し、Run は `interrupted`（`question_timeout`）にする。Interaction は `pending` のまま（DR-A3-3）。
- legacy の ask_user には期限が無いので、今どおり。
- Stop は `cancelled` で、checkpoint を消す。Stop は「再開しない」という作者の意思だから。

### DR-A3-10 R1

- `chatStreamTransport.ts` と `cliApi.ts` の `cleanup` を、5 つの操作に分ける。
  - `subscribe`／`unsubscribe`：1 つの projection の購読者だけに作用する。
  - `detach()`：UI への配信を止めるだけ。
  - `cancel()`：abort を要求する。
  - `result`：終端で一度だけ resolve する。
- Mastra の turn の handle は、4c-2 の後に、Mastra の担当と範囲を決める。

### DR-A3-11 終端と message の保存の順序

- 終端の前に、`finalizing` の段を置く。
  1. 終端の CAS の代わりに `finalizing` を CAS で取る。勝った側だけが進む。checkpoint は残す。
  2. 勝った画面が、Drizzle で完了の message を保存する。
  3. main が、`completed`（または該当の終端）にして、checkpoint と台帳を消す。
- 1 で、予定の終端（`finalizing_target_status`、`finalizing_target_reason`）と、`origin_assistant_message_id` を行に書く（Fable の B1）。
  - Stop も `finalizing` を通る（`chatTurnStoreActions.ts:1153`）。予定の終端が `cancelled`・`user_stop` になる。
- 2 の保存は、id で冪等にする（PR 4）。
  - user の行と assistant の行は、別の step で保存される（`chatTurnPersistence.ts:34-38`）。
  - 保存を同じ id で何度流しても、結果が同じになるようにする。
  - assistant の行は、予約の行（`reserved`）が先にあることがある。完了の判定は、id の有無でなく、予約が外れたことで行う。
- 2 の後・3 の前に落ちたとき、回収が `finalizing` の Run を見つけたら：
  - 両方の行が完了していれば、予定の終端にする。
  - そうでなければ、予定の終端が `cancelled` でないとき（`completed` 系と `failed` 系）は `interrupted`（`resumable` は真のまま）に戻す。再開は、保存の step からやり直し、予定の終端にする。失敗の予定の実行が「中断」と見えることは、PR 5 の画面を見せるときに含める。
  - 予定の終端が `cancelled` のとき（Stop）は、保存を流し直してから `cancelled` にする。Stop は「再開しない」という作者の意思だから。
- 同じ起動の中で、`finalizing` の間に画面を失ったとき：main の見張りが、回収と同じ判定を行う。
- Stop と provider の終端が競っても、`finalizing` を取れるのは 1 つなので、message は一度だけ保存される。
- 途中再開で完了した turn は、起点の会話の、元の turn の位置に保存する。

### DR-A3-11a PR 4・5 の前に決めること（Fable の第 3 版の懸念）

- 台帳の `mainOwnedProvenanceId`：未発行の行では空にし、発行のときに書き足す（Native の操作は DR-A3-15）。`awaiting_approval` を通すかは、Gate A の A2 が決める。
- 非終端の Run がある会話での、発言の編集して再送（後ろの履歴を削る）と A/B の採用（turn を始めずに行を足す）の扱い（M4 の指摘。`chatPersistenceStoreActions.ts`）。
- legacy の agent が出典の要る tool の前に予約する空の assistant 行の、破棄のときの扱い（M4 の指摘。`chatAssistantRowReservation.ts`）。
- 判断記録の「会話の消去」に当たる操作は、全チャット履歴の削除（`chat_project_history_clear`。会話ごと消え、Run も cascade）と会話の削除。画面の `clearMessages` は表示を空にするだけ。
- 台帳の `executionId`・`chatMessageId`：今は画面の auditContext から来る（`ipc.ts:1647-1648`）。main がこれを、Run の行と照合してから台帳に書く。
- 「owner は生きているが memory に Run が無い」行：interrupted の書込みに失敗した場合や、同じ起動の中で復元した場合に生じる。main が workspace を開くたびに、自分の owner の行を memory と照らす。
- CLI の Run の回収：`cancelled`（`resume_unsupported`）にする。`interrupted` にはしない。

### DR-A3-12 受入れの測定

SessionTasks の材料に対応して、次を受入れの条件に入れる。

- 再開の前後で、文脈の大きさが変わらないこと（同じ turn の中の結果だけを戻すので）。
- 出力の上限で打ち切られた後に、抜けられること（thinking だけの打ち切りを繰り返さないこと）。
- mock の provider で、決定的に確かめる。実 API の測定は、Anthropic の API で、別に伺う。

### DR-A3-13 F0-lite を A と B に分ける

- F0-lite-A（この lane）：`TransportExecutionHandle`、`AgentRunStatus`、`AgentRunInteractionStatus`、`ExecutionAuthority`、`ProjectionAttachment`、`AnalysisReadBasisEntryV1`。
- F0-lite-B（Release B の lane）：`WorkTaskStatus`、`minimal TaskContractSnapshotV1`、`AnalysisReadBasisV1`（束ねた形）。
- F0-lite-A の型をどの PR で入れるかは DR-A3-19。
  - DR-ST-9 で、作者が書く目的と条件の欄が外れた。そのため `TaskContractSnapshotV1` は、中身を定め直す必要がある。
- roadmap の F0-lite と、Release B の前提（`session-tasks-decisions-2026-11.md:84-85`）の「F0-lite」を、F0-lite-A に読み替える注記を、docs の PR で足す。

### DR-A3-14 承認待ちも記録する（問 22・23）

- 経緯：
  - 第 3 版までは「v1 では承認を記録しない」とした。AWA/1 の「却下・時間切れは DB の行を足さない」と、ADR 007・008 の 2026-11-23 の追補（承認の要求はメモリだけ）に合わせるためだった。
  - Gate A の判断記録（#1201・#1206）が、承認の要求は Release A の A3 の Interaction を参照する形で確定した。そこで、このぶつかりを示して利用者に伺った。
  - 回答：問 22「記録する (推奨)」、問 23「及ぼす (推奨)」（第 7 節）。
- 判断：
  - Gate A で承認が要る書換え系の tool の承認待ちを、`approval` の Interaction として記録する。Run は `waiting_approval` になる。
  - AWA/1 の作者の出来事の更新・削除の承認にも、同じ記録を及ぼす。AWA/1 の追補の改訂は、年表の担当が DR-AWA-2（`claude/awa1-docs`）で行う。
  - 記録するもの：承認の要求、承認、却下、live の期限切れ。中身は、対象の要約、対象の版（DR-A3-17）、作者の判断。Run の終端で、Interaction の `request`、`resolution`、`target_basis` を空にする（DR-A3-7）。
  - 保存した承認は、認可に使わない。
    - 再起動の後は、承認のカードを起点の会話に出し直す。
    - 作者が承認したら、Gate A の交換で main が確かめ直し、一回限りの capability を出す。
    - 交換の状態（capability の発行・消費）は、memory の中だけに置く（Gate A の判断記録の 23 行目）。
  - Gate A の live の 30 分の期限が切れたとき：
    - Interaction は `pending` のままにし、Run を `interrupted`（`approval_timeout`）にする。
    - 作者は、後から「続ける」で承認できる。そのときも、交換で確かめ直す。
  - port：A3 は、承認の Interaction の開閉を port に出す。Gate A の A2 は、承認の要求を開くときと閉じるときに、それを呼ぶ（Mastra の担当）。

### DR-A3-15 承認の操作と台帳の書き足し（Native の形。2026-11-28、Mastra の担当と確認）

- 確認した相手：Mastra の担当（Gate A の A2 を持つ）。承認の要求と判断の保存の中身（DR-A3-14）は変えない。
- **承認の操作**（呼び手は A2。どれも Run の owner と version、期待する status を条件にする）：
  - 開く：`running` → `waiting_approval` と、`pending`（kind=`approval`）の作成を同じ tx で行う。
    - 同じ root に `pending` があれば、`AGENT_RUN_PENDING_INTERACTION_EXISTS` で拒む。
    - 1 つの応答に承認の要る tool_use が複数あるとき、A2 は 1 件ずつ直列にする。
  - 決める（live も再起動の後も同じ）：`pending` → `resolved`（`resolution` は `approved` か `rejected`）、`waiting_approval` → `running`。
  - 無効にする（交換の確かめ直しに通らない）：`pending` → `superseded` か `expired`、`waiting_approval` → `running`。`resolution` は書かない。
  - live の 30 分の期限切れ：Run を `interrupted`（`approval_timeout`）にする。`pending` は残す。
- **claim**：
  - `pending` が承認なら、claim は Run を `waiting_approval` にし、`pending` を消費しない。承認への回答を claim と一緒に渡したら拒む。
    - その後は、live と同じ「決める」「無効にする」を使う。
  - `pending` が質問で、回答があれば消費して `running`。回答が無ければ `waiting_user`（`pending` を残す）。
  - claim の戻り値に status を入れる。
- **呼ぶ順**（承認）：
  - 交換の確かめ直し → 「決める」（`approved`）→ 台帳に発行を記録 → Capability を使う → 台帳に実行の状態を記録。
  - 「決める」と発行の記録の、どちらかが失敗したら、Capability を使わない。
- **台帳の書き足し**：`tool_call_id` の行に、次を書く。条件は台帳の追記と同じ（owner、非終端。DR-A3-16）。
  - `mainOwnedProvenanceId`：空の行に 1 度だけ。
  - capability の状態：前へ進むだけ（`not_issued` → `awaiting_approval` → `issued` → `consumed`。段を飛ばしてよい）。
  - 実行の状態：`pending` から `committed` か `failed` へ 1 度だけ。
  - `requestId` は保存しない。tool・project・`toolCallId` から決定的に再計算できる。
- **落ちた後の再開**：
  - `resolved`（`approved`）は、tool_result として入れない。変更系は、DR-A3-6 のとおり commit 済みかの照会だけにする。
  - `rejected`・`superseded`・`expired` は、実行していないことが決まっているので、status と `resolution` から固定の文を組んで AI に返す。文は保存しない（文言は A2 が持つ）。
- **版**：要求時点の対象の版は `target_basis` に持つ（DR-A3-17）。
- **Mastra の経路**：当面 `resumable` が偽（DR-A3-8）なので、claim は使えない。`approval_timeout` で中断した Run の `pending` は、破棄か `superseded_by_new_turn` で `cancelled` になる。

### DR-A3-16 段 A のレビューを受けた直し（2026-11-28）

段 A の差分を Fable（read-only、effort high）が読んだ指摘への判断。保存の中身と範囲は広げない。

- **終端で本文を消す**：`finalizing` の確定（回収を含む）、破棄、`superseded_by_new_turn` の同じ tx で、その Run の全 Interaction の `request` と `resolution` を空にする（DR-A3-14 の実装漏れ）。
- **開始**：同じ会話に非終端の Run（`interrupted` を含む）があれば、開始は `AGENT_RUN_UNFINISHED_SESSION_EXISTS` で拒む。始めるときは、破棄して始める操作（`superseded_by_new_turn`）を使う。index は変えない。
- **CHECK の範囲**：status と `terminal_reason` の対応は CHECK で固定する（DR-A3-2）。`interrupt_reason` と `not_resumable_reason` の語は CHECK に置かず、Native の型で固定する（語を足すたびの表の作り直しを避ける）。
- **`request` の上限**：UTF-8 で 64 KiB。超えたら拒む。
- **戻り値と拒否の理由**：状態を変える操作は、新しい version と status を返す。拒否は、行が無い／owner が違う／終端／version か status の食い違い／step の逆行を分ける。
- **読み**：非終端の行を持つ owner の一覧、`finalizing` の一覧、Run 1 件の状態を足す。再表示と再開の読みは、PR 4・5 で足す。
- **状態だけを動かす操作は公開しない**：Run の状態と Interaction は、同じ操作で変える（DR-A3-3）。
- **台帳は step を使わない**：main の台帳と画面の checkpoint が同じ番号を競わないようにする。台帳の一回性は、`tool_call_id` の重複の拒否と、状態の前進で守る。`checkpoint_step` は checkpoint の書込みだけが使う。
- **claim の再送**：今の行が、保存した結果（owner、version、status）と違えば拒む。claim は `interrupt_reason` を消す。
- **`resumable` を偽にする操作**：偽の行の理由は上書きしない。`restored_from_copy` は写しの消去だけが書く。
- **回収**：
  - Native が owner の lock を取り、握ったまま 1 つの tx で行う。取れなければ何もしない。
  - 行の `activity_at` の古さの下限は引数にする。DR-A3-5 の「24 時間」は lock が効かない場合の備えで、同期フォルダかを判定する仕組みは今は無い。判定と値は PR 4 で決める。（後続の確認）別の PC からの引き継ぎの下限は問 72（DR-A3-30 の案 1）で 30 分とした。同じ PC の異常終了後も、他 owner の回収下限は一律 30 分とし、帯の状態を読むときに間引いて 1 回再試行する（問 77-2、DR-A3-31 の Q4）。
  - 戻り値は、対象の Run ごとの `run_id`、version、結果にする。
  - 生きている main が、自分の `finalizing` の 1 件に同じ判定をする操作を足す（DR-A3-11）。
- **写し**：
  - 変えた行が無ければ、`VACUUM` しない（全利用者の移行の時間と一時領域を増やさない）。
  - 消去に失敗した写しは、消す。
  - 復元では、置き換える前の staged の写しの非終端の Run を `interrupted`（`copied_snapshot`）、`resumable` 偽にする。消去に失敗したら、live を置き換えずに中止する。
  - DB を開けないときの生の写し（forensic の控え）は消去できない。例外として受け入れる（第 5.1 節）。
- **write clock**：`agent_runs` の 2 表も、ほかの実表と同じく対象のままにする（`messages` などと同じ既存の挙動）。
- **入れないもの**：Interaction と台帳の照合は足さない（Gate A が交換の時点で確かめ直す）。

### DR-A3-17 承認の対象の版を保存する（2026-11-28）

- 利用者の回答（2026-11-28 13:03 JST、AskUserQuestion。Mastra の担当のセッション。A3 の担当は直接見ておらず、その会話記録から原文を機械的に取り出して確かめた）：
  - 問い（見出し「承認の版」）：「AI が既存の項目（Codex の項目や出来事など）の書き換え・削除を提案し、承認待ちのままアプリの再起動や 30 分の時間切れをまたいだ場合に備えて、提案した時点の対象の版を保存しますか？ どちらでも、出し直した承認画面を見せた後に対象が変わっていれば実行しません。（A3 の次の PR の merge 前に決まれば列の追加だけで、後なら保存形式の版が 1 つ増えます。）」
  - 選んだ「版を保存する (推奨)」の説明：「対象の種類・ID・版（版が無ければ内容の照合値）だけを承認の要求と一緒に保存します。本文は保存しません。作業が終われば消し、バックアップなどの写しでは空にします。出し直すときに提案の後の変更があれば、承認画面を出さず AI に知らせて提案し直させます。」
  - もう一方の「保存しない」は選ばれなかった。
- これは版の保存だけの回答で、Gate A の A2 の設計全体の承認ではない。
- 回答の記録：contracts の `01bd9860c`（統合者の記録の問 29）。
- **列**：`agent_run_interactions.target_basis`（nullable の JSON の配列）。
  - 新しく作る対象の承認と、質問（`user_question`）では null。空の配列は拒む。
  - 要素は `AnalysisReadBasisEntryV1`：`sourceKind`、`sourceId`、`version` か `contentHash` のちょうど一方。本文は入れない。
  - 上限：1〜64 件。`sourceKind` は 64 byte、`sourceId`・`version`・`contentHash` は各 256 byte、JSON 全体は 32 KiB。
  - 承認を開く操作の引数で受ける。
- **読み戻し**：Run の `pending` の承認（Interaction の ID と version、`tool_call_id`、`tool_name`、`args_digest`、`target_basis`）を返す読み関数を持つ。claim の前でも読める。
- **消去**：Run の終端と写しで、`request`・`resolution` と一緒に空にする。
- **変更があったとき**（呼ぶ順）：作者が「続ける」→ 門 → claim（`waiting_approval`）→ A2 が `target_basis` を今の状態と照らす → 違えば承認の画面を出さず「無効にする」（`superseded`）→ `running` で、固定の文を AI に返す。Mastra の経路は当面 `resumable` が偽なので、この流れは legacy の経路だけ。

### DR-A3-18 返事待ちの間にほかの手順を進める（Release B）と、PR 2 の保存の形

- 利用者の回答（2026-11-28 13:35 JST、AskUserQuestion。SessionTasks の担当のセッション。A3 の担当は直接見ておらず、その会話記録から確かめた）：問い（見出し「待ちの間」）に「ほかの手順は進める」。選んだ説明は「待ちの手順を別の実行に分けて並行で進めます。保存側の決定を変える作業と確認が増えます。」
- PR 2 の保存の形は変えない。
  - 当たるのは部分 unique index 2 本（会話ごとの active な Run は 1 つ、root ごとの `pending` は 1 件）で、後の版で作り直し、表は作り直さない。`root_run_id` の列はすでにある。
  - 子の実行の形（深さ、同時の数、`pending` の数）が未定のうちに緩めない。
- Release B の起案で変える所：index 2 本の述語、開始と claim の検査、回収・claim・破棄・終端の単位（root と子）、roadmap の「root ごとの pending は最大 1 件」。status や `terminal_reason` の語を足す場合だけ、表の作り直しが要る。
- 保存の追加（子の行と親子の紐付け）と上の決定の変更は、Release B の起案側で利用者に確認する。

### DR-A3-19 段 B（N-API と型）の形

- owner と lock は Native が持つ。JS から owner の文字列を受けない。
  - workspace ごとに Native が owner を発番し、lock を握って N-API の状態に持つ。
  - `interrupted` の行への操作（claim と門の記録、破棄、`superseded_by_new_turn`、`resumable` を偽にする操作）は、旧 owner を行から読む。
  - 死んだ owner の `finalizing` を閉じる操作（読みと確定）も行の owner を読む。生きている owner の行は触らない（その owner の lock を取れることを確かめる）。
- N-API は main 専用。1 つの操作に 1 つの関数を置く。引数は知らない field を拒み、戻りは JSON。
  - 出すのは、Gate A の A2 の port と PR 4 が呼ぶ操作だけ。写しの消去と、lock の生の操作は出さない。
  - `AGENT_RUN_*` の印は、TypeScript の union と parser で受ける。
- F0-lite-A の型の範囲（DR-A3-13 の読み替え）：
  - PR 2b：status の union、`AnalysisReadBasisEntryV1`、port（`AgentRunRecorder`）の型だけの file。Rust の語との一致を試験で確かめる。
  - PR 3（R1）：`TransportExecutionHandle`、`ProjectionAttachment`。
  - PR 4：`ExecutionAuthority`。

### DR-A3-20 再確認を受けた直し（2026-11-28、merge の後に表を作り直さないために）

- **語の CHECK**：`route`、Interaction の `kind` と `status`、`finalizing_target_*` の語は CHECK に置かず、Native の型で固定する。`finalizing_target_*` は「両方 NULL か両方非 NULL」だけを CHECK にする。`status` の語と、`status` と `terminal_reason` の対応の CHECK は残す（DR-A3-2）。
- **索引**：Interaction の `run_id`、Run の `chat_session_id` と `project_id`。起動時の不変条件に含める。
- **読み**：会話の未完了の Run（非終端は高々 1 件）。回収の対象の owner は、active の行を持つものだけ。
- **拒否の印**：再開できない Run の claim は `AGENT_RUN_NOT_RESUMABLE`。
- **claim の再送**：冪等の照合に旧 owner を含めない（呼び手は行から読むので、成功の後は新 owner になる）。
- **足さないもの**：Interaction の時刻の列（保存の追加になる）。直し前の版で作った開発用の DB は収束させない（未公開の版）。
- **PR 4・5 で足す Native の条件**：`resumable` を偽にする操作は、期待する status も条件にする（中断中と読んだ直後に再開した行へ書かないため）。
- **値の無い列**：経路によって値が無い NOT NULL の列（model、endpoint など）は空文字にする。
- **PR 4 に回す**：`audit_execution_ids` を書く操作。記録を旗で閉じるか、開始で古い Run を自動で破棄するか（自動の破棄は DR-A3-7 の「先に確認を出す」と食い違うので、利用者に見せる）。再送の区別。

### DR-A3-21 画面の問いの回答（PR 4・5 の追加。2026-11-28）

- 利用者の回答（14:49。M4 の担当のセッションの AskUserQuestion、contracts の `f35d0ccb1` の追記 24。原文を確かめた）：
  - 破棄の前に、依頼文と途中の返答を、停止した回と同じ形で会話に保存する。残した分は、以後の文脈として AI に送る。非公開にした項目を読んでいた回は依頼文だけ。backup から戻した回は残る内容が無い。
  - 呼び方は「この返答は途中で止まりました」「続きから再開」「破棄」。帯は会話の末尾。帯の「破棄」は確認を挟む。
- M4 の読み（利用者に明示して伺っていない。A3 に異論はない）：新しい送信で置き換える場合も残す。会話の削除と全履歴の削除では残さない。
- PR 2 の表の定義は変えずに足りる。PR 4・5 で要る Native の追加：中断の行に message の ID を書いてから、同じ ID で冪等に保存する操作。会話への保存と Run の置き換えは同じ tx にならないので、保存に失敗したら破棄に進まない。
- 非公開の判定は、claim の後の選り分け（DR-A3-6）だけでなく、帯の「破棄」と、新しい送信で置き換えるときの保存の前にも呼ぶ（M4 の指摘。残す量を減らす向き）。
  - 旧記述の「basis の無い結果があれば依頼文だけ」は利用者の回答ではなく設計側の読み。版の照合と、読んだ内容が今も公開されているかの照合を区別し、次の表に置き換える。注入した項目も道具で読んだ項目も判定する。

| 破棄する回                                                                                             | 新たに残す内容                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 再開と共通の判定が `continue` または `strip` で、下記の例外に当たらない                                | 依頼文と途中の返答。場面やメモの変更、basis の欠落、公開のままの変更や段階未適用でのゴミ箱移動（今の削除に対応する記録がある場合）、未読の段階の非公開化を含む |
| 非公開の項目・段階を読んだ、または公開にしていた段階が外れた                                           | 依頼文だけ                                                                                                                                                     |
| 読んだ項目が完全に消えた、適用された段階が消えた、または段階が適用された項目がゴミ箱にある             | 依頼文だけ。削除前の公開状態が分からない。ゴミ箱の写しの段階 ID とは照合せず、再開の扱いは変えない                                                             |
| 注入・道具・台帳の記録不足、照合不一致、削除の記録がない読んだ項目、現在値の読みや判定の失敗・期限切れ | 依頼文だけ                                                                                                                                                     |
| 途中の状態がない・記録に失敗した、CLI・Codex App Server・当面の Mastra、応答前や本文が空白だけ         | 依頼文だけ。起点もない写しからの復元では何も残さない                                                                                                           |

- 承認・質問の待ち、接続先などによる停止、保存中の中断にも同じ表を使う。残す返答は受信済みの応答本文だけで、元の ID・時刻と停止の印で保存する。空の予約行は更新し、確定済みの行は変更しない。部分保存は、元の文に続きがある場合だけ更新する。
- 確認の前後で保存範囲が変われば保存も破棄もしない。再判定から書込みまでの間に非公開にした内容は残り得る。保存した行は通常の停止と同じく履歴・検索・想起・執筆記録・バックアップ・複製・書き出し・MCP の対象になる。

### DR-A3-22 段 B のレビューと、PR 4 の前に決めること（2026-11-28）

N-API の owner と lock を Fable（read-only、effort high）が読んだ。merge を止める指摘は無し。

- **直した**：
  - finalizing の一覧と状態の読みに `ownedByCaller` を足す（自分の保存中の Run を、main が誤って回収しないため）。
  - owner の Mutex を DB の操作の間は持たない。workspace を切り替えても、古い owner の操作が残る間は古い lock を握ったままにする。
  - claim の `gate` の余分な field を拒む。
- **PR 4 の前に決める**：
  - workspace の切替・復元・終了で、自分の非終端の Run を中断してから lock を手放す順序（DR-A3-5）を、Native の経路で保証するか、main の責任にするか。今は main の呼び手が先に中断する前提。
  - 他の owner の `finalizing` を閉じる操作にも、活動の古さの下限を通すか（lock が効かない場合）。
  - claim・破棄・置き換え・承認・回答に、期待する `chatSessionId`・`projectId` の照合を足すか。同じ起動の中の止め切れていない古い実行の書込み（checkpoint と台帳は version の条件が無い）を弾くか。
  - 回収を owner ごとの結果にするか。古さの下限の省略が「下限なし」になる形をやめるか。
  - `resume_block_detail`（今は自由文で、上限が無く、終端でも残る）を、理由の語に限るか、上限と終端の消去を足すか。
  - payload の型の違いの error 文には値が載るので、画面へそのまま返さない。checkpoint の digest は、保存の前の正規化で bytes が変わるので、照合に使わない。

### DR-A3-23 PR 4（記録の経路）の分け方と形（2026-11-28。点検を受けて改訂）

- 経緯：統合者の依頼で PR 4 に入る。Mastra の担当（Gate A の A2）は、実際の port につなぐ段で、port の操作の実体、Run の開始・終端・中断、Run の version を直列に持つ持ち主を待つ。第 1 版を Fable（read-only、effort high）が点検し（blocker 4 件）、その結果と advisor の助言を入れた。
- 確かめた事実（Codex の read-only 調査と読み直し、基点 `ca89306d3`）：
  - legacy の `executionId` は provider への要求ごとに新しい。assistant の message の ID と turn の ID（`operationId`）は、turn で 1 つ。
  - main は `send_agent_message` の応答の tool_use（ID・名前・引数）を観測できる。tool の実行と結果は画面の側で、main は legacy の loop を持たない。
  - tool の ID は応答をまたぐと重なる（Hermes は `hermes-{n}`、ID を返さない provider は空文字。`grimodex-ai/src/lib.rs`）。
  - 手動の Stop、project の切替、workspace の切替、窓の close は同じ `stopGeneration()` を通り、呼び先は理由を区別できない。
  - DB を写す経路は、表を名指しするか、中身を消す処理を通る。例外は、受け入れ済みの forensic の生の控えと、製品に入らない NIR-1 の memory 診断（範囲外とする）。
  - 書込み時計の trigger は記録の 2 表にも付く。AI Audit の追記も全体の時計を進める（`grimodex-core/src/write_clock.rs`）。
- **分け方**（どれも画面の挙動を変えない。Native の引数が変わるので、Native を先にする）：
  - **4a**：Native と port の型の直し。呼び手なし。schema は変えない。
  - **4b**：main の記録の持ち主の module（`electron/main/agentRunRecorder.ts`）。呼び手なし。
  - **4c**：legacy の配線（画面からの開始と終端の通知、台帳の追記、切替と終了での中断、回収）。旗は閉じる。
- **鍵と version の持ち主**：
  - Run は（sender、`operationId`）で引く。assistant の message の ID は、開始のときに main が受け、`origin_assistant_message_id` に書く（再起動の後も保存先が分かる。列は足さない）。
  - 台帳の鍵は（`executionId`、`toolCallId`）。同じ応答の中の重複は記録できない扱いにする。空の ID の呼出しは台帳から除く（下の訂正）。
  - 確認待ち（承認と質問）と台帳の対応（Mastra の担当の指摘）：開くときに `executionId` も受け、Native が「台帳にその対があり、その `toolCallId` の最後の行である」ことを確かめる。確認待ちがある間は、同じ `toolCallId` の追記を拒む。承認の読みは、その行の `executionId` を返す。質問の読み戻しは、画面の PR（PR 5）で足す。開くときは、台帳の行の引数の照合値（承認は tool の名前も）との一致も求める。台帳の `argsDigest` は、書込み系の 15 本（保護対象の 14 本と `propose_scene_body`）では Gate A の `agentToolInputDigest` の値、それが null の呼出し（読み取りや `ask_user`）では記録の側の正規形の digest にする。null を理由に追記を失敗させない。記録の部品は digest の関数を引数で受け取り、`ipc.ts` を import しない。列は足さない。返事待ちの間もほかを進める形（DR-A3-18）を入れる版で、`agent_run_interactions` に列を足す。
  - Run の version は記録の持ち主が持ち、Run ごとに直列にする。Interaction の version は Gate A が持つ。
  - Gate A へは `resolveRun({senderId, projectId, executionId})` が `recorded`（`runId`、`transact`）／`not_recording`／`unrecorded` を返す。対応は台帳の追記で作る。Gate A は `recorded` のときだけ交換を開く。
  - `transact` は `op` の戻り（`AgentRunState` を含む型）をそのまま返す。`op` は Native の呼出し 1 回にする。承認を待たず、再入しない。失敗したら version を進めない。終端と workspace の切替の後は拒む。N-API は呼んだ時点の workspace を使うので、切替で対応を捨てる。
- **台帳の追記**：
  - 記録の側が行う（DR-A3-4）。Gate A は `updateToolCall` だけを呼ぶ。
  - 置き場所は、legacy の `send_agent_message` の応答を受ける閉包（`ipc.ts`）。capability を発行する関数の中には置かない（Mastra の経路も通る）。
  - capability の発行より前に、応答 1 つを 1 tx で追記する。
  - 追記に失敗した応答には capability を発行せず、Run の `resumable` を偽にする（Run が `running`・`waiting_user`・`waiting_approval` の間だけ。DR-A3-25）。capability の無い agent の書換えを main と Native が拒むことは、Mastra の担当がコードで確かめた（正直な画面の経路）。
  - 下位の agent（research）の呼出しは台帳に入れない。その `executionId` は `audit_execution_ids` に足す。
- **Stop と中断**：
  - 作者の Stop は `cancelled`（`user_stop`）。project の切替の確認で止める場合も、今の「停止」と同じ扱いにする（画面の PR で利用者に見せる）。
  - workspace の切替・復元、quit、窓と renderer の喪失、profile の切替は `interrupted`。区別のため、`stopGeneration()` に理由の引数を足す（4c）。
  - quit では、記録の中断を、画面の drain の後、workspace を閉じる前に行う（`will-quit` は drain より先に来る）。
- **lock を手放す順序は main の責任**（DR-A3-22）。切替と復元では Native へ渡す前の quiesce で、自分の非終端の Run を中断する。Native には強制を足さない。漏れた行は、workspace を開くたびに、main が自分の owner の行を memory と照らして中断する（DR-A3-11a）。
- **Native の直し（4a）**：
  - 台帳の鍵を対にする。応答 1 つの追記。追記は active の status に限る（今は `interrupted` でも追記できる。更新は非終端なら通す）。
  - 確認待ちを開く操作と読みで、台帳との対応を確かめる（上）。
  - 開始に assistant の message の ID を足す。
  - 自分の owner の終わっていない Run の一覧。
  - `finalizing` を閉じる操作に、中断の理由の引数を足す（今は `renderer_lost` に固定）。ほかの owner の分には活動の古さの下限を通す。回収は owner ごとの結果を返し、下限を必須にする。
  - 保存する行が無い終端（送信の前の Stop）のために、`running` から終端へ直接進む操作（`running` だけ）。
  - 開始で記録した assistant の message の ID は、終端の準備で別の ID に変えられない。状態の遷移でも活動の時刻を更新する（lock が効かない場所で、生きた owner の回を回収しないため）。
  - `resume_block_detail` は理由の語に限る。`mark_not_resumable` に、期待する status の条件。
  - `audit_execution_ids` に 1 件を足す操作（version は上げない。件数の上限を置く）。
  - 期待する `chatSessionId`・`projectId` の照合は Native に足さない。main が束縛と行で照合する（DR-A3-5）。止め切れていない古い実行は、対応に無い `executionId` として拒む。
  - 台帳と checkpoint の大きさの上限は、PR 5 の checkpoint の上限と合わせて決める。
  - message の ID を書いて冪等に保存する操作は、PR 5 の前に足す。
  - payload の型の違いの error 文は画面へ返さない。checkpoint の digest は照合に使わない。
- **終端の語**：legacy の上限のうち `limit_calls`・`limit_questions` は、表の CHECK に無い。版を上げず、`completed`（理由も `completed`）に写す。`limit_tokens` はそのまま。このため、上限の種類は Run の記録に残らない。画面の「続行」は loop の結果から決まり、Run の理由を読まないので変わらない。
- **保存の流し直しが要る回**：`finalizing` で予定が `cancelled`、行が未完の Run は、画面が保存を流し直すまで残り、その会話の新しい Run を塞ぐ（DR-A3-11）。流し直しは、旗を開ける前（PR 5）に作る。
- **開始の二重**：`run_id` は main が発番する。同じ turn の開始が重ねて来たら、記録の持ち主が同じ Run を返す。Native は「会話ごとに終わっていない Run は 1 つ」で二重を拒む。
- **書込み時計**：
  - 記録の 2 表も時計の対象のままにする（Mastra の DR-MP7-8 と同じ扱い）。除外も版上げもしない。
  - 記録の書込みは継ぎ目（応答の直後で tool の実行の前、tool の実行の後、状態の変更）だけに置き、timer では書かない。
  - 起こりうる影響（コードからの推測で、未測定）：NIR-1 の「監査の追記だけなら再検証しない」特例（DR-CP4-V-6）が記録の混ざる回に効かない。Impact Review の実行直前の確認が「もう一度お試しください」になる回と、Repair の控えの照合の拒否が増える。旗を開ける前に測り、扱いを持ち主と決める（統合者に共有した）。
- **旗**：4c で main の門を置き、既定は閉じる。閉じている間は `agentRun*` を一度も呼ばず、Stop と保存の順は今のまま（試験で固定する）。開けるのは PR 5 の後で、開ける前に利用者に伺う。起動時の大きさは前後で測る。
- **4c の前に決める**：
  - 切替と窓の close の Stop は、今は途中の行を会話に保存する。DR-A3-2 は「中断の間は行が無い」。どちらにするかを決めて、利用者に見せる。
  - 承認の 30 分で中断した後、画面の loop を誰が止めるか。
  - Stop は、`begin_finalizing` より前に、承認の signal を abort する（Mastra の担当の指摘。Native では `finalizing` の間も `updateToolCall` が通るため）。記録の部品の呼び手の順序として固定する。
  - （訂正、2026-11-29）ID の無い呼出し（空、前後に空白）は、main が今も capability を出さない（`ipc.ts` の `isNonEmptyTrimmedString`）。OpenAI 互換・Ollama・AI のべりすとの接続先は、書換えの tool をもともと落とす（`grimodex-ai` の `is_low_trust_native_provider`）。以前ここに書いた「旗を開けると見える退行になる」は誤りだった。記録の部品（4b）はその呼出しだけを台帳から除き、残りを記録して Run を再開不可にする。代わりの ID は作らない（接続先が知らない ID を送り返すと、次の要求が失敗するおそれがある。未確認）。
- **確かめた上限**：`audit_execution_ids` の 512 件は、1 回の返答の provider の要求の最大の見積もり（親の呼出し 25 回と質問 8 回、下位の agent は呼出しごとに 13 回までで約 360）に届かない。届くようになった場合は、監査の追加の失敗で台帳の追記を落とさない形にする。
- **PR 5 の前**：再起動の後は `executionId` との対応が無いので、`runId` から引く口が要る。

### DR-A3-24 記録の持ち主の module の形（4b、2026-11-29）

- 場所は `electron/main/agentRunRecorder.ts` の `createAgentRunRecorder`。`ipc.ts` を import しない。依存は、Native の `agentRun*`、旗（`isEnabled`）、書込み系の digest の関数、Run の ID の発番、任意の保存の読み手（`readTurnPersistence`）と log。旗が閉じている間は Native を呼ばない。
- version は module が Run ごとに持ち、状態を変える呼出しを Run ごとの列で直列にする。port の呼出しも同じ列を通り、`transact` の中からは同じ Run に限る。
- `resolveRun` が `recorded` を返すのは、Run が `running`・`waiting_user`・`waiting_approval` のときだけ。取得済みの `transact` も、実行する時点で対応と状態を確かめ直す。
- `finalizing` の Run を中断するときは、保存の読み手の結果を証拠にする（DR-A3-11）。両方の行がそろっていれば予定の終端に進める。読み手が無いか失敗したら未完とする。
- 空の ID の呼出しは台帳から除き、Run を再開不可にする（DR-A3-23 の訂正。Run が `running`・`waiting_user`・`waiting_approval` の間だけ。DR-A3-25）。追記に失敗した応答は `marked_not_resumable` か `failed` で、呼び手は capability を出さない。
- workspace の切替は `interruptForSwitch` → `forgetAll`。`interruptForSwitch` は新しい受付を閉じ、進行中の呼出しを待ってから非終端の Run を中断する（「中断してから閉じる」順だと、間に始まった Run が残るため）。`interruptAll`・`interruptSender` は同じ workspace の中で使う。どれも中断できなかった Run の ID を返す。
- `transact` の中で列を通らない port の呼出しは 1 回だけ（2 回目と、`op` の後の処理からの呼出しは拒む）。`executionId` の対応は、その応答の書込みがすべて成功してから `resolveRun` で引ける。
- **4c の legacy 応答の接続（2026-11-30）**：Main の `send_agent_message` は記録を使うとき、Native の応答の tool 呼出しを順にまとめ、記録が成功した後に従来の capability を発行する。記録の失敗時も provider の返答は画面に戻す。research の呼出しは監査用の execution ID を記録する。製品の Main は門を閉じて渡す。Run の開始と終端の通知、切替・終了時の中断と回収は次の接続範囲。
- **4c で確かめること**：
  - 呼び手の認可（置き換えの開始、終端、確認待ちの読みを、どの sender に許すか）。
  - 記録の呼出しの例外を呼び手が捕まえ、会話の保存と生成を止めないこと。
  - 中断できなかった Run が残るときの owner の lock の扱い。
  - 保存の読み手（`readTurnPersistence`）の実装。

### DR-A3-25 遅れて届いた応答と、別の Run との `executionId` の衝突の扱い（2026-12-02）

要件と合格条件の形で書く（DR-A3-24 の `recordResponse` の規則の補足。担当の技術判断で、保存の範囲・schema・IPC の公開形は変えない）。

- **active の間だけ書く**：Run が `running`・`waiting_user`・`waiting_approval` のどれでもない間（`interrupted`・`finalizing`・終端）は、`recordResponse` はその応答を台帳に追記せず、再開不可の印も付けない。tool 付きの応答には `failed` を返し、呼び手は capability を出さない。tool の無い応答は今まで通り（監査の記録だけ）。
  - 合格条件：中断または `finalizing` の後に届いた tool 付きの応答で、Native の追記も印も呼ばれず `failed`。追記の途中で Run が active でなくなった場合も、印を付けない。active の Run で台帳の追記が別の理由で失敗したときは、今まで通り印を付ける。
  - `executionId` の衝突の検査は、台帳への追記を伴う応答（ID が有効な tool を含む応答）では、この判定より先に行う。live の Run が記録済みの ID を持つとき、非 active の Run からの同じ ID の応答でも、その ID の対応は失効する（DR-A3-24 の「衝突は Native の前に拒む」）。ID が空の tool だけの応答は追記を伴わず、衝突の検査の対象にしない（従来どおり。監査の記録だけ）。
- **衝突の印は、行が無い Run だけに付ける**：別の Run と `executionId` が衝突し、**Native の追記より前に**分かった呼出しは、その呼出しの Run に再開不可の印（理由は既存の `ledger_write_failed`）を付ける。この呼出しで台帳に行を書けていないため。**追記の後に**衝突が分かった呼出しは、行が書けているので、衝突を理由とした印は付けず、`failed` を返す（空の ID を含む応答は、DR-A3-24 の規則で別の理由により印が付く）。他の Run の再開可否には触れない。active でない Run には印を付けない（上の規則）。
  - 合格条件：(a) 別の Run が記録済みの ID で応答した Run だけに印が付き、元の Run の対応は失効する。(b) 予約の後、追記の前に衝突が分かった両方の Run に印が付く。(c) Native への追記中に衝突が起き、追記の後に分かった側には印が付かない。
  - 理由の語は増やさない（Rust・N-API・TS の enum は変えない）。鍵を送信者・作品でも分ける案は、挙動が変わるので採らず、必要になれば別に決める。
- **実 Native**：偽の backend の試験が写している Native の規則は、追記は active の Run だけ、という点まで。印の拒否（終端と状態の不一致）は写していない。実 Native の確認は、実 `.node` の pipeline spec で後続の PR に足す。

### DR-A3-26 切替の受付：受付済みの `transact` の通し方と、取りやめでの受付の戻し方（2026-12-02）

要件と合格条件の形で書く（DR-A3-24 の切替の規則の補足。担当の技術判断で、保存の範囲・schema・IPC の公開形は変えない。製品の呼び手は 4c で足す）。

- **受付済みの `transact` は、最初の 1 回の port 呼出しまで通す**：切替の開始前に受け付けた `transact` の、最初の 1 回の port 呼出し（`fromPort`・`getPendingApproval`）は、quiesce 中も通し、drain の中で終える。新しい `transact`、`transact` の外の port 呼出し、同じ `transact` の 2 回目、op の後の継続は拒む。旗が閉じたとき・workspace が変わったときの拒否は変えない。
  - 合格条件：op が port 呼出しの前に待っている間・別の `transact` の後ろで待っている間・状態の読みの間に切替が始まっても、その port 呼出しが通り、Native の呼出し順が「port の呼出し → 中断」になる。上の拒む 4 つの形は拒まれる。旗が閉じたときは `AGENT_RUN_NOT_RECORDING`。
  - 「最初の 1 回」を使うのは、`transact` の op の本体から直接呼ぶ port 呼出しとする。op が切り離した非同期の処理（`setTimeout`・待たない Promise）から呼ぶ形は契約の外（DR-A3-24 の「`transact` の中で列を通らない port の呼出しは 1 回だけ」）。
  - 承認の交換 service の多段の流れ（`updateToolCall` → `transact` → 通知）の途中で切替が始まる窓は、recorder だけでは閉じない。結合試験が終状態を固定している：request・期限切れの最中は interaction が `pending`、承認の確定の最中は interaction が `resolved` のまま capability が `awaiting_approval`、いずれも Run は `interrupted`。**再開の処理（PR 5）は、この台帳を「承認が完了していない」ものとして扱い、実行せずに承認を出し直す**（DR-A3-21 の「承認待ちを記録して出し直す」）。**読み替え（2026-12-07、[④の決定記録](a3-approval-resume-decisions.md) の DR-A3R-3）：「出し直す」は Interaction が `pending` の行だけに当てる。`resolved`（approved）で capability が未使用の行は、DR-A2W-8 のとおり未実行の固定結果にする（保存した承認を認可に使わない）。**4c の受入れ：承認の signal の abort を記録の中断より先にする。切替の drain の後に、旧 workspace の承認カードを出さない。
- **切替の lease**：呼び手は `beginSwitch(reason)` で、受付を閉じて非終端の Run を中断し、中断できなかった Run の ID（`unsettled`）と `resume(success)` を持つ lease を受け取る（DR-A3-24 の「`interruptForSwitch` → `forgetAll`」を置き換える形。既存の 2 つは互換のために残す）。
  - `resume(true)`：Native が新しい workspace を受け入れたことを呼び手が確かめてから渡す（`open_workspace` は未許可でも ok を返すことがある）。旧 workspace の対応を捨てる。
  - `resume(false)`：切替が取りやめ・失敗になった。対応（operations・runs・executions）を保持したまま受付を戻す。重なった切替が残る間は閉じたままにする。
  - 1 つの lease の `resume` は 1 回だけ効く。すでに別の workspace になっていれば何もしない。`beginSwitch` の中断処理の途中で、先行の lease が `resume(true)` して workspace が変わったときは、`AGENT_RUN_WORKSPACE_CHANGED` で reject する。
  - 旧 API（`quiesce()`・`interruptForSwitch()`）は `beginSwitch` と併用しない（4c は `beginSwitch` だけを使う）。lease の保持中に旧 API を呼ぶと、最後の `resume(false)` が受付を開ける。
  - 閉じていた間に、応答の記録・port 呼出し・`transact` の入口が拒まれた Run は、Run ごとに記録する（start がまだ終わっていない operation への応答の拒否も、受付を戻す時点で Run が決まっていれば同じ）。受付を戻す時点でまだ active の Run にだけ、再開不可の印（`ledger_write_failed`）を付ける。`transact` の中から別の Run を指す port 呼出しは記録しない。印は、await を含まない同期区間で各 Run の列に積んでから受付を戻す（印の完了を待つ間に別の Run の拒否が起きても、印が漏れない）。印の書込みが失敗しても `resume` は失敗せず、Run は次の操作で状態を読み直す。lifecycle・interrupt・start・`resolveRun` の拒否は記録しない（呼び手が再試行する）。
  - 旗が閉じている間は Native を呼ばない。
  - 合格条件：取りやめで同じ workspace の対応が残り、置き換え指定つきの start が通る／`resume(true)` で旧 Run の `resolveRun` が `unrecorded`／重なった lease は最後の 1 つで開く／印の書込みの最中でも別の Run の応答は受け付けられる／印の対象は、受付を戻す時点で active で、閉じていた間に拒否が記録された Run だけ。
  - 4c の呼び手の責務：切替が取りやめになった後、同じ会話の次の turn は、`interrupted` の Run を置き換えて start する（Native は `interrupted` も未完とみなす）。閉じていた間に拒まれた lifecycle・interrupt は、呼び手が再実行する。中断できない Run が残るときに切替を止めるか進めるかは、利用者の判断（DR-A3-24 の確認事項）。

### DR-A3-27 recorder：開始の再通知の照合、応答の chatMessageId の照合、回収の入口 recoverWorkspace（2026-12-02）

要件と合格条件の形で書く（4c の recorder 側。DR-A3-23 の「開始の二重」、DR-A3-24・25 の `recordResponse` の規則、DR-A3-5・11 の回収の規則の補足。担当の技術判断で、保存の範囲・schema・IPC の公開形・Rust と N-API は変えない。DR-A3-25・26 と同じ枝の recorder の変更に同梱する。記録の旗は閉じたままで、`index.ts` が `{ enabled: false }` を渡す間は recorder を作らないので、製品の挙動は変わらない。開始・終了の通知の経路と旗は、この枝にまだ無く、足すときも閉じたまま入れる）。

- **確認の区分**：
  - 利用者の確認済み（問 60、2026-12-02）：切替・窓を閉じる時に止めた回は保存せず、再開か破棄を選べる／切替は進める／開始・終了の内部通信を新設する／保存の真偽だけを返す Native の読み口を新設する。
  - 本節が使うのは「切替は進める」（進めた切替の後に残る Run を閉じる入口の要件）と「保存の真偽を返す読み口」（回収の証拠の入力）だけ。(a)・(b)・(c) の規則と、証拠を省く扱いは担当の技術判断。通知の経路・旗・確認文・再開と破棄の画面は本節に含めない。
  - 暫定・未決（旗を開ける前に利用者に伺う）：回収の活動時刻の下限の値と適用範囲（DR-A3-5 の「既定は 24 時間」は暫定の既定で、DR-A3-16 は「判定と値は PR 4 で決める」とする。同期フォルダかを判定する仕組みは今は無い）、待ち上限の値、ExecutionAuthority の要否、checkpoint の上限、旗を開ける許可。回収中の `start` の扱い（暫定：受け付ける）と、読みに失敗した Run の扱いの差（(c)）も未決。recorder は値を持たない。（後続の確認）別の PC からの引き継ぎの下限は問 72（DR-A3-30 の案 1）で 30 分とした。同じ PC の異常終了後も、他 owner の回収下限は一律 30 分とし、帯の状態を読むときに間引いて 1 回再試行する（問 77-2、DR-A3-31 の Q4）。ExecutionAuthority は問 70-4 で A4a へ先送りと確認済み。後続の確認済みと回答待ちは DR-A3-31 で整理。
- **(a) `start` の再通知の照合**：DR-A3-23 の「同じ turn の開始が重ねて来たら、記録の持ち主が同じ Run を返す」を、入力が同じときに限る形に狭める。同じ (sender, `operationId`) の再通知は、入力の 10 欄（`route`・`mastraMemoryTurn`・`userMessageId`・`assistantMessageId`・`providerId`・`modelId`・`endpointHash`・`supersede`・`projectId`・`chatSessionId`）が初回と同じときだけ、初回の Run を返す。1 欄でも違えば `unrecorded` で、新しい Run を作らず Native も呼ばず、初回の Run と `resolveRun` の対応を変えない。
  - 同じ入力とみなすのは、`mastraMemoryTurn` の省略と偽、`supersede` の省略と `undefined`。初回が完了する前の並行の再通知も、同じ入力なら初回の結果を待って同じ Run を返す。route だけが違う同じ `operationId`（Mastra の開始が未完の間の legacy への切替え）は束ねず `unrecorded`。
  - 従来の順序は変えない：受付を閉じている間は `unrecorded`、旗が閉じていれば `not_recording`。どちらも欄の比較より先に見る。
  - 合格条件：10 欄を 1 つずつ変えた再通知が `unrecorded` で、`agentRunStart` が 1 回のまま・`agentRunStartSuperseding` が呼ばれず、元の入力の再通知は同じ `runId` を返し、続く応答の記録と `resolveRun` が `recorded` になる。省略と既定値の再通知は同じ `runId`。route だけが違う並行の再通知は `unrecorded`。
- **(b) `recordResponse` の `chatMessageId` の照合**：応答の `chatMessageId` が、その Run の `assistantMessageId`（`start` の入力）と違えば、何も書かずに `failed` を返す。呼び手は capability を出さない。legacy の assistant の message の ID は turn で 1 つ（DR-A3-23 の確かめた事実）で、4c の renderer 側（DR-A3-29）は `start` の `assistantMessageId` にも応答の `chatMessageId` にも同じ値を渡すので、一致が正常で、旗を開けても全応答が `failed` にはならない。
  - 照合は、Run ごとの列で順番が来た後の最初の処理とし、`executionId` の対応の更新・衝突の検査（DR-A3-25）・active の判定・Native の呼出しのどれよりも先に行う。DR-A3-25 の衝突の検査（非 active の Run からの同じ ID の応答でも対応が失効する）と active の判定は、この照合を通った応答にだけ働く。tool の有無によらず、台帳の追記・監査の追加・再開不可の印を呼ばず、`executionId` の対応も変えない。
  - 切替で受付を閉じている間は、`assistantMessageId` が一致した応答だけを、受付を戻す時の再開不可の印の対象に数える（DR-A3-26）。不一致の応答は数えず、印を付けない。
  - 合格条件：tool 付き（空の ID を含む）と tool 無しの不一致の応答が `failed` で、`agentRunAppendToolCalls`・`agentRunAddAuditExecutionId`・`agentRunMarkNotResumable` が呼ばれず、`resolveRun` が `unrecorded` のまま。既に記録された `executionId` の対応が、不一致の応答（tool 付き・無しとも）で失効せず、`resolveRun` は `recorded` のまま。同じ Run への一致した応答はその後 `recorded`。切替の中断に失敗して閉じている間の不一致の応答の後、`resume(false)` で印が呼ばれない。
- **(c) 回収の入口 `recoverWorkspace({ minActivityAgeSecs })`**：workspace を開いた後に、他の owner が残した未完の Run を閉じる入口。この枝に製品の呼び手は無い。
  - 入口の確認は、旗、受付の順（`start`・`recordResponse` は受付を先に見るので、順は揃えない）。旗が閉じていれば `skipped(not_recording)`、受付を閉じている間は `skipped(quiescing)` で、どちらも Native を呼ばない。
  - 流れ：`agentRunListFinalizing` で `finalizing` の行を得て、`ownedByCaller` が偽の行ごとに、`agentRunGetStatus`（`projectId`・`chatSessionId`）と保存の読み手 `readTurnPersistence` から証拠（`userMessageComplete`・`assistantMessageComplete`）を作り、`agentRunRecover({ minActivityAgeSecs, finalizingEvidence })` に渡す。証拠の鍵は台帳の行（`originUserMessageId`・`originAssistantMessageId`）と状態の読みから作り、呼び手の入力は使わない。証拠は一覧の版つきで、Native が (runId, 版) で突き合わせる。Native の判定は DR-A3-11 のまま。
  - Native の範囲（Native の実装で確かめた範囲）：`agentRunRecover` は自分の owner の行を対象にせず、生きている owner（lock が取れない）の行にも触れず、活動時刻が下限より新しい行を回収しない。自分の owner が残した Run の回収は本節に含めない。
  - **読みに失敗した Run には証拠を渡さない**：読み手が無い・例外・真偽でない値・null・状態が無い、のどれでも、その Run の証拠だけを省き、`{false,false}` を渡さない。Native は証拠の無い `finalizing` の行に触れず（`AGENT_RUN_FINALIZING_EVIDENCE_MISSING`）、行は次の回収の呼出しの対象に残る。一過性の読み失敗で、保存済みの回を `interrupted` にしたり、Stop の回を保存の流し直し待ちに止めたりしないため。同じ process の中断は DR-A3-24 のまま（読み手が無いか失敗したら未完とする）。回収は証拠を省く。この差を埋めるかは別の判断として未決。証拠が 1 件も無くても `agentRunRecover` は呼ぶ（他の owner の `running` などの行を閉じるため）。
  - **drain と変化の確認**：回収は `scope.pending` に登録し、切替の drain は回収が終わるまで待ってから中断を書く。一覧・状態の読み・読み手・`agentRunRecover` の各 await の後と例外の経路で、workspace の変化・受付・旗の順に確かめ、変わっていれば `skipped(workspace_changed／quiescing／not_recording)` を返して以後の呼出しをしない。それより前に済んだ Native の回収は取り消さず、集計だけを捨てる。
  - **結果と例外**：結果は Run ごとの `runId` と結果（`interrupted`・`finalized`・`needs_stop_message_replay`・`skipped`）、owner の回収の失敗数だけ。本文・path・Native の error 文は返さず、log にも出さない。例外は、メッセージが既知の `AGENT_RUN_*` の符号で始まるときだけその符号、それ以外と Native の呼出しの欠落は `AGENT_RUN_RECOVERY_FAILED` を `skipped(native_error)` で返し、throw しない。
  - **決めないもの**（後続・未決）：活動時刻の下限の値と適用範囲（呼び手が決める）（確認済み：同じ PC の異常終了後も一律 30 分、再試行は帯の状態を読むときに間引いて 1 回。問 77-2、DR-A3-31）、待ち上限（recorder は上限を持たず、切替の drain に含まれるので、呼び手が置く）、回収中の `start` を止めるか（暫定：受け付ける）、読み口の述語（どの列を見て完了とみなすか。読み口の PR で、利用者の回答の文言と照合して決める）。
  - 合格条件：入口で旗が閉じている／受付を閉じている場合は Native の呼出しが 0 件で、回収の途中で旗が閉じると以後の呼出しが無い。`ownedByCaller` が偽の行だけに読み手が呼ばれ、証拠が一覧の版つきで 1 回の `agentRunRecover` に渡る。読み手が無い形では、証拠が空の `finalizingEvidence` で `agentRunRecover` が 1 回呼ばれる。読み手の例外・真偽でない値・欠けた真偽・null・状態無しの各形では、その Run の証拠だけが省かれ、他の Run の証拠は残り、`agentRunRecover` は 1 回呼ばれる（`{false,false}` は渡らない）。一覧・状態の読み・読み手・`agentRunRecover` の各段で workspace が変わると `workspace_changed` で、以後の呼出しが無い。回収の途中で切替が始まると、`agentRunInterrupt` は一覧の読みの後で、回収は `skipped(quiescing)`、状態の読みと `agentRunRecover` は呼ばれない。例外は、先頭が既知の符号ならその符号、未知の符号・他の文字列が先頭なら `AGENT_RUN_RECOVERY_FAILED` で、path が結果にも log にも出ない。4 種の結果と owner の失敗数が集計される。回収の最中の別の Run の `start` は、暫定の挙動として受け付けられ、live の Run の行と対応は変わらない。
- **検証と範囲**：偽の backend の試験（`agentRunRecorder.test.ts`・`agentRunRecorder.exchange.test.ts`）が通る。偽の backend の `agentRunRecover` は Native の規則（証拠の突合せ・下限・owner の lock）を写さず、試験が確かめるのは recorder が渡す引数と結果の集計まで。実 Native を通す確認は、実 `.node` の pipeline spec（CI で動く）で後続の PR に足す。Rust・N-API・schema・IPC は変えない。製品の呼び手の配線・旗を開ける許可・起動量の測定は本節の外。

- **実装済み（#1337、`electron/main/agentRunRecorder.ts`）**：(a) の再通知の照合は `startFingerprint` と `operation.ready` の共有（`start`）。(b) の `chatMessageId` の照合は `recordResponse` の中（違えば `failed`）。回収の入口は `recoverWorkspace`（`track(scope, recover(...))` で drain に登録し、`recover` の各 await の後に `recoverySkip` で確かめる）。

### DR-A3-28 4c の main 側：開始・終端の通知の route、切替の受け入れ判定と lease の配線、自分の owner の回収、recording の factory（2026-12-02）

要件と合格条件の形で書く（DR-A3-23・24・26 の補足。schema・保存の範囲・外部への送信は変えない）。記録の旗と通知の旗はどちらも閉じたまま。製品の `index.ts` は `{ enabled: false }` を渡し続け、本 DR の時点では renderer に `agent_run_notify` の呼び手は無い（4c の renderer 側は DR-A3-29）。製品の挙動は変わらない。

- **確認の区分**：
  - 利用者の確認済み（問 60、2026-12-02）：(1) 作品の切替・workspace の切替・窓を閉じる時に止めた回は、会話に保存せず、あとで続けるか破棄を選べる。(2) 切替の時に中断できない回が残っても、切替は進める。(3) 画面から main へ「AI の回の開始・終了」を知らせる内部通信を 1 本新設する。(4) 会話の保存が済んだかの真偽だけを返す Native の読み口を 1 本新設する。
  - 担当の技術判断（上の確認の範囲外）：止めた回の状態を `interrupted` で残すこと。手動の Stop は今のまま `cancelled`／`user_stop` にすること。停止の語の写し、lease・回収・factory の形。「続ける／破棄」の画面と checkpoint の書込みは PR 5、Native の読み口は別の PR。本 DR は recorder の注入口 `readTurnPersistence` を使う側だけを決める。
- **改める過去の文**：
  - DR-A3-23「作者の Stop は `cancelled`（`user_stop`）。project の切替の確認で止める場合も、今の「停止」と同じ扱いにする」のうち、project（作品）の切替は `interrupted` で会話に保存しない。同節「4c の前に決める」の「切替と窓の close の Stop は、今は途中の行を会話に保存する。…どちらにするかを決めて」は、`recorded` の回では保存しないと決める。手動の Stop は変えない。
  - DR-A3-24「workspace の切替は `interruptForSwitch` → `forgetAll`」は、`beginSwitch` の lease を取り、(c) の判定が `retired` のときだけ `resume(true)`（旧対応の破棄）に進む形に置き換える。`interruptForSwitch`・`forgetAll` は互換のため recorder に残すが、main の配線は呼ばない（`forgetAll` は `resume(true)` の内部で使う）。
  - DR-A3-26「`resume(true)`：Native が新しい workspace を受け入れたことを呼び手が確かめてから」は、「旧 workspace の対応がもう使えないと確かめたとき（`retired`）」に読み替える。同「中断できない Run が残るときに切替を止めるか進めるか」は進める。同「4c の呼び手の責務」の「次の turn は、`interrupted` の Run を置き換えて start する」は採らない（route の `start` は置き換えを指定せず、wire にその欄も無い）。同「4c の受入れ」（承認の signal の abort を記録の中断より先にする／切替の drain の後に旧 workspace の承認カードを出さない）は「承認の接続の受入れ」に読み替え、その接続の受入れ条件として残す（旗が閉じており、製品の挙動は変わらない）。
  - DR-A3-5「execution_owner：main の起動ごとの ID」は「同じ path が続く間の ID」に読み替える（(e)）。DR-A3-23「workspace を開くたびに、main が自分の owner の行を memory と照らして中断する」も、同じ path が続く間だけ自分の owner の行に当たる。
- **(a) 停止の語の写し**：表は `electron/shared/agentRunStopReason.ts` の 1 か所。renderer は閉じた語だけを送り、状態と理由への写しは main だけが持つ。policy・license・送信条件の変化・権限喪失・scope の変更で画面が回を手放す場合は `abandoned` を使う（DR-A3-31 Q11）。`project_switch` の理由 `workspace_switched` は暫定（`project_switched` は Rust・N-API・TS の契約が変わるため、語の案を見せるまで足さない）。`recorded` でない回（旗が閉じている間・不明・Run を作らない経路）の切替・close は従来どおり保存して停止する（下の「画面に見える制限」）。

  | 語                                                                                | 状態／理由                                                                      | 会話への保存         | 通知                                                    |
  | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------- |
  | `author_stop`（手動の Stop）                                                      | `cancelled`／`user_stop`                                                        | する                 | `finalizing` → `finalized`（保存しない出口は `closed`） |
  | `project_switch`・`workspace_switch`・`window_close`                              | `interrupted`／`workspace_switched`・`workspace_switched`・`app_shutdown`       | しない               | `closed`（main が interrupt）                           |
  | `abandoned`                                                                       | `interrupted`／`renderer_lost`                                                  | 出口ごとの既存の保存 | `closed`（main が interrupt）                           |
  | `completed`・`limit_calls`・`limit_questions`・`limit_tokens`・`output_truncated` | 終端／`completed`・`completed`・`completed`・`limit_tokens`・`output_truncated` | する                 | `finalizing` → `finalized`                              |
  | `context_window_exceeded`・`provider_error`・`record_failed`・`timeout`           | 終端／同名の理由                                                                | しない               | `closed`                                                |
  - 合格条件：14 語がすべて表を持ち、表に無い語（`__proto__`・`constructor` を含む）は解決されない。表の理由は `agentRunTypes.ts` の理由の集合に含まれる。`finalizing` に指定できるのは保存する語だけ。`recorded` でない回に使う共有の変換では、切替・窓の終了の語だけが `author_stop` の写しになる。
  - **5-1h(b) で改訂**：表の完了・上限の通知は、応答行を保存する出口では `finalizing` → 保存 → `finalized`、応答行を保存しない出口では作者行の保存が成功してから同じ完了語で `closed` を送る。[5-1h(b) の出口](#5-1hb-の出口)を参照。

- **(b) 通知 route**（`electron/shared/agentRunLifecycleWire.ts`、`electron/main/agentRunLifecycleRoute.ts`）：内部 command `agent_run_notify` は main の shell command で、Native へ行かず、profile gate の区分は internal。event は `start`／`finalizing`／`finalized`／`closed` の 4 種。引数は strict key の非空・trim 済みの文字列（通常 512 字、workspace の path は 16384 字まで。`start` の `provider`・`model`・`endpointId` は省略か `null` も許す）で、`senderId`・`runId`・`version`・`callerIdentity`・`route`・状態や理由を持つ payload は `invalid`。応答は `{status}` だけで、値は `recorded`／`not_recording`／`unrecorded`／`interrupted`／`invalid`／`refused` の 6 値。**reject しない**：旗の閉・認可・parse・照合・recorder の例外はすべて値で返し、例外は符号 `AGENT_RUN_NOTIFY_ERROR` だけを log に出して `unrecorded`。
  - **出どころ・認可・照合**：sender は main が `event.sender` から取り、`route` は main が `legacy` を付ける。認可は、本窓の sender が破棄されておらず、main が発行した caller identity の sender と一致し、profile gate の `assertInvoke` を通ること（満たさなければ `refused`）。route が現行と照合するのは、画面が捕捉した workspace の path だけで、違えば `unrecorded`（切替の後に遅れて届いた通知が新しい workspace の Run に当たらない）。終端系の `projectId` は recorder が operation の束縛と、`start` の各欄は最初の `start` と照合する（違えば `unrecorded`）。`start` の provider・model・endpoint の識別は main が注入の解決器で決め、解決できなければ `unrecorded`。認可と workspace の照合は、直列の待ちと解決の await の後にもやり直す。
  - **順序・冪等・deadline**：同じ（sender、`operationId`）の通知は到着順に、先行の通知が settle するか、その deadline が来た後に処理する（別の key は待たない）。待ちも通知ごとの deadline（暫定 5 秒）に含め、超えたら `unrecorded`。成功した `finalizing`／`finalized`／`closed` は（sender、operation、workspace、project、event の種類）で 256 件まで（暫定）覚え、同じ caller の再通知は recorder を呼ばず `recorded`。deadline の後に `recorded` になった `start` の Run は `finishWithoutMessages`（`record_failed`）で閉じ、失敗は符号だけ log に出す。期限後に終わった終端の残りは回収が閉じる。実 recorder は中断済みの Run の `finalizing` を拒み、route は `unrecorded` を返す（実 `.node` の pipeline spec が固定する）。応答の `interrupted` は wire の値として残すが、実 recorder では返らないので今は使わない。
  - 合格条件：旗が閉じている間は sender・identity・依存に触れず `not_recording`（製品の組み立てで recorder の呼出し 0 回）。余分な key・継承・accessor・長さ・trim・表に無い語・`finalizing` の保存しない語は `invalid`。認可の欠落と別の caller は `refused`。別の workspace と、解決の後に変わった workspace は recorder を呼ばず `unrecorded`。recorder の throw・reject・未 settle でも reject せず、deadline までに応答が返る。`start` の保留中に届いた `closed`・`finalizing` が到着順に処理される。終端 3 種の再通知は冪等で、`unrecorded` は覚えない。`closed` の後の `finalizing` は `unrecorded`。
- **(c) 切替の受け入れ判定**（`electron/main/workspaceSwitchOutcome.ts` の `classifyWorkspaceSwitchOutcome`。snapshot の読みを注入で受ける async 関数）：許可リスト型で、下の一覧に無い値・解釈できない値・例外は snapshot の判定に進み、そこでも決まらなければ `unknown`。snapshot の読みの deadline は暫定 5 秒。
  - `retired`（旧 workspace の対応がもう使えない → `resume(true)`）：`open_workspace` の ok で、`recovery-required`・`safe-mode`（live authority を持たない）、または `ready`・`migrated` で lifecycle が（schemaVersion 1、revision が 0 以上の整数、status と activation が `ready`、`bindingToken` が空でない）。`restore_backup` の ok で `activated`・`restored`・`recovery-required`・`closed`。snapshot が `recovery-required`・`closed`、または `ready` で `bindingToken` が空でなく切替の前と別の値。
  - `intact`（旧が無傷 → `resume(false)`）：snapshot が `ready` で、空でない `bindingToken` が切替の前と同じ。`not-admitted`・`unchanged`・失敗・`restore_recovery_candidate` の ok（受け入れを意味しない）は、結果だけでは決めず、snapshot の 3 値の判定（`intact`・`retired`・`unknown` のどれにもなる）に従う（`open_workspace` の Native も lifecycle の admission の拒否で `not-admitted` を返すことがあり、`ready`・`migrated` 以外の status として同じく snapshot で決める）。
  - `unknown`（lease を保持）：snapshot が `transition`・空の token（切替の前の token が空でも）・読めない・時間切れ。
  - 合格条件：上の全項目（`open_workspace` の例外・不正の分岐、切替の前と snapshot の token がどちらも空の場合を含む）を表の形の試験で固定する。open の条件は `observeWorkspaceOpenResult` の payload の検査に合わせるが、現在の revision との比較は含めない（profile gate は古い revision の応答と、同じ revision で token が違う応答を無視するが、ここでの `retired` は旧 Run の対応を捨てるだけで、Gate A は `recorded` でない `executionId` の交換を開かないので、閉じる側に倒れる）。`not-admitted` と `restore_recovery_candidate` は ok の envelope だけで `retired` にならず、snapshot の結果に従う。snapshot の読みの例外・時間切れで reject せず `unknown`。
- **(d) lease の配線**（`electron/main/agentRunSwitchCoordinator.ts`、`electron/main/ipc.ts`）：workspace を切り替える 3 command（`open_workspace`・`restore_backup`・`restore_recovery_candidate`）で、Mastra の lease の後、maintenance・freshness の lease の前に `beginSwitch("workspace_switched")` を取る。既存の 3 lease は `resume(envelope.ok)` のまま変えず、recorder の lease だけ (c) の判定で解く。dispatch の前の例外では abort（`resume(false)`、回収なし）。旗が閉じている・切替の設定が無いときは lease を取らず recorder を呼ばない。
  - **解き方**：`retired` は `resume(true)` の後に回収（(e)）を、open の応答の前に有限の待ちで走らせる（回収の設定が無ければ回収しない）。`intact` は `resume(false)`（対応を保持して受付を戻す。回収なし）。`unknown` は lease を保持し、受付は閉じたままにする。保持した lease は、次の切替が `unknown` 以外で終わるときに読む snapshot を、各 lease が取得時に持つ `bindingToken` で判定し直し、判定が付いた分をそれぞれの向きで解く（付かない分は保持を続ける）。
  - **並行・待ち・後着**：並行する切替は、先行の調整が終わるまで待つ。待ち・lease の取得・`resume` にそれぞれ上限（暫定 5 秒）を置き、待ちが超過した後続は lease を取らずに進める（recorder に触れない）。この 5 秒は recorder の lease の待ち・取得・解放だけの上限で、切替全体の上限ではない（切替全体と quit の上限は DR-A3 の §4 の表のまま）。取得の失敗・超過でも切替は止めない。遅れて届いた lease（後着）には、決まった向きで必ず `resume` を呼び（`retired` なら回収も）、漏らさない。**中断できない回（`unsettled`）が残っても切替は進める**（確認済み）。log は符号と件数だけで、ID・path・error 文は出さない。残った回は次に開いた時の回収が拾う。
  - 合格条件：旗が閉じた製品の組み立てで recorder の呼出し 0 回。ready の open の後・既存 lease の `resume` の前に `retired`。`not-admitted` の結果と、切替の前と同じ token の `ready` の snapshot で `intact` になり、既存 lease は ok のまま。dispatch に届かない例外で abort と既存 lease の rollback。lease の取得に失敗しても open の結果は保たれる。後着 lease が決まった結果で解かれる。`unknown` の保持が後の切替で解かれる。`unsettled` が非空でも切替が進む。`resume` が上限を超えても settle が終わる。
- **(e) 自分の owner の回収**（recorder の `recoverWorkspace`）：Native の `agentRunRecover` は、他の owner の行だけを、lock が取れた行にだけ、活動時刻の下限つきで回収する。owner は同じ path が続く間だけ再利用され、別の path で `agentRun*` が呼ばれると新しい owner になる（元の path に戻っても他の owner）。このため、`forgetAll` の後に残った回は、間に別の path の呼出しが無いときだけ自分の owner の行になる。
  - **規則**：旗が閉じていれば Native を呼ばない。`agentRunListOwned` の一覧から、`interrupted` と、この process が今も駆動している Run（scope の runs に `runId` がある、または進行中の operation に同じ（`turnId`＝`operationId`、`chatSessionId`）がある。start は Native の insert の後に Run を登録するため）を除き、残る `running`・`waiting_user`・`waiting_approval` を `agentRunInterrupt`（`workspace_switched`、期待する status つき）で中断する。`finalizing` は保存の読み手の証拠が得られたときだけ `agentRunRecoverFinalizing` に渡し、読み手が無い・失敗・不正・assistant の ID が無いときは触らず次に開いた時に再試行する（`{false,false}` を渡して終端を確定しない）。1 行の例外は握って符号だけ log に出し、ほかの行を続ける。結果は他の owner の分と混ぜず返し、旗の閉・quiescing・workspace の変化は `skipped` か捨てる。
  - **下限**：自分の owner は Native の既存の規則（`agentRunRecoverFinalizing` は自分の owner の行に下限を掛けない）に従い、下限を掛けない。他の owner と同期フォルダの下限の値と適用範囲は未決（確認済み：同じ PC の異常終了後も一律 30 分、再試行は帯の状態を読むときに間引いて 1 回。問 77-2、DR-A3-31）で、呼び手が注入する（既定値を持たない）。同じ process の中断は DR-A3-24 のまま（読み手が無いか失敗したら未完とする）で、回収は証拠を省く。この差を埋めるかは別の判断として未決。
  - 合格条件：駆動中の Run、登録前の operation、`interrupted` を除外する試験。証拠の無い `finalizing` に触れない。1 行の失敗で続行する。fake の試験は、下限を引数として渡すところまで確かめる。選んだ下限での挙動と実 Native の再 open は未検証で、下限の決定の後に実 `.node` の pipeline spec で固定する。
- **(f) recording の factory**（`electron/main/agentRunRecording.ts` の `createAgentRunRecording`）：recorder・lifecycle（route と coordinator が同じ recorder を共有）・`shutdown`・`watchSender` を返す。`index.ts` への組み込みは旗を開ける PR（quit の finalizer の中で、画面の drain と Mastra の終端の後・workspace を閉じる前に `shutdown` を呼ぶ）で、本 DR 時点では未接続。
  - `shutdown` は冪等（同時の呼出しと finalizer の再試行は同じ結果を返す）。旗が閉じていれば Native を呼ばず終わる。`interruptAll("app_shutdown")` を上限（暫定 5 秒）で待ち、reject せず、符号だけ log に出す（`AGENT_RUN_SHUTDOWN_TIMEOUT`・`_UNSETTLED`・`_FAILED`。件数・ID は出さない）。`watchSender` は、旗が閉じていれば listener も中断も無い。sender ID ごとに 1 つ登録し、`destroyed`・`render-process-gone`・`did-start-navigation`（main frame で same-document でないとき）を見て `interruptSender` を呼ぶ。理由は quit 中なら `app_shutdown`、そうでなければ `renderer_lost`。喪失（`render-process-gone`・`destroyed`）の中断は、どちらが先でも sender ごとに 1 回だけ。navigation は喪失の 1 回に数えず毎回中断し、navigation の後に同じ sender で始まった Run も、その後の喪失で中断される。`destroyed` で listener を全部外して ID を掃除し（ID は再利用されうる）、その sender の再登録を拒む。すでに破棄された sender は listener を付けず 1 回だけ中断する。中断の失敗は握る。recorder の log は「Run の ID と符号」の形なので、logger には符号だけを渡し（符号が無ければ `AGENT_RUN_RECORDER_FAILED`）、logger の例外は呼び手へ出さない。
  - 合格条件：旗が閉じた間は Native の呼出し 0 回、listener 0。`shutdown` の同時の呼出しと再試行で中断は 1 回。上限超過・例外・lease 保持中の `shutdown` でも resolve し、log に ID・件数・error 文が無い。同じ ID の再登録は、破棄の前は重ねず、後は新しい sender として登録される。subframe と same-document の navigation は中断しない。main frame の navigation を繰り返した後の喪失でも中断が起き、`render-process-gone` と `destroyed` の重複では増えない。
- **画面に見える制限（未決。PR 5 の前に利用者に伺う）**：(i) 切替・窓を閉じる時に `interrupted` になった Run が残る間（「続ける／破棄」は PR 5）、その会話の新しい `start` は Native が未完の Run として拒み、`unrecorded`（従来どおり保存し、記録しない）になる。(ii) 別の owner になった後に残った Run は、他の owner の下限が過ぎるまで回収されず、その間その会話の新しい `start` も同じ（会話ごとに終わっていない Run は 1 つ）。(iii) `recorded` でない回の切替・close は従来どおり保存して停止するので、回答 (1) の保存しない動作の例外になる。
- **暫定・未決（旗を開ける前に利用者に伺う）**：回収の活動時刻の下限（他の owner と同期フォルダ。値と適用範囲）（確認済み：同じ PC の異常終了後も一律 30 分、再試行は帯の状態を読むときに間引いて 1 回。問 77-2、DR-A3-31）、待ち上限の値（route・snapshot・lease・`resume`・回収・`shutdown`。上の 5 秒は仮置き）と再通知の記憶の 256 件、ExecutionAuthority の扱い（問 70-4 で A4a へ先送りと確認済み。DR-A3-31）、checkpoint・台帳の上限、`project_switched` の語、旗を開ける許可。実 Native・実機での切替は未検証。後続の確認済みと回答待ちは DR-A3-31 で整理。

### DR-A3-29 4c の renderer 側：止めた理由の通し配線、開始・終了の通知の部品、保存・失敗の出口の hook、cts への配線（2026-12-02）

要件と合格条件の形で書く（DR-A3-23・24 の renderer 側の補足。4c の renderer 側の配線に同梱）。新しい送信先・schema の変更・保存範囲の拡大は無い。新設する内部通信は、利用者が確認した問 60 の 1 本だけで、本 DR はその呼び手を足す。担当の技術判断は notifier の規則と lane の例外。通知の wire・main の受け口・語の表は DR-A3-28（4c の main 側）。記録の旗（main）と通知の旗（renderer）は閉じたままで、旗が閉じている間の製品の挙動は変わらない。

- **利用者の確認済み（問 60、2026-12-02）**：切替・窓を閉じる時に止めた回は、会話に保存せず、再開か破棄を選べる。画面から main へ「AI の回の開始・終了」を知らせる内部通信を 1 本新設する。DR-A3-23 の作品切替の写しの行を `interrupted` に改める件は DR-A3-28 が定める。本 DR は語（`project_switch`）を通すだけで、写しの表は持たない。
- **暫定・未決（旗を開ける前に利用者に伺う）**：待ち上限と保持期限の値（start 2 秒・終端 3 秒・保持 5 分・IPC の caller timeout 10 秒）、語を持たない入口の写し、`settleAbandoned` の語（画面が回を手放す場合は「中断」として記録し、続ける・破棄を選べると確認済み（問 78-2(d)）。`closed(abandoned)` の語と main での写し方は担当の技術判断（案）。DR-A3-31 の Q11 を参照。）、「保存しない」を記録された回だけに限ること、start の await 中の Stop の扱い、記録された切替の停止後の会話上の見え方（(e)）、旗を開ける許可。ExecutionAuthority（問 70-4 で A4a へ先送りと確認済み。DR-A3-31）、checkpoint の上限、回収の活動時刻の下限は本 DR の範囲外で、未決（確認済み：同じ PC の異常終了後も一律 30 分、再試行は帯の状態を読むときに間引いて 1 回。問 77-2、DR-A3-31）。後続の確認済みと回答待ちは DR-A3-31 で整理。
- **(a) 止めた理由の通し配線**：確認の第 2 引数 → `ActiveTurnStopper.stop(cause)` → `stopGeneration(cause)` → `TurnControl.stopCause`。語は `author_stop`・`project_switch`・`workspace_switch`・`window_close` の 4 つに閉じる（`ChatStopCause`。型は shared の語の表から `import type` で取り、実行時の 4 語の一覧は `chatTurnLifecycle.ts` に置く。起動時の graph への影響は (b) の前後の比較で確かめる）。呼び手は、作品の切替の確認（`project_switch`）、workspace の切替（`workspace_switch`）、窓を閉じる確認（`window_close`）。`ChatStopConfirmKind`（`close`／`switch`）は割らない（pending の共有・翻訳 key・locale の検査を動かさない）。同じ kind の確認が重なったら先に出た語を使い、断れば stop は呼ばれない。
  - `stopCause` は先着で 1 回だけ、abort の直前に書く。abort 済みの turn には書かない。引数なしと閉じた語以外は `author_stop` に落とす（Stop ボタンは引数なしで呼び、click event を理由にしない）。理由は transport の cleanup に渡さず、Run の終端の通知（(e)）だけが読む（DR-A3 の §6「順の変更」の「`stopGeneration` に理由の引数を足して transport の cleanup まで渡せば足り」は、理由を cleanup に渡さない形に改める）。
  - 語を持たない abort（`stopGeneration` を通らない coordinator の abort と、`shouldAbortTurn` が真になる現在の turn でなくなった・束縛や会話の権限の喪失・policy・license・静止）は `stopCause` を持たない。5-1h(b) で `closed(abandoned)` に写す。DR-A3-31 の Q11 と [出口の表](#5-1hb-の出口)を参照。
  - 合格条件：先着（2 回目の stop で語が変わらない）、abort 済みで書かない、引数なし・click event・不正な語が `author_stop`、4 語のそれぞれが一覧から漏れず `stopCause` に残って終端の語に届く、3 つの呼び手の語、断ると stop 0 回、共有した確認で先の語、を試験で固定する。`ChatStopConfirmKind` の型は不変。
- **(b) 通知の旗**：`AGENT_RUN_NOTIFY_ENABLED`（`agentRunNotifyAvailability.ts`）は `false as const`。読み手（通知 wrapper・IPC の lane の分岐・hook の生成）は関数を介さず定数を直接読み、閉じた分岐と通知の読み込みを bundler が落とせるようにする。ただし `tauri.ts` は通知の command 名を `agentRunLifecycleWire` から静的に import し、その module は語の表（`agentRunStopReason`）を値で import するので、起動時の graph に増えないことは断定せず、前後の比較で確かめる。閉じている間は IPC を出さず、wrapper は `not_recording` を返し、hook は何もせず、`chatTurnStoreActions.ts`（以下 cts）は hook を持たない。開くのは main の `enabled` と同時にだけ（片方だけだと、通知が拒否されるか、Run が無いまま agent の書込みが拒否される）。開ける許可は未決で、本 DR は旗を変えない。
  - 合格条件：既定で bridge の invoke が 0 回（wrapper の試験）、全 hook が何もしない、閉じた本番 bundle の起動時 graph に notifier・通知の本体・語の表が増えない（前後の比較。4c の renderer 側の受入れで測る）、画面の挙動と保存の順が従来と同じ。
- **(c) notifier の規則**（`agentRunNotifier.ts`。hook は `start`・`recorded`・`finalizing`・`finalized`・`closed`）：
  - reject しない：wire の strict な検証を通した値だけを送り、wrapper の reject・同期例外・想定外の応答は全て「不明」に畳む。hook の Promise は常に解決する。
  - 有限の待ち：start の戻り・終端の戻り・前の turn の鎖・再送のそれぞれに上限を置き、超えたら生成と保存を続けて結果を「不明」とする。暫定値：start 2 秒、終端 3 秒、前の鎖と再送は start と同じ（IPC の遅延を測って確定する）。
  - start が `recorded` 以外（`not_recording`・`unrecorded`・`interrupted`・`invalid`・`refused`、wire の検証の失敗）なら、以後は何も送らず `recorded()` は偽。不明のときは止めず、終端を 1 回ずつ試す（`recorded()` は偽のまま）。
  - 終端：同じ event は 1 回だけ送り、同じ Promise を返す（冪等）。start より前の終端と、finalizing より前の finalized は送らない。finalizing の最初の応答が `interrupted`／`unrecorded` なら以後を止める。
  - 不明の終端は会話ごとの鎖に保持し、同じ会話の次の start の前に、送った順に 1 つずつ再送する。状態が返れば捨てる。再送の応答は以後の終端を止める根拠にしない（止めるのは最初の応答だけ）。保持の期限は 5 分〔暫定〕で、空になった会話の鎖は残さない。
  - 会話ごとの鎖：同じ会話の turn は、前の turn の終端が settle してから（上限つき）次の start を送る（Stop の直後の再送が、遅れた終端のせいで main の「終わっていない Run がある」拒否にならないため）。別の会話は互いを待たない。
  - 合格条件：IPC が pending のままでも start と終端の Promise が上限で解決する、例外・不明な応答で reject しない、冪等と順序、start が `recorded` 以外なら終端 0 件で不明なら各 1 回、再送が順次で応答で止めない、期限切れで保持が消える、別の会話が独立、を fake timer の試験で固定する。
- **(d) IPC の lane**（`ipcQueue.ts`・`tauri.ts`）：通知は `enqueueIpc` の slot を使わず、`enqueueTrackedMutationIpc` の形（slot を使わず、mutation の drain には残る）で送る。Stop で捨てた送信が slot を握っていても終端が待たず、静止の drain は通知の完了か期限まで待つ。cmd の型に通知の command を足し、`timeoutMs` を任意引数にする。変更はこの lane の分岐に限り、通知の呼出しの `console.debug` は出さない。
  - caller timeout 10 秒（`IPC_TIMEOUT_MS`。暫定）の例外：mutation は通常 timeout を置かない（native の書込みは取り消せず、結果が不明のままの再試行が二重の書込みになり得るため）。通知だけは、(i) main が再通知を冪等に扱う前提である（start は DR-A3-27、終端 3 種は DR-A3-28）、(ii) 遅れた応答を無視しても再送で足りる、(iii) 上限が無いと main の停滞が mutation の drain を塞ぎ、切替・終了の静止が終わらない、ので上限を置く。期限で caller と drain の両方を解放し、通知側は「不明」に畳む。10 秒は、main の期限（暫定 5 秒。DR-A3-28）より長いことだけを条件にする保険で、notifier の待ち（(c)）より長い。mutation admission barrier の間は reject され、wrapper は「不明」を返す。
  - 合格条件：全 slot が busy でも通知が bridge に届く、drain が 10 秒で解放され caller は不明になり遅れた応答は無視される、barrier 中は IPC を出さず不明、Mastra の 2 command は従来どおり実際の応答まで drain が待つ（timeout を置かない）、旗が閉じていれば IPC は出ない。
- **(e) 保存・失敗の出口の hook**：hook は出口の関数に任意の引数として渡す（無ければ従来どおり）。
  - 完了して両行を保存する出口：`finalizing(語)`（保存の前）→ 保存 → `finalized()`（保存の後）。初回の保存・再試行・drain が保持した payload を流す保存が通る 1 点（runtime の `persistCompletedTurn` に渡す `retry` の内側）に置く。語は agent loop の結果から導く（`completed`・`limit_calls`・`limit_questions`・`limit_tokens`、打ち切りは `output_truncated`）。`limit_calls`・`limit_questions` は main が `completed` に写す（DR-A3-23）。assistant 行のない完了と中断（`aborted`）の語は 5-1h(b) の出口の表に従う。保存が失敗して保持された間は `finalized` を出さず、再試行が成功した時に出す。
  - 手動の Stop（`author_stop`）は従来どおり停止として保存し、`finalizing(author_stop)` → `finalized`（main が `cancelled`／`user_stop` に写す）。記録の結果が不明な回の切替・窓を閉じる停止も従来どおり保存し、5-1h(b) からは切替・終了の語で閉じる。
  - 記録された回（start が `recorded`）の切替・窓を閉じる停止（`project_switch`・`workspace_switch`・`window_close`）は、user 行も assistant 行も保存せず、`closed(語)` で閉じる（main が `interrupted` に写す）。途中までの保存と、続ける／破棄は PR 5 で、本 DR では行わない。`closed` が reject しても保存へは戻らない。「保存しない」を記録された回に限ることは暫定で、画面に見える制限として利用者に伺う。
  - 失敗：予約した assistant 行があれば失敗の印で確定し、その後に、行の有無によらず `closed(語)`（語は `timeout`〔IPC の timeout〕・`context_window_exceeded`・`provider_error`）。保存そのものの失敗（`ChatTurnPersistenceError`）では `closed` を出さない。`settleAbandoned`（放棄）は 5-1h(b) の出口の表に従い、書込み可否を問わず通知する。
  - hook の失敗は保存・失敗の処理に影響せず、保存を再試行しない。待ちは notifier の上限つきで、保存の Promise の一部として drain が待つ。start の await 中の Stop は transport 開始後の Stop として扱う（`transportStarted` は start の前に立つ）。送信前の Stop（行を保存しない）と違い停止として保存する読みで、旗が開くまで届かない。
  - 合格条件（旧い経路）：finalizing が最初の保存より前、finalized が最後の保存より後、両通知が reject しても保存される、再試行が成功した時だけ finalized、記録された切替・終了は保存 0 件で closed、開始結果が不明な切替・終了は従来どおり保存してそれぞれの語で closed、手動の Stop は保存、失敗は closed の語、旗が閉じていれば通知 0。
  - Mastra の回（技術判断（統合、2026-12-24））：finalizing・finalized とも、返事とユーザーの行の保存が両方成功した後に送る。保存に失敗した回を完了と書かないため。切替などで止まった回は、今の作りでは返事の行を停止の印つきで保存し、停止の原因の語で closed にする（上の旧い経路の「保存しない」とは異なる。旗を開ける前に扱いを確かめる）。
  - 未決の確認事項：予約行を持つ回の、記録された切替の停止後の会話上の見え方は、PR 5 の続ける／破棄と合わせて旗を開ける前に確かめる。
- **(f) Run を作る対象**：agent 経路（`useAgentPath`）で Web 検索でない（`publicWebSearchPath` でない）private の turn のうち、会話の ID と workspace の識別を持つものだけ。通常の会話・CLI・Codex App Server・Web 検索は、hook が何もせず従来どおり。Mastra 経路の対象の回も、main が最初の送信の直前に start を出す（台帳には応答に含まれる全道具を実行の前に記録する。引数の全文を残す範囲は DR-A3-35。旗は閉じている）。start を出していない turn の終端は何も送らない（Mastra から legacy へ fallback した turn は、legacy の最初の送信の直前に start を出す。Mastra の開始が同じ (sender, `operationId`) を既に recorder に登録していれば、DR-A3-27 (a) により legacy の `start` は `unrecorded` になり、その turn は (c) の規則で記録なしの従来どおりに進む。起案の時点では main に Mastra の `start` の呼び手は無かった。今は main が Mastra の回を最初の送信の前に登録する）。start は legacy の最初の送信の直前（権限の確認と `agent-running` への遷移の後）に 1 回だけ、`send_agent_message` に載せる provider・model・endpoint と同じ値（解決した route の値があればそれ、無ければ上書きの値）で出す。start の戻りの後に静止や中断で送れなくなっていれば、最初の送信を出さない（行の扱いは (e)）。対象を増やすのは保存範囲の拡大なので、別に伺う。
  - 合格条件：Web 検索・非 agent・会話の ID なし・workspace なしで通知 0、start が最初の送信より前、start の欄が送信の値と一致、記録を持つ Mastra の回は、旧い経路と同じ口で終端を知らせる。
- **(g) cts の上限**：現在 2466 行。上限（`policies/architecture/large-module-debt.json`）の 2467 行と runtime import 34 を増やさない。notifier の生成・hook・語の導出は別 module（`agentRunTurnWiring.ts`・`agentRunTerminalWord.ts`・`agentRunNotifier.ts`）に置き、cts の追加分は、既存の重複（payload の確定と usage の反映）を `chatTurnPayload.ts` へ移して相殺する。上限は緩めない（緩和は利用者に伺う）。
  - 合格条件：`validate:architecture` が上限を変えずに通る。`test:quality` の通過と起動時 graph の前後の比較は 4c の renderer 側の受入れ条件。
- **範囲外**：確認文と帯の文言は本 DR で変えない（記録された回で保存されない旨を伝える文面は、旗を開ける前に画面の形で利用者に伺う）。main の受け口と語の表は DR-A3-28、recorder の照合と回収の入口は DR-A3-27、checkpoint と続ける／破棄は PR 5。

### DR-A3-30 heartbeat：動いている Run の活動時刻を、main が 30 秒ごとに更新する（2026-12-03）

要件と合格条件の形で書く（DR-A3-5 の「回収は活動時刻が十分に古い owner だけ」の、活動時刻を進める側の補足。担当の技術判断で、schema・保存の範囲・IPC の公開形・Native（Rust）は変えない。記録の旗は閉じたままで、旗が閉じている間は Run が追跡に入らないのでタイマーも作られず、製品の挙動は変わらない。実装は #1362）。

- **利用者の確認済み（問 72 の回答、contracts `962b218fa`、案 1）**：動いている Run について 30 秒ごとに更新し、別の PC からの引き継ぎは、更新が 30 分以上無いときだけ。利用者は同期したワークスペースを交互に使い、2 台で同時には使わない。
- **更新する Run**：recorder が追跡する Run のうち、`running`・`waiting_user`・`waiting_approval`。呼ぶのは Native の `agentRunTouchActivity`（`activity_at` だけを進め、version を上げない。Run ごとの直列〔`enqueue`〕を通さない）。呼び出しは `scope.pending` に載せ、切替の `quiesce` が発行済みの更新を待つ。
- **更新しない Run・時**：遷移中（`pendingTransitions > 0`。`resolveMastraMemoryRun` と同じ条件。遷移が SQLite で確定してから main が応答を受け取るまでの間に、古い `running` を見て `finalizing`／`interrupted` を触らないため）、中断を試みた Run（`interruptRequested`。中断の書込みが一時的に失敗して `running` のまま残っても、止めると決めた Run を生かし続けない。印は戻さない：中断を求める経路は画面側も止めに入る〔DR-A3-29 の `closed`〕ので、中断が書けなかった Run が実際には動き続ける経路は無い）、切替中（`quiesce`）、`forgetAll()` の後、旗が閉じているとき、backend に `agentRunTouchActivity` が無いとき。
- **周期の規則**：30 秒（`AGENT_RUN_HEARTBEAT_INTERVAL_MS`）。前の周期が終わっていなければ重ねない。タイマーは `unref()` で process を止めず、対象が空になった周期で自動停止する（未解決の更新があっても止まる）。`stop()` で世代を進め、旧 workspace の未完了の更新が新しい周期を塞がない。同じ失敗の警告は（Run・符号の単位で）1 回だけ、成功すると記録を消す。Native の例外は符号だけにして出す（本文が含まれうる）。
- **回収側の下限**：`AGENT_RUN_TAKEOVER_STALE_SECS = 1800`（30 分）は定数として置くだけで、`recoverWorkspace` の `minActivityAgeSecs` には**配線していない**（呼び手の組み立ては旗を開ける PR）（2026-12-06 の読み替え：組み立ては 5-4b-2 で旗を閉じたまま行い、旗を開ける PR とは別。境界の試験も 5-4b-2 に置く）。1,799／1,800 秒の境界の試験は、その PR で配線と一緒に入れる。
- **未決（利用者に伺う）**：30 分を「別の PC からの引き継ぎだけ」に使うか、「同じ PC の異常終了の後の再起動」にも使うか（後者だと、再起動してから最大 30 分は前の Run を回収できず、その間その会話の新しい `start` も `unrecorded` になる）（当時の記述。DR-A3-31 で、30 分を超えうる〔下限を過ぎ、その後の状態の読みで回収が成立するまで〕に改める）。旗を開ける前の実機確認の項目：更新が実際に 30 秒ごとに進むこと、アプリを閉じて 30 分未満では別の PC が回収しないこと。（適用範囲と再試行の後続の確認）同じ PC の異常終了後も、他 owner の回収下限は一律 30 分とし、帯の状態を読むときに間引いて 1 回再試行する（問 77-2、DR-A3-31 の Q4）。
- **採用しなかった独立点検の指摘**：切替が並行したとき、旧 Run ID が新しい workspace の Native へ touch される（切替の coordinator の既存の設計。新しい DB に行が無ければ失敗して警告が 1 回出るだけ）。
- **合格条件（試験で固定済み）**：30 秒ごとに全ての動いている Run を更新し、終端・中断済み・遷移中・切替中・旗が閉じているときは更新しない。周期が重ならない。1 つの Run の失敗が他を止めず、同じ失敗の警告は 1 回。対象が空でタイマーが止まる。`interruptSender` の中断の書込みが失敗しても更新しない。

### DR-A3-31 PR 5（続ける／破棄）の設計：反証を受けた改訂と利用者の確認（2026-12-03）

Mastra 担当の Claude の技術判断を、要件と合格条件の形で記録する。設計第 2 版（`a3-pr5-design-20261203.md`）に問 77・78 の回答を反映する。以前の DR にある回収下限の適用範囲と再試行の未決事項は、この DR の Q4 に従う。schema と公開 IPC の形は未確定。記録の旗と通知の旗は閉じたまま。実装は別 PR とする。

- **利用者の確認済み**（引用は contracts の回答原文）：
  - 旗を開ける順序（`7128aebe3`、問 70-1）：「PR 5 の画面と実機確認の後に開ける (推奨)」。
  - 記録の待ち上限を決める進め方（`7128aebe3`、問 70-3）：「仮の値のまま開け、実機で測って確定 (推奨)」。
  - 中断の理由語、ExecutionAuthority の A4a への先送り、記録対象の維持（`7128aebe3`、問 70-4）：「3 点とも推奨どおり (推奨)」。
  - 同期フォルダの使い方と heartbeat（`962b218fa`、問 72-1）：「交互に使うだけ、案 1（心拍 30 秒・30 分） (推奨)」。
  - PR 5 の画面（`962b218fa`、問 72-2）：「15 項目とも異議なし (推奨)」。
  - 編集して再送と A/B の採用（`962b218fa`、問 72-3）：「同じ確認を出す (推奨)」。
  - 4c の前提は DR-A3-28 の確認の範囲（`957be965e`、問 60）。A3 と Mastra の担当は contracts `0e953ba12`、問 59。
  - 内部通信の一覧と区分（`0cdfb3490`、問 77-1）：「この一覧と区分でよい (推奨)」。
  - 見える制限 2 点（`0cdfb3490`、問 77-2）：「2 点とも説明して進めてよい (推奨)」。
  - 上限の決め方と保存範囲の拡大（`0cdfb3490`、問 77-3）：「(1)(2) とも推奨どおり (推奨)」。
  - 公開版 MCP の方針（`0cdfb3490`、問 77-4）：「次の版で直し、リリースノートで知らせる (推奨)」。
  - hidden の扱い（`e15480425`、問 78-1）：「その内容を露出した回は続けられない (推奨)」。
  - PR 5 の細部 7 点（`e15480425`、問 78-2）：「7 点とも推奨どおり (推奨)」。
  - PR 5 の技術判断 3 点（`e15480425`、問 78-3）：「3 点ともこのとおりでよい (推奨)」。

- **担当と統合者の読み**（利用者の回答原文は上の引用。設計への反映は以下の各欄）：回収の 30 分は最後の活動更新から引き継ぎまでの下限とする。Q4 に従い同じ PC の異常終了後も適用し、帯の状態読みから間引いて再試行する。内部通信の契約変更は問 77-1、保存範囲の拡大は問 77-3(2) の範囲とする。公開版 MCP の対応は統合の範囲で扱う。

- **反証を受けた採用事項**（設計第 2 版の第 1 節に問 77・78 の回答を反映）：

  | 指摘                                         | 要件・合格条件                                                                                                                                                                                                                                                                                                                                                                                                                                       | 採用の理由                                                                                                                                                                                      | §5.1 との関係                                                                                          |
  | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
  | P1 scope P1-1、P2 scope P2-1                 | `agent_run_resume`（新設案（現行コードに無い）） は start と同じ provider／model／endpointId の申告を取り、`resolveStartBinding` を再利用して providerId・modelId・endpointHash が行と一致するか判定する。再開 loop は申告値だけで送る。5-2b は model だけを変えても blocked。理由は既存の 7 語に写す（`endpoint_changed` の説明を「接続先または model」とする案）。                                                                                 | 現行の送信先は renderer が決める。model の変更を見落とすと確認済みの項目 12 を弱める。                                                                                                          | 範囲内の技術判断。hash の定義は担当の技術判断（案）。技術判断として扱うことは問 78-3(c) で確認済み。   |
  | P1 lifecycle P1-1                            | 他 owner は一律 30 分。main が帯の状態読みで下限に達した非終端の行を見つけたときに、間引いて `recoverWorkspace` を 1 回呼ぶ。項目 8 の表示文言は旗の前に確定する。                                                                                                                                                                                                                                                                                   | 状態読みでの再試行が必要なのは、workspace を開いた時点では 30 分の下限に達していないことがあるため。すぐ再起動して開いたままなら帯が出ず、その会話の `start` は `unrecorded` のままになりうる。 | 確認済み（問 77-2、Q4）。                                                                              |
  | P1 lifecycle P1-2                            | 再開した回の `timeout`／`provider_error`／`context_window_exceeded` を `interrupted` に戻し checkpoint を残す（Q16）。閉じる場合も少なくとも元の ID で user 行を保存する。5-2c は失敗しても依頼文が残ることを試験する。                                                                                                                                                                                                                              | DR-A3-28 の失敗語では `savesRows:false`。現行の `finishWithoutMessages` は checkpoint を消し、依頼文を失う。                                                                                    | 確認済み（問 78-3(a)、Q16）。                                                                          |
  | P1 safety S-1、P2 scope P2-8                 | 破棄での途中返答の保存・保存の流し直し・再開の最終保存は元の assistant ID に `replaceReservedAssistant: true` で保存する（再開では `AssistantRowReservation` を `attempted=true` で作る方法もある）。空の予約行は残す。5-1f・5-1h・5-2c は流し直し・最終保存・途中返答・負け競合の 4 ケースを試験する。                                                                                                                                              | `create_codex_entry`／`create_snippet` の空の予約行で `addMessage` が衝突する。予約行は Codex／snippet の `source_chat_message_id` の親でもある。                                               | 範囲内の技術判断。保存の確認方法は確認済み（問 78-2(a)、Q8）。                                         |
  | P2 scope P2-2・lifecycle P2-1・safety S-2    | renderer は `beginAgentToolTurn` の後、loop に入った直後に ack を出す。引き渡しの 15 秒は claim から ack まで（暫定。旗の前に確定）。claim の応答を失ったら renderer が同じ operationId の `closed(語)` で戻し、main のタイマーを保険にする。ack 後の生存は heartbeat が見る。                                                                                                                                                                       | provider の応答完了を待つと、健全な生成中の Run も `interrupted` に戻り、後続の `recordResponse` が拒まれる。                                                                                   | ack に置く判断は確認済み（問 78-3(c)）。待ち上限の値は旗の前に別に伺う。                               |
  | P2 scope P2-3・P2-4                          | 5-0b の cts の純減と、5-0c の `resumeAgentRun`（新設案（現行コードに無い）） の置き場所・共有範囲の決定と抽出を分ける。配線は `chatStoreActions.ts`／各 actions の内側に置く。`chatStore.ts` を触る場合は同じ PR で同数を純減し、`--write-baseline` を行う。                                                                                                                                                                                         | `sendMessage` の closure は文脈・上限導出・保存・回収・終端を持つ。cts の余白と `chatStore.ts` の ratchet がある。                                                                              | 範囲内の技術判断。                                                                                     |
  | P2 scope P2-5、P3 safety S-8                 | `idempotency_requests` の照会を Native N-5 に置く。domain・requestId・必要なら payload hash を受け、committed／not_found を返す。tool ごとの対応表、元の provenance ID と引数 digest の照合、失敗側 hook の確認を先に行う。15 本の writer が mutation と同じ tx で台帳に書くことを合格条件にする（未確認）。                                                                                                                                         | 5-3c の照会に Native の読み口が欠けていた。                                                                                                                                                     | 範囲内の技術判断。settle を旗の前に要求する点は確認済み（問 78-2(e)、Q12）。                           |
  | P2 scope P2-6                                | 5-0a を 5-1e・5-2b・5-3a の前提にし、claim から終端までの受付・再入・取消・待ち上限・終了の証拠を §4 に記す。                                                                                                                                                                                                                                                                                                                                        | GDX-PRECHECK-001 は mutation の前に owner と lifecycle の記録を求める。                                                                                                                         | 範囲内の技術判断。防御に触れる下記 6 点は確認済み（問 78-3(c)）。                                      |
  | P2 scope P2-7                                | 送信・再生成も、会話に保存してから中断した Run を破棄し、入口の操作に進む（Q9）。保存に失敗したら破棄に進まない。                                                                                                                                                                                                                                                                                                                                    | 送信が止まると破棄だけが済む場合がある。依頼文と保存対象の返答は会話に残る。                                                                                                                    | 確認済み（問 78-2(b)、Q9）。                                                                           |
  | P2 lifecycle P2-2                            | renderer は resume の前に turn の admission を取る。main は claim 前に `assertAdmission`、claim から adopt までを 1 つの `scope.pending` に載せる。adopt 直前に admission・sender の生存・workspace を再確認し、失敗なら `interrupt_run`。同じ operationId の `closed`／`finalizing` と直列にし、新 command は tracked lane へ載せる。caller timeout は「不明」として status を読み直し、main の deadline 後に成立した claim は `interrupt` で戻す。 | `quiesce` は `scope.pending` を待つ。claim から adopt までを切替・終了・sender 喪失・Stop から追跡できるようにし、後着で checkpoint を失わない。                                                | 範囲内の技術判断。                                                                                     |
  | P2 lifecycle P2-3                            | claim の SQL で `finalizing_target_*` を NULL にする。保存途中で止まった a' の判別には claim 前の N-1 の値か checkpoint の終端 phase を使う。                                                                                                                                                                                                                                                                                                        | 古い保存予定が残ると a' の判定を誤り、第 2 段が塞がる。                                                                                                                                         | 範囲内の技術判断。                                                                                     |
  | P2 lifecycle P2-4・P3 scope P3-1・safety S-6 | N-0 の `agent_run_start` に任意の初期 checkpoint を渡し、同じ tx で step=1 まで書く。`deny_unknown_fields` と d.ts の再生成を含む。旧い step=0・resumable=1・interrupted の行は状態 e とし、破棄だけを出す。                                                                                                                                                                                                                                         | Native 呼出しが 2 回だと、間の crash や書込みと close の失敗で、破棄できない step=0 の running が残る。                                                                                         | 同じ tx にするのは範囲内の技術判断。開始の契約と W0 の保存範囲は確認済み（問 77-1・77-3(2)、Q1・Q6）。 |
  | P2 lifecycle P2-5                            | 他 owner の `finalizing` も、下限を超え lock が取れれば `close_after_preserve`（新設案（現行コードに無い）） から `minActivityAgeSecs` つきの `finish_finalizing` を許す。`AGENT_RUN_ACTIVITY_TOO_RECENT` は「回収待ち」に写す。                                                                                                                                                                                                                     | 再起動後の行は他 owner なので、一律に操作を拒むと Stop の保存を流し直せない。                                                                                                                   | 範囲内の技術判断。下限の適用範囲は確認済み（問 77-2、Q4）。                                            |
  | P2 safety S-3                                | adopt は N-2 の checkpoint と step を記録器に取り込む。再開→再中断→再々開を試験する。                                                                                                                                                                                                                                                                                                                                                                | `write_checkpoint` は全置換なので、引き継がないと 2 回目の中断で内容を失う。                                                                                                                    | 範囲内の技術判断。                                                                                     |
  | P2 safety S-4                                | `unavailable`・`unverifiable`・読み失敗は `user_only`、中身なし・`restored_from_copy` は `none`。main は閉じる直前に scope を取り直し、増えれば `needs_preserve`（新設案（現行コードに無い））。`finish_replay`（新設案（現行コードに無い）） は scope にかかわらず user・assistant 両行を直前に照合する。                                                                                                                                           | 判定や読みが失敗した場合も fail-closed にし、流し直しでは保存の証拠を取る。                                                                                                                     | 範囲内の技術判断。                                                                                     |
  | safety 1-2、5-2a                             | `judgeResume`（新設案（現行コードに無い）） は `decideCodexAiVisibility` を包み、その出力と露出の差分を判定する純関数とする。規則表を試験する。判定語 `blocked_hidden`・`unverifiable`・`unavailable` も新設案（現行コードの Run 判定に無い）。                                                                                                                                                                                                      | P-2 で規則が変わったばかりで、可視性の正本を使う。                                                                                                                                              | 範囲内の技術判断。hidden の扱いは確認済み（問 78-1、Q7）。                                             |

- **採用した残りの P3**：
  - scope P3-2：5-3d の `includeSourceBasis` は `recorded()` が真のときだけ有効にする。provider に渡す tool_result は byte 同一とし、共有の read core は Mastra 担当が parity を取る。
  - scope P3-3：起動時 graph の予算を PR ごとに見積もり、5-1d・5-1g・5-1h(b) に前後の raw byte を記録する。
  - scope P3-4・P3-5：語・真偽・件数だけの status と close は internal の前例で進めてよい（確認済み、問 77-1）。CLI・Codex App Server の「記録だけ」の行は落とす（確認済み、問 78-2(f)。Q13 は問 70-4 で回答済み）。
  - scope P3-6・P3-7：checkpoint の byte 数は `length(CAST(checkpoint AS BLOB))` で測る。PR の依存、旗の前提、実通しのための seam を設計に含める。
  - safety S-5・S-7：破棄で保存する user 行は通常保存と同じ引数を使う。破棄・流し直しの確認文は Q17 に従う。AI 監査（forward-only）と Chronicle の履歴は残る。破棄・流し直しでの `recordTimelapse` の扱いは未確認。
  - safety S-9・S-10：写しから戻した行の `resumable=0`（`restored_from_copy`）は a' より先に表示する。帯・破棄・再開は legacy の行だけが対象。Mastra の finalizing の行き止まり・破棄の意味・再入の実証・旗 L・MP-9 は Mastra 担当のレーンで扱う。
  - lifecycle P3：切替等の `closed` 前にも cut を流すか、adopt 時の旧 TrackedRun の退役、status の整理、claim 後が `running` 以外なら loop に入らないこと、`watchSender` の呼び手を 5-2b・5-3b の合格条件に含める。

- **§5.1 の防御に関わる技術判断（確認済み、問 78-3(c)）**：
  - claim 後の再読込で step・digest を照合し、判定が反転して `blocked_hidden` になったら `mark_not_resumable(hidden_source_read)` の後に `interrupt_run(renderer_lost)`。上限の導出は `min(保存値, 今の導出値)` とし、現在の導出値より緩めない。
  - `endpointHash` は `providerId`、正規化した endpoint（scheme・小文字の host・port・入力の path）、query と fragment の**有無**の canonical JSON の sha256 とする。保存するのは hash だけ。URL や key は保存・log ともに対象外。5-1c（#1386）で host の大文字・末尾 slash・資格情報・query の扱いと、異なる接続先の識別を試験した。query は資格情報（例：`?key=`）を含みうる。含めると、key の差し替えだけで接続先が変わったと判定して再開を止め、資格情報由来の値も保存することになるので、**値は入れない**。query を除くため、query で deployment を切り替える接続先（例：`api-version`）の差は検出できない。この限界は旗の前に提示する。query を除くのは、問 78-3(c) で接続先の識別値の定義を技術判断として扱うと確認された範囲での担当の判断。
  - **5-1c で決めた細部（旧記述の訂正。技術判断）**：
    - **API の形式（`apiVariant` など）は hash に入れない**（旧記述は「API 種別を含める」）。実効の API は設定と model から決まり、Rust の規則の複製になるため。**限界：同じ接続先・同じ model での API 形式の切替（例：`/v1/chat/completions` と `/v1/responses`）は検出しない。** 確認済みの項目 12 は「接続先または model が変わった回は続けられない」で、接続先（providerId・endpoint）と model（`modelId` の比較）は検出する。この限界は旗の前に提示する。
    - path は `URL.pathname` の意味的な正規化を使わず、入力の文字列の path 部分をそのまま使う（`/v1` と `/v1//%2e` を同一にしない）。末尾の `/` は Rust の連結（ベース URL 全体の末尾の `/` を除いて path を連結する）に合わせ、ベース URL 全体の末尾だけを除く。
    - query・fragment は値を入れず**有無**だけ入れる（Rust は path を文字列連結するので、query の有無でも実際の送信パスが変わる）。
    - model・endpointId は、長さ・空白と制御文字・`@`・`?`・`#`・`:/` を含まない識別子の形だけを受ける（資格情報つき URL が `modelId` として保存・比較に出る経路を作らない）。openai-compatible の接続先は Rust と同じ順序（`endpointId` の明示 → 保存済みの active → 先頭）で 1 要素だけ選び、その要素だけを検証する。設定が壊れている・期限超過・CLI・Codex App Server は束縛を作らない（従来どおり `unrecorded`）。
  - 引き渡しは loop 入口の ack で確認する。15 秒は暫定で、旗の前に別に伺う。ExecutionAuthority は問 70-4 のとおり A4a に先送りし、既存の gate を呼ぶ。`propose_setting_change`（effect=ui）は `run_app_command` と同じ「結果が分からない」とする。
  - この 6 点は §5.1 の重要な変更（新しい契約・許可の変更）に当たらない技術判断として扱うことを確認済み（問 78-3(c)）。確認した actor・防御・受信先・受入れに重要な変更がある場合は、実装の mutation 前に改めて利用者の確認を得る。

- **再開・破棄と Phase hidden の要件**：
  - 破棄と保存の流し直しを先に作る。再開は応答前の回から始め、応答後の回は露出・台帳の選り分けが揃ってから扱う。W0 を最初の送信前、W1 を各応答後・tool 実行前に記録し、終端の W1 も `finalizing` より先に確定させる。claim 時に台帳の executionId と checkpoint を突き合わせ、不一致は `checkpoint_write_failed`。W0 に足す保存範囲は確認済み（問 77-3(2)、Q6）。
  - main が本窓・sender・caller identity・workspace と会話の所属、Run の状態と保存済みかを照合し、現行の gate を通す。応答前の再開では checkpoint の応答・台帳・pending・claim 前の保存予定が空であることも確かめる。新しい operationId に束縛し直し、旧 capability を失効させる。再開後の新しい tool_use の発行元は main が受けた新しい応答（DR-A3-6、§5）。書換えと stage の旧呼出しは照会に限る。
  - 破棄は main の保存計画を受けて元の ID で会話へ保存し、main が保存の証拠を照合してから閉じる。保存失敗時は破棄しない。再開時も元の ID・createdAt を使う。終端の証拠は保存した行と Native の状態。
  - 露出の記録には項目 ID・版、適用 Phase の ID・版、tool または注入の経路を持たせる。注入した設定資料の保存は ID・版まで（本文なし。問 77-3(2)、Q6）。設計の「5-4 帰結」では、5-3d でこの記録を判定の入力に足す。応答を受けた後に中断した回も判定できるようになり、判定核は作り直さない。Phase の変更で親項目の版が上がらないため、親の版比較だけで判定しない。起点の場面を anchor にし、status・claim 前・claim 後の初回送信前・破棄の保存範囲を決める時点で判定する。判定と初回送信の間の hidden 化は原子的に閉じられない。
  - 非公開になった項目または hidden になった Phase の内容を AI に露出した回（解除された項目または注入）は `blocked_hidden` とし、「続ける」を出さない。破棄はできる（確認済み、問 78-1、Q7）。露出した項目を公開していた Phase が外れた場合も `blocked_hidden` とする。公開 base の項目で tool の結果だけが露出し、その後 Phase だけが hidden になった回は続けられる（tool の結果には base の文しか出ていない）。露出した base 自体が hidden になった回は続けられない（`blocked_hidden`）。Phase の内容が露出しておらず、Phase だけが hidden になった場合も続けられる。注入記録や Codex の露出の記録が足りないと `unverifiable`、一時的な読み失敗は `unavailable` として claim しない。削除や版の変更は結果の除外で扱う。「hidden にしてから削除した」履歴を判別できない限界は受け入れ済み（問 78-1）。画面では「項目または Phase」とする。
  - 合格条件：未知の入力は続行に倒さない。`hidden_source_read` の永続化は claim を試みたときの `blocked_hidden` だけ。破棄は `continue`／`strip` のときだけ途中の返答を残す。ただし削除で公開状態を確かめられない場合は除く（DR-A3-21）。tool_result の除外は tool_use との対を保って本文を固定文に置き換え、署名つき thinking は保持する。`unverifiable` の回を破棄するときは依頼文だけを残す。

- **15 項目の対応表**（設計第 2 版の統合案 1-3）：他 owner の 30 分の下限と再試行は確認済み（問 77-2、Q4）。帯が出るまでの説明は状態読みと回収の成立を踏まえ、文言は旗の前に別に伺う。Q13 は問 70-4 で回答済み。改訂で 5-3c を 5-3c1・5-3c2 に分ける。

  | 項目                                                              | 達成する PR              | PR 5 で満たせない・条件つきの点                                                                                                                                                                                                      |
  | ----------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | 1 中断の表示、続ける／破棄、破棄前の確認、期限なし                | 5-1g、5-1f               | 異常終了後の帯は、項目 8 の下限と状態読みからの回収に従う（確認済み、問 77-2）。                                                                                                                                                     |
  | 2 送信・再生成・削除・会話の消去で確認（問 72：編集再送、A/B も） | 5-1g                     | 送信・再生成は保存 → 破棄 → 入口の操作（確認済み、問 78-2(b)、Q9）。編集再送・A/B は同じ確認を出すことを確認済み（問 72-3）。各入口の処理は Q9 を参照。                                                                              |
  | 3 破棄で途中の文を残す。非公開を読んだ回は依頼文だけ              | 5-1f、5-3d、5-3e         | 注入の記録を判定に使う。記録が足りず確かめきれない回は依頼文だけを残す（問 77-3(2)、Q6）。                                                                                                                                           |
  | 4 変わった場面や項目は結果だけ外して AI に知らせる                | 5-3d、5-3e、5-3f         | basis の無い tool は常に外す（DR-A3-6:327）。                                                                                                                                                                                        |
  | 5 承認待ちで中断した回は承認カードを出し直す                      | A2                       | **PR 5 では満たせない。** 問 72-2 の確認後に分かった範囲の違い。                                                                                                                                                                     |
  | 6 続けられない回（hidden・復元）                                  | 5-1g                     | 非公開の項目または hidden の Phase の内容を露出した回は破棄を選べる（問 78-1）。                                                                                                                                                     |
  | 7 落ちる直前の生成は消え、費用は再発生                            | 5-2c、5-3b               | —                                                                                                                                                                                                                                    |
  | 8 同期フォルダでは検出が遅れる                                    | 5-1g、5-1i、5-4          | 同じ PC の異常終了後も他 owner の回収下限は一律 30 分（問 77-2）。30 分の下限を過ぎた後、帯の状態を読むときに間引いて 1 回再試行し、回収が成立してから帯が出る。帯が出るまでの待ちは 30 分を超えうる。文言の確定は旗の前に提示する。 |
  | 9 確かめきれない回は依頼文だけ残す                                | 5-1f                     | —                                                                                                                                                                                                                                    |
  | 10 会話・全履歴の削除                                             | 5-1g                     | 確認文は「会話と中断した実行は残しません」に限る（問 78-3(b)）。cascade は migrate.rs:4898-4903（調査）。                                                                                                                            |
  | 11 保存できなかった回と Mastra は続けられない                     | 5-1g                     | —                                                                                                                                                                                                                                    |
  | 12 接続先・model・license 等の変化は再開せず理由を出す            | 5-1c、5-2b               | endpointHash の定義は技術判断（6 節の 5-1c）。                                                                                                                                                                                       |
  | 13 書換えは再実行せず、反映有無を AI に伝える                     | 5-3c1、5-3c2、5-3e、5-3f | **settle が旗の前の必須（確認済み、問 78-2(e)、Q12）。**                                                                                                                                                                             |
  | 14 承認を 30 分待つと中断、後から承認                             | A2                       | **PR 5 では満たせない。** 問 72-2 の確認後に分かった範囲の違い。                                                                                                                                                                     |
  | 15 保存の途中で落ちた回は「途中で止まりました」                   | 5-1h、5-3a               | 完了系の予定の回だけが実際に出る。失敗系の語は `finalizing` を通らない（agentRunStopReason.ts。確認）。問 72-2 の確認後に分かった範囲の違い。                                                                                        |
  - 項目 5・14 は A2 の実接続側（[Gate A の A2 判断記録](gate-a2-approval-decisions.md)）で、項目 15 は完了系の予定の回のみ。問 72-2 の確認の後に分かった範囲の違いで、**項目 5・14 は問 137・138（2026-12-07）で利用者に提示し、推奨どおりに確認済み**（[④の決定記録](a3-approval-resume-decisions.md) の第 9 節）。項目 15 は利用者にまだ個別に提示していない。旗の前に提示する。

- **PR の列と依存**（設計第 2 版の第 2 節）：
  - 先行・並行可能：5-0a（本 DR）、5-0b（cts の純減）、5-0c（`resumeAgentRun` の配置と共有範囲）、5-1a（N-1・N-2 と byte 数）、5-1a'（claim の `finalizing_target_*` の消去と N-0 の初期 checkpoint を小さく分ける）、5-1c（endpointHash と `resolveStartBinding`、model 比較を含む、呼び手 0）、5-2a（`judgeResume`、呼び手 0）。
  - Q1 は確認済み（問 77-1）。依存に従って進めてよい：5-1b（Native の上限 N-3 と main の同じ定数。暫定値で merge 可能、Q5）、5-1d（契約の殻。wire・parser・区分・lane・wrapper。語・真偽・件数だけの status と close は internal の前例に従う）、5-1e（W0 を Native の同じ tx で step=1 まで）、5-1f（status・content・close、他 owner の finalizing の例外、fail-closed と予約行）、5-1g（帯・確認・入口）、5-1h（保存の流し直しと `replaceReservedAssistant`。語なしの出口は Q11）、5-2b（再開の main）。
  - 新設・分割：5-1i（回収の再試行。依存する Q4 は確認済み、問 77-2）、5-3c1（Native N-5 の照会）、5-3c2（settle の配線）。5-2b・5-2c・5-3a〜g・5-4 は統合案の順とし、反証の反映を合格条件に加える。
  - 依存：5-0a → 5-1e・5-2b・5-3a。5-0b → 5-0c → 5-1e・5-2c・5-3b。5-1a・5-1a'・5-1c → 5-1e・5-2b。5-1a → 5-1b → 5-1e。Q1 → 5-1d → 5-1e → 5-1f → 5-1g・5-1h・5-2b。
  - 合格条件：docs を除く open 4 本の枠で、依存のない 5-0b・5-1a・5-1c・5-2a から 1〜2 本ずつ出す。docs を除き約 20 本。各 PR は旗を閉じた状態で単独で merge できる形とする。

- **利用者に提示する制限**（設計第 2 版の第 7 節）：1・2 は、画面で説明したうえで進めることを利用者が承認済み（問 77-2）。画面の文言は旗の前に別に伺う。
  1. 記録されない回では AI の書換え tool が出ない（Q3）。
  2. 同じ PC でも異常終了後の回収は最後の活動更新から一律 30 分を下限とし、下限を過ぎた後の帯の状態読みで間引いて 1 回再試行する。回収が成立するまではその会話の送信が記録されず、書換え tool が出ない（Q4）。
     - 問 77-2 で示したのは、同じ PC の場合も一律 30 分の待ち。帯は下限後の状態読みで回収が成立してから出るため、実際には 30 分を超えうる。文言の確定は旗の前に提示する。
  3. lease の保持中は受付が閉じ、書換え tool も出ない（DR-A3-28）。
  4. 最初の checkpoint が書けなかった回は従来どおり停止として保存され、続ける／破棄の対象にはならない。
  5. 注入の記録を含め、露出の判定に必要な記録が足りない回は続けられない（Q6）。
  6. 担当の案（利用者の確認前）：編集再送・user 行の削除では、途中の返答は会話に残らない。
  7. 保存の後・破棄の前に落ちると「内容は会話に残っています」の帯が出る。
  8. CLI・Codex App の回は帯が出ず、「記録だけ」の行は設けない（確認済み、問 78-2(f)）。
  9. 承認カードの再表示は A2 の実接続で扱う（再開の分類・台帳との突き合わせ・出し直しの流れは [④の決定記録](a3-approval-resume-decisions.md)）。`ask_user` の質問は Q10 に従って再表示する。
  10. mobile の帯は PR 5 の範囲外（確認済み、問 78-2(g)、Q14）。
  11. 切替・close の確認文は、記録された回では保存しないため変わる（DR-A3-29）。
  12. lock file が owner ごとに増える。同期フォルダでは他の端末へ同期される。片付けは未決。
  13. 項目 5・14 は A2、項目 15 は完了系の予定の回のみ。問 72-2 の確認の後に分かった範囲の違いで、利用者にはまだ個別に提示していない。旗の前に提示する。

- **設計の問いへの回答**（Q は設計第 2 版の番号）：
  - **Q1 内部通信の本数・区分（確認済み、問 77-1）。** `start` の `userMessage` 同梱、本文を受ける `agent_run_checkpoint`、平文を返す `agent_run_interrupted_content`、`agent_run_resume`、語・真偽・件数だけの status と close。画面と main の内部通信で、status と close は `agent_run_notify` と同じ internal の扱い。checkpoint・content・resume・status（`agent_run_interrupted_status`）・close（`agent_run_close_after_preserve`）の通信名は新設案（現行コードに無い）。
  - **Q3 見える制限（確認済み、問 77-2）。** 中断した回がある、記録が間に合わない、受付が閉じている場合など、記録されない回では書換え tool を出さない。
  - **Q4 回収の下限の適用範囲・再試行（確認済み、問 77-2）。** 最後の活動更新から他 owner 一律 30 分とし、同じ PC の異常終了後にも適用する。帯の状態を読むとき、他 owner の非終端の行が下限に達していれば、間引いて `recoverWorkspace` を 1 回呼ぶ。帯はその状態読みで回収が成立してから出るため、待ちは 30 分を超えうる。
  - **Q5 checkpoint・台帳・resolution の上限の決め方（確認済み、問 77-3(1)）。** AI の文脈の窓の 30% から導き、実測を添えて旗の前に提示する。5-1b は暫定値で merge 可能。上限超過時は続行不可となり、生成と会話保存は続く。
  - **Q6 checkpoint の保存範囲の拡大（確認済み、問 77-3(2)）。** 作者の入力と同じ turn の入力（`mentionedCodexIds`・`commandInstruction`・起点の場面 ID・loop 外の計数〔research・UI 操作・IR〕）と、AI に最初に渡した設定資料の ID・版（Codex の entry・適用 Phase。本文なし）を途中経過に足す。
  - **Q7 hidden の扱い（確認済み、問 78-1）。** 非公開の項目または hidden の Phase の内容を AI に露出した回（解除された項目または注入）は続けられず、破棄はできる。「hidden にしてから削除した」履歴の検出不能は受け入れ済み。画面では「項目または Phase」とする。
  - **Q8 保存済みの確認（確認済み、問 78-2(a)。残りは統合の決定、2026-12-04）。** 本体の内部で返答が空でないかを確認し、真偽だけを返す。会話の本文は読み口から渡さない。「返答が残っています」の表示は**中身が空でない場合だけ**にする（Native に中身の非空の真偽を足す。本文は返さない）。停止の保存の流し直しの「停止の行を保存した」証拠は、**空の内容＋`{stopped:true}` の行そのもの**を認める（設計第 2 版の述語 `m.content<>'' OR m.metadata IS NOT NULL` はこの用途に使う）。利用者に伺う範囲を超えない技術判断として統合が決めた。
  - **Q9 入口別の破棄の順序。** 送信・再生成は問 78-2(b) で確認済みで、「保存→破棄→入口の操作」の順。確認後に送信が止まると破棄だけが済む場合がある。依頼文と保存対象の返答は会話に残る。
    - 編集再送・A/B は確認を出すことまで確認済み（問 72-3）。編集再送と作者の発言の削除は、対象以降の履歴と中断分を残さない（下の 5-1g の統合決定）。A/B や帯の「破棄」の保存範囲・処理順は担当の案（利用者の確認前）。
    - 設計第 2 版の Q9 改訂案は送信・再生成を開始と同じ tx で置換する案 B としたが、問 78-2(b) に従い保存 → 破棄 → 入口の操作に改める。
  - **Q10 `ask_user` の再表示（確認済み、問 78-2(c)）。** checkpoint に質問を持たせる。PR 5 の最初の merge の条件にはしない。
  - **Q11 語なしの出口。** 画面が回を手放す場合は「中断」として記録し、「続ける／破棄」を選べる。挙動は問 78-2(d) で確認済み。5-1h(b) の技術判断として共有語表に `abandoned` を加え、main の `closed` 分岐で `renderer_lost`／`interrupted` に写す。Native の理由語は共用する。
  - **Q11 の実装（#1412）**：画面が回を手放す出口は `abandoned`（中断）。語の表は `electron/shared/agentRunStopReason.ts`、renderer の `settleAbandoned` は `src/application/chat/chatAssistantRowReservation.ts`。
  - **Q12 legacy の台帳の settle（確認済み、問 78-2(e)）。** 旗を開ける前の必須とする。
  - **Q14 PR 5 の画面の範囲（確認済み、問 78-2(g)）。** 会話一覧の「中断」印、作品全体の一括破棄、mobile の帯、回収待ちの注記は PR 5 に含めない。
  - **Q16 再開後の provider 失敗（確認済み、問 78-3(a)）。** `interrupted` に戻し、依頼文を失わないよう checkpoint を保持する。
  - **Q17 破棄・流し直しの確認文（確認済み、問 78-3(b)）。** 「会話と中断した実行は残しません」に限る。AI 監査と Chronicle の履歴は残る。

- **利用者に伺う点**（旗の前に別に伺う）：
  - **回答待ち（Q15）**。旗を開ける許可、実際の AI 提供元での確認、旗 L（Mastra）との関係。隔離環境（local-ci-xvfb）と利用者の実機の結果を添える。実 provider は評価用の合成会話だけを対象に Anthropic API を優先する案で、送信先・内容・費用上限を添える。旗 L と同時に開け、片方だけの状態では本文を記録しない案。
  - **回答待ち（値の確定）**。待ち上限と、checkpoint・台帳・resolution の具体の上限、cut の頻度。保存の上限は窓の 30% から導き、実測を添えて旗の前に提示する。記録の待ち上限の確定は実機で測るという問 70-3 の進め方に従う。
  - **回答待ち（画面）**。PR 5 の画面の文言の確定。項目 8 の説明とその置き場所を含む。
  - **回答待ち（統合の範囲）**。公開版 MCP のリリースノートの文面、版の作成と公開。次の版で対応する方針は問 77-4 で確認済み。

- **旗を開ける前提**（旗を開ける許可は Q15）：
  - 必須 PR は 5-0a〜c、5-1a〜i、5-2a〜c、5-3a（W1。終端の応答の cut を含む）、5-3c1・5-3c2（legacy の書換え台帳の settle。問 78-2(e) で確認済み）、5-4。5-3a と 5-3c1・5-3c2 は応答後の再開の有無にかかわらず必須。W1 が無いと、保存の途中で落ちた回（a'）の最終応答を失う。
  - 5-3e・5-3f は応答後の再開を含める場合に揃える。5-3g は `ask_user` の扱いに従い、確認済みの Q10 に沿って途中経過（checkpoint）に質問を持たせ、再表示する。
  - 設計第 2 版の冒頭（61 行）は 5-3a・5-3c1・5-3c2 も条件つきに読め、PR 分割表（154 行）は 5-4 の依存を「全部」としている。ここでの旗の前提は同版末尾の記述（818〜828 行）に従う。
  - PR 5 で満たす項目が揃い、`undecided` が 0 件で、記録と通知の 2 つの旗が同時にしか反転しない。見える制限を提示する。
  - 5-4 で回収下限を配線し、実 Native の A→B→A を検証する。起動量と書込み時計を測る。製品の `createAgentRunRecording` と `resolveStartBinding` を接続し、旗 L との関係を確認する。
  - 合格条件：画面と実機で、process の kill → 再起動 → 帯 → 続ける／破棄、切替・close 後の帯、heartbeat の 30 秒更新、別の PC でも同じ PC の異常終了後でも 30 分未満では回収せず、下限に達した後の帯の状態読みで回収を再試行することを確かめる。問 70-1 の順序に従う。

- **手元で確かめられないもの・CI に任せるもの**：
  - 実 `.node` の `agent-runs.test.mjs` と main の `*.pipeline.spec.ts`、3 OS の lock と `File::try_lock`（同期フォルダを含む）、`napi:build` の d.ts 再生成、実 main の書込み IPC の往復、共有の読み core の Mastra parity は CI で確認する。手元の旧い `.node` は証拠に使わず、pipeline spec の `.node` の path は部品から組み立てる。AI 指示変更の全 suite は hosted の `canonical-ci.yml`。Full と merge 前の 36 時間以内の nightly `ci.yml` の成功確認は実装 PR 側で扱う。手元の実装検証は対象 crate 全件と clippy を含む。
  - 旗を開けた renderer→main の実通しは、CI と試験用の seam で補う案。`narrativeMaintenanceCiSeam` の前例を参照し、旗の同時反転の静的試験と整合させる。kill → 再起動後の帯、実機での heartbeat と実 provider は実機側の確認項目。再開前後の文脈の大きさは mock provider で決定的に測り、Anthropic 実測は別に確認する。
  - 未測定：大きい checkpoint の JS→serde_json 変換と IPC 遅延、全体上書きの書込み量と WAL の伸び、書込み時計の bump による NIR-1 再検証（DR-CP4-V-6）への影響。電源断で最後の checkpoint と台帳が一緒に失われうる点は推測。provider ごとの署名の必須性、台帳上限超過時の capability の扱いは未確認。
  - 本文書の合格条件：利用者の回答を原文と照合し、設計への反映と旗の前に別に伺う点を記録し、§4 の表を同期する。

- **PR 5 の実装中の決定（2026-12-04）**：
  - **他 owner の `finalizing` の読み（統合の決定）。** 設計第 2 版 §3 の N-2 のとおり、停止の保存が未完の回を流し直すために、他 owner の `finalizing` でも、owner の lock が取れて活動の下限（問 77-2 の 30 分、同じ値）を過ぎた場合に限り、main が**停止の保存に要る起点の発言だけ**を読む。actor は main のまま、受信先・保存範囲は変えない。5-1a では拒んでいた（実装では専用の読みにする。範囲を広げない）。
  - **暫定の上限（統合の了解。旗の前に実測して確定し、統合へ提示する。窓 1M の byte 換算は実測前の推測）。** checkpoint の Native の天井 8 MiB（digest は非空・256 byte 以内）、main の導出上限 `min(8 MiB, ceil(9 × tokenBudget) + 256 KiB)`、台帳 512 件・1 件の引数 256 KiB（全文を残す引数にだけ掛ける。DR-A3-35）・合計 2 MiB、質問の回答 64 KiB、作者の発言 256 KiB、`agent_run_checkpoint` の 1 要求 1 MiB（通信は後続）。`start` の同じ回の入力は、ID 512 文字、mention の各配列 256 件、commandInstruction 64 KiB、要求全体 1 MiB、limits の受け入れ天井 10,000,000／512／64。超えた入力は切り詰めず、記録しない（生成と保存は続く）。起点（発言の全文）が上限を超えた回は、起点と段ごとの計数を控えず、再開の対象にしない。
  - **5-1e（W0）の技術判断。** 有効な route は作者の発言と同じ回の入力（`w0`）の無い開始を `unrecorded` にする。最初の注入の設定資料の ID・版は W0 に含めず、露出の記録（5-3d）で扱う。W0 は `chat_agent_main` の最初の送信の前に置く（履歴の要約の送信は従来どおり先行する）。終端した Run の再通知と、期限を過ぎて開始がまだ実行中の operation の再通知は `recorded` を返さない。開始の結果が分からないまま手動停止した回は `finalizing(author_stop)` → 保存 → `finalized` とし、保存せずに終わる回は checkpoint を消す終端を送らない（放棄の語は 5-1h の `abandoned` で扱う）。
  - **5-1f main の設計からの変更（安全側。統合へ事前に連絡。#1407）。** 設計は破損した checkpoint の保存範囲を none（残せるものが無い）としていたが、台帳だけの破損や起点 ID の不一致では作者の発言が残っているのに破棄してしまう。そこで、本文がありうるのに起点を確かめられない行は、content と close を `unavailable` にして何も破棄しない。none は本文が無いと確定した行（step 0、写しから戻した行）だけにする。限界：起点だけを読む経路を足すまで、その行は破棄できない。
  - **5-1g 編集再送・作者の発言の削除（統合了承、g2r 案 1）。** `agent_run_close_after_preserve` に任意の `historyCutMessageId` を足す。main が既存の呼出元・workspace・project・会話・Run の版と `interrupted` の `next: "discard"` を照合し、対象が同じ会話の user 行で起点と同じか以前だと Native が証明した場合に、保存せず既存の破棄で閉じる。保存の流し直しや回収を待つ回は対象外。
    - IPC は対象 ID だけを受ける。既存の Native 読みは、保存済みの起点には会話行、未保存の起点には main が Run に照合した checkpoint の時刻を使う。会話の `createdAt` 順で比較し、別 ID で同時刻など前後が確定しないときは拒む。追加の応答は真偽だけ。
    - 通常の close は既存の保存確認を通る。どちらも recorder が Run ごとに直列化し、切替・受付・期限を検査する。終端の確定は既存 Native の版照合と応答に従い、進行中の終端書込みは切替が待つ。
    - 履歴削除は後続の画面側で、close が確定してから行う。削除に失敗すると会話行が残り、Run とそこにだけあった未保存の本文は破棄済みになる。
  - **W1 との整合（#1407 の取込み）。** 応答の後の phase（`batch`／`terminal`）は正しい checkpoint として受け付ける。第 2 段では再開できず（理由は中断の理由）、作者の発言は残せる。
  - **5-2b で扱う点。** checkpoint の書込みと「再開できない」の印の書込みの両方が失敗した場合だけ、古い checkpoint が再開の候補に見える。claim の判定で応答の有無を確かめ直す。
  - **5-2b のライセンス（統合了承）。** 5-2c の renderer は通常の送信と同じ `isRestrictedLicenseState` を入口で使う。main は Native の `licensingEnabled` が真かつ確定状態が `trial_expired` または `revoked` の場合に `license_restricted` で拒む。通常の送信と同様、main には `license_stale` の確定判定がない。この限界を PR 本文にも記載する。Native の状態 DTO は現行の欄を使う。
  - **5-2b の引き渡し確認（統合了承）。** internal の `agent_run_notify` に語だけの `resume_ack` を足す。既存の sender・窓・workspace・project・operation の照合を通し、main で引数を再検証する。claim と同じ sender／operation の列で処理する。main は claim 後、暫定 15 秒までに確認できなければ同じ Run を `renderer_lost` で中断し、checkpoint を保持する。確認前は応答や保存の確定を受け付けず、中断は受け付ける。確認後の生存は既存の heartbeat が扱う。
  - **5-2b の判定と回収。** 送信先や model の変更は既存の `endpoint_changed` に写す。応答または pending の証拠があれば第 2 段の再開を拒む。第 2 段の束には照合済みの起点と turn の引数だけを返す。claim 後も版・owner・checkpoint の step と digest および応答の証拠を再照合する。判定の反転、期限超過、受付停止、sender 喪失は、同じ版を照合して中断で戻す。切替と終了は recorder の claim と後始末を待ち、中断を確認できなかった回を再照合する。切替の待ち上限で再開が未確定なら、元の workspace を開いたまま切替を拒む。確認のタイマーを含む採用後の処理は新しい operation に束縛する。
  - **5-2c の再開（第 2 段、画面接続前）。** claim の前に `isWriteRestrictedByLicense()` を確認する。起点を受け取ったら `resume_ack` を文脈準備と送信より先に出し、`recorded` を確認する。`start` は送らない。文脈には起点より前の会話行だけを使い、会話の要約と時刻を絞れない別会話の検索を除く。引き渡し後の作者 Stop は通常の回と同じ `author_stop` で、途中の応答を保存して終える。切替・権限喪失は checkpoint を残して中断する。actor、接続先、保存範囲、tool 認可は確認済みの §5.1 の範囲に従う。
  - **旗の前に扱いを確定する点（制限プロファイル）。** 制限中は `chat_messages`（台帳の read-open）への書込みが拒まれるので、依頼文が未保存の中断の回は「保存してから終端」ができず、回は残る（何も失わない）。通常のチャット保存と同じ制限で、制限を有効にする画面も記録の旗も閉じている。扱いは旗の前に確定する（統合に報告済み）。
  - **5-3a の途中経過の受付（W2〜W4。技術判断）。** 本文を受ける `agent_run_checkpoint` を足す。内部通信の一覧は確認済み（問 77-1）で、5-1d の 4 本と同じ internal とし、own-data-read には足さない。(sender, operationId) と workspace・project の照合は `agent_run_notify` と同じ。保存する内容は DR-A3-4 の checkpoint の中身（tool の結果の本文と summary、計数、未解決の質問）の範囲で、拡大しない。上限は DR-A3-31 の暫定値のまま。
    - 受けるのは差分だけ（tool の結果 1 件、計数、質問）。起点・turn・limits・応答の text と thinking は renderer から受けない。
    - main は直近の応答の tool_use の ID と照合する。同じ内容の再送は何もしない。内容の違う再送、照合できない ID、計数の減少は書けなかった扱いにする。
    - W1 と同じ列で直列化する。書けなかった時は生成を止めず `mark_not_resumable(checkpoint_write_failed)` だけを呼ぶ。取消・切替・終端は書けなかったに数えない。
  - **5-3a の chat IR との交差（技術判断。狭める向き。統合は異論なし）。** 台帳の tool 名が `search_events` の結果は、本文を保存せず「保存していない」という印だけを残す。chat IR の「tool の結果の本文は残さない」（2026-11-09 の確認 (c)）に合わせる。`search_events` は basis を持たず、再開では必ず外す結果なので、失うものはない。承認済みの要約と quote を tool の結果に載せる経路は `search_events` だけ（`selectChatAgentIr` の呼び手は main agent の executor の 1 か所で、sub-agent は IR の権限を持たない）。model 自身の応答や tool の引数に引用が混じる場合は、会話の通常の保存と同じ扱いで、この項の対象外。件数だけの summary は残す。
  - **5-3a の併合の細部（技術判断）。**
    - 書かなかった場合は `unrecorded` を返し、再開不可の印は付けない。静止中、引き渡し確認の前、対象の Run が無い・project が違う・終端、checkpoint が無い、workspace の不一致が当たる。`recorded` は「受けて処理した」で、書けなかった場合を含む（W1 と同じく生成を止めない）。
    - tool の名前は main が W1 で受けた応答から引き、renderer の申告は使わない。台帳に追記できなかった回はすでに再開不可なので、DR-A3-4 の「tool_call_id が台帳にあることを確かめる」はこの照合で満たす。同じ応答に同じ ID が複数ある場合と名前が空の場合は、結び先が決まらないので書けなかった扱いにする。
    - 計数は減少を拒むほか、main が記録した応答の tool_use の数を下限にする（`ask_user` はその数、それ以外は残り。agent loop は拒んだ呼出しも数える）。
    - 本文を残さない結果の再送を照合する値は main のメモリだけに持ち、保存しない。
    - claim の前の突合せ（`ledgerCoveredByCheckpoint`。呼び手はまだ無い）は、最後以外の応答の tool_use がすべて結果を持つことも要求する。届かなかった切れ目、大きすぎて拒んだ切れ目、順序違いを、再開の前に閉じる。
    - Native の書込みの失敗は、W1 と同じく `runId` とコードだけを記録する。
    - **限界（旗を開ける前に扱いを確かめる）。** 受付の欄は tool の結果・計数・質問だけである。DR-A3-4 の中身のうち citations、toolCallRecords、画面の累積本文、parentAuditExecutionId、token の drift は欄が無く、chat IR の usedIds と設定の提案（settingProposal）も同じ。このままだと再開後の最終保存で中断前の分が落ちる。欄を足すか落とすかは 5-3b で呼び手を書く時に決める。DR-A3-4 の列挙に無いものを保存する場合は保存範囲の拡大になるので、利用者に伺う。
    - **後の PR の合格条件。**
      - 5-3e：計数の下限は counters の切れ目が届いた時にしか評価しない。claim の時に、結果がそろった応答の tool_use の合計が `totalCalls + userQuestionCalls` 以下であることを確かめる（届かないまま再開すると上限が緩む）。
      - 第 3 段の adopt：checkpoint と step に加えて、台帳から tool の名前と計数の下限を作り直す。無いと、再開後の切れ目がすべて「書けなかった」になる。
      - 5-3g：質問を持つ checkpoint は、今の分類では進んだ回と同じ `not_resumable`（依頼文だけの破棄）になる。再表示する時に分類と帯を変える。
  - **5-3b の 1 本目：agent loop の通知と再開の入口（技術判断。呼び手はまだ無く、旗は閉じたまま）。** 起動時の JS の余りに合わせ、loop の本体は先に起動時の読み込みから外した（#1457）。
    - `onCheckpoint` は待たず、投げても生成を止めない。tool の結果は 1 件ごと（宣言していない tool を拒んだ分を含み、中断で捨てた分は出さない）で、本文は provider へ渡す文字列と同じ。計数は上限の判定の後に出し、終端の応答の後には出さない。`research`・`uiOperations`・`ir` は呼び手が足す（2 本目）。
    - `resume` の途中の batch は、結果のある tool を実行も計数もせず、保存した本文を同じ位置に置く。残りの tool だけを実行し、capability は付けない（保存していない）。画面への本文の通知は繰り返さない。
    - 組み直し（`agentLoopResume.ts` の `rebuildAgentLoopResume`）の上限は保存値と今の値の小さい方。応答待ちの回で今の上限に達していれば、制御の文を足して tool を実行させない。
    - **限界（旗の前に扱いを確かめる）。** 途中の batch の応答の `tokensIn`・`tokensOut`・`cost` は、保存した計数（前の batch の終わり）に入らない。citations は空、undoId と設定の提案は戻らない。
    - **後の PR の合格条件。** 結果の無い tool は再開で実行される。実行したが結果が届かなかった書込みを二度実行しないことは、claim の前の台帳との突合せ（`ledgerCoveredByCheckpoint`）で閉じてから `resume` を呼ぶ（5-3e）。
  - **5-3d の分け方と判定の入力（技術判断。2026-12-05、記録の旗は閉じたまま）。**
    - 4 本に分ける。(1) main と wire の受け口と分類表、(2) 注入の記録、(3) core の 5 tool の basis、(4) Codex の内容を直接返す tool の露出。適用 Phase の ID を可視性の判定が返す追加は、最初に使う本に含める。
    - 記録がそろっているかは main が導く。renderer の「そろっている」という申告は受けず、欠けている側の印だけを受ける。tool 名の分類表に当て、Codex の内容を返す tool の結果に露出の欄が無い回と、表に無い tool を呼んだ回は、判定できない（続けられない）。legacy の tool 定義の全件が表に載ることを静的試験で固定する。
    - 注入は `start`（W0）に足さず、最初の送信の前の独立した切れ目にする。同じ回の中では注入は組み直されないが、続けた回は `start` を送らずに文脈を組み直すため。届くまでは判定できない扱いにする。
    - 保存するのは、basis は DR-A3-4 の範囲（読んだ source の種類・ID・版。今の core は版だけを出すので、内容の hash は受け口で受けない）、露出は項目 ID・版、適用 Phase の ID・版、基本設定を解除していたか、経路（Q6）まで。出力に項目が現れない寄与（タグの件数に数えた項目）と、送らなかった注入の候補は保存しない。タグの名前と件数は項目の内容に数えない。
    - **未対応（その回は続けられない）。** Chronicle の読み取り 4 tool、Codex の作成・更新の応答、`run_research`、`search_codex`。版や適用 Phase を確かめられないため（`search_codex` は意味検索の候補が索引の側の名前を優先し、その版を返さない。よく使う tool なので影響が大きい）。旗の前の「見える制限」の一覧に載せる。
    - **「返さない」の条件。** `search_events` は原稿由来 IR の旗が閉じている間だけ（試験で結ぶ）。
    - **件数と byte の上限を超える時（3・4 本目の合格条件）。** 送り手は欄だけを落として結果は送る。basis の無い結果は 5-3e で外れ、露出の欄の無い結果は「判定できない」側になる。
    - **応答前の中断の続き。** 注入の記録は、W0 との照合から外し、引き継がない。応答前の回には注入から派生した内容が残らず、続けた回は文脈を組み直して自分の記録を送るため。
    - **限界。** 起点より前の会話行に含まれる内容は露出に数えない。再開が送るのは起点より前の行だけで、要約と別会話の検索は除く（5-2c）ので、通常の次の送信より多くは送らない。後から隠した項目が過去の返答で送られ続ける既知の件（問 100）と同じ扱いにし、旗の前の一覧に載せる。
    - **5-3e の前提。** 応答の後の回を続ける時は、記録の和集合だけでは「続けた回の注入がまだ届いていない」を表せない。claim で main だけが立てる印を足してから判定する。注入の欄が無い回は「判定できない」側にする。本文が保存された回は `assistantMessageComplete` で claim の前に止まる。
  - **5-3d の 2 本目の前半：注入の収集（技術判断。2026-12-06、記録の旗は閉じたまま。保存はまだしない）。**
    - 保存の範囲は確認済み（問 107、2026-12-05、contracts `567a20504`、回答「足す」）：tool で読んだ項目の ID・版、公開 Phase が非公開の基本設定を解除して渡ったか、記録できなかった受け渡しがあったか。本文と名前は保存しない。注入の項目の ID・版は問 77-3(2) と Q6。
    - 送信文字列を作る処理は変えない。composition が最後の描画の入力と結果を控え、記録の旗が開いている時だけ、組み立ての後に遅延 module が `{ items, unrecorded }` を決める。取得の側は ID と真偽だけを渡す（文字位置を追う形は、起動時 JS の上限を超えるので採らなかった）。
    - `BuildSystemPromptInput` の全部の欄を型で分類する。欄が増えると型の検査が落ちる。
    - 層の単位で判断し、迷う時は `unrecorded` に倒す。items に数えるのは、採択された L4 の項目と予算を通った子孫、focus の項目、切り詰められていない L3 の Codex のタブ。送らなかった候補は保存しない。
    - **この本では `unrecorded`（その回は続けられない）。** POV、semantic link、詳細の参照名、relation と相互言及、保留ビートの POV、Map の辺の端点名、年表の人物、切り詰められた層の項目。**見える制限**：POV の名前か年表が文脈に入る場面の会話は、後の本で直すまで続けられない。直すのは POV と年表から。
    - 注入の項目の版は、判定が結果を外す判断には使わない（外すのは tool の結果だけで、注入は非公開と hidden の Phase を見る）。詳細値の独立の版は要らない。解除の定義は可視性の判定と同じ 1 か所（`releasedCodexResolution`）。適用 Phase の ID を可視性の判定の戻り値に足すのは、tool の側の本で行う。
    - 起動時 JS の増分は gzip +69（基点 1,235,696 → 1,235,765、上限 1,236,703）。
  - **5-3d の 2 本目の後半：注入の記録の送り（技術判断。2026-12-06、記録の旗は閉じたまま）。**
    - 送るのは、通常の送信の agent loop が文脈の準備で得た `{ items, unrecorded }` を、`injection` の切れ目 1 件にしたもの。保存の範囲は問 107 のままで、新しい内部通信は足さない。
    - 最初の `start()` が解決した時に、既存の `checkpoint()` で列に積む。最初の応答の送信は待たせない。
    - **値が無い回は何も送らない。** 空の記録を作らない。収集して 1 件も無かった回（`items` が空、`unrecorded` が偽）は送る（「記録でき、何も渡らなかった」を表す）。
    - 注入の欄が無い回は 5-3e で「判定できない」側になる（上の 5-3e の前提）ので、送れなかった時の追加の処理は持たない。
  - **5-3d の 3 本目：読み取り 5 tool の版（技術判断。2026-12-06、記録の旗は閉じたまま）。**
    - 対象は `list_chapters`・`get_chapter_summaries`・`get_scene`・`search_scenes`・`get_codex_entry`（core が版を返せるもの）。保存するのは DR-A3-4 の basis（読んだ source の種類・ID・版）だけで、内容の hash と名前は足さない。AI に返す内容は変えない。
    - 版を求めるのは、記録の旗が開いている時の主の agent loop だけ。research の sub-agent、Context Creator、harness は求めない。
    - **`get_scene`。** 画面の経路は今まで版を返さない（本文を、書込み待ちの後の別の読みで取るため）。本文の口に、書込みを待ってから題名・本文・版を同じ行から 1 回で読む method を足す。版を後から別に読むと、古い本文に新しい版が付くため。版を求めない時の読みと、main（Mastra）の経路は変えない。
    - **版は内容より新しくならない。** 一覧・要約・検索は版と内容が同じ行。`get_codex_entry` は項目の行を内容の解決より先に読むので、間に書き換わると版が古い側になり、再開で外れる。
    - **上限を超える時。** 送り手は、要求が通らなければ basis の欄だけを落として送り直す。main も、記録全体の byte 上限を超える時は、その結果の basis の欄だけを落として書く。落とした結果は 5-3e で外れる。
    - **版を持たない結果（再開では外れる）。** 「注入済み」の stub、project が無い・見つからない・0 件の結果、5 tool 以外の結果。stub は版を持たないので作らない。DR-A3-4 の「stub はその項目を basis に持つ」より狭いが、stub は内容を返さないので、外れて失うものは無い。4 本目では、stub は Codex の内容を返さないので空の露出を送る（露出の欄が無いと回が「判定できない」になる）。
    - **限界。** Phase の内容の変化は版の 4 種に入らず、露出（4 本目）で見る。版の欄の分だけ記録は大きくなるので、旗の前の上限の実測に含める。owner と待ちは 5-3b の送りのままで、新しい経路は無い。
  - **5-3d の 4 本目：Codex の内容を返す tool の露出（技術判断。2026-12-06、記録の旗は閉じたまま）。**
    - 対象は分類表の `codex` の 4 tool（`list_codex_by_type`・`get_codex_entry`・`search_codex_by_tags`・`find_related_entries`）。版と同じく、記録の旗が開いている時の主の agent loop だけが求める。AI に返す内容は変えない。
    - 保存するのは Q6 の範囲（項目の ID・版、適用 Phase の ID・版、非公開の基本設定を Phase が解除していたか）だけ。名前と本文は足さない。
    - **数える項目は、道具が可視性を調べて出力に使った項目。** 一覧は残った行。`get_codex_entry` は項目、残った子、返した参照の欄の参照先（参照先が非公開なら道具は欄ごと消すため）。`find_related_entries` は残った行と元の項目（元の項目が非公開なら道具は「見つからない」を返すため）。いずれも問 107 の「道具で読んだ項目の ID・版」。非公開で落とした項目と、タグの件数に数えただけの項目は数えない。
    - **適用 Phase は、解除された項目だけに付ける。** 解除された項目は、解除の判定で適用した Phase の全件。解除でない項目が返すのは基本設定の文だけなので空にする（公開の基本設定を読んだ後に Phase だけが hidden になった回は続けられる、という上の扱いに合わせる）。
    - **版は内容より新しくならない。** 項目の版は、その tool がその項目の行を最初に読んだ時の版。Phase の版は、解除の判定に使った同じ読みの版。
    - **切り詰めない。** 同じ項目は 1 件にまとめる。項目か Phase の件数が上限を超える時は、途中で打ち切らず欄ごと落とす（打ち切ると、後で非公開になったものを判定が見落とす）。
    - **空の露出。** 4 tool の error でない結果は、露出の欄を必ず持つ。0 件・見つからない・「注入済み」の stub は空にする。error、project が無い、版が読めない行がある結果は欄を持たない。欄の無い error の結果を持つ回をどう扱うかは 5-3e で決める。
    - **上限を超える時。** 送り手も main も、先に basis の欄を落とし、それでも超える時に露出の欄も落とす。basis が無い結果はその結果が外れるだけだが、露出の欄が無いと回が判定できなくなるため。結果の本文は残す。
    - **代償。** 参照先や元の項目の版が上がっただけでも、その結果は再開で外れる。owner と待ちは 5-3b の送りのままで、新しい経路は無い。
    - **求める引数（実装の確認で直した点）。** Mastra の durable run も版のために `includeSourceBasis` を真で渡す（`agentRuntime.ts` の `onSourceBasis`）ので、露出を同じ引数で求めると、記録の旗が閉じていても Mastra で露出の計算が走る。露出は executor の 3 つ目の引数 `includeExposure` で求め、renderer の主の loop だけが真にする。**残る制限：Mastra の経路は露出を記録しない**（binding が欄を写さず、Mastra 側の「注入済み」の応答にも欄が無い）。Mastra で記録する本（A3 の②Mastra）で、同じ欄を写す形を決める。
  - **5-4a：profile の制限の有効化で記録の回を中断する（技術判断。2026-12-06、旗は閉じたまま、呼び手は組み立ての本まで置かない）。**
    - **経緯。** profile の制限の有効化（`profileEgress` の stage 2〜3）で `profile_switched` の語を出す呼び手が製品に無い。語は `AGENT_RUN_INTERRUPT_REASONS` にあるが、中断の呼び手は `shutdown`（`app_shutdown`）・`watchSender`（`renderer_lost`）・切替の lease（`workspace_switched`）だけ。SessionTasks の指摘（12-06）：承認の待ちは `interruptAll` が先頭で解くので、呼ばれないと待ちが解けず回も中断にならない。
    - **形：記録の組み立て（`createAgentRunRecording`）に `interruptForProfile()` を足す。** egress の参加者（`registerMainEgressParticipant`）の `quiesce` と `forceStop` の両方へ、組み立ての本が同じ関数を渡す。参加者は stage 3 で他の参加者（Mastra・CLI・Codex・Vivliostyle）と並列に実行され、1 つの失敗・時間切れが他を止めないため、「transport の停止の確認が失敗・時間切れでも `interruptAll` が呼ばれる」を満たす。`quiesce` は stage 3 の上限（`participantBoundMs`）の内側で終わる必要があるので、`shutdown` と同じ上限（暫定 5 秒。`shutdownDeadlineMs`）で待つ。
    - **振る舞い。** 旗が閉じている（`isEnabled()` が偽）なら Native を呼ばず終わる。開いていれば `recorder.interruptAll("profile_switched")` を呼ぶ（承認の待ちは `interruptAll` が先頭で解く）。**reject しない**：記録は外へ送る経路ではないので、記録の失敗・時間切れで profile の有効化を fail closed にしない（`shutdown` と同じ）。時間切れ・未確定・例外は符号だけを log（`AGENT_RUN_PROFILE_INTERRUPT_TIMEOUT`・`_UNSETTLED`・`_FAILED`。ID・件数・error 文は出さない）。同時の呼びと `forceStop` の再呼びは同じ結果を返す（冪等）。**メモ化が process の寿命で正しい根拠**：制限の有効化は 1 process で最大 1 回。`profileEgress.ts` の `activationStarted` は一度立てると戻す代入が無く、2 回目は `PROFILE_ACTIVATION_REFUSED` で断られる（`activationStarted` の代入は、有効化の stage 2 で `true` にする 1 か所だけ。入口の 2 か所の判定がそれを見る）。失敗して `unavailable` になっても再試行しない。同じ有効化の中の `quiesce` と、上限超過後の `forceStop`（pending の参加者だけ）が同じ呼びを共有する。
    - **`interruptForSwitch` を使わない理由。** `interruptForSwitch` は新しい受付を止めて（quiesce）から中断するが、切替の lease と `resume` で受付を戻す前提の道具。profile の有効化には戻す操作が無く（成功しても失敗しても元の状態には戻らない）、`agent_run_notify` は INTERNAL_COMMANDS で制限中も通る。受付を止めると、その後の `start` が `AGENT_RUN_QUIESCING` で断られるが、制限中は送信が断られるので止める利得が無い。`interruptAll` は受付済みの回だけを中断する。制限の後に始まった回は、送信が断られて loop が `provider_error` などで閉じる通常の経路に乗る。
    - **残る制限。** 有効化が途中で失敗しても（stage 2〜3 の失敗で fail closed）、中断された回は戻らない（再開は新しい操作）。制限が続く間、中断した回を再開しても送信は断られる。組み立ての本（index.ts への登録）が入るまで、この関数に製品の呼び手は無い。workspace の切替の最中（quiescing）は `interruptAll` が `AGENT_RUN_QUIESCING` で断られ、`_FAILED` の符号が出る（切替が同じ回を `workspace_switched` で中断するので、回は残らない）。
    - **合格条件。** 旗が閉じた間は Native の呼出し 0 回。開いた間は中断の語が `profile_switched` で、承認の待ちの口の `closeAll` が先に呼ばれる。同時の呼びと再呼びで中断は 1 回。上限超過（5 秒）・例外でも resolve し、log に ID・件数・error 文が無い。

### DR-A3-32 AI の道具の書き込みの `requestId` に、応答の `executionId` を加える（2026-12-08。統合の判断、旗の外の動きが変わる）

- 事実：`requestId` は `agent-tool:sha256(道具名\0作品\0toolCallId)` で、応答・会話・日を区別しなかった。提供元が同じ `toolCallId` を返し直すと、2 回目の違う内容の書き込みが `request id reused with different payload` で拒まれ、年表・伏線の作成で引数が全く同じ時は、書かずに前の結果を返し得た。公開版 v2.0.10 で鍵が付くのは作成 4 種だけだが、master では変更・削除の道具すべてに付いていた。実在の提供元が ID を繰り返すかは確かめていない（実測しない）。
- 決定：鍵は `agent-tool:sha256(道具名\0作品\0executionId\0toolCallId)`。ID の一意性を提供元に頼らない。値の出所は書き込みの許可の `executionId`（main は許可の発行の入力、画面は許可の欄、Mastra は保持した許可）。入力の組み立ては `electron/shared` の 1 関数を main と画面が使い、Rust の証跡の再計算（`commit_evidence.rs`）は同じ固定の試験の値で揃える。`executionId` が無い時に旧式の鍵へ戻す経路は作らない（許可の無い書き込みは main が拒む）。
- `executionId` は hash の入力にだけ使う。保存の種類・送り先は増えない（provenance には元から保存している）。
- 同じ応答の中の同じ `toolCallId` は、今までどおり同じ鍵になる。
- 同じ書き込みが 2 回走らないための引き継ぎ（実装の前に確認）：

| 経路                             | `executionId`                                                 | 確かめ方                                                                                      |
| -------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 通常の loop                      | 応答ごとの許可の値                                            | コード（`chatAgentSendToLLM.ts`、`agentLoop.ts`）                                             |
| 承認の許可の出し直し             | その道具を持つ応答の値（`getExecutionId`）                    | コード（`agentApprovalGate.ts`、`chatTurnStoreActions.ts`、`chatAgentResumeStoreActions.ts`） |
| 保存済みの応答の再開             | 保存した最後の応答の値                                        | 既存の試験（`chatAgentResumeBatch.test.ts`）                                                  |
| 結果が不明な書き込みの自動の再送 | 無い（許可は 1 回限り。ツリー適用は保持した鍵をそのまま使う） | コード（`ipc.ts`、`aiScaffold/applyPlan.ts`）                                                 |
| Mastra の書き込み                | model の呼び出しごとの許可の値                                | コード（`mastraTurnOwner.ts`）。durable の再実行は製品に無い（試験の fixture だけ）           |

- 以後の段（7b／5b など）で許可を出し直す時は、**保存した応答の `executionId` で発行する**。新しい ID で出すと、元の試行が書き込み済みでも鍵が変わる。
- モデルが新しい応答で同じ書き込みを出し直した場合は、別の書き込みになる。ID が毎回変わる提供元では、今までもそうだった。
- 更新の境目：公開版 v2.0.10 は作成 4 種の鍵をメモリにだけ持ち（保存して再送する経路は無い）、台帳も無い。再起動をまたぐ再試行は無いので、旧式の鍵との互換の読みは置かない。開発中に記録の旗を開けて旧式で書いた台帳は、証跡の照合の対象外（証跡の読みに製品の呼び手は無い）。
- **証跡の読みに呼び手を足す段への条件**（独立点検の指摘）：旧式で書いた台帳の行を照会すると、保持期間内では `Unknown` ではなく「見つからない」が返り得る。「見つからない」を再実行してよいと読む呼び手を足す前に、旧式の行の扱いを決める。

- **Mastra の経路を開ける前の必須**（2026-12-08、載せ替え後の点検の指摘。コードの読みで、再現はしていない）：Mastra の経路は、道具の記録と結果の受け取りを同じ turn の `toolCallId` だけで重複排除する（`mastraTurnOwner.ts`）。別の応答が同じ `toolCallId` で違う書き込みをすると、書き込みは成功するのに、2 件目の記録と `undoId` が会話に残らず、取り消しの案内が出ない（この直しの前は、2 件目の書き込み自体が拒まれていた）。Mastra の経路の gate は配布版では開かないので、この直しでは変えない。開ける前に、記録の鍵に応答の区別を加える。画面側の loop は呼び出しごとに記録を足すので当てはまらない。

### DR-A3-33 Mastra の未終了の回を残して応答する（2026-12-24、統合の決定）

- `conversation_busy` だけでは、別の窓で動く回と、前の起動から残った回を区別できない。main は実行中の会話、返却後の保存、記録器の処理中の回を先に除き、Native の未終了の行を作品・会話・回・版と所有者で照合する。現在の所有者の実行中・保存中、照合不能は送らない。中断の受領後にも記録器に残る行は、同じ版で駆動が終わったことを確かめる。回収の下限（30 分）は変えない。
- 残り・中断の場合だけ、記憶を使う予定でも、画面から受けた今回の履歴で返答する。古い回に別の回の記憶・道具の結果を混ぜないため、記憶とその読書き、作品の書換え、計画の更新は渡さない。監査・利用の記録と送信前の方針確認は通常どおり。記憶の開始に失敗した他の理由からは送らない。
- Mastra の中断がある会話への追記（送信・続行）では、従来の送信前の破棄確認に代えて、元の回と帯を残す。この時は Mastra の受付が成立しない場合にも通常の道具を渡す旧経路へ移らない。明示の破棄や履歴を変える操作は確認を経る。破棄後は新しい回で通常の開始を試みる。画面には内部の失敗符号をそのまま出さない。

### DR-A3-34 Mastra の破棄は段の復元ではなく回の起点で照合する（2026-12-24、統合の決定）

- Mastra は段を保存しても再開不可。従来は段が進むと、破棄にも再開用の控えが要求され、Native がそれを返さないため破棄できなかった。既存の `agentRunReadResumeState` に限り、中断した Mastra の行の `originOnly`（経路・作品・会話・ターン・両発言の ID）を回 ID・版・状態・所有の情報とともに返す。段・台帳・記憶・道具の引数・依頼文は返さない。新しい口・表・権限を設けない。
- main は概要との一致を確かめる。途中の控えが壊れていても起点を照合できれば、発言を追加せず破棄できる。起点を確かめられない時は閉じず、読みと応答の判定は切り離す。画面に足すのは中断の起点の種類 `originRoute: "mastra"` だけ。再開や旧経路の依頼文保全には使わない。

### DR-A3-35 台帳に全文を残す道具と記憶を使わない回（2026-12-31、統合の決定）

2026-12-31 12:40 の 2 つの決定。

1. **Mastra の回で引数の全文を残すのは、承認の対象の 3 道具だけ**（`delete_event`・`remove_event_relation`・`apply_ai_tree_plan`。`MASTRA_APPROVAL_TOOLS`）。台帳には応答に含まれる全道具を実行の前に記録するが、ほかの道具は名前・呼び出し ID・引数の照合用の値などだけで、`canonicalArgs` は null。1 件の引数の 256 KiB の上限は、全文を残す引数にだけ掛ける（Native が検査する）。合計と件数の上限は変えない。従来の経路は変えず、全道具の引数を残す。
2. **記憶を使わない Mastra の回は、控えを残さない**（記憶の持ち主が無い回と、作品の記憶の設定が 3 つとも off の回）。上の 3 道具も台帳の引数は null で、段の控えも残さない（[DR-MP9-9](mastra-mp9-decisions.md#dr-mp9-9)）。
   - 承認待ちの行が持つ対象の ID は、押した承認が読んだ時の対象に効くことを照合する最小の値で、続きから再開するための控えではない。
   - 回が終端になると、`CLEAR_TERMINAL_INTERACTIONS_SQL` がその回の全ての行の `request`・`resolution`・`target_basis` を空にする。
3. **同じ起動で閉じた作業場の、引数の全文が無い承認待ちは、次の起動まで残る**（統合の決定。コードは変えない）。
   - 次の起動の回収が、その行を閉じて中身を空にする（`request`・`resolution` は空文字、`target_basis` は NULL）。
   - この起動で作った owner の id の集合（`electron/native/grimodex-node/src/agent_runs.rs` の `PROCESS_OWNER_IDS`）に入った id は外さない。同じ起動の中で閉じた作業場の行は、開き直しても次の起動まで残る。
   - 行が残っても、回は生きていると扱わない。回収で中断になり、開き直した作業場では `ownedByCaller` が false になる。試験は `electron/native/grimodex-node/test/agent-runs.test.mjs` の「an approval opened in this process survives workspace switches until the next process」（1620 行）と、`src-tauri/crates/grimodex-db/src/agent_runs_schema_tests/approval_recovery.rs` の `同じ起動で中断した回の承認待ちは次の起動まで残る`（359 行）。
   - owner の取得が途中で失敗した id は、どの行にも書かれない。`WorkspaceOwner::acquire` は id を集合へ入れた後で `try_lock_owner(path, &id)?` を呼び、失敗はそこで返る（`electron/native/grimodex-node/src/agent_runs.rs` の 58〜63 行）。id を持つ `WorkspaceOwner` は lock の後にしか作られず（64 行）、行の owner はその `id` から書く。`try_lock_owner` は lock の file だけを開き、DB に触れない（`src-tauri/crates/grimodex-db/src/agent_runs.rs` の 2792 行）。失敗した id は集合に残るが、どの行にも無いので回収の対象に現れない。この点はコードの読みによる（専用の試験は無い）。

4. **起点の発言が Native の上限（256 KiB、UTF-8 の byte 数）を超える回**は、起点と段ごとの計数を `checkpoint` に入れず、再開の対象にしない（`checkpoint` に `format`・`origin`・`counts` が無い形の検査）。生成と段の控えは続ける。試験は `electron/main/mastraMemorySaveOrder.pipeline.spec.ts` の「起点の発言の大きさ」の表（「上限超えで道具を呼ばない」の行）。

**大きさで断った承認の呼び出しの印**。記憶を使う Mastra の回で、引数が 1 件の上限を超えて実行前に断った承認の呼び出しは、会話の道具の記録と記憶の部品の引数を `{"reason":"request_too_large","digest":"…"}` にする。`digest` は元の引数の照合値（正規形の SHA-256、小文字 hex 64 桁）。印として扱うのは、承認の 3 道具・失敗の状態・この鍵の形（キーはこの 2 つだけ）・照合値の形がそろう時だけ。監査の記録は応答の全文を残す。

- 想起：保存した結果の照合値が、断りの固定文（日英）の照合値と一致する時に、固定文へ戻す。
- 画面と会話の書き出し（ZIP の `chats/`）：引数を出さない。失敗の状態は、結果の文が断りの固定文であることで見る。

### DR-A3-36 未完了の回を破棄するかは作者が決める（統合の決定）

- 機械は持ち主の停止を判定しない。`running`・`waiting_user`・`waiting_approval` の回を破棄するかは作者が決める。最後の活動から **1,800 秒**の待ちは残す。`interrupted` の破棄は従来の入口で扱い、`finalizing` は対象にしない。
- 鍵は生きている持ち主の回を拒むために使う。同じプロセスで作った持ち主の回と、この PC で持ち主の鍵を取れない回は拒む。鍵のファイルがなければ作って取得し、取引が終わるまで保持する。
- 版と状態を照合して `discarded` にする。破棄後は、回の記録（検査点・手順・道具の記録・終端）への書込みを版と状態の照合で止める。会話の保存はこの照合の対象にしない。

## 4. owner／lifecycle の表（GDX-PRECHECK-001）

### DR-A3-33／34 の境界と終了

| 区間 | 所有者・再入・停止 | 終了の証拠と残るもの |
| --- | --- | --- |
| 送信・後続の道具 | main の turn owner が同じ会話の並走を拒む。開始待ち・照合は既存の切替・取消・読取期限に従い、失敗を旧経路へ再送しない | 各送信は監査開始後。送信自体の決着まで枠を保持し、返却・中断は既存の終端処理を使う。記憶なしの継続で元の行は閉じない |
| 継続の返却後 | 永続 Run は作らず、main が元の窓・発行済みの識別子・作品・会話・操作・応答を保持。保存待ちの会話を別窓にも渡さない | 元の窓の `finalizing` → `finalized` または `closed` で解放。窓の消滅・作業場の交替でも監視を解き、中断行は変更しない |
| 帯・確認・破棄 | 画面の選択と main の窓・workspace を再検証。既存の読取期限と回ごとの終了待ちを使い、確認後も行と版を読み直す | Native が同一回・同一版の中断を `discarded` にした応答が完了の証拠。競合・期限切れでは成功とせず次の照会で確認する |

### 5-3a の途中経過の受付

renderer は送り手に留まり、checkpoint の全体と step は main の記録器が持つ。renderer の申告は信頼境界の外にある。

| 区間       | 所有者と再入                                                                                     | 停止・待ち上限                                                         | 終了の証拠と再開時に残るもの                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 受付       | main が sender・窓・workspace・project・operation を照合する。旗が閉じていれば Native を呼ばない | 受付が閉じている間（切替・終了）は書かない                             | 応答は語だけ。失敗しても生成は止めない                                                                                 |
| 併合と書込 | W1 と同じ Run ごとの列で直列化する。step は記録器が採番する。同じ内容の再送は何もしない          | 切替・終了は列に積まれた書込みを待つ。取消・終端の後の書込みは数えない | Native の書込みの成功が証拠。書けなければ `checkpoint_write_failed` で再開不可にし、台帳と capability の判定は変えない |

### 5-3b の途中経過の送り

通常の送信の agent loop だけが送る。続ける経路（adopt した回）は 5-3e で組み直すまで送らない。Mastra engine の分岐も送らないので、5-3e はその回を続けられないものとして扱う（合格条件）。research の sub-agent、Context Creator、harness には渡さない。

| 区間   | 所有者と再入                                                                                               | 停止・待ち上限                                                                                                                                                                                  | 終了の証拠と再開時に残るもの                                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 送り   | 回ごとの notifier が持ち、start・終端と同じ会話の列に積んで 1 件ずつ送る。旗が閉じていれば送り手を作らない | start が recorded でない回と、終端の通知を呼んだ後は送らない。1 件の待ちには上限がある。終端の通知は列の後に続くので、詰まると送信は最大で未送の件数 × 上限だけ遅れる。呼び手が待つのは上限まで | main の応答は読み捨て、失敗と拒否は再送しない。renderer が消えれば未送の分は失われ、main の checkpoint は最後に受けた所のままになる |
| 送信前 | 次の応答の送信（`startAgentRun`）が列の中の切れ目を待つ                                                    | 上限を超えたら生成を進める。次の応答の記録より後に届いた切れ目は main が書かず、再開不可に倒れる。workspace の切替後に届いた分も main が書かない（5-3a の受付）                                 | 届かなかった切れ目は、main の併合と claim の前の突合せが続行を止める。突合せが台帳に載らない副作用も止められるかは 5-3e で確かめる  |

### 5-3d の注入の記録の送り

renderer は送り手で、申告は信頼境界の外にある。併合と保存は main の記録器が持つ（5-3a の受付）。

| 区間 | 所有者と再入                                                                                                               | 停止・待ち上限                                                                                                                                                                     | 終了の証拠と再開時に残るもの                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 控え | 回ごとの配線が、送信の文脈の準備で得た値を 1 つ持つ。旗が閉じているか、準備が値を返さなければ持たない                      | 回の終わりで捨てる                                                                                                                                                                 | 何も残らない                                                                                        |
| 送り | 最初の `start()` が解決した時に 1 回だけ、5-3b の送りと同じ会話の列に積む。同じ回の 2 回目以降の応答では積まない           | start が recorded でない回（時間切れを含む）、終端の通知の後、adopt した回、Mastra engine の分岐は送らない。最初の応答の送信は待たない。次の応答の送信は 5-3b の上限つきで列を待つ | main の応答は読み捨て、再送しない。renderer が消えれば届かず、checkpoint に注入の欄が無いままになる |
| 受付 | main の記録器が、ほかの切れ目と同じ列で和集合にする。応答の途中の batch は要らないので、応答の記録より後に届いても併合する | 実行中でない回には書かない。checkpoint の byte 上限を超えたら `checkpoint_write_failed` で再開不可にし、生成は続ける                                                               | Native の書込みの成功が証拠                                                                         |

### 承認の待ちを解く呼び出し（2026-12-06、記録の旗は閉じたまま）

Gate A2 の承認の待ちは、共通の main が memory に持つ（口は別の本。DR-A2W-10・12）。A3 の側は、停止と中断をその口へ届ける。口は省略できる依存で受け（`close`・`closeSender`・`closeAll`）、実体はここでは作らない。無ければ今と同じに動く。

- **経路の通知。** `finalizing` と `closed` を受け付けた時に、直列の列へ積む前に `close` を呼ぶ。列の先行が詰まって通知が期限切れになっても、待ちは解く。理由は語の解決の結果で決める：中断の語は `interrupted`、`author_stop`（`user_stop`）は `stopped`、ほかの終端の語は `finished`。受け付けない要求（呼び手の拒否、workspace の不一致、形の誤り、`finalizing` が受けない語＝行を保存しない語と中断の語）では呼ばない。
- **main 起点の中断。** 記録器の `interruptSender` は `closeSender`、`interruptAll` と切替・終了（`interruptForSwitch`、`beginSwitch`）は `closeAll` を、状態を変える前に呼ぶ。作業場所を替える命令（`open_workspace`・`restore_backup`・`restore_recovery_candidate`）はすべて `beginSwitch` を通る。`quiesceForProfileEgress` は CLI の子 process を止める経路で、記録の回は中断せず、待ちも解かない。
- **理由と保存の結果。** Native の `begin_finalizing` は承認待ちの回も受け、中断に読み替えない。経路が `interrupted` を返すのは、main が先に中断した回で、その時は main 起点の呼びが先に理由を決めている。記録器は、続けた回（受け付けの後も含む）の `closed` の `provider_error`・`timeout`・`context_window_exceeded` を中断に写し、`pending` の行は残る。口の理由は `finished` になる。今の画面は、この 3 語を loop が投げた時にだけ出し、承認の待ちは tool の実行の中なので、待ちの最中には出ない。**条件（承認を loop に入れる本）**：承認の口の失敗は tool の結果にし、待ちを残したまま回の失敗にしない。守れなければ、理由の決め方を見直す。
- **口へ届けない経路と理由。** 遅れて記録できた start を閉じる処理（画面へは記録できていないと返しており、記録した回を前提にする承認は開かない）。回収（前の process や切替で閉じた回で、memory の待ちは残っていない）。承認の期限切れ（交換が自分で待ちを終える。開いた回の枠は、後の通知で解く）。再開の受け付けの期限切れと、中断した回の破棄・置き換え（tool が走っていない）。
- **失敗。** 口の呼び出しが投げても、記録の側の状態の変更は続ける。
- **残り。** 口の実体も `createAgentRunRecording` の製品の呼び手も master に無い。**製品で組み立てる本（5-4b-2）で、同じ実体を `approvalRuns` に渡す**（渡さないと待ちは解けない）。型の互換は口の枝（`2ef463dac`）の一時の複製で 1 回確かめただけで、固定は配線の本。`closed` の終端の語を承認待ちの回に送った時に Native が受けるかは未試験。
- **上限。** 記録器の書込みの列に期限は持たない。取り消せない Native の書込みを期限で見切ると、確定したかが分からないまま状態が割れる。上限は、通知の期限、終了の 5 秒、切替の lease の側が持つ。

| 区間           | 所有者と再入                                                                                                          | 停止・待ち上限 | 終了の証拠と再開時に残るもの                                               |
| -------------- | --------------------------------------------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------- |
| 通知からの解除 | main の経路が、受け付けた呼び手の (sender, operation, project) で呼ぶ。同期で、何度呼んでも最初の理由が残る（口の側） | 待たない       | 口の失敗は握り、記録を続ける。承認の行は記録の側の規則で残るか取り消される |
| 中断からの解除 | main の記録器が sender か全体で呼ぶ                                                                                   | 待たない       | 同上。`pending` の行は中断では残り、再開の判定を通った回で出し直す         |

### 5-4a の profile の制限の有効化での中断（2026-12-06、記録の旗は閉じたまま、呼び手は 5-4b まで無い）

egress の参加者の `quiesce` と `forceStop` が、`createAgentRunRecording` の `interruptForProfile` を呼ぶ。

| 区間                       | 所有者と再入                                                                                                                                                                                                                                            | 停止・待ち上限                                                                                                                                          | 終了の証拠と再開時に残るもの                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 呼び出し                   | 記録の組み立てが 1 つだけ持ち、最初の呼びの結果を以後の呼びが共有する。制限の有効化は 1 process で最大 1 回（`profileEgress.ts` の `activationStarted`。代入は stage 2 の 1 か所）。参加者の登録は有効化の stage 2 で閉じるので、有効化の後の呼びは無い | 旗が閉じていれば何もしない。開いていれば 5 秒（`shutdownDeadlineMs`）で見切る。有効化の参加者の上限（既定 30 秒）の内側。見切っても有効化は失敗させない | 中断した回の Native の `interrupt_reason` が `profile_switched`（実 Native の pipeline spec で確認）。時間切れ・未確定・例外は符号の log だけ |
| 承認の待ち                 | 共通の main の待ち（`approvalRuns`）を、`interruptAll` が状態を変える前に `closeAll` で解く                                                                                                                                                             | 同じ 5 秒の内側                                                                                                                                         | 待ちは `interrupted` で解ける。口が無い（旗が閉じている）時は何もしない                                                                       |
| workspace の切替と重なる時 | 切替の受付停止中は `interruptAll` が `AGENT_RUN_QUIESCING` で断られる（`_FAILED` の符号を log）。切替の lease が同じ回を `workspace_switched` で中断する                                                                                                | 切替の lease の上限に従う                                                                                                                               | 回は `workspace_switched` で中断される。`profile_switched` の語は残らない（先に切替が決める）                                                 |
| 制限の後に始まる回         | 受付は止めない（`interruptForSwitch` を使わない）。制限中は provider への送信が gate に断られ、loop が閉じる通常の経路に乗る                                                                                                                            | gate の拒否に従う                                                                                                                                       | 記録は `provider_error` などで閉じる。`agent_run_notify` は INTERNAL_COMMANDS で制限中も通る                                                  |

### 5-4b-1 の信頼済み束縛の読み取り口（2026-12-06、記録の旗は閉じたまま、呼び手は 5-4b-2 まで無い）

`profileEgress` が既に持つ Ready の束縛を、main の記録の組み立て（5-4b-2）が同期で読む口を足す（`readTrustedWorkspaceBinding`）。renderer・IPC には出さない。信頼境界は広げない：口は gate の内部状態を読むだけで、新しい状態も新しい送信先も作らない。`workspaceMatches`（path の照合）と `switching.currentBindingToken` は 5-4b-2 で、この口から作る。

| 区間                      | 所有者と再入                                                                                                                                                                                                                                                       | 停止・待ち上限 | 終了の証拠と再開時に残るもの                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 読み取り                  | gate が既に持つ `workspaceId`・`lifecycleBindingToken`・`lastReadyWorkspaceBinding` を読むだけ。値は持たず書かない。同期で、再入しても同じ                                                                                                                         | 待たない       | Ready の信頼済み束縛か null。null は「受け付けない」側に倒れる                                                                                                                              |
| Ready でない間            | Transition・recovery-required・closed・restore が未証明の間は null。条件は重ねてある（recovery の target が無い・status が ready・activation が ready・最後の Ready の token と target が今と一致）。どれか 1 つが崩れても null で、単独の条件が落ちても試験は通る | —              | Safe Mode の target は復旧の命令のために制限側に残るが、記録は受け付けない（試験で固定。条件を全部外す変異で落ちることを確認）                                                              |
| Open の結果だけが届いた窓 | `observeWorkspaceOpenResult` が、結果の中で `workspace:opened` と `workspace:lifecycle-state` を同期で観測する。遅れて来る同じ通知は、束縛を変えない                                                                                                               | 待たない       | 結果の観測の直後から、gate が新しい target の caller を出すのと同時に、口も target と結果の token を返す（単体と実 Native の pipeline spec で、通知の前に固定）。通知が来ても値は変わらない |
| 切替の `before`           | 切替の受付時に読む token は、Native の `getWorkspaceLifecycleView().bindingToken` と同じ値域（実 Native と実 gate の pipeline spec で固定）                                                                                                                        | —              | 切替の分類（`classifyFromSnapshot`）は token の一致で intact か retired を決める。gate が追いつく前（null）に読むと retired に倒れ、回を戻さない                                            |
| path の正規化             | gate の `workspaceId` は renderer が `open_workspace` に渡した path（`ipc.ts` の `open_workspace` の結果の観測、`observeWorkspaceOpenResult` の呼び出し）で、realpath とは限らない。口は素通しで返す                                                               | —              | 照合は 5-4b-2 の `workspaceMatches` で行い、symlink 経由の open path と realpath の expected が一致することを、そこで試験する                                                               |

**読み替え（2026-12-06、5-4b-2 の確認で）。** 上の表の「path の正規化」の行の「symlink 経由の open path と realpath の expected が一致する」は誤り。renderer の `expectedWorkspacePath` は realpath ではなく、`open_workspace` に渡した path そのものを置く（`workspaceOpenLifecycle.ts`）。gate の `workspaceId` も同じ値なので、5-4b-2 の `workspaceMatches` は文字列の一致だけで照合し、realpath にはそろえない。

### 5-4b-2 の記録の製品の組み立て（2026-12-06、記録の旗は閉じたまま）

製品の部品から記録（`createAgentRunRecording`）を 1 つ組み立てて `registerIpcRouter` へ渡す。組み立ては別の module（`agentRunRecordingFactory.ts` の `createProductAgentRunRecording`）に置き、`index.ts` は旗の定数 `AGENT_RUN_RECORDING_ENABLED = false`（DR-A3-23 の `{ enabled: false }` の置き換え）を条件式に使い、閉じている間は factory を呼ばず `{ enabled: false }` と何もしない終了を使う。factory は profile の参加者の登録も自分で行う（gate を受けて `registerMainEgressParticipant` を呼ぶ）ので、組み立ての試験が実 gate を通る。

**旗を開ける条件。** 旗を開ける（定数を `true` にする）のは、旗 L・M と同じ release candidate の中で、利用者に伺ってからにする（DR-A3-23 の「作者の承認」を引き継ぐ）。旧記述の「呼び手の組み立ては旗を開ける PR」は、組み立て（本節、旗は閉じたまま）と旗を開ける PR を分ける読みに改める。

新しい送信先も保存範囲の拡大も無い。記録は main の memory と Native の既存の `agent_runs` だけに書く。信頼境界：`workspaceMatches` と `switching` は 5-4b-1 の口（gate が Ready と証明した束縛）だけから作る。renderer の `expectedWorkspacePath` は照合の相手にしかしない。

| 区間                         | 所有者と再入                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 停止・待ち上限                                                                                                                                                                                                                                     | 終了の証拠と再開時に残るもの                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 組み立て                     | `index.ts` が起動に 1 回だけ。旗が閉じていれば factory を呼ばない（`index.ts` の条件式）。開いていても `backend` が無いか `profileEgress.unavailable` なら、factory は何も作らず登録せず `{ enabled: false }` を返す（unavailable の起動では他の参加者も登録されないので揃える）。承認の待ち（`approvalRuns`）の実体は無条件に 1 個作り、記録と承認の配線の両方へ同じ変数で渡す。`onChanged` は差し込み口（`agentApprovalChangedSink`）経由で、既定は何もしない                                                                                                                                | 待たない                                                                                                                                                                                                                                           | 旗が閉じている間は `registerIpcRouter` の引数が `{ enabled: false }`、参加者・timer・終了処理は何も増えない（静的試験で固定）。作った後は factory の持ち物 1 つが保持する                                                                                                                                                                                                                                 |
| 依存                         | `backend` は `index.ts` の guard 済みの 1 つ。`toolInputDigest` は `agentToolInputDigest`（`ipc.ts` の記録と承認の読みと同じ関数）。`resolveStartBinding` は `createAgentRunStartBindingResolver` に `backend.getAiSettings()` を渡す（5 秒で見切る）。`newRunId` は `randomUUID`。logger は符号だけを `console.warn` に出す（本文・path・ID は出さない）                                                                                                                                                                                                                                      | resolver は 5 秒                                                                                                                                                                                                                                   | 失敗は記録の失敗符号になり、AI の回は止めない。Native の口の欠落は各呼びの失敗として扱う（`.node` は版をそろえて配る）                                                                                                                                                                                                                                                                                    |
| heartbeat                    | 記録器が持つ timer（`agentRunTouchActivity` を live の回ごとに 30 秒間隔で書く）。**この組み立てが製品で初めて作る timer。** 回が記録された時に開始。live の回が 0 になった tick、切替の受付停止（quiescing）、`forgetAll` で止まる。`timer.unref()` で process の終了を引き止めない                                                                                                                                                                                                                                                                                                           | 間隔 30 秒（`AGENT_RUN_HEARTBEAT_INTERVAL_MS`）。1 回の書込みの失敗は同じ符号を 1 回だけ log                                                                                                                                                       | profile 中断・終了の後は、回が中断されて live でなくなり、次の tick で止まる。旗が閉じている間は timer を作らない（試験で固定）                                                                                                                                                                                                                                                                           |
| profile の参加者             | `agent-run-recorder`。`quiesce` と `forceStop` に同じ `interruptForProfile`。factory が登録する（旗が開き、`!unavailable` の時だけ。登録は有効化の stage 2 で閉じる）                                                                                                                                                                                                                                                                                                                                                                                                                          | 5 秒（5-4a）。有効化の参加者の上限（既定 30 秒）の内側                                                                                                                                                                                             | 5-4a の表のとおり。参加者の名前は他と重ならない                                                                                                                                                                                                                                                                                                                                                           |
| 終了                         | quit の finalizer の `dispose` で、`rendererTeardown`・scheduler・Mastra の終了の後、Native の `shutdownWorkspaceLifecycle` の前に `recording.shutdown()` を 1 回。`complete` の独立の後始末には足さない（`complete` は `dispose` と並行して直ちに始まり、画面の teardown より前に回を中断してしまう。Mastra の同じ呼びのような冪等の保険にならない）                                                                                                                                                                                                                                          | 5 秒（`shutdownDeadlineMs`）。reject しない。finalizer の観測の予算（`nativeObservationBudgetMs` の既定 30 秒、試行をまたいで単調）の内側：Mastra の `MASTRA_TURN_QUIT_BOUND_MS`（5 秒）と直列で最大 10 秒を足す。超えると fatal exit の経路に入る | 中断した回は `app_shutdown`。時間切れ・未確定・例外は符号の log だけ。Native の shutdown は記録の終了を待ってから走る。順序（`dispose` の中・Native の shutdown の前・`complete` に無い）は `index.ts` の静的試験で固定する（`dispose` を引数で取る形への切り出しは、quit の finalizer の大きな変更になるので採らない）                                                                                   |
| 終了が止められた後（`stay`） | finalizer が fatal exit を `stay` で取り消すと、次の quit が `dispose` をもう一度呼ぶ。`shutdown` は最初の結果を共有する（再実行しない）。記録器の受付停止（`quiescing`）は lease の解除でしか戻らず、終了ではそのまま残る                                                                                                                                                                                                                                                                                                                                                                     | 待たない                                                                                                                                                                                                                                           | 以後の回は記録されない（`start` は記録できない側へ倒れ、AI の回自体は止まらない）。再起動で戻る。終了の手続きに入った process の状態として扱う（旗は閉じたまま。旗を開ける前の確認項目）                                                                                                                                                                                                                  |
| 終了中の印                   | 渡さない（`isQuitting` は任意の依存）。window の × では `destroyed` が `before-quit` より先なので旗は効かず、`app.quit()` 起点にしか効かない。語（`renderer_lost`・`app_shutdown`）は再開の分類が見ない                                                                                                                                                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                                                  | window の喪失は `renderer_lost` で残る                                                                                                                                                                                                                                                                                                                                                                    |
| `workspaceMatches`           | gate の `readTrustedWorkspaceBinding()` が null でない時だけ、`workspaceId === expectedWorkspacePath`（文字列の一致）。同期で、fs を呼ばない。renderer の `expectedWorkspacePath` は `getCurrentWorkspaceIdentity().path`（`workspaceOpenLifecycle.ts` が `open_workspace` に渡した path をそのまま置く）で、gate の `workspaceId` も同じ path（`ipc.ts` の `observeWorkspaceOpenResult(…, dispatchArgs.path)`）。Mastra の turn も gate の `workspaceId` を Native の `expectedWorkspacePath` に渡している（同じ慣習）。realpath は使わない（Windows の `\\?\` 付きの形との不一致も起きない） | 待たない                                                                                                                                                                                                                                           | null・別 path は false で、受け付けない側（`unrecorded`／`not_recording`）に倒れる。親の directory が symlink の path で開いた workspace も（Native は symlink そのものは開かない）、開いた時の path のままなら一致する。realpath にそろえた別の綴りは一致しない（試験で、両方を固定する）                                                                                                                |
| 切替の `before`／snapshot    | `currentBindingToken` は `readTrustedWorkspaceBinding()?.bindingToken ?? null`。`readLifecycleSnapshot` は `backend.getWorkspaceLifecycleView` を `parseWorkspaceLifecycleView` で読み、形が崩れたら undefined                                                                                                                                                                                                                                                                                                                                                                                 | snapshot は切替側の 5 秒                                                                                                                                                                                                                           | null は `retired` に倒れ、回を戻さない（安全側）。undefined は `unknown` で、lease は保持される。実 Native と実 gate で、token の値域と到着順を固定する                                                                                                                                                                                                                                                   |
| 回収（`switching.recovery`） | `minActivityAgeSecs: AGENT_RUN_TAKEOVER_STALE_SECS`（1,800）、`deadlineMs: 5_000`。切替の settle が `recover()` を呼ぶ（既存）                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 5 秒で見切る。見切っても切替の結果は変えない                                                                                                                                                                                                       | 他 owner の `running` の回は 30 分の下限を過ぎるまで触らない。配線の値（1,800 秒）は組み立ての単体試験で固定する。下限の境界（1 秒手前・ちょうど・0 秒・86,400 秒）は Rust の既存の試験（`agent_runs_schema_tests.rs`）が確かめている。他 owner の行は SQL の保護（`PROTECTED_WRITER_SQL`）で JS の試験から作れないので、実 Native の回収の試験は置かない。旗を開ける前の測定（起動量・書込み時計）の対象 |
| `readTurnPersistence`        | Native の `agentRunReadTurnPersistence` を呼び、JSON と真偽の形を確かめる（`agentRunInterrupted.ts` の `readPersistence` と同じ検査。`assistantContentPresent` が true で `assistantMessageComplete` が false の食い違いも不正）。崩れたら投げる                                                                                                                                                                                                                                                                                                                                               | 記録器の列に期限は持たない（5-3 の DR のとおり）                                                                                                                                                                                                   | 投げた時、中断は「保存の証拠なし」、回収は「その回を飛ばして次の開きで再試行」（記録器の既存の扱い）                                                                                                                                                                                                                                                                                                      |
| 承認の待ち（`approvalRuns`） | 上の同じ実体を `createAgentRunRecording` に渡す（`lifecycle.approvalRuns` にも入る）。`closeAll`・`closeSender`・`close` は、記録器と経路が状態を変える前に呼ぶ（既存）                                                                                                                                                                                                                                                                                                                                                                                                                        | 待たない                                                                                                                                                                                                                                           | 承認の配線（SessionTasks）が無い間は、待ちは常に空で何も起きない。配線が入った時に同じ実体であることは、配線の側の試験が固定する                                                                                                                                                                                                                                                                          |
| `ipc.ts`                     | 触らない。`registerIpcRouter` の `legacyRunRecording` に factory の返す値（`{ enabled: true, recorder, lifecycle }` か `{ enabled: false }`）を渡すだけ。`LegacyRunRecording` に `approvalRuns` は足さない                                                                                                                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                  | 型の変更が無いので、SessionTasks の第 3 段（`ipc.ts` を触る）とは重ならない                                                                                                                                                                                                                                                                                                                               |

**終了の追補。** `complete` の待ちには主窓の teardown と全窓の閉鎖後から 30 秒の期限を置く。期限切れでも `recording.shutdown()` と `shutdownWorkspaceLifecycle` の順序を変えず、追加の呼び出しはしない。先行処理が終わらない場合は両方とも呼ばれないまま fatal exit に進み得る。

**試験。** 単体（`agentRunRecordingFactory.test.ts`、stub の Native と、実装の `ProfileEgressGate`）と、実 Native・実 gate の pipeline spec（`agentRunRecordingFactory.pipeline.spec.ts`）で固定する。(1) `workspaceMatches` は、gate が Ready と証明するまで false で、open した path の文字列にだけ一致する。通常の path と、親の directory が symlink の path（realpath の綴りには一致しない）で、実 Native の `workspace:opened`・`workspace:lifecycle-state` を gate へ流す。open の結果が通知を追い越す順と、通知が先の順の両方で同じ（Native の `workspace:opened` の path は、open に渡した path のまま届くことも固定する）。(2) 実 Native の AI 設定で開始の束縛が解け、`registerIpcRouter` 経由の `agent_run_notify` の start が recorded、別の path は unrecorded。(3) 切替の `before` の token が `getWorkspaceLifecycleView().bindingToken` と一致し、同じ束縛なら `intact`、gate が追いつく前（null）なら `retired`。(4) 実 gate の有効化の stage 3 が参加者の中断を呼び、実 Native で回が `profile_switched` で残る。(5) `backend` が無い組み立てと `unavailable` の gate では、記録器・参加者・timer を作らない（旗が閉じている時に factory を呼ばないことは静的試験）。(6) 回収の下限の配線の値（1,800 秒・5 秒）と、保存の読みの形の検査（実 Native の行で、本文なし＋metadata の行を保存済みと数える）。(7) 静的試験：`index.ts` の旗の定数・factory の呼び方・router の引数・終了の順（`dispose` の中、Native の shutdown の前、`complete` に無い）を `agentRunRecording.wiring.static.test.ts` と、既存の 2 本（`mastraTurnOwner.wiring.static.test.ts`・`rendererIsolation.static.test.ts`、router の引数と終了の順の正規表現）で固定する。**固定していないこと**：切替の A→B→A の往復（`open_workspace` を 2 つの workspace で通す経路）。旗を開ける前の確認項目にする。

**main.cjs の byte（2026-12-06 実測、esbuild の main bundle、sourcemap なし）。** 基点（master）4,267,255 B → 旗が閉じた手元 4,340,942 B（+73,687 B、+1.73%）。旗を `true` にした手元は 4,340,941 B で、差は 1 B。bundler は旗の定数を畳まないので、閉じていても記録器・承認の待ち・組み立ての一式が bundle に入る。増えるのは自前の module だけで、新しい外部 package は無い（metafile の module 別の差、基点の index.ts を同じ木で測った +73,635 B のうち、`agentRunRecorder.ts` +53,195 B、`agentRunCheckpoint.ts` +5,047 B、`agentApprovalRuns.ts` +4,615 B、`agentRunRecording.ts` +4,023 B、`agentRunRecordingFactory.ts` +3,519 B、`agentRunHeartbeat.ts` +1,578 B、`agentRunStartBinding.ts` +874 B、`index.ts` の差 約 +470 B。node_modules 由来の行は 0）。実行時は、閉じている間は factory を呼ばず module の評価だけが加わる。

**残る制限。** 旗は閉じたままで、renderer に `agent_run_notify` の呼び手は無い（4c の renderer 側の配線は別）。承認の待ちの実体は、承認の配線が入るまで空。`unavailable` の起動では、旗が開いていても記録を作らないので、前回の中断した回の回収も帯も出ない（旗を開ける前の確認項目）。回収の `deadlineMs`（5 秒）と、旗を開けた時の起動量・書込み時計は、旗を開ける前の測定の対象。

### 5-2c の再開

renderer が選択・送信条件・取消を保持し、main／Native が呼出元・版・owner・接続先を照合して永続状態を遷移させる。provider 応答と renderer の申告は引き続き信頼境界の外にあり、tool は既存認可を通す。

| 区間            | 所有者と再入                                                                                                   | 停止・待ち上限                                                                                | 終了の証拠と再開時に残るもの                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 遅延読込・claim | 中断 store が同じ選択を予約し、admission と coordinator が同時の送信・破棄・再開を排他する                     | Stop を保持し、後着の claim は同じ operation の `closed` で戻す。IPC の caller 上限は 10 秒   | claim の期限切れや応答喪失では状態を読み直す。状態を確定できなければ、main の引き渡し期限（暫定 15 秒）を待って同じ選択を一度読み直す |
| 採用・ack       | renderer が単一の operation を引き受け、main が同じ operation で直列化する                                     | ack が未確認なら `closed` を送り、通信エラーまたは `unrecorded` なら一度再送する              | `recorded` のみが文脈準備を許可する。`closed` が確定しなければ、claim の応答喪失と同様に選択中の状態を読み直す                        |
| 文脈・loop      | coordinator が AbortSignal と既存 tool 認可を保持する。main が Native に渡す設定から送信直前に接続先を照合する | 切替・権限喪失・接続先の不一致は中断。provider の待ち上限と停止は既存の transport が持つ      | 送信・loop の解決、続く終端の応答。provider 系の失敗は main が中断に写し、起点の ID と依頼文を保持する                                |
| 保存・再試行    | 通常の保存 registry が元の ID・時刻と保存順を所有する。保存済みの依頼文のタイムラプス予約は省く                | 作者 Stop は途中応答を保存。provider の失敗でも、表示した途中応答は既存の出典用の予約行に残す | `finalizing`、行の確定、`finalized` の順。部分成功は同じ内容で書けなかった段から再試行し、通知の結果不明は既存の再通知・回収に委ねる  |

### 5-1h(b) の出口

DR-A3-28 の通知を使う。renderer は既存の turn の取消・行の保存・同じ会話の通知再送を持ち、main が sender・window・workspace・project・operation を照合して終端を記録する。通知で書込み権限は増えない。再入・再送は既存の直列化と冪等性に従い、切替中は admission が通知を拒む。開始待ち・終端待ち・main の期限は DR-A3-28・29 のとおり。通知の結果不明は終端の証拠にせず、同じ operation の再送または main の回収で照合する。中断が成立した回は checkpoint を残し、heartbeat の対象から外れる。

| 画面の出口                                                                 | 行の保存（従来どおり）                                                        | 通知と終端                                                                                                                    |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 完了側・例外側の `settleAbandoned`（会話・束縛・policy・license 等の喪失） | 書込み可なら既存の予約済み assistant 行だけに停止印。書込み不可なら処理を省く | 書込み可否を問わず `closed(abandoned)`。明示された切替・終了の語があればその語を使う                                          |
| ループが理由なしで `aborted` を返し、受領分を保存できる                    | user と、保存条件を満たす assistant                                           | 保存の成功後に `closed(abandoned)`                                                                                            |
| 例外や完了後の停止処理が `stopCause` なしで保存へ進む                      | 既存の停止保存                                                                | 保存の成功後に `closed(abandoned)`                                                                                            |
| 開始通知を待つ間に送信の許可を失う                                         | 既存の放棄・停止保存・失敗処理のいずれか                                      | 放棄・停止保存の行に従う。静止により送信前に抜ける例外は `closed(abandoned)`                                                  |
| 明示 Stop の保存が可能                                                     | 既存の停止保存。assistant なしも含む                                          | `finalizing(author_stop)` → 保存 → `finalized`。main が `cancelled`                                                           |
| project・workspace 切替、窓の終了                                          | 記録済みの切替では停止保存を省く。開始結果が不明なら従来の停止保存条件を適用  | `closed(project_switch／workspace_switch／window_close)` を一度。main の切替・終了処理も中断を担当                            |
| 完了・上限・打切りで assistant 行を保存する                                | 既存の完了保存                                                                | 既存の完了語で `finalizing` → 保存 → `finalized`                                                                              |
| 完了・上限で assistant 行を保存しない                                      | user 行の既存の保存                                                           | 保存成功後に同じ完了語で `closed`                                                                                             |
| provider・context window・IPC timeout の例外                               | 予約済み assistant 行に従来の失敗印                                           | 既存の失敗語で `closed`                                                                                                       |
| 保存そのものの失敗、または静止中に保存失敗を再送出                         | 保存待ちの payload を保持                                                     | 成功通知を送らず、同じ payload の再試行または main の回収に任せる                                                             |
| 開始前の return、記録対象外、明示的な開始拒否                              | それぞれ従来の処理                                                            | 通知対象の Run はない                                                                                                         |
| renderer にとって開始の結果が不明                                          | 各出口の既存の処理                                                            | 同じ operationId で各出口の終端通知を送る。main 自身の開始期限も切れた場合の後着処理は DR-A3-28 (b) の `record_failed` に従う |

### 既存の owner／lifecycle

| 場面                   | 持ち主                                            | 受付を閉じる点                                                                                    | 取り消し                                          | 待ちの上限                                 | 終わった証拠                          | 再起動の後                            | retry・再入・待ち上限・timeout の持ち主                                                                                                                                                        |
| ---------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------ | ------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run の開始の記録       | main（port）                                      | admission の後、transport の前。active が 1 つあれば拒む                                          | なし                                              | 同期                                       | 行の作成                              | 回収の対象                            | main の port                                                                                                                                                                                   |
| 台帳の書込み           | main                                              | provider の応答の受信時。書けなければ変更系を実行しない                                           | —                                                 | 同期                                       | 台帳の行                              | 残る                                  | main                                                                                                                                                                                           |
| checkpoint の書込み    | 画面の loop → IPC → main                          | 終端の後は拒む。束縛や台帳と合わなければ拒む                                                      | 失敗したら `resumable` を偽にし、生成は続ける     | 同期（枠を待たない）                       | 戻り値と `checkpoint_step`            | 残る                                  | renderer が差分、main が受付                                                                                                                                                                   |
| 活動の更新（DR-A3-30） | main（recorder のタイマー）                       | 動いている Run だけ。遷移中・中断を試みた Run・切替中・forgetAll 後・旗が閉じているときは触らない | なし（`stop()` でタイマーを止める）               | 30 秒ごと。前の周期が終わるまで重ねない    | なし                                  | 再起動で止まる。他 owner は一律 30 分 | main の recorder。周期は重ねない                                                                                                                                                               |
| Interaction を開く     | 経路の owner（legacy は画面→IPC、Mastra は main） | Run が終端なら拒む。pending は 1 件                                                               | Run の終端で `cancelled`                          | live の期限のまま（legacy は無し）         | 行の状態                              | pending のまま残り、再表示する        | 経路の owner                                                                                                                                                                                   |
| 回答の受理（live）     | 経路の owner、記録は main                         | 受理の前に OCC で pending を消費                                                                  | 二重・遅い回答は拒む                              | 即時                                       | 戻り値と行の状態                      | —                                     | 経路の owner                                                                                                                                                                                   |
| 同じ起動の中の中断     | main の見張り                                     | 当たった時点で transport と tool を止める                                                         | transport の abort                                | 既存の上限（切替 30 秒、quit 5 秒）        | transport の終端の後に `interrupted`  | 残る                                  | main の見張りと切替・quit の呼び手                                                                                                                                                             |
| 回収                   | main（workspace を開いた後）                      | lock が取れた owner の行だけ                                                                      | —                                                 | 開く処理の中で有限                         | 更新した件数                          | —                                     | workspace open の呼び手                                                                                                                                                                        |
| 途中再開の門           | main                                              | 状態を変えない                                                                                    | —                                                 | 即時                                       | 門の結果                              | —                                     | main。再試行は作者の操作                                                                                                                                                                       |
| 途中再開の claim       | main                                              | 門の後、OCC で 1 つだけ勝つ。active が 1 つあれば拒む                                             | —                                                 | 即時                                       | 行の `execution_owner` と version     | —                                     | main。PR 5 の再入は下記                                                                                                                                                                        |
| finalizing と終端      | main と画面                                       | `finalizing` を CAS で 1 つだけ取る                                                               | —                                                 | 同期                                       | 保存した message と `terminal_reason` | `finalizing` は回収で判定             | main と画面                                                                                                                                                                                    |
| 破棄                   | 作者 → main                                       | `interrupted` だけ                                                                                | —                                                 | 即時                                       | `discarded` と checkpoint の削除      | —                                     | 作者の操作と main                                                                                                                                                                              |
| backup                 | main の自動 backup                                | 写しの slim で checkpoint を空にする                                                              | —                                                 | 既存                                       | 写しの列が空                          | 戻すと続けられない                    | main の自動 backup                                                                                                                                                                             |
| detach（R1）           | 画面の projection                                 | —                                                                                                 | 配信だけ止める                                    | 即時                                       | なし（実行は続く）                    | —                                     | 画面                                                                                                                                                                                           |
| cancel（R1）           | main（abort の command）                          | 終端の後は no-op                                                                                  | provider と process の停止                        | 既存の SIGTERM→SIGKILL                     | result の終端                         | —                                     | main                                                                                                                                                                                           |
| 4c 開始・終端の通知    | renderer notifier と main route                   | 同じ sender・operationId で直列。静止中は admission で拒む                                        | caller timeout で drain を解放                    | DR-A3-28・29 の暫定値                      | route の結果と保存・終端の行          | 未完は回収                            | renderer notifier が会話ごとに再送と待ちを管理し、main route が deadline と冪等を管理。tracked lane の caller が timeout を持つ。                                                              |
| 4c 切替の lease        | main の切替 coordinator                           | `beginSwitch` で閉じる。先行の調整を待つ                                                          | dispatch 前の例外は `resume(false)`               | DR-A3-28 の暫定値                          | snapshot と lease の解放              | 残った Run は回収                     | main coordinator が待ち・取得・解放と後着を管理し、snapshot は切替の判定が持つ。`unknown` の保持は後の切替で再判定する。                                                                       |
| 4c 自分の owner の回収 | main の recorder                                  | workspace open 後。駆動中・登録前・`interrupted` を除く                                           | 切替中・workspace 変更は skip                     | open の呼び手が有限に待つ                  | 更新結果と保存の証拠                  | 証拠がなければ次の open               | open の呼び手が待ちを持ち、recorder が対象を再確認する。保存の証拠が無い finalizing は次の open で再試行。                                                                                     |
| PR 5 再開の claim      | renderer が受付、main が claim                    | 門と admission の後。OCC・requestId で冪等                                                        | 後着 claim は interrupt                           | main deadline と caller timeout            | owner・version・status                | 中断した状態から再照合                | main が deadline・直列化と後着の interrupt を持つ。renderer の tracked lane は timeout を「不明」にして status を読み直す。                                                                    |
| PR 5 adopt             | main の recorder                                  | adopt の直前に認可・sender の生存・workspace を再確認し、条件を満たさなければ拒む                 | 失敗・sender 喪失で interrupt                     | 個別の時間上限は未確認                     | 新 operationId と引継ぎの step        | checkpoint が残る                     | main が claim から adopt までを 1 つの `scope.pending` で追跡し、旧 TrackedRun を退役させる。                                                                                                  |
| PR 5 引き渡し確認      | renderer が ack、main が待つ                      | ack を受理した時点、または待ち期限に達した時点                                                    | 応答喪失は `closed(語)`                           | claim から ack まで暫定 15 秒              | ack、以後は heartbeat                 | 未確認の Run は中断に戻す             | 5-2c では renderer が文脈準備前に ack を送り、main は引き渡しの期限を、renderer は応答喪失時の `closed` を持つ。ack 後は heartbeat。                                                           |
| PR 5 再開の loop       | renderer の turn、記録は main                     | 採用済みの `running` に限り、旧 operationId の差分を拒む                                          | Stop・切替・sender 喪失                           | ack 後は既存の上限                         | checkpoint の step                    | 中断時は帯で再選択                    | renderer が turn の取消を持ち、main が新 operationId で cut を照合する。生存は heartbeat。                                                                                                     |
| PR 5 再開の終端        | renderer が保存、main が照合                      | 同じ operationId の通知と直列。終端後の差分は拒む                                                 | `closed(abandoned)`・再開後の provider 失敗は中断 | 有限の通知待ちと caller timeout            | 保存の証拠と終端の行                  | 中断なら checkpoint が残る            | 通知の待ちと冪等は 4c。画面が手放した回は main が既存の理由語で中断に写す。provider の失敗時は checkpoint を保持する。                                                                         |
| PR 5 帯の状態読み      | renderer が読み、main が判定                      | 未確認                                                                                            | timeout は「不明」                                | tracked lane の caller timeout             | status の応答                         | 会話を開いた後に読み直す              | 会話読込・open・turn／再開／破棄の応答後に renderer が状態を読む。main は回収の再試行を判断する（問 77-2）。帯は 30 分の下限経過後の状態読みで回収が成立してから出る。待ちは 30 分を超えうる。 |
| PR 5 回収の再試行      | main（帯の状態読み）                              | 他 owner の非終端の行に限り、最終活動から 30 分を過ぎて lock が取れれば回収する                   | 具体の取消条件は未確認                            | 待ち上限の具体値は未確認。旗の前に別に伺う | recoverWorkspace の結果               | workspace open 時の回収               | main が、帯の状態を読むときに間引いて `recoverWorkspace` を 1 回呼ぶ（問 77-2）。                                                                                                              |
| PR 5 保存の流し直し    | renderer が保存、main が照合                      | `finish_replay` は両行の証拠。他 owner は下限と lock                                              | 保存失敗なら閉じない                              | tracked lane の caller timeout             | 保存の両行と終端の行                  | 未完なら再照合                        | renderer が保存と同一 ID の再試行、main が scope の再判定と終了を持つ。timeout は status を読み直す。                                                                                          |
| PR 5 破棄              | 作者の確認、renderer と main                      | 保存計画と証拠を照合後に閉じる。送信・再生成の入口操作は破棄の後（問 78-2(b)）                    | 保存失敗なら破棄しない                            | tracked lane の caller timeout             | `discarded` と保存の証拠              | 完了前なら帯で再照合                  | renderer が確認を出し、送信・再生成では保存 → 破棄 → 入口の順で進める。main が保存を照合して破棄する。timeout は status を読み直す。                                                           |

4c の待ち上限は DR-A3-28・29 の仮置きに従う。PR 5 の新しい待ち上限は暫定。旗の前に確定し、記録の待ち上限の実機での確定は問 70-3 の方針に従う。

## 5. 脅威モデルへの影響

- **新しい送信先**：無い。
  - 再開は、snapshot と同じ provider・endpoint だけに送る。endpoint の識別子が違えば再開しない。
- **保存の範囲の拡大**（第 7 節の回答の範囲）：
  - 確認待ちの表示文と、作者の回答。
  - turn の途中の作者の発言、AI の出力、tool の結果の本文。作品の本文と Codex の抜粋を含む。
  - `interrupted` の間は、期限なしで残る。backup の写しには残さない。
  - system prompt と Codex の注入は保存しない。
  - 書いた時点で hidden のものは入らない。後から hidden にした項目を読んでいた Run は、途中再開しない。
- **新しい authority**：
  - Run・Interaction・checkpoint・台帳の Native の表。
  - tool_use の信頼の境界。capability の発行は、main が provider の応答を受けた時点。再開後の新しい tool_use も同じ。台帳から capability を発行し直す経路は置かない（DR-A3-6）。
    - 台帳は、main が見た provider の応答だけから作る。
    - 読む tool は台帳の `tool_call_id` で capability なしに再実行する。Gate A の前は変更系と stage を再実行せず、台帳の元の provenance と requestId で結果を照会する。
  - 保存した resolution は、認可に使わない。
- **送り直しの安全**：門（license、policy、egress、route、endpoint）を通し、選り分けを行ってから送る。
- **W12 と DR-MP5-11**：
  - 「再起動後に復元しない」を、次の文に改訂する。
    - 「live な保留は伸ばさない。保存した状態から、作者の操作で同じ Run を再開する。再開した Run でも、保存した回答や承認を認可には使わない。capability は交換の時点で取り直す（Gate A）」。
  - 文の変更は、Mastra の担当の PR で行う。
- **legacy の経路の脅威モデル**：W12 は Mastra の経路の行。legacy の checkpoint の行は、ADR 007 の追補に書く。
- **ADR の追補**（docs の PR に入れる）：
  - ADR 007 §4・§5：直列化した continuation の契約を足す。§4 の最後の文は、この導入を許している。
  - [ADR 008 の追補（2026-11-27）](../adr/008-agent-default-mode-and-write-approval.md)：§4 の capability 発行の時点を維持する。台帳からの再発行経路は置かず、読む tool は capability なしで再実行できる。
- **suspend の snapshot**：Mastra の workflows store は永続化しない（変えない）。

### 5.1 脅威モデルの確定（2026-11-27、AskUserQuestion。GDX-PRECHECK-001）

利用者の回答：「この形で確定 (推奨)」。変えるときは改めて伺う。

- 信頼する：Electron main と Native。DB に書くのは、この 2 つだけ。
- 信頼しない：provider の応答と、画面（renderer）が送る途中の状態。
- 範囲内の攻撃：
  1. 乗っ取られた画面が、provider の出していない書換えを途中の状態に入れ、再開で実行させる。
  2. 中断の間に hidden にした内容が、送り直しで AI に渡る。
  3. 再開で書換えが二重に実行される。
  4. 破棄した本文が、backup などの写しに残る。
  5. 2 つの窓や 2 つの起動が、同じ実行を取り合う。
  6. 再開で、別の送信先に送る。
- 必須の防御：
  - main が provider の応答から書く tool 呼出しの台帳。画面から受けた呼出しには、権限を出さない。
  - hidden を読んだ実行は、再開しない。
  - 実行中だった書換えは、再実行しない。
  - 写しでは、途中の状態を空にする。
  - OCC と owner の lock。
  - 再開の前の門（license・policy・送信先）。
- 範囲外（受け入れる）：
  - DB の file を直接書き換えられる、手元の攻撃者。
  - 乗っ取られた画面が、読む tool の結果を偽ること。今も同じで、書換えの権限にはならない。
  - DB を開けないときに復元の前に作る生の控え（`backups/` の `.forensic`）に、中断した実行の途中の本文が残ること（2026-11-28 に追加。下の追記）。

追記（2026-11-28）：保存の範囲に、承認の対象の版（種類・ID・版か内容の照合値。本文は入れない）を足した。利用者の回答は DR-A3-17。終端で消し、写しでは空にする。

追記（2026-11-28 14:32、利用者の回答。AskUserQuestion。統合者が聞き、contracts の `349ec75d5` の問 35 に記録。A3 の担当は直接見ていない）：

- 問い：復元の前の控えのうち、DB が壊れて開けないときの生の写しからは、中断した実行の途中の本文を消せない。「写しでは途中の状態を空にする」の例外にするか。
- 回答：「例外として受け入れる (Recommended)」（脅威モデルに書く。開けない DB は直せず、この控えはもともと全データの写し）。
- 自動の削除期限は設けない。

追記（2026-11-28）：書き出し・project snapshot・取り込み・sample・MCP に 2 表は含まれないことを確かめた（Codex の静的な調査）。含むのは backup 系の写し（本文を消す）、forensic の控え（上の例外）、廃止済みの Web Editor の受け取り（対象にしない）、合成の DB だけを使う診断。

追記（2026-12-05、技術判断。守りを狭める向き）：画面と MCP の汎用 SQL から `agent_runs`・`agent_run_interactions`・`mastra_*`（6 表）への書込みを、Native の authorizer が拒むようにした。上の「DB に書くのは main と Native だけ」の実装で、型つきの書き手は変えない。これらの表へ汎用 SQL で正当に書く経路は見つからず、外部キーは削除の連鎖だけで、これらを書く trigger は無い。

- INSERT と UPDATE は常に拒む。DELETE は、実行中の文面がその表の名前を含む時だけ拒む。authorizer は親の削除の連鎖と直接の削除を区別できないためで、`session_work_*` の守りと同じ形（一時 trigger と、書き手の登録簿への表単位の登録は使わない。連鎖が壊れる）。
- 会話と発言の削除に伴う連鎖は今までどおり通る。
- 限界：親を消す文のコメントや文字列に表の名前があると、連鎖の削除も拒む側に倒れる。
- 限界：親の行を `REPLACE` で置き換えても、子の行は連鎖で消える（会話の削除と同じ扱い）。読み取りは拒まない。
- この接頭辞の表を足す時は守りの一覧にも足す（schema の表と一覧の一致を試験で固定する）。

## 6. PR の分け方（案）

1. **docs だけ**：
   - この文書。
   - ADR 007・008 の追補。
   - roadmap の注記（F0-lite-A／B、A3 の Interaction contract の読み替え、`AgentRunStatus` の値）。
2. **F0-lite-A の型と Native**（閉じたまま、呼び手なし）。2 本に分ける（2026-11-28、利用者の「Mastra の道を最優先で速く」を受けた統合者の依頼。#1177 と #1207 と同じ分け方）：
   - **2a**：表と grimodex-db の関数、版に付く台帳（D2a の分類、Drizzle parity、schema contract、writer の件数）。schema の版を上げる。
   - **2b**：main 専用の N-API、d.ts、TypeScript の型と port の型（DR-A3-19）。grimodex-db は変えない。
3. **R1**：4c-2 の merge の後に、Mastra の担当と範囲を合わせる。
4. **legacy の経路の記録**：開始・終端・`finalizing`・Interaction・台帳、束縛、同じ起動の中の中断と回収。
5. **legacy の経路の途中再開**：
   - checkpoint、basis、門、claim、選り分け、`runAgentLoop` の入口。
   - 再表示と「続ける」「破棄」の画面。UI は Claude が持つ。
   - 画面は、第 9 節をユーザーに見せた後に作る。
6. **Mastra の経路の接続**：Mastra の担当が持つ。A3 は port を出す。

順の変更（2026-11-28、A3 の判断。統合者は順を任せた）：PR 4 を PR 3（R1。4c-2 の merge 待ち）より先にする。roadmap の「A3 は R1 と F0-lite の state contract で Blocked」は、PR 4 には当てはめない。理由：cleanup の呼び手を調べると、Stop・シーン／作品／workspace の切替・アプリの終了は同じ停止の経路を通り、画面を閉じたり隠すだけでは provider は止まらない。中断と Stop を分けるには `stopGeneration` に理由の引数を足して transport の cleanup まで渡せば足り、R1 の handle は要らない。profile の切替と画面の喪失は Main の側で扱う。R1 の「移動しても実行が続く」は PR 4 に含まれない。

roadmap の A3 の出口条件との対応：

- 行が移動と再起動を越えて残る：PR 2・4。
- 孤児の running を成功扱いしない：DR-A3-5。
- pending を起点の会話で再表示する：PR 5。
- 二重回答、Stop と回答、終端と遅い回答で二度 resolve しない：DR-A3-3・DR-A3-6・DR-A3-11。
- 拡張の出口：中断した瞬間の最後の切れ目から、読み直しなしで同じ Run が続く（PR 5、DR-A3-12 の測定）。

## 7. ユーザーに伺う点

1. **保存の範囲。** 確認待ちの表示文（AI が出した質問や承認の対象の要約）と作者の回答を、会話の外の表に残してよいか。
   - 推奨案：表示文と回答を残す。prompt の本文と tool の結果の本文は残さない。会話や作品を削除すれば消える。
   - 代案：表示文だけを残す、または ID と digest だけを残す。
2. **DR-MP5-11 と W12 の変更。** 再起動の後、保留だった質問を起点の会話に再表示してよいか。
   - 推奨案：再表示する。答えると、その回答をもとに続ける新しい実行を作者が始められる。元の実行は「中断」と表示する。
   - 代案：記録として見せるだけで、回答はできない。
3. **新しい authority。** Run と Interaction の新しい表 2 本を正本とし、main だけが書く。

回答の原文は統合者に送り、contracts に記録してもらう。

### 回答（2026-11-27、AskUserQuestion）

- 記録：contracts の問 11〜13（`claude/nir1-contracts` の `0de2aed37`）。
- 問 3 は条件つきの承認で、第 8 節のすり合わせが済むまでは確定扱いにしない。
- schema の版は、CED/1 の 49（#1215）の次の 50。

- 問 1：「表示文と回答を残す (推奨)」。
- 問 2：「再表示して答えられる (推奨)」。
- 問 3：「良いですがadvisorとmastraの担当とすり合わせしてください」。
  - すり合わせの結果は第 8 節に記録する。結果が出るまで、問 3 に依る実装（PR 2 以降）に入らない。

### 範囲の拡張（2026-11-27、ユーザーの発言）

- 経緯：再起動の後に答えても元の作業の途中からは再開しない（新しい実行が会話の履歴から続ける）ことを説明した。そのうえでの発言（原文）：「中断した瞬間の状態から、読み直しなしで続くで行きたいです。A3の範囲を拡張してやりましょう。」
- 位置づけ：方向の決定。問 12 の「新しい実行で続ける」と DR-A3-6 の一部を上書きする。
- 問 11 との食い違い：問 11 では「prompt の本文と tool の結果の本文は残しません」とした。続きから再開するにはその本文を残すことになるので、保存の中身は改めて伺う。
- 残すもの：保存した承認を認可の根拠にしない（再開しても、交換のときに main が確かめ直す）。
- 第 3 節の DR-A3-2・DR-A3-4・DR-A3-6 と第 4 節は、この拡張に合わせて改訂する。改訂が済むまで、PR 2 以降に入らない。

### 拡張の保存の中身（2026-11-27、AskUserQuestion。contracts の問 14〜17）

- 選択肢の全文は contracts に写した。回答は次のとおり。
  - 問 14「残す中身」：「途中の会話を残し、指示文は組み直す (推奨)」。
  - 問 15「保持」：「終わったら消す・中断は期限なし」（推奨の「中断は 30 日」ではない方）。
  - 問 16「きっかけ」：「作者が「続ける」を押したとき (推奨)」。
  - 問 17「原稿の変化」：「変わった分だけ外して知らせる (推奨)」。
- 効力：問 11 の「本文は残さない」は、この範囲で置き換わる（統合者の記録）。
- 統合者の注 1：保持が期限なしなので、作者が消し忘れると、作品の本文の写しが残り続ける。破棄の操作の置き場所と文言は、画面の PR（PR 5）の前にユーザーに見せる。
- 統合者の注 2：問 13 のすり合わせ、ADR 007 §4・§5 の追補、脅威モデルの改訂は、この範囲を含めて行う。

### 承認の記録（2026-11-27、AskUserQuestion。contracts の問 22・23、Gate A の改訂の確認）

- 選択肢の全文は contracts に写した。
- 回答：
  - 問 22「承認の記録」：「記録する (推奨)」。
  - 問 23「AWA/1」：「及ぼす (推奨)」。
- 統合者の注：問 23 の問いの文にある「AWA/1 は確認 69 の…で実装済み」は不正確だった。
  - その文は、確認 69 の原文ではなく、AWA/1 の下書きの推奨の中身にある。
  - AWA/1 の実装は、Native の probe 以降が未着手。
- 関係する直し：
  - Gate A の判断記録の 23 行目と第 4 節（Mastra の担当、#1206）。
  - AWA/1 の ADR の追補の改訂（年表の担当、DR-AWA-2、`88845006e`）。

## 8. 問 3 のすり合わせ

### Mastra の担当（grimodex-57、2026-11-27）：大きな異論なし。条件と懸念は次のとおり。

1. **closed の表の追加。**
   - 試験用の台帳の写し（`electron/main/d2aSqlPolicyFixture.ts`）と、件数の試験（`execute.rs`・`own-data-read.test.mjs`）を同時に直す。漏れると、CI でだけ走る `d2aOwnDataRead.pipeline.spec.ts` で master が赤になる（#1175）。
   - `napi:build` の後に `vitest.electron-native.config.ts` を回す。
   - renderer の読みは typed の IPC にし、generic SQL を通さない。
2. **Mastra の経路の port の呼び出し（接続は Mastra の担当の PR）。**
   - 開始の記録は、owner の admission（gate、profile、sender、要求の検査）の後、audit の begin の前に置く。拒否の理由の順番は journey が固定している（#1186・#1193）。
   - 記録の失敗は、wire の既存の拒否の理由（例：`unsupported`）に写す。新しい理由は足さない。
   - 終端の記録は、owner のすべての終わり方（完了、Stop、強制中断〔profile・workspace の切替・quit〕、画面の喪失）で一度だけ呼ぶ。quit の 5 秒の上限の内側に収める。
3. **起動時の回収。**
   - DB は workspace ごとにある。そのため、回収は workspace を握る時点で行う（DR-A3-4 に反映した）。
   - MCP は回収しない。
4. **`waiting_approval` と W12。**
   - `waiting_approval` は合意どおり A3 が持ち、Gate A は `interaction_id` を参照する。
   - W12 と DR-MP5-11 の改訂は、Mastra の担当が port の接続の PR で行い、独立レビューを通す。
   - 再起動の後の回答は、新しい Run の中で受ける（DR-A3-6）。

### Mastra の担当の第 2 版の照合（2026-11-27）：大きな食い違いなし

- DR-A3-8 に賛成。前提として、MP-9 の判断記録に次の 3 つを足す（Mastra の担当）。
  - 段ごとの保存：tool の呼び出しと結果の本文を、`mastra_message_parts` に段ごとに残す（問 14 の承認の範囲）。
  - 結果ごとの source の印：場面の revision、Codex の版など。read の core が返す版の値を使う予定で、未設計。
  - 実 Mastra の保存の回数（計画の R-2）：段ごとに確実に残るかを、MP-9 の試験で確かめる。
- DR-A3-9 は DR-MP5-5（期限で保留を消費し、turn を終える）と合う。期限の経路で recorder を呼ぶ接続は、Mastra の側で入れる。
- W12 と DR-MP5-11 の改訂文に、「再開した Run でも、保存した回答や承認を認可には使わない。capability は交換の時点で取り直す（Gate A）」を足す（第 5 節に反映した）。
- 改訂は、Mastra を port につなぐ Mastra の担当の PR で入れる。

### Mastra の担当との MP-9 の合意（2026-11-27、DR-MP9-9、#1202）

- 写しの扱い：backup、復元の前の退避、migration の前の snapshot では、終わっていない Run の途中の段の tool の結果の本文を、MP-9 の側でも空にする（問 19・21）。
- 保持：MP-9 の段ごとの本文は Run の終端まで残し、終端で今どおりの digest に置き換える（DR-MP8-4）。
  - 完了した turn の本文は残さない。問 14・15 の範囲の内側。
  - 置き換えは、A3 の port の終端の記録から呼べる口を MP-9 に置く。

### advisor（Fable、effort high、read-only、2026-11-27。範囲の拡張の前の版 58c21dcef を点検）

blocker（実装の前に文書を直す）：

- **B1 回収の起点。** DB はアプリの起動時ではなく `open_workspace` で開く（`electron/main/ipc.ts:2533`）。回収は「main がその workspace の DB を開いた後」に置く。Mastra の担当の指摘と同じ（DR-A3-4 に反映済み）。
- **B2 Electron が 2 つ起動している場合。**
  - dev 版と packaged 版は、単一起動の lock が別々で、同じ workspace を開けうる。
  - 「今の起動の ID でない owner」を条件にすると、後から開いた側が、相手の生きた Run を interrupted にしてしまう。
  - 直し方：owner ごとの OS の lock で、相手の起動が生きているかを見る。すべての書込みの CAS に `execution_owner` を入れる。
- **B3 main が生きたまま renderer を失う場合。**
  - reload・render-process-gone・窓の close・navigation・同じ起動の中での workspace の切替について、表に行が無い。
  - Run の開始時に、sender と navigation の世代に束縛する。
- **B4（拡張で形が変わる）再起動の後に答えられるもの。** `approval` の扱い、回答を tool の結果として渡すか、再送信の前の門の 3 条件を書く。
- **B5（拡張で形が変わる）回答の消費と再開の原子性。** 二重回答で再開が 2 本できないよう、pending の CAS と再開の claim を 1 つの tx で、冪等の key つきで行う。
- **B6 AWA/1 の承認との関係。** AWA/1 の承認を Interaction に記録するなら、AWA/1 の R4 と ADR 007／008 の追補を実装より先に改訂する。AWA/1 には「却下・時間切れは DB の行を足さない」という規則（確認 69）があり、これとの食い違いは統合者に照合を求める。

懸念：

- **C1 束縛。** project と session は、renderer から受けずに行から引く。会話がその project に属することを、Native が同じ tx で検査する。`request` には上限の長さを置く。
- **C2 status と terminal_reason の対応表と CHECK。** policy・license の取り消し、permission の境界、timeout、記録の失敗に当たる値を足す。
- **C3 終端の一回性。** 「非終端であること」の検査を必須にする。activity の更新では version を上げない。Run の状態と Interaction は同じ tx で変える。
- **C4 message の二重保存。** message は renderer の Drizzle が別の tx で保存する。終端の CAS の勝者だけが保存するのかを書く。
- **C5 pending の 1 件の制約。** `root_run_id` の列が要る。古い pending を superseded にする規則が無い。
- **C6 kind。** permission 要求が無い。Mastra の UI 系（10 秒）は記録しない。
- **C7 AI Audit とのつなぎ。** Run と `execution_id` は 1 対多なので、1 列では表せない。
- **C8 ApprovalRequest の列。** canonical args などの列は、承認済みの保存の範囲を超える。
- **C9 ADR 003 の手当て。** Drizzle parity、schema-contract、D2a の台帳の写し。
- **C10 削除。** 会話や作品の削除で生きた Run の行が消えたときの扱いと、backup・export に入るかが未回答。
- **C11 記録の失敗。** 開始以外の記録が失敗したときの扱い。recorder の書込みが、自分の書込み行列の枠を待たないこと。

問題なしと判断された点：

- 置き場所と書き手（ADR 007・003 と整合）。
- MCP では回収しないこと。
- 複数の窓（main は 1 つ）。
- DR-A3-5 と DR-MP5-11・W12 の整合。

扱い：B1〜B3・B6・C1〜C11 は、拡張を入れた改訂版に取り込む。B4・B5 は、再開の形に合わせて書き直したうえで、改訂版を再び諮問にかける。

### 第 2 版の独立レビュー（2026-11-27）

- 実施したレビューは 2 つ：
  - Fable の再諮問（effort high、read-only）。
  - workflow の 4 観点の敵対レビュー（安全、競争と lifecycle、コードとの実現性、正本との整合）。指摘 32 件をそれぞれ反証にかけ、27 件が残った。
- 第 3 版での扱い（指摘の ID は、レビュー側の ID）：
  - **capability の根**（Fable N1、安全 F1）：
    - main が provider の応答から tool 呼出しの台帳を書き、再発行はその一致に限る（DR-A3-4・DR-A3-6）。
    - 冪等の照会には、元の provenance を使い回す。
  - **実行中の tool が残らない**（Fable N2、競争 F1、実現性 F1）：応答の直後・実行の前に台帳を書く。
  - **起点の発言**（Fable N3、実現性 F2、整合 F8）：作者の発言を checkpoint に入れる。`origin_user_message_id` は FK にしない。
  - **Gate A の前の変更系**（Fable N4、整合 F4）：再実行せず、commit 済みかを照会して AI に知らせる。
  - **期限切れの後の回答**（Fable N5、競争 F3、整合 F6）：Interaction は pending のまま、遷移を定義した（DR-A3-3）。
  - **派生した本文への写り**（安全 F4、Fable 懸念 6）：hidden になった source を読んでいた Run は、途中再開しない。版の変わった結果は、対を残して本文だけ置き換える。
  - **`resume_blocked` の二義**（安全 F6、Fable 懸念 9）：`resumable` と `interrupt_reason` に分けた。
  - **門と消費の順序**（安全 F7、Fable 懸念 10）：門を先にし、状態を変えない。claim の時に束縛し直す。
  - **backup**（安全 F8）：写しで checkpoint を空にする（DR-A3-7）。
  - **message の保存の順序**（競争 F2、Fable 懸念 13）：`finalizing` を置いた（DR-A3-11）。
  - **live の回答の後の中断**（競争 F4）：resolution を tool_result に入れる（DR-A3-3）。
  - **lock の粒度**（競争 F5、Fable 懸念 8）：owner ごとの lock file にした（DR-A3-5）。
  - **中断で transport を止める**（競争 F6）：transport の終端を確かめてから interrupted にする。
  - **強制中断の分類**（競争 F7）：中断（非終端）とし、Mastra の条件を読み替えた。
  - **新しい turn との競争**（競争 F8、Fable 懸念 7）：会話ごとの active を 1 つにし、確認を出し、同じ tx にした。
  - **batch の途中の継ぎ目と計数**（実現性 F3・F4）：checkpoint の中身に足し、PR 5 で loop の入口を足す。
  - **basis**（実現性 F5）：`AnalysisReadBasisEntryV1` を F0-lite-A に入れ、basis の無い結果は外す。
  - **対の維持と注入の stub**（実現性 F6）：置き換えにし、stub も basis に入れた。
  - **束ねる値**（実現性 F7、安全 F3）：台帳の値を使う。
  - **file:line の誤り**（実現性 F8、Fable の「記録の不正確」）：第 2 節を直した。legacy の ask_user に期限が無いことを足した。
  - **承認の記録**（整合 F1、Fable B6）：第 3 版では v1 で記録しないとした。その後、問 22・23 で記録する形に改めた（DR-A3-14）。
  - **roadmap の読み替え**（整合 F7）：F0-lite を A と B に分け、docs の PR に roadmap の注記を入れる。
  - **送信先の変化**（Fable 懸念 11）：endpoint の識別子が違えば再開しない。
  - **ADR 008 の追補**（Fable 懸念 12）：第 5 節に足した。
- Fable の問 3 の判断：
  - PR 1（docs）は、上を入れれば進めてよい。
  - PR 2 は、列に効く点が文書で決まってから。第 3 版で決めた。
  - PR 4・5 は、残りの全部、B6 の照合、ユーザーに見せる点が条件。
- **Mastra の担当の第 3 版の照合（2026-11-27）**：
  - (1) 強制中断を中断として記録すること、(3) 期限切れでも Interaction を pending のままにすること、(4) MP-9 の前は resumable を偽にすることは、合意。
    - Mastra の owner は、「中断の記録」と「終端の記録」を別々の操作として 1 回ずつ呼ぶ。turn と audit は、今どおり終わる。
  - (2) 台帳の時点への異論を受けて、capability の発行の時点でなく、tool の呼出しを受け取った時点に直した（DR-A3-4、ADR 008 の追補 1）。
- 第 8 節の「Mastra の担当」の (4) にある「再起動の後の回答は、新しい Run の中で受ける」は、範囲の拡張で置き換わった。今は、同じ Run の再開の中で受ける。

### 第 3 版の Fable の再確認（2026-11-27、888b20e2e を点検）

- 結論：
  - PR 2 は、列に効く B1・B2 と、K1・K2 を決めれば進めてよい。
  - 台帳の時点の変更（888b20e2e）は、blocker でない。
- 第 3 版の後の直し（この commit）：
  - B1：`finalizing` に予定の終端と assistant の行の id を持たせた。保存は id で冪等にし、回収の判定を定めた（DR-A3-11）。
  - B2：`not_resumable_reason`、`resume_block_detail`、`resume_blocked_at` を足した。門は status と `interrupt_reason` を変えない。写しの中の非終端の行を倒す値を足した。
  - K1：version を上げるのは状態の変更だけにした。
  - K2：AI Audit とのつなぎは `audit_execution_ids` の列にした。
  - K3：`waiting_approval` を active の index に入れた。
  - K4：冪等の key は `idempotency_requests` に置く。
  - PR 4・5 の前の懸念は、DR-A3-11a に書いた。
  - 写しの 2 経路（復元の前の退避、migration の前の snapshot）も、途中の状態を空にする（DR-A3-7）。
  - 同期フォルダの上の回収は、古い行に限った。
  - lock は、Native が Rust の `File::try_lock` で握る。
- ADR の直し：
  - ADR 007 の追補 5 を、経路ごとに書き分けた。
  - ADR 008 の追補は、次のように直した。
    - 台帳から capability を発行し直す経路を置かない（読む tool は capability を使わない）。
    - stage の tool を、変更系と同じ扱いにした。
    - token は保存せず、状態だけを保存する。

## 9. 画面で見える挙動（ユーザーに見せる）

PR 5 の画面を作る前に、次をユーザーに見せる。

1. **中断の表示**：起点の会話に「中断」と、「続ける」「破棄」の操作を出す。破棄の置き場所と文言を見せる（統合者の注 1）。
2. **新しく送るとき**：中断した実行がある会話で、送信・再生成・message の削除・会話の消去をすると、確認が出る。「中断した実行を破棄して進めますか」。
3. **続けられない場合**（「続けられない」とその理由を出す）：
   - 中断の間に非公開にした項目または hidden にした Phase の内容を、その実行が AI に露出していた（解除された項目または注入）。「続ける」は出さず、破棄はできる。画面では「項目または Phase」とする（問 78-1）。
   - 公開 base の項目で tool の結果だけが露出し、その後 Phase だけが hidden になった回は続けられる（tool の結果には base の文しか出ていない）。露出した base 自体が hidden になった回は続けられない（`blocked_hidden`）。
   - backup、復元の前の退避、migration の前の snapshot から戻した。
   - 途中の状態を書けなかった。
   - CLI、Codex App Server の実行。（問 78-2(f) で、これらの「記録だけ」の行は落とす＝PR 5 の帯の対象外。DR-A3-31）
   - 当面の Mastra の経路。
4. **再開を止める場合**：再開の門で止まったときは、理由を出す。後で再試行できる。
   - endpoint や model が変わっていた。
   - license、policy、送信先の制限に当たった。
5. **落ちる直前の生成**：途中まで出ていた出力は消え、最後の切れ目からやり直す。provider への送信と費用は、もう一度かかる。
6. **実行中だった変更系の tool**：再実行しない。AI には、commit 済みか未実行かを伝える。`run_app_command` などは「結果が分からない」と伝える。
7. **中断の間に変わった場面や項目**：その結果だけを外して、AI に知らせる。
8. **同期フォルダの上の workspace**：中断の検出が遅れることがある。別の PC からの引き継ぎの下限は案 1 の 30 分（旧：24 時間。DR-A3-30 / 問 72 で 30 分に）。同じ PC の異常終了後も、他 owner の回収は最後の活動更新から一律 30 分を下限とする。30 分の下限を過ぎた後、帯の状態を読むときに間引いて 1 回再試行し、回収が成立してから帯が出る。帯が出るまでの待ちは 30 分を超えうる（DR-A3-31 の Q4、問 77-2）。文言の確定は旗の前に提示する。
9. **承認待ちで中断した実行**（問 22・23）：再開すると、承認のカードを起点の会話に出し直す。承認すると、main が確かめ直してから書き換える。年表の承認のカードも同じ。

### 回答（2026-11-27、AskUserQuestion）

- hidden：「続けられないとする (推奨)」。
- backup：「backup には入れない (推奨)」。
- 新しい送信：「確認してから破棄 (推奨)」。
- 3 点とも第 3 版の設計（DR-A3-6・DR-A3-7）と同じ。
- 破棄の置き場所と文言（1）は、画面の PR の前に、改めて画面の形で見せる。

### 提示（2026-11-28 20:31、利用者向けの本文。当時は返事待ち。問 72-2 の回答は DR-A3-31）

11-27 の本文では一部しか示していなかった。11-28 の昼に「提示は PR 5 の条件」と伝えたのは、この文書の冒頭（PR 4・5）と食い違っていた。次の 15 項目を示した。

- 回答済みの点（確認として再掲）：中断の帯と呼び方・置き場所・破棄の確認、期限なし。新しい送信・再生成・削除の前の確認と破棄。破棄の前に会話へ残す（非公開の項目を読んでいた回は依頼文だけ）。中断の間に変わった結果を外して知らせる。承認待ちを記録して出し直す。
- 本文で伝えたことがある点：非公開・backup と写し・CLI・Codex App Server の回は続けられない。途中の出力は消え、送信と費用がもう一度かかる。同期フォルダでは検出が最長 24 時間遅れる。（のち DR-A3-30 / 問 72 で下限 30 分）
- 今回が初めての点（異論を待つ）：
  1. 読んだ内容を確かめきれない回は、依頼文だけを残す（A3 の判断）。
  2. 会話の削除と全履歴の削除では何も残さない（M4 と A3 の読み）。
  3. 途中の状態を保存できなかった回と、当面の Mastra の経路の回は続けられない。
  4. 接続先・model の変更や、license・AI の利用方針・送信先の制限では、再開せず理由を出す。後で再試行できる。
  5. 実行中だった書き換えの tool は再実行せず、反映の有無を AI に伝える。`run_app_command` とレイアウトの適用は「結果が分からない」と伝える。
  6. 承認を 30 分待つと中断になり、後から承認できる。
  7. 失敗で終わるはずの回が保存の途中で落ちると、「途中で止まりました」と出る。
- 案として示した点：発言の編集して再送と A/B の採用でも、同じ確認を出す（問 72-3 で回答済み。DR-A3-31）。
- 訂正（2026-11-28、M4 の担当の指摘）：承認待ちで中断した回を再開するとカードが出直すのは、legacy の経路に限る。Mastra の経路の Run は、MP-9 と再入の実証が済むまで再開できない（DR-A3-8。実証の担当は Mastra）。次の利用者向けの本文で伝える。

## 10. Mastra 旗 M 前提 4 の実装判断

- DR-A3P-1：期限切れ後も、記録済みの Mastra Run に限り `finalized`／`closed` の遅延通知を処理し、DB の終端記録が成功した場合のみ受付から外す。メモリ上の期限だけでは生存判定しない。
- DR-A3P-2：中断・未完了状態が `unknown` または DB 読取不能なら、legacy の変更系道具へフォールバックしない。破棄を作者が選べる経路は維持し、旗閉鎖時の通常送信は変えない。
- DR-A3P-3：送信時点の実効道具定義に書換え／計画更新の道具が無い場合のみ Mastra 限定外の応答送信を許す。外部 MCP の変更能力を判定できない CLI は許可せず、中断状態の保留データは保持する。
