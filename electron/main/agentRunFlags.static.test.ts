// main の記録と画面の通知を制御する 2 つの定数は同時に変える。
// 両方が閉じていることは別の 2 本の試験で固定する。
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

describe("the recording flag of main and the notify flag of the renderer", () => {
  it("hold the same value", () => {
    const main = only(
      codeOf("index.ts"),
      /const AGENT_RUN_RECORDING_ENABLED = (true|false);/g,
    );
    const renderer = only(
      codeOf(
        path.join(
          "..",
          "..",
          "src",
          "application",
          "chat",
          "agentRunNotifyAvailability.ts",
        ),
      ),
      /export const AGENT_RUN_NOTIFY_ENABLED = (true|false) as const;/g,
    );

    expect(main).toBe(renderer);
  });
});
