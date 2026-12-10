// @vitest-environment happy-dom
import "@/features/editor/editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import {
  discardDetachedDrafts,
  holdDetachedDraft,
  takeDetachedDraft,
} from "@/hooks/detachedDrafts";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  useAutoSave,
} from "@/hooks/useAutoSave";
import { getCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { PhaseVersionConflictError } from "../phaseOcc";
import {
  listPhasesByEntry,
  updatePhase,
  type CodexEntryPhase,
} from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { attachWrittenVersion } from "../writtenVersion";
import { CodexDetailContent } from "./CodexDetailContent";
import { createCodexDraftBase, useCodexFieldDraft } from "./codexDraftRestore";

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
  for (const field of ["summary", "content", "notes"]) {
    discardDetachedDrafts(`codex:${initial.id}:${field}`);
  }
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

function markedSummary(model: string) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: initial.summary,
            marks: [{ type: "authorship", attrs: { source: "ai", model } }],
          },
        ],
      },
    ],
  });
}

const markedDraft = {
  value: markedSummary("mock/local"),
  format: "document",
} as const;
const reformattedDraft = JSON.stringify(JSON.parse(markedDraft.value), null, 2);
const keep = () =>
  act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-keep"));
  });

async function detachDraft(
  useDraft: (autoSave: ReturnType<typeof useAutoSave>) => void,
) {
  const probe = renderHook(() => {
    const autoSave = useAutoSave(async () => {
      throw new AlreadyNotifiedSaveError("mock: 未保存");
    }, 1000);
    useDraft(autoSave);
    return autoSave;
  });
  act(() => probe.result.current.schedule());
  await act(async () => probe.unmount());
}

function holdSummary(value: string | typeof markedDraft, stored: string) {
  holdDetachedDraft<
    string | typeof markedDraft | { plain: string; stored: string }
  >(`codex:${initial.id}:summary`, {
    read: () => ({ value, base: { plain: initial.summary ?? "", stored } }),
    status: () => "unsaved",
    flush: async () => {},
    cancel: () => {},
  });
}

describe("本体概要の明示文書の取り戻し", () => {
  it.each([
    ["保存先が同じ文書", reformattedDraft, true],
    ["保存先の出典だけ異なる", markedSummary("mock/remote"), false],
  ])("預かり hook を往復する: %s", async (_label, stored, accepted) => {
    const sourceBase = createCodexDraftBase(initial, entryKey);
    await detachDraft(function useSourceSummary(autoSave) {
      useCodexFieldDraft({
        entryId: initial.id,
        field: "summary",
        autoSave,
        base: sourceBase,
        value: { current: markedDraft },
        canRestore: () => true,
        show: () => {},
      });
    });
    persisted = { ...persisted, summary: stored };
    writeText.mockResolvedValue({ persisted: true, version: 2 });
    await act(async () => render(detail()));

    expect.soft(summary()).toHaveValue(initial.summary);
    if (accepted) {
      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        initial.id,
        { summary: markedDraft.value },
        { baseVersion: 1 },
      );
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
    } else {
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(writeText).not.toHaveBeenCalled();
    }
  });

  it("明示形式のない JSON 形の下書きは文字列を表示し、文書の保存先とは一致しない", async () => {
    holdSummary(markedDraft.value, initial.summary ?? "");
    persisted = { ...persisted, summary: markedDraft.value };
    await act(async () => render(detail()));

    expect(summary()).toHaveValue(markedDraft.value);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(writeText).not.toHaveBeenCalled();
  });

  it.each(["content", "notes"] as const)(
    "%s は値も土台も文字列のまま預ける",
    async (field) => {
      const base = createCodexDraftBase(initial, entryKey);
      const value = doc("手元");
      await detachDraft(function useSourceText(autoSave) {
        useCodexFieldDraft({
          entryId: initial.id,
          field,
          autoSave,
          base,
          value: { current: value },
          canRestore: () => true,
          show: () => {},
        });
      });
      const restore = vi.fn();
      takeDetachedDraft(
        `codex:${initial.id}:${field}`,
        () => ({
          canRestore: () => true,
          isEdited: () => false,
          restore,
        }),
        () => true,
      );
      expect(restore).toHaveBeenCalledExactlyOnceWith({
        value,
        base: initial[field],
      });
    },
  );

  it("保持で出典だけの手元編集を残し、中央の本文を送らない", async () => {
    holdSummary(markedDraft, markedSummary("mock/base"));
    persisted = {
      ...persisted,
      version: 2,
      summary: markedSummary("mock/remote"),
    };
    writeText.mockResolvedValue({ persisted: true, version: 3 });
    await act(async () => render(detail("details", "mounted")));
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByTestId(conflictTestId)).not.toBeNull();

    await keep();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      initial.id,
      { summary: markedDraft.value },
      { baseVersion: 2 },
    );
  });

  it("先の文書を照合・保存中に同じ JSON を平文として打っても、保持で後続の書込みを残す", async () => {
    holdSummary(markedDraft, initial.summary ?? "");
    let resolveRead!: (row: CodexEntry) => void;
    const response = new Promise<CodexEntry>((resolve) => {
      resolveRead = resolve;
    });
    readEntry.mockReturnValueOnce(response);
    const written = attachWrittenVersion(
      { ...initial, summary: reformattedDraft, version: 2 },
      2,
    );
    writeText.mockImplementationOnce(async () => {
      persisted = written;
      useCodexStore.setState({ selectedEntry: written, entries: [written] });
      return { persisted: true, version: 2 };
    });
    await act(async () => render(detail("details", "mounted")));
    expect(readEntry).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    change(summary(), markedDraft.value);
    // 先の保存は完了させ、後続の予約は帯で止めて保持に渡す。
    act(() => {
      external().pushConflict({
        documentKey: entryKey,
        sceneId: initial.id,
        domain: "codex",
        opType: "codex.update",
        entityId: initial.id,
      });
    });
    await act(async () =>
      resolveRead({ ...initial, summary: reformattedDraft }),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      initial.id,
      { summary: markedDraft.value },
      { baseVersion: 1 },
    );

    const plainWritten = attachWrittenVersion(
      {
        ...written,
        summary: summaryDocFromPlain(markedDraft.value),
        version: 3,
      },
      3,
    );
    writeText.mockImplementationOnce(async () => {
      useCodexStore.setState({
        selectedEntry: plainWritten,
        entries: [plainWritten],
      });
      return { persisted: true, version: 3 };
    });
    await keep();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenNthCalledWith(
      2,
      initial.id,
      { summary: markedDraft.value },
      { baseVersion: 2 },
    );
    expect(summary()).toHaveValue(markedDraft.value);
    expect(isDirty()).toBe(false);
  });

  it.each([
    ["確認済みの版", 2, 2, false],
    ["先に進んだ行", 3, 2, true],
    ["書込み版の印がない行", 2, undefined, true],
  ])(
    "文書の保存中は確認できた土台だけで未保存を判定する: %s",
    async (_label, version, returned, dirty) => {
      holdSummary(markedDraft, initial.summary ?? "");
      persisted = { ...persisted, summary: reformattedDraft };
      writeText.mockImplementationOnce(async () => {
        const row = attachWrittenVersion({ ...persisted, version }, returned);
        useCodexStore.setState({ selectedEntry: row, entries: [row] });
        return { persisted: true, version: 2 };
      });
      await act(async () => render(detail()));
      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        initial.id,
        { summary: markedDraft.value },
        { baseVersion: 1 },
      );
      expect(isDirty()).toBe(dirty);
    },
  );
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
