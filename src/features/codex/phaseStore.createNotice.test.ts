import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import * as phaseApi from "./phaseApi";
import { usePhaseStore } from "./phaseStore";

afterEach(() => {
  vi.restoreAllMocks();
  usePhaseStore.getState().resetForProject();
});

it("時期の作成時に保存が失敗したことを知らせる", async () => {
  const failure = new Error("保存失敗");
  vi.spyOn(phaseApi, "createPhase").mockRejectedValueOnce(failure);
  const notice = vi.spyOn(toast, "error").mockReturnValue(1);

  const creation = usePhaseStore.getState().createPhase({
    entryId: "entry",
    label: "時期",
    anchorNodeId: "scene",
    contextModeOverride: "hidden",
  });

  await expect(creation).rejects.toBe(failure);
  expect(notice).toHaveBeenCalled();
  expect(notice).toHaveBeenCalledTimes(1);
});
