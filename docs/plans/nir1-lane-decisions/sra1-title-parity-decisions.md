# SRA/1 段 1 の後の直し ③：題の比べ方が画面と Native で全文字一致する試験

記録日：2026-12-06。範囲は、統合の問 116 の問い 4 で利用者が「全部直す」と決めた 3 件のうち、③（画面と内部が全文字で同じ結果になる試験）。①②（redo の調べ直し、汎用の改版の `eventId`）は #1508 で merge 済み。

## 根拠と候補

- 利用者の回答の原文は `claude/nir1-contracts` の commit `116dae809`。「③ 画面と内部が全文字で同じ結果になる試験を足す」。段 5（既定を開ける）より前に直す。
- 基点：#1508 の merge（`916afe6c0`）。枝は `claude/sra1-title-parity`。候補の base・head・tree と検査の受領は PR 本文に残す。
- 統合の指定（利用者の指示ではない）：失敗の文から、どの部品の版がずれたかと何を直すかが分かる形にする。PR 本文に「依存の更新で赤くなるのは、ずれを見つけたという意味」と書く。

## 信頼境界

- 重複の判定の権威は Native（`chronicle_duplicate_recheck.rs`、取り込みの直前に読み直す）。画面（`existingEventMatcher.ts`）は、作者に先に疑いを見せる事前の判定にすぎない。
- この PR は Native の判定を変えない。変えるのは画面の事前の判定の空白集合だけで、Native と同じ集合に寄せる（DR-SRA1-G-1）。画面が出す判定は、今まで通り信頼しない。
- 防ぐ：画面が「重複なし」と見せた題を、Native が取り込みの直前に「重複の疑い」として拒むような食い違い。
- 範囲外：製品への表の同梱、IPC を通る孤立 surrogate（残る制限）。

## DR-SRA1-G-1　前後の空白の集合をそろえる

- 段 1 の記録（DR-SRA1-S1-2）の「どちらかが落とす字を両方とも落とす」は、Native では和集合（Rust の `char::is_whitespace` と U+FEFF）だったが、画面は ECMAScript の `trim()` のままで U+0085（NEL）を落とさなかった。両側で集合が違った。
- 画面の前後の空白に U+0085 を足し、Native と同じ集合にする。ECMAScript の WhiteSpace と LineTerminator の集合は、U+FEFF を除いて Unicode の White_Space の部分集合なので、足すのは U+0085 だけで足りる。ずれが残れば、DR-SRA1-G-2 の試験が見つける。
- 共有の例（`chronicle_title_match_examples.json`）の U+0085 の 2 件は「一致」になり、`nativeOnly` は不要になる。
- 段 1 の記録の該当の文もこの PR で直す（段 1 の head は動かさない）。

## DR-SRA1-G-2　全文字の一致を段ごとの digest で固定する

- 比べるのは、題の比べ方の段ごと：前後の空白（trim）、NFC、小文字化、全体（pipeline）。段ごとに分けるのは、版がずれた時に、どの部品か分かるようにするため。
- 全部の Unicode スカラー値（孤立 surrogate を除く）を、単独と、前後の空白・結合文字・ハングル字母・終語尾のシグマの文脈つきの入力で試す。入力の形（`{c}` を 1 文字に置き換える雛形）は共有の fixture が持つので、Rust と画面は同じ入力を使う。
- コードポイントを 4,096 ごとの範囲（272 個。サロゲートを含む範囲のスカラー値は 2,048 個）に分け、段・範囲ごとに、出力の長さ付き連結の SHA-256 の先頭 16 桁を fixture に固定する。
- Native 側は `grimodex-db` の単体試験（`chronicle_duplicate_recheck/parity.rs`）。画面側は `electron/shared/chronicleTitleParity.test.ts`。画面側は、製品と同じ V8・ICU で動かすため、Electron の実行ファイルを `ELECTRON_RUN_AS_NODE=1` で起動し、その中で製品の TS（`existingEventMatcher.ts`）を読んで計算する。窓も通信も出ない。vitest の Node や Playwright の Chromium は ICU の版が違いうる。
- 両方が同じ fixture を再現すれば、列挙した入力で両側の結果が一致する。
- 失敗の文は、ずれた段、最初の範囲（U+xxxx..U+yyyy）、記録時と手元の版を出す。手元の版は、Native は Rust 標準の `char::UNICODE_VERSION` と `unicode-normalization` の `UNICODE_VERSION`、画面は Electron の `process.versions`（electron・unicode・icu ほか）。
- 再記録は、先に両側を意図して一致させた後だけ（誤っている側を直す、または意図した変更を両側に入れる）。そのうえで Rust の試験を `GRIMODEX_TITLE_PARITY_WRITE=1` で流して digest を書き直し、環境変数なしで Rust と Electron の両方の試験を流し直す。手順は fixture の `note` に書く。
- 各段は、スカラー値だけの入力（`{c}`）を必ず持つ。持たない fixture は両側が失敗する（何も試さずに通ることを防ぐ）。
- Electron のバイナリは、試験が `scripts/ensure-electron-binary.mjs`（冪等）を先に呼んでそろえる。workflow と registry は変えない。
- 製品に表は持たせない。製品コードの変更は、段ごとの関数に分けることと、画面の空白の集合だけ。起動時の JS の増分はごく小さい（段ごとの関数の分）。

## 残る制限

- 保証は、fixture が列挙した入力まで。任意の文字列、列挙していない文脈（例：離れた位置の結合文字）の一致は保証しない。
- 依存や道具の更新（Electron の ICU、Rust の標準ライブラリ、`unicode-normalization`）で、試験が赤くなることがある。これは「ずれを見つけた」という意味で、不安定な試験ではない。CI の Rust は `stable` 指定なので、標準ライブラリの Unicode の版は CI の都合で動きうる。
- 孤立 surrogate は対象外。JavaScript の文字列は持てるが、Rust の `&str` では表せない。IPC・N-API を通った時の扱い（拒否か変換か）は、この PR では確かめていない。
- 全角と半角の同一視、case folding、互換正規化は、今まで通り行わない。
- ICU と Rust で扱いが違う文字が見つかった時の判断（どちらかを直すか、除外するか）は、見つかった時点で記録する。
