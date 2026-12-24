# 判断の記録：AWA/1（アプリ内の AI と MCP が、作者の年表の出来事を更新・削除するときの承認）

確認済みの行は、台帳 `docs/plans/nir1-l6-l9-execution-plan.md` の `nir1-agent-event-write-approval-proposal/1#agent-event-write-approval`（確認 141）と `nir1-agent-event-write-approval-proposal/1#mcp-author-event-write`（確認 142。どちらも 2026-11-23、blockedReason none）。着手の時期は、2026-11-27 にユーザーが「今から並行で」と決めた（推奨は「RA7・RD6 の後」で、推奨と違う選択）。PR の分け方の下書きは `fusion-eval-data/handoff/awa1-pr-plan-20261127.md`（設計 §5 の順の 8 本）。

## この PR（§5 の 1、文書だけ）の範囲

設計 §2.7 が名指す契約の文の改め：ADR 004・005・006・007・008、`policies/narrative/mutation-authority-routes.json` とその schema、`scripts/quality/validate-semantic-core-boundary.mjs` の `EXPECTED_CONDITIONAL_CONTROLS` とその試験、AI エージェントの設計書、MCP サーバーの設計書、roadmap の Current snapshot、Mastra の移行計画の MP-6 の条件（台帳 505 行の範囲が名指す「Mastra の計画の MP-6 の条件への試験の追加」）。GDX-TOOL-001（`policies/quality/iron-laws.md`）と `agent-tool-manifest.json` は触らない（確認 86。manifest は PR 4）。設計の脅威モデルと Mastra の脅威モデル（D13・T11・W 表）は変えない。

## DR-AWA-1　MCP の免除を、どの control で受けるか（§2.7 の (i)／(ii)）

設計 §2.7 は、ADR 006 :84 の「Interactive Agent Command は Field Authority admission を常に要する」と、routes JSON の `requiredControls` の `field-authority` のままでは、MCP の免除（作者の持ち主の拒みを外す）を扱えないとし、(i) MCP を `interactive-agent-command` の例外にする、(ii) 承認つきと MCP の免除の両方を受ける別の条件つき control を置く、のどちらかを技術判断で選ぶとした。

**(ii) を選ぶ。** `field-authority` は全部の呼び出しで必須のまま残し、作者の欄に触れる出来事の更新・削除（削除に伴って因果で結ばれた出来事の作者の欄に触れる場合を含む）に、条件つきの `author-field-override` を足す。アプリ内では main が 1 回ずつ承認した `ApprovalRequest` を一回限りの capability に替え、MCP では書き込みの許された 1 つの作品に固定した接続で、起動時にサーバーが作る `McpNoApproval { project_id }` を同じ control の別の根拠にする。Native は作品の一致を確かめ、作者の持ち主の拒みだけを外す。ロック・ほかの書き手・全作品の接続は外さない。payload の `surface` から免除は得られない。

理由：(i) は MCP を route の例外にするので、`field-authority` の検査そのものが MCP に掛からない形になり、免除の範囲（作者の持ち主の拒みだけ）より広く外れる。(ii) は必須の control を全部の呼び出しに残したまま、外せる拒みを 1 種類に絞れる。名前は、validator が「required と conditional に同じ control を置けない」と拒むので、`field-authority` と別にする（§2.7）。

## DR-AWA-2　承認待ちの記録（2026-11-27 の問 22〜23 による改訂）

ユーザーが、Gate A で承認が要る書き換え系の tool の承認待ちを DB に記録し、AWA/1 の作者の出来事の更新・削除の承認にも同じ記録を及ぼすと決めた（問 22「記録する」・問 23「及ぼす」。記録は contracts `2bb2083ee` の `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`。A3 の担当〔grimodex-59〕のセッションの問いで、統合者が写した）。設計 AWA/1 の「承認の要求は main のメモリだけ、却下・時間切れは DB の行を足さない」と、ADR 007・008 の 11-23 の追補の同じ読みは、この範囲で改める。この PR では、ADR 007・008 の該当の項目の直後に 11-27 の改訂を足した（11-23 の文は残す）。設計の下書きの本文は、確認の SHA に結ばれているので書き換えず、この記録と ADR の改訂を正とする。

- 記録の実体は A3 の `agent_run_interactions`（`kind=approval`、Run は `waiting_approval`）。再起動の後も、承認待ちのカードを起点の会話に出し直して続けられる。
- 保存した承認はそのまま認可に使わない。一回限りの capability に交換する時点で、main が確かめ直す。
- 記録の中身は対象の要約と作者の判断。Run の終端で、承認・却下・期限切れの記録の中身（要求と判断）を消す。行そのものは、Run の行と一緒に、会話・作品の削除まで残る（A3 の DR-A3-14 と同じ言い方）。
- 承認待ちの期限（A16 の 5 分。既存の `AGENT_AUTHORITY_CAPABILITY_TTL_MS` を共有）が切れたときは、A3 と同じく、記録を承認待ちのまま残し、Run を中断（`approval_timeout`）にして、後から「続ける」で承認できる形にする（問 23「両方を同じ記録に揃える」「年表の承認待ちも再起動の後に続けられる」の読み。起案者の読み）。**変えないもの**：承認してから使えなくなるまでの 60 秒（A7）、1 回の応答で 5 件・1 つの窓で同時に 16 件（A14）。どちらも確認 133 (3) でユーザーが選んだ値で、この改訂では動かさない。
- 帰結：AWA/1 の main の PR（PR 4）と画面の PR（PR 5）は、A3 の記録（`agent_run_interactions`）が master に入ることに依存する。A3 の担当は、AWA/1 の実装に触る前にこちらへ連絡すると言っている。

