# ADR 008: Agent既定モードと書き込み承認境界

## Status

Accepted — 2026-08-19

本ADRは、ChatのAgent実行を既定で有効化する際の、実行経路選択、ツール効果分類、
人間承認、Capability発行の境界を確定する。対象はChat Agentのツール実行経路全体、
すなわちrenderer executor、Electron mainのAgent Authority Capability、
AIポリシー、Tool manifestである。

本ADR自体はDBテーブル、IPC command、UIを追加しない。実装順序と投資Gateは
[`docs/plans/agent-auto-write-safety-roadmap.md`](../plans/agent-auto-write-safety-roadmap.md)
が正本となる。

本ADRは、以下のCanonical DBおよびmutation境界に従属する。

- [ADR 003: DB Authority and Schema Contract](003-db-authority-and-schema-contract.md)
- [ADR 006: Narrative Mutation Origin and Authority Routes](006-narrative-mutation-authority-routes.md)
- [ADR 007: Agent共同作業の実行・Task・投機的Workspace境界](007-agent-collaboration-execution-boundary.md)

ADR 007が定める承認invariant（destructive・external・broad structure effectは常に
明示的な人間承認を要する）に対し、本ADRはツールCapability層での強制手段を定める。
ADR 007と矛盾する場合はADR 007のamendmentを先行させる。

## Context

現代のAIチャット製品では、必要な情報を自律的に検索・横断参照して回答を組み立てる
ところまでが既定の体験である。GrimodexのAgent機能を知らないユーザーが横断的な質問を
して、現在Sceneへ注入済みの情報だけから浅い回答を得た場合、ユーザーはGrimodexの
AI連携そのものが弱いと判断する。初回体験の品質のため、Agentは既定で有効化したい。

しかし現行実装の検証により、単純な既定ON化を許容できない事実が確認された。

- `agentMode`は初期値`false`で永続化されない
  （`src/features/chat/chatStore.ts`、`resetForProject`で`false`へ戻る）。
- Agent要求時にツール非対応モデルへ当たると通常chatへ退避するが、
  `agentMode`はONのまま、かつRAGも`!agentMode`条件により無効のままとなる
  （`src/application/chat/chatTurnRouting.ts`の`ragActive`／`agentToolsSuppressed`）。
- モデル能力が不明な場合のフォールバックは`supportsTools: true`の楽観扱いである
  （`src/features/chat/agent/modelLimits.ts`の`DEFAULT_CAPABILITIES`）。
- Tool manifestの`requiresUserConfirmation`は宣言のみで、実行時には
  renderer executorもmain Capability発行も参照しない。変更系15ツールのうち、
  正規状態へ直接適用しないのは`propose_scene_body`（staged accept/reject）だけであり、
  `apply_ai_tree_plan`を含む14ツールはポリシー通過後に即時実行される。
- AIポリシーの既定は`full`（bodyWrite / structureWrite / knowledgeWrite全有効）で、
  保存値が壊れている場合も既定へfail-openする（`src/features/ai-policy/parse.ts`）。
- Electron mainのAgent Authority Capabilityは、LLM応答受信時点でポリシー判定のみを
  経て発行される（`electron/main/ipc.ts`）。sender、project、toolName、toolCallId、
  canonical input digest、provenanceを束縛するTTL 5分の強い技術的Authorityだが、
  人間による承認ではない。

つまり「AgentをONにする」ことが、現状では「AIに無確認の知識ベース書き込みと
即時構造変更を許す」ことと不可分になっている。既定ON化の前に、この結合を
切断しなければならない。

## Decision

### 1. Thinkingは既定ONを維持し、Agentは既定`auto`とする

AI設定の`thinkingEnabled: true`は現状維持する。

Agentモードはboolean既定値の反転ではなく、ユーザー設定
`agentPreference: "auto" | "off"`として導入し、既定を`auto`とする。

- `auto`はUI上Agent ONとして提示し、実行経路はモデル能力に応じて解決する。
- ユーザーの明示的`off`はプロジェクトリセット・再起動を越えて永続化する。
  現行のように`resetForProject`で既定へ戻さない。

### 2. Autoは実行経路の自動選択であり、書き込み同意ではない

