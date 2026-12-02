# NIR-1 D2a 契約提案 proposal/1（draft）: MCP の呼び出しの最中は制限モードへ切り替えず、切り替えを始めたら MCP を閉じたままにし、制限モードでなければ MCP を開く（Native が MCP に状態を lock で出す）

Status: draft（行の確認の前。2026-12-02。独立点検の指摘を反映した第 2 版）。確認後はこの bytes の SHA-256 を台帳に記録し、本文は編集しない。内容を変えるときは新しい draftRef にする

| 項目 | 値 |
| ---- | -- |
| draftRef | `nir1-d2a-mcp-profile-lease-proposal/1`（K3/2R-1〔`nir1-d2a-graph-unrestricted-proposal/1`〕と同じ形：K3/2・K3/3 の連番ではなく、K3/2 の特定の行だけを改訂する別の系列） |
| contractId | `caller-profile-egress`（K3/2 `nir1-d2a-activation-proposal/2#caller-profile-egress` の、下の §3 の **5 行だけ**の改訂） |
| 置き換えるもの | K3/2（`docs/plans/nir1-d2a-activation-proposal-2-draft.md`）の ①段 1（`:292`、`:304`、Negative (4) は `:162`）、②unavailable の定義と予約の寿命（DR-DA2-4・DR-DA2-21。Negative (16) は書き換えず、MCP の Negative を**足す**）、③状態ファイルの受理条件（`:326`）、④Positive (3)（`:161`）、⑤route 区分の MCP の行（`:387`。「MCP は profile に関係なく全拒否」）。K3/2 のほかの行、K3/3、K5/3、K3/2R-1 の行は変えない（加算で並ぶ）。`:241` の要求の状態の集合は「など」付きの例示で、既に `busy` を含むので改訂しない |
| 確認の記録（方針） | contracts `82745363f`（問 62）、`d42f499b6`（問 63）、`3f4e0781b`（問 64）、`bb112e264`（問 65）。いずれも `claude/nir1-contracts` の commit で、この枝は master に merge しないので hash で引く。問 65 で「案 E で進める」「K3/2 の改訂は新しい draft を書いて行の確認を取ってから契約の実装に入る」と回答された。**この draft の行の確認は未取得** |
| 基点 | 起案時の worktree HEAD `43776b44c`（origin/master）。行番号はこの commit のもの。主張には「ファイル:行」または関数名、推測は【推測】、読みで確定できないものは【未確認】と書く |
| 草稿の材料 | `/home/grimodex/fusion-eval-data/handoff/mcp-profile-contract-design-20261202.md`（案 A〜E の比較）。この file が正本 |
| 独立点検 | Opus による read-only の点検（2026-12-02）。P1 1 件・P2 3 件・P3 多数の指摘を、この版で反映した |

## 1. 確認する内容（何を許し、何を許さないか）

確認の問いは、技術語を避けた次の 3 行にまとめる。技術の根拠は §2 以降に置く。

- **許すこと**：
  - 外部の AI からつながる MCP の呼び出しの**最中は、制限モードへ切り替える操作を受け付けず**「MCP の使用中」と断る。断られても何も変わらず、新しい確認画面からやり直せる。
  - 制限モードへの切り替えを**承認した後、切り替えの最初の段階から、アプリが動いている間は MCP は新しい呼び出しを受け付けない**（確認画面を開いている間は、今までどおり MCP は使える）。切り替えが途中で失敗して Native が状態を確認できなくなった場合も、アプリを終えるまで閉じたままにする。切り替えが**成立した後**は、状態ファイルが制限モードを示すので、アプリを終えても MCP は閉じたまま。成立しなかった切り替えでは、アプリを終えると MCP は再び開く（制限モードになっていないため）。
  - MCP も、制限モードの状態を、Native・Main と同じ規則で読む。**制限モードでないときは MCP は通常どおり開く**（今は全 tool を拒否しているが、拒否を外す。問 62）。
