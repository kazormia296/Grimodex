import { readFile, readdir } from "node:fs/promises";
import { expect, it } from "vitest";
import ts from "typescript";

function setsAttachment(file: string, source: string) {
  if (!source.includes("relationPath")) return false;
  const visit = (node: ts.Node): boolean => {
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node)
    ) {
      if (node.name.getText().replace(/["'[\]]/g, "") === "relationPath")
        return true;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /(?:\.relationPath|\[["']relationPath["']\])$/.test(node.left.getText())
    )
      return true;
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
}

function importsPathValue(file: string, source: string) {
  if (!source.includes("/relationPath/")) return false;
  const isPath = (node: ts.Node | undefined) =>
    node &&
    ts.isStringLiteralLike(node) &&
    node.text.includes("/relationPath/");
  const visit = (node: ts.Node): boolean => {
    if (ts.isImportDeclaration(node) && isPath(node.moduleSpecifier)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      return (
        !clause?.isTypeOnly &&
        !(
          !clause?.name &&
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.length &&
          bindings.elements.every((e) => e.isTypeOnly)
        )
      );
    }
    if (ts.isExportDeclaration(node) && isPath(node.moduleSpecifier))
      return !node.isTypeOnly;
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      isPath(node.arguments[0])
    )
      return true;
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
}

it("添付の型だけの参照と値の読込みを区別する", () => {
  // 仮の読込み先は組み立てる（試験の対象を探す走査に、実在の読込みと読ませない）。
  const specifier = JSON.stringify(["", "relationPath", "a"].join("/"));
  const check = (head: string, tail = "") =>
    importsPathValue("a.ts", head + specifier + tail);
  expect(check("import type { A } from ")).toBe(false);
  expect(check("import { type A } from ")).toBe(false);
  expect(check("import { A } from ")).toBe(true);
  expect(check("void import(", ")")).toBe(true);
});

it("添付を作って指定する呼び手を識別する", () => {
  expect(
    setsAttachment(
      "example.tsx",
      "sendMessage(text, undefined, {relationPath: create()})",
    ),
  ).toBe(true);
  expect(setsAttachment("example.ts", "const options = {relationPath};")).toBe(
    true,
  );
  expect(setsAttachment("example.ts", "options.relationPath = path;")).toBe(
    true,
  );
});

it("送信の入口はまだ道を指定せず、起動時の参照は型だけ", async () => {
  const files = (await readdir("src", { recursive: true })).filter(
    (file) =>
      /\.tsx?$/.test(file) &&
      !/\.(test|spec|testSupport)\.|features[/\\]chat[/\\]relationPath[/\\]/.test(
        file,
      ),
  );
  const callers: string[] = [];
  const valueImports: string[] = [];
  async function scan(file: string) {
    const source = await readFile(`src/${file}`, "utf8");
    if (importsPathValue(file, source))
      valueImports.push(file.replaceAll("\\", "/"));
    if (/chat(TurnPreflight|ContextStoreActions)\.ts$/.test(file)) return;
    if (setsAttachment(file, source)) callers.push(file);
  }
  for (let i = 0; i < files.length; i += 32)
    await Promise.all(files.slice(i, i + 32).map(scan));
  expect(valueImports.sort()).toEqual([
    "application/composition/chatContextPreparationComposition.ts",
    "features/codex/connections/connectionsChatBridge.ts",
  ]);
  expect(callers).toEqual([]);
}, 180_000);
