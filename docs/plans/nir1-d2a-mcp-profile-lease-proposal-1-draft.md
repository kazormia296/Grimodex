# NIR-1 D2a 契約提案 proposal/1（draft）: MCP の呼び出しの最中は制限モードへ切り替えず、切り替えを始めたら MCP を閉じたままにする（Native が MCP に状態を lock で出す）

Status: draft（行の確認の前。2026-12-02）。確認後はこの bytes の SHA-256 を台帳に記録し、本文は編集しない。内容を変えるときは新しい draftRef にする

| 項目 | 値 |
| ---- | -- |
| draftRef | `nir1-d2a-mcp-profile-lease-proposal/1`（K3/2R-1〔`nir1-d2a-graph-unrestricted-proposal/1`〕と同じ形：K3/2・K3/3 の連番ではなく、K3/2 の特定の行だけを改訂する別の系列） |
| contractId | `caller-profile-egress`（K3/2 `nir1-d2a-activation-proposal/2#caller-profile-egress` の、下の §3 の **4 行だけ**の改訂） |
| 置き換えるもの | K3/2 の ①段 1（`docs/plans/nir1-d2a-activation-proposal-2-draft.md:292`、`:304`、Negative (4) は `:162`）、②unavailable の定義と予約の寿命（Negative (16) は `:162`。DR-DA2-4・DR-DA2-21、`docs/plans/nir1-lane-decisions/da2-decisions.md`）、③状態ファイルの受理条件（`:326`）、④Positive (3)（`:161`）。K3/2 のほかの行、K3/3、K5/3、K3/2R-1 の行は変えない（加算で並ぶ） |
| 確認の記録（方針） | contracts `82745363f`（問 62）、`d42f499b6`（問 63）、`3f4e0781b`（問 64）、`bb112e264`（問 65）。いずれも `claude/nir1-contracts` の commit で、この枝は master に merge しないので hash で引く。問 65 で「案 E で進める」「K3/2 の改訂は新しい draft を書いて行の確認を取ってから契約の実装に入る」と回答された。**この draft の行の確認は未取得** |
| 基点 | 起案時の worktree HEAD `43776b44c`（origin/master）。行番号はこの commit のもの。read-only で、build・test は行っていない。主張には「ファイル:行」または関数名、推測は【推測】、読みで確定できないものは【未確認】と書く |
| 草稿の材料 | `/home/grimodex/fusion-eval-data/handoff/mcp-profile-contract-design-20261202.md`（案 A〜E の比較）、`mcp-reopen-design-20261202.md`。この file が正本 |

## 1. 確認する内容（何を許し、何を許さないか）

確認の問いは、技術語を避けた次の 3 行にまとめる。技術の根拠は §2 以降に置く。

- **許すこと**：外部の AI からつながる MCP の呼び出しの**最中は、制限モードへ切り替える操作を受け付けず**「MCP の使用中」と断る。断られても何も変わらず、新しい確認画面からやり直せる。切り替えを**始めた時点から、アプリが動いている間は、MCP は新しい呼び出しを受け付けない**（切り替えが途中で失敗して Native が状態を確認できなくなった場合も同じ）。MCP も、制限モードの状態を、Native・Main と同じ規則で読む。
- **許さないこと**：MCP が制限モードを変えること（今も変えられない）、MCP の呼び出しを待つこと（待たずに断る）、新しい送信先、保存範囲の拡大、閾値の変更、制限モードの画面の公開。制限モードで MCP が閉じる旨の README・設定画面への追記もしない（問 64）。
- **条件**：行ごとに確認する（§3 の 4 行）。実装の前に、§5 の未確認の点を確かめる。問題があれば実装を止めて改めて伺う。

## 2. 経緯と前提

### 2.1 経緯（確認済み。contracts の原文）

- 問 62：MCP の全拒否（#588）を外して全部開ける（A）。
- 問 63 Q2：制限モードへ切り替わる途中、実行中の呼び出し、Native が状態を確認できなくなった時の窓を「**許容しない**」。MCP を開ける前に、Native が MCP に状態を出す契約を作る。
- 問 65：案 E（lock 1 本・待たない）を選んだ。E に付く 3 点（断り理由の追加、K3/2 の 4 行の改訂、脅威モデルへの lock ファイルと可用性の攻撃の追加）を進める。Main だけの unavailable は閉じない。

