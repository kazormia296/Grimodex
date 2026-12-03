# 外部マウントのネットワーク共有：制限つき profile での扱いの起案（read-only の裏取りと案）

起案日：2026-12-03（Pub-G Gap。制限つき profile〔DA-2〕の担当として統合から受領）。**この文書は起案だけで、製品のコード・区分・契約は変えない。** 新しい契約・区分の変更・保存範囲の拡大が入る案は、実装でなく「利用者に伺う点」として切り出す（6 節）。

**利用者の回答（問 79、2026-12-03 15:39、contracts `b4f6a52c1`）を 6 節に反映した：案 A で進める（制限中だけネットワークの場所の root を拒む）。実機は未確認として開示し、Windows の実機の確認は待たない。macOS と未知の `fuse.*` は残る限界として開示し、別に判断する。実装は MCP の ③c の後。**

出所：クラウドの Codex による外向きの経路の棚卸し（optimistic-chatelet 経由）。利用者の決定は「統合に伝えて、制限つき profile の担当に渡す。こちらでは直さない」。Codex がコードを読んで経路を追った段階で、裏取りはされていなかった。

## 1. 結論（裏取りの結果）

- **実在する（コードの経路は確認した）**：`external_mount_register` の root の検査（`rejectUnsafeMountPath`）は、絶対 path・`..`・システムの directory だけを見て、**ネットワーク共有・マウント済みの remote FS を判定しない**。Windows の UNC（`\\host\share\dir`）は、この検査をそのまま通る（`path.win32.isAbsolute` が真、`..` の区間なし、システムの directory の判定は環境変数の `SystemRoot`／`ProgramFiles` だけ）。
- **制限つき profile でも止まらない**：`external_mount_*` は `INTERNAL_COMMANDS` に載る（`profileEgress.ts:356` の集合の中、438〜443 行）。制限中の追加の検査は、E-3（対象の拡張子を `.md` に限る）と SF-1（profile data directory に重ならない）だけ。root の**選択は renderer のまま**（Main が dialog の選択を記憶する E-2 は実装されていない）。
- **確かめていないこと（推測を事実と分ける）**：(a) Windows で UNC・マップしたネットワーク drive の root に実際に書き込めること（この環境は Linux。Windows 機・SMB の相手が無い）。(b) Linux・macOS で、利用者が**先に** mount した共有（NFS・SMB・sshfs・GVfs など）の下の root に書けること（この環境に network FS の mount が無く、再現していない。コードに FS の種類の判定が無いことは確実）。(c) Windows の `realpath` がマップしたネットワーク drive を UNC に解決するか。

## 2. 経路（コードの位置。origin/master `f655ffbcd`）

1. 登録：`electron/main/externalMount.ts:180` `rejectUnsafeMountPath(mountPath)` → `:181-` `stat(...).isDirectory()` → `:187` `profileDataGuard.assertNoOverlap`（SF-1）→ `scanRoot`（`.md` を全部読んで renderer に返す）→ registry へ登録、watcher 開始。**制限中かどうかは、登録では見ない。**
2. root の検査の中身：`electron/main/externalMountFs.ts:159-188`（絶対 path 必須、`..` の区間を拒否、最も近い既存の祖先を `realpath` して `isSystemDirectory` を確認）。`isSystemDirectory`（同 121 行）は Linux・macOS が固定の一覧（`/bin`・`/etc`・`/usr`…）、Windows が `SystemRoot`・`ProgramFiles`・`ProgramFiles(x86)` の配下だけ。**どの OS も、FS の種類・UNC・ネットワーク drive の判定は無い。**
3. 読み書き：`readFile`／`writeFile`／`fileMtime`（`externalMount.ts:210` 以降）は、`resolveUnderRoot`（root の下の**既存**のファイルに限る。`..` と root の外への escape を拒否）→ `assertFileReachable`（`:274`。制限中は `.md` だけ通す〔E-3〕、profile data directory の中は拒否〔SF-1〕）→ 読み／`atomicWriteText`（既存のファイルの全置換）。
4. 経路の分類：`profileEgress.ts` の `INTERNAL_COMMANDS` に `external_mount_register`・`_unregister`・`_scan`・`_read_file`・`_write_file`・`_file_mtime`。通知の channel（`external-mount://file-*`）も同じ。
5. 設計上の位置づけ（既存の判断）：`docs/plans/nir1-d2a-activation-proposal-2-draft.md` の行 E。**E-1**「mount は、OS や同期 software が外へ送りうる書出し先であり…本体が外へ送る経路には数えず、OS 上の書込みとして扱う」、**E-3**（制限中は `.md` に限る。実装済み）。E-2（制限中は root の登録を利用者が dialog で選んだ path に限り、Main が記憶する）は選ばれていない。E-1 の残余は「root を renderer が利用者の操作なしに選べる」と開示されている。