## DR-AWA-3　起案の後に確定した A2・A3 との関係（2026-11-29）

AWA/1 の起案（確認 141・142）の後に、次が確定した。起案の本文は書き換えない。問 29・36・43 の記録は contracts の `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`。

- A2 の判断記録 [gate-a2-approval-decisions.md](../gate-a2-approval-decisions.md)（利用者の回答、contracts の問 36）。
- 提案した時点の対象の版を承認の要求と一緒に保存する（利用者の回答、問 29。「対象の種類・ID・版（版が無ければ内容の照合値）だけ」「本文は保存しません」「出し直すときに提案の後の変更があれば、承認画面を出さず AI に知らせて提案し直させます」）。
- 出来事の削除の承認では、参加者・場面との結び付き・関係の変化も照らす（利用者の回答、問 43。A2 の delete_event）。

### 記録の形（技術判断）

- A3 の記録の `target_basis` には、対象の出来事を `sourceKind=event`（A2 の DR-A2-11 の語）、`sourceId`＝出来事の id、`version`＝出来事の版で載せる。本文は載せない。port の型は 1 件につき版か内容の照合値のどちらか一方なので（`electron/shared/agentRunTypes.ts` の `AnalysisReadBasisEntryV1`）、A4 の指紋は `target_basis` の版と別の束縛として扱う。
- A7 の「承認してから 60 秒」は、A2 の DR-A2-9 と同じ。
- A2 の交換の service（#1232、`electron/main/agentApprovalExchange.ts`）と A3 の port が master にある。AWA/1 の main の PR は、二つ目の承認の仕組みを作らず、これに合わせる。

### 経路の限定

「再起動の後も承認待ちのカードを出し直して続けられる」（DR-AWA-2）は、経路を限っていなかった。Mastra の経路の Run は当面 `resumable=false` で、再起動の後の出し直しは legacy の経路だけである（A2 の判断記録の第 4 節、問 22・23 への注）。

### 未決（AWA/1 の PR 4 の前に決める）

1. **Stop・切り替えの扱い。** AWA/1（A16）は、Stop を `reject`、作品・workspace の切り替えを `superseded` にする。A2（DR-A2-7）は、Stop で pending を `cancelled` にし、切り替え・quit・時間切れは Run を `interrupted` にして pending を残す。
2. **承認待ちの期限。** AWA/1 は応答から 5 分（A16。DR-AWA-2 は、切れた後も pending を残すと定めた）。A2 は 30 分。
   - 1・2 をどちらに寄せるかは、利用者に伺う（寄せるなら、確認済みの起案の改訂になる）。伺う役は年表（統合の割り当て、2026-11-29）。回答まで、AWA/1 の記録はこのままにする。
3. **版が上がらない変化の扱い。** 出し直しのときの「提案の後の変更」（問 29）を、A4 の指紋が覆う参加者・場面との結び付き・関係についてどう見つけるか。削除で `/relations` が変わる他の出来事を `target_basis` に載せるか。A2・A3 に合わせる PR で決める。
4. 「AWA/1 を A2 の交換と A3 の記録に合わせる PR」は、年表の持ち分（統合の割り当て、2026-11-29）。着手は 1・2 の回答の後。A2 の交換や port の型を変える前に、統合に知らせる。

## DR-AWA-4　2 本目の入り方：承認の免除は 4 本目まで閉じる（2026-11-29、技術判断）

更新の承認には旗（O1・O2 は削除の旗）が無い。2 本目で Native が payload の承認の欄（`humanApproval`）を読むようになると、main が renderer の持ち込みを拒む（A8 (3)。4 本目）までは、画面の層が自分で承認の欄を付けて、作者の欄を書ける形になる。2 本目は Native の閉じた定数（`AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED = false`）を置き、閉じている間は `humanApproval` を持つ更新を拒む。試験だけが開いた形を呼ぶ。4 本目（main の承認と、持ち込みの拒み）で開ける。受入れ 2 のうち、2 本目が固定するのは Native の層だけ。

## DR-AWA-5　値が変わる欄だけ・0 件の拒みを掛ける経路（2026-11-29、技術判断）

更新の writer の本体は、画面の手の編集・元に戻す／やり直し・取り込み・MCP も通る。F9（値が変わる欄だけ、0 件は拒む）は、起案が名指す AI の経路（`interactive-agent-command` と surface=mcp）にだけ掛ける。`human-direct`・`history-replay`・`import-apply`・`restore-or-migration` は今のまま（同値でも成功し、版が上がり、journal と記録が今と同じ）。0 件の拒みは、同じ requestId の再送の判定の後に置く。MCP の今の例外（日付の補い）は残す。

見える変化（4・5 本目の前から出る）：AI と MCP の、値が同じだけの更新は失敗になる（今は版が上がって成功する）。AI と MCP が、作者の欄を同じ値のまま添えて別の欄を直す更新は、通るようになる（今は拒まれる）。

## DR-AWA-6　2 本目で触らない範囲（2026-11-29）

- 削除の payload と削除の writer（M3 が問 43 の照合を足している。7 本目で扱い、M3 の照合の補助を使う）。
- `electron/main/ipc.ts`・`electron/shared/ipcContract.ts`（4 本目）。probe の N-API は呼び手なしで、IPC の一覧に載せない。
- MCP の免除（3 本目）、manifest、renderer、日英の文言。

## DR-AWA-7　2 本目の実装で決めたこと（2026-11-29、技術判断）

