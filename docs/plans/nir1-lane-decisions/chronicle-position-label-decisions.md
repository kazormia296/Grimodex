# 年表の位置の印と視点の人物（CPL/1）の実装の判断の記録

- 契約：`nir1-chronicle-position-label-proposal/1`（CPL/1）。本文は [nir1-chronicle-position-label-design-draft.md](../nir1-chronicle-position-label-design-draft.md)、台帳は [nir1-l6-l9-execution-plan.md](../nir1-l6-l9-execution-plan.md) の「2026-11-22補足」。
- この lane は、NIR-1 の残レーンの委任の外である。規則・残る制限・脅威モデルは、ユーザーが確認した。この文書は、確認された本文の範囲内の、実装の技術判断を記す。規則を変える判断は、ここに書かず、ユーザーに伺う。
- 起案の本文は、台帳に取り込んだ後は変えない。起案の事実と、実装の基点のコードの違いは、ここに記す。
- この版が扱うのは、§4.1 の 1（視点の人物。V1・V2）と、開示の場面の印（W6・M1b。CSR/1 の N3・N7 と同じ PR 群。節 4。ユーザー確認 156）と、位置の印（W1〜W5）の判定である（節 5。問 146）。アプリの道具 4 本の印（T1〜T5。DR-CPL-10）も扱う。自動のまとめ・年表の状況を読む道具・MCP は、後の PR で、この文書に足す。

## 1. 実装の前の読み直し（2026-11-22）

起案の §6 が言う「実装の前に、基点のコードを読み直す」を、V1・V2 について行った。読み直しは read-only で、実行はしていない。結果は、repo の外の `design-notes/editor-scene-interpretation-2026-11-21/wf28.json` の `cpl-pov` にある。基点は古い `master` `8a683b45` だったので、実装の着手時の基点（`master` `e1aa06ec`。その後 `469a6b77` を取り込んだ）で、行と事実を読み直した。

- 場面の視点は、`tree_nodes.pov_character_id`（Codex の id）に保存される。チャットの場面の文脈（L3「現在のシーン」）には、題・時期・あらすじ・狙いだけが出ていて、場面の視点は出ていない。
- 場面の視点を使うのは、予定ビートの節（`buildPendingBeatsSection`）だけである。ビートの視点が場面の視点と違うときにだけ名前を付け、名前は `contextEligibleIds` で絞る。
- 場面の文脈を組み立てる箇所（`collectSceneContext`）は、場面の tree node と、Phase を今の場面で解決した Codex の索引（`effectiveIndexById`）を同じ関数の中に持つ。新しい DB の読みは要らない。
- 作品の視点（`projects.pov`、自由記述）は、L1 に「視点: …」として既に渡る。label `pov` は、これ専用である。

## 2. 判断

### DR-CPL-1　契約の範囲（V1・V2 の読み）

- V1：チャットの場面の文脈（L3）に、場面に設定した視点の人物の名前を、「この場面の視点」（en は「POV of this scene」）の 1 行として足す。視点が無い場面は、何も足さない。
- V2：視点の人物の Codex の項目が、今の場面の時点（Phase 解決後）で hidden なら、渡さない。項目が Codex に無いときも、渡さない。渡すのは名前だけで、要約・本文は渡さない。
- 起案の文のとおり、渡さないのは、hidden の人物と、Codex に無い人物だけである（確認 82。DR-CPL-2）。

### DR-CPL-2　渡す条件は、規則どおり（hidden と、Codex に無い人物だけ渡さない）

> **注記（2026-12-03、Phase hidden の直し）**：base が公開で Phase だけが hidden の人物は、項目名を返す扱いに読み替わる（DR-PHC-1）。base hidden が公開 Phase で解除されない場合と、不明な解決 mode は引き続き閉じる。

