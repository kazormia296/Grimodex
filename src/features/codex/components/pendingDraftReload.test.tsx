// @vitest-environment happy-dom
import { paneMockState } from "@/features/editor/editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { DetailsTab } from "./DetailsTab";
import {
  literal,
  marked,
  phaseBoundary,
  summaryCases,
} from "./phaseSummary.testSupport";
import { writtenVersionOf } from "../writtenVersion";
import { getCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { PhaseVersionConflictError } from "../phaseOcc";
import * as phaseApi from "../phaseApi";
import {
  listPhasesByEntry,
  updatePhase,
  type CodexEntryPhase,
} from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { CodexDetailContent } from "./CodexDetailContent";

// 外れた段階の欄が預けた下書きは module に残るので、試験の終わりに捨てる。
const heldDrafts = vi.hoisted(() => [] as { cancel: () => void }[]);
vi.mock("@/hooks/detachedDrafts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/detachedDrafts")>();
  const holdDetachedDraft: typeof actual.holdDetachedDraft = (key, source) => {
    heldDrafts.push(source);
    actual.holdDetachedDraft(key, source);
  };
  return { ...actual, holdDetachedDraft };
});
vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getCodexEntry: vi.fn(),
}));
vi.mock("../tagApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tagApi")>()),
  listEntryTags: vi.fn(async () => []),
}));
vi.mock("../phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../phaseApi")>()),
  listPhasesByEntry: vi.fn(),
  listDetailOverridesByPhaseIds: vi.fn(async () => []),
  updatePhase: vi.fn(),
}));

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

const initial: CodexEntry = {
  id: "codex-m2",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "項目",
  summary: "元の要約",
  content: doc("元の本文"),
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: doc("元のメモ"),
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const entryKey: DocumentKey = { kind: "codex", id: initial.id, phaseId: null };
const sceneId = "scene-1";
const initialPhase: CodexEntryPhase = {
  id: "phase-1",
  entryId: initial.id,
  anchorNodeId: sceneId,
  label: "段階",
  summaryOverride: "元の段階要約",
  contentOverride: doc("元の段階本文"),
  contextModeOverride: null,
  version: 1,
  createdAt: initial.createdAt,
  updatedAt: initial.updatedAt,
};
const phaseKey: DocumentKey = { ...entryKey, phaseId: initialPhase.id };
const conflictTestId = "external-edit-conflict";
const external = () => useExternalWriteStore.getState();
const isDirty = (key = entryKey) =>
  useEditorSessionStore.getState().isDocumentDirty(key);
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const change = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });
const summary = () => screen.getByTestId("codex-detail-summary");
const clickReload = () =>
  act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-reload"));
  });
const bump = (key: DocumentKey) =>
  act(async () => {
    external().bumpReloadNonce(key);
  });

function detail(tab = "details", center: "none" | "mounted" = "none") {
  return (
    <CodexDetailContent
      entry={initial}
      activeTab={tab}
      center={center}
      onDelete={vi.fn()}
    />
  );
}

function richText() {
  const dom = screen
    .getByTestId("codex-detail-content")
    .querySelector(".ProseMirror");
  expect(dom).not.toBeNull();
  return (dom as HTMLElement & { editor: Editor }).editor;
}

function replaceRichText(text: string) {
  const editor = richText();
  act(() => {
    editor.commands.setContent(JSON.parse(doc(text)));
  });
}

const codexState = useCodexStore.getState();
const phaseState = usePhaseStore.getState();
const treeState = useTreeStore.getState();
const readEntry = vi.mocked(getCodexEntry);
const readPhases = vi.mocked(listPhasesByEntry);
let persisted: CodexEntry;
let persistedPhase: CodexEntryPhase;
const writeText = vi.fn<typeof codexState.updateText>();
const writeStructure = vi.fn<typeof codexState.update>();

beforeEach(() => {
  vi.useFakeTimers();
  useEditorSessionStore.getState().resetForProject();
  external().clear();
  persisted = { ...initial };
  persistedPhase = { ...initialPhase };
  readEntry.mockReset().mockImplementation(async () => persisted);
  readPhases.mockReset().mockImplementation(async () => [persistedPhase]);
  vi.mocked(updatePhase)
    .mockReset()
    .mockRejectedValue(new Error("Unexpected phase write"));

  const persist: typeof codexState.update = async (_id, patch, options) => {
    expect(options?.baseVersion).toBe(persisted.version);
    persisted = { ...persisted, ...patch, version: persisted.version + 1 };
    return { persisted: true, version: persisted.version };
  };
  writeText.mockReset().mockImplementation(persist);
  writeStructure.mockReset().mockImplementation(persist);
  useCodexStore.setState({
    entries: [initial],
    selectedEntry: initial,
    update: writeStructure,
    updateText: writeText,
  });
});

afterEach(async () => {
  discardAllAutoSaves();
  await act(async () => cleanup());
  for (const draft of heldDrafts.splice(0)) draft.cancel();
  useCodexStore.setState(codexState);
  usePhaseStore.setState(phaseState);
  useTreeStore.setState(treeState);
  useEditorSessionStore.getState().resetForProject();
  external().clear();
  vi.useRealTimers();
});

