import { gzipSync } from "node:zlib";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DIST_ROOT = path.resolve("dist");
const DIST_DIR = path.resolve("dist/assets");
/**
 * The startup graph budget is a bounded ratchet, not a byte-by-byte race.
 *
 * Baseline is the accepted A1 candidate's static SceneScopeEditor Electron
 * build, measured with the locked toolchain. Small shared-chunk churn is
 * covered by the allowance; intentional growth must update the baseline in a
 * reviewed change and can never cross the absolute product ceiling.
 */
export const INITIAL_JS_GRAPH_BUDGET = {
  baseline: { rawBytes: 3_803_500, gzipBytes: 1_195_200 },
  // raw の allowance を 98,304 → 99,328（+1,024）に上げた（2026-11-25、Work Layer の旗を開ける PR）。旗を開けた製品 build は、
  // 先に lazy 化・不要な code の除去（旗が閉じた build で live の hook と review 画面の host を build が取り除く形。P4）を
  // したうえで、raw 3,902,762（上限 3,901,804 を 958 超える。gzip は 1,229,130 で余裕あり）。master（#1112 まで）単独は
  // 3,901,509 で、増分は 1,253。内訳は、live の hook と review 画面の host の殻が初期 graph に入る分。live の読み口の chunk が
  // 共有 chunk を 2 つに割る分（468）は、読み口が codexStore を呼び手の hook から受ける形にして無くした。
  // 実効の上限は raw 3,902,828 で、absoluteMax（3,903,000）の内側（残り 66）。ユーザーの 2026-10-25 の指示（lazy 化が先、
  // 足りない分だけ最小限を、独立した commit で緩める）に沿う。
  // raw の allowance を 99,328 → 100,728（+1,400）に、absoluteMax を 3,903,000 → 3,904,300 に上げた（2026-11-25、年表の
  // 開示シーンの印の R1）。作者が開示シーンを選んだ出来事に、AI の読み道具が印を添える。道具の説明の文（約 290 byte）と、
  // 初期 graph に元からある読みの core の呼び出し側が増える。印の処理は関数 1 つにまとめて 477 byte 減らした。残る専用の
  // module は約 0.4 KB で、動的 import に分けても wrapper を引くとほとんど減らないので分けなかった。実測 raw 3,904,178
  // （master 単独の CI の実測は 3,902,768。gzip は 1,229,519 で余裕あり）。実効の上限は raw 3,904,228（残り 50）。
  // ユーザーの 2026-10-25 の指示（lazy 化が先、足りない分だけ最小限を、独立した commit で緩める）に沿う。
  // raw の allowance を 100,728 → 101,378（+650）に、absoluteMax を 3,904,300 → 3,904,950 に上げた（2026-11-25、開示シーンの
  // 印の R2）。自動のまとめと get_chronicle_state の印の処理と、まとめに添える ja／en の 2 文（まとめの module は
  // 初期 graph にある）の分。判定の重複を 1 つにまとめたうえで、実測 raw 3,904,831（gzip は 1,229,767 で余裕あり）。
  // 実効の上限は raw 3,904,878（残り 47）。10-25 の指示（lazy 化が先、足りない分だけ最小限を独立した commit で）に沿う。
  // raw と gzip の allowance をそれぞれ +2,048 上げ、absoluteMax も合わせた（2026-11-25、ユーザー確認「一度だけ余裕を取る」、
  // contracts の user-confirmation-2026-11-25-startup-graph-headroom.md）。R1・R2 のあと上限の残りが毎回 10〜50 byte しかなく、
  // 同時に進む PR（年表の R3、M4 の変更レビューの欄、出力打ち切りの直し）が同じ残りを取り合って、後の PR ごとに測り直しと
  // 緩和が要っていたため。raw allowance 101,378 → 103,426、absoluteMax 3,904,950 → 3,907,000（実効の上限 3,906,926）。
  // gzip allowance 36,864 → 38,912、absoluteMax 1,232,000 → 1,234,100（実効の上限 1,234,100）。以後も各 PR は増分を本文に
  // 書き、lazy にできるものは先に lazy にする（10-25 の指示は残る）。余裕を使い切ったら、またユーザーに伺う。
  // 2026-11-27（#1191）：raw allowance を 103,426 → 105,443 → 106,692（合計 +3,266 byte）、absoluteMax を
  // 3,907,000 → 3,910,192 に上げた。増分は #1185（chatTurnStoreActions の移動 +2,229）、#1189（+636）、#1190（+1,243）。
  // lazy 化は 3 通り試して減らなかった。上の「余裕を使い切ったら、またユーザーに伺う」に反して先に merge したため、
  // 後からユーザーに伺い「この緩和でよい」の回答を得た（2026-11-27）。次に使い切ったら、緩める前に伺う。
  // #1190 の Markdown 変換を小さい共有 module に分けたが、toolExecutors も初期 graph にあり実測 raw は 3,909,936。
  // 旧実効上限 3,908,943 を 993 byte 超えるため、測定値＋256 byte の 3,910,192 を新上限とする。
  // 2026-11-27（CED/1 の切り替え）：raw allowance を 106,692 → 109,988（+3,296）、absoluteMax を 3,910,192 → 3,913,488 に、
  // gzip allowance を 38,912 → 39,716（+804）、absoluteMax を 1,234,100 → 1,234,916 に上げた。年表の出来事の前後を日時で
  // 比べる本体（chronicleOrder、2,396 byte）が、AI の文脈を組む処理（初期 graph）から同期で使われ、初期 graph に入るため。
  // 残りは呼び手の chatStore（+430）など。年表のまとめを動的 import にする形を試したが、別の経路からも初期 graph に読まれて
  // いて raw +1,119 に増えたので採らなかった。実測 raw 3,913,232・gzip 1,234,660（ローカル。master の CI の実測 3,909,936 と
  // ローカルの値が一致する build）に 256 byte を足して新上限とする。上の「次に使い切ったら、緩める前に伺う」に沿って、
  // 緩める前にユーザーに伺い「最小限ゆるめる」の回答を得た（2026-11-27）。次に使い切ったら、また緩める前に伺う。
  // 2026-12-05（版の前の必須の編集の直し）：gzip allowance を 39,716 → 41,503（+1,787）、absoluteMax を 1,234,916 → 1,236,703 に
  // 上げた。raw は上限の内側なので変えない。詳細欄に戻す下書き（断片と Phase）、Grid の版の引継ぎ、未配置ビートの欄の直しが
  // 初期 graph の snippets／codex／editor に入るため。直前の master の CI の実測は 7fd71edb4 で gzip 1,234,882（余り 34 byte、
  // 揺れより小さい）。この 3 つを master 9249d17c5 に載せた CI の実測（ci.yml run 47475168411、raw 3,909,332・gzip 1,235,679。
  // その間に入った #1446・#1451 の分を含む）に 1,024 byte を足して新上限とする。
  // ユーザーに伺い、この載せ方の回答を得た（2026-12-05、問 94）。次に使い切ったら、また緩める前に伺う。
  // H2 W7r ②：起動 JS の gzip 実測 1,236,963 B（今の master を取り込んだ実測）。上限 1,236,703 B の
  // 超過分 260 B だけを allowance・absoluteMax に足す。H2 の累計 260 B／28,000 B（問295。問285-3 の 25,600 を置き換え）。
  // H2 U1a-3：起動 JS の gzip 実測 1,237,230 B。上限 1,236,963 B の超過分 267 B だけを足す。
  // H2 の累計 527 B／28,000 B（問295）。
  // H2 W2d B：master 9b72611e0 を取り込んだ手元の実測で、B の本番 3 file の有無の差は
  // gzip +60 B（1,237,214 → 1,237,274 B）。上限 1,237,230 B に増分の 60 B だけを足す。
  // H2 の累計 587 B／28,000 B（問295）。
  // H2 B00：専用の本文提案のキーを所有する本文・ツールバーに限り、変換中は使わない。
  // 起動 JS の gzip 実測 1,237,274 → 1,237,529 B。増分 255 B だけを allowance・absoluteMax に足す。
  // H2 の累計 842 B／28,000 B（問295）。
  // H2 W7b：番号付きの終了と破棄前の保存確認を起動時に接続する。master 515b79e78 の
  // gzip 1,237,393 B → 取込み後の実測 1,238,425 B（増分 1,032 B）。上限 1,237,545 B の超過分
  // 880 B に手元と CI の差の 16 B を加えた 896 B だけを allowance・absoluteMax に足す。
  // H2 の累計 1,738 B／28,000 B（問295）。
  // H2 B02：作品の公開の番号を起動時から数える（提案の受付の土台は未接続）。master 0b17f669d の
  // gzip 1,238,425 B → 取込み後の実測 1,238,493 B。上限 1,238,441 B の超過分 52 B に、今の余り
  // 16 B を保つ分を足した 68 B だけを allowance・absoluteMax に足す。
  // H2 の累計 1,806 B／28,000 B（問295）。
  // 非 H2 の起動時の枠（問259-3）：master 5d3ebd888 を取り込んだ手元の実測は gzip
  // 1,238,620 B（raw は master 単独と同じ 3,885,742 B）。上限 1,238,509 B の超過分 111 B に
  // 余り 16 B を加えた 127 B だけを allowance・absoluteMax に足す。非 H2 の累計 127 B／4,096 B。
  // H2 W2s：作品・作業場の切替を拒んだとき、通知の稿と破棄直前の稿を照合する。
  // master 8f07f819e の手元の gzip 実測 1,238,620 B に対し、取込み後は 1,239,003 B
  // （非圧縮は 3,885,742 → 3,887,073 B）。増分 383 B だけを allowance・absoluteMax に足す。
  // H2 の累計 2,189 B／28,000 B（問295。master 比で、W10f の分は含まない）。
  // H2 B03：Grid の欄の入力・保存の印を窓内で同期に読む表（beatInputState.ts）を、Grid の
  // 印の表（gridBeatMutationQueue.ts）から起動時に読む。master 2bc6b54db の手元の gzip 実測
  // 1,239,057 B に対し、取込み後は 1,239,328 B（非圧縮は 3,887,012 → 3,887,609 B）。
  // 増分 271 B だけを allowance・absoluteMax に足す。
  // H2 の累計 2,460 B／28,000 B（問295。master 比で、W10f の分は含まない）。
  // 非 H2（872、問259-3）：W2s の上に載せた CI の実測 1,239,222 B は、W2s の実測 1,239,003 B より 219 B 多い。
  // B03 取込み後の master の上限に、この 219 B（上限の超過分 203 B に余り 16 B）を足す。
  // 非 H2 の累計は、台帳（統合）で数える。取込み後の CI の実測が上限を超えた時だけ、超過分を足す。
  // 非 H2（SessionTasks・年表の近傍の対象の判定）：遅延 chunk の中身が変わり、起動時の入口が持つ chunk 名の参照の
  // gzip が +143 B 動いた（基点の手元の実測 1,238,933 B → 1,239,076 B、raw は同じ 3,887,126 B）。
  // 取込み後の master の上限にこの 143 B を足す。取込み後の CI の実測が超えた時だけ、超過分を足す。
  // 非 H2（M4：読込み中に足した生成分と末尾への配置の直し）：基点 e9e7c8a01 の上の手元の実測は上限を 457 B 超え、
  // 余り 16 B と合わせた 473 B を足した。取込み後の master の上限にこの 473 B を足す。
  // 取込み後の CI の実測が超えた時だけ、超過分を足す。非 H2 の累計は、台帳（統合）で数える。
  // 取込み後の CI の実測 gzip 1,240,162 B は上限 1,240,125 B を 37 B 超えた。超過分と余り 16 B の 53 B を足す。
  // 2026-12-15、基点 2da97f7e3、gzip 実測 1,240,434 B、基点の上限からの増分 272 B（問259-3）。
  // 取込み後の CI の実測 gzip 1,240,500 B は上限 1,240,450 B を 50 B 超えた。超過分と余り 16 B の 66 B を足す。
  // H2 W10a-1：取込み後の head（8c64c88db）の起動 JS の gzip 実測 1,241,335 B（master dcd161416 の手元の実測は
  // 1,240,488 B、増分 847 B）。書込みの読みを import() にした後は 1,241,260 B（−75 B、assets は 192 のまま）。
  // 上限 1,240,516 B の超過分 744 B に余り 16 B を足した 760 B だけを allowance・absoluteMax の gzip に足す
  // （手元の実測。CI は push 後に確かめ、超えたら超過分をまた足す）。H2 の累計 3,220 B／28,000 B（問295）。
  // H2 W10a-1（保存後の基点の進め・取消の基点・モックの新規場面の binding）：手元の実測 gzip 1,241,294 B。
  // 上限 1,241,276 B の超過分 18 B だけを allowance・absoluteMax の gzip に足す（統合の指示。余りは足さない）。
  // 増分は Grid の書込みの製品コードが初期 graph に入る分（モックは初期 graph に入らない。assets は 192 のまま）。
  // CI は push 後に確かめ、超えたら超過分をまた足す。H2 の累計 3,238 B／28,000 B（問295）。
  // H2 W10a-1（同じ番号の書込みが進んでいる間の基点・保存後の基点の進め）：手元の実測 gzip 1,241,298 B。
  // 上限 1,241,294 B の超過分 4 B だけを allowance・absoluteMax の gzip に足す（統合の指示。余りは足さない）。
  // 増分は編集の経路の書込みの印と基点の読み（初期 graph に入る）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 の累計 3,242 B／28,000 B（問295）。
  // H2 W10a-1（書込みの読みを静的 import に戻す。master と同じ時間に書込みを始める）：手元の実測 gzip 1,241,328 B
  // （取込み後の head の動的 import の実測 1,241,297 B から +31 B）。上限 1,241,298 B の超過分 30 B だけを
  // allowance・absoluteMax の gzip に足す（余りは足さない）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 の累計 3,272 B／28,000 B（問295）。
  // 取り込み後の master 31b3c1fce（#1850、年表タブの「変化の履歴」。旗は閉じたまま）の上での実測：gzip 1,241,395 B。
  // 上限 1,241,328 B の超過分 67 B に余り 16 B を足した 83 B だけを allowance・absoluteMax の gzip に足す。
  // raw は上限の内側（3,892,483 B）で、変えない。区分（H2 か非 H2 か）と累計は、統合の台帳で数える。
  // CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 W10a-1b（置き場の入れ替えの印を場面ごとに数える・消した行の戻しの条件・書込みの印の共有 module への移動）：
  // 手元の実測 gzip 1,241,542 B。上限 1,241,411 B の超過分 131 B だけを allowance・absoluteMax の gzip に足す
  // （統合の指示どおり、測った分だけ。余りは足さない）。raw は上限の内側（3,892,909 B）で、変えない。
  // 増分は保存の経路の製品コードが初期 graph に入る分（assets は 192 のまま）。書込みの読みは静的のままにする。
  // CI は push 後に確かめ、超えたら超過分をまた足す。H2 の累計 3,486 B／28,000 B（問295）。
  // H2 W10a-2b（拒まれた Grid の書込みの文：文の種類の対応表と理由の型）：手元の実測 gzip 1,241,545 B。
  // 上限 1,241,542 B の超過分 3 B だけを allowance・absoluteMax の gzip に足す（統合の指示どおり、測った分だけ。余りは足さない）。
  // raw は上限の内側（3,892,905 B）で、変えない。超過は、遅延 chunk の名前のハッシュ（gridBeatWriteNotice-*.js）が変わり、
  // 起動時の入口が持つ参照の文字列の gzip が動いたため。初期 graph に新しい code は入らない（辞書は遅延 chunk にだけ入る）。
  // H2 の累計 3,489 B／28,000 B（W10a-1b の 3,486 B に 3 B を足した）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 W10r-1（読込みの間に変わった置き場を、遅れた読込みで戻さない）：手元の実測 gzip 1,242,169 B。
  // 上限 1,241,545 B の超過分 624 B だけを allowance・absoluteMax の gzip に足す（統合の指示どおり、測った分だけ。余りは足さない）。
  // raw は上限の内側（3,894,426 B）で、変えない。増分は読込みの経路の製品コード（判定・読み直し・保留の印）が初期 graph に入る分。
  // H2 の累計 4,113 B／28,000 B。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 W10r-1（P2 の守り：離脱の後の settle を無効にする、中央の読み直しの作業場の判定）：手元の実測 gzip
  // 1,242,187 B。上限 1,242,169 B の超過分 18 B だけを allowance・absoluteMax の gzip に足す（統合の指示どおり、
  // 測った分だけ。余りは足さない）。raw は上限の内側（3,894,454 B）で、変えない。H2 の累計 4,131 B／28,000 B。
  // CI は push 後に確かめ、超えたら超過分をまた足す。
  // 非 H2（取込み後の head 829a2bcee、問259-3）：起動 JS の gzip 実測は 1,242,252 B（build と perf:budget を各 2 回、
  // 2 回とも同じ値）。master 8a6ee4b4b の手元の実測は 1,242,168 B（上限の内側、余り 19 B）。
  // 上限 1,242,187 B の超過分 65 B だけを allowance・absoluteMax の gzip に足す（統合の指示どおり、測った分だけ。余りは足さない）。
  // raw は master と同じ 3,894,454 B で、変えない。起動時の資産の内容は master と同じで（ハッシュ名を除いて一致）、
  // 増分は遅延 chunk の名前のハッシュが変わり、起動時の入口が持つ参照の文字列の gzip が動いたため。
  // 非 H2 の累計は、台帳（統合）で数える。
  // H2 U1a-1b（master 8eb2f1fee を取り込んだ候補の実測）：起動 JS の gzip 実測 1,242,294 B（electron:build と perf:budget を 2 回、2 回とも同じ値）。
  // 上限 1,242,252 B の超過分 42 B だけを allowance・absoluteMax の gzip に足す（測った分だけ。余りは足さない）。
  // raw は上限の内側（3,894,842 B）で、変えない。H2 の累計 4,173 B／28,000 B。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 U1b（master ca737fe76 を取り込んだ候補の実測）：起動 JS の gzip 実測 1,242,401 B（electron:build と perf:budget を 2 回、2 回とも同じ値）。
  // 上限 1,242,294 B の超過分 107 B だけを allowance・absoluteMax の gzip に足す（測った分だけ。余りは足さない）。
  // raw は上限の内側（3,895,186 B）で、変えない。H2 の累計 4,280 B／28,000 B。CI は push 後に確かめ、超えたら超過分をまた足す。
  // 2026-12-21（削除の前の確認、PR 3b-4）：起動 JS の gzip 実測 1,243,041 B（e6fc72c00、perf:budget）。
  // 上限 1,242,401 B の超過分 640 B に余り 300 B を足した 940 B だけを allowance・absoluteMax の gzip に足す。
  // 増分の内訳は、削除の確認ゲート（未登録なら削除しない口）と件数の行、既存の確認の変更、一括の削除の入口。
  // 件数の数え上げと確認の本体は遅延 chunk に置いた。raw は上限の内側（3,888,949 B）で、変えない。
  // 非 H2 の累計は、直前の記録 127 B／4,096 B に今回の 940 B を足して 1,067 B／4,096 B。
  // H2 U3.2（再提示の優先の受け皿と hook の配線。master 383d82504 を取り込んだ head a1eb5d875 の手元の実測）：
  // 起動 JS の gzip 実測 1,243,732 B（perf:budget）。上限 1,243,341 B の超過分 391 B に余り 16 B を足した
  // 407 B だけを allowance・absoluteMax の gzip に足す（測った分だけ）。
  // raw は上限の内側（3,891,404 B）で、変えない。H2 の累計 4,280 B → 4,687 B／28,000 B（問295。
  // 台帳の値は確かめる）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 U3.2 第 2 回（文書の排他中の再提示の受取と同一ペインの再取得の試験。head b7cb12c7a の手元の実測）：
  // 起動 JS の gzip 実測が上限 1,243,748 B を 27 B 超えた。超過分 27 B に余り 16 B を足した 43 B だけを
  // allowance・absoluteMax の gzip に足す。raw は変えない。
  // H2 の累計 4,687 B → 4,730 B／28,000 B（問295）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 U4：起動 JS の gzip の CI の値 1,245,361 B（4000ad9fe。master 62df90997 の上）に、master dfe28936d の +23 B を足した
  // 1,245,384 B を候補とし、absoluteMax を候補＋30 B（1,245,414 B）、allowance を absoluteMax − baseline（50,214）に合わせた。raw は変えない。
  // H2 の累計 4,730 B → 6,361 B／28,000 B（問295）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // H2 U4s（分割表示の生成と再試行の優先、待機中の通知、保存後の相手ペインの入力の通知）：起動 JS の gzip 実測
  // 1,245,781 B（候補 f0125fa6c、/tmp の作業場。基点 d17c294fc は CI の 1,245,378 B に一致）。上限 1,245,414 B の
  // 超過分 367 B に余り 30 B を足した 397 B だけを allowance・absoluteMax の gzip に足す（absoluteMax は候補＋30 B＝
  // 1,245,811 B、allowance は absoluteMax − baseline＝50,611）。raw は上限の内側（候補 3,898,477 B）で、変えない。
  // H2 の累計 6,361 B → 6,758 B／28,000 B（問295）。CI は push 後に確かめ、超えたら超過分をまた足す。
  // 年表の作者の開示場面の削除の判定：起動 JS の gzip 実測 1,243,815 B（基点 1,243,783 B、増分 +32 B）。
  // 上限 1,243,791 B の超過分 24 B に余り 30 B を足した 54 B だけを allowance・absoluteMax の gzip に足す。raw は変えない。
  // 非 H2 の共有の累計 1,067 B → 1,121 B／4,096 B。
  // 画面 4 の保持パネルの部品と文（ja／en の externalWrite.merge、PR 3）：起動 JS の gzip 実測 1,246,069 B
  // （候補 46116f075、/tmp の作業場。基点 b7c2d2676 の実測 1,245,781 B）。上限 1,245,811 B の超過分 258 B に
  // 余り 30 B を足した 288 B だけを allowance・absoluteMax の gzip に足す（absoluteMax は候補＋30 B＝1,246,099 B、
  // allowance は absoluteMax − baseline＝50,899）。raw は上限の内側（候補 3,899,422 B）で、変えない。
  // 非 H2 の共有の累計 1,121 B → 1,409 B／4,096 B。
  // 本文提案の採否の照合と保存列の待機上限の区別：起動 JS の gzip 実測 1,246,391 B（候補 1a37162d2、/tmp の作業場。
  // 基点 777ba62dd の実測 1,246,048 B。同じ作り方で 39aaf74ea は CI の 1,246,069 B に一致）。上限 1,246,099 B の
  // 超過分 292 B に余り 30 B を足した 322 B だけを allowance・absoluteMax の gzip に足す（absoluteMax は候補＋30 B＝
  // 1,246,421 B、allowance は absoluteMax − baseline＝51,221）。raw は上限の内側（候補 3,900,206 B）で、変えない。
  // H2 の累計 6,758 B → 7,080 B／28,000 B。CI は push 後に確かめ、超えたら超過分をまた足す。
  // その後、動的 import の先読みから起動時の JS を外して実測が下がったので、この 322 B の引き上げは戻し、
  // 上限は 1,246,099 B（allowance 50,899）のままにする。H2 の累計 7,080 B の記録は残す。
  allowance: { rawBytes: 109_988, gzipBytes: 50_899 },
  // raw は 4_250_000 から 700 byte だけ上げた。チャット入力の書きかけを session／project の
  // 削除と一緒に消す処理（chatInputDraftPurge.ts）が初期 graph の store に入るため
  // （実測 raw 4,249,993 → 4,250,669 で +676、gzip 1,342,871 → 1,343,227 で +356）。
  // raw は 4_250_700 から 300 byte だけ上げた。RS-JOIN（DR-RSJ-2）で、同じ Related Scenes
  // operation の IR の continue と Graph の待受けを並行に通す pair の規則が初期 graph の
  // ipcQueue.ts と tauri.ts に入るため（実測 raw 4,250,669 → 4,250,910 で +241、
  // gzip は上限の内側）。
  // raw は baseline と上限の両方を 10,300 byte 上げた。画面端のオーバーレイ（P1）の
  // 保存データ・store action・つまみが初期 graph の layout に入るため（実測 raw
  // 4,248,578 → 4,261,293 で +12,715、gzip は上限の内側）。層（OverlayLayer）を lazy に
  // すると共有 module が細かい chunk に割れて全部 preload され、raw 4,286,482 に増えたので
  // 採らなかった。
  // raw は 4_261_300 から 200 byte だけ上げた。Scenes の名前変更の入力欄がフォーカスを
  // 失う不具合の修正（右クリックメニューを閉じたときのフォーカスの戻し先と、開いている
  // エディタを見せるだけのときのフォーカス移動）が初期 graph の tree と layout に入るため
  // （実測 raw 4,261,293 → 4,261,421 で +128、gzip は上限の内側）。
  // raw は 4_261_500 から 200 byte だけ上げた。日本語の画面に英語のまま残っていた 14 件の
  // 訳を ja.json（初期 graph）に入れたため。日本語は UTF-8 で 1 文字 3 byte になる（実測
  // raw 4,261,421 → 4,261,613 で +192、gzip は上限の内側）。
  // raw は baseline と上限の両方を 16,900 byte、gzip は baseline を 4,700 byte・上限を
  // 4,500 byte 上げた。レイアウトの動き（リージョンの引き出し、slot・band の開閉、
  // パネル切替、stripe のアイコンの FLIP、外形のモーフの記録、パネルの先読み）が
  // 初期 graph の layout に入るため（同じ toolchain で master と比べた実測 raw
  // 4,261,696 → 4,278,090 で +16,394、gzip 1,348,183 → 1,353,791 で +5,608）。
  // 先に lazy にできる分は外した: motion の命令的な animate() をやめて宣言的な
  // motion.div と WAAPI にし（-7.5 KB）、外形のモーフの本体とドラッグのゴーストを
  // 動的 import にした。残りは毎 commit の矩形の記録と比較で、初期 graph に要る。
  // raw は baseline を 3,767 byte・上限を 3,800 byte、gzip は baseline を 741 byte・
  // 上限を 700 byte 上げた。エディタの動き（タブの下線・ドロップ線・並べ替えの FLIP、
  // 本文の skeleton の遅れとフェード、分割の開閉の clip、折りたたみの高さ）が初期
  // graph の editor／tree／layout に入るため（CI の実測で master #849 の
  // raw 4,278,161 → 4,281,883 で +3,722、gzip 1,353,852 → 1,355,042 で +1,190）。
  // 設定ダイアログ（カテゴリの背景・本文の寄せ）は lazy chunk なので含まない。
  // どれも描く時点で要る小さな hook と部品で、後から読む形にできる大きな本体は無い。
  // ここまでが、上限を少しずつ上げてきた記録（旧 baseline raw 4,250,900／gzip 1,338,800、
  // 旧上限 raw 4,282,400／gzip 1,355,200）。
  //
  // 起動時に要らないものを初期 graph から外し、baseline と上限を下げた（同じ toolchain の
  // 実測で raw 4,281,883 → 3,803,402 で -478,481、gzip 1,354,989 → 1,195,161 で -159,828）。
  // 外したもの: 英語の辞書（英語の画面でだけ読む）、利用規約の同意ダイアログと Markdown の
  // 描画（同意が要るときだけ読む）、gsap（パネルの強調と節目の演出で初めて読む）、撮影用の
  // 校閲デモの文面。これらが初期 graph に戻らないことは FORBIDDEN_INITIAL_JS で検査する。
  // 上限は旧上限より raw 379,400／gzip 123,200 低い。allowance は raw 32,768 → 98,304、
  // gzip 16,384 → 36,864 に広げた。機能を足すたびに数百 byte ずつ上限を上げる運用を
  // やめるためで、広げても実効の上限（baseline＋allowance）は旧上限よりずっと低い。
  absoluteMax: { rawBytes: 3_913_488, gzipBytes: 1_246_099 },
};
// 既定フォント (Noto Serif JP / M PLUS 1) の CSS を含む。可変フォントに移行したため、
// 従来の「japanese 全体を 1 face」から「約 120 の unicode-range slice」になり CSS は
// 大きくなった（raw 約 +200 KB）。代わりにフォント本体は使う slice だけを取得する。
const INITIAL_CSS_MAX_BYTES = 440_000;
const INITIAL_CSS_MAX_GZIP_BYTES = 115_000;
// 起動時の CSS が参照するフォント file の合計（実際に取得するのは unicode-range で
// 必要な slice だけなので、これは取得量の上限ではなく参照の上限）。可変フォント
// (Noto Serif JP 7.5 MB + M PLUS 1 2.7 MB の全 slice) への移行で参照が増えた。
const INITIAL_FONT_MAX_BYTES = 10_500_000;
// 可変フォントへの移行 (Noto Serif JP / M PLUS 1 / Literata) で配布サイズは
// 約 +6.3 MB（従来の「japanese」subset より収録字種が広い全字種の可変版）。
// 実行時に取得するのは使う slice だけで、起動時の取得量 (INITIAL_FONT_MAX_BYTES) は別に守る。
const TOTAL_FONT_MAX_BYTES = 24_000_000;
const DEFAULT_FONT_CSS_PATTERNS = [
  /^notoSerifJp-[^/]+\.css$/,
  /^mPlus1-[^/]+\.css$/,
];

