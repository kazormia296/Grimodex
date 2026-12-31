// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { loadChronicleExtractionScenes } from "./ChronicleExtractDialog";

function storedDoc(text: string): string {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text }],
      },
    ],
  });
}

describe("loadChronicleExtractionScenes", () => {
  it("uses one batch and preserves order plus missing-row behavior", async () => {
    const loadContents = vi.fn(async (sceneIds: string[]) => {
      expect(sceneIds).toEqual(["scene-a", "scene-b"]);
      return new Map([["scene-a", storedDoc("alpha")]]);
    });

    const result = await loadChronicleExtractionScenes(
      [
        { id: "scene-a", title: "First" },
        { id: "scene-b", title: "Missing" },
      ],
      loadContents,
    );

    expect(loadContents).toHaveBeenCalledOnce();
    expect(result).toEqual([
      {
        sceneId: "scene-a",
        title: "First",
        bodyText: "alpha",
        orderIndex: 0,
      },
      {
        sceneId: "scene-b",
        title: "Missing",
        bodyText: "",
        orderIndex: 1,
      },
    ]);
  });

  it("対象の場面の親文字だけを取り出し、取得結果に混じった対象外の場面は含めない", async () => {
    const ruby = (base: string) =>
      JSON.stringify({
        type: "paragraph",
        content: [{ type: "ruby", attrs: { base, annotation: "よみ" } }],
      });
    const result = await loadChronicleExtractionScenes(
      [{ id: "selected", title: "駅" }],
      async () =>
        new Map([
          ["selected", ruby("東京")],
          ["other", ruby("対象外")],
        ]),
    );
    expect(result.map((scene) => scene.bodyText)).toEqual(["東京"]);
  });

  it("rejects a batch failure so the dialog keeps its existing error flow", async () => {
    const loadContents = vi.fn(async (_sceneIds: string[]) => {
      throw new Error("database unavailable");
    });

    await expect(
      loadChronicleExtractionScenes(
        [{ id: "scene-a", title: "First" }],
        loadContents,
      ),
    ).rejects.toThrow("database unavailable");
  });
});
