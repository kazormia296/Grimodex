import { act, cleanup, render, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setAutoApplyUnapplied } from "@/features/agent-writes/autoAcceptGate";
import {
  loadLatestProposedProse,
  loadProposedProseById,
} from "@/features/agent-writes/prose";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorPane } from "../EditorPane";
import { useEditorSessionStore } from "../editorSessionStore";
import { useEditorStore } from "../editorStore";
import type { SaveSceneBodyBundlePayload } from "../sceneBodyBundleApi";
import { useSceneContentStore } from "../sceneContentStore";
import { useTabStore } from "../tabStore";
import { useInlineAiStore } from "./inlineAiStore";

vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: vi.fn(),
  loadProposedProseById: vi.fn(),
}));
vi.mock("@/features/settings/hooks/useEditorSettings", async (original) => {
  const actual =
    await original<
      typeof import("@/features/settings/hooks/useEditorSettings")
    >();
  return {
    ...actual,
    useEditorSettings: () => ({
      ...actual.useEditorSettings(),
      autoSaveDelay: 60_000,
    }),
  };
});
vi.mock("@/features/revision/autoRevisionScheduler", async (original) => ({
  ...(await original<
    typeof import("@/features/revision/autoRevisionScheduler")
  >()),
  scheduleAutoRevision: vi.fn(() => false),
}));

const projectId = "project-notice";
const sceneId = "scene-notice";
const other = "other-scene";
const original = "窓が開いていた。";
const otherText = "日が暮れた。";
const stagingId = "proposal-notice";
const tabs = useTabStore.getState;
const diff = () => document.querySelector(".tiptap.ProseMirror .diff-add");

function Workspace() {
  const id = useTabStore((state) => state.activeTabId);
  return (
    id && (
      <EditorPane
        nodeId={id}
        contentType="scene"
        groupIndex={0}
        onFocus={() => {}}
      />
    )
  );
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function body(text: string) {
  return {
    content: JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    }),
    version: 0,
    updatedAt: "2026-12-22T00:00:00.000Z",
  };
}

function installBridge(save: Promise<void>) {
  const bodies = new Map([
    [sceneId, body(original)],
    [other, body(otherText)],
  ]);
  const writes: string[] = [];
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen: async () => () => {},
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (command === "db_execute") {
        const { sql, params } = args as { sql: string; params: string[] };
        const current = bodies.get(params[0]);
        let rows: unknown[][] = [];
        if (current && sql.includes('from "tree_nodes"')) {
          const { content, version, updatedAt } = current;
          if (sql.startsWith('select "version" from')) rows = [[version]];
          if (
            sql.startsWith(
              'select "content", "unplaced_beats_doc", "project_id", "version"',
            )
          )
            rows = [[content, "[]", projectId, version]];
          if (
            sql.startsWith(
              'select "version", "content", "unplaced_beats_doc", "source_uri", "updated_at"',
            )
          )
            rows = [[version, content, "[]", null, updatedAt]];
          if (sql.startsWith('select "id", "node_type", "context_mode"'))
            rows = [[params[0], "scene", null]];
        }
        return { ok: true, value: { rows } };
      }
      if (command === "save_scene_body_bundle") {
        const payload = args?.payload as SaveSceneBodyBundlePayload;
        writes.push(payload.sceneId);
        await save;
        const current = bodies.get(payload.sceneId)!;
        expect(payload.baseVersion).toBe(current.version);
        current.content = payload.contentJson;
        current.updatedAt = payload.updatedAt;
        current.version++;
        return {
          ok: true,
          value: {
            contentVersion: current.version,
            contentUpdatedAt: current.updatedAt,
            placedBeatPreview: null,
            unplacedBeatPreview: null,
            foreshadowRows: [],
            dbTransactionCount: 1,
          },
        };
      }
      return {
        ok: true,
        value:
          command === "list_annotations_for_scene" ? { annotations: [] } : [],
      };
    },
  });
  return writes;
}

async function editable(text: string) {
  await waitFor(() => {
    const dom = useEditorStore.getState().editor?.view.dom;
    expect(dom?.textContent).toBe(text);
    expect(dom?.isContentEditable).toBe(true);
  });
}

