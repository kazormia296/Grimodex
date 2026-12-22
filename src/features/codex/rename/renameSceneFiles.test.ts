import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  flush: vi.fn(async () => {}),
  error: vi.fn(),
}));
vi.mock("@/features/external-mount/sceneFileRestore", () => ({
  readOverwritableSceneFile: h.read,
  writeRestoredSceneFile: h.write,
}));
vi.mock("@/features/external-mount/writeBack", () => ({
  flushWriteBacksForScenes: h.flush,
}));
vi.mock("sonner", () => ({ toast: { error: h.error } }));

import i18next from "@/lib/i18n";
import { useTreeStore } from "@/features/tree/treeStore";
import { dropChangedSceneFiles, withSceneFiles } from "./renameSceneFiles";
import type { RenameSourceText } from "./detectOccurrences";

const URI = "external-root://root/a.md";
const body = (refId: string, value: string) => ({
  kind: "scene-body",
  refId,
  value,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.read.mockResolvedValue("disk");
  h.write.mockResolvedValue(undefined);
  useTreeStore.setState({
    nodes: [
      { id: "file", title: "結び付けた場面", sourceUri: URI },
      { id: "db", title: "普通の場面", sourceUri: null },
    ],
  } as never);
});

describe("renameSceneFiles", () => {
  it("DB の書換えの後で、結び付けた場面の file にだけ反映後の本文を書く", async () => {
    const order: string[] = [];
    h.write.mockImplementation(async () => void order.push("write"));
    await withSceneFiles(
      [body("file", "before"), body("db", "before")],
      [body("file", "after"), body("db", "after")],
      async () => void order.push("commit"),
    );
    expect(h.read).toHaveBeenCalledExactlyOnceWith("file", URI, "before");
    expect(h.write).toHaveBeenCalledExactlyOnceWith(
      "file",
      URI,
      "after",
      "disk",
    );
    expect(order).toEqual(["commit", "write"]);
    expect(h.error).not.toHaveBeenCalled();
  });

  it("外と食い違う file は書かず、場面の名前を知らせる", async () => {
    h.read.mockResolvedValue(null);
    await withSceneFiles(
      [body("file", "before")],
      [body("file", "after")],
      async () => {},
    );
    expect(h.write).not.toHaveBeenCalled();
    expect(h.error).toHaveBeenCalledWith(
      i18next.t("codex.rename.fileNotWritten", { titles: "結び付けた場面" }),
    );
  });

  it("DB の書換えが失敗した時は、file を書かない", async () => {
    await expect(
      withSceneFiles(
        [body("file", "before")],
        [body("file", "after")],
        async () => {
          throw new Error("stale");
        },
      ),
    ).rejects.toThrow("stale");
    expect(h.write).not.toHaveBeenCalled();
  });

  it("反映の前に、食い違う場面を対象から外す", async () => {
    h.read.mockResolvedValue(null);
    const source = (refId: string) => ({
      source: {
        kind: "scene-body",
        refId,
        rawContent: "before",
      } as RenameSourceText,
    });
    const groups = new Map([
      ["file", source("file")],
      ["db", source("db")],
    ]);
    await dropChangedSceneFiles(groups);
    expect([...groups.keys()]).toEqual(["db"]);
    expect(h.error).toHaveBeenCalledWith(
      i18next.t("codex.rename.fileChanged", { titles: "結び付けた場面" }),
    );
  });
});
