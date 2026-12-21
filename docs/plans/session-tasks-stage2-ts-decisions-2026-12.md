# SessionTasks 段 2 ②（TS）の判断記録（2026-12-20）

- 状態：実装の前の判断（GDX-PRECHECK-001）。編集の前に残す。push しない。統合が点検して利用者の確認を得てから merge する。
- 基点：① の枝 `pi/sessiontasks-stage2-rust`（head `f443ffedd`）。① は未 merge。② は ① の上に積む。
- 正本：段 2 の precheck（リポジトリの外の handoff 文書 `sessiontasks-stage2-ts-precheck-20261220.md` の §2〜§6）、段 2 の precheck r2（同じく handoff。§2(3) 必須の防御、§2(4) 受入れ 20 件）、回答票の問 469・470・471、統合の指示（12-20）。以下の「統合の決定 n」は precheck r2 の番号。
- 設計の正本：[段 2 の設計](release-b-session-tasks-design.md)（DR-RB-2・DR-RB-3・DR-RB-4）、[ADR 008](../adr/008-agent-default-mode-and-write-approval.md)。

## 1. 利用者と統合が決めたこと（前提）

- **問 469**：① を draft の PR にする。merge は、② の持ち越し 3 条件（呼出し側の stagingId の破棄、同じ会話の照合、`main_complete_applied_proposal` を製品から呼ばないこと）が入った後。
- **問 470**：読みを「作者本人の作品内の読み取り」の区分に入れない。手順の読みは main だけで行い、画面からは呼べない。区分の一覧は変えない。
- **問 471**：ADR 008 の追補は、名指しの 2 本だけ。`get_session_plan`（読み・承認なし）と `update_session_plan`（新しい効果の値 `plan`、承認なし）。`request_task_grant` は含めない。手順は作品の本文・版を変えず、完了は決めた条件を満たす時だけ。手順の題・条件の書き換えと削除はできない。2 本以外へ広げる、承認の有無を変える、作品の内容に及ぶ場合は、あらためて伺う。

## 2. 判断（D 番号つき）

| ID | 判断 | 根拠 |
| --- | --- | --- |
| D1 | 読みも書きも main の束ねで行う。`session_work_main` は NAPI_COMMANDS・renderer の IPC・台帳（own-data-read）のどれにも載せない。 | 問 470、統合の決定 3、precheck §2.2 A |
| D2 | `get_session_plan`（読み・`none`）は、main が `read_plan` を呼ぶ。Mastra の許可一覧（`agentRuntime.ts` の `MASTRA_AGENT_TOOL_ALLOWLIST`）にだけ足す。manifest の read には入れない（派生集合に入らない）。 | 統合の決定 5、受入れ 10。ADR の「read / none」は分類の説明で、manifest の項目ではない |
| D3 | `update_session_plan` の分類（capability `write`、effect `plan`、approvalMode `none`）。**manifest に入れるかは未決（U3）。** 入れると、`toolDefinitions.test.ts:189` の「legacy の定義と manifest の完全一致」と、`toolManifest.test.ts:53` の 44 件の golden（reviewed）が変わる。入れない場合、Rust の build 検査は `plan` を見られない（`ui` と同じ形にならない）。 | 問 471、ADR 追補案（precheck §4）、受入れ 10。**統合へ** |
| D4 | 両方の道具の実行は main の束ね（Mastra の turn owner の読みの経路と同じ形）。renderer の executor と IPC を通らない。承認の要求（capability）は発行しない。 | precheck §2.3 W1、受入れ 5 |
| D5 | 会話と作品の identity（projectId・chatSessionId）は turn の identity（turn owner が持つ）から取る。AI の引数に同名の鍵・`op`・`executionId` が入っていたら、拒む。payload は、検証した項目だけで組む（spread しない）。 | 受入れ 8、統合の決定 4、助言 6 |
| D6 | 新しい plan_id・task_id は main が発行する。AI の引数では受け取らない（作成時）。既存の task_id は、`get_session_plan` の結果から AI が渡し、Rust が照合する。 | 受入れ 8、設計 118–119 行 |
| D7 | 引数の配列と文字列の長さは、N-API に入る前に TS で拒む。Rust の上限は**文字数**（`chars().count()`）で、title は 1〜200、criterion は 0〜500、status_reason は 0〜200、NUL は拒否（`write.rs:37–52`、421–422）。TS も同じ数え方（コードポイント）で揃える。手順の件数は 50（`write.rs:13`）。 | 受入れ 13、P2-6（助言 8 の確認済み） |
| D8 | 状態の遷移（DR-RB-2）と `done` の条件（DR-RB-3）は、TS では判定しない。Rust の `rules.rs`・`set_task_status_agent`（① の試験で確認済み）が強制する。TS は値の形だけを検証する。 | 設計 DR-RB-2・3、§2(3) |
| D9 | 同じ応答の中で、提案（`propose_scene_body`）と `done` が並ぶ時、`done` を拒む。main は応答の全部の呼出しを受け付けてから実行する。 | 受入れ 7、設計 117 行 |
| D8a | **stagingId の発行と上書きは、全ての提案で無条件。** main が turn owner（`mastraTurnOwner.ts` の capability を記録する所、1046〜1058 行付近。`turn.identity` を持つ）で発行し、capability の記録（main の memory）に持つ。`bindMainOwnedAgentMutation` で payload の stagingId を必ず上書きし、renderer と AI の欄は落とす。renderer は自分で stagingId を作らない（`src/features/agent-writes` は受け取った値だけを使う）。 | 持ち越し 6.1、受入れ 16、助言 1・11 |
| D9a | 提案の受付（結び付け、旧 D9。D9 の重複を改番）：提案の呼出しを受け取った時点（D8a と同じ場所）で、同じ会話の active な plan の `in_progress` 手順を数える。1 件なら、pending の link（`tool_call`・`stage`・`pending`）を提案の呼出しより前に書く（`main_record_task_link`、会話は `turn.identity` から）。**0 件・2 件以上なら、この提案を拒む**（D10 の範囲のみ）。 | 受入れ 9、20、設計 177 行、統合の決定 4（案） |
| D10 | D9 の件数の規則は、**会話に active な plan がある時だけ**適用する。plan が無い会話の提案は、従来どおり手順に結ばない（設計の限界の行、DR-RB-3）。 | **要確認（U1）**。統合の決定 4 が「案」のため、範囲を読みで決めた |
| D11 | 提案の結果で、同じ link の outcome を更新する（同じ ref の再記録）。成功は `proposed`、renderer が拒んだ・失敗したは `failed`。反映・取り消しは本文の経路（`record_prose_outcome_in_tx`）だけが決める。 | ① の `links.rs`（同じ ref は outcome の更新）、受入れ 1・6 |
| D11a | **結果不明の扱い（案・U4）。** pending のまま残る場合：turn の停止・失効（失効の後の例外は D67）、capability の期限切れ、renderer が呼ばない。pending・結果不明の link がある間は、AI は `done` にできない（DR-RB-3 の既存の条件）。作者は手で `done` にできる。自動では閉じない。`authority-revoked`（拒否の回答）で renderer が「実行しなかった」と返した場合だけ `failed` にする（main の回答の時点の確認が拒否の回答を落とした時も同じ。結果の回答を落とした時は pending。D67）。この例外の範囲は D14 の注記（統合の了承、12-20）が正：pending→failed の 1 種だけ（D67）。 | 設計 DR-RB-3、r2 の未決（261 行）、助言 10 |
| D12 | 同じ会話の照合は、結び付けの書込みを `main_record_task_link` だけで行う（`require_plan_chat` が照合する）。逆引きの SQL（`links.rs` の ref だけで引く）は、TS から使わない。 | 持ち越し 6.2 |
| D13 | `main_complete_applied_proposal` は製品のコードから呼ばない。静的試験で、呼出し元が store_tests だけであることを固定する。 | 持ち越し 6.3（推奨の 1 つ目） |
| D14 | 停止・turn の失効では、読み・書き・結び付けを拒む（`hooks.assertLive` を呼出しの前後に置く）。再開で書込みは再実行しない。【注記・例外（統合の了承、12-20）】D11a の例外として、main が既に作った pending の link の outcome を pending→failed に更新する 1 種だけは、失効の後も書く。これは AI の呼出しに起因する書込みではなく、main の記録の整合（宙に浮いた pending を残さない）のため。他の値への更新（proposed・applied など）、新しい link の作成、AI の呼出し（get_session_plan・update_session_plan）は、失効の後も拒む（D67）。 | 受入れ 11、§1.5、D11a |
| D15 | **旗は main 側だけに置く。** 既定は閉じ（`SESSION_PLAN_TOOLS_OPEN = false` 相当、main の `mastraTurnOwner` が見ている門の隣）。閉じている時は、main が 2 本の名前を提示せず、呼ばれても拒む。renderer は変更しない（renderer は信頼しない側。道具の名前を足さない）。旗を開けるのは利用者の確認の後。 | 助言 2、設計 DR-RB-4（Mastra の経路だけ）。**U2** |
| D16 | 履歴の復元：`get_session_plan` の保存結果は、M4 の読みと同じく `CHANGED_SOURCE_RESULT` に置く（`durableMemoryHistory.ts:113` の `readTools` に足す形、または同等の集合）。`update_session_plan` は既存の書込みの扱い。手順の文が、古い結果として再注入されるのを減らす。問 458 の範囲（手順の文の送信は承認済み）の内側。 | 助言 7（`durableMemoryHistory.ts:21・113` を読んだ） |
| D18 | ADR 008 の追補は、問 471 の文言で書く（名指しの 2 本、`plan`、`request_task_grant` の除外、広げる時は確認）。 | 問 471、統合の決定（ADR 案は設計 220 行の範囲で了承） |
| D18b | 起動 JS：renderer に変更を入れない（D15）。shared の名前の集合（`mastraAgentTurnWire.ts`・`chatTurnMastraEngine.ts` が読む）に、段 2 の名前を足さない。main 側の module に置く。測定は 3 回（編集の前の基点、shared を触った後、段 6 の後）。増分は独立した commit で報告する（非 H2 の共有の枠 +4,096 B。統合の数字：余り 325 B、MapPanel 4 B）。 | precheck §5、助言 3、`startup-js-ci-log-is-truth` |
| D19 | `toolManifest.ts` の静的 import を増やさない（manifest の JSON の項目が増えても、名前の集合を main の module に置く）。 | precheck §5 |
| D20 | 道具の説明文は AI への指示なので、品質規則（grimodex-author・grimodex-impact-gate）の対象。② では説明を短くする。品質ゲートの実施時期は **U5**。 | AGENTS.md（AI 指示は品質ゲートの対象） |