- **許さないこと**：MCP が制限モードを変えること（今も変えられない）、MCP の呼び出しを待つこと（待たずに断る）、新しい送信先、保存範囲の拡大、閾値の変更、制限モードの画面の公開。制限モードで MCP が閉じる旨の README・設定画面への追記もしない（問 64）。
- **条件**：行ごとに確認する（§3 の 5 行）。実装の前に、§5 の未確認の点を確かめる。問題があれば実装を止めて改めて伺う。**どの案でも残る窓を §6 に隠さず並べた**（特に「応答の送出」）。

## 2. 経緯と前提

### 2.1 経緯（確認済み。contracts の原文）

- 問 62：MCP の全拒否（#588）を外して全部開ける（A）。
- 問 63 Q2：制限モードへ切り替わる途中、実行中の呼び出し、Native が状態を確認できなくなった時の窓を「**許容しない**」。MCP を開ける前に、Native が MCP に状態を出す契約を作る。
- 問 65：案 E（lock 1 本・待たない）を選んだ。E に付く 3 点（断り理由の追加、K3/2 の改訂、脅威モデルへの lock ファイルと可用性の攻撃の追加）を進める。Main だけの unavailable は閉じない。

### 2.2 事実（読みで確かめたもの。基点 `43776b44c`）

- **MCP は別 process**で、外部 AI のクライアントが stdio で起動する。workspace の DB を rusqlite で直接開き、Electron の Main・Native の typed な経路を通らない（`src-tauri/crates/grimodex-mcp/src/lib.rs` の `run`）。
- **窓が file に出ない理由**：
  - 段 1 の予約は process の中だけの印で、**保存しない**（再起動で消える。DR-DA2-2、`da2-decisions.md:82`）。file が `restricted:true` になるのは段 4 の永続化。
  - 予約は 2 つある：①`ProfileEgressState` の `activation_reserved`（`mark_activation_reserved`。DR-DA2-4。**外れない**）、②slot の `Reserved`（`main_grant.rs` の `finish_reservation` で commit の成功のときだけ終わる。失敗では process の寿命まで残る。DR-DA2-2）。**この draft の「予約と同じ寿命」は①**。
  - 段 5 の stop barrier が待つのは Native の中の dispatch だけ（`settle_profile_egress_bounded`、`wait_for_dispatches`）。**MCP は段 3 の participant でも `active_dispatches` でもない**。保存される `inFlightStopped` は MCP を含まない。
  - Native の unavailable は process の中だけの状態で保存しない（DR-DA2-8、DR-DA2-21）。
- **予約中の 2 件目の consume**：slot が `Reserved` の間は、issue も consume も、どの id でも Busy で拒否される（`main_grant.rs` の `refuse_if_reserved`）。
- **Main は段 1 の失敗で grant を revoke する**（`electron/main/profileActivation.ts` の `if (!consumed) endConfirmation("revoked")` と finally の `revoke(previewId)`）。だから、断られたときのやり直しは新しい確認画面から（K3/2 `:143`）。
- **Native が unavailable になる／Native が閉じる経路**（`mark_unavailable`・`profile_egress_unavailable_error` の呼び手に加え、`ProfileEgressState::new` の失敗も列挙）：

| 経路 | その時の file | 段 1（予約）の後か |
|---|---|---|
| 段 4：binding 不一致・epoch 枯渇（`ActivationFailed`）、永続化の失敗（`StateFileUnwritable`） | **`restricted:false` のまま、または `restricted:true`・停止未確認**（R3、`da2-decisions.md:208`。directory の sync の失敗では後者） | 後（予約済みでないと段 4 に入れない） |
| `begin_startup_barrier`／`confirm_in_flight_stopped` の永続化の失敗、barrier の時間切れ | `restricted:true` | — （MCP は file で既に閉じる） |
| `ProfileEgressState::new` の失敗（Row 6：読めない。`state-file-unreadable`）→ Backend が作られず、Main が unavailable | Native だけの一時的な失敗（EIO、EMFILE など）なら MCP は読めて **`restricted:false` のまま** | — （Backend が無いので activation は起き得ない） |