- 承認の記録（R1）は、変更記録の最後の段（`change_events` の authorityEvidence を文脈から作り直す段）に、Native の writer だけが文脈へ足す欄（`nativeHumanApproval`）で渡す。N-API の入口と renderer の文脈の型は変えない。renderer の文脈は型を通るので、この欄を持ち込めない。
- 日付の補い（CED/1）の扱いは変えない。補いで入る日時の欄は、持ち主の検査と probe の承認の欄に含めず、system の持ち主で記録する。AI の経路で、値が変わらない呼び出しは補いも始めない。
- 気づいたが、この PR では直さないこと：`agent_event_update` を `history-replay` の Undo で呼ぶと、変更記録の連続性の検査（`NARRATIVE_CHANGE_FEED_DISCONTINUITY`）で拒まれる（この PR の前から。renderer に呼び手は見当たらず、画面の元に戻すは undo journal の適用を使う）。

- 別の目の点検（2026-11-29、read-only。P0 なし）で出た点の扱い：
  - 日付の補いは、明示ロックのある日時の欄も値を入れる。DR-CED-23（確認 162、問 3。所有者とロックの記録は保つ）の確定した扱いで、承認の経路でも変えない。F3 は、呼び出しが指定する変更に掛かる。
  - `timelapse_append_batch` は画面の層が渡す payload をそのまま監査の連なりに保存するので、画面の層は承認の記録の欄を含む任意の記録を足せる（この PR の前から）。起案の脅威モデルは画面の層の乗っ取りを範囲外にしているので、この PR では変えない。
  - probe は空の題を `invalid-input` にする（A2 は空の題を「指定なし」に変換してから渡す形）。Mastra の道具の正規化は今は空文字を残すので、4 本目の共有の変換の関数で揃え、実際の変換を通る試験で固定する。

## DR-AWA-8　3 本目（MCP の更新の免除）の入り方（2026-11-29）

- 免除（`McpNoApproval { project_id }`）は、`GrimodexServer` が接続の開始のときに、固定した 1 作品の書き込み可の接続にだけ作る。Native は作品の一致を確かめ、作者の持ち主の拒みだけを外す。ロック・0 件・secret の拒み、削除は変えない。持ち主は人のままで、変更の記録に `humanFieldOverride: "mcp-no-approval"` と欄を残す（R3）。
- Rust の型だけでは、別の code が `McpNoApproval` を作ることを防げない（起案の残る制限）。作成箇所は試験で固定する。
- 今の master は MCP の tool の呼び出しを egress の門（D2A）で拒んでいるので、この PR の免除は、MCP の送信を開けるまで画面や外の接続には現れない。
- 公開版には、4〜6 本目と同じ版にだけ入れる（O8）。AWA/1 と A2 の食い違いは、利用者が 2026-12-01 に「ほかの書き換えの承認に揃える」と答えた（確認 167 の 3A）。4 本目は起案の差分の行の確認の後に作る。この PR は承認待ちの動きに依存しないので、先に master に入れる（§5 の順番）。
- 全作品の接続（免除を持たない MCP の呼び出し）にも、持ち主の判定を probe と同じ規則で掛ける。作者の出来事の開示の場面は、欄に持ち主の記録も旧値も無くても拒む（F1・M2・M10 (a)「全作品の接続では作者の出来事は今までどおり書けない」。2 本目までは、空の開示の場面だけは書けた）。拒みを増やす向きの直しである（起案者の読み）。
- R3 の印（`humanFieldOverride` と `paths`）は、`timelapse_append_batch` を通す画面の層の追記でも書ける。DR-AWA-7 の記録した制限と同じで、起案の脅威モデルは画面の層の乗っ取りを範囲外にしているので、この PR では変えない。
- 設定画面の説明（M10 (c)・O5）は、削除の免除を閉じているので「書き換え」だけを述べる（削除は 7 本目で足す）。日本語は `ja.json`（起動時に読む）に足さず、`McpIntegrationSection` の既定の文に置き、英語は `en.json` に足した。MCP の呼び出しの全拒否を開けないまま公開する場合は、この文を公開の前に直す。画面の文は「あなたが書いた内容」に絞る：全作品の接続で拒むのは、作者が書いた欄と作者の出来事の開示の場面で、作者の出来事の、作者が書いていない欄は書ける。

## DR-AWA-9　年表の承認の待ち方を、ほかの書き換えに揃える（2026-12-04）

- 利用者が `nir1-agent-event-write-approval-amendment/1#approval-wait` を確認した（問 86、contracts `121ede214`。確認台帳の 2026-12-04 補足）。規則の正本は[差分の起案](../nir1-agent-event-write-approval-amendment-1-draft.md)。
- DR-AWA-3 の未決 1（Stop・切り替え）と 2（承認待ちの期限）は、確認 167 の 3A、問 60・74・83 と、この差分で決まった。未決 3（版が上がらない変化）は差分の D5（技術判断）で決めた。未決 4（A2・A3 に合わせる PR）は残る。
- A2 の実接続（承認カード、回答の経路、executor、記録と台帳の結び）は Mastra の担当（2026-12-04、統合の連絡）。AWA/1 の 4 本目は、main と IPC の実接続の見込みが出てから合わせる。二つ目の承認の仕組みは作らない（差分の D8）。
- 年表の承認は、A3 の記録と「続ける」の画面が使えるようになるまで有効にしない（差分 §4 の h、問 86）。公開版の MCP の免除は、承認の仕組みと同じ版で出す（O8、問 81）。
- 信頼境界：actor・送信先・保存する内容は増やさない。AWA/1 の脅威モデルの H1 (k)「却下・時間切れ・中止は、一般の文だけを AI に返す」は、一般の文を返すのは作者が却下した時だけになり、時間切れと中止（Stop・切替・終了）では AI に何も返さない（AI に渡るものは減る向き）。この読み替えは、確認した差分の D3・§6 の文（D3 の【技術】の項目。問 86 の問いでは技術判断として伝えた）による。時間切れや切替の後に残る承認の記録は、問 22・23・29 で確認した範囲（対象の要約と版と作者の判断。本文なし。Run の終端で中身を消す）。保存した承認は認可に使わない。
- この PR は文書だけで、製品の挙動を変えない。

