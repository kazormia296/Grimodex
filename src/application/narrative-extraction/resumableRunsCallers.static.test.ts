import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = resolve(__dirname, "../../..");
const resumableRunNames = new Set([
  "listResumableRuns",
  "narrativeExtractionListResumableRuns",
]);

interface ResumableRunCall {
  path: string;
  name: string;
  args: readonly ts.Expression[];
}

function productionSources(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === "node_modules" ? [] : productionSources(path);
      }
      return /\.tsx?$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts") &&
        !/\.(test|spec|stories)\.tsx?$/.test(entry.name)
        ? [path]
        : [];
    },
  );
}

// 括弧や非 null 演算子で包まれた呼び出し先から、名前を取り出す。
function calleeName(callee: ts.Expression): string | undefined {
  let expression = callee;
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    expression = expression.expression;
  }
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

// 構文木で呼び出しだけを数える。コメントや文字列の中の名前は構文木に現れない。
function resumableRunCalls(path: string, source: string): ResumableRunCall[] {
  if (!source.includes("ResumableRuns")) return []; // 名前を含まないファイルは解析しない。
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const calls: ResumableRunCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name !== undefined && resumableRunNames.has(name)) {
        calls.push({ path, name, args: node.arguments });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls;
}

// 省略記法 { surfacePathId } と surfacePathId: … の両方を、引数の中から探す。
function passesSurfacePathId(args: readonly ts.Expression[]): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (
      (ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "surfacePathId"
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  for (const arg of args) visit(arg);
  return found;
}

it("年表の再開一覧の製品呼び手は surfacePathId を渡す", () => {
  const calls = productionSources("src").flatMap((path) =>
    resumableRunCalls(path, readFileSync(join(root, path), "utf8")),
  );

  expect(calls.map(({ path, name }) => `${path}:${name}`).sort()).toEqual(
    [
      "src/application/narrative-extraction/runRepository.ts:narrativeExtractionListResumableRuns",
      "src/features/chronicle/chronicleExtractionApi.ts:listResumableRuns",
      "src/features/chronicle/chronicleExtractionApi.ts:listResumableRuns",
      "src/features/codex/codexEntityRelationReviewApi.ts:narrativeExtractionListResumableRuns",
      "src/features/codex/codexStructureExtractionApi.ts:listResumableRuns",
      "src/features/plot-threads/extraction-ui/PlotReviewSession.tsx:narrativeExtractionListResumableRuns",
    ].sort(),
  );
  expect(calls.every(({ args }) => passesSurfacePathId(args))).toBe(true);
}, 60_000);
