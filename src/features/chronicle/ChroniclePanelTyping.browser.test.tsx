/**
 * 年表の出来事の詳細欄で打ち続ける間の自動保存（実 Chromium）。
 * 保存の後の一覧の読み直しで欄が作り直されると、フォーカスが外れ、続きの打鍵が消える。
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp, userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { events } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { ChroniclePanel } from "./ChroniclePanel";
import { useChronicleStore } from "./chronicleStore";

const STAMP = "2026-01-01T00:00:00.000Z";
const WORKSPACE = "/chronicle-typing.gdx";

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const docText = (raw: string) =>
  (JSON.parse(raw) as { content: { content?: { text?: string }[] }[] }).content
    .map((block) => (block.content ?? []).map((n) => n.text ?? "").join(""))
    .join("");

// cdp() の型は playwright の型を引き込むと全体の型検査が変わるので、使う口だけ書く。
const devtools = () =>
  cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>;
  };
const compose = (text: string) =>
  devtools().send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
const commit = (text: string) => devtools().send("Input.insertText", { text });
const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

function makeRow(id: string, projectId: string) {
  return {
    id,
    projectId,
    version: 0,
    title: `title ${id}`,
    detail: doc("body"),
    kind: "generic",
    ordinal: "a0",
    precision: "exact",
    startGranularity: "none",
    endGranularity: "none",
    secret: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
  } as Record<string, unknown> & {
    id: string;
    projectId: string;
    version: number;
    title: string;
    detail: string;
  };
}

async function open() {
  const row = makeRow("event-1", "project-1");
  const rows = [row, makeRow("event-2", "project-2")];
  const saved: string[] = [];
  const columns = Object.entries(getTableColumns(events));
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args?: {
        sql?: string;
        params?: unknown[];
        payload?: Record<string, unknown>;
      },
    ) => {
      if (command === "db_execute") {
        const sql = args!.sql!;
        if (!sql.startsWith("select ") || !sql.includes('from "events"'))
          return { ok: true, value: { rows: [] } };
        // 実際の読み直しと同じく、少し時間がかかる。
        await new Promise((resolve) => setTimeout(resolve, 60));
        const selected = sql.slice(7, sql.indexOf(" from ")).split(", ");
        return {
          ok: true,
          value: {
            rows: rows
              .filter((r) => args!.params!.includes(r.projectId))
              .map((r) =>
                Object.fromEntries(
                  selected.map((field) => {
                    const name = /"([^"]+)"$/.exec(field)![1]!;
                    const key = columns.find(([, c]) => c.name === name)![0];
                    return [name, r[key] ?? null];
                  }),
                ),
              ),
          },
        };
      }
      if (command === "event_get_version")
        return { ok: true, value: row.version };
      if (command === "event_update") {
        const payload = args!.payload!;
        if (payload.baseVersion !== row.version)
          return { ok: false, error: "event version conflict" };
        for (const [field] of columns) {
          if (payload[field] !== undefined) row[field] = payload[field];
        }
        row.version += 1;
        saved.push(
          payload.detail !== undefined ? docText(row.detail) : row.title,
        );
        return {
          ok: true,
          value: {
            entityId: row.id,
            version: row.version,
            changeEventUid: `event-${row.version}`,
            maintenanceTransactionId: `tx-${row.version}`,
            undoJournalId: `undo-${row.version}`,
          },
        };
      }
      if (command === "timelapse_append_batch")
        return { ok: true, value: { tailSequence: 1 } };
      return { ok: true, value: command === "editor_sticky_list" ? [] : null };
    },
  });
  publishCurrentProjectId("project-1");
  setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: WORKSPACE,
    activeWorkspacePath: WORKSPACE,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useProjectStore.setState({ currentProjectId: "project-1" });
  useTreeStore.setState({ projectId: "project-1", nodes: [] });

  const view = render(
    <div style={{ width: 1400, height: 800, display: "flex" }}>
      <ChroniclePanel />
    </div>,
  );
  await view.findAllByText("title event-1");
  act(() => useChronicleStore.getState().setSelectedEventId("event-1"));
  const inspector = await view.findByTestId("chronicle-inspector");
  const field = () =>
    view
      .queryByTestId("chronicle-inspector")
      ?.querySelector<HTMLElement>(".tiptap") ?? null;
  await waitFor(() => expect(field()?.textContent).toBe("body"));
  const dom = field()!;
  /** 欄が同じ要素のまま、フォーカスを持っている。 */
  const expectSameFocusedField = () => {
    expect(field()).toBe(dom);
    expect(dom.contains(document.activeElement)).toBe(true);
  };
  const focusEnd = async () => {
    await userEvent.click(dom);
    await userEvent.keyboard("{End}");
  };
  return {
    row,
    rows,
    saved,
    view,
    inspector,
    field,
    dom,
    focusEnd,
    expectSameFocusedField,
  };
}