- 経緯：最初の実装は、名前を引いて渡してよいかの判定を、同じ場面の予定ビートの視点の名前と同じ集合（`contextEligibleIds`）に合わせていた。これは V2 より狭く、Codex で「AI の文脈に入れない」（suppress。明示のピン無し）にした人物や、このターンで自動から外した人物（`excludedAutoEntryIds`）の名前も、渡していなかった。ユーザーが、規則どおり、と決めた（確認 82、2026-11-22。原文は `user-confirmation-2026-11-22-chronicle-scene-review-apply.md` の末尾）。この版で、その決定に直した。
- 渡す条件：視点の id が、その project の Codex の索引（`effectiveIndexById`。場面の Phase を解決した後）にあり、解決後の contextMode が hidden でないこと。次は、条件にしない：suppress かどうか、このターンの自動除外（`excludedAutoEntryIds`）、明示のピンの有無。
  - 「AI の文脈に入れない」設定の人物でも、場面の視点に設定してあれば、名前は渡す。項目の中身（summary・content）は、ここでは渡さない。視点の人物の項目を、L4 の候補に足したり、relation の起点にしたりもしない（名前の 1 行だけ）。
  - 索引に無い id（視点の id が、他の project の Codex 項目や、削除された項目を指す場合）は、名前が引けず、渡さない。なお、索引そのものに他の project の行が混ざる場合は、この条件ではなく、既存の `collectSceneContext` の throw（foreign-project row）が文脈全体を止める。
  - 名前が空白だけの項目も、行を出さない。
- hidden の判定：`isCodexContextModeHiddenFromAi`（`codexVisibilityPolicy`。agent tool・beat・map の AI 文脈と同じ正本）を使う。`canExposeResolvedCodexIdentity` は使えない：どの `reason` でも suppress を除くので、suppress の視点を渡す、確認 82 の決定に合わない。
- 読めない contextMode（壊れた値）：`isCodexContextModeHiddenFromAi` は hidden と同じく落とす。hidden かどうかを判定できないので、渡さない（fail-closed）。V2 の字面（hidden なら渡さない）に対し、判定できない値だけ hidden と同じに扱う技術判断である。通常の値（hidden・suppress・mentioned・always）では、規則どおりである。
- 予定ビートの視点（`buildPendingBeatsSection`）：今も `contextEligibleIds` の判定で、この PR では変えない（範囲の外）。このため、同じ場面の中で、suppress の人物は、予定ビートの視点としては出ず、場面の視点としては出る、という差がある。これは、確認 82 が認めた差である。
- 起案の脅威モデル L2（§3）との関係：渡すのは名前だけで、hidden は渡さない。送信先・保存の範囲・閾値は動かない。
- 判定の固定：`sceneContextSource.test.ts` に、suppress（ピン無し／ピンあり。中身は出ない）、このターンの自動除外、hidden、Phase で hidden になった人物、Phase で hidden が解けた人物、索引に無い id、読めない contextMode、視点なしの場面、場面でない node、空白の名前を入れた。Phase の上書きがあっても名前が変わらない試験も 1 件ある（`name` は Phase で変わらない。`materializeResolvedCodexContext` は name を触らない）。

### DR-CPL-3　描画の場所と形