## 3. 信頼境界（GDX-PRECHECK-001）

- **信頼するもの**：作者本人の操作、アプリの本体（main・Native）、turn の identity（main が発行し、turn の開始時に受け取って turn の間は保持する値。AI は渡せない）。
- **信頼しないもの**：AI の出力と引数、作品や外部の文章に仕込まれた指示、保存された手順の文、renderer の入力。
- **新しい口**：main 専用の N-API（`sessionWorkMain`）。renderer の IPC には載せない。静的試験で固定する（受入れ 5）。
- **外へ出るもの**：手順の題・条件・理由が AI の提供元へ（問 458）。送信先は増やさない。
- **守る誤り**：AI が条件を満たさずに手順を完了にする；AI が自分の条件を弱める；古い版への書込み；別の作品・別の会話への書込み；renderer や AI の stagingId で結び付けをすり替える；止まった turn からの書込み。
- **対象外**：MCP 経由の提案（独立した経路で、この枝は触らない）；OS 層の改ざん；AI 提供元の保存方針。

## 4. 受入れの担当（段 2 の受入れ 20 件のうち、②）

- ② が担当する：5（renderer から呼べない・静的）、7（同じ応答の done）、8（identity と ID を引数から受けない）、9（in_progress の件数）、10（派生集合に無い・静的）、11（停止・失効）、13（上限・N-API の前で拒否）、14（active だけ・link の ID を返さない）、16（stagingId の上書き）、20（pending の先行）。
- ① の DB 側で済んでいる：1・2・3・4（一部）・6・12・15・18・19。② の試験で重ねて確かめるものは、試験に入れる。
- 対象外：17（MCP。この枝は MCP の crate に触れない）。

## 5. 未確認・伺う点

- **U1（統合）**：D9・D10。件数の規則（`in_progress` が 0 件・2 件以上で提案を拒む）を、active な plan のある会話だけに適用してよいか。全会話に適用すると、手順を使わない会話の提案が止まるため、範囲を狭めた。段 5（提案の受付）はこの返事を待つ。
- **U2（利用者）**：D15 の旗（main 側、既定は閉じ）。開けるのは利用者の確認の後。この枝では開けない。
- **U3（統合）**：D3 の manifest への入れ方。`toolDefinitions.test.ts:189` は「legacy の定義と manifest の名前が完全一致」、`toolManifest.test.ts:53` は 44 件の golden。(i) manifest に入れ、parity の試験を「Mastra だけの名前（段 2 の 2 本）」を明示して除外し、golden を 45 件に改める。(ii) manifest に入れず、`plan` の分類は ADR と main の表にだけ置く（Rust の build 検査は `plan` を見られない）。**推奨は (i)**。ただし試験の契約を改めるため、統合の判断を仰ぐ。段 2 の manifest 部分はこの返事を待つ。
- **U4（統合）**：D11a の結果不明の扱い。pending が残るのは、Stop・失効・期限切れ・renderer が呼ばない場合。案は「自動では閉じず、AI は done にできず、作者は done にできる」。
- **U5（統合）**：D20 の道具の説明文の品質ゲート（grimodex-author・grimodex-impact-gate）を、② の PR の前に回すかどうか。
- **FYI（統合）**：D16 の履歴の扱い（`get_session_plan` の保存結果を、読みと同じ `CHANGED_SOURCE_RESULT` に置く）。境界の決めとして記録する。反対があれば U4 と束ねて返す。

## 6. 順序（コミットの計画）

0. 編集の前に、起動 JS の基点を測る（`/tmp` の作業場。基点が CI の値と一致することを確かめてから）。
1. この判断記録（docs のみ）を commit する。
2. ADR 008 の追補（問 471 の文言。名前と範囲は U3 と無関係）。manifest の `plan` 効果、TS と Rust（build.rs）の検査は U3 の返事まで止める。
3. main の読み（`get_session_plan`）：Mastra の許可一覧、履歴の扱い（D16）、静的試験（NAPI_COMMANDS と renderer の import に無い。受入れ 5・10・14）。
4. main の書き（`update_session_plan`）：ID の発行（D6）、上限（D7）、identity と引数の拒否（D5）、同じ応答の規則（受入れ 7）、停止・失効（D14）、受入れ 8・11・13。起動 JS を測る（shared の変更の後）。
5. 提案の受付（U1 の返事の後）：stagingId の発行と上書き（D8a）、pending の先行と outcome の更新（D9・D11）、件数の規則（D10）、既存の spec の期待（161・184）の改訂。受入れ 9・16・20 と持ち越し 3 条件の試験。
6. 旗（D15、既定は閉じ）：main 側の門と、閉じている時の拒否の試験。
7. 起動 JS の測定（段 6 の後。独立した commit で報告）。

各段の後に、対象の試験を Node 22 で流し、Rust の検査（`cargo-fast.sh` の下、`heavy-build.lock`）を回す。mutation の前に、この判断記録を読み直す。

## 7. 統合の返事と決定（12-20、d7387c69c への回答）

本節は 5 節と 6 節を置き換える。5 節の U1〜U5 は下のとおり決まった。

- **U1（了承）：** 件数の規則は、active な plan がある会話だけに適用する。`in_progress` が 0 件・2 件以上なら提案を拒む。拒否の文は固定文にする（例：「in_progress の手順を 1 件にしてから提案してください」）。手順の題・条件の文は入れない。release-limits 用に 1 行（文面と発生条件）を報告に付ける。段 5 は進めてよい。
- **U2（了承）：** 旗は main 側だけに置き、既定は閉じ、renderer は変えない。この枝では開けない。開けるのは利用者の確認の後（統合が伺う）。
- **U3（(i) に決定）：** manifest に `update_session_plan` を入れる。問 471 で利用者に「ほかの道具に plan を付けるとビルドの検査が拒む」と約束しているため、(ii) では守れない。条件は次のとおり。
  1. parity の除外は名前の定数にする（`get_session_plan` と `update_session_plan` の 2 本ちょうど）。「除外の集合がこの 2 本と一致する」試験を足す。3 本目が増えたら赤になる。
  2. golden は 45 件に改める。diff は「追加の 1 件だけ」にし、PR 本文に示す。
  3. plan 効果の道具が、capability の発行・承認の経路・renderer の executor・MCP の道具の一覧に出ないことを、静的試験で固定する。
  4. TS と Rust（build.rs）の両方の検査が、他の道具の `plan` を拒む試験を持つ。
  5. manifest の JSON は renderer の起動 graph に入る見込みなので、増分を測って報告する（非 H2 の枠 +4,096 B 内。独立 commit）。
