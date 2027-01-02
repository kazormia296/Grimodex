import { createDocument, type Editor } from "@tiptap/core";
import { and, eq, inArray } from "drizzle-orm";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import { db } from "@/db/client";
import { foreshadows, proseStaging, treeNodes } from "@/db/schema";
import type { PendingProseProposal } from "@/features/agent-writes/proseStagingStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { getSceneForeshadowBaseVersions } from "@/features/foreshadow/saveAnchors";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import {
  beatDocOf,
  getUnreadableBeatBasis,
  recordUnplacedBeatBasis,
} from "../beat/unplacedBeatBasis";
import { buildSceneBeatIndex } from "../beat/sceneBeatIndex";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "../beat/unplacedBeatsStore";
import { blankIfEmptyDoc } from "../document/blankIfEmptyDoc";
import { documentKeyFromBinding } from "../document/documentKey";
import { loadTreeDocument } from "../document/loaders/loadTreeDocument";
import type { SaveSnapshot } from "../document/mutationGate";
import { SaveDeferredError } from "../document/saveErrors";
import { loadSceneSidecars } from "../document/sceneSidecars";
import type { StagedProseSave } from "../document/saveEditorDocument";
import type { LoadedEditorDocument } from "../document/types";
import { META_SKIP } from "../TrashBinCapturePlugin";
import { inlineAiDiffKey } from "./InlineAIDiffPlugin";
import { useInlineAiStore } from "./inlineAiStore";
import {
  clearStagedProsePreview,
  getStagedProsePreview,
  STAGED_PROSE_COMMITTED,
  writeInlineAiAcceptance,
} from "./stagedProsePreview";
import { dispatchAsOneUndoStep } from "./dispatchAsOneUndoStep";
import { proseRevertWatch } from "./proseRevertWatch";

export interface StagedProseApply {
  snapshot: SaveSnapshot;
  doc: ProseMirrorNode;
  payload: StagedProseSave;
  isCurrent: () => boolean;
  isCurrentScope: () => boolean;
  /** 書いた後の版（保存の結果）を受け取り、置き場を書いた列に合わせる。 */
  project: (contentVersion?: number) => boolean;
}

export interface PreparedStagedProseReload {
  /** 差分を閉じた画面の基点。投影した場合はその直後の本文。 */
  expectedDoc: ProseMirrorNode;
  loaded: LoadedEditorDocument;
  sidecars: Awaited<ReturnType<typeof loadSceneSidecars>>;
  nonce?: number;
  isCurrent: () => boolean;
  onLoaded: () => void;
}

export interface StagedProsePorts {
  captureSave: () => SaveSnapshot | null;
  isCurrentEditor: (editor: Editor) => boolean;
  persist: (apply: StagedProseApply) => Promise<void>;
  reload: (reload: PreparedStagedProseReload) => void;
}

export function captureStagedProse(
  editor: Editor,
  proposal: PendingProseProposal,
  sessionId: string,
  ports: StagedProsePorts,
) {
  const snapshot = ports.captureSave();
  const binding = snapshot?.binding;
  if (
    !snapshot ||
    binding?.kind !== "tree" ||
    binding.storage !== "database" ||
    binding.nodeType !== "scene" ||
    binding.id !== proposal.sceneId ||
    !ports.isCurrentEditor(editor)
  )
    return null;
  return {
    editor,
    proposal,
    sessionId,
    snapshot,
    binding,
    authority: captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    ),
  };
}

type StagedProseBase = NonNullable<ReturnType<typeof captureStagedProse>>;

function reconcileUnplacedBeats(
  sceneId: string,
  before: ProseMirrorNode,
  after: ProseMirrorNode,
) {
  const earlier = buildSceneBeatIndex(before);
  const later = buildSceneBeatIndex(after);
  const existing = useUnplacedBeatsStore.getState().getBeats(sceneId);
  if (earlier.byId.size === 0 && later.byId.size === 0) return existing;
  const unplaced = existing.filter(
    (beat) => earlier.byId.has(beat.id) || !later.byId.has(beat.id),
  );
  for (const beat of earlier.byId.values()) {
    if (
      !later.byId.has(beat.id) &&
      !unplaced.some(({ id }) => id === beat.id)
    ) {
      unplaced.push({
        id: beat.id,
        beatType: beat.beatType as UnplacedBeat["beatType"],
        pov: beat.pov,
        collapsed: false,
        content: beat.content as UnplacedBeat["content"],
      });
    }
  }
  return unplaced.length === existing.length &&
    unplaced.every((beat, i) => beat === existing[i])
    ? existing
    : unplaced;
}

async function readStagedProse(sceneId: string, projectId: string, id: string) {
  await awaitPendingSceneContentWrite(sceneId);
  const [row] = await db
    .select({
      status: proseStaging.status,
      content: treeNodes.content,
      unplacedBeatsDoc: treeNodes.unplacedBeatsDoc,
      version: treeNodes.version,
    })
    .from(treeNodes)
    .leftJoin(
      proseStaging,
      and(
        eq(proseStaging.projectId, treeNodes.projectId),
        eq(proseStaging.sceneId, treeNodes.id),
        eq(proseStaging.id, id),
      ),
    )
    .where(and(eq(treeNodes.id, sceneId), eq(treeNodes.projectId, projectId)));
  return row;
}

