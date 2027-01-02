import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { ForeshadowPayoffMark } from "@/features/foreshadow/marks/ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "@/features/foreshadow/marks/ForeshadowSetupMark";
import type { BeatMention } from "@/features/editor/beat/extractBeatMentions";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  _resetSceneBodyCommitRegistryForTests,
  subscribeSceneBodyCommits,
  type SceneBodyCommitPublication,
} from "@/lib/sceneBodyCommitRegistry";

/**
 * Behavioral contract for persistSceneBody — the single source of truth for the
 * scene-body save cascade, extracted from EditorPane.coreSave so that both the
 * live editor and the off-screen agent auto-apply path run the identical
 * side-effect fan-out. These assertions pin the orchestration the headless
 * writer relies on.
 */

// vi.mock factories are hoisted above module-level consts, so all mock fns and
// the mutable mock state must live inside vi.hoisted().
const h = vi.hoisted(() => ({
  state: {
    treeNodes: [] as Array<{
      id: string;
      sourceUri?: string;
      nodeType?: "scene" | "note";
    }>,
    codexEntries: [] as Array<{ id: string; name?: string }>,
    activeChatSceneId: null as string | null,
    fileBacked: false,
    electron: false,
    fingerprint: "fingerprint",
  },
  saveSceneContent: vi.fn(async () => ({
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    contentVersion: 1,
    contentUpdatedAt: "2026-07-13T00:00:01.000Z",
  })),
  saveAuthorshipSpans: vi.fn(async () => {}),
  getSceneForeshadowBaseVersions: vi.fn(() => ({ "cached-foreshadow": 7 })),
  saveForeshadowAnchors: vi.fn(async () => []),
  saveAnnotationAnchors: vi.fn(async () => {}),
  extractBeatMentions: vi.fn<(doc: ProseMirrorNode) => BeatMention[]>(() => []),
  upsertSceneBeatMentions: vi.fn<
    (sceneId: string, mentions: BeatMention[]) => Promise<void>
  >(() => Promise.resolve()),
  extractBeatPovOverrides: vi.fn<(doc: ProseMirrorNode) => string[]>(() => []),
  upsertSceneBeatPovOverrides: vi.fn<
    (sceneId: string, povs: string[]) => Promise<void>
  >(() => Promise.resolve()),
  upsertSceneBodyMentions: vi.fn(() => Promise.resolve()),
  listCodexMatchTargets: vi.fn(async () => [] as Array<{ id: string }>),
  recordBodyMentionScans: vi.fn(() => Promise.resolve(true)),
  scheduleMentionBackfill: vi.fn(),
  matcherGuard: vi.fn(() => "guard"),
  scheduleSceneIndex: vi.fn(),
  recordChangeEvent: vi.fn(),
  scheduleWriteBack: vi.fn(),
  setCharCount: vi.fn(),
  setNodePreview: vi.fn(),
  setAiRatio: vi.fn(),
  refreshAiRatio: vi.fn(() => Promise.resolve()),
  refreshContextLayers: vi.fn(() => Promise.resolve()),
  scheduleEditorAnalysisTask: vi.fn(),
  runTimelapseBodyWrite: vi.fn(),
  runOrdinaryTimelapseBodyReplacement: vi.fn(),
  runTimelapseEditorBodyWrite: vi.fn(),
  runOrdinaryTimelapseMutation: vi.fn(),
  deriveSceneAiRatio: vi.fn(() => 37 as number | undefined),
  deriveSceneBodySnapshot: vi.fn<
    typeof import("./sceneBodySnapshot").deriveSceneBodySnapshot
  >(() => ({
    contentJson: JSON.stringify({ type: "doc", content: [] }),
    charCount: 42,
    placedBeatPreview: null,
    unplacedBeatsDoc: "[]",
    unplacedBeatPreview: null,
    unplacedBeatIds: [],
    authorshipSpans: [],
    foreshadowSetups: [],
    foreshadowPayoffs: [],
    foreshadowBaseVersions: {},
    annotationAnchors: [],
    beatMentions: [],
    beatPovOverrides: [],
    docContentSize: 2,
  })),
  saveSceneBodyBundle: vi.fn(async (_payload: unknown) => ({
    placedBeatPreview: null,
    unplacedBeatPreview: null as string | null,
    contentVersion: 2,
    contentUpdatedAt: "2026-07-28T00:00:00.000Z",
    dbTransactionCount: 1,
    foreshadowRows: [],
  })),
  bumpMatrixDataVersion: vi.fn(),
  recordCounter: vi.fn(),
  recordSerializedByteCounter: vi.fn(),
  publishTreeNodeMutation: vi.fn(),
  nextTreeNodeMutationTimestamp: vi.fn(() => "2026-07-28T00:00:00.000Z"),
}));

