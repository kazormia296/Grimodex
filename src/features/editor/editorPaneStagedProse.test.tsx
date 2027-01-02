// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Editor, type TiptapEditorHTMLElement } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { redo, redoDepth } from "@tiptap/pm/history";
import { Plugin } from "@tiptap/pm/state";
import { Step } from "@tiptap/pm/transform";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { flushQuiescenceParticipants } from "@/application/lifecycle/quiescenceParticipants";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { discardCloseDrafts } from "@/application/bootstrap/closeUnload";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { autoApplyProseProposal } from "@/features/agent-writes/autoApplyProse";
import * as prose from "@/features/agent-writes/prose";
import {
  useProseStagingStore,
  type PendingProseProposal,
} from "@/features/agent-writes/proseStagingStore";
import {
  acquireReproposalPriority,
  isReproposalPriorityHeld,
} from "@/features/agent-writes/reproposalPriority";
import { DEFAULT_AI_POLICY } from "@/features/ai-policy/types";
import { createCodexMatcher } from "@/features/codex/codexMatcher";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCodexHighlightStore } from "./codexHighlightStore";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { useProjectStore } from "@/features/project/projectStore";
import {
  awaitAllPendingSceneWrites,
  serializeSceneWrite,
} from "@/features/tree/pendingSceneWrites";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
  hasPendingOrFailedAutoSaveForDocument,
} from "@/hooks/useAutoSave";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import {
  appendBeatChunk,
  beginBeatStream,
  ensureGeneratedBlock,
} from "./beat/insertBeatStream";
import { useEditorStore } from "./editorStore";
import { toggleLinearModeAfterSave } from "./toggleLinearModeAfterSave";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { beatDocOf, getUnplacedBeatBasis } from "./beat/unplacedBeatBasis";
import i18next from "@/lib/i18n";
import { hasUnresolvedEditorChanges } from "@/lib/editorQuiescence";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { EditorPane } from "./EditorPane";
import {
  _resetDocumentSaveCoordinatorForTests,
  acquireExclusiveDocumentMutationLease,
  hasPendingCoordinatedDocumentMutation,
  runCoordinatedDocumentSave,
} from "./document/documentSaveCoordinator";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "./document/documentKey";
import { registerEditorDocument } from "./inlineAi/editorDocumentRegistry";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  saveScene,
} from "./editorSaveRegistry";
import * as registry from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { STAGED_PROSE_COMMITTED } from "./inlineAi/stagedProsePreview";
import { readInlineAiCodexSources } from "./inlineAi/inlineAiBodySources";
import { INLINE_AI_COMMANDS } from "./inlineAi/inlineAiCommands";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import {
  guardInlineAiBeforeLeave,
  guardInlineAiPending,
  isInlineAiBlockingLeave,
  resetPendingGuardThrottle,
} from "./inlineAi/pendingGuard";
import { useSceneContentStore } from "./sceneContentStore";
import {
  handOffSceneVersion,
  readOpenSceneBodies,
} from "./sceneVersionHandoff";
import type { SaveSceneBodyBundlePayload } from "./sceneBodyBundleApi";
import * as tabGroups from "./tabGroupInvariant";
import { useTabStore } from "./tabStore";

const harness = vi.hoisted(() => ({
  autoSaveDelay: 50,
  toasts: [] as string[],
  toastError: vi.fn(),
  toastDismiss: vi.fn(),
  generate: vi.fn(),
  recorded: [] as unknown[][],
}));

// 並べ替えの途中かどうかを試験から立てる。立てない時は実物の判定をそのまま使う。
const reorderHarness = vi.hoisted(() => ({
  active: false,
  activeEditors: new Set<unknown>(),
}));
vi.mock(
  "@/features/editor/reorder/ReorderInteractionExtension",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/editor/reorder/ReorderInteractionExtension")
      >();
    return {
      ...actual,
      isReorderActiveInEditor: (
        editor: Parameters<typeof actual.isReorderActiveInEditor>[0],
      ) =>
        reorderHarness.active ||
        reorderHarness.activeEditors.has(editor) ||
        actual.isReorderActiveInEditor(editor),
    };
  },
);
vi.mock("@/features/timelapse/recorder", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/timelapse/recorder")>();
  return {
    ...actual,
    recordChangeEvent: (
      input: Parameters<typeof actual.recordChangeEvent>[0],
    ) => {
      if (input.opType === "doc.step") {
        harness.recorded.push((input.payload as { steps: unknown[] }).steps);
      }
      return actual.recordChangeEvent(input);
    },
  };
});
vi.mock("./inlineAi/inlineAiApi", () => ({
  generateInlineAi: async (
    _command: unknown,
    context: unknown,
    onChunk: (chunk: string) => void,
  ) => {
    harness.generate(context);
    onChunk("白い鳥が");
    onChunk("飛び立った。");
    return { stopReason: "end", model: "test-model", promptText: "" };
  },
}));

vi.mock("sonner", () => {
  const record = (message: unknown) => harness.toasts.push(String(message));
  return {
    toast: Object.assign(record, {
      error: (message: string, options?: unknown) => {
        record(message);
        harness.toastError(message, options);
      },
      info: record,
      warning: record,
      success: record,
      message: record,
      custom: vi.fn(),
      dismiss: harness.toastDismiss,
    }),
    Toaster: () => null,
  };
});

vi.mock(
  "@/features/settings/hooks/useEditorSettings",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/settings/hooks/useEditorSettings")
      >();
    return {
      useEditorSettings: () => ({
        ...actual.useEditorSettings(),
        autoSaveDelay: harness.autoSaveDelay,
      }),
    };
  },
);

vi.mock("@/runtime/workspaceViewportContext", () => ({
  useWorkspaceViewportProfile: () => "wide",
}));
vi.mock("@/features/revision/autoRevisionScheduler", () => ({
  scheduleAutoRevision: vi.fn(),
}));
vi.mock("@/features/editor/Toolbar", () => ({ Toolbar: () => null }));
vi.mock("@/features/editor/SceneMetaPanel", () => ({
  SceneMetaPanel: () => null,
}));

const SCENE = "scene-manual-apply";
vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));

const OTHER_SCENE = "scene-garden";
const PROJECT = "project-1";
const STAGING = "proposal-1";
const AUTO_ID = "proposal-mcp";
const AUTO_TEXT = "庭に雨が降り始めた。";
const ORIGINAL = "窓が開いていた。";
const PROPOSAL = "白い鳥が飛び立った。";
const EXTERNAL = "外の書き手が窓を閉めた。";
const UNKNOWN_NOTICE =
  "反映できたかを確かめられません。「反映」を押すと、もう一度確かめます。";
const UNKNOWN_NOTICE_ID = "staged-prose-apply-unknown";
const DATE = "2026-12-09T00:00:00.000Z";

const scene: TreeNodeData = {
  id: SCENE,
  projectId: PROJECT,
  parentId: null,
  nodeType: "scene",
  title: "試験の場面",
  synopsis: null,
  intent: null,
  sortOrder: "a0",
  status: "draft",
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  sourceUri: null,
  sourceMtime: null,
  archivedAt: null,
  createdAt: DATE,
  updatedAt: DATE,
};

function paragraph(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const failure = (error: string) => ({ ok: false as const, error });
const success = <T,>(value: T) => ({ ok: true as const, value });
let body: { content: string; version: number; updatedAt: string };
let staging: "proposed" | "accepted" | "discarded" | null;
let mode: "append" | "insert" | "replace";
let replaceTo: number;
let savedBeats: string;
let acceptFault: "none" | "lost" | "lostBeforeCommit" | "hold";
let recoveryReadFailures: number;
let recoveryReads: number;
let recoveryReadGate: ReturnType<typeof deferred> | null;
let foreshadowVersion: number | null;
/** 本文の保存が返す、版の進んだ伏線。 */
let savedForeshadows: { id: string; version: number }[];
let duringSidecarRead: (() => void) | undefined;
let atomicPayloads: SaveSceneBodyBundlePayload[];
let revertRequests: { stagingId: string; body: SaveSceneBodyBundlePayload }[];
let ordinaryPayloads: SaveSceneBodyBundlePayload[];
let revertFault: string | null;
/** 応答が返らなかった通信の失敗（書けたか不明）。bridge が例外を投げる。 */
let revertThrow: string | null;
let revertGate: ReturnType<typeof deferred> | null;
let bodyReads: number;
let discards: number;
let saveFault: "none" | "fail";
// 本文の保存を、開けるまで止める。止まった回数を数える。
let bodySaveGate: ReturnType<typeof deferred> | null = null;
let bodySaveHeld = 0;
let acceptGate: ReturnType<typeof deferred>;
let proposalGate: ReturnType<typeof deferred>;
let acceptRequests: string[];
let saves: { baseVersion?: number; dbVersion: number; result: string }[];
let proposalReads: number;
const DEFERRAL_KEY = `editor.deferredProse.${STAGING}`;
let deferralMarker: string | null;
let deferralSaveFails: boolean;
let deferralGate: ReturnType<typeof deferred> | null;

let sourceSurface: "mcp" | "in-app-agent";
let autoStatus: "proposed" | "accepted";
let autoPayloads: SaveSceneBodyBundlePayload[];
let manualAutoRequests: Pick<
  SaveSceneBodyBundlePayload,
  "origin" | "baseVersion"
>[];
let autoGate: ReturnType<typeof deferred> | null;
let bodyReadGate: ReturnType<typeof deferred> | null;
let loseAutoReply: boolean;
// 版を見る試験だけが配列にする。null の時は版の読み書きに応えない（今までどおり）。
let revisions: { content: string; snapshotType: string }[] | null;
let revisionFault: boolean;
let revisionGate: ReturnType<typeof deferred> | null;
/** 場面の行の未配置ビートの列。 */
let storedBeats: string;
let bodyReadFault: boolean;

async function applyExternalRow(payload: SaveSceneBodyBundlePayload) {
  const { origin, baseVersion } = payload;
  if (origin === "human") {
    manualAutoRequests.push({ origin, baseVersion });
  } else {
    autoPayloads.push(payload);
    expect(origin).toBe("ai-apply");
    expect(baseVersion).toBeTypeOf("number");
    if (autoGate) await autoGate.promise;
  }
  if (autoStatus !== "proposed") {
    return failure("staging entry is not in proposed status");
  }
  if (baseVersion != null && baseVersion !== body.version) {
    return failure(
      `scene content conflict or scene not found in project: ${PROJECT} / ${SCENE}`,
    );
  }
  body = {
    content: payload.contentJson,
    version: body.version + 1,
    updatedAt: payload.updatedAt,
  };
  autoStatus = "accepted";
  if (loseAutoReply) throw new Error("reply lost after auto apply");
  return success({
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    contentVersion: body.version,
    contentUpdatedAt: body.updatedAt,
    foreshadowRows: savedForeshadows,
    dbTransactionCount: 1,
  });
}

function installBridge() {
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "codex_rebuild_matcher") return success("matcher");
      if (cmd === "codex_match_text") {
        const match = createCodexMatcher(useCodexStore.getState().entries);
        return success(match(String(args?.text)));
      }
      if (
        cmd === "agent_accept_prose_stage" ||
        cmd === "agent_discard_prose_stage"
      ) {
        const payload = args?.payload as {
          stagingId: string;
          projectId: string;
          requestId: string;
        };
        expect(payload).toMatchObject({
          stagingId: STAGING,
          projectId: PROJECT,
        });
        if (cmd === "agent_accept_prose_stage") {
          acceptRequests.push(payload.requestId);
        }
        if (staging !== "proposed") {
          return failure("staging entry is not in proposed status");
        }
        if (cmd === "agent_discard_prose_stage") discards++;
        staging = cmd === "agent_accept_prose_stage" ? "accepted" : "discarded";
        if (cmd === "agent_accept_prose_stage" && acceptFault === "lost") {
          throw new Error("probe: reply lost after accept commit");
        }
        if (cmd === "agent_accept_prose_stage" && acceptFault === "hold") {
          await acceptGate.promise;
        }
        return success({ stagingId: STAGING, sceneId: SCENE, status: staging });
      }
      if (
        cmd === "save_scene_body_bundle" ||
        cmd === "agent_apply_prose_stage" ||
        cmd === "agent_revert_prose_stage"
      ) {
        const atomic = cmd === "agent_apply_prose_stage";
        const reverting = cmd === "agent_revert_prose_stage";
        const request = args?.payload as {
          stagingId: string;
          body: SaveSceneBodyBundlePayload;
        };
        const payload =
          atomic || reverting
            ? request.body
            : (args?.payload as SaveSceneBodyBundlePayload);
        if (atomic && request.stagingId === AUTO_ID)
          return applyExternalRow(payload);
        if (reverting) {
          revertRequests.push(request);
          if (revertGate) await revertGate.promise;
          if (revertThrow) throw new Error(revertThrow);
          if (revertFault) return failure(revertFault);
          if (staging !== "accepted") {
            return failure("staging entry is not in accepted status");
          }
        } else if (!atomic) {
          ordinaryPayloads.push(payload);
        }
        if (atomic) {
          atomicPayloads.push(payload);
          expect(request.stagingId).toBe(STAGING);
          expect(payload.origin).toBe("human");
          acceptRequests.push(payload.requestId);
          if (acceptFault === "lostBeforeCommit")
            throw new Error("reply lost before commit");
          if (staging !== "proposed") return failure("already finalized");
        }
        expect(payload).toMatchObject({ sceneId: SCENE, projectId: PROJECT });
        const save = {
          baseVersion: payload.baseVersion,
          dbVersion: body.version,
          result: "pending",
        };
        if (bodySaveGate) {
          bodySaveHeld += 1;
          await bodySaveGate.promise;
        }
        saves.push(save);
        if (
          atomic &&
          foreshadowVersion !== null &&
          payload.foreshadowBaseVersions["foreshadow-1"] !== foreshadowVersion
        ) {
          return failure("sidecar write rejected");
        }
        if (saveFault === "fail") {
          save.result = "failed";
          return failure("probe: body write rejected");
        }
        if (
          payload.baseVersion != null &&
          payload.baseVersion !== body.version
        ) {
          save.result = "version conflict";
          return failure(
            `scene content conflict or scene not found in project: ${PROJECT} / ${SCENE}`,
          );
        }
        savedBeats = payload.unplacedBeatsDoc;
        body = {
          content: payload.contentJson,
          version: body.version + 1,
          updatedAt: payload.updatedAt,
        };
        if (reverting) {
          staging = "proposed";
          deferralMarker = "1";
        }
        if (atomic) {
          staging = "accepted";
          if (acceptFault === "hold") await acceptGate.promise;
          if (acceptFault === "lost")
            throw new Error("reply lost after commit");
        }
        save.result = "saved";
        return success({
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          contentVersion: body.version,
          contentUpdatedAt: body.updatedAt,
          foreshadowRows: savedForeshadows,
          dbTransactionCount: 1,
        });
      }
      if (cmd === "revision_create" && revisions) {
        const { content, snapshotType } = args?.payload as {
          content: string;
          snapshotType: string;
        };
        expect(args?.payload).toMatchObject({
          projectId: PROJECT,
          entityType: "scene",
          entityId: SCENE,
        });
        if (revisionGate) await revisionGate.promise;
        if (revisionFault) return failure("revision write failed");
        const created = revisions.at(-1)?.content !== content;
        if (created) revisions.push({ content, snapshotType });
        return success({
          created,
          id: `revision-${revisions.length}`,
          versionNumber: revisions.length,
          createdAt: DATE,
        });
      }
      if (cmd === "db_execute") {
        const { sql, params } = args as { sql: string; params: unknown[] };
        if (sql.includes('from "content_versions"') && revisions) {
          const latest = revisions.at(-1);
          return success({ rows: latest ? [[latest.content]] : [] });
        }
        if (params.includes(DEFERRAL_KEY)) {
          if (sql.startsWith('insert into "project_settings"')) {
            expect(params.slice(0, 3)).toEqual([PROJECT, DEFERRAL_KEY, "1"]);
            if (deferralGate) await deferralGate.promise;
            if (deferralSaveFails)
              return failure("could not save deferral marker");
            deferralMarker = "1";
            return success({ rows: [] });
          }
          if (sql.includes('from "project_settings"')) {
            expect(params).toEqual([PROJECT, DEFERRAL_KEY]);
            return success({
              rows: deferralMarker
                ? [
                    {
                      projectId: PROJECT,
                      key: DEFERRAL_KEY,
                      value: deferralMarker,
                    },
                  ]
                : [],
            });
          }
        }
        if (sql.includes('from "codex_entries"')) {
          const rows = useCodexStore
            .getState()
            .entries.filter(({ id }) => params.includes(id))
            .map(({ id, summary, contextMode }) => [id, summary, contextMode]);
          return success({ rows });
        }
        if (sql.includes('from "prose_staging"')) {
          if (params[1] === OTHER_SCENE) return success({ rows: [] });
          const byId = params.length === 5 && params[3] === "proposed";
          if (byId) {
            expect(params.slice(1)).toEqual([PROJECT, SCENE, "proposed", 1]);
            if (params[0] !== STAGING && params[0] !== "new-proposal")
              return success({ rows: [] });
          } else expect(params).toEqual([PROJECT, SCENE, "proposed", 1]);
          const incoming = byId && params[0] === "new-proposal";
          await proposalGate.promise;
          const rows =
            staging === "proposed"
              ? [
                  {
                    id: incoming ? "new-proposal" : STAGING,
                    projectId: PROJECT,
                    sceneId: SCENE,
                    proposedContent: JSON.stringify({
                      mode,
                      replaceFrom: mode === "replace" ? 1 : undefined,
                      replaceTo: mode === "replace" ? replaceTo : undefined,
                      text: incoming ? "新着の提案。" : PROPOSAL,
                    }),
                    baseVersion: 0,
                    status: staging,
                    sourceSurface,
                    sourceSessionId: null,
                    createdAt: DATE,
                    updatedAt: DATE,
                  },
                ]
              : [];
          proposalReads++;
          return success({ rows });
        }
        if (sql.includes('left join "prose_staging"')) {
          if (params[0] === AUTO_ID) {
            expect(params).toEqual([AUTO_ID, SCENE, PROJECT]);
            return success({
              rows: [[autoStatus, body.content, "[]", body.version]],
            });
          }
          expect(params).toEqual([STAGING, SCENE, PROJECT]);
          recoveryReads++;
          if (recoveryReadGate) await recoveryReadGate.promise;
          if (recoveryReadFailures-- > 0) return failure("read failed");
          bodyReads++;
          return success({
            rows: [[staging, body.content, "[]", body.version]],
          });
        }
        if (sql.includes('from "foreshadows"')) {
          return success({
            rows:
              foreshadowVersion === null
                ? []
                : [["foreshadow-1", foreshadowVersion]],
          });
        }
        if (
          params[0] === OTHER_SCENE &&
          sql.startsWith('select "content", "unplaced_beats_doc"')
        ) {
          return success({ rows: [[paragraph(AUTO_TEXT), "[]", PROJECT, 0]] });
        }
        if (sql.includes('from "tree_nodes"') && params[0] === SCENE) {
          if (sql.startsWith('select "version" from')) {
            // 競合の帯の「保持」は場面の ID だけで版を読む。
            expect(params).toEqual(
              params.length === 1 ? [SCENE] : [SCENE, PROJECT],
            );
            return success({ rows: [[body.version]] });
          }
          if (
            sql.startsWith(
              'select "content", "unplaced_beats_doc", "project_id", "version"',
            )
          ) {
            bodyReads++;
            const { content, version } = body;
            if (bodyReads === 1 && bodyReadGate) await bodyReadGate.promise;
            if (bodyReadFault) return failure("body read failed");
            return success({
              rows: [
                {
                  content,
                  unplacedBeatsDoc: storedBeats,
                  projectId: PROJECT,
                  version,
                },
              ],
            });
          }
          if (
            sql.startsWith(
              'select "version", "content", "unplaced_beats_doc", "source_uri", "updated_at"',
            )
          ) {
            return success({
              rows: [
                {
                  version: body.version,
                  content: body.content,
                  unplacedBeatsDoc: storedBeats,
                  sourceUri: null,
                  updatedAt: body.updatedAt,
                },
              ],
            });
          }
        }
        return success({ rows: [] });
      }
      if (cmd === "foreshadow_load_anchors_for_scene") {
        duringSidecarRead?.();
        if (foreshadowVersion === null) return { ok: true, value: [] };
        return success([
          {
            from: 1,
            to: 2,
            markName: "foreshadowPayoff",
            attrs: {
              foreshadowId: "foreshadow-1",
              baseVersion: foreshadowVersion,
            },
          },
        ]);
      }
      if (cmd === "list_annotations_for_scene")
        return success({ annotations: [] });
      if (cmd === "lint_text")
        return success({ diagnostics: [], warnings: [], computed_at: 0 });
      if (
        [
          "editor_sticky_list",
          "foreshadow_load_anchors_for_scene",
          "lint_ignore_list_scene",
        ].includes(cmd)
      )
        return success([]);
      return success(null);
    },
  });
}