### 2.2 事実（読みで確かめたもの。基点 `43776b44c`）

- **MCP は別 process**で、外部 AI のクライアントが stdio で起動する。workspace の DB を rusqlite で直接開き、Electron の Main・Native の typed な経路を通らない（`src-tauri/crates/grimodex-mcp/src/lib.rs` の `run`）。
- **窓が file に出ない理由**：
  - 段 1 の予約は process の中だけの印（`profile_activation::consume` の `mark_activation_reserved`）で、**保存しない**（K3/2 `:292`、DR-DA2-4）。file が `restricted:true` になるのは段 4 の永続化。
  - 段 5 の stop barrier が待つのは Native の中の dispatch だけ（`settle_profile_egress_bounded`、`wait_for_dispatches`）。**MCP は段 3 の participant でも `active_dispatches` でもない**。保存される `inFlightStopped` は MCP を含まない。
  - Native の unavailable は process の中だけの状態で保存しない（DR-DA2-8、DR-DA2-21）。
- **Native が unavailable になる本番の経路**（`mark_unavailable`・`profile_egress_unavailable_error` の呼び手を grep で列挙）のうち、file が `restricted:false` のままになるものは、段 4 の 3 つ（binding 不一致・epoch 枯渇・永続化の失敗）で、**すべて段 1（予約）の後**。段 1 より前にその状態になる経路は見つからなかった【未確認：grep による列挙で、全件の保証はない】。
- **既存の先例**：`grimodex-db` の `workspace_lease.rs` は、std の `File::try_lock_shared` などで、workspace の file lease（shared＝通常の open、exclusive＝migration／restore）を持つ。MCP は `grimodex-db` に依存済みで、この lease の shared を process の寿命の間持つ。
- **userData の保護**（`electron/main/profileDataGuard.ts`）は名前の一覧ではなく**ディレクトリ全体**（device と inode の identity）。userData 直下の新しい file は自動で保護に入る。

### 2.3 案の比較（問 65 Q1 で利用者が案 E を選んだ）

| 案 | 中身 | 途中 | 実行中 | unavailable | K3/2 の改訂 |
|---|---|---|---|---|---|
| A | state file を v3 にし `activating`・`unavailable` を保存 | 閉じる | 読み取りだけ捨てられる。書き込みは残る | 永続化の失敗が理由のとき残る | 大（「予約は保存しない」を変える） |
| B | lock 1 本。Native が段 5 で排他を待つ | **閉じない** | 閉じる | 段 4 の失敗で残る | 中 |
| C | lock 2 本。段 5・起動時の drain で待つ | 閉じる | 閉じる | 閉じる | **大**（段 5・起動時・`inFlightStopped` の意味） |
| D | Native と MCP の間の IPC | 閉じる | 閉じる | 閉じる | 大（アプリを閉じると MCP が使えなくなる） |
| **E（選択）** | **lock 1 本・待たない**。段 1 で排他を `try_lock` し、取れなければ断る | **閉じる** | **閉じる** | **閉じる** | **小（この draft の 4 行）** |

E の代償：MCP の呼び出しの最中に activation を始めると断られる（やり直しは新しい確認画面から。K3/2 `:143`）。activation は初回だけの操作で、MCP の呼び出しは通常 ms で終わるので、衝突は稀。

## 3. 契約の改訂（K3/2 の 4 行）

lock file は 1 本：`<userData>/.grimodex-profile.lock`（`profile-egress.json`・`license.json` と同じ userData）。実装は共有 crate（`grimodex-db` の `workspace_lease.rs` の隣）に 1 つ置き、Native と MCP が同じ実装を使う。

### 3.1 行 1：段 1（K3/2 `:292`、`:304`、Negative (4)）