- `SceneContext` に、任意の欄 `povName` を足す。L3 の `hasRealScene` の中で、時期（`storyTimeLabel`）の後、あらすじ（`synopsis`）の前に 1 行を足す。空白だけの値は、行を出さない。名前は `trim` する。
- 行の組み立ては、新しい小さな file（`src/prompts/shared/sceneL3Lines.ts`。時期と視点の 2 行。時期の出力は変えない）に置いた。`contextBuilder.ts` は、大きい module の行数の上限（`policies/architecture/large-module-debt.json`、2389 行）に張り付いていて、増やせないためである。上限は、動かしていない。置き場を `src/prompts/shared/` にしたのは、変更の影響の選択（`evals/impact-map.yaml`）が、すでに分類している path で、新しい file が全 suite の fallback を起こさないためである。
- 名前は、改行・連続空白を 1 つの空白に畳み（作者指定の Codex リンクの `entryName` と同じ。名前の途中の改行が L3 の新しい行や偽の `### シーン本文` の見出しにならないため）、200 コードポイントで切る（技術判断。`SCENE_POV_NAME_MAX_CODE_POINTS`。200 字を超える名前は、200 字で切って渡す）。L3 の「題の行から本文の見出しまで」は trim できない先頭なので、Codex の名前に長さの上限が無いと、とても長い名前が予算を超え、場面の本文ごと L3 が落ちるためである。上限は、人物の名前として十分に長い値で、通常の名前は変わらない。渡す内容は名前だけで、範囲は広がらない。
- 名前の escape は、場面の題・あらすじと同じで、L3 全体を `wrapDataLayer` が包むときの、予約タグの escape に任せる。名前だけの個別の escape は足さない。
- label は、`labels.pov`（L1 の作品の視点）と別に、`labels.scenePov` を ja・en の両方に足す。ja は「この場面の視点」。L1 の trim の印（`\n視点:`）に、この行は当たらない（行頭が違う）。
- 視点を設定していない場面の出力は、byte 同一である。固定した期待値（`legacyReadGolden`、`nir1-df06-plain-chat.json` ほか）は、1 つも変えない。`chatSystemBase.txt` と `chatSystemDataBoundaryReminder.txt` は、触らない。
- `povName` は、場面の文脈のソース（`collectSceneContext`）だけが置く。入力の snapshot の場面が `povName` を持っていても、必ず、gate の結果で置き換える（信頼しない）。
- フォルダ・作品の集約の擬似場面（`nonSceneContextSource`）には、置かない。codex・snippet のスコープの空の場面にも、出ない（`hasRealScene` の外）。
- 場面の視点の読みは、予定ビートと同じく、場面の tree node（`currentScene.povCharacterId`。live の tree）から取る。request の immutable な snapshot（`fetchSceneContext`）に `povCharacterId` を足す案は、`chatContextPreparationComposition.ts` を触るので、この PR では採らなかった。これは、送信の時点の tree に追従する、予定ビートの視点と同じ読みである。

### DR-CPL-4　範囲の外に置いたもの

- ビート生成（`buildBeatContext.ts` の `povName`）の hidden 判定：今も、hidden の人物の名前を、判定なしで provider に送っている（ADR 013 が「beat の povName」として残漏れに挙げる）。V2 を、チャットだけに入れると、規則が経路で食い違う。直すと、送信は狭まる向きである。別 commit／別 PR で、`visibleCodexForAi`（Phase 解決後）に通し、hidden なら `null` にする。起案の §1.2 の「場面の視点は渡していない」は、「チャットの場面の文脈では」と限って読む。
- 集約スコープの予定ビート（`chatContextPreparationComposition.ts` の `resolveCharacterName`）：名前の解決が `allEntries` の無絞り込みである。同じ判定に揃えるかは、別に決める。
- `docs/CONTEXT_INJECTION.md`：L3 の表、データソースの表、hidden の節に、場面の視点を足す。未分類の path で、同じ PR に入れると、変更の影響の選択が全 suite の fallback になる。docs だけの別の PR にする。
- 年表の自動のまとめ、道具の返り値と説明、位置の印（CPL/1 の残り）。
- Rust の側（`electron/native/grimodex-node/src/nir1_prepared_request.rs`）：`<current_scene>` を自前で組むが、製品の chat に IR は未接続である。L3 の視点の行を写す必要があるかは、調べていない。IR を接続するときに、決める。

## 3. 検証

- focused の試験：`contextBuilder.test.ts`（視点あり＝あらすじの前・時期の後／なし・空白＝byte 同一／ja・en／予約タグ風の名前の escape／L1 の作品の視点と別の行／空の場面）、`sceneContextSource.test.ts`（DR-CPL-2 の判定の固定。変異の確認：hidden の判定を外すと hidden・Phase で hidden・読めない mode の試験が落ち、条件を `contextEligibleIds` に戻すと suppress・自動除外の試験が落ちる。確かめた後、戻した）、`nonSceneContextSource.test.ts`（集約の擬似場面に出ない）。
- 視点を設定していない場面で、既にある期待値を書き換えていない。

