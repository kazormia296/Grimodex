# Write-Safety Gate A A2：承認カードと loop の配線（判断記録・画面側）

- 状態：起案（2026-12-06、技術判断。利用者の回答ではない）。旗は閉じたまま。範囲は画面の legacy の経路だけで、main の変更と Mastra の経路は含めない。
- 根拠：[A2 判断記録](gate-a2-approval-decisions.md)（DR-A2-6・7・8、第 4 節、第 10 節の DR-A2W-1・2・7・8・10・12）、[承認カードの判断記録](gate-a2-card-decisions.md)、型 `electron/shared/agentApprovalWire.ts`。A2 判断記録の第 10 節末尾の「配線の前に、第 4 節の owner と lifecycle の表を、begin の待ちと memory の観測の分まで足す」の、画面側の分をこの文書が持つ。
- 脅威モデルは変えない：認可は main が持ち、画面は承認の前に書込みの許可を持たない。画面が持つ値は ID と判断だけで、旗が閉じている間と、許可が応答に付いている間は、今の動きのまま。

## 1. 確かめた事実（master `a0960f9b3`。「読」＝この判断を書く担当がコードを読んだ。「報」＝調査の報告のまま、未確認）

- 読：loop は応答の道具呼び出しを `for…of` で 1 本ずつ `await executeTool` する。応答に付いた許可（`agentAuthorityCapabilities[tu.id]`）を 4 番目の引数に添える。ツール実行の後に `shouldAbort()` なら結果を積まずに終わる（`src/features/chat/agent/agentLoop.ts:288-345`）。
- 読：`createGuardedExecuteTool` の中で、`ask_user`・調査・全文注入済みの Codex 項目を先に処理した後、`writeGrantFailure`（許可が無ければ拒否、DR-A2-8）→ `beforeExecute`（assistant 行の確保）→ 実行の順（`src/application/chat/chatAgentToolHandlers.ts:427-480`）。
- 読：`createGuardedExecuteTool` を呼ぶ所は 2 つ：新規の turn（`chatTurnStoreActions.ts:931`）と再開（`chatAgentResumeStoreActions.ts:498`）。どちらも `getParentAuditExecutionId`（直前のモデル送信の `executionId`）と `getSignal`（turn の `AbortSignal`）を持つ（`chatTurnStoreActions.ts:899,1080-1081`、`chatAgentResumeStoreActions.ts:476,556-557`）。`executionId` は送信ごとに作られ、応答の後に記録される（`chatAgentSendToLLM.ts:103,151`）。道具は応答の後・次の送信の前に実行されるので、道具の実行の時点の `getParentAuditExecutionId()` が、その応答の `executionId`。
- 読：画面の `PROTECTED_TOOLS` は manifest の `mutate`／`destructive` から作る（`src/features/chat/agent/toolWriteAuthorization.ts:8-12`）。承認の対象の 14 本は `electron/main/agentApprovalProtectedTools.ts` の定数で、画面からは読めず、`propose_scene_body` は画面の一覧にだけ入る。
- 読：`ChatPanel.tsx` は会話の枠の下に `CodexApprovalCard` と `UserQuestionCard` を置く（`ChatPanel.tsx:507,515`）。
- 報：turn の `AbortSignal` は、モデル送信には渡るが、tool executor の引数や context には無い（`chatTurnStoreActions.ts:1038,1081`、`chatAgentSendToLLM.ts:149`）。
- 報：Stop は `stopGeneration("author_stop")` で controller を abort（`chatTurnLifecycle.ts:498`、`turnCoordinator.ts:162`）。作品・workspace の切替と窓を閉じるも同じ停止の口に理由を渡す（`chatStopConfirm.ts:39`、`workspaceOpenLifecycle.ts:105`、`closeQuiescenceController.ts:175`）。main へは A3 の通知（`finalizing`／`closed`）で届き、`approvalRuns.close` が待ちを解く（`agentRunLifecycleRoute.ts:226`、`agentApprovalRuns.ts:120`）。製品の A3 通知の旗は今は閉じていて、この hook は本番の承認の往復につながっていない（`agentRunNotifyAvailability.ts:4`）。
- 報：30 分の満了は main の timer が `timeout` で待ちを解き、Run を `approval_timeout` で中断にする。画面の turn controller を直接 abort する経路は無い（`agentApprovalExchange.ts:23,394`、`agentRunRecorder.ts:2068`）。
- 報：tool 行（`ToolCallBlock`）は結果が返ってから作る `ToolCallRecord` で描かれ、待ちの行は無い。`ToolCallRecord` は最終の `tool_calls` として DB に保存される（`chatTurnStoreActions.ts:1191,1247`）。
- 報：`chatTurnStoreActions.ts` は **2,359 行・runtime import 19 が上限で、今ちょうど上限**（`policies/architecture/large-module-debt.json`、`scripts/validate-architecture.mjs`。型だけの import は数えず、`import()` は数える）。抽出の前例：`chatAgentSendToLLM.ts`（#1374）、`chatTurnStoreComposition.ts`（#1391）。
- 報：再開（`resumeAgentRun`）は `rebuildAgentLoopResume` の `resume` バッチを渡さずに `runAgentLoop` を呼ぶ（`chatAgentResumeStoreActions.ts:508` 付近）。この点は配線の spec で確かめる。

