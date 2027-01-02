// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import i18next, { changeUiLanguage } from "@/lib/i18n";
import { IpcInvokeError } from "@/lib/tauri";
import { ReloadConflictDialog } from "./components/ReloadConflictDialog";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import type { TreeNodeLite } from "@/features/tree/api";

const {
  mockUpdateNode,
  mockListAllNodes,
  mockDeleteNode,
  mockSaveSceneContent,
  mockCreateNode,
  mockLoadSceneContent,
  mockLoadSceneContents,
  mockLoadTree,
  mockSetCharCount,
  mockScheduleBodyMentionScan,
  mockChatState,
  mockReadExternalFile,
  mockGetExternalFileMtime,
  mockWriteExternalFile,
  mockRegisterMount,
  mockUnregisterMount,
  mockScanMount,
  mockCurrentProject,
  mockWorkspaceIdentity,
  mockTreeState,
  mockLoadTabState,
  mockInitAutoSave,
  mockRebaselineScenesAtTail,
  mockGetNode,
} = vi.hoisted(() => ({
  mockGetNode: vi.fn().mockResolvedValue(undefined),
  mockUpdateNode: vi.fn().mockResolvedValue(undefined),
  mockListAllNodes: vi.fn(),
  mockDeleteNode: vi.fn().mockResolvedValue(undefined),
  mockSaveSceneContent: vi.fn().mockResolvedValue({
    placedBeatPreview: null,
    contentVersion: 7,
    contentUpdatedAt: "2026-05-24T12:00:01.000Z",
  }),
  mockCreateNode: vi.fn(),
  mockLoadSceneContent: vi.fn().mockResolvedValue("{}"),
  mockLoadSceneContents: vi.fn().mockResolvedValue(new Map<string, string>()),
  mockLoadTree: vi.fn().mockResolvedValue(undefined),
  mockSetCharCount: vi.fn(),
  mockScheduleBodyMentionScan: vi.fn(),
  mockChatState: {
    activeSceneId: "",
    refreshContextLayers: vi.fn().mockResolvedValue(undefined),
  },
  mockReadExternalFile: vi.fn().mockResolvedValue("Updated.\n"),
  mockGetExternalFileMtime: vi
    .fn()
    .mockResolvedValue("2026-05-24T12:00:00.000Z"),
  mockWriteExternalFile: vi.fn().mockResolvedValue("2026-05-24T12:00:05.000Z"),
  mockRegisterMount: vi.fn().mockResolvedValue({ files: [], dirs: [] }),
  mockUnregisterMount: vi.fn().mockResolvedValue(undefined),
  mockScanMount: vi.fn().mockResolvedValue({ files: [], dirs: [] }),
  mockCurrentProject: { id: "p1" },
  mockWorkspaceIdentity: {
    current: null as { path: string; openRevision: number } | null,
  },
  mockTreeState: {
    nodes: [] as TreeNodeLite[],
    projectId: "p1",
    hydratedProjectId: null as string | null,
    hydratedWorkspaceOpenRevision: null as number | null,
    setActiveScene: vi.fn(),
  },
  mockLoadTabState: vi.fn(),
  mockInitAutoSave: vi.fn(),
  mockRebaselineScenesAtTail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/features/tree/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/tree/api")>();
  return {
    ...actual,
    updateNode: mockUpdateNode,
    listAllNodes: mockListAllNodes,
    deleteNode: mockDeleteNode,
    saveSceneContent: mockSaveSceneContent,
    createNode: mockCreateNode,
    loadSceneContent: mockLoadSceneContent,
    loadSceneContents: mockLoadSceneContents,
    getNode: mockGetNode,
  };
});

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      ...mockTreeState,
      loadTree: mockLoadTree,
      reloadTreeOrThrow: mockLoadTree,
      setCharCount: mockSetCharCount,
    }),
  },
}));

vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleSceneIndex: vi.fn(),
}));

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => mockCurrentProject.id,
}));

vi.mock("@/runtime/workspaceIdentity", () => ({
  getCurrentWorkspaceIdentity: () =>
    mockWorkspaceIdentity.current ? { ...mockWorkspaceIdentity.current } : null,
}));

vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({
      tabs: [],
      secondaryTabs: [],
      dirtyTabIds: new Set<string>(),
      loadTabState: mockLoadTabState,
      initAutoSave: mockInitAutoSave,
    }),
  },
}));

vi.mock("@/features/editor/linearEditorStore", () => ({
  useLinearEditorStore: {
    getState: () => ({ editorsById: {} }),
  },
}));

vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: {
    getState: () => mockChatState,
  },
}));

vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfill: vi.fn(),
}));

vi.mock("@/features/editor/persistSceneBody", () => ({
  scheduleBodyMentionScan: mockScheduleBodyMentionScan,
}));

vi.mock("@/features/timelapse/rebaseline", () => ({
  rebaselineScenesAtTail: mockRebaselineScenesAtTail,
}));

vi.mock("./api", () => ({
  readExternalFile: (...args: unknown[]) => mockReadExternalFile(...args),
  getExternalFileMtime: (...args: unknown[]) =>
    mockGetExternalFileMtime(...args),
  writeExternalFile: (...args: unknown[]) => mockWriteExternalFile(...args),
  unregisterMount: (...args: unknown[]) => mockUnregisterMount(...args),
  registerMount: (...args: unknown[]) => mockRegisterMount(...args),
  scanMount: (...args: unknown[]) => mockScanMount(...args),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

const mockWriteRevision = vi.fn().mockResolvedValue({ created: true });
vi.mock("@/features/revision/api", () => ({
  writeRevision: (...args: unknown[]) => mockWriteRevision(...args),
}));
const mockGetProjectSetting = vi.fn().mockResolvedValue(null);
const mockSetProjectSetting = vi.fn().mockResolvedValue(undefined);
vi.mock("@/features/settings/api", () => ({
  getProjectSetting: (...args: unknown[]) => mockGetProjectSetting(...args),
  setProjectSetting: (...args: unknown[]) => mockSetProjectSetting(...args),
}));

import { contentHash } from "./contentHash";
import { markdownToPmJson } from "./markdownBridge";
import { countSceneBodyCharsFromJson } from "@/features/editor/charCountForBody";
import {
  addExternalMount,
  applyExternalContent,
  buildDbByUriMap,
  handleFileEvent,
  hashForDiskContent,
  hashForNodeContent,
  initializeExternalMounts,
  resolveReloadConflict,
  settleExternalMountMutationsForSourceUris,
  _resetMountAuthorityForTests,
  _resetPendingArchives,
  _resetRecentDeletes,
} from "./mountManager";
import { useExternalRootStore } from "./externalRootStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { buildMountFolderUri, buildSourceUri } from "./sourceUri";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  clearRetainedEditorRecoveryDraft,
  collectEditorRecoveryDrafts,
  discardRegisteredDocumentDrafts,
  hasRetainedRecoveryDraftForDocument,
  registerDiscardHandler,
  retainEditorRecoveryDraft,
  unregisterDiscardHandler,
} from "@/features/editor/editorSaveRegistry";
import {
  _resetWriteBackTimers,
  flushAllWriteBacksStrict,
  flushWriteBacksForScenes,
  hasDiscardedWriteBack,
  hasPendingWriteBack,
  scheduleWriteBack,
} from "./writeBack";
import { pmJsonToMarkdown } from "./markdownBridge";
import { subscribeExternalDocumentReloads } from "@/lib/externalDocumentReloadRegistry";
import { discardQuiescenceProviders } from "@/lib/quiescenceProviders";
import {
  forgetDiskContents,
  isKnownDiskContent,
  rememberDiskContent,
} from "./diskContentBaseline";
import {
  createDocumentSaveSession,
  _resetDocumentSaveCoordinatorForTests,
  isExclusiveDocumentLeaseActive,
  runCoordinatedDocumentSave,
  StaleRetiredDocumentSaveError,
} from "@/features/editor/document/documentSaveCoordinator";
import { serializeSceneWrite } from "@/features/tree/pendingSceneWrites";
import {
  discardAllAutoSaves,
  discardOpenAutoSavesForDocument,
  hasPendingOrFailedAutoSaveForDocument,
  useAutoSave,
} from "@/hooks/useAutoSave";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import {
  _resetTimelapseGenesisBarriersForTests,
  awaitTimelapseGenesisBarrier,
  beginTimelapseGenesisBarrier,
} from "@/features/timelapse/genesisBarrier";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";

beforeEach(() => {
  forgetDiskContents();
  _resetMountAuthorityForTests();
  _resetQuiescenceLeasesForTests();
  _resetTimelapseGenesisBarriersForTests();
  mockCurrentProject.id = "p1";
  publishCurrentProjectId("p1");
  mockWorkspaceIdentity.current = null;
  useExternalWriteStore.getState().clear();
});

afterEach(() => {
  _resetQuiescenceLeasesForTests();
});

// listAllNodes は H4 projection で content / unplacedBeatsDoc を返さない
// (TreeNodeLite)。本文が要る経路は loadSceneContent / loadSceneContents の
// mock から供給する。
function node(
  overrides: Partial<TreeNodeLite> & Pick<TreeNodeLite, "id" | "sourceUri">,
): TreeNodeLite {
  return {
    projectId: "p1",
    parentId: null,
    nodeType: "scene",
    version: 0,
    title: "Scene",
    synopsis: null,

    intent: null,
    sortOrder: "a0",
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    chronicleStartTime: null,
    chronicleStartMinute: null,
    chronicleStartGranularity: "none",
    chronicleEndTime: null,
    chronicleEndMinute: null,
    chronicleEndGranularity: "none",
    chroniclePrecision: "exact",
    status: "outline",
    charCount: 0,
    unplacedBeatPreview: null,
    placedBeatPreview: null,
    sourceMtime: null,
    archivedAt: null,
    contextMode: null,
    aliases: "[]",
    excludedAliases: "[]",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("buildDbByUriMap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("archives duplicate active nodes that share the same sourceUri", async () => {
    const uri = "external-root://root-1/chapter/01.md";
    const map = await buildDbByUriMap(
      [
        node({
          id: "keep",
          sourceUri: uri,
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
        node({
          id: "dup",
          sourceUri: uri,
          createdAt: "2026-01-02T00:00:00.000Z",
        }),
      ],
      "external-root://root-1/",
      "external-root://root-1/.mount",
    );

    expect(map.size).toBe(1);
    expect(map.get(uri)?.id).toBe("keep");
    expect(mockUpdateNode).toHaveBeenCalledTimes(1);
    expect(mockUpdateNode).toHaveBeenCalledWith(
      "dup",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );
  });

  it("excludes external folder nodes from file reconciliation", async () => {
    const folderUri = "external-root://root-1/chapter";
    const map = await buildDbByUriMap(
      [
        node({
          id: "chapter-folder",
          nodeType: "folder",
          sourceUri: folderUri,
        }),
      ],
      "external-root://root-1/",
      "external-root://root-1/.mount",
    );

    expect(map.has(folderUri)).toBe(false);
    expect(mockUpdateNode).not.toHaveBeenCalled();
  });
});

describe("hashForNodeContent", () => {
  it("does not match raw ProseMirror JSON against markdown hash", async () => {
    // 旧 hashForNode は node.content (PM JSON 文字列) を生 markdown と直接比較
    // していたため必ず外れていた。修正後は pmJsonToMarkdown 経由なので、JSON
    // 文字列の SHA-256 とは別の値になる。
    const markdown = "Different formats must not compare equal.";
    const pmJson = JSON.stringify(markdownToPmJson(markdown));
    const wrongHash = await contentHash(pmJson);

    const nodeHash = await hashForNodeContent(pmJson);

    expect(nodeHash).not.toBe(wrongHash);
  });
});

describe("hashForDiskContent vs hashForNodeContent", () => {
  // 同一内容のシーンが「disk の生 markdown」「DB に保存された PM JSON」のどちらを
  // 起点にしても同じ rename-detection ハッシュを返すことを実証する。
  // round-trip drift (空行縮退、末尾改行付加、リスト記法) を吸収できているかを
  // 多様なサンプルで確認するゴールデンテスト。
  const SAMPLES: Array<[string, string]> = [
    ["simple paragraph", "Hello world.\n"],
    ["bold + italic", "Hello **world** and *emph*.\n"],
    ["heading + paragraph", "# Title\n\nBody text.\n"],
    ["bullet list", "- one\n- two\n- three\n"],
    ["task list", "- [ ] todo\n- [x] done\n"],
    ["fenced code", "```ts\nconst x = 1;\n```\n"],
    ["multi-paragraph", "Para one.\n\nPara two.\n\nPara three.\n"],
    [
      "heading-body-list",
      "# Title\n\nBody **bold** text.\n\n- item 1\n- item 2\n",
    ],
    ["trailing newline absent", "Hello world."],
    ["multiple blank lines", "Para one.\n\n\nPara two.\n"],
  ];

  for (const [name, raw] of SAMPLES) {
    it(`disk and node hashes agree for: ${name}`, async () => {
      const pmJson = JSON.stringify(markdownToPmJson(raw));
      const nodeHash = await hashForNodeContent(pmJson);
      const diskHash = await hashForDiskContent(raw);
      expect(nodeHash).toBe(diskHash);
    });
  }

  it("yields different hashes for semantically different markdown", async () => {
    const a = await hashForDiskContent("Hello world.\n");
    const b = await hashForDiskContent("Goodbye world.\n");
    expect(a).not.toBe(b);
  });
});

describe("addExternalMount", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetProjectSetting.mockResolvedValue("[]");
    mockListAllNodes.mockResolvedValue([]);
    mockCreateNode.mockImplementation(async (params) =>
      node({
        id: params.id,
        sourceUri: params.sourceUri ?? "",
        nodeType: params.nodeType,
        title: params.title,
        parentId: params.parentId ?? null,
      }),
    );
  });

  it("persists non-zero charCount when mounting markdown files", async () => {
    const markdown = "Mount body text.";
    const pmJson = JSON.stringify(markdownToPmJson(markdown));
    const expectedCharCount = countSceneBodyCharsFromJson(pmJson);

    mockRegisterMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "chapter/01.md",
          content: markdown,
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: await contentHash(markdown),
        },
      ],
    });

    await addExternalMount("/mnt/novel", "Novel");

    expect(expectedCharCount).toBeGreaterThan(0);
    const sceneCall = mockCreateNode.mock.calls.find(
      ([params]) => params.nodeType === "scene",
    );
    expect(sceneCall?.[0]).toMatchObject({
      content: pmJson,
    });
    expect(sceneCall?.[1]).toEqual(
      expect.objectContaining({
        timelapseDocumentIdentity: expect.objectContaining({
          storage: "file",
        }),
      }),
    );
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
  });

  it("persists non-zero charCount when reconciling an existing scene", async () => {
    const rootId =
      "root-sync" as `${string}-${string}-${string}-${string}-${string}`;
    const uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue(rootId);

    const markdown = "Resynced existing scene body.";
    const pmJson = JSON.stringify(markdownToPmJson(markdown));
    const expectedCharCount = countSceneBodyCharsFromJson(pmJson);
    const sceneUri = buildSourceUri(rootId, "chapter/01.md");

    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri(rootId),
        parentId: null,
      }),
      node({
        id: "scene-existing",
        sourceUri: sceneUri,
        charCount: 0,
        parentId: "mount-folder",
      }),
    ]);

    mockRegisterMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "chapter/01.md",
          content: markdown,
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: await contentHash(markdown),
        },
      ],
    });

    mockReadExternalFile.mockResolvedValue(markdown);

    await addExternalMount("/mnt/novel", "Novel");

    expect(expectedCharCount).toBeGreaterThan(0);
    expect(mockSaveSceneContent).toHaveBeenCalledWith(
      "scene-existing",
      expect.objectContaining({
        content: pmJson,
        charCount: expectedCharCount,
      }),
    );
    expect(mockCreateNode).not.toHaveBeenCalledWith(
      expect.objectContaining({ nodeType: "scene" }),
    );

    uuidSpy.mockRestore();
  });

  it("syncs a file into its linked scene only, beside a scene with no source", async () => {
    vi.clearAllMocks();
    const rootId =
      "root-unlinked" as `${string}-${string}-${string}-${string}-${string}`;
    const uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue(rootId);
    const markdown = "Body from the file.";

    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri(rootId),
      }),
      node({
        id: "scene-unlinked",
        sourceUri: null,
        parentId: "mount-folder",
      }),
      node({
        id: "scene-linked",
        sourceUri: buildSourceUri(rootId, "chapter/01.md"),
        parentId: "mount-folder",
      }),
    ]);
    mockRegisterMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "chapter/01.md",
          content: markdown,
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: await contentHash(markdown),
        },
      ],
    });
    mockReadExternalFile.mockResolvedValue(markdown);

    await addExternalMount("/mnt/novel", "Novel");

    const saved = mockSaveSceneContent.mock.calls.map((call) => call[0]);
    expect(saved).toContain("scene-linked");
    expect(saved).not.toContain("scene-unlinked");
    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-unlinked",
      expect.anything(),
    );

    uuidSpy.mockRestore();
  });

  it("unregisters a native watcher when its add scope is superseded", async () => {
    let releaseRegister!: (scan: { files: []; dirs: [] }) => void;
    mockRegisterMount.mockImplementationOnce(
      () =>
        new Promise<{ files: []; dirs: [] }>((resolve) => {
          releaseRegister = resolve;
        }),
    );

    const adding = addExternalMount("/mnt/old", "Old");
    await vi.waitFor(() => expect(mockRegisterMount).toHaveBeenCalledTimes(1));
    const registeredRootId = mockRegisterMount.mock.calls[0][0] as string;

    mockCurrentProject.id = "p2";
    const switching = initializeExternalMounts({
      projectId: "p2",
      workspaceOpenRevision: 2,
    });
    releaseRegister({ files: [], dirs: [] });
    await Promise.all([adding, switching]);

    expect(mockUnregisterMount).toHaveBeenCalledWith(registeredRootId);
    expect(mockSetProjectSetting).not.toHaveBeenCalled();
    expect(mockCreateNode).not.toHaveBeenCalled();
  });
});

describe("applyExternalContent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useExternalRootStore.setState({ mutedWrites: [], conflicts: [] });
  });

  it("updates charCount and does not mute the path", async () => {
    const markdown = "External sync body text.";
    const mtime = "2026-05-24T12:00:00.000Z";

    await applyExternalContent(
      "scene-1",
      "root-1",
      "chapter/01.md",
      markdown,
      mtime,
    );

    expect(mockSaveSceneContent).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({
        content: expect.any(String),
        charCount: markdown.length,
      }),
    );
    expect(mockUpdateNode).toHaveBeenCalledWith("scene-1", {
      sourceMtime: mtime,
    });
    expect(mockSetCharCount).toHaveBeenCalledWith("scene-1", markdown.length);
    expect(
      useExternalRootStore.getState().isMuted("root-1", "chapter/01.md"),
    ).toBe(false);
  });
});