## 4. 開示の場面の印（W6・M1b、CSR/1 の N3・N7。2026-11-25）

### DR-CPL-5　順番の変更と、PR の分け方

- **順番**：起案の §4.1 は、印を含む 2 本目を CED/1 の §5 の 5（比べ方の切り替え）の後に出すとしていた。ユーザーが、開示の場面の印だけを先に入れると決めた（確認 156）。W6 の判定は読む順だけで、作中の日時を使わない。位置の印（W1〜W5）と M1〜M4・T の位置の印・X1 は、確認済みの順番のまま。W7（開示の場面で絞らない）は CSR/1 で、W8（画面の欄）は N2（#1106）で満たされている。後で CED/1 の切り替えのとき、自動のまとめの固定の期待値を作り直す。
- **PR**：R1＝共有の判定と、アプリ内の `list_events`・`get_event_detail`・`get_character_timeline`・`search_events` の返り値と説明。R2＝自動のまとめ（M1b）と `get_chronicle_state`（画面の側と MCP の写しを同じ PR で。parity の fixture）。R3＝MCP の一覧・詳細・人物の年表の `revealScene` と `scene_id`、`revealSceneId` の説明の差し替え（アプリ内の書く道具と MCP を一緒に。N4 (e)）、年表の画面の説明文。R3 が入るまで、公開版（release）に出さない。

### DR-CPL-6　印を付ける条件と形

- **付けるのは**、出来事の `reveal_scene_id` が空でなく（確認 98・110）、その場面が今の読む順にある（この作品の、archived でない場面）ときだけ。どちらかでなければ、何も足さない（既にある出力は変わらない）。
- **基準の場面**：一覧・詳細・人物の年表・検索は、道具を呼んだ時点で開いている場面（T3）。`get_chronicle_state` は渡された場面（無ければ開いている場面）。自動のまとめは、組み立てる対象の場面。
- **形**：出来事の行に `revealScene: { id, title, revealedToReader? }`。`revealedToReader` は、基準の場面の読む順が開示の場面以後なら `true`、前なら `false`。基準の場面が無い・読む順に無いときは、`revealedToReader` を付けない（W6「添えない」）が、開示の場面の id と題は返す（T2）。アプリ内と MCP で同じキー名にする。
- **説明**：読む道具の説明に、読み方を足す。「`revealScene` は、作者がこの出来事を読者に明かす場面。`revealedToReader` が `false` の出来事は、今の場面では読者はまだ知らないので、本文で読者が知っていることとして書かない。`revealedToReader` が無いときは、判定していない。」の趣旨。
- **残る制限**（起案 N7 (d′) と同じ）：詳細の因果（`relations`）の相手の題、まとめの「未回収の因果」の題には印が付かない。開示の場面が archived などで読む順に無い出来事には、印が付かない。

### DR-CPL-7　自動のまとめ（M1b）と get_chronicle_state（R2）

- **基準の場面**：自動のまとめは組み立ての対象の場面、`get_chronicle_state` は渡された場面（無ければ開いている場面）。standalone MCP には開いている場面が無いので、渡された `scene_id`。
- **まとめの文**：`revealedToReader` が false の出来事の行の末尾に「（読者にはまだ明かされていない）」（en ` (not yet revealed to readers)`）を付け、そういう行が 1 つでも出るときだけ、先頭に「まだ明かされていない出来事は、本文で、読者が知っていることとして書かない。」の 1 行を足す。末尾の語は、大きさの縮約のどの段でも落とさない（行ごと落ちる段は今までどおり）。≤600 トークンの目安の内で数える。
- **形**：`recentEvents`・`offpage` の出来事に `revealScene`。未回収の因果の題には付けない（残る制限）。印の無い出力は変えない。TS と Rust（MCP の写し）は、共有 fixture `07-reveal-scene-marks.json` で一致を見る。
- MCP の読み道具の読む順は、archived の行を除いて作る（`chronicle_active_scene_nodes`）。現在地の導出（`chronicle_scene_nodes`）は変えない（CED/1 の切り替えで揃える）。