## 2. 判断

- **DR-A2L-1 差し込み位置は guarded executor の許可の検査の直前。** `createGuardedExecuteTool` の callback で、`writeGrantFailure` の前に「承認の関門」を 1 つ呼ぶ。関門が動く条件は 3 つ全部：(a) 旗が開いている、(b) 承認の対象の 14 本のどれか、(c) 応答に許可が付いていない。1 つでも欠ければ何もせず今の動きのまま（旗が閉じている間と、`propose_scene_body` など対象外は変わらない）。関門は次のどちらかを返す：許可（承認された）、または道具の結果（承認されなかった・実行しない）。許可なら以後は今の経路（`writeGrantFailure` の検査 → `beforeExecute` → 実行）をそのまま通る。loop（`agentLoop.ts`）は変えない。
- **DR-A2L-2 関門に渡す値は既にある。** `executionId` は `getParentAuditExecutionId()`、`signal` は `getSignal()`、`projectId` と会話 ID は turn の値。関門は組み立ての場所（新規の turn と再開の 2 か所）で作って `createGuardedExecuteTool` の入力に渡す。AbortSignal を tool executor の引数に足さない（関門が自分で持つ）。
- **DR-A2L-3 14 本の一覧は `electron/shared` に置く。** 画面は main の定数を読めず、画面の `PROTECTED_TOOLS` は `propose_scene_body` を含むので使えない。画面用の一覧を `electron/shared` に置き、main の定数との一致を試験で固定する（main の定数を shared から読む形に直すのは SessionTasks の file なので、先に知らせる）。
- **DR-A2L-4 承認の owner は関門と、画面の memory の登録簿。** 関門は、`begin` を呼ぶ前に `changed` の購読を始め、`begin` が返るまで持つ。`changed` を受けたら `get` を読み、`toolCallId` と `executionId` が自分の呼び出しと同じ回答待ちの時だけ、`interactionId` を登録簿に入れる。登録簿は memory だけ（会話 ID ごとに高々 1 件。A3 の DR-A3-3 の「root ごとに pending は 1 件」と同じ）。**登録簿・store・`sessionStorage`・`ToolCallRecord`・log に `interactionId` を永続しない**。`begin` が返る・中断する・例外になるのどれでも、購読を外して登録簿から消す。
- **DR-A2L-5 カードは会話の枠の下に出す。** `ChatPanel` の `UserQuestionCard` の隣に、登録簿を読む 1 つの部品（カードの host）を置く。登録簿に `interactionId` があり、会話 ID が今の会話と同じ時だけ `AgentApprovalCard` を出す。`ChatPanel` が閉じていても関門は動き、開き直せば登録簿から出し直せる（配送が失われた後の出し直しは、この登録簿で足りる）。host・カード・内部通信の wrapper は 1 つの遅延読込みの chunk にまとめる（起動時 JS に入れない。chunk ごとに実測する）。card に渡す `api` は wrapper の 3 本（`getAgentApproval`・`answerAgentApproval`・`onAgentApprovalChanged`）を包む。
- **DR-A2L-6 `begin` の結果を道具の結果に写す。** 承認の口の失敗は道具の結果にし、**例外にして回を失敗させない**（待ちを残したまま回の失敗にしない。DR-A2W-12 の条件）。写し方は第 3 節の表。固定の文言は `electron/shared` に置き（Mastra の経路と同じ文字列を使うため）、画面に見える結果の行なので、文言の一覧を統合へ先に見せる。
- **DR-A2L-7 複数の道具と再開。** 1 本目が承認待ちの間は、loop が `await` しているので 2 本目以降は動かない（同じ応答の道具は元の順に 1 本ずつ）。再開は DR-A2W-7 のとおり loop の担当が元の順で進める。新規の turn と再開の 2 か所に同じ関門を渡す。再開の `resume` バッチの扱いは、配線の spec で今の動き（バッチを渡さない）を確かめてから決める。
- **DR-A2L-8 上限を守る形にする。** `chatTurnStoreActions.ts` は行も import も上限にあるので、**行を増やさない**：`createGuardedExecuteTool` を作る 9 行の呼び出しを、関門も一緒に作る抽出した関数の 1 呼び出しに置き換えて、行と import を増やさず減らす（新しい処理は `src/application/chat/` の別 module）。5-3e／f（Mastra）が `chatTurnStoreActions.ts` に足す余りも、この置き換えで作る。

