import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// 単発の 1 往復の差し込みは、main の生成時の引数だけで渡す。製品の入口・IPC・preload からは渡せない。
const HERE = import.meta.dirname;

describe("単発の 1 往復の差し込みは生成時の引数だけ", () => {
  it.each([
    "index.ts",
    "ipc.ts",
    "../preload/index.ts",
    "../shared/ipcContract.ts",
  ])("%s は singleShotRoundTrip を渡さない", (file) => {
    const text = fs.readFileSync(path.join(HERE, file), "utf8");
    if (file === "ipc.ts") {
      // ipc.ts は owner から受け取るだけ（渡す側ではない）。
      expect(text).toContain("mastraTurnOwner?.singleShotRoundTrip");
      // 受け取って渡す箇所は 1 つだけ（別の代入が増えたら落ちる）。
      expect(text.split("singleShotRoundTrip")).toHaveLength(2);
      return;
    }
    expect(text).not.toContain("singleShotRoundTrip");
  });
});