## 5. 位置の印（W1〜W5）と問 146（2026-12-07）

### DR-CPL-8　問 146 の回答による読み替え

記録：`claude/nir1-contracts` の commit `7657be22a2c8b1359ca15373db01e662f4a2f062` の `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`、問 146。起案の本文は、台帳が digest で固定しているので変えず、読み替えをここに記す。

- **問い 1。回答の原文「送った時の場面（推奨）」。** T3 の「道具を呼んだ時点で開いている場面」は、「発言の送信の時点で固定した場面」（#1166）と読む。§3 の残る制限の「発言の途中で場面を切り替えると、基準が変わる」は無くなる。年表の状況を読む道具が、渡された場面を基準にするのは、起案のまま。
- **問い 2。回答の原文「まとめにも入れる」。** 選ばれた選択肢の説明は「場面に結び付けた出来事は、日時が先でも自動のまとめに入ります。先の出来事が毎回 AI に渡るので、前に保留にした「これからの出来事」の欄と同じく、先に測定してから改めて伺います。」。
  - 記録の読み（担当と統合者の読み。利用者の言葉ではない）：自動のまとめを広げる実装は、測定の後の確認まで行わず、それまでは今の範囲のまま。道具の印は W2 を優先する。
  - W2 と、W4 の「日時の無い出来事は不明」が重なる出来事は、道具の印では W2 を取る（「今の場面」）。
  - M1 の「印が『これまで』か『今の場面』の出来事を入れる」は、道具の印をそのまま使って選ばない。自動のまとめの出来事の選び方は、今のコードのままにする（直近の欄は日時の前後だけで選ぶ。因果と人物の状態の判定も変えない）。
- **問い 3。回答の原文「この書き直しでよい（推奨）」。** §3 の表の L1 の行を、次のように読み替える。
  - 必須の防御：作品の境目、Codex の非公開（hidden）の項目、Phase の非公開の内容、既存の egress admission の判定を済ませてから、位置の印を付ける。出来事は除かない。確度を添える。返り値と説明の期待値は、人が見て作り直し、PR の本文で示す。「秘密の印の判定を先に掛ける」と、範囲内の事故の「作者が印を付けた出来事が、印の処理で見えるようになる」は、年表の秘密の印の廃止（CSR/1）で、この内容に置き換わる。
  - 受入れへの影響：今の AI と MCP の接続先に渡る内容に、位置の印と、今の場面の題・id・作中の日時・日付の種類が加わる。新しい送信先は増えない。保存の範囲と閾値は変えない。hidden の Phase の名前・本文・有無は含めない。
- 起案の §5 の末尾の「残るのは、◆1 と…」は古い。◆1 は、同じ節の表のとおり、2026-11-22 に確認済みである。

### DR-CPL-9　位置の判定の形（技術判断）

- 判定は、W5 のとおり、CED/1 の比べ方の関数と同じ file（`chronicleOrder.ts`）の `chronicleSceneMarker` に置く。
- 返すのは 2 つの値である。道具に渡す印 `position`（before／current／concurrent／after／unknown）と、日時だけの前後 `relation`。基準の場面に結び付いた出来事の `position` は、日時や現在地に関係なく current。ほかは `relation` と同じ（K2・K2a）。
- 分けて返す理由：自動のまとめを `position` で選ぶと、結び付いた「後」や日時なしの出来事が黙って増える（DR-CPL-8 の問い 2）。
- 結び付きは、基準の場面の id と一致する行だけを数える。基準の場面が無いときは、どれも current にしない（W4）。
- 確度（W5）と開示の場面（W6）は、呼び手が、出来事の行に並べて返す。
- 呼び手は、アプリの道具 4 本（DR-CPL-10）。Rust の側（`grimodex_core::chronicle_order`）には足していない。MCP の年表の状況を読む道具に印を付ける時（X1）に、同じ判定を足す。共有の試験用の例（`chronicle_order_vectors.json`）は変えていない。