## 3. `begin` の結果と道具の結果（案）

| `begin` の結果                         | 関門が返すもの                                          | AI に見える意味（固定の文言は別に一覧）                                                                                                         |
| -------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `approved`                             | 許可                                                    | 実行する（今の経路へ）                                                                                                                          |
| `rejected`                             | 道具の結果（実行しない）                                | 作者が拒否した。同じ変更をそのまま繰り返さない                                                                                                  |
| `superseded`                           | 道具の結果（実行しない）                                | 承認の前に対象や AI の利用方針が変わった。読み直して必要なら提案し直す                                                                          |
| `timeout`                              | 道具の結果（実行しない）。**回の扱いは未決（第 4 節）** | 30 分、返事が無かった                                                                                                                           |
| `aborted`                              | 道具の結果（loop が `shouldAbort` で捨てる）            | Stop・切替・窓を閉じる                                                                                                                          |
| `refused`（`request_too_large`）       | 道具の結果（実行しない）                                | 問 118 で確定：「変更の内容が大きすぎて表示できないため、実行していません。」（en "This change is too large to show, so nothing was changed."） |
| `refused`（ほかの理由・`unavailable`） | 道具の結果（実行しない）                                | 理由ごとに 1 つ、または「承認を開けなかったため実行していません」の 1 つにまとめる（未決）                                                      |
| 例外・wrapper の失敗                   | 道具の結果（実行しない）                                | 「承認を確かめられなかったため実行していません」                                                                                                |

## 4. owner と lifecycle（画面側）

