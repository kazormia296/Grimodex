// @vitest-environment happy-dom
import { Schema } from "@tiptap/pm/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCodexEntry, getCodexEntry } from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { createPhase, getPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import {
  defaultEditorDocumentServices,
  saveEditorDocument,
} from "@/features/editor/document/saveEditorDocument";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import {
  _resetPendingSynopsisSavesForTests,
  schedulePendingSynopsisSave,
} from "@/features/editor/pendingSynopsisSaves";
import { createLoadedTimelapseDescriptor } from "@/features/editor/sceneEditorTransactionPipeline";
import { readExternalFile } from "@/features/external-mount/api";
import {
  forgetDiskContents,
  rememberDiskContent,
} from "@/features/external-mount/diskContentBaseline";
import { useExternalRootStore } from "@/features/external-mount/externalRootStore";
import { buildSourceUri } from "@/features/external-mount/sourceUri";
import {
  _resetWriteBackTimers,
  scheduleWriteBack,
} from "@/features/external-mount/writeBack";
import {
  _resetMapPersistenceWritesForTests,
  scheduleMapBoardSettingsWrite,
} from "@/features/map/hooks/mapPersistenceWriteQueue";
import { createBoard, getMapBoard } from "@/features/map/mapApi";
import { getProject } from "@/features/project/api";
import { PROJECT_ID } from "@/features/project/constants";
import { useProjectStore } from "@/features/project/projectStore";
import {
  _resetProjectMetadataWritesForTests,
  scheduleProjectMetadataWrite,
} from "@/features/settings/hooks/projectMetadataWriteQueue";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { createSnippet, getSnippet } from "@/features/snippets/api";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import { createNode, getNode } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  createAutoSave,
  registerAutoSaveForQuiesce,
} from "@/hooks/useAutoSave";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { globalSettingsRepository } from "@/lib/globalSettings/repository";
import { installBrowserMock } from "@/lib/tauri";
import { resetTreeNodeMutationRegistryForTests } from "@/lib/treeNodeMutationRegistry";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { flushStrictQuiescence } from "./quiescenceCoordinator";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", toDOM: () => ["p", 0] },
    text: {},
  },
});
const beforeText = "Original body";
const afterText = "Edited body";
const beforeDoc = schema.node("doc", null, [
  schema.node("paragraph", null, schema.text(beforeText)),
]);
const afterDoc = schema.node("doc", null, [
  schema.node("paragraph", null, schema.text(afterText)),
]);
const beforeJson = JSON.stringify(beforeDoc.toJSON());
const afterJson = JSON.stringify(afterDoc.toJSON());

let browser: PersistentBrowserMock;
let disposeAutoSave: (() => void) | undefined;

beforeEach(async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  installBrowserMock(browser);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});

afterEach(() => {
  disposeAutoSave?.();
  disposeAutoSave = undefined;
  _resetPendingSynopsisSavesForTests();
  _resetMapPersistenceWritesForTests();
  _resetProjectMetadataWritesForTests();
  _resetWriteBackTimers();
  forgetDiskContents();
  resetTreeNodeMutationRegistryForTests();
  useSettingsStore.getState().discardPending();
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useSnippetStore.setState(useSnippetStore.getInitialState());
  useCodexStore.setState(useCodexStore.getInitialState());
  usePhaseStore.getState().resetForProject();
  useTreeStore.setState(useTreeStore.getInitialState());
  useProjectStore.setState(useProjectStore.getInitialState());
  useExternalRootStore.setState(useExternalRootStore.getInitialState());
  useGlobalHistoryStore.getState().clear();
  localStorage.removeItem("grimodex:global-settings");
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
  if (browser) {
    installBrowserMock(browser);
    browser.close();
  }
});

function scheduleBodySave(binding: LoadedEditorBinding): void {
  const descriptor = createLoadedTimelapseDescriptor(PROJECT_ID, binding);
  const autoSave = createAutoSave(async (options) => {
    await saveEditorDocument(binding, afterDoc, defaultEditorDocumentServices, {
      timelapseDocument: descriptor.document,
      timelapseDocumentIdentity: descriptor.documentIdentity,
      ...(options?.preexistingDraft ? { preexistingDraft: true } : {}),
    });
  }, 2_000);
  const unregister = registerAutoSaveForQuiesce(autoSave);
  disposeAutoSave = () => {
    autoSave.cancel();
    unregister();
  };
  expect(autoSave.schedule()).toBe(true);
}

function createCodexFixture() {
  return createCodexEntry({
    id: "switch-codex",
    projectId: PROJECT_ID,
    type: "character",
    name: "Character",
    content: beforeJson,
  });
}