### DR-CPL-10　アプリの道具 4 本の返り値の形（T1〜T5。技術判断）

- 基準の場面は、呼び手が渡す送信時の場面である（DR-CPL-8 の問い 1）。その id の node が無いときと、読む順に無いとき（archived の場面など。Main の読み取りの入力と W6 にそろえる）は「基準の場面なし」とし、`currentScene` は `null`、印はすべて `unknown`。
- 現在地は、年表の状況を読む道具と同じ関数（`resolveSnapshotSceneAnchor`）で、作品の全出来事から解く（kind や人物の絞り込みの前）。
- `currentScene` は `{ id, title, time: { source, startTime, formattedDate, precision } }`。T4 の「現在地の出どころ」は、`source`（scene／stamped／proxy／none）と `precision`（unknown は不確実な仮の日時）で表す。語は、状況を読む道具の `time` にそろえた。`proxySceneId` と季節は入れない。
- `list_events`・`get_character_timeline` は `currentScene` を足し、各行の `precision` の後に `position` を足す。`get_event_detail` は `position` と `currentScene`。`search_events` は各 hit に `precision` と `position` を足し、`currentScene` は付けない。順位・件数・`summary` は変えず、出来事の行が引けない hit は `unknown` で残す。
- 並び：`list_events`・`get_character_timeline` は、日時の順（CED/1 の K1。日時なしは末尾）に変えた（T2）。年齢の基準と、因果の相手の題は変えない。
- `search_events` には、Codex の項目に由来する値を足さない。再開の露出の分類（`agentRunToolExposure.ts` の `search_events: "none"`）の前提を保つ。
- 説明：印の読み方と `currentScene` の読み方を定数にして足した（`search_events` は印の読み方だけ）。`current` は日時が先や無しの出来事にも付くことと、借りた現在地では重なる出来事が `before` になることを、説明に書いた。定義の固定 bytes と返り値の固定値を作り直し、差分は PR の本文に示す。説明は、4 本を合わせて約 3,900 字増える（起案の §6 で測っていなかった点。T5 のとおり、道具ごとに同じ読み方を持たせる）。
- 画面側の IR の経路（閉じている）の `search_events` にも、同じ欄を足した。読む順序は変えず、暦の読みを 1 回足した。
- 残る制限：年表の状況を読む道具と自動のまとめには、まだ印が無い（次の PR）。MCP の一覧・詳細・人物の年表には付けない（X2）。IR の経路（閉じている）は、欄が増えた分、同じ上限に入る件数が減ることがある。
- 画面側の道具には、チャットの範囲（場面・フォルダ・作品）に関係なく、ツリーで開いている場面が送信時の場面として渡る（今のコードのまま）。作品・フォルダのチャットでも、その場面が基準になり、`currentScene` にその題が入る。
- Mastra の経路（閉じている）には、次の既存の差がある。この PR では直さず、Mastra の担当に伝える。作品・フォルダのチャットでは送信時の場面を道具に渡さないので、印はすべて `unknown` になる（開示の印も同じ）。日付の整形の言語が、画面側は表示の言語、Main は作品の言語になる（`startDate` も同じ）。

## 6. 一覧が上限を超える時の選び方と、説明の短縮（2026-12-08）

### DR-CPL-11　説明の短縮（技術判断）

- DR-CPL-10 の「説明の定数を道具ごとに持たせる」のうち、4 本の間と同じ道具の中で重なっていた文を短くした。読み方（印、`currentScene`、`current` が先や無しの日時にも付くこと、借りた現在地の扱い）は落としていない。
- 定義の固定 bytes は作り直した。差分は PR の本文に示す。

