import { usePhaseStore } from "@/features/codex/phaseStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { debugLog } from "@/lib/debugLog";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getTimelapseGenesisDegradation } from "@/features/timelapse/genesisBarrier";
import type {
  ProjectBackgroundActivation,
  ProjectRuntimePort,
} from "@/application/project/projectRuntime";
import { reloadProjectListEventually } from "@/features/project/reloadProjectList";

async function initializeTimelapse({
  projectId,
  expectedWorkspacePath: providedWorkspacePath,
  canStart,
  isMutationCurrent,
}: ProjectBackgroundActivation): Promise<void> {
  if (!canStart() || getTimelapseGenesisDegradation(projectId)) return;
  const workspaceIdentity = getCurrentWorkspaceIdentity();
  const expectedWorkspacePath =
    providedWorkspacePath ?? workspaceIdentity?.path;
  if (!expectedWorkspacePath || !isMutationCurrent()) return;

  const [admin, recorder] = await Promise.all([
    import("@/features/timelapse/timelapseAdmin"),
    import("@/features/timelapse/recorder"),
  ]);
  if (!canStart()) return;

  const enabled = await admin.isTimelapseEnabled(projectId);
  if (!isMutationCurrent()) return;

  recorder.setRecorderEnabled(enabled);
  if (!isMutationCurrent()) return;
  const bound = await recorder.initRecorderForProject(
    projectId,
    expectedWorkspacePath,
  );
  if (!isMutationCurrent()) return;

  if (!enabled || !bound) return;
  await admin.ensureGenesisBaselines(
    projectId,
    expectedWorkspacePath,
    isMutationCurrent,
  );
  if (!isMutationCurrent()) return;

  const { seedWorkspaceSnapshot } =
    await import("@/features/timelapse/seedSession");
  if (!isMutationCurrent()) return;
  await seedWorkspaceSnapshot(projectId, isMutationCurrent);
}

async function startExternalWriteFeed({
  projectId,
  canStart,
  isMutationCurrent,
}: ProjectBackgroundActivation): Promise<void> {
  if (!canStart()) return;

  const feed = await import("@/features/concurrency/externalWriteFeed");
  if (!canStart()) return;

  const wasDegraded = Boolean(getTimelapseGenesisDegradation(projectId));
  try {
    await feed.startExternalWriteFeed(projectId);
  } catch (error) {
    if (!wasDegraded && !getTimelapseGenesisDegradation(projectId)) throw error;
    debugLog.warn(
      "externalWriteFeed",
      "cursor read failed during degraded timelapse",
    );
    return;
  } finally {
    // 受け口は今の末尾から読み始める。この作品を開いていなかった間のほかの窓の
    // 保存（AI 使用方針など）は、ここで一覧を読み直して取り込む。開始に失敗した
    // 時も読み直す。
    if (isMutationCurrent()) {
      void reloadProjectListEventually(isMutationCurrent);
    }
  }
  if (!isMutationCurrent()) {
    feed.stopExternalWriteFeed();
    return;
  }

  const { setupAutoAcceptProseConsumer, drainProposedProse } =
    await import("@/features/agent-writes/autoAcceptFeed");
  if (!isMutationCurrent()) {
    feed.stopExternalWriteFeed();
    return;
  }

  setupAutoAcceptProseConsumer();
  await drainProposedProse(projectId, isMutationCurrent);
  if (!isMutationCurrent()) {
    feed.stopExternalWriteFeed();
  }
}

export const projectRuntimeComposition: ProjectRuntimePort = {
  applyMetadata: ({ language, phaseResolutionMode }) => {
    if (language && typeof document !== "undefined") {
      document.documentElement.lang = language;
    }
    if (language) {
      useSettingsStore.getState().applyProjectLanguage(language);
    }
    if (phaseResolutionMode) {
      usePhaseStore.getState().setResolutionMode(phaseResolutionMode);
    } else {
      usePhaseStore.setState({ projectResolutionModeMissing: true });
    }
  },
  getFallbackLanguage: () => useSettingsStore.getState().projectLanguage,
  prepareExternalWriteFeedStop: async () => {
    const { stopExternalWriteFeed } =
      await import("@/features/concurrency/externalWriteFeed");
    return stopExternalWriteFeed;
  },
  initializeTimelapse,
  startExternalWriteFeed,
};