`agentPreference: "auto"`が自動で許可するのは以下だけである。

- 読み取りツール（search / get / list系）の自律実行。
- Proposal・Artifactを作成するだけで正規状態を変更しないステージング。

正規状態（Canonical SQLite）への書き込みは、Task単位の承認（将来のTask Grant）
または個別承認を必要とし、破壊的操作は常に個別承認とする。
「Agentが既定ONだから」を理由に既存の書き込み権限を暗黙拡張しない。

### 3. Tool manifestを`effect`と`approvalMode`へ拡張する

`requiresUserConfirmation: boolean`は意味の異なる要求を混在させているため、
以下の2軸へ置き換える。

```ts
effect: "read" | "stage" | "mutate" | "destructive"
approvalMode: "none" | "task-scope" | "always"
```

- `read / none` — 自動実行可能。
- `stage / none` — Proposal・Artifact作成まで自動。正規状態への適用は別途承認。
- `mutate / task-scope` — 承認済みTask Grantの範囲内なら実行可能。範囲外または
  Grant不在時は個別承認。
- `destructive / always` — Task承認済みでも毎回個別確認。

再分類の要点:

- `propose_scene_body`は`effect: "stage"`とする。提案作成自体は自動でよく、
  承認対象は後段の本文適用である（既存のaccept/reject＋auto-accept opt-in構造を維持）。
- 現行`requiresUserConfirmation: true`の`apply_ai_tree_plan`は`mutate`または
  `destructive`とし、`delete_event`・`remove_event_relation`は`destructive / always`とする。
- 現行confirm不要の変更系11ツール（`create_codex_entry`等）は`mutate / task-scope`とする。

manifest（`agent-tool-manifest.json`）が引き続き正本であり、TS・Rust両側の
ビルド時整合性チェックを新分類へ拡張する。

### 4. Capabilityは承認確定後に発行し、二重ゲートで検証する

renderer executorのみの確認ダイアログは境界にならない。Capabilityを保持する
rendererが確認UIを迂回すれば実行できるためである。正しい境界は次の二重ゲートとする。

1. rendererが確認・待機状態を管理する。
2. mainが「承認済みであること」を検証してから、実行可能なCapabilityを発行する。

現行の「LLM応答受信時点でのCapability発行」は、`effect: "read"`および
`effect: "stage"`のツールに限って維持してよい。`mutate`・`destructive`については、
承認（またはTask Grantによる充足）が確定するまでCapabilityを発行しない。

承認待ちの間、既発行Capabilityを保存して延命してはならない。TTL 5分で失効し、
再起動を跨ぐ承認に使えないためである。承認時には保存された承認対象を再検証し、
新しい一回限りのCapabilityへ交換する。

### 5. 承認はdurableなApprovalRequestとして表現する

承認はモーダルの開閉状態ではなく、「Runがこの正規状態変更を提案し、人間の判断を
待っている」という実行状態である。ADR 007のAgentRunInteractionの一種として、
最低限以下を持つApprovalRequestを定義する。

- 対象: `toolName`、`toolCallId`、`effect`、canonical arguments、canonical args digest。
- スコープ: `projectId`、target scope、base versions（OCC）、read-set digest。
- 文脈: preview artifact参照、manifest version、policy digest、`runId`／`taskId`。
- 状態: `pending / approved / rejected / expired / superseded / executed`。

実行時にmainは、digest不変、対象Project不変、OCC versionが不変または安全に
rebase可能、ポリシーが現在も有効、Runが取り消されていない、承認が未使用、を
検証してから新Capabilityを発行する。

初期実装ではApprovalRequestをメモリ上に置いてよいが、型・digest・main交換APIは
最初から永続形式（ADR 007のdurable interaction）に合わせる。

### 6. ルーティングは要求と実効を分離し、退避時にRAGを再評価する

storeの要求値と実際の実行経路を分離する。

```ts
agentPreference: "auto" | "off"
effectiveMode: "agent" | "rag" | "chat" | "fallback-chat"
fallbackReason: "tools-unsupported" | "provider-unsupported"
  | "model-capability-unknown" | null
```

