import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { SourceCode } from "eslint";
import ts from "typescript";
import tseslint from "typescript-eslint";

// Lower these totals when removing escapes so later changes cannot reuse them.
const baseline = { explicitAny: 281, eslintDisable: 132 };
const actual = { explicitAny: 0, eslintDisable: 0 };

function countAnyTypes(node) {
  let count = node.kind === ts.SyntaxKind.AnyKeyword ? 1 : 0;
  ts.forEachChild(node, (child) => {
    count += countAnyTypes(child);
  });
  return count;
}

function isProductionTypeScript(file) {
  return (
    /^(src|electron)\//.test(file) &&
    /\.[cm]?tsx?$/.test(file) &&
    !/\.(test|spec|testSupport|stories)\./.test(file) &&
    !/\/(?:__tests__|__fixtures__|test|tests|test-utils|test-fixtures)\//.test(
      file,
    ) &&
    !/^src\/lib\/browser-mock[./]/.test(file)
  );
}

// Include new working-tree files, respecting the same ignores as Git.
const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
).split("\0");

for (const file of files) {
  if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(file)) continue;
  const source = readFileSync(file, "utf8");
  if (isProductionTypeScript(file) && /\bany\b/.test(source)) {
    actual.explicitAny += countAnyTypes(
      ts.createSourceFile(file, source, ts.ScriptTarget.Latest),
    );
  }
  if (source.includes("eslint-disable")) {
    const parsed = tseslint.parser.parseForESLint(source, {
      filePath: file,
      comment: true,
      tokens: true,
      range: true,
      loc: true,
    });
    const code = new SourceCode({ text: source, ...parsed });
    actual.eslintDisable += code
      .getDisableDirectives()
      .directives.filter((directive) => directive.type !== "enable").length;
  }
}

for (const [name, count] of Object.entries(actual)) {
  console.log(`${name}: ${count} (baseline ${baseline[name]})`);
  if (count === baseline[name]) continue;
  console.error(
    count < baseline[name]
      ? `Lower the ${name} baseline to ${count}.`
      : `Remove the extra ${name} occurrences.`,
  );
  process.exitCode = 1;
}
