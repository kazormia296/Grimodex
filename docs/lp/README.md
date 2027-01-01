# Grimodex Landing Page

GitHub Pages から配信する Grimodex の紹介ページです。ビルドはありません。`index.html`・`assets/lp.css`・`assets/lp.js` を直接編集します。

## 公開設定

GitHub の **Settings → Pages** で次のとおりに設定します。

- **Source**: `Deploy from a branch`
- **Branch**: `master`
- **Folder**: `/docs`

公開先は <https://kazormia296.github.io/Grimodex/> です。`docs/index.html` が `lp/` へ移動させます。

`docs/.nojekyll` は、`docs/` の Markdown を Jekyll に変換させないための空のファイルです。これがないと、設計書の書き方ひとつで公開が失敗することがあります。

リポジトリを非公開にすると、プランによっては Pages が止まります。公開へ戻しても自動では再開しないので、上の設定をやり直してください。

## ファイル構成

```
docs/
├── .nojekyll
├── index.html                    ← lp/ への移動だけ
├── sitemap.xml
├── google49f7c7bde6a29c34.html   ← Google の所有権確認。消さない
└── lp/
    ├── index.html                ← 文言はすべてここ（日本語と英語を並べて書く）
    ├── build-fonts.mjs           ← 使う文字だけの woff2 を作る
    ├── build-shots.mjs           ← 撮影した PNG から webp を作る
    └── assets/
        ├── lp.css / lp.js
        ├── og.png                ← SNS などに出る画像（1200×630）
        ├── fonts/                ← 生成物。書体は SIL OFL 1.1（OFL.txt）
        ├── shots/                ← 生成物。ページに出る画面写真
        └── panel-*.png / preset-*.png ← 撮影した原本
```

## 文言を変える

このページでは、リリースノートで使う端末風の呼称や見出し（「配備要領」など）は使わず、普通の言葉で書きます。

日本語は `class="j"`、英語は `class="e"` の要素に書き、必ず両方を直します。変えた後に次を実行します。

```sh
node docs/lp/build-fonts.mjs
```

ページで使う文字だけを書体から抜き出しているので、新しい漢字を足したまま忘れると、その字だけ別の書体で出ます。`src/screenshot-scenes/lpFonts.test.ts` が足りない文字を見つけます。

表示する言語は `?lang=ja|en`、前回の選択（`localStorage` の `grimodex-lp-lang`）、ブラウザの言語の順で決まります。検索や SNS のクローラに渡す説明は日本語だけです。

## 新しい版を出したとき

`index.html` の次の箇所を確かめます。

- 版の番号（`v2.0.10` で検索）と、更新記録へのリンク
- ダウンロード先の URL（`releases/latest` で検索）。次の版から配布先を変えるときは、`src/screenshot-scenes/lpPublicLinks.test.ts` も直す
- 「ダウンロード」の対応 OS・形式・署名

## 画面写真を撮り直す

撮影の手順は `docs/screenshots/generated/memo.txt` にあります。できた `<id>-light.png` と `<id>-light-en.png` を `assets/<id>.png` と `assets/<id>-en.png` へコピーし（`<id>` から末尾の大きさを除く）、次を実行します。

```sh
node docs/lp/build-shots.mjs   # ffmpeg が必要
```

今の画面写真は 2026 年 7 月 18 日に撮ったものです。

## 色

色は `assets/lp.css` の先頭にまとめてあります。青・緑・薄い赤の 3 色は「人間・AI・不明」の意味にだけ使います。

## 手元で見る

```sh
python3 -m http.server 8765 -d docs
# → http://localhost:8765/lp/
```