afterEach(() => {
  cleanup();
  discardAllAutoSaves();
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  useInlineAiStore.getState().reset();
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  setAutoApplyUnapplied(stagingId, false);
  vi.mocked(loadLatestProposedProse).mockReset();
  vi.mocked(loadProposedProseById).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["insert", "そのまま表示"],
  ["append", "そのまま表示"],
  ["insert", "場面を開き直す"],
  ["insert", "別の場面へ移って戻る"],
  ["replace", "場面を開き直す"],
] as const)(
  "保存確認後、開き直すまで残る提案だけを知らせ、差分を表示する（%s、%s）",
  async (mode, action) => {
    const immediate = action === "そのまま表示";
    const switchScene = action === "別の場面へ移って戻る";
    const proposal = {
      sceneId,
      stagingId,
      mode,
      ...(mode === "replace" && { replaceFrom: 1, replaceTo: 3 }),
      text: "白い鳥が飛び立った。",
    };
    const read = gate();
    const save = gate();
    const writes = installBridge(save.promise);
    const error = vi.spyOn(toast, "error");
    const info = vi.spyOn(toast, "info");
    await i18next.changeLanguage("ja");
    publishCurrentProjectId(projectId);
    setCurrentWorkspaceIdentity({ path: "/notice.gdx", openRevision: 1 });
    seedWritableProject();
    const scenes = (switchScene ? [sceneId, other] : [sceneId]).map((id) =>
      makeNodeData({ id, projectId }),
    );
    useTreeStore.setState({
      projectId,
      nodes: scenes,
      scenes,
      activeSceneId: sceneId,
    });
    vi.mocked(loadLatestProposedProse).mockImplementation(async (id) => {
      await read.promise;
      return id === sceneId ? proposal : null;
    });
    vi.mocked(loadProposedProseById).mockImplementation(async (id, scope) =>
      id === stagingId &&
      scope.projectId === projectId &&
      scope.sceneId === sceneId
        ? proposal
        : null,
    );
    tabs().openPinned(sceneId);
    render(<Workspace />);
    try {
      await editable(original);
      await act(async () => {
        useEditorStore.getState().editor!.view.dom.focus();
        await userEvent.keyboard("{End}x");
      });
      await editable(original + "x");
      await act(async () => read.release());
      await waitFor(() => expect(writes).toEqual([sceneId]));
      await waitFor(
        () =>
          expect(error).toHaveBeenCalledWith(
            i18next.t("inlineAi.proposalSaveNotConfirmed"),
          ),
        { timeout: 15_000 },
      );
      if (!immediate && mode !== "replace") {
        act(() => useProseStagingStore.getState().enqueue({ ...proposal }));
        await waitFor(
          () =>
            expect(error).toHaveBeenCalledWith(
              i18next.t("inlineAi.proposalSavePaused"),
            ),
          { timeout: 15_000 },
        );
        expect(useProseStagingStore.getState().gate[sceneId].paused).toBe(true);
      }
      expect(info).not.toHaveBeenCalled();
      expect(diff()).toBeNull();
      await act(async () => save.release());
      const confirmed = () =>
        expect(info).toHaveBeenCalledExactlyOnceWith(
          i18next.t("inlineAi.proposalSaveConfirmed"),
        );
      if (!immediate) {
        await waitFor(confirmed);
        expect(diff()).toBeNull();
        if (switchScene) {
          act(() => tabs().openPinned(other));
          await editable(otherText);
          act(() => tabs().setActiveTab(sceneId));
        } else {
          act(() => tabs().closeTab(sceneId));
          expect(document.querySelector(".tiptap.ProseMirror")).toBeNull();
          act(() => tabs().openPinned(sceneId));
        }
      }
      await waitFor(() => {
        const add = diff();
        expect(add?.textContent).toBe(proposal.text);
        expect(add?.getBoundingClientRect().width).toBeGreaterThan(0);
        expect(add?.getBoundingClientRect().height).toBeGreaterThan(0);
        expect(useInlineAiStore.getState().stagingId).toBe(proposal.stagingId);
        expect(
          useEditorStore.getState().editor?.view.dom.textContent,
        ).toContain("x");
      });
      expect(loadProposedProseById).toHaveBeenCalledExactlyOnceWith(stagingId, {
        projectId,
        sceneId,
      });
      if (immediate) expect(info).not.toHaveBeenCalled();
      else confirmed();
      expect(writes).toEqual([sceneId]);
    } finally {
      read.release();
      save.release();
    }
  },
  30_000,
);
