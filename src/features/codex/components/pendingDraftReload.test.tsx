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
import { summaryDisplay } from "@/../electron/shared/summaryDocument";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { setUnseenWriteDelivery } from "@/features/concurrency/keepConflictHold";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { announcePersistedBinding } from "@/features/editor/editorSaveRegistry";
import { registerStandaloneKeepMine } from "@/features/editor/standaloneKeepMine";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import type { DetachedSource } from "@/hooks/detachedDrafts";
import {
  AlreadyNotifiedSaveError,
  discardAllAutoSaves,
  flushAllAutoSaves,
} from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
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
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { attachWrittenVersion } from "../writtenVersion";
import { CodexDetailContent } from "./CodexDetailContent";
import {
  isSummaryEditorDom,
  replaceSummary,
  summaryText,
} from "./summaryField.testSupport";
import { assertPhaseStillBased } from "./phaseDraftRestore";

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
  // 本物の getPhase だと browser-mock の読み込みが実時間で進み、後の試験に割り込む。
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
const phaseKey = { ...entryKey, phaseId: initialPhase.id } as const;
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
  const dom = Array.from(
    screen.getByTestId("codex-detail-content").querySelectorAll(".ProseMirror"),
  ).find((el) => !isSummaryEditorDom(el));
  expect(dom).toBeDefined();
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
const readPhase = vi.mocked(getPhase);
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
  readPhase.mockReset().mockImplementation(async () => persistedPhase);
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
      replaceSummary(summary(), "手元の要約");
      view.rerender(detail(tab));
      replaceRichText("手元の文");

      await advance(1000);
      expect(summaryDisplay(persisted.summary)).toBe("手元の要約");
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

  it.each(["タグだけ", "版と更新日時だけ", "古い版"])(
    "自動読み直しが%sなら、概要の予約時刻と下書きを残す",
    async (change) => {
      render(detail());
      const field = summary();
      replaceSummary(field, "手元の概要");
      await advance(700);
      const latest = {
        ...initial,
        version: change === "古い版" ? 0 : 2,
        updatedAt: "2026-01-02T00:00:00.000Z",
        tagsCache: change === "版と更新日時だけ" ? initial.tagsCache : "[]",
      };
      if (change === "古い版") readEntry.mockResolvedValueOnce(latest);
      else persisted = latest;
      await bump(entryKey);
      expect(external().conflicts).toEqual([]);
      expect(summary()).toBe(field);
      expect(isDirty()).toBe(true);
      await advance(299);
      expect(writeText).not.toHaveBeenCalled();
      await advance(1);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0][2]?.baseVersion).toBe(
        change === "古い版" ? 1 : 2,
      );
      expect(summaryDisplay(persisted.summary)).toBe("手元の概要");
      expect(isDirty()).toBe(false);
    },
  );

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
    expect(summaryText(summary())).toBe(initial.summary);
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.compositionEnd(summary());

    await clickReload();
    expect(summaryText(summary())).toBe("外の要約");
    expect(screen.queryByTestId(conflictTestId)).toBeNull();
  });

  it("要約を保存した後のメモの変換中も、自動読み直しで差し替えず帯を出す", async () => {
    const view = render(detail());
    replaceSummary(summary(), "手元の要約");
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
    replaceSummary(summary(), "手元の要約");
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
    expect(summaryDisplay(persisted.summary)).toBe("手元の要約");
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
    useGlobalHistoryStore.getState().clear();
    usePhaseStore.getState().resetForProject();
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

  it("要約の変換中で帯に回った後、帯の出ている間に本文を打って閉じても、開き直して送らず、帯で保持すると書ける", async () => {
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
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    fireEvent.compositionEnd(field);
    replaceRichText("元の段階本文の追記");
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await act(async () => view.unmount());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    render(detail());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(richText().getText()).toBe("元の段階本文の追記");

    vi.mocked(updatePhase).mockImplementation(async (_id, data) => {
      persistedPhase = {
        ...persistedPhase,
        ...data,
        version: persistedPhase.version + 1,
      };
      return persistedPhase;
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    await advance(3000);
    expect(updatePhase).toHaveBeenCalledWith(
      initialPhase.id,
      expect.objectContaining({
        contentOverride: expect.stringContaining("元の段階本文の追記"),
      }),
      expect.objectContaining({ baseVersion: 2 }),
    );
  });

  it("本文の変換中で帯に回った後、帯の出ている間に要約を打って閉じても、開き直して送らず、帯で保持すると書ける", async () => {
    const view = render(detail());
    const field = screen.getByDisplayValue(initialPhase.summaryOverride!);
    const { release } = holdNextPhaseRead();
    persistedPhase = {
      ...persistedPhase,
      contentOverride: doc("外の段階本文"),
      version: 2,
    };
    await bump(phaseKey);
    fireEvent.compositionStart(richText().view.dom);
    await release();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    fireEvent.compositionEnd(richText().view.dom);
    change(field, "元の段階要約の追記");
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await act(async () => view.unmount());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    render(detail());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(screen.getByDisplayValue("元の段階要約の追記")).toBeVisible();

    vi.mocked(updatePhase).mockImplementation(async (_id, data) => {
      persistedPhase = {
        ...persistedPhase,
        ...data,
        version: persistedPhase.version + 1,
      };
      return persistedPhase;
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    await advance(3000);
    expect(updatePhase).toHaveBeenCalledWith(
      initialPhase.id,
      expect.objectContaining({ summaryOverride: "元の段階要約の追記" }),
      expect.objectContaining({ baseVersion: 2 }),
    );
  });

  it("ラベルだけ変わった同じ画面の書込みの後に帯に回った下書きは、閉じて開き直しても黙って送らず、帯を出す", async () => {
    const view = render(detail());
    const field = screen.getByDisplayValue(initialPhase.summaryOverride!);
    const { release } = holdNextPhaseRead();
    persistedPhase = { ...persistedPhase, label: "外の変更", version: 2 };
    await bump(phaseKey);
    fireEvent.compositionStart(field);
    await release();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    fireEvent.compositionEnd(field);
    change(field, "元の段階要約の追記");
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    await act(async () => view.unmount());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();

    render(detail());
    await advance(3000);
    expect(updatePhase).not.toHaveBeenCalled();
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(screen.getByDisplayValue("元の段階要約の追記")).toBeVisible();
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
    expect(updatePhase).not.toHaveBeenCalled();
    expect(persistedPhase.summaryOverride).toBe("外の段階要約");
    expect(screen.getByTestId(conflictTestId)).toBeVisible();
    expect(isDirty(phaseKey)).toBe(true);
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
        return attachNativeMutationMetadata(
          attachWrittenVersion({ ...persistedPhase }, persistedPhase.version),
          { maintenanceTransactionId: `phase-${persistedPhase.version}` },
        );
      });
    });
    const externalWrite = () => {
      persistedPhase = {
        ...persistedPhase,
        summaryOverride: "外の段階要約",
        version: 2,
      };
    };

    const phaseSummary = () =>
      screen.getByPlaceholderText(
        i18next.t("codex.detail.phaseSummaryPlaceholder"),
      );
    const keep = () =>
      act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
    const reloadBySwitching = async () => {
      await act(async () =>
        useTreeStore.setState({ activeSceneId: undefined }),
      );
      await act(async () => {
        usePhaseStore.setState({
          phasesByEntry: { [initial.id]: [persistedPhase] },
        });
        useTreeStore.setState({ activeSceneId: sceneId });
      });
    };
    function gate() {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { wait, open: () => act(async () => release()) };
    }

    function sharedConflict(phaseId = initialPhase.id) {
      act(() => {
        external().pushConflict({
          documentKey: { ...phaseKey, phaseId },
          sceneId: initial.id,
          domain: "codex",
          opType: "phase.update",
          entityId: phaseId,
        });
      });
    }

    function holdDraftRead() {
      const read = gate();
      readPhase.mockImplementationOnce(async () => {
        await read.wait;
        return persistedPhase;
      });
      return read;
    }

    it.each(["場面", "プレビュー", "言語", "一覧の読取り関数"])(
      "破棄の判定：%sが変わっても決着し、戻った欄からは新しい入力だけを送る",
      async (path) => {
        const lang = i18next.language;
        const read = holdDraftRead();
        render(detail());
        change(phaseSummary(), "捨てる概要");
        replaceRichText("捨てる本文");
        persistedPhase = { ...initialPhase, label: "外の変更", version: 2 };
        sharedConflict();
        await clickReload();
        expect(readPhase).toHaveBeenCalledOnce();
        await act(async () => {
          if (path === "場面")
            useTreeStore.setState({ activeSceneId: undefined });
          if (path === "プレビュー") {
            useCodexStore.getState().setPreviewPhase(initial.id, "__base__");
            expect(
              useCodexStore.getState().previewPhaseByEntry[initial.id],
            ).toBeFalsy();
          }
          if (path === "言語")
            await i18next.changeLanguage(lang === "en" ? "ja" : "en");
          if (path === "一覧の読取り関数")
            usePhaseStore.setState({
              loadPhasesForEntry: (id) => phaseState.loadPhasesForEntry(id),
            });
        });
        await read.open();
        await act(async () => {
          useTreeStore.setState({ activeSceneId: sceneId });
          useCodexStore.getState().setPreviewPhase(initial.id, null);
          if (path === "言語") await i18next.changeLanguage(lang);
        });
        await advance(3000);
        expect(external().conflicts).toEqual([]);
        expect(phaseSummary()).toHaveValue(initialPhase.summaryOverride);
        expect(richText().getText()).toBe("元の段階本文");
        expect(isDirty(phaseKey)).toBe(false);
        expect(updatePhase).not.toHaveBeenCalled();
        change(phaseSummary(), "新しい入力");
        await act(async () => flushAllAutoSaves());
        expect(persistedPhase.summaryOverride).toBe("新しい入力");
        expect(persistedPhase.label).toBe("外の変更");
      },
    );

    it.each(["閉じてから決着", "閉じ直してから決着", "追記", "失敗"])(
      "破棄の判定：下書きだけの帯を閉じ直す（%s）と両欄とも選び直すまで書かない",
      async (path) => {
        const view = render(detail());
        change(phaseSummary(), "残す概要");
        replaceRichText("残す本文");
        await bump(phaseKey);
        expect(external().conflicts[0].documentKey).toMatchObject({
          draftOnly: true,
        });
        const read = gate();
        readPhase.mockImplementationOnce(async () => {
          await read.wait;
          if (path === "失敗") throw new Error("失敗");
          return persistedPhase;
        });
        await clickReload();
        if (path === "追記") replaceRichText("追記した本文");
        if (path === "追記" || path === "失敗") await read.open();
        await act(async () => view.rerender(detail("research")));
        if (path === "閉じてから決着") await read.open();
        await act(async () => view.rerender(detail()));
        if (path === "閉じ直してから決着") await read.open();
        await advance(3000);
        await act(async () => flushAllAutoSaves().catch(() => {}));
        expect(persistedPhase).toEqual(initialPhase);
        expect(updatePhase).not.toHaveBeenCalled();
        await act(async () => {
          await expect(flushAllAutoSaves()).rejects.toThrow();
        });
        expect(phaseSummary()).toHaveValue("残す概要");
        expect(richText().getText()).toBe(
          path === "追記" ? "追記した本文" : "残す本文",
        );
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        expect(isDirty(phaseKey)).toBe(true);
        await clickReload();
        expect(isDirty(phaseKey)).toBe(false);
        await act(async () => flushAllAutoSaves());
        expect(persistedPhase).toEqual(initialPhase);
      },
    );

    it("破棄の判定：二度目の読取りを一度目の終了で再開せず、閉じても再選択できる", async () => {
      const first = holdDraftRead();
      const view = render(detail());
      change(phaseSummary(), "元の入力");
      await bump(phaseKey);
      await first.open();
      const older = holdDraftRead();
      await clickReload();
      const newer = holdDraftRead();
      await clickReload();
      await older.open();
      await act(async () => view.rerender(detail("research")));
      await act(async () => view.rerender(detail()));
      await newer.open();
      await advance(3000);
      expect(updatePhase).not.toHaveBeenCalled();
      expect(phaseSummary()).toHaveValue("元の入力");
      expect(isDirty(phaseKey)).toBe(true);
      await keep();
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.summaryOverride).toBe("元の入力");
    });

    it.each([
      { field: "概要", center: "none" },
      { field: "本文", center: "none" },
      { field: "概要", center: "mounted" },
    ] as const)(
      "再読み込みの一覧待ちに保持を選ぶと、$field が保存され開き直しても残る（中央: $center）",
      async ({ field, center }) => {
        const view = render(detail("details", center));
        const body = field === "本文";
        if (body) replaceRichText("手元の文");
        else change(phaseSummary(), "手元の文");
        const column = body ? "contentOverride" : "summaryOverride";
        const mine = body ? JSON.stringify(richText().getJSON()) : "手元の文";
        persistedPhase = {
          ...initialPhase,
          [column]: body ? doc("外の文") : "外の文",
          version: 2,
        };
        sharedConflict();
        const handoff = vi.fn(async () => {});
        const unregister = registerStandaloneKeepMine(phaseKey, handoff);
        try {
          readPhases.mockClear();
          const reload = holdNextPhaseRead();
          await clickReload();
          expect(reload.started).toHaveBeenCalledOnce();
          expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
          await keep();
          expect(readPhases).toHaveBeenCalledTimes(2);
          await reload.release();
          await advance(3000);

          const expectKept = () => {
            if (body) expect(richText().getText()).toBe("手元の文");
            else expect(phaseSummary()).toHaveValue("手元の文");
            expect(persistedPhase).toEqual({
              ...initialPhase,
              [column]: mine,
              version: 3,
            });
            expect(screen.queryByTestId(conflictTestId)).toBeNull();
            expect(isDirty(phaseKey)).toBe(false);
          };
          expectKept();
          expect(handoff).toHaveBeenCalledTimes(center === "mounted" ? 1 : 0);
          await act(async () => view.unmount());
          render(detail("details", center));
          await advance(3000);
          expectKept();
        } finally {
          unregister();
        }
      },
    );

    it("破棄の判定：二度目の読取りが先に失敗しても最初の成功で追記を捨てない", async () => {
      const first = holdDraftRead();
      render(detail());
      change(phaseSummary(), "元の入力");
      sharedConflict();
      await clickReload();
      change(phaseSummary(), "追記");
      readPhase.mockRejectedValueOnce(new Error("失敗"));
      await clickReload();
      await first.open();
      expect(phaseSummary()).toHaveValue("追記");
      expect(isDirty(phaseKey)).toBe(true);
      expect(updatePhase).not.toHaveBeenCalled();
      await keep();
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.summaryOverride).toBe("追記");
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("破棄の判定：読み始めに空だった欄の追記も予約を拒まれて閉じたら選び直す", async () => {
      const view = render(detail());
      const read = holdDraftRead();
      change(phaseSummary(), "概要");
      sharedConflict();
      await clickReload();
      const lease = acquireQuiescenceLease("window-close");
      try {
        replaceRichText("予約できなかった追記");
        await read.open();
        await act(async () => view.rerender(detail("research")));
      } finally {
        lease.release();
      }
      await act(async () => view.rerender(detail()));
      await advance(3000);
      expect(phaseSummary()).toHaveValue("概要");
      expect(richText().getText()).toBe("予約できなかった追記");
      expect(isDirty(phaseKey)).toBe(true);
      expect(updatePhase).not.toHaveBeenCalled();
      await keep();
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.contentOverride).toContain("予約できなかった追記");
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("破棄の判定：同じ文に打ち直していても、読取り後に選び直せる", async () => {
      const read = holdDraftRead();
      render(detail());
      change(phaseSummary(), "概要");
      sharedConflict();
      await clickReload();
      change(phaseSummary(), "別の文");
      change(phaseSummary(), "概要");
      await read.open();
      expect(phaseSummary()).toHaveValue("概要");
      expect(isDirty(phaseKey)).toBe(true);
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      await keep();
      await advance(1000);
      expect(persistedPhase.summaryOverride).toBe("概要");
    });

    it.each(["成功", "失敗"])(
      "再読み込みを選んだ後に版拒否が届いても再送・待機中の本文を止める（再読み込み%s）",
      async (outcome) => {
        const arrival = gate();
        const write = vi.mocked(updatePhase).getMockImplementation()!;
        vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
          await arrival.wait;
          return write(...args);
        });
        render(detail());
        change(phaseSummary(), "手元の概要");
        replaceRichText("手元の本文");
        await advance(2000);
        expect(updatePhase).toHaveBeenCalledOnce();
        persistedPhase = { ...initialPhase, label: "外の変更", version: 2 };
        sharedConflict();
        await clickReload();
        if (outcome === "失敗") {
          readPhases.mockRejectedValueOnce(new Error("一覧失敗"));
        }
        await arrival.open();
        await advance(3000);
        expect(updatePhase).toHaveBeenCalledOnce();
        expect(persistedPhase).toEqual({
          ...initialPhase,
          label: "外の変更",
          version: 2,
        });
        if (outcome === "失敗") {
          expect(phaseSummary()).toHaveValue("手元の概要");
          expect(richText().getText()).toBe("手元の本文");
          expect(isDirty(phaseKey)).toBe(true);
          expect(screen.getByTestId(conflictTestId)).toBeVisible();
          await keep();
          await act(async () => flushAllAutoSaves());
          expect(persistedPhase.summaryOverride).toBe("手元の概要");
          expect(persistedPhase.contentOverride).toContain("手元の本文");
          expect(persistedPhase.label).toBe("外の変更");
        } else {
          expect(phaseSummary()).toHaveValue(initialPhase.summaryOverride);
          expect(richText().getText()).toBe("元の段階本文");
        }
        expect(isDirty(phaseKey)).toBe(false);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
      },
    );

    it("再読み込みを選んだ時に照合中の概要は送らず、失敗後に閉じても預け直せる", async () => {
      const view = render(detail());
      const read = holdDraftRead();
      change(phaseSummary(), "残す概要");
      await advance(1000);
      expect(readPhase).toHaveBeenCalledOnce();
      sharedConflict();
      await clickReload();
      readPhase.mockRejectedValueOnce(new Error("読取り失敗"));
      await read.open();
      expect(updatePhase).not.toHaveBeenCalled();
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      await act(async () => view.rerender(detail("research")));
      expect(heldDrafts.at(-1)!.status()).toBe("unsaved");
      expect(heldDrafts.at(-1)!.read().value).toBe("残す概要");
      await act(async () => view.rerender(detail()));
      expect(phaseSummary()).toHaveValue("残す概要");
      await keep();
      await advance(1000);
      expect(persistedPhase.summaryOverride).toBe("残す概要");
      expect(isDirty(phaseKey)).toBe(false);
    });

    it.each(["本文", "概要"])(
      "直列待ちで取り消した%sは先行する欄が競合して再読み込みを選んでも送らない",
      async (field) => {
        render(detail());
        const read = holdDraftRead();
        if (field === "本文") {
          change(phaseSummary(), "先行する概要");
          replaceRichText("取り消す本文");
          await advance(2000);
          replaceRichText("元の段階本文");
          externalWrite();
        } else {
          replaceRichText("先行する本文");
          await advance(2000);
          change(phaseSummary(), "取り消す概要");
          await advance(1000);
          change(phaseSummary(), initialPhase.summaryOverride!);
          persistedPhase = {
            ...initialPhase,
            version: 2,
            contentOverride: doc("外の本文"),
          };
        }
        expect(readPhase).toHaveBeenCalledOnce();
        const outside = persistedPhase;
        await read.open();
        await advance(3000);
        expect(isDirty(phaseKey)).toBe(true);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        await clickReload();
        expect(persistedPhase).toEqual(outside);
        expect(updatePhase).not.toHaveBeenCalled();
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(isDirty(phaseKey)).toBe(false);
      },
    );

    it.each(["自動保存", "明示 flush", "閉じる", "預け戻し"])(
      "直列待ちで打ち直した本文は最後の入力だけが保存される（%s）",
      async (path) => {
        const view = render(detail());
        const read = holdDraftRead();
        change(phaseSummary(), "先行する概要");
        replaceRichText("取り消す本文");
        await advance(2000);
        expect(readPhase).toHaveBeenCalledOnce();
        replaceRichText("最後の入力");
        expect(isDirty(phaseKey)).toBe(true);
        if (path === "閉じる" || path === "預け戻し") {
          await act(async () => view.rerender(detail("research")));
          expect(heldDrafts.at(-1)!.read().value).toContain("最後の入力");
        }
        if (path === "預け戻し") {
          const write = vi.mocked(updatePhase).getMockImplementation()!;
          vi.mocked(updatePhase)
            .mockImplementationOnce(write)
            .mockRejectedValueOnce(new Error("保存失敗"));
        }
        const flush = path === "明示 flush" ? flushAllAutoSaves() : undefined;
        await read.open();
        if (path === "自動保存") {
          expect(persistedPhase.contentOverride).toBe(
            initialPhase.contentOverride,
          );
          expect(isDirty(phaseKey)).toBe(true);
          await advance(2000);
        } else if (path === "預け戻し") {
          expect(heldDrafts.at(-1)!.status()).toBe("unsaved");
          expect(isDirty(phaseKey)).toBe(true);
          await act(async () => view.rerender(detail()));
        }
        await flush;
        const bodies = vi
          .mocked(updatePhase)
          .mock.calls.flatMap(([, data]) => data.contentOverride ?? []);
        expect(bodies).toHaveLength(path === "預け戻し" ? 2 : 1);
        for (const body of bodies) expect(body).toContain("最後の入力");
        expect(persistedPhase.contentOverride).toContain("最後の入力");
        expect(persistedPhase.summaryOverride).toBe("先行する概要");
        expect(isDirty(phaseKey)).toBe(false);
      },
    );

    it("直列待ちで打ち直す前と同じ文になっても、新しい予約の時刻までは送らない", async () => {
      render(detail());
      const read = holdDraftRead();
      change(phaseSummary(), "先行する概要");
      replaceRichText("本文");
      await advance(2000);
      replaceRichText("別の本文");
      replaceRichText("本文");
      await read.open();
      expect(updatePhase).toHaveBeenCalledOnce();
      expect(isDirty(phaseKey)).toBe(true);
      await advance(2000);
      expect(persistedPhase.contentOverride).toContain("本文");
      expect(updatePhase).toHaveBeenCalledTimes(2);
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("直列待ちで打ち直しの予約が拒まれたら、未保存を残し次の flush で保存する", async () => {
      render(detail());
      const read = holdDraftRead();
      replaceRichText("先行する本文");
      await advance(2000);
      change(phaseSummary(), "取り消す概要");
      await advance(1000);
      const lease = acquireQuiescenceLease("window-close");
      try {
        change(phaseSummary(), "最後の概要");
        await read.open();
        expect(persistedPhase.summaryOverride).toBe(
          initialPhase.summaryOverride,
        );
        expect(isDirty(phaseKey)).toBe(true);
        expect(phaseSummary()).toHaveValue("最後の概要");
      } finally {
        lease.release();
      }
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.summaryOverride).toBe("最後の概要");
      expect(isDirty(phaseKey)).toBe(false);
    });

    function saveFields() {
      persistedPhase = { ...persistedPhase, version: 2 };
      act(() => {
        announcePersistedBinding(
          phaseKey,
          createEditorInstanceId("fields"),
          { ...phaseKey, loadedVersion: 2 },
          undefined,
          undefined,
          1,
          1,
        );
      });
    }

    it.each(["summaryOverride", "contentOverride"] as const)(
      "%s の照合中に独自項目が保存されたら、応答の版 2 で保存する",
      async (column) => {
        const read = gate();
        readPhase.mockImplementationOnce(async () => {
          await read.wait;
          return persistedPhase;
        });
        render(detail());
        if (column === "summaryOverride") change(phaseSummary(), "手元の文");
        else replaceRichText("手元の文");
        await reloadBySwitching();
        await advance(2000);
        expect(readPhase).toHaveBeenCalledOnce();
        saveFields();
        await read.open();

        expect(persistedPhase[column]).toContain("手元の文");
        expect(vi.mocked(updatePhase).mock.calls[0][2].baseVersion).toBe(2);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(isDirty(phaseKey)).toBe(false);
      },
    );

    it("非表示中の独自項目の保存後、先行概要が失敗しても待機中の本文を書ける", async () => {
      const writing = gate();
      vi.mocked(updatePhase).mockImplementationOnce(async () => {
        await writing.wait;
        throw new Error("概要の保存失敗");
      });
      render(detail());
      change(phaseSummary(), "手元の概要");
      replaceRichText("手元の本文");
      await advance(2000);
      expect(updatePhase).toHaveBeenCalledOnce();
      await act(async () =>
        useTreeStore.setState({ activeSceneId: undefined }),
      );
      saveFields();
      await reloadBySwitching();
      await writing.open();

      expect(persistedPhase.contentOverride).toContain("手元の本文");
      expect(vi.mocked(updatePhase).mock.calls[1][2].baseVersion).toBe(2);
      expect(phaseSummary()).toHaveValue("手元の概要");
      expect(isDirty(phaseKey)).toBe(true);
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
    });

    it("閉じた欄の遅い概要保存は、開き直した欄から黙って上書きしない", async () => {
      const writing = gate();
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        await writing.wait;
        return write(...args);
      });
      const view = render(detail());
      change(phaseSummary(), "閉じる前の概要");
      await act(async () => view.rerender(detail("research")));
      expect(updatePhase).toHaveBeenCalledOnce();
      await act(async () => view.rerender(detail()));
      change(phaseSummary(), "開き直した後の概要");
      await writing.open();
      await advance(1000);

      expect(persistedPhase.summaryOverride).toBe("閉じる前の概要");
      expect(phaseSummary()).toHaveValue("開き直した後の概要");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(isDirty(phaseKey)).toBe(true);
    });

    it("外も同じ B を選んだ保持は、閉じる時の失敗後も B と照合する", async () => {
      const view = render(detail());
      change(phaseSummary(), "B");
      persistedPhase = { ...persistedPhase, summaryOverride: "B", version: 2 };
      await advance(1000);
      await keep();
      vi.mocked(updatePhase).mockRejectedValueOnce(new Error("保存失敗"));
      await act(async () => view.rerender(detail("research")));
      expect(persistedPhase.version).toBe(2);
      await act(async () => view.rerender(detail()));
      expect(persistedPhase).toMatchObject({
        version: 3,
        summaryOverride: "B",
      });
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(isDirty(phaseKey)).toBe(false);
    });

    it.each([
      ["成功", null],
      ["再競合", "phase.editConflict"],
      ["値違い", "phase.editConflict"],
      ["読取り失敗", "autoSave.failed"],
      ["一覧失敗", "phase.updateFailed"],
      ["書込み失敗", "phase.updateFailed"],
    ] as const)(
      "版拒否の後は一度だけ読み直し、最終結果だけを通知する（%s）",
      async (outcome, message) => {
        const write = vi.mocked(updatePhase).getMockImplementation()!;
        vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
          persistedPhase = { ...persistedPhase, version: 2, label: "外の変更" };
          if (outcome === "読取り失敗") {
            readPhase.mockRejectedValueOnce(new Error("再読失敗"));
          } else if (outcome === "値違い") {
            externalWrite();
          } else if (outcome === "一覧失敗") {
            readPhases.mockRejectedValueOnce(new Error("一覧失敗"));
          } else if (outcome === "書込み失敗") {
            vi.mocked(updatePhase).mockRejectedValueOnce(
              new Error("書込み失敗"),
            );
          } else if (outcome === "再競合") {
            vi.mocked(updatePhase).mockImplementationOnce(async (...retry) => {
              persistedPhase = { ...persistedPhase, version: 3 };
              return write(...retry);
            });
          }
          return write(...args);
        });
        render(detail());
        change(phaseSummary(), "手元の概要");
        const from = paneMockState.toasts.length;
        await advance(1000);

        expect(readPhase).toHaveBeenCalledTimes(2);
        expect(
          vi.mocked(updatePhase).mock.calls.map((c) => c[2].baseVersion),
        ).toEqual(
          ["読取り失敗", "値違い", "一覧失敗"].includes(outcome) ? [1] : [1, 2],
        );
        expect(persistedPhase.label).toBe("外の変更");
        expect(persistedPhase.summaryOverride).toBe(
          outcome === "成功"
            ? "手元の概要"
            : outcome === "値違い"
              ? "外の段階要約"
              : initialPhase.summaryOverride,
        );
        expect(phaseSummary()).toHaveValue("手元の概要");
        expect(isDirty(phaseKey)).toBe(outcome !== "成功");
        expect(Boolean(screen.queryByTestId(conflictTestId))).toBe(
          outcome === "再競合" || outcome === "値違い",
        );
        expect(paneMockState.toasts.slice(from)).toEqual(
          message ? [i18next.t(message, { reason: "再読失敗" })] : [],
        );
      },
    );

    it("本文の保持後に閉じる時の失敗を挟んでも、保存中の追記は書けた本文から続ける", async () => {
      const view = render(detail());
      replaceRichText("手元の本文");
      persistedPhase = {
        ...initialPhase,
        version: 2,
        contentOverride: doc("外の本文"),
      };
      await advance(2000);
      expect(updatePhase).not.toHaveBeenCalled();
      await keep();
      vi.mocked(updatePhase).mockRejectedValueOnce(new Error("保存失敗"));
      await act(async () => view.rerender(detail("research")));
      const reply = gate();
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        const saved = await write(...args);
        await reply.wait;
        return saved;
      });
      await act(async () => view.rerender(detail()));
      expect(persistedPhase.contentOverride).toContain("手元の本文");
      replaceRichText("手元の本文に追記");
      await reply.open();
      await advance(2000);
      expect(persistedPhase.contentOverride).toContain("手元の本文に追記");
      expect(persistedPhase.version).toBe(4);
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("本文が既に下書きと同じなら、その行の版で保存できる", async () => {
      render(detail());
      replaceRichText("手元の本文");
      const contentOverride = JSON.stringify(richText().getJSON());
      persistedPhase = { ...initialPhase, version: 2, contentOverride };
      await advance(2000);
      expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
        initialPhase.id,
        { contentOverride },
        { baseVersion: 2 },
      );
      expect(isDirty(phaseKey)).toBe(false);
    });

    it.each(["A→B→A", "同じ ID で再作成"])(
      "受け入れた制限（問287-2）：%s でも同じ生値ならその版で保存する",
      async (sequence) => {
        render(detail());
        change(phaseSummary(), "手元の概要");
        let createdAt = initialPhase.createdAt;
        if (sequence === "A→B→A") {
          externalWrite();
        } else {
          readPhases.mockResolvedValueOnce([]);
          await act(async () => phaseState.loadPhasesForEntry(initial.id));
          expect(usePhaseStore.getState().phasesByEntry[initial.id]).toEqual(
            [],
          );
          createdAt = "2026-02-01T00:00:00.000Z";
        }
        persistedPhase = { ...initialPhase, createdAt, version: 3 };
        await advance(1000);
        expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
          initialPhase.id,
          { summaryOverride: "手元の概要" },
          { baseVersion: 3 },
        );
        expect(persistedPhase).toMatchObject({
          createdAt,
          summaryOverride: "手元の概要",
          version: 4,
        });
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(isDirty(phaseKey)).toBe(false);
      },
    );

    it("概要の表示文が同じでも書き手だけ変わった文書を上書きしない", async () => {
      const marked = (source: string) => {
        const value = JSON.parse(doc("同じ表示"));
        value.content[0].content[0].marks = [
          { type: "authorship", attrs: { source } },
        ];
        return JSON.stringify(value);
      };
      persistedPhase = { ...persistedPhase, summaryOverride: marked("human") };
      usePhaseStore.setState({
        phasesByEntry: { [initial.id]: [persistedPhase] },
      });
      render(detail());
      expect(phaseSummary()).toHaveValue("同じ表示");
      change(phaseSummary(), "手元の概要");
      persistedPhase = {
        ...persistedPhase,
        summaryOverride: marked("ai"),
        version: 2,
      };
      await advance(1000);
      expect(updatePhase).not.toHaveBeenCalled();
      expect(persistedPhase.summaryOverride).toBe(marked("ai"));
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    });

    it("一覧にない別窓の概要を、本文の保存後の Undo で巻き戻さない", async () => {
      render(detail());
      change(phaseSummary(), "一つ前の概要");
      await advance(1000);
      replaceRichText("手元の本文");
      persistedPhase = {
        ...persistedPhase,
        summaryOverride: "別窓の概要",
        version: 3,
      };
      await advance(2000);
      expect(persistedPhase.version).toBe(4);
      expect(persistedPhase.contentOverride).toContain("手元の本文");
      expect(persistedPhase.summaryOverride).toBe("別窓の概要");
      await act(async () => useGlobalHistoryStore.getState().undo());
      expect(persistedPhase.contentOverride).toBe(initialPhase.contentOverride);
      await act(async () => useGlobalHistoryStore.getState().undo());
      expect(persistedPhase.summaryOverride).toBe("別窓の概要");
      expect(persistedPhase.version).toBe(5);
    });

    it("履歴の元になる古い一覧を更新できなければ、下書きは通知だけで残す", async () => {
      render(detail());
      change(phaseSummary(), "手元の概要");
      persistedPhase = {
        ...persistedPhase,
        contentOverride: doc("外の本文"),
        version: 2,
      };
      readPhases.mockRejectedValue(new Error("一覧失敗"));
      const from = paneMockState.toasts.length;
      await advance(1000);
      expect(updatePhase).not.toHaveBeenCalled();
      expect(paneMockState.toasts.slice(from)).toEqual([
        i18next.t("phase.updateFailed"),
      ]);
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(phaseSummary()).toHaveValue("手元の概要");
      expect(isDirty(phaseKey)).toBe(true);
      readPhases.mockResolvedValue([persistedPhase]);
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase).toMatchObject({
        summaryOverride: "手元の概要",
        contentOverride: doc("外の本文"),
        version: 3,
      });
    });

    it("閉じた欄でも履歴用の一覧失敗は更新失敗を一度だけ知らせ、開き直して保存できる", async () => {
      const view = render(detail());
      change(phaseSummary(), "手元の概要");
      await advance(0);
      persistedPhase = {
        ...initialPhase,
        version: 2,
        contentOverride: doc("外の本文"),
      };
      readPhases.mockRejectedValue(new Error("一覧失敗"));
      const from = paneMockState.toasts.length;
      await act(async () => view.rerender(detail("research")));
      expect(updatePhase).not.toHaveBeenCalled();
      expect(heldDrafts.at(-1)!.status()).toBe("unsaved");
      expect(heldDrafts.at(-1)!.read().value).toBe("手元の概要");
      expect(isDirty(phaseKey)).toBe(true);
      expect(external().conflicts).toEqual([]);
      expect(paneMockState.toasts.slice(from)).toEqual([
        i18next.t("phase.updateFailed"),
      ]);
      readPhases.mockResolvedValue([persistedPhase]);
      await act(async () => view.rerender(detail()));
      expect(persistedPhase).toMatchObject({
        summaryOverride: "手元の概要",
        contentOverride: doc("外の本文"),
        version: 3,
      });
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("概要の Undo・Redo で読み直した後も、表示した文から保存できる", async () => {
      render(detail());
      change(phaseSummary(), "先の概要");
      await advance(1000);
      await act(async () => useGlobalHistoryStore.getState().undo());
      expect(phaseSummary()).toHaveValue(initialPhase.summaryOverride);
      await act(async () => useGlobalHistoryStore.getState().redo());
      expect(phaseSummary()).toHaveValue("先の概要");
      change(phaseSummary(), "次の概要");
      await advance(1000);
      expect(persistedPhase).toMatchObject({
        version: 5,
        summaryOverride: "次の概要",
      });
      expect(isDirty(phaseKey)).toBe(false);
    });

    async function twoPhases() {
      const nextScene = "scene-2";
      let second: CodexEntryPhase = {
        ...initialPhase,
        id: "phase-2",
        anchorNodeId: nextScene,
      };
      const select = (activeSceneId: string) =>
        act(async () => {
          usePhaseStore.setState({
            phasesByEntry: { [initial.id]: [persistedPhase, second] },
          });
          useTreeStore.setState({ activeSceneId });
        });
      usePhaseStore.setState({
        sceneTimeIndex: buildSceneTimeIndex([
          sceneNode(sceneId, "a0"),
          sceneNode(nextScene, "a1"),
        ]),
      });
      readPhases.mockImplementation(async () => [persistedPhase, second]);
      const read = gate();
      readPhase.mockImplementation(async (id) =>
        id === second.id ? second : persistedPhase,
      );
      readPhase.mockImplementationOnce(async () => {
        await read.wait;
        return persistedPhase;
      });
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementation(async (id, data, opts) => {
        if (id !== second.id) return write(id, data, opts);
        if (opts.baseVersion !== second.version) {
          throw new PhaseVersionConflictError(id);
        }
        second = { ...second, ...data, version: second.version + 1 };
        return second;
      });
      await select(sceneId);
      return {
        select,
        read,
        nextScene,
        get second() {
          return second;
        },
        set second(row: CodexEntryPhase) {
          second = row;
        },
      };
    }

    describe.each(["概要", "本文"])("%sの巡回予約", (field) => {
      const edit = (value: string) =>
        field === "概要"
          ? change(phaseSummary(), value)
          : replaceRichText(value);
      const delay = field === "概要" ? 1000 : 2000;
      const column = field === "概要" ? "summaryOverride" : "contentOverride";
      it.each(["再読み込み失敗", "打ち直し", "予約拒否", "破棄後に新規入力"])(
        "巡回予約：A の照合中に B で%sなら古い巡回では B を送らない",
        async (path) => {
          const phases = await twoPhases();
          const key = { ...phaseKey, phaseId: phases.second.id };
          render(detail());
          edit("A の入力");
          await phases.select(phases.nextScene);
          edit("B の入力");
          await advance(delay);
          expect(readPhase).toHaveBeenCalledExactlyOnceWith(initialPhase.id);
          const fail = path === "再読み込み失敗";
          if (fail || path === "破棄後に新規入力") {
            sharedConflict(key.phaseId);
            if (fail) readPhase.mockRejectedValueOnce(new Error("読取り失敗"));
            await clickReload();
          }
          const lease =
            path === "予約拒否" ? acquireQuiescenceLease("window-close") : null;
          try {
            if (!fail) edit("B の最後の文");
            await phases.read.open();
            expect(persistedPhase[column]).toContain("A の入力");
            expect(phases.second[column]).toBe(initialPhase[column]);
            expect(updatePhase).toHaveBeenCalledOnce();
            expect(isDirty(key)).toBe(true);
          } finally {
            lease?.release();
          }
          if (fail) {
            await advance(3000);
            expect(screen.getByTestId(conflictTestId)).toBeVisible();
            expect(updatePhase).toHaveBeenCalledOnce();
            await keep();
          }
          if (lease) await act(async () => flushAllAutoSaves());
          else await advance(delay);
          expect(phases.second[column]).toContain(
            fail ? "B の入力" : "B の最後の文",
          );
          expect(isDirty(key)).toBe(false);
        },
      );
    });

    it("破棄の判定：開始時は非表示、決着時に表示した Phase の値と土台だけを読み直す", async () => {
      const phases = await twoPhases();
      render(detail());
      change(phaseSummary(), "捨てる A");
      await phases.select(phases.nextScene);
      change(phaseSummary(), "残す B");
      externalWrite();
      sharedConflict();
      await clickReload();
      await phases.select(sceneId);
      expect(phaseSummary()).toHaveValue("捨てる A");
      await phases.read.open();
      expect(phaseSummary()).toHaveValue("外の段階要約");
      expect(isDirty(phaseKey)).toBe(false);
      expect(isDirty({ ...phaseKey, phaseId: phases.second.id })).toBe(true);
      change(phaseSummary(), "読み直した後の A");
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.summaryOverride).toBe("読み直した後の A");
      expect(phases.second.summaryOverride).toBe("残す B");
      expect(external().conflicts).toEqual([]);
    });

    it("破棄の判定：下書きの読取り中に別 Phase の共有の帯が先頭に来ても追記を残す", async () => {
      const phases = await twoPhases();
      render(detail());
      change(phaseSummary(), "A の概要");
      await bump(phaseKey);
      await phases.read.open();
      const read = holdDraftRead();
      await clickReload();
      change(phaseSummary(), "A の追記");
      await phases.select(phases.nextScene);
      sharedConflict(phases.second.id);
      await read.open();
      await clickReload();
      await advance(3000);
      expect(isDirty(phaseKey)).toBe(true);
      expect(persistedPhase).toEqual(initialPhase);
      await phases.select(sceneId);
      expect(phaseSummary()).toHaveValue("A の追記");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      await keep();
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.summaryOverride).toBe("A の追記");
    });

    it("破棄の判定：別 Phase の共有の帯と入力が先頭でも元の Phase だけ片付ける", async () => {
      const phases = await twoPhases();
      render(detail());
      change(phaseSummary(), "捨てる A");
      sharedConflict();
      await clickReload();
      await phases.select(phases.nextScene);
      change(phaseSummary(), "残す B");
      sharedConflict(phases.second.id);
      const next = external().conflicts.at(-1);
      await phases.read.open();
      expect(external().conflicts).toEqual([next]);
      expect(isDirty(phaseKey)).toBe(false);
      expect(phaseSummary()).toHaveValue("残す B");
      expect(isDirty({ ...phaseKey, phaseId: phases.second.id })).toBe(true);
      await keep();
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase).toEqual(initialPhase);
      expect(phases.second.summaryOverride).toBe("残す B");
    });

    it("A の概要の照合中に B を追記して版 2 を採り直しても、巡回前の本文で上書きしない", async () => {
      const phases = await twoPhases();
      const { select, read, nextScene } = phases;
      render(detail());
      change(phaseSummary(), "A の概要");
      await select(nextScene);
      await select(sceneId);
      replaceRichText("A の本文");
      await select(nextScene);
      replaceRichText("B の本文");
      await advance(1000);
      expect(readPhase).toHaveBeenCalledExactlyOnceWith(initialPhase.id);
      phases.second = {
        ...phases.second,
        contentOverride: doc("外の本文"),
        version: 2,
      };
      await advance(1000);
      replaceRichText("B の本文に追記");
      await select(sceneId);
      await select(nextScene);
      await read.open();

      expect(persistedPhase.contentOverride).toContain("A の本文");
      expect(phases.second.contentOverride).toBe(doc("外の本文"));
      expect(vi.mocked(updatePhase).mock.calls.map(([id]) => id)).toEqual([
        initialPhase.id,
        initialPhase.id,
      ]);
      expect(richText().getText()).toBe("B の本文に追記");
      const key = { ...phaseKey, phaseId: phases.second.id };
      expect(isDirty(key)).toBe(true);
      // 古い巡回ではなく、追記の予約が届いた時に B の照合で止まる。
      expect(readPhase).not.toHaveBeenCalledWith(phases.second.id);
      await advance(2000);
      expect(readPhase).toHaveBeenCalledWith(phases.second.id);
      expect(updatePhase).toHaveBeenCalledTimes(2);
      expect(phases.second.contentOverride).toBe(doc("外の本文"));
      expect(richText().getText()).toBe("B の本文に追記");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(isDirty(key)).toBe(true);
    });

    it.each([true, false])(
      "概要の通常失敗を待つ本文は、前版が一致した本文なしの保存だけ引き継ぐ（本文なし: %s）",
      async (bodyless) => {
        const writing = gate();
        vi.mocked(updatePhase).mockImplementationOnce(async () => {
          await writing.wait;
          throw new Error("概要の保存失敗");
        });
        render(detail());
        change(phaseSummary(), "手元の概要");
        replaceRichText("手元の本文");
        await advance(2000);
        expect(updatePhase).toHaveBeenCalledOnce();
        const contentOverride = bodyless
          ? initialPhase.contentOverride
          : doc("外の本文");
        persistedPhase = { ...persistedPhase, contentOverride, version: 2 };
        act(() => {
          announcePersistedBinding(
            phaseKey,
            createEditorInstanceId("peer"),
            { ...phaseKey, loadedVersion: 2 },
            undefined,
            undefined,
            bodyless ? 1 : undefined,
            1,
          );
        });
        await writing.open();

        expect(
          vi.mocked(updatePhase).mock.calls.map((c) => c[2].baseVersion),
        ).toEqual(bodyless ? [1, 2] : [1]);
        expect(Boolean(screen.queryByTestId(conflictTestId))).toBe(!bodyless);
        expect(persistedPhase.contentOverride).toContain(
          bodyless ? "手元の本文" : "外の本文",
        );
        expect(phaseSummary()).toHaveValue("手元の概要");
        expect(isDirty(phaseKey)).toBe(true);
      },
    );

    it("概要の照合待ちに並んだ本文は、その後採り直した版 2 で外の本文を書き換えない", async () => {
      const read = gate();
      readPhase.mockImplementationOnce(async () => {
        await read.wait;
        return persistedPhase;
      });
      render(detail());
      change(phaseSummary(), "手元の要約");
      await reloadBySwitching();
      replaceRichText("手元の本文");
      await advance(1000);
      expect(readPhase).toHaveBeenCalledOnce();
      persistedPhase = {
        ...persistedPhase,
        contentOverride: doc("外の本文"),
        version: 2,
      };
      await advance(1000);
      await reloadBySwitching();
      await read.open();

      expect(persistedPhase.contentOverride).toBe(doc("外の本文"));
      expect(richText().getText()).toBe("手元の本文");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(isDirty(phaseKey)).toBe(true);
    });

    it("先行する概要が競合しても、既に並んだ本文は値が同じなら照合した版で書く", async () => {
      const read = gate();
      readPhase.mockImplementationOnce(async () => {
        await read.wait;
        return persistedPhase;
      });
      render(detail());
      change(phaseSummary(), "手元の要約");
      await reloadBySwitching();
      replaceRichText("手元の本文");
      await advance(1000);
      externalWrite();
      await advance(1000);
      await reloadBySwitching();
      await read.open();

      expect(persistedPhase.contentOverride).toContain("手元の本文");
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");
      expect(persistedPhase.version).toBe(3);
      expect(phaseSummary()).toHaveValue("手元の要約");
      expect(isDirty(phaseKey)).toBe(true);
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    });

    it("本文の照合中に版を採り直しても、照合を開始した版でしか書かない", async () => {
      const read = gate();
      readPhase.mockImplementationOnce(async () => {
        const row = persistedPhase;
        await read.wait;
        return row;
      });
      render(detail());
      replaceRichText("手元の本文");
      await reloadBySwitching();
      await advance(2000);
      expect(readPhase).toHaveBeenCalledOnce();
      persistedPhase = {
        ...persistedPhase,
        contentOverride: doc("外の本文"),
        version: 2,
      };
      await reloadBySwitching();
      await read.open();

      expect(vi.mocked(updatePhase).mock.calls[0]?.[2].baseVersion).toBe(1);
      expect(persistedPhase.contentOverride).toBe(doc("外の本文"));
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    });

    it("概要が先に書けたら、待機中の本文をその次の版で照合して書く", async () => {
      const read = gate();
      readPhase.mockImplementationOnce(async () => {
        await read.wait;
        return persistedPhase;
      });
      render(detail());
      change(phaseSummary(), "手元の要約");
      replaceRichText("手元の本文");
      await reloadBySwitching();
      await advance(2000);
      expect(readPhase).toHaveBeenCalledOnce();
      expect(updatePhase).not.toHaveBeenCalled();
      await read.open();

      expect(readPhase).toHaveBeenCalledTimes(2);
      expect(
        vi.mocked(updatePhase).mock.calls.map((call) => call[2].baseVersion),
      ).toEqual([1, 2]);
      expect(persistedPhase.summaryOverride).toBe("手元の要約");
      expect(persistedPhase.contentOverride).toContain("手元の本文");
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("本文だけの下書きは、切替前と本文が同じ行なら従来どおり保存できる", async () => {
      render(detail());
      replaceRichText("手元の本文");
      externalWrite();
      await reloadBySwitching();
      await advance(2000);

      expect(persistedPhase.contentOverride).toContain("手元の本文");
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");
      expect(persistedPhase.version).toBe(3);
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("概要が本文の後ろで待つ間に版 2 を開き直しても、版 1 の入力で上書きしない", async () => {
      const body = gate();
      vi.mocked(updatePhase).mockImplementationOnce(async () => {
        await body.wait;
        throw new Error("本文の保存失敗");
      });
      render(detail());
      replaceRichText("先行する本文");
      await advance(2000);
      expect(updatePhase).toHaveBeenCalledOnce();
      change(phaseSummary(), "手元の要約");
      // 基点ではここで版 1 の値を照合し、本文の後ろに並ぶ。
      await reloadBySwitching();
      await advance(1000);
      expect(updatePhase).toHaveBeenCalledOnce();
      externalWrite();
      await reloadBySwitching();
      await body.open();

      expect(persistedPhase.summaryOverride).toBe("外の段階要約");
      expect(phaseSummary()).toHaveValue("手元の要約");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(isDirty(phaseKey)).toBe(true);
    });

    it("先行する本文が書けたら、待機中に変えた概要は最後の入力だけを次の版で書く", async () => {
      const body = gate();
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        await body.wait;
        return write(...args);
      });
      render(detail());
      replaceRichText("先行する本文");
      await advance(2000);
      expect(readPhase).toHaveBeenCalledExactlyOnceWith(initialPhase.id);
      readPhase.mockClear();
      change(phaseSummary(), " 先の入力 ");
      await reloadBySwitching();
      await advance(1000);
      change(phaseSummary(), " 続き ");
      expect(readPhase).not.toHaveBeenCalled();
      await body.open();
      expect(readPhase).not.toHaveBeenCalled();
      expect(persistedPhase.summaryOverride).toBe(initialPhase.summaryOverride);
      expect(phaseSummary()).toHaveValue(" 続き ");
      expect(isDirty(phaseKey)).toBe(true);
      await advance(1000);
      expect(readPhase).toHaveBeenCalledExactlyOnceWith(initialPhase.id);
      expect(persistedPhase.summaryOverride).toBe(" 続き ");
      expect(persistedPhase.contentOverride).toContain("先行する本文");
      expect(
        vi.mocked(updatePhase).mock.calls.map((call) => call[2].baseVersion),
      ).toEqual([1, 2]);
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("照合の応答が届く間に版を採り直しても、送るのは照合した版 1", async () => {
      const read = gate();
      readPhase.mockImplementationOnce(async () => {
        const row = persistedPhase;
        await read.wait;
        return row;
      });
      render(detail());
      change(phaseSummary(), "手元の要約");
      await reloadBySwitching();
      await advance(1000);
      expect(readPhase).toHaveBeenCalledWith(initialPhase.id);
      externalWrite();
      await reloadBySwitching();
      await read.open();

      expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
        initialPhase.id,
        { summaryOverride: "手元の要約" },
        { baseVersion: 1 },
      );
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    });

    it("通常の再読込後も、概要の生値が同じなら保存直前の版で書く", async () => {
      render(detail());
      change(phaseSummary(), "入力");
      persistedPhase = { ...persistedPhase, label: "別の名前", version: 2 };
      await reloadBySwitching();
      change(phaseSummary(), "入力の続き");
      await advance(1000);

      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(isDirty(phaseKey)).toBe(false);
      expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
        initialPhase.id,
        { summaryOverride: "入力の続き" },
        { baseVersion: 2 },
      );
      expect(persistedPhase).toMatchObject({
        label: "別の名前",
        version: 3,
        summaryOverride: "入力の続き",
      });
    });

    it("保存失敗で閉じた継承の下書きは、外が同じ明示空に変えても競合する", async () => {
      persistedPhase = { ...initialPhase, summaryOverride: null };
      usePhaseStore.setState({
        phasesByEntry: { [initial.id]: [persistedPhase] },
      });
      const view = render(detail());
      expect(phaseSummary()).toHaveValue(initial.summary);
      change(phaseSummary(), "");
      vi.mocked(updatePhase).mockRejectedValueOnce(new Error("保存失敗"));
      await act(async () => view.rerender(detail("research")));
      expect(heldDrafts.at(-1)?.read()).toMatchObject({
        base: null,
        value: "",
      });
      persistedPhase = { ...persistedPhase, summaryOverride: "", version: 2 };
      usePhaseStore.setState({
        phasesByEntry: { [initial.id]: [persistedPhase] },
      });
      await act(async () => view.rerender(detail()));

      expect(updatePhase).toHaveBeenCalledOnce();
      expect(persistedPhase.version).toBe(2);
      expect(phaseSummary()).toHaveValue("");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    });

    it("預け戻しでも、概要が同じなら新しい行を照合して保存する", async () => {
      const view = render(detail());
      change(phaseSummary(), "預けた入力");
      vi.mocked(updatePhase).mockRejectedValueOnce(new Error("保存失敗"));
      await act(async () => view.rerender(detail("research")));
      persistedPhase = { ...persistedPhase, label: "外の変更", version: 2 };
      usePhaseStore.setState({
        phasesByEntry: { [initial.id]: [persistedPhase] },
      });
      await act(async () => view.rerender(detail()));
      expect(phaseSummary()).toHaveValue("預けた入力");
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(isDirty(phaseKey)).toBe(false);
      expect(persistedPhase).toMatchObject({
        version: 3,
        label: "外の変更",
        summaryOverride: "預けた入力",
      });
    });

    it.each(["none", "mounted"] as const)(
      "保持で一度同じ値を読んでも、再競合後の保持で手元の概要を書く（中央: %s）",
      async (center) => {
        render(detail("details", center));
        change(phaseSummary(), "B");
        readPhase.mockImplementationOnce(async () => {
          const row = persistedPhase;
          persistedPhase = { ...row, summaryOverride: "B", version: 2 };
          return row;
        });
        await advance(1000);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        const write = vi.mocked(updatePhase).getMockImplementation()!;
        vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
          persistedPhase = {
            ...persistedPhase,
            summaryOverride: "C",
            version: 3,
          };
          return write(...args);
        });
        const handoff = vi.fn(async () => {});
        const unregister = registerStandaloneKeepMine(phaseKey, handoff);
        try {
          await keep();
          if (center === "none") await advance(1000);
          expect(persistedPhase.summaryOverride).toBe("C");
          expect(screen.getByTestId(conflictTestId)).toBeVisible();
          expect(phaseSummary()).toHaveValue("B");
          expect(handoff).not.toHaveBeenCalled();

          await keep();
          if (center === "none") await advance(1000);
          expect(persistedPhase).toMatchObject({
            summaryOverride: "B",
            version: 4,
          });
          expect(
            vi
              .mocked(updatePhase)
              .mock.calls.map((call) => call[2].baseVersion),
          ).toEqual([1, 2, 3]);
          expect(handoff).toHaveBeenCalledTimes(center === "none" ? 0 : 1);
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
          expect(isDirty(phaseKey)).toBe(false);
        } finally {
          unregister();
        }
      },
    );

    it("保持で選んだ行への書込みが閉じる時に失敗しても、その行と照合して再保存できる", async () => {
      const view = render(detail());
      change(phaseSummary(), "手元の要約");
      readPhase.mockImplementationOnce(async () => {
        const row = persistedPhase;
        externalWrite();
        return row;
      });
      await advance(1000);
      await keep();
      vi.mocked(updatePhase).mockRejectedValueOnce(new Error("保存失敗"));
      await act(async () => view.rerender(detail("research")));
      expect(persistedPhase.summaryOverride).toBe("外の段階要約");
      await act(async () => view.rerender(detail()));

      expect(persistedPhase.summaryOverride).toBe("手元の要約");
      expect(
        vi.mocked(updatePhase).mock.calls.map((call) => call[2].baseVersion),
      ).toEqual([1, 2, 2]);
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("土台不明の下書きも保持で最新の版を選んだら保存できる", async () => {
      const view = render(detail());
      change(phaseSummary(), "手元の要約");
      await bump(phaseKey);
      await act(async () => view.rerender(detail("research")));
      vi.spyOn(heldDrafts.at(-1)!, "read").mockReturnValue({
        value: "手元の要約",
        base: undefined,
      });
      await act(async () => view.rerender(detail()));
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(updatePhase).not.toHaveBeenCalled();
      await keep();
      await advance(1000);
      expect(persistedPhase.summaryOverride).toBe("手元の要約");
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("開いた欄の通常の書込み失敗は通知だけで下書きを残し、同じ版で再保存できる", async () => {
      render(detail());
      change(phaseSummary(), "残す要約");
      const from = paneMockState.toasts.length;
      vi.mocked(updatePhase).mockRejectedValueOnce(new Error("保存失敗"));
      await advance(1000);
      expect(paneMockState.toasts.slice(from)).toContain(
        i18next.t("phase.updateFailed"),
      );
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(phaseSummary()).toHaveValue("残す要約");
      expect(isDirty(phaseKey)).toBe(true);

      await act(async () => flushAllAutoSaves());
      expect(
        vi.mocked(updatePhase).mock.calls.map((call) => call[2].baseVersion),
      ).toEqual([1, 1]);
      expect(persistedPhase.summaryOverride).toBe("残す要約");
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("保持の直送で照合中に打ち足した概要は古い予約で送らず、保存前に中央へ渡さない", async () => {
      render(detail("details", "mounted"));
      change(phaseSummary(), "手元の概要");
      sharedConflict();
      const read = holdDraftRead();
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(phaseKey, center);
      try {
        await keep();
        expect(readPhase).toHaveBeenCalledOnce();
        change(phaseSummary(), "最後の概要");
        await read.open();
        await advance(1000);
        expect(updatePhase).not.toHaveBeenCalled();
        expect(center).not.toHaveBeenCalled();
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        expect(phaseSummary()).toHaveValue("最後の概要");
        expect(isDirty(phaseKey)).toBe(true);
        await keep();
        expect(persistedPhase.summaryOverride).toBe("最後の概要");
        expect(center).toHaveBeenCalledOnce();
        expect(isDirty(phaseKey)).toBe(false);
      } finally {
        unregister();
      }
    });

    it("中央が本文を持つ時は保持で直送し、返事を待つ間の追記も次の版で保存してから渡す", async () => {
      render(detail("details", "mounted"));
      change(phaseSummary(), "手元の要約");
      externalWrite();
      await advance(1000);
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      const reply = gate();
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        const saved = await write(...args);
        await reply.wait;
        return saved;
      });
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(phaseKey, center);
      try {
        await keep();
        expect(persistedPhase).toMatchObject({
          version: 3,
          summaryOverride: "手元の要約",
        });
        expect(center).not.toHaveBeenCalled();
        change(phaseSummary(), "手元の要約に追記");
        await reply.open();
        expect(center).not.toHaveBeenCalled();
        expect(isDirty(phaseKey)).toBe(true);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        await keep();
        expect(center).toHaveBeenCalledOnce();
        await advance(1000);
        expect(persistedPhase).toMatchObject({
          version: 4,
          summaryOverride: "手元の要約に追記",
          contentOverride: initialPhase.contentOverride,
        });
        expect(isDirty(phaseKey)).toBe(false);
      } finally {
        unregister();
      }
    });

    it("中央への保持の直送で本文だけ変わったら、概要を再照合して書いても再選択まで渡さない", async () => {
      render(detail("details", "mounted"));
      change(phaseSummary(), "手元の要約");
      externalWrite();
      await advance(1000);
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        persistedPhase = {
          ...persistedPhase,
          contentOverride: doc("外の本文"),
          version: 3,
        };
        return write(...args);
      });
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(phaseKey, center);
      try {
        await keep();
        expect(persistedPhase).toMatchObject({
          summaryOverride: "手元の要約",
          contentOverride: doc("外の本文"),
          version: 4,
        });
        expect(
          vi.mocked(updatePhase).mock.calls.map((c) => c[2].baseVersion),
        ).toEqual([2, 3]);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        expect(center).not.toHaveBeenCalled();
        await keep();
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(center).toHaveBeenCalledOnce();
        expect(isDirty(phaseKey)).toBe(false);
      } finally {
        unregister();
      }
    });

    it("保持の直送後に本文が変わり欄を閉じたら、中央に渡さず通知を一度だけ出す", async () => {
      const view = render(detail("details", "mounted"));
      change(phaseSummary(), "手元の要約");
      persistedPhase = { ...persistedPhase, contentOverride: null };
      sharedConflict();
      const reply = gate();
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        const saved = await write(...args);
        await reply.wait;
        return saved;
      });
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(phaseKey, center);
      try {
        const from = paneMockState.toasts.length;
        await keep();
        expect(persistedPhase.summaryOverride).toBe("手元の要約");
        persistedPhase = { ...persistedPhase, version: 3, contentOverride: "" };
        await act(async () => view.unmount());
        await reply.open();
        expect(center).not.toHaveBeenCalled();
        expect(persistedPhase.contentOverride).toBe("");
        expect(paneMockState.toasts.slice(from)).toEqual([
          i18next.t("phase.editConflict"),
        ]);
      } finally {
        unregister();
      }
    });

    it("中央への保持の直送が版で拒まれたら、帯と入力を残し、中央へは渡さない", async () => {
      render(detail("details", "mounted"));
      change(phaseSummary(), "手元の要約");
      externalWrite();
      await advance(1000);
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      const arrival = gate();
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        await arrival.wait;
        return write(...args);
      });
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(phaseKey, center);
      try {
        await keep();
        expect(updatePhase).toHaveBeenLastCalledWith(
          initialPhase.id,
          { summaryOverride: "手元の要約" },
          { baseVersion: 2 },
        );
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: "次の外の文",
          version: 3,
        };
        await arrival.open();
        expect(persistedPhase.summaryOverride).toBe("次の外の文");
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        expect(phaseSummary()).toHaveValue("手元の要約");
        expect(center).not.toHaveBeenCalled();
        await keep();
        expect(center).toHaveBeenCalledOnce();
        expect(persistedPhase.summaryOverride).toBe("手元の要約");
      } finally {
        unregister();
      }
    });

    describe.each(["概要", "本文"])("%sの保存応答待ち", (field) => {
      it.each([
        { when: "追記の直後", reopen: true },
        { when: "再読み込みを押した直後", reopen: true },
        { when: "追記の直後", reopen: false },
      ])(
        "$when に送った文に打ち直したら、入力と帯を残し保持で保存する（開き直し: $reopen）",
        async ({ when, reopen }) => {
          const reply = gate();
          const write = vi.mocked(updatePhase).getMockImplementation()!;
          vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
            const saved = await write(...args);
            await reply.wait;
            return attachWrittenVersion({ ...persistedPhase }, saved!.version);
          });
          const view = render(detail());
          const edit = (value: string) =>
            field === "概要"
              ? change(phaseSummary(), value)
              : replaceRichText(value);
          edit("X");
          await advance(2000);
          expect(persistedPhase.version).toBe(2);
          const mine = persistedPhase;
          const outside = {
            ...persistedPhase,
            ...(field === "概要"
              ? { summaryOverride: "外の文" }
              : { contentOverride: doc("外の文") }),
            version: 3,
          };
          persistedPhase = outside;
          edit("XY");
          if (when === "再読み込みを押した直後") {
            sharedConflict();
            await clickReload();
          }
          edit("X");
          await reply.open();
          await advance(3000);

          const expectX = () => {
            if (field === "概要") expect(phaseSummary()).toHaveValue("X");
            else expect(richText().getText()).toBe("X");
          };
          const expectDraft = () => {
            expectX();
            expect(screen.getByTestId(conflictTestId)).toBeVisible();
            expect(isDirty(phaseKey)).toBe(true);
            expect(updatePhase).toHaveBeenCalledOnce();
            expect(persistedPhase).toEqual(outside);
          };
          expectDraft();
          if (reopen) {
            await act(async () => view.unmount());
            render(detail());
            await advance(3000);
            expectDraft();
          }
          await keep();
          await advance(3000);
          expectX();
          expect(updatePhase).toHaveBeenCalledTimes(2);
          expect(persistedPhase).toEqual({ ...mine, version: 4 });
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
          expect(isDirty(phaseKey)).toBe(false);
        },
      );
    });

    it("古い保存の完了が、切替後に打ち足した下書きの照合を外さない", async () => {
      const reply = gate();
      const write = vi.mocked(updatePhase).getMockImplementation()!;
      vi.mocked(updatePhase).mockImplementationOnce(async (...args) => {
        const saved = await write(...args);
        await reply.wait;
        return attachWrittenVersion({ ...persistedPhase }, saved!.version);
      });
      render(detail());
      change(phaseSummary(), "先に保存");
      await advance(1000);
      expect(persistedPhase.version).toBe(2);
      persistedPhase = {
        ...persistedPhase,
        summaryOverride: "外の文",
        version: 3,
      };
      await reloadBySwitching();
      change(phaseSummary(), "先に保存した文に追記");
      await reply.open();
      await advance(1000);

      expect(readPhase).toHaveBeenCalledWith(initialPhase.id);
      expect(updatePhase).toHaveBeenCalledOnce();
      expect(persistedPhase.summaryOverride).toBe("外の文");
      expect(phaseSummary()).toHaveValue("先に保存した文に追記");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    });

    it.each([true, false])(
      "中央の本文の前版にかかわらず、概要が同じ行の版で書く（一致: %s）",
      async (matches) => {
        render(detail());
        change(phaseSummary(), "手元の要約");
        const compared = matches ? 1 : 2;
        persistedPhase = {
          ...persistedPhase,
          contentOverride: doc("中央の本文"),
          version: compared + 1,
        };
        act(() => {
          announcePersistedBinding(
            phaseKey,
            createEditorInstanceId("peer"),
            { ...phaseKey, loadedVersion: persistedPhase.version },
            undefined,
            undefined,
            undefined,
            compared,
          );
        });
        await advance(1000);
        expect(persistedPhase.summaryOverride).toBe("手元の要約");
        expect(persistedPhase.contentOverride).toBe(doc("中央の本文"));
        expect(persistedPhase.version).toBe(compared + 2);
        expect(isDirty(phaseKey)).toBe(false);
      },
    );

    it("照合の読取り失敗は通知だけで入力を残し、同じ版で再保存できる", async () => {
      render(detail());
      change(phaseSummary(), "入力");
      await reloadBySwitching();
      const from = paneMockState.toasts.length;
      readPhase.mockRejectedValueOnce(new Error("読み取り失敗"));
      await advance(1000);
      expect(updatePhase).not.toHaveBeenCalled();
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(paneMockState.toasts.slice(from)).toContain(
        i18next.t("autoSave.failed", { reason: "読み取り失敗" }),
      );
      expect(phaseSummary()).toHaveValue("入力");
      expect(isDirty(phaseKey)).toBe(true);
      await act(async () => flushAllAutoSaves());
      expect(persistedPhase.summaryOverride).toBe("入力");
      expect(isDirty(phaseKey)).toBe(false);
    });

    it("照合と帯からの再読み込みが続けて失敗しても両方の下書きを残す", async () => {
      const view = render(detail());
      change(phaseSummary(), "残す概要");
      replaceRichText("残す本文");
      await reloadBySwitching();
      readPhase.mockRejectedValue(new Error("読み取り失敗"));
      await advance(1000);
      await act(async () => {
        external().pushConflict({
          documentKey: phaseKey,
          sceneId: initial.id,
          domain: "codex",
          opType: "phase.update",
          entityId: initialPhase.id,
        });
      });
      readPhases.mockRejectedValue(new Error("一覧失敗"));
      await clickReload();
      expect(phaseSummary()).toHaveValue("残す概要");
      expect(richText().getText()).toBe("残す本文");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(isDirty(phaseKey)).toBe(true);
      expect(updatePhase).not.toHaveBeenCalled();
      await act(async () => view.rerender(detail("research")));
      expect(heldDrafts.slice(-2).map((draft) => draft.status())).toEqual([
        "unsaved",
        "unsaved",
      ]);
    });

    it.each([
      { reason: "土台が不明", field: "summary", base: undefined },
      { reason: "本文が同値でも土台が不明", field: "content", base: undefined },
      {
        reason: "採り直した版で継承から明示空に変化",
        field: "summary",
        base: null,
      },
    ] as const)(
      "$reason なら自動保存を止め、帯で選べるようにする",
      async ({ field, base }) => {
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: "",
          contentOverride: "",
        };
        await expect(
          assertPhaseStillBased(
            field,
            initialPhase.id,
            { value: "", base },
            {
              documentKey: phaseKey,
              entryId: initial.id,
              isRetired: () => false,
              isCurrent: () => true,
            },
          ),
        ).rejects.toBeInstanceOf(AlreadyNotifiedSaveError);
        expect(external().conflicts).toHaveLength(1);
      },
    );

    it.each([
      { label: "要約", column: "summaryOverride", delay: 1000 },
      { label: "本文", column: "contentOverride", delay: 2000 },
    ] as const)(
      "段階の$label：閉じた欄の遅い照合で帯が戻らず、開き直して保持した文が保存される",
      async ({ column, delay }) => {
        const view = render(detail());
        const leave = () => act(async () => view.rerender(detail("research")));
        const reopen = () => act(async () => view.rerender(detail()));
        const edit = (text: string) => {
          if (column === "contentOverride") {
            replaceRichText(text);
            return JSON.stringify(richText().getJSON());
          }
          change(screen.getByDisplayValue(initialPhase.summaryOverride!), text);
          return text;
        };

        // 保存待ちのまま帯に回し、戻した下書きの照合だけを保留する。
        edit("前の下書き");
        await bump(phaseKey);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        await leave();
        let release!: (phase: CodexEntryPhase) => void;
        const response = new Promise<CodexEntryPhase>((resolve) => {
          release = resolve;
        });
        const started = vi.fn<typeof getPhase>(() => response);
        readPhase.mockImplementationOnce(started);
        await reopen();
        expect(started).toHaveBeenCalledWith(initialPhase.id);

        await leave();
        const retired = heldDrafts.at(-1)!;
        expect(retired.status()).toBe("saving");
        await reopen();
        const value = edit("新しい文");
        expect(value).toContain("新しい文");
        const outside = column === "summaryOverride" ? "外の文" : doc("外の文");
        readPhase.mockImplementationOnce(async () => {
          const row = persistedPhase;
          persistedPhase = { ...row, [column]: outside, version: 2 };
          return row;
        });
        await advance(delay);
        expect(updatePhase).toHaveBeenLastCalledWith(
          initialPhase.id,
          { [column]: value },
          { baseVersion: 1 },
        );
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        await act(async () => {
          fireEvent.click(screen.getByTestId("external-edit-keep"));
        });
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(persistedPhase[column]).toBe(outside);

        // 保持の予約が発火する前に、閉じた欄の保存の決着を待つ。
        const from = paneMockState.toasts.length;
        const saving = retired.flush();
        await act(async () => {
          release(persistedPhase);
          await expect(saving).rejects.toBeInstanceOf(AlreadyNotifiedSaveError);
        });
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(persistedPhase[column]).toBe(outside);
        expect(paneMockState.toasts.slice(from)).toContain(
          i18next.t("phase.editConflict"),
        );
        expect(retired.status()).toBe("unsaved");
        expect(retired.read().value).toContain("前の下書き");

        await advance(delay);
        expect(updatePhase).toHaveBeenLastCalledWith(
          initialPhase.id,
          { [column]: value },
          { baseVersion: 2 },
        );
        expect(persistedPhase[column]).toBe(value);
        expect(persistedPhase.version).toBe(3);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
      },
    );

    it("帯より前に打った下書きは、外の変更がこの欄の値に及ばなければ、開き直しの照合を経て保存される", async () => {
      const view = render(detail());
      // 帯が出る前に打つ。この下書きは、閉じる時に帯の印を付けられない。
      change(phaseSummary(), "元の段階要約の追記");
      // 外の書込みはラベルだけ。この欄の値は変えないが、下書きがあるので帯に回る。
      persistedPhase = { ...persistedPhase, label: "外の変更", version: 2 };
      await bump(phaseKey);
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
      expect(phaseSummary()).toHaveValue("元の段階要約の追記");
      await advance(3000);
      expect(updatePhase).not.toHaveBeenCalled();

      await act(async () => view.unmount());
      readPhase.mockClear();
      render(detail());
      await advance(3000);
      expect(readPhase).toHaveBeenCalledWith(initialPhase.id);
      expect(updatePhase).toHaveBeenCalledWith(
        initialPhase.id,
        { summaryOverride: "元の段階要約の追記" },
        { baseVersion: 2 },
      );
      expect(persistedPhase).toMatchObject({
        version: 3,
        summaryOverride: "元の段階要約の追記",
      });
      expect(screen.queryByTestId(conflictTestId)).toBeNull();
      expect(isDirty(phaseKey)).toBe(false);
    });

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
    // 外の変更の保持（A）と、保持の後に出し直す帯（B）。画面の文と、打った文の保存を見る。
    describe("外の変更の保持（A）と帯の出し直し（B）", () => {
      // 本文は、エディタが書く形（段落の属性つき）を土台にする。実際の保存値と同じ形。
      const editorBody = (text: string) =>
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              attrs: { lintDisabled: null },
              content: [{ type: "text", text }],
            },
          ],
        });
      beforeEach(() => {
        persistedPhase = {
          ...initialPhase,
          contentOverride: editorBody("元の段階本文"),
        };
        usePhaseStore.setState({
          phasesByEntry: { [initial.id]: [persistedPhase] },
        });
      });

      type PhaseTextField = "summary" | "content";
      const typePhase = (field: PhaseTextField, text: string) => {
        if (field === "summary") {
          change(phaseSummary(), text);
          return;
        }
        act(() => {
          richText().commands.setContent(JSON.parse(doc(text)), {
            emitUpdate: true,
          });
        });
      };
      const shownPhase = (field: PhaseTextField, text: string) => {
        if (field === "summary") expect(phaseSummary()).toHaveValue(text);
        else expect(richText().getText()).toBe(text);
      };
      const storedPhase = (field: PhaseTextField) =>
        field === "summary"
          ? persistedPhase.summaryOverride
          : persistedPhase.contentOverride;
      const phaseValue = (field: PhaseTextField, text: string) =>
        field === "summary" ? text : editorBody(text);
      const writeOutside = (
        field: PhaseTextField,
        text: string,
        version: number,
      ) => {
        persistedPhase =
          field === "summary"
            ? { ...persistedPhase, summaryOverride: text, version }
            : { ...persistedPhase, contentOverride: editorBody(text), version };
      };
      const expectSavedPhase = (
        field: PhaseTextField,
        text: string,
        baseVersion: number,
      ) =>
        expect(updatePhase).toHaveBeenLastCalledWith(
          initialPhase.id,
          field === "summary"
            ? { summaryOverride: text }
            : { contentOverride: editorBody(text) },
          expect.objectContaining({ baseVersion }),
        );

      it.each([
        { field: "summary", center: "none", where: "詳細のみ" },
        { field: "content", center: "none", where: "詳細のみ" },
        { field: "summary", center: "mounted", where: "中央あり" },
      ] as const)(
        "A1：送る途中に打った文を、返事の後に打ち直した欄は、外の変更の保持で画面の文を残して保存する（$field・$where）",
        async ({ field, center }) => {
          render(detail("details", center));
          const sent = gate();
          vi.mocked(updatePhase).mockImplementationOnce(
            async (_id, data, opts) => {
              await sent.wait;
              if (opts.baseVersion !== persistedPhase.version)
                throw new PhaseVersionConflictError(persistedPhase.id);
              persistedPhase = {
                ...persistedPhase,
                ...data,
                version: persistedPhase.version + 1,
              };
              return persistedPhase;
            },
          );
          typePhase(field, "X");
          await advance(3000);
          expect(updatePhase).toHaveBeenCalledOnce();
          typePhase(field, "XY");
          await sent.open();
          typePhase(field, "X");
          writeOutside(field, "外の文", 3);
          sharedConflict();
          await keep();
          await advance(3000);

          shownPhase(field, "X");
          expect(storedPhase(field)).toEqual(phaseValue(field, "X"));
          expectSavedPhase(field, "X", 3);
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
        },
      );

      it.each([
        { field: "summary", center: "none", where: "詳細のみ" },
        { field: "content", center: "none", where: "詳細のみ" },
        { field: "summary", center: "mounted", where: "中央あり" },
      ] as const)(
        "A2：保存の後に打った文を、自動保存の前に打ち直した欄は、外の変更の保持で画面の文を残して保存する（$field・$where）",
        async ({ field, center }) => {
          render(detail("details", center));
          typePhase(field, "X");
          await advance(3000);
          expect(storedPhase(field)).toEqual(phaseValue(field, "X"));
          typePhase(field, "XY");
          typePhase(field, "X");
          writeOutside(field, "外の文", 3);
          sharedConflict();
          await keep();
          await advance(3000);

          shownPhase(field, "X");
          expect(storedPhase(field)).toEqual(phaseValue(field, "X"));
          expectSavedPhase(field, "X", 3);
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
        },
      );

      it.each([
        { field: "summary", center: "none", where: "詳細のみ" },
        { field: "content", center: "none", where: "詳細のみ" },
        { field: "summary", center: "mounted", where: "中央あり" },
      ] as const)(
        "A3：一度も保存せず打って土台へ戻した欄は、外の変更の保持で画面の文を残して保存する（$field・$where）",
        async ({ field, center }) => {
          render(detail("details", center));
          const base = field === "summary" ? "元の段階要約" : "元の段階本文";
          typePhase(field, "X");
          typePhase(field, base);
          writeOutside(field, "外の文", 2);
          sharedConflict();
          await keep();
          await advance(3000);

          shownPhase(field, base);
          expect(storedPhase(field)).toEqual(phaseValue(field, base));
          expectSavedPhase(field, base, 2);
          expect(updatePhase).toHaveBeenCalledOnce();
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
        },
      );

      it.each([
        { field: "summary", center: "none", where: "詳細のみ" },
        { field: "content", center: "none", where: "詳細のみ" },
        { field: "summary", center: "mounted", where: "中央あり" },
      ] as const)(
        "B：保持の読取り中に閉じ直し、外れた読取りの後も、拒まれた下書きの帯を出し直して保持で保存する（$field・$where）",
        async ({ field, center }) => {
          const view = render(detail("details", center));
          writeOutside(field, "外の文", 2);
          typePhase(field, "手元の文");
          await advance(3000);
          expect(screen.getByTestId(conflictTestId)).toBeVisible();

          const kept = holdNextPhaseRead();
          await keep();
          expect(kept.started).toHaveBeenCalledOnce();
          await act(async () => view.unmount());

          render(detail("details", center));
          await advance(0);
          expect(screen.getByTestId(conflictTestId)).toBeVisible();

          const reloaded = holdNextPhaseRead();
          await clickReload();
          expect(reloaded.started).toHaveBeenCalledOnce();
          typePhase(field, "読む間の文");
          await reloaded.release();
          await kept.release();

          expect(screen.getByTestId(conflictTestId)).toBeVisible();
          await keep();
          await advance(3000);
          shownPhase(field, "読む間の文");
          expect(storedPhase(field)).toEqual(phaseValue(field, "読む間の文"));
          expect(screen.queryByTestId(conflictTestId)).toBeNull();
          expect(isDirty(phaseKey)).toBe(false);
        },
      );

      it("保持の読取りの途中で共有の鍵が外れても、保持の後に下書きの帯を出し直さず、保存して以後も自動保存する（詳細のみ）", async () => {
        render(detail("details", "none"));
        typePhase("summary", "手元の文");
        writeOutside("summary", "外の文", 2);
        sharedConflict();
        const reloading = holdNextPhaseRead();
        await clickReload();
        expect(reloading.started).toHaveBeenCalledOnce();
        const keeping = holdNextPhaseRead();
        await keep();
        expect(keeping.started).toHaveBeenCalledOnce();
        // 中央が共有の鍵を外す動きの代わり。保持の読取りが戻る前に外れる。
        act(() => external().shiftConflict(phaseKey));
        await advance(0);
        await keeping.release();
        await reloading.release();
        await advance(3000);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(persistedPhase.summaryOverride).toBe("手元の文");
        expect(isDirty(phaseKey)).toBe(false);
        typePhase("summary", "手元の文・続き");
        await advance(3000);
        expect(persistedPhase.summaryOverride).toBe("手元の文・続き");
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
      });

      it("保持の読取りが一度失敗し、その間に共有の鍵が外れても、拒まれた下書きは帯で選び直せて、選んだ文を保存する（詳細のみ）", async () => {
        render(detail("details", "none"));
        typePhase("summary", "手元の文");
        writeOutside("summary", "外の文", 2);
        sharedConflict();
        const reloading = holdNextPhaseRead();
        await clickReload();
        expect(reloading.started).toHaveBeenCalledOnce();
        let rejectRead!: (error: Error) => void;
        readPhases.mockImplementationOnce(
          () =>
            new Promise<CodexEntryPhase[]>((_, reject) => {
              rejectRead = reject;
            }),
        );
        await keep();
        act(() => external().shiftConflict(phaseKey));
        await advance(0);
        await act(async () => rejectRead(new Error("保持の読取り失敗")));
        await reloading.release();
        await advance(3000);
        expect(screen.getByTestId(conflictTestId)).toBeVisible();
        await keep();
        await advance(3000);
        expect(persistedPhase.summaryOverride).toBe("手元の文");
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(isDirty(phaseKey)).toBe(false);
        typePhase("summary", "手元の文・続き");
        await advance(3000);
        expect(persistedPhase.summaryOverride).toBe("手元の文・続き");
      });

      it("外で削除された時期の選び直し待ちの下書きは、読取りの後も欄を落とさず、もう一度の再読み込みで抜けられる", async () => {
        render(detail());
        typePhase("summary", "消える前の文");
        readPhase.mockImplementation(async () => undefined);
        const removed = gate();
        readPhases.mockImplementationOnce(async () => {
          await removed.wait;
          return [];
        });
        readPhases.mockImplementation(async () => []);
        act(() => {
          external().pushConflict({
            documentKey: phaseKey,
            sceneId: initial.id,
            domain: "codex",
            opType: "phase.delete",
            entityId: initialPhase.id,
          });
        });
        await clickReload();
        typePhase("summary", "読む間の文");
        await removed.open();
        expect(screen.getByTestId(conflictTestId)).toBeVisible();

        await clickReload();
        await advance(3000);
        expect(screen.queryByTestId(conflictTestId)).toBeNull();
        expect(isDirty(phaseKey)).toBe(false);
        expect(updatePhase).not.toHaveBeenCalled();
      });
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