## 3. 何が新しい問題か（E-1 の想定との差）

E-1 の「外へ送る」主体は **OS や同期 software**（Dropbox・iCloud・OneDrive など、利用者が置いたフォルダを OS 側の process が外へ送る）で、書出し先は**利用者の選んだ手元の folder**。ネットワーク共有（特に Windows の UNC）では、次の 2 点が違う。

- **本体の process（Electron main）が、renderer の選んだ相手へ直接、内容を送る**。OS の同期 software を介さず、書出し先のホスト（SMB・WebDAV の相手）を **乗っ取られた renderer が、利用者の操作なしに選べる**（E-2 が無いため）。E-3 は `.md` に限るが、`.md` の本文が作品の内容そのもの。書き込みは**既存のファイルの全置換**なので、攻撃者が用意した相手側に `.md` が先にあれば成立する。
- **読み側で、認証情報が出る**：Windows は UNC への接続で自動的に NTLM 認証を試みる（NTLMv2 の応答が相手に渡る。一般に知られた挙動で、この環境では未確認）。登録の `stat`・`scanRoot` が接続を起こす。

制限つき profile の約束（本体が内容を端末の外へ出さない）に対して、この経路は「内部」扱いのまま外へ出せる。**ただし前提**は乗っ取られた renderer（脅威モデルの範囲内。PIO-1・SF-1・E-3 が前提にしている相手）。

## 4. 脅威モデル

- **守るもの**：(1) 制限つき profile の約束：本体の process が、利用者の作品の内容（file 名と本文）を端末の外へ出さない。(2) 利用者の認証情報（Windows の NTLM 応答。UNC への自動認証）。
- **信頼しない相手**：乗っ取られた renderer（prompt injection・XSS で JS を攻撃者が操る）。攻撃者の管理するネットワーク上のサーバ（SMB・WebDAV）。
- **防ぐ攻撃**：制限中に、renderer が (a) UNC・ネットワーク共有の root を登録し、既存の `.md` を全置換して作品の内容を外へ出す（書出し）、(b) UNC の root を登録して認証情報を相手に渡す（NTLM）、(c) 登録の後で root の下の directory が network FS の mount に差し替えられる、または制限が始まる前に登録された root（制限の遷移をまたぐ）。
- **範囲外**：利用者が dialog で選んだ手元の folder を OS の同期 software が外へ送ること（E-1 の残余）。同じ OS ユーザーの別 process（file を直接書ける）。制限中でない（unrestricted の）利用者が NAS・共有の vault を使うこと（変えない）。OS・network 機器・相手側の安全性。
- **必須の防御（案 A の場合）**：root の**判定は登録のときだけでなく呼び出しごと**に、解決した実体の path で行う（制限の遷移をまたぐ登録済みの root と、mount の差し替えを閉じる）。**判定できないときは拒否する（fail closed）**。拒否は、path・内容を含まない typed な理由で返す（SF-1 の拒否と同じ形）。

## 5. 案

| 案 | 中身 | 変わること | 評価 |
|---|---|---|---|
| **A（採用。問 79）** | **制限中だけ**、network の場所の root の登録・読み・書き・mtime・scan を拒む。unrestricted は変えない | 制限中に、NAS・共有の上の vault が使えなくなる（制限中は読み書きできない）。制限モードへ入る画面は今閉じている（問 67 時点）ので、公開された利用者の挙動は変わらない | E-3 と同じ「制限中だけ閉じる」型。区分は `internal` のまま、保存先・送信先を増やさず、閉じる側だけ。必須の防御を満たせる |
| B（不採用。問 79） | 常に（unrestricted でも）network の場所の root を拒む | NAS・共有を vault にしている利用者の機能が失われる | 製品の機能の縮小。利用者に伺う |
| C（不採用。問 79） | 変えず、E-1 の残余の開示に「ネットワーク共有（UNC）への直接の書出し・NTLM の認証」を足す | なし | 残余が広がる。E-1 の理由（外へ送るのは OS 側）と合わない |

### 案 A の判定の作り（OS ごと。実装は確認の後）

