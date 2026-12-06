# SRA/1 段 1 の後の直し：redo の調べ直しと、汎用の改版の `eventId` の固定

記録日：2026-12-06。範囲は、統合の問 116 の問い 4 で利用者が「全部直す」と決めた 3 件のうち、①（redo）と②（改版の `eventId`）。③（題の比べ方の試験）は別の PR。

## 根拠と候補

- 利用者の回答の原文は `claude/nir1-contracts` の commit `116dae809`。選択肢の文は「①やり直しも重複の調べ直しに替える、② ID の変更を拒む」。段 5（既定を開ける）より前に直す（時期の置き方は担当と統合の読み）。
- 起案：`nir1-chronicle-scene-review-apply-proposal/1`（確認 50）の D2 は「redo の検査は変えない」。①はこれを改める。SHA-256 で固定した起案の本文は書き換えず、この記録と NIR0-CERT の追補に残す。
- 基点：`5bf3d5231`（段 1 の merge）。枝は `claude/sra1-redo-event-id`。候補の base・head・tree と検査の受領は PR 本文に残す。

## 信頼境界

段 1 の H1 と同じ。

- 信頼する：Native と、作者の操作。
- 信頼しない：画面が出す判定と操作、古い画面が送る要求。
- 防ぐ：同じ題の出来事があるのに redo が黙って 2 件目を作ること、redo が同じ並び順キーの出来事を作ること、改版が提案を別の出来事に結び付け直すこと。
- 範囲外：DB のファイルの直接の書き換え。

## DR-SRA1-F-1　redo の検査を調べ直しに替える

- 対象は、現行の形式の年表の run の commit。旧形式の run と、run の無い commit は今のまま（一覧の検査は以前から掛からない）。
- redo から「年表の一覧の一致」の検査を外す。抽出の claim・finish と、再開の候補の検査は変えない。
- 復元の前に、同じ transaction の中で次を調べる。どれかに当たれば、何も書かずに拒む。
  1. 同じ ID の出来事がある（今の `preflight_redo_entity`。変えない）。
  2. 戻す出来事の題が、今の年表の出来事の題と一致する（`NEX_CHRONICLE_REDO_DUPLICATE_EVENT`）。比べ方は取り込みの調べ直しと同じ。
  3. 戻す出来事の並び順キー（`ordinal`）を、今の別の出来事が持っている（`NEX_ORDER_NEIGHBOR_CHANGED`）。
- 2 では、元の取り込みの時の「別の出来事」の選択を使わない。undo は自動の却下を書くので、現行の版の最新の決定は人の選択ではなくなる。自動の却下を飛ばして前の選択を認めるのは新しい authority で、委任の外である。
- 3 の理由：`events` の並び順キーには一意の制約が無く、redo は元のキーをそのまま戻す。今は一覧の検査が、この場合を拒んでいる。取り込みも、末尾が変わっていれば拒む。
- 重複もキーの衝突も無い redo には、承認を求めない（今と同じ）。

## DR-SRA1-F-2　汎用の改版で `eventId` の変更を拒む

- 年表の抽出の ProposalSet（`chronicle.extract.review@1`）の提案に限る。
- `append_revision_on_conn_with_catalog_tokens` の中で、同じ transaction で、現行の版と新しい版の `$.eventId` を比べる。比べる値は、関係の索引と同じく TEXT に変換した値。「無い」と「有る」の入れ替えも拒む。JSON の `null` は「無い」と同じに扱う。
- 拒む code は `NEX_CHRONICLE_REVISION_EVENT_ID_CHANGED`。
- この関数は、`append_revision`、`revise_and_decide`、`revise_and_decide_as_human` の 3 つの入口が通る。型付きの派生は、`/eventId` の差分を今も拒む。
- 抽出の最初の版どうしの重なりは、段 1 の取り込みの検査が引き続き拒む。

## 残る制限

- 同じ題の出来事がある時の redo は拒まれる。元の取り込みで「別の出来事」を選んでいても同じ。
- undo の後に、戻す出来事と同じ位置（普通は末尾）に出来事を足すと、redo は拒まれる。
- redo は、承認の状態と、同じ `eventId` の重なりを見ない（今と同じ）。
- 年表の取り込みの undo・redo を呼ぶ入口は、画面にも AI の道具にも無い（IPC の命令はある）。