- **U4（了承）：** 自動では閉じない。AI は done にできない。作者は done にできる。`authority-revoked` で renderer が実行しなかったと返した時だけ `failed` にする。release-limits 用に「結果不明の pending は、作者が閉じるまで AI の done を止める」を 1 行報告に付ける。
- **U4 の (a) の後の行（12-21）：** pending は作者が反映も破棄もできる。failed は反映を拒む（failed→applied は Conflict）。release-limits 用に「反映の経路によっては、手順の完了の根拠にならない」を併せて付ける。pre-(a) の「反映できず、破棄だけ」は使わない。
- **U5（軽い品質ゲートは PR の前、LLM の影響評価は旗を開ける前）：** 説明文は grimodex-author の手順で短く書き、`test:quality` と関連の検査を PR の前に通す。LLM を使う評価の実走（API 費用）は、旗が閉じている間は説明文が AI に出ないため、旗を開ける前の条件として PR 本文と本記録に書く。impact-gate の skill が PR 前の実施を必須にしているかは、skill を読んで確かめて報告する（未確認）。
- **FYI（D16）：** 了承。
- **順序：** 段 2（manifest と ADR）→ 3（読み）→ 4（書き）→ 5（提案の受付）→ 6（旗）→ 7（起動 JS の測定）。push はしない。
- **起動 JS の基点：** origin/master `a362f9516` が CI の値（初回 1,241,894、MapPanel 100,691）と一致することを、/tmp の作業場で確かめてから比べる。5b の merge の後は基点が変わる（5b は +182 B、MapPanel +5 B）ので、測るたびに基点を取り直す。/tmp は `df -i` で 20 万以上の空きを確かめる。

## 8. 段 2 ②の実装の記録（step 2：manifest の `plan` 効果）

6 節の起動 JS の測定の方法（cp -a の複製）は、統合の 12-20 の指示で改めた。node_modules は Pub-G Gap の `nm-real` からの hard link（`cp -al`）にする（Pub-G Gap の許可の条件つき。nm-real は書かない、ビルドは複製の中だけ、同時は複製 2 本まで、測ったら自分の複製を消す）。

step 2 で決めたこと（編集の前の判断は本節の表に書き、実装の後に変えた点は下に足す）。

| ID | 決定 | 理由・範囲 |
|---|---|---|
| D21 | 既存の試験「MUTATING_TOOL_NAMES は MUTATING_EXECUTORS と一致する」（toolExecutors.test.ts）の例外は `update_session_plan` の 1 本だけ。例外は名前で固定し、ほかの道具が executor を持たずに遮断集合に入れば赤になる。 | 手順の道具は renderer の executor を持たない（D1・D4、U3(3)）。Hermes の遮断には入れる（本文の `<tool_call>` で手順を書き換えさせない。Rust の遮断集合の注記とも一致させる）。 |
| D22 | build.rs の一件ごとの検査を `src-tauri/crates/grimodex-ai/tool_manifest_rules.rs` に移す。build.rs と、試験専用の lib.rs（`#[cfg(test)]` の `#[path]`）が同じ規則を読む。生成物（`HERMES_READ_ONLY_TOOL_NAMES`・`HERMES_BLOCKED_TOOL_NAMES`）は元の build.rs と同じ。 | `plan` を他の道具に付ける負の試験を、Rust の側でも持つ（U3(4)）。TS の側は toolManifest.test.ts。 |
| D23 | `hermes_blocked_tool_names_are_frozen` の期待値に `update_session_plan` を足す。 | 遮断集合は manifest の非 read から派生する。TS の `MUTATING_TOOL_NAMES` も同じ。 |
| D24 | 静的試験（electron/shared/sessionPlanTools.static.test.ts）の対象は、renderer の `src/` の製品 source、`electron/main/ipc.ts`（capability の発行）、承認の経路（`electron/main`・`electron/shared` の approval・mainGrant・authorityRequest・humanApprovalGuard の製品 file）、`grimodex-mcp` の `.rs`。`MASTRA_AGENT_WRITE_TOOL_NAMES` にも入れない。 | U3(3) の 4 箇所を読んで固定する。段 3・4 で main の binding を足すと、名前はその binding と Mastra の経路にだけ現れる（対象の file には入れない）。 |
| D25 | `update_session_plan` の `requiredPolicy` は `chat`。非 read の道具に必須の欄で、既存の ui の 3 本と同じ値。`isAgentToolPolicyAllowed`（ipc.ts）は `AGENT_TOOL_COMMANDS` の policy を引き、manifest の欄は読まない。 | 欄の意味を取り違えないため。main の chat ポリシーの判定を段 4 で入れるかは、段 4 の判断記録で決める（未決）。 |
| D26 | legacy の定義（`AGENT_TOOLS`）と capability の発行（`agentAuthorityCapabilities`）には入れない。ui と同じく manifest にだけ入れる。golden は 45 件、diff は「追加の 1 件（`plan: ["update_session_plan"]`）」だけ（U3(2)）。 | U3(1)〜(2)。parity の除外は `SESSION_PLAN_TOOL_NAMES`（2 本ちょうど）。 |

U3 の文言に無い実装上の調整は二つ。D21（既存の drift 試験の例外 1 本）と D22（build.rs の検査の共有 module）。どちらも段 2 の報告で示す。

## 9. 段 3 の実装の記録（step 3：main の読み `get_session_plan`）

統合の決定（12-20、段 3 の範囲の分け方）：読みの部品は今の段に入れる。owner の振り分けと wire の受付は段 6 の門と一緒に入れる。PR の前に、実際の turn owner（`mastraTurnOwner.ts`）を通る結合試験を 1 組入れる。