→ 「file が `restricted:false` のまま unavailable になり、かつ activation の予約が無い」経路は、**Native が file を一時的に読めない Row 6 だけ**。そのとき Backend が無いので activation は起きず、file が真実なので安全への影響は小さい（§6）。それ以外の「file が `restricted:false` のまま」の経路は、すべて段 1 の後【未確認：grep による列挙。全件の保証はない】。
- **既存の先例**：`grimodex-db` の `workspace_lease.rs` は、std の `File::try_lock_shared` などで、workspace の file lease（shared＝通常の open、exclusive＝migration／restore）を持つ。MCP は `grimodex-db` に依存済み。ただし `open_lock_file` は `create_dir_all`・read+write+create で開くため、この draft の lock の開き方（§3.7）とは違う。共有できるのは lock の名前と `try_lock` の薄い包みまで。
- **userData の保護**（`electron/main/profileDataGuard.ts`）は名前の一覧ではなく**ディレクトリ全体**（device と inode の identity）。userData 直下の新しい file は自動で保護に入る。
- **K3/2 の route 区分の MCP の行**（`:387`）は、MCP の server が profile に関係なく全 tool を拒否すると確認している。拒否を外す（問 62）には、この行の改訂が要る（§3.5）。

### 2.3 案の比較（問 65 Q1 で利用者が案 E を選んだ）

| 案 | 中身 | 途中 | 実行中 | unavailable | K3/2 の改訂 |
|---|---|---|---|---|---|
| A | state file を v3 にし `activating`・`unavailable` を保存 | 閉じる | 読み取りだけ捨てられる。書き込みは残る | 永続化の失敗が理由のとき残る | 大（「予約は保存しない」を変える） |
| B | lock 1 本。Native が段 5 で排他を待つ | **閉じない** | 閉じる | 段 4 の失敗で残る | 中 |
| C | lock 2 本。段 5・起動時の drain で待つ | 閉じる | 閉じる | 閉じる | **大**（段 5・起動時・`inFlightStopped` の意味） |
| D | Native と MCP の間の IPC | 閉じる | 閉じる | 閉じる | 大（アプリを閉じると MCP が使えなくなる） |
| **E（選択）** | **lock 1 本・待たない**。段 1 で排他を `try_lock` し、取れなければ断る | **閉じる** | **閉じる**（ただし応答の送出の窓が残る。§6） | **閉じる** | **小（この draft の 5 行）** |

E の代償：MCP の呼び出しの最中に activation を始めると断られる（やり直しは新しい確認画面から）。activation は初回だけの操作で、MCP の呼び出しは通常 ms で終わるので、衝突は稀。

## 3. 契約の改訂（K3/2 の 5 行）

lock file は 1 本：`<userData>/.grimodex-profile.lock`（`profile-egress.json`・`license.json` と同じ userData）。

### 3.1 行 1：段 1（K3/2 `:292`、`:304`、Negative (4)）

- **現行**：段 1 は grant を消費し activation の予約を作る。失敗（期限切れ、sender の destroyed、window の close、binding の不一致）では、何も閉じておらず、profile と process を変えず、unavailable にしない。
- **この draft**：段 1 の手順を次の順にする。**順序が契約の一部**：
  1. **既存の拒否を先に**：slot が `Reserved` なら、lock に触れず、既存の Busy で断る（`refuse_if_reserved`）。lifecycle・profile の既存の検査も、今までどおり。
  2. **lock を `try_lock`（排他）する。この呼び出しが新しく開いた handle で行う**（Native も呼び出しごとに開く。同じ handle の使い回しをしない）。取れなければ、activation を新しい理由（仮：「MCP の使用中」）で断る。**何も閉じず、unavailable にしない**。
  3. grant を消費する。**拒否されたら、この呼び出しが新しく取った handle だけを閉じて離す**（何も変えない）。
  4. 消費が成功したら、その handle を `ProfileEgressState` に渡して保持する（§3.2）。