vi.mock("@/lib/perfLog", () => ({
  markStart: vi.fn(),
  markEnd: vi.fn(),
  recordCounter: h.recordCounter,
  recordSerializedByteCounter: h.recordSerializedByteCounter,
}));
vi.mock("@/lib/debugLog", () => ({
  debugLog: { error: vi.fn(), warn: vi.fn() },
  errorDetail: (e: unknown) => e,
}));
vi.mock("@/features/editor/charCountForBody", () => ({
  countSceneBodyChars: () => 42,
}));
// persistSceneBody はチェーン単位の内側で非チェーンの saveSceneContentInner を
// 呼ぶ (公開 saveSceneContent だと自己 await デッドロック)。mock fn の名前は
// 既存 assertion 互換のため h.saveSceneContent のまま。pendingSceneWrites は
// mock しない — 実チェーンで直列化契約 (I1) をテストする。
vi.mock("@/features/tree/api", () => ({
  saveSceneContentInner: h.saveSceneContent,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      nodes: h.state.treeNodes,
      projectId: "proj-1",
      setCharCount: h.setCharCount,
      setNodePreview: h.setNodePreview,
      setAiRatio: h.setAiRatio,
      refreshAiRatio: h.refreshAiRatio,
    }),
  },
}));
vi.mock("@/features/external-mount/externalRootStore", () => ({
  isFileBackedNode: () => h.state.fileBacked,
}));
vi.mock("@/features/external-mount/writeBack", () => ({
  scheduleWriteBack: h.scheduleWriteBack,
}));
vi.mock("@/features/attribution/api", () => ({
  saveAuthorshipSpans: h.saveAuthorshipSpans,
}));
vi.mock("@/features/foreshadow/saveAnchors", () => ({
  getSceneForeshadowBaseVersions: h.getSceneForeshadowBaseVersions,
  saveForeshadowAnchors: h.saveForeshadowAnchors,
}));
vi.mock("@/features/post-effect/syncAnnotations", () => ({
  saveAnnotationAnchors: h.saveAnnotationAnchors,
}));
vi.mock("@/features/editor/beat/extractBeatMentions", () => ({
  extractBeatMentions: h.extractBeatMentions,
}));
vi.mock("@/features/editor/beat/mentionApi", () => ({
  upsertSceneBeatMentions: h.upsertSceneBeatMentions,
}));
vi.mock("@/features/editor/beat/extractBeatPovOverrides", () => ({
  extractBeatPovOverrides: h.extractBeatPovOverrides,
}));
vi.mock("@/features/editor/beat/beatPovCacheApi", () => ({
  upsertSceneBeatPovOverrides: h.upsertSceneBeatPovOverrides,
}));
vi.mock("@/features/editor/beat/bodyMentionApi", () => ({
  upsertSceneBodyMentions: h.upsertSceneBodyMentions,
}));
vi.mock("@/features/codex/bodyMentionIndexState", () => ({
  readBodyMentionFingerprint: async () => h.state.fingerprint,
  recordBodyMentionScans: h.recordBodyMentionScans,
}));
vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfill: h.scheduleMentionBackfill,
}));
vi.mock("@/features/codex/mentionRescanSource", () => ({
  rescanMatcherGuard: h.matcherGuard,
}));
vi.mock("@/features/codex/api", () => ({
  listCodexMatchTargets: h.listCodexMatchTargets,
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: {
    getState: () => ({
      activeSceneId: h.state.activeChatSceneId,
      refreshContextLayers: h.refreshContextLayers,
    }),
  },
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleSceneIndex: h.scheduleSceneIndex,
}));
vi.mock("@/lib/editorAnalysisScheduler", () => ({
  scheduleEditorAnalysisTask: h.scheduleEditorAnalysisTask,
}));
vi.mock("@/lib/shell", () => ({
  isElectron: () => h.state.electron,
}));
vi.mock("@/features/editor/sceneBodySnapshot", () => ({
  deriveSceneAiRatio: h.deriveSceneAiRatio,
  deriveSceneBodySnapshot: h.deriveSceneBodySnapshot,
}));
vi.mock("@/features/editor/sceneBodyBundleApi", () => ({
  saveSceneBodyBundle: h.saveSceneBodyBundle,
  applyProseStageWithSceneBody: (_stagingId: string, body: unknown) =>
    h.saveSceneBodyBundle(body),
  revertProseStageWithSceneBody: (_stagingId: string, body: unknown) =>
    h.saveSceneBodyBundle(body),
}));
vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/timelapse/recorder")>()),
  getRecorderSessionId: () => "scene-recorder-session",
  recordChangeEvent: h.recordChangeEvent,
}));
vi.mock("@/features/timelapse/bodyWriteMode", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/timelapse/bodyWriteMode")>();
  return {
    ...actual,
    runTimelapseBodyWrite: h.runTimelapseBodyWrite.mockImplementation(
      actual.runTimelapseBodyWrite,
    ),
    runOrdinaryTimelapseBodyReplacement:
      h.runOrdinaryTimelapseBodyReplacement.mockImplementation(
        actual.runOrdinaryTimelapseBodyReplacement,
      ),
    runTimelapseEditorBodyWrite:
      h.runTimelapseEditorBodyWrite.mockImplementation(
        actual.runTimelapseEditorBodyWrite,
      ),
    runOrdinaryTimelapseMutation:
      h.runOrdinaryTimelapseMutation.mockImplementation(
        actual.runOrdinaryTimelapseMutation,
      ),
  };
});
vi.mock("@/features/matrix/matrixDataVersion", () => ({
  bumpMatrixDataVersion: h.bumpMatrixDataVersion,
}));
vi.mock("@/lib/treeNodeMutationRegistry", () => ({
  nextTreeNodeMutationTimestamp: h.nextTreeNodeMutationTimestamp,
  publishTreeNodeMutation: h.publishTreeNodeMutation,
}));

import {
  _resetBodyMentionScanSchedulerForTests,
  persistSceneBody as persistSceneBodyWithBeats,
} from "@/features/editor/persistSceneBody";
import { flushQuiescenceProviderStage } from "@/lib/quiescenceProviders";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
  getTimelapseGenesisDegradation,
  registerTimelapseGenesisRetry,
  settleCurrentTimelapseGenesisBeforeQuiescence,
} from "@/features/timelapse/genesisBarrier";

/** 未配置ビートを対象にしない試験は、空の列を渡す。 */
const persistSceneBody = (
  id: string,
  doc: ProseMirrorNode,
  options: Partial<Parameters<typeof persistSceneBodyWithBeats>[2]> = {},
) => persistSceneBodyWithBeats(id, doc, { unplacedBeatsDoc: "[]", ...options });

const DOC_JSON = { type: "doc", content: [] };
const fakeDoc = { toJSON: () => DOC_JSON } as unknown as ProseMirrorNode;

async function runLatestDerivedTask(): Promise<void> {
  const call = h.scheduleEditorAnalysisTask.mock.calls.at(-1);
  expect(call).toBeDefined();
  const task = call?.[0] as
    | { kind: string; run: () => void | Promise<void> }
    | undefined;
  expect(task?.kind).toBe("derived");
  await task?.run();
}

beforeEach(() => {
  _resetBodyMentionScanSchedulerForTests();
  _resetSceneBodyCommitRegistryForTests();
  vi.clearAllMocks();
  setCurrentWorkspaceIdentity({
    path: "/workspace/test",
    openRevision: 7,
  });
  publishCurrentProjectId("proj-1");
  h.listCodexMatchTargets.mockResolvedValue([]);
  h.state.treeNodes = [{ id: "scene-1", sourceUri: undefined }];
  h.state.codexEntries = [];
  h.state.activeChatSceneId = null;
  h.state.fileBacked = false;
  h.state.electron = false;
});

afterEach(() => {
  _resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  _resetSceneBodyCommitRegistryForTests();
});

/** 保存の返事の版。走査は、この版のままの時だけ書く。 */
const SAVED = { version: 1, updatedAt: "2026-07-13T00:00:01.000Z" };