- **現行**：段 1 は grant を消費し activation の予約を作る。失敗（期限切れ、sender の destroyed、window の close、binding の不一致）では、何も閉じておらず、profile と process を変えず、unavailable にしない。
- **この draft**：段 1 の最初に（**grant を消費する前に**）lock を排他で `try_lock` する（待たない）。
  - 取れなければ、activation を新しい理由（仮：「MCP の使用中」）で断る。**何も閉じず、unavailable にしない**。
  - 取れたら grant を消費する。消費が拒否されたら lock を離す（何も変えない）。
  - 消費が成功したら lock を保持する（§3.2）。
- 失敗の**原因が 1 つ増える**だけで、「失敗では何も変えない」の性質は変わらない。やり直しは新しい確認画面から（K3/2 `:143`）。
- 断りの理由は、Native の段 1 の拒否の閉じた集合（`ActivationRefusal`）と Main・renderer の閉じた union に、新しい値を足す。既存の `MAIN_GRANT_BUSY` は「slot の使用中」で意味が違うので流用しない。新しい理由は**2 つ**：「MCP の使用中」（利用者に見える）、「lock を作れない」（内部）。**利用者向けの文言は公開時に別に確認する**（Session C-1。この draft の範囲外）。

### 3.2 行 2：unavailable の定義と予約の寿命（Negative (16)、DR-DA2-21、DR-DA2-4）

- **現行**：予約の印は段 1 の消費と同じ同期の呼び出しの中で付け、外さない（成功すれば restricted、失敗しても fail-closed の側）。予約は保存しない（再起動で消える）。unavailable は admission を閉じ、復帰は process の再起動だけ。
- **この draft**：lock を、**予約の印と同じ同期の呼び出しの中で保持し、予約と同じ寿命で持ち続ける**（外さない）。process の終了で OS が解放する。**保存しない**（再起動で消える点は予約と同じ）。
  - 段 2〜7 のどの失敗でも、unavailable になっても、保持が続く。予約は commit の成功でしか終わらないので、Main の段 2・3 の失敗でも保持が続く。
  - Native が unavailable になる経路のうち file が `restricted:false` のままになるもの（§2.2）は、すべて段 1 の後なので、保持が続く。
  - 成功後も process の寿命まで保持してよい（file が `restricted:true`・`inFlightStopped:true` になり、MCP は file で閉じる）。
- これで、MCP は「切り替わる途中」「実行中」「Native の unavailable」の 3 つの窓で閉じる（§3.6）。

### 3.3 行 3：状態ファイルの受理条件（K3/2 `:326`、Negative (16)）

- **現行**：Native と Main は、状態ファイルの受理条件の表の「一つの規則」を使う。Negative (16)：表の各状態で、Native が admission を開いたまま Main が unavailable にする組合せがない。
- **この draft**：**MCP を、受理条件の第 3 の読み手に加える**。MCP は呼び出しごとに state file を**読むだけ**で、書かない。表の中身（各行の Native・Main の扱い）は変えない。MCP の扱いは次のとおり：

| 状態ファイル | MCP |
|---|---|
| ない | 開く（path が確かなときだけ） |
| `restricted:true`（schema v2 の正しい形、v1、停止の bit の欠落・食い違い） | 閉じる |
| `restricted:false`（schema v1／v2） | 開く |
| JSON として壊れている、版が不明、profileId が不正 | 閉じる |
| 読めない（権限など） | 閉じる |
| path が分からない（引数が無い、相対、親のディレクトリが無い） | 閉じる（MCP だけの行） |

- **読む順**：版と profileId の検査を `restricted` より先に行う（壊れた file に `restricted:false` があっても開かない。Native の「JSON として壊れている…」の行と同じ順）。
- **Negative に加える**：表の各状態（state file の状態）で、Native が restricted と読むのに MCP が開く、Native が unrestricted と読むのに（lock の保持が無いのに）MCP が閉じる、組合せがない。lock を保持している間（activation の途中）は、MCP は閉じる（この性質の対象外）。試験は表の各行を Native（cargo test）と MCP の両方で固定する（既存の T12 と同じ形）。
- この組合せの「無い」は、**file の状態**についての性質。Main だけが unavailable にする経路は対象外（§6）。

### 3.4 行 4：Positive (3)（K3/2 `:161`）

