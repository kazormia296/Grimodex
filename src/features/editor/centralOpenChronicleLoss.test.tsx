// @vitest-environment happy-dom
/**
 * 年表の出来事の本文（detail）を詳細欄と中央タブで同時に開いても、打った文が消えない。
 * 実際の pane と詳細欄を mount し、版の照合を模した保存先の境界だけを差し替える。
 * 年表のパネル自体の保存の列は通さない。
 */
import { paneMockState } from "./editorPaneMocks.testSupport";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import i18next from "i18next";
import type { Editor as TiptapEditor } from "@tiptap/core";
import type { ReactNode } from "react";
import { getTableColumns } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChronicleDetailField } from "@/features/chronicle/ChronicleDetailField";
import type { EventRow } from "@/features/chronicle/api";
import { events } from "@/db/schema";
import { patchChronicleItem } from "@/application/chronicle/chronicleCommands";
import { uiUpdateEvent } from "@/features/agent-writes/event";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import {
  __resetAnnouncerForTest,
  getAnnouncerState,
} from "@/lib/a11y/announcer";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  hasOtherLiveContentSubscriber,
  useSceneContentStore,
} from "./sceneContentStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { EditorPane } from "./EditorPane";
import { TabBar } from "./TabBar";
import { useTabStore } from "./tabStore";
import { claimCenterBody } from "./centerBodyClaims";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  announcePersistedBinding,
  discardDocumentInGroup,
  draftScope,
  retainEditorRecoveryDraft,
  saveScene,
} from "./editorSaveRegistry";
import { createEditorInstanceId } from "./document/documentKey";
import { keepMineInStandaloneEditor } from "./standaloneKeepMine";

const PROJECT_ID = "chronicle-loss-project";
const EVENT_ID = "event-loss";
type Row = Record<string, unknown>;
const h = Object.assign(paneMockState, {
  row: null as Row | null,
  saves: [] as string[],
  attempts: [] as string[],
  failBody: false,
  writeError: null as string | null,
  /** 本文の保存を待たせる。 */
  gate: null as Promise<void> | null,
  /** 出来事の読みを待たせる（再読み込みの途中を作る）。 */
  readGate: null as Promise<void> | null,
});

function doc(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function plainText(raw: string) {
  const walk = (node: { text?: string; content?: unknown[] }): string =>
    node.text ??
    (node.content ?? []).map((child) => walk(child as never)).join("");
  return walk(JSON.parse(raw));
}

function installBridge() {
  const columns = getTableColumns(events);
  (window as unknown as { grimodex: unknown }).grimodex = {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (cmd: string, args?: { sql?: string; payload?: Row }) => {
      if (cmd === "db_execute") {
        const sql = args?.sql ?? "";
        if (/from "events"/.test(sql) && h.readGate) await h.readGate;
        return {
          ok: true,
          value: {
            rows:
              /from "events"/.test(sql) && h.row
                ? [
                    Object.fromEntries(
                      Object.entries(columns).map(([key, column]) => [
                        column.name,
                        key in h.row! ? h.row![key] : null,
                      ]),
                    ),
                  ]
                : [],
          },
        };
      }
      if (cmd === "event_get_version")
        return { ok: true, value: h.row ? Number(h.row.version) : null };
      if (cmd === "event_update") {
        const payload = args!.payload!;
        const row = h.row!;
        if (typeof payload.detail === "string")
          h.attempts.push(plainText(payload.detail));
        if (h.gate && payload.detail !== undefined) await h.gate;
        if (h.failBody && payload.detail !== undefined)
          return { ok: false, error: "disk is full" };
        if (h.writeError) return { ok: false, error: h.writeError };
        if (Number(payload.baseVersion) !== Number(row.version)) {
          return {
            ok: false,
            error: `event '${payload.eventId}' version conflict: expected ${payload.baseVersion}, found ${row.version}`,
          };
        }
        h.row = { ...row, ...payload, version: Number(row.version) + 1 };
        if (typeof payload.detail === "string")
          h.saves.push(plainText(payload.detail));
        return {
          ok: true,
          value: {
            entityId: EVENT_ID,
            version: h.row.version,
            changeEventUid: `event-${h.row.version}`,
            maintenanceTransactionId: `tx-${h.row.version}`,
            undoJournalId: `undo-${h.row.version}`,
          },
        };
      }
      if (cmd === "timelapse_append_batch")
        return { ok: true, value: { tailSequence: 1 } };
      return { ok: true, value: null };
    },
  };
}

function seed(): EventRow {
  const row = {
    id: EVENT_ID,
    projectId: PROJECT_ID,
    title: "事件",
    note: null,
    detail: doc("start."),
    ordinal: "a0",
    primaryCodexId: null,
    laneGroup: null,
    locationCodexId: null,
    startTime: null,
    endTime: null,
    startMinute: null,
    endMinute: null,
    startGranularity: "none",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
    secret: false,
    revealSceneId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: 0,
  } satisfies Row;
  h.row = row;
  h.saves.length = 0;
  h.attempts.length = 0;
  h.failBody = false;
  h.writeError = null;
  h.gate = null;
  h.editors.length = 0;
  h.toasts.length = 0;
  h.toastIds.length = 0;
  __resetAnnouncerForTest();
  publishCurrentProjectId(PROJECT_ID);
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useProjectStore.setState({ currentProjectId: PROJECT_ID });
  useTreeStore.setState({ projectId: PROJECT_ID });
  installBridge();
  return row as unknown as EventRow;
}

// 年表のパネルの保存の列（ChroniclePanel の enqueueEventAggregateWrite）は、渡された
// 版と一覧で知っている版の大きい方で書く。出たままのパネルは保存のたびに一覧を
// 読み直すので、知っている版は保存先の版として模す。古い版の下書きは衝突で止まらない。
const panelVersion = (suggested: number) =>
  Math.max(Number(h.row!.version), suggested);

function Detail({ event }: { event: EventRow }) {
  return (
    <ChronicleDetailField
      event={event}
      onPatchDetail={async (detail, baseVersion, options) => {
        // 版を読み直す保存は、大きい方にせず、返った版で書く（パネルと同じ）。
        const exact = options?.resolveBaseVersion
          ? await options.resolveBaseVersion()
          : undefined;
        const result = await patchChronicleItem(
          { kind: "event", id: EVENT_ID },
          { detail },
          {
            event: {
              create: async () => ({ id: EVENT_ID, title: "" }),
              update: (input, opts) =>
                uiUpdateEvent(input, {
                  suppressDocumentNotification: true,
                  beforeWrite: opts?.beforeWrite,
                  ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
                }),
              delete: async () => ({ version: 0 }),
              addRelation: async () => {},
              removeRelation: async () => {},
              changeParticipants: async () => ({ version: 0 }),
              linkScene: async () => {},
              unlinkScene: async () => {},
            },
            scene: {
              updateTitle: async () => {},
              updateSynopsis: async () => {},
              updatePov: async () => {},
              updateLocation: async () => {},
              updateDate: async () => {},
            },
          },
          {
            baseVersion: exact ?? panelVersion(baseVersion),
            beforeWrite: options?.beforeWrite,
            ...(options?.preexistingDraft ? { preexistingDraft: true } : {}),
          },
        );
        if (!result) throw new Error("event detail save returned no version");
        return result;
      }}
    />
  );
}

type View = ReturnType<typeof render>;
function detailEditor(view: View): TiptapEditor {
  const dom = view.container.querySelector(".ProseMirror") as
    | (HTMLElement & { editor: TiptapEditor })
    | null;
  expect(dom).not.toBeNull();
  return dom!.editor;
}
function openDetail(event: EventRow) {
  const view = render(<Detail event={event} />);
  return { view, editor: detailEditor(view) };
}
function openCentral() {
  const before = h.editors.length;
  const pane = render(
    <EditorPane
      nodeId={EVENT_ID}
      contentType="chronicle_event"
      groupIndex={0}
      onFocus={() => {}}
    />,
  );
  return { pane, editor: () => h.editors[before] as TiptapEditor | undefined };
}
async function type(editor: TiptapEditor, text: string) {
  act(() => editor.view.dom.dispatchEvent(new FocusEvent("focus")));
  act(() =>
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text),
  );
}
async function waitEditor(
  editor: () => TiptapEditor | undefined,
  text: string,
) {
  await waitFor(() => expect(editor()?.state.doc.textContent).toBe(text), {
    timeout: 10_000,
    interval: 10,
  });
}
/**
 * 中央が写しの受け口を付けるまで待つ（詳細欄の分と合わせて 2 つ）。本文の差し込みより後の
 * effect で付くので、本文だけを待って打つと、詳細欄へ写らないことがある。
 */