## DR-AWA-10　4 本目（結線）の設計：A2 の承認の交換で、AWA/1 の承認を運ぶ（2026-12-06、技術判断）

範囲は文書だけ。4 本目の分け方と、A2 との境界を決める。製品の挙動は変えない。DR-AWA-3 の未決 4（「AWA/1 を A2 の交換と A3 の記録に合わせる PR」は年表の持ち分）に当たる。統合の了承（2026-12-06）：順番は「この記録 → 4a（口 A と A2② の内部通信が master に入った後）→ 4b」で、結線が着手できる状態になったら SRA/1 の残りより先にする。

### 確かめた事実（master `c7a7bc510`。実行はしていない。grep と該当行の読み）

1. 更新の旗 `AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED = false`（`agent_writes.rs:9114`）が閉じている間、Native は `humanApproval` を持つ更新を拒む（`:9124-9128`）。削除の旗 `AI_AUTHOR_EVENT_DELETE_ENABLED = false`（`agent_event_write_probe.rs:12`）も閉じている。
2. TypeScript（`electron`・`src`）に `humanApproval` を扱う箇所は 0 件。つまり今、renderer が payload に `humanApproval` を入れても、止めているのは Native の旗だけである。A8 (3) の「main が renderer の持ち込みを拒む」は未実装。旗を開ける前に入っていなければならない。
3. 承認の欄 `AgentEventUpdateApproval`（`agent_writes.rs:6323`、`deny_unknown_fields`）は、`approvalId`・`operation`・`projectId`・`eventId`・`approvedPaths`・`eventVersion`・`eventFingerprint`・`toolCallId`・`approvedAt`（main の時計、Unix ms）。Native の検証は「必要な欄 ⊆ approvedPaths ⊆ 触る欄」（`:9314-9315`）。承認があると、書き込みは `EventWriteExemption::Approved` として扱われ、監査に `humanApproval` が残る（`:16917` の試験）。
4. `agentEventWriteProbe` の製品の呼び手は無い（N-API の export と Rust の試験だけ）。
5. A2 の承認の交換は、`agent_approval_begin`・`agent_approval_answer`・`agent_approval_get` と通知 `agent-approval:changed`（`electron/shared/agentApprovalChannel.ts:22-25`。#1518 で契約と `profileEgress` に登録済み。DR-A2W-1〜5）。AWA/1 の起案が使う `agent_approval_describe`・`agent_approval_decide`（A5・A6）は、どこにも登録されていない。
6. `set_event_participants` ほかの道具は、AWA/1 の対象外（proposal の M6。作者のものへの書き込みは拒まれる）。

### 決めたこと

- **DR-AWA-10-1　二つ目の承認の仕組みを作らない（差分 D8 の読み替え）。** AWA/1 は A2 の交換（begin・answer・get・changed）を使う。D8 が「残す」と書いた `agent_approval_describe`・`agent_approval_decide` の名前は、A2 の名前に読み替える（describe の役は get、decide の役は answer）。名前を変える必要が出たら差分を改める、と D8 が書いているので、4a の PR で D8 の文を直す。カードの内容（A12）・AI に返す文（A13）・承認の数（A14）は、差分の「変えないもの」のまま。
- **DR-AWA-10-2　`humanApproval` は main が作り、renderer からは受けない（A8 (2)(3)）。** A2 の executor が承認の grant を使う時に、main が `AgentEventUpdateApproval` を組み立てて Native に渡す。組み立ては、年表側が 1 つの関数（main）に置き、executor（Pub-G Gap の担当）がそれを呼ぶ。`approvalId` は A2 の承認の ID、`toolCallId` は承認した呼び出し、`approvedAt` は main の時計、`eventVersion`・`eventFingerprint`・`approvedPaths` は、カードを出した時の口 A（`agentEventUpdatePreview`）の戻りから取る。A10 のとおり、カードに見せていない欄は `approvedPaths` に入れない。renderer が payload に持ち込んだ `humanApproval` は、承認つきでない呼び出しも含め、すべての命令で検証の段階で拒む（黙って捨てない）。命令の一覧は `ipcContract.ts` に書き、試験は全命令を回す。
- **DR-AWA-10-3　`humanApproval` を付けるのは、口 A の `classification` が `needs-approval` の時だけ。** `allow` の時は付けない。付けると、承認が要らなかった書き込みに「人が承認した」という監査の記録が残る（事実 3。私の読みで、4a の試験で固定する）。`locked` は「承認しても通らない」ので、A2 はカードを出さない。
- **DR-AWA-10-4　本体は 2 本に分ける。** 4a：旗を閉じたままの結線（DR-AWA-10-1〜3、renderer の持ち込みの拒みと全命令の試験、manifest の欄〔確認 86、GDX-TOOL-001〕、試験だけが開いた形で通る往復）。4b：更新の旗を開ける 1 点。4b は、A2 の実接続・A3 の記録と画面・旗を開ける順（統合が A2・A3・L・M の旗をまとめて版の前に計画し、一覧を利用者に見せてから開ける。利用者は問 110・112 で「旗も全部開けて版を出す」と決めている）の後。旗を開けること自体に個別の確認は要らない、と統合が確認した。削除の旗は、さらに別の 1 本（確認 74・77）。
- **DR-AWA-10-5　依存と順番。** 4a は、A2② の口 A（`agentEventUpdatePreview`。SessionTasks が出す）と、A2② の内部通信（`ipcContract.ts`・`ipc.ts`・`profileEgress.ts`）が master に入った後に着手する。同じ file を触るので、先に出さない。executor の側（A2 の承認を grant にして update を呼ぶ）は、4a が入るまで `humanApproval` を付けない形で作られる（SessionTasks と合意）。

