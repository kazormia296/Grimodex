// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { SceneScopeEditor } from "./SceneScopeEditor";
import type { Constraint, ScopeRead } from "./sceneScopeTypes";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/lib/tauri", () => ({
  invoke: invokeMock,
  isElectron: () => true,
}));

vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: (
    selector: (state: { activeWorkspacePath: string }) => unknown,
  ) => selector({ activeWorkspacePath: "/workspace" }),
}));

vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: (selector: (state: { entries: never[] }) => unknown) =>
    selector({ entries: [] }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock("./SceneScopeFields", () => ({
  SceneScopeFields: ({
    onAxisChange,
  }: {
    onAxisChange: (
      group: "queryIdentity" | "materialConstraint",
      axis: "timeline" | "worldline" | "narrativeLayer",
      value: Constraint,
    ) => void;
  }) => (
    <>
      <button
        type="button"
        data-testid="scene-scope-test-edit"
        onClick={() =>
          onAxisChange("queryIdentity", "timeline", {
            kind: "exact",
            ref: "timeline:local",
          })
        }
      >
        Edit
      </button>
      <button
        type="button"
        data-testid="scene-scope-test-edit-pending"
        onClick={() =>
          onAxisChange("queryIdentity", "timeline", {
            kind: "exact",
            ref: "timeline:blocked",
          })
        }
      >
        Attempt pending edit
      </button>
    </>
  ),
}));
vi.mock("./SceneScopePrincipals", () => ({ SceneScopePrincipals: () => null }));
function node(id: string): TreeNodeData {
  return {
    id,
    nodeType: "scene",
    projectId: "project-1",
    title: id,
  } as TreeNodeData;
}

function scope(sceneId: string, version: number): ScopeRead {
  return {
    registry: {
      registryVersion: "narrative-scene-scope-registry/1",
      timelineRefs: [],
      worldlineRefs: [],
      narrativeLayerRefs: [],
    },
    registryRevision: 1,
    registrySourceToken: "registry-token",
    registryUpdatedAt: "2026-09-13T00:00:00.000Z",
    binding: {
      schemaVersion: 1,
      projectId: "project-1",
      sceneId,
      sceneIncarnationId: `incarnation-${sceneId}`,
      compatibilityMarker: "unknown",
      queryIdentity: {
        timeline: { kind: "unresolved", reason: "test" },
        worldline: { kind: "unresolved", reason: "test" },
        narrativeLayer: { kind: "unresolved", reason: "test" },
      },
      materialConstraint: {
        timeline: { kind: "any" },
        worldline: { kind: "any" },
        narrativeLayer: { kind: "any" },
      },
      knowledgeHolder: { kind: "reader" },
      audience: { kind: "reader" },
      version,
      sourceToken: `token-${sceneId}-${version}`,
      updatedAt: "2026-09-13T00:00:00.000Z",
    },
  };
}

import { MAIN_LINE_REFS, scopeDefaultAxes } from "@/lib/sceneScopeDefault";
afterEach(cleanup);
async function confirm(marker: "unknown" | "legacy-absent") {
  const read = scope("a", 1);
  read.binding.compatibilityMarker = marker;
  const axes = scopeDefaultAxes(MAIN_LINE_REFS);
  invokeMock.mockReset().mockImplementation(async (command: string) => {
    if (command === "narrative_scene_scope_read") return read;
    if (command === "narrative_scope_project_default_read")
      return {
        version: 1,
        default: {
          state: "set",
          queryIdentity: axes,
          materialConstraint: axes,
        },
      };
    throw new Error(command);
  });
  render(<SceneScopeEditor node={node("a")} />);
  const open = await screen.findByTestId(
    "scene-scope-apply-default",
    {},
    { timeout: 3000 },
  );
  expect(screen.queryByTestId("scene-scope-apply-unset-warning")).toBeNull();
  fireEvent.click(open);
  return within(screen.getByTestId("scene-scope-apply-confirm"));
}
it("shows only the unset warning when confirming an unset scene", async () => {
  const dialog = await confirm("unknown");
  expect(
    dialog.queryByTestId("scene-scope-apply-unset-warning")?.textContent,
  ).toBe("editor.sceneDetail.scopeApplyUnsetWarning");
  expect(screen.queryByTestId("scene-scope-apply-legacy-warning")).toBeNull();
});
it("shows only the earlier scene warning for an earlier scene", async () => {
  const dialog = await confirm("legacy-absent");
  expect(
    dialog.getByTestId("scene-scope-apply-legacy-warning").textContent,
  ).toBe("editor.sceneDetail.scopeApplyLegacyWarning");
  expect(screen.queryByTestId("scene-scope-apply-unset-warning")).toBeNull();
  expect(
    dialog.queryByText("editor.sceneDetail.scopeApplyUnsetWarning"),
  ).toBeNull();
});
