import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../../../../");
const runnerDir = path.join(repoRoot, "electron/main/mastra/kouetsu");

function referencesRunner(source: string, fromFile: string) {
  const sourceFile = ts.createSourceFile(
    fromFile,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  let found = false;
  const checkSpecifier = (specifier: ts.Expression) => {
    if (!ts.isStringLiteralLike(specifier)) return;
    const resolved = path.resolve(path.dirname(fromFile), specifier.text);
    if (
      resolved === runnerDir ||
      resolved.startsWith(`${runnerDir}${path.sep}`)
    )
      found = true;
  };
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier
    ) {
      checkSpecifier(node.moduleSpecifier);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      checkSpecifier(node.argument.literal);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      checkSpecifier(node.moduleReference.expression);
    } else if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1
      ) {
        checkSpecifier(node.arguments[0]!);
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1
      ) {
        checkSpecifier(node.arguments[0]!);
      }
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

it("detects imports that point into the runner directory", () => {
  const fromFile = path.join(repoRoot, "src/example.ts");
  for (const statement of [
    'import "../electron/main/mastra/kouetsu/kouetsuTypoRun.js";',
    'export * from "../electron/main/mastra/kouetsu/kouetsuTypoRun.js";',
    "void import(`../electron/main/mastra/kouetsu/kouetsuTypoRun.js`);",
    'import type { Example } from "../electron/main/mastra/kouetsu/kouetsuTypoRun.js";',
    'type Example = import("../electron/main/mastra/kouetsu/kouetsuTypoRun.js").Example;',
    'require("../electron/main/mastra/kouetsu/kouetsuTypoRun.js");',
    'import runner = require("../electron/main/mastra/kouetsu/kouetsuTypoRun.js");',
    'void import("../electron/main/mastra/kouetsu/kouetsuTypoRun.js", {});',
  ]) {
    expect(referencesRunner(statement, fromFile)).toBe(true);
    expect(referencesRunner(`// ${statement}`, fromFile)).toBe(false);
  }
});

it("keeps the runner directory unconnected to product files", () => {
  const references: string[] = [];
  function scan(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          file !== runnerDir &&
          entry.name !== "node_modules" &&
          entry.name !== "target"
        )
          scan(file);
      } else if (
        /\.(?:ts|tsx|mts|cts)$/.test(file) &&
        !/\.(?:test|spec|stories)\.tsx?$|\.d\.ts$/.test(file)
      ) {
        // 解析は、場所の名前（kouetsu）を含む file だけに行う。指す先の path は名前を必ず含む。
        const source = fs.readFileSync(file, "utf8");
        if (source.includes("kouetsu") && referencesRunner(source, file))
          references.push(path.relative(repoRoot, file));
      }
    }
  }
  for (const dir of [
    "src",
    "electron/shared",
    "electron/preload",
    "electron/main",
  ])
    scan(path.join(repoRoot, dir));
  expect(references).toEqual([]);
});