### 受入れ（4a で固定する）

- 旗が閉じている間、renderer・main のどの経路から `humanApproval` を持ち込んでも拒まれる（全命令を回す）。試験だけが旗を開けた形では、`needs-approval` の更新が承認つきで通り、`allow` の更新に承認が付かない。
- `approvedPaths` は、カードに見せた欄だけ。見せていない欄に触れる呼び出しは、承認があっても拒まれる（A10）。

### 信頼境界

actor・送信先・保存する内容は増やさない。承認の記録の中身（対象の要約・版・作者の判断。本文なし）は DR-AWA-9 のまま。AI に返す文は A13 の固定の文だけ（口 A の `plannedState` は作者のカードだけに渡し、AI の tool result に載せない）。この記録は文書だけで、製品の挙動を変えない。

## DR-AWA-11　4a の実装で決めたこと（2026-12-07、技術判断）

範囲は 4a-1（旗を閉じたままの結線）。製品の挙動は変えない（更新の旗 `AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED` は閉じたまま）。確認済みの actor・防御・受入れ（確認 141・142、DR-AWA-10）の範囲内で、新しい送信先・保存範囲の拡大・閾値の緩和・旗の開放・公開・新しい契約は無い。AWA/1 は NIR-1 の残りレーンの委任の外なので、判断と信頼境界をここと PR 本文に残し、範囲を越える点が出たら統合へ下書きを回す。SessionTasks（A2 の担当）とは、builder の形と承認の運び方を 2026-12-07 に合意した（下の 11-4・11-3）。

- **DR-AWA-11-1　4a を 2 本に分ける。** 4a-1：持ち込みの拒み、main 発行の承認の運び方、builder、カードの条件、Rust の試験、D8 の文の直し。4a-2：manifest の欄（確認 86、`confirmationResolver`）。manifest は AI の動作契約（grimodex-author と impact gate の対象、全 suite、renderer が import する JSON で起動時 JS に効く、`build.rs` は Rust）で、同じ PR に載せると信頼境界の検証が重くなる。4a-2 は 4a-1 の merge の後に出す（PR の枠は 1 本ずつ使う）。
- **DR-AWA-11-2　持ち込みの拒みの位置。** Native の `AgentEventUpdatePayload` が文字列キー `humanApproval` を読むのは、`agent_event_update`・`event_update` のアダプターだけ（bulk・削除・参加者の DTO に欄は無い）。拒みは次の 2 か所。(a) この 2 つのアダプター（`dispatchInvoke` と Mastra の直呼び〔`mastraTurnOwner.ts`〕の両方が通る。Mastra の payload はモデルの入力由来なので、renderer より現実的な持ち込み元）。(b) `dispatchInvoke` の入口（全命令。`args` 直下と `payload` 直下の自分の持つキー）。値は読まず、getter のあるキーも拒む。**入れ子には掛けない**：Native が読むのは payload 直下だけで、入れ子まで掛けると、変更記録の `authorityEvidence.humanApproval` のような正当な往復のデータを誤って拒む恐れがあるため。黙って捨てずに、固定の文言で失敗にする（キー名・値・承認 ID を返さない）。試験は `NAPI_COMMANDS` と `SHELL_COMMAND_NAMES` の和集合を `dispatchInvoke` で回し、2 つのアダプターは `run` を直に呼ぶ形でも回す（命令が足されると自動で試験に入る）。`ipc.ts` は触らない。判断の基準は「文字列キー `humanApproval` が、出来事の更新の DTO に届くのは、上の 2 つのアダプターだけか」である。`dispatchInvoke` を通らずに payload を Native へ渡す経路は 1 つ見つかった（`narrative_scene_body_declaration_declare`：`mainGrant.run` から Native の `mainGrantPreview`。2026-12-07 の調査）が、その DTO（`DeclareRequest`）は未知の欄を拒み、出来事の更新の承認には使われないので、拒みを足さない。`ipc.ts` が `dispatchInvoke` の前に応える命令（`get_profile_egress_status`・`request_profile_activation`）も、payload を Native の writer へ渡さない。全命令の試験は、`dispatchInvoke` が扱う全命令（`NAPI_COMMANDS` と `SHELL_COMMAND_NAMES` の和集合）を回す。別の経路が足されて `AgentEventUpdatePayload` に届くようになる時は、この基準で見直す。
- **DR-AWA-11-3　main 発行の承認の運び方。** 非列挙の symbol sidecar（`MAIN_EVENT_UPDATE_APPROVAL_SIDECAR`）を、`payload` ではなく `args` に付ける（`{ ...payload }` の展開でモデルの入力から写らない。structured clone も symbol を運ばない。`MAIN_GRANT_SIDECAR` の先例）。`agent_event_update` のアダプターだけが、sidecar を検査して `humanApproval` に展開する。検査は、9 欄の完全一致・`operation` が `event.update`・`projectId` が payload と一致。文字列キーの拒みは、sidecar があっても常に効く。
- **DR-AWA-11-4　builder。** `buildAgentEventUpdateHumanApproval({ projectId, eventId, approvalId, toolCallId, approvedAt, preview, shownFields })`（`electron/main/agentEventUpdateHumanApproval.ts`。renderer から import しない）。`projectId`・`eventId` は交換が持つ main の値で、口 A の戻りは変えない（Rust・d.ts を動かさない）。戻りは 3 択：`not-required`（`allow`）、`approval`（`needs-approval`）、`refused`（それ以外すべて）。`refused` では grant を成立させない。`approvedPaths` は、`approvalFields` の全件が `shownFields` にあり、かつ `touchedFields` にある時だけ作り、1 件でも欠ければ `refused`（欠けた項目を落として承認を成立させない。見せていない欄は入れない〔A10〕）。`locked`・未知の分類・非 preview・欠け・型違い・別の event・重複は `refused`。`approvedAt` は main の時計の Unix ms で、非負の安全な整数。`eventVersion`・`eventFingerprint` は preview からそのまま採る。
- **DR-AWA-11-5　カードの条件。** `buildAgentApprovalEventUpdateCard` は `needs-approval` でもカードを出す（`locked`・非 preview は今のまま拒む）。`approvalFields` が空・欠け・型違い・別の event、または 1 件でもカードの `fields` に無いなら `input_unsupported`。builder に製品の呼び手は無いので、4a-1 では動きは変わらない。
- **DR-AWA-11-6　固定する試験。** 受入れの 2 点を、vitest（実ルーターと Native の stub）と Rust の試験で固定する。旗は定数なので、開いた旗の成功側は Rust の既存の試験用入口（`write_event_update_for_preview_test`）で、「`needs-approval` が承認つきで通り、監査に載る」と「同じ旗の開いた形で、`allow` は承認欄なしで通り、承認の監査の印が付かない」を固定する。TS 側は、builder の出力と sidecar の展開が Native の stub に届くところまで。新しい pipeline spec は足さない（実 addon の旗は閉じていて、成功側を通すには製品向けの切替口が要るため）。
- **SessionTasks の 3-4 への申し送り（交換・grant の側は 4a で触らない）。** (a) A7 の 60 秒は承認の受理時刻から数える（grant の活性化からではない）。(b) `sameObservation` は `cardFacts` を比べないので、版と指紋の一致は別に確かめる。(c) カードの後に足された AI 所有欄は、Native の必要集合に入らないので、main が digest・実効 patch で照合して止める。(d) builder が `refused` の時は grant を成立させない（`allow` の `not-required` と区別する）。
- **旗の順（統合の制約、2026-12-07。この PR は旗を開けない）。** A2 の `needs-approval` のカードを作者に出す旗は、4b（更新の旗）と同時か、その後に開ける（先に開けると、承認しても Native が拒む画面になる）。この順は、旗を開ける順の計画に入れ、版の前に利用者へ見せて決めてもらう。それまでは、両方の旗とも閉じたまま。SessionTasks の 3-4 の DR も同じ形にそろえる。