function Workspace() {
  const id = useTabStore((state) => state.activeTabId);
  return (
    <>
      {id && (
        <EditorPane
          nodeId={id}
          contentType="scene"
          groupIndex={0}
          onFocus={() => {}}
        />
      )}
    </>
  );
}

const applyButton = () =>
  screen.queryByRole<HTMLButtonElement>("button", { name: /^反映/ });
const editorBody = () => document.querySelector(".tiptap.ProseMirror");
function pressBodyKey(key: "Tab" | "Escape") {
  const dom = useEditorStore.getState().editor!.view.dom;
  dom.focus();
  expect(document.activeElement).toBe(dom);
  fireEvent.keyDown(dom, { key });
}
const diff = () =>
  editorBody()?.querySelector(".diff-add")?.textContent ?? null;
const bodyHasProposal = () => body.content.includes(PROPOSAL);

async function openScene(
  expectedBase: string,
  expectDiff: boolean,
  beforeProposal?: () => void,
) {
  const readsBefore = proposalReads;
  // 一覧の応答は、対象の本文が編集可能になってから返す。
  proposalGate = deferred();
  act(() => useTabStore.getState().openPinned(SCENE));
  await waitFor(() => {
    expect(editorBody()?.textContent ?? "").toContain(expectedBase);
    expect(editorBody()?.getAttribute("contenteditable")).toBe("true");
  });
  if (beforeProposal) act(beforeProposal);
  await act(async () => proposalGate.release());
  await waitFor(() => {
    expect(proposalReads).toBeGreaterThan(readsBefore);
    expect(diff()).toBe(expectDiff ? PROPOSAL : null);
    expect(Boolean(applyButton())).toBe(expectDiff);
  });
}

function externalProposal(
  extra: Partial<PendingProseProposal> = {},
): PendingProseProposal {
  return {
    stagingId: AUTO_ID,
    sceneId: SCENE,
    mode: "append",
    text: AUTO_TEXT,
    baseVersion: body.version,
    sourceSurface: "mcp",
    ...extra,
  };
}

function autoApply(extra?: Partial<PendingProseProposal>) {
  return autoApplyProseProposal(externalProposal(extra));
}

function handOffExternal() {
  const from = body.version;
  const contentJson = JSON.stringify({
    type: "doc",
    content: [ORIGINAL, AUTO_TEXT].map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    })),
  });
  body = { content: contentJson, version: from + 1, updatedAt: DATE };
  handOffSceneVersion(SCENE, {
    from,
    to: body.version,
    contentJson,
    unplacedBeatsDoc: "[]",
  });
}

async function start() {
  const view = render(<Workspace />);
  await openScene(ORIGINAL, true);
  expect(staging).toBe("proposed");
  expect(bodyHasProposal()).toBe(false);
  expect(saves).toHaveLength(0);
  return view;
}

async function apply() {
  const button = applyButton();
  expect(button).toBeInstanceOf(HTMLButtonElement);
  await act(async () => {
    fireEvent.click(button!);
  });
}

beforeEach(() => {
  harness.autoSaveDelay = 50;
  harness.toasts.length = 0;
  harness.toastError.mockClear();
  harness.toastDismiss.mockClear();
  harness.generate.mockClear();
  body = { content: paragraph(ORIGINAL), version: 0, updatedAt: DATE };
  replaceTo = 3;
  savedBeats = "[]";
  staging = "proposed";
  sourceSurface = "mcp";
  autoStatus = "proposed";
  autoPayloads = [];
  manualAutoRequests = [];
  autoGate = bodyReadGate = null;
  loseAutoReply = false;
  revisions = revisionGate = null;
  revisionFault = false;
  storedBeats = "[]";
  bodyReadFault = false;
  mode = "insert";
  acceptFault = saveFault = "none";
  bodySaveGate = null;
  bodySaveHeld = 0;
  acceptGate = deferred();
  proposalGate = deferred();
  acceptRequests = [];
  atomicPayloads = [];
  revertRequests = [];
  ordinaryPayloads = [];
  revertFault = null;
  revertThrow = null;
  revertGate = null;
  recoveryReadFailures = recoveryReads = 0;
  recoveryReadGate = null;
  foreshadowVersion = null;
  savedForeshadows = [];
  duringSidecarRead = undefined;
  bodyReads = 0;
  discards = 0;
  saves = [];
  proposalReads = 0;
  deferralMarker = null;
  deferralSaveFails = false;
  deferralGate = null;
  installBridge();
  publishCurrentProjectId(PROJECT);
  setCurrentWorkspaceIdentity({ path: "/manual-apply.gdx", openRevision: 1 });
  useProjectStore.setState({
    currentProjectId: PROJECT,
    projects: [
      {
        id: PROJECT,
        title: "試験の作品",
        genre: null,
        pov: null,
        tense: null,
        language: "ja",
        styleGuide: null,
        aiInstructions: null,
        outline: null,
        targetReaders: null,
        phaseResolutionMode: "auto",
        aiPolicy: JSON.stringify(DEFAULT_AI_POLICY),
        createdAt: DATE,
        updatedAt: DATE,
      },
    ],
  });
  useTreeStore.setState({
    nodes: [scene],
    scenes: [scene],
    activeSceneId: SCENE,
    projectId: PROJECT,
    nodePreviews: {},
    charCounts: {},
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

function resetRenderer() {
  discardAllAutoSaves();
  useInlineAiStore.getState().reset();
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  useTabStore.setState(useTabStore.getInitialState());
  useEditorSessionStore.getState().resetForProject();
  useSceneContentStore.getState().resetForProject();
  useUnplacedBeatsStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetDocumentSaveCoordinatorForTests();
  // 終了処理を通す試験の後は、保存の受付を開け直す。
  _resetQuiescenceLeasesForTests();
  resetPendingGuardThrottle();
}

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    cleanup();
    discardAllAutoSaves();
    acceptGate.release();
    proposalGate.release();
    revertGate?.release();
    autoGate?.release();
    bodyReadGate?.release();
    revisionGate?.release();
    await awaitAllPendingSceneWrites().catch(() => {});
  });
  resetRenderer();
  useCodexStore.setState({ entries: [], completionTargets: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("自動で入った文と提案の反映", () => {
  const anchored = {
    mode: "insert",
    anchorText: "窓が",
    anchorPosition: "after",
  } as const;
  const externalModes = [
    ["追記", {}],
    ["位置つき", anchored],
  ] as const;
  const conflicts = () => useExternalWriteStore.getState().conflicts;
  const editor = () => useEditorStore.getState().editor!;
  const stored = () => editor().schema.nodeFromJSON(JSON.parse(body.content));

  beforeEach(() => {
    sourceSurface = "in-app-agent";
  });

  async function openBeforeProposal(duringRead?: () => Promise<void>) {
    render(<Workspace />);
    act(() => useTabStore.getState().openPinned(SCENE));
    if (duringRead) await duringRead();
    await waitFor(() => {
      expect(editorBody()?.textContent).toBe(ORIGINAL);
      expect(editorBody()?.getAttribute("contenteditable")).toBe("true");
    });
  }

  function expectTexts(text: string, external: number, proposal: number) {
    expect(text.split(AUTO_TEXT).length - 1, text).toBe(external);
    expect(text.split(PROPOSAL).length - 1, text).toBe(proposal);
  }

  function expectSaved(external: number, proposal: number) {
    expectTexts(stored().textContent, external, proposal);
    expectTexts(editorBody()!.textContent, external, proposal);
    expect(editor().getJSON()).toEqual(stored().toJSON());
  }

  it.each(externalModes)(
    "自動の書込みは、開いている画面と保存の両方に文を入れる（%s）",
    async (_, extra) => {
      await openBeforeProposal();
      await act(async () => {
        expect(await autoApply(extra)).toEqual({ applied: true });
      });
      expect(body.version).toBe(1);
      expect(autoPayloads.map((p) => p.baseVersion)).toEqual([0]);
      expect(autoStatus).toBe("accepted");
      expectSaved(1, 0);
      expect(conflicts()).toHaveLength(0);
    },
  );

  const versions = () => atomicPayloads.map((p) => p.baseVersion);
  const retryNotice = () => i18next.t("inlineAi.proposalApplyConflictRetry");
  const kinds = ["append", "insert"] as const;

  async function showProposal() {
    await act(async () => proposalGate.release());
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
  }

  async function applyAndCheckBoth(expectedVersions: number[]) {
    await apply();
    await waitFor(() => {
      expect(staging).toBe("accepted");
      expect(diff()).toBeNull();
    });
    expect(versions()).toEqual(expectedVersions);
    expect(body.version).toBe(2);
    expectSaved(1, 1);
  }

  async function applyAfterAuto(extra: Partial<PendingProseProposal>) {
    await openBeforeProposal();
    await act(async () => {
      expect(await autoApply(extra)).toEqual({ applied: true });
    });
    await showProposal();
    await applyAndCheckBoth([1]);
  }

  it.each(
    externalModes.flatMap(([name, extra]) =>
      kinds.map((kind) => [name, kind, extra] as const),
    ),
  )(
    "自動の書込みの後に出した提案を反映すると、両方の文がそろう（自動 %s、提案 %s）",
    async (_, kind, extra) => {
      mode = kind;
      await applyAfterAuto(extra);
      expect(harness.toasts).not.toContain(retryNotice());
      expect(conflicts()).toHaveLength(0);
    },
  );

  async function applyAfterConflict() {
    const saved = body;
    expect(diff()).toBe(PROPOSAL);
    expectTexts(editorBody()!.textContent, 0, 1);
    await apply();
    await waitFor(() => {
      expect(harness.toasts).toContain(retryNotice());
      expect(diff()).toBe(PROPOSAL);
      expectTexts(editorBody()!.textContent, 1, 1);
    });
    expect(body).toEqual(saved);
    expect(body.version).toBe(1);
    expectTexts(stored().textContent, 1, 0);
    expect(staging).toBe("proposed");
    expect(versions()).toEqual([0]);
    await applyAndCheckBoth([0, 1]);
  }

  it.each(kinds)(
    "差分の表示中に引き継ぎが届いた提案は、読み直して出し直した後に両方の文がそろう（%s）",
    async (kind) => {
      mode = kind;
      await start();
      act(handOffExternal);
      expect(readOpenSceneBodies(SCENE).map((pane) => pane.version)).toEqual([
        0,
      ]);
      await applyAfterConflict();
    },
  );

  it.each(["破棄", "あとで"])(
    "差分の表示中に引き継ぎが届いた提案を閉じると、画面が届いた本文になる（%s）",
    async (action) => {
      await start();
      act(handOffExternal);
      expect(diff()).toBe(PROPOSAL);
      expectTexts(editorBody()!.textContent, 0, 1);
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: action === "破棄" ? /^破棄/ : action,
          }),
        );
      });
      await waitFor(() => {
        expect(diff()).toBeNull();
        expectSaved(1, 0);
      });
      act(() => {
        editor().commands.insertContentAt(
          editor().state.doc.content.size - 1,
          "打鍵。",
        );
      });
      await act(flushAllAutoSaves);
      expect(ordinaryPayloads.at(-1)?.baseVersion).toBe(1);
      expect(stored().textContent).toBe(ORIGINAL + AUTO_TEXT + "打鍵。");
      expectSaved(1, 0);
    },
  );

  function expectPendingExternal() {
    expect(autoPayloads).toHaveLength(0);
    expect(autoStatus).toBe("proposed");
    expect(staging).toBe("accepted");
    expect(body.version).toBe(1);
    expectSaved(0, 1);
  }

  it("差分の表示中は自動の書込みを始めず、反映の後も行を残す", async () => {
    await start();
    await act(async () => {
      expect(await autoApply()).toEqual({
        applied: false,
        reason: "inline-ai-pending",
      });
    });
    expect(autoPayloads).toHaveLength(0);
    expect(autoStatus).toBe("proposed");
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expectPendingExternal();
    await act(async () => {
      expect(await autoApply({ baseVersion: 0 })).toEqual({
        applied: false,
        reason: "stale-base-version",
      });
    });
    expect(conflicts()).toHaveLength(1);
    expectPendingExternal();
  });

  it("反映の応答を待つ間に始めた自動の書込みは、本文を変えずに行を残す", async () => {
    acceptFault = "hold";
    await start();
    await apply();
    await waitFor(() => expect(staging).toBe("accepted"));
    await act(async () => {
      const pending = autoApply({ baseVersion: 0 });
      acceptGate.release();
      const result = await pending;
      expect(result.applied).toBe(false);
      expect(["stale-base-version", "inline-ai-pending"]).toContain(
        result.reason,
      );
    });
    await waitFor(() => expect(diff()).toBeNull());
    expectPendingExternal();
  });

  it.each(kinds)(
    "自動の書込みを送っている間は差分を出さず、終わった後の反映で両方の文がそろう（%s）",
    async (kind) => {
      mode = kind;
      await openBeforeProposal();
      autoGate = deferred();
      let pending!: ReturnType<typeof autoApply>;
      act(() => {
        pending = autoApply();
      });
      await Promise.race([
        pending,
        waitFor(() => expect(autoPayloads).toHaveLength(1)),
      ]);
      expect(autoPayloads).toHaveLength(1);
      expect(autoStatus).toBe("proposed");
      await act(async () => proposalGate.release());
      await waitFor(() =>
        expect(useProseStagingStore.getState().pending?.stagingId).toBe(
          STAGING,
        ),
      );
      expect(diff()).toBeNull();
      expect(editorBody()?.getAttribute("contenteditable")).toBe("false");
      await act(async () => {
        autoGate!.release();
        expect(await pending).toEqual({ applied: true });
      });
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
      await apply();
      await waitFor(() =>
        expect(
          staging === "accepted" || harness.toasts.includes(retryNotice()),
        ).toBe(true),
      );
      if (staging === "proposed") {
        await waitFor(() => expect(diff()).toBe(PROPOSAL));
        await apply();
      }
      await waitFor(() => expect(diff()).toBeNull());
      expect(body.version).toBe(2);
      expect(staging).toBe("accepted");
      expect([[1], [0, 1]]).toContainEqual(versions());
      expectSaved(1, 1);
    },
  );

  async function commitWithoutReply(proposal: PendingProseProposal) {
    loseAutoReply = true;
    await act(async () => {
      await expect(autoApplyProseProposal(proposal)).rejects.toThrow();
    });
    expect(autoStatus).toBe("accepted");
    expect(body.version).toBe(1);
    expectTexts(stored().textContent, 1, 0);
    expect(editorBody()?.textContent).toBe(ORIGINAL);
  }

  it.each(
    ["応答なし", "読込みの途中"].flatMap((order) =>
      kinds.map((kind) => [order, kind] as const),
    ),
  )(
    "画面が受け取っていない書込みがあると、反映は読み直して出し直し、両方の文がそろう（%s、%s）",
    async (order, kind) => {
      mode = kind;
      if (order === "応答なし") {
        await openBeforeProposal();
        await commitWithoutReply(externalProposal());
      } else {
        bodyReadGate = deferred();
        await openBeforeProposal(async () => {
          await waitFor(() => expect(bodyReads).toBe(1));
          await act(async () => {
            expect(await autoApply()).toEqual({ applied: true });
            bodyReadGate!.release();
          });
        });
      }
      await showProposal();
      await applyAfterConflict();
    },
  );

  it.each(externalModes)(
    "確定済みの行の差分を反映しても文は 1 回だけで、続けて次の提案を反映できる（%s）",
    async (_, extra) => {
      await openBeforeProposal();
      const proposal = externalProposal(extra);
      await commitWithoutReply(proposal);
      act(() => useProseStagingStore.getState().enqueue(proposal));
      await waitFor(() => expect(diff()).toBe(AUTO_TEXT));
      await act(async () => proposalGate.release());
      await waitFor(() => expect(proposalReads).toBeGreaterThan(0));
      expect(diff()).toBe(AUTO_TEXT);
      await apply();
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
      expect(body.version).toBe(1);
      expectTexts(stored().textContent, 1, 0);
      expectTexts(editorBody()!.textContent, 1, 1);
      expect(manualAutoRequests).toEqual([{ origin: "human", baseVersion: 0 }]);
      await applyAndCheckBoth([1]);
    },
  );

  it("打った文がある画面に引き継ぎが届くと、帯を出して差分を見送り、再読み込みの後に反映できる", async () => {
    harness.autoSaveDelay = 60_000;
    await openBeforeProposal();
    act(() => {
      editor().commands.insertContent("打鍵。");
    });
    const typed = editorBody()!.textContent;
    expect(typed).toContain("打鍵。");
    act(handOffExternal);
    expect(conflicts()).toHaveLength(1);
    expect(editorBody()?.textContent).toBe(typed);
    expect(stored().textContent).toBe(ORIGINAL + AUTO_TEXT);
    await act(async () => {
      proposalGate.release();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(proposalReads).toBeGreaterThan(0);
    expect(diff()).toBeNull();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: i18next.t("externalWrite.reload") }),
      );
    });
    await waitFor(() => {
      expect(conflicts()).toHaveLength(0);
      expect(editorBody()?.textContent).toContain(AUTO_TEXT);
      expect(diff()).toBe(PROPOSAL);
    });
    await applyAndCheckBoth([1]);
    expect(stored().textContent).not.toContain("打鍵。");
  });

  const paneBody = (i: number) =>
    screen
      .getByTestId(`pane-${i}`)
      .querySelector<TiptapEditorHTMLElement>(".tiptap.ProseMirror")!;
  const paneDiff = (i: number) =>
    paneBody(i).querySelector(".diff-add")?.textContent ?? null;

  // 製品の画面は同じ場面を 2 つ並べない。EditorPane を直接 2 つ描いて、版の照合が画面ごとに働くことを見る。
  it.each([
    ["自動が先・画面0", 0, true],
    ["自動が先・画面1", 1, true],
    ["差分の表示中に引き継ぎ・画面0", 0, false],
    ["差分の表示中に引き継ぎ・画面1", 1, false],
  ] as const)(
    "2 つの画面で同じ場面を開いていても、両方の画面と保存に両方の文がそろう（%s）",
    async (_, active, autoFirst) => {
      const panes = [0, 1] as const;
      const peer = 1 - active;
      const tab = {
        nodeId: SCENE,
        contentType: "scene",
        isPreview: false,
      } as const;
      vi.spyOn(tabGroups, "repairTabGroups").mockImplementation(
        (_, next) => next,
      );
      useTabStore.setState({
        tabs: [tab],
        activeTabId: SCENE,
        secondaryTabs: [tab],
        secondaryActiveTabId: SCENE,
        secondaryGroupOpen: true,
        activeGroupIndex: active,
      });
      render(
        <>
          {panes.map((i) => (
            <div key={i} data-testid={`pane-${i}`}>
              <EditorPane
                nodeId={SCENE}
                groupIndex={i}
                contentType="scene"
                inputProjectionAuthority="workspace"
                onFocus={() => {}}
              />
            </div>
          ))}
        </>,
      );
      await waitFor(() => {
        for (const i of panes) {
          expect(paneBody(i).textContent).toBe(ORIGINAL);
          expect(paneBody(i).getAttribute("contenteditable")).toBe("true");
        }
      });
      if (autoFirst) {
        await act(async () => {
          expect(await autoApply()).toEqual({ applied: true });
        });
        for (const i of panes) expectTexts(paneBody(i).textContent, 1, 0);
      }
      const checkDiff = () => {
        expect(useTabStore.getState()).toMatchObject({
          activeGroupIndex: active,
          secondaryActiveTabId: SCENE,
          activeTabId: SCENE,
        });
        expect(paneDiff(active)).toBe(PROPOSAL);
        expect(paneDiff(peer)).toBeNull();
        expect(applyButton()).toBeInstanceOf(HTMLButtonElement);
      };
      await act(async () => proposalGate.release());
      await waitFor(checkDiff);
      if (!autoFirst) {
        act(handOffExternal);
        expectTexts(paneBody(peer).textContent, 1, 0);
        expectTexts(paneBody(active).textContent, 0, 1);
        await apply();
        await waitFor(() => {
          expect(harness.toasts).toContain(retryNotice());
          checkDiff();
        });
        expect(staging).toBe("proposed");
        expectTexts(stored().textContent, 1, 0);
      }
      await apply();
      await waitFor(() => {
        expect(staging).toBe("accepted");
        for (const i of panes) {
          expect(paneDiff(i)).toBeNull();
          expectTexts(paneBody(i).textContent, 1, 1);
          expect(paneBody(i).editor?.getJSON()).toEqual(
            JSON.parse(body.content),
          );
        }
      });
      expect(body.version).toBe(2);
      expect(versions()).toEqual(autoFirst ? [1] : [0, 1]);
      expectTexts(stored().textContent, 1, 1);
    },
  );

  it("反映の取り消し 1 回の後も、先に入った文は画面と保存に残る", async () => {
    harness.autoSaveDelay = 60_000;
    mode = "append";
    await applyAfterAuto({});
    act(() => {
      expect(editor().commands.undo()).toBe(true);
    });
    expectTexts(editorBody()!.textContent, 1, 0);
    expect(revertRequests).toHaveLength(0);
    await act(flushAllAutoSaves);
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
    expect(revertRequests).toHaveLength(1);
    expect(staging).toBe("proposed");
    expectTexts(stored().textContent, 1, 0);
  });

  it("開く前に入った文は、開いた後の反映でも残る", async () => {
    expect(await autoApply()).toEqual({ applied: true });
    render(<Workspace />);
    await openScene(AUTO_TEXT, true);
    await applyAndCheckBoth([1]);
  });
});

