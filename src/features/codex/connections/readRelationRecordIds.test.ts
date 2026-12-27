import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

import { invoke } from "@/lib/tauri";
import { readRelationRecordIds } from "./readRelationRecordIds";

const invokeMock = vi.mocked(invoke);
const command = "codex_relation_extraction_record_ids";

describe("readRelationRecordIds", () => {
  beforeEach(() => invokeMock.mockReset());

  it("番号の配列だけを受け取る", async () => {
    invokeMock.mockResolvedValue(["r1", "r2"]);
    await expect(readRelationRecordIds("p1")).resolves.toEqual(["r1", "r2"]);
    expect(invokeMock).toHaveBeenCalledWith(command, { projectId: "p1" });
  });

  it("配列でない値や失敗は投げ、空の一覧にしない", async () => {
    invokeMock.mockResolvedValue(["r1", 2]);
    await expect(readRelationRecordIds("p1")).rejects.toThrow(TypeError);
    invokeMock.mockResolvedValue({ ids: [] });
    await expect(readRelationRecordIds("p1")).rejects.toThrow(TypeError);
    const failure = new Error("backend failure");
    invokeMock.mockRejectedValueOnce(failure);
    const error = await readRelationRecordIds("p1").catch(
      (caught: unknown) => caught,
    );
    expect(error).toBe(failure);
    const source = readFileSync(
      resolve(
        process.cwd(),
        "src/features/codex/connections/readRelationRecordIds.ts",
      ),
      "utf8",
    );
    expect(source).toContain("await invoke(");
    expect(source).not.toMatch(/\bcatch\b/);
  });

  it("この読みを呼ぶのは画面の口の 1 か所だけ", () => {
    const files = execFileSync("git", ["ls-files", "src", "electron"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter(
        (file) => /\.tsx?$/.test(file) && !/\.test\.|\.spec\./.test(file),
      );
    const hits = files.filter((file) =>
      readFileSync(resolve(process.cwd(), file), "utf8").includes(command),
    );
    expect(hits.sort()).toEqual(
      [
        "electron/main/profileEgress.ts",
        "electron/shared/ipcContract.ts",
        "src/features/codex/connections/readRelationRecordIds.ts",
      ].sort(),
    );
  });
});