- 失敗の**原因が 1 つ増える**だけで、「失敗では何も変えない」の性質は変わらない。やり直しは新しい確認画面から（Main は段 1 の失敗で grant を revoke する。§2.2）。
- 断りの理由：Native の段 1 の拒否の閉じた集合（`ActivationRefusal`）に新しい値を足す。既存の `MAIN_GRANT_BUSY` は「slot の使用中」で意味が違うので流用しない。新しい理由は**2 つ**：「MCP の使用中」（利用者に見える）、「lock を作れない」（内部）。Main から renderer へは、既存の状態（`busy`。K3/2 `:241`）に写すか、新しい状態を足すかを実装の前に決める【未確認。利用者に伺う】。**利用者向けの文言は公開時に別に確認する**（Session C-1。この draft の範囲外）。

### 3.2 行 2：unavailable の定義と予約の寿命（Negative (16)、DR-DA2-21、DR-DA2-4）

- **現行**：予約の印（`activation_reserved`）は段 1 の消費と同じ同期の呼び出しの中で付け、外さない（成功すれば restricted、失敗しても fail-closed の側）。予約は保存しない。unavailable になっても、汎用 DB の `begin_dispatch` は Native では開いたまま（Main が拒否する。DR-DA2-17・21）。
- **この draft**：段 1 で保持した lock の handle を、`activation_reserved` と**同じ構造（`ProfileEgressState`）が持ち、同じ寿命で持ち続ける**（外さない）。process の終了で OS が解放する。**保存しない**。slot の `Reserved`（commit の成功で終わる）とは寿命が違い、lock は commit の成功の後も process の寿命まで保持してよい（その後は file が `restricted:true`・`inFlightStopped:true` で MCP は閉じる）。
  - 段 2〜7 のどの失敗でも、Native が unavailable になっても、保持が続く（予約は失敗では終わらないので）。
  - 保持が続く間、MCP は閉じる。アプリを終えると解放され、**成立しなかった切り替えでは MCP が再び開く**（file が `restricted:false` のままで、制限モードになっていないため）。
- これで、MCP は「切り替わる途中」「実行中」「Native の unavailable」の 3 つの窓で閉じる（§3.7）。ただし**応答の送出の窓が残る**（§6）。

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

- **読む順**：版と profileId の検査を `restricted` より先に行う（壊れた file に `restricted:false` があっても開かない）。
- **一つの規則を保つこと**：状態ファイルを解釈する型（`PersistedProfileEgress`）は `grimodex-node` にしか無く、MCP は読み取りの純関数を別に持つ（準備 PR ①で入れる）。複製すると規則がずれうるので、**表の各行を Native と MCP の両方で同じ fixture file から固定する**（既存の T12 と同じ形）。型を共有 crate に移すかは、この契約の実装 PR で決める【未確認】。MCP は、未知の欄の中の不正な UTF-8 を壊れた file として閉じる（Native は JSON の解析に任せる。安全側の非対称）。
- **Negative に加える（起きてはならないこと）**：表の各状態（state file の状態）で、Native が restricted と読むのに MCP が開く。Native が unrestricted と読むのに、lock を保持していないのに MCP が閉じる。lock を保持している間（activation の途中）は、MCP が閉じるのが正しく、この Negative の対象外。
- この「組合せが無い」は、**file の状態**についての性質。Main だけが unavailable にする経路、Native だけの一時的な読み取りの失敗は対象外（§6）。

### 3.4 行 4：Positive (3)（K3/2 `:161`）

- **現行**：activation は、明示操作 → Main の dialog → grant の発行 → 段 1 の消費 → 段 2〜7 の順で一度だけ成立し、in-flight の stream と非 stream の旧 AI 要求があっても上限の内で完了する。
- **この draft**：「上限の内で完了する」性質は変えない。**前提が 1 つ増える**：MCP の呼び出しの最中（lock を shared で持つ者がいる間）に始めた activation は、段 1 で断られ、完了しない（正常な動作）。断られた activation は何も変えず、新しい確認画面からやり直せる。