describe("作者の本文提案の取り消し", () => {
  async function accepted() {
    await start();
    const editor = useEditorStore.getState().editor!;
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    return editor;
  }

  describe("再提示の優先", () => {
    const state = useProseStagingStore.getState;
    const acquire = () =>
      acquireReproposalPriority(
        {
          sceneId: SCENE,
          documentKey: encodeDocumentKey(documentKeyForEditor("scene", SCENE)),
          projectionKey: document.querySelector<HTMLElement>(
            "[data-editor-target-projection-key]",
          )!.dataset.editorTargetProjectionKey!,
          groupIndex: 0,
        },
        STAGING,
      )!;
    let shown: string[];
    let unsubscribe: () => void;

    function changeProjection() {
      useTabStore.setState(({ tabs }) => ({
        tabs: tabs.map((tab) => ({ ...tab, overridePhaseId: "other" })),
      }));
    }

    async function undoAndWait(saveGate?: ReturnType<typeof deferred>) {
      harness.autoSaveDelay = 60_000;
      const editor = await accepted();
      shown = [];
      unsubscribe = useInlineAiStore.subscribe((ai, previous) => {
        if (
          previous.status !== "diffShown" &&
          ai.status === "diffShown" &&
          ai.stagingId
        )
          shown.push(ai.stagingId);
      });
      revertGate = deferred();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

      const save = registry.saveDocument;
      const waited = vi
        .spyOn(registry, "saveDocument")
        .mockImplementationOnce(async (...args) => {
          await save(...args);
          if (saveGate) await saveGate.promise;
        });
      await act(async () => {
        expect(editor.commands.undo()).toBe(true);
        acquire();
        state().enqueue({
          sceneId: SCENE,
          stagingId: STAGING,
          mode,
          text: PROPOSAL,
        });
      });
      expect(revertRequests).toHaveLength(1);
      expect(isReproposalPriorityHeld()).toBe(true);
      const hold = state().reproposalHold!;
      const release = vi.spyOn(hold, "release");
      const handOff = vi.spyOn(hold, "handOff");
      return { release, handOff, editor, undone: editor.state.doc, waited };
    }

    afterEach(() => unsubscribe?.());

    function checkExit() {
      expect(state().reproposalHold).toBeNull();
      expect(state().pending).toBeNull();
      expect(revertRequests).toHaveLength(1);
      expect(ordinaryPayloads).toHaveLength(0);
      expect(harness.generate).not.toHaveBeenCalled();
    }

    it("取消成功で元の保存待ちを失効し、同じ ID を一度引き渡して表示成立で解く", async () => {
      const { release, handOff } = await undoAndWait();
      const original = state().pending;
      const { gate } = pauseRead(1);
      await act(async () => revertGate!.release());
      expect(original?.stagingId).toBe(STAGING);
      expect(state().pending).toBeNull();
      expect(handOff).not.toHaveBeenCalled();
      await act(async () => gate.release());
      expect(handOff).toHaveReturnedWith({ ok: true });
      expect(release).toHaveBeenCalledExactlyOnceWith("shown");
      expect(shown).toEqual([STAGING]);
      expect(diff()).toBe(PROPOSAL);
      checkExit();
    });

    function pauseRead(index: 1 | 2) {
      const gate = deferred();
      const read = prose.loadLatestProposedProse;
      const load = vi.spyOn(prose, "loadLatestProposedProse");
      if (index === 2) load.mockImplementationOnce(read);
      load.mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        await gate.promise;
        return result;
      });
      return { gate, load };
    }

    it.each(["normal-save", "suppressed", "shown", "scope-changed"] as const)(
      "%s で優先を解いた後の取消通知は通常の経路で一度表示する",
      async (reason) => {
        await undoAndWait();
        act(() => state().reproposalHold!.release(reason));
        const before = proposalReads;
        await act(async () => revertGate!.release());
        expect(proposalReads - before).toBe(2);
        expect(shown).toEqual([STAGING]);
        checkExit();
      },
    );

    it("保存を始めず投影を切り替えた後の初回通知は新しい面で受け取る", async () => {
      staging = null;
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      act(() => {
        acquire();
        changeProjection();
      });
      expect(state().lastReleaseReason).toBe("scope-changed");
      staging = "proposed";
      await act(async () => state().requestResurface(SCENE));
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
      expect(state().pending).toBeNull();
      expect(state().reproposalHold).toBeNull();
    });

    it.each(["superseded", "expired", "lease-released", "scope-changed"])(
      "%s 後に取消なしで保存が終われば別の提案の取消通知を一度表示する",
      async (reason) => {
        const { waited } = await undoAndWait();
        revertFault = "stage revert deferred";
        const key = documentKeyForEditor("scene", SCENE);
        // 後続の保存が既に並んでいても、元の待ちの決着で遅着の照合を終える。
        const gate = deferred();
        const following = runCoordinatedDocumentSave(key, async () => {
          await gate.promise;
          state().requestResurface(SCENE);
        });
        if (reason === "superseded") {
          act(() =>
            state().enqueue({
              sceneId: "other",
              stagingId: "other",
              mode,
              text: "次",
            }),
          );
          act(() => state().clear());
        } else if (reason === "expired") {
          await act(() => vi.advanceTimersByTimeAsync(10_000));
        } else if (reason === "lease-released") {
          act(() => acquireExclusiveDocumentMutationLease(key).release());
        } else act(changeProjection);
        expect(state().lastReleaseReason).toBe(reason);
        await act(async () => revertGate!.release());
        await expect(waited.mock.results[0].value).resolves.toBeUndefined();
        expect(ordinaryPayloads).toHaveLength(1);
        expect(staging).toBe("accepted");
        expect(shown).toEqual([]);
        if (reason === "expired" || reason === "lease-released")
          act(changeProjection);
        vi.spyOn(prose, "loadLatestProposedProse").mockResolvedValue({
          sceneId: SCENE,
          stagingId: "next",
          mode,
          text: "別の提案",
        });
        await act(async () => {
          gate.release();
          await following;
        });
        expect(shown).toEqual(["next"]);
        expect(state().pending).toBeNull();
        expect(state().reproposalHold).toBeNull();
      },
    );

    it("別 ID に交替した後の旧通知では新しい提案を保ち、先に届いた提案を一度表示する", async () => {
      await undoAndWait();
      const next = { sceneId: "other", stagingId: "other", mode, text: "次" };
      act(() => state().enqueue(next));
      await act(async () => revertGate!.release());
      expect(state().lastReleaseReason).toBe("superseded");
      expect(state().queue.other?.[0] ?? state().pending).toBe(next);
      expect(staging).toBe("proposed");
      expect(shown).toEqual([STAGING]);
      act(() => state().clear());
      checkExit();
    });

    it("保存を止めたまま解除した遅着の印は、作業場の切替で印とタイマーを外し再提示を出さない", async () => {
      const saveGate = deferred();
      await undoAndWait(saveGate);
      act(changeProjection);
      expect(state().lastReleaseReason).toBe("scope-changed");
      const timers = vi.getTimerCount();
      act(() =>
        setCurrentWorkspaceIdentity({
          path: "/late-mark-switch.gdx",
          openRevision: 2,
        }),
      );
      expect(vi.getTimerCount()).toBe(timers - 1);
      await act(async () => {
        revertGate!.release();
        saveGate.release();
      });
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(shown).toEqual([]);
      expect(state().reproposalHold).toBeNull();
      expect(harness.generate).not.toHaveBeenCalled();
      act(() => state().clear());
    });

    it("変換中に引き渡した提案は優先を解いても変換終了で一度表示する", async () => {
      const { editor, release, handOff } = await undoAndWait();
      fireEvent.compositionStart(editor.view.dom);
      expect(editor.view.composing).toBe(true);
      await act(async () => revertGate!.release());
      expect(handOff).toHaveReturnedWith({ ok: true });
      expect(release).toHaveBeenCalledExactlyOnceWith("suppressed");
      expect(state().pending?.stagingId).toBe(STAGING);
      expect(shown).toEqual([]);
      await act(async () => {
        fireEvent.compositionEnd(editor.view.dom);
      });
      expect(shown).toEqual([STAGING]);
      checkExit();
    });

    it("再読中に別の生成が始まったら列の先頭で待ち、idle で同じ提案を一度表示する", async () => {
      const { release } = await undoAndWait();
      const { gate } = pauseRead(2);
      await act(async () => revertGate!.release());
      act(() => useInlineAiStore.setState({ status: "generating" }));
      const received: PendingProseProposal[] = [];
      const stop = useProseStagingStore.subscribe(({ pending }) => {
        if (pending) received.push(pending);
      });
      await act(async () => gate.release());
      stop();
      expect(release).toHaveBeenCalledExactlyOnceWith("suppressed");
      const original = received[0];
      expect(original.stagingId).toBe(STAGING);
      expect(original.receipt).toBeDefined();
      expect(state().pending).toBeNull();
      expect(state().queue[SCENE][0]).toBe(original);
      expect(shown).toEqual([]);
      const capture = vi.spyOn(
        await import("./inlineAi/applyStagedProse"),
        "captureStagedProse",
      );
      await act(async () => useInlineAiStore.getState().reset());
      expect(shown).toEqual([STAGING]);
      expect(capture.mock.calls[0][1]).toBe(original);
      expect(capture.mock.calls[0][1].receipt).toBe(original.receipt);
      checkExit();
    });

    it("排他中に外部の本文を再読し、解除後に重複通知が来ても旧投影の置換を出さない", async () => {
      mode = "replace";
      const { editor, release } = await undoAndWait();
      const key = documentKeyForEditor("scene", SCENE);
      const lease = acquireExclusiveDocumentMutationLease(key);
      await act(async () => revertGate!.release());
      expect(state().pending?.mode).toBe("replace");
      const receipt = state().pending!.receipt;
      expect(receipt).toBeDefined();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(release).toHaveBeenCalledExactlyOnceWith("expired");
      expect(state().pending?.stagingId).toBe(STAGING);
      const text = "外部で書き直した場面の本文。";
      body = { ...body, content: paragraph(text), version: body.version + 1 };
      await act(async () =>
        useExternalWriteStore.getState().bumpReloadNonce(key),
      );
      await act(async () => lease.release());
      expect(shown).toEqual([]);
      expect(editor.state.doc.textContent).toBe(text);
      checkExit();
    });

    it("期限切れの再読が別文書の新しい優先枠に触れない", async () => {
      await undoAndWait();
      const { gate } = pauseRead(2);
      await act(async () => revertGate!.release());
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      const other = await act(
        async () =>
          acquireReproposalPriority(
            {
              sceneId: "other",
              documentKey: encodeDocumentKey(
                documentKeyForEditor("scene", "other"),
              ),
              projectionKey: null,
              groupIndex: 1,
            },
            "next",
          )!,
      );
      expect(other).not.toBeNull();
      expect(state().pending).toBeNull();
      await act(async () => gate.release());
      expect(state().reproposalHold).toBe(other);
      expect(shown).toEqual([]);
      act(() => other.release("left-scene"));
      checkExit();
    });

    it.each([false, true])(
      "期限後の重複通知で表示・破棄した提案を古い再読で再表示しない（解除後に再読開始=%s）",
      async (afterRelease) => {
        await undoAndWait();
        if (afterRelease)
          act(() => state().reproposalHold!.release("normal-save"));
        const { gate } = pauseRead(2);
        await act(async () => revertGate!.release());
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        await act(async () => state().requestResurface(SCENE));
        expect(shown).toEqual([STAGING]);
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: /^破棄/ }));
        });
        expect(staging).toBe("discarded");
        await act(async () => gate.release());
        expect(shown).toEqual([STAGING]);
        expect(diff()).toBeNull();
        checkExit();
      },
    );

    it("通常の通知で始めた再読は途中の優先取得で止めない", async () => {
      staging = null;
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      staging = "proposed";
      const { gate, load } = pauseRead(2);
      await act(async () => state().requestResurface(SCENE));
      expect(load).toHaveBeenCalledTimes(2);
      act(() => acquire().release("normal-save"));
      await act(async () => gate.release());
      expect(diff()).toBe(PROPOSAL);
      expect(state().pending).toBeNull();
    });

    it("離脱中に直接引き渡しても再マウントで同じ ID の最新の提案を読める", async () => {
      staging = null;
      const view = render(<Workspace />);
      await openScene(ORIGINAL, false);
      const { scope } = acquire();
      view.unmount();
      const hold = acquireReproposalPriority(scope, STAGING)!;
      const result = hold.handOff(
        { sceneId: SCENE, stagingId: STAGING, mode, text: "前の提案" },
        scope,
        state().resurfaceNonce,
      );
      hold.release("normal-save");
      staging = "proposed";
      render(<Workspace />);
      await openScene(ORIGINAL, true);
      expect(result).toEqual({ ok: false, reason: "no-hold" });
      expect(state().pending).toBeNull();
    });

    it("取得と同じバッチでペインを閉じても優先を残さない", async () => {
      staging = null;
      const view = render(<Workspace />);
      await openScene(ORIGINAL, false);
      act(() => {
        expect(acquire()).not.toBeNull();
        view.unmount();
      });
      expect(state().reproposalHold).toBeNull();
      expect(state().lastReleaseReason).toBe("left-scene");
    });

    it.each([1, 2] as const)(
      "%i 回目の読込中に期限が来ても通常の受取を続ける",
      async (index) => {
        const { release, waited } = await undoAndWait();
        const { gate, load } = pauseRead(index);
        await act(async () => revertGate!.release());
        expect(load).toHaveBeenCalledTimes(index);
        await expect(waited.mock.results[0].value).resolves.toBeUndefined();
        expect(shown).toEqual([]);
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(release).toHaveBeenCalledExactlyOnceWith("expired");
        await act(async () => gate.release());
        expect(shown).toEqual([STAGING]);
        checkExit();
      },
    );

    it("保存待ちの決着より先に再読が終わっても元要求に戻らず、閉じた後も旧 redo を止める", async () => {
      const gate = deferred();
      const { editor, undone, waited } = await undoAndWait(gate);
      await act(async () => revertGate!.release());
      expect(shown).toEqual([STAGING]);
      expect(staging).toBe("proposed");
      expect(body.content).toBe(JSON.stringify(undone.toJSON()));
      await act(async () => gate.release());
      expect(waited).toHaveBeenCalledOnce();
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "あとで" })),
      );
      expect(diff()).toBeNull();
      act(() => {
        redo(editor.state, editor.view.dispatch);
        expect(editor.state.doc.eq(undone)).toBe(true);
        editor.commands.insertContent("手入力");
        const edited = editor.state.doc;
        expect(editor.commands.undo()).toBe(true);
        expect(redo(editor.state, editor.view.dispatch)).toBe(true);
        expect(editor.state.doc.eq(edited)).toBe(true);
      });
      expect(shown).toEqual([STAGING]);
      checkExit();
    });

    it("再読中の重複通知では古い読込が最新の保持を解かない", async () => {
      const { release, handOff } = await undoAndWait();
      const { gate, load } = pauseRead(2);
      await act(async () => revertGate!.release());
      const latest = deferred();
      load.mockImplementationOnce(async () => {
        await latest.promise;
        return { sceneId: SCENE, stagingId: STAGING, mode, text: PROPOSAL };
      });
      await act(async () => state().requestResurface(SCENE));
      await act(async () => gate.release());
      expect(handOff).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      await act(async () => latest.release());
      expect(shown).toEqual([STAGING]);
      expect(release).toHaveBeenCalledExactlyOnceWith("shown");
      checkExit();
    });

    it.each([true, false])(
      "引渡し済みの pending は重複通知で消えず一度表示（期限切れ=%s）",
      async (expired) => {
        const { release, handOff, editor } = await undoAndWait();
        const lease = acquireExclusiveDocumentMutationLease(
          documentKeyForEditor("scene", SCENE),
        );
        expect(editor.isEditable).toBe(false);
        await act(async () => revertGate!.release());
        expect(release).not.toHaveBeenCalled();
        expect(handOff).toHaveReturnedWith({ ok: true });
        expect(shown).toEqual([]);
        const pending = state().pending;
        expect(pending?.stagingId).toBe(STAGING);
        await act(async () => state().requestResurface(SCENE));
        expect(handOff).toHaveReturnedWith({ ok: false, reason: "duplicate" });
        expect(release).not.toHaveBeenCalled();
        if (expired) await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(state().pending).toBe(pending);
        await act(async () => lease.release());
        expect(release).toHaveBeenCalledExactlyOnceWith(
          expired ? "expired" : "lease-released",
        );
        expect(shown).toEqual([STAGING]);
        checkExit();
      },
    );

    it.each([false, true])(
      "別 ID への交替後、古い読込は新 pending を上書きしない（期限切れ=%s）",
      async (expired) => {
        const { release } = await undoAndWait();
        const { gate } = pauseRead(2);
        await act(async () => revertGate!.release());
        if (expired) await act(() => vi.advanceTimersByTimeAsync(10_000));
        const next = { sceneId: "other", stagingId: "other", mode, text: "次" };
        act(() => state().enqueue(next));
        await act(async () => gate.release());
        expect(release).toHaveBeenCalledExactlyOnceWith(
          expired ? "expired" : "superseded",
        );
        expect(state().pending).toBe(next);
        expect(shown).toEqual([]);
        act(() => state().clear());
        checkExit();
      },
    );

    it.each([true, false])(
      "期限後に別文書を開始、取消応答あり=%s",
      async (reply) => {
        const { release, editor, undone } = await undoAndWait();
        await act(() => vi.advanceTimersByTimeAsync(10_000));
        expect(isReproposalPriorityHeld()).toBe(false);
        expect(release).toHaveBeenCalledExactlyOnceWith("expired");
        const other = new Editor({ extensions: [StarterKit] });
        const key = encodeDocumentKey(documentKeyForEditor("scene", "other"));
        const unregister = registerEditorDocument(other, () => key);
        try {
          act(() => {
            expect(
              useInlineAiStore.getState().startGeneration({
                commandId: "continue",
                mode: "insert",
                originalRange: null,
                originalText: "",
                insertPos: 1,
                activeEditor: other,
                abortController: new AbortController(),
              }),
            ).toBe(true);
          });
          const reads = proposalReads;
          if (reply) await act(async () => revertGate!.release());
          expect(proposalReads - reads).toBe(reply ? 1 : 0);
          expect(staging).toBe(reply ? "proposed" : "accepted");
          expect(useInlineAiStore.getState().activeDocumentKey).toBe(key);
          expect(shown).toEqual([]);
          checkExit();
          if (!reply) return;
          expect(deferralMarker).toBe("1");
          expect(body.content).toBe(JSON.stringify(undone.toJSON()));
          expect(redoDepth(editor.state)).toBeGreaterThan(0);
          act(() => redo(editor.state, editor.view.dispatch));
          expect(editor.state.doc.eq(undone)).toBe(true);
          vi.useRealTimers();
          cleanup();
          useInlineAiStore.getState().reset();
          useTabStore.setState(useTabStore.getInitialState());
          render(<Workspace />);
          await openScene(ORIGINAL, true);
          expect(shown).toEqual([STAGING]);
          checkExit();
        } finally {
          unregister();
          other.destroy();
        }
      },
    );

    it.each(["left-scene", "scope-changed", "workspace-reset"])(
      "読込中の %s で旧面に表示しない",
      async (reason) => {
        const { release } = await undoAndWait();
        proposalGate = deferred();
        await act(async () => revertGate!.release());
        expect(staging).toBe("proposed");
        act(() => {
          if (reason === "left-scene") cleanup();
          else if (reason === "scope-changed") changeProjection();
          else publishCurrentProjectId("other");
        });
        await act(async () => proposalGate.release());
        expect(release).toHaveBeenCalledExactlyOnceWith(reason);
        expect(shown).toEqual([]);
        checkExit();
      },
    );

    it.each([false, true])(
      "応答前に投影が変われば元の面に表示しない（期限切れ=%s）",
      async (expired) => {
        const { release } = await undoAndWait();
        if (expired) await act(() => vi.advanceTimersByTimeAsync(10_000));
        act(changeProjection);
        await act(async () => revertGate!.release());
        expect(release).toHaveBeenCalledExactlyOnceWith(
          expired ? "expired" : "scope-changed",
        );
        expect(shown).toEqual([]);
        checkExit();
      },
    );

    it.each(["no-target", "suppressed", "load-failed", "show-failed"])(
      "再提示が %s なら保持を残さない",
      async (reason) => {
        const { release } = await undoAndWait();
        const load = vi.spyOn(prose, "loadLatestProposedProse");
        if (reason === "no-target") load.mockResolvedValueOnce(null);
        if (reason === "load-failed")
          load.mockRejectedValueOnce(new Error("read failed"));
        if (reason === "suppressed")
          act(() => useInlineAiStore.setState({ status: "generating" }));
        if (reason === "show-failed") {
          mode = "replace";
          replaceTo = 999;
        }
        await act(async () => revertGate!.release());
        expect(release).toHaveBeenCalledExactlyOnceWith(reason);
        expect(shown).toEqual([]);
        if (reason === "show-failed") {
          expect(state().pending?.stagingId).toBe(STAGING);
          act(changeProjection);
        }
        checkExit();
      },
    );

    it.each(["normal-save", "save-failed"])(
      "自動保存が %s で終われば再提示を待たない",
      async (reason) => {
        const editor = await accepted();

        revertFault =
          reason === "normal-save" ? "stage revert deferred" : "write failed";
        act(() => {
          editor.commands.undo();
          acquire();
        });
        const release = vi.spyOn(state().reproposalHold!, "release");
        await waitFor(() =>
          expect(release).toHaveBeenCalledExactlyOnceWith(reason),
        );
        expect(state().reproposalHold).toBeNull();
        expect(diff()).toBeNull();
        expect(revertRequests).toHaveLength(1);
      },
    );

    it.each(["normal-save", "save-failed"])(
      "取消から %s で表示せず優先を解く",
      async (reason) => {
        const { release } = await undoAndWait();
        revertFault =
          reason === "normal-save" ? "stage revert deferred" : "write failed";
        await act(async () => revertGate!.release());
        expect(release).toHaveBeenCalledExactlyOnceWith(reason);
        expect(state().reproposalHold).toBeNull();
        expect(state().pending).toBeNull();
        expect(ordinaryPayloads).toHaveLength(reason === "normal-save" ? 1 : 0);
        expect(revertRequests).toHaveLength(1);
        expect(shown).toEqual([]);
      },
    );
  });

  it("自動保存で提案を戻して差分を表示し、反映のやり直しだけを止める", async () => {
    const editor = await accepted();
    revertGate = deferred();
    act(() => expect(editor.commands.undo()).toBe(true));
    expect(editor.state.doc.textContent).toBe(ORIGINAL);
    const undone = editor.state.doc;
    await waitFor(() => expect(revertRequests).toHaveLength(1));
    expect(revertRequests[0]).toMatchObject({
      stagingId: STAGING,
      body: {
        origin: "human",
        baseVersion: 1,
        contentJson: JSON.stringify(undone.toJSON()),
      },
    });
    expect(staging).toBe("accepted");
    expect(diff()).toBeNull();
    expect(redoDepth(editor.state)).toBeGreaterThan(0);
    act(() => redo(editor.state, editor.view.dispatch));
    expect(editor.state.doc.eq(undone)).toBe(true);

    await act(async () => revertGate?.release());
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
    expect(staging).toBe("proposed");
    expect(deferralMarker).toBe("1");
    expect(ordinaryPayloads).toHaveLength(0);
    expect(harness.toasts).toEqual([]);

    // 差分のロックでなく redo 自体が止まることを、差分を閉じて確かめる。
    act(() => fireEvent.click(screen.getByRole("button", { name: "あとで" })));
    await waitFor(() => expect(diff()).toBeNull());
    act(() => redo(editor.state, editor.view.dispatch));
    expect(editor.state.doc.eq(undone)).toBe(true);
    act(() => {
      editor.commands.insertContent("手入力");
      const edited = editor.state.doc;
      expect(edited.eq(undone)).toBe(false);
      expect(editor.commands.undo()).toBe(true);
      expect(editor.state.doc.eq(undone)).toBe(true);
      expect(redo(editor.state, editor.view.dispatch)).toBe(true);
      expect(editor.state.doc.eq(edited)).toBe(true);
    });
  });

  async function flushDuringQuiescence() {
    act(() => {
      acquireQuiescenceLease("workspace-open");
    });
    expect(editorBody()?.getAttribute("contenteditable")).toBe("false");
    expect(revertRequests).toHaveLength(0);
    expect(ordinaryPayloads).toHaveLength(0);
    await act(() => flushAllAutoSaves({ preexistingDraft: true }));
  }

  it("静止の lease 中の flush で本文が反映前と一致すれば取消を 1 回送り、通常の保存は行わない", async () => {
    const editor = await accepted();
    act(() => expect(editor.commands.undo()).toBe(true));
    expect(editor.state.doc.textContent).toBe(ORIGINAL);
    await flushDuringQuiescence();

    expect({ revertRequests, ordinaryPayloads }).toMatchObject({
      revertRequests: [{ stagingId: STAGING, body: { origin: "human" } }],
      ordinaryPayloads: [],
    });
  });

  it("静止の lease 中の flush で本文が反映前と違えば取消は送らず、通常の保存を 1 回行う", async () => {
    const editor = await accepted();
    act(() => {
      expect(editor.commands.undo()).toBe(true);
      expect(editor.commands.insertContent("字")).toBe(true);
    });
    expect(editor.state.doc.textContent).not.toBe(ORIGINAL);
    await flushDuringQuiescence();

    expect(revertRequests).toHaveLength(0);
    expect(ordinaryPayloads).toHaveLength(1);
  });

  it("先に打鍵を保存したら、後で反映前に戻っても通常保存だけを使う", async () => {
    const editor = await accepted();
    act(() => editor.commands.insertContent("手入力"));
    await waitFor(() => expect(ordinaryPayloads).toHaveLength(1));
    act(() => {
      expect(editor.commands.undo()).toBe(true);
      expect(editor.commands.undo()).toBe(true);
    });
    expect(editor.state.doc.textContent).toBe(ORIGINAL);
    await waitFor(() => expect(ordinaryPayloads).toHaveLength(2));
    expect(revertRequests).toHaveLength(0);
    expect(staging).toBe("accepted");
  });

  it.each(["staging entry is not in accepted status", "stage revert deferred"])(
    "%s なら同じ本文を一度だけ通常保存する",
    async (reason) => {
      const editor = await accepted();
      revertFault = reason;
      act(() => editor.commands.undo());
      await waitFor(() => expect(body.version).toBe(2));
      expect(revertRequests).toHaveLength(1);
      expect(ordinaryPayloads).toEqual([revertRequests[0].body]);
      expect(harness.toasts).toEqual([]);
      expect(diff()).toBeNull();
      act(() => {
        expect(redo(editor.state, editor.view.dispatch)).toBe(true);
        expect(editor.state.doc.textContent).toContain(PROPOSAL);
        expect(editor.commands.undo()).toBe(true);
      });
      await waitFor(() => expect(body.version).toBe(3));
      expect(revertRequests).toHaveLength(1);
    },
  );

  it("版の競合では通常保存に切り替えず、既存の自動保存失敗として扱う", async () => {
    const editor = await accepted();
    body = { content: paragraph(EXTERNAL), version: 2, updatedAt: DATE };
    act(() => editor.commands.undo());
    await waitFor(() => expect(harness.toastError).toHaveBeenCalledOnce());
    expect(revertRequests).toHaveLength(1);
    expect(ordinaryPayloads).toHaveLength(0);
    expect(body.content).toBe(paragraph(EXTERNAL));
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    act(() => {
      expect(redo(editor.state, editor.view.dispatch)).toBe(true);
      expect(editor.commands.undo()).toBe(true);
    });
    await waitFor(() => expect(ordinaryPayloads).toHaveLength(1));
    expect(revertRequests).toHaveLength(1);
  });

  // 書けたか不明な revert は、再送も通常保存への切り替えもしない。bridge の例外は
  // 「失敗の文言が fallback の対象でも」止まる（文言でなく通信の失敗かどうかで決める）。
  it.each([
    [
      "応答を受け取れなかった通信の失敗",
      "staging entry is not in accepted status",
    ],
    [
      "応答待ちの時間切れ",
      "IPC timeout after 30000ms: staging entry is not in accepted status",
    ],
  ])(
    "%sでは、書けたか不明の revert を再送せず通常保存にも切り替えない",
    async (_label, thrown) => {
      const editor = await accepted();
      revertThrow = thrown;
      act(() => editor.commands.undo());
      await waitFor(() => expect(harness.toastError).toHaveBeenCalledOnce());
      expect(revertRequests).toHaveLength(1);
      expect(ordinaryPayloads).toHaveLength(0);
      expect(staging).toBe("accepted");
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      // 次の保存は通常の自動保存で、revert は再送されない。
      revertThrow = null;
      act(() => {
        expect(redo(editor.state, editor.view.dispatch)).toBe(true);
        expect(editor.commands.undo()).toBe(true);
      });
      await waitFor(() => expect(ordinaryPayloads).toHaveLength(1));
      expect(revertRequests).toHaveLength(1);
    },
  );
});

