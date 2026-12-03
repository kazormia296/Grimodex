# AI の送信とライセンスの通信で redirect を追わない — 決定の記録

2026-12-03。枝 `codex/no-redirect-ai-license`。
`docs/plans/ai-key-origin-binding-decisions.md`（PR #1354）で「範囲に入れない・挙動は未確認」としていた
redirect の件の続き。

## 何を塞ぐか

AI の送信の client はほぼ全部が `reqwest::Client::new()` で、redirect を既定のまま最大 10 回追っていた。
依存のソース（reqwest 0.13.4、tower-http 0.6.11）で確かめた事実は次のとおり。

- 別の host への redirect で落とされるのは `Authorization` などの標準の header だけ。`x-api-key`（Anthropic）は残る。
- tower-http は hop ごとに最初の header を複製し直すので、`Authorization` も 2 回目以降の hop で復活し得る。
- 307／308 では POST の本文（作者の文章、ライセンスキー）が転送先へ再送される。https から http への redirect も追う。

接続先（または途中の相手）が 3xx を返すと、API key と本文が別の場所へ送られ得た。

## 脅威モデルへの追記（利用者が確認済み。GDX-PRECHECK-001）

- 守るもの：AI の API key（全 provider）、AI へ送る本文、Polar のライセンスキー。
- 信頼しない相手：3xx を返す接続先、または途中でそれを返す相手。
- 防ぐ攻撃：redirect で key や本文を、設定した接続先とは別の場所へ送らせること。
- 必須の防御：AI の送信（チャット、stream、Responses、agent、inline、接続テスト、モデル一覧、post-effect、
  Ollama を含む全 provider）と Polar の通信（有効化・再検証・解除）は redirect を追わない。3xx は失敗にする。
  同じ origin の中の redirect も追わない。client の構築に失敗したとき、redirect を追う client へ落とさない。
- 対象にしないもの：semantic のモデルのダウンロード（配布元が redirect を使う）、updater、Mozkey、
  モデルの能力表の取得（既に `redirect: "manual"`）。Electron main に key を付ける fetch は無い。
- 受入れの条件：3xx を返す server に送ると失敗し、転送先に 1 件も届かないことを試験で示す。

## 決定

| ID      | 決定                                                                                                                                                            | 誰の判断                           |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| DR-NR-1 | AI の送信とライセンスの通信で redirect を追わない。3xx はエラー。同じ origin だけ追う案（B）は採らない                                                          | 利用者（下の表の 1）               |
| DR-NR-2 | 外部マウントの先がネットワーク共有の場合の書込み（制限つき profile）は、この枝では直さず、統合経由で制限つき profile の担当へ渡す                               | 利用者（2）                        |
| DR-NR-3 | Vivliostyle の実行 file の承認を中身の hash に結び付け、起動の直前に確かめ直す（枝 `codex/vivliostyle-binary-hash-recheck`）                                    | 利用者（3）                        |
| DR-NR-4 | 外部リンク（http／https／mailto をどの URL でも OS に渡す）は今は直さない。残る制限として記録する                                                               | 利用者（4）                        |
| DR-NR-5 | 3xx のエラー文には status だけを載せ、Location は載せない。「転送先に設定し直す」とは書かず、「送信を止めた。自分で設定した接続先なら URL を確かめる」旨にする  | 起案者（受入れレビューの指摘から） |
| DR-NR-6 | Anthropic のモデル一覧は、3xx と client の構築の失敗だけエラーを返す。それ以外の失敗は従来どおり固定の予備一覧。Ollama の補助照会・のべりすと v1 の一覧も同じ形 | 起案者（実装は Codex）             |

DR-NR-5 の理由：接続先が固定の provider（Anthropic、OpenAI、OpenRouter、Polar など）では作者が URL を直せない。
また 3xx を返したのが途中の相手なら、転送先への設定し直しを促す文は、key と本文をそこへ送らせる案内になる。

## 利用者の原文

会話記録
`~/.claude/projects/-home-grimodex-Grimodex--claude-worktrees-optimistic-chatelet-033577/540921a7-0be8-4756-8ee2-fdffc008f7f9.jsonl`。

| 尋ねた内容（923 行の assistant の message）                                                                                                                                                                                                                                  | 利用者の原文   | 行  | uuid                                   | 時刻（UTC）          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | --- | -------------------------------------- | -------------------- |
| 1：redirect を A 追わない（勧め。転送を前提にした gateway は最終の URL を設定し直す）／B 同じ origin だけ追う／C 直さない。2：外部マウントを A 統合へ／B 調査。3：Vivliostyle を A Codex へ／B しない。4：外部リンクを A 今はしない・残る制限として記録／B main の確認を足す | 「全部推奨で」 | 929 | `e39e4942-7621-46cc-9c22-8e20352b3234` | 2026-12-03T03:21:39Z |

## 残る制限（作者に見えるもの）

- 接続先が 3xx を返すと、AI の送信・接続テスト・モデル一覧が失敗する。別の場所への転送を前提にした
  gateway を使っている場合は、最終の URL を接続先に設定する必要がある。
- チャットのモデルの catalog は一覧の失敗を握るので、Anthropic が 3xx を返すと、その節が理由なしに消える
  （他の provider では元からの挙動）。設定画面の一覧はエラー文を出す。
- ライセンスの裏の再検証は、3xx を通信の失敗と同じく「次回に再試行」として扱う。猶予が切れるまで原因は画面に出ない。
- 300・304 など redirect でない 3xx も、同じ「redirect」の文で失敗する（変更の前も失敗していた）。
- 外部リンク：乗っ取られた renderer は、http／https／mailto の URL に情報を載せて OS の既定のアプリに渡せる（DR-NR-4）。
- 次の公開の説明に、1 つ目の項目を入れる。文面は公開の前に利用者に伺う。

## 実装と確認

- 実装：クラウドの Codex（commit `3463dfcf8`）。エラー文の直し（DR-NR-5）と整形は起案者。
- 起案者の確認：差分を読んだ。手元で `cargo test -p grimodex-ai -p grimodex-license -p grimodex-post-effect` 全件、
  `grimodex-ai` の `local-memory-measurement` 付き全件、`cargo +1.100.0 clippy`（3 crate、`--all-targets -D warnings`）が通った。
- 受入れレビュー：実装に関わっていない subagent が read-only で実施。P0・P1 なし。確かめた点：
  製品コードの HTTP client の構築は 6 か所で全部 `Policy::none()`／client を引数で受ける関数に redirect を追う
  client を渡す呼び手は無い／直接の `.send()` は全部 `reject_redirect` か共通の出口を通る／
  3xx 以外の応答と通信の失敗の結果は変わらない／エラー文に Location・key・本文は載らない。
- 試験の不足（レビューの指摘、未対応）：
  - 走査の試験は、最初の `#[cfg(test)] mod` で file の走査を止める。`grimodex-post-effect/src/lib.rs` は
    途中に test module があるので、先頭の 545 行しか見ていない（今は reqwest を使っていない）。
  - 走査が見るのは `Client::new` と `Client::builder()` だけ。`reqwest::get`、`ClientBuilder::new()`、
    `Client::default()` は捕まえない。
  - 経路ごとの redirect の試験が無いもの：Anthropic の stream・agent・接続テスト・post-effect、
    のべりすと legacy、のべりすと v1 の一覧、Ollama の `/api/show` と preload。共通の出口と走査で守っている。
- 未実行：実 AI への送信、ライセンスの実通信、Electron の起動、Native の release 構成の check、旧 Tauri shell の build。