| ID | 決定 | 理由・範囲 |
| --- | --- | --- |
| D27 | 読みの束（`createSessionPlanReadBinding`、段 3 の時点では `electron/main/mastra/sessionPlanRead.ts`。段 6 で `electron/main/sessionWork/` へ移した、D70）は、turn から渡す projectId・chatSessionId だけを N-API に渡す（op は `read_plan` 固定）。AI の引数が一つでもあれば、N-API を呼ぶ前に拒む（`SESSION_PLAN_INPUT_INVALID`）。 | 受入れ 8（scope を AI から受け取らない）。 |
| D28 | 結果は `parseSessionPlanReadResult` で形を検査し、AI に渡す欄だけを作り直す（planId・version、各 task の taskId・version・title・criterion・expectsWrite・status・statusReason・doneBy）。link の id は残さない。形が違えば `SESSION_PLAN_RESULT_INVALID` で閉じる。 | 受入れ 14（link の id を AI に渡さない）。Rust の上限（手順 50、題 200・条件 500・理由 200 の code point、status の値）を読む側でも閉じる。 |
| D29 | `NapiBackendLike.sessionWorkMain?` を main 専用の任意の欄として足す。NAPI_COMMANDS には入れない（静的試験で固定）。 | DR-RB-4 の経路。段 2 の `advanceChatRuntimeThreadHistoryRevision?` と同じ形。 |
| D30 | 停止・失効は、N-API を呼ぶ前と呼んだ後の両方で `assertLive` で確かめる。呼んだ後に落ちたら結果は捨てる。 | 受入れ 11 の読み側。 |
| D31 | `MASTRA_AGENT_TOOL_ALLOWLIST` に get_session_plan を足す（update_session_plan は段 4 まで入れない）。bundle 試験の完全一致は、この一件を足した形に直す。 | 統合の承認範囲（Mastra の allowlist）。 |
| D32 | 履歴の再入（`durableMemoryHistory.ts`）の readTools に get_session_plan を足す。保存された結果に source の基準が無ければ、再入で変更済みとして置き換える。試験を 1 件足す。 | D16。 |
| D33 | owner の振り分け（`mastraTurnOwner.ts` の tools の受付）と wire の受付（`mastraAgentTurnWire.ts` の `MASTRA_AGENT_TURN_START_TOOL_NAMES`）は足さない。現状、turn 開始の wire の検査で get_session_plan は拒まれ、owner には届かない。 | 統合の分け方。段 6 の門（既定で閉じる）と一緒に入れる。 |
| D34 | 道具の説明文（英語）は、grimodex-author の手順での点検が未了。段 3 の時点では仮の文。PR の前に点検する。 | D20。AI 指示は動作契約として品質の門を通す。 |
| D35 | 統合の条件の結合試験（turn owner を通る。flag を開いた状態で get_session_plan → update_session_plan → 受入れ → outcome 更新。flag 閉じた既定では両名が現れず、呼ばれても拒む。停止と権限失効でも拒む）は、段 4・5 の部品が揃ってから入れる。段 3 では入れない。PR の前の条件として残す。 | 統合の返事（段 3 の範囲の分け方）。受入れと outcome 更新が無い段階では、試験が通る流れを作れない。 |
| D36 | 書込みの道具は 1 本（`update_session_plan`）で、`action` で 4 種（`add_tasks`・`set_task_status`・`reorder_tasks`・`raise_expects_write`）に分ける。各 action で許す鍵は決まっていて、それ以外の鍵は拒む（identity、`op`、`executionId`、`doneBy`、`actor`、`planId`、作成の `taskId` を含む）。 | 受入れ 8（identity と ID を引数から受けない）、D5。DR-RB-4 の「手順の追加・並べ替え・状態の変更」の範囲。 |
| D37 | 作成（`add_tasks`）の planId と task の taskId は main が発行する。planId は、会話に active な plan があればその ID（`read_plan` で読む）、無ければ新しい ID。task の taskId は毎回新しい ID。 | D6、受入れ 8。Rust の `add_tasks` は active な plan があれば、引数の planId を使わない（`write.rs` の active_plan の分岐）。 |
| D38 | 件数の上限は N-API の前に TS で見る：配列は 1〜50、active な plan の手順数（取消し済みを含む）＋今回の件数が 50 を超えれば拒む。正本は Rust の上限（`write.rs` の `MAX_TASKS`）。上限は新しく足す操作だけに掛ける。取り消しで 51 件以上になりうるため、読みは 51 件以上も読む（読む側は健全性の上限 500 件だけ。Rust の読みに件数の上限は無い。統合の決定 (a)、12-22）。 | 受入れ 13、D7。取消し済みを数えるのは Rust の数え方と同じ。 |
| D39 | 文字数はコードポイント（`[...s].length`）で数え、NUL と単独サロゲートを拒む。題は 1〜200、条件は 0〜500（省略可）、理由は 0〜200、ID は 1〜256。 | D7、Rust の `validate_text`。単独サロゲートは Rust へ渡す前に拒む（壊れた 1 行で読み全体が落ちた教訓）。 |
| D40 | 状態の遷移・done の条件・cancel の条件は TS で判定しない。Rust が強制する。TS は値の形だけを検査する。 | D8、DR-RB-2・3。 |
| D41 | 同じ応答の done の規則（受入れ 7）は、応答の全部の呼出しを受けてから判定する関数（`sameResponseDoneRefusals`）として置く。提案の道具は `propose_scene_body` と `propose_setting_change` の 2 本（後者を数えるのは保守側の判断）。owner への接続は段 6 の門と一緒に入れる。 | D9、受入れ 7。1 件ずつの呼出しでは同じ応答を見られない。**統合へ（方針の分かれ目）**。 |
| D42 | 書込みの前に、owner の確認（停止と chat 方針）を `assertAuthority` として注入し、呼ぶ。道具の実行の前にも chat 方針を見る（送信の前だけでは足りない）。読みの束（段 3）も同じ形に改める。束は方針を自分で読まない。 | D25 の判断（段 4 で決める）。既存の確認（`mastraTurnOwner.ts` の `assertTurnAuthority`）を再利用し、重ねて作らない。 |
| D43 | N-API のエラーは固定のコードに写す（`version-conflict` → `SESSION_PLAN_VERSION_CONFLICT`、他 → `SESSION_PLAN_REFUSED`）。Rust の文面は AI に渡さない。成功の戻りは `null` だけを認める。 | 信頼境界（内部の文面を AI と UI に出さない）。adapter は束の例外の文面を UI の summary に出す。 |
| D44 | 結果は `{ok:true}` だけ（add_tasks は main が発行した taskIds を返す）。手順の題・条件は返さない（読みは `get_session_plan`）。 | 受入れ 14 の趣旨。最小限にする。 |
| D45 | 許可一覧に `update_session_plan` を足す（D31 の予定どおり段 4 で）。owner への振り分けと wire の受付は足さない（段 6）。 | D31・D33。 |
| D46 | 道具の説明文は短く英語で書く。grimodex-author の点検は PR の前（D34、U5）。 | D20。 |

## 10. 段 5 の判断（提案の受付、D47 以降）

統合の承認（段 5 の進め方と条件 (a)〜(d)）に従う。mutation の前にここへ書く。

| ID | 判断 | 根拠 |
| --- | --- | --- |
| D47 | stagingId は `propose_scene_body` の全ての提案で main が発行し、bind で payload の値を必ず上書きする。AI の引数と renderer が送った値は無視する（拒む形は採らず、一本に固定）。 | 統合の条件 (a)、受入れ 16、持ち越し 6.1 |
| D48 | 発行の場所は ipc の capability の記録（`issueAgentAuthorityCapabilitiesForSender` が record を作る所）。`AgentAuthorityCapabilityRecord` に `stagingId`（propose のみ）を足す。grant（`AgentWireCapabilityGrant`）は増やさず、既存の欄の意味は変えない。owner は読むだけ（`agentAuthorityStagingIdFor`、消費しない）。**D8a の発行場所の改訂**：D8a は owner の capability の記録（1046〜1058 行）での発行としたが、owner の map が持つのは grant だけで、bind が読むのは ipc の record だけなので、発行は ipc の record の作成に置く。 | 統合の条件 (b)。D8a の改訂。 |
| D49 | **段 5 では owner への配線を入れない（未接続。段 6 で接続）。** 件数の規則（D9a・D10）と結び付けの書込みは、owner の注入の口（`sessionPlanProposal`）だけを作る。注入しない既定では、native の読みも書きも 0 回。本番で注入するのは段 6（旗と一緒）。 | 統合の条件 (d)、助言 1。 |
| D50 | 結び付けの順：requestUiTool の送信前の検査（turn の生存・権限・質問の重複）の後、登録と送信の前（`beforeSend`）に、件数の規則と pending の link を書く。件数の規則が拒む、または link が記録されなければ、提案を送らない。 | D9a、受入れ 20、助言 3。 |
| D51 | 結果で outcome を更新する（同じ ref の再記録、`record_task_link`）。(a) 成功（resolved、error なし、content.stagingId が発行値と一致）→ `proposed`。(b) renderer の result.error → pending のまま（Rust で行が出来た後の失敗があり得るので failed にしない）。(c) renderer の `authority-revoked`（refusal）→ `failed`。main が回答の時点で拒否の回答を政策の拒否で落とした時も `failed`（D67）。結果の回答を落とした時は pending（renderer は既に実行している）。新しい `MastraAgentUiRefused` は `MastraAgentLoopStopped` の子で、名前は変えない。(d) 期限切れ・停止・送信後の権限の再確認の失敗・配送の失敗 → pending のまま。 | D11・D11a の改訂。統合の U4（failed は authority-revoked だけ）。 |
| D52 | outcome の更新が失敗したら、提案の結果は変えず、固定の文面（`MASTRA_AGENT_SESSION_PLAN_LINK_UNSETTLED`）で返す。link は pending のまま残り、作者が閉じられる。 | 助言 3。 |
| D53 | 停止が link の書込みの後・送信の前に入った場合、送っていない提案の link が pending で残る。保守側として受け入れる（AI は done にできず、作者は閉じられる）。 | D9a（pending の先行）の性質。 |
| D54 | 手順の更新の 1 turn の上限は、turn の `maxToolCalls`（既存の入力値）。束ね（`createSessionPlanUpdateBinding`）は turn の中で数え、超えた呼出しを固定の拒否で返す。step 上限 `max(2, maxToolCalls + maxUserQuestions)` の下に収まる。新しい数字は作らない。配線は段 6。 | 統合の回答 (2)。`agentLoopRules.ts` の導出。 |
| D55 | 提案の集合は名前の定数で持ち、manifest から派生させた集合と一致する試験で固定する。`SESSION_PLAN_PROPOSAL_TOOL_NAMES`（同じ応答の done を拒む、2 本）と `SESSION_PLAN_LINKED_PROPOSAL_TOOL_NAME`（stagingId と結び付けを受ける、`propose_scene_body` の 1 本）。試験は、manifest の effect が `stage` の道具、または名前が `propose_` で始まる道具を数える。main は manifest を import しない（main.cjs の byte）。 | 統合の条件 (3)、助言 7。manifest に提案の effect は無い（stage 1 本、ui 3 本）。 |
| D56 | **受入れ 13 を狭めた**（統合の承認）：「1 turn あたりで有界。会話あたりの累積は上限なし（利用者の turn 数に比例して増える）」。理由：Rust の上限は 1 つの計画の 50 件（`write.rs`）で、会話あたりの累積は ① の変更（累積の数え）と再検査を要し、守るものが小さい。 | 統合の判断 1。 |
| D57 | 受入れ 7（同じ応答の done）は、段 5 では関数として試験するが、owner への接続は段 6（未接続）。PR の前の確認項目に載せ、旗を開ける PR の前に owner 経由の試験で接続を固定する。 | 統合の条件 (c) と判断 2。 |
| D58 | 結合試験（D35）は段 5 で、注入した状態（旗を開けた相当）の owner 経由の経路（提案 → pending の先行 → 結果 → outcome 更新）と、注入しない既定（native の読みも書きも 0 回）を、同じ試験群で確かめる。段 6 では、本番の旗の配線で同じ試験を通す。 | 統合の条件 (c)、D35。 |
| D59 | 決定文書の番号の重複を直す：結び付けの行（旧 D9）を `D9a` にする。同じ応答の done の行は D9 のまま。 | 決定文書の整合。 |
| D60 | Rust の確認（① の変更は入れない）：stage の有効な結果は pending・pending_approval・proposed・applied・reverted・rejected・failed・unknown（`rules.rs`）。pending・proposed・reverted は `Review`（`has_unresolved_proposal`、done にならない）。`record_task_link` は applied・reverted を拒む（`command.rs`）。同じ ref の更新は、pending から proposed・failed へは Recorded、確定後は Conflict、pending・proposed への戻しは Unchanged（`links.rs` の `update_outcome`）。新しい完了の link は active な plan だけ（`require_active`）。 | D11a の既存の条件の確認。実 Rust の試験は napi 未ビルドのため段 5 では実行しない（下記の未実行の記録）。 |