describe("applyExternalContent — Codex body mention + chat refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useExternalRootStore.setState({ mutedWrites: [], conflicts: [] });
    mockChatState.activeSceneId = "";
  });

  it("schedules the project-wide authoritative body mention scanner", async () => {
    mockUpdateNode.mockResolvedValueOnce({
      updatedAt: "2026-05-24T12:00:02.000Z",
    });
    await applyExternalContent(
      "scene-1",
      "root-1",
      "chapter/01.md",
      "External text mentions 太郎.",
      "2026-05-24T12:00:00.000Z",
    );

    expect(mockScheduleBodyMentionScan).toHaveBeenCalledWith({
      projectId: "p1",
      sceneId: "scene-1",
      docJsonStr: expect.any(String),
      sceneVersion: 7,
      sceneUpdatedAt: "2026-05-24T12:00:02.000Z",
    });
  });

  it("calls refreshContextLayers when the synced scene is active in chat", async () => {
    mockChatState.activeSceneId = "scene-1";

    await applyExternalContent(
      "scene-1",
      "root-1",
      "chapter/01.md",
      "External text.",
      "2026-05-24T12:00:00.000Z",
    );

    expect(mockChatState.refreshContextLayers).toHaveBeenCalledTimes(1);
  });

  it("skips refreshContextLayers when a different scene is active", async () => {
    mockChatState.activeSceneId = "scene-other";

    await applyExternalContent(
      "scene-1",
      "root-1",
      "chapter/01.md",
      "External text.",
      "2026-05-24T12:00:00.000Z",
    );

    expect(mockChatState.refreshContextLayers).not.toHaveBeenCalled();
  });
});

describe("handleFileEvent snapshot barriers", () => {
  const selectedUri = buildSourceUri("root-1", "chapter/selected.md");

  beforeEach(() => {
    vi.clearAllMocks();
    useExternalRootStore.setState({
      roots: [{ id: "root-1", path: "/mnt", label: "M" }],
      mutedWrites: [],
      conflicts: [],
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "scene-selected",
        parentId: "mount-folder",
        sourceUri: selectedUri,
      }),
    ]);
    mockReadExternalFile.mockResolvedValue("external winner\n");
    mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
    mockScanMount.mockReset().mockResolvedValue({
      dirs: [{ relPath: "chapter", name: "chapter" }],
      files: [
        {
          relPath: "chapter/selected.md",
          content: "external winner\n",
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: "selected-hash",
        },
      ],
    });
  });

  it("queues watcher facts behind every lifecycle lease instead of dropping them", async () => {
    const lease = acquireQuiescenceLease("audit-export");
    const changed = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/selected.md",
      kind: "changed",
    });

    await Promise.resolve();
    expect(mockReadExternalFile).not.toHaveBeenCalled();

    lease.release();
    await changed;
    expect(mockReadExternalFile).toHaveBeenCalledWith(
      "root-1",
      "chapter/selected.md",
    );
  });

  it("makes snapshot settlement fail fast for a watcher fact observed during its lease", async () => {
    const lease = acquireQuiescenceLease("narrative-snapshot");
    const changed = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/selected.md",
      kind: "changed",
    });

    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).rejects.toThrow("changed during narrative snapshot");
    expect(mockReadExternalFile).not.toHaveBeenCalled();

    lease.release();
    await changed;
    expect(mockReadExternalFile).toHaveBeenCalledOnce();
  });

  it("permits same-root predecessors so a selected queued fact can settle", async () => {
    const firstUri = buildSourceUri("root-1", "other/first.md");
    const secondUri = buildSourceUri("root-1", "other/second.md");
    mockListAllNodes.mockResolvedValue([
      node({ id: "scene-first", sourceUri: firstUri }),
      node({ id: "scene-second", sourceUri: secondUri }),
      node({ id: "scene-selected", sourceUri: selectedUri }),
    ]);
    let releaseFirstRead!: (content: string) => void;
    mockReadExternalFile.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        releaseFirstRead = resolve;
      }),
    );

    const first = handleFileEvent({
      rootId: "root-1",
      relPath: "other/first.md",
      kind: "changed",
    });
    await vi.waitFor(() => expect(mockReadExternalFile).toHaveBeenCalledOnce());
    const second = handleFileEvent({
      rootId: "root-1",
      relPath: "other/second.md",
      kind: "changed",
    });
    const selected = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/selected.md",
      kind: "changed",
    });
    const lease = acquireQuiescenceLease("narrative-snapshot");
    const settlement = settleExternalMountMutationsForSourceUris([selectedUri]);

    releaseFirstRead("first external winner\n");
    await Promise.all([first, second, selected, settlement]);
    expect(mockReadExternalFile).toHaveBeenCalledTimes(3);
    lease.release();
  });

  it("ignores a muted write-back echo before registering snapshot work", async () => {
    useExternalRootStore.getState().mutePath("root-1", "chapter/selected.md");
    const lease = acquireQuiescenceLease("narrative-snapshot");
    const echo = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/selected.md",
      kind: "changed",
    });

    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).resolves.toBeUndefined();
    lease.release();
    await echo;
    expect(mockReadExternalFile).not.toHaveBeenCalled();
  });

  it("rejects settlement while a selected source has an unresolved reload conflict", async () => {
    useExternalRootStore.getState().enqueueConflict({
      sceneId: "scene-selected",
      rootId: "root-1",
      relPath: "chapter/selected.md",
      incomingContent: "external winner\n",
      incomingMtime: "2026-05-24T12:00:00.000Z",
    });

    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).rejects.toThrow("unresolved conflict");
  });

  it("rejects a disk change still hidden in the main-process debounce queue", async () => {
    mockScanMount.mockResolvedValue({
      dirs: [{ relPath: "chapter", name: "chapter" }],
      files: [
        {
          relPath: "chapter/selected.md",
          content: "disk changed before renderer notification\n",
          mtime: "2026-05-24T12:00:01.000Z",
          contentHash: "changed-hash",
        },
      ],
    });

    await expect(
      settleExternalMountMutationsForSourceUris(
        [selectedUri],
        [
          {
            sourceUri: selectedUri,
            content: JSON.stringify(markdownToPmJson("persisted version\n")),
          },
        ],
      ),
    ).rejects.toThrow("differs from its persisted Scene");
  });

  it("rejects an unpersisted file discovered below the selected external folder", async () => {
    const folderUri = buildSourceUri("root-1", "chapter");
    mockScanMount.mockResolvedValue({
      dirs: [{ relPath: "chapter", name: "chapter" }],
      files: [
        {
          relPath: "chapter/selected.md",
          content: "external winner\n",
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: "selected-hash",
        },
        {
          relPath: "chapter/new.md",
          content: "new file\n",
          mtime: "2026-05-24T12:00:01.000Z",
          contentHash: "new-hash",
        },
      ],
    });

    await expect(
      settleExternalMountMutationsForSourceUris(
        [folderUri, selectedUri],
        [
          {
            sourceUri: selectedUri,
            content: JSON.stringify(markdownToPmJson("external winner\n")),
          },
        ],
      ),
    ).rejects.toThrow("unpersisted source");
  });

  it("rejects an empty selected external folder removed without a watcher event", async () => {
    mockScanMount.mockResolvedValue({ dirs: [], files: [] });

    await expect(
      settleExternalMountMutationsForSourceUris(
        [buildSourceUri("root-1", "chapter")],
        [],
      ),
    ).rejects.toThrow("source path is missing");
  });

  it("does not accept a file in place of a selected external folder", async () => {
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "chapter",
          content: "not a directory\n",
          mtime: "2026-05-24T12:00:01.000Z",
          contentHash: "replacement-hash",
        },
      ],
    });

    await expect(
      settleExternalMountMutationsForSourceUris(
        [buildSourceUri("root-1", "chapter")],
        [],
      ),
    ).rejects.toThrow("source path is missing");
  });

  it("checks file identity without comparing content during preflight", async () => {
    await expect(
      settleExternalMountMutationsForSourceUris(
        [buildSourceUri("root-1", "chapter"), selectedUri],
        [{ sourceUri: selectedUri }],
      ),
    ).resolves.toBeUndefined();
  });

  it("rejects a malformed external source URI instead of dropping its fence", async () => {
    await expect(
      settleExternalMountMutationsForSourceUris(["unknown://selected.md"]),
    ).rejects.toThrow("source URI is invalid");
    expect(mockScanMount).not.toHaveBeenCalled();
  });

  it("rejects multiple persisted Scenes that claim the same external source", async () => {
    await expect(
      settleExternalMountMutationsForSourceUris(
        [selectedUri],
        [
          {
            sourceUri: selectedUri,
            content: JSON.stringify(markdownToPmJson("first\n")),
          },
          {
            sourceUri: selectedUri,
            content: JSON.stringify(markdownToPmJson("second\n")),
          },
        ],
      ),
    ).rejects.toThrow("share an external source");
  });

  it("tracks an added event as root-wide while reconciliation is in flight", async () => {
    const scan = {
      dirs: [],
      files: [
        {
          relPath: "chapter/selected.md",
          content: "selected\n",
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: "selected-hash",
        },
        {
          relPath: "chapter/new.md",
          content: "new\n",
          mtime: "2026-05-24T12:00:01.000Z",
          contentHash: "new-hash",
        },
      ],
    };
    let releaseScan!: () => void;
    const pendingScan = new Promise<typeof scan>((resolve) => {
      releaseScan = () => resolve(scan);
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri("root-1"),
      }),
      node({
        id: "scene-selected",
        parentId: "mount-folder",
        sourceUri: selectedUri,
      }),
    ]);
    mockScanMount.mockReturnValueOnce(pendingScan);
    mockCreateNode.mockResolvedValue(
      node({
        id: "scene-new",
        parentId: "mount-folder",
        sourceUri: buildSourceUri("root-1", "chapter/new.md"),
      }),
    );
    const added = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/new.md",
      kind: "added",
    });
    await vi.waitFor(() => expect(mockScanMount).toHaveBeenCalledOnce());

    let settled = false;
    const drain = settleExternalMountMutationsForSourceUris([selectedUri]).then(
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseScan();
    await Promise.all([added, drain]);
    expect(settled).toBe(true);
  });

  it("keeps an added-event scan failure sticky for the whole root", async () => {
    mockScanMount.mockRejectedValueOnce(new Error("scan failed"));

    await expect(
      handleFileEvent({
        rootId: "root-1",
        relPath: "chapter/new.md",
        kind: "added",
      }),
    ).rejects.toThrow("scan failed");
    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).rejects.toThrow("previously failed");
  });

  it("recovers a root-wide scan failure through a successful rename reconciliation", async () => {
    const oldUri = buildSourceUri("root-1", "chapter/old.md");
    const newUri = buildSourceUri("root-1", "chapter/new.md");
    const movedContent = JSON.stringify(markdownToPmJson("Moved.\n"));
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri("root-1"),
      }),
      node({
        id: "chapter",
        nodeType: "folder",
        sourceUri: buildSourceUri("root-1", "chapter"),
        parentId: "mount-folder",
      }),
      node({ id: "scene-selected", sourceUri: selectedUri }),
      node({ id: "scene-old", sourceUri: oldUri }),
    ]);
    mockLoadSceneContent.mockResolvedValueOnce(movedContent);
    mockLoadSceneContents.mockResolvedValue(
      new Map([["scene-old", movedContent]]),
    );
    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/old.md",
      kind: "removed",
    });
    mockScanMount.mockRejectedValueOnce(new Error("scan failed"));
    await expect(
      handleFileEvent({
        rootId: "root-1",
        relPath: "chapter/new.md",
        kind: "added",
      }),
    ).rejects.toThrow("scan failed");
    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).rejects.toThrow("previously failed");

    mockScanMount.mockResolvedValueOnce({
      dirs: [{ relPath: "chapter", name: "chapter" }],
      files: [
        {
          relPath: "chapter/selected.md",
          content: "selected\n",
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: "selected-hash",
        },
        {
          relPath: "chapter/new.md",
          content: "Moved.\n",
          mtime: "2026-05-24T12:00:01.000Z",
          contentHash: "moved-hash",
        },
      ],
    });
    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/new.md",
      kind: "added",
    });

    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).resolves.toBeUndefined();
    expect(mockUpdateNode).toHaveBeenCalledWith(
      "scene-old",
      expect.objectContaining({ sourceUri: newUri }),
    );
  });

  it("keeps a root-wide reconciliation failure sticky for another source path", async () => {
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri("root-1"),
      }),
      node({
        id: "scene-selected",
        parentId: "mount-folder",
        sourceUri: selectedUri,
      }),
    ]);
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "chapter/selected.md",
          content: "selected\n",
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: "selected-hash",
        },
        {
          relPath: "chapter/new.md",
          content: "new\n",
          mtime: "2026-05-24T12:00:01.000Z",
          contentHash: "new-hash",
        },
      ],
    });
    mockSaveSceneContent.mockRejectedValueOnce(
      new Error("root reconciliation failed"),
    );

    await expect(
      handleFileEvent({
        rootId: "root-1",
        relPath: "chapter/new.md",
        kind: "added",
      }),
    ).rejects.toThrow("root reconciliation failed");
    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).rejects.toThrow("previously failed");
  });

  it("clears a path-scoped rename failure without poisoning its whole root", async () => {
    const oldUri = buildSourceUri("root-1", "chapter/old.md");
    const newUri = buildSourceUri("root-1", "chapter/new.md");
    mockListAllNodes.mockResolvedValue([
      node({ id: "scene-old", sourceUri: oldUri }),
      node({ id: "scene-selected", sourceUri: selectedUri }),
    ]);
    mockUpdateNode.mockRejectedValueOnce(new Error("rename failed"));

    const renameEvent = {
      rootId: "root-1",
      oldRelPath: "chapter/old.md",
      relPath: "chapter/new.md",
      kind: "renamed" as const,
    };
    await expect(handleFileEvent(renameEvent)).rejects.toThrow("rename failed");
    await expect(
      settleExternalMountMutationsForSourceUris([selectedUri]),
    ).resolves.toBeUndefined();
    await expect(
      settleExternalMountMutationsForSourceUris([oldUri, newUri]),
    ).rejects.toThrow("previously failed");
    await expect(
      settleExternalMountMutationsForSourceUris([
        buildSourceUri("root-1", "chapter"),
      ]),
    ).rejects.toThrow("previously failed");

    await handleFileEvent(renameEvent);
    await expect(
      settleExternalMountMutationsForSourceUris([oldUri, newUri]),
    ).resolves.toBeUndefined();
  });

  it("lets a queued retry clear the failure emitted by the preceding event", async () => {
    const oldUri = buildSourceUri("root-1", "chapter/old.md");
    const newUri = buildSourceUri("root-1", "chapter/new.md");
    mockListAllNodes.mockResolvedValue([
      node({ id: "scene-old", sourceUri: oldUri }),
    ]);
    let rejectFirst!: (error: Error) => void;
    mockUpdateNode.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      }),
    );
    const event = {
      rootId: "root-1",
      oldRelPath: "chapter/old.md",
      relPath: "chapter/new.md",
      kind: "renamed" as const,
    };

    const first = handleFileEvent(event);
    await vi.waitFor(() => expect(mockUpdateNode).toHaveBeenCalledOnce());
    const retry = handleFileEvent(event);
    rejectFirst(new Error("first rename failed"));

    await expect(first).rejects.toThrow("first rename failed");
    await retry;
    await expect(
      settleExternalMountMutationsForSourceUris([oldUri, newUri]),
    ).resolves.toBeUndefined();
  });

  it("does not carry a delayed failure into a newer mount authority", async () => {
    let releaseMetadataWrite!: () => void;
    const metadataWrite = new Promise<void>((resolve) => {
      releaseMetadataWrite = resolve;
    });
    mockUpdateNode.mockImplementationOnce(async () => {
      await metadataWrite;
      throw new Error("old authority failed late");
    });

    const oldEvent = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/selected.md",
      kind: "changed",
    });
    await vi.waitFor(() => expect(mockUpdateNode).toHaveBeenCalledOnce());

    mockCurrentProject.id = "p2";
    mockGetProjectSetting.mockResolvedValue(null);
    mockListAllNodes.mockResolvedValue([]);
    await initializeExternalMounts({
      projectId: "p2",
      workspaceOpenRevision: 2,
    });
    mockCurrentProject.id = "p1";
    const currentAuthorityDrain = settleExternalMountMutationsForSourceUris([
      selectedUri,
    ]);
    releaseMetadataWrite();
    await expect(oldEvent).rejects.toThrow("old authority failed late");
    await expect(currentAuthorityDrain).resolves.toBeUndefined();
  });
});

describe("読み直した結び付けの場面で打った後の、外の変更", () => {
  const sourceUri = "external-root://root-1/chapter/selected.md";

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWriteBackTimers();
    useExternalRootStore.setState({
      roots: [{ id: "root-1", path: "/mnt", label: "M" }],
      mutedWrites: [],
      conflicts: [],
    });
    mockListAllNodes.mockResolvedValue([
      node({ id: "scene-typed", parentId: "mount-folder", sourceUri }),
    ]);
    mockReadExternalFile.mockResolvedValue("external winner\n");
    mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
  });

  it("file は上書きせず、競合に入る", async () => {
    const key = {
      kind: "tree",
      id: "scene-typed",
      storage: "file",
    } as const;
    useEditorSessionStore.getState().setDocumentDirty(key, true);
    try {
      await handleFileEvent({
        rootId: "root-1",
        relPath: "chapter/selected.md",
        kind: "changed",
      });
      expect(useExternalRootStore.getState().conflicts).toHaveLength(1);

      scheduleWriteBack(
        "scene-typed",
        sourceUri,
        JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
      );
      await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
    } finally {
      useEditorSessionStore.getState().setDocumentDirty(key, false);
      _resetWriteBackTimers();
    }
  });
});

const absentPath = new Error("ENOENT: failed to resolve external path");

function scanFiles(...paths: string[]) {
  return {
    dirs: [],
    files: paths.map((relPath) => ({
      relPath,
      content: "Hello.\n",
      mtime: "2026-05-24T12:00:00.000Z",
      contentHash: "hash",
    })),
  };
}

