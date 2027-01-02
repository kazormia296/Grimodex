import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import {
  createEditorInstanceId,
  detailDraftKey,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { registerReloadPane } from "@/features/editor/document/reloadGuard";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "./externalWriteFeed";
import {
  type ChangeEventRow,
  notifyEditorDocument,
  registerDetailTarget,
} from "./externalWriteFeedRead";
import {
  registerExternalWriteTarget,
  useExternalWriteStore,
} from "./externalWriteStore";

vi.mock("./externalWriteCodexFanOut", () => ({ fanOutCodexChanges: vi.fn() }));

const scene = { kind: "tree", id: "s", storage: "database" } as const;
const entry = { kind: "codex", id: "c", phaseId: null } as const;
const phase = { ...entry, phaseId: "phase" };
const snippet = { kind: "snippet", id: "n" } as const;
const event = { kind: "chronicle-event", id: "e" } as const;
const draft = detailDraftKey({ ...entry, id: "detail-value:c:d" });
const documents = [scene, entry, phase, snippet, event, draft];
const close: Array<() => void> = [];

function sceneRow(sequence: number): ChangeEventRow {
  return {
    id: sequence,
    eventUid: `uid-${sequence}`,
    projectId: "p",
    sessionId: "other",
    sequence,
    domain: "tree",
    opType: "doc.step",
    entityType: "scene",
    entityId: scene.id,
    sceneId: scene.id,
    payload: "{}",
    timestamp: 1,
    prevHash: "0",
    hash: "1",
  };
}

beforeEach(() => {
  registerExternalWriteProjectors({
    reloadForeshadows: vi.fn(),
    bumpChronicleRevision: vi.fn(),
    reloadPlotThreads: vi.fn(),
    reloadLabels: vi.fn(),
    reloadProjects: vi.fn(),
  });
  for (const key of documents) close.push(registerExternalWriteTarget(key));
  close.push(registerExternalWriteTarget({ ...entry }));
  registerExternalWriteTarget({ ...scene, id: "closed" })();
});

afterEach(() => {
  close.splice(0).forEach((dispose) => dispose());
  useEditorSessionStore.getState().resetForProject();
  stopExternalWriteFeed();
});

function deliver(
  domain: string,
  opType: string,
  entityType: string,
  entityId: string | null,
  sceneId: string | null = null,
) {
  return processExternalEventsForTest(
    [
      {
        id: 1,
        eventUid: "uid",
        projectId: "p",
        sessionId: "other",
        sequence: 1,
        domain,
        opType,
        entityType,
        entityId,
        sceneId,
        payload: "{}",
        timestamp: 1,
        prevHash: "0",
        hash: "1",
      },
    ],
    "p",
  );
}

function expectDelivery(clean: DocumentKey[], dirty: DocumentKey[]) {
  const { reloadNonce, conflicts } = useExternalWriteStore.getState();
  expect(reloadNonce).toEqual(
    Object.fromEntries(clean.map((key) => [encodeDocumentKey(key), 1])),
  );
  expect(conflicts.map((c) => c.documentKey)).toEqual(dirty);
}

it("復元した場面の宛先がなければ場面にだけ届ける", async () => {
  useEditorSessionStore.getState().setDocumentDirty(scene, true);
  await deliver("revision", "content.restore", "scene", null);
  expectDelivery([], [scene]);
});

it.each(["codex.renamePropagate", "codex.renameUndo"])(
  "%s に場面の宛先があれば絞る",
  async (op) => {
    close.push(registerExternalWriteTarget({ ...scene, id: "other" }));
    await deliver("codex", op, "scene", scene.id, scene.id);
    expectDelivery([scene], []);
  },
);

it("復元の通知中に feed を止めたら残りの文書に届けない", async () => {
  const unsubscribe = useExternalWriteStore.subscribe((state) => {
    if (state.reloadNonce[encodeDocumentKey(scene)]) stopExternalWriteFeed();
  });
  close.push(unsubscribe);
  await deliver(
    "revision",
    "project.snapshot.restore",
    "project_snapshot",
    "snapshot",
  );
  expectDelivery([], []);
});

it.each(["phase.create", "phase.update", "phase.delete"])(
  "%s は一致した段階だけを再読する",
  async (op) => {
    close.push(registerExternalWriteTarget({ ...phase, phaseId: "other" }));
    await deliver("codex", op, "phase", phase.phaseId);
    expectDelivery([phase], []);
  },
);

it("編集中の段階の上書きでは項目の本文と別の帯を出す", async () => {
  useEditorSessionStore.getState().setDocumentDirty(phase, true);
  await deliver("codex", "phase.update", "phase", phase.phaseId);
  expectDelivery([], [phase]);
});

it.each([
  ["codex", "codex.renamePropagate", "codex_entry"],
  ["codex", "codex.renameUndo", "codex_rename"],
  ["narrative", "narrative.commit.undo", "narrative_apply_commit"],
  ["narrative", "narrative.commit.redo", "narrative_apply_commit"],
  ["project", "project.snapshot.restore", "project_snapshot"],
  ["revision", "project.snapshot.restore", "project_snapshot"],
])("%s の %s は開いた全文書に一度ずつ届く", async (domain, op, type) => {
  for (const key of [phase, event, draft])
    useEditorSessionStore.getState().setDocumentDirty(key, true);
  await deliver(domain, op, type, entry.id);
  expectDelivery([scene, entry, snippet], [phase, event, draft]);
});

it.each(["detail.definition.update", "detail.definition.delete"])(
  "%s だけなら該当する編集中の詳細値だけを守る",
  async (op) => {
    const dirty = detailDraftKey({ ...entry, id: "detail-value:b:d" });
    const other = detailDraftKey({ ...entry, id: "detail-value:b:dd" });
    close.push(registerExternalWriteTarget(dirty, () => true));
    close.push(registerExternalWriteTarget(other, () => true));
    await deliver("codex", op, "detail", "d");
    expectDelivery([], [dirty]);
  },
);

it.each(["detail.definition.update", "detail.definition.delete"])(
  "%s は同じ定義の編集中の段階の上書きにだけ届く",
  async (op) => {
    const dirty = detailDraftKey({ ...entry, id: "detail-override:p:d" });
    const other = detailDraftKey({ ...entry, id: "detail-override:p:dd" });
    const clean = detailDraftKey({ ...entry, id: "detail-override:q:d" });
    close.push(registerExternalWriteTarget(dirty, () => true));
    close.push(registerExternalWriteTarget(other, () => true));
    close.push(registerExternalWriteTarget(clean));
    await deliver("codex", op, "detail", "d");
    expectDelivery([], [dirty]);
  },
);

it("codex_tags は同じ項目の detail-value と detail-override の下書きに届く", async () => {
  const compare = vi.fn();
  for (const [entryId, id] of [
    [entry.id, "detail-value:c:d"],
    [entry.id, "detail-override:p:d"],
    ["cc", "detail-value:cc:d"],
    ["cc", "detail-override:q:d"],
  ]) {
    close.push(
      registerDetailTarget({
        key: detailDraftKey({ ...entry, id }),
        entryId,
        definitionId: "d",
        dirty: () => true,
        compare: () => compare(id),
      }),
    );
  }
  await deliver("codex", "codex.tags.set", "codex_tags", entry.id);
  expect(compare.mock.calls).toEqual([
    ["detail-value:c:d"],
    ["detail-override:p:d"],
  ]);
  expectDelivery([entry], []);
});

it("別の項目や別の段階を中央で開いていても詳細欄だけの鍵は照合する", async () => {
  const key = { ...entry, id: "other" };
  const instance = createEditorInstanceId("detail");
  close.push(registerExternalWriteTarget(key, undefined, instance));
  close.push(registerExternalWriteTarget({ ...key, phaseId: "other-phase" }));
  useEditorSessionStore.getState().setDocumentDirty(key, true, instance);
  await deliver("codex", "codex.tags.set", "codex_tags", key.id);
  expectDelivery([key], []);
});

it("項目の更新はその本文と詳細値の下書きだけに届く", async () => {
  const other = detailDraftKey({ ...entry, id: "detail-value:cc:d" });
  const dirty = detailDraftKey({ ...entry, id: "detail-value:c:d2" });
  close.push(registerExternalWriteTarget(other));
  close.push(registerExternalWriteTarget({ ...draft, draftOnly: undefined }));
  close.push(registerExternalWriteTarget(dirty, () => true));
  await deliver("codex", "entry.update", "codex_entry", entry.id);
  expectDelivery([entry, draft], [dirty]);
});

it("同じ読み取りで読み直した文書は、後の行の時点で編集中なら帯で作者に選ばせる", () => {
  const reloaded = new Map<string, "reload" | "compare">();
  notifyEditorDocument(scene, sceneRow(1), false, reloaded);
  expect(reloaded.get(encodeDocumentKey(scene))).toBe("reload");
  useEditorSessionStore.getState().setDocumentDirty(scene, true);
  notifyEditorDocument(scene, sceneRow(2), false, reloaded);
  expect(
    useExternalWriteStore.getState().conflicts.map((c) => c.documentKey),
  ).toEqual([scene]);
});

it("読み直しを止めた後に編集が増えていたら、読み直さず帯で作者に選ばせる", () => {
  const log: boolean[] = [];
  let edited = false;
  const editor = { state: { doc: {} }, isDestroyed: false };
  const pane = {
    gate: { captureSave: () => ({ editGeneration: 0 }) },
    editor: () => editor,
    composing: () => false,
    setLoading: (loading: boolean) => {
      log.push(loading);
      if (loading) edited = true;
    },
    dirty: () => edited,
    sameBody: () => true,
    captureBeats: () => () => false,
  };
  close.push(
    registerReloadPane(
      scene,
      createEditorInstanceId(),
      pane as unknown as Parameters<typeof registerReloadPane>[2],
    ),
  );
  notifyEditorDocument(scene, sceneRow(1), false);
  expect(log).toEqual([true, false]);
  expect(
    useExternalWriteStore.getState().conflicts.map((c) => c.documentKey),
  ).toEqual([scene]);
  expect(useExternalWriteStore.getState().reloadNonce).toEqual({});
});
