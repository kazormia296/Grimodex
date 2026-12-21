/**
 * 場面の削除の入口を守る試験（走査）。テスト以外の renderer の src を読み、次を許可の一覧に限る。
 *
 * 1. 削除の DB 呼出し（tree/api の deleteNode）。直接の呼出し・名前の import・別名（import * as）の
 *    呼出しのいずれも、許可の file（treeStore・tree/api・外部マウント）に限る。
 *    外部マウントの掃除は、場面の削除の確認の対象にしない（件数を数える経路を増やさないため）。
 * 2. IPC の経路名 "tree_node_delete" の文字列。定義（tree/api）と試験の模擬（browser-mock）に限る。
 * 3. 削除の本体 deleteTreeSubtree の import。treeStore と、その定義に限る。
 * 4. 内部の印 APPROVED_BY_GATE の import。ゲートの treeStore と定義に限る。
 * 5. 件数の確認の印 CONFIRMED_IN_EXISTING_DIALOG の import。件数の行を見せる既存の確認に限る。
 *
 * import 先は実際のパスに解決して比べる（相対 ./api も、別名 @/features/tree/api も検出する）。
 * パスの区切りは / に正規化して比べる（Windows の \ も同じ扱い）。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
const TREE_API = join(SRC, "features/tree/api");

const DIRECT_DELETE_ALLOWED = new Set([
  "features/tree/treeStore.ts",
  "features/tree/api.ts",
  "features/external-mount/mountManager.ts",
]);
const ROUTE_NAME_ALLOWED = new Set([
  "features/tree/api.ts",
  "lib/browser-mock.ts",
  "lib/browser-mock.canonical-test-context.ts",
]);
const SUBTREE_ALLOWED = new Set([
  "features/tree/treeStore.ts",
  "application/tree/deleteTreeSubtree.ts",
]);
const APPROVED_ALLOWED = new Set([
  "features/tree/treeStore.ts",
  "features/tree/deleteConfirmGate.ts",
]);
const CONFIRMED_ALLOWED = new Set([
  "features/tree/deleteConfirmGate.ts",
  "features/tree/DeleteConfirmDialog.tsx",
  "features/grid/GridPanel.tsx",
  "features/grid/GridFolderMenu.tsx",
  "features/grid/GridFolderCardContextMenu.tsx",
  "features/grid/useChapterColumnMenu.ts",
  "features/layout/adaptive/mobile/PhoneSceneNavigator.tsx",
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

/** src からの相対パス（/ 区切り）。 */
function rel(file: string): string {
  return relative(SRC, file).split("\\").join("/");
}

/** 取り先のパスを解決する（別名 @/ と相対のみ。外部の package は対象外）。 */
function resolveSpec(file: string, spec: string): string {
  const normalized = spec.split("\\").join("/");
  if (normalized.startsWith("@/")) return join(SRC, normalized.slice(2));
  if (normalized.startsWith(".")) return resolve(dirname(file), normalized);
  return "";
}

/** 削除の API（tree/api）を、名前付き・別名（import * as）のどちらで取り込んでいるか。 */
function treeApiBindings(
  file: string,
  text: string,
): {
  named: boolean;
  namespaces: string[];
} {
  let named = false;
  const namespaces: string[] = [];
  const importPattern =
    /import\s+(\*\s+as\s+(\w+)|\{([^}]*)\})\s+from\s*["']([^"']+)["']/g;
  for (const match of text.matchAll(importPattern)) {
    const target = resolveSpec(file, match[4] ?? "");
    if (target !== TREE_API) continue;
    if (match[2]) namespaces.push(match[2]);
    if (match[3] && /\bdeleteNode\b/.test(match[3])) named = true;
  }
  return { named, namespaces };
}

/** 指定の名前を import している（取り先を問わず）かどうか。 */
function importsName(text: string, name: string): boolean {
  const importPattern =
    /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s*["'][^"']+["']/g;
  for (const match of text.matchAll(importPattern)) {
    if (new RegExp(`\\b${name}\\b`).test(match[1] ?? "")) return true;
  }
  return false;
}

describe("scene delete entrance", () => {
  it("registers the confirm gate at product start (main.tsx)", () => {
    // コメントを除いた本文で見る（コメントに書かれた呼出しで通さない）。
    const main = readFileSync(join(SRC, "main.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(main).toMatch(/^\s*installDeleteConfirmGate\(\);\s*$/m);
  });

  const files = walk(SRC, []);

  it("calls the tree delete API directly only from the allowed files", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const r = rel(file);
      if (DIRECT_DELETE_ALLOWED.has(r)) continue;
      const text = readFileSync(file, "utf8");
      const bindings = treeApiBindings(file, text);
      const namespaceCall = bindings.namespaces.some((name) =>
        new RegExp(`\\b${name}\\.deleteNode\\(`).test(text),
      );
      if (bindings.named || namespaceCall || /\bapi\.deleteNode\(/.test(text)) {
        offenders.push(r);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("uses the delete route name only in the allowed files", () => {
    const offenders = files
      .filter((file) => !ROUTE_NAME_ALLOWED.has(rel(file)))
      .filter((file) => readFileSync(file, "utf8").includes("tree_node_delete"))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("imports the subtree delete helper only in the allowed files", () => {
    const offenders = files
      .filter((file) => !SUBTREE_ALLOWED.has(rel(file)))
      .filter((file) =>
        importsName(readFileSync(file, "utf8"), "deleteTreeSubtree"),
      )
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("imports the internal approval token only in the allowed files", () => {
    const offenders = files
      .filter((file) => !APPROVED_ALLOWED.has(rel(file)))
      .filter((file) =>
        importsName(readFileSync(file, "utf8"), "APPROVED_BY_GATE"),
      )
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it("imports the confirmed-in-dialog token only in the confirm UIs", () => {
    const offenders = files
      .filter((file) => !CONFIRMED_ALLOWED.has(rel(file)))
      .filter((file) =>
        importsName(readFileSync(file, "utf8"), "CONFIRMED_IN_EXISTING_DIALOG"),
      )
      .map(rel);
    expect(offenders).toEqual([]);
  });
});
