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
import { readForeshadowListWithLabelsWire } from "@/features/foreshadow/listWithLabelsRead";
import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";
import {
  listAllNodes,
  loadProjectNarrativeSourceRows,
} from "@/features/tree/api";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  intentForAi,
  mentionIdsInHtml,
  visibleMentionNames,
} from "@/features/codex/context/codexMentionAi";
import { useTreeStore } from "@/features/tree/treeStore";
import { listTreeNodes } from "@/features/tree/treeProjection";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { isNoteExclusionPending } from "@/features/tree/noteAiVisibility";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  runForeshadowReviewExtractionCore,
  type ForeshadowReviewResult,
} from "./aiTasks/foreshadowReviewExtractionCore";
import { blockNarrativeAiTask } from "./aiTasks/narrativeAiTaskGuard";
import { capLimitsFor } from "./d4SendLimits";
import type { ChronicleExtractionRequest } from "./extractionCoordinator";
import { createMentionSendText } from "./mentionSendText";
import type { ExistingForeshadowCatalogRecord } from "@/features/foreshadow/extraction/existingForeshadowMatcher";

export type ChronicleForeshadowResult = ForeshadowReviewResult & {
  readonly catalog?: readonly ExistingForeshadowCatalogRecord[];
};

/** 既存の伏線の意図を、AI に渡す形にする（公開していない名前は空にする。章の監査と同じ部品）。 */
export async function foreshadowIntentForAi(intent: string): Promise<string> {
  const names = await visibleMentionNames(
    mentionIdsInHtml(intent),
    useCodexStore.getState().entries,
    useTreeStore.getState().projectId,
    [],
  );
  return intentForAi(intent, names);
}

/** 読んだ時点で AI から隠していたノート（と更新時刻）。 */
export function hiddenNotesOf(
  nodes: readonly TreeNodeData[],
): Map<string, unknown> {
  return new Map(
    nodes
      .filter((n) => n.nodeType === "note" && isNoteHiddenFromAi(n))
      .map((n) => [n.id, n.updatedAt]),
  );
}

/**
 * 読んだ後に、ノートの隠し方が変わったか。除外の保留中、読んだ後に隠された、
 * 読んだ後に更新された隠しノートのどれかなら真（送らない側に倒す）。
 */
export function noteExposureChangedSince(
  hiddenAtRead: ReadonlyMap<string, unknown>,
  nodes: readonly TreeNodeData[],
  isPending: (id: string) => boolean,
): boolean {
  return nodes.some(
    (n) =>
      n.nodeType === "note" &&
      (isPending(n.id) ||
        (isNoteHiddenFromAi(n) &&
          (!hiddenAtRead.has(n.id) || hiddenAtRead.get(n.id) !== n.updatedAt))),
  );
}

/**
 * 見直しに送る場面の本文。抽出と同じ判定（mentionSendText）で、見えない言及を空にする。
 * 読んだ時の版と今の版が違う場面があれば null（古い本文は送らない）。
 */
async function sceneBodiesForAi(
  projectId: string,
  snapshot: NarrativeCorpusSnapshot,
): Promise<readonly string[] | null> {
  const rows = await loadProjectNarrativeSourceRows(
    projectId,
    snapshot.documents.map((d) =>
      d.origin.kind === "project-node" ? d.origin.nodeId : "",
    ),
  ).catch(() => null);
  if (!rows) return null;
  const versions = new Map(rows.map((row) => [row.nodeId, row.version]));
  if (
    snapshot.documents.some(
      (d) =>
        d.origin.kind !== "project-node" ||
        versions.get(d.origin.nodeId) !== d.origin.sourceVersion,
    )
  )
    return null;
  const parts = snapshot.documents.map((d) => ({
    sourceRef: d.ref,
    text: d.canonical.text,
    offset: 0,
  }));
  const sendText = await createMentionSendText(
    projectId,
    snapshot,
    snapshot.documents.map((d) => ({
      ref: d.ref,
      documentRef: d.ref,
      documentRange: { start: 0, end: d.canonical.text.length },
      text: d.canonical.text,
      digest: d.contentDigest,
    })),
  );
  return sendText ? sendText(parts) : parts.map((part) => part.text);
}