const savedAs = (saved: string[], text: string) =>
  waitFor(() => expect(saved.at(-1)).toBe(text), { timeout: 8000 });

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  vi.unstubAllGlobals();
});

describe("年表の詳細欄で打ち続ける間の自動保存", () => {
  it("3 回の自動保存をまたいでも欄とカーソルが残り、打った分がすべて保存される", async () => {
    const w = await open();
    await w.focusEnd();
    await userEvent.keyboard(" a");
    let expected = "body a";
    for (const next of ["b", "c"]) {
      await savedAs(w.saved, expected);
      // 保存の直後（読み直しの間）と、その後に打つ。
      await userEvent.keyboard(next);
      await sleep(400);
      await userEvent.keyboard(next);
      expected += next + next;
      w.expectSameFocusedField();
    }
    await savedAs(w.saved, expected);
    // 途中に置いたカーソルは、保存の後も動かない。
    await userEvent.keyboard("{Home}X");
    await savedAs(w.saved, `X${expected}`);
    await sleep(300);
    await userEvent.keyboard("Y");
    await savedAs(w.saved, `XY${expected}`);
    w.expectSameFocusedField();
    expect(w.field()!.textContent).toBe(`XY${expected}`);
  }, 60_000);

  it("変換中の読みは保存せず、確定した後に保存する", async () => {
    const w = await open();
    await w.focusEnd();
    await userEvent.keyboard(" ");
    await compose("にほん");
    await sleep(3000);
    expect(w.saved).toEqual([]);
    w.expectSameFocusedField();
    await commit("日本");
    await savedAs(w.saved, "body 日本");
    expect(w.saved).toEqual(["body 日本"]);
    w.expectSameFocusedField();
  }, 30_000);

  it("題の変換中の読みも保存せず、保存の後もフォーカスが残る", async () => {
    const w = await open();
    const title = w.view.getByDisplayValue("title event-1") as HTMLInputElement;
    await userEvent.click(title);
    await userEvent.keyboard("{End} ");
    await compose("にほん");
    await sleep(1500);
    expect(w.saved.some((text) => text.includes("にほん"))).toBe(false);
    await commit("日本");
    await savedAs(w.saved, "title event-1 日本");
    await sleep(300);
    expect(title.isConnected).toBe(true);
    expect(document.activeElement).toBe(title);
  }, 30_000);

  it("通知の無い書き換えは、打っていない欄には取り込み、打った欄では帯で選ぶ", async () => {
    const w = await open();
    const rewrite = (text: string) => {
      w.row.detail = doc(text);
      w.row.version += 1;
      act(() => useChronicleStore.getState().bumpRevision());
    };
    rewrite("outside");
    await waitFor(() => expect(w.field()?.textContent).toBe("outside"));

    await userEvent.click(w.field()!);
    await userEvent.keyboard("{End} mine");
    rewrite("outside again");
    await waitFor(
      () =>
        expect(w.view.queryByTestId("external-edit-conflict")).not.toBeNull(),
      { timeout: 8000 },
    );
    expect(docText(w.row.detail)).toBe("outside again");
    expect(w.field()!.textContent).toBe("outside mine");
    expect(w.saved).toEqual([]);
  }, 30_000);

  it("出来事が無くなると、欄は残らない", async () => {
    const w = await open();
    w.rows.splice(0, 1);
    act(() => useChronicleStore.getState().bumpRevision());
    await waitFor(() =>
      expect(w.view.queryByTestId("chronicle-inspector")).toBeNull(),
    );
    expect(w.dom.isConnected).toBe(false);
  }, 30_000);

  it("作品を切り替えると、前の作品の欄は残らない", async () => {
    const w = await open();
    act(() => {
      publishCurrentProjectId("project-2");
      useTreeStore.setState({ projectId: "project-2", nodes: [] });
      useProjectStore.setState({ currentProjectId: "project-2" });
    });
    expect(w.view.queryByTestId("chronicle-inspector")).toBeNull();
    await w.view.findAllByText("title event-2");
    expect(w.dom.isConnected).toBe(false);
  }, 30_000);
});