### 段 5 の検証の計画と未実行

- 単体：ipc（record の発行、bind の上書き、peek、grant の形）、sessionPlanProposal（件数・link・settle・固定の文面）、owner（注入の経路、順序、outcome の分類、注入しない既定で 0 回）、sessionPlanWrite（1 turn の上限、集合の試験）、D13 の静的試験（`main_complete_applied_proposal` の呼出し元は store_tests だけ）。
- 未実行：`electron/main/sessionTasksProse.pipeline.spec.ts` は実 Rust（napi）を要し、`electron/native/grimodex-node` に `.node` が無いので、段 5 では実行しない。期待の書換え（renderer の stagingId を返さない）は行うが、PR の前に実行する。
- 実行（Node 22、2026-12-20、commit da6630fa2・ec6c89f4c・3125088ed・375e8a8d7 の時点）：`sessionPlanProposal.test.ts` 11 件、`sessionPlanWrite`・`sessionPlanProposal`・`sessionPlanRead` の 3 ファイル 94 件、`mastraTurnOwner.test.ts` と周辺の owner の試験・静的試験 5 ファイル 281 件（段 5 の describe は 8 件）、`sessionPlanTools.static.test.ts` 10 件、electron の `tsc --noEmit` は rc=0。変更したファイルの eslint は、`mastraTurnOwner.ts` の `no-useless-assignment`（update_codex_entry の分岐）1 件を除いて rc=0。この 1 件は段 5 より前（HEAD）から出ていて、段 5 の変更では無い。
- 手順の更新の上限（D54）と集合の試験（D55）は、束ね（`createSessionPlanUpdateBinding`）の `maxCallsPerTurn` の試験と、manifest から導く集合の試験で確かめた。配線（owner から渡す値）は段 6 の作業。

## 11. 段 6 の判断（旗、owner の配線、D61 以降）

- 統合の返事（12-20、段 5 の確認への回答）：D14 への D11a の例外の注記は了承。例外は「main が既に作った pending の link の outcome を pending→failed に更新する 1 種だけ」。失効の後も AI の呼出し（読み・書き）と新しい link の作成は拒む。注記は、AI の呼出しに起因する書込みではなく main の記録の整合のためと書く。段 6（旗、owner の配線、D35 の結合試験、受入れ 7 の接続）に進んでよい。push はしない。`mastraTurnOwner.ts` の既存の `no-useless-assignment` は触らない。
- 統合の返事（12-20、段 6 の報告への回答）：判断 1（境界の試験）は許可一覧を広げず、配置で解く（採った：移動。D70）。判断 2（D63）は了承。条件は、旗が閉じた既定で両名が提示されず拒まれること、renderer から呼べないことを試験で固定すること（D13）。判断 3（(g2)）は failed に広げる。回答の時点の chat 権限の拒否は失効の拒否（U4）と同じで、利用者の停止は pending のまま。区別を判断記録に書き、試験を足す（(g2)、(g3)）。未確認の道具の schema の鍵は旗を開ける前の条件（D71）。同じ応答の done の実 SDK ループの試験は PR の前に 1 件（D72）。
- 事実（コードで確かめた）：renderer の `MASTRA_MAIN_TOOL_NAMES`（`chatTurnMastraEngine.ts`）に両名は無い。wire の起動の検査で両名は拒まれる（D33）。owner は `request.tools` の名前ごとに束を引き、無い名前は `invalid`。モデルへの定義と宣言（`declaredToolNames`）は `toolDefinitions` から来る（`auditRequest.tools`）。確認は `assertTurnAuthority`（`ai_policy` の読み、停止と失効）。停止の口は `h.owner.cancel`（試験）。