### 3.5 行 5：route 区分の MCP の行（K3/2 `:387`）

- **現行**：MCP の server（別 process）は profile に関係なく tool の呼出しをすべて拒否する。閉じる場所は Main の gate と MCP server 自身。試験：tool の呼出しが拒否される。
- **この draft**：MCP は、**制限モード（restricted）のとき、または状態を確認できないとき（§3.3 の表で「閉じる」の行、lock を取れないとき）、全 tool の呼出しを拒否する。そうでなければ通常どおり呼出しを処理する**（問 62）。閉じる場所は MCP server 自身（state file と lock。§3.3、§3.7）。試験：router を通して、閉じる状態で全 tool が拒否され、開く状態で各 tool が（hidden を混ぜた seed でも）hidden を漏らさず動く。
- この行の改訂は、**拒否を外す PR ③が merge された時点で事実になる**。それまでは現行の記述が事実。行の確認は、契約の確認とあわせてここで取る（確認を 2 回に分けない）。

### 3.6 変えないもの

- **段 5 の stop barrier、起動時の barrier、`inFlightStopped` の意味**。**30,000 ms の待ちの上限（DR-DA2-5）と、その定数**。E は待たないので、待ちを新設しない。
- 状態ファイルの受理条件の**表の中身**と、`STATE_VERSION`・file の形。
- 段 2・3・6・7、非 stream の旧 AI 要求の取消。起動時の gate の「drain の対象は 0 件のはず」の前提（Native の中の dispatch の話で、MCP は数えない。E は起動時の barrier を変えない）。
- Negative (4) の「MCP は profile を変えない」（MCP は lock を shared で持つだけで、activation の入口を持たない）。Negative (16) の本文（Native と Main の組合せ）。
- K3/2・K3/3・K5/3・K3/2R-1 の、上の 5 行以外の行。

### 3.7 lock の仕様と、3 つの窓がどう閉じるか

- **MCP の呼び出しごと**：①lock を開いて `try_lock_shared`。取れなければ閉じる。②state file を読んで判定（§3.3 の表）。閉じるなら解放して拒否。③handler を実行。④解放。
- **lock file の作り方（fail closed）**：
  - **Native はアプリの起動時に lock file を作る**（無ければ。アプリが動いている間は常に存在する）。
  - MCP は、既にあれば**読み取りで開く**。無ければ作る。**無くて作れないときは閉じる**（lock を持たない呼び出しを認めない。認めると「排他が取れた＝実行中の呼び出しが 0」が崩れる）。既にあるのに開けないときも閉じる。
  - 代償：Native が起動しておらず、userData が書き込み不可の環境（sandbox など）では、MCP は閉じたままになる（連携が止まる）。通常のユーザー権限では書けるので稀【推測】。
- **不変条件**：lock file は**作るだけ**（置き換え・削除・truncate をしない）。MCP も Native も**呼び出しごとに開き直す**（同じ handle の使い回しは、1 件の解放で他の実行中の lock も外れ、「実行中 0」の証拠が崩れる）。試験で固定する。
- **応答の送出まで保持する（目標）**：handler が返ってから応答が client に出るまでの間も、lock を持ち続ける。lock の解放を handler の戻りにすると、解放から送出までの間に Native が段 1 を通り、段 1 の前に読んだ平文が段 1 の後に client へ出る。K3/2 は Main について「完了が段 2 の後なら平文の結果を返さない」（`:299`）としており、MCP も揃えたい。**rmcp の仕組みで可能かは未確認**。確認できない場合は §6 の残る窓として扱う。
- **3 つの窓**：

| 窓 | 閉じ方 | 閉じる時刻 |
|---|---|---|
| 切り替わる途中 | lock の保持後、新しい MCP の呼び出しは①で閉じる | 段 1 の成功と同時（`activation_reserved` を付けるのと同じ時刻） |
| 実行中の呼び出し | 排他が取れた＝shared の保持者が 0。取れなければ activation を断る | 段 1 の成功の時点（activation 経由。応答の送出は §6） |
| Native の unavailable | 保持（段 1 の後の全経路） | 段 1 から |