async function readReviewPlan({
  projectId,
  sceneIds,
}: ChronicleExtractionRequest) {
  const [wire, nodes] = await Promise.all([
    readForeshadowListWithLabelsWire(projectId),
    listAllNodes(projectId),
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
    sceneIds.some((id) => {
      const node = byId.get(id);
      return node?.nodeType !== "scene" || node.archivedAt !== null;
    })
  )
    return null;
  const rows = wire.foreshadows.map(normalizeForeshadowRow);
  const ids = new Set(rows.map((row) => row.id));
  if (
    ids.size !== rows.length ||
    rows.some((row) => !row.id || row.projectId !== projectId)
  )
    return null;

  const exclusions = [...excludedAutoEntryIds];
  const excludedAutoIds = new Set(exclusions);
  const setupScenes = new Map<string, string[]>();
  const excluded = new Map<string, boolean>();
  const archived = new Set<string>();
  for (const setup of wire.setups) {
    const id = setup.foreshadowId ?? setup.foreshadow_id;
    const node = byId.get(setup.sceneId ?? setup.scene_id);
    const orphan = setup.isOrphan ?? setup.is_orphan;
    if (
      !ids.has(id) ||
      ![false, true, 0, 1].includes(orphan) ||
      !node ||
      node.archivedAt === undefined ||
      (node.nodeType !== "scene" && node.nodeType !== "note")
    )
      return null;
    if (
      node.nodeType === "note" &&
      node.contextMode !== null &&
      typeof node.contextMode !== "string"
    )
      return null;
    if (node.archivedAt !== null) {
      archived.add(id);
      continue;
    }
    if (orphan) continue;
    if (node.nodeType === "scene" && sceneIds.includes(node.id)) {
      const scenes = setupScenes.get(id) ?? [];
      scenes.push(node.id);
      setupScenes.set(id, scenes);
    }
    const hidden =
      node.nodeType === "note" &&
      (isNoteHiddenFromAi(node) || excludedAutoIds.has(node.id));
    excluded.set(id, (excluded.get(id) ?? true) && hidden);
  }
  // 仕掛けが一つもない行は、公開を確認できた行に含めない。
  const existingForeshadows = await Promise.all(
    rows
      .filter((row) => !row.abandoned)
      .map(async (row) => {
        const fields = readForeshadowReviewFields(row);
        return {
          ...fields,
          intent:
            typeof fields.intent === "string"
              ? await foreshadowIntentForAi(fields.intent)
              : fields.intent,
          excludedFromAi: archived.has(row.id) || excluded.get(row.id),
        };
      }),
  );
  const planDigest = await digestStableJson({
    activeSessionId,
    exclusions,
    existingForeshadows,
  });
  const chatIsCurrent = () => {
    const chat = useChatStore.getState();
    return (
      chat.activeProjectId === activeProjectId &&
      chat.activeSessionId === activeSessionId &&
      Array.isArray(chat.excludedAutoEntryIds) &&
      chat.excludedAutoEntryIds.length === exclusions.length &&
      exclusions.every((id, i) => chat.excludedAutoEntryIds[i] === id)
    );
  };
  const hiddenAtRead = hiddenNotesOf(listTreeNodes());
  const noteExposureChanged = () =>
    noteExposureChangedSince(
      hiddenAtRead,
      listTreeNodes(),
      isNoteExclusionPending,
    );
  return {
    existingForeshadows,
    setupScenes,
    planDigest,
    chatIsCurrent,
    noteExposureChanged,
  };
}

export async function reviewChronicleForeshadows(
  request: ChronicleExtractionRequest,
  snapshot: NarrativeCorpusSnapshot,
): Promise<ChronicleForeshadowResult> {
  const { projectId, authority, sceneIds } = request;
  const current = () =>
    authority.projectId === projectId && isCurrentMutationAuthority(authority);
  const workspace = getCurrentWorkspaceIdentity();
  if (!workspace || !current()) return { ok: false, reason: "changed" };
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
  const bodies = await sceneBodiesForAi(projectId, snapshot);
  if (!bodies) return { ok: false, reason: "changed" };
  // 伏せた本文も計画の指紋に入れ、送る直前に作り直して比べる。
  const planDigest = await digestStableJson({ plan: plan.planDigest, bodies });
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
  // 監査の終了待ちで状態が戻っても、実際に止めた時点の理由を返す。
  let stopped: "changed" | "blocked" | undefined;
  const result = await runForeshadowReviewExtractionCore(
    {
      planDigest,
      existingForeshadows: plan.existingForeshadows,
      language: snapshot.language === "en" ? "en" : "ja",
      scenes: snapshot.documents.map(
        ({ origin, title, orderIndex }, index) => ({
          sceneId: origin.kind === "project-node" ? origin.nodeId : "",
          sourceRef: `S${String(index + 1).padStart(4, "0")}`,
          title,
          orderIndex,
          bodyText: bodies[index] ?? "",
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
        capture: () => workspace,
        isCurrent: (identity) =>
          current() && isCurrentWorkspaceIdentity(identity),
      },
      recheck: async () => {
        const again = await read();
        const againBodies = again
          ? await sceneBodiesForAi(projectId, snapshot)
          : null;
        return again && againBodies
          ? await digestStableJson({
              plan: again.planDigest,
              bodies: againBodies,
            })
          : null;
      },
      send: async ({ instruction, role }) => {
        try {
          const response = await sendChatMessageWithThinking(
            [{ role: "user", content: instruction }],
            {
              projectId,
              pathId: role,
              ipcDispatchGuard: {
                allow: () => {
                  if (!current() || !plan.chatIsCurrent()) stopped = "changed";
                  else if (plan.noteExposureChanged()) stopped = "changed";
                  else if (blockNarrativeAiTask()) stopped = "blocked";
                  return !stopped;
                },
                get cancellationReason() {
                  return stopped ?? "send-authority-lost";
                },
              },
            },
            undefined,
            undefined,
            route.apiVariant,
            undefined,
            route.model,
            route.provider,
            route.endpointId,
            caps.kind === "decided" ? caps.outputCap : undefined,
          );
          if (!isCurrentWorkspaceIdentity(workspace)) {
            stopped = "changed";
            return { ok: false, kind: "failed" };
          }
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
          return { ok: false, kind: stopped ? "refused" : "failed" };
        }
      },
    },
  );
  if (stopped) return { ok: false, reason: stopped };
  if (!result.ok || !result.candidates.length) return result;
  const refs = new Map(
    snapshot.documents.map((doc) => [doc.origin.nodeId, doc.ref]),
  );
  const sent = new Set(result.sentForeshadowIds);
  const catalog = plan.existingForeshadows
    .filter(({ id }) => sent.has(id))
    .map(
      (
        { id, title, payoffConfirmed, payoffSceneId },
        i,
      ): ExistingForeshadowCatalogRecord => ({
        ref: `FS${i + 1}`,
        title,
        coreBridgeKind: "other",
        setupDocumentRefs: (plan.setupScenes.get(id) ?? []).flatMap(
          (scene) => refs.get(scene) ?? [],
        ),
        payoffDocumentRef: payoffSceneId
          ? (refs.get(payoffSceneId) ?? null)
          : null,
        payoffConfirmed,
      }),
    );
  return { ...result, catalog };
}
