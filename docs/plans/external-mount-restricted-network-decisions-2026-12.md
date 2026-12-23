# 制限つき profile の外部マウント：ネットワークの場所を拒む実装の判断（2026-12）

起案と裏取りは [external-mount-network-share-restricted-proposal-2026-12.md](external-mount-network-share-restricted-proposal-2026-12.md)。この文書は実装の判断と信頼境界の記録（GDX-PRECHECK-001。コードを変える前に書く）。

## 利用者の確認

- **問 79**（2026-12-03、contracts `claude/nir1-contracts` の `b4f6a52c1`）：案 A（制限中だけネットワークの場所の root を拒む）。実機は未確認として開示（Windows の実機の確認は待たない）。macOS と未知の `fuse.*` は残る限界として開示して別に判断。
- **問 80**（2026-12-03 22:52、`8cbb83b33`）：**脅威モデルを「この範囲でよい」**と確認。
  - 守るもの：(1) 制限中は本体が作品の内容（file 名と本文）を端末の外へ出さない。(2) 利用者の認証情報（Windows の UNC への自動認証で相手に渡る NTLM の応答）。
  - 信頼する者：利用者、本体の Electron main と Rust の層、OS。信頼しない相手：乗っ取られた renderer、攻撃者が管理するネットワーク上のサーバ（SMB・WebDAV など）。
  - 防ぐ攻撃（制限中に renderer が）：(a) UNC やネットワーク共有の root を登録して、既存の `.md` を書き換え内容を外へ出す。(b) UNC の root を登録して認証情報を相手に渡す。(c) 登録の後で root の下がネットワーク FS の mount に差し替えられる、または制限が始まる前に登録済みの root（監視を含む）を使う。
  - 範囲外：利用者が選んだ手元の folder を OS の同期ソフトが外へ送ること、同じ OS ユーザーの別 process、制限していない時の NAS・共有の利用（変えない）、OS・ネットワーク機器・相手側の安全性、macOS と未知の `fuse.*` の判定（残る限界として開示）。
  - 必須の防御：判定は登録の時だけでなく、読み・書き・更新時刻・走査・監視の開始と通知の呼び出しごとに、解決した実体の path で行う。判定できない時は拒む。拒否は path・内容を含まない型つきの理由で返す。制限していない時の挙動は変えない。
  - 受入れ：判定を注入できる単体試験（UNC・各 fstype・判定不能・制限の遷移をまたぐ登録済み root・mount の差し替え）、判定を外す mutation で試験が落ちること、Linux と Windows の CI。Windows 実機は未確認として開示。
  - 確認の範囲：上の脅威モデルまで。実装は Electron の本体側 TS（`externalMount*.ts`・`profileEgress.ts` の周り）。renderer の新しい通信・保存範囲の拡大・区分の変更・新しい契約が出た場合は別に伺う。制限モードの公開、版の作成と公開は含まない。
- **問 535**（2026-12-22 JST、利用者の回答）：A（推奨）。Linux で共有フォルダーとして拒む種類を 3 つ足す。davfs2 でつないだ WebDAV のフォルダー（subtype の無い `fuse` で、mount 元が URL または host の形）、KDE（Dolphin）から開いた共有（`fuse.kio-fuse`）、ceph-fuse でつないだ共有（`fuse.ceph-fuse`、`fuse.ceph`）。GNOME から開いた共有（`fuse.gvfsd-fuse`）は今も拒む。

## 判断

### DR-EMN-1 判定は新しい module に置き、注入できる形にする

`electron/main/externalMountNetwork.ts` に「path がネットワークの場所か」の判定を置く。platform・`/proc/self/mountinfo` の読み・`realpath` を引数（依存）にして、実際の network なしで試験する。結果は `local`・`network`・`unknown` の 3 つで、**`network` と `unknown` は拒む**（fail closed）。

- **Windows**：path が `\\` か `//` で始まる（UNC、`\\?\`、`\\.\`）なら `network`。ドライブ文字の絶対 path（`C:\…`）は `local`。それ以外の形は `unknown`。マップしたネットワーク drive は、`realpath.native` の結果が UNC になれば `network`（そうなるかは実機で未確認。残る限界）。
- **Linux**：`/proc/self/mountinfo` の mount point が path の祖先（自身を含む）に当たる行の**どれか**の fstype が下の一覧にあれば `network`（重ね mount や、後から浅い側に被せた network の下に隠れた mount の判別はせず、拒む側に倒す）。それ以外は `local`。mountinfo が読めない・解釈できない行が 1 つでもある・一致する mount が無いときは `unknown`。一覧：`nfs`・`nfs4`・`cifs`・`smb3`・`smbfs`・`ncpfs`・`9p`・`ceph`・`glusterfs`・`lustre`・`afs`・`coda`・`davfs`・`autofs`・`gpfs`・`vboxsf`・`fuse.sshfs`・`fuse.davfs`・`fuse.davfs2`・`fuse.rclone`・`fuse.s3fs`・`fuse.gvfsd-fuse`・`fuse.glusterfs`・`fuse.curlftpfs`・`fuse.kio-fuse`・`fuse.ceph-fuse`・`fuse.ceph`。`autofs` は触れると network が mount されうるので含める。subtype の無い `fuse` は、mount 元が URL（`http(s)://`）か host の形（`host/path`・`host:port/path`・`[v6]/path`。大文字・小文字を問わない）の行だけ `network`（davfs2）。mount 元が空の行は、表全体を読めない扱いにせず、その行の種類で判定する（空の mount 元は URL・host の形に当たらない）。**それ以外の `fuse.*`・subtype の無い `fuse`・`fuseblk` は `local`**（残る限界。問 80 の範囲外）。davfs2・KDE の共有・ceph-fuse の 3 種類の追加は問 535 で承認された（「利用者の確認」）。
- **macOS とその他**：`local`（判定しない。残る限界。問 80 の範囲外）。

