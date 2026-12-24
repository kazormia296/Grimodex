// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useSettingsStore } from "@/features/settings/settingsStore";
import type { Nir1RelatedScenesFetchResult } from "./nir1RelatedScenesFetchTypes";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  hook: vi.fn(),
  setSetting: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({
  invoke: h.invoke,
  isElectron: () => true,
}));
vi.mock("./useNir1RelatedScenes", () => ({ useNir1RelatedScenes: h.hook }));
vi.mock("./Nir1RelatedSceneRow", () => ({
  Nir1RelatedSceneRow: ({
    sceneTitle,
    ir,
  }: {
    sceneTitle: string;
    ir?: unknown;
  }) => (
    <div data-testid="related-row" data-ir={ir ? "yes" : "no"}>
      {sceneTitle}
    </div>
  ),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
import { RelatedScenesSection } from "./RelatedScenesSection";

const MAIN_LINE = {
  timeline: { kind: "exact", ref: "timeline:main" },
  worldline: { kind: "exact", ref: "worldline:prime" },
  narrativeLayer: { kind: "exact", ref: "layer:manuscript" },
};

function baseFetch(
  result: Nir1RelatedScenesFetchResult["result"],
): Nir1RelatedScenesFetchResult {
  return {
    status: "completed",
    rawStatus: "completed",
    origin: null,
    queryBinding: "qb",
    initialSnapshot: null,
    completion: null,
    rawScenes: [],
    result,
    session: null,
    timing: { tFetchMs: 0, tRawReadyMs: 1, tReturnMs: 1 },
  };
}

const unsupported = baseFetch({
  kind: "raw",
  scenes: [],
  ir: { status: "unavailable", reason: "unsupported-query" },
} as never);

function binding(marker: string, query: unknown = MAIN_LINE) {
  return {
    registry: {},
    registryRevision: 1,
    binding: {
      projectId: "project-1",
      sceneId: "scene-1",
      compatibilityMarker: marker,
      queryIdentity: query,
      materialConstraint: query,
      version: 1,
    },
  };
}

beforeEach(() => {
  h.invoke.mockReset();
  h.hook.mockReset();
  h.setSetting.mockReset();
  useTreeStore.setState({
    nodes: [{ id: "scene-1", projectId: "project-1", nodeType: "scene" }],
    activeSceneId: "scene-1",
  } as never);
  useWorkspaceStore.setState({ activeWorkspacePath: "/workspace" } as never);
  vi.spyOn(useSettingsStore.getState(), "set").mockImplementation(h.setSetting);
});
afterEach(cleanup);

it("shows the unset warning only inside the related scene confirmation", async () => {
  h.hook.mockReturnValue({
    sceneId: "scene-1",
    loading: false,
    fetch: unsupported,
  });
  const unknown = { kind: "unresolved", reason: "unset" };
  h.invoke.mockImplementation(async (command: string) => {
    if (command === "narrative_scene_scope_read")
      return binding("unknown", {
        timeline: unknown,
        worldline: unknown,
        narrativeLayer: unknown,
      });
    if (command === "narrative_scope_project_default_read")
      return {
        version: 1,
        default: {
          state: "set",
          queryIdentity: MAIN_LINE,
          materialConstraint: MAIN_LINE,
        },
      };
    throw new Error(command);
  });
  render(<RelatedScenesSection enabled />);
  const open = await screen.findByTestId(
    "scene-scope-apply-default",
    {},
    { timeout: 3000 },
  );
  expect(screen.queryByTestId("scene-scope-apply-unset-warning")).toBeNull();
  fireEvent.click(open);
  const dialog = within(screen.getByTestId("scene-scope-apply-confirm"));
  expect(
    dialog.queryByTestId("scene-scope-apply-unset-warning")?.textContent,
  ).toBe("editor.sceneDetail.scopeApplyUnsetWarning");
  expect(dialog.queryByTestId("scene-scope-apply-legacy-warning")).toBeNull();
});
