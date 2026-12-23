// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scopeDefaultAxes } from "@/lib/sceneScopeDefault";
import { SceneScopeDefaultActions } from "./SceneScopeDefaultActions";
import type { Binding } from "./sceneScopeTypes";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const axes = scopeDefaultAxes({
  timeline: "timeline:local",
  worldline: "worldline:other",
  narrativeLayer: "layer:inner",
});
const unknown = { kind: "unresolved", reason: "unset" } as const;
const binding: Binding = {
  schemaVersion: 1,
  projectId: "p",
  sceneId: "s",
  sceneIncarnationId: "incarnation",
  compatibilityMarker: "unknown",
  queryIdentity: {
    timeline: unknown,
    worldline: unknown,
    narrativeLayer: unknown,
  },
  materialConstraint: {
    timeline: { kind: "any" },
    worldline: { kind: "any" },
    narrativeLayer: { kind: "any" },
  },
  knowledgeHolder: { kind: "reader" },
  audience: { kind: "reader" },
  version: 1,
  sourceToken: "test",
  updatedAt: "2026-09-13T00:00:00.000Z",
};
const writes = () =>
  invoke.mock.calls.filter(
    ([command]) => command === "narrative_scene_scope_update",
  );

beforeEach(async () => {
  invoke.mockReset().mockImplementation(async (command: string) => {
    switch (command) {
      case "narrative_scope_project_default_read":
        return {
          version: 3,
          default: {
            state: "set",
            queryIdentity: axes,
            materialConstraint: axes,
          },
        };
      case "narrative_scene_scope_read":
        return { binding };
      case "narrative_scene_scope_update":
        return {};
      default:
        throw new Error(command);
    }
  });
  await act(async () => {
    render(
      <SceneScopeDefaultActions
        workspacePath="/workspace"
        binding={binding}
        onApplied={vi.fn()}
      />,
    );
  });
});
afterEach(cleanup);

async function click(button: HTMLElement) {
  await act(async () => {
    fireEvent.click(button);
  });
}

it("does not write on read, confirmation display or cancellation", async () => {
  expect(writes()).toHaveLength(0);
  await click(screen.getByTestId("scene-scope-apply-default"));
  expect(screen.getByTestId("scene-scope-apply-confirm")).toBeTruthy();
  expect(writes()).toHaveLength(0);
  await click(screen.getByText("common.cancel"));
  expect(screen.queryByTestId("scene-scope-apply-confirm")).toBeNull();
  expect(writes()).toHaveLength(0);
});

it("writes the saved axes once to the confirmed scene as explicit", async () => {
  await click(screen.getByTestId("scene-scope-apply-default"));
  expect(writes()).toHaveLength(0);
  await click(screen.getByTestId("scene-scope-apply-run"));
  expect(writes()).toHaveLength(1);
  expect(writes()[0][1]).toMatchObject({
    expectedWorkspacePath: "/workspace",
    payload: {
      projectId: "p",
      sceneId: "s",
      scope: {
        compatibilityMarker: "explicit",
        queryIdentity: axes,
        materialConstraint: axes,
      },
    },
  });
});