- **Windows**：root と呼出しごとの最終 path の `realpath.native` の結果が `\\` で始まる（UNC・`\\?\UNC\…`・`\\.\`・`\\?\`）なら拒否。マップしたネットワーク drive は、native の `realpath` が UNC に解決するかを**実装の前に Windows 機で確かめる**（上の (c)。解決しなければ、drive の種類〔`GetDriveType`〕を見る N-API の追加が要り、新しい経路になる）。純粋な文字列の判定は、Linux の CI でも `path.win32` の意味で試験できる。
- **Linux**：`/proc/self/mountinfo` の、最長一致する mount point の fstype が network 系（`nfs`・`nfs4`・`cifs`・`smb3`・`smbfs`・`ncpfs`・`9p`・`ceph`・`glusterfs`・`afs`・`fuse.sshfs`・`fuse.davfs`・`davfs` ほか）なら拒否。読めない・解釈できないときは拒否（fail closed）。純 Node で読める（subprocess は要らない）。`fuse.*` は手元の FUSE（`ntfs-3g`・暗号化 FS など）と区別が要るので、network 系を名前で列挙し、未知の `fuse.*` は、残る限界として開示して別に判断する（6 節。問 79）。
- **macOS**：FS の種類（`nfs`・`smbfs`・`afpfs`・`webdav`）を得るには `statfs`（`f_fstypename`）が要り、Node の標準には無い。N-API の追加か `mount` の出力の解析（subprocess。PRECHECK-001 の対象）が要る。**この起案では macOS を「残余として開示」に置き、実装は別の判断**（案 A の最小は Windows と Linux）。
- **試験の方針**：FS の種類・path の判定を、注入できる関数（resolver）にして、実際の network なしで、UNC・各 fstype・判定不能・制限の遷移をまたぐ登録済みの root・mount の差し替えを試験する。resolver を外す mutation で試験が落ちることを確かめる。実機の SMB・NFS での確認は別（Windows 機が要る）。

## 6. 利用者の回答（問 79）と、実装の前に残る点

利用者の回答（2026-12-03 15:39、統合の確認の問 79。記録は contracts `b4f6a52c1`、原文）：

1. 対処：「制限中だけネットワークの場所を拒む (推奨)」＝**案 A**。案 B（常に拒む）は採らない。
2. 実機の確認と macOS：「コードの経路だけで進め、実機は未確認として開示 (推奨)」。

**決まったこと**

- 案 A：制限中は、ネットワークの場所を root にする登録・読み・書き・更新時刻・走査を拒む。呼び出しごとに実体で判定し、判定できない時は拒む。制限していない時は今のまま。閉じる側だけの変更で、新しい契約・区分の変更にならない見込み。
- 実機は**未確認として開示**する。Windows の UNC・マップしたドライブの root が実際に登録・書込みできるか、native の `realpath` の結果（1 の (a)・(c)）は、実装の前には待たず、**制限モードの公開前の確認項目**に入れる。拒む側（閉じる側）の実装なので、実機が無くても安全側に倒れる。
- 最初の実装は **Linux と Windows** を対象にする。**macOS と未知の `fuse.*` は「残る限界」として開示**し、別に判断する。
- 確認の範囲外（回答に含まれない）：実装の着手（統合の指示：MCP の ③c の後）、新しい契約・区分の変更・保存範囲の拡大が出た場合の確認、制限モードの公開、版の作成と公開。

**実装の前に残る点**（利用者に伺うのでなく、実装の PR で決めて記録する技術判断。範囲を超える変更が要るなら、実装の前に伺う）

- Linux の `fuse.*`：`/proc/self/mountinfo` を**読めた上で**network 系の名前（`fuse.sshfs`・`fuse.davfs` ほか）に当たらない `fuse.*` は、既定では許可し、残る限界として開示する案（回答の「別に判断」の範囲）。読めない・解釈できないときは、案 A のとおり拒む（fail closed）。
- macOS：判定の追加の仕組み（N-API または subprocess。subprocess は GDX-PRECHECK-001 の対象）は、この実装に含めない。
- 判定は、登録のときだけでなく**呼び出しごと**に、解決した実体の path で行う（制限の遷移をまたぐ登録済みの root と、mount の差し替えを閉じる。4 節）。試験は、FS の種類・path の判定を注入できる関数にして、実際の network なしで行う（5 節）。
- 制限モードへ入る画面は今閉じている（問 67 時点）ので、公開された利用者の挙動はこの変更では変わらない。

## 7. 起案者の読みと、確認済みの事実の区別

- 確認済み（コードの読み）：2 の 1〜4、`path.win32.isAbsolute("\\\\host\\share\\dir")` が真。
- 起案者の読み（未確認）：UNC への書出しが実際に届くこと、NTLM の応答が出ること、案 A の効果、macOS の扱い。
- 確認（問 79）は済み。実装は MCP の ③c の後で、別の PR。この文書の PR は docs だけ。