describe("handleFileEvent removed deferral", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPendingArchives();
    _resetRecentDeletes();
    useExternalRootStore.setState({
      roots: [{ id: "root-1", path: "/mnt", label: "M" }],
      mutedWrites: [],
      conflicts: [],
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "scene-1",
        sourceUri: "external-root://root-1/chapter/01.md",
      }),
    ]);
    // rename 検知ハッシュ用の本文は listAllNodes ではなく loadSceneContent 経由
    mockLoadSceneContent.mockResolvedValue(
      JSON.stringify(markdownToPmJson("Hello.\n")),
    );
  });

  function singleRemoval() {
    mockListAllNodes.mockResolvedValue([
      node({
        id: "scene-1",
        sourceUri: buildSourceUri("root-1", "chapter/01.md"),
      }),
      node({ id: "scene-2", sourceUri: buildSourceUri("root-1", "02.md") }),
    ]);
    mockScanMount.mockResolvedValueOnce(scanFiles("02.md"));
    mockGetExternalFileMtime.mockRejectedValueOnce(absentPath);
    mockReadExternalFile.mockRejectedValueOnce(absentPath);
  }

  it("does not archive immediately on removed; cancels when changed follows", async () => {
    vi.useFakeTimers();

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "removed",
    });

    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    });

    await vi.advanceTimersByTimeAsync(6000);

    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );

    vi.useRealTimers();
  });

  it("lets a muted self-write echo cancel a pending external archive", async () => {
    vi.useFakeTimers();
    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "removed",
    });
    useExternalRootStore.getState().mutePath("root-1", "chapter/01.md");

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "added",
    });
    await vi.advanceTimersByTimeAsync(6000);

    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );
    vi.useRealTimers();
  });

  it("lets a muted re-materialization overtake neither an in-flight removal nor its archive", async () => {
    vi.useFakeTimers();
    let releaseContent!: (content: string) => void;
    mockLoadSceneContent.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        releaseContent = resolve;
      }),
    );
    const removed = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "removed",
    });
    await vi.waitFor(() => expect(mockLoadSceneContent).toHaveBeenCalledOnce());
    useExternalRootStore.getState().mutePath("root-1", "chapter/01.md");
    const added = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "added",
    });

    await Promise.resolve();
    expect(mockScanMount).not.toHaveBeenCalled();
    releaseContent(JSON.stringify(markdownToPmJson("Hello.\n")));
    await Promise.all([removed, added]);
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );
    expect(mockScanMount).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("serializes a re-add behind an archive task whose timer already fired", async () => {
    vi.useFakeTimers();
    singleRemoval();
    let releaseArchive!: () => void;
    mockUpdateNode.mockImplementationOnce(async (_id, patch) => {
      if (patch.archivedAt) {
        await new Promise<void>((resolve) => {
          releaseArchive = resolve;
        });
      }
    });
    mockScanMount.mockResolvedValueOnce({
      dirs: [],
      files: [
        {
          relPath: "chapter/01.md",
          content: "Hello.\n",
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: "hash",
        },
      ],
    });

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "removed",
    });
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() =>
      expect(mockUpdateNode).toHaveBeenCalledWith(
        "scene-1",
        expect.objectContaining({ archivedAt: expect.any(String) }),
      ),
    );

    const added = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "added",
    });
    await Promise.resolve();
    expect(mockScanMount).toHaveBeenCalledOnce();

    releaseArchive();
    await added;
    expect(mockScanMount).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("ファイルの内容を選んだ時に持った下書きがあれば、ファイルが消えても保管しない", async () => {
    const held = await leaveFailedDraft("scene-1");
    held.keepOnFileChoice();
    vi.useFakeTimers();
    try {
      singleRemoval();
      await handleFileEvent({
        rootId: "root-1",
        relPath: "chapter/01.md",
        kind: "removed",
      });
      await vi.advanceTimersByTimeAsync(6000);
      expect(mockScanMount).toHaveBeenCalledOnce();
      expect(mockUpdateNode).not.toHaveBeenCalledWith(
        "scene-1",
        expect.objectContaining({ archivedAt: expect.any(String) }),
      );
      held.expectKept();
    } finally {
      vi.useRealTimers();
      held.drop();
    }
  });

  it("archives after RENAME_WINDOW_MS elapses with no follow-up event", async () => {
    vi.useFakeTimers();
    singleRemoval();

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "removed",
    });

    // Before timer fires: no archive yet.
    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );

    await vi.advanceTimersByTimeAsync(6000);

    // After RENAME_WINDOW_MS (5s) + buffer: softArchiveNode must have run.
    expect(mockUpdateNode).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );

    vi.useRealTimers();
  });
});

describe("handleFileEvent rename detection (removed → added)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetPendingArchives();
    _resetRecentDeletes();
    useExternalRootStore.setState({
      roots: [{ id: "root-1", path: "/mnt", label: "M" }],
      mutedWrites: [],
      conflicts: [],
    });
  });

  it("loadSceneContent 経由の本文ハッシュで rename を検知し sourceUri を付け替える", async () => {
    const markdown = "Hello.\n";
    const oldUri = buildSourceUri("root-1", "chapter/01.md");
    const newUri = buildSourceUri("root-1", "chapter/02.md");
    mockListAllNodes.mockResolvedValue([
      node({ id: "scene-1", sourceUri: oldUri }),
    ]);
    // listAllNodes の行には content が無いので、削除イベント時のハッシュは
    // loadSceneContent 単発ロードから計算される。
    mockLoadSceneContent.mockResolvedValue(
      JSON.stringify(markdownToPmJson(markdown)),
    );
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "chapter/02.md",
          content: markdown,
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: await contentHash(markdown),
        },
      ],
    });

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "removed",
    });
    expect(mockLoadSceneContent).toHaveBeenCalledWith("scene-1");

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/02.md",
      kind: "added",
    });

    expect(mockUpdateNode).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ sourceUri: newUri }),
    );
    // rename として処理され、アーカイブはされない
    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );
  });

  it("moves an inferred rename into the persisted destination folder", async () => {
    const markdown = "Hello.\n";
    const oldUri = buildSourceUri("root-1", "old/01.md");
    const newUri = buildSourceUri("root-1", "selected/01.md");
    mockListAllNodes.mockResolvedValue([
      node({
        id: "old-folder",
        nodeType: "folder",
        sourceUri: buildSourceUri("root-1", "old"),
      }),
      node({
        id: "selected-folder",
        nodeType: "folder",
        sourceUri: buildSourceUri("root-1", "selected"),
      }),
      node({
        id: "scene-1",
        parentId: "old-folder",
        sourceUri: oldUri,
      }),
    ]);
    mockLoadSceneContent.mockResolvedValue(
      JSON.stringify(markdownToPmJson(markdown)),
    );
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "selected/01.md",
          content: markdown,
          mtime: "2026-05-24T12:00:00.000Z",
          contentHash: await contentHash(markdown),
        },
      ],
    });

    await handleFileEvent({
      rootId: "root-1",
      relPath: "old/01.md",
      kind: "removed",
    });
    await handleFileEvent({
      rootId: "root-1",
      relPath: "selected/01.md",
      kind: "added",
    });

    expect(mockUpdateNode).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({
        sourceUri: newUri,
        parentId: "selected-folder",
      }),
    );
  });
});

describe("initializeExternalMounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCurrentProject.id = "p1";
    mockWorkspaceIdentity.current = null;
    Object.assign(mockTreeState, {
      nodes: [],
      projectId: "p1",
      hydratedProjectId: null,
      hydratedWorkspaceOpenRevision: null,
    });
    mockLoadTree.mockImplementation(
      async (projectId = "p1", workspaceOpenRevision?: number) => {
        Object.assign(mockTreeState, {
          projectId,
          hydratedProjectId: projectId,
          hydratedWorkspaceOpenRevision: workspaceOpenRevision ?? null,
        });
      },
    );
    mockLoadTabState.mockImplementation(
      async (
        _projectId: string,
        _validNodeIds: Set<string>,
        beforeApply?: (snapshot: {
          tabs: Array<{
            nodeId: string;
            isPreview: boolean;
            contentType: "scene";
          }>;
          activeTabId: string | null;
          secondaryTabs: [];
          secondaryActiveTabId: null;
          secondaryGroupOpen: false;
          activeGroupIndex: 0;
          splitDirection: "right";
          isLinearMode: false;
        }) => boolean | void,
      ) =>
        beforeApply?.({
          tabs: [],
          activeTabId: null,
          secondaryTabs: [],
          secondaryActiveTabId: null,
          secondaryGroupOpen: false,
          activeGroupIndex: 0,
          splitDirection: "right",
          isLinearMode: false,
        }) !== false,
    );
    mockGetProjectSetting.mockResolvedValue(null);
    mockListAllNodes.mockResolvedValue([]);
    useExternalRootStore.setState({
      roots: [],
      missingRoots: [],
      isInitialized: false,
      conflicts: [],
      mutedWrites: [],
    });
  });

  // 1840c8c7 regression: setInitialized(true) を loadTree より先に呼ぶと
  // ScenesPanel の useEffect([mountInitialized]) が nodes 空のまま発火し、
  // タブ復元の validNodeIds が空セットになって scene/note タブが全部消える。
  it("flips isInitialized only after loadTree resolves", async () => {
    const events: string[] = [];
    mockLoadTree.mockImplementation(async () => {
      events.push("loadTree:start");
      // microtask + macrotask の両方を渡って yield する
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      events.push("loadTree:end");
    });
    const unsub = useExternalRootStore.subscribe((s, prev) => {
      if (!prev.isInitialized && s.isInitialized) {
        events.push("setInitialized");
      }
    });

    await initializeExternalMounts();
    unsub();

    expect(events).toEqual([
      "loadTree:start",
      "loadTree:end",
      "setInitialized",
    ]);
  });

  // setInitialized が永久に立たないと ScenesPanel が loadTabState を呼ばず、
  // タブが永久に空のまま (loadTabState で空書き込みされ persisted state が
  // 破壊される副作用も含む)。settings 読み込みの例外でも finally に到達する。
  it("sets isInitialized=true even when loadRootsFromSettings throws", async () => {
    mockGetProjectSetting.mockRejectedValueOnce(new Error("boom"));

    await initializeExternalMounts();

    expect(useExternalRootStore.getState().isInitialized).toBe(true);
  });

  it("sets isInitialized=true even when loadTree throws", async () => {
    mockLoadTree.mockRejectedValueOnce(new Error("loadTree boom"));

    await initializeExternalMounts();

    expect(useExternalRootStore.getState().isInitialized).toBe(true);
  });

  it("forwards the target Workspace revision to the final tree reload", async () => {
    await initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 27,
    });

    expect(mockLoadTree).toHaveBeenCalledWith("p1", 27);
  });

  it("does not rewrite or rebaseline an unchanged normalized boot body", async () => {
    const root = { id: "root-1", path: "/mnt", label: "M" };
    const sourceUri = buildSourceUri(root.id, "same.md");
    const persisted = JSON.stringify(markdownToPmJson("same\n"));
    mockGetProjectSetting.mockResolvedValue(JSON.stringify([root]));
    mockRegisterMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "same.md",
          content: "same\n",
          mtime: "2026-08-31T01:00:00.000Z",
          contentHash: "raw-hash",
        },
      ],
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri(root.id),
      }),
      node({ id: "scene-1", parentId: "mount-folder", sourceUri }),
    ]);
    mockLoadSceneContents.mockResolvedValue(new Map([["scene-1", persisted]]));

    await initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 1,
    });

    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(mockRebaselineScenesAtTail).not.toHaveBeenCalled();
    expect(mockUpdateNode).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({
        sourceMtime: "2026-08-31T01:00:00.000Z",
      }),
    );
  });

  it("orders an offline body change after genesis and rebaselines after both Native writes", async () => {
    const root = { id: "root-1", path: "/mnt", label: "M" };
    const sourceUri = buildSourceUri(root.id, "changed.md");
    mockGetProjectSetting.mockResolvedValue(JSON.stringify([root]));
    mockRegisterMount.mockResolvedValue({
      dirs: [],
      files: [
        {
          relPath: "changed.md",
          content: "disk winner\n",
          mtime: "2026-08-31T02:00:00.000Z",
          contentHash: "raw-hash",
        },
      ],
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri(root.id),
      }),
      node({ id: "scene-1", parentId: "mount-folder", sourceUri }),
    ]);
    mockLoadSceneContents.mockResolvedValue(
      new Map([["scene-1", JSON.stringify(markdownToPmJson("stale db\n"))]]),
    );
    const genesis = beginTimelapseGenesisBarrier("p1");
    mockSaveSceneContent.mockImplementationOnce(async () => {
      await awaitTimelapseGenesisBarrier("p1");
      return {
        placedBeatPreview: null,
        contentVersion: 8,
        contentUpdatedAt: "2026-08-31T02:00:00.000Z",
      };
    });

    const initialization = initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 2,
    });
    await vi.waitFor(() => expect(mockSaveSceneContent).toHaveBeenCalledOnce());
    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "scene-1",
      expect.anything(),
    );
    expect(mockRebaselineScenesAtTail).not.toHaveBeenCalled();

    genesis.complete();
    await initialization;

    expect(mockSaveSceneContent.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdateNode.mock.invocationCallOrder[0]!,
    );
    expect(mockUpdateNode.mock.invocationCallOrder[0]).toBeLessThan(
      mockRebaselineScenesAtTail.mock.invocationCallOrder[0]!,
    );
    expect(mockRebaselineScenesAtTail).toHaveBeenCalledWith("p1", ["scene-1"]);
  });

  it("archives external folders that disappeared from the latest directory scan", async () => {
    const root = { id: "root-1", path: "/mnt", label: "M" };
    mockGetProjectSetting.mockResolvedValue(JSON.stringify([root]));
    mockRegisterMount.mockResolvedValue(scanFiles());
    mockGetExternalFileMtime.mockRejectedValueOnce(absentPath);
    mockReadExternalFile.mockRejectedValueOnce(absentPath);
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri(root.id),
      }),
      node({
        id: "missing-folder",
        nodeType: "folder",
        parentId: "mount-folder",
        sourceUri: buildSourceUri(root.id, "removed"),
      }),
    ]);

    await initializeExternalMounts();

    expect(mockUpdateNode).toHaveBeenCalledWith(
      "missing-folder",
      expect.objectContaining({ archivedAt: expect.any(String) }),
    );
  });

  it("登録先がない時は読み込み済みのツリーを使う", async () => {
    Object.assign(mockTreeState, {
      nodes: [
        node({ id: "scene-1", nodeType: "scene", sourceUri: null }),
        node({ id: "note-1", nodeType: "note", sourceUri: null }),
      ],
      projectId: "p1",
      hydratedProjectId: "p1",
      hydratedWorkspaceOpenRevision: 27,
    });

    await initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 27,
    });

    expect(mockLoadTree).not.toHaveBeenCalled();
    expect(mockLoadTabState).toHaveBeenCalledWith(
      "p1",
      new Set(["scene-1", "note-1"]),
      expect.any(Function),
    );
  });

  it("登録先がない時は保管分を維持する", async () => {
    await initializeExternalMounts();
    expect(mockListAllNodes).not.toHaveBeenCalled();
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it("restores tabs only after the scoped tree hydration succeeds", async () => {
    mockTreeState.nodes = [
      node({ id: "scene-1", sourceUri: null, nodeType: "scene" }),
      node({ id: "note-1", sourceUri: null, nodeType: "note" }),
      node({ id: "folder-1", sourceUri: null, nodeType: "folder" }),
    ];
    mockLoadTabState.mockImplementationOnce(
      async (_projectId, _validNodeIds, beforeApply) =>
        beforeApply?.({
          tabs: [
            {
              nodeId: "scene-1",
              isPreview: false,
              contentType: "scene",
            },
          ],
          activeTabId: "scene-1",
          secondaryTabs: [],
          secondaryActiveTabId: null,
          secondaryGroupOpen: false,
          activeGroupIndex: 0,
          splitDirection: "right",
          isLinearMode: false,
        }) !== false,
    );

    await initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 27,
    });

    expect(mockLoadTabState).toHaveBeenCalledWith(
      "p1",
      new Set(["scene-1", "note-1"]),
      expect.any(Function),
    );
    expect(mockTreeState.setActiveScene).toHaveBeenCalledWith("scene-1");
    expect(mockInitAutoSave).toHaveBeenCalledWith("p1");
  });

  it("does not restore a stale project after a queued project switch", async () => {
    const initializedProjects: Array<string | null> = [];
    const unsubscribe = useExternalRootStore.subscribe((state, previous) => {
      if (!previous.isInitialized && state.isInitialized) {
        initializedProjects.push(mockTreeState.hydratedProjectId);
      }
    });
    let releaseFirstTreeLoad!: () => void;
    const firstTreeLoad = new Promise<void>((resolve) => {
      releaseFirstTreeLoad = resolve;
    });
    mockLoadTree
      .mockImplementationOnce(async (projectId, workspaceOpenRevision) => {
        await firstTreeLoad;
        Object.assign(mockTreeState, {
          nodes: [node({ id: "p1-scene", sourceUri: null })],
          projectId,
          hydratedProjectId: projectId,
          hydratedWorkspaceOpenRevision: workspaceOpenRevision,
        });
      })
      .mockImplementationOnce(async (projectId, workspaceOpenRevision) => {
        Object.assign(mockTreeState, {
          nodes: [node({ id: "p2-scene", sourceUri: null, projectId: "p2" })],
          projectId,
          hydratedProjectId: projectId,
          hydratedWorkspaceOpenRevision: workspaceOpenRevision,
        });
      });

    const oldInit = initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 1,
    });
    await vi.waitFor(() => expect(mockLoadTree).toHaveBeenCalledTimes(1));
    mockCurrentProject.id = "p2";
    const currentInit = initializeExternalMounts({
      projectId: "p2",
      workspaceOpenRevision: 2,
    });
    releaseFirstTreeLoad();
    await Promise.all([oldInit, currentInit]);
    unsubscribe();

    expect(initializedProjects).toEqual(["p2"]);
    expect(mockLoadTabState).toHaveBeenCalledTimes(1);
    expect(mockLoadTabState).toHaveBeenCalledWith(
      "p2",
      new Set(["p2-scene"]),
      expect.any(Function),
    );
    expect(mockInitAutoSave).toHaveBeenCalledWith("p2");
  });

  it("cancels stale reconcile mutations when the workspace switches during register", async () => {
    let releaseOldScan!: (scan: { files: []; dirs: [] }) => void;
    const oldScan = new Promise<{ files: []; dirs: [] }>((resolve) => {
      releaseOldScan = resolve;
    });
    mockGetProjectSetting.mockImplementation(async (projectId, key) => {
      if (projectId === "p1" && key === "external.roots") {
        return JSON.stringify([
          { id: "root-p1", path: "/old-root", label: "Old root" },
        ]);
      }
      return null;
    });
    mockRegisterMount.mockImplementationOnce(() => oldScan);

    const oldInit = initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 1,
    });
    await vi.waitFor(() => expect(mockRegisterMount).toHaveBeenCalledTimes(1));

    mockCurrentProject.id = "p2";
    const currentInit = initializeExternalMounts({
      projectId: "p2",
      workspaceOpenRevision: 2,
    });
    releaseOldScan({ files: [], dirs: [] });
    await Promise.all([oldInit, currentInit]);

    expect(mockCreateNode).not.toHaveBeenCalled();
    expect(mockUpdateNode).not.toHaveBeenCalled();
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(mockUnregisterMount).toHaveBeenCalledWith("root-p1");
  });

  it("rejects an unscoped init when the captured workspace revision changes", async () => {
    let releaseTreeLoad!: () => void;
    const treeLoad = new Promise<void>((resolve) => {
      releaseTreeLoad = resolve;
    });
    mockWorkspaceIdentity.current = {
      path: "/workspace-a.grimodex",
      openRevision: 1,
    };
    mockLoadTree.mockImplementationOnce(
      async (projectId, workspaceOpenRevision) => {
        await treeLoad;
        Object.assign(mockTreeState, {
          nodes: [node({ id: "scene-1", sourceUri: null })],
          projectId,
          hydratedProjectId: projectId,
          hydratedWorkspaceOpenRevision: workspaceOpenRevision,
        });
      },
    );

    const initialization = initializeExternalMounts();
    await vi.waitFor(() => expect(mockLoadTree).toHaveBeenCalledTimes(1));
    mockWorkspaceIdentity.current = {
      path: "/workspace-a.grimodex",
      openRevision: 2,
    };
    releaseTreeLoad();
    await initialization;

    expect(mockLoadTree).toHaveBeenCalledWith("p1", 1);
    expect(mockLoadTabState).not.toHaveBeenCalled();
    expect(mockInitAutoSave).not.toHaveBeenCalled();
  });

  it("cancels a deferred archive before a new workspace can receive it", async () => {
    vi.useFakeTimers();
    useEditorSessionStore.getState().resetForProject();
    useExternalRootStore.setState({
      roots: [{ id: "root-1", path: "/old-root", label: "Old root" }],
      missingRoots: [],
      isInitialized: true,
      conflicts: [],
      mutedWrites: [],
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "old-scene",
        sourceUri: buildSourceUri("root-1", "scene.md"),
      }),
    ]);
    mockLoadSceneContent.mockResolvedValueOnce("{}");

    await handleFileEvent({
      rootId: "root-1",
      kind: "removed",
      relPath: "scene.md",
    });

    mockCurrentProject.id = "p2";
    mockListAllNodes.mockResolvedValue([]);
    await initializeExternalMounts({
      projectId: "p2",
      workspaceOpenRevision: 2,
    });
    const loadCallsAfterSwitch = mockLoadTree.mock.calls.length;
    await vi.advanceTimersByTimeAsync(6000);

    expect(mockUpdateNode).not.toHaveBeenCalled();
    expect(mockLoadTree).toHaveBeenCalledTimes(loadCallsAfterSwitch);
    vi.useRealTimers();
  });

  it("does not let an unscoped init absorb a queued target-revision init", async () => {
    let releaseFirstTreeLoad!: () => void;
    const firstTreeLoad = new Promise<void>((resolve) => {
      releaseFirstTreeLoad = resolve;
    });
    mockLoadTree
      .mockImplementationOnce(() => firstTreeLoad)
      .mockResolvedValue(undefined);

    const unscoped = initializeExternalMounts();
    await vi.waitFor(() => expect(mockLoadTree).toHaveBeenCalledTimes(1));
    const targetRevision = initializeExternalMounts({
      projectId: "p1",
      workspaceOpenRevision: 28,
    });
    releaseFirstTreeLoad();
    await Promise.all([unscoped, targetRevision]);

    expect(mockLoadTree.mock.calls).toEqual([
      ["p1", undefined],
      ["p1", 28],
    ]);
  });
});

