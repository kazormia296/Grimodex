import {
  getLoadedProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { getTableColumns } from "drizzle-orm";
import { onTestFinished, vi } from "vitest";
import { codexEntryPhases, type CodexEntryPhase } from "@/db/schema";

// Drizzle の読取りと phase.update の版拒否だけを IPC 境界で再現する。
export function phaseBoundary(
  read: (id: string) => CodexEntryPhase,
  write: (row: CodexEntryPhase) => void,
) {
  type Patch = Partial<CodexEntryPhase> & {
    phaseId: string;
    baseVersion: number;
  };
  const project = getLoadedProjectId();
  const workspace = getCurrentWorkspaceIdentity();
  onTestFinished(() => {
    vi.unstubAllGlobals();
    publishCurrentProjectId(project);
    setCurrentWorkspaceIdentity(workspace);
  });
  publishCurrentProjectId("project-1");
  setCurrentWorkspaceIdentity({ path: "/phase-summary.gdx", openRevision: 1 });
  const calls: Patch[] = [];
  const reads =
    vi.fn<(id: string) => CodexEntryPhase | Promise<CodexEntryPhase>>(read);
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args: { sql?: string; params?: string[]; payload: Patch },
    ) => {
      if (command === "db_execute") {
        if (args.sql?.includes('from "codex_entry_phases"')) {
          const phase = await reads(args.params![0]);
          const row = Object.fromEntries(
            Object.entries(getTableColumns(codexEntryPhases)).map(
              ([k, col]) => [col.name, phase[k as keyof CodexEntryPhase]],
            ),
          );
          return { ok: true, value: { rows: [row] } };
        }
        const rows = args.sql?.includes('from "codex_entries"')
          ? [{ project_id: "project-1" }]
          : [];
        return { ok: true, value: { rows } };
      }
      if (command === "codex_mutate") {
        const patch = args.payload;
        calls.push(patch);
        const row = read(patch.phaseId);
        if (patch.baseVersion !== row.version)
          return { ok: false, error: "version conflict" };
        const version = row.version + 1;
        const next = { ...row, version };
        if (patch.label !== undefined) next.label = patch.label;
        if (patch.summaryOverride !== undefined)
          next.summaryOverride = patch.summaryOverride;
        if (patch.contentOverride !== undefined)
          next.contentOverride = patch.contentOverride;
        write(next);
        return { ok: true, value: { version } };
      }
      return { ok: true, value: null };
    },
  });
  return { calls, reads };
}

export const literal = '{"type":"doc"}';

export function marked(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [{ type: "authorship", attrs: { source: "ai" } }],
          },
        ],
      },
    ],
  });
}

export const summaryCases = [
  { kind: "P", raw: "甲\r\n乙\r丙", plain: "甲\n乙\n丙" },
  { kind: "M", raw: marked(` ${literal} `), plain: ` ${literal} ` },
  { kind: "N", raw: null, plain: "A" },
  { kind: "E", raw: "", plain: "" },
].flatMap((row) => [
  { ...row, result: "=" },
  { ...row, result: "≠" },
]);
