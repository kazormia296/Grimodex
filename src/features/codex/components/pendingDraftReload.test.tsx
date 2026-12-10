// @vitest-environment happy-dom
import "@/features/editor/editorPaneMocks.testSupport";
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
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { holdDetachedDraft, type DetachedSource } from "@/hooks/detachedDrafts";
import i18n from "@/lib/i18n";
import { getCodexEntry, type CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { PhaseVersionConflictError } from "../phaseOcc";
import {
  getPhase,
  listPhasesByEntry,
  updatePhase,
  type CodexEntryPhase,
} from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { attachWrittenVersion } from "../writtenVersion";
import { CodexDetailContent } from "./CodexDetailContent";

// 外れた段階の欄が預けた下書きは module に残るので、試験の終わりに捨てる。
const heldDrafts = vi.hoisted(() => [] as DetachedSource<unknown>[]);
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
  getPhase: vi.fn(),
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
const phaseSummary = () =>
  screen.getByRole("textbox", { name: i18n.t("codex.detail.summaryLabel") });
const setPhaseSummary = (raw: string) => {
  const { editor } = phaseSummary() as HTMLElement & { editor: Editor };
  act(() => editor.commands.setContent(JSON.parse(raw)));
};
const marked = (model: string, text = "元") =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [{ type: "authorship", attrs: { source: "ai", model } }],
          },
        ],
      },
    ],
  });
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
  vi.mocked(getPhase).mockReset();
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

  it.each([
    { label: "書込み版と一致", version: 2, written: 2, known: true },
    { label: "読み直した行が後の版", version: 3, written: 2, known: false },
    { label: "書込み版が不明", version: 2, written: undefined, known: false },
  ])(
    "保存中に打ち足した段階概要の土台: $label",
    async ({ version, written, known }) => {
      let finishFirst!: (row: CodexEntryPhase) => void;
      const first = new Promise<CodexEntryPhase>((resolve) => {
        finishFirst = resolve;
      });
      vi.mocked(updatePhase)
        .mockReturnValueOnce(first)
        .mockRejectedValue(new PhaseVersionConflictError(initialPhase.id));
      const view = render(detail());
      setPhaseSummary(marked("old", "一打"));
      await advance(1000);
      expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
        initialPhase.id,
        { summaryOverride: expect.stringContaining('"model":"old"') },
        { baseVersion: 1 },
      );
      setPhaseSummary(marked("old", "二打"));
      const raw = marked("old", "一打");
      await act(async () => {
        finishFirst(
          attachWrittenVersion(
            { ...initialPhase, summaryOverride: raw, version },
            written,
          ),
        );
      });
      await advance(1000);
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(vi.mocked(updatePhase).mock.calls[1]?.[2]?.baseVersion).toBe(
        written ?? version,
      );

      await act(async () => view.unmount());
      expect(heldDrafts.map((source) => source.read())).toContainEqual({
        value: { document: expect.stringContaining('"text":"二打"') },
        base: known ? raw : undefined,
      });
    },
  );

  it("保持を選んでも土台と同じ文書に戻した段階概要は送らない", async () => {
    const row = { ...initialPhase, summaryOverride: marked("old") };
    usePhaseStore.setState({ phasesByEntry: { [initial.id]: [row] } });
    render(detail());
    setPhaseSummary(doc("別"));
    setPhaseSummary(row.summaryOverride);
    persistedPhase = { ...row, summaryOverride: doc("外"), version: 2 };
    vi.mocked(updatePhase).mockRejectedValueOnce(
      new PhaseVersionConflictError(row.id),
    );
    await advance(1000);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    await advance(1000);
    expect(updatePhase).toHaveBeenCalledOnce();
    expect(phaseSummary()).toHaveTextContent("外");
  });

  it("保持では平文が同じでも手元で変えた出典を送る", async () => {
    const row = { ...initialPhase, summaryOverride: marked("old") };
    usePhaseStore.setState({ phasesByEntry: { [initial.id]: [row] } });
    render(detail());
    setPhaseSummary(doc("元"));
    persistedPhase = { ...row, summaryOverride: marked("outside"), version: 2 };
    vi.mocked(updatePhase)
      .mockRejectedValueOnce(new PhaseVersionConflictError(row.id))
      .mockImplementationOnce(async (_id, patch) => ({
        ...persistedPhase,
        ...patch,
        version: 3,
      }));
    await advance(1000);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    await advance(2000);
    expect(updatePhase).toHaveBeenNthCalledWith(
      2,
      row.id,
      { summaryOverride: doc("元") },
      { baseVersion: 2 },
    );
  });

  it("取り戻した JSON 形の平文は保存先が文書でも平文欄からそのまま送る", async () => {
    const value = doc("下書き");
    const raw = marked("old");
    persistedPhase = { ...initialPhase, summaryOverride: raw, version: 2 };
    usePhaseStore.setState({
      phasesByEntry: { [initial.id]: [persistedPhase] },
    });
    vi.mocked(getPhase).mockResolvedValue(persistedPhase);
    vi.mocked(updatePhase).mockImplementationOnce(async () => ({
      ...persistedPhase,
      version: 3,
    }));
    holdDetachedDraft(`codex-phase:${initial.id}:${initialPhase.id}:summary`, {
      status: () => "unsaved",
      cancel: vi.fn(),
      flush: async () => {},
      read: () => ({ value, base: raw }),
    });
    render(detail());
    await advance(1000);
    expect(screen.getByDisplayValue(value)).toBeVisible();
    expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
      initialPhase.id,
      { summaryOverride: value },
      { baseVersion: 2 },
    );
  });

  it("保持を選んでも土台と同じ平文に戻した古い下書きは送らない", async () => {
    persistedPhase = {
      ...initialPhase,
      summaryOverride: marked("new"),
      version: 2,
    };
    usePhaseStore.setState({
      phasesByEntry: { [initial.id]: [persistedPhase] },
    });
    vi.mocked(getPhase).mockResolvedValue(persistedPhase);
    holdDetachedDraft(`codex-phase:${initial.id}:${initialPhase.id}:summary`, {
      status: () => "unsaved",
      cancel: vi.fn(),
      flush: async () => {},
      read: () => ({ value: "元", base: marked("old") }),
    });
    render(detail());
    await advance(1000);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    await advance(1000);
    expect(updatePhase).not.toHaveBeenCalled();
    expect(phaseSummary().querySelector("[data-authorship]")).toHaveAttribute(
      "model",
      "new",
    );
  });

  it("入力なしなら読み直した値を表示し、読み直し中の入力は帯で再読み込みを選ぶまで残す", async () => {
    render(detail());
    expect(phaseSummary()).toHaveTextContent(initialPhase.summaryOverride!);
    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "外の段階要約",
      version: 2,
    };
    await bump(phaseKey);
    expect(phaseSummary()).toHaveTextContent("外の段階要約");
    expect(screen.queryByTestId(conflictTestId)).toBeNull();

    persistedPhase = {
      ...persistedPhase,
      summaryOverride: "次の外の段階要約",
      version: 3,
    };
    const { started, release } = holdNextPhaseRead();
    await bump(phaseKey);
    expect(started).toHaveBeenCalledOnce();
    setPhaseSummary(doc("手元の段階要約"));
    await release();

    expect(phaseSummary()).toHaveTextContent("手元の段階要約");
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await clickReload();
    expect(phaseSummary()).toHaveTextContent("次の外の段階要約");
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
    expect(isDirty(phaseKey)).toBe(false);
  });

  it("段階の要約の変換中は自動読み直しで値を差し替えず帯を出す", async () => {
    render(detail());
    const field = phaseSummary();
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

    expect(field).toHaveTextContent(initialPhase.summaryOverride!);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(updatePhase).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field);

    await clickReload();
    expect(phaseSummary()).toHaveTextContent("外の段階要約");
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
  });

  it("変換中で帯に回った後の下書きは、閉じても書かず、開き直した欄に戻る", async () => {
    const view = render(detail());
    const field = phaseSummary();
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
    setPhaseSummary(doc("元の段階要約の追記"));
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await act(async () => view.unmount());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    render(detail());
    await advance(3000);
    expect(phaseSummary()).toHaveTextContent("元の段階要約の追記");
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

    setPhaseSummary(doc("元の段階要約の追記"));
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
      setPhaseSummary(doc("移った後に打った文"));
      await advance(3000);

      expect(phaseSummary()).toHaveTextContent("移った後に打った文");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");

      await act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
      await advance(3000);
      expect(persistedPhase.summaryOverride).toBe(doc("移った後に打った文"));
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
      setPhaseSummary(doc("拒まれた文"));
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

      expect(phaseSummary()).toHaveTextContent("拒まれた文");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");

      await act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
      await vi.waitFor(
        async () => {
          await advance(250);
          expect(persistedPhase.summaryOverride).toBe(doc("拒まれた文"));
        },
        { timeout: 10000 },
      );
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      usePhaseStore.setState({ sceneTimeIndex: index });
    });

    it("知らせの無い外の書込みの後の打鍵も帯を出し、再読み込みで外の値になる", async () => {
      render(detail());
      externalWrite();
      setPhaseSummary(doc("打った文"));
      await advance(3000);

      expect(phaseSummary()).toHaveTextContent("打った文");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();

      await clickReload();
      await advance(3000);
      expect(phaseSummary()).toHaveTextContent("外の段階要約");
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
    setPhaseSummary(doc("読む間に打った文"));
    await release();

    expect(phaseSummary()).toHaveTextContent("読む間に打った文");
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
  });
});
