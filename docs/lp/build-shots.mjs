// assets/*.png（撮影した原本）から、index.html が使う assets/shots/*.webp を作る。
// 撮り直したら実行する：node docs/lp/build-shots.mjs（ffmpeg が必要）
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const path = (name) => fileURLToPath(new URL(name, import.meta.url));
const html = readFileSync(path("index.html"), "utf8");
const names = new Set(Array.from(html.matchAll(/assets\/shots\/([\w-]+)\.webp/g), (m) => m[1]));

mkdirSync(path("assets/shots"), { recursive: true });
for (const name of names) {
  const [, source, width] = name.match(/^(.+)-(\d+)$/);
  const output = path(`assets/shots/${name}.webp`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", path(`assets/${source}.png`), "-vf", `scale=${width}:-1:flags=lanczos`, "-c:v", "libwebp", "-quality", "82", "-compression_level", "6", output]);
  console.log(`${name}.webp: ${Math.round(statSync(output).size / 1024)} KB`);
}