describe("persistSceneBody — committed-body publication", () => {
  it("publishes the exact scope immediately after content commit even if a later side effect fails", async () => {
    const publications: SceneBodyCommitPublication[] = [];
    const unsubscribe = subscribeSceneBodyCommits((publication) => {
      publications.push(publication);
    });
    h.saveAuthorshipSpans.mockRejectedValueOnce(
      new Error("authorship side effect failed"),
    );

    await expect(persistSceneBody("scene-1", fakeDoc)).rejects.toThrow(
      "authorship side effect failed",
    );

    expect(getCurrentWorkspaceIdentity()).toEqual({
      path: "/workspace/test",
      openRevision: 7,
    });
    expect(publications).toEqual([
      {
        workspacePath: "/workspace/test",
        openRevision: 7,
        projectId: "proj-1",
        sceneId: "scene-1",
        contentVersion: 1,
      },
    ]);
    unsubscribe();
  });
});

describe("persistSceneBody — DB-native scene", () => {
  it("ブラウザー互換保存では読めない列とプレビューを更新しない", async () => {
    await persistSceneBody("scene-1", fakeDoc, {
      baseVersion: 3,
      unplacedBeatsDoc: "[",
    });
    expect(h.saveSceneContent).toHaveBeenCalledWith(
      "scene-1",
      expect.not.objectContaining({ unplacedBeatsDoc: expect.anything() }),
    );
    expect(h.setNodePreview).toHaveBeenCalledWith("scene-1", { placed: null });
  });

  it.each([
    ["本文のあるビート", "展開の案", '["展開の案"]'],
    ["空のビート", "", null],
  ])(
    "渡した未配置ビートを列の値のまま書き、preview を作る（%s）",
    async (_name, text, preview) => {
      h.state.electron = true;
      const unplacedBeatsDoc = JSON.stringify([
        { id: "beat-1", content: [{ type: "text", text }] },
      ]);

      h.saveSceneBodyBundle.mockResolvedValueOnce({
        placedBeatPreview: null,
        unplacedBeatPreview: preview,
        contentVersion: 2,
        contentUpdatedAt: "2026-07-28T00:00:00.000Z",
        dbTransactionCount: 1,
        foreshadowRows: [],
      });
      await persistSceneBodyWithBeats("scene-1", fakeDoc, { unplacedBeatsDoc });

      expect(h.saveSceneBodyBundle.mock.calls[0][0]).not.toHaveProperty(
        "unplacedBeatIds",
      );
      expect(h.setNodePreview).toHaveBeenCalledWith("scene-1", {
        placed: null,
        unplaced: preview,
        unplacedBeatIds: text ? ["beat-1"] : [],
      });

      expect(h.saveSceneBodyBundle).toHaveBeenCalledWith(
        expect.objectContaining({
          unplacedBeatsDoc,
          unplacedBeatPreview: preview,
        }),
      );
    },
  );

  it("serializes an Electron tree save once and returns that exact durable snapshot", async () => {
    h.state.electron = true;
    const toJSON = vi.fn(() => DOC_JSON);
    h.deriveSceneBodySnapshot.mockImplementationOnce((doc) => ({
      contentJson: JSON.stringify(doc.toJSON()),
      charCount: 42,
      placedBeatPreview: null,
      unplacedBeatsDoc: "[]",
      unplacedBeatPreview: null,
      unplacedBeatIds: [],
      authorshipSpans: [],
      foreshadowSetups: [],
      foreshadowPayoffs: [],
      foreshadowBaseVersions: {},
      annotationAnchors: [],
      beatMentions: [],
      beatPovOverrides: [],
      docContentSize: 2,
    }));

    const persisted = await persistSceneBody("scene-1", {
      toJSON,
    } as unknown as ProseMirrorNode);

    expect(toJSON).toHaveBeenCalledOnce();
    expect(h.saveSceneBodyBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        contentJson: JSON.stringify(DOC_JSON),
        updatedAt: expect.any(String),
      }),
    );
    expect(persisted).toEqual({
      contentJson: JSON.stringify(DOC_JSON),
      contentVersion: 2,
      contentUpdatedAt: "2026-07-28T00:00:00.000Z",
      foreshadowRows: [],
    });
  });

  it.each(["note", "scene"] as const)(
    "handles marks with missing or inconsistent versions and separated payoffs in a %s",
    async (nodeType) => {
      h.state.electron = true;
      h.state.treeNodes = [{ id: "scene-1", nodeType }];
      const { deriveSceneBodySnapshot } = await vi.importActual<
        typeof import("./sceneBodySnapshot")
      >("./sceneBodySnapshot");
      h.deriveSceneBodySnapshot.mockImplementationOnce(deriveSceneBodySnapshot);
      const schema = getSchema([
        StarterKit,
        ForeshadowSetupMark,
        ForeshadowPayoffMark,
      ]);
      const setup = schema.marks.foreshadowSetup;
      const payoff = schema.marks.foreshadowPayoff;
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, [
          schema.text("版なし", [
            setup.create({ setupId: "setup-1", foreshadowId: "fs-1" }),
          ]),
          schema.text("初版", [
            setup.create({
              setupId: "setup-2",
              foreshadowId: "fs-2",
              baseVersion: 1,
            }),
          ]),
          schema.text("別版", [
            setup.create({
              setupId: "setup-3",
              foreshadowId: "fs-2",
              baseVersion: 2,
            }),
          ]),
          schema.text("回収", [
            payoff.create({ foreshadowId: "fs-3", baseVersion: 3 }),
          ]),
          schema.text("間隔"),
          schema.text("回収", [
            payoff.create({ foreshadowId: "fs-3", baseVersion: 3 }),
          ]),
        ]),
      ]);

      await persistSceneBody("scene-1", doc);

      expect(h.saveSceneBodyBundle).toHaveBeenCalledWith(
        expect.objectContaining({
          contentJson: JSON.stringify(doc.toJSON()),
          foreshadowSetups: [
            { id: "setup-1", foreshadowId: "fs-1", fromPos: 1, toPos: 4 },
            {
              id: "setup-2",
              foreshadowId: "fs-2",
              fromPos: 4,
              toPos: 6,
              baseVersion: 1,
            },
            {
              id: "setup-3",
              foreshadowId: "fs-2",
              fromPos: 6,
              toPos: 8,
              baseVersion: 2,
            },
          ],
          foreshadowPayoffs: [
            { foreshadowId: "fs-3", fromPos: 8, toPos: 10, baseVersion: 3 },
            {
              foreshadowId: "fs-3",
              fromPos: 12,
              toPos: 14,
              baseVersion: 3,
            },
          ],
          foreshadowBaseVersions: {
            "cached-foreshadow": 7,
            "fs-2": 2,
            "fs-3": 3,
          },
          includeSidecars: true,
        }),
      );
    },
  );

  it("Electron uses one derived snapshot and one domain IPC for content + sidecars", async () => {
    h.state.electron = true;

    await persistSceneBody("scene-1", fakeDoc);

    expect(h.deriveSceneBodySnapshot).toHaveBeenCalledWith(fakeDoc, [], true);
    expect(h.saveSceneBodyBundle).toHaveBeenCalledTimes(1);
    expect(h.saveSceneBodyBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        sceneId: "scene-1",
        projectId: "proj-1",
        requestId: expect.any(String),
        sessionId: "scene-recorder-session",
        eventUid: expect.any(String),
        origin: "human",
        includeSidecars: true,
        contentJson: JSON.stringify(DOC_JSON),
        foreshadowBaseVersions: { "cached-foreshadow": 7 },
        charCount: 42,
        updatedAt: expect.any(String),
      }),
    );
    const writePayload = h.saveSceneBodyBundle.mock.calls[0]?.[0] as
      | { eventUid?: string; requestId?: string }
      | undefined;
    expect(writePayload?.eventUid).toBe(writePayload?.requestId);
    expect(h.saveSceneContent).not.toHaveBeenCalled();
    expect(h.saveAuthorshipSpans).not.toHaveBeenCalled();
    expect(h.saveForeshadowAnchors).not.toHaveBeenCalled();
    expect(h.saveAnnotationAnchors).not.toHaveBeenCalled();
    expect(h.upsertSceneBeatMentions).not.toHaveBeenCalled();
    expect(h.upsertSceneBeatPovOverrides).not.toHaveBeenCalled();
    expect(h.bumpMatrixDataVersion).toHaveBeenCalledTimes(1);
    expect(h.recordCounter).toHaveBeenCalledWith("editor.coreSave.domainIpc");
    expect(h.recordCounter).toHaveBeenCalledWith(
      "editor.coreSave.dbTransaction",
      1,
    );
    expect(h.publishTreeNodeMutation).toHaveBeenCalledWith({
      workspacePath: "/workspace/test",
      workspaceOpenRevision: 7,
      projectId: "proj-1",
      nodeId: "scene-1",
      updatedAt: "2026-07-28T00:00:00.000Z",
    });
    expect(h.refreshAiRatio).not.toHaveBeenCalled();
    expect(h.setAiRatio).not.toHaveBeenCalled();

    await runLatestDerivedTask();

    expect(h.deriveSceneAiRatio).toHaveBeenCalledWith(
      h.deriveSceneBodySnapshot.mock.results[0]?.value,
    );
    expect(h.setAiRatio).toHaveBeenCalledWith("scene-1", 37);
    expect(h.refreshAiRatio).not.toHaveBeenCalled();
  });

  it("carries a lifecycle preexisting-draft permit into the native body replacement", async () => {
    h.state.electron = true;

    await persistSceneBody("scene-1", fakeDoc, { preexistingDraft: true });

    expect(h.runOrdinaryTimelapseBodyReplacement).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        preexistingDraft: true,
      }),
      expect.anything(),
    );
  });

  describe("writer: editor-autosave（EAR-1）", () => {
    const IDENTITY = {
      projectId: "proj-1",
      domain: "editor",
      entityType: "scene",
      entityId: "scene-1",
      storage: "database",
    } as const;

    it("identity が渡されたときだけ fence でなく hold の書込みを使い、identity と preexistingDraft をそのまま渡す", async () => {
      h.state.electron = true;

      await persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
        timelapseDocumentIdentity: IDENTITY,
        preexistingDraft: true,
      });

      expect(h.runTimelapseEditorBodyWrite).toHaveBeenCalledTimes(1);
      expect(h.runTimelapseEditorBodyWrite).toHaveBeenCalledWith(
        {
          projectId: "proj-1",
          allowDegraded: true,
          documentIdentity: IDENTITY,
          preexistingDraft: true,
        },
        expect.anything(),
      );
      expect(h.runTimelapseBodyWrite).not.toHaveBeenCalled();
      expect(h.runOrdinaryTimelapseBodyReplacement).not.toHaveBeenCalled();
    });

    it("T-2：hold を開く（runTimelapseEditorBodyWrite の呼び出し）は doc の捕捉・serialize と同じ同期区間にある（top-level に await が入ったら落ちる）", () => {
      h.state.electron = true;

      // await しない：persistSceneBody の最初の await より前に、serialize と hold の取得が済む。
      const pending = persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
        timelapseDocumentIdentity: IDENTITY,
      });

      expect(h.deriveSceneBodySnapshot).toHaveBeenCalledWith(fakeDoc, [], true);
      expect(h.runTimelapseEditorBodyWrite).toHaveBeenCalledTimes(1);
      return pending.then(() => undefined);
    });

    it("receipt（timelapseDocument）が無くても hold を使う", async () => {
      h.state.electron = true;

      await persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
        timelapseDocumentIdentity: IDENTITY,
      });

      expect(h.runTimelapseEditorBodyWrite).toHaveBeenCalledTimes(1);
      expect(h.runOrdinaryTimelapseBodyReplacement).not.toHaveBeenCalled();
    });

    it("file-backed の場面でも、descriptor の identity（storage: file）どおりの key で hold を開く", async () => {
      h.state.electron = true;
      const fileIdentity = { ...IDENTITY, storage: "file" } as const;

      await persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
        timelapseDocumentIdentity: fileIdentity,
      });

      expect(h.runTimelapseEditorBodyWrite).toHaveBeenCalledWith(
        expect.objectContaining({ documentIdentity: fileIdentity }),
        expect.anything(),
      );
    });

    it("identity が無いとき（推測した identity）は writer があっても hold を開かず従来の fence に倒す", async () => {
      h.state.electron = true;

      await persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
      });

      expect(h.runTimelapseEditorBodyWrite).not.toHaveBeenCalled();
      expect(h.runOrdinaryTimelapseBodyReplacement).toHaveBeenCalledTimes(1);
    });

    it("identity と receipt があっても writer が無ければ従来の fence（外部の呼び手の既定は外部）", async () => {
      h.state.electron = true;

      await persistSceneBody("scene-1", fakeDoc, {
        timelapseDocumentIdentity: IDENTITY,
        timelapseDocument: { id: "receipt" } as never,
      });

      expect(h.runTimelapseEditorBodyWrite).not.toHaveBeenCalled();
      expect(h.runTimelapseBodyWrite).toHaveBeenCalledTimes(1);
    });

    it("timelapseSteps があれば writer があっても Replacement のまま（autoApplyProse は不変）", async () => {
      h.state.electron = true;

      await persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
        timelapseDocumentIdentity: IDENTITY,
        timelapseSteps: [],
      });

      expect(h.runTimelapseEditorBodyWrite).not.toHaveBeenCalled();
      expect(h.runOrdinaryTimelapseBodyReplacement).toHaveBeenCalledTimes(1);
    });

    it("web 経路（Electron でない）では writer を見ない", async () => {
      await persistSceneBody("scene-1", fakeDoc, {
        writer: "editor-autosave",
        timelapseDocumentIdentity: IDENTITY,
      });

      expect(h.runTimelapseEditorBodyWrite).not.toHaveBeenCalled();
      expect(h.runOrdinaryTimelapseMutation).toHaveBeenCalledTimes(1);
    });
  });

  describe("作者が消した伏線の印", () => {
    const removedForeshadowMarks = {
      setupIds: ["setup-1"],
      foreshadowIds: ["f-1"],
    };
    type Options = Partial<Parameters<typeof persistSceneBody>[2]>;
    const sentFor = async (options: Options) => {
      h.state.electron = true;
      const saved = await persistSceneBody("scene-1", fakeDoc, {
        removedForeshadowMarks,
        ...options,
      } as never);
      const sent = h.saveSceneBodyBundle.mock.calls[0]?.[0] as
        | Options
        | undefined;
      // 伝えた印だけを返す。呼び手はそれを控えから外す。
      expect(saved.removedForeshadowMarks).toEqual(
        sent?.removedForeshadowMarks,
      );
      return sent;
    };

    it("作者の通常の保存だけで送る", async () => {
      expect(await sentFor({ writer: "editor-autosave" })).toMatchObject({
        removedForeshadowMarks,
      });
    });

    it.each([
      ["画面の無い書き手", {}],
      ["AI の反映", { writer: "editor-autosave", origin: "ai-apply" }],
      ["提案の反映", { writer: "editor-autosave", proseStagingId: "stage-1" }],
      [
        "提案の反映の取り消し",
        {
          writer: "editor-autosave",
          proseRevertStagingId: "stage-1",
          baseVersion: 0,
        },
      ],
      [
        "渡されない",
        { writer: "editor-autosave", removedForeshadowMarks: undefined },
      ],
    ] as const)("送らない：%s", async (_name, options) => {
      expect(await sentFor(options)).not.toHaveProperty(
        "removedForeshadowMarks",
      );
    });

    it("送らない：外部の file の場面", async () => {
      h.state.treeNodes = [{ id: "scene-1", sourceUri: "file:///x.md" }];
      h.state.fileBacked = true;
      expect(await sentFor({ writer: "editor-autosave" })).not.toHaveProperty(
        "removedForeshadowMarks",
      );
    });
  });

  it("saves foreshadow sidecars of a note in the browser fallback", async () => {
    h.state.treeNodes = [{ id: "scene-1", nodeType: "note" }];

    await persistSceneBody("scene-1", fakeDoc);

    expect(h.saveForeshadowAnchors).toHaveBeenCalledWith("scene-1", fakeDoc);
    expect(h.saveAuthorshipSpans).toHaveBeenCalledWith("scene-1", fakeDoc);
    expect(h.saveAnnotationAnchors).toHaveBeenCalledWith(
      "proj-1",
      "scene-1",
      fakeDoc,
    );
    expect(h.upsertSceneBeatMentions).toHaveBeenCalledWith("scene-1", []);
    expect(h.upsertSceneBeatPovOverrides).toHaveBeenCalledWith("scene-1", []);
  });

  it("forwards the loaded OCC version through the browser fallback", async () => {
    await persistSceneBody("scene-1", fakeDoc, { baseVersion: 7 });

    expect(h.saveSceneContent).toHaveBeenCalledWith("scene-1", {
      content: JSON.stringify(DOC_JSON),
      unplacedBeatsDoc: "[]",
      charCount: 42,
      updatedAt: "2026-07-28T00:00:00.000Z",
      baseVersion: 7,
    });
  });

  it("saves content with serialized doc JSON + char count", async () => {
    await persistSceneBody("scene-1", fakeDoc);
    expect(h.saveSceneContent).toHaveBeenCalledTimes(1);
    expect(h.saveSceneContent).toHaveBeenCalledWith("scene-1", {
      content: JSON.stringify(DOC_JSON),
      unplacedBeatsDoc: "[]",
      charCount: 42,
      updatedAt: "2026-07-28T00:00:00.000Z",
    });
    expect(h.publishTreeNodeMutation).not.toHaveBeenCalled();
  });

  it("records the serialized scene payload as UTF-8 bytes", async () => {
    const localizedJson = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "日本語の本文" }],
        },
      ],
    };
    const serialized = JSON.stringify(localizedJson);

    await persistSceneBody("scene-1", {
      toJSON: () => localizedJson,
    } as unknown as ProseMirrorNode);

    expect(h.recordSerializedByteCounter).toHaveBeenCalledWith(
      "editor.coreSave.serializeBytes",
      serialized,
    );
  });

  it("reuses the save serialization for deferred body mention indexing", async () => {
    const toJSON = vi.fn(() => DOC_JSON);
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);

    await persistSceneBody("scene-1", {
      toJSON,
    } as unknown as ProseMirrorNode);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(h.upsertSceneBodyMentions).toHaveBeenCalledWith(
      "scene-1",
      JSON.stringify(DOC_JSON),
      h.state.codexEntries,
      undefined,
      SAVED,
      "guard",
    );
    expect(h.recordBodyMentionScans).toHaveBeenCalledWith(
      "proj-1",
      "fingerprint",
      [{ sceneId: "scene-1", ...SAVED }],
      "guard",
    );
    expect(h.matcherGuard).toHaveBeenCalledWith("proj-1", h.state.codexEntries);
    expect(h.scheduleMentionBackfill).not.toHaveBeenCalled();
  });

  it("ノートは前提を付けずに行を書き、印も補いの予約も付けない", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
    const nodes = h.state.treeNodes;
    h.state.treeNodes = [{ id: "note-1", nodeType: "note" }] as typeof nodes;
    try {
      await persistSceneBody("note-1", fakeDoc);
      await flushQuiescenceProviderStage("scoped-mutations");
    } finally {
      h.state.treeNodes = nodes;
    }
    expect(h.upsertSceneBodyMentions.mock.calls).toEqual([
      ["note-1", JSON.stringify(DOC_JSON), h.state.codexEntries],
    ]);
    expect(h.recordBodyMentionScans).not.toHaveBeenCalled();
    expect(h.scheduleMentionBackfill).not.toHaveBeenCalled();
  });

  it("走査の前提が変わって行を書かなかった時は、補いの走査を 1 回だけ予約する", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
    h.recordBodyMentionScans.mockResolvedValueOnce(false);
    await persistSceneBody("scene-1", fakeDoc);
    await flushQuiescenceProviderStage("scoped-mutations");
    expect(h.scheduleMentionBackfill.mock.calls).toEqual([["proj-1"]]);
  });

  it.each(["次の保存の走査が控えている", "作業場が替わった"])(
    "行を書かなかった時でも、%sなら補いの走査を予約しない",
    async (reason) => {
      h.state.codexEntries = [{ id: "codex-1" }];
      h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
      h.recordBodyMentionScans.mockImplementationOnce(async () => {
        if (reason === "作業場が替わった")
          setCurrentWorkspaceIdentity({
            path: "/workspace/replacement",
            openRevision: 8,
          });
        else await persistSceneBody("scene-1", fakeDoc);
        return false;
      });
      await persistSceneBody("scene-1", fakeDoc);
      await flushQuiescenceProviderStage("scoped-mutations");
      expect(h.recordBodyMentionScans).toHaveBeenCalledTimes(
        reason === "作業場が替わった" ? 1 : 2,
      );
      expect(h.scheduleMentionBackfill).not.toHaveBeenCalled();
    },
  );

  it("走査の途中で指紋が変わっても、走査の前の指紋で印を書く", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
    h.state.fingerprint = "before";
    h.upsertSceneBodyMentions.mockImplementationOnce(async () => {
      h.state.fingerprint = "later";
    });
    try {
      await persistSceneBody("scene-1", fakeDoc);
      await vi.waitFor(() =>
        expect(h.recordBodyMentionScans).toHaveBeenCalledOnce(),
      );
    } finally {
      h.state.fingerprint = "fingerprint";
    }
    expect(h.recordBodyMentionScans).toHaveBeenCalledWith(
      "proj-1",
      "before",
      expect.any(Array),
      "guard",
    );
  });

  it("項目と指紋の読み取りを同時に始める", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    let reply!: () => void;
    h.listCodexMatchTargets.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = () => resolve(h.state.codexEntries);
        }),
    );
    h.state.fingerprint = "before";
    try {
      await persistSceneBody("scene-1", fakeDoc);
      await vi.waitFor(() =>
        expect(h.listCodexMatchTargets).toHaveBeenCalledOnce(),
      );
      h.state.fingerprint = "later";
      reply();
      await vi.waitFor(() =>
        expect(h.recordBodyMentionScans).toHaveBeenCalledOnce(),
      );
    } finally {
      h.state.fingerprint = "fingerprint";
    }
    expect(h.recordBodyMentionScans).toHaveBeenCalledWith(
      "proj-1",
      "before",
      expect.any(Array),
      "guard",
    );
  });

  it("does not mark a scene as scanned when its text cannot be matched", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
    h.upsertSceneBodyMentions.mockImplementationOnce(() =>
      Promise.reject(new Error("matcher unavailable")),
    );

    await persistSceneBody("scene-1", {
      toJSON: () => DOC_JSON,
    } as unknown as ProseMirrorNode);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(h.upsertSceneBodyMentions).toHaveBeenCalledTimes(1);
    expect(h.recordBodyMentionScans).not.toHaveBeenCalled();
  });

  it("coalesces deferred body mention scans to the latest saved document", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
    const firstDoc = {
      toJSON: () => ({ type: "doc", content: [{ text: "first" }] }),
    } as unknown as ProseMirrorNode;
    const secondDoc = {
      toJSON: () => ({ type: "doc", content: [{ text: "second" }] }),
    } as unknown as ProseMirrorNode;

    await Promise.all([
      persistSceneBody("scene-1", firstDoc),
      persistSceneBody("scene-1", secondDoc),
    ]);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(h.upsertSceneBodyMentions).toHaveBeenCalledTimes(1);
    expect(h.upsertSceneBodyMentions).toHaveBeenCalledWith(
      "scene-1",
      JSON.stringify({ type: "doc", content: [{ text: "second" }] }),
      h.state.codexEntries,
      undefined,
      SAVED,
      "guard",
    );
  });

  it("strict quiescence drains a deferred body mention scan before scope replacement", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);
    let releaseUpsert!: () => void;
    h.upsertSceneBodyMentions.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseUpsert = resolve;
        }),
    );

    await persistSceneBody("scene-1", fakeDoc);
    const flushing = flushQuiescenceProviderStage("scoped-mutations");
    await vi.waitFor(() => {
      expect(h.upsertSceneBodyMentions).toHaveBeenCalledTimes(1);
    });
    let settled = false;
    void flushing.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseUpsert();
    await expect(flushing).resolves.toBeUndefined();
    expect(h.recordBodyMentionScans).toHaveBeenCalledTimes(1);
  });

  it("drops a deferred body mention scan after its Workspace authority changes", async () => {
    h.state.codexEntries = [{ id: "codex-1" }];
    h.listCodexMatchTargets.mockResolvedValue(h.state.codexEntries);

    await persistSceneBody("scene-1", fakeDoc);
    setCurrentWorkspaceIdentity({
      path: "/workspace/replacement",
      openRevision: 8,
    });
    await flushQuiescenceProviderStage("scoped-mutations");

    expect(h.listCodexMatchTargets).not.toHaveBeenCalled();
    expect(h.upsertSceneBodyMentions).not.toHaveBeenCalled();
    expect(h.recordBodyMentionScans).not.toHaveBeenCalled();
  });

  it("skips body parsing and scan-state writes when the project has no match targets", async () => {
    await persistSceneBody("scene-1", fakeDoc);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(h.listCodexMatchTargets).toHaveBeenCalledWith("proj-1");
    expect(h.upsertSceneBodyMentions).not.toHaveBeenCalled();
    expect(h.recordBodyMentionScans).not.toHaveBeenCalled();
  });

  it("uses the complete project target set even while panel entries are filtered", async () => {
    const character = { id: "character-a", name: "太郎" };
    const location = { id: "location-b", name: "東京" };
    h.state.codexEntries = [character];
    h.listCodexMatchTargets.mockResolvedValue([character, location]);

    await persistSceneBody("scene-1", fakeDoc);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(h.upsertSceneBodyMentions).toHaveBeenCalledWith(
      "scene-1",
      JSON.stringify(DOC_JSON),
      [character, location],
      undefined,
      SAVED,
      "guard",
    );
  });

  it("runs the schema-dependent anchor/provenance cascade against the doc", async () => {
    await persistSceneBody("scene-1", fakeDoc);
    expect(h.saveAuthorshipSpans).toHaveBeenCalledWith("scene-1", fakeDoc);
    expect(h.saveForeshadowAnchors).toHaveBeenCalledWith("scene-1", fakeDoc);
    expect(h.saveAnnotationAnchors).toHaveBeenCalledWith(
      "proj-1",
      "scene-1",
      fakeDoc,
    );
    expect(h.setNodePreview).toHaveBeenCalled();
    expect(h.refreshAiRatio).not.toHaveBeenCalled();
    expect(h.scheduleSceneIndex).toHaveBeenCalledWith("scene-1");

    await runLatestDerivedTask();

    expect(h.refreshAiRatio).toHaveBeenCalledWith("scene-1");
  });

  it("索引の予約が投げても確定した本文の保存は成功する", async () => {
    h.scheduleSceneIndex.mockImplementationOnce(() => {
      throw new Error("scheduler stopped");
    });
    await expect(persistSceneBody("scene-1", fakeDoc)).resolves.toMatchObject({
      contentJson: JSON.stringify(DOC_JSON),
    });
    expect(h.saveSceneContent).toHaveBeenCalledOnce();
    expect(h.scheduleSceneIndex).toHaveBeenCalledExactlyOnceWith("scene-1");
  });

  it("does not take the file-backed write-back path", async () => {
    await persistSceneBody("scene-1", fakeDoc);
    expect(h.scheduleWriteBack).not.toHaveBeenCalled();
  });

  it("refreshes chat context layers only when the scene is the active chat scene", async () => {
    await persistSceneBody("scene-1", fakeDoc);
    await runLatestDerivedTask();
    expect(h.refreshContextLayers).not.toHaveBeenCalled();
    h.state.activeChatSceneId = "scene-1";
    await persistSceneBody("scene-1", fakeDoc);
    expect(h.refreshContextLayers).not.toHaveBeenCalled();
    await runLatestDerivedTask();
    expect(h.refreshContextLayers).toHaveBeenCalledTimes(1);
  });

  it("drops a deferred refresh after workspace authority changes", async () => {
    h.state.electron = true;
    h.state.activeChatSceneId = "scene-1";
    await persistSceneBody("scene-1", fakeDoc);

    setCurrentWorkspaceIdentity({
      path: "/workspace/reopened",
      openRevision: 8,
    });
    await runLatestDerivedTask();

    expect(h.setAiRatio).not.toHaveBeenCalled();
    expect(h.refreshAiRatio).not.toHaveBeenCalled();
    expect(h.refreshContextLayers).not.toHaveBeenCalled();
  });

  it("hands headless replay steps to the Electron Native bundle without renderer duplication", async () => {
    h.state.electron = true;
    const steps = [{ stepType: "replace", from: 1, to: 1 }];

    await persistSceneBody("scene-1", fakeDoc, {
      origin: "ai-apply",
      timelapseSteps: steps,
    });

    expect(h.saveSceneBodyBundle).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "ai-apply", timelapseSteps: steps }),
    );
    expect(h.recordChangeEvent).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "persists a headless AI edit without replay steps after degradation (Electron: %s)",
    async (electron) => {
      h.state.electron = electron;
      const projectId = "proj-1";
      beginTimelapseGenesisBarrier(projectId).fail(new Error("first failure"));
      const unregister = registerTimelapseGenesisRetry(
        async () => {
          const error = new Error("retry failed");
          beginTimelapseGenesisBarrier(projectId).fail(error);
          throw error;
        },
        () => import("@/features/timelapse/recorder"),
      );
      try {
        await settleCurrentTimelapseGenesisBeforeQuiescence({
          allowDegraded: true,
        });
        expect(getTimelapseGenesisDegradation(projectId)).toBeTruthy();
        await persistSceneBody("scene-1", fakeDoc, {
          origin: "ai-apply",
          timelapseSteps: [{ stepType: "replace", from: 1, to: 1 }],
        });
        if (electron) {
          expect(h.saveSceneBodyBundle).toHaveBeenCalledOnce();
          const payload = h.saveSceneBodyBundle.mock.calls[0]?.[0];
          expect(payload).toMatchObject({
            origin: "ai-apply",
            contentJson: JSON.stringify(DOC_JSON),
          });
          expect(payload).not.toHaveProperty("timelapseSteps");
        } else {
          expect(h.saveSceneContent).toHaveBeenCalledOnce();
        }
        expect(h.recordChangeEvent).not.toHaveBeenCalled();
      } finally {
        unregister();
      }
    },
  );

  it("retains renderer replay capture only for the non-Native compatibility path", async () => {
    const steps = [{ stepType: "replace", from: 1, to: 1 }];

    await persistSceneBody("scene-1", fakeDoc, {
      origin: "ai-apply",
      timelapseSteps: steps,
    });

    expect(h.saveSceneBodyBundle).not.toHaveBeenCalled();
    expect(h.recordChangeEvent).toHaveBeenCalledWith({
      domain: "editor",
      opType: "doc.step",
      projectId: "proj-1",
      sceneId: "scene-1",
      entityType: "scene",
      entityId: "scene-1",
      payload: { steps },
    });
  });
});

