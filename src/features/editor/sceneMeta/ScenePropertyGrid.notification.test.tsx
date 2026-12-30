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
import { useSettingsStore } from "@/features/settings/settingsStore";
import * as treeApi from "@/features/tree/api";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { SceneMetaChipRow } from "../SceneMetaChipRow";
import { ScenePropertyGrid } from "./ScenePropertyGrid";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
// 画面には場面が残っているが、保存時の再検索では該当する行がない。
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn(async () => ({ rows: [] })) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useTreeStore.setState(useTreeStore.getInitialState());
  useCodexStore.setState(useCodexStore.getInitialState());
  useGlobalHistoryStore.setState(useGlobalHistoryStore.getInitialState());
});

const pov = { field: "視点", name: "人物A", patch: { povCharacterId: null } };
const location = { field: "場所", name: "場所A", patch: { locationId: null } };

it.each([
  { surface: "詳細パネル", ...pov },
  { surface: "詳細パネル", ...location },
  { surface: "チップ行", ...pov },
  { surface: "チップ行", ...location },
])(
  "$surface で $field の指定を外すとき、保存先に場面がなければ通知する",
  async ({ surface, name, patch }) => {
    const node = {
      id: "scene-1",
      projectId: "project-1",
      nodeType: "scene",
      povCharacterId: "character-1",
      locationId: "location-1",
    } as TreeNodeData;
    useTreeStore.setState({
      nodes: [node],
      projectId: node.projectId,
      activeSceneId: node.id,
    });
    useCodexStore.setState({
      entries: [
        { id: node.povCharacterId, type: "character", name: "人物A" },
        { id: node.locationId, type: "location", name: "場所A" },
      ] as CodexEntry[],
    });
    const save = vi.spyOn(treeApi, "updateNode");
    if (surface === "チップ行") {
      useSettingsStore.setState({
        cache: { "editor.sceneMetaPanelOpen": "false" },
      });
      render(<SceneMetaChipRow />);
    } else {
      render(<ScenePropertyGrid node={node} />);
    }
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
