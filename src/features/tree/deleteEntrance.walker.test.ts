/**
 * 場面の削除の入口を守る試験。
 *
 * 削除の DB 呼出し（tree/api の deleteNode）を直接使えるのは、次の場所だけに限る。
 * それ以外は treeStore の deleteNode / deleteNodes を通り、確認ゲートを必ず経由する。
 *  - treeStore.ts: 削除の本体、取消しの復元、場面の削除（確認は対象外の経路）
 *  - tree/api.ts: 定義そのもの
 *  - external-mount/mountManager.ts: 外部マウントの切り離し後の掃除（確認の対象外）
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
const ALLOWED_DIRECT = new Set([
  "features/tree/treeStore.ts",
  "features/tree/api.ts",
  "features/external-mount/mountManager.ts",
]);

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full, out);
      continue;
    }
    if (!/\.(ts|tsx)$/.test(name)) continue;
    if (/\.(test|stories)\.(ts|tsx)$/.test(name)) continue;
    if (full.includes("__tests__")) continue;
    out.push(full);
  }
  return out;
}

describe("scene delete entrance", () => {
  it("calls the tree delete API directly only from the allowed files", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC, [])) {
      const rel = relative(SRC, file);
      if (ALLOWED_DIRECT.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      const importsDelete =
        /import\s*\{[^}]*\bdeleteNode\b[^}]*\}\s*from\s*["'][^"']*tree\/api["']/.test(
          text,
        );
      const callsApi = /\bapi\.deleteNode\(/.test(text);
      if (importsDelete || callsApi) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });
});