/** 保存に失敗したまま閉じた画面の下書きを持つ。 */
async function leaveFailedDraft(sceneId: string, editor = "closed") {
  const key = { kind: "tree", id: sceneId, storage: "file" } as const;
  const owner = createEditorInstanceId(editor);
  const save = vi.fn().mockRejectedValue(new Error("disk full"));
  const hook = renderHook(() =>
    useAutoSave(save, 0, {
      documentKey: () => key,
      detachedOwner: () => owner,
    }),
  );
  act(() => {
    hook.result.current.schedule();
  });
  retainEditorRecoveryDraft(
    key,
    owner,
    { plainText: editor, prosemirror: markdownToPmJson(editor) },
    { scope: "workspace", version: 1 },
  );
  hook.unmount();
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  return {
    key,
    /** 「ファイルから再読み込み」を選んだ時と同じく、この下書きを持ったままにする。 */
    keepOnFileChoice: () =>
      discardOpenAutoSavesForDocument(
        key,
        discardRegisteredDocumentDrafts(key),
      ),
    expectKept() {
      expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
      expect(
        collectEditorRecoveryDrafts().map(({ plainText }) => plainText),
      ).toContain(editor);
    },
    drop() {
      clearRetainedEditorRecoveryDraft(key, owner);
      discardAllAutoSaves();
    },
  };
}