- **現行**：activation は、明示操作 → Main の dialog → grant の発行 → 段 1 の消費 → 段 2〜7 の順で一度だけ成立し、in-flight の stream と非 stream の旧 AI 要求があっても上限の内で完了する。
- **この draft**：「上限の内で完了する」性質は変えない。**前提が 1 つ増える**：MCP の呼び出しの最中（lock を shared で持つ者がいる間）に始めた activation は、段 1 で断られ、完了しない（正常な動作）。断られた activation は何も変えず、新しい確認画面からやり直せる。

### 3.5 変えないもの

- **段 5 の stop barrier、起動時の barrier、`inFlightStopped` の意味**。**30,000 ms の待ちの上限（DR-DA2-5）と、その定数**。E は待たないので、待ちを新設しない。
- 状態ファイルの受理条件の**表の中身**と、`STATE_VERSION`・file の形。
- 段 2・3・6・7、非 stream の旧 AI 要求の取消、起動時の gate の「drain の対象は 0 件のはず」の前提（MCP の実行中は、activation が成立する時点で 0 と保証されるため）。
- Negative (4) の「MCP は profile を変えない」（MCP は lock を shared で持つだけで、activation の入口を持たない）。
- K3/2・K3/3・K5/3・K3/2R-1 の、上の 4 行以外の行。

### 3.6 lock の仕様と、3 つの窓がどう閉じるか

- **MCP の呼び出しごと**：①lock を開いて `try_lock_shared`。取れなければ閉じる。②state file を読んで判定（§3.3 の表）。閉じるなら解放して拒否。③handler を実行。④解放。
- **不変条件**：lock file は**作るだけ**（置き換え・削除・truncate をしない）。MCP は**呼び出しごとに開き直す**（同じ handle の使い回しは、1 件の解放で他の実行中の lock も外れ、「実行中 0」の証拠が崩れる）。lock file が既にあれば MCP は読み取りで開き、無いときだけ作る。無くて作れない場合は排他の保持者がいないので続行し、既にあるのに開けない場合は閉じる。
- **3 つの窓**：

| 窓 | 閉じ方 | 閉じる時刻 |
|---|---|---|
| 切り替わる途中 | lock の保持後、新しい MCP の呼び出しは①で閉じる | 段 1 の成功と同時（license の client を restricted にする予約の印と同じ時刻） |
| 実行中の呼び出し | 排他が取れた＝shared の保持者が 0。取れなければ activation を断る | 段 1 の成功の時点（activation 経由） |
| Native の unavailable | 保持（段 1 の後の全経路） | 段 1 から |

### 3.7 受入れと負例（追加）

- Positive：
  - (a) MCP の呼び出しがない状態で activation が成立し、その後 MCP の新しい呼び出しが閉じる。
  - (b) MCP の呼び出しの最中の activation は「MCP の使用中」で断られ、profile も state file も変わらず、unavailable にならない。呼び出しが終わった後に、新しい確認画面から activation が成立する。
- Negative：
  - (c) 段 1 で lock が取れた後に grant の消費が拒否された場合、lock が離れ、MCP が開いたままになる。
  - (d) 段 1 の成功の後、段 4 の失敗・Main の段 2・3 の失敗・Native の unavailable のどれでも、lock が保持され続ける。
  - (e) §3.3 の表の各状態（state file の状態）で、MCP の判定が Native の読みと一致する（Native が restricted と読む状態では MCP が閉じ、unrestricted と読む状態では、lock の保持が無ければ MCP が開く）。lock を保持している間は対象外で、MCP は閉じる。
  - (f) lock を作れないとき、activation は断られ何も閉じない。
  - (g) MCP が呼び出しごとに lock を開き直す（1 件の解放で他の実行中の lock が外れない）。
- 試験：Native（`grimodex-node`）、MCP（router 経由）、**実 process 2 つ**（sidecar の実 binary を子 process として動かす）。lock の挙動は Unix と Windows で違うので、**merge 前に mac／Win で走ることを条件にする**（PR の ci.yml は一部の mac／Win を省くので、hosted の canonical-ci を使う）。

### 3.8 実装の PR の範囲