Auto時の解決順は「ツール対応ならAgent、非対応かつRAG利用可能ならRAG、
それ以外は通常Chat」とする。現行実装はツール非対応退避時に`ragActive = false`へ
落とすが、今後は`agentPreference`をOFF扱いした条件でRAG適格性を再評価する。

`agentToolsSuppressed`は既にroute policyの算出結果として存在するため、新たな
mutable stateを増やさず、route policyからUI projection（「このモデルでは
通常チャットとして動作」等の表示）を導出する。

### 7. ツール能力は3値とし、不明時は試行から退避する

```ts
toolSupport: "supported" | "unsupported" | "unknown"
```

`unknown`（現行の楽観フォールバック`supportsTools: true`に相当）はAgent経路を
試行してよいが、provider側のツール非対応エラーを受けた場合は、同一Runの新しい
Attemptとして通常Chatへ自動再試行する。Ollamaの選択モデル再プローブと会話モデル
退避（`src/application/chat/chatOllamaPreflight.ts`）は既にこのパターンの実装であり、
他のOpenAI互換経路へ一般化する際の参照とする。

### 8. Tool Catalog Snapshot・Run Grant・承認を分離する

Session単位のAgent Toolスナップショット（`sessionAgentToolsSnapshot`）は、
モデルへ提示したツール定義の版を記録する再現性のためのCatalog Snapshotであり、
権限セットではない。

```text
Session Tool Snapshot = このSessionでモデルに提示したツール定義の版
Run Tool Grant        = このRunが実際に使ってよい効果範囲
Approval              = この具体的操作を実行してよいという判断
```

Snapshotに変更ツールが含まれることは、その実行許可を意味しない。

### 9. AIポリシーのparseは書き込み権限をfail-closedにする

`parseAiPolicy()`は「未設定」と「壊れている」を区別する。

```ts
type ParsedAiPolicy =
  | { state: "valid"; policy: AiPolicy }
  | { state: "missing"; policy: AiPolicy }
  | { state: "invalid"; safePolicy: AiPolicy };
```

- `missing` — 新規Projectの明示された製品既定値を使ってよい。
- `invalid` — Chat・読み取りは許可してよいが、`bodyWrite / structureWrite /
  knowledgeWrite`は`false`とし、UIに「AIポリシーが壊れているため書き込みを
  停止した」と表示する。

Agent Auto既定化後、設定破損が自動書き込み許可へ変換される現行挙動は許容しない。

## 権限の層構造

上の層は下の層を代替しない。

```text
1. AgentPreference (auto / off)
     └─ どの実行経路を選びたいか
2. AiPolicy (chat / bodyWrite / structureWrite / knowledgeWrite)
     └─ そのProjectで許し得る最大権限
3. Task Grant
     └─ このWorkPlanで何を変更してよいかという人間の承認範囲
4. ApprovalRequest
     └─ Grant外、または常時確認対象の具体的操作
5. Main-issued Execution Capability
     └─ 検証済みの一回のtool callを実行する技術的Authority
```

- Agent Autoだから書いてよい、ではない。
- AiPolicyが`full`だから今回のTaskで書いてよい、ではない。
- Taskを承認したから破壊的操作も無確認、ではない。
- 人間が承認したから古いversionへそのまま適用してよい、ではない。

## Invariants

1. `agentPreference: "auto"`は読み取りとステージングだけを自動実行できる。
2. `effect: "mutate"`のツールは、有効なTask Grantまたは`approved`な
   ApprovalRequestなしに実行できない。
3. `effect: "destructive"`のツールは、Task Grantの有無にかかわらず個別承認なしに
   実行できない。
4. `mutate`・`destructive`のCapabilityは承認確定前に発行されない。
5. 承認はCapabilityの保存ではなくApprovalRequestとして保存され、実行時に
   再検証のうえ一回限りのCapabilityへ交換される。
6. ApprovalRequestは一度だけ`executed`へ遷移できる（idempotent・OCC保護）。
7. ユーザーの明示的`off`はリセット・再起動を越えて保持される。
8. ツール非対応による通常Chat退避時、RAG適格性は`agentPreference`をOFF扱いした
   条件で再評価される。
9. `effectiveMode`と`fallbackReason`はroute policyから導出され、UIは要求値では
   なく実効値を表示する。
