import type { IdentityCorrectionSurfaceResolution } from "../../../../electron/shared/ipcContract";
import type { CodexStructureCatalogSnapshot } from "../codexStructureExtractionStore";
import { catalogRefForEntry } from "./identityCorrectionBinding";

type SceneResolution = IdentityCorrectionSurfaceResolution["byScene"][number];
type SceneGroup = {
  sceneIds: string[];
  byScene: SceneResolution[];
};

export function groupIdentityCorrectionScenes(
  byScene: IdentityCorrectionSurfaceResolution["byScene"],
  catalog: CodexStructureCatalogSnapshot,
  fallbackRef: string | null,
): SceneGroup[] | null {
  if (
    byScene.length === 0 ||
    byScene.some(
      ({ sceneId, outcome }) => sceneId === null || outcome.kind === "conflict",
    )
  ) {
    return null;
  }

  const unboundKey = Symbol("unbound");
  const groups = new Map<string | symbol, SceneGroup>();
  for (const scene of byScene) {
    const ref =
      scene.outcome.kind === "bound"
        ? catalogRefForEntry(catalog, scene.outcome.entryId)
        : null;
    const key = ref ?? fallbackRef ?? unboundKey;
    const group = groups.get(key) ?? { sceneIds: [], byScene: [] };
    group.sceneIds.push(scene.sceneId!);
    group.byScene.push(
      scene.outcome.kind === "bound" && ref === null
        ? { ...scene, outcome: { kind: "none" } }
        : scene,
    );
    groups.set(key, group);
  }

  return groups.size > 1 ? [...groups.values()] : null;
}
