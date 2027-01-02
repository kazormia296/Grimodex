import type { Editor } from "@tiptap/core";
import { act, cleanup, waitFor } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { afterEach, expect, vi } from "vitest";
import { treeNodes } from "@/db/schema";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { _resetDocumentSaveCoordinatorForTests } from "./document/documentSaveCoordinator";
import { _resetRetainedEditorRecoveryDraftsForTests } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";

export const ID = "scene-date-save";
const columns = Object.entries(getTableColumns(treeNodes));

export function doc(value: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: value }] }],
  });
}

export function docText(raw: string) {
  return JSON.parse(raw)
    .content.flatMap(
      (block: { content?: { text?: string }[] }) => block.content ?? [],
    )
    .map((node: { text?: string }) => node.text)
    .join("");
}

function isBeatArray(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  try {
    return Array.isArray(JSON.parse(raw));
  } catch {
    return false;
  }
}

type WriteCommand =
  | "tree_node_patch"
  | "temporal_scene_patch"
  | "save_scene_body_bundle";

export function installSceneStorage(
  node: TreeNodeData,
  unplacedBeatsDoc: string,
) {
  const { id, projectId } = node;
  const row = {
    ...node,
    version: 0,
    content: doc("old body"),
    unplacedBeatsDoc,
  };
  const writes: { command: WriteCommand; payload: Record<string, unknown> }[] =
    [];
  const afterSelect = vi.fn();
  const beforeBodySave = vi.fn<() => string | undefined>();
  const afterWrite = vi.fn<(command: WriteCommand) => Promise<void>>();
  const readColumn = (name: string) => {
    // 場面の束縛（narrative_scene_scope_bindings）の識別値。書込みの直前の読みが参照する。
    if (name === "scene_incarnation_id") return `incarnation-${id}`;
    const column = columns.find(([, spec]) => spec.name === name);
    if (!column) throw new Error(`Unexpected scene column: ${name}`);
    return row[column[0] as keyof typeof row] ?? null;
  };
  const bridge = {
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
        if (!sql.startsWith("select ") || !sql.includes('from "tree_nodes"'))
          return { ok: true, value: { rows: [] } };
        if (
          args?.params?.some(
            (value) => value !== id && value !== projectId && value !== 1,
          )
        )
          throw new Error(`Unexpected scene query: ${sql}`);
        const result = Object.fromEntries(
          sql
            .slice(7, sql.indexOf(" from "))
            .split(", ")
            .map((field) => {
              const name = /"([^"]+)"$/.exec(field)?.[1];
              if (!name)
                throw new Error(`Unexpected scene selection: ${field}`);
              return [name, readColumn(name)];
            }),
        );
        afterSelect(result);
        return { ok: true, value: { rows: [result] } };
      }
      if (command === "temporal_scene_patch") {
        const payload = args!.payload!;
        writes.push({ command, payload });
        if (
          payload.targetId !== id ||
          payload.projectId !== projectId ||
          payload.baseVersion !== row.version
        )
          return { ok: false, error: "NEX_TEMPORAL_SCENE_VERSION_MISMATCH" };
        Object.assign(row, {
          chronicleStartTime: payload.startTime,
          chronicleStartMinute: payload.startMinute,
          chronicleStartGranularity: payload.startGranularity,
          chronicleEndTime: payload.endTime,
          chronicleEndMinute: payload.endMinute,
          chronicleEndGranularity: payload.endGranularity,
          chroniclePrecision: payload.precision,
          version: row.version + 1,
        });
        const value = {
          version: row.version,
          updatedAt: row.updatedAt,
          changeEventUid: `temporal-event-${row.version}`,
          maintenanceTransactionId: `temporal-tx-${row.version}`,
          undoJournalId: `temporal-undo-${row.version}`,
        };
        await afterWrite(command);
        return { ok: true, value };
      }
      if (command === "tree_node_patch") {
        const payload = args!.payload!;
        writes.push({ command, payload });
        if (
          payload.nodeId !== id ||
          payload.projectId !== projectId ||
          payload.baseVersion !== row.version
        )
          return { ok: false, error: "tree node version conflict" };
        Object.assign(row, payload.patch, { updatedAt: payload.updatedAt });
        if (payload.bumpVersion) row.version += 1;
        return { ok: true, value: { ...row } };
      }
      if (command === "save_scene_body_bundle") {
        const payload = args!.payload!;
        writes.push({ command, payload });
        if (
          payload.sceneId !== id ||
          payload.projectId !== projectId ||
          payload.baseVersion !== row.version
        )
          return {
            ok: false,
            error: `scene content conflict (baseVersion ${payload.baseVersion})`,
          };
        const error = beforeBodySave();
        if (error) return { ok: false, error };
        const writeBeats = isBeatArray(row.unplacedBeatsDoc);
        if (
          payload.unplacedBeatsDoc !== row.unplacedBeatsDoc &&
          !(writeBeats && isBeatArray(payload.unplacedBeatsDoc))
        ) {
          return {
            ok: false,
            error: "scene content conflict: unreadable unplaced beats",
          };
        }
        Object.assign(row, {
          content: payload.contentJson,
          ...(writeBeats && { unplacedBeatsDoc: payload.unplacedBeatsDoc }),
          version: row.version + 1,
          updatedAt: payload.updatedAt,
        });
        const value = {
          contentVersion: row.version,
          contentUpdatedAt: row.updatedAt,
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          foreshadowRows: [],
          dbTransactionCount: 1,
        };
        await afterWrite(command);
        return { ok: true, value };
      }
      if (
        command === "editor_sticky_list" ||
        command === "foreshadow_load_anchors_for_scene"
      )
        return { ok: true, value: [] };
      if (command === "list_annotations_for_scene")
        return { ok: true, value: { annotations: [] } };
      if (command === "timelapse_append_batch")
        return { ok: true, value: { tailSequence: 1 } };
      return { ok: true, value: null };
    },
  };
  vi.stubGlobal("grimodex", bridge);

  return {
    bridge,
    node,
    row,
    afterSelect,
    afterWrite,
    beforeBodySave,
    bodyWrites: () =>
      writes
        .filter(({ command }) => command === "save_scene_body_bundle")
        .map(({ payload }) => payload),
    writeCommands: () => writes.map(({ command }) => command),
    outsideWrite(patch: Partial<typeof row>, expectedVersion = row.version) {
      if (expectedVersion !== row.version)
        throw new Error("stale external write rejected");
      Object.assign(row, patch);
      row.version += 1;
    },
  };
}