- この draft の確認の後に実装する PR（準備 PR ① とは別。拒否を外す PR ③の前）：共有 crate の lock、Native の段 1、MCP の呼び出しの包み、Main・renderer の閉じた union への断りの理由、CLI の引数と main の設定 JSON への場所の明示（問 63 Q1）、K3/2 の改訂の記録（台帳と `da2-decisions.md`）。
- **拒否を外す PR ③は、この契約の実装が merge された後**。契約の前に開けると、利用者が「許容しない」とした窓が開く。

## 4. 変わるものと変わらないものの要点（読み手向け）

- 変わる：段 1 の最初に lock の排他を取りに行き、取れなければ「MCP の使用中」で断る。切り替えを始めたら lock を予約と同じ寿命で持ち、MCP は閉じたままになる。MCP も制限モードの状態を同じ規則で読む。MCP の呼び出しの最中に始めた切り替えは完了しない（断られる）。
- 変わらない：切り替えの 7 段、待ちの上限（30 秒）、停止 barrier、`inFlightStopped`、状態ファイルの形と受理条件の表の中身、MCP が profile を変えられないこと、新しい送信先・保存範囲・閾値。

## 5. 実装前の確認事項（【未確認】のまとめ）

1. 段 1 で断られたとき、grant の slot を revoke するか Issued のまま残すか（やり直しは新しい確認画面から、という仕様は K3/2 `:143` で確認済み）。
2. MCP が lock file を開く細部（既にあれば読み取り、無ければ作る、書けない環境の扱い）。
3. `consume` の中で lock を取る位置（lifecycle revision・status の取得との前後）。
4. unavailable の経路の列挙（Native・Main）は grep による。全件の保証はない。
5. 旧 sidecar（v2.0.10）が更新後も動き続けるか（§6）。
6. 同じ process で呼び出しが重なったとき shared が 2 つ持てること（OS ごと）。

## 6. 未確認・残るもの（隠さず並べる。どの案でも残る）

- **契約を知らない旧 sidecar**：v2.0.10 の process は lock を取らない。更新後も外部のクライアントが再起動せず旧 process が動き続けるかは【未確認】。ただし Restricted に入る画面は今閉じている（`PROFILE_ACTIVATION_UI_ENABLED=false`）ので、PUB-G の前は到達しない。PUB-G の時にクライアントの再起動の案内が要る（文言は C-1）。
- **Main だけの unavailable**（問 65 Q3 で「閉じない」）：Native が状態を確認できているのに Main が AI を止める起動時の経路（status 不正・backend 無し・method 欠落）では、MCP は file＝Native の状態に従い、開いたままになる。K3/2 Negative (16) の「無い」組合せは file の状態についての性質で、これは対象外。PR 本文に残る点として書く。今は制限モードへ入る画面が閉じているので到達しない。
- **段 1 を通らずに restricted になる経路**：状態ファイルの表の「JSON として壊れている…」の行を Native が新しい restricted として読み、起動時の barrier が書き直す。file が壊れる前に判定を通った MCP の呼び出しが残りうる（外因による、ごく短い窓）。「実行中は 0」が言えるのは activation 経由だけ。
- **userData がネットワーク上のとき**：lock が効かないことがある（`workspace_lease` と同じ前提）。導出した path が外れると lock も別のディレクトリを見る。
- **同じ OS ユーザーの別 process が lock を取る・消す**、設定 JSON を書き換えられる者：範囲外（問 64）。
- **可用性**：外部の AI が呼び出しを重ねると、activation が断られ続けうる（安全は損なわない。利用者は MCP の接続を切れば通せる）。停止した sidecar が shared を離さない場合も同じ（待たないので Native は unavailable にならない）。

## 確認文（確認の後に記録する）

確認は contractId ごとに次の 1 文で行う（`nir1-l6-l9-execution-plan.md` の「Confirmation protocol」）。行ごとの確認（§3 の 4 行）の回答の後に、この文で締める。

- I confirm draftRef nir1-d2a-mcp-profile-lease-proposal/1 for contractId caller-profile-egress.

## 確認後の記録

（確認の後に、確認の記録の hash、この bytes の SHA-256、台帳の行〔K3/2R-2 の形〕を追記する。本文は編集しない。）