async function foreshadowVersionsChanged(
  projectId: string,
  expected: Record<string, number>,
) {
  const ids = Object.keys(expected);
  if (!ids.length) return false;
  const rows = await db
    .select({ id: foreshadows.id, version: foreshadows.version })
    .from(foreshadows)
    .where(
      and(eq(foreshadows.projectId, projectId), inArray(foreshadows.id, ids)),
    );
  return (
    rows.length !== ids.length ||
    rows.some((row) => expected[row.id] !== row.version)
  );
}

export const STAGED_PROSE_UNKNOWN_NOTICE_ID = "staged-prose-apply-unknown";

async function reconcileStagedProse(
  read: () => ReturnType<typeof readStagedProse>,
  isCurrent: () => boolean,
) {
  for (let attempt = 0; attempt < 3 && isCurrent(); attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 60));
    if (!isCurrent()) break;
    try {
      const row = await read();
      if (row && isCurrent()) return row;
    } catch {
      // A transient read failure leaves the same proposal eligible for reconciliation.
    }
  }
}

export async function applyStagedProse(
  base: StagedProseBase,
  ports: StagedProsePorts,
  close: () => void,
  next: (isCurrent: () => boolean) => void,
  reoffer: (proposal: PendingProseProposal) => void,
  recheck: boolean,
): Promise<"applied" | "retry" | "reloaded" | "closed" | "unknown"> {
  const { editor, proposal, sessionId, snapshot, binding, authority } = base;
  const sceneId = binding.id;
  const { projectId } = authority;
  const ai = useInlineAiStore.getState();
  const preview = getStagedProsePreview(editor, sessionId);
  const scopeIsCurrent = () =>
    isCurrentMutationAuthority(authority) &&
    useTreeStore.getState().projectId === projectId;
  const currentDocument = () =>
    scopeIsCurrent() && ports.isCurrentEditor(editor);
  const sameDiff = () =>
    currentDocument() && useInlineAiStore.getState().sessionId === sessionId;
  let closedDuringProjection = false;
  let docAfterProjection = editor.state.doc;
  // 画面が保存した本文と食い違ったまま、まだ読み直していない。
  let screenBehindStore = false;
  const canRecover = () =>
    sameDiff() ||
    (closedDuringProjection &&
      currentDocument() &&
      useInlineAiStore.getState().status === "idle" &&
      // 当て込みの後に打たれた文は、読み直しで上書きしない。
      editor.state.doc.eq(docAfterProjection));
  const samePreview = () => sameDiff() && preview?.doc.eq(editor.state.doc);
  const model = ai.model;
  if (!sameDiff() || !preview || !ai.generatedRange || !model) return "unknown";

  const ranges = {
    generatedRange: ai.generatedRange,
    originalRange: ai.mode === "replace" ? ai.originalRange : null,
  };
  const acceptTransaction = () => {
    const tr = editor.state.tr;
    writeInlineAiAcceptance(tr, ranges, model, null);
    return tr;
  };
  const offerAfterConflict = () => {
    if (proposal.mode === "replace") {
      toast.info(i18next.t("inlineAi.proposalApplyConflictReplace"));
    } else {
      reoffer(proposal);
      toast.info(i18next.t("inlineAi.proposalApplyConflictRetry"));
    }
  };
  const reread = () =>
    reconcileStagedProse(
      () => readStagedProse(sceneId, projectId, proposal.stagingId),
      canRecover,
    );
  let foreshadowVersions: Record<string, number> = {};
  try {
    let row = recheck ? await reread() : undefined;
    if (recheck && !row) return "unknown";
    if (
      samePreview() &&
      (!recheck ||
        (row?.status === "proposed" && row.version === binding.loadedVersion))
    ) {
      if (recheck) useInlineAiStore.setState({ stagedProseUncertain: false });
      const tr = acceptTransaction().setMeta(META_SKIP, true);
      // Run the same structural append plugins that run after the diff closes.
      const planningState = editor.state.reconfigure({
        plugins: editor.state.plugins.filter(
          (plugin) => plugin !== inlineAiDiffKey.get(editor.state),
        ),
      });
      const planned = planningState.applyTransaction(tr);
      const doc = planned.state.doc;
      const acceptanceSteps = planned.transactions.flatMap(
        (item) => item.steps,
      );
      const beats = reconcileUnplacedBeats(sceneId, preview.baseDoc, doc);
      foreshadowVersions = getSceneForeshadowBaseVersions(sceneId, doc);
      let projected = false;
      try {
        await ports.persist({
          snapshot,
          doc,
          payload: {
            stagingId: proposal.stagingId,
            steps: [...preview.steps, ...acceptanceSteps].map((step) =>
              step.toJSON(),
            ),
            unplacedBeatsDoc: JSON.stringify(beats),
            beforeSend() {
              if (!samePreview()) throw new SaveDeferredError();
            },
          },
          isCurrent: sameDiff,
          isCurrentScope: scopeIsCurrent,
          project(contentVersion) {
            if (!samePreview()) return false;
            const acceptance = acceptTransaction();
            const strip = editor.state.tr;
            preview.inverse.forEach((step) => strip.step(step));
            clearStagedProsePreview(editor, sessionId);
            useInlineAiStore.getState().reset();
            closedDuringProjection = true;
            screenBehindStore = true;
            dispatchAsOneUndoStep(editor, strip, acceptance, {
              inlineAiDiffUpdate: true,
              [STAGED_PROSE_COMMITTED]: true,
            });
            screenBehindStore = !editor.state.doc.eq(doc);
            // 未配置ビートは保存済みの値にそろえる。食い違った画面から
            // 「保持」で保存しても、外れた配置済みのビートを失わない。
            const unplaced = useUnplacedBeatsStore.getState();
            if (beats !== unplaced.getBeats(sceneId))
              unplaced.setBeats(sceneId, beats, "load");
            // 読めない列は beatsForBodySave が原文のまま通した。表示分で控えを置き換えず、本文の版だけ進める。
            if (
              contentVersion !== undefined &&
              !getUnreadableBeatBasis(sceneId)
            ) {
              recordUnplacedBeatBasis(
                sceneId,
                contentVersion,
                beatDocOf(beats),
              );
            }
            docAfterProjection = editor.state.doc;
            if (screenBehindStore) return false;
            editor.commands.focus();
            projected = true;
            return true;
          },
        });
      } catch {
        // An IPC rejection can arrive after the durable transaction committed.
      }
      if (projected) {
        if (currentDocument()) {
          proseRevertWatch.arm({
            sceneId,
            stagingId: proposal.stagingId,
            preContentJson: JSON.stringify(preview.baseDoc.toJSON()),
            editor,
          });
        }
        next(scopeIsCurrent);
        return "applied";
      }
      row = await reread();
    } else if (!row) {
      row = await reread();
    }
    if (!row || !canRecover()) return "unknown";
    if (
      row.status === "proposed" &&
      row.version === binding.loadedVersion &&
      samePreview() &&
      !(await foreshadowVersionsChanged(projectId, foreshadowVersions))
    ) {
      if (!sameDiff()) return "unknown";
      if (samePreview()) {
        toast.error(i18next.t("inlineAi.proposalApplyFailed"));
        return "retry";
      }
    }

    for (let attempt = 0; attempt < 3 && row && canRecover(); attempt++) {
      if (row.status === null || row.status === "discarded") {
        if (sameDiff()) {
          close();
          toast.info(i18next.t("inlineAi.proposalAlreadyFinalized"));
          next(scopeIsCurrent);
        }
        return "closed";
      }
      if (row.status !== "accepted" && row.status !== "proposed")
        return "unknown";

      const { status, content, unplacedBeatsDoc, version } = row;
      const sidecars = await loadSceneSidecars(sceneId, projectId);
      if (!canRecover()) return "unknown";
      const [current] = await db
        .select({ version: treeNodes.version })
        .from(treeNodes)
        .where(
          and(eq(treeNodes.id, sceneId), eq(treeNodes.projectId, projectId)),
        );
      if (sidecars.errors.length || current?.version !== version) {
        if (attempt < 2 && canRecover()) {
          row = await readStagedProse(sceneId, projectId, proposal.stagingId);
        }
        continue;
      }
      const loaded = await loadTreeDocument(binding, {
        loadSceneFull: async () => ({
          content: content ?? "",
          unplacedBeatsDoc: unplacedBeatsDoc ?? "[]",
          version,
          projectId,
        }),
      });
      createDocument(
        blankIfEmptyDoc(loaded.content),
        editor.schema,
        {},
        { errorOnInvalidContent: true },
      );
      if (!canRecover()) return "unknown";
      if (sameDiff()) close();
      screenBehindStore = false;
      ports.reload({
        expectedDoc: closedDuringProjection
          ? docAfterProjection
          : preview.baseDoc,
        loaded,
        sidecars,
        isCurrent: scopeIsCurrent,
        onLoaded() {
          if (status === "accepted") {
            next(scopeIsCurrent);
          } else {
            offerAfterConflict();
          }
        },
      });
      return "reloaded";
    }
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    // 以後の保存は版の違いで拒まれ、自分の書込みは外の変更の監視に掛からない。
    // 競合の帯を出して、残すか読み直すかを作者に選ばせる。
    if (screenBehindStore && currentDocument()) {
      useExternalWriteStore.getState().pushConflict({
        documentKey: documentKeyFromBinding(binding),
        sceneId,
        domain: "editor",
        opType: "doc.step",
        entityId: sceneId,
      });
    }
  }
}