describe("reload conflict queue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetWriteBackTimers();
    _resetDocumentSaveCoordinatorForTests();
    useEditorSessionStore.getState().resetForProject();
    useExternalRootStore.setState({
      roots: [{ id: "root-1", path: "/mnt", label: "M" }],
      mutedWrites: [],
      conflicts: [],
    });
    mockListAllNodes.mockResolvedValue([
      node({
        id: "scene-1",
        sourceUri: "external-root://root-1/chapter/01.md",
      }),
    ]);
    mockReadExternalFile.mockResolvedValue("external winner\n");
    mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
    mockWriteExternalFile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    _resetWriteBackTimers();
    _resetDocumentSaveCoordinatorForTests();
  });

  const conflictFor = (incomingContent: string) => ({
    sceneId: "scene-1",
    rootId: "root-1",
    relPath: "chapter/01.md",
    incomingContent,
    incomingMtime: "2026-05-24T12:00:00.000Z",
  });
  const sceneUri1 = "external-root://root-1/chapter/01.md";
  const pm = (md: string) => JSON.stringify(markdownToPmJson(md));

  describe("書き戻しの直前に外で変更されたとき", () => {
    const changed = {
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    } as const;
    const error = new IpcInvokeError("external_mount_write_file", {
      code: "EXTERNAL_MOUNT_WRITE_CONFLICT",
      message: "File changed",
      retryable: false,
      outcome: "failed",
    });

    beforeEach(() => {
      vi.useFakeTimers();
      rememberDiskContent("scene-1", sceneUri1, "old\n");
      mockReadExternalFile
        .mockReset()
        .mockResolvedValueOnce("old\n")
        .mockResolvedValue("external\n");
      mockWriteExternalFile.mockRejectedValueOnce(error);
      scheduleWriteBack("scene-1", sceneUri1, pm("local\n"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.for(["keepLocal", "reload"] as const)(
      "次の編集や監視通知を待たずに開き、%s で DB と file が一致する",
      async (choice, { onTestFinished }) => {
        const view = render(createElement(ReloadConflictDialog));
        onTestFinished(() => view.unmount());
        expect(view.queryByRole("dialog")).toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(500));
        expect(view.getByRole("dialog")).toBeTruthy();
        expect(useExternalRootStore.getState().conflicts).toEqual([
          conflictFor("external\n"),
        ]);
        expect(mockSaveSceneContent).not.toHaveBeenCalled();
        expect(hasPendingWriteBack("scene-1")).toBe(true);

        // 同じ変更の遅れた通知が届いても、回答は一度だけで済む。
        await vi.advanceTimersByTimeAsync(1500);
        await act(() => handleFileEvent(changed));
        expect(useExternalRootStore.getState().conflicts).toHaveLength(1);
        mockLoadSceneContent.mockResolvedValueOnce(pm("local\n"));
        await act(async () => {
          fireEvent.click(
            view.getByRole("button", {
              name: i18next.t(`externalMount.${choice}`),
            }),
          );
        });
        await flushAllWriteBacksStrict();
        const winner = choice === "keepLocal" ? "local\n" : "external\n";
        expect(mockWriteExternalFile).toHaveBeenCalledTimes(2);
        expect(mockWriteExternalFile).toHaveBeenLastCalledWith(
          changed.rootId,
          changed.relPath,
          winner,
          "external\n",
        );
        if (choice === "reload") {
          expect(mockSaveSceneContent).toHaveBeenCalledExactlyOnceWith(
            "scene-1",
            expect.objectContaining({ content: pm(winner) }),
          );
        } else {
          expect(mockSaveSceneContent).not.toHaveBeenCalled();
        }
        expect(hasPendingWriteBack("scene-1")).toBe(false);
        expect(useExternalRootStore.getState().conflicts).toEqual([]);
      },
    );

    it("場面指定の書き出しで読み直す間に入力した文と下書きを残す", async ({
      onTestFinished,
    }) => {
      const key = { kind: "tree", id: "scene-1", storage: "file" } as const;
      const editor = createEditorInstanceId("typing");
      const discard = vi.fn();
      registerDiscardHandler(key, editor, discard);
      onTestFinished(() => {
        unregisterDiscardHandler(key, editor, discard);
        clearRetainedEditorRecoveryDraft(key, editor);
        useEditorSessionStore.getState().setDocumentDirty(key, false);
      });
      mockReadExternalFile.mockImplementationOnce(async () => {
        useEditorSessionStore.getState().setDocumentDirty(key, true);
        retainEditorRecoveryDraft(key, editor, {
          plainText: "typed while reading",
          prosemirror: markdownToPmJson("typed while reading"),
        });
        return "external\n";
      });
      await expect(flushWriteBacksForScenes([key.id])).rejects.toMatchObject({
        errors: [error],
      });
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("external\n"),
      ]);
      expect(discard).not.toHaveBeenCalled();
      expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(true);
      expect(collectEditorRecoveryDrafts()).toContainEqual(
        expect.objectContaining({
          instanceId: editor,
          plainText: "typed while reading",
        }),
      );
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(hasPendingWriteBack(key.id)).toBe(true);
    });

    it.for(["通知", "編集"])(
      "読み直せなければ、次の%sで競合画面を開く",
      async (trigger, { onTestFinished }) => {
        const view = render(createElement(ReloadConflictDialog));
        onTestFinished(() => view.unmount());
        if (trigger === "通知") {
          mockReadExternalFile.mockRejectedValueOnce(new Error("read failed"));
        } else {
          // 書けなかった本文と外の変更が同じでも、次の編集で無断で上書きしない。
          mockReadExternalFile.mockResolvedValue("local\n");
          mockGetExternalFileMtime.mockRejectedValueOnce(
            new Error("mtime failed"),
          );
        }
        await expect(flushAllWriteBacksStrict()).rejects.toMatchObject({
          errors: [error],
        });
        expect(view.queryByRole("dialog")).toBeNull();
        expect(hasPendingWriteBack("scene-1")).toBe(true);
        expect(
          useExternalRootStore
            .getState()
            .isMuted(changed.rootId, changed.relPath),
        ).toBe(false);
        await act(async () => {
          if (trigger === "通知") await handleFileEvent(changed);
          else {
            scheduleWriteBack("scene-1", sceneUri1, pm("new edit\n"));
            await vi.advanceTimersByTimeAsync(500);
          }
        });
        expect(view.getByRole("dialog")).toBeTruthy();
        expect(mockSaveSceneContent).not.toHaveBeenCalled();
        expect(mockWriteExternalFile).toHaveBeenCalledOnce();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("externalMount.toast.writeConflict"),
        );
      },
    );
  });

  it("未回答の間は書き戻さず、終了前の書き出しを止める。残すと DB の本文を 1 回書く", async () => {
    mockReadExternalFile.mockResolvedValue("external\n");
    useExternalRootStore.getState().enqueueConflict(conflictFor("external\n"));
    scheduleWriteBack("scene-1", sceneUri1, pm("older\n"));
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    expect(mockWriteExternalFile).not.toHaveBeenCalled();

    mockLoadSceneContent.mockResolvedValueOnce(pm("local\n"));
    await resolveReloadConflict("keep-local");
    await flushAllWriteBacksStrict();
    expect(mockWriteExternalFile.mock.calls).toEqual([
      [
        "root-1",
        "chapter/01.md",
        pmJsonToMarkdown(pm("local\n")),
        "external\n",
      ],
    ]);
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  it("手元を残す選択の後で外が変われば、新しい競合を知らせる", async () => {
    rememberDiskContent("scene-1", sceneUri1, "old\n");
    useExternalRootStore.getState().enqueueConflict(conflictFor("external\n"));
    mockLoadSceneContent.mockResolvedValueOnce(pm("local\n"));
    await resolveReloadConflict("keep-local");
    expect(isKnownDiskContent("scene-1", sceneUri1, "old\n")).toBe(true);
    mockReadExternalFile.mockResolvedValue("newer\n");
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    expect(useExternalRootStore.getState().conflicts).toEqual([
      conflictFor("newer\n"),
    ]);
  });

  it("予約が無い再読込で外が変わっても、書き戻しを予約しない", async () => {
    useExternalRootStore.getState().enqueueConflict(conflictFor("external\n"));
    mockReadExternalFile
      .mockResolvedValueOnce("external\n")
      .mockResolvedValueOnce("newer\n");

    expect(hasPendingWriteBack("scene-1")).toBe(false);
    await resolveReloadConflict("reload");

    expect(mockReadExternalFile).toHaveBeenCalledTimes(2);
    expect(hasPendingWriteBack("scene-1")).toBe(false);
    expect(useExternalRootStore.getState().conflicts).toEqual([
      conflictFor("newer\n"),
    ]);
  });

  it("再読込で別の本文を見つけたら、取り込まず競合を更新する", async () => {
    const key = { kind: "tree", id: "scene-1", storage: "file" } as const;
    const session = createDocumentSaveSession();
    session.retire(key);
    rememberDiskContent("scene-1", sceneUri1, "old\n");
    useExternalRootStore.getState().enqueueConflict(conflictFor("external\n"));
    mockReadExternalFile.mockResolvedValue("newer\n");
    const incomingMtime = "2026-05-25T12:00:00.000Z";
    mockGetExternalFileMtime.mockResolvedValueOnce(incomingMtime);
    await resolveReloadConflict("reload");
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(useExternalRootStore.getState().conflicts).toEqual([
      { ...conflictFor("newer\n"), incomingMtime },
    ]);
    await expect(
      runCoordinatedDocumentSave(key, async () => true, { session }),
    ).resolves.toBe(true);
  });

  describe("未保存の下書きがある場面の再読込", () => {
    const key = { kind: "tree", id: "scene-1", storage: "file" } as const;
    const live = createEditorInstanceId("live");
    const closed = createEditorInstanceId("closed");
    const clearDirty = () =>
      useEditorSessionStore.getState().setDocumentDirty(key, false);

    function expectDrafts(present: boolean, retained = present) {
      expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(
        present,
      );
      expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(present);
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(retained);
      expect(hasPendingWriteBack(key.id)).toBe(present);
    }

    beforeEach(() => {
      rememberDiskContent(key.id, sceneUri1, "old\n");
      mockReadExternalFile.mockResolvedValue("external\n");
      useExternalRootStore
        .getState()
        .enqueueConflict(conflictFor("external\n"));
      useEditorSessionStore.getState().setDocumentDirty(key, true);
      registerDiscardHandler(key, live, clearDirty);
      retainEditorRecoveryDraft(
        key,
        closed,
        { plainText: "draft", prosemirror: markdownToPmJson("draft") },
        { scope: "workspace", version: 1 },
      );
      const hook = renderHook(() =>
        useAutoSave(async () => clearDirty(), 2000, { documentKey: () => key }),
      );
      act(() => {
        hook.result.current.schedule();
      });
      scheduleWriteBack(key.id, sceneUri1, pm("local\n"));
      return () => {
        hook.result.current.cancel();
        hook.unmount();
        unregisterDiscardHandler(key, live, clearDirty);
        clearRetainedEditorRecoveryDraft(key, closed);
        clearDirty();
      };
    });

    it.each(["v2", "old"])(
      "外が %s なら、控えと同じでも下書きを残して競合を更新する",
      async (version) => {
        const disk = `${version}\n`;
        const incomingMtime = "2026-05-25T12:00:00.000Z";
        mockReadExternalFile.mockResolvedValueOnce(disk);
        mockGetExternalFileMtime.mockResolvedValueOnce(incomingMtime);
        await resolveReloadConflict("reload");
        expect(mockWriteExternalFile).not.toHaveBeenCalled();
        expect(mockSaveSceneContent).not.toHaveBeenCalled();
        expect(useExternalRootStore.getState().conflicts).toEqual([
          { ...conflictFor(disk), incomingMtime },
        ]);
        expectDrafts(true);
      },
    );

    it("書き戻し取消し後の再照合で外が変わっていたら、下書きと自動保存を残す", async ({
      onTestFinished,
    }) => {
      const schedule = vi.spyOn(
        await import("./writeBack"),
        "scheduleWriteBack",
      );
      onTestFinished(() => schedule.mockRestore());
      const saved = pm("saved after reload\n");
      mockLoadSceneContent.mockResolvedValueOnce(saved);
      const incomingMtime = "2026-05-25T12:00:00.000Z";
      mockReadExternalFile
        .mockImplementationOnce(async () => {
          expectDrafts(true);
          return "external\n";
        })
        .mockImplementationOnce(async () => {
          expect(hasPendingWriteBack(key.id)).toBe(false);
          expect(isExclusiveDocumentLeaseActive(key)).toBe(true);
          return "newer\n";
        });
      mockGetExternalFileMtime.mockResolvedValueOnce(incomingMtime);
      await resolveReloadConflict("reload");
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(mockReadExternalFile).toHaveBeenCalledTimes(2);
      expect(useExternalRootStore.getState().conflicts).toEqual([
        { ...conflictFor("newer\n"), incomingMtime },
      ]);
      expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(true);
      expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
      expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
      expect(schedule.mock.calls).toEqual([[key.id, sceneUri1, saved]]);
    });

    it("再照合で外が変わったら、競合を更新する前に予約を戻し、終了前の書き出しを止める", async () => {
      mockReadExternalFile
        .mockResolvedValueOnce("external\n")
        .mockResolvedValue("newer\n");
      mockLoadSceneContent.mockResolvedValueOnce(pm("saved\n"));
      mockGetExternalFileMtime.mockImplementationOnce(async () => {
        expect(hasPendingWriteBack(key.id)).toBe(true);
        return "2026-05-24T12:00:00.000Z";
      });

      await resolveReloadConflict("reload");
      expectDrafts(true);
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("newer\n"),
      ]);
      await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      expect(hasPendingWriteBack(key.id)).toBe(true);
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
    });

    it("再照合で更新した競合で手元を残すと、最新の DB 本文で予約し直して競合を解決する", async ({
      onTestFinished,
    }) => {
      const schedule = vi.spyOn(
        await import("./writeBack"),
        "scheduleWriteBack",
      );
      onTestFinished(() => {
        schedule.mockRestore();
      });
      mockReadExternalFile
        .mockResolvedValueOnce("external\n")
        .mockResolvedValue("newer\n");
      const saved = pm("saved\n");
      const latest = pm("latest\n");
      mockLoadSceneContent
        .mockResolvedValueOnce(saved)
        .mockResolvedValueOnce(latest);

      await resolveReloadConflict("reload");
      await resolveReloadConflict("keep-local");
      expect(schedule.mock.calls).toEqual([
        [key.id, sceneUri1, saved],
        [key.id, sceneUri1, latest],
      ]);
      expect(hasPendingWriteBack(key.id)).toBe(true);
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    it("読込みに失敗したら、下書きと元の競合を残す", async () => {
      mockReadExternalFile.mockRejectedValueOnce(new Error("read failed"));
      await expect(resolveReloadConflict("reload")).rejects.toThrow(
        "read failed",
      );
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("external\n"),
      ]);
      expectDrafts(true);
    });

    it.each([
      { step: "再照合", writes: 0 },
      { step: "外部書込み", writes: 1 },
    ])(
      "取消し後の$stepに失敗したら、予約を戻し下書きと競合を残す",
      async ({ step, writes }) => {
        expectDrafts(true);
        const error = new Error(step);
        const failAfterCancel = async () => {
          expect(hasPendingWriteBack(key.id)).toBe(false);
          throw error;
        };
        if (step === "再照合") {
          mockReadExternalFile
            .mockResolvedValueOnce("external\n")
            .mockImplementationOnce(failAfterCancel);
        } else {
          mockWriteExternalFile.mockImplementationOnce(failAfterCancel);
        }

        await mockLoadSceneContent.withImplementation(
          async () => pm("local\n"),
          async () => {
            await expect(resolveReloadConflict("reload")).rejects.toBe(error);
          },
        );
        expect(mockReadExternalFile).toHaveBeenCalledTimes(2);
        expect(mockWriteExternalFile).toHaveBeenCalledTimes(writes);
        expect(mockSaveSceneContent).not.toHaveBeenCalled();
        expect(useExternalRootStore.getState().conflicts).toEqual([
          conflictFor("external\n"),
        ]);
        expect.soft(hasPendingWriteBack(key.id)).toBe(true);
        expect.soft(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
        expect.soft(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
        expect
          .soft(useEditorSessionStore.getState().isDocumentDirty(key))
          .toBe(true);
      },
    );

    function failDirectWrite(
      code: IpcInvokeError["code"] = "EXTERNAL_MOUNT_WRITE_CONFLICT",
      message = "File changed",
    ) {
      const error = new IpcInvokeError("external_mount_write_file", {
        code,
        message,
        retryable: false,
        outcome: "failed",
      });
      mockWriteExternalFile.mockImplementationOnce(async () => {
        expect(hasPendingWriteBack(key.id)).toBe(false);
        throw error;
      });
      return error;
    }

    it.each([
      [
        "ja",
        "外で内容が変わったため、書き込みませんでした。もう一度読み直してください。",
      ],
      [
        "en",
        "The file changed outside the app, so nothing was written. Reload it and try again.",
      ],
    ])(
      "直接の書込みの競合を一度だけ通知する（%s）",
      async (language, message) => {
        await changeUiLanguage(language);
        try {
          const error = failDirectWrite();
          await expect(resolveReloadConflict("reload")).rejects.toBe(error);
          expect(mockWriteExternalFile).toHaveBeenCalledExactlyOnceWith(
            "root-1",
            "chapter/01.md",
            "external\n",
            "external\n",
          );
          expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
        } finally {
          await changeUiLanguage("ja");
        }
      },
    );

    it("再読込ボタンからの書込み競合を通知し、予約を戻して下書きと競合を残す", async ({
      onTestFinished,
    }) => {
      const resolve = vi.spyOn(
        await import("./mountManager"),
        "resolveReloadConflict",
      );
      onTestFinished(() => resolve.mockRestore());
      const error = failDirectWrite();
      mockLoadSceneContent.mockResolvedValueOnce(pm("local\n"));
      const view = render(createElement(ReloadConflictDialog));
      onTestFinished(() => view.unmount());
      fireEvent.click(
        view.getByRole("button", { name: i18next.t("externalMount.reload") }),
      );
      // ボタン側が void で捨てる Promise を観測して、元の例外の伝播も確かめる。
      await expect(resolve.mock.results[0].value).rejects.toBe(error);
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        i18next.t("externalMount.toast.writeConflict"),
      );
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("external\n"),
      ]);
      expectDrafts(true);
    });

    it("直接の書込みが ENOENT で失敗しても競合を通知しない", async () => {
      const error = failDirectWrite("UNKNOWN", "ENOENT: no such file");
      await expect(resolveReloadConflict("reload")).rejects.toBe(error);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("予約を戻す本文が読めなければ、予約を取り消さずに下書きと競合を残す", async () => {
      const error = new Error("load failed");
      await mockLoadSceneContent.withImplementation(
        async () => {
          throw error;
        },
        async () => {
          await expect(resolveReloadConflict("reload")).rejects.toBe(error);
        },
      );
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("external\n"),
      ]);
      expectDrafts(true);
    });

    it("外部書込みの失敗後に再読込して外が変わっていたら、上書きせず競合を更新する", async () => {
      mockWriteExternalFile.mockRejectedValueOnce(new Error("write failed"));
      await mockLoadSceneContent.withImplementation(
        async () => pm("local\n"),
        async () => {
          await expect(resolveReloadConflict("reload")).rejects.toThrow(
            "write failed",
          );
        },
      );

      mockReadExternalFile.mockResolvedValue("newer\n");
      await resolveReloadConflict("reload");
      await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      expect(mockWriteExternalFile).toHaveBeenCalledOnce();
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("newer\n"),
      ]);
      expectDrafts(true);
    });

    it("外部書込み成功後に DB 差し替えが失敗しても、下書きと予約を残す", async ({
      onTestFinished,
    }) => {
      const schedule = vi.spyOn(
        await import("./writeBack"),
        "scheduleWriteBack",
      );
      onTestFinished(() => schedule.mockRestore());
      const savedDraft = pm("local draft\n");
      mockLoadSceneContent.mockResolvedValueOnce(savedDraft);
      const error = new Error("database replacement failed");
      mockSaveSceneContent.mockRejectedValueOnce(error);

      await expect(resolveReloadConflict("reload")).rejects.toBe(error);

      expect(mockWriteExternalFile).toHaveBeenCalledWith(
        "root-1",
        "chapter/01.md",
        "external\n",
        "external\n",
      );
      expect(mockSaveSceneContent).toHaveBeenCalledWith(
        "scene-1",
        expect.objectContaining({ content: pm("external\n") }),
      );
      expectDrafts(true);
      expect(schedule.mock.calls).toEqual([[key.id, sceneUri1, savedDraft]]);
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("external\n"),
      ]);
    });

    it("DB 差し替え後の失敗では、開いている画面の下書きと書き戻し予約を破棄し、閉じた画面の下書きを持つ", async ({
      onTestFinished,
    }) => {
      const schedule = vi.spyOn(
        await import("./writeBack"),
        "scheduleWriteBack",
      );
      onTestFinished(() => schedule.mockRestore());
      const error = new Error("metadata update failed");
      mockLoadSceneContent.mockResolvedValueOnce(pm("local draft\n"));
      mockUpdateNode.mockRejectedValueOnce(error);

      await expect(resolveReloadConflict("reload")).rejects.toBe(error);

      expect(mockSaveSceneContent).toHaveBeenCalledWith(
        "scene-1",
        expect.objectContaining({ content: pm("external\n") }),
      );
      expectDrafts(false, true);
      expect(schedule).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("external\n"),
      ]);
    });

    it("外が表示内容と同じなら、照合後に開いている画面の下書きを捨てて file と DB に反映し、閉じた画面の下書きを持つ", async () => {
      mockReadExternalFile.mockImplementationOnce(async () => {
        expectDrafts(true);
        return "external\n";
      });
      await resolveReloadConflict("reload");
      expectDrafts(false, true);
      expect(mockWriteExternalFile).toHaveBeenCalledWith(
        "root-1",
        "chapter/01.md",
        "external\n",
        "external\n",
      );
      expect(mockSaveSceneContent).toHaveBeenCalledWith(
        "scene-1",
        expect.objectContaining({ content: pm("external\n") }),
      );
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    describe("ファイルの内容を選んだ後に、ファイルがまた変わった時", () => {
      let held: Awaited<ReturnType<typeof leaveFailedDraft>>;
      const changeFile = (markdown: string) => {
        mockReadExternalFile.mockResolvedValue(markdown);
        return handleFileEvent({
          rootId: "root-1",
          relPath: "chapter/01.md",
          kind: "changed",
        });
      };

      beforeEach(async () => {
        held = await leaveFailedDraft(key.id);
        await resolveReloadConflict("reload");
        useExternalRootStore.setState({ mutedWrites: [] });
        mockSaveSceneContent.mockClear();
        return () => held.drop();
      });

      it("持っている下書きだけなら、聞かずに取り込み、下書きは持ったままにする", async () => {
        for (const version of ["next\n", "last\n"]) {
          await changeFile(version);
          expect(mockSaveSceneContent).toHaveBeenLastCalledWith(
            "scene-1",
            expect.objectContaining({ content: pm(version) }),
          );
        }
        expect(mockSaveSceneContent).toHaveBeenCalledTimes(2);
        expect(useExternalRootStore.getState().conflicts).toEqual([]);
        held.expectKept();
      });

      it.each(["未保存の入力", "保存に失敗した本文", "書き出し待ちの本文"])(
        "その後の%sがあれば、取り込まずに聞く",
        async (edit) => {
          let later: typeof held | undefined;
          if (edit === "未保存の入力") {
            useEditorSessionStore.getState().setDocumentDirty(key, true);
          } else if (edit === "保存に失敗した本文") {
            later = await leaveFailedDraft(key.id, "later");
          } else {
            scheduleWriteBack(key.id, sceneUri1, pm("local\n"));
          }
          await changeFile("next\n");
          expect(mockSaveSceneContent).not.toHaveBeenCalled();
          expect(useExternalRootStore.getState().conflicts).toEqual([
            conflictFor("next\n"),
          ]);
          held.expectKept();
          later?.expectKept();
          later?.drop();
        },
      );

      it("その後に保存に失敗した下書きも、もう一度ファイルの内容を選んだ後は数えない", async () => {
        const later = await leaveFailedDraft(key.id, "later");
        await changeFile("next\n");
        await resolveReloadConflict("reload");
        useExternalRootStore.setState({ mutedWrites: [] });
        mockSaveSceneContent.mockClear();
        await changeFile("last\n");
        expect(mockSaveSceneContent).toHaveBeenCalledExactlyOnceWith(
          "scene-1",
          expect.objectContaining({ content: pm("last\n") }),
        );
        expect(useExternalRootStore.getState().conflicts).toEqual([]);
        held.expectKept();
        later.expectKept();
        later.drop();
      });
    });
  });

  it("改名後は新しいパスで控えを照合して保存する", async () => {
    rememberDiskContent("scene-1", sceneUri1, "old\n");
    mockReadExternalFile.mockResolvedValue("old\n");
    const relPath = "chapter/new.md";
    await handleFileEvent({
      rootId: "root-1",
      kind: "renamed",
      oldRelPath: "chapter/01.md",
      relPath,
    });
    expect(isKnownDiskContent("scene-1", sceneUri1, "old\n")).toBe(false);
    scheduleWriteBack(
      "scene-1",
      buildSourceUri("root-1", relPath),
      pm("local\n"),
    );
    await flushAllWriteBacksStrict();
    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      "root-1",
      relPath,
      "local\n",
      "old\n",
    );
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  it("同じ場面の競合は最新の内容に置き換え、通知だけでは取り込まない", async () => {
    useExternalRootStore.getState().enqueueConflict(conflictFor("older\n"));
    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    });
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({ incomingContent: "external winner\n" }),
    ]);
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
  });

  it("再読込の間に置き換わった競合は残す", async () => {
    mockReadExternalFile.mockResolvedValue("older\n");
    useExternalRootStore.getState().enqueueConflict(conflictFor("older\n"));
    mockWriteExternalFile.mockImplementationOnce(async () => {
      useExternalRootStore.getState().enqueueConflict(conflictFor("newer\n"));
    });
    await resolveReloadConflict("reload");
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({ incomingContent: "newer\n" }),
    ]);
  });

  it("queues multiple conflicts instead of overwriting", () => {
    const first = {
      sceneId: "s1",
      rootId: "r1",
      relPath: "a.md",
      incomingContent: "a",
      incomingMtime: "2026-01-01T00:00:00.000Z",
    };
    const second = {
      sceneId: "s2",
      rootId: "r1",
      relPath: "b.md",
      incomingContent: "b",
      incomingMtime: "2026-01-02T00:00:00.000Z",
    };

    useExternalRootStore.getState().enqueueConflict(first);
    useExternalRootStore.getState().enqueueConflict(second);

    expect(useExternalRootStore.getState().conflicts).toEqual([first, second]);

    useExternalRootStore.getState().shiftConflict();

    expect(useExternalRootStore.getState().conflicts).toEqual([second]);
  });

  it("queues an external change behind a scheduled OUT write and reload cancels the stale draft", async () => {
    scheduleWriteBack(
      "scene-1",
      "external-root://root-1/chapter/01.md",
      JSON.stringify(markdownToPmJson("stale local\n")),
    );

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    });

    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({
        sceneId: "scene-1",
        incomingContent: "external winner\n",
      }),
    ]);
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(mockWriteExternalFile).not.toHaveBeenCalled();

    await resolveReloadConflict("reload");

    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      "root-1",
      "chapter/01.md",
      "external winner\n",
      "external winner\n",
    );
    expect(mockSaveSceneContent).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({
        content: JSON.stringify(markdownToPmJson("external winner\n")),
      }),
    );
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  it("queues an external change while a failed unmounted AutoSave retains the local draft", async () => {
    const documentKey = {
      kind: "tree",
      id: "scene-1",
      storage: "file",
    } as const;
    const retiredSave = vi.fn().mockRejectedValue(new Error("disk full"));
    const hook = renderHook(() =>
      useAutoSave(retiredSave, 0, { documentKey: () => documentKey }),
    );

    act(() => {
      hook.result.current.schedule();
    });
    hook.unmount();
    await vi.waitFor(() => expect(retiredSave).toHaveBeenCalledOnce());

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    });

    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({
        sceneId: "scene-1",
        incomingContent: "external winner\n",
      }),
    ]);

    discardAllAutoSaves();
  });

  it("rechecks after the initial clean snapshot and preserves an edit that appears while a prior scene write settles", async () => {
    let releasePriorWrite!: () => void;
    const priorWriteGate = new Promise<void>((resolve) => {
      releasePriorWrite = resolve;
    });
    const priorWrite = serializeSceneWrite("scene-1", () => priorWriteGate);
    const documentKey = {
      kind: "tree",
      id: "scene-1",
      storage: "file",
    } as const;

    const changed = handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    });
    await vi.waitFor(() =>
      expect(isExclusiveDocumentLeaseActive(documentKey)).toBe(true),
    );

    // The watcher already observed a clean document, but a transaction that
    // was admitted just before the synchronous lease can publish dirty while
    // the older DB chain is still settling.
    useEditorSessionStore.getState().setDocumentDirty(documentKey, true);
    releasePriorWrite();
    await Promise.all([priorWrite, changed]);

    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({
        sceneId: "scene-1",
        incomingContent: "external winner\n",
      }),
    ]);
  });

  it("初回照合後に書き戻しタイマーが発火して再予約されても、再照合で競合を更新する", async () => {
    vi.useFakeTimers();
    try {
      useExternalRootStore
        .getState()
        .enqueueConflict(conflictFor("external\n"));
      scheduleWriteBack("scene-1", sceneUri1, pm("local\n"));
      mockReadExternalFile
        .mockImplementationOnce(async () => {
          void serializeSceneWrite("scene-1", async () => {
            await vi.advanceTimersByTimeAsync(500);
            scheduleWriteBack("scene-1", sceneUri1, pm("later\n"));
          });
          return "external\n";
        })
        .mockResolvedValueOnce("external\n") // タイマーで始まった書き戻しの読み
        .mockResolvedValueOnce("newer\n");
      await resolveReloadConflict("reload");
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(mockSaveSceneContent).not.toHaveBeenCalled();
      expect(mockReadExternalFile).toHaveBeenCalledTimes(3);
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflictFor("newer\n"),
      ]);
      expect(hasPendingWriteBack("scene-1")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reload cancels an OUT draft scheduled by a local save before the final check", async () => {
    const documentKey = {
      kind: "tree",
      id: "scene-1",
      storage: "file",
    } as const;
    let releaseLocalSave!: () => void;
    const localSaveGate = new Promise<void>((resolve) => {
      releaseLocalSave = resolve;
    });
    const stalePmJson = JSON.stringify(markdownToPmJson("stale local\n"));
    const localSave = runCoordinatedDocumentSave(documentKey, async () => {
      await localSaveGate;
      scheduleWriteBack(
        "scene-1",
        "external-root://root-1/chapter/01.md",
        stalePmJson,
      );
    });
    useExternalRootStore.getState().enqueueConflict({
      sceneId: "scene-1",
      rootId: "root-1",
      relPath: "chapter/01.md",
      incomingContent: "external winner\n",
      incomingMtime: "2026-05-24T12:00:00.000Z",
    });

    const reload = resolveReloadConflict("reload");
    expect(isExclusiveDocumentLeaseActive(documentKey)).toBe(true);
    releaseLocalSave();
    await Promise.all([localSave, reload]);

    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      "root-1",
      "chapter/01.md",
      "external winner\n",
      "external winner\n",
    );
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  it("publishes the exact-document reload and foreign revision before automatic-import side effects", async () => {
    const documentKey = {
      kind: "tree",
      id: "scene-1",
      storage: "file",
    } as const;
    const detached = createDocumentSaveSession();
    detached.retire(documentKey);
    mockUpdateNode.mockImplementationOnce(async () => {
      expect(
        useExternalWriteStore.getState().reloadNonce[
          externalDocumentStateKey(documentKey)
        ],
      ).toBe(1);
      throw new Error("metadata update failed");
    });

    await expect(
      handleFileEvent({
        rootId: "root-1",
        relPath: "chapter/01.md",
        kind: "changed",
      }),
    ).rejects.toThrow("metadata update failed");
    const sourceUri = buildSourceUri("root-1", "chapter/01.md");
    await expect(
      settleExternalMountMutationsForSourceUris([sourceUri]),
    ).rejects.toThrow("previously failed");

    expect(
      useExternalWriteStore.getState().reloadNonce[
        externalDocumentStateKey(documentKey)
      ],
    ).toBe(1);
    const staleRetry = vi.fn(async () => true);
    await expect(
      runCoordinatedDocumentSave(documentKey, staleRetry, {
        session: detached,
        didPersist: Boolean,
      }),
    ).rejects.toBeInstanceOf(StaleRetiredDocumentSaveError);
    expect(staleRetry).not.toHaveBeenCalled();

    await handleFileEvent({
      rootId: "root-1",
      relPath: "chapter/01.md",
      kind: "changed",
    });
    await expect(
      settleExternalMountMutationsForSourceUris([sourceUri]),
    ).resolves.toBeUndefined();
  });

  it("publishes the chosen disk version before explicit Reload side effects", async () => {
    const documentKey = {
      kind: "tree",
      id: "scene-1",
      storage: "file",
    } as const;
    const detached = createDocumentSaveSession();
    detached.retire(documentKey);
    useExternalRootStore.getState().enqueueConflict({
      sceneId: "scene-1",
      rootId: "root-1",
      relPath: "chapter/01.md",
      incomingContent: "external winner\n",
      incomingMtime: "2026-05-24T12:00:00.000Z",
    });
    mockUpdateNode.mockImplementationOnce(async () => {
      expect(
        useExternalWriteStore.getState().reloadNonce[
          externalDocumentStateKey(documentKey)
        ],
      ).toBe(1);
      throw new Error("metadata update failed");
    });

    await expect(resolveReloadConflict("reload")).rejects.toThrow(
      "metadata update failed",
    );

    expect(
      useExternalWriteStore.getState().reloadNonce[
        externalDocumentStateKey(documentKey)
      ],
    ).toBe(1);
    const staleRetry = vi.fn(async () => true);
    await expect(
      runCoordinatedDocumentSave(documentKey, staleRetry, {
        session: detached,
        didPersist: Boolean,
      }),
    ).rejects.toBeInstanceOf(StaleRetiredDocumentSaveError);
    expect(staleRetry).not.toHaveBeenCalled();
  });
});

