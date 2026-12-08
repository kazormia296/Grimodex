import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function importsToolExecutors(file: string, source: string): boolean {
  if (!source.includes("toolExecutors")) return false;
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
      !/(?:^|\/)toolExecutors(?:\.[jt]s)?(?:[?#].*)?$/.test(specifier.text)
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
          clause.elements.every((item) => item.isTypeOnly)
        )
      );
    }
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return (
      clause?.isTypeOnly !== true &&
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

it("起動時に読むコードは toolExecutors を値として静的 import しない", () => {
  const src = resolve(import.meta.dirname, "../../..");
  const importers = readdirSync(src, { encoding: "utf8", recursive: true })
    .filter(
      (file) =>
        /\.[jt]sx?$/.test(file) && !/\.(?:test|stories)\.[jt]sx?$/.test(file),
    )
    .filter((file) =>
      importsToolExecutors(file, readFileSync(join(src, file), "utf8")),
    )
    .map((file) => file.split(sep).join("/"))
    .sort();

  expect(importers).toEqual([
    "application/chat/chatAgentResumeStoreActions.ts",
    "features/chat/agent/legacyReadHarness.testSupport.ts",
    "features/chat/contextCreatorApi.ts",
  ]);
});
