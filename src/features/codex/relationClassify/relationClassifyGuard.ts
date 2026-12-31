import {
  getCurrentProjectId,
  getProjectRevision,
} from "@/application/project/currentProjectAuthority";
import {
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
} from "@/features/ai-audit/projectScope";
import {
  blockIfPolicyOff,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { resolveChatAuditRoute } from "@/features/chat/singleShotTransport";
import { useAiSettingsStore } from "@/features/chat/store";
import { AI_PROVIDERS } from "@/features/chat/types";
import {
  blockIfUnlicensed,
  isWriteRestrictedByLicense,
} from "@/features/license/gate";
import { useWorkspaceStore } from "@/features/workspace/store";
import { subscribeCodexRelationsChanged } from "../codexRelationEvents";
import { useCodexStore } from "../codexStore";
import type { CodexMatchRow } from "../api";
import {
  captureEntryExclusionCheck,
  isEntryUnverified,
} from "../entryExclusion";
import { capturePhaseExclusionCheck } from "../phaseExclusion";
import { hasUnverifiedPhaseList, usePhaseStore } from "../phaseStore";
import type { ClassificationList } from "./relationClassifyData";

export function destination() {
  const ov = resolveRoleSendOverride("codex_relation_classify");
  const { provider, model, apiVariant, endpointId, endpointOrigin } =
    resolveChatAuditRoute({ ...ov });
  const known = AI_PROVIDERS.find((id) => id === provider);
  if (!known || !model?.trim()) throw new Error("Missing destination");
  return {
    provider: known,
    model,
    apiVariant,
    endpointId,
    endpointOrigin,
    expectedOllamaEndpoint:
      known === "ollama"
        ? useAiSettingsStore.getState().settings?.ollamaEndpoint
        : undefined,
  };
}
export type Destination = ReturnType<typeof destination>;
export function sameDestination(a: Destination, b: Destination) {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.apiVariant === b.apiVariant &&
    a.endpointId === b.endpointId &&
    a.endpointOrigin === b.endpointOrigin &&
    a.expectedOllamaEndpoint === b.expectedOllamaEndpoint
  );
}

export function captureScope(projectId: string, isOpen: () => boolean) {
  const authority = captureAiOperationAuthority(
    projectId,
    "codex_relation_classify",
  );
  assertAiOperationAuthorityCurrent(authority, getCurrentProjectId());
  const revision = getProjectRevision();
  const workspace = useWorkspaceStore.getState().workspaceOpenRevision;
  function sameProject() {
    if (
      getProjectRevision() !== revision ||
      useWorkspaceStore.getState().workspaceOpenRevision !== workspace
    )
      return false;
    try {
      assertAiOperationAuthorityCurrent(authority, getCurrentProjectId());
      return true;
    } catch {
      return false;
    }
  }
  const current = () => isOpen() && sameProject();
  function restricted() {
    return (
      isAiFeatureBlockedByPolicy("knowledgeWrite", projectId) ||
      isWriteRestrictedByLicense()
    );
  }
  function notifyBlock() {
    return (
      blockIfPolicyOff("knowledgeWrite") ||
      blockIfUnlicensed("codex-relation-classify-license-blocked")
    );
  }
  function canWrite() {
    if (!current()) return false;
    if (!restricted()) return true;
    notifyBlock();
    return false;
  }
  return { authority, sameProject, current, restricted, notifyBlock, canWrite };
}

export function entriesReady(projectId: string) {
  return useCodexStore.getState().completionTargetsProjectId === projectId;
}

export function refreshEntries(projectId: string, afterWrite: () => boolean) {
  const state = useCodexStore.getState();
  if (
    !entriesReady(projectId) ||
    state.completionTargets.some(({ id }) => isEntryUnverified(id))
  )
    return state.loadEntries({ afterWrite, propagateError: true });
}

function entriesChanged(rows: CodexMatchRow[], previous: CodexMatchRow[]) {
  if (rows === previous) return false;
  if (rows.length !== previous.length) return true;
  const before = new Map(previous.map((row) => [row.id, row]));
  return rows.some((row) => {
    const old = before.get(row.id);
    return (
      !old ||
      old.name !== row.name ||
      old.aliases !== row.aliases ||
      old.contextMode !== row.contextMode
    );
  });
}

export function watchClassification(projectId: string) {
  const entryChanged = captureEntryExclusionCheck();
  const phaseChanged = capturePhaseExclusionCheck();
  const entryIds = new Set<string>();
  const phaseIds = new Set<string>();
  function unsettled(list?: ClassificationList) {
    for (const { id } of useCodexStore.getState().completionTargets)
      entryIds.add(id);
    for (const id of list?.entryIds ?? []) entryIds.add(id);
    for (const id of list?.phaseIds ?? []) phaseIds.add(id);
    const { phasesByEntry } = usePhaseStore.getState();
    for (const id of entryIds) {
      if (entryChanged(id)) return true;
      for (const phase of phasesByEntry[id] ?? []) phaseIds.add(phase.id);
    }
    return (
      hasUnverifiedPhaseList([...entryIds]) || [...phaseIds].some(phaseChanged)
    );
  }
  let changed = false;
  const mark = () => {
    changed = true;
  };
  const stopEntries = useCodexStore.subscribe((state, prev) => {
    if (changed) return;
    if (
      entriesChanged(state.entries, prev.entries) ||
      entriesChanged(state.completionTargets, prev.completionTargets)
    )
      mark();
  });
  const stopPhases = usePhaseStore.subscribe((state, prev) => {
    if (
      state.phasesByEntry !== prev.phasesByEntry ||
      state.projectEpoch !== prev.projectEpoch
    )
      mark();
  });
  const stopRelations = subscribeCodexRelationsChanged(projectId, mark);
  return {
    unsettled,
    changed: () => changed,
    stop() {
      stopEntries();
      stopPhases();
      stopRelations();
    },
  };
}