| 経路                             | owner／開始                                                                                         | 停止・失効                                                                                                                                                                               | error／終端                                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 関門の `begin` の待ち            | 関門（turn の中。新規と再開の 2 か所で作る）。`begin` は IPC の同時実行の枠の外（DR-A2W-2）         | turn の `AbortSignal` で wrapper が `aborted` を返し、遅れて届いた許可は承認でも捨てる。Stop は main の `pending` を `cancelled`、切替・窓・終了は `interrupted` で残す（DR-A2W-10・12） | 失敗は道具の結果（DR-A2L-6）。`begin` が返る・例外・中断のどれでも購読と登録簿を片付ける（finally）                                   |
| `changed` の購読と `get`         | 関門（`begin` の前に開始）                                                                          | `begin` が返る時に外す                                                                                                                                                                   | 受けた `get` が失敗・`unavailable` なら登録簿に入れない。配送は保証されないので、待ちは最長 30 分（画面に見える制限。問 77 と同じ形） |
| 登録簿（memory）                 | 関門が書き、host が読む                                                                             | 関門の片付けで消える。会話の切替では消えず、host が会話 ID で絞る                                                                                                                        | 永続しない（store・`sessionStorage`・`ToolCallRecord`・log に入れない）                                                               |
| カードの host                    | `ChatPanel`（`UserQuestionCard` の隣。遅延読込み）                                                  | 登録簿が空・別の会話・unmount で消える。画面の停止ではその場で閉じる                                                                                                                     | カードの失敗の扱いは [承認カードの判断記録](gate-a2-card-decisions.md) の DR-A2C-2                                                    |
| 回答（`answer`）                 | カード（host が渡す `api`）                                                                         | `begin` の決着を待つ。回答の戻りは受理だけで許可を運ばない（DR-A2W-5）                                                                                                                   | 許可は `begin` の戻りで受ける。画面は `answer` の戻りを承認の根拠にしない                                                             |
| 30 分の満了                      | main の timer（`timeout`）。画面に直接届く経路は無い                                                | `begin` が `timeout` を返す                                                                                                                                                              | 回の扱いは未決（下）                                                                                                                  |
| 作品・workspace の切替、窓、quit | 既存の停止の口（確認つき）が turn を abort                                                          | 上の `aborted`。main の Run は `interrupted` で `pending` が残る                                                                                                                         | 再起動後の出し直しは legacy の再開の判定を通った時だけ（DR-A2W-4）。この配線の範囲外                                                  |
| 旗                               | `AGENT_APPROVAL_ENABLED`（SessionTasks の第 1 段で入る予定。2026-12-06 時点で未 merge）。閉じたまま | —                                                                                                                                                                                        | 旗は main の配線が入り、利用者の許可を得た後に main と同時にだけ開ける。この配線の PR では開けない                                    |

## 5. まだ決めていないこと（担当と持ち主）

- `timeout` の後の回の扱い（Mastra・SessionTasks と）：A3 の記録は Run を `interrupted (approval_timeout)` にする。画面の turn は、道具の結果を返して次の送信に進むか、回を止めて中断として見せるか。後者なら、画面の停止の口に使える理由があるか。
- `refused` の理由ごとの結果の文言（統合を通して利用者へ。画面に見える）。
- 再開の `resume` バッチと、中断後の再表示（Mastra の ④）との継ぎ目。
- 旗の名前と開ける順は SessionTasks の `AGENT_APPROVAL_ENABLED` に合わせる。

## 6. PR の分け方と受入れ（案）

1. この文書だけの PR（docs）。
2. 配線：画面の関門・登録簿・host・14 本の一覧と試験・guarded executor への差し込み（旗は閉じたまま）。新規の turn と再開の両方。`chatTurnStoreActions.ts` の行・import は増やさない。受入れの spec：旗が閉じている間は今と同じ／許可が付いている呼び出しは関門を通らない／承認・拒否・superseded・timeout・aborted・refused・例外の各結果／Stop と切替で購読と登録簿が片付く／`interactionId` がどこにも永続しない／起動時 JS が増えない（chunk ごとの実測）。
3. 旗を開ける前：実 main の往復（SessionTasks の第 3 段が入ってから）、実機の確認（待ちの間に対象を開いて確かめられるか。DR-A2-15 の (4)）、表示の時間の測定（上限 20 万字、問 118）。
