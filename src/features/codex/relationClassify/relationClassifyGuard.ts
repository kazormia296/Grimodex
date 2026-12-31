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
import { usePhaseStore } from "../phaseStore";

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

export function watchClassification(projectId: string) {
  let changed = false;
  const mark = () => {
    changed = true;
  };
  const stopEntries = useCodexStore.subscribe((state, prev) => {
    if (changed || state.entries === prev.entries) return;
    const before = new Map(prev.entries.map((row) => [row.id, row]));
    if (
      state.entries.length !== prev.entries.length ||
      state.entries.some((row) => {
        const old = before.get(row.id);
        return (
          !old ||
          old.name !== row.name ||
          old.aliases !== row.aliases ||
          old.contextMode !== row.contextMode
        );
      })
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
    changed: () => changed,
    stop() {
      stopEntries();
      stopPhases();
      stopRelations();
    },
  };
}