10. Session Tool Snapshotは権限判定に使用されない。
11. AIポリシーのparse失敗は書き込みトグルをfail-closedにする。
12. renderer単独の確認UIは承認境界とみなさない。承認検証はmainのCapability
    発行時に行われる。

## Consequences

- Agent Auto既定化は、Gate A（書き込み安全境界）の完了を絶対的な前提とする。
  順序はRoadmapが管理する。
- 既存の`full`ポリシー利用者にとって、確認なしで実行されていた変更系ツールが
  承認要求へ変わる。これは意図した挙動変更であり、Task Grant（ADR 007 /
  agent-collaboration-roadmapのSessionTasks）導入により連続実行の利便性を回復する。
- `requiresUserConfirmation`は`effect`／`approvalMode`へ移行し、移行完了後に
  廃止する。移行期間中の二重定義はビルド時整合性チェックで検出する。
- ApprovalRequestの型とdigest検証を最初から永続形式に合わせるため、初期の
  メモリ実装にも設計コストがかかる。これはGate C（durable AgentRun）での
  再設計を避けるための投資である。

## Rejected alternatives

- **`agentMode`初期値の単純な`true`化。** 表示上ONだが実際は通常chatかつRAGも
  無効という中途半端な状態を生み、かつ無確認の書き込みツール14個を初回体験へ
  そのまま露出する。
- **renderer executorのみでの確認ゲート。** Capabilityを持つrendererが確認UIを
  迂回すれば実行できるため、境界にならない。
- **`requiresUserConfirmation` booleanの実行時配線だけで完了とする。** 応急処置
  としては有効だが、「ステージングの承認不要性」「破壊的操作の常時確認」
  「Task範囲承認」という異なる意味を1bitへ潰し続けることになる。
- **既発行Capabilityの保存による承認待ち。** TTLで失効し、再起動を跨ぐ承認に
  使えない。承認対象の再検証もできない。
- **Task基盤（SessionTasks）完成までAgent Auto導入を延期する。** Gate A完了後は
  個別承認だけでも安全に既定Auto化でき、初回体験の改善を先に提供できる。
- **すべての変更承認を別モデルへ委ねる。** ADR 007と同じ理由で、reviewer出力は
  確率的でありtyped capability・OCC・必須の人間判断を代替できない。

## References

- [ADR 007: Agent共同作業の実行・Task・投機的Workspace境界](007-agent-collaboration-execution-boundary.md)
- [Agent Auto / Write-Safety Roadmap](../plans/agent-auto-write-safety-roadmap.md)
- [Agent Collaboration / Background Agent Roadmap](../plans/agent-collaboration-roadmap.md)

## 追補（2026-11-23）：作者の出来事の更新・削除に限る、承認つきの書き込みの先行実装（AWA/1）

2026-11-23 の確認 141（`nir1-agent-event-write-approval-proposal/1#agent-event-write-approval`）・確認 142（`nir1-agent-event-write-approval-proposal/1#mcp-author-event-write`）。

本 ADR の本文は書き換えない。AWA/1 が確認されたので、承認つきの書き込みの一部を、Gate A より先に実装することの扱いを、ここに記す。規則の正本は AWA/1 である。この追補は、本文のどの文がどう読み替わるかを示すだけで、規則を足さない。

- 起案：AWA/1（[nir1-agent-event-write-approval-proposal-1-draft.md](../plans/nir1-agent-event-write-approval-proposal-1-draft.md)。draftRef `nir1-agent-event-write-approval-proposal/1`、下書きの SHA-256 `1dd0fdf64700393b0b8d6a9e5c7034f14edddf7be9dcf6dc87a4f8b31a650d0e`）。
- 確認の記録：`claude/nir1-contracts` の commit `2778cf5abbbc25114b40c9ce8e1233543515ddc8` の `docs/plans/nir1-pubg-records/user-confirmation-2026-11-22-chronicle-scene-review-apply.md`。AWA/1-1（`#agent-event-write-approval`。アプリ内の AI の承認）は確認 141、AWA/1-2（`#mcp-author-event-write`。MCP）は確認 142。それぞれ、その行だけに掛かる。
- 順番：この追補（amendment）が、実装より先である（agent-auto-write-safety-roadmap の保守規則 3。[agent-auto-write-safety-roadmap.md](../plans/agent-auto-write-safety-roadmap.md)）。