describe("帯の保持の途中に届く 2 件目（項目と段階）", () => {
  const push = (documentKey: DocumentKey) =>
    external().pushConflict({
      documentKey,
      sceneId: initial.id,
      domain: "codex",
      opType: "codex.update",
      entityId: initial.id,
    });
  const keep = () =>
    act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
  const phaseField = () =>
    screen.getByPlaceholderText(
      i18next.t("codex.detail.phaseSummaryPlaceholder"),
    );
  const faces = {
    項目: {
      key: entryKey,
      field: summary,
      saved: () => summaryDisplay(persisted.summary),
      onRead: (outside: () => void) =>
        readEntry.mockImplementation(async () => {
          outside();
          return persisted;
        }),
      write: () => {
        persisted = { ...persisted, summary: "2 件目", version: 3 };
      },
    },
    段階: {
      key: phaseKey,
      field: phaseField,
      saved: () => persistedPhase.summaryOverride,
      onRead: (outside: () => void) =>
        readPhases.mockImplementation(async () => {
          outside();
          return [persistedPhase];
        }),
      write: () => {
        persistedPhase = {
          ...persistedPhase,
          summaryOverride: "2 件目",
          version: 3,
        };
      },
    },
  };

  beforeEach(() => {
    usePhaseStore.getState().resetForProject();
    vi.mocked(updatePhase).mockImplementation(async (_id, patch, options) => {
      if (options.baseVersion !== persistedPhase.version) {
        throw new PhaseVersionConflictError(initialPhase.id);
      }
      persistedPhase = {
        ...persistedPhase,
        ...patch,
        version: persistedPhase.version + 1,
      };
      return attachNativeMutationMetadata(
        attachWrittenVersion({ ...persistedPhase }, persistedPhase.version),
        { maintenanceTransactionId: `phase-${persistedPhase.version}` },
      );
    });
  });
  afterEach(() => setUnseenWriteDelivery(null));

  function show(face: keyof typeof faces, center: "none" | "mounted" = "none") {
    if (face === "段階") {
      useTreeStore.setState({ activeSceneId: sceneId });
      usePhaseStore.setState({
        phasesByEntry: { [initial.id]: [initialPhase] },
        sceneTimeIndex: buildSceneTimeIndex([
          {
            id: sceneId,
            parentId: null,
            nodeType: "scene",
            sortOrder: "a0",
          } as never,
        ]),
        resolutionMode: "reading",
      });
    }
    render(detail("details", center));
    if (face === "項目") replaceSummary(summary(), "手元の要約");
    else change(phaseField(), "手元の要約");
    act(() => push(faces[face].key));
    return faces[face];
  }

  it.each([
    ["項目", "先"],
    ["項目", "後"],
    ["段階", "先"],
    ["段階", "後"],
  ] as const)(
    "%s：版の読みの間に書かれたら保持を取りやめ、書かない（通知が%s）",
    async (name, order) => {
      const face = show(name);
      let rowRead = false;
      face.onRead(() => {
        if (rowRead) return;
        face.write();
        if (order === "先") push(face.key);
        rowRead = true;
      });
      setUnseenWriteDelivery(() => async () => {
        if (order === "後" && rowRead) push(face.key);
      });
      await keep();
      await advance(5000);
      expect(rowRead).toBe(true);
      expect(face.saved()).toBe("2 件目");
      expect(screen.getByTestId(conflictTestId)).toBeVisible();
    },
  );

  it.each([
    ["項目", "2 件目"],
    ["項目", "無し"],
    ["段階", "2 件目"],
    ["段階", "打鍵"],
    ["段階", "無し"],
  ] as const)(
    "%s：要約の保存の後、中央へ渡す直前の照合の間：%s",
    async (name, during) => {
      const face = show(name, "mounted");
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(face.key, center);
      try {
        // 要約の保存を待つ間に、帯の出ない外の書込みを poll が通り過ぎた。
        setUnseenWriteDelivery(() => async () => {
          if (face.saved() !== "手元の要約") return;
          if (during === "2 件目") push(face.key);
          if (during === "打鍵") change(face.field(), "照合の間の追記");
        });
        await keep();
        expect(face.saved()).toBe("手元の要約");
        expect(center).toHaveBeenCalledTimes(during === "無し" ? 1 : 0);
        expect(screen.queryAllByTestId(conflictTestId)).toHaveLength(
          during === "無し" ? 0 : 1,
        );
      } finally {
        unregister();
      }
    },
  );
});
