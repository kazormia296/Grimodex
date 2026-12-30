import { isNoteHiddenFromAi } from "@/../electron/shared/readDomain/features/codex/context/codexVisibilityPolicy";
import { normalizeForeshadowRow } from "@/../electron/shared/readDomain/features/foreshadow/normalizeForeshadowRow";
import { readForeshadowReviewFields } from "@/../electron/shared/readDomain/features/foreshadow/readRows";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { resolveModelCapabilities } from "@/features/chat/agent/modelLimits";
import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { useChatStore } from "@/features/chat/chatStore";
import { resolveRoleSendOverride } from "@/features/chat/modelRouting";
import { useAiSettingsStore } from "@/features/chat/store";
import { isCurrentMutationAuthority } from "@/features/concurrency/mutationAuthority";
import { readForeshadowListWithLabelsWire } from "@/features/foreshadow/api";
import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import { listNodes } from "@/features/tree/api";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  runForeshadowReviewExtractionCore,
  type ForeshadowReviewResult,
} from "./aiTasks/foreshadowReviewExtractionCore";
import { capLimitsFor } from "./d4SendLimits";
import type { ChronicleExtractionRequest } from "./extractionCoordinator";

async function readReviewPlan({
  projectId,
  sceneIds,
}: ChronicleExtractionRequest) {
  const [wire, nodes] = await Promise.all([
    readForeshadowListWithLabelsWire(projectId),
    listNodes(projectId),
  ]);
  const { activeProjectId, activeSessionId, excludedAutoEntryIds } =
    useChatStore.getState();
  if (
    !wire ||
    typeof wire !== "object" ||
    !("foreshadows" in wire) ||
    !Array.isArray(wire.foreshadows) ||
    !("setups" in wire) ||
    !Array.isArray(wire.setups) ||
    (activeProjectId !== null && activeProjectId !== projectId) ||
    !Array.isArray(excludedAutoEntryIds) ||
    !excludedAutoEntryIds.every((id) => typeof id === "string")
  )
    return null;

  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (
    byId.size !== nodes.length ||
    nodes.some((node) => node.projectId !== projectId) ||
    sceneIds.some((id) => byId.get(id)?.nodeType !== "scene")
  )
    return null;
  const rows = wire.foreshadows.map(normalizeForeshadowRow);
  const ids = new Set(rows.map((row) => row.id));
  if (
    ids.size !== rows.length ||
    rows.some((row) => !row.id || row.projectId !== projectId)
  )
    return null;

  const excludedAutoIds = new Set(excludedAutoEntryIds);
  const excluded = new Map<string, boolean>();
  for (const setup of wire.setups) {
    const id = setup.foreshadowId ?? setup.foreshadow_id;
    const node = byId.get(setup.sceneId ?? setup.scene_id);
    if (
      !ids.has(id) ||
      !node ||
      (node.nodeType !== "scene" && node.nodeType !== "note")
    )
      return null;
    if (
      node.nodeType === "note" &&
      node.contextMode !== null &&
      typeof node.contextMode !== "string"
    )
      return null;
    const hidden =
      node.nodeType === "note" &&
      (isNoteHiddenFromAi(node) || excludedAutoIds.has(node.id));
    excluded.set(id, (excluded.get(id) ?? true) && hidden);
  }
  // 仕掛けが一つもない行は、公開を確認できた行に含めない。
  const existingForeshadows = rows.map((row) => ({
    ...readForeshadowReviewFields(row),
    excludedFromAi: excluded.get(row.id),
  }));
  const planDigest = await digestStableJson({
    activeSessionId,
    existingForeshadows,
  });
  return { existingForeshadows, planDigest };
}

export async function reviewChronicleForeshadows(
  request: ChronicleExtractionRequest,
  snapshot: NarrativeCorpusSnapshot,
): Promise<ForeshadowReviewResult> {
  const { projectId, authority, sceneIds } = request;
  const current = () =>
    authority.projectId === projectId && isCurrentMutationAuthority(authority);
  if (!current()) return { ok: false, reason: "changed" };
  if (
    snapshot.origin.projectId !== projectId ||
    snapshot.documents.length !== sceneIds.length ||
    snapshot.documents.some(
      ({ origin, sourceKey }, index) =>
        origin.kind !== "project-node" ||
        origin.projectId !== projectId ||
        origin.nodeId !== sceneIds[index] ||
        sourceKey !== `project:scene:${origin.nodeId}`,
    )
  ) {
    return { ok: false, reason: "invalid-input" };
  }
  const read = () => readReviewPlan(request).catch(() => null);
  const plan = await read();
  if (!plan) return { ok: false, reason: "invalid-input" };
  const { settings } = useAiSettingsStore.getState();
  const route = resolveRoleSendOverride(
    "foreshadow_audit_chapter",
    undefined,
    settings?.provider,
  );
  const capsMaxOutputTokens = resolveModelCapabilities(
    route.model ?? settings?.model ?? "",
    {
      ...settings,
      provider: route.provider ?? settings?.provider,
      activeOpenaiCompatibleEndpointId:
        route.endpointId ?? settings?.activeOpenaiCompatibleEndpointId,
    },
    route.apiVariant ?? settings?.modelApiVariant,
  ).maxOutputTokens;
  const caps = capLimitsFor(capsMaxOutputTokens);
  return runForeshadowReviewExtractionCore(
    {
      ...plan,
      language: snapshot.language === "en" ? "en" : "ja",
      scenes: snapshot.documents.map(
        ({ origin, title, orderIndex, canonical }, index) => ({
          sceneId: origin.nodeId,
          sourceRef: `S${String(index + 1).padStart(4, "0")}`,
          title,
          orderIndex,
          bodyText: canonical.text,
        }),
      ),
      codexEntries: [],
      customInstruction: "",
      counts: { droppedEntries: 0, detailsExcluded: 0 },
      unreadableMark: "",
      capsMaxOutputTokens,
    },
    {
      workspace: {
        capture: getCurrentWorkspaceIdentity,
        isCurrent: (identity) =>
          current() && isCurrentWorkspaceIdentity(identity),
      },
      recheck: async () => (await read())?.planDigest ?? null,
      send: async ({ instruction, role }) => {
        try {
          const response = await sendChatMessageWithThinking(
            [{ role: "user", content: instruction }],
            { projectId, pathId: role },
            undefined,
            undefined,
            route.apiVariant,
            undefined,
            route.model,
            route.provider,
            route.endpointId,
            caps.kind === "decided" ? caps.outputCap : undefined,
          );
          if (!current()) return { ok: false, kind: "failed" };
          void recordAiUsage({
            projectId,
            surface: "foreshadow",
            model: route.model ?? settings?.model,
            provider: route.provider ?? settings?.provider,
            tokensIn: response.inputTokens,
            tokensOut: response.outputTokens,
          });
          return { ok: true, body: response.text };
        } catch {
          return { ok: false, kind: "failed" };
        }
      },
    },
  );
}