1. **範囲。** 承認つきの書き込みを先に実装するのは、アプリ内の AI の `update_event` と `delete_event` のうち、作者の項目（手書き・承認して入れたもの。削除では因果で結ばれた出来事の作者の欄も含む）に触れる呼出しだけである。作者のものに触れるとき、チャットのカードで 1 回ずつ承認する。
2. **「承認」の形。** `human-authorized override` は、ApprovalRequest の一形とする。承認の要求は main が作り、承認が確定するまで capability を発行しない（Decision §4）。承認は、新しい一回限りの capability に交換する（Decision §4）。
3. **Invariants 2・3・4。** 上の範囲だけを満たす。AI が自分で作った出来事の `update_event`（と、因果で作者の出来事に触れない、AI が作った出来事の `delete_event`）と、ほかの変更系ツール 16 本は、Gate A までは今のままで、Invariants 2・3・4 を満たさない状態が続く（`allow` は、LLM の応答の時点で capability を発行するので、4 も満たさない）。roadmap の Gate A の A1・A2 と Exit criteria 1・2（無承認実行が不可能であることの機械的な試験）も、この範囲では、字義どおりには満たされない。
4. **交換のときの policy の再検査。** Decision §5 の「ポリシーが現在も有効、…を検証してから新Capabilityを発行する」と、roadmap の A2（交換のときの policy の再検査）は、AWA/1 の規則（A5〜A7）が満たす。
5. **ApprovalRequest の保持。** 「承認はdurableなApprovalRequestとして表現する」（Decision §5）は、メモリだけに置き、永続形式に合わせた型・digest・交換の API で実装する（「初期実装ではApprovalRequestをメモリ上に置いてよい」が許す範囲）。ADR 007 の AgentRunInteraction の節（保留中の承認を durable state とする）に対しては、renderer を失った後の Evidence の保持を満たさない（ADR 007 の同日の追補）。
   - **2026-11-27 の改訂（問 22〜23。記録は contracts `2bb2083ee` の `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`）。** ユーザーが、Gate A で承認が要る書き換え系の tool の承認待ちを DB に記録し（問 22「記録する」）、AWA/1 の作者の出来事の更新・削除の承認にも同じ記録を及ぼす（問 23「及ぼす」）と決めた。この項目の「メモリだけに置く」は、この範囲で改める。承認待ちは A3 の `agent_run_interactions`（`kind=approval`、Run は `waiting_approval`）に記録し、再起動の後も承認待ちのカードを起点の会話に出し直して続けられる。保存した承認はそのまま認可に使わず、続けるとき（一回限りの capability に交換する時点）に main が確かめ直す。記録の中身は対象の要約と作者の判断で、Run の終端で承認・却下・期限切れの記録の中身を消す（行は Run の行と一緒に残る）。承認待ちの期限が切れたときは、承認待ちのまま残して Run を中断し、後から「続ける」で承認できる（DR-AWA-2）。承認してから使えなくなるまでの 60 秒と、承認の数の上限（確認 133 (3)）は変えない。型・指紋・交換の API は、この記録に合わせる。**その後の確定との関係（2026-11-29 の注）：** 記録には、提案した時点の対象の版（種類・ID・版か内容の照合値。本文なし）も保存する（問 29）。Mastra の経路の Run は当面、再起動の後に出し直せない（問 22・23 への注、[A2 の判断記録](../plans/gate-a2-approval-decisions.md)）。AWA/1 の起案と A2 の判断記録は、Stop・作品の切り替えの扱いと、承認待ちの期限（5 分と 30 分）が違う。どちらに寄せるかは未決で、この追補はどちらも決めない（DR-AWA-3）。
   - **2026-12-04 の改訂（差分 `nir1-agent-event-write-approval-amendment/1#approval-wait` の確認、問 86）。** 上の「どちらに寄せるかは未決」は決まった。年表の承認は、ほかの書き換えの承認に揃える（承認 1 件ごとに最大 30 分、時間切れは中断して承認待ちを残す、Stop は取り消し、切り替えなどは中断して残す）。規則の正本は[差分の起案](../plans/nir1-agent-event-write-approval-amendment-1-draft.md)。判断の記録は AWA/1 の DR-AWA-9。