describe("本文提案を『あとで』にする", () => {
  const later = () => screen.getByRole("button", { name: "あとで" });
  const enqueue = (stagingId: string, text = PROPOSAL) =>
    useProseStagingStore.getState().enqueue({
      stagingId,
      sceneId: SCENE,
      text,
      mode: "insert",
    });

  it("保存完了まで差分を保持し、開き直すと新着より先に延期した提案を出す", async () => {
    const view = await start();
    const readsBefore = proposalReads;
    act(() => enqueue("already-queued"));
    const gate = deferred();
    deferralGate = gate;
    try {
      await act(async () => fireEvent.click(later()));
      expect(diff()).toBe(PROPOSAL);
      expect(deferralMarker).toBeNull();
    } finally {
      await act(async () => gate.release());
    }
    expect(deferralMarker).toBe("1");
    expect(staging).toBe("proposed");
    expect(discards).toBe(0);
    expect(diff()).toBeNull();
    expect(editorBody()?.textContent).toBe(ORIGINAL);
    expect(proposalReads).toBe(readsBefore);
    expect(harness.toasts).toContain(i18next.t("inlineAi.deferDone"));

    await act(async () => enqueue(STAGING));
    expect(diff()).toBeNull();
    expect(useProseStagingStore.getState().pending).toBeNull();
    try {
      await act(() =>
        processExternalEventsForTest(
          [
            {
              id: 1,
              eventUid: "proposal",
              projectId: PROJECT,
              sceneId: SCENE,
              domain: "prose",
              opType: "prose.propose",
              entityType: "prose_staging",
              entityId: "new-proposal",
              payload: "{}",
              sessionId: "external",
              sequence: 1,
              timestamp: 1,
              prevHash: "0",
              hash: "1",
            },
          ],
          PROJECT,
        ),
      );
    } finally {
      stopExternalWriteFeed();
    }
    expect(diff()).toBeNull();
    const { pending, queue } = useProseStagingStore.getState();
    expect(pending).toBeNull();
    expect(queue?.[SCENE]?.map((p) => p.stagingId)).toEqual([
      STAGING,
      "already-queued",
      "new-proposal",
    ]);
    view.unmount();
    render(<Workspace />);
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
  });

  it("印があっても場面を開き直すと同じ提案を表示する", async () => {
    const view = await start();
    await act(async () => fireEvent.click(later()));
    expect(diff()).toBeNull();
    view.unmount();
    render(<Workspace />);
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
  });

  it("印の保存に失敗したら差分を残して知らせる", async () => {
    await start();
    deferralSaveFails = true;
    await act(async () => fireEvent.click(later()));
    expect(deferralMarker).toBeNull();
    expect(discards).toBe(0);
    expect(diff()).toBe(PROPOSAL);
    expect(later()).toBeEnabled();
    expect(harness.toasts).toContain(i18next.t("inlineAi.deferFailed"));
  });
});

