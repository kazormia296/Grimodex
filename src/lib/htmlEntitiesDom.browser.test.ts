import { expect, it } from "vitest";
// markdown-it の依存版。pnpm の hoist 先には別の版もある。
import {
  decodeHTML,
  decodeHTMLStrict,
  determineBranch,
  htmlDecodeTree as tree,
} from "../../node_modules/.pnpm/entities@4.5.0/node_modules/entities/lib/esm/decode.js";
import * as dom from "./htmlEntitiesDom";

const alphabet =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function namedReferences() {
  const names: string[] = [];
  // entities の trie から、末尾の ; を省略できる旧名も別の参照として拾う。
  function visit(index: number, prefix: string) {
    const node = tree[index];
    const valueLength = node >>> 14;
    if (valueLength) names.push(prefix);
    if (prefix.endsWith(";")) return;
    const branches = index + Math.max(1, valueLength);
    for (const char of alphabet + ";") {
      const next = determineBranch(tree, node, branches, char.charCodeAt(0));
      if (next >= 0) visit(next, prefix + char);
    }
  }
  visit(0, "&");
  return names;
}

function inputs() {
  const names = namedReferences();
  expect(names).toHaveLength(2231);
  const samples = new Set(["&#abc;", "&#x;", "&#xzz;", "&ampx;", "&semi;"]);
  for (const name of names) {
    samples.add(name);
    if (name.endsWith(";")) {
      samples.add(name.toLowerCase());
      samples.add(name.toUpperCase());
    } else {
      for (const tail of ["x", "1", "a1b", "zz", "s"]) {
        samples.add(`${name}${tail};`);
      }
    }
  }
  const points = [
    0, 1, 8, 9, 10, 11, 12, 13, 31, 32, 38, 60, 127, 160, 0xd800, 0xdfff,
    0xfdd0, 0xfffe, 0xffff, 0x10ffff, 0x110000, 99999999,
  ];
  for (let p = 0x80; p <= 0x9f; p++) points.push(p);
  for (const p of points) {
    for (const head of [
      String(p),
      `x${p.toString(16)}`,
      `X${p.toString(16).toUpperCase()}`,
    ]) {
      for (const tail of ["", "a", "g", "z", "q1", "zz", "x", "1a", "b9"]) {
        samples.add(`&#${head}${tail};`);
      }
    }
  }
  // mulberry32 で再現できる名前を 3 万種類追加する。
  let seed = 12345;
  function random(n: number) {
    let t = (seed = (seed + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  }
  const target = samples.size + 30_000;
  while (samples.size < target) {
    let name = alphabet[random(52)];
    const length = 2 + random(8);
    while (name.length < length) name += alphabet[random(alphabet.length)];
    samples.add(`&${name};`);
  }
  return samples;
}

it("Chromium の実体参照と markdown-it の entities の結果が一致する", () => {
  const samples = inputs();
  expect(samples.size).toBeGreaterThan(34_000);
  const differences: string[] = [];
  for (const text of samples) {
    if (dom.decodeHTML(text) !== decodeHTML(text)) {
      differences.push(`loose: ${text}`);
    }
    // rules_inline/entity は ; で終わる名前だけを strict に渡す。
    if (
      /^&[a-z]/i.test(text) &&
      text.endsWith(";") &&
      dom.decodeHTMLStrict(text) !== decodeHTMLStrict(text)
    ) {
      differences.push(`strict: ${text}`);
    }
  }
  expect(differences).toEqual([]);
});