export function editorIn(root: HTMLElement): Editor {
  const dom = root.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  expect(dom).toBeInTheDocument();
  return dom!.editor;
}

export function append(editor: Editor, value: string) {
  act(() => {
    editor.view.dom.dispatchEvent(new FocusEvent("focus"));
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
      type: "text",
      text: value,
    });
  });
}

export async function flush() {
  await act(async () => {
    await flushAllAutoSaves();
  });
}

export async function holdWriteResponse(
  storage: ReturnType<typeof installSceneStorage>,
  command: WriteCommand,
  start: () => Promise<void>,
) {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  storage.afterWrite.mockImplementationOnce(async (actual) => {
    expect(actual).toBe(command);
    await wait;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = start();
  });
  await waitFor(() => expect(storage.afterWrite).toHaveBeenCalledWith(command));
  return { pending, release };
}

const workspaceBeforeTests = getCurrentWorkspaceIdentity();
afterEach(() => {
  // unmount 時の再保存を次の試験に持ち越さないよう、cleanup より先に破棄する。
  discardAllAutoSaves();
  useInlineAiStore.getState().reset();
  cleanup();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
  useUnplacedBeatsStore.setState({ sceneBeats: {} });
  setCurrentWorkspaceIdentity(workspaceBeforeTests);
  vi.unstubAllGlobals();
});