describe("作者の本文提案の反映", () => {
  it("提供文の下書きを採用すると生成ブロックに印が付く", async () => {
    render(<Workspace />);
    let pos: number;
    const block = () =>
      useEditorStore.getState().editor!.state.doc.nodeAt(pos)!;
    await openScene(ORIGINAL, true, () => {
      const ed = useEditorStore.getState().editor!;
      ed.commands.insertContentAt(ed.state.doc.content.size, {
        type: "sceneBeat",
        attrs: { id: "beat-1", beatType: "free" },
        content: [{ type: "text", text: "ビート" }],
      });
      pos = ensureGeneratedBlock(ed, "beat-1")!.blockPos;
      ed.commands.setTextSelection(pos + 2);
      expect(block().attrs.modified).toBe(false);
    });
    expect(block().textContent).toBe(PROPOSAL);
    expect(block().attrs.modified).toBe(false);
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(block().textContent).toBe(PROPOSAL);
    expect(block().attrs.modified).toBe(true);
  });

  it("読めない列で提案を採用してから追加したビートは、分割で開いた後も未保存のまま残る", async () => {
    storedBeats = "[";
    await start();
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(savedBeats).toBe(storedBeats);
    expect.soft(getUnplacedBeatBasis(SCENE)).toBeUndefined();
    const extra = {
      id: "extra",
      beatType: "free" as const,
      pov: null,
      collapsed: false,
      content: [],
    };
    act(() => useUnplacedBeatsStore.getState().addBeat(SCENE, extra));
    const checkUnsaved = async () => {
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow();
      });
      expect(
        useEditorSessionStore
          .getState()
          .isDocumentDirty(treeDocumentKey(SCENE)),
      ).toBe(true);
      expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toEqual([extra]);
      expect(ordinaryPayloads).toHaveLength(0);
    };
    await checkUnsaved();
    const peer = render(
      <EditorPane
        nodeId={SCENE}
        contentType="scene"
        groupIndex={1}
        onFocus={() => {}}
      />,
    );
    await waitFor(() => {
      const editor = peer.container.querySelector(".tiptap.ProseMirror");
      expect(editor?.textContent).toContain(PROPOSAL);
      expect(editor?.getAttribute("contenteditable")).toBe("true");
    });
    await checkUnsaved();
  });

  it("一部だけ変換できる列で提案を採用し、次の本文保存でも原文を残す", async () => {
    const visible = { id: "visible", beatType: "free", content: [] };
    storedBeats = JSON.stringify(
      [{ id: "bad", content: [{ type: "paragraph", content: 1 }] }, visible],
      null,
      2,
    );
    await start();
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(savedBeats).toBe(storedBeats);
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toEqual([visible]);
    act(() => {
      useEditorStore.getState().editor!.commands.insertContent("手入力");
    });
    await act(flushAllAutoSaves);
    expect(body.content).toContain("手入力");
    expect(ordinaryPayloads[0]?.baseVersion).toBe(1);
    expect(savedBeats).toBe(storedBeats);
    expect(getUnplacedBeatBasis(SCENE)).toBeUndefined();
  });

  // 反映の保存が書いた列と保存の結果の版を、Grid の書込みの基点にする（W10a-1 の R6）。
  it("反映の保存が成功したら、書いた列と保存の結果の版を基点にする", async () => {
    await start();
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(getUnplacedBeatBasis(SCENE)).toEqual({
      version: body.version,
      doc: beatDocOf(JSON.parse(savedBeats)),
    });
  });

  it("差分中は履歴に残さない挿入も拒み、破棄で元の本文に戻る", async () => {
    mode = "replace";
    await start();
    const ed = useEditorStore.getState().editor!;
    const preview = ed.state.doc;
    act(() => {
      ed.view.dispatch(
        ed.state.tr.insertText("別の追記", 2).setMeta("addToHistory", false),
      );
    });
    expect(ed.state.doc.eq(preview)).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^破棄/ }));
    });
    expect(ed.state.doc.textContent).toBe(ORIGINAL);
    expect(staging).toBe("discarded");
    expect(saves).toHaveLength(0);
  });

  it("ビート生成が全部終わってから差分を出し、差分中は生成を止めて知らせる", async () => {
    render(<Workspace />);
    let endFirst!: () => void;
    let endSecond!: () => void;
    await openScene(ORIGINAL, false, () => {
      const ed = useEditorStore.getState().editor!;
      ed.commands.insertContentAt(ed.state.doc.content.size, {
        type: "sceneBeat",
        attrs: { id: "beat-1", beatType: "free" },
        content: [{ type: "text", text: "ビート" }],
      });
      expect(ensureGeneratedBlock(ed, "beat-1")).not.toBeNull();
      endFirst = beginBeatStream(ed);
      endSecond = beginBeatStream(ed);
    });
    expect(useProseStagingStore.getState().pending?.stagingId).toBe(STAGING);
    await act(async () => {
      endFirst();
      endFirst();
    });
    expect(diff()).toBeNull();
    await act(async () => endSecond());
    await waitFor(() => expect(diff()).toBe(PROPOSAL));

    const ed = useEditorStore.getState().editor!;
    const preview = ed.state.doc;
    expect(ensureGeneratedBlock(ed, "beat-1")).toBeNull();
    expect(harness.toasts).toContain(i18next.t("inlineAi.pendingBlocked"));
    expect(
      appendBeatChunk(ed, "beat-1", "生成の続き", {
        model: "test",
        traceId: "beat",
      }),
    ).toBe(false);
    expect(ed.state.doc.eq(preview)).toBe(true);
  });

  it("本文の保存が失敗しても差分を残し、もう一度反映できる", async () => {
    await start();
    saveFault = "fail";
    await apply();
    await waitFor(() => expect(saves[0]?.result).toBe("failed"));
    expect(staging).toBe("proposed");
    expect(diff()).toBe(PROPOSAL);
    expect(body.content).toBe(paragraph(ORIGINAL));
    await waitFor(() =>
      expect(harness.toasts).toContain(
        "反映できませんでした。本文は変わっていません。",
      ),
    );
    saveFault = "none";
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(bodyHasProposal()).toBe(true);
  });

  it("反映の応答待ちに連打しても呼び出しは 1 回", async () => {
    await start();
    acceptFault = "hold";
    await apply();
    await waitFor(() => expect(acceptRequests).toHaveLength(1));
    const button = applyButton()!;
    const discard = screen.getByRole<HTMLButtonElement>("button", {
      name: /^破棄/,
    });
    expect(button.disabled).toBe(true);
    expect(discard.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(discard);
      pressBodyKey("Tab");
      pressBodyKey("Escape");
    });
    expect(acceptRequests).toHaveLength(1);
    await act(toggleLinearModeAfterSave);
    expect(useTabStore.getState().isLinearMode).toBe(false);
    expect(discards).toBe(0);
    expect(diff()).toBe(PROPOSAL);
    await act(async () => acceptGate.release());
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(bodyHasProposal()).toBe(true);
  });

  it("本文・帰属・再生の手順と提案を一度で保存し、そのまま入力して保存できる", async () => {
    await start();
    const ed = useEditorStore.getState().editor!;
    const before = ed.state.doc;
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(staging).toBe("accepted");
    expect(atomicPayloads).toHaveLength(1);
    const [payload] = atomicPayloads;
    expect(payload.baseVersion).toBe(0);
    expect(payload.authorshipSpans).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: "ai" })]),
    );
    const replayed = payload.timelapseSteps?.reduce<ProseMirrorNode>(
      (doc, step) => Step.fromJSON(ed.schema, step).apply(doc).doc!,
      ed.schema.nodeFromJSON(JSON.parse(paragraph(ORIGINAL))),
    );
    expect(replayed?.toJSON()).toEqual(JSON.parse(body.content));
    expect(ed.state.doc.toJSON()).toEqual(JSON.parse(body.content));
    expect(ed.state.doc.textContent).toBe(before.textContent);
    await act(async () => {
      ed.commands.insertContent("手入力");
    });
    await waitFor(() => expect(body.content).toContain("手入力"));
    expect(saves.map((save) => save.baseVersion)).toEqual([0, 1]);
    expect(atomicPayloads).toHaveLength(1);
  });

  it("置換の反映は差分だけを適用し、取り消すと元の範囲が戻る", async () => {
    mode = "replace";
    await start();
    const ed = useEditorStore.getState().editor!;
    const selection = ed.state.doc.content.size - 1;
    act(() => {
      ed.commands.setTextSelection(selection);
    });
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    expect(ed.state.doc.textContent).toBe(PROPOSAL + ORIGINAL.slice(2));
    expect(ed.state.selection.from).toBe(selection - 2);
    act(() => {
      expect(ed.commands.undo()).toBe(true);
    });
    expect(ed.state.doc.textContent).toBe(ORIGINAL);
    await waitFor(() =>
      expect(saves.map(({ baseVersion }) => baseVersion)).toEqual([0, 1]),
    );
  });

  it.each(["append", "insert", "replace"] as const)(
    "本文の版が変わった場合の %s",
    async (kind) => {
      mode = kind;
      await start();
      body = { content: paragraph(EXTERNAL), version: 1, updatedAt: DATE };
      await apply();
      await waitFor(() =>
        expect(editorBody()?.textContent).toContain(EXTERNAL),
      );
      expect(staging).toBe("proposed");
      expect(body.content).toBe(paragraph(EXTERNAL));
      if (kind === "replace") {
        expect(diff()).toBeNull();
        expect(harness.toasts).toContain(
          "本文が更新されたため、提案を閉じました。提案は残っています。",
        );
      } else {
        await waitFor(() => expect(diff()).toBe(PROPOSAL));
        expect(harness.toasts).toContain(
          "本文が更新されたため、読み直して提案を出し直しました。",
        );
        await apply();
        await waitFor(() => expect(staging).toBe("accepted"));
        expect(atomicPayloads.map(({ baseVersion }) => baseVersion)).toEqual([
          0, 1,
        ]);
      }
    },
  );

  it.each(["discarded", null] as const)(
    "確定済みまたは消えた提案を閉じる (%s)",
    async (status) => {
      await start();
      staging = status;
      await apply();
      await waitFor(() => expect(diff()).toBeNull());
      expect(harness.toasts).toContain(
        i18next.t("inlineAi.proposalAlreadyFinalized"),
      );
      expect(body.content).toBe(paragraph(ORIGINAL));
      expect(editorBody()?.textContent).toBe(ORIGINAL);
    },
  );

  it("エディタが差分の表示を拒んだら提案をキューに残す", async () => {
    render(<Workspace />);
    await openScene(ORIGINAL, false, () => {
      useEditorStore.getState().editor!.registerPlugin(
        new Plugin({
          filterTransaction: (transaction) =>
            transaction.getMeta("inlineAiInsert") !== true,
        }),
      );
    });
    expect(useProseStagingStore.getState().pending?.stagingId).toBe(STAGING);
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(editorBody()?.textContent).toBe(ORIGINAL);
    expect(staging).toBe("proposed");
  });

  it("未保存の本文を保存できてから差分を表示する", async () => {
    saveFault = "fail";
    render(<Workspace />);
    await openScene(ORIGINAL, false, () => {
      useEditorStore.getState().editor!.commands.insertContent("未保存");
    });
    await waitFor(() => expect(saves[0]?.result).toBe("failed"));
    expect(diff()).toBeNull();
    expect(body.content).toBe(paragraph(ORIGINAL));
    expect(useProseStagingStore.getState().pending?.stagingId).toBe(STAGING);
    saveFault = "none";
    act(() => useEditorStore.getState().editor!.commands.insertContent("追加"));
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
    expect(body.content).toContain("未保存");
    expect(body.content).toContain("追加");
    await apply();
    await waitFor(() => expect(staging).toBe("accepted"));
    expect(body.content).toContain("未保存");
    expect(body.content).toContain("追加");
    expect(bodyHasProposal()).toBe(true);
  });

  it("保存待ちに本文が変わった置換は、提案を残して表示を見送る", async () => {
    mode = "replace";
    render(<Workspace />);
    let blocker: Promise<void> | undefined;
    try {
      await openScene(ORIGINAL, false, () => {
        blocker = serializeSceneWrite(SCENE, () => acceptGate.promise);
        useEditorStore.getState().editor!.commands.insertContent("保存待ち");
      });
      expect(useProseStagingStore.getState().pending?.stagingId).toBe(STAGING);
      act(() =>
        useEditorStore.getState().editor!.commands.insertContent("追加"),
      );
    } finally {
      await act(async () => {
        acceptGate.release();
        await blocker;
      });
    }
    await waitFor(() =>
      expect(useProseStagingStore.getState().pending).toBeNull(),
    );
    await waitFor(() => expect(body.content).toContain("追加"));
    expect(diff()).toBeNull();
    expect(staging).toBe("proposed");
    expect(atomicPayloads).toHaveLength(0);
  });

  it("送信待ちに伏線の印の版が変わったら、本文を読み直して差分を出し直す", async () => {
    foreshadowVersion = 1;
    await start();
    const ed = useEditorStore.getState().editor!;
    let rolledBack: string | undefined;
    ed.on("transaction", ({ transaction }) => {
      if (transaction.getMeta("inlineAiRollback"))
        rolledBack = transaction.doc.textContent;
    });
    const readsBefore = bodyReads;
    const blocker = serializeSceneWrite(SCENE, () => acceptGate.promise);
    try {
      await apply();
      expect(applyButton()?.disabled).toBe(true);
      foreshadowVersion = 2;
      act(() => {
        const tr = ed.state.tr.setMeta("foreshadowVersionRefresh", true);
        tr.before.descendants((node, pos) => {
          for (const mark of node.marks) {
            if (mark.type !== ed.schema.marks.foreshadowPayoff) continue;
            tr.addMark(
              pos,
              pos + node.nodeSize,
              mark.type.create({
                ...mark.attrs,
                baseVersion: foreshadowVersion,
              }),
            );
          }
        });
        expect(tr.docChanged).toBe(true);
        ed.view.dispatch(tr);
        expect(ed.state.doc.eq(tr.doc)).toBe(true);
      });
    } finally {
      await act(async () => {
        acceptGate.release();
        await blocker;
      });
    }
    await waitFor(() =>
      expect(harness.toasts).toContain(
        i18next.t("inlineAi.proposalApplyConflictRetry"),
      ),
    );
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
    expect(atomicPayloads).toHaveLength(0);
    expect(bodyReads).toBeGreaterThan(readsBefore);
    expect(rolledBack).toBe(ORIGINAL);
    expect(bodyHasProposal()).toBe(false);
  });

  it("取引の応答が失われても、保存された本文を読み直して一度だけ表示する", async () => {
    await start();
    const readsBefore = bodyReads;
    acceptFault = "lost";
    recoveryReadFailures = 2;
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    await waitFor(() => expect(editorBody()?.textContent).toContain(PROPOSAL));
    expect(editorBody()?.textContent?.split(PROPOSAL)).toHaveLength(2);
    expect(staging).toBe("accepted");
    expect(atomicPayloads).toHaveLength(1);
    expect(bodyReads).toBeGreaterThan(readsBefore);
    expect(recoveryReads).toBe(3);
    expect(harness.toasts).not.toContain(
      i18next.t("inlineAi.proposalAlreadyFinalized"),
    );
  });

  it.each([
    ["印なし", null],
    ["伏線の印あり", 1],
  ])(
    "当てた本文が食い違った時は打鍵を残し、競合の帯で自分の編集を保存できる（%s）",
    async (_, version) => {
      foreshadowVersion = version;
      await start();
      const ed = useEditorStore.getState().editor!;
      // 保存の後の当て込みでだけ本文を足し、保存した本文と食い違わせる。
      act(() => {
        ed.registerPlugin(
          new Plugin({
            appendTransaction: (transactions, _old, state) =>
              transactions.some((tr) => tr.getMeta(STAGED_PROSE_COMMITTED))
                ? state.tr.insertText("*", 1)
                : null,
          }),
        );
      });
      const gate = (recoveryReadGate = deferred());
      await apply();
      await waitFor(() => expect(recoveryReads).toBe(1));
      act(() => {
        ed.commands.insertContent("窓の打鍵");
      });
      await act(async () => {
        gate.release();
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(editorBody()?.textContent).toContain("窓の打鍵");
      expect(editorBody()?.textContent?.split(PROPOSAL)).toHaveLength(2);
      expect(body.content.split(PROPOSAL)).toHaveLength(2);
      expect(staging).toBe("accepted");
      // 版が古いままなので黙って上書きせず、競合の帯で作者に選ばせる。
      const banner = () =>
        document.querySelector('[data-testid="external-edit-conflict"]');
      await waitFor(() => expect(banner()).not.toBeNull());
      expect(body.content).not.toContain("窓の打鍵");
      const keep = Array.from(banner()!.querySelectorAll("button")).find(
        (button) =>
          button.textContent?.includes(i18next.t("externalWrite.keepMine")),
      );
      await act(async () => {
        fireEvent.click(keep!);
      });
      await confirmMine();
      await waitFor(() => expect(body.content).toContain("窓の打鍵"), {
        timeout: 10_000,
      });
      expect(body.content.split(PROPOSAL)).toHaveLength(2);
      expect(body.content.includes("foreshadow-1")).toBe(version !== null);
      expect(banner()).toBeNull();
    },
    20_000,
  );

  it("当てた本文が食い違っても打っていなければ、読み直して帯は出さない", async () => {
    await start();
    act(() => {
      useEditorStore.getState().editor!.registerPlugin(
        new Plugin({
          appendTransaction: (transactions, _old, state) =>
            transactions.some((tr) => tr.getMeta(STAGED_PROSE_COMMITTED))
              ? state.tr.insertText("*", 1)
              : null,
        }),
      );
    });
    await apply();
    await waitFor(() => {
      expect(editorBody()?.textContent).toContain(PROPOSAL);
      expect(editorBody()?.textContent).not.toContain("*");
    });
    expect(
      document.querySelector('[data-testid="external-edit-conflict"]'),
    ).toBeNull();
  });

  it("当てた本文が食い違っても、置換で外れた配置済みのビートは未配置に残る", async () => {
    mode = "replace";
    replaceTo = 11;
    render(<Workspace />);
    // 段落「窓が」、ビート、段落「開いていた。」にする。置換の範囲がビートをまたぐ。
    await openScene(ORIGINAL, true, () => {
      useEditorStore.getState().editor!.commands.insertContentAt(3, {
        type: "sceneBeat",
        attrs: { id: "beat-1", beatType: "free" },
        content: [{ type: "text", text: "ビート" }],
      });
    });
    const ed = useEditorStore.getState().editor!;
    act(() => {
      ed.registerPlugin(
        new Plugin({
          appendTransaction: (transactions, _old, state) =>
            transactions.some((tr) => tr.getMeta(STAGED_PROSE_COMMITTED))
              ? state.tr.insertText("*", 1)
              : null,
        }),
      );
    });
    const gate = (recoveryReadGate = deferred());
    await apply();
    await waitFor(() => expect(recoveryReads).toBe(1));
    expect(atomicPayloads[0]?.unplacedBeatsDoc).toContain("beat-1");
    act(() => {
      ed.commands.insertContent("窓の打鍵");
    });
    await act(async () => {
      gate.release();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    const banner = () =>
      document.querySelector('[data-testid="external-edit-conflict"]');
    await waitFor(() => expect(banner()).not.toBeNull());
    const keep = Array.from(banner()!.querySelectorAll("button")).find(
      (button) =>
        button.textContent?.includes(i18next.t("externalWrite.keepMine")),
    );
    await act(async () => {
      fireEvent.click(keep!);
    });
    await confirmMine();
    await waitFor(() => expect(body.content).toContain("窓の打鍵"), {
      timeout: 10_000,
    });
    expect(savedBeats).toContain("beat-1");
    // 置換で消した文のゴミ箱への取り込みを、次の試験に残さない。
    useTrashBinStore.setState({ activeProjectId: PROJECT, pendingQueue: [] });
    await flushQuiescenceParticipants();
    useTrashBinStore.setState({ pendingQueue: [] });
  }, 20_000);

  it("付随データの取得中に版が進んだら、新しい本文と印を一緒に読み直す", async () => {
    mode = "replace";
    await start();
    body = { content: paragraph(EXTERNAL), version: 1, updatedAt: DATE };
    const newest = "翌朝、白い鳥が戻ってきた。";
    duringSidecarRead = () => {
      duringSidecarRead = undefined;
      body = { content: paragraph(newest), version: 2, updatedAt: DATE };
      foreshadowVersion = 2;
    };
    await apply();
    await waitFor(() => expect(editorBody()?.textContent).toBe(newest));
    const ed = useEditorStore.getState().editor!;
    expect(
      ed.state.doc.firstChild?.firstChild?.marks[0]?.attrs.baseVersion,
    ).toBe(2);
    expect(staging).toBe("proposed");
    expect(diff()).toBeNull();
  });

  it("置換の保存が失敗したらゴミ箱は空で、成功後に削除した断片が1件入る", async () => {
    useTrashBinStore.setState({ activeProjectId: PROJECT, pendingQueue: [] });
    const enqueueTrash = vi.spyOn(
      useTrashBinStore.getState(),
      "enqueuePending",
    );
    mode = "replace";
    await start();
    saveFault = "fail";
    await apply();
    await waitFor(() => expect(applyButton()?.disabled).toBe(false));
    await flushQuiescenceParticipants();
    expect(enqueueTrash).not.toHaveBeenCalled();

    saveFault = "none";
    await apply();
    await waitFor(() => expect(diff()).toBeNull());
    await flushQuiescenceParticipants();
    expect(enqueueTrash).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ previewText: ORIGINAL.slice(0, 2) }),
      expect.anything(),
    );
    useTrashBinStore.setState({ pendingQueue: [] });
  });

  it("本文が同じ版でも伏線の版が変わったら差分を出し直す", async () => {
    foreshadowVersion = 1;
    await start();
    foreshadowVersion = 2;
    await apply();
    await waitFor(() =>
      expect(harness.toasts).toContain(
        "本文が更新されたため、読み直して提案を出し直しました。",
      ),
    );
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
    expect(body.version).toBe(0);
    await apply();
    await waitFor(() => expect(staging).toBe("accepted"));
    expect(
      atomicPayloads.map((p) => p.foreshadowBaseVersions["foreshadow-1"]),
    ).toEqual([1, 2]);
  });

  it.each(["lost", "lostBeforeCommit"] as const)(
    "成否不明の間は破棄を止め、再照合して一度だけ反映する (%s)",
    async (fault) => {
      await start();
      acceptFault = fault;
      recoveryReadFailures = Infinity;
      await apply();
      await waitFor(() =>
        expect(harness.toastError).toHaveBeenCalledWith(UNKNOWN_NOTICE, {
          id: UNKNOWN_NOTICE_ID,
          duration: Infinity,
          dismissible: false,
        }),
      );
      expect(recoveryReads).toBe(3);
      await waitFor(() => expect(applyButton()?.disabled).toBe(false));
      expect(diff()).toBe(PROPOSAL);
      const discard = screen.getByRole<HTMLButtonElement>("button", {
        name: /^破棄/,
      });
      expect(discard.disabled).toBe(true);
      act(() => {
        fireEvent.click(discard);
        pressBodyKey("Escape");
        useEditorStore.getState().editor!.commands.insertContent("入力不可");
      });
      expect(editorBody()?.textContent).not.toContain("入力不可");
      expect(diff()).toBe(PROPOSAL);
      expect(discards).toBe(0);
      expect(harness.toastDismiss).not.toHaveBeenCalled();

      acceptFault = "none";
      recoveryReadFailures = 0;
      if (fault === "lost") await apply();
      else
        await act(async () => {
          pressBodyKey("Tab");
        });
      await waitFor(() => expect(diff()).toBeNull());
      expect(staging).toBe("accepted");
      expect(body.version).toBe(1);
      expect(atomicPayloads).toHaveLength(fault === "lost" ? 1 : 2);
      expect(editorBody()?.textContent?.split(PROPOSAL)).toHaveLength(2);
      expect(body.content.split(PROPOSAL)).toHaveLength(2);
      expect(harness.toastDismiss).toHaveBeenCalledWith(UNKNOWN_NOTICE_ID);
    },
  );

  it("成否不明のままアプリを閉じられ、差分前の打鍵は開き直しても残る", async () => {
    const view = render(<Workspace />);
    await openScene(ORIGINAL, true, () => {
      useEditorStore.getState().editor!.commands.insertContent("差分前の打鍵");
    });
    acceptFault = "lostBeforeCommit";
    recoveryReadFailures = Infinity;
    await apply();
    await waitFor(() => expect(harness.toasts).toContain(UNKNOWN_NOTICE));
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    const close = vi.fn();
    const flush = vi.fn(flushAllAutoSaves);
    const preventDefault = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: guardInlineAiBeforeLeave,
      flush,
      close,
      onFailure: vi.fn(),
    });
    // 画面の切替は止めたまま、終了だけを通す。
    expect(guardInlineAiPending({ silent: true })).toBe(true);
    expect(isInlineAiBlockingLeave()).toBe(false);
    expect(hasUnresolvedEditorChanges()).toBe(false);
    await act(async () => controller.handleCloseRequest({ preventDefault }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();
    expect(saves).toHaveLength(1);
    expect(body.content).toContain("差分前の打鍵");
    expect(bodyHasProposal()).toBe(false);

    view.unmount();
    expect(harness.toastDismiss).toHaveBeenCalledWith(UNKNOWN_NOTICE_ID);
    // 作品の切り替えで画面を外すと、差分の状態は残らない。
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(bodyHasProposal()).toBe(false);
    resetRenderer();
    render(<Workspace />);
    await openScene("差分前の打鍵", true);
    expect(staging).toBe("proposed");
  });

  it("提案の差分の間は 1 画面でも未配置ビートを編集できず、破棄すれば編集できる", async () => {
    await start();
    const beat = {
      id: "beat-1",
      beatType: "free",
      pov: null,
      collapsed: false,
      content: [],
    };
    const add = () =>
      act(() =>
        useUnplacedBeatsStore
          .getState()
          .addBeat(
            SCENE,
            beat as unknown as Parameters<
              ReturnType<typeof useUnplacedBeatsStore.getState>["addBeat"]
            >[1],
          ),
      );
    add();
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toHaveLength(0);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^破棄/ }));
    });
    await waitFor(() => expect(diff()).toBeNull());
    add();
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toHaveLength(1);
  });

  it("差分の間に外で本文が変わった知らせは、破棄した後も残る", async () => {
    await start();
    act(() => {
      body = {
        ...body,
        content: paragraph("外で書いた文。"),
        version: body.version + 1,
      };
      notifySameRendererDocumentWrite(treeDocumentKey(SCENE), {
        domain: "editor",
        opType: "scene.update",
      });
    });
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^破棄/ }));
    });
    await waitFor(() => expect(diff()).toBeNull());
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(body.content).toBe(paragraph("外で書いた文。"));
    expect(saves).toHaveLength(0);
  });

  it.each(["反映", "破棄"] as const)(
    "帯で自動保存の予約が残っていても、本文が保存済みなら差分を出して%sできる",
    async (action) => {
      // 予約の時間が来る前の状態を保つ。
      harness.autoSaveDelay = 60_000;
      render(<Workspace />);
      proposalGate = deferred();
      act(() => useTabStore.getState().openPinned(SCENE));
      await waitFor(() =>
        expect(editorBody()?.getAttribute("contenteditable")).toBe("true"),
      );
      act(() => {
        useEditorStore.getState().editor!.commands.insertContent("打鍵。");
      });
      // 提案の通知の側は、本文を直接保存してから帯を出す。直接の保存は予約を残す。
      await act(() => saveScene(SCENE));
      expect(body.content).toContain("打鍵。");
      act(() => {
        useExternalWriteStore.getState().pushConflict({
          documentKey: treeDocumentKey(SCENE),
          sceneId: SCENE,
          domain: "prose",
          opType: "prose.propose",
          entityId: STAGING,
        });
      });
      expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
      await act(async () => proposalGate.release());
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
      if (action === "反映") {
        await apply();
        await waitFor(() => expect(staging).toBe("accepted"));
        expect(body.content).toContain(PROPOSAL);
      } else {
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: /^破棄/ }));
        });
        await waitFor(() => expect(staging).toBe("discarded"));
        expect(body.content).not.toContain(PROPOSAL);
      }
      await waitFor(() => expect(diff()).toBeNull());
      expect(body.content).toContain("打鍵。");
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    },
    20_000,
  );

  it("帯の「保持」は、残した本文を保存するまで未保存の印を立てる", async () => {
    harness.autoSaveDelay = 60_000;
    staging = null;
    render(<Workspace />);
    await openScene(ORIGINAL, false);
    // 打っていない画面にも、差分の間に届いた書込みの帯は残る。
    act(() => {
      body = { ...body, content: paragraph("外で書いた文。"), version: 1 };
      useExternalWriteStore.getState().pushConflict({
        documentKey: treeDocumentKey(SCENE),
        sceneId: SCENE,
        domain: "editor",
        opType: "scene.update",
        entityId: SCENE,
      });
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: i18next.t("externalWrite.keepMine"),
        }),
      );
    });
    await confirmMine();
    expect(
      useEditorSessionStore.getState().isDocumentDirty(treeDocumentKey(SCENE)),
    ).toBe(true);
    await act(flushAllAutoSaves);
    expect(body.content).toContain(ORIGINAL);
    expect(
      useEditorSessionStore.getState().isDocumentDirty(treeDocumentKey(SCENE)),
    ).toBe(false);
  }, 20_000);

  it("帯の「保持」で残した本文は、次の帯があっても取り消されず、保存してから差分が出て反映できる", async () => {
    // 予約の時間が来る前に、次の帯が届く。
    harness.autoSaveDelay = 60_000;
    render(<Workspace />);
    proposalGate = deferred();
    act(() => useTabStore.getState().openPinned(SCENE));
    await waitFor(() =>
      expect(editorBody()?.getAttribute("contenteditable")).toBe("true"),
    );
    const external = paragraph("外で書いた文。");
    const arrive = (entityId: string) =>
      act(() => {
        useExternalWriteStore.getState().pushConflict({
          documentKey: treeDocumentKey(SCENE),
          sceneId: SCENE,
          domain: "editor",
          opType: "scene.update",
          entityId,
        });
      });
    const keep = () =>
      act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: i18next.t("externalWrite.keepMine"),
          }),
        );
      });
    body = { ...body, content: external, version: body.version + 1 };
    arrive("write-1");
    await keep();
    await confirmMine();
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
    arrive("write-2");
    await act(async () => {
      proposalGate.release();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(diff()).toBeNull();
    expect(body.content).toBe(external);

    await keep();
    // 予約の時間が来る。
    await act(flushAllAutoSaves);
    expect(body.content).toContain(ORIGINAL);
    await waitFor(() => expect(diff()).toBe(PROPOSAL));
    await apply();
    await waitFor(() => expect(staging).toBe("accepted"));
    expect(body.content).toContain(ORIGINAL);
    expect(body.content).toContain(PROPOSAL);
  }, 20_000);
});