### 3.8 受入れ（追加。Positive は起きるべきこと、Negative は起きてはならないこと）

- **Positive**：
  - (a) MCP の呼び出しがない状態で activation が成立し、その後 MCP の新しい呼び出しが閉じる。段 1 から段 5 の途中でも、新しい呼び出しは閉じる。
  - (b) MCP の呼び出しの最中の activation は「MCP の使用中」で断られ、profile も state file も変わらず、unavailable にならない。呼び出しが終わった後に、新しい確認画面から activation が成立する。
  - (c) 段 1 で lock が取れた後に grant の消費が拒否された場合、その呼び出しが取った lock が離れ、MCP が開いたままになる。
  - (d) 制限モードでないとき、MCP は通常どおり開く（拒否を外した後。問 62）。
- **Negative**：
  - (e) 段 1 の成功の後、段 4 の失敗・Main の段 2・3 の失敗・Native の unavailable のどれでも、lock が離れて MCP が開く、ことが起きない。
  - (f) slot が予約中に 2 件目の consume が来ても、予約中の lock が離れない。2 件目は既存の Busy で断られ、「MCP の使用中」にならない。
  - (g) §3.3 の表の各状態で、Native が restricted と読むのに MCP が開く、ことが起きない。
  - (h) lock を作れない・開けないとき、MCP が lock なしで呼び出しを実行する、ことが起きない（閉じる）。
  - (i) lock を作れないとき、activation が何かを閉じる、ことが起きない（断られるだけ）。
  - (j) MCP が呼び出しごとに lock を開き直さず、1 件の解放で他の実行中の lock が外れる、ことが起きない。
- 試験：Native（`grimodex-node`）、MCP（router 経由）、**実 process 2 つ**（sidecar の実 binary を子 process として動かす）。同じ process で呼び出しが重なったとき shared が 2 つ持てること。lock の挙動は Unix と Windows で違うので、**merge 前に mac／Win で走ることを条件にする**（PR の ci.yml は一部の mac／Win を省くので、hosted の canonical-ci を使う）。

### 3.9 実装の PR の範囲

- この draft の確認の後に実装する PR（準備 PR ① とは別。拒否を外す PR ③の前）：共有 crate の lock の名前と `try_lock` の包み、Native の起動時の lock 作成と段 1、MCP の呼び出しの包み、Main・renderer への断りの理由の写し、CLI の引数と main の設定 JSON への場所の明示（問 63 Q1）、K3/2 の改訂の記録（新しい draftRef・台帳、`da2-decisions.md` の追補）。
- **拒否を外す PR ③は、この契約の実装が merge された後**。契約の前に開けると、利用者が「許容しない」とした窓が開く。

## 4. 行の確認の問い（短く。利用者向け）

1. **段 1**：制限モードへ切り替えるとき、MCP の呼び出しの最中なら「MCP の使用中」と断り、何も変えない（やり直しは新しい確認画面から）。
2. **切り替えを始めたら MCP を閉じたまま**：承認した後、切り替えの最初の段階から、アプリが動いている間は MCP は新しい呼び出しを受け付けない（切り替えが失敗して状態が確認できなくなっても）。成立しなかった切り替えは、アプリを終えると MCP が再び開く。
3. **MCP も同じ規則で状態を読む**：制限モードのとき、状態が読めないときは閉じる。
4. **正常な動作が増える**：MCP の呼び出しの最中に始めた切り替えは完了せず、断られる。
5. **MCP は制限モードでなければ開く**：今は全 tool を拒否しているが、制限モードでなければ通常どおり動かす。

## 5. 実装前の確認事項（【未確認】のまとめ）