async function waitCentralMirror() {
  await waitFor(() =>
    expect(
      hasOtherLiveContentSubscriber({ kind: "chronicle-event", id: EVENT_ID }),
    ).toBe(true),
  );
}
async function saveCentral() {
  await act(async () => saveScene(EVENT_ID));
}
const saved = () => plainText(h.row!.detail as string);
const notice = (view: View) =>
  view.container.querySelector('[data-testid="chronicle-body-center-notice"]');
const centerFailed = () => i18next.t("codex.detail.centerOpenSaveFailed");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function pushOutsideWrite(text: string) {
  h.row = { ...h.row!, detail: doc(text), version: Number(h.row!.version) + 1 };
  act(() => {
    useExternalWriteStore.getState().pushConflict({
      documentKey: { kind: "chronicle-event", id: EVENT_ID },
      sceneId: EVENT_ID,
      domain: "event",
      opType: "update",
      entityId: EVENT_ID,
    });
  });
}

afterEach(async () => {
  discardAllAutoSaves();
  cleanup();
  _resetRetainedEditorRecoveryDraftsForTests();
  await sleep(40);
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
});

describe("出来事の中央保存が版違いで拒まれたとき", () => {
  const banner = "external-edit-conflict";
  const rejectSave = (message: string) =>
    act(async () => {
      await expect(saveScene(EVENT_ID)).rejects.toThrow(message);
    });

  beforeEach(async () => {
    h.Ribbon = (
      await vi.importActual<typeof import("./EditorPaneRibbon")>(
        "./EditorPaneRibbon",
      )
    ).EditorPaneRibbon;
  });
  afterEach(() => {
    h.Ribbon = null;
    useTabStore.setState(useTabStore.getInitialState());
  });

  it.each(["keep", "reload"] as const)(
    "競合の帯から %s を選べる",
    async (choice) => {
      seed();
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "下書き");
      h.row = { ...h.row!, detail: doc("外の本文"), version: 1 };
      await rejectSave("version conflict");
      expect(pane.getByTestId(banner)).toBeTruthy();
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        {
          documentKey: { kind: "chronicle-event", id: EVENT_ID },
          domain: "event",
          opType: "event.update",
          entityId: EVENT_ID,
        },
      ]);
      expect(editor()!.getText()).toBe("start.下書き");
      expect(saved()).toBe("外の本文");
      expect(h.attempts).toEqual(["start.下書き"]);
      await rejectSave("editor has an unresolved conflict");
      expect(h.attempts).toEqual(["start.下書き"]);

      if (choice === "keep") {
        useTabStore.getState().openChronicleEventTab(EVENT_ID, "事件");
        const tabs = render(<TabBar />);
        const tab = () =>
          tabs.container.querySelector<HTMLElement>(
            `[data-editor-tab-id="${EVENT_ID}"]`,
          );
        const logged = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          fireEvent.click(within(tab()!).getByTitle(i18next.t("common.close")));
          await act(async () => {
            fireEvent.click(
              tabs.getByRole("button", {
                name: i18next.t("editor.tab.saveAndClose"),
              }),
            );
          });
          expect(logged).toHaveBeenCalledWith(
            expect.objectContaining({
              message: "editor has an unresolved conflict",
            }),
          );
          expect(tab()).not.toBeNull();
          expect(h.attempts).toEqual(["start.下書き"]);
        } finally {
          logged.mockRestore();
        }
      }

      await act(async () =>
        fireEvent.click(pane.getByTestId(`external-edit-${choice}`)),
      );
      await waitFor(() => expect(pane.queryByTestId(banner)).toBeNull());
      if (choice === "keep") {
        await saveCentral();
        expect(h.attempts).toEqual(["start.下書き", "start.下書き"]);
        expect(saved()).toBe("start.下書き");
        expect(h.row!.version).toBe(2);
      } else {
        await waitEditor(editor, "外の本文");
        expect(h.attempts).toEqual(["start.下書き"]);
        expect(saved()).toBe("外の本文");
      }
    },
  );

  it.each(["復元時", "保存時"])(
    "%s に版違いが分かった復元稿は、帯の再読み込みで保存済み本文になる",
    async (when) => {
      seed();
      const key = { kind: "chronicle-event", id: EVENT_ID } as const;
      const outsideWrite = () => {
        h.row = { ...h.row!, detail: doc("外の本文"), version: 1 };
      };
      retainEditorRecoveryDraft(
        key,
        createEditorInstanceId(),
        { plainText: "復元稿", prosemirror: JSON.parse(doc("復元稿")) },
        { scope: draftScope(PROJECT_ID), version: 0 },
      );
      if (when === "復元時") outsideWrite();
      const { pane, editor } = openCentral();
      // 模擬の viewport が受け取った、実物の復元ボタンを描画する。
      const choice = await waitFor(() => {
        const offered = (
          h.titles.at(-1) as { loadFailure?: { choice?: ReactNode } }
        )?.loadFailure?.choice;
        expect(offered).toBeTruthy();
        return offered;
      });
      const chooser = render(<>{choice}</>);
      fireEvent.click(
        chooser.getByRole("button", {
          name: i18next.t("sceneLoad.restoreDraft"),
        }),
      );
      await waitEditor(editor, "復元稿");

      if (when === "保存時") {
        expect(pane.queryByTestId(banner)).toBeNull();
        outsideWrite();
        await rejectSave("version conflict");
      } else {
        await rejectSave("Restored draft is waiting for conflict resolution");
      }
      const attempts = when === "保存時" ? ["復元稿"] : [];
      expect(h.attempts).toEqual(attempts);
      expect(useExternalWriteStore.getState().conflicts).toMatchObject([
        {
          documentKey: key,
          domain: when === "保存時" ? "event" : "chronicle-event",
        },
      ]);
      expect(pane.getByTestId(banner)).toBeTruthy();
      expect(editor()!.getText()).toBe("復元稿");
      expect(saved()).toBe("外の本文");
      await act(async () =>
        fireEvent.click(pane.getByTestId("external-edit-reload")),
      );
      await waitEditor(editor, "外の本文");
      await waitFor(() => expect(pane.queryByTestId(banner)).toBeNull());
      expect(h.attempts).toEqual(attempts);
    },
  );

  it.each([
    "IPC_BACKEND_UNAVAILABLE: connection failed",
    "LICENSE_DENIED: version conflict is unavailable",
    "WORKSPACE_QUARANTINED: mutations blocked",
    "version conflict",
    "event 'other' version conflict: expected 0, found 1",
    `event '${EVENT_ID}' version conflict: expected 0, found 0`,
    `event '${EVENT_ID}' version conflict: expected 0, found 1.5`,
    `event '${EVENT_ID}' version conflict: expected 0.5, found 1`,
  ])("%s では帯を出さない", async (error) => {
    seed();
    const { pane, editor } = openCentral();
    await waitEditor(editor, "start.");
    await type(editor()!, "下書き");
    h.writeError = error;
    await rejectSave(error);
    expect(h.attempts).toEqual(["start.下書き"]);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(pane.queryByTestId(banner)).toBeNull();
    expect(editor()!.getText()).toBe("start.下書き");
    expect(saved()).toBe("start.");
  });
});

