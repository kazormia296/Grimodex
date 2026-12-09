// @vitest-environment happy-dom
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Editor } from "@tiptap/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { getTableColumns, getTableName } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  codexEntryPhases,
  codexPhaseDetailOverrides,
  codexTypes,
} from "@/db/schema";
import {
  discardAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { CodexEntry } from "../api";
import { usePhaseStore } from "../phaseStore";
import { DetailsSection } from "./DetailsSection";

const sqlite = process.getBuiltinModule("node:sqlite");
const entry = {
  id: "entry-1",
  projectId: "project-1",
  type: "character",
} as CodexEntry;
const phaseId = "phase-1";
const label = "第一部";
const original = "最初の値";
const local = "入力した値";
const remote = "外で保存した値";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
let db: DatabaseSync;

// Only the native IPC boundary is replaced. Check the persisted version at
// dispatch time, as both native writers do.
const mutate = vi.fn((payload: Record<string, SQLInputValue>) => {
  const phase = payload.operation === "phase.aggregate";
  expect(payload.operation).toBe(
    phase ? "phase.aggregate" : "detail.value.upsert",
  );
  const row = phase
    ? db
        .prepare("SELECT version FROM codex_entry_phases WHERE id = ?")
        .get(payload.phaseId)
    : db
        .prepare(
          "SELECT version FROM codex_detail_values WHERE entry_id = ? AND definition_id = ?",
        )
        .get(payload.entryId, payload.definitionId);
  if (row && row.version !== payload.baseVersion)
    return {
      ok: false,
      error: phase ? "phase version conflict" : "detail value version conflict",
    };
  throw new Error("Expected a write against the stale version");
});

beforeEach(() => {
  db = new sqlite.DatabaseSync(":memory:");
  for (const table of [
    codexEntries,
    codexDetailDefinitions,
    codexDetailValues,
    codexEntryPhases,
    codexPhaseDetailOverrides,
    codexTypes,
  ]) {
    const columns = Object.values(getTableColumns(table)).map(
      (col) => '"' + col.name + '"',
    );
    db.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
  }
  db.prepare("INSERT INTO codex_entries (id, project_id) VALUES (?, ?)").run(
    entry.id,
    entry.projectId,
  );
  db.prepare(
    `INSERT INTO codex_detail_definitions
    (id, project_id, type_slug, name, field_type, sort_order, include_in_context, version)
    VALUES ('field-1', ?, ?, '口調', 'text', 0, 0, 0)`,
  ).run(entry.projectId, entry.type);
  db.prepare(
    `INSERT INTO codex_detail_values
    (id, entry_id, definition_id, value, version) VALUES ('value-1', ?, 'field-1', ?, 1)`,
  ).run(entry.id, doc(original));
  db.prepare(
    "INSERT INTO codex_entry_phases (id, entry_id, label, version) VALUES (?, ?, ?, 1)",
  ).run(phaseId, entry.id, label);
  db.prepare(
    "INSERT INTO codex_phase_detail_overrides VALUES (?, 'field-1', ?)",
  ).run(phaseId, original);

  mutate.mockClear();
  usePhaseStore.getState().resetForProject();
  publishCurrentProjectId(entry.projectId);
  setCurrentWorkspaceIdentity({
    path: "/detail-conflict-test.gdx",
    openRevision: 1,
  });
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      invoke: async (
        command: string,
        args: {
          sql: string;
          params: SQLInputValue[];
          payload: Record<string, SQLInputValue>;
        },
      ) => {
        if (command === "db_execute") {
          // Preserve duplicate SELECT columns in the joined detail read.
          const rows = db
            .prepare(`SELECT * FROM (${args.sql})`)
            .all(...args.params);
          return { ok: true, value: { rows } };
        }
        if (command === "codex_mutate") return mutate(args.payload);
        throw new Error(`Unexpected IPC: ${command}`);
      },
    },
  });
});

afterEach(async () => {
  discardAllAutoSaves();
  await act(async () => cleanup());
  usePhaseStore.getState().resetForProject();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  Reflect.deleteProperty(window, "grimodex");
  db.close();
  vi.useRealTimers();
});

function textEditor() {
  const dom = screen
    .getByTestId("detail-field-field-1")
    .querySelector(".ProseMirror");
  expect(dom).not.toBeNull();
  return (dom as HTMLElement & { editor: Editor }).editor;
}

async function saveOutcome() {
  let failure: unknown;
  await act(async () => {
    try {
      await flushStrictQuiescence();
    } catch (error) {
      failure = error;
    }
  });
  return failure;
}

const expectedSaveFailure = expect.objectContaining({
  name: "StrictQuiescenceError",
  failures: expect.arrayContaining([
    expect.objectContaining({ stage: "autosave" }),
  ]),
});

it("文字欄の自動保存が競合しても、保存待ちと再表示時の入力を残す", async () => {
  const view = render(<DetailsSection entry={entry} />);
  await waitFor(() => expect(textEditor().getText()).toBe(original));
  vi.useFakeTimers();
  act(() => {
    textEditor().commands.setContent(JSON.parse(doc(local)));
  });
  expect(textEditor().getText()).toBe(local);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);

  db.prepare(
    "UPDATE codex_detail_values SET value = ?, version = version + 1 WHERE id = 'value-1'",
  ).run(doc(remote));
  await act(() => vi.advanceTimersByTimeAsync(2000));
  vi.useRealTimers();
  expect(mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      operation: "detail.value.upsert",
      baseVersion: 1,
      value: doc(local),
    }),
  );
  expect(mutate).toHaveReturnedWith({
    ok: false,
    error: "detail value version conflict",
  });

  const failure = await saveOutcome();
  const pending = hasAnyPendingOrFailedAutoSave();
  expect(textEditor().getText()).toBe(local);
  view.unmount();
  render(<DetailsSection entry={entry} />);
  await waitFor(() => expect(textEditor().getText()).not.toBe(""));
  expect({
    saveFailure: failure,
    pending,
    reopened: textEditor().getText(),
  }).toEqual({
    saveFailure: expectedSaveFailure,
    pending: true,
    reopened: local,
  });
});
