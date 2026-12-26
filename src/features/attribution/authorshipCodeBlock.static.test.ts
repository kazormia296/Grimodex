import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const repo = resolve(__dirname, "../../..");
const exceptions = new Map([
  [
    "src/features/codex/components/SummaryField.tsx",
    "Disables codeBlock entirely.",
  ],
  [
    "src/features/editor/beat/createUnplacedBeatExtensions.ts",
    "Disables codeBlock entirely.",
  ],
  [
    "src/features/foreshadow/foreshadowBody.testSupport.ts",
    "Builds a test-only schema.",
  ],
]);

function productSources(dir: string): string[] {
  return readdirSync(resolve(repo, dir), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = join(dir, entry.name);
      if (
        entry.isDirectory() &&
        !["__tests__", "__fixtures__"].includes(entry.name)
      ) {
        return productSources(path);
      }
      return entry.isFile() &&
        /\.tsx?$/.test(entry.name) &&
        !/\.(?:test|spec)\.tsx?$/.test(entry.name)
        ? [path]
        : [];
    },
  );
}

function importsValue(
  { importClause }: ts.ImportDeclaration,
  name: string,
): boolean {
  if (!importClause || importClause.isTypeOnly) return false;
  const bindings = importClause.namedBindings;
  return (
    importClause.name?.text === name ||
    (!!bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (element) =>
          !element.isTypeOnly &&
          (element.propertyName ?? element.name).text === name,
      ))
  );
}

it("schemas importing AuthorshipMark and StarterKit also import AuthorshipCodeBlock", () => {
  const missing = ["src", "electron"].flatMap(productSources).filter((file) => {
    if (exceptions.has(file)) return false;
    const source = readFileSync(resolve(repo, file), "utf8");
    if (!source.includes("AuthorshipMark")) return false;
    const imports = ts
      .createSourceFile(file, source, ts.ScriptTarget.Latest)
      .statements.filter(ts.isImportDeclaration);
    return (
      imports.some((declaration) =>
        importsValue(declaration, "AuthorshipMark"),
      ) &&
      imports.some(
        (declaration) =>
          importsValue(declaration, "StarterKit") ||
          (!!declaration.importClause &&
            !declaration.importClause.isTypeOnly &&
            ts.isStringLiteral(declaration.moduleSpecifier) &&
            declaration.moduleSpecifier.text === "@tiptap/starter-kit"),
      ) &&
      !imports.some((declaration) =>
        importsValue(declaration, "AuthorshipCodeBlock"),
      )
    );
  });
  expect(missing.sort()).toEqual([]);
});