async function confirmMine() {
  const dialog = within(screen.getByRole("dialog"));
  for (const label of dialog.getAllByText(
    i18next.t("externalWrite.merge.useMine"),
  ))
    fireEvent.click(label);
  await act(async () =>
    fireEvent.click(dialog.getByText(i18next.t("externalWrite.merge.apply"))),
  );
}

// 読込みか保存の時と同じ本文に打って戻した画面は、帯の「保持」で打っていないに数える。
describe("打って戻した場面の帯の「保持」", () => {
  const OUTSIDE = "外で書いた文。";
  const editor = () => useEditorStore.getState().editor!;
  const conflicts = () => useExternalWriteStore.getState().conflicts;
  const shownJson = () => JSON.stringify(editor().getJSON());
  const manualRevisions = () =>
    revisions!
      .filter(({ snapshotType }) => snapshotType === "manual")
      .map(({ content }) => content);
  const end = () => editor().state.doc.content.size - 1;
  const typeChar = () =>
    act(() => {
      editor().commands.insertContentAt(end(), "字");
    });
  const eraseChar = () =>
    act(() => {
      editor().commands.deleteRange({ from: end() - 1, to: end() });
    });
  const writeOutside = () => {
    body = { ...body, content: paragraph(OUTSIDE), version: body.version + 1 };
  };
  const showBanner = () =>
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: treeDocumentKey(SCENE),
        sceneId: SCENE,
        domain: "editor",
        opType: "scene.update",
        entityId: SCENE,
      });
    });
  const keepButton = () =>
    screen.getByRole("button", { name: i18next.t("externalWrite.keepMine") });
  const keep = () =>
    act(async () => {
      fireEvent.click(keepButton());
    });
  const reloaded = () =>
    waitFor(() => {
      expect(editorBody()?.textContent).toBe(OUTSIDE);
      expect(conflicts()).toHaveLength(0);
    });

  beforeEach(() => {
    harness.autoSaveDelay = 60_000;
    staging = null;
    revisions = [];
  });

  async function openAndTypeThenErase() {
    render(<Workspace />);
    await openScene(ORIGINAL, false);
    await typeChar();
    await eraseChar();
    expect(editorBody()?.textContent).toBe(ORIGINAL);
  }

  it("打って戻した画面は、画面の文を版に 1 つ残して外の本文を読み直し、保存しない", async () => {
    await openAndTypeThenErase();
    const shown = shownJson();
    writeOutside();
    await showBanner();
    bodyReads = 0;
    bodyReadGate = deferred();
    await keep();
    // 読込みが終わるまで帯は残る。
    expect(conflicts()).toHaveLength(1);
    await act(async () => bodyReadGate!.release());
    await reloaded();
    await act(flushAllAutoSaves);
    expect(saves).toHaveLength(0);
    expect(body.content).toBe(paragraph(OUTSIDE));
    expect(manualRevisions()).toEqual([shown]);
    expect(
      useEditorSessionStore.getState().isDocumentDirty(treeDocumentKey(SCENE)),
    ).toBe(false);
  }, 20_000);

  it("自動保存が外の版で拒まれた後も、打って戻した画面は読み直す", async () => {
    harness.autoSaveDelay = 50;
    render(<Workspace />);
    await openScene(ORIGINAL, false);
    writeOutside();
    await typeChar();
    await eraseChar();
    await waitFor(() =>
      expect(saves).toEqual([
        expect.objectContaining({ result: "version conflict" }),
      ]),
    );
    const shown = shownJson();
    await showBanner();
    await keep();
    await reloaded();
    expect(manualRevisions()).toEqual([shown]);
    expect(body.content).toBe(paragraph(OUTSIDE));
  }, 20_000);

  it("保存した本文へ打って戻した画面も、打っていないに数える", async () => {
    await openAndTypeThenErase();
    await typeChar();
    await act(flushAllAutoSaves);
    await typeChar();
    await eraseChar();
    const shown = shownJson();
    writeOutside();
    await showBanner();
    await keep();
    await reloaded();
    expect(manualRevisions()).toEqual([shown]);
  }, 20_000);

  it("保存で伏線の版が画面へ入った後も、打って戻した画面は打っていないに数える", async () => {
    const markVersions = () => {
      const found: unknown[] = [];
      editor().state.doc.descendants((node) => {
        for (const mark of node.marks) {
          if (mark.type.name === "foreshadowPayoff")
            found.push(mark.attrs.baseVersion);
        }
      });
      return found;
    };
    foreshadowVersion = 3;
    await openAndTypeThenErase();
    await typeChar();
    savedForeshadows = [{ id: "foreshadow-1", version: 4 }];
    // 保存を 1 回だけ通す。版の取込みが予約する追従の保存は、まだ走っていない。
    await act(() => registry.saveDocument(treeDocumentKey(SCENE)));
    expect(saves).toEqual([expect.objectContaining({ result: "saved" })]);
    await waitFor(() => expect(markVersions()).toEqual([4]));
    await typeChar();
    await eraseChar();
    const shown = shownJson();
    writeOutside();
    await showBanner();
    await keep();
    await reloaded();
    expect(manualRevisions()).toEqual([shown]);
  }, 20_000);

  it("打ったままの画面は、今までどおり打った文を保存する", async () => {
    render(<Workspace />);
    await openScene(ORIGINAL, false);
    await typeChar();
    writeOutside();
    await showBanner();
    await keep();
    await confirmMine();
    expect(conflicts()).toHaveLength(0);
    await act(flushAllAutoSaves);
    expect(body.content).toContain(`${ORIGINAL}字`);
    expect(manualRevisions()).toEqual([]);
  }, 20_000);

  it("打った分を保存した後に読込み時の本文へ戻した画面は、打った後の扱いのままにする", async () => {
    render(<Workspace />);
    await openScene(ORIGINAL, false);
    await typeChar();
    await act(flushAllAutoSaves);
    await eraseChar();
    writeOutside();
    await showBanner();
    await keep();
    await confirmMine();
    await act(flushAllAutoSaves);
    expect(body.content).toContain(ORIGINAL);
    expect(body.content).not.toContain(OUTSIDE);
    expect(manualRevisions()).toEqual([]);
  }, 20_000);

  it("版を残せない時は読み直さず、帯と画面の文を残す", async () => {
    await openAndTypeThenErase();
    revisionFault = true;
    writeOutside();
    await showBanner();
    await keep();
    await waitFor(() => expect(harness.toastError).toHaveBeenCalled());
    expect(conflicts()).toHaveLength(1);
    expect(editorBody()?.textContent).toBe(ORIGINAL);
    expect(body.content).toBe(paragraph(OUTSIDE));
  }, 20_000);

  it("最新の版が画面と同じ文なら、版を増やさずに読み直す", async () => {
    await openAndTypeThenErase();
    const latest = { content: shownJson(), snapshotType: "auto" };
    revisions = [latest];
    writeOutside();
    await showBanner();
    await keep();
    await reloaded();
    expect(revisions).toEqual([latest]);
  }, 20_000);

  it("読み直しに失敗した時は帯を残し、画面の文を保存しない", async () => {
    await openAndTypeThenErase();
    const shown = shownJson();
    writeOutside();
    await showBanner();
    bodyReads = 0;
    bodyReadFault = true;
    await keep();
    await waitFor(() => expect(bodyReads).toBeGreaterThan(0));
    await act(flushAllAutoSaves);
    expect(conflicts()).toHaveLength(1);
    expect(editorBody()?.textContent).toBe(ORIGINAL);
    expect(manualRevisions()).toEqual([shown]);
    expect(saves).toHaveLength(0);
    expect(body.content).toBe(paragraph(OUTSIDE));
  }, 20_000);

  it("版を書く間に打った文は残し、読み直さない", async () => {
    await openAndTypeThenErase();
    revisionGate = deferred();
    writeOutside();
    await showBanner();
    bodyReads = 0;
    await keep();
    await typeChar();
    await act(async () => revisionGate!.release());
    await waitFor(() => expect(keepButton()).toBeEnabled());
    expect(editorBody()?.textContent).toBe(`${ORIGINAL}字`);
    expect(conflicts()).toHaveLength(1);
    expect(bodyReads).toBe(0);
  }, 20_000);

  it("未配置ビートのある場面も、ビートを変えていなければ読み直す", async () => {
    storedBeats = JSON.stringify([
      {
        id: "beat-stored",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "ビート" }],
      },
    ]);
    await openAndTypeThenErase();
    writeOutside();
    await showBanner();
    await keep();
    await reloaded();
    expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toHaveLength(1);
  }, 20_000);

  it("未配置ビートも変えた画面は、打った後の扱いのままにする", async () => {
    await openAndTypeThenErase();
    act(() => {
      useUnplacedBeatsStore.getState().addBeat(SCENE, {
        id: "beat-new",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [],
      });
    });
    writeOutside();
    await showBanner();
    await keep();
    await confirmMine();
    expect(conflicts()).toHaveLength(0);
    expect(manualRevisions()).toEqual([]);
  }, 20_000);

  it("日本語の変換中は、打った後の扱いのままにする", async () => {
    await openAndTypeThenErase();
    vi.spyOn(editor().view, "composing", "get").mockReturnValue(true);
    writeOutside();
    await showBanner();
    await keep();
    await confirmMine();
    expect(conflicts()).toHaveLength(0);
    expect(manualRevisions()).toEqual([]);
  }, 20_000);

  // 読み直しは同じ場面の全画面に効くので、相手の未保存の文がある時はしない。
  it.each(["保持の前", "版を書く間"] as const)(
    "分割の相手に未保存の文がある時は読み直さず、相手の文を残す（相手が打つのは%s）",
    async (timing) => {
      const peerText = "相手の文。";
      const paneBody = (i: number) =>
        screen
          .getByTestId(`pane-${i}`)
          .querySelector<TiptapEditorHTMLElement>(".tiptap.ProseMirror")!;
      const paneEnd = (i: number) =>
        paneBody(i).editor!.state.doc.content.size - 1;
      const typeIn = (i: number, text: string) =>
        act(() => {
          paneBody(i).editor!.commands.insertContentAt(paneEnd(i), text);
        });
      const paneKeep = () =>
        within(screen.getByTestId("pane-0")).getByRole("button", {
          name: i18next.t("externalWrite.keepMine"),
        });
      // 写しは描画の枠でまとめて届き、読み直しは非同期なので、少し待つ。
      const later = () => new Promise((resolve) => setTimeout(resolve, 100));
      const tab = {
        nodeId: SCENE,
        contentType: "scene",
        isPreview: false,
      } as const;
      vi.spyOn(tabGroups, "repairTabGroups").mockImplementation(
        (_, next) => next,
      );
      useTabStore.setState({
        tabs: [tab],
        activeTabId: SCENE,
        secondaryTabs: [tab],
        secondaryActiveTabId: SCENE,
        secondaryGroupOpen: true,
        activeGroupIndex: 0,
      });
      render(
        <>
          {([0, 1] as const).map((i) => (
            <div key={i} data-testid={`pane-${i}`}>
              <EditorPane
                nodeId={SCENE}
                groupIndex={i}
                contentType="scene"
                inputProjectionAuthority="workspace"
                onFocus={() => {}}
              />
            </div>
          ))}
        </>,
      );
      await waitFor(() => {
        for (const i of [0, 1]) {
          expect(paneBody(i).textContent).toBe(ORIGINAL);
          expect(paneBody(i).getAttribute("contenteditable")).toBe("true");
        }
      });
      await act(async () => proposalGate.release());

      await typeIn(0, "字");
      await waitFor(() =>
        expect(paneBody(1).textContent).toBe(`${ORIGINAL}字`),
      );
      const eraseInA = () =>
        act(() => {
          paneBody(0).editor!.commands.deleteRange({
            from: paneEnd(0) - 1,
            to: paneEnd(0),
          });
        });
      let peerShown = `${ORIGINAL}字${peerText}`;
      if (timing === "保持の前") {
        await typeIn(1, peerText);
        await act(later);
        await eraseInA();
      } else {
        await eraseInA();
        await waitFor(() => expect(paneBody(1).textContent).toBe(ORIGINAL));
        peerShown = `${ORIGINAL}${peerText}`;
        revisionGate = deferred();
      }
      expect(paneBody(0).textContent).toBe(ORIGINAL);
      expect(
        useEditorSessionStore.getState().dirtyEditorInstances[
          encodeDocumentKey(treeDocumentKey(SCENE))
        ]?.size,
      ).toBe(timing === "保持の前" ? 2 : 1);

      writeOutside();
      await showBanner();
      bodyReads = 0;
      await act(async () => {
        fireEvent.click(paneKeep());
      });
      if (timing === "保持の前") await confirmMine();
      if (timing === "版を書く間") {
        await typeIn(1, peerText);
        await act(async () => revisionGate!.release());
      }
      await act(later);

      expect(paneBody(1).textContent).toBe(peerShown);
      expect(bodyReads).toBe(0);
      if (timing === "保持の前") {
        // 従来の保持：画面の文を残す。版は作らない。
        expect(conflicts()).toHaveLength(0);
        expect(manualRevisions()).toEqual([]);
        // 保持の保存の後も、相手の文は画面に残る（相手の保存は版が古いので拒まれる）。
        await act(() => flushAllAutoSaves().catch(() => {}));
        expect(body.content).not.toContain(OUTSIDE);
        expect(paneBody(1).textContent).toBe(peerShown);
      } else {
        // 版の後の 2 回目の判定：読み直さず、帯を残す。
        expect(conflicts()).toHaveLength(1);
        expect(paneKeep()).toBeEnabled();
      }
    },
    20_000,
  );
});

