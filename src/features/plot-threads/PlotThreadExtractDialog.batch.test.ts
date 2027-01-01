// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { loadPlotThreadExtractionScenes } from "./PlotThreadExtractDialog";
import { sceneHtml } from "@/lib/__fixtures__/sceneBodies";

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

describe("loadPlotThreadExtractionScenes", () => {
  it("HTML の言及を除いた本文から筋を抽出する", async () => {
    const scenes = await loadPlotThreadExtractionScenes(
      [{ id: "s1", title: "題" }],
      async () => new Map([["s1", sceneHtml]]),
    );
    expect(scenes[0].bodyText).toBe("前後\n");
  });

  it("uses one batch and preserves order plus missing-row behavior", async () => {
    const loadContents = vi.fn(async (sceneIds: string[]) => {
      expect(sceneIds).toEqual(["scene-a", "scene-b"]);
      return new Map([["scene-a", storedDoc("alpha")]]);
    });

    const result = await loadPlotThreadExtractionScenes(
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
        bodyText: "alpha\n",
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

  it("rejects a batch failure so the dialog keeps its existing error flow", async () => {
    const loadContents = vi.fn(async (_sceneIds: string[]) => {
      throw new Error("database unavailable");
    });

    await expect(
      loadPlotThreadExtractionScenes(
        [{ id: "scene-a", title: "First" }],
        loadContents,
      ),
    ).rejects.toThrow("database unavailable");
  });
});
