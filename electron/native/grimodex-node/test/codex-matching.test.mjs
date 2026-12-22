// codex 名寄せマッチャ (Phase 3 バッチ1c) の roundtrip テスト。
//
// 本体は grimodex-core::codex_matching (Aho-Corasick + CJK 境界判定) を
// Tauri と共用する。ここでは napi 署名の疎通と、rebuild 側と match 側が
// **同一の AppState.codex_matcher インスタンス**を見ること（Tauri の
// CodexMatcherState 相当）、および UTF-16 offset・camelCase ワイヤ・
// 照合器が無い時は null（空配列ではない）ことを、ビルド済み grimodex-node.node に
// 対して end-to-end で検証する。
//
// マッチャは workspace 非依存（openWorkspace 不要で呼べる）。

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Backend } = require(join(here, "..", "grimodex-node.node"));

const root = mkdtempSync(join(tmpdir(), "grimodex-node-codex-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const backend = new Backend(join(root, "app-data"));

// Background workspace maintenance can still be writing under the workspace
// when the exit hook removes the root (ENOTEMPTY); prove Closed before that.
after(async () => {
  const wire = await backend.shutdownWorkspaceLifecycle();
  assert.equal(
    JSON.parse(wire).status,
    "closed",
    "Native cleanup must prove Closed",
  );
});

/** rustMatcher.ts が送る camelCase MatchEntry と同形。 */
function entry(id, name, extra = {}) {
  return {
    id,
    name,
    entryType: "character",
    aliases: [],
    excludedAliases: [],
    ...extra,
  };
}

const match = async (key, text, exclude = []) =>
  JSON.parse(await backend.codexMatchText(text, exclude, key));

let pair;

test("照合器の無い鍵の codexMatchText は null（空配列にしない）", async () => {
  assert.equal(await match("m1", "太郎は走った"), null);
});

test("rebuild → match で CJK エントリがヒットする（UTF-16 offset・camelCase）", async () => {
  pair = await backend.codexRebuildMatcher([
    entry("c1", "太郎"),
    entry("c2", "花子"),
  ]);
  const matches = await match(pair, "太郎と花子");
  assert.equal(matches.length, 2);
  const taro = matches.find((m) => m.entryId === "c1");
  assert.ok(taro, "太郎 がヒット");
  assert.equal(taro.entryName, "太郎");
  assert.equal(taro.entryType, "character");
  // UTF-16 offset: "太郎" は先頭 0..2
  assert.equal(taro.from, 0);
  assert.equal(taro.to, 2);
});

test("excludeEntryIds でヒットを除外できる", async () => {
  const matches = await match(pair, "太郎と花子", ["c1"]);
  assert.ok(
    matches.every((m) => m.entryId !== "c1"),
    "c1 は除外される",
  );
  assert.ok(
    matches.some((m) => m.entryId === "c2"),
    "c2 は残る",
  );
});

test("項目の組ごとの照合器は、自分の組の結果だけを返す", async () => {
  const part = await backend.codexRebuildMatcher([entry("c1", "太郎")]);
  assert.notEqual(part, pair);
  assert.deepEqual(
    (await match(part, "太郎と花子")).map((m) => m.entryId),
    ["c1"],
  );
  assert.deepEqual(
    (await match(pair, "太郎と花子")).map((m) => m.entryId),
    ["c1", "c2"],
  );
  assert.equal(
    await backend.codexRebuildMatcher([entry("c1", "太郎")]),
    part,
    "同じ組は同じ鍵",
  );
});

test("aliases / excludedAliases が反映される", async () => {
  const key = await backend.codexRebuildMatcher([
    entry("a1", "アリス", { aliases: ["Alice"], excludedAliases: [] }),
  ]);
  const byAlias = await match(key, "Alice went");
  assert.equal(byAlias.length, 1);
  assert.equal(byAlias[0].entryId, "a1");
});

test("空エントリ配列で rebuild してもクラッシュせず空マッチになる", async () => {
  const key = await backend.codexRebuildMatcher([]);
  assert.deepEqual(await match(key, "太郎と花子"), []);
});