1. **rmcp** で、handler が返ってから応答が client に出るまでの間、lock を保持できるか（§3.7）。できなければ §6 の窓として残す。
2. 段 1 の中で lock を取る位置（lifecycle revision・status の取得、binding の照合との前後。§3.1 の順序の不変条件を満たす形）。
3. Main から renderer へ、「MCP の使用中」を既存の `busy` に写すか、新しい状態を足すか。
4. 状態ファイルを解釈する型を共有 crate へ移すか、複製（fixture で固定）に留めるか。
5. 旧 sidecar（v2.0.10）が更新後も動き続けるか（§6）。
6. unavailable の経路の列挙（Native・Main）は grep による。全件の保証はない。
7. NFS など network FS、Windows の lock の解放の遅れ（§6）。

## 6. 未確認・残るもの（隠さず並べる。どの案でも残る）

- **応答の送出**：lock を handler の戻りで離すと、段 1 の前に読んだ平文が、段 1・段 2 の後に client へ出ることがある（応答の送出は通常 ms）。K3/2 の Main の原則（完了が段 2 の後なら平文の結果を返さない）との差。rmcp が許せば応答の送出まで lock を保持して閉じる（§3.7）。許さなければ、「activation より前に始まった操作」の残余として明記する。
- **契約を知らない旧 sidecar**：v2.0.10 の process は lock を取らない。更新後も外部のクライアントが再起動せず旧 process が動き続けるかは【未確認】。ただし Restricted に入る画面は今閉じている（`PROFILE_ACTIVATION_UI_ENABLED=false`）ので、PUB-G の前は到達しない。PUB-G の時にクライアントの再起動の案内が要る（文言は C-1）。
- **Main だけの unavailable と、Native だけの一時的な読み取りの失敗**：Native が状態を確認できているのに Main が AI を止める起動時の経路（status 不正・backend 無し・method 欠落。問 65 Q3 で「閉じない」）と、Native が file を一時的に読めない（Row 6。EIO、EMFILE など）のに MCP は読めて開く場合。K3/2 Negative (16) の「無い」組合せは file の状態についての性質で、これらは対象外。Backend が無いので activation は起きず、file が真実で、安全への影響は小さい。PR 本文に残る点として書く。今は制限モードへ入る画面が閉じているので到達しない。
- **段 1 を通らずに restricted になる経路**：状態ファイルの表の「JSON として壊れている…」の行を Native が新しい restricted として読み、起動時の barrier が書き直す。file が壊れる前に判定を通った MCP の呼び出しが残りうる（外因による、ごく短い窓）。「実行中は 0」が言えるのは activation 経由だけ。
- **Native が未起動で userData が書き込み不可**：MCP は lock を作れず閉じたままになる（§3.7。連携が止まる環境）。
- **userData がネットワーク上のとき**：lock が効かないことがある（`workspace_lease` と同じ前提）。NFS では flock が fcntl の lock で代替されうり、1 本の close で process の全 lock が外れるため、「呼び出しごとに開き直す」前提も崩れる。`try_lock` は Main の JS thread で同期に呼ばれるので、network FS では止まりうる。導出した path が外れると lock も別のディレクトリを見る（本体 Q1 と同じ倒れ方）。
- **Windows**：handle を閉じた後の lock の解放が遅れうる。その間は、断る理由を誤りうる（「MCP の使用中」）。
- **同じ OS ユーザーの別 process が lock を取る・消す**、設定 JSON を書き換えられる者：範囲外（問 64）。
- **可用性**：外部の AI が呼び出しを重ねると、activation が断られ続けうる（安全は損なわない。利用者は MCP の接続を切れば通せる）。停止した sidecar が shared を離さない場合も同じ（待たないので Native は unavailable にならない）。

## 確認文（確認の後に記録する）

確認は contractId ごとに次の 1 文で行う（`nir1-l6-l9-execution-plan.md` の「Confirmation protocol」）。行ごとの確認（§4 の 5 つ）の回答の後に、この文で締める。

- I confirm draftRef nir1-d2a-mcp-profile-lease-proposal/1 for contractId caller-profile-egress.

## 確認後の記録

（確認の後に、確認の記録の hash、この bytes の SHA-256、台帳の行〔K3/2R-2 の形〕を追記する。本文は編集しない。）