function assetNameFromUrl(value) {
  const pathname = value.split(/[?#]/, 1)[0];
  const prefix = "/assets/";
  if (!pathname.startsWith(prefix)) return null;
  return pathname.slice(prefix.length);
}

/**
 * Return the files the browser requests from the generated HTML before any
 * application-level dynamic import. Vite emits synchronous shared chunks as
 * modulepreload links, so checking only index-*.js substantially undercounts
 * the startup graph.
 */
export function collectHtmlEntrypointAssets(html) {
  const js = new Set();
  const css = new Set();
  for (const match of html.matchAll(/<(script|link)\b([^>]*)>/gi)) {
    const tagName = match[1].toLowerCase();
    const attributes = new Map();
    for (const attribute of match[2].matchAll(
      /([\w:-]+)\s*=\s*(["'])(.*?)\2/g,
    )) {
      attributes.set(attribute[1].toLowerCase(), attribute[3]);
    }
    if (
      tagName === "script" &&
      attributes.get("type") === "module" &&
      attributes.has("src")
    ) {
      const name = assetNameFromUrl(attributes.get("src"));
      if (name?.endsWith(".js")) js.add(name);
    }
    if (tagName !== "link" || !attributes.has("href")) continue;
    const name = assetNameFromUrl(attributes.get("href"));
    if (!name) continue;
    const rel = attributes.get("rel")?.toLowerCase();
    if (rel === "modulepreload" && name.endsWith(".js")) js.add(name);
    if (rel === "stylesheet" && name.endsWith(".css")) css.add(name);
  }
  return { js: Array.from(js), css: Array.from(css) };
}

export function collectFontAssetNames(cssTexts, availableFontFiles) {
  const available = new Set(availableFontFiles);
  return new Set(
    cssTexts
      .flatMap((cssText) =>
        Array.from(
          cssText.matchAll(/url\((?:["']?)([^)"']+\.woff2)/g),
          (match) => path.basename(match[1]),
        ),
      )
      .filter((name) => available.has(name)),
  );
}

function findExactlyOne(pattern, files) {
  const matches = files.filter((file) => pattern.test(file));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one asset matching ${pattern}, found ${matches.length}`,
    );
  }
  return matches[0];
}

function measureAsset(name) {
  const content = readFileSync(path.join(DIST_DIR, name));
  return {
    rawBytes: content.byteLength,
    gzipBytes: gzipSync(content, { level: 9 }).byteLength,
  };
}

export function resolveRatchetedBudget({ baseline, allowance, absoluteMax }) {
  if (
    baseline.rawBytes > absoluteMax.rawBytes ||
    baseline.gzipBytes > absoluteMax.gzipBytes
  ) {
    throw new Error("Performance budget baseline exceeds its absolute ceiling");
  }
  return {
    rawBytes: Math.min(
      baseline.rawBytes + allowance.rawBytes,
      absoluteMax.rawBytes,
    ),
    gzipBytes: Math.min(
      baseline.gzipBytes + allowance.gzipBytes,
      absoluteMax.gzipBytes,
    ),
  };
}

function checkAsset(name, maxBytes, maxGzipBytes) {
  const measured = measureAsset(name);
  if (measured.rawBytes > maxBytes || measured.gzipBytes > maxGzipBytes) {
    throw new Error(
      `${name} exceeds budget: raw=${measured.rawBytes} (max ${maxBytes}), gzip=${measured.gzipBytes} (max ${maxGzipBytes})`,
    );
  }
  console.log(
    `[perf-budget] ${name}: raw=${measured.rawBytes}, gzip=${measured.gzipBytes}`,
  );
  return measured;
}

function checkAssetSet(label, names, maxBytes, maxGzipBytes) {
  const measured = names.reduce(
    (total, name) => {
      const asset = measureAsset(name);
      total.rawBytes += asset.rawBytes;
      total.gzipBytes += asset.gzipBytes;
      return total;
    },
    { rawBytes: 0, gzipBytes: 0 },
  );
  if (measured.rawBytes > maxBytes || measured.gzipBytes > maxGzipBytes) {
    throw new Error(
      `${label} exceeds budget: raw=${measured.rawBytes} (max ${maxBytes}), gzip=${measured.gzipBytes} (max ${maxGzipBytes}), assets=${names.length}`,
    );
  }
  console.log(
    `[perf-budget] ${label}: raw=${measured.rawBytes}, gzip=${measured.gzipBytes}, assets=${names.length}`,
  );
  return measured;
}

/**
 * 起動時には要らないので後から読むことにした chunk。初期 graph（HTML が直接読む
 * script と modulepreload）に戻っていたら、合計が上限の内側でも失敗にする。
 */
export const FORBIDDEN_INITIAL_JS = [
  [/^en-[^/]+\.js$/, "英語の辞書（src/locales/en.json）"],
  [/^gsap-[^/]+\.js$/, "gsap（src/lib/gsap.ts を含む）"],
  [/^EulaConsentDialog-[^/]+\.js$/, "利用規約の同意ダイアログ"],
  [/^MarkdownDoc-[^/]+\.js$/, "Markdown の描画（react-markdown）"],
  [/^screenshotSeedContent-[^/]+\.js$/, "撮影用の校閲デモの文面"],
];

export function findForbiddenInitialJs(names) {
  return names.flatMap((name) =>
    FORBIDDEN_INITIAL_JS.filter(([pattern]) => pattern.test(name)).map(
      ([, description]) => `${name}: ${description}`,
    ),
  );
}

/**
 * 名前の検査だけでは、module が別の名前の chunk に併合されて戻った場合を見逃す。
 * そこで、その module にしか無い文字列が初期 graph の chunk の中に無いことも確かめる。
 * 目印が古くなって検査が空振りしないよう、dist のどこかには在ることも確かめる。
 */
export const FORBIDDEN_INITIAL_JS_MARKERS = [
  ["GSAP target", "gsap"],
  ["legal.eula.agreeCheckbox", "利用規約の同意ダイアログ"],
  ["akane:foreign-memory:scene-1", "撮影用の校閲デモの文面"],
];

export function checkForbiddenInitialMarkers(initialSources, allSources) {
  const problems = [];
  for (const [marker, description] of FORBIDDEN_INITIAL_JS_MARKERS) {
    const inInitial = initialSources
      .filter(({ source }) => source.includes(marker))
      .map(({ name }) => name);
    if (inInitial.length > 0) {
      problems.push(
        `${description} が初期 graph に入っている（目印 "${marker}"）: ${inInitial.join(", ")}`,
      );
    } else if (!allSources.some(({ source }) => source.includes(marker))) {
      problems.push(
        `${description} の目印 "${marker}" が dist のどの chunk にも無い（目印を更新する）`,
      );
    }
  }
  return problems;
}

const lazyBudgets = [
  [/^SettingsDialog-[^/]+\.js$/, 240_000, 60_000],
  // 2026-12-15（問363）：MapPanel の gzip 上限を 100,700 B にする（これ以上は上げない）。
  [/^MapPanel-[^/]+\.js$/, 340_000, 100_700],
  [/^GalaxyCanvas-[^/]+\.js$/, 1_500_000, 420_000],
  [/^ChatPanel-[^/]+\.js$/, 240_000, 70_000],
  [/^ChroniclePanel-[^/]+\.js$/, 540_000, 175_000],
  [/^GridPanel-[^/]+\.js$/, 180_000, 55_000],
  [/^TimelinePanel-[^/]+\.js$/, 140_000, 45_000],
];

export function main() {
  const files = readdirSync(DIST_DIR);
  const html = readFileSync(path.join(DIST_ROOT, "index.html"), "utf8");
  const htmlAssets = collectHtmlEntrypointAssets(html);
  const initialJsBudget = resolveRatchetedBudget(INITIAL_JS_GRAPH_BUDGET);
  checkAssetSet(
    "initial JS graph",
    htmlAssets.js,
    initialJsBudget.rawBytes,
    initialJsBudget.gzipBytes,
  );
  const forbidden = findForbiddenInitialJs(htmlAssets.js);
  const readJs = (name) => ({
    name,
    source: readFileSync(path.join(DIST_DIR, name), "utf8"),
  });
  forbidden.push(
    ...checkForbiddenInitialMarkers(
      htmlAssets.js.map(readJs),
      files.filter((file) => file.endsWith(".js")).map(readJs),
    ),
  );
  if (forbidden.length > 0) {
    throw new Error(
      `initial JS graph contains chunks that must stay lazy:\n${forbidden.join("\n")}`,
    );
  }
  console.log(
    `[perf-budget] initial JS graph ratchet: baseline(raw=${INITIAL_JS_GRAPH_BUDGET.baseline.rawBytes}, gzip=${INITIAL_JS_GRAPH_BUDGET.baseline.gzipBytes}), allowance(raw=${INITIAL_JS_GRAPH_BUDGET.allowance.rawBytes}, gzip=${INITIAL_JS_GRAPH_BUDGET.allowance.gzipBytes}), absolute(raw=${INITIAL_JS_GRAPH_BUDGET.absoluteMax.rawBytes}, gzip=${INITIAL_JS_GRAPH_BUDGET.absoluteMax.gzipBytes})`,
  );
  const defaultFontCss = DEFAULT_FONT_CSS_PATTERNS.map((pattern) =>
    findExactlyOne(pattern, files),
  );
  const startupCss = Array.from(
    new Set([...htmlAssets.css, ...defaultFontCss]),
  );
  checkAssetSet(
    "startup CSS graph",
    startupCss,
    INITIAL_CSS_MAX_BYTES,
    INITIAL_CSS_MAX_GZIP_BYTES,
  );

  for (const [pattern, rawBudget, gzipBudget] of lazyBudgets) {
    const asset = findExactlyOne(pattern, files);
    checkAsset(asset, rawBudget, gzipBudget);
    console.log(`[perf-budget] lazy boundary within budget: ${asset}`);
  }

  const fontFiles = files.filter((file) => file.endsWith(".woff2"));
  const totalFontBytes = fontFiles.reduce(
    (total, file) => total + statSync(path.join(DIST_DIR, file)).size,
    0,
  );
  if (totalFontBytes > TOTAL_FONT_MAX_BYTES) {
    throw new Error(
      `font assets exceed distribution budget: total=${totalFontBytes} (max ${TOTAL_FONT_MAX_BYTES})`,
    );
  }

  const startupFontNames = collectFontAssetNames(
    startupCss.map((name) => readFileSync(path.join(DIST_DIR, name), "utf8")),
    fontFiles,
  );
  const startupFontBytes = Array.from(startupFontNames).reduce(
    (total, file) => total + statSync(path.join(DIST_DIR, file)).size,
    0,
  );
  if (startupFontBytes > INITIAL_FONT_MAX_BYTES) {
    throw new Error(
      `startup font assets exceed budget: total=${startupFontBytes} (max ${INITIAL_FONT_MAX_BYTES})`,
    );
  }
  console.log(
    `[perf-budget] fonts: startup=${startupFontBytes} (${startupFontNames.size} files), distribution=${totalFontBytes} (${fontFiles.length} files)`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main();
}
