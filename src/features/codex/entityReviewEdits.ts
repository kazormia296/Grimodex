import { create } from "zustand";
import {
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { useCodexStructureExtractionStore } from "./codexStructureExtractionStore";
import { relationEditWaitPolicy } from "./relationEditQueue";

export type EntityTextEdit = {
  readonly value: string;
  readonly status: "draft" | "saving" | "failed";
};

export const useEntityTextEdits = create(
  () => new Map<string, EntityTextEdit>(),
);

type EntityDecision = {
  readonly review: string;
  inputs: ReadonlyMap<string, EntityTextEdit>;
  revisionId: string | null;
};

type BulkEntityDecision = {
  readonly review: string;
  readonly ids: ReadonlySet<string>;
  readonly pending: ReadonlySet<string>;
  readonly preparing: boolean;
};

type EntityDecisions = {
  pending: ReadonlyMap<string, EntityDecision>;
  bulk: BulkEntityDecision | null;
};

// 確認を離れても、送信中の抽出だけは終了まで提案ごとの印を残す。
const empty: EntityDecisions = { pending: new Map(), bulk: null };
const inFlight = new Map<string, EntityDecisions>();
export const useEntityDecisions = create<EntityDecisions>(() => empty);
let review = "";
let project = "";
let workspace = getWorkspaceBindingRevision();
let generation = 0;
export const getEntityReviewGeneration = () => generation;

function selectReview() {
  const { projection } = useCodexStructureExtractionStore.getState();
  const binding = getWorkspaceBindingRevision();
  const nextProject = projection
    ? JSON.stringify([
        projection.projectId,
        projection.workspacePath,
        projection.openRevision,
      ])
    : project;
  const nextReview = projection
    ? JSON.stringify([
        projection.runId,
        projection.proposalSetId,
        projection.folderId,
      ])
    : "";
  if (workspace !== binding || project !== nextProject) {
    inFlight.clear();
    workspace = binding;
    project = nextProject;
  } else if (review === nextReview) return;
  review = nextReview;
  generation++;
  useEntityDecisions.setState(inFlight.get(review) ?? empty, true);
  useEntityTextEdits.setState(new Map(), true);
}

selectReview();
useCodexStructureExtractionStore.subscribe(selectReview);
subscribeCurrentWorkspaceIdentity(selectReview);

function publish(key: string, state: EntityDecisions) {
  if (state.pending.size || state.bulk) inFlight.set(key, state);
  else inFlight.delete(key);
  if (key === review) useEntityDecisions.setState(state, true);
}

export function beginEntityDecision(
  proposalId: string,
  revisionId: string | null,
) {
  const { pending, bulk } = useEntityDecisions.getState();
  if (pending.has(proposalId) || bulk?.ids.has(proposalId)) return;
  const decision = {
    review,
    inputs: useEntityTextEdits.getState(),
    revisionId,
  };
  publish(review, {
    pending: new Map(pending).set(proposalId, decision),
    bulk,
  });
  return decision;
}

export function finishEntityDecision(
  proposalId: string,
  decision: EntityDecision,
) {
  const state = inFlight.get(decision.review);
  // 前の作品の応答で、開き直した後の同じ ID の判断を解除しない。
  if (state?.pending.get(proposalId) !== decision) return;
  const pending = new Map(state.pending);
  pending.delete(proposalId);
  publish(decision.review, { ...state, pending });
}

export function beginBulkEntityDecision(
  ids: ReadonlySet<string>,
  pending: EntityDecisions["pending"],
  preparing: boolean,
) {
  const current = useEntityDecisions.getState();
  if (current.bulk || current.pending !== pending) return;
  const batch = { review, ids, pending: new Set(pending.keys()), preparing };
  publish(review, { pending, bulk: batch });
  return batch;
}

export function startBulkEntityApproval(batch: BulkEntityDecision) {
  const current = useEntityDecisions.getState();
  if (current.bulk !== batch) return false;
  if (batch.preparing) {
    publish(batch.review, { ...current, bulk: { ...batch, preparing: false } });
  }
  return true;
}

export function finishBulkEntityDecision(batch: BulkEntityDecision) {
  const state = inFlight.get(batch.review);
  if (state?.bulk?.ids !== batch.ids) return;
  publish(batch.review, { ...state, bulk: null });
}

export function blocksEntityApply({ pending, bulk }: EntityDecisions) {
  // 承認前の下書き保存中だけは従来どおり、先に始まった適用を優先する。
  return pending.size > 0 || bulk?.preparing === false;
}

export async function waitForEntitySaves(
  saves: readonly (Promise<unknown> | undefined)[],
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(
      () => resolve("timeout"),
      relationEditWaitPolicy.limitMs,
    );
  });
  try {
    const result = await Promise.race([Promise.all(saves), limit]);
    if (result === "timeout") return result;
    return result.includes(false) ? "failed" : "saved";
  } finally {
    clearTimeout(timer);
  }
}

export function hasUnsavedEntityText(proposalId?: string) {
  const edits = useEntityTextEdits.getState();
  return proposalId === undefined
    ? edits.size > 0
    : edits.has(`canonicalName:${proposalId}`) ||
        edits.has(`summary:${proposalId}`);
}