| ID | 判断 | 根拠 |
| --- | --- | --- |
| D61 | 旗は `export const SESSION_PLAN_TOOLS_OPEN: boolean = false`（`mastraTurnOwner.ts`、既存の門 `open` の隣）。owner のオプション `sessionPlanToolsOpen` は、既定で旗の値を使う。本番（`index.ts`）は渡さない。試験だけが true を渡す。旗の値を真にする変更は、利用者の確認の後の別の変更（この枝では開けない）。 | D15、U2、統合の条件 (c)。 |
| D62 | 道具の提示は main が turn ごとに行う。旗が開いている時だけ、両名（`get_session_plan`・`update_session_plan`）の定義・束・宣言を足す。renderer の要求（`request.tools`）に名前が無くても足す。要求が両名を含む時は、旗が閉じていれば現行どおり `invalid` で拒み、開いていれば main の提示に一つにまとめる。 | D15「main が提示」。renderer は変えない（`MASTRA_MAIN_TOOL_NAMES` に名前が無い、事実）。 |
| D63 | **D33 からの変更**：wire（`mastraAgentTurnWire.ts` の `MASTRA_AGENT_TURN_START_TOOL_NAMES`）には、段 6 でも両名を足さない。提示を main の内部で行うので wire の受付は要らず、足すと renderer の要求で道具の有無が決まる経路になる（D15 と合わない）。統合が了承した（12-20、判断 2）。D33 はこの D63 で置き換える。拒みは `electron/shared/mastraAgentTurnWire.test.ts` の「refuses both session-plan names as turn-start tools」で固定する（wire の検査が両名を `tools` として拒む）。 | D15、D33、統合の分け方。 |
| D64 | 読みと書きの確認は、既存の `assertTurnAuthority`（停止・失効・`projectAiChatPolicyAllows`）を注入する（D42）。停止の確認は `assertActionLive`（N-API の呼出しの前と後。D30）。新しい確認は作らない。 | D42、D30、D25。 |
| D65 | 同じ応答の done の規則（受入れ 7）は、送信の関数（`sendFor`）が応答を受けた直後に、応答の全部の `tool_use` へ `sameResponseDoneRefusals` を適用し、拒む呼出しの toolCallId を turn の集合に入れる。update の束の前で、その呼出しを `SESSION_PLAN_REFUSED` で拒む（N-API も上限も使わない）。同じ応答の提案は実行する。 | D41、受入れ 7。応答の全部を見られるのは `sendFor` だけ。 |
| D66 | 結び付けの口（`sessionPlanProposal`）は、旗が開いている時だけ使う。閉じていれば、注入があっても読みも書きも走らない（D49 の既定）。本番の注入は `index.ts` で、旗の値が真の時だけ行う。 | D49（本番の注入は段 6、旗と一緒）。 |
| D67 | 失効後の例外（統合の了承）：settle は pending→failed の 1 種だけ（`outcome: "failed"` の固定）。失効の後は `assertLive` を呼ばない（例外だから）。AI の読み・書き・新しい結び付けは、失効の後は確認で拒む（N-API を呼ばない）。試験は (g)、(g2)、(g3)。回答の処理は、回答のたびに先に `assertTurnAuthority` を行う（既存）。その確認が chat の政策の拒否で落ち、回答が拒否（`refusal`）だった時は failed にする（(g2)、統合の判断 3、12-20。失効の拒否（U4）と同じ扱い）。結果（`result`）の回答が落ちた時は pending のまま（(g4)）：renderer は回答の前に提案を実行して staging に置くので、failed にすると提案の実在と矛盾し、後で提案が実在して settle(proposed) が来ても、`update_outcome` は failed→proposed を成功（Unchanged）とする。Conflict になるのは failed→applied（反映）と、main の `record_task_link` の failed→rejected だけで、作者の破棄は `record_prose_outcome_in_tx` の (Failed, Rejected) を通って成功し rejected と記録される。そのため failed にすると作者が反映できなくなる。そのため pending のまま残す（(a) の後）。政策の分岐が投げた例外に印（`chatPolicyRefusals`、同一性で判定）を付け、回答の catch が拒否の回答の時だけ、その例外を `refusedAnswerChecks` へ移す。link の失敗の処理はその集合を見る。renderer の拒否が main の確認を通った時も failed（(g)）。利用者の停止は pending のまま（(g3)）：停止の `cancel` は問いを `MastraAgentLoopStopped` で閉じ、政策の分岐を通らないので印は付かない。残る制限：印は順序に依存する。政策の失効を別の確認（送信の前の確認など）が先に見つけて停止が立つと、回答の時の確認は印を付けずに止まり、拒否の回答でも pending が残る（D11a の既定どおり）。 | D14 の注記、D11a、統合の了承。 |
| D68 | 結合試験（D35、統合の条件 (c)、同じ試験群）：(a) 旗を開いた経路：get_session_plan → update（in_progress にする）→ propose（pending を質問の前に書く）→ 受入れ → proposed。(b) 旗が閉じた既定：両名は束にも定義にも現れず、呼ばれても拒み、読みも書きも 0 回。結び付けの口を注入しても、旗が閉じていれば読みも書きも 0 回。(c) 停止（cancel）で読みと書きが拒まれる。(d) 権限失効（chat 方針の変更）で読みと書きが拒まれる。(e) 同じ応答の done は拒み、提案は実行する。(f) cap は turn の `maxToolCalls`（D54 の配線）。 | D35、受入れ 7・11・13・20、統合の条件 (c)。 |
| D69 | 未決（12-20 時点）：取り込み後の起動時の JS の再計測（§12）、道具の説明文の品質ゲートの評価（U5、§11 の追補）、`mastraTurnOwner.ts` の既存の `no-useless-assignment`（触らない）。pipeline spec は 12-20 に通過（§11 の追補）。 | 統合の指示。 |
| D70 | 境界（統合の判断 1、12-20）：許可一覧は広げない。`sessionPlanRead.ts`・`sessionPlanWrite.ts`・`sessionPlanProposal.ts` と、それぞれの試験を `electron/main/sessionWork/` へ移す。三つは `mastra/` の runtime・adapter・loader を import しない（leaf）。移動を妨げたのは型 `MastraAgentToolBinding` だけで、その型を `electron/shared/agentToolBinding.ts` へ移し、`agentToolAdapter.ts` は再 export する。owner と `index.ts` は新しい場所から import する。静的試験 `electron/main/sessionWork/sessionWork.static.test.ts` が leaf であることを固定する。 | 統合の判断 1（配置で解く。移せない時だけ許可一覧に、具体の名前で足す）。`agentLanguageModel.test.ts` は変えていない。 |
| D71 | 旗を開ける前の条件・未確認（統合、12-20）：道具の schema の追加の鍵（`maxItems`・`additionalProperties`、update の定義）が、Anthropic の実 API で受け付けられるかは未確認。送信の経路の試験は済み（`grimodex-ai` の `anthropic_agent_body_keeps_tool_input_schema_keywords_verbatim`、3670a2e46、1 件通過。`input_schema` は JSON の値のまま本文に入る）。実呼出しは、Anthropic の残高が 12-14 に失効しているため今は取れない（統合の返事）。送信は既存の経路で新しい送信先ではないが、実呼出しは利用者に伺う事項なので、旗を開ける時の確認に載せる。旗は閉じたまま。**結果（12-21）：確認済み（2026-12-21、claude-sonnet-4-6、検査 A〔maxItems・additionalProperties を含む計画の道具 2 つの input_schema〕と B〔4 鍵を除いた対照〕が HTTP 200）。製品に固定の既定は、場面の生成の claude-sonnet-4-6 だけで、検査済み。他の世代は未確認（追加の呼出しは行わない、統合の判断 12-22）。** | 統合の条件（12-20）。 |
| D72 | PR の前に 1 件（統合、12-20、済）：同じ応答の done の実 SDK ループの試験（`toolCallId.test.ts`、「refuses a done that shares a response with a proposal …」）。fixture に、応答ごとの呼出しと、計画の道具の任意の欄（既定では従来どおり）を足した。提案の質問には回答し、done は Native に届かず SESSION_PLAN_REFUSED で拒まれ、拒みは次の送信で模型に届くことを見る。集合の id を書き換えると（変異）、done が Native に届いて試験が落ちることを確かめた。owner の試験 (e) は脚本の応答で、実 SDK の id の対応は通らない。この試験は結び付けの口（`sessionPlanProposal`）を注入していない：見るのは、提案の質問の配送と回答、done の拒み（Native に届かない）まで。link の更新は見ていない（owner の試験 (g)〜(g4) で見る）。段 7 の計測（§12）は、判断の修正（34cdb56e9）を含む code commit で取り直した。 | 統合の条件。 |
| D73 | pending または proposed の link からも、本文の保存と同じ取引で applied に記録する（(a)）。staging が proposed の時だけ（`accept_prose_stage_in_tx` の確認）。failed からの反映は拒む（Conflict のまま）。(Applied, Reverted) は従来どおり。link の行が無い反映は、`record_prose_outcome_in_tx` の早期 return で従来どおり。 | P2-1（review、Opus、12-20）の (a)。統合の了承。試験：`apply_requires_a_staged_link`、`apply_accepts_a_pending_link`、`unlinked_mcp_proposal_preserves_task_across_apply_and_revert`。commit 65667d5f5。 |
| D74 | (Applied, Proposed) の settle は Unchanged（成功）。Conflict にしない：TS の settle が UNSETTLED を投げると、「提案は保留のまま」という偽の事実になる。 | 統合の了承。試験 `settle_proposed_after_apply_leaves_the_link_applied`。 |
| D75 | 旧 accept（`agent_accept_prose_stage_impl`）は link を記録しない（staging を accepted にするだけ）。事実：`useAgentProseStaging.ts:654` は、staging id はあるが stagedProse が無い時に呼ぶ。`autoApplyProse.ts:299` は非 Electron（`atomic` が偽）の時に呼ぶ。その後は反映も破棄も `proposed` の確認で拒まれ、画面からその link を閉じる口は無い。旗を開ける前の条件として、選択を利用者に伺う：(a) 旧 accept も Applied を記録する（①の範囲が広がり、legacy の試験の期待が変わる）、(b) 旧 accept の呼出し元を link 付きの反映の経路へ寄せる、(c) 画面に見える制限として受け入れ、作者が Proposed の link を閉じられないことを制限として書く。推奨は書かない。 | 統合が利用者へ伺う（旗を開ける前の条件）。未決。 |

### 段 6 の検証の実行結果

