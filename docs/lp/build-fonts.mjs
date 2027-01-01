// LP で使う文字だけの woff2 を Google Fonts から取り、assets/fonts/ に置く。
// index.html か assets/lp.js の文言を変えたら実行する：node docs/lp/build-fonts.mjs
// 足りない文字は src/screenshot-scenes/lpFonts.test.ts が見つける（依存パッケージは不要）。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const dir = new URL("./", import.meta.url);
const out = new URL("assets/fonts/", dir);
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const strip = (html) => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");
const pick = (html, tags) => [...html.matchAll(new RegExp(`<(${tags})\\b[^>]*>([\\s\\S]*?)</\\1>`, "g"))].map((m) => strip(m[2])).join("");
const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join("");
const unique = (s) => [...new Set(ASCII + s)].filter((c) => c >= " ").sort().join("");

/** 書体ごとに、どの文字が要るか。CSS の書体の割り当てと対応させる。 */
export function fontCharacters(html, js) {
  const body = html.slice(html.indexOf("<body>"));
  const figures = body.slice(body.indexOf('<figure class="sheet"'), body.indexOf("</figure>"));
  const page = body.slice(body.indexOf('<div class="page"'), body.indexOf("</div>", body.indexOf('<div class="page"')));
  const big = [...body.matchAll(/<p class="(?:big|sign)[^>]*>([\s\S]*?)<\/p>/g)].map((m) => strip(m[1])).join("");
  const tabs = body.slice(body.indexOf('role="tablist"'), body.indexOf('<div class="panes">'));
  return {
    "zen-antique-400": unique(pick(body, "h1|h2|h3|strong") + big + strip(tabs)),
    "zen-kaku-gothic-new-400": unique(strip(body) + (js.match(/[^\x00-\x7f]/g) ?? []).join("")),
    "zen-kaku-gothic-new-700": unique(pick(body, "b|h3|th|dt|a|button")),
    "shippori-mincho-500": unique(strip(figures) + strip(page)),
  };
}

async function main() {
  const wanted = fontCharacters(
    await readFile(new URL("index.html", dir), "utf8"),
    await readFile(new URL("assets/lp.js", dir), "utf8"),
  );
  await mkdir(out, { recursive: true });
  for (const [name, text] of Object.entries(wanted)) {
    const [, family, weight] = name.match(/^(.*)-(\d+)$/);
    const title = family.replace(/(^|-)(\w)/g, (_, dash, c) => (dash ? "+" : "") + c.toUpperCase());
    const css = await fetch(`https://fonts.googleapis.com/css2?family=${title}:wght@${weight}&text=${encodeURIComponent(text)}`, { headers: { "user-agent": UA } });
    if (!css.ok) throw new Error(`${name}: ${css.status}`);
    const urls = [...(await css.text()).matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\) format\('woff2'\)/g)].map((m) => m[1]);
    if (urls.length !== 1) throw new Error(`${name}: expected one woff2, got ${urls.length}`);
    const font = Buffer.from(await (await fetch(urls[0])).arrayBuffer());
    await writeFile(new URL(`${name}.woff2`, out), font);
    console.log(`${name}: ${[...text].length} 字, ${Math.round(font.length / 1024)} KB`);
  }
  await writeFile(new URL("characters.json", out), `${JSON.stringify(wanted, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