### DR-CPL-12　一覧が 1 回の上限を超える時（技術判断）

- 対象は `list_events` と `get_character_timeline`。上限の値は変えない（呼び手の loop の、道具の結果の上限をそのまま渡す）。
- 上限が無いか、全件が上限以下なら、返す内容は今と同じ（欄の順も同じ。`omitted` は付けない）。
- 超える時は、上限の 95% を目標に、次の順で行を入れる。今の場面、重なる、これまで（新しい方から）、これから（近い方から）、不明。入らない行は飛ばして次を見る。基準の場面が無い時は、日時順の先頭から入れ、最初に入らない行で止める。返す並びは日時順のまま。
- 省いた件数を `omitted { earlier, later, undated }` で返す。日時の無い行は `undated`、日時の前後が「これまで」の行は `earlier`、ほかは `later`（今の場面の行も、日時の前後で数える）。
- 空の一覧と件数だけでも目標に入らない時は、全件を返し、今までどおり loop の切り詰めに任せる。
- 説明には、超える時に省くことと `omitted` の読み方を 1 文足した。
- DR-CPL-10 の読み替え：超える時の `tokensUsed` は、選んだ後の内容の大きさになる。件数の多い一覧は、末尾が切られた断片でなく、欠けの件数が分かる完全な JSON になる。
- 道具の履歴に出る件数（`summary`）は、省く前の数のままにする（画面の表示を変えない）。
- 行ごとの大きさを足して選ぶので、全体で数えれば入る行を、まれに 1〜2 行多く省くことがある。
- 残る制限：省いた行は、同じ道具を絞り込み直さないと読めない（ページ送りは無い）。基準の場面が無い回（Main の閉じた経路の作品・フォルダのチャット）では、先頭から入るので、後ろの出来事が省かれる。

## 7. 問 163 の回答（2026-12-09）

### DR-CPL-13　問 163 の回答

記録：`claude/nir1-contracts` の commit `a021880dd` の `docs/plans/nir1-pubg-records/user-confirmation-2026-11-26-integrator-s11-leftovers.md`、問 163。回答の原文は「全て推奨で」（問 164 と 1 通）。

- 読み（統合者の読み。利用者の言葉ではない）：3 つとも推奨の A。
  - 問い 1：場面に結び付けた「後の日付」の出来事だけを、「（この場面の日付より後）」と添えて自動のまとめに入れる。日時の無いものと確度が「不明」のものは足さない。DR-CPL-8 の問い 2（回答「まとめにも入れる」）を狭める。実装は別の PR（A-3 の後）。
  - 問い 2：結び付けていない「これからの出来事」の欄は、次の版には入れない。
  - 問い 3：因果の原因と人物の所在では、場面の日付より後の出来事を使わない。2026-11-22 に確認した年表の規則（CED/1 の K4a、CPL/1 の W2）の、この 2 か所への適用を変える。DR-CPL-8 の問い 2 の「因果と人物の状態の判定も変えない」は、この回答で置き換わる。
- 変えるのは適用であり、確認済みの起案（`nir1-chronicle-event-date-required-design-draft.md`、`nir1-chronicle-position-label-design-draft.md`）の本文は書き換えない。

### DR-CPL-14　因果の原因と人物の所在から、日付が後の出来事を外す（技術判断）