describe("項目の詳細欄の保存待ち", () => {
  it.each([
    { label: "メモ", field: "notes", tab: "research" },
    { label: "本文", field: "content", tab: "details" },
  ] as const)(
    "要約だけ保存した後も $label が保存されるまで dirty を残す",
    async ({ field, tab }) => {
      const view = render(detail());
      change(summary(), "手元の要約");
      view.rerender(detail(tab));
      replaceRichText("手元の文");

      await advance(1000);
      expect(persisted.summary).toBe("手元の要約");
      expect(persisted[field]).toBe(initial[field]);
      expect(isDirty()).toBe(true);

      await advance(1000);
      expect(persisted[field]).toContain("手元の文");
      expect(isDirty()).toBe(false);
    },
  );

  it("別名の確定後もメモの保存が終わるまで dirty を残す", async () => {
    render(detail("research"));
    replaceRichText("手元のメモ");
    fireEvent.click(screen.getByTestId("aliases-add-button"));
    const alias = screen.getByTestId("aliases-input");
    act(() => alias.focus());
    change(alias, "手元の別名");
    await act(async () => alias.blur());

    expect(persisted.aliases).toBe(JSON.stringify(["手元の別名"]));
    expect(persisted.notes).toBe(initial.notes);
    expect(isDirty()).toBe(true);

    await advance(2000);
    expect(persisted.notes).toContain("手元のメモ");
    expect(isDirty()).toBe(false);
  });

  it("帯なしの自動読み直しではメモを残し、帯の再読み込みで外のメモに替える", async () => {
    render(detail("research"));
    replaceRichText("手元のメモ");
    const outside = doc("外のメモ");
    persisted = { ...persisted, notes: outside, version: 2 };
    expect(screen.queryByTestId(conflictTestId)).toBeNull();

    await bump(entryKey);
    expect(readEntry).toHaveBeenCalledTimes(1);
    expect(richText().getText()).toBe("手元のメモ");
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    await advance(3000);
    expect(writeText).not.toHaveBeenCalled();
    expect(persisted.notes).toBe(outside);

    await clickReload();
    expect(richText().getText()).toBe("外のメモ");
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
    expect(isDirty()).toBe(false);
  });

  it("項目の要約の変換中は自動読み直しで値を差し替えず帯を出す", async () => {
    render(detail());
    fireEvent.compositionStart(summary());
    persisted = { ...persisted, summary: "外の要約", version: 2 };

    await bump(entryKey);
    expect(readEntry).toHaveBeenCalledTimes(1);
    expect(summary()).toHaveValue(initial.summary);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.compositionEnd(summary());

    await clickReload();
    expect(summary()).toHaveValue("外の要約");
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
  });

  it("要約を保存した後のメモの変換中も、自動読み直しで差し替えず帯を出す", async () => {
    const view = render(detail());
    change(summary(), "手元の要約");
    await advance(1000);
    view.rerender(detail("research"));
    const shown = richText().getText();
    fireEvent.compositionStart(richText().view.dom);
    persisted = {
      ...persisted,
      notes: doc("外のメモ"),
      version: persisted.version + 1,
    };

    await bump(entryKey);
    expect(richText().getText()).toBe(shown);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
  });

  it("中央が本文を持つ間に保持で要約を書き切ったら dirty を消す", async () => {
    render(detail("details", "mounted"));
    change(summary(), "手元の要約");
    expect(isDirty()).toBe(true);
    persisted = { ...persisted, content: doc("中央の本文"), version: 2 };
    act(() => {
      external().pushConflict({
        documentKey: entryKey,
        sceneId: initial.id,
        domain: "codex",
        opType: "codex.update",
        entityId: initial.id,
      });
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(persisted.summary).toBe("手元の要約");
    expect(persisted.content).toBe(doc("中央の本文"));
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
    expect(isDirty()).toBe(false);
  });
});

const sceneNode = (id: string, sortOrder: string) => ({
  id,
  projectId: initial.projectId,
  parentId: null,
  nodeType: "scene" as const,
  title: "場面",
  synopsis: null,
  intent: null,
  sortOrder,
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: initial.createdAt,
  updatedAt: initial.updatedAt,
});

describe("段階の詳細欄の読み直し", () => {
  beforeEach(() => {
    useTreeStore.setState({ activeSceneId: sceneId });
    usePhaseStore.setState({
      phasesByEntry: { [initial.id]: [initialPhase] },
      sceneTimeIndex: buildSceneTimeIndex([sceneNode(sceneId, "a0")]),
      resolutionMode: "reading",
    });
  });

  describe("Phase 概要", () => {
    const field = () =>
      screen.getByPlaceholderText("このフェーズ以降の概要...");
    const flush = () => act(() => flushAllAutoSaves());
    const stored = () => usePhaseStore.getState().phasesByEntry[initial.id][0];
    const show = (
      summary = "A",
      bodyReloadToken = 0,
      bodyWriteBlocked = false,
    ) => (
      <DetailsTab
        entry={initial}
        summaryOwner={{ projectId: initial.projectId, workspace: null }}
        draftContextModeRef={{ current: initial.contextMode }}
        summary={summary}
        bodyReloadToken={bodyReloadToken}
        bodyWriteBlocked={bodyWriteBlocked}
        onSummaryChange={vi.fn()}
        onContentChange={vi.fn()}
      />
    );
    async function open(summaryOverride: string | null, central = false) {
      persistedPhase = { ...initialPhase, summaryOverride };
      const phases = [
        persistedPhase,
        {
          ...initialPhase,
          id: "phase-2",
          anchorNodeId: "scene-2",
          summaryOverride: marked(literal),
        },
      ];
      readPhases.mockResolvedValueOnce(phases);
      usePhaseStore.setState({
        phasesByEntry: { [initial.id]: phases },
        sceneTimeIndex: buildSceneTimeIndex([
          sceneNode(sceneId, "a0"),
          sceneNode("scene-2", "a1"),
        ]),
      });
      const view = render(show("A", 0, central));
      await advance(0); // PhaseIndicator の初回読み込み
      return view;
    }

    let ipc: ReturnType<typeof phaseBoundary>;
    let second: CodexEntryPhase;
    beforeEach(async () => {
      useGlobalHistoryStore.getState().clear();
      paneMockState.toasts.length = 0;
      ipc = phaseBoundary(
        (id) => (id === initialPhase.id ? persistedPhase : second),
        (row) => {
          if (row.id === initialPhase.id) persistedPhase = row;
          else second = row;
        },
      );
      const api = await vi.importActual<typeof phaseApi>("../phaseApi");
      vi.mocked(updatePhase).mockImplementation(api.updatePhase);
    });
    afterEach(() => useGlobalHistoryStore.getState().clear());

    it.each(
      ["A", "F", "U", "S"].flatMap((path) =>
        summaryCases.map((row) => ({
          ...row,
          path,
          id: path + row.kind + row.result,
        })),
      ),
    )("$id 保存先・版・履歴・dirty", async ({ raw, plain, result, path }) => {
      const view = await open(raw);
      const same = result === "=";
      expect.soft(field()).toHaveValue(plain);
      change(field(), "B");
      if (same) change(field(), plain);
      expect(isDirty(phaseKey)).toBe(true);
      if (path === "A") await advance(3000);
      if (path === "F") await flush();
      if (path === "U") await act(async () => view.unmount());
      if (path === "S") {
        act(() => useTreeStore.setState({ activeSceneId: "scene-2" }));
        expect.soft(field()).toHaveValue(literal);
        await advance(3000);
      }
      const skip = same && raw !== null;
      const input = same ? plain : "B";
      expect(persistedPhase).toMatchObject({
        summaryOverride: skip ? raw : input,
        version: skip ? 1 : 2,
      });
      expect(stored()).toEqual(persistedPhase);
      expect(isDirty(phaseKey)).toBe(false);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(skip ? 0 : 1);
      expect(ipc.calls).toHaveLength(skip ? 0 : 1);
      expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
        initialPhase.id,
        { summaryOverride: input },
        { baseVersion: 1, skipUnchangedSummary: true },
      );
    });

    it("T1 未入力とプレビューの往復で文書内の文字列を読み直さない", async () => {
      const raw = marked(literal);
      await open(raw);
      expect(field()).toHaveValue(literal);
      act(() =>
        useCodexStore.getState().setPreviewPhase(initial.id, initialPhase.id),
      );
      expect(screen.getByText(literal)).toBeVisible();
      act(() => useCodexStore.getState().setPreviewPhase(initial.id, null));
      await flush();
      expect(field()).toHaveValue(literal);
      expect(stored()).toEqual({ ...initialPhase, summaryOverride: raw });
      expect(persistedPhase).toEqual(stored());
      expect(isDirty(phaseKey)).toBe(false);
      expect(updatePhase).not.toHaveBeenCalled();
    });

    it("前段の文書の表示に戻すと継承から明示の上書きになる", async () => {
      await open(null);
      const previous = {
        ...initialPhase,
        id: "earlier",
        createdAt: "2025-01-01T00:00:00.000Z",
        summaryOverride: marked(literal),
      };
      act(() => {
        usePhaseStore.setState({
          phasesByEntry: { [initial.id]: [previous, persistedPhase] },
        });
        useCodexStore.getState().setPreviewPhase(initial.id, initialPhase.id);
      });
      act(() => useCodexStore.getState().setPreviewPhase(initial.id, null));
      expect(field()).toHaveValue(literal);
      change(field(), "B");
      change(field(), literal);
      await flush();
      expect(persistedPhase).toMatchObject({
        summaryOverride: literal,
        version: 2,
      });
      expect(ipc.calls).toHaveLength(1);
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("入力を戻した後は Base の変更で明示の上書きを差し替えない", async () => {
      const view = await open(null);
      change(field(), "B");
      change(field(), "A");
      await flush();
      view.rerender(show("C"));
      expect(field()).toHaveValue("A");
      change(field(), "B");
      change(field(), "C");
      await flush();
      expect(persistedPhase.summaryOverride).toBe("C");
      expect(stored().version).toBe(3);
      expect(ipc.calls).toHaveLength(2);
    });

    const preview = (id: string | null) =>
      act(() => useCodexStore.getState().setPreviewPhase(initial.id, id));
    const conflict = () =>
      act(() =>
        external().pushConflict({
          documentKey: phaseKey,
          sceneId: initial.id,
          domain: "codex",
          opType: "phase.update",
          entityId: initialPhase.id,
        }),
      );
    const keep = () =>
      act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });

    describe("API の省略と履歴", () => {
      // 履歴の clear だけでは Undo / Redo の版の対応が次の同じ ID に残る。
      afterEach(() => usePhaseStore.getState().resetForProject());
      const save = (data: Parameters<typeof updatePhase>[1]) =>
        usePhaseStore
          .getState()
          .updatePhase(initialPhase.id, data, { baseVersion: 1 });
      const seed = (summaryOverride: string | null) => {
        persistedPhase = { ...initialPhase, summaryOverride };
        usePhaseStore.setState({
          phasesByEntry: { [initial.id]: [persistedPhase] },
        });
      };

      it.each([
        { raw: null, input: "", writes: 1 },
        { raw: "", input: null, writes: 1 },
        { raw: null, input: null, writes: 0 },
        { raw: "", input: "", writes: 0 },
        { raw: marked("A"), input: "", writes: 1 },
        { raw: marked("A"), input: null, writes: 1 },
        { raw: marked("A"), input: marked("A"), writes: 1 },
        { raw: marked("A\r\nB"), input: "A\nB", writes: 0 },
      ])(
        "T6 継承と空を区別し、入力は平文のまま比較する $raw → $input",
        async ({ raw, input, writes }) => {
          seed(raw);
          const result = await save({ summaryOverride: input });
          expect(result).not.toBeNull();
          expect(persistedPhase).toMatchObject({
            summaryOverride: writes ? input : raw,
            version: 1 + writes,
          });
          expect(stored()).toEqual(persistedPhase);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(writes);
          expect(ipc.calls).toHaveLength(writes);
          expect(ipc.reads).toHaveBeenCalledTimes(1 + writes);
        },
      );

      it("T6 本文があれば待機後の再読と比較し、読みを増やさない", async () => {
        seed(marked("A"));
        const first = persistedPhase;
        persistedPhase = { ...first, summaryOverride: marked("B") };
        ipc.reads.mockImplementationOnce(() => first);
        await save({ contentOverride: doc("改"), summaryOverride: "B" });
        expect(stored()).toMatchObject({
          summaryOverride: marked("B"),
          contentOverride: doc("改"),
          version: 2,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(ipc.reads).toHaveBeenCalledTimes(3);
        expect(ipc.calls).toHaveLength(1);
        expect(ipc.calls[0]).not.toHaveProperty("summaryOverride");
      });

      it("T6 キーが無ければ概要に触れない", async () => {
        const raw = marked("A");
        seed(raw);
        await save({ label: "改" });
        expect(stored()).toMatchObject({
          label: "改",
          summaryOverride: raw,
          version: 2,
        });
        expect(ipc.calls).toHaveLength(1);
        expect(ipc.calls[0]).not.toHaveProperty("summaryOverride");
      });

      it("T7 名前だけを保存し Undo と Redo のどちらでも mark を残す", async () => {
        const raw = marked("A");
        seed(raw);
        const data = { label: "改", summaryOverride: "A" };
        const updated = await save(data);
        expect(data.summaryOverride).toBe("A");
        expect
          .soft(stored())
          .toMatchObject({ label: "改", summaryOverride: raw, version: 2 });
        expect
          .soft(updated)
          .toHaveProperty("__skippedKeys", ["summaryOverride"]);
        expect({ ...updated }).not.toHaveProperty("__skippedKeys");
        expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
        await useGlobalHistoryStore.getState().undo();
        expect(stored()).toMatchObject({
          label: initialPhase.label,
          summaryOverride: raw,
          version: 3,
        });
        await useGlobalHistoryStore.getState().redo();
        expect
          .soft(stored())
          .toMatchObject({ label: "改", summaryOverride: raw, version: 4 });
        expect(stored()).toEqual(persistedPhase);
        expect(ipc.calls.map((p) => p.label)).toEqual([
          "改",
          initialPhase.label,
          "改",
        ]);
        for (const patch of ipc.calls)
          expect.soft(patch).not.toHaveProperty("summaryOverride");
        expect(vi.mocked(updatePhase).mock.calls.slice(1)).toEqual([
          [initialPhase.id, { label: initialPhase.label }, { baseVersion: 2 }],
          [initialPhase.id, { label: "改" }, { baseVersion: 3 }],
        ]);
      });

      it("T7-b 同じ版の全省略で行を差し替えず、列挙しない書込み版だけを返す", async () => {
        seed(marked("A"));
        const original = stored();
        const result = await save({ summaryOverride: "A", label: undefined });
        expect(result).toEqual(persistedPhase);
        expect(writtenVersionOf(result!)).toBe(1);
        expect(result).toHaveProperty("__skippedKeys", ["summaryOverride"]);
        expect({ ...result }).not.toHaveProperty("__skippedKeys");
        expect(stored()).toBe(original);
        expect(ipc.calls).toHaveLength(0);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        expect(paneMockState.toasts).toEqual([]);
      });

      it("T8 API 直呼びで印がなければ同じ平文でも従来通り書く", async () => {
        seed(marked("A"));
        const result = await updatePhase(
          initialPhase.id,
          { summaryOverride: "A" },
          { baseVersion: 1 },
        );
        expect(persistedPhase).toMatchObject({
          summaryOverride: "A",
          version: 2,
        });
        expect(result).toEqual(persistedPhase);
        expect(ipc.calls).toHaveLength(1);
      });

      it("R8 store は概要だけに印を付け、Undo と Redo は付けずに復元する", async () => {
        seed(marked("A"));
        const { updatePhase: update } = usePhaseStore.getState();
        await update(initialPhase.id, { summaryOverride: "A" });
        expect(persistedPhase).toMatchObject({
          summaryOverride: marked("A"),
          version: 1,
        });
        expect(ipc.calls).toHaveLength(0);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        await update(initialPhase.id, { summaryOverride: "B" });
        expect(stored()).toMatchObject({ summaryOverride: "B", version: 2 });
        expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
        await useGlobalHistoryStore.getState().undo();
        expect(stored().summaryOverride).toBe(marked("A"));
        await useGlobalHistoryStore.getState().redo();
        expect(stored().summaryOverride).toBe("B");
        await update(initialPhase.id, { contentOverride: doc("本文") });
        await update(initialPhase.id, { label: "改" });
        expect(stored()).toEqual(persistedPhase);
        expect(stored()).toMatchObject({
          label: "改",
          contentOverride: doc("本文"),
          version: 6,
        });
        expect(
          vi.mocked(updatePhase).mock.calls.map(([, , options]) => options),
        ).toStrictEqual([
          { baseVersion: 1, skipUnchangedSummary: true },
          { baseVersion: 1, skipUnchangedSummary: true },
          { baseVersion: 2 },
          { baseVersion: 3 },
          { baseVersion: 4 },
          { baseVersion: 5 },
        ]);
      });
    });

    it.each([1, 2])(
      "T5 同じ概要でも同版なら全省略、異版なら拒否（保存先の版=%s）",
      async (version) => {
        const raw = marked("A");
        await open(raw);
        const original = stored();
        persistedPhase = {
          ...original,
          version,
          label: version === 1 ? original.label : "外",
        };
        change(field(), "B");
        change(field(), "A");
        if (version !== 1) {
          await advance(2000);
          expect(screen.getByTestId(conflictTestId)).toBeVisible();
          expect(isDirty(phaseKey)).toBe(true);
          expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
          expect(paneMockState.toasts.length).toBeGreaterThan(0);
          expect(ipc.calls).toMatchObject([
            { baseVersion: 1, summaryOverride: "A" },
          ]);
          expect(persistedPhase).toMatchObject({
            summaryOverride: raw,
            version,
            label: "外",
          });
          expect(stored()).toBe(original);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
          return;
        }
        await flush();
        expect(stored()).toBe(original);
        expect(persistedPhase).toMatchObject({ summaryOverride: raw, version });
        expect(isDirty(phaseKey)).toBe(false);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
        expect(paneMockState.toasts).toEqual([]);
        expect(ipc.calls).toHaveLength(0);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        expect(ipc.reads).toHaveBeenCalledOnce();
        change(field(), "追記");
        await advance(2000);
        expect(ipc.calls).toMatchObject([
          { baseVersion: 1, summaryOverride: "追記" },
        ]);
        expect(isDirty(phaseKey)).toBe(false);
        expect(stored()).toMatchObject({ summaryOverride: "追記", version: 2 });
      },
    );

    it.each([
      { kind: "出典を維持", raw: marked("A"), writes: 0 },
      { kind: "継承なら明示上書き", raw: null, writes: 1 },
    ])(
      "T13 冒頭の getPhase 失敗後に A に戻すと $kind",
      async ({ raw, writes }) => {
        await open(raw);
        const original = stored();
        ipc.reads.mockImplementationOnce(() => {
          throw new Error("read before write");
        });
        change(field(), "B");
        await advance(2000);
        expect(isDirty(phaseKey)).toBe(true);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
        expect(persistedPhase).toBe(original);
        expect(ipc.calls).toHaveLength(0);
        expect(paneMockState.toasts.length).toBeGreaterThan(0);
        paneMockState.toasts.length = 0;
        change(field(), "A");
        await flush();
        expect(persistedPhase).toMatchObject({
          summaryOverride: raw ?? "A",
          version: 1 + writes,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(field()).toHaveValue("A");
        expect(isDirty(phaseKey)).toBe(false);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
        expect(paneMockState.toasts).toEqual([]);
        expect(ipc.calls).toHaveLength(writes);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(writes);
      },
    );

    describe("省略と競合", () => {
      beforeEach(() => {
        vi.spyOn(phaseApi, "getPhase").mockImplementation(
          async () => persistedPhase,
        );
      });
      afterEach(() => vi.restoreAllMocks());

      it.each([false, true])(
        "T4 出典付きの表示に戻して保持すると同じ行を省く（中央=%s）",
        async (central) => {
          await open(marked("A\r\n甲"), central);
          change(field(), "B");
          change(field(), "A\n甲");
          const outside = { ...persistedPhase, label: "外", version: 2 };
          persistedPhase = outside;
          conflict();
          await keep();
          await flush();
          expect(field()).toHaveValue("A\n甲");
          expect(persistedPhase).toEqual(outside);
          expect(stored()).toEqual(outside);
          expect(ipc.calls).toHaveLength(0);
          expect(ipc.reads).not.toHaveBeenCalled();
          expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
          expect(isDirty(phaseKey)).toBe(false);
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
        },
      );

      it.each([false, true])(
        "R2 元の表示に戻して保持すると外の C と出典を残す（中央=%s）",
        async (central) => {
          await open(marked("A"), central);
          change(field(), "B");
          change(field(), "A");
          const outside = {
            ...persistedPhase,
            summaryOverride: marked("C"),
            version: 2,
          };
          persistedPhase = outside;
          conflict();
          await keep();
          await flush();
          expect(field()).toHaveValue("C");
          expect(stored()).toEqual(outside);
          expect(persistedPhase).toEqual(outside);
          expect(ipc.calls).toHaveLength(0);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
          expect(isDirty(phaseKey)).toBe(false);
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
        },
      );

      it.each([false, true])(
        "R2 継承中に欄を空にして保持すると明示空を書く（中央=%s）",
        async (central) => {
          await open(null, central);
          change(field(), "");
          conflict();
          await keep();
          await flush();
          expect(persistedPhase).toMatchObject({
            summaryOverride: "",
            version: 2,
          });
          expect(stored()).toEqual(persistedPhase);
          expect(field()).toHaveValue("");
          expect(ipc.calls).toHaveLength(1);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
          expect(isDirty(phaseKey)).toBe(false);
        },
      );

      it.each(
        [false, true].flatMap((central) =>
          ["A", "B"].map((input) => ({ central, input })),
        ),
      )(
        "T4 保持の再取得後に行が変われば変更した入力だけ版で拒否される（中央=$central、入力=$input）",
        async ({ central, input }) => {
          await open(marked("A"), central);
          change(field(), "B");
          if (input === "A") change(field(), "A");
          const cached = { ...persistedPhase, version: 2 };
          readPhases.mockResolvedValueOnce([cached]);
          const outside = {
            ...cached,
            summaryOverride: marked("C"),
            version: 3,
          };
          persistedPhase = outside;
          conflict();
          await keep();
          await advance(2000);
          expect(field()).toHaveValue(input);
          expect(isDirty(phaseKey)).toBe(input === "B");
          if (input === "B")
            expect(screen.getByTestId(conflictTestId)).toBeVisible();
          else expect(screen.queryByTestId(conflictTestId)).toBeNull();
          expect(stored()).toBe(cached);
          expect(persistedPhase).toEqual(outside);
          expect(ipc.calls).toMatchObject(
            input === "B" ? [{ baseVersion: 2, summaryOverride: "B" }] : [],
          );
          expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        },
      );

      it("保持の読取中に継承元が変わっても明示の上書きは入力した A", async () => {
        const view = await open(null);
        change(field(), "B");
        change(field(), "A");
        conflict();
        const { release } = holdNextPhaseRead();
        await keep();
        view.rerender(show("C"));
        await release();
        await flush();
        expect(field()).toHaveValue("A");
        expect(persistedPhase.summaryOverride).toBe("A");
        expect(ipc.calls).toHaveLength(1);
        expect(isDirty(phaseKey)).toBe(false);
      });

      it.each([false, true])(
        "保持で取り込む出典付きの最新値と同じ入力は送らない（中央=%s）",
        async (central) => {
          await open("A", central);
          change(field(), "B");
          const outside = {
            ...persistedPhase,
            summaryOverride: marked("B"),
            version: 2,
          };
          persistedPhase = outside;
          conflict();
          await keep();
          await flush();
          expect(persistedPhase).toEqual(outside);
          expect(field()).toHaveValue("B");
          expect(ipc.calls).toHaveLength(0);
          expect(ipc.reads).toHaveBeenCalledOnce();
          expect(isDirty(phaseKey)).toBe(false);
        },
      );

      it("版の拒否後に元の表示へ戻して保持すると外の C と出典を残す", async () => {
        await open(marked("A"));
        change(field(), "B");
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: marked("C"),
          version: 2,
        };
        await advance(2000);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        change(field(), "A");
        await keep();
        await flush();
        expect(field()).toHaveValue("C");
        expect(persistedPhase).toMatchObject({
          summaryOverride: marked("C"),
          version: 2,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(ipc.calls).toMatchObject([
          { baseVersion: 1, summaryOverride: "B" },
        ]);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        expect(isDirty(phaseKey)).toBe(false);
      });

      it("保持で外の版を受けた後に元の文へ戻しても古い土台で省かない", async () => {
        await open(marked("A"));
        change(field(), "B");
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: marked("C"),
          version: 2,
        };
        conflict();
        await keep();
        change(field(), "A");
        await flush();
        expect(persistedPhase).toMatchObject({
          summaryOverride: "A",
          version: 3,
        });
        expect(field()).toHaveValue("A");
        expect(isDirty(phaseKey)).toBe(false);
      });

      it("保持の読取中に打ち直した文は直送時の下書きから保存する", async () => {
        await open(marked("A"), true);
        change(field(), "B");
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: marked("C"),
          version: 2,
        };
        conflict();
        const { release } = holdNextPhaseRead();
        await keep();
        change(field(), "D");
        await release();
        expect(field()).toHaveValue("D");
        expect(isDirty(phaseKey)).toBe(false);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(ipc.calls).toMatchObject([
          { baseVersion: 2, summaryOverride: "D" },
        ]);
        expect(persistedPhase).toMatchObject({
          summaryOverride: "D",
          version: 3,
        });
      });

      it.each([false, true])(
        "T12 保持の一覧失敗でキャッシュ B と一致しても下書きを失わない（中央=%s）",
        async (central) => {
          await open("A", central);
          change(field(), "B");
          const cached = {
            ...persistedPhase,
            summaryOverride: "B",
            version: 2,
          };
          const outside = {
            ...persistedPhase,
            summaryOverride: marked("C"),
            version: 3,
          };
          persistedPhase = outside;
          act(() =>
            usePhaseStore.setState({
              phasesByEntry: { [initial.id]: [cached] },
            }),
          );
          conflict();
          readPhases.mockRejectedValueOnce(new Error("list failed"));
          await keep();
          await advance(2000);
          expect.soft(isDirty(phaseKey)).toBe(true);
          expect.soft(screen.queryByTestId(conflictTestId)).not.toBeNull();
          expect(field()).toHaveValue("B");
          expect(stored()).toBe(cached);
          expect(persistedPhase).toEqual(outside);
          expect(ipc.calls).toMatchObject([
            { baseVersion: 2, summaryOverride: "B" },
          ]);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        },
      );

      const holdSameSummaryRead = async () => {
        await open(marked("A"));
        const row = persistedPhase;
        let release!: () => void;
        ipc.reads.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = () => resolve(row);
            }),
        );
        change(field(), "仮");
        change(field(), "A");
        await advance(1000);
        expect(ipc.reads).toHaveBeenCalledOnce();
        expect(isDirty(phaseKey)).toBe(true);
        return () => act(async () => release());
      };

      it("R5 全省略の読取中に打った文はプレビュー往復後も元の文書で照合する", async () => {
        const release = await holdSameSummaryRead();
        change(field(), "B");
        await release();
        expect(isDirty(phaseKey)).toBe(true);
        expect(persistedPhase).toMatchObject({
          summaryOverride: marked("A"),
          version: 1,
        });
        expect(ipc.calls).toHaveLength(0);
        preview(initialPhase.id);
        preview(null);
        expect(field()).toHaveValue("B");
        await advance(2000);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(phaseApi.getPhase).toHaveBeenCalledOnce();
        expect(persistedPhase).toMatchObject({
          summaryOverride: "B",
          version: 2,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(ipc.calls).toHaveLength(1);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
        expect(isDirty(phaseKey)).toBe(false);
      });

      it("R6 全省略の読取中に受けた peer の版を戻さず、書込みも通知しない", async ({
        onTestFinished,
      }) => {
        const release = await holdSameSummaryRead();
        const peer = createEditorInstanceId("peer");
        const notified = vi.fn();
        registerPersistedBindingHandler(phaseKey, peer, notified);
        onTestFinished(() => unregisterPersistedBindingHandler(phaseKey, peer));
        persistedPhase = {
          ...persistedPhase,
          contentOverride: doc("中央"),
          version: 2,
        };
        act(() =>
          announcePersistedBinding(
            phaseKey,
            peer,
            {
              kind: "codex",
              id: initial.id,
              phaseId: initialPhase.id,
              loadedVersion: 2,
            },
            undefined,
            undefined,
            undefined,
            1,
          ),
        );
        await release();
        expect.soft(notified).not.toHaveBeenCalled();
        expect(isDirty(phaseKey)).toBe(false);
        expect(ipc.calls).toHaveLength(0);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        change(field(), "B");
        await advance(2000);
        expect(persistedPhase).toMatchObject({
          summaryOverride: "B",
          contentOverride: doc("中央"),
          version: 3,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(ipc.calls).toMatchObject([
          { baseVersion: 2, summaryOverride: "B" },
        ]);
        expect(notified).toHaveBeenCalledOnce();
        expect(isDirty(phaseKey)).toBe(false);
      });

      it("R7 書込み後の再読に失敗し同じ B で再 flush すると版の拒否で下書きを残す", async () => {
        await open(marked("A"));
        const original = stored();
        ipc.reads
          .mockImplementationOnce(() => persistedPhase)
          .mockImplementationOnce(() => {
            throw new Error("read after write");
          });
        change(field(), "B");
        await advance(2000);
        expect(persistedPhase).toMatchObject({
          summaryOverride: "B",
          version: 2,
        });
        expect(stored()).toBe(original);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
        await act(async () => {
          await expect(flushAllAutoSaves()).rejects.toThrow();
        });
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        expect(field()).toHaveValue("B");
        expect(isDirty(phaseKey)).toBe(true);
        expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
        expect(stored()).toBe(original);
        expect(persistedPhase).toMatchObject({
          summaryOverride: "B",
          version: 2,
        });
        expect(ipc.calls).toMatchObject([
          { baseVersion: 1, summaryOverride: "B" },
          { baseVersion: 1, summaryOverride: "B" },
        ]);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);

        // 送出済みでも B は元の表示 A から変えた文。保持で外の C に替えない。
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: marked("C"),
          version: 3,
        };
        await keep();
        await flush();
        expect(persistedPhase).toMatchObject({
          summaryOverride: "B",
          version: 4,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(isDirty(phaseKey)).toBe(false);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
      });

      it("T2 プレビュー往復で版を取り直したら、戻した入力も照合し、追記で外の値を消さない", async () => {
        await open(marked("A"));
        change(field(), "B");
        change(field(), "A");
        const outside = {
          ...persistedPhase,
          summaryOverride: marked("C"),
          version: 2,
        };
        persistedPhase = outside;
        act(() =>
          usePhaseStore.setState({
            phasesByEntry: { [initial.id]: [outside] },
          }),
        );
        preview(initialPhase.id);
        preview(null);
        await advance(2000);
        expect.soft(isDirty(phaseKey)).toBe(true);
        expect.soft(screen.queryByTestId(conflictTestId)).not.toBeNull();
        change(field(), "A追記");
        await advance(2000);
        expect(persistedPhase).toEqual(outside);
        expect(stored()).toEqual(outside);
        expect(ipc.calls).toHaveLength(0);
        expect(phaseApi.getPhase).toHaveBeenCalledWith(initialPhase.id);
        expect(updatePhase).not.toHaveBeenCalled();
        expect(field()).toHaveValue("A追記");
        await clickReload();
        expect(field()).toHaveValue("C");
        expect(isDirty(phaseKey)).toBe(false);
      });

      it.each([false, true])(
        "T3 先の Phase の保存中に次の Phase を元へ戻すと古い入力を送らない（保存先が異なる=%s）",
        async (different) => {
          await open("A");
          second = usePhaseStore.getState().phasesByEntry[initial.id][1];
          const original = second;
          let release!: () => void;
          const waiting = new Promise<void>((resolve) => {
            release = resolve;
          });
          const api = await vi.importActual<typeof phaseApi>("../phaseApi");
          vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
            await waiting;
            return api.updatePhase(...args);
          });
          change(field(), "1");
          act(() => useTreeStore.setState({ activeSceneId: "scene-2" }));
          change(field(), "2");
          await advance(1000);
          expect(updatePhase).toHaveBeenCalledOnce();
          change(field(), literal);
          if (different) second = { ...second, summaryOverride: marked("外") };
          await act(async () => release());
          await flush();
          expect(persistedPhase.summaryOverride).toBe("1");
          expect
            .soft(second)
            .toEqual(
              different
                ? { ...original, summaryOverride: literal, version: 2 }
                : original,
            );
          expect(usePhaseStore.getState().phasesByEntry[initial.id][1]).toEqual(
            second,
          );
          expect(ipc.calls.map((patch) => patch.summaryOverride)).toEqual(
            different ? ["1", literal] : ["1"],
          );
          expect(useGlobalHistoryStore.getState().past).toHaveLength(
            different ? 2 : 1,
          );
          expect(isDirty({ ...phaseKey, phaseId: second.id })).toBe(false);
        },
      );

      it("verify の読取中に元へ戻すと差替後の下書きで照合し直す", async () => {
        await open(marked("A"));
        change(field(), "B");
        preview(initialPhase.id);
        preview(null);
        let release!: (row: CodexEntryPhase) => void;
        vi.mocked(phaseApi.getPhase).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              release = resolve;
            }),
        );
        await advance(1000);
        expect(phaseApi.getPhase).toHaveBeenCalledOnce();
        change(field(), "A");
        await act(async () => release(persistedPhase));
        expect(isDirty(phaseKey)).toBe(true);
        await flush();
        expect(persistedPhase).toMatchObject({
          summaryOverride: marked("A"),
          version: 1,
        });
        expect(phaseApi.getPhase).toHaveBeenCalledTimes(2);
        expect(
          vi
            .mocked(updatePhase)
            .mock.calls.map(([, patch]) => patch.summaryOverride),
        ).not.toContain("B");
        expect(ipc.calls).toHaveLength(0);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        expect(stored()).toEqual(persistedPhase);
        expect(isDirty(phaseKey)).toBe(false);
      });

      it("同じ Phase の本文の順番待ち中に元へ戻しても出典を残す", async () => {
        persistedPhase = { ...initialPhase, summaryOverride: marked("A") };
        usePhaseStore.setState({
          phasesByEntry: { [initial.id]: [persistedPhase] },
        });
        render(detail());
        await advance(0);
        let release!: () => void;
        const api = await vi.importActual<typeof phaseApi>("../phaseApi");
        vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return api.updatePhase(...args);
        });
        replaceRichText("変更");
        await advance(2000);
        expect(updatePhase).toHaveBeenCalledOnce();
        change(field(), "B");
        await advance(1000);
        change(field(), "A");
        await act(async () => release());
        await flush();
        expect(persistedPhase).toMatchObject({
          summaryOverride: marked("A"),
          version: 2,
        });
        expect(persistedPhase.contentOverride).toContain("変更");
        expect(stored()).toEqual(persistedPhase);
        expect(
          vi
            .mocked(updatePhase)
            .mock.calls.map(([, patch]) => patch.summaryOverride),
        ).not.toContain("B");
        expect(ipc.calls).toMatchObject([
          { baseVersion: 1, contentOverride: persistedPhase.contentOverride },
        ]);
        expect(ipc.calls[0]).not.toHaveProperty("summaryOverride");
        expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
        expect(isDirty(phaseKey)).toBe(false);
      });

      it.each([false, true])(
        "T1 書込み後の getPhase だけが失敗したら旧値に戻しても保存を省かない（直送=%s）",
        async (direct) => {
          const original = marked("A");
          await open(original, direct);
          ipc.reads
            .mockImplementationOnce(() => persistedPhase)
            .mockImplementationOnce(() => {
              throw new Error("read after write");
            });
          change(field(), "B");
          if (direct) {
            conflict();
            await keep();
          } else await advance(2000);
          expect(persistedPhase).toMatchObject({
            summaryOverride: "B",
            version: 2,
          });
          expect(ipc.calls).toHaveLength(1);
          expect(stored().summaryOverride).toBe(original);
          expect(isDirty(phaseKey)).toBe(true);
          change(field(), "A");
          if (!direct) {
            await act(async () => {
              await expect(flushAllAutoSaves()).rejects.toThrow();
            });
            expect(isDirty(phaseKey)).toBe(true);
            expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
            expect(ipc.calls).toMatchObject([
              { baseVersion: 1, summaryOverride: "B" },
              { baseVersion: 1, summaryOverride: "A" },
            ]);
            expect(persistedPhase).toMatchObject({
              summaryOverride: "B",
              version: 2,
            });
            expect(stored().version).toBe(1);
            expect(screen.getByTestId(conflictTestId)).toBeVisible();
          }
          await keep();
          await flush();
          expect(persistedPhase).toMatchObject({
            summaryOverride: "B",
            version: 2,
          });
          expect(stored()).toEqual(persistedPhase);
          expect(ipc.calls).toHaveLength(direct ? 1 : 2);
          expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
          expect(field()).toHaveValue("B");
          expect(isDirty(phaseKey)).toBe(false);
        },
      );

      it("再読み込み中に同じ文字に戻したら master と同じく外の行を表示する", async () => {
        await open(marked("A"));
        change(field(), "B");
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: marked("C"),
          version: 2,
        };
        conflict();
        const { release } = holdNextPhaseRead();
        await clickReload();
        change(field(), "D");
        change(field(), "B");
        await release();
        expect(field()).toHaveValue("C");
        expect(isDirty(phaseKey)).toBe(false);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(updatePhase).not.toHaveBeenCalled();
        expect(stored()).toEqual(persistedPhase);
      });

      it("T9 継承中に戻した A は保存前に Base が C になっても明示の上書きになる", async () => {
        const view = await open(null);
        change(field(), "B");
        change(field(), "A");
        view.rerender(show("C"));
        expect(field()).toHaveValue("A");
        expect(screen.getByText("Base: C")).toBeVisible();
        await flush();
        expect(field()).toHaveValue("A");
        expect(persistedPhase).toMatchObject({
          summaryOverride: "A",
          version: 2,
        });
        expect(stored()).toEqual(persistedPhase);
        expect(ipc.calls).toHaveLength(1);
        expect(isDirty(phaseKey)).toBe(false);
        expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
      });

      it.each(["甲\r\n乙", "甲\n乙"])(
        "T10 Base と改行だけが違うプレビューで対照を出さない (%j)",
        async (text) => {
          const view = await open(text);
          view.rerender(show("甲\r\n乙"));
          preview(initialPhase.id);
          expect(screen.queryByText(/^Base:/)).toBeNull();
          expect(summary()).toHaveAttribute("readonly");
        },
      );
    });

    it.each(["中央を閉じた後", "再読み込み", "保持", "プレビュー解除"])(
      "T6 %s に取り込んだ文と保存した文がそれぞれ次の比較対象になる",
      async (route) => {
        const view = await open("前");
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: marked(literal),
          version: 2,
        };
        if (route === "再読み込み") await bump(phaseKey);
        else if (route === "保持") {
          act(() =>
            external().pushConflict({
              documentKey: phaseKey,
              sceneId: initial.id,
              domain: "codex",
              opType: "phase.update",
              entityId: initialPhase.id,
            }),
          );
          await act(async () => {
            fireEvent.click(screen.getByTestId("external-edit-keep"));
          });
        } else {
          act(() =>
            usePhaseStore.setState({
              phasesByEntry: { [initial.id]: [persistedPhase] },
            }),
          );
          expect(field()).toHaveValue("前");
          if (route === "中央を閉じた後") view.rerender(show("A", 1));
          else {
            act(() =>
              useCodexStore
                .getState()
                .setPreviewPhase(initial.id, initialPhase.id),
            );
            act(() =>
              useCodexStore.getState().setPreviewPhase(initial.id, null),
            );
          }
        }
        expect(field()).toHaveValue(literal);
        change(field(), "前");
        await flush();
        expect(persistedPhase).toMatchObject({
          summaryOverride: "前",
          version: 3,
        });
        change(field(), "仮");
        change(field(), "前");
        await flush();
        expect(stored().version).toBe(3);
        change(field(), literal);
        await flush();
        expect(stored()).toMatchObject({
          summaryOverride: literal,
          version: 4,
        });
        expect(isDirty(phaseKey)).toBe(false);
      },
    );
  });

  function holdNextPhaseRead() {
    let resolveRead!: (phases: CodexEntryPhase[]) => void;
    const response = new Promise<CodexEntryPhase[]>((resolve) => {
      resolveRead = resolve;
    });
    const started = vi.fn(() => response);
    readPhases.mockImplementationOnce(started);
    return {
      started,
      release: () =>
        act(async () => {
          resolveRead([persistedPhase]);
        }),
    };
  }

  it("入力なしなら読み直した値を表示し、読み直し中の入力は帯で再読み込みを選ぶまで残す", async () => {
    render(detail());
    expect(
      screen.getByDisplayValue(initialPhase.summaryOverride!),
    ).toBeVisible();
    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "外の段階要約",
      version: 2,
    };
    await bump(phaseKey);
    expect(screen.getByDisplayValue("外の段階要約")).toBeVisible();
    expect(screen.queryByTestId(conflictTestId)).toBeNull();

    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "次の外の段階要約",
      version: 3,
    };
    const { started, release } = holdNextPhaseRead();
    await bump(phaseKey);
    expect(started).toHaveBeenCalledOnce();
    change(screen.getByDisplayValue("外の段階要約"), "手元の段階要約");
    await release();

    expect(screen.getByDisplayValue("手元の段階要約")).toBeVisible();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await clickReload();
    expect(screen.getByDisplayValue("次の外の段階要約")).toBeVisible();
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
    expect(isDirty(phaseKey)).toBe(false);
  });

  it("段階の要約の変換中は自動読み直しで値を差し替えず帯を出す", async () => {
    render(detail());
    const field = screen.getByDisplayValue(initialPhase.summaryOverride!);
    const { started, release } = holdNextPhaseRead();
    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "外の段階要約",
      version: 2,
    };

    await bump(phaseKey);
    expect(started).toHaveBeenCalledOnce();
    fireEvent.compositionStart(field);
    await release();

    expect(field).toHaveValue(initialPhase.summaryOverride);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(updatePhase).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field);

    await clickReload();
    expect(screen.getByDisplayValue("外の段階要約")).toBeVisible();
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
  });

  it("変換中で帯に回った後の下書きは、閉じても書かず、開き直した欄に戻る", async () => {
    const view = render(detail());
    const field = screen.getByDisplayValue(initialPhase.summaryOverride!);
    const { release } = holdNextPhaseRead();
    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "外の段階要約",
      version: 2,
    };
    await bump(phaseKey);
    fireEvent.compositionStart(field);
    await release();
    fireEvent.compositionEnd(field);
    change(field, "元の段階要約の追記");
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await act(async () => view.unmount());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    render(detail());
    await advance(3000);
    expect(screen.getByDisplayValue("元の段階要約の追記")).toBeVisible();
    expect(updatePhase).not.toHaveBeenCalled();
  });

  it("読み直しが場面の移動で打ち切られたら、版を進めず、後の保存で上書きしない", async () => {
    const index = usePhaseStore.getState().sceneTimeIndex!;
    usePhaseStore.setState({
      sceneTimeIndex: buildSceneTimeIndex([
        sceneNode(sceneId, "a0"),
        sceneNode("scene-2", "a1"),
      ]),
    });
    render(detail());
    const { release } = holdNextPhaseRead();
    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "外の段階要約",
      version: 2,
    };
    await bump(phaseKey);
    await act(async () => {
      useTreeStore.setState({ activeSceneId: "scene-2" });
    });
    await release();

    change(
      screen.getByDisplayValue(initialPhase.summaryOverride!),
      "元の段階要約の追記",
    );
    await advance(3000);
    expect(
      vi.mocked(updatePhase).mock.calls.map((call) => call[2]?.baseVersion),
    ).toEqual([1]);
    usePhaseStore.setState({ sceneTimeIndex: index });
  });

  describe("版の競合で保存が拒まれた", () => {
    beforeEach(() => {
      vi.mocked(updatePhase).mockImplementation(async (_id, data, opts) => {
        if (opts.baseVersion !== persistedPhase.version) {
          throw new PhaseVersionConflictError(persistedPhase.id);
        }
        persistedPhase = {
          ...persistedPhase,
          ...data,
          version: persistedPhase.version + 1,
        };
        return persistedPhase;
      });
    });
    const externalWrite = () => {
      persistedPhase = {
        ...persistedPhase,
        summaryOverride: "外の段階要約",
        version: 2,
      };
    };

    it("読み直し中に場面を移った後の打鍵は残して帯を出し、保持で書ける", async () => {
      const index = usePhaseStore.getState().sceneTimeIndex;
      usePhaseStore.setState({
        sceneTimeIndex: buildSceneTimeIndex([
          sceneNode(sceneId, "a0"),
          sceneNode("scene-2", "a1"),
        ]),
      });
      render(detail());
      const { release } = holdNextPhaseRead();
      externalWrite();
      await bump(phaseKey);
      await act(async () => {
        useTreeStore.setState({ activeSceneId: "scene-2" });
      });
      await release();
      change(
        screen.getByDisplayValue(initialPhase.summaryOverride!),
        "移った後に打った文",
      );
      await advance(3000);

      expect(screen.getByDisplayValue("移った後に打った文")).toBeVisible();
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");

      await act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
      await advance(3000);
      expect(persistedPhase.summaryOverride).toBe("移った後に打った文");
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      usePhaseStore.setState({ sceneTimeIndex: index });
    });

    it("段階の無い場面へ移って戻っても、拒まれた文は残り、帯で選べる", async () => {
      const index = usePhaseStore.getState().sceneTimeIndex;
      usePhaseStore.setState({
        sceneTimeIndex: buildSceneTimeIndex([
          sceneNode("scene-0", "Z0"),
          sceneNode(sceneId, "a0"),
        ]),
      });
      render(detail());
      externalWrite();
      change(
        screen.getByDisplayValue(initialPhase.summaryOverride!),
        "拒まれた文",
      );
      await advance(3000);
      expect(screen.getByTestId(conflictTestId)).toBeVisible();

      await act(async () => {
        useTreeStore.setState({ activeSceneId: "scene-0" });
      });
      await advance(3000);
      await act(async () => {
        useTreeStore.setState({ activeSceneId: sceneId });
      });
      await advance(3000);

      expect(screen.getByDisplayValue("拒まれた文")).toBeVisible();
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");

      await act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
      await vi.waitFor(
        async () => {
          await advance(250);
          expect(persistedPhase.summaryOverride).toBe("拒まれた文");
        },
        { timeout: 10000 },
      );
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      usePhaseStore.setState({ sceneTimeIndex: index });
    });

    it("知らせの無い外の書込みの後の打鍵も帯を出し、再読み込みで外の値になる", async () => {
      render(detail());
      externalWrite();
      change(
        screen.getByDisplayValue(initialPhase.summaryOverride!),
        "打った文",
      );
      await advance(3000);

      expect(screen.getByDisplayValue("打った文")).toBeVisible();
      expect(screen.getByTestId(conflictTestId)).toBeVisible();

      await clickReload();
      await advance(3000);
      expect(screen.getByDisplayValue("外の段階要約")).toBeVisible();
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");
    });
  });

  it("帯の再読み込みを選んでも、読む間に打った文は捨てない", async () => {
    render(detail());
    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "外の段階要約",
      version: 2,
    };
    await act(async () => {
      external().pushConflict({
        documentKey: phaseKey,
        sceneId: initial.id,
        domain: "codex",
        opType: "codex.update",
        entityId: initial.id,
      });
    });
    const { release } = holdNextPhaseRead();
    await clickReload();
    change(
      screen.getByDisplayValue(initialPhase.summaryOverride!),
      "読む間に打った文",
    );
    await release();

    expect(screen.getByDisplayValue("読む間に打った文")).toBeVisible();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
  });
});