6. **Invariant 12（renderer 単独の確認 UI は承認境界とみなさない）。** 承認を main が握るので、capability を持つ renderer の迂回は防ぐ。ただし、main は、承認の IPC の呼び手が人かを区別できない。「満たす」とは書かず、AWA/1 の受け入れる残り（乗っ取られた renderer は範囲外）と対応づける。
7. **MCP。** MCP は、本 ADR の対象の文面に無い。MCP は、設定で許した、1 つの作品に固定した接続だけ、作者の出来事を承認なしで更新・削除できる（AWA/1-2。確認 70・73・74・76・77）。MCP の削除が承認なしであることを、ここに書く。
8. **変えないもの。** Invariants 5・6（承認つきの経路で満たす）。Invariant 4 は、承認が要る（`needs-approval` の）呼出しについてだけ満たす（上の 3）。Gate A の全体（`effect`／`approvalMode` の導入、Task Grant、AiPolicy の fail-closed）。`requiresUserConfirmation`（tool manifest の宣言）は、AWA/1 では実行時に読まない。AWA/1 の承認は、持ち主の欄で決める別の仕組みで、`effect`／`approvalMode` への置き換えの前倒しではない。

## 追補（2026-11-27）：途中再開での capability の扱い（A3 の拡張）

判断の経緯と規則の正本は [A3 の判断記録](../plans/a3-durable-agentrun-decisions.md)（DR-A3-4・DR-A3-6・DR-A3-14）。本 ADR の本文は書き換えない。

1. **Decision §4 の発行の時点は変えない。**
   - 中断した Run の途中再開のために、main は、model の応答から tool の呼出しを受け取った時点で、tool 呼出しの台帳を Native に書く。
   - 台帳は、main が見た provider の応答だけから作る。renderer から受け取った tool 呼出しは、根拠にしない。
   - 台帳から capability を発行し直す経路は置かない。
     - capability を使うのは、変更系と stage の tool だけ。
     - 読む tool は、capability なしで再実行できる。
2. **変更系（`mutate`・`destructive`）と stage の tool**：
   - 落ちたときに実行中だった呼出しは、Gate A の前は再実行しない。
   - commit 済みか（stage なら提案が作られたか）を、台帳の元の値（provenance と requestId）で照会して、AI に知らせるだけにする。
   - 再開の後に新しく出た呼出しは、今どおりの経路と承認による。
3. **Decision §4「承認待ちの間、既発行Capabilityを保存して延命してはならない。」は変えない。**
   - 台帳には、capability の token を保存しない。保存するのは、状態（未発行・承認待ち・発行・消費）だけ。
   - 保存した回答や承認は、認可に使わない。
4. **2026-11-23 の追補 5（ApprovalRequest はメモリだけ）を改める**（利用者の回答、問 22・23）。ApprovalRequest の durable な実体は、A3 の `approval` の AgentRunInteraction とする。交換の状態（capability の発行・消費）は、memory の中だけに置く。再起動の後は、A3 の記録から承認のカードを出し直し、交換で確かめ直す。AWA/1 の承認にも及ぼす（AWA/1 の判断記録 DR-AWA-2）。

## 追補（2026-11-28）：画面の操作の分類 `ui`（Gate A の A1）

判断の経緯と規則の正本は [Gate A の判断記録](../plans/gate-a-write-safety-decisions.md)（DR-GA-6）。本 ADR の本文は書き換えない。§3 の `effect` に、画面の操作を表す `ui` を足す。

1. **理由。** §3 の 4 値には、作品の内容を変えず、画面の表示や設定の提案だけを行う tool に当たる値が無い。利用者は、画面の操作（UI 系の 3 本）を承認なしのままにすると決めた（Gate A の判断記録の第 7 節の問 2、2026-11-27）。
2. **範囲。** `ui` は次の 3 本の名指しに限る。TS と Rust の build の検査が、ほかの tool の `ui` を拒む。
   - `run_app_command`：登録簿で `agent: true` かつ `risk: "view"` の command だけを実行する。
   - `apply_layout_preset`：組み込みと利用者の既存の preset を適用するだけ。
   - `propose_setting_change`：提案を返すだけで、適用は利用者の操作だけ。
