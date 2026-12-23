// @vitest-environment happy-dom
// 右クリックの「除外エイリアスとして登録」を、実の SQLite と実の store で試験する。
// 一覧は外の書込みより遅れうる。保存の直前に読み直した配列へ足して、読んだ版で書く。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import type { Editor } from "@tiptap/react";
import i18next from "i18next";
import { toast } from "sonner";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

const { mockShowPanel, mockSnippetCreate } = vi.hoisted(() => ({
  mockShowPanel: vi.fn(),
  mockSnippetCreate: vi.fn(),
}));

vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: {
    getState: () => ({ showPanel: mockShowPanel }),
  },
}));

vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: (sel: (s: Record<string, unknown>) => unknown) =>
    sel({
      create: mockSnippetCreate,
      entries: [],
      loadEntries: async () => {},
      incrementUsageCount: async () => {},
    }),
}));

vi.mock("@/features/tree/api", () => ({ getNode: vi.fn() }));
vi.mock("@/features/tree/store", () => ({
  useSceneStore: (sel: (s: { activeSceneId: string }) => unknown) =>
    sel({ activeSceneId: "scene-1" }),
}));

import {
  createCodexSqliteFixture,
  resetCodexStoresFor,
  type CodexSqliteFixture,
} from "@/test-utils/__fixtures__/codexSqliteFixture";
import {
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { EditorContextMenu } from "./EditorContextMenu";

const PROJECT = "project-excluded-alias";
const ENTRY = "e-1";
const NAME = "リン";

let fx: CodexSqliteFixture;

function makeEditor(text: string): Editor {
  // メニューの表示と、除外の判定が no-op で通る最小の stub（EditorContextMenu.test.tsx と同じ）。
  return {
    state: {
      selection: { empty: false, from: 0, to: text.length },
      doc: {
        textBetween: () => text,
        nodesBetween: () => undefined,
        resolve: () => ({ marks: () => [] }),
        content: { size: text.length },
      },
    },
    isActive: () => false,
  } as unknown as Editor;
}

function Wrapper({ editor }: { editor: Editor | null }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div ref={ref} data-testid="container">
      <EditorContextMenu editor={editor} containerRef={ref} />
    </div>
  );
}

const excludedInDb = () =>
  JSON.parse(fx.row(ENTRY)!.excluded_aliases) as string[];

/** 選択（NAME）で右クリックし、押す直前に beforeClick を呼んで、除外エイリアスの登録を押す。 */
async function clickExcludedAlias(beforeClick?: () => void) {
  const { getByTestId } = render(<Wrapper editor={makeEditor(NAME)} />);
  fireEvent.contextMenu(getByTestId("container"), { clientX: 50, clientY: 50 });
  const item = await screen.findByText(`「${NAME}」の除外エイリアスに登録`);
  beforeClick?.();
  fireEvent.click(item);
}

beforeEach(() => {
  vi.clearAllMocks();
  fx = createCodexSqliteFixture(PROJECT);
  fx.install();
  resetCodexStoresFor(PROJECT);
  fx.seedEntry({ id: ENTRY, name: NAME });
  useCursorSettingsStore.setState({ semanticLinkPickerOpen: false } as never);
});

afterEach(() => {
  cleanup();
  fx.uninstall();
  fx.close();
});

describe("除外エイリアスの登録は、読み直した版で、実の SQLite に書く", () => {
  it("画面の一覧が古くても、別の窓で足された除外エイリアスと並べて登録する", async () => {
    await useCodexStore.getState().loadEntries();
    // 一覧の版は 1 のまま。DB だけが別の書込みで版 2 になる（feed はまだ届いていない）。
    fx.externalWrite(ENTRY, {
      excludedAliases: JSON.stringify(["別の除外"]),
    });

    await clickExcludedAlias();

    await waitFor(() => expect(excludedInDb()).toEqual(["別の除外", NAME]));
    expect(fx.row(ENTRY)!.version).toBe(3);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("登録の後、書いた版を同じ項目を開いている画面へ知らせる", async () => {
    await useCodexStore.getState().loadEntries();
    const peer = createEditorInstanceId("excluded-alias-peer");
    const key = { kind: "codex", id: ENTRY, phaseId: null } as const;
    const handler = vi.fn();
    registerPersistedBindingHandler(key, peer, handler);
    try {
      await clickExcludedAlias();
      await waitFor(() => expect(excludedInDb()).toEqual([NAME]));
      const announced = handler.mock.calls.map(
        ([binding]) => (binding as { loadedVersion: number }).loadedVersion,
      );
      expect(announced).toEqual([2]);
    } finally {
      unregisterPersistedBindingHandler(key, peer, handler);
    }
  });

  it("読み直しと保存の間に版が進んだら保存せず、既存の編集競合の表示を出し、成功は出さない", async () => {
    await useCodexStore.getState().loadEntries();

    // 押した後の最初の読み出し（読み直し）の直後に、別の書込みを 1 回差し込む。
    await clickExcludedAlias(() =>
      fx.writeAfterNextRead(ENTRY, {
        excludedAliases: JSON.stringify(["別の除外"]),
      }),
    );

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        i18next.t("codex.store.editConflict"),
      ),
    );
    expect(excludedInDb()).toEqual(["別の除外"]);
    expect(fx.row(ENTRY)!.version).toBe(2);
    expect(fx.log.map((entry) => entry.ok)).toEqual([false]);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("登録を取り消すと直前に読み直した配列へ戻り、やり直すと登録が戻る", async () => {
    await useCodexStore.getState().loadEntries();
    fx.externalWrite(ENTRY, {
      excludedAliases: JSON.stringify(["別の除外"]),
    });
    await clickExcludedAlias();
    await waitFor(() => expect(excludedInDb()).toEqual(["別の除外", NAME]));

    await useGlobalHistoryStore.getState().undo();
    expect(excludedInDb()).toEqual(["別の除外"]);
    await useGlobalHistoryStore.getState().redo();
    expect(excludedInDb()).toEqual(["別の除外", NAME]);
  });

  it("読み直しに失敗したら、登録せず既存の失敗の表示を出す", async () => {
    await useCodexStore.getState().loadEntries();

    await clickExcludedAlias(() => fx.failNextRead());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        i18next.t("codex.store.updateFailed"),
      ),
    );
    expect(excludedInDb()).toEqual([]);
    expect(fx.log).toEqual([]);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("読み直した行が無ければ、登録せず既存の失敗の表示を出す", async () => {
    await useCodexStore.getState().loadEntries();
    fx.removeEntry(ENTRY);

    await clickExcludedAlias();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        i18next.t("codex.store.updateFailed"),
      ),
    );
    expect(fx.log).toEqual([]);
    expect(toast.success).not.toHaveBeenCalled();
  });
});