describe(
  "年表の出来事を詳細欄と中央タブで同時に開く",
  { timeout: 35_000 },
  () => {
    it("詳細欄で打ってすぐ中央を開いても、打った文を残す", async () => {
      const detail = openDetail(seed());
      await type(detail.editor, "[D]");
      const { pane, editor } = openCentral();
      // 中央は詳細欄の下書きを保存させてから読む。
      await waitEditor(editor, "start.[D]");
      await waitCentralMirror();
      await type(editor()!, "[C]");
      await saveCentral();
      await waitFor(() => expect(saved()).toBe("start.[D][C]"));
      await waitEditor(() => detail.editor, "start.[D][C]");
      expect(h.toasts).toEqual([]);
      pane.unmount();
    });

    it("中央が詳細欄の保存を待つ間に欄が作り直されても、打った文を残す", async () => {
      const stale = seed();
      const first = openDetail(stale);
      let open!: () => void;
      h.gate = new Promise<void>((resolve) => (open = resolve));
      await type(first.editor, "[D]");
      const { pane, editor } = openCentral();
      await sleep(100);
      // 年表の一覧の読み直しで、待っている欄が外れて作り直される。
      first.view.unmount();
      const second = openDetail(stale);
      expect(second.editor.isEditable).toBe(false);
      await act(async () => {
        open();
      });
      await waitEditor(editor, "start.[D]");
      pane.unmount();
      await waitFor(
        () => expect(detailEditor(second.view).isEditable).toBe(true),
        { timeout: 8_000 },
      );
      expect(detailEditor(second.view).state.doc.textContent).toBe("start.[D]");
      expect(saved()).toBe("start.[D]");
    });

    it("中央で開いている間は、詳細欄の本文は読むだけで保存しない", async () => {
      const detail = openDetail(seed());
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await waitFor(() => expect(detail.editor.isEditable).toBe(false));
      expect(notice(detail.view)).not.toBeNull();
      await waitCentralMirror();
      await type(editor()!, "[C]");
      await waitEditor(() => detail.editor, "start.[C]");
      // 読むだけの欄に別の経路で文が入っても、詳細欄は保存しない。
      await type(detail.editor, "[X]");
      await saveCentral();
      await sleep(2_300);
      expect(h.saves).toEqual(["start.[C]"]);
      pane.unmount();
    });

    it("中央が登録した時点で、再描画を待たずに入力を止める", async () => {
      const detail = openDetail(seed());
      expect(detail.editor.isEditable).toBe(true);
      const claim = claimCenterBody("chronicle-event", EVENT_ID);
      expect(detail.editor.isEditable).toBe(false);
      act(() => claim.release());
      await waitFor(() => expect(detail.editor.isEditable).toBe(true));
    });

    it("中央で開いている間に題が保存されても、中央の本文の保存が通る", async () => {
      openDetail(seed());
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "[C]");
      // 年表のパネルは、本文を含まない保存を「本文なし」の版として知らせる。
      const baseVersion = Number(h.row!.version);
      const result = await uiUpdateEvent(
        { eventId: EVENT_ID, title: "renamed", baseVersion },
        { suppressDocumentNotification: true },
      );
      act(() => {
        announcePersistedBinding(
          { kind: "chronicle-event", id: EVENT_ID },
          createEditorInstanceId("panel"),
          {
            kind: "chronicle-event",
            id: EVENT_ID,
            loadedVersion: result.version,
          },
          undefined,
          undefined,
          baseVersion,
        );
      });
      await saveCentral();
      await waitFor(() => expect(saved()).toBe("start.[C]"));
      expect(h.row!.title).toBe("renamed");
      pane.unmount();
    });

    it("中央を閉じた後は、保存先から読み直してから編集できる", async () => {
      const detail = openDetail(seed());
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "[C]");
      await saveCentral();
      await waitFor(() => expect(saved()).toBe("start.[C]"));
      pane.unmount();
      await waitFor(
        () => expect(detailEditor(detail.view).isEditable).toBe(true),
        { timeout: 8_000 },
      );
      expect(notice(detail.view)).toBeNull();
      expect(detailEditor(detail.view).state.doc.textContent).toBe("start.[C]");
      await type(detailEditor(detail.view), "[D]");
      await waitFor(() => expect(saved()).toBe("start.[C][D]"), {
        timeout: 8_000,
      });
    });

    it.each([
      ["閉じる", false],
      // 閉じる時の保存と通知が無いので、欄は読み直しだけで版を知る。
      ["保存せずに閉じる", true],
    ])(
      "中央が開いている間に作り直された欄は、中央を%s後に保存先の本文と版を持つ",
      async (_label, discard) => {
        const stale = seed();
        const { pane, editor } = openCentral();
        await waitEditor(editor, "start.");
        await type(editor()!, "[C]");
        await saveCentral();
        await waitFor(() => expect(saved()).toBe("start.[C]"));
        // 残った自動保存が後から通知を出すと、版は通知で追いつく。出し切ってから。
        await sleep(2_300);
        // 年表の一覧の読み直しで欄が作り直される。渡る行は古いかもしれない。
        const detail = openDetail(stale);
        expect(detail.editor.isEditable).toBe(false);
        if (discard) {
          act(() => {
            discardDocumentInGroup(EVENT_ID, 0);
          });
        }
        pane.unmount();
        await waitFor(
          () => expect(detailEditor(detail.view).isEditable).toBe(true),
          { timeout: 8_000 },
        );
        expect(detailEditor(detail.view).state.doc.textContent).toBe(
          "start.[C]",
        );
        await type(detailEditor(detail.view), "[D]");
        await waitFor(() => expect(saved()).toBe("start.[C][D]"), {
          timeout: 8_000,
        });
      },
    );

    it("「保存せずに閉じる」で捨てた文は、詳細欄に残らず、保存もされない", async () => {
      const detail = openDetail(seed());
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await waitCentralMirror();
      await type(editor()!, "[X]");
      await waitEditor(() => detail.editor, "start.[X]");
      act(() => {
        discardDocumentInGroup(EVENT_ID, 0);
      });
      pane.unmount();
      await waitFor(
        () => expect(detailEditor(detail.view).isEditable).toBe(true),
        { timeout: 8_000 },
      );
      expect(detailEditor(detail.view).state.doc.textContent).toBe("start.");
      await type(detailEditor(detail.view), "[D]");
      await waitFor(() => expect(saved()).toBe("start.[D]"), {
        timeout: 8_000,
      });
      expect(h.saves).toEqual(["start.[D]"]);
    });

    it("詳細欄の保存に失敗した時は、中央は読まず、打った文は詳細欄に残る", async () => {
      const detail = openDetail(seed());
      h.failBody = true;
      await type(detail.editor, "[D]");
      const { pane, editor } = openCentral();
      await waitFor(() => expect(h.toasts).toContain(centerFailed()));
      expect(editor()?.state.doc.textContent ?? "").toBe("");
      await waitFor(() => expect(detail.editor.isEditable).toBe(true));
      expect(detail.editor.state.doc.textContent).toBe("start.[D]");
      expect(saved()).toBe("start.");
      h.failBody = false;
      pane.unmount();
    });

    it("外れた詳細欄の失敗下書きを再保存してから中央を開く", async () => {
      const detail = openDetail(seed());
      h.failBody = true;
      await type(detail.editor, "[D]");
      detail.view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      expect(saved()).toBe("start.");
      h.failBody = false;

      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.[D]");
      expect(saved()).toBe("start.[D]");
      pane.unmount();
    });

    it("失敗が続く間は中央を開かず通知し、回復の読み上げもしない", async () => {
      const detail = openDetail(seed());
      h.failBody = true;
      await type(detail.editor, "[D]");
      detail.view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));

      const { pane, editor } = openCentral();
      await waitFor(() => expect(h.toasts).toContain(centerFailed()));
      expect(editor()?.state.doc.textContent ?? "").toBe("");
      expect(getAnnouncerState().polite).not.toContain(
        i18next.t("autoSave.recovered"),
      );
      expect(saved()).toBe("start.");
      pane.unmount();
    });

    it("再作成された欄の新しい本文を残し、古い下書きの全 flush は拒否する", async () => {
      await failedThenRecreated();
      h.failBody = false;

      await expect(flushAllAutoSaves()).rejects.toThrow();

      expect(saved()).toBe("start.[E]");
    });

    it("保存先の題だけ変わり版が進んだ場合は、外れた本文の下書きを保存する", async () => {
      const detail = openDetail(seed());
      h.failBody = true;
      await type(detail.editor, "[D]");
      detail.view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      expect(saved()).toBe("start.");

      await uiUpdateEvent(
        { eventId: EVENT_ID, title: "名前変更", baseVersion: 0 },
        { suppressDocumentNotification: true },
      );
      expect(h.row!.version).toBe(1);
      expect(saved()).toBe("start.");
      h.failBody = false;
      await flushAllAutoSaves();
      expect(saved()).toBe("start.[D]");
      expect(h.row!.title).toBe("名前変更");
    });

    it("外部編集の競合が残る下書きがある時は、中央は読まない", async () => {
      const detail = openDetail(seed());
      await type(detail.editor, "[D]");
      pushOutsideWrite("outside.");
      const { pane, editor } = openCentral();
      await waitFor(() => expect(h.toasts).toContain(centerFailed()));
      expect(editor()?.state.doc.textContent ?? "").toBe("");
      expect(detail.editor.state.doc.textContent).toBe("start.[D]");
      expect(saved()).toBe("outside.");
      pane.unmount();
    });

    it("保持の保存に失敗して外れた下書きは、flush ではなく次の明示的な保持で保存できる", async () => {
      const detail = openDetail(seed());
      await type(detail.editor, "[D]");
      pushOutsideWrite("outside.");
      h.failBody = true;
      await act(async () => {
        fireEvent.click(
          detail.view.container.querySelector(
            '[data-testid="external-edit-keep"]',
          ) as HTMLButtonElement,
        );
      });
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      detail.view.unmount();
      await sleep(40);
      h.failBody = false;

      await expect(flushAllAutoSaves()).rejects.toThrow();
      expect(saved()).toBe("outside.");
      const reopened = openDetail(h.row as unknown as EventRow);
      await waitFor(() =>
        expect(detailEditor(reopened.view).getText()).toBe("start.[D]"),
      );
      await clickKeep(reopened.view);
      await waitFor(() => expect(saved()).toBe("start.[D]"));
    });

    const clickKeep = (view: ReturnType<typeof openDetail>["view"]) =>
      act(async () => {
        fireEvent.click(
          view.container.querySelector(
            '[data-testid="external-edit-keep"]',
          ) as HTMLButtonElement,
        );
      });
    const conflicts = () => useExternalWriteStore.getState().conflicts;

    it("未編集で「自分の版を残す」を選んだ後に打っても、外の本文を黙って上書きせず帯で選ぶ", async () => {
      const detail = openDetail(seed());
      pushOutsideWrite("outside.");
      await clickKeep(detail.view);
      await waitFor(() => expect(conflicts()).toEqual([]));
      expect(h.saves).toEqual([]);

      await type(detail.editor, "[D]");
      await waitFor(() => expect(conflicts()).toHaveLength(1), {
        timeout: 8_000,
      });
      expect(saved()).toBe("outside.");
      expect(detail.editor.state.doc.textContent).toBe("start.[D]");

      await clickKeep(detail.view);
      await waitFor(() => expect(conflicts()).toEqual([]));
      expect(saved()).toBe("start.[D]");
    });

    it("打って戻した後の「自分の版を残す」は、外の本文を書き換えない", async () => {
      const detail = openDetail(seed());
      await type(detail.editor, "[D]");
      act(() => {
        const end = detail.editor.state.doc.content.size - 1;
        detail.editor.commands.deleteRange({ from: end - 3, to: end });
      });
      expect(detail.editor.state.doc.textContent).toBe("start.");
      pushOutsideWrite("outside.");
      await clickKeep(detail.view);
      await waitFor(() => expect(conflicts()).toEqual([]));
      await sleep(2_400);

      expect(h.saves).toEqual([]);
      expect(saved()).toBe("outside.");
    });

    it.each(["打ち足した", "変換中の"])(
      "「自分の版を残す」の読みを待つ間に%s時は、何も書かず帯を残す",
      async (kind) => {
        const detail = openDetail(seed());
        await type(detail.editor, "[D]");
        pushOutsideWrite("outside.");
        let finishRead!: () => void;
        h.readGate = new Promise<void>((resolve) => {
          finishRead = resolve;
        });
        await clickKeep(detail.view);
        if (kind === "打ち足した") await type(detail.editor, "[E]");
        else fireEvent.compositionStart(detail.editor.view.dom);
        h.readGate = null;
        await act(async () => finishRead());
        await sleep(2_400);

        expect(h.saves).toEqual([]);
        expect(saved()).toBe("outside.");
        expect(conflicts()).toHaveLength(1);

        fireEvent.compositionEnd(detail.editor.view.dom);
        await clickKeep(detail.view);
        await waitFor(() => expect(conflicts()).toEqual([]));
        expect(saved()).toBe(
          kind === "打ち足した" ? "start.[D][E]" : "start.[D]",
        );
      },
    );

    /** 打って外した欄の失敗が、開き直した欄で打った後に決まる。 */
    async function failedThenRecreated() {
      const detail = openDetail(seed());
      let release!: () => void;
      h.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.failBody = true;
      await type(detail.editor, "[D]");
      detail.view.unmount();
      const recreated = openDetail(h.row as unknown as EventRow);
      await type(recreated.editor, "[E]");
      h.gate = null;
      await act(async () => release());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      h.attempts.length = 0;
    }

    it("開き直した欄の保存が済むまで、外れた下書きを保存し直さない", async () => {
      await failedThenRecreated();
      h.failBody = false;
      let release!: () => void;
      h.gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const { pane } = openCentral();
      await waitFor(() => expect(h.attempts.length).toBeGreaterThan(0));
      await sleep(80);
      expect(h.attempts).toEqual(["start.[E]"]);

      h.gate = null;
      await act(async () => release());
      await waitFor(() => expect(h.toasts).toContain(centerFailed()));
      expect(saved()).toBe("start.[E]");
      pane.unmount();
    });

    it("開き直した欄の保存が失敗した時は、外れた下書きを保存し直さない", async () => {
      await failedThenRecreated();

      const { pane } = openCentral();
      await waitFor(() => expect(h.toasts).toContain(centerFailed()));

      expect(h.attempts).toEqual(["start.[E]"]);
      pane.unmount();
    });

    it("詳細欄の帯の「自分の版を残す」は、中央の本文を残す", async () => {
      const detail = openDetail(seed());
      const { pane, editor } = openCentral();
      await waitEditor(editor, "start.");
      await type(editor()!, "[C]");
      pushOutsideWrite("outside.");
      const keep = detail.view.container.querySelector(
        '[data-testid="external-edit-keep"]',
      ) as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(keep);
      });
      await waitFor(
        () => expect(useExternalWriteStore.getState().conflicts).toEqual([]),
        { timeout: 8_000 },
      );
      await saveCentral();
      await waitFor(() => expect(saved()).toBe("start.[C]"), {
        timeout: 8_000,
      });
      pane.unmount();
    });

    it.each(["詳細欄の帯", "中央の受け口"])(
      "打っていない中央は、%sの「自分の版を残す」で外の本文を書き換えず、打った後は帯で選ぶ",
      async (face) => {
        const detail = openDetail(seed());
        const { pane, editor } = openCentral();
        await waitEditor(editor, "start.");
        pushOutsideWrite("outside.");
        // 中央の帯はこの試験では描かないので、帯が呼ぶ受け口を直接呼ぶ。
        const keep = () =>
          act(async () => {
            if (face === "詳細欄の帯") {
              fireEvent.click(
                detail.view.container.querySelector(
                  '[data-testid="external-edit-keep"]',
                ) as HTMLButtonElement,
              );
              return;
            }
            const documentKey = {
              kind: "chronicle-event",
              id: EVENT_ID,
            } as const;
            await keepMineInStandaloneEditor(documentKey);
            useExternalWriteStore.getState().shiftConflict(documentKey);
          });
        const conflicts = () => useExternalWriteStore.getState().conflicts;
        // この試験の自動保存は時間では走らないので、流して確かめる。
        const flush = () =>
          act(async () => {
            await flushAllAutoSaves().catch(() => {});
          });

        await keep();
        await waitFor(() => expect(conflicts()).toEqual([]));
        await flush();
        expect(h.saves).toEqual([]);
        expect(saved()).toBe("outside.");

        await type(editor()!, "[C]");
        await flush();
        expect(saved()).toBe("outside.");
        expect(conflicts()).toHaveLength(1);
        expect(editor()!.state.doc.textContent).toBe("start.[C]");

        await keep();
        await waitFor(() => expect(conflicts()).toEqual([]));
        await flush();
        expect(saved()).toBe("start.[C]");
        pane.unmount();
      },
    );

    it("中央が読んだ後は、詳細欄に残った本文の予約を書かない", async () => {
      const detail = openDetail(seed());
      await type(detail.editor, "[D]");
      const claim = claimCenterBody("chronicle-event", EVENT_ID);
      act(() => claim.takeOver());
      await sleep(2_400);
      expect(h.saves).toEqual([]);
      act(() => claim.release());
    });
  },
);

