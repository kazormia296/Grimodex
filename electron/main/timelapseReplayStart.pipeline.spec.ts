import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getSchema, type Extensions } from "@tiptap/core";
import type { Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import { expect, it, vi } from "vitest";
import type { Envelope, NapiBackendLike } from "../shared/ipcContract.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => unknown>(),
);

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
vi.mock("@grimodex/scan-contract", () =>
  vi.importActual("../../packages/scan-contract/src/index.ts"),
);

function renderer<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ specifier) as Promise<T>;
}

const addon = resolve(__dirname, "../native/grimodex-node/grimodex-node.node");
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => NapiBackendLike;
};

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(envelope.error);
  return envelope.value as T;
}

interface SceneRow {
  content: string;
  version: number;
  unplacedBeatsDoc: string;
}

interface Binding {
  kind: "tree";
  id: string;
  nodeType: "scene";
  storage: "database";
  loadedVersion: number;
}

interface Saved {
  binding: Binding;
  sceneBodyBaseline?: {
    version: number;
    contentJson: string;
    unplacedBeatsDoc: string;
  };
}

interface Cursor {
  doc: ProseMirrorNode;
  appliedSteps: number;
  failure: unknown;
  applyUntil(sequence: number): void;
}

it("replays three autosaves and resumes the same scene at a Native revision restore", async () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "grimodex-replay-start-")),
  );
  const recorder = await renderer<{
    setRecorderEnabled(enabled: boolean): void;
    initRecorderForProject(
      projectId: string,
      workspace: string,
    ): Promise<boolean>;
    getRecorderSessionId(): string;
    flushStrict(): Promise<void>;
    _resetRecorderForTests(): void;
  }>("@/features/timelapse/recorder");
  const { flushQuiescenceProviderStage } = await renderer<{
    flushQuiescenceProviderStage(stage: string): Promise<void>;
  }>("@/lib/quiescenceProviders");
  const backend = new Backend(root);
  try {
    const { createProfileEgressGate } = await import("./profileEgress.js");
    const { registerEventBus } = await import("./events.js");
    const { registerIpcRouter } = await import("./ipc.js");
    const { IPC } = await import("../shared/ipcContract.js");
    const gate = await createProfileEgressGate(backend);
    registerEventBus(backend, undefined, gate);
    registerIpcRouter(
      backend,
      {} as never,
      undefined,
      undefined,
      { active: false } as never,
      gate,
    );
    const event = {
      sender: { id: 91, isDestroyed: () => false, once: () => undefined },
    };
    const handler = handlers.get(IPC.invoke)!;
    const invoke = (cmd: string, args: Record<string, unknown> = {}) =>
      handler(event, cmd, args) as Promise<Envelope>;
    const workspace = join(root, "workspace");
    ok(await invoke("open_workspace", { path: workspace }));
    vi.stubGlobal("window", {
      grimodex: { invoke },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
    });

    const projectId = "default-project";
    const sceneId = crypto.randomUUID();
    const { setCurrentWorkspaceIdentity } = await renderer<{
      setCurrentWorkspaceIdentity(identity: {
        path: string;
        openRevision: number;
      }): void;
    }>("@/runtime/workspaceIdentity");
    const { publishCurrentProjectId } = await renderer<{
      publishCurrentProjectId(id: string): void;
    }>("@/application/project/currentProjectAuthority");
    const { useTreeStore } = await renderer<{
      useTreeStore: { setState(state: { projectId: string }): void };
    }>("@/features/tree/treeStore");
    setCurrentWorkspaceIdentity({ path: workspace, openRevision: 1 });
    publishCurrentProjectId(projectId);
    useTreeStore.setState({ projectId });
    recorder.setRecorderEnabled(true);
    expect(await recorder.initRecorderForProject(projectId, workspace)).toBe(
      true,
    );

    const { createNode, loadSceneFull } = await renderer<{
      createNode(node: {
        id: string;
        projectId: string;
        nodeType: "scene";
        title: string;
        sortOrder: string;
        content: string;
      }): Promise<unknown>;
      loadSceneFull(id: string): Promise<SceneRow>;
    }>("@/features/tree/api");
    const { getEditorExtensions } = await renderer<{
      getEditorExtensions(): Extensions;
    }>("@/features/editor/extensions");
    const { decodeReplaySnapshotPayload } = await renderer<{
      decodeReplaySnapshotPayload(
        schema: Schema,
        payload: unknown,
      ): ProseMirrorNode;
    }>("@/features/timelapse/replayStart");
    type Descriptor = { document?: unknown; documentIdentity: unknown };
    const { createLoadedTimelapseDescriptor, handleSceneEditorTransaction } =
      await renderer<{
        createLoadedTimelapseDescriptor(
          project: string,
          binding: Binding,
        ): Descriptor;
        handleSceneEditorTransaction(input: {
          transaction: Transaction;
          timelapseDescriptor: Descriptor;
          beatIndexRef: { current: unknown };
          beatSceneId: string;
          isApplyingExternalUpdate: boolean;
        }): void;
      }>("@/features/editor/sceneEditorTransactionPipeline");
    const { saveEditorDocument } = await renderer<{
      saveEditorDocument(
        binding: Binding,
        doc: ProseMirrorNode,
        sidecars: undefined,
        options: {
          sceneBodyBaseline: Saved["sceneBodyBaseline"];
          timelapseDocument: unknown;
          timelapseDocumentIdentity: unknown;
          preexistingDraft: boolean;
        },
      ): Promise<Saved>;
    }>("@/features/editor/document/saveEditorDocument");
    const { buildCompositeTimelapsePlan } = await renderer<{
      buildCompositeTimelapsePlan(options: {
        projectId: string;
        sceneId: string;
      }): Promise<{
        events: { sequence: number; opType: string }[];
        cursors: Map<string, Cursor>;
      }>;
    }>("@/features/timelapse/compositeTimelapse");

    const schema = getSchema(getEditorExtensions());
    await createNode({
      id: sceneId,
      projectId,
      nodeType: "scene",
      title: "Replay start",
      sortOrder: "a0",
      content: JSON.stringify(
        schema
          .node("doc", null, [
            schema.node("paragraph", null, schema.text("元")),
          ])
          .toJSON(),
      ),
    });
    const stateOf = (row: SceneRow) =>
      ({
        binding: {
          kind: "tree",
          id: sceneId,
          nodeType: "scene",
          storage: "database",
          loadedVersion: row.version,
        },
        sceneBodyBaseline: {
          version: row.version,
          contentJson: row.content,
          unplacedBeatsDoc: row.unplacedBeatsDoc,
        },
      }) satisfies Saved;
    const initialRow = await loadSceneFull(sceneId);
    const initialDoc = decodeReplaySnapshotPayload(
      schema,
      JSON.parse(initialRow.content),
    );
    expect(initialDoc.textContent).toBe("元");
    let editor = EditorState.create({ doc: initialDoc });
    let saved: Saved = stateOf(initialRow);
    let descriptor = createLoadedTimelapseDescriptor(projectId, saved.binding);
    const beatIndexRef = { current: null };

    async function editAndSave(transaction: Transaction) {
      handleSceneEditorTransaction({
        transaction,
        timelapseDescriptor: descriptor,
        beatIndexRef,
        beatSceneId: sceneId,
        isApplyingExternalUpdate: false,
      });
      expect(descriptor.document).toBeDefined();
      editor = editor.apply(transaction);
      saved = await saveEditorDocument(saved.binding, editor.doc, undefined, {
        sceneBodyBaseline: saved.sceneBodyBaseline,
        timelapseDocument: descriptor.document,
        timelapseDocumentIdentity: descriptor.documentIdentity,
        preexistingDraft: true,
      });
    }

    for (const text of ["一", "二", "三"]) {
      await editAndSave(
        editor.tr.insertText(text, editor.doc.content.size - 1),
      );
    }
    await recorder.flushStrict();
    const plan = () => buildCompositeTimelapsePlan({ projectId, sceneId });
    const ordinary = await plan();
    const ordinaryCursor = ordinary.cursors.get(`scene:${sceneId}`)!;
    expect(ordinaryCursor.doc.toJSON()).toEqual(initialDoc.toJSON());
    expect(
      ordinary.events.filter((row) => row.opType === "doc.step"),
    ).toHaveLength(3);
    expect(
      ordinary.events.filter((row) => row.opType === "scene-body.save"),
    ).toHaveLength(3);
    ordinaryCursor.applyUntil(Infinity);
    expect(ordinaryCursor.doc.textContent).toBe("元一二三");
    expect(ordinaryCursor.appliedSteps).toBe(3);

    const { createRevision } = await renderer<{
      createRevision(input: {
        scope: { projectId: string; isCurrent: () => boolean };
        entityType: "scene";
        entityId: string;
        content: string;
        snapshotType: "manual";
      }): Promise<{ id: string; content: string } | null>;
    }>("@/features/revision/api");
    const revision = await createRevision({
      scope: { projectId, isCurrent: () => true },
      entityType: "scene",
      entityId: sceneId,
      content: (await loadSceneFull(sceneId)).content,
      snapshotType: "manual",
    });
    expect(revision).not.toBeNull();
    await editAndSave(
      editor.tr.insertText("短", 1, editor.doc.content.size - 1),
    );
    const beforeRestore = await loadSceneFull(sceneId);
    const restored = ok<{ canonicalSequence: number }>(
      await invoke("revision_scene_restore", {
        payload: {
          requestId: crypto.randomUUID(),
          sessionId: recorder.getRecorderSessionId(),
          projectId,
          entityType: "scene",
          entityId: sceneId,
          revisionId: revision!.id,
          content: revision!.content,
          currentContent: beforeRestore.content,
          expectedVersion: beforeRestore.version,
          charCount: 4,
          placedBeatPreview: null,
        },
      }),
    );
    const reloaded = await loadSceneFull(sceneId);
    editor = EditorState.create({
      doc: decodeReplaySnapshotPayload(schema, JSON.parse(reloaded.content)),
    });
    saved = stateOf(reloaded);
    descriptor = createLoadedTimelapseDescriptor(projectId, saved.binding);
    await editAndSave(editor.tr.insertText("四", editor.doc.content.size - 1));
    await recorder.flushStrict();

    const mixed = await plan();
    expect(
      mixed.events.filter((row) => row.opType === "doc.step"),
    ).toHaveLength(5);
    const cursor = mixed.cursors.get(`scene:${sceneId}`)!;
    expect(cursor.doc.toJSON()).toEqual(initialDoc.toJSON());
    cursor.applyUntil(restored.canonicalSequence - 1);
    expect(cursor.doc.textContent).toBe("短");
    expect(cursor.appliedSteps).toBe(4);
    cursor.applyUntil(restored.canonicalSequence);
    expect(cursor.doc.textContent).toBe("元一二三");
    expect(cursor.appliedSteps).toBe(4);
    cursor.applyUntil(Infinity);
    expect(cursor.doc.textContent).toBe("元一二三四");
    expect(cursor.appliedSteps).toBe(5);
    expect(cursor.failure).toBeNull();
  } finally {
    try {
      await flushQuiescenceProviderStage("scoped-mutations");
    } finally {
      recorder._resetRecorderForTests();
      vi.unstubAllGlobals();
      try {
        expect(
          JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status,
        ).toBe("closed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
});
