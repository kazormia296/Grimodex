// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { toast } from "sonner";
import * as chat from "@/features/chat/chatApi";
import * as saves from "@/features/editor/editorSaveRegistry";
import * as projects from "@/features/project/api";
import { useProjectStore } from "@/features/project/projectStore";
import * as tree from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { getPromptCatalog } from "@/prompts/index";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import * as api from "./api";
import { PlotThreadExtractDialog } from "./PlotThreadExtractDialog";
import { usePlotThreadStore } from "./plotThreadStore";

const usage = vi.hoisted(() => vi.fn());
vi.mock("@/db/client", () => ({ db: { insert: () => ({ values: usage }) } }));

const contents = new Map([
  [
    "s1",
    JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "本文A" }] },
      ],
    }),
  ],
]);
const response = {
  text: JSON.stringify({
    threads: [
      {
        name: "候補A",
        markers: [{ evidenceSceneId: "s1", phaseType: "introduce" }],
      },
    ],
  }),
  thinkingBlocks: [],
  inputTokens: 12,
  outputTokens: 3,
};
const onOpenChange = vi.fn();

function selectProject(projectId: string) {
  useProjectStore.setState({ currentProjectId: projectId });
  seedWritableProject();
  useTreeStore.setState({
    projectId,
    activeSceneId: "s1",
    nodes: [
      makeNodeData({ id: "folder", projectId, nodeType: "folder" }),
      makeNodeData({ id: "s1", projectId, parentId: "folder", title: "場面" }),
    ],
  });
  usePlotThreadStore.getState().resetForProject(projectId);
}

function switchToB(target: "作品" | "作業場") {
  act(() => {
    if (target === "作品") selectProject("B");
    else useWorkspaceStore.setState({ activeWorkspacePath: "/other" });
  });
}

function pause<T>(result: T) {
  let release!: () => void;
  const pending = new Promise<T>((resolve) => {
    release = () => resolve(result);
  });
  return { pending, finish: () => act(async () => release()) };
}

const folder = () => screen.getByRole("combobox");
const importButton = () => screen.getByRole("button", { name: "取り込む" });
async function analyze() {
  render(<PlotThreadExtractDialog open onOpenChange={onOpenChange} />);
  fireEvent.change(folder(), { target: { value: "folder" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "解析" }));
  });
}

async function importCandidates() {
  await act(async () => {
    fireEvent.click(importButton());
  });
}

function expectNoResult() {
  expect(screen.queryByText("候補A")).not.toBeInTheDocument();
  expect(toast.error).not.toHaveBeenCalled();
}