describe("再走査の本文の取り込み", () => {
  const rootId =
    "root-rescan" as `${string}-${string}-${string}-${string}-${string}`;
  const sceneUri = buildSourceUri(rootId, "chapter/01.md");
  const body = (...lines: string[]) =>
    JSON.stringify({
      type: "doc",
      content: lines.map((line) =>
        line
          ? { type: "paragraph", content: [{ type: "text", text: line }] }
          : { type: "paragraph" },
      ),
    });
  const scanned = async (
    relPath: string,
    content: string,
    mtime = "2026-05-24T12:00:00.000Z",
  ) => ({
    relPath,
    content,
    mtime,
    contentHash: await contentHash(content),
  });
  let reloaded: string[] = [];
  let unsubscribe = () => {};
  const sceneSaves = () =>
    mockSaveSceneContent.mock.calls.filter(([id]) => id === "scene-existing");

  beforeEach(() => {
    vi.clearAllMocks();
    useExternalRootStore.setState({ conflicts: [], mutedWrites: [] });
    vi.spyOn(crypto, "randomUUID").mockReturnValue(rootId);
    mockCreateNode.mockImplementation(async (params: { id?: string }) => ({
      ...params,
      id: params.id ?? "node-new",
    }));
    mockListAllNodes.mockResolvedValue([
      node({
        id: "mount-folder",
        nodeType: "folder",
        sourceUri: buildMountFolderUri(rootId),
        parentId: null,
      }),
      node({
        id: "scene-existing",
        sourceUri: sceneUri,
        parentId: "mount-folder",
      }),
    ]);
    const before = new Set<string>();
    unsubscribe = subscribeExternalDocumentReloads((key) => before.add(key));
    unsubscribe();
    reloaded = [];
    unsubscribe = subscribeExternalDocumentReloads((key) => {
      if (!before.has(key)) reloaded.push(key);
    });
  });
  afterEach(() => {
    unsubscribe();
    useEditorSessionStore.getState().resetForProject();
    useExternalRootStore.setState({ conflicts: [] });
    _resetWriteBackTimers();
    vi.restoreAllMocks();
  });

  const keptRevision = (content: string) => [
    expect.objectContaining({ projectId: "p1" }),
    "revision_create",
    {
      entityType: "scene",
      entityId: "scene-existing",
      content,
      snapshotType: "auto",
    },
  ];

  /** DB の本文とディスクの内容を指定してマウントする（最初の走査）。 */
  async function mount(db: string, disk: string, mtime?: string) {
    mockLoadSceneContents.mockResolvedValue(new Map([["scene-existing", db]]));
    mockLoadSceneContent.mockResolvedValue(db);
    mockReadExternalFile.mockResolvedValue(disk);
    mockRegisterMount.mockResolvedValue({
      dirs: [],
      files: [await scanned("chapter/01.md", disk, mtime)],
    });
    await addExternalMount("/mnt/novel", "Novel");
  }
  /** 別の md が増えた時の再走査。 */
  async function rescan(db: string, disk: string) {
    mockLoadSceneContents.mockResolvedValue(new Map([["scene-existing", db]]));
    mockLoadSceneContent.mockResolvedValue(db);
    mockReadExternalFile.mockResolvedValue(disk);
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        await scanned("chapter/01.md", disk),
        await scanned("chapter/02.md", "other\n"),
      ],
    });
    await handleFileEvent({ rootId, relPath: "chapter/02.md", kind: "added" });
  }

  it("前に読んだ・書いた内容のままの file は、DB が先に進んでいても書かない", async () => {
    await mount(body("old"), "old\n");
    mockSaveSceneContent.mockClear();
    // 保存済みで書き戻し前（ディスクは前に読んだまま）。
    await rescan(body("old typed"), "old\n");
    expect(sceneSaves()).toEqual([]);
    // 書き戻した後は、書いた内容が控えになる。
    scheduleWriteBack("scene-existing", sceneUri, body("old typed"));
    await flushAllWriteBacksStrict();
    await rescan(body("old typed again"), "old typed\n");
    expect(sceneSaves()).toEqual([]);
  });

  it("競合に答える前の場面は、再走査で DB を書かない", async () => {
    await mount(body("old"), "old\n");
    mockSaveSceneContent.mockClear();
    useExternalRootStore.getState().enqueueConflict({
      sceneId: "scene-existing",
      rootId,
      relPath: "chapter/01.md",
      incomingContent: "external\n",
      incomingMtime: "2026-05-24T12:00:00.000Z",
    });
    await rescan(body("local"), "external\n");
    expect(sceneSaves()).toEqual([]);
    useExternalRootStore.setState({ conflicts: [] });
  });

  it("取り込みで置き換える前の本文を版の履歴に残し、同じ本文なら作らない", async () => {
    await mount(body("old"), "old\n");
    mockWriteRevision.mockClear();
    await rescan(body("old"), "external\n");
    expect(mockWriteRevision.mock.calls).toEqual([keptRevision(body("old"))]);
    mockWriteRevision.mockClear();
    await rescan(body("external"), "external\n");
    expect(mockWriteRevision).not.toHaveBeenCalled();
  });

  describe("版の履歴と取り込み", () => {
    it.each([
      ["書けない", () => Promise.reject(new Error("busy"))],
      ["断られた", () => Promise.resolve(undefined)],
    ])("前の本文を版の履歴に%s時は、取り込まず競合にする", async (_, save) => {
      await mount(body("old"), "old\n");
      mockSaveSceneContent.mockClear();
      mockWriteRevision.mockImplementationOnce(save);
      await rescan(body("old"), "external\n");
      expectScanConflict();
    });

    it("前の本文が最新の版と同じ時は、取り込む", async () => {
      await mount(body("old"), "old\n");
      mockSaveSceneContent.mockClear();
      mockWriteRevision.mockResolvedValueOnce({ created: false });
      await rescan(body("old"), "external\n");
      expect(sceneSaves()).toHaveLength(1);
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });
  });

  describe("控えの無い最初の照合", () => {
    // scanned() が返す file の時刻。
    const fileTime = "2026-05-24T12:00:00.000Z";

    const folder = node({
      id: "mount-folder",
      nodeType: "folder",
      sourceUri: buildMountFolderUri(rootId),
      parentId: null,
    });
    const scene = (sourceMtime: string | null) =>
      node({
        id: "scene-existing",
        sourceUri: sceneUri,
        parentId: "mount-folder",
        sourceMtime,
      });

    /** 起動の時と同じく、控えの無い状態から照合する。 */
    async function start(
      db: string,
      disk: string,
      sourceMtime: string | null,
      mtime = fileTime,
    ) {
      forgetDiskContents();
      mockListAllNodes.mockResolvedValue([folder, scene(sourceMtime)]);
      await mount(db, disk, mtime);
    }
    /** 最後に場面へ覚えた file の時刻。 */
    const rememberedMtime = () =>
      (
        mockUpdateNode.mock.calls
          .filter(([id]) => id === "scene-existing")
          .at(-1)?.[1] as { sourceMtime: string }
      ).sourceMtime;
    function setStrictLineBreaks(value: boolean) {
      useSettingsStore.setState((s) => ({
        cache: {
          ...s.cache,
          "editor.markdownStrictLineBreaks": String(value),
        },
      }));
    }
    afterEach(() => setStrictLineBreaks(false));

    it("file が前に合わせた時のままで本文が違えば、DB も file も書かず競合にする", async () => {
      await start(body("typed"), "external\n", fileTime);
      expectScanConflict();
      expect(mockWriteRevision.mock.calls).toEqual([
        keptRevision(body("typed")),
      ]);
    });

    it.each([
      ["file が後から変わった", "2026-05-24T11:59:59.999Z"],
      ["file の時刻が前より古い", "2026-05-24T12:00:00.001Z"],
      ["前に合わせた時刻が無い", null],
    ])("%s時は、前の本文を版の履歴に残して取り込む", async (_, sourceMtime) => {
      await start(body("typed"), "external\n", sourceMtime);
      expect(sceneSaves()).toHaveLength(1);
      expect(sceneSaves()[0][1].content).toBe(body("external"));
      expect(mockWriteRevision.mock.calls).toEqual([
        keptRevision(body("typed")),
      ]);
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    it("file が前に合わせた時のままで本文も同じなら、本文を書かず競合にもしない", async () => {
      await start(body("same"), "same\n", fileTime);
      expect(sceneSaves()).toEqual([]);
      expect(mockWriteRevision).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    it.each([
      ["OFF から ON", false, true],
      ["ON から OFF", true, false],
    ])(
      "改行の設定を %s に替えただけの場面は、競合にせず今の設定で取り込む",
      async (_, before, after) => {
        const disk = "一行目\n二行目\n\n- 一\n- 二\n";
        setStrictLineBreaks(before);
        const db = JSON.stringify(markdownToPmJson(disk));
        setStrictLineBreaks(after);
        await start(db, disk, fileTime);
        expect(useExternalRootStore.getState().conflicts).toEqual([]);
        expect(mockWriteExternalFile).not.toHaveBeenCalled();
        expect(sceneSaves()).toHaveLength(1);
        expect(sceneSaves()[0][1].content).toBe(
          JSON.stringify(markdownToPmJson(disk)),
        );
        expect(sceneSaves()[0][1].content).not.toBe(db);
        expect(mockWriteRevision.mock.calls).toEqual([keptRevision(db)]);
      },
    );

    it.each([
      ["OFF から ON", false, true],
      ["ON から OFF", true, false],
    ])(
      "改行の設定を %s に替えた後でも、DB の本文が変わっていれば競合にする",
      async (_, before, after) => {
        setStrictLineBreaks(before);
        const db = JSON.stringify(markdownToPmJson("一行目\n書き足した行\n"));
        setStrictLineBreaks(after);
        await start(db, "一行目\n二行目\n", fileTime);
        expect(sceneSaves()).toEqual([]);
        expect(mockWriteExternalFile).not.toHaveBeenCalled();
        expect(useExternalRootStore.getState().conflicts).toHaveLength(1);
      },
    );

    it("空白を改行に直した DB の本文は、もう一方の読み方でも違うので競合にする", async () => {
      const db = JSON.stringify(markdownToPmJson("一行目\n二行目\n"));
      await start(db, "一行目 二行目\n", fileTime);
      expect(sceneSaves()).toEqual([]);
      expect(useExternalRootStore.getState().conflicts).toHaveLength(1);
    });

    it("アプリが書いた file でも、改行の設定を替えただけなら競合にしない", async () => {
      // 末尾の空の段落は file に出ないので、DB の本文とは往復の形で比べる。
      const db = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "一行目" },
              { type: "hardBreak" },
              { type: "text", text: "二行目" },
            ],
          },
          { type: "paragraph" },
        ],
      });
      const disk = pmJsonToMarkdown(db);
      setStrictLineBreaks(true);
      await start(db, disk, fileTime);
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
      expect(sceneSaves()).toHaveLength(1);
    });

    it("照合の途中で見つかった場面も、file が前のままで本文が違えば競合にする", async () => {
      let found = false;
      mockListAllNodes.mockImplementation(async () =>
        found ? [folder, scene(fileTime)] : [folder],
      );
      mockLoadSceneContents.mockImplementation(async () => {
        found = true;
        return new Map<string, string>();
      });
      mockLoadSceneContent.mockResolvedValue(body("typed"));
      mockRegisterMount.mockResolvedValue({
        dirs: [],
        files: [await scanned("chapter/01.md", "external\n")],
      });
      await addExternalMount("/mnt/novel", "Novel");
      expect(mockCreateNode).not.toHaveBeenCalled();
      expectScanConflict();
    });

    it("DB に本文の無い場面は、時刻が同じでも取り込む", async () => {
      await start("{}", "external\n", fileTime);
      expect(sceneSaves()).toHaveLength(1);
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    it("控えのある再走査は、時刻が同じでも内容が変わっていれば取り込む", async () => {
      await start(body("old"), "old\n", fileTime);
      await rescan(body("old"), "external\n");
      expect(sceneSaves()).toHaveLength(1);
      expect(sceneSaves()[0][1].content).toBe(body("external"));
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    it("手元を残すと、DB の本文を file に書き、書いた file の時刻を覚える", async () => {
      await start(body("typed"), "external\n", fileTime);
      mockWriteExternalFile.mockResolvedValueOnce("2026-05-24T12:34:56.789Z");
      await resolveReloadConflict("keep-local");
      await flushAllWriteBacksStrict();
      expect(mockWriteExternalFile).toHaveBeenCalledExactlyOnceWith(
        rootId,
        "chapter/01.md",
        "typed\n",
        "external\n",
      );
      expect(sceneSaves()).toEqual([]);
      expect(mockUpdateNode).toHaveBeenLastCalledWith("scene-existing", {
        sourceMtime: "2026-05-24T12:34:56.789Z",
      });
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });

    it.each([
      ["手元を残した", "keep-local", "typed"],
      ["外の版を採った", "reload", "external"],
    ] as const)(
      "%s後の次の起動は、そのままなら何も書かず、DB だけが変わっていれば競合にする",
      async (_, choice, text) => {
        const writtenAt = "2026-05-24T12:34:56.789Z";
        await start(body("typed"), "external\n", fileTime);
        mockWriteExternalFile.mockResolvedValueOnce(writtenAt);
        await resolveReloadConflict(choice);
        await flushAllWriteBacksStrict();
        const remembered = rememberedMtime();

        mockSaveSceneContent.mockClear();
        await start(body(text), `${text}\n`, remembered, writtenAt);
        expect(sceneSaves()).toEqual([]);
        expect(useExternalRootStore.getState().conflicts).toEqual([]);

        await start(body("edited"), `${text}\n`, remembered, writtenAt);
        expect(sceneSaves()).toEqual([]);
        expect(useExternalRootStore.getState().conflicts).toHaveLength(1);
      },
    );

    it("外の版を採ると、取り込んで、書いた file の時刻を覚える", async () => {
      await start(body("typed"), "external\n", fileTime);
      mockWriteExternalFile.mockResolvedValueOnce("2026-05-24T12:34:56.789Z");
      await resolveReloadConflict("reload");
      expect(sceneSaves()).toHaveLength(1);
      expect(sceneSaves()[0][1].content).toBe(body("external"));
      expect(mockUpdateNode).toHaveBeenLastCalledWith("scene-existing", {
        sourceMtime: "2026-05-24T12:34:56.789Z",
      });
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });
  });

  it("控えが無くても、往復で落ちる末尾の空の段落だけなら書かない", async () => {
    const db = body("old", "tail", "");
    await mount(db, pmJsonToMarkdown(db));
    expect(sceneSaves()).toEqual([]);
  });

  it("外が変えて未保存が無ければ、取り込んで再読込を知らせる", async () => {
    await mount(body("old"), "old\n");
    mockSaveSceneContent.mockClear();
    await rescan(body("old"), "external\n");
    expect(sceneSaves()).toHaveLength(1);
    expect(sceneSaves()[0][1].content).toBe(body("external"));
    expect(reloaded.join()).toContain("scene-existing");
  });

  it("ファイルの内容を選んだ時に持った下書きだけなら、再走査も聞かずに取り込む", async () => {
    await mount(body("old"), "old\n");
    const held = await leaveFailedDraft("scene-existing");
    held.keepOnFileChoice();
    mockSaveSceneContent.mockClear();
    try {
      await rescan(body("old"), "external\n");
      expect(sceneSaves()).toEqual([
        [
          "scene-existing",
          expect.objectContaining({ content: body("external") }),
        ],
      ]);
      expect(reloaded.join()).toContain("scene-existing");
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
      held.expectKept();
    } finally {
      held.drop();
    }
  });

  it("ファイルの内容を選んだ後に保存に失敗した本文があれば、再走査は取り込まず競合を知らせる", async () => {
    await mount(body("old"), "old\n");
    const held = await leaveFailedDraft("scene-existing");
    held.keepOnFileChoice();
    const later = await leaveFailedDraft("scene-existing", "later");
    mockSaveSceneContent.mockClear();
    try {
      await rescan(body("old"), "external\n");
      expectScanConflict();
      held.expectKept();
      later.expectKept();
    } finally {
      later.drop();
      held.drop();
    }
  });

  function expectScanConflict() {
    expect(sceneSaves()).toEqual([]);
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    expect(reloaded).toEqual([]);
    expect(isKnownDiskContent("scene-existing", sceneUri, "external\n")).toBe(
      false,
    );
    expect(useExternalRootStore.getState().conflicts).toEqual([
      {
        sceneId: "scene-existing",
        rootId,
        relPath: "chapter/01.md",
        incomingContent: "external\n",
        incomingMtime: "2026-05-24T12:00:00.000Z",
      },
    ]);
  }

  it("書き戻し待ちの再走査は DB と file を保ち、競合を知らせる", async () => {
    await mount(body("old"), "old\n");
    mockSaveSceneContent.mockClear();
    scheduleWriteBack("scene-existing", sceneUri, body("local"));
    await rescan(body("local"), "external\n");
    expectScanConflict();
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
  });

  /** 書けなかった保存を作り、作者が「破棄」を選ぶ。 */
  async function failThenDiscard(db: string, disk: string) {
    await mount(body("old"), disk);
    mockSaveSceneContent.mockClear();
    mockWriteExternalFile.mockRejectedValueOnce(
      new Error("EACCES: permission denied"),
    );
    scheduleWriteBack("scene-existing", sceneUri, db);
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    discardQuiescenceProviders();
    mockSaveSceneContent.mockClear();
  }

  it("破棄の後の開き直しは、前に読んだ内容のままでも DB の本文を置き換えず競合にする", async () => {
    await failThenDiscard(body("typed"), "old\n");
    await rescan(body("typed"), "old\n");
    expect(sceneSaves()).toEqual([]);
    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({
        sceneId: "scene-existing",
        rootId,
        relPath: "chapter/01.md",
        incomingContent: "old\n",
      }),
    ]);
    expect(reloaded).toEqual([]);
  });

  it("破棄の後に外も変わっていれば、置き換えず競合にする", async () => {
    await failThenDiscard(body("typed"), "old\n");
    await rescan(body("typed"), "external\n");
    expect(sceneSaves()).toEqual([]);
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({
        sceneId: "scene-existing",
        incomingContent: "external\n",
      }),
    ]);
    expect(reloaded).toEqual([]);
  });

  it("破棄の後に外で変わったという通知も、DB の本文を置き換えず競合にする", async () => {
    await failThenDiscard(body("typed"), "old\n");
    mockLoadSceneContent.mockResolvedValue(body("typed"));
    mockReadExternalFile.mockResolvedValue("external\n");
    mockWriteExternalFile.mockClear();
    await handleFileEvent({
      rootId,
      relPath: "chapter/01.md",
      kind: "changed",
    });
    expect(sceneSaves()).toEqual([]);
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    expect(useExternalRootStore.getState().conflicts).toEqual([
      expect.objectContaining({
        sceneId: "scene-existing",
        rootId,
        relPath: "chapter/01.md",
        incomingContent: "external\n",
      }),
    ]);
    expect(hasDiscardedWriteBack("scene-existing")).toBe(true);
  });

  it("破棄の後の通知でも、本文が揃っていれば取り込み、印を消す", async () => {
    await failThenDiscard(body("typed"), "old\n");
    mockLoadSceneContent.mockResolvedValue(body("old"));
    mockReadExternalFile.mockResolvedValue("old\n");
    await handleFileEvent({
      rootId,
      relPath: "chapter/01.md",
      kind: "changed",
    });
    expect(sceneSaves().every((call) => call[1].content === body("old"))).toBe(
      true,
    );
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
    expect(hasDiscardedWriteBack("scene-existing")).toBe(false);
  });

  it("破棄の後でも、本文が揃えば競合にせず、印を消す", async () => {
    await failThenDiscard(body("typed"), "old\n");
    await rescan(body("old"), "old\n");
    expect(sceneSaves()).toEqual([]);
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
    expect(hasDiscardedWriteBack("scene-existing")).toBe(false);
  });

  it("破棄の後に作者が再読込で解決したら、覚えた違いを消し、次の外の変更は取り込む", async () => {
    await failThenDiscard(body("typed"), "old\n");
    await rescan(body("typed"), "old\n");
    expect(useExternalRootStore.getState().conflicts).toHaveLength(1);

    mockReadExternalFile.mockResolvedValue("old\n");
    await resolveReloadConflict("reload");
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
    expect(hasDiscardedWriteBack("scene-existing")).toBe(false);

    mockSaveSceneContent.mockClear();
    await rescan(body("old"), "external\n");
    expect(sceneSaves()).toHaveLength(1);
    expect(sceneSaves()[0][1].content).toBe(body("external"));
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  it("排他の中で未保存の入力を見つけた再走査は、取り込まず競合を知らせる", async () => {
    await mount(body("old"), "old\n");
    const key = {
      kind: "tree",
      id: "scene-existing",
      storage: "file",
    } as const;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = serializeSceneWrite(key.id, () => gate);
    const scan = rescan(body("old"), "external\n");
    try {
      await vi.waitFor(() =>
        expect(isExclusiveDocumentLeaseActive(key)).toBe(true),
      );
      useEditorSessionStore.getState().setDocumentDirty(key, true);
    } finally {
      release();
      await Promise.all([write, scan]);
    }
    expectScanConflict();
  });

  it("再走査でパスの表記が変わった場面は新しいパスに控えを移す", async () => {
    await mount(body("old"), "old\n");
    const path = "chapter/01.MD";
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        await scanned(path, "old\n"),
        await scanned("chapter/02.md", "other\n"),
      ],
    });
    await handleFileEvent({ rootId, relPath: "chapter/02.md", kind: "added" });
    expect(isKnownDiskContent("scene-existing", sceneUri, "old\n")).toBe(false);
    scheduleWriteBack(
      "scene-existing",
      buildSourceUri(rootId, path),
      body("local"),
    );
    await flushAllWriteBacksStrict();
    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      rootId,
      path,
      "local\n",
      "old\n",
    );
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  /** 走査が stale を読んだ後に、next の書き戻しを試みる再走査。 */
  async function rescanOverWriteBack(
    db: string,
    stale: string,
    next: string,
    conflict = false,
  ) {
    mockLoadSceneContents.mockResolvedValue(new Map([["scene-existing", db]]));
    mockLoadSceneContent.mockResolvedValue(db);
    mockReadExternalFile.mockResolvedValue(stale);
    mockWriteExternalFile.mockImplementationOnce(async (_root, _path, text) => {
      mockReadExternalFile.mockResolvedValue(text);
    });
    mockScanMount.mockImplementationOnce(async () => {
      const files = [
        await scanned("chapter/01.md", stale),
        await scanned("chapter/02.md", "other\n"),
      ];
      scheduleWriteBack("scene-existing", sceneUri, body(next));
      if (conflict) await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      else await flushAllWriteBacksStrict();
      return { dirs: [], files };
    });
    await handleFileEvent({ rootId, relPath: "chapter/02.md", kind: "added" });
  }

  // 一括で読んだ DB が、書き戻しの前（old）と後（new）の両方。
  it.each(["old", "new"])(
    "再走査の途中で書き戻しが終わった古い読みでは、DB も控えも戻さない（DB=%s）",
    async (loaded) => {
      await mount(body("old"), "old\n");
      mockSaveSceneContent.mockClear();
      await rescanOverWriteBack(body(loaded), "old\n", "new");
      expect(sceneSaves()).toEqual([]);
      // その後で外が old に戻したら、取り込む。
      await rescan(body("new"), "old\n");
      expect(sceneSaves()).toHaveLength(1);
      expect(sceneSaves()[0][1].content).toBe(body("old"));
    },
  );

  it("再走査中の書き戻しは直前の照合で止まり、DB も書かない", async () => {
    await mount(body("old"), "old\n");
    mockSaveSceneContent.mockClear();
    await rescanOverWriteBack(body("local"), "external\n", "local", true);
    expectScanConflict();
  });

  it("走査の後に file が消えても、再走査を最後まで進める", async () => {
    await mount(body("old"), "old\n");
    mockCreateNode.mockClear();
    mockReadExternalFile.mockRejectedValue(new Error("not found"));
    mockScanMount.mockResolvedValue({
      dirs: [],
      files: [
        await scanned("chapter/01.md", "external\n"),
        await scanned("chapter/02.md", "other\n"),
      ],
    });
    await handleFileEvent({ rootId, relPath: "chapter/02.md", kind: "added" });
    expect(
      mockCreateNode.mock.calls.some(
        ([params]) =>
          (params as { sourceUri?: string }).sourceUri ===
          buildSourceUri(rootId, "chapter/02.md"),
      ),
    ).toBe(true);
  });
});