- 実行（Node 22、2026-12-20、本 commit の時点）：`electron/main/mastra`・`electron/main/mastraTurn*`・`electron/main/sessionWork`・`electron/shared/mastraAgentTurnWire.test.ts`・`electron/shared/sessionPlanTools.static.test.ts` の 40 ファイル 985 件がすべて通過（境界の試験を含む。34cdb56e9 の時点）。段 6 の describe は 12 件（(a)、(b)、(b2)、(c)〜(g)、(g2)〜(g4)、旗の定数）。electron の `tsc --noEmit` は rc=0。変更したファイルの eslint は、`mastraTurnOwner.ts` の既存の `no-useless-assignment` 1 件だけ（HEAD から出ている。触らない）。
- 追補（12-20、34cdb56e9 と 517caaf74）：renderer の `tsc --noEmit`（`tsconfig.json`）は rc=0。`validate:architecture` は rc=0。`scripts/release-workflows.test.mjs` は 38 件すべて通過。結果の回答を拒んだ時の (g4) は、回答の種類による条件を外す変異で落ち、原本を戻して同一性を確かめた。
- 未実行：`electron/main/sessionTasksProse.pipeline.spec.ts`（`.node` が無い。PR の前）、道具の説明文の品質ゲート（U5、PR の前）。起動時の JS の測定（段 7）は §12 で済。
- 配線：`index.ts` の結び付けの口は `SESSION_PLAN_TOOLS_OPEN` が真の時だけ注入する（静的試験で確かめる）。現在は偽のため、本番では注入されない。旗の既定は閉じたまま（D15）。
- 統合の判断の対応（12-20）と残り：
  1. 境界の試験（`electron/main/mastra/agentLanguageModel.test.ts`）：解いた（配置で解いた。D70）。許可一覧は変えていない。赤かったのは段 5b（ec6c89f4c）から。
  2. (g2)：回答が拒否（refusal）の時だけ failed（D67。試験 (g2)、(g3)、(g4)）。結果の回答の拒みは pending のまま（下の 4 のとおり、統合が了承）。
  3. 段 7 の測定：§12 で済（main.cjs の前後差を記録）。PR の前の残り（12-20 時点）：pipeline spec は通過（下の追補）、U5 の説明文は直した（c01b8369d）、品質ゲートの評価は下の追補の実行結果による。D71 は旗を開ける前の条件として記録（D71）。D72（同じ応答の実 SDK 試験）は済。
  4. 統合の了承（12-20）：判断 3 の「回答の時点の chat 権限の拒否」を、拒否の回答（refusal）に限って failed とした。結果の回答（result）を拒んだ時は、renderer が提案を実行して staging に置いているため pending のまま残す（failed にすると提案の実在と矛盾し、後の settle が Rust で Conflict になる：settled→other）。統合は 12-20 の返事で了承した（結果の拒否は pending、拒否の回答は failed。理由はこの項のとおり。試験は (g2) と (g4)）。
- 確かめたこと（未確認を含む）：
  - 集合のキー（応答の `block.id`）と、束が受ける `ctx.toolCallId` は同じ id。橋は `providerIdsBySdkId` を通すが、既存の書きの capability も同じ前提で、実 SDK ループの試験（`toolCallId.test.ts`、`toolCallId: id`）が固定している。同じ応答の done の実 SDK ループの試験は、D72 で入れた（変異で落ちることを確かめた）。
  - 道具の schema の追加の鍵（`maxItems`・`additionalProperties`）：送信の本文（grimodex-ai の `input_schema`）が JSON の値のまま入ることは試験で確かめた（3670a2e46）。実 API がその鍵を受け付けるかは未確認（実呼出しは残高の失効で今は取れない。旗を開ける前の条件、D71）。
  - 移動で外れた設定（12-20、517caaf74）：移した三つの橋は、旧配置の `electron/main/mastra/` の path 指定（`.github/workflows/packaged-smoke.yml` の `pull_request.paths`）で走っていた。同じ範囲を保つため `electron/main/sessionWork/**` を足し、`scripts/release-workflows.test.mjs` の固定の一覧も同じ順で合わせた（38 件通過）。リポジトリ全体で、移したファイルを旧配置で指す参照を検索した。判断記録のほかに無かった（方針・評価・skill の区分に、旧配置を指すものは無い）。

### 12-20 の追補：PR の前の残り（pipeline spec・U5・D71・取り込み）

- pipeline spec：`electron/main/sessionTasksProse.pipeline.spec.ts` は 1 ファイル・2 件とも通過（`vitest.electron-native.config.ts`、Node 22）。`.node` は `electron/native/grimodex-node` で root の `napi build`（debug）を heavy-build.lock の下で 1 本だけ流して作った（13:12〜13:16 JST、3 分 39 秒、rc=0。cargo-fast は使っていない）。試験の後、`.node` と crate の `target` を fs.rmSync で消した（13:19:13 JST。n2 の空きは 25G → 37G）。再び要る時は作り直す。
- D71 の試験：`anthropic_agent_body_keeps_tool_input_schema_keywords_verbatim`（3670a2e46、1 件通過、cargo-fast で実行）。試験の後、その cargo の target（n0）は fs.rmSync で消した（13:19:13 JST）。実 API の受付は未確認（D71）。
- U5（道具の説明文）：`SESSION_PLAN_UPDATE_DESCRIPTION` を直した（c01b8369d、592 → 589 字、英語のまま、非 ASCII は無い）。直した点：従来は「get_session_plan が返すとおり」と書き、返る鍵は `version` で、引数名の `expectedTaskVersion` と一致しなかった。今は、`set_task_status` の `expectedTaskVersion` は get_session_plan の `version`、`reorder_tasks` の `expectedPlanVersion` は計画の `version`、`raise_expects_write` の必要な鍵（taskId・expectedTaskVersion）を書いた。試験は定数の同一性（`toBe`）で固定しているので、文面の変更で試験は変わらない。sessionWork の 5 ファイル 107 件通過、変更ファイルの eslint は rc=0。
- 取り込み（12-20、60b644ced）：origin/master の最新 b18fe7f6e（#1926、renderer の自動保存と編集の保存、7 ファイル、+1,184／−92 行）を通常の merge で取り込んだ。衝突はない。lock と manifest は変わっていない。
- master に対する差分（60b644ced、`origin/master...HEAD`）：全体 50 ファイル、+6,542／−209 行。① の 14 ファイル（f443ffedd、+1,707／−52）を含む。②だけは 36 ファイル（+4,776／−157）。①と②の両方が触ったのは 2 ファイル（`electron/main/sessionTasksProse.pipeline.spec.ts`、`src-tauri/crates/grimodex-ai/src/lib.rs`）。②だけの一覧（ディレクトリ別）：`electron/main/sessionWork` 7、`electron/main` 7、`src/features/chat/agent` 5、`electron/shared` 5、`electron/main/mastra` 5、`src-tauri/crates/grimodex-ai` 2、`scripts` 1、`docs/plans` 1、`docs/adr` 1、`.github/workflows` 1、root 1（`agent-tool-manifest.json`）。
- 取り込み後の検査（60b644ced、Node 22）：renderer の `tsc --noEmit` は rc=0、electron の `tsc --noEmit` は rc=0。vitest（`vitest.config.ts`）で取り込んだ試験（`useAgentProseStaging`・`useEditorPaneSave`・`useAutoSave`）と `src/features/chat/agent` を流した：62 ファイル中 61 通過・1 スキップ、1,583 件中 1,580 通過・3 スキップ、rc=0。
- U5（品質ゲート）：`verify:quality`（Node 22）は c01b8369d の時点で rc=0（取り込み前）。差分評価（`eval:impact -- --base origin/master --head HEAD --run`、Light）の結果：実行後に下の欄へ記入する。LLM を使う評価（旗を開ける前の影響評価）は別の工程で、今回は実行していない（Anthropic の残高が 12-14 に失効。統合の返事）。

## 12. 段 7 の計測（起動時 JS と main の byte、12-20）