describe("persistSceneBody — file-backed scene", () => {
  beforeEach(() => {
    h.state.treeNodes = [{ id: "scene-1", sourceUri: "file:///x.md" }];
    h.state.fileBacked = true;
  });

  it("schedules write-back and char count, then short-circuits the schema cascade", async () => {
    await persistSceneBody("scene-1", fakeDoc);
    expect(h.saveSceneContent).toHaveBeenCalledTimes(1);
    expect(h.scheduleWriteBack).toHaveBeenCalledWith(
      "scene-1",
      "file:///x.md",
      JSON.stringify(DOC_JSON),
    );
    expect(h.setCharCount).toHaveBeenCalledWith("scene-1", 42);
    expect(h.scheduleSceneIndex).toHaveBeenCalledWith("scene-1");
    // schema-dependent side-effects are intentionally skipped for file-backed
    expect(h.saveAuthorshipSpans).not.toHaveBeenCalled();
    expect(h.saveForeshadowAnchors).not.toHaveBeenCalled();
    expect(h.saveAnnotationAnchors).not.toHaveBeenCalled();
  });

  it("uses the Electron bundle without sidecars and preserves write-back", async () => {
    h.state.electron = true;

    await persistSceneBody("scene-1", fakeDoc);

    expect(h.deriveSceneBodySnapshot).toHaveBeenCalledWith(fakeDoc, [], false);
    expect(h.saveSceneBodyBundle).toHaveBeenCalledTimes(1);
    expect(h.saveSceneBodyBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        sceneId: "scene-1",
        includeSidecars: false,
        updatedAt: expect.any(String),
      }),
    );
    expect(h.saveSceneContent).not.toHaveBeenCalled();
    expect(h.bumpMatrixDataVersion).not.toHaveBeenCalled();
    expect(h.scheduleWriteBack).toHaveBeenCalledWith(
      "scene-1",
      "file:///x.md",
      JSON.stringify(DOC_JSON),
    );
  });
});

