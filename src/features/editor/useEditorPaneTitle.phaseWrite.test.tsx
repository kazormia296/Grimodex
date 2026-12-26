// @vitest-environment happy-dom
// 段階表示（フェーズ）の題名の保存を、実の SQLite と実の store で試験する。
// 画面の題名は読んだ時点の名前。外で改名された後の保存は、名前を書かず、
// 既存の編集競合の表示を出す。保存できた時は、同じ項目の基の画面へ知らせる。
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, renderHook, cleanup } from "@testing-library/react";
import i18next from "i18next";
import { toast } from "sonner";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

import { useCodexStore } from "@/features/codex/codexStore";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import type { EditorMutationGate } from "@/features/editor/document/mutationGate";
import {
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import {
  createCodexSqliteFixture,
  resetCodexStoresFor,
  type CodexSqliteFixture,
} from "@/test-utils/__fixtures__/codexSqliteFixture";
import { useEditorPaneTitle } from "./useEditorPaneTitle";
import { captureEntryCopy } from "@/features/codex/entryCopySources";

const PROJECT = "project-phase-title-write";
const ENTRY = "entry-1";
const PHASE = "phase-1";
const KEY: DocumentKey = { kind: "codex", id: ENTRY, phaseId: PHASE };
const toastError = vi.mocked(toast.error);

let fx: CodexSqliteFixture;

const nameInDb = () => fx.row(ENTRY)!.name;

beforeEach(() => {
  vi.clearAllMocks();
  fx = createCodexSqliteFixture(PROJECT);
  fx.install();
  resetCodexStoresFor(PROJECT);
  fx.seedEntry({ id: ENTRY, name: "A" });
});

afterEach(() => {
  cleanup();
  fx.uninstall();
  fx.close();
});

// 段階表示の題名の保存に要る最小の gate。本文の取り込みは試験の対象外。
function renderPhaseTitle(initialTitle: string) {
  let title = initialTitle;
  const gate = {
    captureSave: () => ({
      binding: { kind: "codex", id: ENTRY, phaseId: PHASE, loadedVersion: 1 },
    }),
    commitSave: vi.fn(),
  } as unknown as EditorMutationGate;
  const fixed: Omit<Parameters<typeof useEditorPaneTitle>[0], "editorTitle"> = {
    editor: null,
    contentType: "codex",
    nodeId: ENTRY,
    documentKey: KEY,
    loadedDocumentKeyRef: { current: KEY },
    editorInstanceIdRef: { current: createEditorInstanceId("phase-title") },
    mutationGate: gate,
    loadFailure: null,
    flush: async () => {},
    setChronicleEventTitle: () => {},
    t: i18next.t,
  };
  const hook = renderHook(() =>
    useEditorPaneTitle({ ...fixed, editorTitle: title }),
  );
  return {
    result: hook.result,
    /** 画面の題名を移す（store の更新が画面へ届いた後の状態を模す）。 */
    showTitle(next: string) {
      title = next;
      hook.rerender();
    },
  };
}

async function saveTitle(
  result: { current: ReturnType<typeof useEditorPaneTitle> },
  title: string,
) {
  act(() => result.current.handleTitleEditStart());
  act(() => result.current.setTitleDraft(title));
  await act(async () => {
    await result.current.handleTitleSave().catch(() => undefined);
  });
}

describe("段階表示の題名の保存", () => {
  it("画面が読んだ後に外で改名されていたら、名前を書かず、既存の編集競合の表示を出す", async () => {
    await useCodexStore.getState().loadEntries();
    // 画面の題名は「A」のまま、外の窓で「B」に改名された。
    fx.externalWrite(ENTRY, { name: "B" });

    const view = renderPhaseTitle("A");
    await saveTitle(view.result, "C");

    expect(nameInDb()).toBe("B");
    expect(toastError).toHaveBeenCalledWith(
      i18next.t("codex.store.editConflict"),
    );
    expect(fx.log).toEqual([]);
  });

  it("保存できた時は、読み直した版で名前だけを書き、同じ項目の基の画面へ知らせを 1 回送る", async () => {
    await useCodexStore.getState().loadEntries();
    const view = renderPhaseTitle("A");
    const key = { kind: "codex", id: ENTRY, phaseId: null } as const;
    const peer = createEditorInstanceId("base-peer");
    const handler = vi.fn();
    registerPersistedBindingHandler(key, peer, handler);
    try {
      await saveTitle(view.result, "C");

      expect(nameInDb()).toBe("C");
      expect(fx.log.map((entry) => entry.ok)).toEqual([true]);
      const announced = handler.mock.calls.map(
        ([binding]) => (binding as { loadedVersion: number }).loadedVersion,
      );
      expect(announced).toEqual([2]);
    } finally {
      unregisterPersistedBindingHandler(key, peer, handler);
    }
  });

  it("題名の保存が通らない間は、打った名前が保存前の行と違う", async () => {
    await useCodexStore.getState().loadEntries();
    const view = renderPhaseTitle("A");
    const previousUpdate = useCodexStore.getState().update;
    useCodexStore.setState({
      update: vi.fn(async () => ({ persisted: false, version: 0 })),
    });
    act(() => view.result.current.handleTitleEditStart());
    act(() => view.result.current.setTitleDraft("新しい名前"));
    await act(async () => {
      await view.result.current.handleTitleSave().catch(() => undefined);
    });
    const row = useCodexStore
      .getState()
      .entries.find((entry) => entry.id === ENTRY)!;
    const differs = async () => {
      const copy = captureEntryCopy(ENTRY);
      await copy.flush(async () => undefined);
      return copy.differs(row);
    };
    await expect(differs()).resolves.toBe(true);
    act(() => view.result.current.handleTitleCancel());
    await expect(differs()).resolves.toBe(false);
    useCodexStore.setState({ update: previousUpdate });
  });

  it("読み直しに失敗したら、保存せず、既存の失敗の表示を出す", async () => {
    await useCodexStore.getState().loadEntries();
    const view = renderPhaseTitle("A");

    fx.failNextRead();
    await saveTitle(view.result, "C");

    expect(nameInDb()).toBe("A");
    expect(toastError).toHaveBeenCalledWith(
      i18next.t("codex.store.updateFailed"),
    );
    expect(fx.log).toEqual([]);
  });

  it("保存が済んだ後の次の保存は、画面の題名が追従していれば、競合にならず書ける", async () => {
    await useCodexStore.getState().loadEntries();
    const view = renderPhaseTitle("A");
    await saveTitle(view.result, "C");
    expect(nameInDb()).toBe("C");
    expect(
      useCodexStore.getState().entries.find((entry) => entry.id === ENTRY)
        ?.name,
    ).toBe("C");

    view.showTitle("C");
    await saveTitle(view.result, "D");

    expect(nameInDb()).toBe("D");
    expect(toastError).not.toHaveBeenCalled();
  });
});
