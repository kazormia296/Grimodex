import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import { fillPlacedBeatPreview } from "./placedBeatPreviewBackfill";

vi.mock("@/features/tree/api", () => ({
  savePlacedBeatPreviewOnly: vi.fn(),
}));

describe("fillPlacedBeatPreview", () => {
  beforeEach(() => {
    useTreeStore.setState({ nodePreviews: {} });
  });

  it("空の控えだけを本文 JSON から store に補い、保存しない", async () => {
    const { savePlacedBeatPreviewOnly } = await import("@/features/tree/api");
    const doc = {
      type: "doc",
      content: [{ type: "sceneBeat", content: [{ type: "text", text: "枠" }] }],
    };

    fillPlacedBeatPreview("scene-1", doc);

    expect(useTreeStore.getState().nodePreviews["scene-1"]?.placed).toBe(
      '["枠"]',
    );
    expect(savePlacedBeatPreviewOnly).not.toHaveBeenCalled();
  });

  it("既存の控えを上書きしない", () => {
    useTreeStore.getState().setNodePreview("scene-1", { placed: '["既存"]' });

    fillPlacedBeatPreview("scene-1", { type: "doc", content: [] });

    expect(useTreeStore.getState().nodePreviews["scene-1"]?.placed).toBe(
      '["既存"]',
    );
  });
});
