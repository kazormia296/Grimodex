# D4 適用 E-1：変換と適用の経路の判断（mutation の前の記録）

- 記録日：2026-12-27
- 対象：承認済みの D4 候補（`foreshadow.thread.review`）を、伏線の aggregate へ取り込む経路（Rust の内部。画面・IPC・N-API の公開は含まない）。
- 正本：設計 `design-d4-apply-limits-20261226.md`（追補が正）と `design-d4-apply-after-approval-20261226.md`（元の設計と追補）。利用者の決定：問713（B：制限を減らす設計をしてから適用を作る）、問714（A：版の照合を引用した場面の本文にそろえる緩和と、位置の数 2 つの保存）。

## 判断

| ID | 判断 | 信頼境界・範囲 |
|---|---|---|
| DR-D4E1-1 | 取り込みは、承認済みの D4 候補から、既存の `foreshadow.aggregate` の create-new の operation へ、D4 専用の変換で渡す。既存の伏線への追加はしない（次の版）。 | 承認の主体は人の承認（human decision）だけとする。自動承認の候補は取り込まない（範囲外。統合へ確認）。承認の拒否（`NEX_D4_LINKS_APPROVAL_UNSUPPORTED`）は残す。 |
| DR-D4E1-7 | 適用の経路は、既存の準備・適用の IPC（`narrative_extraction_prepare_commit` 系。人の renderer 経路で、現在は年表と Codex が使う）に、D4 の分岐として届く。AI・MCP の道具には、この IPC は無い（`electron/main` の道具の表で確認）。 | 変換の入力は、承認済みの版から Rust が決定的に作る。呼び手が渡す operation は、承認された計画の payload の digest と一致する場合だけ受ける（一致しなければ書込みの前に拒否する）。改変した operation は拒否され、何も書かれないことを試験で固定する。kind の検査の分岐は、D4 の run・kind・schema の三つの組だけに限る（欄の有無では分けない）。 |
| DR-D4E1-9 | 製品の経路から D4 の適用に届くか：届かない。D4 の提案（foreshadow.thread.review）を作る製品の呼び手が無く（resolveD4Candidates・buildD4ReviewEnvelope・runPlotReviewExtractionCore は定義と試験だけ、origin/master で確認）、links の無い D4 提案も製品では作られない。D4 の抽出を製品につなぐ本で、この答えを見直す。 | 承認の拒否（NEX_D4_LINKS_APPROVAL_UNSUPPORTED）は残す。 |
| DR-D4E1-8 | 位置の扱い：封筒に位置の 2 数（本 B）がある時は、検証だけをする（探さない）。位置が無い封筒（旧い封筒、段落またぎ）は拒む。 | 位置の単位（UTF-16）が `CreatePayload` の要る単位と同じかを、実装の前に確かめる。違えば換算を入れる前に止めて知らせる。 |
| DR-D4E1-2 | 取り込める候補の範囲：create-new、`blocked=false`、`confirmed=false`、setup の attribution は ai、role などは既定値。重要度は作らない。 | 範囲外の候補は、適用の前に拒む。 |
| DR-D4E1-3 | 主の回収は、run の scope の場面順で最初のものにする。writer は主が 2 件以上なら拒む（本 A、既存）。 | 主の決め方は変換の側。writer は契約を変えない。 |
| DR-D4E1-4 | 適用の拒否条件：版の照合（引用した場面だけ、本 C）、場面の生存・hidden・scope・documentRef（承認と同じ検査、D の追補 6）、作者の仕込みとの重なり（追補 2。書込みの前）、位置の検査（本 B の 1 回の走査）、主の数（writer）。 | 引用していない場面の削除・hidden は通す（失うもの、追補 6）。 |
| DR-D4E1-5 | 位置は本文に無いので、quote を現在の本文で探し、位置の検査で一致を確かめる。ID は適用時に決定的に作り、二度目の適用で伏線も関係も増えないようにする。途中で失敗したら、伏線の行も関係の行も残さない（適用の取引は一つ）。 | 位置の検査は適用の取引の中で必ず走る（統合の必須条件）。 |
| DR-D4E1-6 | 製品の呼び手は足さない（画面・IPC・N-API の経路は E-2 以降）。新しい表・列・IPC・外部送信は作らない（追補 5）。 | 承認の拒否は外さない。印の置き直しと画面は E-2。 |

## v3 の判断（2026-12-27、統合の承認。投入前の記録）