describe("確定の後の取り消し", () => {
  const editor = () => useEditorStore.getState().editor!;
  const stored = () => editor().schema.nodeFromJSON(JSON.parse(body.content));
  const replay = (from: ProseMirrorNode, steps: unknown[]) =>
    steps.reduce<ProseMirrorNode>(
      (doc, step) => Step.fromJSON(editor().schema, step).apply(doc).doc!,
      from,
    );
  const settle = () =>
    act(async () => {
      await flushAllAutoSaves();
      await awaitAllPendingSceneWrites();
    });
  const step = async (command: "undo" | "redo") => {
    act(() => {
      editor().commands[command]();
    });
    await settle();
  };
  const type = () => {
    editor().commands.insertContentAt(
      editor().state.doc.content.size - 1,
      "先の打鍵。",
    );
  };
  /** 保存と画面が同じで、期待の本文であること。 */
  const expectBody = (expected: ProseMirrorNode) => {
    expect(editor().getJSON()).toEqual(expected.toJSON());
    expect(stored().toJSON()).toEqual(expected.toJSON());
  };
  const watchUpdates = () => {
    const seen: unknown[] = [];
    editor().on("update", ({ editor: e }) => seen.push(e.getJSON()));
    return seen;
  };
  const aiMarks = (doc: ProseMirrorNode) => {
    const found: unknown[] = [];
    doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === "authorship" && mark.attrs.source === "ai") {
          found.push([node.text, mark.attrs.model, mark.attrs.traceId]);
        }
      }
    });
    return found;
  };

  beforeEach(() => {
    harness.recorded.length = 0;
  });

  it.each([
    ["append", null],
    ["insert", null],
    ["replace", null],
    ["replace", 3],
  ] as const)(
    "提案の %s は取り消し 1 回で反映の前に戻り、保存前はやり直せる（伏線の版 %s）",
    async (kind, version) => {
      mode = kind;
      foreshadowVersion = version;
      render(<Workspace />);
      let caret: unknown;
      await openScene(ORIGINAL, true, () => {
        type();
        caret = editor().state.selection.toJSON();
      });
      const before = stored();
      expect(before.textContent).toBe(ORIGINAL + "先の打鍵。");
      harness.recorded.length = 0;
      const seen = watchUpdates();

      await apply();
      await waitFor(() => expect(staging).toBe("accepted"));
      await waitFor(() => expect(diff()).toBeNull());
      const after = editor().state.doc;
      const marks = aiMarks(after);
      expect(marks).toHaveLength(1);
      // 差分を戻しただけの本文は、画面の更新にも保存にも出ない。
      expect(seen).toEqual([after.toJSON()]);
      await settle();
      expectBody(after);

      act(() => editor().commands.undo());
      expect(editor().state.doc.eq(before)).toBe(true);
      expect(editor().state.selection.toJSON()).toEqual(caret);
      // 反映の分は保存と一緒に、取り消しとやり直しは打鍵と同じ経路で記録する。
      const timeline = () => [
        ...(atomicPayloads.at(-1)?.timelapseSteps ?? []),
        ...harness.recorded.flat(),
      ];
      expect(replay(before, timeline()).toJSON()).toEqual(before.toJSON());
      await step("redo");
      expectBody(after);
      expect(aiMarks(stored())).toEqual(marks);

      const recorded = timeline();
      expect(harness.recorded).toHaveLength(2);
      expect(replay(before, recorded).toJSON()).toEqual(after.toJSON());

      // 反映より前の打鍵の履歴も残る。
      act(() => {
        editor().commands.undo();
        editor().commands.undo();
      });
      expect(editor().state.doc.textContent).toBe(ORIGINAL);
    },
    20_000,
  );

  it("反映の保存で伏線の版が進んでも、取り消し 1 回で反映の前の文に戻る", async () => {
    foreshadowVersion = 3;
    render(<Workspace />);
    await openScene(ORIGINAL, true);
    const versions = () => {
      const found: unknown[] = [];
      editor().state.doc.descendants((node) => {
        for (const mark of node.marks) {
          if (mark.type.name === "foreshadowPayoff")
            found.push(mark.attrs.baseVersion);
        }
      });
      return found;
    };
    savedForeshadows = [{ id: "foreshadow-1", version: 4 }];
    await apply();
    await waitFor(() => expect(staging).toBe("accepted"));
    await waitFor(() => expect(versions()).toEqual([4]));
    await settle();

    act(() => {
      editor().commands.undo();
    });
    expect(editor().state.doc.textContent).toBe(ORIGINAL);
    // 版の取込みは取り消されない。
    expect(versions()).toEqual([4]);
    await settle();
    expect(stored().textContent).toBe(ORIGINAL);
  }, 20_000);

  it.each([
    ["continue", false],
    ["continue", true],
    ["rewrite", false],
  ] as const)(
    "インライン AI の %s は取り消し 1 回で確定の前に戻り、やり直せる（文の途中 %s）",
    async (id, middle) => {
      staging = null;
      render(<Workspace />);
      await openScene(ORIGINAL, false, type);
      act(() => {
        if (id === "rewrite") {
          editor().commands.setTextSelection({ from: 1, to: 3 });
        } else if (middle) {
          editor().commands.setTextSelection(3);
        }
      });
      await settle();
      const before = editor().state.doc;
      expectBody(before);
      // 差分を出すとカーソルは生成した文の末尾へ移る。取り消すと元の位置、
      // 書き換えは元の選択の末尾に戻る。
      const caret =
        id === "rewrite"
          ? { type: "text", anchor: 3, head: 3 }
          : editor().state.selection.toJSON();
      harness.recorded.length = 0;
      const command = INLINE_AI_COMMANDS.find((item) => item.id === id)!;
      act(() => {
        editor().view.dom.dispatchEvent(
          new CustomEvent("inlineai:slash-command", {
            detail: { command },
            bubbles: true,
          }),
        );
      });
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
      // 差分の間は、持ち主の画面への打鍵は入らない。
      const shown = editor().state.doc;
      act(() => {
        editor().commands.insertContent("打てない");
      });
      expect(editor().state.doc.eq(shown)).toBe(true);
      const seen = watchUpdates();

      await apply();
      const after = editor().state.doc;
      const marks = aiMarks(after);
      expect(marks).toHaveLength(1);
      expect(seen).toEqual([after.toJSON()]);
      await settle();
      expectBody(after);

      await step("undo");
      expectBody(before);
      expect(editor().state.selection.toJSON()).toEqual(caret);
      expect(replay(before, harness.recorded.flat()).toJSON()).toEqual(
        before.toJSON(),
      );
      await step("redo");
      expectBody(after);
      expect(aiMarks(stored())).toEqual(marks);
      expect(replay(before, harness.recorded.flat()).toJSON()).toEqual(
        after.toJSON(),
      );
      await step("undo");
      expectBody(before);
      await step("undo");
      expect(editor().state.doc.textContent).toBe(ORIGINAL);
    },
    20_000,
  );

  it.each([
    ["コマンド", "continue"],
    ["パレット", "tone"],
  ] as const)(
    "照合で止まった生成の再試行は、%s から始めた時も文脈を組み直す",
    async (entry, id) => {
      staging = null;
      harness.generate.mockImplementationOnce(() => {
        throw Object.assign(new Error("照合"), {
          aiVisibilityUnconfirmed: true,
        });
      });
      render(<Workspace />);
      await openScene(ORIGINAL, false, type);
      if (entry === "パレット")
        act(() => {
          editor().commands.setTextSelection({ from: 1, to: 3 });
        });
      await settle();
      const command = INLINE_AI_COMMANDS.find((item) => item.id === id)!;
      act(() => {
        editor().view.dom.dispatchEvent(
          new CustomEvent("inlineai:slash-command", {
            detail: { command },
            bubbles: true,
          }),
        );
      });
      if (entry === "パレット") {
        const input = await screen.findByPlaceholderText(
          i18next.t("inlineAi.additionalPrompt"),
        );
        fireEvent.change(input, { target: { value: "丁寧に" } });
        fireEvent.keyDown(input, { key: "Enter" });
      }
      await waitFor(() =>
        expect(useInlineAiStore.getState().errorKind).toBe(
          "ai-visibility-unconfirmed",
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: /↺/ }));
      await waitFor(() => expect(harness.generate).toHaveBeenCalledTimes(2));
      const [[first], [second]] = harness.generate.mock.calls;
      expect(second).not.toBe(first);
      expect(second).toEqual(first);
      if (entry === "パレット") expect(second).toMatchObject({ arg: "丁寧に" });
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
    },
    20_000,
  );

  it.each([
    ["コマンド", "continue"],
    ["パレット", "tone"],
  ] as const)(
    "別の画面を触った後の再試行は、%s から始めた時も最初の送信で検出した項目で組み直す",
    async (entry, id) => {
      staging = null;
      const nodes = [scene, { ...scene, id: OTHER_SCENE, title: "庭の場面" }];
      useTreeStore.setState({ nodes, scenes: nodes });
      const entries = [
        { id: "window", name: "窓", summary: "北向きの窓" },
        { id: "garden", name: "庭", summary: "バラの庭" },
      ].map((item) => ({
        ...item,
        projectId: PROJECT,
        type: "location",
        contextMode: "mentioned",
        parentId: null,
        aliases: null,
        excludedAliases: null,
        content: "{}",
        icon: null,
        readings: null,
        tagsCache: null,
        childrenBudget: "compact",
        sourceChatMessageId: null,
        notes: null,
        version: 0,
        createdAt: DATE,
        updatedAt: DATE,
      }));
      useCodexStore.setState({ entries, completionTargets: entries });
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      act(() =>
        useTabStore.setState({
          secondaryTabs: [
            { nodeId: OTHER_SCENE, contentType: "scene", isPreview: false },
          ],
          secondaryActiveTabId: OTHER_SCENE,
          secondaryGroupOpen: true,
        }),
      );
      const other = render(
        <EditorPane
          nodeId={OTHER_SCENE}
          groupIndex={1}
          contentType="scene"
          onFocus={() => useTabStore.getState().setActiveGroup(1)}
        />,
      );
      const peer = () =>
        other.container.querySelector<HTMLElement>(".tiptap.ProseMirror")!;
      const matched = () => useCodexHighlightStore.getState().matchedEntryIds;
      await waitFor(() => {
        expect(peer().textContent).toBe(AUTO_TEXT);
        expect(peer().getAttribute("contenteditable")).toBe("true");
        expect(matched()).toEqual(["window"]);
      });
      harness.generate.mockImplementationOnce(() => {
        throw Object.assign(new Error("照合"), {
          aiVisibilityUnconfirmed: true,
        });
      });
      if (entry === "パレット")
        act(() => {
          editor().commands.setTextSelection({ from: 1, to: 3 });
        });
      const command = INLINE_AI_COMMANDS.find((item) => item.id === id)!;
      act(() => {
        editorBody()!.dispatchEvent(
          new CustomEvent("inlineai:slash-command", {
            detail: { command },
            bubbles: true,
          }),
        );
      });
      if (entry === "パレット") {
        const input = await screen.findByPlaceholderText(
          i18next.t("inlineAi.additionalPrompt"),
        );
        fireEvent.keyDown(input, { key: "Enter" });
      }
      await waitFor(() =>
        expect(useInlineAiStore.getState().errorKind).toBe(
          "ai-visibility-unconfirmed",
        ),
      );
      expect(harness.generate.mock.calls[0][0].codexSummaries).toContain(
        "北向きの窓",
      );
      act(() => peer().focus());
      await waitFor(() => expect(matched()).toEqual(["garden"]));
      fireEvent.click(screen.getByRole("button", { name: /↺/ }));
      await waitFor(() => expect(harness.generate).toHaveBeenCalledTimes(2));
      const [[first], [second]] = harness.generate.mock.calls;
      expect(second.codexSummaries).toContain("北向きの窓");
      expect(second.codexSummaries).not.toContain("バラの庭");
      expect(second).toEqual(first);
      expect(readInlineAiCodexSources(second)).toMatchObject({
        matchedCodexIds: ["window"],
        sceneId: SCENE,
        projectId: PROJECT,
      });
    },
    20_000,
  );

  it("置換で外れた配置済みのビートは、取り消すと本文に戻り二重にならない", async () => {
    mode = "replace";
    replaceTo = 11;
    render(<Workspace />);
    await openScene(ORIGINAL, true, () => {
      editor().commands.insertContentAt(3, {
        type: "sceneBeat",
        attrs: { id: "beat-1", beatType: "free" },
        content: [{ type: "text", text: "ビート" }],
      });
    });
    const before = stored();
    await apply();
    await waitFor(() => expect(staging).toBe("accepted"));
    await waitFor(() => expect(diff()).toBeNull());
    await settle();
    expect(savedBeats).toContain("beat-1");

    // 差分の再表示を待たせて、取り消し直後の本文とビートを検証する。
    proposalGate = deferred();
    try {
      await step("undo");
      expectBody(before);
      expect(savedBeats).not.toContain("beat-1");
      expect(useUnplacedBeatsStore.getState().getBeats(SCENE)).toEqual([]);
    } finally {
      await act(async () => proposalGate.release());
    }
    useTrashBinStore.setState({ activeProjectId: PROJECT, pendingQueue: [] });
    await flushQuiescenceParticipants();
    useTrashBinStore.setState({ pendingQueue: [] });
  }, 20_000);

  describe("並べ替えの途中で届いた提案", () => {
    afterEach(() => {
      reorderHarness.active = false;
      reorderHarness.activeEditors.clear();
    });

    it("分割の相手の画面だけが並べ替え中なら出さず、相手の並べ替えが終わった次の変化で出す", async () => {
      // 相手の画面は、同じ場面を分割で映す別の編集画面として登録する。
      const peer = new Editor({ extensions: [StarterKit] });
      const key = encodeDocumentKey(documentKeyForEditor("scene", SCENE));
      const unregister = registerEditorDocument(
        peer,
        () => key,
        () => true,
      );
      reorderHarness.activeEditors.add(peer);
      try {
        render(<Workspace />);
        await openScene(ORIGINAL, false);
        expect(staging).toBe("proposed");
        expect(bodyHasProposal()).toBe(false);

        // 保留中の非同期の処理を流し切ってから、相手の画面だけで並べ替えを終える。
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
        reorderHarness.activeEditors.delete(peer);
        // 相手の画面の変化が来るまでは、こちらの画面から出し直さない。
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
        });
        expect(diff()).toBeNull();
        act(() => {
          peer.view.dispatch(peer.state.tr.setMeta("addToHistory", false));
        });
        await waitFor(() => expect(diff()).toBe(PROPOSAL));
      } finally {
        unregister();
        peer.destroy();
      }
    });

    it("並べ替えの途中では出さず、並べ替えが終わった次の変化で出す（本文の順は変わらない）", async () => {
      reorderHarness.active = true;
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      expect(staging).toBe("proposed");
      expect(bodyHasProposal()).toBe(false);

      reorderHarness.active = false;
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false));
      });
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
      expect(applyButton()).toBeInstanceOf(HTMLButtonElement);
    });

    it("並べ替えの途中に届いた置換は、並べ替えで本文の順が変わったら、古い範囲には出さず捨てる", async () => {
      mode = "replace";
      reorderHarness.active = true;
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      expect(staging).toBe("proposed");

      // 並べ替えの途中で本文の先頭に字が入り、置換の範囲（先頭の 2 字）がずれる。
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.insertText("先", 1));
      });
      reorderHarness.active = false;
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false));
      });
      // 捨てた時も出した時も保留は外れる。出さなかったことは、状態と画面で確かめる。
      await waitFor(() =>
        expect(useProseStagingStore.getState().pending).toBeNull(),
      );
      expect(useInlineAiStore.getState().status).toBe("idle");
      expect(diff()).toBeNull();
    });

    it("保存の待ちの間に並べ替えが始まり、待ちが終わっても並べ替えが続いていて本文の順が変わったら、古い範囲には出さず捨てる", async () => {
      mode = "replace";
      // 本文の保存の列が終わるまで、置換は保存の待ちで止まる。
      const gate = deferred();
      const holding = runCoordinatedDocumentSave(
        documentKeyForEditor("scene", SCENE),
        async () => {
          await gate.promise;
        },
      );
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      expect(staging).toBe("proposed");

      // 待ちの間に並べ替えが始まり、本文の先頭に字が入る。並べ替えはまだ続いている。
      reorderHarness.active = true;
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.insertText("先", 1));
      });
      await act(async () => {
        gate.release();
        await holding;
      });
      // 置換は古い範囲に出さず、保留は外れる。
      await waitFor(() =>
        expect(useProseStagingStore.getState().pending).toBeNull(),
      );
      expect(useInlineAiStore.getState().status).toBe("idle");
      expect(diff()).toBeNull();
    });

    it("保存が終わる前に並べ替えが始まり、保存が失敗して始められなかった置換も、並べ替えで本文の順が変わったら、古い範囲には出さず捨てる", async () => {
      mode = "replace";
      // 本文の保存は開けるまで止める。
      bodySaveGate = deferred();
      render(<Workspace />);
      // 保存が要るように、提案の届く前に本文の末尾へ字を足す（置換の範囲は動かない）。
      await openScene(ORIGINAL, false, () => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(
          editor.state.tr.insertText("。", editor.state.doc.content.size - 1),
        );
      });
      await waitFor(() => expect(bodySaveHeld).toBe(1));

      // 保存の待ちの間に並べ替えが始まる。
      reorderHarness.active = true;
      // 保存は失敗し、置換は始められないまま決着する。並べ替えはまだ続いている。
      saveFault = "fail";
      await act(async () => {
        bodySaveGate!.release();
      });
      await waitFor(() => expect(saves[0]?.result).toBe("failed"));
      saveFault = "none";
      // 並べ替えの途中で、本文の先頭に字が入る。置換の範囲が古くなる。
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.insertText("先", 1));
      });
      reorderHarness.active = false;
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false));
      });
      await waitFor(() =>
        expect(useProseStagingStore.getState().pending).toBeNull(),
      );
      expect(useInlineAiStore.getState().status).toBe("idle");
      expect(diff()).toBeNull();
    });

    it("並べ替えの途中に届いた置換は、本文の順が変わらなければ、並べ替えが終わった次の変化で出す", async () => {
      mode = "replace";
      reorderHarness.active = true;
      render(<Workspace />);
      await openScene(ORIGINAL, false);
      expect(staging).toBe("proposed");

      reorderHarness.active = false;
      act(() => {
        const editor = useEditorStore.getState().editor!;
        editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false));
      });
      await waitFor(() => expect(diff()).toBe(PROPOSAL));
    });
  });
});

