# A2 承認の実接続（Mastra 経路）の段取り

この文書は、Gate A の A2（`mutate`／`destructive` の書込みを main の承認で一回限りの許可に交換する境界）を、Mastra の経路につなぐ順序と、各変更が足す処理・受け入れ条件を示す。判断の根拠は [gate-a2-approval-decisions.md](gate-a2-approval-decisions.md)、[gate-a2-target-read-decisions.md](gate-a2-target-read-decisions.md)、[gate-a2-target-check-decisions.md](gate-a2-target-check-decisions.md) にある。この文書は判断を足さない。判断は各変更の PR で判断記録に足す。

## 1. 現状

- Mastra 経路の旗（`openMastraAgentTurnGate`、`electron/main/mastraAgentTurnGate.ts`）は閉じている。開くのは、CI の seam が有効で、パッケージでない起動に限られる。
- レガシーの承認の旗（`LEGACY_AGENT_APPROVAL_ENABLED`、`electron/main/index.ts`）は `false`。
- Mastra の書込みの経路は旗で閉じている。許可は応答の時点に発行され、発行の時点で方針を読む。消費の直前にも方針を読み直す（master 入り済み。第 1 の変更）。
- 承認の交換の service（`electron/main/agentApprovalExchange.ts`）、対象の読み口（`agentApprovalMainReads.ts`）、Native の期待状態の照合（#1234、削除の照合は #1245）は master にある。

## 2. 変更の順序

### 第 1 の変更：消費の入口で、保護対象 14 本の方針を読み直す

- 状態：master に入っている（1d3244fe9、#1966）。以下は、入った変更の内容と、当時の受け入れ条件である。
- 対象：保護対象 14 本（`AGENT_APPROVAL_PROTECTED_TOOL_NAMES`）。`propose_scene_body` は対象外で、本文の提案の経路は変えない。
- 内容：`recheckApprovedAgentPolicy`（`electron/main/ipc.ts`）の対象に、Mastra 発行の保護対象を加えた。直接の書込み（13 本）と、画面への委譲（apply_ai_tree_plan）の両方に、方針の読み直しが効く。方針の読みには既存の呼び手側の上限を掛ける。上限を超えた読みは拒否する。
- 判断記録：[gate-a2-approval-decisions.md](gate-a2-approval-decisions.md) に 1 項を足した（#1966）。内容は、この境界が狭める側だけに変わること、直前の検査（`stillApproved`）ではなく方針の読み直しであること、交換由来の許可に切り替わった後も同じ判定を引き継ぐこと、直接の入口に直前の検査を足すのは交換由来の許可に切り替える変更で行うこと、待ちの後に、送信元・窓・caller identity の有効性（workspace の切替も反映される）・profile を確認し、通らなければ書込みへ進まず、同じ許可は再利用できないこと、読みの追跡は足さないこと。呼び手が打ち切った後の読取りは読み取り専用で残り得る。
- 受け入れ条件（当時の条件。検証は #1966 の PR 本文）：
  - 方針が on の時は束縛され、off・行が無い・読めない・読みが失敗した・読みが上限を超えた時は束縛されず、Native の書込みに届かない。
  - 消費は最大 1 回。両方の読みが拒否された場合は 0 回。片方の拒否が先に許可を無効にした場合は、もう片方の読みが許可を返しても 0 回。
  - 期限切れ・方針の拒否・読みの失敗・上限超過のどれでも、両方の入口で拒否され、同じ許可は再利用できない。
  - 委譲の経路（apply_ai_tree_plan）で、方針が off なら拒否され、同じ許可は再利用できない。読みの前の受付の検査（`assertAdmitted`）は、委譲の経路だけにある。
  - 上限を超えた読みは拒否になり、同じ許可は再利用できない。遅く返った結果は採用されない。
  - 窓・workspace・profile・caller identity の変化は、読みの後の検査で拒否される。
  - `propose_scene_body` の挙動は変わらない。
  - 交換由来の許可の既存の試験は通る。
  - 実 main の spec で、「発行の後に方針を off にすると、Native に届かず、行が書かれない」（成功の対照つき）。
- 信頼の境界（記録）：誰が発行し（main）、誰が何を読み（main が保存された方針を読む）、どの条件で拒否し（方針・行・読みの失敗・上限・期限）、待ちの後に、送信元・窓・caller identity の有効性（workspace の切替も反映される）・profile を確認し、通らなければ書込みへ進まず、同じ許可は再利用できない（両方の経路）。変えないもの：主体、入力、送信先、保存、契約。この変更は拒否が増えるだけである。

### 第 2 の変更：承認の交換へ接続する