describe.each(["project-load", "workspace-open"] as const)("%s", (reason) => {
  async function switchWithPendingWriter(): Promise<void> {
    const lease = await acquireQuiescenceLeaseAfterTimelapseGenesis(reason, {
      allowDegraded: true,
    });
    try {
      await flushStrictQuiescence();
    } finally {
      lease.release();
    }
  }

  it("saves a pending snippet body", async () => {
    const snippet = await createSnippet({
      id: "switch-snippet",
      projectId: PROJECT_ID,
      title: "Snippet",
      content: `<p>${beforeText}</p>`,
    });
    if ("readBack" in snippet) {
      throw new Error("Expected a snippet row for the pending body save");
    }
    useSnippetStore.setState({ entries: [snippet] });
    const readBody = async () =>
      (await getSnippet(PROJECT_ID, snippet.id))?.content;

    scheduleBodySave({
      kind: "snippet",
      id: snippet.id,
      loadedVersion: snippet.version,
    });
    expect(await readBody()).toBe(`<p>${beforeText}</p>`);

    await switchWithPendingWriter();

    expect(await readBody()).toBe(`<p>${afterText}</p>`);
  });

  it("saves a pending Codex body", async () => {
    const entry = await createCodexFixture();
    useCodexStore.setState({ entries: [entry] });
    const readBody = async () =>
      (await getCodexEntry(PROJECT_ID, entry.id))?.content;

    scheduleBodySave({
      kind: "codex",
      id: entry.id,
      phaseId: null,
      loadedVersion: entry.version,
    });
    expect(await readBody()).toBe(beforeJson);

    await switchWithPendingWriter();

    expect(await readBody()).toBe(afterJson);
  });

  it("saves a pending phase body", async () => {
    const entry = await createCodexFixture();
    const phase = await createPhase({
      id: "switch-phase",
      entryId: entry.id,
      label: "Phase",
      contentOverride: beforeJson,
    });
    usePhaseStore.setState({ phasesByEntry: { [entry.id]: [phase] } });
    const readBody = async () => (await getPhase(phase.id))?.contentOverride;

    scheduleBodySave({
      kind: "codex",
      id: entry.id,
      phaseId: phase.id,
      loadedVersion: phase.version,
    });
    expect(await readBody()).toBe(beforeJson);

    await switchWithPendingWriter();

    expect(await readBody()).toBe(afterJson);
  });

  it("saves a pending synopsis", async () => {
    const node = await createNode({
      id: "synopsis-scene",
      projectId: PROJECT_ID,
      nodeType: "scene",
      title: "Scene",
      sortOrder: "a0",
      synopsis: "Original synopsis",
    });
    await useTreeStore.getState().reloadTreeOrThrow(PROJECT_ID);
    const updated = "Edited synopsis";

    schedulePendingSynopsisSave({
      key: ["tree-synopsis", node.id].join("\u0000"),
      owner: Symbol("inline-synopsis"),
      value: updated,
      persist: async (value) => {
        await useTreeStore.getState().updateSynopsis(node.id, value);
      },
    });
    expect((await getNode(node.id))?.synopsis).toBe("Original synopsis");

    await switchWithPendingWriter();

    expect((await getNode(node.id))?.synopsis).toBe(updated);
  });

  it("saves pending map board settings", async () => {
    const board = await createBoard(PROJECT_ID, "Map");
    const settings = {
      mode: board.mode,
      viewportX: 12,
      viewportY: 34,
      viewportZoom: 2,
      showConfig: board.showConfig,
      colorBy: "none",
    } as const;

    scheduleMapBoardSettingsWrite({
      projectId: PROJECT_ID,
      boardId: board.id,
      settings,
    });
    expect((await getMapBoard(board.id))?.viewportZoom).toBe(1);

    await switchWithPendingWriter();

    expect(await getMapBoard(board.id)).toMatchObject(settings);
  });

  it("saves a pending project title", async () => {
    const updated = "Renamed project";
    scheduleProjectMetadataWrite({
      projectId: PROJECT_ID,
      field: "title",
      value: updated,
    });
    expect((await getProject(PROJECT_ID))?.title).toBe("Untitled Project");

    await switchWithPendingWriter();

    expect((await getProject(PROJECT_ID))?.title).toBe(updated);
  });

  it("saves a pending global preference", async () => {
    const key = "editor.fontSize";
    await globalSettingsRepository.updateUserPreference(key, "16");

    useSettingsStore.getState().set(key, "21");
    expect((await globalSettingsRepository.read()).userPreferences?.[key]).toBe(
      "16",
    );

    await switchWithPendingWriter();

    expect((await globalSettingsRepository.read()).userPreferences?.[key]).toBe(
      "21",
    );
  });

  it("saves a pending external file and its source timestamp", async () => {
    const rootId = "switch-root";
    const relPath = "scene.md";
    const writtenMtime = "2020-01-02T00:00:00.000Z";
    let fileContent = `${beforeText}\n`;
    // BrowserMock has no file storage for these two commands.
    installBrowserMock({
      async invoke<T>(
        command: string,
        args?: Record<string, unknown>,
      ): Promise<T> {
        if (args?.rootId === rootId && args.relPath === relPath) {
          if (command === "external_mount_read_file") return fileContent as T;
          if (
            command === "external_mount_write_file" &&
            typeof args.content === "string"
          ) {
            fileContent = args.content;
            return writtenMtime as T;
          }
        }
        return browser.invoke<T>(command, args);
      },
    });
    const sourceUri = buildSourceUri(rootId, relPath);
    const sourceMtime = "2020-01-01T00:00:00.000Z";
    const scene = await createNode({
      id: "external-scene",
      projectId: PROJECT_ID,
      nodeType: "scene",
      title: "File-backed scene",
      sortOrder: "a0",
      sourceUri,
      sourceMtime,
      content: afterJson,
    });

    rememberDiskContent(scene.id, sourceUri, fileContent);
    scheduleWriteBack(scene.id, sourceUri, afterJson);
    expect(await readExternalFile(rootId, relPath)).toBe(`${beforeText}\n`);
    expect((await getNode(scene.id))?.sourceMtime).toBe(sourceMtime);

    await switchWithPendingWriter();

    expect(await readExternalFile(rootId, relPath)).toBe(`${afterText}\n`);
    expect((await getNode(scene.id))?.sourceMtime).toBe(writtenMtime);
  });
});