describe("本文提案の保存待ちの後", () => {
  const key = documentKeyForEditor("scene", SCENE);
  const dirty = () => useEditorSessionStore.getState().isDocumentDirty(key);
  const edited = ORIGINAL + "追記";
  const shortened = ORIGINAL.slice(0, 3);

  afterEach(() => {
    useTrashBinStore.setState({ activeProjectId: null, pendingQueue: [] });
  });

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  function append(text: string) {
    const editor = useEditorStore.getState().editor!;
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, text);
  }

  async function expire(shorten = false) {
    if (shorten) {
      useTrashBinStore.setState({ activeProjectId: PROJECT, pendingQueue: [] });
      mode = "replace";
      replaceTo = 9;
    }
    render(<Workspace />);
    act(() => useTabStore.getState().openPinned(SCENE));
    await waitFor(() => {
      expect(editorBody()?.textContent).toContain(ORIGINAL);
      expect(editorBody()?.getAttribute("contenteditable")).toBe("true");
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    void serializeSceneWrite(SCENE, () => acceptGate.promise);
    act(() => append("追記"));
    await act(async () => proposalGate.release());
    expect(useProseStagingStore.getState().pending?.stagingId).toBe(STAGING);
    if (shorten) {
      const editor = useEditorStore.getState().editor!;
      act(() => {
        editor.commands.deleteRange({
          from: 4,
          to: editor.state.doc.content.size - 1,
        });
      });
      expect(editor.state.doc.content.size).toBeLessThan(replaceTo);
    }
    await deadline(i18next.t("inlineAi.proposalSaveNotConfirmed"));
  }

  async function deadline(message: string) {
    await advance(10_000);
    await vi.dynamicImportSettled();
    expect(useProseStagingStore.getState().pending).toBeNull();
    expect(harness.toasts.filter((text) => text === message)).toHaveLength(1);
    expect(diff()).toBeNull();
    expect(saves).toHaveLength(0);
  }

  async function waitForReopen(shorten = false) {
    await expire(shorten);
    if (mode === "replace") return;
    // 挿入・追記は一度の期限切れでは再表示される。同じ提案を受け直し、連続失敗で止める。
    const state = useProseStagingStore.getState;
    const head = state().peekHead(SCENE)!;
    expect(head.stagingId).toBe(STAGING);
    act(() => state().enqueue({ ...head }));
    expect(state().pending?.stagingId).toBe(STAGING);
    await deadline(i18next.t("inlineAi.proposalSavePaused"));
    expect(state().gate[SCENE].paused).toBe(true);
  }

  async function confirmSave(
    text = edited,
    expectedDiff: string | null = null,
  ) {
    await act(async () => acceptGate.release());
    await advance(100);
    expect(saves.at(-1)?.result).toBe("saved");
    expect(body.content).toContain(text);
    expect(dirty()).toBe(false);
    expect(diff()).toBe(expectedDiff);
  }

  async function reopen(text = edited, visible = true) {
    vi.useRealTimers();
    act(() => useTabStore.getState().closeTab(SCENE));
    expect(editorBody()).toBeNull();
    await openScene(text, visible);
    expect(staging).toBe("proposed");
  }

  it.each(["insert", "append"] as const)(
    "初回の期限後に保存を確認できたら、知らせを出さずに同じ提案を表示する（%s）",
    async (proposalMode) => {
      mode = proposalMode;
      await expire();
      await confirmSave(edited, PROPOSAL);
      expect(useInlineAiStore.getState().stagingId).toBe(STAGING);
      expect(bodyHasProposal()).toBe(false);
      expect(notices()).toEqual([]);
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "あとで" })),
      );
      expect(diff()).toBeNull();
      await reopen();
      expect(diff()).toBe(PROPOSAL);
      expect(editorBody()?.textContent).toContain("追記");
      expect(notices()).toEqual([]);
    },
  );

  it.each(["insert", "replace", "append"] as const)(
    "保存の確認を待ち終えた後も、保存済みの場面を開き直すと同じ提案を表示する（%s）",
    async (proposalMode) => {
      mode = proposalMode;
      await waitForReopen();
      await confirmSave();
      await reopen();
      expect(diff()).toBe(PROPOSAL);
      expect(editorBody()?.textContent).toContain("追記");
      if (mode === "replace")
        expect(useInlineAiStore.getState().originalText).toBe("窓が");
    },
  );

  it("置換の範囲が本文に収まらない時は、開き直しても差分を表示しない", async () => {
    await expire(true);
    await confirmSave(shortened);
    expect(body.content).not.toContain("追記");
    await reopen(shortened, false);
    const pending = () => useProseStagingStore.getState().pending?.stagingId;
    await waitFor(() => expect(pending()).toBe(STAGING));
    await act(async () => {});
    expect(pending()).toBe(STAGING);
    expect(diff()).toBeNull();
    expect(applyButton()).toBeNull();
    expect(staging).toBe("proposed");
  });

  it("開いている場面を選び直しても、残った提案は表示しない", async () => {
    await waitForReopen();
    await confirmSave();
    const reads = proposalReads;
    await act(async () => useTabStore.getState().setActiveTab(SCENE));
    await act(async () => useTabStore.getState().openPinned(SCENE));
    expect(proposalReads).toBe(reads);
    expect(diff()).toBeNull();
    await reopen();
    expect(diff()).toBe(PROPOSAL);
  });

  const confirmed =
    "本文の保存を確認できました。残っている提案は、場面を開き直すと表示されます。";
  const unavailable =
    "本文の保存を確認できました。本文が変わったため、残っていた提案は表示できません。";
  const notices = () =>
    harness.toasts.filter((text) => text === confirmed || text === unavailable);

  async function saveAgain() {
    saveFault = "none";
    const before = saves.length;
    act(() => append("再入力"));
    await advance(100);
    expect(saves.length).toBeGreaterThan(before);
    expect(saves.at(-1)?.result).toBe("saved");
    expect(body.content).toContain("再入力");
    expect(dirty()).toBe(false);
    expect(diff()).toBeNull();
  }

  async function failSave(shorten = false) {
    await waitForReopen(shorten);
    if (shorten) {
      await act(async () => acceptGate.release());
      expect(body.content).toContain(edited);
      expect(dirty()).toBe(true);
    }
    saveFault = "fail";
    if (!shorten) await act(async () => acceptGate.release());
    await advance(100);
    expect(saves.at(-1)?.result).toBe("failed");
    expect(hasPendingOrFailedAutoSaveForDocument(key, true)).toBe(true);
    expect(notices()).toEqual([]);
    expect(diff()).toBeNull();
  }

  it.each(["insert", "append", "replace"] as const)(
    "保存を確認できたら一度だけ知らせ、開き直すと提案を表示する（%s）",
    async (proposalMode) => {
      mode = proposalMode;
      await waitForReopen();
      expect(notices()).toEqual([]);
      await confirmSave();
      expect(notices()).toEqual([confirmed]);
      await saveAgain();
      expect(notices()).toEqual([confirmed]);
      await reopen(edited + "再入力");
      expect(diff()).toBe(PROPOSAL);
      if (mode === "replace")
        expect(useInlineAiStore.getState().originalText).toBe("窓が");
    },
  );

  it("本文の保存が失敗している間は知らせず、次の保存を確認した後に一度だけ知らせる", async () => {
    await failSave();
    await saveAgain();
    expect(notices()).toEqual([confirmed]);
  });

  it("保存せずに閉じた時は知らせない", async () => {
    await expire();
    act(() => {
      registry.discardDocumentInGroup(SCENE, 0);
      useTabStore.getState().closeTab(SCENE);
    });
    expect(editorBody()).toBeNull();
    expect(notices()).toEqual([]);
    await act(async () => acceptGate.release());
    await advance(100);
    expect(notices()).toEqual([]);
  });

  async function discardAndKeepOpen() {
    act(() => discardCloseDrafts());
    expect(editorBody()).not.toBeNull();
    expect(dirty()).toBe(false);
    expect(hasPendingOrFailedAutoSaveForDocument(key, true)).toBe(false);
    expect(hasPendingCoordinatedDocumentMutation(key)).toBe(false);
    await advance(0);
    expect(notices()).toEqual([]);
    await saveAgain();
    expect(notices()).toEqual([]);
  }

  it("保存の失敗の後に本文を破棄して画面を残した時は知らせない", async () => {
    await failSave();
    await discardAndKeepOpen();
  });

  it("保存の失敗の後に保存せずに閉じた時は知らせない", async () => {
    await failSave();
    act(() => registry.discardDocumentInGroup(SCENE, 0));
    await advance(0);
    await vi.dynamicImportSettled();
    expect(notices()).toEqual([]);
    await act(async () => useTabStore.getState().closeTab(SCENE));
    expect(editorBody()).toBeNull();
    expect(notices()).toEqual([]);
  });

  it("置換の範囲が本文に収まらない時は、表示できないことを一度だけ知らせる", async () => {
    await expire(true);
    await confirmSave(shortened);
    expect(saves.map((save) => save.result)).toEqual(["saved", "saved"]);
    expect(body.content).not.toContain("追記");
    expect(notices()).toEqual([unavailable]);
    await saveAgain();
    expect(notices()).toEqual([unavailable]);
    expect(staging).toBe("proposed");
    expect(acceptRequests).toHaveLength(0);
    expect(discards).toBe(0);
    expect(deferralMarker).toBeNull();
    expect(useProseStagingStore.getState().pending).toBeNull();
  });

  it("置換の範囲が本文に収まらない時も、本文を破棄した後は知らせない", async () => {
    await failSave(true);
    await discardAndKeepOpen();
  });
});