beforeEach(async () => {
  await i18next.changeLanguage("ja");
  vi.clearAllMocks();
  useWorkspaceStore.setState({
    activeWorkspacePath: "/workspace",
    workspaceSwitchInProgress: false,
  });
  selectProject("A");
  vi.spyOn(toast, "error");
  vi.spyOn(toast, "warning");
  vi.spyOn(toast, "success");
  vi.spyOn(saves, "saveScene").mockResolvedValue(undefined);
  vi.spyOn(tree, "loadSceneContents").mockResolvedValue(contents);
  vi.spyOn(projects, "getProject").mockImplementation(async (id) =>
    useProjectStore.getState().projects.find((project) => project.id === id),
  );
  vi.spyOn(chat, "sendChatMessageWithThinking").mockResolvedValue(response);
  const row = { id: "thread", version: 0, createdAt: "", updatedAt: "" };
  const lineage = { maintenanceTransactionId: "transaction" };
  vi.spyOn(api, "createPlotThread").mockImplementation(async (data) =>
    attachNativeMutationMetadata(
      {
        ...row,
        color: null,
        description: null,
        startNodeId: null,
        endNodeId: null,
        ...data,
      },
      lineage,
    ),
  );
  vi.spyOn(api, "createPlotThreadLink").mockImplementation(async (data) =>
    attachNativeMutationMetadata(
      {
        ...row,
        note: null,
        sortOrder: null,
        semanticKey: "",
        ...data,
      },
      lineage,
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(["作品", "作業場"] as const)("%s の切替", (target) => {
  it("保存中なら本文を読まず、送信しない", async () => {
    const save = pause(undefined);
    vi.mocked(saves.saveScene).mockReturnValueOnce(save.pending);
    await analyze();
    expect(saves.saveScene).toHaveBeenCalledWith("s1");
    switchToB(target);
    await save.finish();
    expect(chat.sendChatMessageWithThinking).not.toHaveBeenCalled();
    expect(tree.loadSceneContents).not.toHaveBeenCalled();
    expectNoResult();
  });

  it("候補表示後なら選択と候補を消して取り込まない", async () => {
    await analyze();
    expect(screen.getByText("候補A")).toBeInTheDocument();
    switchToB(target);
    await importCandidates();
    expect(api.createPlotThread).not.toHaveBeenCalled();
    expect(folder()).toHaveValue("");
    expect(importButton()).toBeDisabled();
    expectNoResult();
  });
});

it("作業場の切替中は解析を開始せず通知もしない", async () => {
  useWorkspaceStore.setState({ workspaceSwitchInProgress: true });
  await analyze();
  expect(saves.saveScene).not.toHaveBeenCalled();
  expectNoResult();
});

it("解析開始時にツリーと現在の作品が異なれば本文を読まない", async () => {
  useProjectStore.setState({ currentProjectId: "B" });
  await analyze();
  expect(tree.loadSceneContents).not.toHaveBeenCalled();
  expect(chat.sendChatMessageWithThinking).not.toHaveBeenCalled();
  expectNoResult();
});

it("本文の読み込み中に作品が替わったら送信しない", async () => {
  const load = pause(contents);
  vi.mocked(tree.loadSceneContents).mockReturnValueOnce(load.pending);
  await analyze();
  expect(tree.loadSceneContents).toHaveBeenCalledWith(["s1"]);
  switchToB("作品");
  await load.finish();
  expect(chat.sendChatMessageWithThinking).not.toHaveBeenCalled();
  expectNoResult();
});

it("本文の読み込みが切替後に失敗しても通知しない", async () => {
  const load = pause(undefined);
  vi.mocked(tree.loadSceneContents).mockImplementationOnce(async () => {
    await load.pending;
    throw new Error();
  });
  await analyze();
  expect(tree.loadSceneContents).toHaveBeenCalledOnce();
  switchToB("作品");
  await load.finish();
  expectNoResult();
});

it("作業場の切替の途中で本文の読み込みが失敗しても通知しない", async () => {
  const load = pause(undefined);
  vi.mocked(tree.loadSceneContents).mockImplementationOnce(async () => {
    await load.pending;
    throw new Error();
  });
  await analyze();
  act(() => useWorkspaceStore.setState({ workspaceSwitchInProgress: true }));
  await load.finish();
  expect(toast.error).not.toHaveBeenCalled();
});

it("応答待ちで作品が替わっても監査と使用量は A に付き、候補は出ない", async () => {
  const reply = pause(response);
  vi.mocked(chat.sendChatMessageWithThinking).mockReturnValueOnce(
    reply.pending,
  );
  await analyze();
  expect(chat.sendChatMessageWithThinking).toHaveBeenCalledOnce();
  switchToB("作品");
  await reply.finish();
  expect(
    vi.mocked(chat.sendChatMessageWithThinking).mock.calls[0]![1],
  ).toMatchObject({
    projectId: "A",
    expectedWorkspacePath: "/workspace",
    pathId: "plot_thread_propose",
    metadata: { operationScopeId: "plot_thread_propose" },
  });
  expect(usage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      projectId: "A",
      surface: "plot_thread_extract",
      tokensIn: 12,
      tokensOut: 3,
    }),
  );
  expectNoResult();
});

it("現在の作品がツリーより先に替わったら、応答を表示しない", async () => {
  const reply = pause(response);
  vi.mocked(chat.sendChatMessageWithThinking).mockReturnValueOnce(
    reply.pending,
  );
  await analyze();
  expect(chat.sendChatMessageWithThinking).toHaveBeenCalledOnce();
  act(() => useProjectStore.setState({ currentProjectId: "B" }));
  await reply.finish();
  expectNoResult();
});

it("作業場の切替開始から再描画までの間も書き込まない", async () => {
  await analyze();
  expect(importButton()).toBeEnabled();
  act(() => useWorkspaceStore.setState({ workspaceSwitchInProgress: true }));
  await importCandidates();
  expect(api.createPlotThread).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();
});

it("取り込み中に別の作品を経て戻ったら、結果は知らせるが、新しい窓は変えない", async () => {
  const write = pause(undefined);
  const create = vi.mocked(api.createPlotThreadLink).getMockImplementation()!;
  vi.mocked(api.createPlotThreadLink).mockImplementationOnce(
    async (...args) => {
      await write.pending;
      return create(...args);
    },
  );
  await analyze();
  await importCandidates();
  expect(api.createPlotThreadLink).toHaveBeenCalledOnce();
  switchToB("作品");
  act(() => selectProject("A"));
  await write.finish();
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledOnce();
  expect(toast.warning).not.toHaveBeenCalled();
  expectNoResult();
});

const aborted =
  "プロジェクトまたはワークスペースが切り替わったため、取り込みを中断しました。";
const created = (n: number, failed = 0) =>
  `${n}本を取り込み、0件をスキップ、${failed}件が失敗しました`;

it("取り込みの途中で別の作品に切り替わったら、入った分と中断を知らせる", async () => {
  vi.mocked(chat.sendChatMessageWithThinking).mockResolvedValueOnce({
    ...response,
    text: JSON.stringify({
      threads: ["候補A", "候補B"].map((name) => ({
        name,
        markers: [{ evidenceSceneId: "s1", phaseType: "introduce" }],
      })),
    }),
  });
  const link = pause(undefined);
  const create = vi.mocked(api.createPlotThreadLink).getMockImplementation()!;
  vi.mocked(api.createPlotThreadLink).mockImplementationOnce(
    async (...args) => {
      await link.pending;
      return create(...args);
    },
  );
  await analyze();
  await importCandidates();
  switchToB("作品");
  await link.finish();
  expect(api.createPlotThread).toHaveBeenCalledOnce();
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(created(1), {
    description: aborted,
  });
  expect(onOpenChange).not.toHaveBeenCalled();
});

describe("窓の部品が外れた後", () => {
  it("取り込みの成功を知らせる", async () => {
    const link = pause(undefined);
    const create = vi.mocked(api.createPlotThreadLink).getMockImplementation()!;
    vi.mocked(api.createPlotThreadLink).mockImplementationOnce(
      async (...args) => {
        await link.pending;
        return create(...args);
      },
    );
    await analyze();
    await importCandidates();
    cleanup();
    await link.finish();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(
      "1本のスレッドを取り込みました",
    );
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("取り込みの部分失敗を知らせる", async () => {
    const link = pause(undefined);
    vi.mocked(api.createPlotThreadLink).mockImplementationOnce(async () => {
      await link.pending;
      throw new Error();
    });
    await analyze();
    await importCandidates();
    cleanup();
    await link.finish();
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      created(1, 1),
      undefined,
    );
  });

  it("送信の失敗を知らせる", async () => {
    const reply = pause(undefined);
    vi.mocked(chat.sendChatMessageWithThinking).mockImplementationOnce(
      async () => {
        await reply.pending;
        throw new Error();
      },
    );
    await analyze();
    cleanup();
    await reply.finish();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("抽出に失敗しました");
  });
});

it("切替の途中で全部入ったら、成功を知らせて窓を閉じる", async () => {
  const link = pause(undefined);
  const create = vi.mocked(api.createPlotThreadLink).getMockImplementation()!;
  vi.mocked(api.createPlotThreadLink).mockImplementationOnce(
    async (...args) => {
      await link.pending;
      return create(...args);
    },
  );
  await analyze();
  await importCandidates();
  act(() => useWorkspaceStore.setState({ workspaceSwitchInProgress: true }));
  await link.finish();
  expect(toast.success).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it("全部入った後に別の作業場へ替わっていたら、知らせず、窓も閉じない", async () => {
  const write = pause(undefined);
  const { importPlotThreads } = usePlotThreadStore.getState();
  onTestFinished(() => usePlotThreadStore.setState({ importPlotThreads }));
  usePlotThreadStore.setState({
    importPlotThreads: async () => {
      await write.pending;
      return { createdThreads: [], skipped: [], failed: [], aborted: false };
    },
  } as never);
  await analyze();
  await importCandidates();
  switchToB("作業場");
  await write.finish();
  expect(toast.success).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
});

it.each(["窓あり", "窓なし", "切替の途中", "切替"])(
  "取り込みが投げた時、切り替えていなければ知らせる: %s",
  async (after) => {
    const write = pause(undefined);
    const { importPlotThreads } = usePlotThreadStore.getState();
    onTestFinished(() => usePlotThreadStore.setState({ importPlotThreads }));
    usePlotThreadStore.setState({
      importPlotThreads: async () => {
        await write.pending;
        throw new Error();
      },
    });
    await analyze();
    await importCandidates();
    if (after === "切替") switchToB("作業場");
    if (after === "切替の途中")
      act(() =>
        useWorkspaceStore.setState({ workspaceSwitchInProgress: true }),
      );
    if (after === "窓なし") cleanup();
    await write.finish();
    expect(vi.mocked(toast.error).mock.calls).toEqual(
      after === "切替" ? [] : [["取り込みを完了できませんでした"]],
    );
  },
);

it("同じ作品なら従来の本文と指示で送信し、候補を A に一度取り込んで閉じる", async () => {
  await analyze();
  expect(screen.getByRole("button", { name: "解析" })).toBeEnabled();
  expect(projects.getProject).toHaveBeenCalledWith("A");
  expect(chat.sendChatMessageWithThinking).toHaveBeenCalledExactlyOnceWith(
    [
      {
        role: "user",
        content: getPromptCatalog(
          "ja",
        ).plotThread.buildProposePlotThreadsPrompt({
          sceneTexts: "--- sceneId=s1, title=場面, order=0 ---\n本文A\n",
          existingList: "(なし)",
          customInstruction: "",
        }),
      },
    ],
    expect.objectContaining({ projectId: "A" }),
    undefined,
    undefined,
    null,
    undefined,
    null,
    null,
    null,
  );
  expect(screen.getByText("候補A")).toBeInTheDocument();
  await importCandidates();
  expect(api.createPlotThread).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ projectId: "A", name: "候補A" }),
    { origin: "import" },
  );
  expect(api.createPlotThreadLink).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it("部分失敗を知らせ、再試行では作成済みの筋を重複させない", async () => {
  vi.mocked(api.createPlotThreadLink).mockRejectedValueOnce(new Error());
  await analyze();
  await importCandidates();
  expect(toast.warning).toHaveBeenCalledOnce();
  expect(onOpenChange).not.toHaveBeenCalled();
  await importCandidates();
  expect(api.createPlotThread).toHaveBeenCalledOnce();
  expect(api.createPlotThreadLink).toHaveBeenCalledTimes(2);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(["本文の読み込み", "送信"])(
  "%s の失敗は一度だけ知らせる",
  async (stage) => {
    const run =
      stage === "送信"
        ? chat.sendChatMessageWithThinking
        : tree.loadSceneContents;
    vi.mocked(run).mockRejectedValueOnce(new Error());
    await analyze();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("抽出に失敗しました");
  },
);
