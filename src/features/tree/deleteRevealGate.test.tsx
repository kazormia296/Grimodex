// @vitest-environment happy-dom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

import { askDeleteConfirm } from "./deleteRevealGate";
import { useTreeStore } from "./treeStore";

const SCENE_A = { id: "scene-a", parentId: null, nodeType: "scene" };
const SCENE_B = { id: "scene-b", parentId: null, nodeType: "scene" };

function reveals(...scenes: string[]) {
  return scenes.map((scene, index) => ({
    id: `event-${index}`,
    authorRevealSceneId: scene,
    revealSceneId: null,
  }));
}

beforeEach(() => {
  listEventsMock.mockReset();
  useTreeStore.setState({
    projectId: "proj-gate",
    nodes: [SCENE_A, SCENE_B] as never,
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("askDeleteConfirm", () => {
  it("continues without a dialog when no events use the scene", async () => {
    listEventsMock.mockResolvedValue(reveals());
    await expect(
      askDeleteConfirm({ ids: [SCENE_A.id], projectId: "proj-gate" }),
    ).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the count and resolves true on confirm", async () => {
    listEventsMock.mockResolvedValue(reveals(SCENE_A.id, SCENE_A.id));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/2 件あります/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(answer).resolves.toBe(true);
  });

  it("shows the unknown text when the events cannot be read", async () => {
    listEventsMock.mockRejectedValue(new Error("read failed"));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/確かめられませんでした/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    await expect(answer).resolves.toBe(false);
  });

  it("resolves false on cancel", async () => {
    listEventsMock.mockResolvedValue(reveals(SCENE_A.id));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    await expect(answer).resolves.toBe(false);
  });

  it("returns focus to the element that was focused before the confirm opened", async () => {
    const opener = document.createElement("button");
    opener.textContent = "opener";
    document.body.appendChild(opener);
    opener.focus();
    listEventsMock.mockResolvedValue(reveals(SCENE_A.id));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    await expect(answer).resolves.toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
  });

  it("recounts on confirm and updates the dialog instead of deleting when the count changed", async () => {
    listEventsMock.mockResolvedValue(reveals(SCENE_A.id));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    await screen.findByRole("dialog");
    expect(screen.getByText(/1 件あります/)).toBeInTheDocument();

    // 確認の間に、別の出来事がこの場面を開示場面にした。
    listEventsMock.mockResolvedValue(
      reveals(SCENE_A.id, SCENE_A.id, SCENE_A.id),
    );
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await waitFor(() =>
      expect(screen.getByText(/3 件あります/)).toBeInTheDocument(),
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // 新しい値で確定すると、削除して続ける。
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(answer).resolves.toBe(true);
  });

  it("follows the descendants of a folder when the folder changes before confirm", async () => {
    useTreeStore.setState({
      nodes: [
        { id: "folder", parentId: null, nodeType: "folder" },
        { id: "child", parentId: "folder", nodeType: "scene" },
      ] as never,
    });
    listEventsMock.mockResolvedValue(reveals("child"));
    const answer = askDeleteConfirm({
      ids: ["folder"],
      projectId: "proj-gate",
    });
    await screen.findByRole("dialog");
    expect(screen.getByText(/1 件あります/)).toBeInTheDocument();

    // 確認の間に、配下に別の場面が増えた（その場面は開示場面の対象）。
    act(() => {
      useTreeStore.setState({
        nodes: [
          { id: "folder", parentId: null, nodeType: "folder" },
          { id: "child", parentId: "folder", nodeType: "scene" },
          { id: "child-2", parentId: "folder", nodeType: "scene" },
        ] as never,
      });
    });
    listEventsMock.mockResolvedValue(reveals("child", "child-2"));
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await waitFor(() =>
      expect(screen.getByText(/2 件あります/)).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(answer).resolves.toBe(true);
  });
});

describe("askDeleteConfirm with a changed project", () => {
  it("returns false and opens no dialog when the project changes while counting", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    // 数えている間に作品が切り替わった（古い要求）。
    useTreeStore.setState({ projectId: "proj-other" });
    finish(reveals(SCENE_A.id));
    await expect(answer).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not delete when the project changes during the confirm recount", async () => {
    listEventsMock.mockResolvedValueOnce(reveals(SCENE_A.id));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    useTreeStore.setState({ projectId: "proj-other" });
    finish(reveals(SCENE_A.id));
    await expect(answer).resolves.toBe(false);
  });
});

describe("askDeleteConfirm counts from the tree after the events", () => {
  it("counts a scene that was added while the events were being read", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    useTreeStore.setState({
      nodes: [
        SCENE_A,
        { id: "scene-a-child", parentId: SCENE_A.id, nodeType: "scene" },
      ] as never,
    });
    finish(reveals("scene-a-child"));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/1 件あります/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(answer).resolves.toBe(true);
  });
});

describe("askDeleteConfirm when the count drops to zero", () => {
  it("resolves true without asking again, as for a scene that no event uses", async () => {
    listEventsMock.mockResolvedValueOnce(reveals(SCENE_A.id, SCENE_A.id));
    const answer = askDeleteConfirm({
      ids: [SCENE_A.id],
      projectId: "proj-gate",
    });
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/2 件あります/)).toBeInTheDocument();

    // 確定の時に数え直すと、件数は 0 になっている（開示の印が外れた）。
    listEventsMock.mockResolvedValueOnce([]);
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(answer).resolves.toBe(true);
  });
});