describe("persistSceneBody — write-write serialization (M3 review I1)", () => {
  const flushTasks = () => new Promise<void>((r) => setTimeout(r, 0));

  it("並行 persist は content+cascade の単一チェーン単位で直列化される", async () => {
    const order: string[] = [];
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    let call = 0;
    // A の content 書き込みを人工的に遅延させ、B を即時にする。チェーンが
    // 無ければ B の content/spans が A の cascade を追い越して
    // 「新 content + 旧 spans」で確定しうる。
    h.saveSceneContent
      .mockImplementationOnce(async () => {
        call = 1;
        order.push("content_A");
        await gateA;
        return {
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: 1,
          contentUpdatedAt: "2026-07-13T00:00:01.000Z",
        };
      })
      .mockImplementationOnce(async () => {
        call = 2;
        order.push("content_B");
        return {
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: 2,
          contentUpdatedAt: "2026-07-13T00:00:02.000Z",
        };
      });
    h.saveAuthorshipSpans
      .mockImplementationOnce(async () => {
        order.push(`spans_${call === 1 ? "A" : "B"}`);
      })
      .mockImplementationOnce(async () => {
        order.push(`spans_${call === 1 ? "A" : "B"}`);
      });

    const pA = persistSceneBody("scene-1", fakeDoc);
    const pB = persistSceneBody("scene-1", fakeDoc);

    await flushTasks();
    // B は A のチェーン単位 (content + cascade) 完了まで開始しない
    expect(order).toEqual(["content_A"]);

    releaseA();
    await Promise.all([pA, pB]);
    expect(order).toEqual(["content_A", "spans_A", "content_B", "spans_B"]);
  });

  it("古い保存の Beat mention / POV cache が完了するまで後続保存を開始しない", async () => {
    const mentionsA = [
      { beatId: "beat-a", codexId: "codex-a", role: "actor" as const },
    ];
    const mentionsB = [
      { beatId: "beat-b", codexId: "codex-b", role: "target" as const },
    ];
    const povsA = ["character-a"];
    const povsB = ["character-b"];
    const docA = {
      toJSON: () => ({ type: "doc", content: [{ text: "first" }] }),
    } as unknown as ProseMirrorNode;
    const docB = {
      toJSON: () => ({ type: "doc", content: [{ text: "second" }] }),
    } as unknown as ProseMirrorNode;
    h.extractBeatMentions.mockImplementation((doc) =>
      doc === docA ? mentionsA : mentionsB,
    );
    h.extractBeatPovOverrides.mockImplementation((doc) =>
      doc === docA ? povsA : povsB,
    );

    let releaseMentionA!: () => void;
    const mentionGateA = new Promise<void>((resolve) => {
      releaseMentionA = resolve;
    });
    let releasePovA!: () => void;
    const povGateA = new Promise<void>((resolve) => {
      releasePovA = resolve;
    });
    let mentionHead: BeatMention[] = [];
    let povHead: string[] = [];
    const order: string[] = [];

    h.saveSceneContent
      .mockImplementationOnce(async () => {
        order.push("content_A");
        return {
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: 1,
          contentUpdatedAt: "2026-07-13T00:00:01.000Z",
        };
      })
      .mockImplementationOnce(async () => {
        order.push("content_B");
        return {
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: 2,
          contentUpdatedAt: "2026-07-13T00:00:02.000Z",
        };
      });
    h.upsertSceneBeatMentions
      .mockImplementationOnce(async (_sceneId, mentions) => {
        order.push("mentions_A:start");
        await mentionGateA;
        mentionHead = mentions;
        order.push("mentions_A:end");
      })
      .mockImplementationOnce(async (_sceneId, mentions) => {
        mentionHead = mentions;
        order.push("mentions_B");
      });
    h.upsertSceneBeatPovOverrides
      .mockImplementationOnce(async (_sceneId, povs) => {
        order.push("pov_A:start");
        await povGateA;
        povHead = povs;
        order.push("pov_A:end");
      })
      .mockImplementationOnce(async (_sceneId, povs) => {
        povHead = povs;
        order.push("pov_B");
      });

    const saveA = persistSceneBody("scene-1", docA);
    const saveB = persistSceneBody("scene-1", docB);

    await flushTasks();
    expect(order).toEqual(["content_A", "mentions_A:start"]);
    expect(h.saveSceneContent).toHaveBeenCalledTimes(1);

    releaseMentionA();
    await flushTasks();
    expect(order).toEqual([
      "content_A",
      "mentions_A:start",
      "mentions_A:end",
      "pov_A:start",
    ]);
    expect(h.saveSceneContent).toHaveBeenCalledTimes(1);

    releasePovA();
    await Promise.all([saveA, saveB]);

    expect(order).toEqual([
      "content_A",
      "mentions_A:start",
      "mentions_A:end",
      "pov_A:start",
      "pov_A:end",
      "content_B",
      "mentions_B",
      "pov_B",
    ]);
    expect(mentionHead).toEqual(mentionsB);
    expect(povHead).toEqual(povsB);
  });
});