3. **扱い。** `ui` の `approvalMode` は `none`。正規状態（Canonical SQLite）は変えない。
4. **変えないもの。** §4 の Capability の発行の時点、Invariants、`requiresUserConfirmation`（A1 では読まない）。
5. **広げる場合。** この 3 本以外へ `ui` を広げる、承認の有無を変える、または 3 本のどれかが作品の内容を変えうるようになる場合は、利用者に確認し、本 ADR を改める。

## 追補（2026-12-20）：手順を扱う道具の名指しの分類 `plan`（SessionTasks）

判断の経緯と規則の正本は [SessionTasks の設計](../plans/release-b-session-tasks-design.md)（DR-RB-2・DR-RB-3・DR-RB-4）と [SessionTasks の判断記録](../plans/session-tasks-stage2-ts-decisions-2026-12.md)。本 ADR の本文は書き換えない。§3 の `effect` に、手順を扱う道具を表す `plan` を足す。

1. **理由。** §3 の値（と `ui`）には、作品の本文と版を変えず、作者の作業の状態（手順）だけを AI が変える道具の値が無い。利用者は、手順の道具の 2 本を承認なしにすると決めた（2026-12-20 の決定）。
2. **範囲。** 名指しの 2 本に限る。`get_session_plan` は `read / none` の道具で、Mastra の許可一覧に入る。manifest には入れない（read の派生集合にも入らない）。`update_session_plan` は `plan / none` で、manifest にこの 1 本だけ入る。TS と Rust（build.rs）の検査が、ほかの道具の `plan` を拒む。`request_task_grant` は含めない。
3. **扱い。** `plan` の `approvalMode` は `none`。作品の正本（本文と版）は変えない。手順の状態はアプリの本体（Rust）が DR-RB-2 の表で強制する。`done` は DR-RB-3 の条件を満たす時だけで、手順の題・条件の書き換えと削除はできない。
4. **変えないもの。** §4 の Capability の発行の時点、Invariants、`requiresUserConfirmation`（2 本とも偽）。手順の道具は、capability の発行・承認の経路・renderer の executor・MCP の道具の一覧に出ない（静的試験で固定）。
5. **広げる場合。** 2 本以外へ `plan` を広げる、承認の有無を変える、または手順の変更が作品の内容に及ぶ場合は、利用者に確認し、本 ADR を改める（既存の `ui` の追補と同じ規則）。

## 追補（2026-12-23）：承認を求める道具の分類 `request`（SessionTasks）

判断の経緯と規則の正本は [SessionTasks の承認の判断記録](../plans/session-tasks-stage3-grant-decisions-2026-12.md) と [SessionTasks の設計](../plans/release-b-session-tasks-design.md)（DR-RB-4）。本 ADR の本文は書き換えない。§3 の `effect` に、承認を求める道具を表す `request` を足す。

1. **理由。** §3 の値（`read`・`stage`・`mutate`・`destructive`）と、`ui`・`plan` のどれにも当たらない。承認を求める道具は、作品の本文と版を変えず、作者に範囲を示して承認を求めるだけである。`plan` の追補のとおり、`request_task_grant` は `plan` の 2 本に含めない。
2. **範囲。** 名指しの 1 本（`request_task_grant`）に限る。ほかの道具を `request` にすることを拒む検査は、道具を実装する時に足す（この追補の時点では未実装）。
3. **扱い。** `request` の `approvalMode` は `none`。作品の正本（本文と版）は変えない。承認を求めるだけである。承認の確定は、利用者が画面で押した時だけ。書込みは別の経路が行う。公開先は Mastra の AI の turn だけで、MCP と `run_app_command` には出さない。
4. **変えないもの。** §4 の Capability の発行の時点、Invariants、`requiresUserConfirmation`。
5. **広げる場合。** この 1 本以外へ `request` を広げる、承認の有無を変える、または要求が作品の内容に及ぶ場合は、利用者に確認し、本 ADR を改める（既存の `ui`・`plan` の追補と同じ規則）。
