// @vitest-environment happy-dom
// 場面の本文を読めない時の小説の書き出し。
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { saveTextFile } from "@/lib/exportFile";
import i18next from "@/lib/i18n";
import { loadScenesFull } from "@/features/tree/api";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { NovelExportBody } from "./NovelExportDialog";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));
vi.mock("@/features/tree/api", () => ({ loadScenesFull: vi.fn() }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p",
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ title: "作品" }),
}));
vi.mock("@/features/codex/api", () => ({
  listCodexEntriesForContext: async () => [],
}));
vi.mock("@/features/codex/mentionNameResolver", () => ({
  currentCodexMentionResolver: () => undefined,
}));
vi.mock("@/features/editor/sceneContentStore", () => ({
  useSceneContentStore: { getState: () => ({ liveContent: {} }) },
}));
vi.mock("./ExportTree", () => ({
  ExportTree: () => null,
  buildInitialTreeState: () => ({
    checkedIds: new Set(["s1", "s2"]),
    expandedIds: new Set<string>(),
  }),
}));

const NODES = vi.hoisted(
  () =>
    [
      {
        id: "s1",
        parentId: null,
        nodeType: "scene",
        sortOrder: "a0",
        title: "一の場面",
        charCount: 1,
      },
      {
        id: "s2",
        parentId: null,
        nodeType: "scene",
        sortOrder: "a1",
        title: "二の場面",
        charCount: 1,
      },
    ] as unknown as TreeNodeData[],
);
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (s: unknown) => unknown) =>
    selector({ nodes: NODES, expandedIds: [] }),
}));

const GOOD = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "本文" }] }],
});

function scenes(entries: Record<string, string>) {
  vi.mocked(loadScenesFull).mockResolvedValue(
    new Map(
      Object.entries(entries).map(([id, content]) => [
        id,
        { content, unplacedBeatsDoc: "[]" },
      ]),
    ),
  );
}

async function submit() {
  render(<NovelExportBody onClose={vi.fn()} />);
  await act(async () => {
    fireEvent.click(screen.getByTestId("novel-export-submit"));
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18next.changeLanguage("ja");
  vi.mocked(saveTextFile).mockResolvedValue("作品.novel");
});

describe("NovelExportBody — 読めない本文", () => {
  it("普通の作品は書き出せる（本文の無い場面を含む）", async () => {
    scenes({ s1: GOOD, s2: "" });
    await submit();
    expect(toast.error).not.toHaveBeenCalled();
    expect(saveTextFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["読めない JSON", { s1: GOOD, s2: "{not json" }],
    ["描画できない doc", { s1: GOOD, s2: '{"type":"doc","content":[null]}' }],
    ["行が取れない場面", { s1: GOOD }],
  ] as Array<[string, Record<string, string>]>)(
    "%sがある時は、題名を示して止め、file を作らない",
    async (_, entries) => {
      scenes(entries);
      await submit();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "エクスポートに失敗しました: 二の場面",
      );
      expect(saveTextFile).not.toHaveBeenCalled();
    },
  );
});