describe(
  "保存できなかった詳細を、開き直した欄に戻す（問 90）",
  { timeout: 35_000 },
  () => {
    const keepButton = (view: View) =>
      view.container.querySelector(
        '[data-testid="external-edit-keep"]',
      ) as HTMLButtonElement | null;
    const row = () => h.row as unknown as EventRow;
    async function waitDetail(view: View, text: string) {
      await waitFor(
        () => expect(detailEditor(view).state.doc.textContent).toBe(text),
        { timeout: 8_000, interval: 10 },
      );
    }
    /** 打って、保存に失敗したまま欄を外す。 */
    async function leaveFailedDraft(event: EventRow, text = "[D]") {
      const detail = openDetail(event);
      h.failBody = true;
      await type(detail.editor, text);
      const toasts = h.toasts.length;
      detail.view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts));
      h.failBody = false;
    }
    function changeOutside(text: string) {
      h.row = {
        ...h.row!,
        detail: doc(text),
        version: Number(h.row!.version) + 1,
      };
    }

    it("開き直した欄に戻り、保存される。後の全 flush も通る", async () => {
      await leaveFailedDraft(seed());
      expect(saved()).toBe("start.");

      const reopened = openDetail(row());

      await waitDetail(reopened.view, "start.[D]");
      await waitFor(() => expect(saved()).toBe("start.[D]"), {
        timeout: 8_000,
      });
      await flushAllAutoSaves();
      expect(saved()).toBe("start.[D]");
    });

    it("戻した後はそのまま続きを書ける", async () => {
      await leaveFailedDraft(seed());
      const reopened = openDetail(row());
      await waitDetail(reopened.view, "start.[D]");

      await type(detailEditor(reopened.view), "[E]");
      await flushAllAutoSaves();

      expect(saved()).toBe("start.[D][E]");
    });

    it("保存先が変わっていた時は帯を出し、「保持」で戻した文を保存する", async () => {
      await leaveFailedDraft(seed());
      changeOutside("outside.");

      const reopened = openDetail(row());

      await waitDetail(reopened.view, "start.[D]");
      await waitFor(() => expect(keepButton(reopened.view)).not.toBeNull());
      expect(saved()).toBe("outside.");
      await act(async () => {
        fireEvent.click(keepButton(reopened.view)!);
      });
      await waitFor(() => expect(saved()).toBe("start.[D]"), {
        timeout: 8_000,
      });
    });

    it("帯で「DB から再読み込み」を選ぶと、戻した文を捨てて保存先を出す", async () => {
      await leaveFailedDraft(seed());
      changeOutside("outside.");
      const reopened = openDetail(row());
      await waitFor(() => expect(keepButton(reopened.view)).not.toBeNull());

      await act(async () => {
        fireEvent.click(
          reopened.view.container.querySelector(
            '[data-testid="external-edit-reload"]',
          ) as HTMLButtonElement,
        );
      });

      await waitDetail(reopened.view, "outside.");
      await flushAllAutoSaves();
      expect(saved()).toBe("outside.");
    });

    it("戻した直後の保存が失敗しても、後の保存は保存先と比べてから書く", async () => {
      await leaveFailedDraft(seed());
      h.failBody = true;
      const toasts = h.toasts.length;
      const reopened = openDetail(row());
      await waitDetail(reopened.view, "start.[D]");
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts));
      changeOutside("outside.");
      h.failBody = false;

      await expect(flushAllAutoSaves()).rejects.toThrow();

      expect(saved()).toBe("outside.");
      await waitFor(() => expect(keepButton(reopened.view)).not.toBeNull());
    });

    it("開き直した後で失敗が決まった下書きも、未編集の欄には戻る", async () => {
      const detail = openDetail(seed());
      let release!: () => void;
      h.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.failBody = true;
      await type(detail.editor, "[D]");
      detail.view.unmount();
      const reopened = openDetail(row());
      await waitDetail(reopened.view, "start.");

      h.gate = null;
      await act(async () => release());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      h.failBody = false;

      await waitDetail(reopened.view, "start.[D]");
      await act(async () => flushAllAutoSaves());
      expect(saved()).toBe("start.[D]");
    });

    it("打ち始めた後で失敗が決まった下書きは、次に開き直した時に戻る", async () => {
      const detail = openDetail(seed());
      let release!: () => void;
      h.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.failBody = true;
      await type(detail.editor, "[D]");
      detail.view.unmount();
      const second = openDetail(row());
      await type(second.editor, "[E]");
      h.gate = null;
      await act(async () => release());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      h.failBody = false;
      expect(second.editor.state.doc.textContent).toBe("start.[E]");
      await act(async () => flushAllAutoSaves().catch(() => {}));
      expect(saved()).toBe("start.[E]");
      second.view.unmount();

      const third = openDetail(row());

      await waitDetail(third.view, "start.[D]");
      await waitFor(() => expect(keepButton(third.view)).not.toBeNull());
      expect(saved()).toBe("start.[E]");
    });

    it("同じ欄の下書きが 2 件残る時は新しい方を戻し、古い方は次の開き直しで戻る", async () => {
      const first = openDetail(seed());
      let release!: () => void;
      h.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.failBody = true;
      await type(first.editor, "[D]");
      first.view.unmount();
      const second = openDetail(row());
      await type(second.editor, "[E]");
      h.gate = null;
      await act(async () => release());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(0));
      const toasts = h.toasts.length;
      second.view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts));
      h.failBody = false;

      const third = openDetail(row());
      await waitDetail(third.view, "start.[E]");
      await waitFor(() => expect(saved()).toBe("start.[E]"), {
        timeout: 8_000,
      });
      third.view.unmount();
      const fourth = openDetail(row());

      await waitDetail(fourth.view, "start.[D]");
      await waitFor(() => expect(keepButton(fourth.view)).not.toBeNull());
      expect(saved()).toBe("start.[E]");
    });

    it("切替などで予約が止まる間は移さず、下書きは残る", async () => {
      await leaveFailedDraft(seed());
      const lease = acquireQuiescenceLease("project-load");
      const reopened = openDetail(row());
      await sleep(80);
      expect(reopened.editor.state.doc.textContent).toBe("start.");
      reopened.view.unmount();
      lease.release();

      const next = openDetail(row());

      await waitDetail(next.view, "start.[D]");
      await waitFor(() => expect(saved()).toBe("start.[D]"), {
        timeout: 8_000,
      });
    });

    it("戻した下書きの帯が出ている間は、中央は本文を読まない", async () => {
      await leaveFailedDraft(seed());
      changeOutside("outside.");
      const reopened = openDetail(row());
      await waitFor(() => expect(keepButton(reopened.view)).not.toBeNull());

      const { pane, editor } = openCentral();

      await waitFor(() => expect(h.toasts).toContain(centerFailed()));
      expect(editor()?.state.doc.textContent ?? "").toBe("");
      expect(reopened.editor.state.doc.textContent).toBe("start.[D]");
      expect(saved()).toBe("outside.");
      pane.unmount();
    });

    it("中央のタブがその本文を持つ間は戻さない", async () => {
      await leaveFailedDraft(seed());
      const claim = claimCenterBody("chronicle-event", EVENT_ID);

      const reopened = openDetail(row());
      await sleep(80);

      expect(reopened.editor.state.doc.textContent).toBe("start.");
      expect(saved()).toBe("start.");
      act(() => claim.release());
      reopened.view.unmount();
      const next = openDetail(row());
      await waitDetail(next.view, "start.[D]");
    });

    it("再読み込みを読んでいる間に失敗が決まった下書きは移さず、次の開き直しで戻す", async () => {
      const first = openDetail(seed());
      let failSave!: () => void;
      h.gate = new Promise<void>((resolve) => (failSave = resolve));
      h.failBody = true;
      await type(first.editor, "[D]");
      first.view.unmount();
      // 外れた側の保存が書込みで待つまで進める（読みを止める前に）。
      await waitFor(() => expect(h.attempts).toContain("start.[D]"));
      const second = openDetail(row());
      let finishRead!: () => void;
      h.readGate = new Promise<void>((resolve) => (finishRead = resolve));
      act(() =>
        useExternalWriteStore
          .getState()
          .bumpReloadNonce({ kind: "chronicle-event", id: EVENT_ID }),
      );

      const toasts = h.toasts.length;
      await act(async () => failSave());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts));
      h.gate = null;
      h.failBody = false;
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
      h.readGate = null;
      await act(async () => finishRead());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));

      // 表示と保存先は食い違わない。
      expect(saved()).toBe("start.");
      expect(detailEditor(second.view).state.doc.textContent).toBe("start.");
      second.view.unmount();

      const third = openDetail(row());
      await waitDetail(third.view, "start.[D]");
      await waitFor(() => expect(saved()).toBe("start.[D]"), {
        timeout: 8_000,
      });
    });

    it("中央を閉じて読み直す間に失敗が決まった下書きは移さず、次の開き直しで戻す", async () => {
      const first = openDetail(seed());
      let failSave!: () => void;
      h.gate = new Promise<void>((resolve) => (failSave = resolve));
      h.failBody = true;
      await type(first.editor, "[D]");
      first.view.unmount();
      await waitFor(() => expect(h.attempts).toContain("start.[D]"));
      const second = openDetail(row());
      let finishRead!: () => void;
      h.readGate = new Promise<void>((resolve) => (finishRead = resolve));
      // 中央が読んでから閉じた：詳細欄は読み直すまで書かない。
      const claim = claimCenterBody("chronicle-event", EVENT_ID);
      act(() => claim.takeOver());
      act(() => claim.release());

      const toasts = h.toasts.length;
      await act(async () => failSave());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts));
      h.gate = null;
      h.failBody = false;
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
      expect(saved()).toBe("start.");
      expect(detailEditor(second.view).state.doc.textContent).toBe("start.");
      h.readGate = null;
      await act(async () => finishRead());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
      expect(saved()).toBe("start.");
      second.view.unmount();

      const third = openDetail(row());
      await waitDetail(third.view, "start.[D]");
      await waitFor(() => expect(saved()).toBe("start.[D]"), {
        timeout: 8_000,
      });
    });

    it("戻した欄を外した後に保存先が変わると書かず、知らせは既存の日本語の文", async () => {
      await leaveFailedDraft(seed());
      h.failBody = true;
      let toasts = h.toasts.length;
      const reopened = openDetail(row());
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
        timeout: 8_000,
      });
      toasts = h.toasts.length;
      reopened.view.unmount();
      await waitFor(() => expect(h.toasts.length).toBeGreaterThan(toasts), {
        timeout: 8_000,
      });
      h.failBody = false;
      changeOutside("outside.");
      h.toasts.length = 0;

      await act(async () => {
        await flushAllAutoSaves().catch(() => {});
      });

      expect(saved()).toBe("outside.");
      expect(h.toasts).toContain(i18next.t("codex.detail.editConflict"));
      expect(h.toasts.join()).not.toContain("detached");
      // 下書きは残り、開き直すと欄に出て帯で選べる。
      const third = openDetail(row());
      await waitDetail(third.view, "start.[D]");
      await waitFor(() => expect(keepButton(third.view)).not.toBeNull());
    });
  },
);
