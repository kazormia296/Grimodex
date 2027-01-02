import { TURN_PAYLOAD_SAFETY_MARGIN_TOKENS } from "@/features/ai-context/finalizeTurnPayload";
import { requireAuditProjectId } from "@/features/ai-audit/projectScope";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { estimateTokens } from "@/features/chat/contextBuilder";
import {
  codexSettingsStamp,
  shouldBlockCodexSend,
} from "@/features/codex/context/codexExclusionCheck";
import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import { isElectron } from "@/lib/shell";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { estimatePlotReviewInput, plotScenesWithBody } from "../d4SendLimits";
import {
  collectPlotReviewMaterial,
  type PlotReviewMaterialServices,
  type PlotReviewScope,
} from "../plotReviewMaterial";
import { resolvePlotReviewRoute } from "./d4ReviewRoute";
import {
  blockNarrativeAiTask,
  isNarrativeAiTaskBlockedFor,
} from "./narrativeAiTaskGuard";
import {
  runPlotReviewExtractionCore,
  validPlotEntries,
  type PlotReviewInput,
  type PlotReviewResult,
} from "./plotReviewExtractionCore";

export interface D4PlotMaterial extends Omit<
  PlotReviewInput,
  "capsMaxOutputTokens"
> {
  readonly route: "plot";
  readonly projectId: string;
}
export interface D4ReviewSendRequest {
  readonly projectId: string;
  readonly workspace: WorkspaceIdentity;
  readonly approved: D4PlotMaterial;
  readonly refresh: () => Promise<D4PlotMaterial>;
}
type Estimate = ReturnType<typeof estimatePlotReviewInput>;
type Reason =
  | "no-project"
  | "blocked-gate"
  | "blocked-route"
  | "no-scenes"
  | "over-estimate"
  | "invalid-input"
  | "recheck-failed"
  | "changed"
  | "send-failed"
  | "truncated"
  | "invalid-response";
export interface D4SendFailure {
  readonly ok: false;
  readonly reason: Reason;
  readonly sent: "no" | "maybe" | "yes";
  readonly auditRowMayExist: boolean;
  readonly estimate?: Estimate;
}
export type D4SendSuccess = Extract<PlotReviewResult, { ok: true }> & {
  readonly sentSceneIds: readonly string[];
};

/** 範囲を固定して確認用の材料を返す。ここでは送信しない。 */
export async function prepareD4PlotReview(
  projectId: string,
  scope: PlotReviewScope,
  services?: PlotReviewMaterialServices,
) {
  const workspace = getCurrentWorkspaceIdentity();
  if (!workspace) return { ok: false, reason: "changed" } as const;
  const selection = {
    projectId,
    scope: structuredClone(scope),
    capsMaxOutputTokens: null,
  };
  const collect = () => collectPlotReviewMaterial(selection, services);
  const material = await collect();
  if (!material.ok) {
    if (
      material.reason === "over-estimate" ||
      material.reason === "scope-too-large"
    )
      return { ...material, notices: ["narrow-scope"] } as const;
    return material;
  }
  const bind = (input: PlotReviewInput): D4PlotMaterial => ({
    ...input,
    scenes: plotScenesWithBody(input.scenes),
    projectId,
    route: "plot",
  });
  const approved = bind(material.input);
  const refresh = async () => {
    if (!isCurrentWorkspaceIdentity(workspace)) throw new Error();
    const fresh = await collect();
    if (!fresh.ok) throw new Error(fresh.reason);
    return bind(fresh.input);
  };
  return {
    ...material,
    request: { projectId, workspace, approved, refresh },
    estimate: estimatePlotReviewInput(approved),
    notices: approved.codexEntries.length ? ["includes-codex"] : [],
  } as const;
}