## DR-AWA-12　4a-2：道具の一覧に、確認の要否の決め方の欄を足す（2026-12-07、確認 86、技術判断）

- **足す欄。** `agent-tool-manifest.json` の `update_event` と `delete_event` の 2 件だけに、`confirmationResolver: "field-authority"` を足す。意味は「確認が要るかは、触れる項目の持ち主で決まる。決めるのは Native」。`requiresUserConfirmation`（`false`／`true`）・`effect`・`approvalMode` は変えない。`remove_event_relation` は AWA/1 の対象外なので足さない。
- **実行時には読まない。** 承認の判定は今のまま口 A（probe）と Native の検査が行う。欄は、確認の要否の**決め方**を一覧に宣言するもので、個々の呼び出しの要否を一覧だけから解けるようにするものではない（確認 86・起案の ◆T1。GDX-TOOL-001 の本文は変えない）。
- **整合の検査。** `grimodex-ai` の `build.rs` は、欄が文字列でない・`field-authority` 以外・read の道具に付いている場合にビルドを失敗させる。道具の項目には `deny_unknown_fields` を付け、綴り違いのキーが未知の欄として読み飛ばされないようにする（今の 44 件は決まった欄だけを持つ。欄を増やす時は `build.rs` の型に足す）。`scripts/quality/quality-workflow.test.mjs` は、欄を持つのがこの 2 件だけで、値と既存の確認の旗・承認の方式が今のままであることを固定する。
- **範囲。** 評価の fixture・policy の本文・`evals/` は変えない。道具の定義（モデルに見える schema と説明）は変えないので、定義の固定 bytes は変わらない。旗は開けない。

## DR-AWA-13　回答の時の照合と、承認の印の受け渡し（2026-12-23、技術判断）

DR-AWA-11 の申し送りのうち (b)・(c)・(d) に当たる。旗を閉じたままの結線で、製品の動きは変えない。actor・送信先・保存する内容・IPC の形・画面の文は増やさない。

