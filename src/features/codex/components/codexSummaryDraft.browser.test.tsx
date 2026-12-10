import { afterEach, beforeEach, expect, it } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import {
  summaryDocFromPlain,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { codexEntries } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { CodexDetailContent } from "./CodexDetailContent";

const initial: CodexEntry = {
  id: "summary-entry",
  projectId: "summary-project",
  type: "character",
  name: "Sample",
  summary: "Base",
  content: "",
  notes: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  icon: null,
  parentId: null,
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const draft = "Local draft";
const field = () => screen.getByTestId("codex-detail-summary");
const fillSummary = (value: string) =>
  act(() => userEvent.fill(field(), value));
const conflict = "external-edit-conflict";
const patches: { summary?: string; baseVersion?: number }[] = [];
let row: CodexEntry;

function markedSummary(model: string) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "Base",
            marks: [{ type: "authorship", attrs: { source: "ai", model } }],
          },
        ],
      },
    ],
  });
}

// 実 Chromium で詳細欄・store・api を動かし、DB 読取りと Native IPC だけを合成行で代用する。
const bridge = window as unknown as { grimodex?: unknown };
function installBridge() {
  bridge.grimodex = {
    shell: "electron",
    invoke: async (
      cmd: string,
      args?: {
        sql?: string;
        payload?: (typeof patches)[number];
      },
    ) => {
      if (cmd === "db_execute") {
        const rows = args?.sql?.includes('from "codex_entries"')
          ? [
              Object.fromEntries(
                Object.entries(getTableColumns(codexEntries)).map(
                  ([key, column]) => [
                    column.name,
                    row[key as keyof CodexEntry],
                  ],
                ),
              ),
            ]
          : [];
        return { ok: true, value: { rows } };
      }
      if (cmd === "codex_update" && args?.payload) {
        const { summary, baseVersion } = args.payload;
        patches.push({ summary, baseVersion });
        if (baseVersion !== row.version) {
          return {
            ok: false,
            error: `Codex entry '${row.id}' version conflict: expected ${baseVersion} but database has ${row.version}`,
          };
        }
        row = {
          ...row,
          // DR-M3-66: 同じ平文では保存値を変えない。
          summary:
            summary === undefined || summaryPlain(row.summary ?? "") === summary
              ? row.summary
              : summaryDocFromPlain(summary),
          version: row.version + 1,
        };
        return {
          ok: true,
          value: {
            entityId: row.id,
            version: row.version,
            changeEventUid: "browser-event",
            maintenanceTransactionId: "browser-tx",
            undoJournalId: "browser-undo",
          },
        };
      }
      return { ok: true, value: null };
    },
  };
}

async function openDetail() {
  const view = render(<CodexDetailContent entry={row} onDelete={() => {}} />);
  await act(async () => {
    useCodexStore.setState({ entries: [row], selectedEntry: row });
  });
  return view;
}

beforeEach(() => {
  patches.length = 0;
  installBridge();
  publishCurrentProjectId(initial.projectId);
  setCurrentWorkspaceIdentity({
    path: "/summary-browser.gdx",
    openRevision: 1,
  });
  useProjectStore.setState({ currentProjectId: initial.projectId });
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
});

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  useExternalWriteStore.getState().clear();
  delete bridge.grimodex;
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

async function detachAndReopen(
  view: Awaited<ReturnType<typeof openDetail>>,
  changed: Partial<CodexEntry>,
) {
  await fillSummary(draft);
  expect(field()).toHaveValue(draft);

  // 別窓が先に保存。離脱時の flush は旧版で拒まれ、下書きが預けられる。
  const baseVersion = row.version;
  row = { ...row, ...changed, version: baseVersion + 1 };
  patches.length = 0;
  await act(async () => view.unmount());
  expect(patches).toEqual([{ summary: draft, baseVersion }]);
  expect(row.version).toBe(baseVersion + 1);
  patches.length = 0;
  await openDetail();
}

it("出典だけが変わった新しい版を開き直すと既存の競合帯を出し、下書きを送らず残す", async () => {
  row = { ...initial, summary: markedSummary("mock/old") };
  const changed = markedSummary("mock/new");
  const view = await openDetail();
  expect(field()).toHaveValue("Base");
  await detachAndReopen(view, { summary: changed });

  expect(await screen.findByTestId(conflict)).toHaveTextContent(
    i18next.t("externalWrite.conflictBody"),
  );
  expect(field()).toHaveValue(draft);
  expect(patches).toEqual([]);
  expect(row.summary).toBe(changed);
});

it("無印の形式だけが変わった新しい版には取り戻した平文を送る", async () => {
  row = { ...initial };
  await detachAndReopen(await openDetail(), {
    summary: summaryDocFromPlain("Base"),
  });

  await waitFor(() =>
    expect(useCodexStore.getState().selectedEntry?.version).toBe(3),
  );
  expect(patches).toEqual([{ summary: draft, baseVersion: 2 }]);
  expect(field()).toHaveValue(draft);
  expect(screen.queryByTestId(conflict)).not.toBeInTheDocument();
});

it("同じ平文を送り直して出典が残った後も、次の取り戻しを保存できる", async () => {
  const marked = markedSummary("mock/one");
  row = { ...initial, summary: marked };
  const view = await openDetail();
  await fillSummary("Edit");
  await fillSummary("Base");
  await act(() => flushAllAutoSaves());
  expect(patches).toEqual([{ summary: "Base", baseVersion: 1 }]);
  expect(row.summary).toBe(marked);
  expect(row.version).toBe(2);

  await detachAndReopen(view, { notes: "Another field" });
  await waitFor(() =>
    expect(useCodexStore.getState().selectedEntry?.version).toBe(4),
  );
  expect(patches).toEqual([{ summary: draft, baseVersion: 3 }]);
  expect(field()).toHaveValue(draft);
  expect(screen.queryByTestId(conflict)).not.toBeInTheDocument();
});
