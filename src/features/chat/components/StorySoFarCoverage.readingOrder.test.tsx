// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import * as chatApi from "@/features/chat/chatApi";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import * as treeApi from "@/features/tree/api";
import * as policyGuard from "@/features/ai-policy/policyGuard";
import { useSceneStore } from "@/features/tree/store";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { StorySoFarCoverage } from "./StorySoFarCoverage";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

const NOW = "2026-01-01T00:00:00.000Z";

function node(
  overrides: Partial<TreeNodeData> &
    Pick<TreeNodeData, "id" | "nodeType" | "sortOrder">,
): TreeNodeData {
  return {
    projectId: "project-1",
    parentId: null,
    title: overrides.id,
    synopsis: null,
    intent: null,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("StorySoFarCoverage reading order", () => {
  afterEach(() => {
    cleanup();
    setCurrentWorkspaceIdentity(null);
    vi.restoreAllMocks();
  });

  it("generates only for preceding scenes in reading order, using their owner", async () => {
    vi.spyOn(policyGuard, "blockIfPolicyOff").mockReturnValue(false);
    const workspace = { path: "/a", openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    vi.spyOn(treeApi, "loadSceneContents").mockImplementationOnce(async () => {
      setCurrentWorkspaceIdentity({ path: "/b", openRevision: 2 });
      return new Map([["c1s1", "本文"]]);
    });
    const generate = vi
      .spyOn(chatApi, "generateSynopsisFromContent")
      .mockRejectedValue(new Error());
    // 章 2 の 1 場面目は sortOrder(a0) が現在場面(a1)より小さいが、読む順では後。
    useTreeStore.setState({
      nodes: [
        node({ id: "ch1", nodeType: "folder", sortOrder: "a0" }),
        node({ id: "ch2", nodeType: "folder", sortOrder: "a1" }),
        node({
          id: "c1s1",
          nodeType: "scene",
          parentId: "ch1",
          sortOrder: "a0",
        }),
        node({
          id: "c1s2",
          nodeType: "scene",
          parentId: "ch1",
          sortOrder: "a1",
        }),
        node({
          id: "c2s1",
          nodeType: "scene",
          parentId: "ch2",
          sortOrder: "a0",
          synopsis: "later chapter synopsis",
        }),
      ],
    } as never);
    useSceneStore.setState({ activeSceneId: "c1s2" } as never);

    render(<StorySoFarCoverage />);

    // 前にあるのは c1s1 だけ（あらすじなし）→ 0/1。章 2 を数えると 1/2 になる。
    fireEvent.click(screen.getByText("storySoFar: 0/1"));
    fireEvent.click(await screen.findByText("chat.storySoFar.generateAll"));
    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    expect(generate).toHaveBeenCalledWith("c1s1", "本文", {
      projectId: "project-1",
      workspace,
    });
  });

  it.each([
    ["本文を読む間", 0],
    ["1 件目の生成中", 1],
  ])(
    "%sに bodyWrite がオフになったら、残りを生成せず書かない",
    async (_, calls) => {
      let off = false;
      vi.spyOn(policyGuard, "blockIfPolicyOff").mockImplementation(() => off);
      const success = vi.spyOn(toast, "success");
      const warning = vi.spyOn(toast, "warning");
      vi.spyOn(treeApi, "loadSceneContents").mockImplementationOnce(
        async () => {
          off = calls === 0;
          return new Map(["s1", "s2"].map((id) => [id, "本文"]));
        },
      );
      const generate = vi
        .spyOn(chatApi, "generateSynopsisFromContent")
        .mockImplementation(async () => {
          off = true;
          return "あらすじ";
        });
      const updateSynopsis = vi.fn();
      useTreeStore.setState({
        nodes: ["s1", "s2", "s3"].map((id, index) =>
          node({ id, nodeType: "scene", sortOrder: `a${index}` }),
        ),
        updateSynopsis,
      } as never);
      useSceneStore.setState({ activeSceneId: "s3" } as never);

      render(<StorySoFarCoverage />);
      fireEvent.click(screen.getByText("storySoFar: 0/2"));
      fireEvent.click(await screen.findByText("chat.storySoFar.generateAll"));
      await waitFor(() =>
        expect(screen.queryByText("chat.storySoFar.generateAll")).toBeNull(),
      );
      expect(generate).toHaveBeenCalledTimes(calls);
      expect(updateSynopsis).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
    },
  );

  it("最後の場面の生成が失敗し、同時にオフになったら、保存も成功・警告の表示もしない", async () => {
    let off = false;
    vi.spyOn(policyGuard, "blockIfPolicyOff").mockImplementation(() => off);
    const warning = vi.spyOn(toast, "warning");
    const success = vi.spyOn(toast, "success");
    vi.spyOn(treeApi, "loadSceneContents").mockResolvedValueOnce(
      new Map([["s1", "本文"]]),
    );
    const generate = vi
      .spyOn(chatApi, "generateSynopsisFromContent")
      .mockImplementationOnce(async () => {
        off = true;
        throw new Error("blocked");
      });
    useTreeStore.setState({
      nodes: ["s1", "s2"].map((id, index) =>
        node({ id, nodeType: "scene", sortOrder: `a${index}` }),
      ),
      updateSynopsis: vi.fn(),
    } as never);
    useSceneStore.setState({ activeSceneId: "s2" } as never);

    render(<StorySoFarCoverage />);
    fireEvent.click(screen.getByText("storySoFar: 0/1"));
    fireEvent.click(await screen.findByText("chat.storySoFar.generateAll"));
    await waitFor(() =>
      expect(screen.queryByText("chat.storySoFar.generateAll")).toBeNull(),
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });
});