### DR-EMN-2 制限中（restricted または unavailable）だけ、呼び出しごとに確かめる

既存の `isProfileRestricted`（E-3 と同じ。呼び出しごとに読む）が真の間だけ効く。**偽の間は、判定を呼ばず、挙動を変えない。**

- **登録**：file system に触れる前に、**渡された文字列そのもの**を判定する（Windows の `\??\UNC\…` は `path.resolve` が drive の path に畳むため）。次に正規化した path を、**各段を判定してから `lstat` し、symlink（junction を含む）の先も判定してから辿る**（`realpath`・`stat` は network の場所へ名前を送る）。通ったら、既存の検査の後、`realpath` した実体の path で判定し、監視を始める直前にもう一度判定する（登録の途中で制限が始まった場合）。
- **読み・書き・更新時刻**：`root` と `relPath` をつないだ path を、`realpath` の前に同じ「各段を判定してから辿る」方法で判定し、解決した最終 path をもう一度判定する（root の下の directory が network の mount・symlink に差し替えられた場合を閉じる）。
- **走査**：root を判定し、歩く途中の directory と file も判定して、`network`／`unknown` の部分は読まずに飛ばす。
- **監視**：開始の前に root を判定し、通らなければ監視を始めない。通知の前に、対象の path を判定し、通らなければ通知しない。
- **拒否の応答**：`EXTERNAL_MOUNT_RESTRICTED_NETWORK` の型つきの理由。path と内容を含まない。

### DR-EMN-3 変えないもの

区分（`external_mount_*` は内部のまま）、IPC の形、renderer、保存するもの、制限していない時の挙動。

## 監視（watcher）の lifecycle

| 経路 | 入口 | 閉じる条件（制限中） | 持ち主と終了 |
|---|---|---|---|
| 登録で開始 | `register` → `startWatcher` | root が `network`／`unknown` なら登録そのものを拒み、監視を始めない | `watchers`（rootId ごと 1 本）。`unregister`・`disposeAll` が `close()` |
| 登録済みの root（制限の前に登録） | 監視は動いたまま | 通知の前に判定し、通らなければ通知しない（監視は残す。制限が解けたら従来どおり通知する） | 同上 |
| mount の差し替え | 通知 | 通知の対象の path を毎回判定する | 同上 |
| debounce 中の通知 | `queueEvent` → `flush` | `flush` の時点でも判定する（積んだ後に制限が始まる場合） | `pending` の timer は `stopWatcher`・`disposeAll` が `clearTimeout` |
| 監視の error | `watcher.on("error")` | 変えない（記録だけ） | 同上 |
| 再起動 | 登録は main の memory だけ（保存しない） | 起動のたびに renderer が登録し直し、登録の判定を通る | — |

監視は、新しい process・新しい通信・保存を増やさない。`close()` の完了を待つのは既存の `disposeAll` だけ（変えない）。

## 残る点（PR 本文にも書く）

- Windows の実機（UNC・マップしたドライブ・`realpath.native` の結果）は未確認。制限モードの公開前の確認項目。
- macOS と、一覧に無い `fuse.*`、mount 元が URL・host の形でない subtype の無い `fuse` の mount は判定しない（`local` として扱う）。
- 制限中に network と判定して捨てた監視の通知は、制限が解けても送り直さない（renderer の表示は次の通知か走査まで古いまま）。制限の前に登録した network の root の監視（chokidar の stat・watch）は動いたままで、内容は送らない。
- Windows のマップした drive（`Z:\…`）は文字列では判定できず、各段の `lstat` が先に触れる（認証は利用者が mount した時に済んでいる）。解決後の UNC で拒むかは実機で未確認。
- 判定と読み書きの間に mount が差し替えられる隙（TOCTOU）は残る。mount の操作は OS ユーザーか管理者の操作で、乗っ取られた renderer にはできない（脅威モデルの信頼しない相手の外）。
- 制限中に NAS・共有の vault が使えなくなる（案 A の帰結）。制限モードへ入る画面は今閉じている。