- 取り込み：origin/master の 6 commit（#1916・#1918・#1919・#1922・#1923・#1925）を、枝へ通常の merge で取り込んだ。衝突はない。計測の対象は merge commit `1395a4a51`（判断の修正の後は下の再計測、`34cdb56e9`）。起動 JS の基点は測るたびに取り直す（§7 の規則）。
- 方法：`measure-s2-hl.sh` と同じ手順（git archive の展開、node_modules は nm-real の hard link、heavy-build.lock の下、Node 22）。vite build の後に `electron/scripts/build.mjs` を流し、main.cjs・preload.cjs・mastra-agent.cjs の byte を記録した（手順の複製は `measure-s7.sh`。作業場は fs.rmSync で消した。ログは `startup-js-stage2-ts-20261220/` の `m0base-b7c4ae838.run.log`、`m1cand-1395a4a51.run.log`、`m2cand-34cdb56e9.run.log`）。
- 基点の確認：origin/master（b7c4ae838）を /tmp で測ると、initial JS graph は raw=3,881,214、gzip=1,239,856、MapPanel は raw=325,529、gzip=100,499。CI（run 50570469875）の perf-budget と完全に一致した。この手順で値は再現する。
- 候補（merge 1395a4a51）：initial JS graph は raw=3,881,423（+209）、gzip=1,239,944（+88）。上限（gzip 1,242,401）に対する余りは 2,457 B（基点は 2,545 B）。MapPanel は gzip 100,502（+3）で、lazy の境界は範囲内。上限は超えない。
- 再計測（判断の修正 34cdb56e9、12-20）：initial JS graph は raw=3,881,423、gzip=1,239,944（1395a4a51 と同じ。renderer の graph は変わらない）。余り 2,457 B。MapPanel は gzip 100,502。main.cjs は 4,644,234 B（1395a4a51 から +258 B、基点から +24,559 B）。preload.cjs は 37,046 B（不変）。mastra-agent.cjs は 16,742,717 B（1395a4a51 と同じ）。以後の commit（CI の path 指定 517caaf74、文書）は bundle に入らない。
- +88 B の読み（未計測の推定）：renderer から見える枝の変更は、段 2 ② の manifest（`src/features/chat/agent/toolManifest.ts` +21 行）と `electron/shared/sessionPlanTools.ts`（+21 行）、`electron/shared/ipcContract.ts`（+5 行、型）。主因はこの二つと読めるが、段ごとの内訳は計測していない。
- main の byte（静的 import の増）：main.cjs は 4,619,675 → 4,643,976（1395a4a51 の値。+24,301 B、約 0.5%。34cdb56e9 は上の再計測）。preload.cjs は 37,046 で不変。mastra-agent.cjs は 16,742,177 → 16,742,717（+540 B。内訳は未確認）。main.cjs の増は electron/main の枝の変更（19 ファイル、+4,146／−38 行）による。旗が閉じていても、owner と index.ts の静的 import（sessionWork の三つの橋、結び付けの口）は起動時に評価される（D61・D66 の既定）。PR の CI にこの gate は無いので、記録のみ。遅延（await import）にするかは、今は決めず統合に判断を渡す（旗が閉じた今の起動で全員が払う増分なので、数値を載せて伺う）。
- 判断：上限は超えない（再計測の後も同じ）。余り 2,457 B は「500 B を切ったら減らす直しを先」の条件に届かない。ただし gzip は中身が同じでも約 ±120 B 揺れるので、最終の判定は PR の CI の perf-budget で行う。
- 取り込み後（12-20、60b644ced）：基点（origin/master の最新 b18fe7f6e）の main.cjs は 4,619,675 B（b7c4ae838 と同じ。#1926 は main の bundle を変えない）。候補は 4,644,231 B（c01b8369d と同じ）。増分は **+24,556 B（+0.53%）**。
- **main.cjs の増分の内訳**（統合の依頼により、了承の前に記録。esbuild の metafile の入力ごとの bytesInOutput の差）：

| 入力（module） | 増分（B） | 種類 |
| --- | ---: | --- |
| `electron/main/sessionWork/sessionPlanWrite.ts` | +10,558 | 新規（update の道具） |
| `electron/main/mastraTurnOwner.ts` | +5,570 | 既存（68,656 → 74,226） |
| `electron/main/sessionWork/sessionPlanRead.ts` | +4,093 | 新規（read の道具） |
| `electron/main/sessionWork/sessionPlanProposal.ts` | +2,812 | 新規（結び付けの口） |
| `electron/main/ipc.ts` | +715 | 既存（75,412 → 76,127） |
| その他（`electron/main/index.ts` +365、`electron/shared/sessionPlanTools.ts` +226、`electron/shared/mastraRead/sql.ts` +25） | +616 | |
| 入力の合計（8 件） | +24,364 | |
| 入力に紐づかない差（bundle の枠など） | +192 | |
| **増分** | **+24,556** | |

- 内訳の読み：増分はすべて自分の `electron/` のコード（新規の三つの module で +17,463、既存の三つで +6,650、`electron/shared` で +251）。node_modules の入力は増えていない（変わった入力は 8 件）。遅延（動的 import）にはしない（統合の決定、今回。electron の main は一つの bundle）。統合が前に示した目安（約 0.5%、自分の本体なら可）をわずかに超える（+0.53%）。旗が閉じている間は、この PR からさらに main を増やさない（統合の条件）。
- **統合の了承（段 7 の main.cjs の増分）：統合 12-20 了承（条件：旗が閉じている間は増分を足さない。足す時は先に統合へ知らせる）。統合は decisions.md に記録する。**
- 未了：PR の CI の perf-budget（最終）。取り込み後の起動 JS（gzip）の再計測は、下の欄に記入する（実行後）。D71 は旗を開ける前の条件。D72 は済。

### 12-20 の追補：取り込み後の差分評価と計測（統合の指示）

- **差分評価（`pnpm eval:impact -- --base origin/master --head HEAD --run`、Light）は、取り込み後の head で一括に流した結果が rc=1。** 10 suite のうち 8 件が一括で通過。失敗は `nir1-capacity-diagnostics`（`nir1_capacity_binary`、exit 101）：テストバイナリに埋め込まれた古い絶対パス（再マウント前の n0 側）が NotFound になった環境の失敗。自分の target の古い実行ファイル 2 件だけを消して再ビルドし、同じ試験は 3 件すべて通過（3 passed）。コードと試験は b18fe7f6e からの差分なし。
- **`nir1-entity-relation-review` は一括では完走していない（前段で止まった）。** 単独で、eval と同じ 41 コマンド・同じ順・同じ設定で流した結果：40 件が通過。残る 1 件（`observation-prep.test.mjs` と `seed-pin-addendum.test.mjs`、125 件中 1 件の「bytes pins」の試験）は失敗。原因は bytes ではなく、`origin/master` の先頭が HEAD の祖先かの確認（c5ee06470 から decee185d へ進んだため）。
- **取り込み：** `origin/master`（c5ee06470、--no-ff、6d1f6758e）と、`origin/master`（decee185d、--no-ff、a7fd21706）。decee185d の取り込みで変わったのは docs の 1 ファイルだけ（`git diff --stat 6d1f6758e a7fd21706`：1 file changed、6 insertions）。
- **取り込み後の再実行：** その 1 コマンドを単独で再実行 → 125 件すべて通過（rc=0）。
- **まとめ（記録の基準）：** nir1-entity-relation-review は「40 コマンドは取り込み前の単独の実行で通過、1 コマンドは取り込み後に単独で通過」。全 suite が一回の実行で通ったとは書かない。pin・golden・manifest・evals は更新していない。
- **起動 JS の計測（直列、heavy-build.lock）：** 基点 c5ee06470 は CI の値と一致（初回 gzip 1,241,456、MapPanel 100,495）。候補 6d1f6758e（② ＋ master の取り込み）：初回 gzip 1,241,435（−21 B。余り 966 B）、MapPanel gzip 100,487（−8 B。余り 213 B）。main.cjs 4,647,500 → 4,672,496（+24,996 B）、preload.cjs は変化なし、mastra-agent.cjs +550 B。main.cjs の増分は、新しい module の本体の分（外部依存は増えていない。統合が差分の import で確認）。記録：`handoff/startup-js-stage2-ts-20261220/` の `base-c5ee-c5ee06470`、`cand-6d1f67-6d1f6758e`。
- **一括の試験が落ちうる事実：** `fts::identity_search` の関連規則の試験は、負荷で一度落ちうる（150 ms の期限。12-20 の crate 全体の実行で 1 回のみ）。

### 12-21 の追補：P3 の記録（②の Opus review を出典）

- 出典：`/home/grimodex/fusion-eval-data/handoff/review-sessiontasks-stage2-ts-opus-20261220.md`。
- P3-1、P3-3、P3-5、P3-6、P3-7、P3-9、P3-10 は、上の commit と本文の記録で閉じた（直し済み）。
- P3-2：期限が beforeSend の前に決まる。記録のみ、直さない。
- P3-4：D14 の書込みの後で停止すると、履歴に skipped が残る。記録のみ（重複の余地）。
- P3-8：2 本が「Tool unavailable this turn.」の空の定義として表に載る。記録のみ。
- P3-11：次の依頼文は ② の切り出しを書く（`origin/master...HEAD` から ① の 14 ファイルを除く）。
