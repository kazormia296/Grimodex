import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function importsAgentLoop(file: string, source: string): boolean {
  if (!source.includes("agentLoop")) return false;
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  return parsed.statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) &&
      !ts.isExportDeclaration(statement)
    ) {
      return false;
    }
    const specifier = statement.moduleSpecifier;
    if (
      !specifier ||
      !ts.isStringLiteralLike(specifier) ||
      !/(?:^|\/)agentLoop(?:\.[jt]s)?(?:[?#].*)?$/.test(specifier.text)
    ) {
      return false;
    }
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      return (
        !statement.isTypeOnly &&
        !(
          clause &&
          ts.isNamedExports(clause) &&
          clause.elements.length > 0 &&
          clause.elements.every((item) => item.isTypeOnly)
        )
      );
    }
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return (
      !clause?.isTypeOnly &&
      !(
        bindings &&
        ts.isNamedImports(bindings) &&
        !clause?.name &&
        bindings.elements.length > 0 &&
        bindings.elements.every((item) => item.isTypeOnly)
      )
    );
  });
}

it("agentLoop を値として静的に読むのは起動後に読み込む経路と実 provider の試験用だけ", () => {
  const src = resolve(import.meta.dirname, "../../..");
  const importers = readdirSync(src, { encoding: "utf8", recursive: true })
    .filter(
      (file) =>
        /\.[jt]sx?$/.test(file) && !/\.(?:test|stories)\.[jt]sx?$/.test(file),
    )
    .filter((file) =>
      importsAgentLoop(file, readFileSync(join(src, file), "utf8")),
    )
    .map((file) => file.split(sep).join("/"))
    .sort();

  expect(importers).toEqual([
    "application/chat/chatAgentResumeStoreActions.ts",
    "features/chat/agent/aiLiveHarness.ts",
    "features/chat/contextCreatorApi.ts",
  ]);
});