describe("外部フォルダの照合", () => {
  const root = { id: "r", path: "/mnt", label: "M" };
  const folder = node({
    id: "mount",
    nodeType: "folder",
    sourceUri: buildMountFolderUri(root.id),
  });
  const archivedAt = "2000-01-01T00:00:00.000Z";
  const scene = (id: string) =>
    node({
      id,
      parentId: folder.id,
      sourceUri: buildSourceUri(root.id, `${id}.md`),
    });
  const archived = { ...scene("old"), archivedAt };
  const body = JSON.stringify(markdownToPmJson("Hello.\n"));
  const archives = () =>
    mockUpdateNode.mock.calls
      .filter(([, patch]) => patch.archivedAt)
      .map(([id]) => id);

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWriteBackTimers();
    useEditorSessionStore.getState().resetForProject();
    useExternalRootStore.setState({
      roots: [],
      mutedWrites: [],
      conflicts: [],
    });
    mockGetProjectSetting.mockResolvedValue(JSON.stringify([root]));
    mockListAllNodes.mockResolvedValue([
      folder,
      scene("a"),
      scene("b"),
      archived,
    ]);
    mockCreateNode.mockImplementation(async (params) => node(params));
    mockRegisterMount.mockResolvedValue(scanFiles("a.md", "b.md"));
    mockLoadSceneContents.mockResolvedValue(
      new Map(["a", "b", "c", "d", "old"].map((id) => [id, body])),
    );
    mockLoadSceneContent.mockResolvedValue(body);
    mockGetExternalFileMtime.mockRejectedValue(absentPath);
    mockReadExternalFile.mockRejectedValue(absentPath);
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetWriteBackTimers();
  });

  it.each([
    { title: "新しい場面を全部作り終えた後", failAt: "", created: 3 },
    { title: "作成が途中で止まった後も", failAt: "d.md", created: 2 },
  ])("$title、言及の照合を 1 回だけ予約する", async ({ failAt, created }) => {
    const schedule = vi.mocked(scheduleMentionBackfill);
    mockRegisterMount.mockResolvedValue(
      scanFiles("a.md", "b.md", "c.md", "d.md", "e.md"),
    );
    mockCreateNode.mockImplementation(async (params) => {
      expect(schedule).not.toHaveBeenCalled();
      if (failAt && params.sourceUri === buildSourceUri(root.id, failAt))
        throw new Error("DB");
      return node(params);
    });
    await initializeExternalMounts({ projectId: "p1" });
    expect(mockCreateNode).toHaveBeenCalledTimes(created);
    expect(schedule.mock.calls).toEqual([["p1"]]);
  });

  it("新しい場面が無い照合では、言及の照合を予約しない", async () => {
    await initializeExternalMounts({ projectId: "p1" });
    expect(mockCreateNode).not.toHaveBeenCalled();
    expect(scheduleMentionBackfill).not.toHaveBeenCalled();
  });

  it("30 日を過ぎた保管分を維持し、同じ場面を再表示して再び保管する", async () => {
    const old: TreeNodeLite = { ...archived };
    const rows = [folder, scene("a"), scene("b"), old];
    mockListAllNodes.mockResolvedValue(rows);
    const open = async (revision: number, ...paths: string[]) => {
      mockRegisterMount.mockResolvedValueOnce(scanFiles(...paths));
      mockLoadTree.mockImplementationOnce(async () => {
        Object.assign(mockTreeState, {
          nodes: rows.filter((row) => !row.archivedAt),
          projectId: "p1",
          hydratedProjectId: "p1",
          hydratedWorkspaceOpenRevision: revision,
        });
      });
      await initializeExternalMounts({
        projectId: "p1",
        workspaceOpenRevision: revision,
      });
      expect(useExternalRootStore.getState().isInitialized).toBe(true);
      expect(toast.error).not.toHaveBeenCalled();
      expect(mockDeleteNode).not.toHaveBeenCalled();
      expect(mockCreateNode).not.toHaveBeenCalled();
      return mockLoadTabState.mock.lastCall?.[1];
    };
    await mockUpdateNode.withImplementation(
      async (id, patch) => {
        if (id === old.id) Object.assign(old, patch);
      },
      async () => {
        expect(await open(1, "a.md", "b.md")).toEqual(new Set(["a", "b"]));
        expect(old.archivedAt).toBe(archivedAt);
        expect(await open(2, "a.md", "b.md", "old.md")).toEqual(
          new Set(["a", "b", "old"]),
        );
        expect(old.archivedAt).toBeNull();
        expect(await open(3, "a.md", "b.md")).toEqual(new Set(["a", "b"]));
        expect(archives()).toEqual(["old"]);
        expect(old.archivedAt).not.toBe(archivedAt);
      },
    );
  });

  it("照合した登録先と開けない登録先の保管分をどちらも維持する", async () => {
    const another = { ...root, id: "other", path: "/other" };
    mockGetProjectSetting.mockResolvedValue(JSON.stringify([root, another]));
    mockRegisterMount
      .mockResolvedValueOnce(scanFiles("a.md", "b.md", "c.md"))
      .mockRejectedValueOnce(new Error("offline"));
    mockListAllNodes.mockResolvedValue([
      folder,
      scene("a"),
      scene("b"),
      scene("c"),
      archived,
      { ...scene("recent"), archivedAt: new Date().toISOString() },
      {
        ...scene("offline"),
        sourceUri: buildSourceUri(another.id, "offline.md"),
        archivedAt,
      },
    ]);
    await initializeExternalMounts();
    expect(useExternalRootStore.getState().missingRoots).toEqual([another]);
    expect(mockGetExternalFileMtime).not.toHaveBeenCalled();
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it("照合の途中で処理が止まった登録先の保管分は維持する", async () => {
    mockLoadSceneContents.mockRejectedValueOnce(new Error("busy"));
    await initializeExternalMounts();
    expect(mockDeleteNode).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it.each([
    { visible: [], previous: ["a"] },
    { visible: ["a.md", "b.md"], previous: ["a", "b", "c", "d"] },
    { visible: ["a.md", "b.md"], previous: ["a", "b", "c", "c"] },
  ])(
    "走査結果が少ない時は全件を維持する $visible",
    async ({ visible, previous }) => {
      mockListAllNodes.mockResolvedValue([
        folder,
        ...previous.map((name, index) => ({
          ...scene(name),
          id: `scene-${index}`,
        })),
        archived,
        node({
          id: "dir",
          nodeType: "folder",
          sourceUri: buildSourceUri(root.id, "dir"),
        }),
      ]);
      mockRegisterMount.mockResolvedValue(scanFiles(...visible));
      await initializeExternalMounts();
      expect(archives()).toEqual([]);
      expect(mockDeleteNode).not.toHaveBeenCalled();
    },
  );

  it.each(["mtime", "read", "unknown"])(
    "個別確認が %s の場面を保ち、他の場面を同期する",
    async (probe) => {
      mockListAllNodes.mockResolvedValue([
        folder,
        scene("a"),
        scene("b"),
        scene("c"),
        scene("d"),
        archived,
      ]);
      mockRegisterMount.mockResolvedValue(scanFiles("a.md", "c.md", "d.md"));
      if (probe === "mtime")
        mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
      if (probe === "read") mockReadExternalFile.mockResolvedValue("");
      if (probe === "unknown")
        mockGetExternalFileMtime.mockRejectedValue(
          new Error("failed to resolve ENOENT.md"),
        );
      await initializeExternalMounts();
      expect(archives()).toEqual([]);
      expect(mockGetExternalFileMtime).toHaveBeenCalledExactlyOnceWith(
        root.id,
        "b.md",
      );
      expect(mockDeleteNode).not.toHaveBeenCalled();
      expect(mockUpdateNode).toHaveBeenCalledWith(
        "a",
        expect.objectContaining({ sourceMtime: expect.any(String) }),
      );
    },
  );

  it("表示中の場面で不在が 1 件ならその場面だけ保管する", async () => {
    mockRegisterMount.mockResolvedValue(scanFiles("a.md"));
    await initializeExternalMounts();
    expect(archives()).toEqual(["b"]);
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it.each([
    ["a.md", "A.md"],
    ["ガ.md", "カ\u3099.md"],
  ])(
    "旧名 %s でも開ける時に %s を同じ場面として扱う",
    async (before, after) => {
      mockListAllNodes.mockResolvedValue([
        folder,
        { ...scene("a"), sourceUri: buildSourceUri(root.id, before) },
      ]);
      mockRegisterMount.mockResolvedValue(scanFiles(after));
      mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
      mockReadExternalFile.mockResolvedValue("Hello.\n");
      await initializeExternalMounts();
      expect(mockUpdateNode).toHaveBeenCalledWith(
        "a",
        expect.objectContaining({ sourceUri: buildSourceUri(root.id, after) }),
      );
      expect(mockGetExternalFileMtime).not.toHaveBeenCalled();
      expect(mockCreateNode).not.toHaveBeenCalled();
      expect(archives()).toEqual([]);
    },
  );

  it("保管中の場面もパスの表記で照合して同じ ID で表示する", async () => {
    mockRegisterMount.mockResolvedValue(scanFiles("a.md", "b.md", "OLD.md"));
    mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
    await initializeExternalMounts();
    expect(mockUpdateNode).toHaveBeenCalledWith(
      "old",
      expect.objectContaining({ sourceUri: buildSourceUri(root.id, "OLD.md") }),
    );
    expect(mockUpdateNode).toHaveBeenCalledWith(
      "old",
      expect.objectContaining({ archivedAt: null }),
    );
    expect(mockCreateNode).not.toHaveBeenCalled();
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it("大文字小文字を区別した別ファイルの完全一致を優先する", async () => {
    mockListAllNodes.mockResolvedValue([folder, scene("a")]);
    mockRegisterMount.mockResolvedValue(scanFiles("A.md", "a.md"));
    await initializeExternalMounts();
    expect(mockUpdateNode).not.toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ sourceUri: expect.any(String) }),
    );
    expect(mockCreateNode).toHaveBeenCalledWith(
      expect.objectContaining({ sourceUri: buildSourceUri(root.id, "A.md") }),
      expect.anything(),
    );
  });

  it("フォルダ名の表記に合わせ、同じ本文の場面もパスで対応させる", async () => {
    const dir = node({
      id: "dir",
      nodeType: "folder",
      parentId: folder.id,
      sourceUri: buildSourceUri(root.id, "Part"),
    });
    mockListAllNodes.mockResolvedValue([
      folder,
      dir,
      ...["a", "b"].map((id) => ({
        ...scene(id),
        parentId: dir.id,
        sourceUri: buildSourceUri(root.id, `Part/${id}.md`),
      })),
    ]);
    mockRegisterMount.mockResolvedValue({
      ...scanFiles("part/b.md", "part/a.md"),
      dirs: [{ relPath: "part", name: "part" }],
    });
    mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
    mockReadExternalFile.mockResolvedValue("Hello.\n");
    await initializeExternalMounts();
    expect(mockUpdateNode).toHaveBeenCalledWith(
      dir.id,
      expect.objectContaining({
        sourceUri: buildSourceUri(root.id, "part"),
        title: "part",
      }),
    );
    for (const id of ["a", "b"]) {
      expect(mockUpdateNode).toHaveBeenCalledWith(
        id,
        expect.objectContaining({
          sourceUri: buildSourceUri(root.id, `part/${id}.md`),
        }),
      );
    }
    expect(mockGetExternalFileMtime).not.toHaveBeenCalled();
    expect(mockCreateNode).not.toHaveBeenCalled();
    expect(archives()).toEqual([]);
  });

  it("保管中のフォルダとその中の場面を維持する", async () => {
    const dir = node({
      id: "dir",
      nodeType: "folder",
      sourceUri: buildSourceUri(root.id, "dir"),
      archivedAt,
    });
    mockListAllNodes.mockResolvedValue([
      folder,
      scene("a"),
      scene("b"),
      dir,
      {
        ...archived,
        parentId: dir.id,
        sourceUri: buildSourceUri(root.id, "dir/old.md"),
      },
    ]);
    await initializeExternalMounts();
    expect(mockGetExternalFileMtime).not.toHaveBeenCalled();
    expect(mockDeleteNode).not.toHaveBeenCalled();
  });

  it.each([
    { visible: [], removed: ["a"] },
    { visible: ["a.md", "b.md"], removed: ["c", "d"] },
    { visible: ["a.md", "b.md", "c.md"], removed: ["d"], unreadable: true },
  ])(
    "通知を待った後に再確認する $visible",
    async ({ visible, removed, unreadable }) => {
      vi.useFakeTimers();
      useExternalRootStore.setState({ roots: [root] });
      mockListAllNodes.mockResolvedValue([
        folder,
        scene("a"),
        scene("b"),
        scene("c"),
        scene("d"),
      ]);
      mockScanMount
        .mockResolvedValueOnce(scanFiles(...visible))
        .mockResolvedValue(scanFiles("a.md", "b.md", "c.md"));
      if (unreadable)
        mockGetExternalFileMtime.mockRejectedValue(new Error("EACCES"));
      for (const id of removed) {
        await handleFileEvent({
          kind: "removed",
          rootId: root.id,
          relPath: `${id}.md`,
        });
      }
      await vi.advanceTimersByTimeAsync(6000);
      expect(archives()).toEqual([]);
      expect(mockScanMount).toHaveBeenCalledOnce();
    },
  );

  describe("保管中の行と同じパスの file", () => {
    const previous = JSON.stringify(markdownToPmJson("Before.\n"));
    const oldUri = buildSourceUri(root.id, "old.md");
    const versions = () =>
      mockWriteRevision.mock.calls.map(([, , payload]) => [
        payload.entityId,
        payload.content,
        payload.snapshotType,
      ]);
    const callsFor = (mock: typeof mockUpdateNode, id: string) =>
      mock.mock.calls.filter(([nodeId]) => nodeId === id);

    beforeEach(() => {
      mockWriteRevision.mockReset().mockResolvedValue({ created: true });
      mockRegisterMount.mockResolvedValue(scanFiles("a.md", "b.md", "old.md"));
      mockScanMount.mockResolvedValue(scanFiles("a.md", "b.md", "old.md"));
      mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
      mockReadExternalFile.mockResolvedValue("Hello.\n");
      mockLoadSceneContent.mockImplementation(async (id: string) =>
        id === "old" ? previous : body,
      );
      mockLoadSceneContents.mockResolvedValue(
        new Map([
          ["a", body],
          ["b", body],
          ["old", previous],
        ]),
      );
    });

    function expectReplaced() {
      expect(versions()).toEqual([["old", previous, "manual"]]);
      expect(callsFor(mockUpdateNode, "old")).toContainEqual([
        "old",
        expect.objectContaining({ archivedAt: null }),
      ]);
      expect(callsFor(mockSaveSceneContent, "old")).toEqual([
        ["old", expect.objectContaining({ content: body })],
      ]);
      expect(mockWriteRevision.mock.invocationCallOrder[0]).toBeLessThan(
        mockSaveSceneContent.mock.invocationCallOrder[0],
      );
      expect(mockCreateNode).not.toHaveBeenCalled();
    }

    function expectUntouched() {
      expect(callsFor(mockUpdateNode, "old")).toEqual([]);
      expect(callsFor(mockSaveSceneContent, "old")).toEqual([]);
      expect(mockCreateNode).not.toHaveBeenCalled();
    }

    const notify = async (kind: "added" | "changed") => {
      useExternalRootStore.setState({ roots: [root] });
      await handleFileEvent({ kind, rootId: root.id, relPath: "old.md" });
    };

    it("起動の照合は前の本文を版に残して同じ場面に file の本文を入れる", async () => {
      await initializeExternalMounts();
      expectReplaced();
    });

    it.each(["added", "changed"] as const)(
      "%s の通知は前の本文を版に残して同じ場面に file の本文を入れる",
      async (kind) => {
        rememberDiskContent("old", oldUri, "Hello.\n");
        await notify(kind);
        expectReplaced();
      },
    );

    it.each(["起動", "added", "changed"] as const)(
      "版を残せない時は本文も保管も変えない（%s）",
      async (kind) => {
        mockWriteRevision.mockRejectedValue(new Error("busy"));
        if (kind === "起動") await initializeExternalMounts();
        else await notify(kind);
        expect(mockWriteRevision).toHaveBeenCalled();
        expectUntouched();
      },
    );

    it("版の書き込みが受け付けられない時は本文も保管も変えない", async () => {
      mockWriteRevision.mockResolvedValue(undefined);
      await initializeExternalMounts();
      expect(mockWriteRevision).toHaveBeenCalled();
      expectUntouched();
    });

    const rows = (...ids: string[]) =>
      mockListAllNodes.mockResolvedValue([
        folder,
        scene("a"),
        scene("b"),
        ...ids.map((id) => ({
          ...scene(id),
          title: id === "old" ? "雨の夜" : id,
          archivedAt,
        })),
      ]);
    const oneNotice =
      "見つからなくなっていたシーン「雨の夜」が戻りました。本文はファイルの内容です。前の本文はリビジョン履歴にあります。";

    it.each(["起動", "added"] as const)(
      "本文が違う 1 件は題を添えて知らせる（%s）",
      async (kind) => {
        rows("old");
        if (kind === "起動") await initializeExternalMounts();
        else await notify(kind);
        expect(vi.mocked(toast.info).mock.calls).toEqual([[oneNotice]]);
      },
    );

    it("本文が違う複数の場面は件数で 1 回知らせる", async () => {
      rows("old", "old2");
      mockRegisterMount.mockResolvedValue(
        scanFiles("a.md", "b.md", "old.md", "old2.md"),
      );
      mockLoadSceneContent.mockImplementation(async (id: string) =>
        id.startsWith("old") ? previous : body,
      );
      await initializeExternalMounts();
      expect(vi.mocked(toast.info).mock.calls).toEqual([
        [
          "見つからなくなっていたシーン 2 件が戻りました。本文はファイルの内容です。前の本文は、それぞれのリビジョン履歴にあります。",
        ],
      ]);
    });

    it("本文が同じ場面は知らせにも件数にも入れない", async () => {
      rows("old", "old2");
      mockRegisterMount.mockResolvedValue(
        scanFiles("a.md", "b.md", "old.md", "old2.md"),
      );
      await initializeExternalMounts();
      expect(callsFor(mockUpdateNode, "old2")).toContainEqual([
        "old2",
        expect.objectContaining({ archivedAt: null }),
      ]);
      expect(vi.mocked(toast.info).mock.calls).toEqual([[oneNotice]]);
    });

    it("保管のままの場面は知らせず、表示中にできた時に知らせる", async () => {
      rows("old");
      let persisted = previous;
      mockLoadSceneContent.mockImplementation(async (id: string) =>
        id === "old" ? persisted : body,
      );
      await mockUpdateNode.withImplementation(
        async (id, patch) => {
          if (id === "old" && patch.archivedAt === null)
            throw new Error("busy");
        },
        async () => {
          await initializeExternalMounts();
        },
      );
      expect(callsFor(mockSaveSceneContent, "old")).toHaveLength(1);
      expect(toast.info).not.toHaveBeenCalled();
      persisted = body;
      await notify("added");
      expect(vi.mocked(toast.info).mock.calls).toEqual([[oneNotice]]);
    });

    it("最新の版が同じ本文の時は整理の対象にならない版を残し直す", async () => {
      mockWriteRevision.mockResolvedValueOnce({ created: false });
      await initializeExternalMounts();
      expect(versions()).toEqual([
        ["old", previous, "manual"],
        ["old", body, "auto"],
        ["old", previous, "manual"],
      ]);
      expect(callsFor(mockSaveSceneContent, "old")).toHaveLength(1);
    });
  });

  describe("同じパスを表示中と保管中の行が持つ時", () => {
    const uri = buildSourceUri(root.id, "a.md");
    const older = { ...scene("a"), id: "a-old", archivedAt };

    beforeEach(() => {
      useExternalRootStore.setState({ roots: [root] });
      mockListAllNodes.mockResolvedValue([
        folder,
        older,
        scene("a"),
        scene("b"),
      ]);
      mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
      mockReadExternalFile.mockResolvedValue("Updated.\n");
    });

    it("変更の通知は表示中の場面に取り込む", async () => {
      await handleFileEvent({
        kind: "changed",
        rootId: root.id,
        relPath: "a.md",
      });
      expect(mockSaveSceneContent.mock.calls.map(([id]) => id)).toEqual(["a"]);
    });

    it("削除の通知は表示中の場面を保管する", async () => {
      vi.useFakeTimers();
      _resetPendingArchives();
      mockScanMount.mockResolvedValue(scanFiles("b.md"));
      mockGetExternalFileMtime.mockRejectedValue(absentPath);
      mockReadExternalFile.mockRejectedValue(absentPath);
      await handleFileEvent({
        kind: "removed",
        rootId: root.id,
        relPath: "a.md",
      });
      await vi.advanceTimersByTimeAsync(6000);
      expect(archives()).toEqual(["a"]);
    });

    it("改名の通知は表示中の場面のパスを変える", async () => {
      await handleFileEvent({
        kind: "renamed",
        rootId: root.id,
        relPath: "c.md",
        oldRelPath: "a.md",
      });
      expect(mockUpdateNode.mock.calls.map(([id]) => id)).toEqual(["a"]);
      expect(older.sourceUri).toBe(uri);
    });

    it("表記が違う時は表示中の場面を先に対応させる", async () => {
      mockListAllNodes.mockResolvedValue([
        folder,
        { ...older, sourceUri: buildSourceUri(root.id, "A.md") },
        scene("a"),
      ]);
      mockRegisterMount.mockResolvedValue(scanFiles("A.md"));
      await initializeExternalMounts();
      expect(mockUpdateNode).toHaveBeenCalledWith(
        "a",
        expect.objectContaining({
          sourceUri: buildSourceUri(root.id, "A.md"),
        }),
      );
      expect(mockUpdateNode.mock.calls.map(([id]) => id)).not.toContain(
        "a-old",
      );
      expect(archives()).toEqual([]);
      expect(mockCreateNode).not.toHaveBeenCalled();
    });
  });

  it("本文が違う保管中の場面は表記の違うパスに結ばない", async () => {
    mockRegisterMount.mockResolvedValue(scanFiles("a.md", "b.md", "OLD.md"));
    mockLoadSceneContent.mockResolvedValue(
      JSON.stringify(markdownToPmJson("Before.\n")),
    );
    await initializeExternalMounts();
    expect(mockUpdateNode.mock.calls.map(([id]) => id)).not.toContain("old");
    expect(mockCreateNode).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceUri: buildSourceUri(root.id, "OLD.md"),
      }),
      expect.anything(),
    );
  });

  describe("保管中の場面を表示にする途中で止まる時", () => {
    const previous = JSON.stringify(markdownToPmJson("Before.\n"));
    const oldUri = buildSourceUri(root.id, "old.md");
    let row: TreeNodeLite;
    let rowBody: string;
    let versions: { content: string; snapshotType: string }[];
    let failAt: "version" | "body" | "metadata" | "mark" | null;

    const stop = (stage: typeof failAt) => {
      if (failAt === stage) throw new Error(`stopped at ${stage}`);
    };

    beforeEach(() => {
      row = { ...archived };
      rowBody = previous;
      versions = [];
      failAt = null;
      mockListAllNodes.mockImplementation(async () => [
        folder,
        scene("a"),
        scene("b"),
        { ...row },
      ]);
      mockUpdateNode.mockImplementation(async (id, patch) => {
        if (id !== "old") return;
        stop("archivedAt" in patch ? "mark" : "metadata");
        Object.assign(row, patch);
      });
      mockSaveSceneContent.mockImplementation(async (id, payload) => {
        if (id === "old") {
          stop("body");
          rowBody = payload.content;
        }
        return { contentVersion: 1, contentUpdatedAt: archivedAt };
      });
      mockWriteRevision.mockReset().mockImplementation(async (...args) => {
        stop("version");
        const { content, snapshotType } = args[2];
        const created = versions.at(-1)?.content !== content;
        if (created) versions.push({ content, snapshotType });
        return { created };
      });
      mockLoadSceneContent.mockImplementation(async (id: string) =>
        id === "old" ? rowBody : body,
      );
      mockLoadSceneContents.mockImplementation(
        async () =>
          new Map([
            ["a", body],
            ["b", body],
            ["old", rowBody],
          ]),
      );
      mockRegisterMount.mockResolvedValue(scanFiles("a.md", "b.md", "old.md"));
      mockScanMount.mockResolvedValue(scanFiles("a.md", "b.md", "old.md"));
      mockGetExternalFileMtime.mockResolvedValue("2026-05-24T12:00:00.000Z");
      mockReadExternalFile.mockResolvedValue("Hello.\n");
      mockGetNode.mockImplementation(async (id: string) =>
        id === "old" ? row : undefined,
      );
    });

    afterEach(() => {
      mockListAllNodes.mockReset();
      mockUpdateNode.mockReset().mockResolvedValue(undefined);
      mockSaveSceneContent.mockReset().mockResolvedValue({
        placedBeatPreview: null,
        contentVersion: 7,
        contentUpdatedAt: "2026-05-24T12:00:01.000Z",
      });
      mockLoadSceneContents.mockReset().mockResolvedValue(new Map());
      mockGetNode.mockReset().mockResolvedValue(undefined);
      mockWriteRevision.mockReset().mockResolvedValue({ created: true });
    });

    const appKeepsPrevious = () =>
      rowBody === previous ||
      versions.some(
        (version) =>
          version.content === previous && version.snapshotType === "manual",
      );

    it.each(["version", "body", "metadata", "mark"] as const)(
      "%s の段で止まっても両方の本文を保ち、開き直すと表示にできる",
      async (stage) => {
        failAt = stage;
        await initializeExternalMounts();
        expect(row.archivedAt).toBe(archivedAt);
        expect(appKeepsPrevious()).toBe(true);
        expect(mockWriteExternalFile).not.toHaveBeenCalled();

        // 保管のままの場面は file へ書き戻さない。
        scheduleWriteBack("old", oldUri, rowBody);
        await flushAllWriteBacksStrict();
        expect(mockWriteExternalFile).not.toHaveBeenCalled();

        // アプリの終了: メモリの状態を捨てて、起動の照合をもう一度流す。
        _resetWriteBackTimers();
        _resetMountAuthorityForTests();
        failAt = null;
        await initializeExternalMounts();
        expect(row.archivedAt).toBeNull();
        expect(rowBody).toBe(body);
        expect(appKeepsPrevious()).toBe(true);
        expect(mockWriteExternalFile).not.toHaveBeenCalled();
      },
    );

    it("本文保存に失敗し、ファイルも元の本文に戻った時は置換を知らせない", async () => {
      failAt = "body";
      await initializeExternalMounts();
      expect(row.archivedAt).toBe(archivedAt);
      failAt = null;
      const scan = scanFiles("a.md", "b.md", "old.md");
      mockScanMount.mockResolvedValue({
        ...scan,
        files: scan.files.map((file) =>
          file.relPath === "old.md" ? { ...file, content: "Before.\n" } : file,
        ),
      });
      await handleFileEvent({
        kind: "added",
        rootId: root.id,
        relPath: "old.md",
      });
      expect(row.archivedAt).toBeNull();
      expect(rowBody).toBe(previous);
      expect(toast.info).not.toHaveBeenCalled();
    });

    it("通知で止まった場面は失敗として残り、次の通知で表示にする", async () => {
      useExternalRootStore.setState({ roots: [root] });
      const notify = () =>
        handleFileEvent({
          kind: "added",
          rootId: root.id,
          relPath: "old.md",
        });
      failAt = "version";
      await notify();
      await expect(
        settleExternalMountMutationsForSourceUris([oldUri]),
      ).rejects.toThrow(/previously failed/);
      failAt = null;
      await notify();
      await settleExternalMountMutationsForSourceUris([oldUri]);
      expect(row.archivedAt).toBeNull();
      expect(rowBody).toBe(body);
    });

    it.each(["未保存の入力", "未解決の衝突"])(
      "%s がある時は保管のままにする",
      async (held) => {
        useExternalRootStore.setState({ roots: [root] });
        if (held === "未保存の入力")
          useEditorSessionStore
            .getState()
            .setDocumentDirty(
              { kind: "tree", id: "old", storage: "file" },
              true,
            );
        else
          useExternalRootStore.getState().enqueueConflict({
            sceneId: "old",
            rootId: root.id,
            relPath: "old.md",
            incomingContent: "Hello.\n",
            incomingMtime: archivedAt,
          });
        await handleFileEvent({
          kind: "added",
          rootId: root.id,
          relPath: "old.md",
        });
        expect(row.archivedAt).toBe(archivedAt);
        expect(rowBody).toBe(previous);
        expect(versions).toEqual([]);
        expect(callsForOld()).toBe(0);
      },
    );

    const callsForOld = () =>
      mockUpdateNode.mock.calls.filter(([id]) => id === "old").length +
      mockSaveSceneContent.mock.calls.filter(([id]) => id === "old").length;

    it("本文が同じでも未保存の入力がある時は保管のままにする", async () => {
      useExternalRootStore.setState({ roots: [root] });
      rowBody = body;
      useEditorSessionStore
        .getState()
        .setDocumentDirty({ kind: "tree", id: "old", storage: "file" }, true);
      await handleFileEvent({
        kind: "added",
        rootId: root.id,
        relPath: "old.md",
      });
      expect(row.archivedAt).toBe(archivedAt);
      expect(callsForOld()).toBe(0);
    });

    it("ファイルの内容を選んだ時に持った下書きだけなら、file の本文を入れて表示中にする", async () => {
      const held = await leaveFailedDraft("old");
      held.keepOnFileChoice();
      try {
        useExternalRootStore.setState({ roots: [root] });
        await handleFileEvent({
          kind: "added",
          rootId: root.id,
          relPath: "old.md",
        });
        expect(row.archivedAt).toBeNull();
        expect(rowBody).toBe(body);
        held.expectKept();
      } finally {
        held.drop();
      }
    });

    it("本文が同じ時は版も本文の保存も作らない", async () => {
      rowBody = body;
      await initializeExternalMounts();
      expect(row.archivedAt).toBeNull();
      expect(versions).toEqual([]);
      expect(
        mockSaveSceneContent.mock.calls.filter(([id]) => id === "old"),
      ).toEqual([]);
    });

    it("保管中の行の改名の通知は照合で扱う", async () => {
      useExternalRootStore.setState({ roots: [root] });
      mockScanMount.mockResolvedValue(scanFiles("a.md", "b.md", "new.md"));
      await handleFileEvent({
        kind: "renamed",
        rootId: root.id,
        relPath: "new.md",
        oldRelPath: "old.md",
      });
      expect(callsForOld()).toBe(0);
      expect(row.sourceUri).toBe(oldUri);
      expect(mockCreateNode).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceUri: buildSourceUri(root.id, "new.md"),
        }),
        expect.anything(),
      );
    });
  });
});
