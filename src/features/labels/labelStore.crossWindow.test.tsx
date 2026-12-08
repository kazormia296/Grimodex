// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { GridSceneCardContextMenu } from "@/features/grid/GridSceneCardContextMenu";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { changeNodeLabels, listNodeLabelIds } from "./labelApi";
import { useLabelStore } from "./labelStore";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

let browser: PersistentBrowserMock | undefined;

afterEach(() => {
  cleanup();
  useLabelStore.getState().resetForProject();
  browser?.close();
});

it("グリッドの右クリックでラベルを付けても、別の窓で付けたラベルは残る", async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  await invoke("db_execute", {
    sql: "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('scene', 'default-project', 'scene')",
    params: [],
    method: "run",
  });
  await invoke("db_execute", {
    sql: `INSERT INTO labels (id, project_id, name, color) VALUES
          ('local', 'default-project', 'この窓のラベル', 'red'),
          ('remote', 'default-project', '別の窓のラベル', 'blue')`,
    params: [],
    method: "run",
  });
  await useLabelStore.getState().load("default-project");
  await changeNodeLabels("scene", { add: ["remote"] });
  expect(await listNodeLabelIds("scene")).toEqual(["remote"]);
  expect(useLabelStore.getState().nodeLabels.scene ?? []).toEqual([]);

  render(
    <GridSceneCardContextMenu
      sceneId="scene"
      onOpenInEditor={vi.fn()}
      onAddBeat={vi.fn()}
      onDelete={vi.fn()}
    >
      <div>場面カード</div>
    </GridSceneCardContextMenu>,
  );
  fireEvent.contextMenu(screen.getByText("場面カード"));
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Label を付ける" }), {
    key: "ArrowRight",
  });
  fireEvent.click(
    await screen.findByRole("menuitemcheckbox", { name: "この窓のラベル" }),
  );
  await waitFor(() => {
    expect(
      screen.getByRole("menuitemcheckbox", { name: "この窓のラベル" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  expect((await listNodeLabelIds("scene")).sort()).toEqual(["local", "remote"]);
});

it("手元の一覧に無い紐づけも外し、重なった付け足しはどちらも残る", async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  await invoke("db_execute", {
    sql: `INSERT INTO labels (id, project_id, name, color, sort_order, created_at)
          VALUES ('a', 'default-project', 'A', '#000000', 0, 0),
                 ('b', 'default-project', 'B', '#000000', 1, 0),
                 ('c', 'default-project', 'C', '#000000', 2, 0)`,
    params: [],
    method: "run",
  });
  await invoke("db_execute", {
    sql: `INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
          VALUES ('scene2', 'default-project', 'scene', 'S', 'a0')`,
    params: [],
    method: "run",
  });
  useLabelStore.setState({ nodeLabels: {} });
  await changeNodeLabels("scene2", { add: ["a"] });
  const store = useLabelStore.getState();

  await Promise.all([
    store.changeNodeLabels("scene2", { add: ["b"] }),
    store.changeNodeLabels("scene2", { add: ["c"] }),
  ]);
  await store.changeNodeLabels("scene2", { remove: ["a"] });

  expect((await listNodeLabelIds("scene2")).sort()).toEqual(["b", "c"]);
});
