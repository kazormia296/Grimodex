import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/trash-bin/retention", () => ({
  loadTrashForProject: vi.fn(async () => undefined),
}));

import { loadTrashForProject } from "@/features/trash-bin/retention";
import { projectLifecycleParticipants } from "./defaultProjectLifecycle";

describe("opening a Project", () => {
  it("prunes the expired Trash of that Project while loading it", async () => {
    const trash = projectLifecycleParticipants.find(
      (participant) => participant.id === "trash-load",
    );
    await trash?.hydrateOptional?.({
      projectId: "project-a",
      workspaceOpenRevision: 1,
    });
    expect(loadTrashForProject).toHaveBeenCalledWith("project-a");
  });
});