- 承認の結果を記録する前に照合する。合わなければ承認は成立せず、今ある「無効」（`superseded`）で終える。新しい終わり方と新しい文は作らない。
- 比べるのは、下見の分類、出来事の版、指紋、承認が要る欄の一覧、触る欄の一覧、保存される値の一覧（`plannedState.fields` の `path` と `after`）。仮の開始日のように版・指紋・触る欄に出ない値もカードに出るためである。欄の一覧が同じでも、表示時と回答時の分類が違う場合や、どちらかが `allow` と `needs-approval` 以外の場合は、印を作らず `superseded` で終える。
- 承認する欄は、カードに見せた欄の名前と突き合わせて組み立ての関数が決める。見せていない欄は入らない。
- `approvedAt` は回答を受理した時の main の時計。期限の判定と同じ 1 回の読みを使う。
- 照合するのは、カードを作って見せた `update_event` の承認。カードを作る部品を渡さない交換（今は試験だけ）では、照合も印も無い。印が無ければ、作者の項目に触れる更新は Native が拒む。
- カードの後に触る欄が増える道は 2 つあり、別々に止める。(1) 出来事の側が変わって増える時は、回答の時の一覧の照合と、書込みの時の Native の版・指紋の検査で止める。(2) 書込みの呼び出しの payload に欄が足される時は、許可を使う時の入力の照合（今ある digest と実効 patch の照合）で止める。足された欄が AI の持ち物で、Native の「承認が要る欄」に入らない時も、(2) の照合で止まる。

### 持ち主と寿命

| 持つ物 | 作る所と持ち主 | 始まり | 終わり | 再起動の後 | 出さない所 |
|---|---|---|---|---|---|
| 見せた状態（待ちに入る前に読んだ下見の凍結した写しと、カードに見せた欄の名前の一覧） | 承認の交換。`request` と `reopen` の 1 回の呼び出しの局所の値 | カードを作った時 | その待ちの決着（承認・拒否・無効・期限切れ・中断・通知の失敗）で参照が終わる | 残らない。`reopen` が読み直して作り直す | 記録、台帳、通知、IPC の応答、log |
| 受理の時刻 | 交換の `resolve`。main の時計を 1 回だけ読む | 回答を受理した時 | その承認の処理が終わる時 | 残らない | 画面、log |
| 承認の印 | 交換が、照合の後に 1 回だけ作る。持つのは許可の記録 1 件 | 許可を有効にした時 | 一度きりの使用、取り消し（Stop・中断・切替・失敗・期限の timer）、期限切れの片付けのどれか早いもの | 残らない（memory だけ） | 画面へ返す許可の値、台帳、log |
| 呼び出しに付ける印 | IPC の router。1 回の呼び出しの引数（列挙されない symbol の欄） | 許可を使った直後、引数を組み立てた後 | その呼び出しの終わり | 残らない | 画面、IPC の応答、log |

入口は、新しい承認（`request`）、保存済みの承認の再表示（`reopen`）、回答（`resolve`）、2 回目の回答、書込みの呼び出し、2 回目の書込みの呼び出しの 6 つ。どれも、今の待ちの登録・timer・中断の持ち主を変えない。

### 信頼境界

印の材料は、main が Native から読み直した下見、main が作った承認の ID、main の時計、許可に束縛済みの道具の呼び出しの ID と作品の ID。画面とモデルから来た値は照合に使うだけで、印の値にしない。ただし出来事の ID は、Native の下見の ID と一致した時だけ使う。画面から来た引数にある `humanApproval` を拒む今の検査（`electron/shared/humanApprovalGuard.ts`）は変えない。

## DR-AWA-14　承認の許可を、受理の時刻から 60 秒で切る（2026-12-23、技術判断）

一件ずつの承認が作る許可の期限の起点だけを変える。送信先、保存する内容、通信の型、旗、60 秒の長さは変えない。製品の交換は旗が閉じている間は作られず、製品の動きは変わらない。

- 60 秒は確認 133 (3)（2026-11-23）でユーザーが選んだ値で、この改訂では動かさない（DR-AWA-2 の「変えないもの」）。この変更の前は許可を有効にした時から数えていたが、DR-AWA-11 の申し送り (a)「A7 の 60 秒は承認の受理時刻から数える（grant の活性化からではない）」に従い、回答を受理した時刻を起点とする。`docs/plans/gate-a2-approval-decisions.md` の DR-A2-9「承認後 Capability の TTL は AWA/1 の A7 と同じ 60 秒とする」の文は直さず、起点はここで定める。
- 交換が main の時計（`dependencies.now?.() ?? Date.now()`）を 1 回だけ読んで残りを計算し、許可を有効にする時に残りの長さだけを渡す。時刻は渡さない。計算から有効化までに `await` を置かない。許可の側は有効化の時の時計に残りを足すため、この間の数ミリ秒と、受理の後に時計が前の時刻へ動いた分は、60 秒を超え得る（この変更の前の期限と同じ限界で、今回は直さない）。
- 残りが無ければ許可を有効にせず、今ある `port_failed` で終える。新しい文は作らない。既存の `port_failed` と同じく承認の記録は残り、許可だけ作らない。
- 一件ずつの承認の経路（`finishApproval`）だけが残りを渡す。保護の道具 14 本の全部に効く。共有の `activate` は 2 番目の引数を省略した時は今のまま（呼んだ時刻から `input.ttlMs`）。応答の時に発行する 5 分の許可と、Mastra が発行する許可は変えない。

### 持ち主と寿命

| 持つ物 | 作る所と持ち主 | 始まり | 終わり | 再起動の後 |
|---|---|---|---|---|
| 許可の期限 | 承認の交換。main の時計で「60 秒 −（今 − 受理の時刻）」を計算する | 回答を受理した時 | 受理から 60 秒（時計の限界は、上の箇条書きの 2 つ目を参照）。使用・取り消し・中断のどれかが先なら、その時 | 残らない |
| 期限の timer | 承認の交換（`watchCapability`）。長さは残りの時間 | 許可を有効にした直後 | 発火、使用、中断、失敗のどれか。今の後始末を通る | 残らない |

入口（新しい承認、保存済みの承認の再表示、回答、2 回目の回答、書込み、2 回目の書込み）と、中断・停止・切替・窓の再読込の持ち主は、今と変わらない。