- 対象：第 1 の変更と同じ 14 本。
- 内容：
  - 保護対象 14 本の許可だけを、応答の時点の発行から外す。両方の入口（直接の書込みと、画面への委譲）で、交換由来かつ直前に有効な許可を要求する。本文の提案の発行と委譲は維持する。
  - 応答の時点の対象を、同じ読み口（`observeResponse`）で観測し、承認の要求を開く時と回答の時に読み直す。
  - 期待状態は main が束ねる（`bindApprovedAgentTarget`）。画面やモデルが送った値は使わない。
  - 承認の待ちは Mastra の turn の枠を保持し、30 分で満了する。取り消しと中断は、次の区分で扱う。
    - Stop：回と待ちの承認を、どちらも取り消す。待ちを解き、承認の要求を cancelled にし、許可の発行を拒む。
    - 作品・workspace・profile の切替、quit、30 分の満了：回は中断し、承認の要求は記録として残す。交換の状態と許可（Capability）は捨てる。新しい方式では、中断した承認は続けられず、破棄だけができる。
    - 例外：まとめて任せる承認（Release B の対象で、この段取りには含めない）の依頼は、満了や窓を閉じた時などに取り下げる。再開しても有効にしない。
  - `apply_ai_tree_plan` の承認は、画面への委譲の前に main で行う。
  - profile の制限が掛かったら、進行中の回を中断する。
  - 静的試験（`electron/main/agentRunRecording.wiring.static.test.ts`）を、新しい経路に合わせて更新する。
- 前提：消費の直前の方針の読み直しが、両方の入口に入っていること（master 入り済み。第 1 の変更）。承認の記録の port、記録の持ち主、停止・中断の口は master にある。Mastra の回の記録（回の開始と応答時の追記）が先に接続されていること。
- 受け入れ条件：
  - 保護対象 14 本の書込みは、承認の後にだけ Native へ届く。承認の前に許可は出ない。
  - 承認の後も、対象の版・期待状態・方針・project が一致しなければ、書込みは行われず、AI に提案し直させる。
  - 待ちの中で許可が失効した時、遅い結果が届いても書込みは起きない。待ちの上限を超えた時も同じ。
  - 承認後に消費へ入った処理も、両方の入口で Native の呼び出し直前に承認と回の有効性を確認する。
  - 同じ依頼の再送は、同じ期待状態を送る。値の違う再送は拒否する。
  - 中断・Stop・切替の後の遅い回答は、書込みを起こさない。
  - 実 main の往復の spec で、期待状態の欄が契約と Native を通ることを確かめる。

## 3. 道具ごとの扱い（保護対象 14 本）

| 道具 | 対象 | 版・hash（basis） | 基準の行（baseVersions） | 期待状態（expected） |
| --- | --- | --- | --- | --- |
| create_codex_entry | なし | なし（null） | null | なし |
| update_codex_entry | 項目 `id` | 項目の版 | 項目の版 | なし |
| create_foreshadow | なし | なし | null | なし |
| update_foreshadow | 伏線 `id` | 伏線の版 | 伏線の版 | なし |
| create_snippet | なし | なし | null | なし |
| create_event | なし | なし | null | なし |
| update_event | 出来事 `eventId` | 出来事の版 | 出来事の版 | なし |
| delete_event | 出来事 `eventId` | 出来事の版と、子の集合の hash | 出来事の版 | `delete_event` |
| stamp_scene_event | 場面 `sceneId`・出来事 `eventId` | 紐付けの状態と、出来事の版 | null | `scene_event_link` |
| unstamp_scene_event | 同上 | 同上 | null | 同上 |
| set_event_participants | 出来事 `eventId` | 出来事の版と、参加者の hash | 出来事の版 1 件 | なし |
| add_event_relation | 出来事 `causeEventId`・`effectEventId` | 関係の状態と、両端の版 | null | `event_relation` |
| remove_event_relation | 同上 | 同上 | null | 同上 |
| apply_ai_tree_plan | 移動・改名の `nodeId`（全部） | 節の版。64 件か 32 KiB を超える時は、`basis` だけを節の集合の hash にまとめる | 全件を保持する | なし |

既存の対象を持たない作成は、基準が無いので `basis` と `baseVersions` を null にする。apply_ai_tree_plan で作成だけの構成案も、`basis` と `baseVersions` を null にする。移動・改名を含む構成案で、64 件か 32 KiB を超える時は `basis` だけを集合の hash にまとめ、`baseVersions` は全件を保持して Native に渡す。紐付け・関係の 4 本は `baseVersions` を持たず（null）、その状態は `basis` に入る。

## 4. 不変条件

- 第 2 の変更の受入れ条件をすべて満たすまで、旗は閉じたまま。
- DB の列・表は足さない。Mastra の回も既存の表に記録するので、行は増える（先の変更で接続する）。アプリの中の通信は、欄 2 つと、書込み直前の確認 1 往復が増える。
- 承認の記録は、既存の表の範囲に収める。
- 起動時の JS は、静的 import の増減と、`main.cjs` の実測 byte の差を分けて報告する。PR 本文には、静的・動的 import の増減と `main.cjs` の byte の前後の実測を書き、追加した import の理由を併記する。