| ID | 判断 | 根拠・範囲 |
|---|---|---|
| DR-D4E1-10 | 保存する伏線の位置（setup／payoff の from_pos・to_pos）は ProseMirror の位置とする。封筒の UTF-16 の canonical offset は、検証にだけ使い、保存しない。 | 画面側の位置は saveAnchors.ts:80（doc.descendants の pos）。保存側の foreshadow.rs:3498 は from<=0 を読み飛ばす。換算せずに保存すると、印が別の文字に付く。 |
| DR-D4E1-11 | 換算は、本文を作る走査（change_feed.rs collect_canonical_blocks）と同じ 1 本の再帰で、canonical offset と ProseMirror 位置を同時に出す。別の数え方は書かない。適用の取引の中で毎回、位置の検査（変換と照合）を走らせる。 | 追補 1 と DR-D4E1-5 の必須条件。期待値は、ルビ・mention・image・複数段落・hardBreak・絵文字の固定の例（画面側の TipTap の位置と一致）で固定する。作れない形があれば止める。 |
| DR-D4E1-12 | 依存の token は、他の kind が適用後に登録している形に合わせる。直後の再評価で stale にならない試験を足す。同じ計画内の重なりと、親フォルダの archived は、承認側と同じ判定にする。 | 指摘 4・6・低。IPC の形は変えない。変える必要が出たら止める。 |

## v4 の判断（2026-12-27、統合の承認。投入前の記録）

| ID | 判断 | 根拠・範囲 |
|---|---|---|
| DR-D4E1-13 | 位置の固定例は Rust の実装から作らない。実物の prosemirror-model（製品と同じ schema。repo の依存を使う。worktree に依存を入れず、Grimodex 本体の node_modules を一時的に参照する）で node の script が出した値を固定する。入れ子（引用・箇条書き・番号・generatedProseBlock）と 3 block 以上を含める。 | 指摘 1。Rust の換算を Rust で確かめると、同じ誤りを固定する。 |
| DR-D4E1-14 | 正しく数えられない node の型がある場合は、推定せず適用を拒否する。その型と理由を、この判断文書に書く。 | 統合の条件(1)。 |
| DR-D4E1-15 | 依存の token は、他の kind と同じ「版@日時」の形にする。cycle を回し、本文が同じなら fresh、本文が変われば stale を両方確かめる。 | 指摘 2。sha256 の登録は、他の kind と違い、stale の判定を誤らせる。 |
| DR-D4E1-16 | 呼び手の operation は、承認された計画の payload の digest と一致する場合だけ受ける（一致しなければ書込みの前に拒否）。改変した operation が拒否され、何も書かれないことを試験で固定する。変換の入力は承認済みの版だけ。変異の試験は拒否の理由（code）まで確かめ、検査を消すと落ちること。 | 指摘 3・5。統合の判断（DR-D4E1-7 の文の改め）。 |
| DR-D4E1-17 | 固定例の生成は、node の直接の script ではなく、本体の vitest の一時的な試験 file（commit しない）で、製品の拡張から schema を作って値を出す。拡張が起動しない時は、位置に関係する node の定義だけを製品から import する（定義を写さない）。 | v4 の停止（temporal-polyfill の解決）の後の方法の変更。製品の定義をそのまま使うため、DR-D4E1-13 の意図（Rust の換算で作らない）を保つ。 |
| DR-D4E1-18 | 位置を確実に数えられる node は、doc／paragraph／heading／codeBlock／sceneBeat／blockquote／bulletList／orderedList／listItem／generatedProseBlock、text／hardBreak／ruby／mention／image、および既存の水平線・sceneBreak に限る。未知の inline または block node は位置を推定せず、D4 適用を `NEX_PROPOSAL_PAYLOAD_MISMATCH` で拒む。 | 未知 node の ProseMirror 境界サイズ・子の意味が定義されていないため。 |

## 検証の受入れ

- 本 C の未達の試験（R2 の prepare・apply、digest の一致、旧封筒、他の kind、run・kind・schema の変異）を、適用の経路を通る形で書く。
- 変換の範囲（DR-D4E1-2）、主の場面順（DR-D4E1-3）、拒否条件（DR-D4E1-4）、二度目と途中失敗（DR-D4E1-5）を試験で固定する。
- 変更の範囲の Opus high の点検（保存・権限に触るため）を、本 C（f410bb8d8）と合わせて行う。

## 記録の位置

- 本ファイル（`docs/plans/nir1-lane-decisions/d4-apply-e1-decisions.md`）。
- 作業記録：[nir1-continuation-2026-10.md](../nir1-continuation-2026-10.md) の末尾の追記（DR-D4E1-1〜6）。