export async function runD4ReviewSend(
  req: D4ReviewSendRequest,
): Promise<D4SendSuccess | D4SendFailure> {
  let auditRowMayExist = false;
  let sent: D4SendFailure["sent"] = "no";
  const fail = (reason: Reason, estimate?: Estimate): D4SendFailure => ({
    ok: false,
    reason,
    sent,
    auditRowMayExist,
    ...(estimate && { estimate }),
  });
  let projectId: string;
  try {
    projectId = requireAuditProjectId(req.projectId);
  } catch {
    return fail("no-project");
  }
  const workspace = { ...req.workspace };
  const { refresh } = req;
  const current = () => isCurrentWorkspaceIdentity(workspace);
  let errorReason: Reason = "invalid-input";
  try {
    if (!isElectron() || req.approved.route !== "plot")
      return fail("blocked-route");
    if (!current() || req.approved.projectId !== projectId)
      return fail("changed");
    if (blockNarrativeAiTask("analysis", projectId))
      return fail("blocked-gate");
    const approved = structuredClone(req.approved);
    const scenes = plotScenesWithBody(approved.scenes);
    if (!scenes.length) return fail("no-scenes");
    const route = await resolvePlotReviewRoute().catch(() => null);
    if (!route) return fail("blocked-route");
    const digest = await digestStableJson(approved);
    const input = {
      ...approved,
      scenes,
      planDigest: digest,
      capsMaxOutputTokens: route.outputCap,
    };
    const ids = approved.codexEntries.map(({ id }) => id);
    let before: string | null = null;
    const unchanged = () =>
      current() &&
      !shouldBlockCodexSend(before, codexSettingsStamp(ids)) &&
      route.isCurrent();
    let refusal: Reason | undefined;
    errorReason = "recheck-failed";
    const result = await runPlotReviewExtractionCore(input, {
      projectId,
      maxCandidates: route.maxCandidates,
      workspace: {
        capture: () => workspace,
        isCurrent: isCurrentWorkspaceIdentity,
      },
      async recheck() {
        before = codexSettingsStamp(ids);
        if (before === null || !current()) {
          refusal = "changed";
          throw new Error();
        }
        const fresh = await refresh();
        if (fresh.route !== approved.route) throw new Error();
        if (fresh.projectId !== projectId) refusal = "changed";
        else if (!validPlotEntries(fresh)) refusal = "invalid-input";
        return digestStableJson(fresh);
      },
      async send({ instruction }) {
        // 同じ内容でも、読み直し中に除外の保存が始まることがある。
        if (!unchanged()) refusal = "changed";
        else if (
          route.inputBudget !== undefined &&
          estimateTokens(instruction) + TURN_PAYLOAD_SAFETY_MARGIN_TOKENS >
            route.inputBudget
        )
          refusal = "over-estimate";
        if (refusal) return { ok: false, kind: "refused" };
        const allow = () => {
          if (
            !unchanged() ||
            isNarrativeAiTaskBlockedFor("analysis", projectId)
          ) {
            refusal = "changed";
            return false;
          }
          sent = "maybe";
          return true;
        };
        auditRowMayExist = true;
        errorReason = "send-failed";
        try {
          const response = await sendChatMessageWithThinking(
            [{ role: "user", content: instruction }],
            {
              projectId,
              pathId: "narrative_plot_review_extract",
              expectedWorkspacePath: workspace.path,
              ipcDispatchGuard: {
                allow,
                cancellationReason: "d4-review-workspace-changed",
              },
            },
            undefined,
            undefined,
            route.apiVariant,
            undefined,
            route.model,
            route.provider,
            route.endpointId,
            route.outputCap,
            undefined,
            undefined,
            route.ollama,
            true,
            route.baseUrl,
          );
          sent = "yes";
          if (current())
            void recordAiUsage({
              surface: "plot_thread_extract",
              projectId,
              model: route.model,
              provider: route.provider,
              tokensIn: response.inputTokens,
              tokensOut: response.outputTokens,
              metadata: { pathId: "narrative_plot_review_extract" },
            });
          if (
            response.stopReason === "length" ||
            response.stopReason === "max_tokens"
          ) {
            refusal = "truncated";
            return { ok: false, kind: "failed" };
          }
          return { ok: true, body: response.text };
        } catch {
          if (!unchanged()) refusal = "changed";
          return { ok: false, kind: "failed" };
        }
      },
    });
    if (result.ok)
      return { ...result, sentSceneIds: scenes.map(({ sceneId }) => sceneId) };
    if (refusal)
      return fail(
        refusal,
        refusal === "over-estimate"
          ? estimatePlotReviewInput(input)
          : undefined,
      );
    switch (result.reason) {
      case "blocked":
        return fail("blocked-gate");
      case "undecided-band":
        return fail("blocked-route");
      case "no-workspace":
        return fail("changed");
      case "send-refused":
        return fail("send-failed");
      default:
        return fail(result.reason, result.estimate);
    }
  } catch {
    return fail(errorReason);
  }
}
