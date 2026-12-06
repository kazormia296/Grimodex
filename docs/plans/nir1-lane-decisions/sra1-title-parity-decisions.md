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
- Unicode 17.0 が割り当てている全部のスカラー値（集合は DR-SRA1-G-3。孤立 surrogate を除く）を、単独と、前後の空白・結合文字・ハングル字母・終語尾のシグマの文脈つきの入力で試す。入力の形（`{c}` を 1 文字に置き換える雛形）は共有の fixture が持つので、Rust と画面は同じ入力を使う。
- コードポイントを 4,096 ごとの範囲（272 個。サロゲートを含む範囲のスカラー値は 2,048 個）に分け、段・範囲ごとに、出力の長さ付き連結の SHA-256 の先頭 16 桁を fixture に固定する。
- Native 側は `grimodex-db` の単体試験（`chronicle_duplicate_recheck/parity.rs`）。画面側は `electron/shared/chronicleTitleParity.test.ts`。画面側は、製品と同じ V8・ICU で動かすため、Electron の実行ファイルを `ELECTRON_RUN_AS_NODE=1` で起動し、その中で製品の TS（`existingEventMatcher.ts`）を読んで計算する。窓も通信も出ない。vitest の Node や Playwright の Chromium は ICU の版が違いうる。
- 両方が同じ fixture を再現すれば、列挙した入力で両側の結果が一致する。
- 失敗の文は、ずれた段、最初の範囲（U+xxxx..U+yyyy）、記録時と手元の版を出す。手元の版は、Native は Rust 標準の `char::UNICODE_VERSION` と `unicode-normalization` の `UNICODE_VERSION`、画面は Electron の `process.versions`（electron・unicode・icu ほか）。
- 再記録は、先に両側を意図して一致させた後だけ（誤っている側を直す、または意図した変更を両側に入れる）。そのうえで Rust の試験を `GRIMODEX_TITLE_PARITY_WRITE=1` で流して digest を書き直し、環境変数なしで Rust と Electron の両方の試験を流し直す。手順は fixture の `note` に書く。
- 各段は、スカラー値だけの入力（`{c}`）を必ず持つ。持たない fixture は両側が失敗する（何も試さずに通ることを防ぐ）。
- Electron のバイナリは、試験が `scripts/ensure-electron-binary.mjs`（冪等）を先に呼んでそろえる。workflow と registry は変えない。
- 製品に表は持たせない。製品コードの変更は、段ごとの関数に分けることと、画面の空白の集合だけ。起動時の JS の増分はごく小さい（段ごとの関数の分）。

## DR-SRA1-G-3　比べる文字の集合を、画面の実行環境が割り当てている Unicode 17.0 に固定する（hosted CI の赤から）

- 起きたこと：#1519 の hosted CI（ci.yml、Rust の道具 1.100.0）で Native の試験が赤くなった。Rust 1.100.0 の標準ライブラリは Unicode 18.0 で、小文字化に新しい 20 字（U+A7DD、U+A7E2、U+AB6C、U+AB6D、U+1DF40 台の 16 字）が増える。Electron 43.8.3 の ICU は Unicode 17.0 で、この 20 字を知らない。最初の記録は手元の Rust 1.96.1（Unicode 17.0）で行ったため、手元では通っていた。試験は期待どおりに「ずれ」を見つけた。ただしこのずれは比べ方の誤りではなく、2 つの実行環境が知っている Unicode の版の違い。
- 判断：fixture に `scalarSet`（Unicode 17.0 が割り当てているスカラー値の昇順の範囲、Electron の `\p{Assigned}` から取る）を持たせ、両側ともその集合の文字だけを比べて digest を作る。集合から外れるのは Unicode 17.0 で未割り当ての値だけで、17.0 の環境ではどれも写像されない（そのまま）。新しい版がこれらに写像を足した時だけ版の間でずれるので、17.0 までの保証は狭まらない。手元の Rust 1.96.1（Unicode 17.0）・CI の Rust 1.100.0（Unicode 18.0）・Electron の 3 つが同じ digest を再現することを確認した。
- 代案：Rust の道具を 17.0 の版に固定する。CI と手元と配布の道具をすべて縛り、道具の更新のたびに別の理由で止まるので採らない。両側が 18.0 を知るまで試験を外す。保証が空くので採らない。
- 守り：Electron 側の試験は、集合の全値がその Electron で割り当て済みであることを確かめる（足りなければ失敗）。集合が空・壊れている fixture は、両側とも失敗する。基準を新しい版に移す手順（`--print-assigned` の出力を貼り、digest を再記録）は fixture の `note` に書いた。
- 残る制限：Native の Rust が Unicode 18.0 以上になり、Electron がまだ 17.0 の間は、上の 20 字を含む題だけ、Native が「同じ題」と見て、画面は「別の題」と見うる。向きは必ず「画面が疑いを見逃す」側で、取り込みの直前に Native が重複の確認を求める（`NEX_CHRONICLE_APPLY_DUPLICATE_REVIEW_REQUIRED`）ため、重複した出来事が黙って入ることはない。版の差が黙って隠れないよう、fixture の版（`scalarSet.unicode`）と実際の Unicode の版が食い違う時は、両側の試験が落とさずに 1 行の注意を出す（Rust は標準ライブラリと `unicode-normalization`、Electron は `process.versions.unicode`。Rust 側は stderr に直接書き、通った試験でも CI の log に残る）。Electron が 18.0 に上がるとその注意が出て、基準を移す合図になる（Rust の標準が 18.0 の間は Rust 側にも常に出る）。この制限は作者に見える害が小さいので、release notes には載せない。
- 新しい権限・送信先・保存は増えない。製品のコードは変えない（試験と fixture と試験用の script だけ）。

## 残る制限

- 保証は、fixture が列挙した入力まで。任意の文字列、列挙していない文脈（例：離れた位置の結合文字）の一致は保証しない。
- 依存や道具の更新（Electron の ICU、Rust の標準ライブラリ、`unicode-normalization`）で、試験が赤くなることがある。これは「ずれを見つけた」という意味で、不安定な試験ではない。CI の Rust の版は手元と違いうる（DR-SRA1-G-3：実際に Unicode の版の違いで一度赤くなり、比べる集合を Unicode 17.0 に固定した）。
- 孤立 surrogate は対象外。JavaScript の文字列は持てるが、Rust の `&str` では表せない。IPC・N-API を通った時の扱い（拒否か変換か）は、この PR では確かめていない。
- 全角と半角の同一視、case folding、互換正規化は、今まで通り行わない。
- ICU と Rust で扱いが違う文字が見つかった時の判断（どちらかを直すか、除外するか）は、見つかった時点で記録する。
