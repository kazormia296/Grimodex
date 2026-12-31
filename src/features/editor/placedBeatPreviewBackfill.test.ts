import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  backfillPlacedBeatPreview,
  fillPlacedBeatPreview,
} from "./placedBeatPreviewBackfill";

vi.mock("@/features/tree/api", () => ({
  savePlacedBeatPreviewOnly: vi.fn(),
}));

import { savePlacedBeatPreviewOnly } from "@/features/tree/api";

const binding = {
  kind: "tree" as const,
  id: "scene-1",
  nodeType: "scene" as const,
  storage: "database" as const,
  loadedVersion: 7,
};

describe("placed beat preview backfill", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTreeStore.setState({ nodePreviews: {} });
  });

  it("場面の欠けた控えを DB に一度保存し、新しい版を返す", async () => {
    vi.mocked(savePlacedBeatPreviewOnly).mockResolvedValue({
      contentVersion: 8,
      contentUpdatedAt: "2100-01-01T00:00:00.000Z",
    });

    await expect(
      backfillPlacedBeatPreview(binding, "project-1", '["枠"]'),
    ).resolves.toEqual({ ...binding, loadedVersion: 8 });
    expect(savePlacedBeatPreviewOnly).toHaveBeenCalledOnce();
    expect(savePlacedBeatPreviewOnly).toHaveBeenCalledWith("scene-1", {
      placedBeatPreview: '["枠"]',
      projectId: "project-1",
      baseVersion: 7,
    });
  });

  it("連続表示用の控えは空の store だけを補い、DB 保存しない", () => {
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
