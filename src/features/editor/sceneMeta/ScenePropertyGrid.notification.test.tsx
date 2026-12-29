// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import i18next from "i18next";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import type { CodexEntry } from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import * as treeApi from "@/features/tree/api";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { ScenePropertyGrid } from "./ScenePropertyGrid";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
// 画面には場面が残っているが、保存時の再検索では該当する行がない。
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn(async () => ({ rows: [] })) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useTreeStore.setState(useTreeStore.getInitialState());
  useCodexStore.setState(useCodexStore.getInitialState());
  useGlobalHistoryStore.setState(useGlobalHistoryStore.getInitialState());
});

it.each([
  { field: "視点", name: "人物A", patch: { povCharacterId: null } },
  { field: "場所", name: "場所A", patch: { locationId: null } },
])(
  "$field の指定を外すとき、保存先に場面がなければ通知する",
  async ({ name, patch }) => {
    const node = {
      id: "scene-1",
      projectId: "project-1",
      nodeType: "scene",
      povCharacterId: "character-1",
      locationId: "location-1",
    } as TreeNodeData;
    useTreeStore.setState({ nodes: [node], projectId: node.projectId });
    useCodexStore.setState({
      entries: [
        { id: node.povCharacterId, type: "character", name: "人物A" },
        { id: node.locationId, type: "location", name: "場所A" },
      ] as CodexEntry[],
    });
    const save = vi.spyOn(treeApi, "updateNode");
    render(<ScenePropertyGrid node={node} />);
    fireEvent.click(screen.getByRole("button", { name }));
    const clear = await screen.findByText(
      i18next.t("editor.sceneDetail.clearSelection"),
    );
    await act(async () => {
      fireEvent.click(clear);
    });

    expect(save).toHaveBeenCalledWith(node.id, patch);
    expect(invoke).toHaveBeenCalledWith(
      "db_execute",
      expect.objectContaining({ params: [node.id] }),
    );
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("mobileWorkspace.scenes.actionFailed"),
    );
  },
);
