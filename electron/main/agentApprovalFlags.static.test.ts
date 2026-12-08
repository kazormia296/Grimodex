// A2: 承認の旗は main と画面の 2 つの定数で、開ける時は同じ PR で同時に開ける（統合の判断 2026-12-07）。
// 画面だけ開くと承認を呼ばずに書き、main だけ開くと保護の書き換えが全部使えないので、片方だけの変更をここで止める。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const mainDir = path.dirname(fileURLToPath(import.meta.url));

/** コメントの中の宣言を数えないように落とし、改行の違いは空白にそろえる。 */
const codeOf = (file: string): string =>
  fs
    .readFileSync(path.join(mainDir, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
    .replace(/\s+/g, " ");

const only = (source: string, pattern: RegExp): string | undefined => {
  const values = [...source.matchAll(pattern)].map((match) => match[1]);
  expect(values).toHaveLength(1);
  return values[0];
};

describe("the approval flags of main and the renderer", () => {
  it("hold the same value", () => {
    const main = only(
      codeOf("index.ts"),
      /const LEGACY_AGENT_APPROVAL_ENABLED = (true|false);/g,
    );
    const renderer = only(
      codeOf(
        path.join(
          "..",
          "..",
          "src",
          "application",
          "chat",
          "agentApprovalAvailability.ts",
        ),
      ),
      /export const AGENT_APPROVAL_ENABLED = (true|false) as const;/g,
    );

    expect(main).toBe(renderer);
  });
});