- 範囲：年表の状況（自動のまとめ、アプリの状況を読む道具、MCP の `get_chronicle_state`）の導出の、因果の**原因**と人物の**所在**。TS（`chronicleSnapshot.ts`）と Rust の写し（`grimodex-mcp` の `chronicle_snapshot.rs`）を同じ結果にし、共有 fixture で一致を見る。
- 判定：結び付きに関係なく、日時だけの前後（K2。`classifyEventRelation`）で決める。before と concurrent は使い、after と unknown は使わない。結び付いていて日付が前の出来事は、今までどおり使う。
- 変えないもの：因果の結果側の判定、人物の選び方（`pickSnapshotCharacters`。後の日付の結び付き出来事から人物の名前が加わる点は、今のまま）、直近の出来事、道具の印 `position`（DR-CPL-9。基準の場面に結び付いた出来事は current のまま）、返り値の形、AI 向けの文。
- 時刻（統合の了承 2026-12-09）：両方に時刻があれば、同じ日の後の時刻も after になり、外れる。片方だけが時刻つきの時（場面は日付だけで出来事は時刻つき、またはその逆）は、同じ日が重なって concurrent になり、使う。今の比べ方（`relationOfSpans`。after は出来事の始まりが場面の幅の終わり以降の時だけ）のままで、試験で固定する。
- 場面に日付が無い時は、結び付いた出来事のうち、日時が最も後で材料にできるもの（確度が「不明」は、出来事が全部「不明」で作中日付の場面も無い時だけ材料）が基準になる（`resolveChronicleAnchorByDate`、K1）。材料になる結び付き出来事は基準より後にならないので変わらない。外れるのは、確度が「不明」で材料にならず、日付が基準より後の結び付き出来事だけである（共有 fixture 11）。結び付いた出来事の無い場面は、手前の場面から基準を借りる（proxy）が、結び付きが無いので、この変更で変わらない。
- 残る制限：場面の日付は始まりの日なので、日をまたぐ場面で翌日の出来事（その場面の中で起きるもの）は、原因と所在から外れる。確度が「不明」の仮の日付が後になっている出来事も外れる（前後は日時だけで決め、確度は使わない。確度「不明」の出来事の前後は不確かだと、まとめの導入の文で伝えている。DR-CED-20）。公開版 v2.0.10 は日付ではなく裏の並びで前後を決めるので、日付の順に作った作品では、この動きは次の版で新しく出る。

### DR-CPL-15　自動のまとめの「今の場面に結び付いた出来事」の欄（技術判断。問 163 の 1）

- 範囲：自動のまとめの文（`assembleChronicleSnapshotText`）だけ。状況を読む道具・MCP の `get_chronicle_state`・Rust の返り値・`ChronicleSnapshot` の型は変えない。Rust にまとめの文を作る処理は無いので、写しは無い。
- 選び方：基準の場面に結び付いた出来事（`chronicleSceneMarker` の position が current）のうち、日時だけの前後（relation）が after で、確度が「不明」でないもの。日時の無い出来事は relation が unknown なので入らない。日付の早い順に 4 件まで。「後」の判定は DR-CPL-14 と同じ（時刻の組み合わせも同じ）。
- 文：見出し「今の場面に結び付いた出来事:」（en `Events linked to the current scene:`）の下に、行ごとに題・「（この場面の日付より後）」（en ` (after this scene's date)`）・説明の冒頭・確度の注記・開示の注記を、直近の欄の行と同じ作り方で並べる。導入の文は足さない。位置は、出来事の欄の最後（本文未描写の背景の後）。題と説明の冒頭は既存の長さの上限（40・30 字）のまま。
- 入力：hidden の Codex・作品の境目・AI 使用方針の確認を済ませた `visible` の出来事だけを使う。新しい送信先・保存の範囲は無い。
- 縮約：≤600 トークンの数え方に含める。欄と行は縮約の段で落とさない（説明の冒頭は、既存の規則で notes を落とす段で落ちる）。該当なしの場面の出力は変わらない。
- 開示：「まだ明かされていない」注記と、先頭の指示の行は、この欄の行にも付く。
- 測った文（CPL/1 の測定の P1）との違い：（1）「日時なし」の行は足さない（問 163 の回答）。（2）近い順・4 件の上限は、測定では P1 になく F1 だけにあった。（3）開示の注記は、測定の場面に開示の入力が無かったので出ていない。（4）英語の見出しと注記は、測定していない。それ以外の行の形と語は同じ。
- 「これからの出来事」の欄（結び付けていない先の出来事）は、DR-CPL-13 のとおり、次の版に入れない。