### 信頼境界

期限の長さは main が決める。材料は、60 秒の定数、受理の時刻（main の時計で読んだもの）、main の時計だけ。画面・モデル・IPC の引数の値は、期限に使わない。承認の相手、送信先、保存する内容、通信の型は増えない。残りの長さは、許可の有効化と timer にだけ入り、画面へ返す許可の値、台帳、log、AI への結果には入らない。期限が切れる時は、今と同じく取り消しで終わる。

## DR-AWA-16　削除の承認カード：読みの段の検査（旗は閉じたまま、2026-12-23、技術判断）

### 範囲

削除の承認カードを作る前に、書込みと同じ二つの検査を読み取りで行う。拒まれる出来事にはカードを作らない。削除の書込みの断りは既存の固定の文 `executionFailed` に、MCP の削除の断りは一般の英文にそろえる。旗は閉じたまま、承認できる出来事の動きは変えない。

### 判断

- `ensure_event_delete_allowed` と `validate_agent_field_authority_for_entity` を書込みと同じ引数の形で呼び、判定を複写しない。`via` は `removed_via_for_authority_route("interactive-agent-command")` で決める。
- Native の読みの口は一つ。main だけが呼び、`NAPI_COMMANDS` と IPC の契約には載せない。結果は `deletable` と `refused` だけで、Native の例外と時限切れは `refused` とする。持ち主の生存を確かめる `assertLive` の例外は拒みに写さず外へ出す。
- 読みは書かない。カードの基点は既存の読みが持つので、版・指紋・期待の検査は新しい口に入れない。承認後の書込みでも二つの検査を行う。
- 拒みは読めない時と同じ `null` とし、理由の語を増やさない。書込みの断りの判定は共有の一つの関数に置き、`executionFailed` の言い回しは変えない。
- 旗を開けた後、保存済みの承認を再表示する時に対象が読めなければ、待ちは台帳で pending のまま残る。これを受け入れる。残ったカードを押しても書込みへ進まない。押した後の決着は実測して報告する。

### 信頼境界

検査の結果は main の中だけで扱い、AI・画面・IPC の応答・log に出さない。書込みの断りには既存の固定の文だけを使う。送信先、保存範囲、表、列、旗は増やさない。

読みと書込みの間に人が編集した時は書込みの検査が止める。承認の前に人が編集した時は決着の読み直しで `superseded` になる。版が合わない時の断りの文は変えない。

## DR-AWA-17　出来事の更新の下見に、更新の承認を受け付けるかを示す（2026-12-23、技術判断）

更新の下見と書込みの二つの入口は `AI_AUTHOR_EVENT_UPDATE_APPROVAL_ENABLED` を共有する。値は `false` のまま。下見の分類は変えず、次の 3 通りに扱う。

1. `allow`：項目は付けない。従来どおり版が合えば通す。
2. `needs-approval`：旗を開けた時だけ Native が `updateApprovalEnabled: true` を付ける。main は `update_event` の `preview` で、観測した版と一致し、項目が真偽値の `true` の時だけ通す。項目の無い旧形式、`false`、別の型は通さない。
3. `locked`：項目は付けない。項目があっても承認の対象にせず、版が合えば従来の断りを返す。`no-change` の断りも変えない。

### 呼び手と信頼境界

| 経路 | 閉じた時 | 開けた時 |
|---|---|---|
| Rust の公開関数 → N-API | 従来の JSON 文字列 | 承認が要る時だけ項目を足し、文字列のまま main に返す |
| main の読み口 → 目標の読み直し | 承認が要る時は材料なし | 条件が合えば項目を除いた写しを `cardFacts` に入れる。`allow` に項目があっても除く |
| カードの組立て → `getAwaiting` | 材料が無ければ `input_unsupported` | 決まった欄だけをカードに写す。画面に項目を渡さない |
| 回答時の照合 → 印の組立て | カードが無ければ照合に進まない | 表示時と回答時の下見はどちらも項目を含まない。版・指紋・欄・保存予定値の照合も印の内容も変えない |
| 参加者の下見と表示 | 別の JSON で `allow` だけ | 同じ。項目があっても承認の要る参加者の変更は通さない |
| MCP・Tauri shell・renderer | 更新の下見の直接の呼び手なし | 同じ |

項目は旗の状態だけを表し、ロックした欄の名前や値を載せない。項目から印は作らない。読み口の呼び出しの中だけで使い、AI・ログ・記録・renderer には渡さない。送信先、保存、承認の権限、待ちの寿命、Native の書込みの検査は変えない。

### 受入れ

作成・更新日時を固定した 3 分類の下見は、旗を閉じた時の `serde_json::to_string` の結果が、変更前に採った文字列と指紋を含めて 1 字も違わなかった。実 Native で人が作った出来事の題を変更する下見に項目が無く、読み口が材料を返さないことも確かめた。定数の両方の値で公開関数と二つの書込みの入口を試験した。main では下見の代役を使い、版・分類・項目の型と値を検査し、見せた欄のうち承認が要る欄だけの印を準備に渡すことを確かめた。

## 信頼境界

この PR は文書と方針の JSON だけで、製品の挙動を変えない。承認の仕組みの実装（Native の probe、main の承認の状態、renderer のカード）は PR 2〜6、AI の削除を開ける旗（O1）は PR 7（SRD/1 の X の後）。
2 本目（Native）は probe と更新の承認の検査・免除を足すが、承認は定数で閉じ、probe に呼び手は無い。変わる挙動は、AI と MCP の値が同じだけの更新が失敗になることと、作者の欄を同じ値で添えた更新が通ることだけである（DR-AWA-5）。
