import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * electron/main の pipeline 試験（`vitest.electron-native.config.ts` が拾う `*.pipeline.spec.ts`）のうち、
 * `node:sqlite` を直接 import する試験の名前。試験の DB は `openSqliteInChildProcess`
 * （sqliteChildProcess.testSupport.ts）で開き、一覧はその移行が済むまでの名前だけを持つ。
 * 一覧に無い試験が直接 import した場合も、一覧の名前が import しなくなった場合も赤になるので、
 * 一覧はその変更と同じ差分で直す。
 */
const DIRECT_NODE_SQLITE_IMPORTS: readonly string[] = [
  "agentApprovalLegacy.pipeline.spec.ts",
  "agentRunRecorder.pipeline.spec.ts",
  "agentRunResumeClaim.pipeline.spec.ts",
  "agentRunResumeExpired.pipeline.spec.ts",
  "agentRunResumeNow.pipeline.spec.ts",
  "agentRunResumeSuperseded.pipeline.spec.ts",
  "bodyDeclaration.pipeline.spec.ts",
  "codexHistoryFeed.pipeline.spec.ts",
  "d2aChatWriters.pipeline.spec.ts",
  "d2aOwnDataRead.pipeline.spec.ts",
  "mastraDurableSteps.pipeline.spec.ts",
  "mastraMemory.pipeline.spec.ts",
  "mastraPersistedVectorIdentity.pipeline.spec.ts",
  "mastraReadParity.pipeline.spec.ts",
  "mentionBackfill.pipeline.spec.ts",
];

const MAIN_DIR = fileURLToPath(new URL(".", import.meta.url));
const SPEC_SUFFIX = ".pipeline.spec.ts";
// 文字列の中の `require("node:sqlite")` も含めて、読み込みの形だけを見る。
const NODE_SQLITE_LOAD =
  /\b(?:from|import|require|getBuiltinModule)\s*\(?\s*["'`]node:sqlite["'`]/;

/** `dir` 以下の pipeline 試験を、`dir` からの相対パス（`/` 区切り）で返す。 */
function pipelineSpecs(dir: string, prefix = ""): string[] {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap(
    (entry) => {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) return pipelineSpecs(dir, rel);
      return entry.isFile() && entry.name.endsWith(SPEC_SUFFIX) ? [rel] : [];
    },
  );
}

describe("pipeline 試験の node:sqlite の直接の import", () => {
  it("一覧と実際の import が一致する（増えても減っても赤になる）", () => {
    const actual = pipelineSpecs(MAIN_DIR)
      .filter((rel) =>
        NODE_SQLITE_LOAD.test(readFileSync(path.join(MAIN_DIR, rel), "utf8")),
      )
      .sort();
    const expected = [...DIRECT_NODE_SQLITE_IMPORTS].sort();

    expect(actual.filter((rel) => !expected.includes(rel))).toEqual([]);
    expect(expected.filter((rel) => !actual.includes(rel))).toEqual([]);
  });
});
