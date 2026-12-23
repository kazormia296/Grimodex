import { d2aFailureText } from "@/lib/d2aFailureText";
import i18next from "i18next";
import { toast } from "sonner";
import { useTreeStore } from "@/features/tree/treeStore";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";
import type { KouetsuRunScope } from "./runners";
import type { KouetsuScope } from "./kouetsuStore";
import {
  FULL_CHECK_STEP_LABEL_KEY,
  FULL_CHECK_STEP_ORDER,
  useFullCheckStore,
  trackFullCheckRun,
  resetFullCheckRuns,
  type FullCheckStepId,
  type FullCheckStepState,
} from "./fullCheckStore";
import { executeStep, type StepResult } from "./fullCheckSteps";

/**
 * fullCheck.ts — 全体チェックのオーケストレータ本体。
 *
 * 選択された観点を固定順（lint→typo→consistency→review→meta→timeline→intent）で
 * **1 つずつ直列に** await する。各 run は既存 runStore / 進捗トースト / OS 通知に
 * そのまま乗るため、ここでは進捗集約（done/total/currentStep）と完了サマリの
 * トーストだけを担う。continue-on-error（run_multi_task と同じ思想）。
 */

export {
  useFullCheckStore,
  FULL_CHECK_STEP_ORDER,
  FULL_CHECK_STEP_LABEL_KEY,
} from "./fullCheckStore";
export type {
  FullCheckStepId,
  FullCheckState,
  FullCheckStepState,
  FullCheckFailure,
} from "./fullCheckStore";

/** KouetsuScope → runner 用 KouetsuRunScope。scene は activeSceneId 必須。 */
function toRunScope(scope: KouetsuScope): KouetsuRunScope | null {
  if (scope.type === "folder")
    return { type: "folder", anchorId: scope.anchorId };
  if (scope.type === "project") return { type: "project" };
  const sceneId = useTreeStore.getState().activeSceneId;
  return sceneId ? { type: "scene", sceneId } : null;
}

/** 完了サマリのトースト（全成功=success / 失敗あり=永続 warning）。 */
function finishToast(
  cancelled: boolean,
  failures: { step: FullCheckStepId }[],
  findings: number,
): void {
  if (failures.length > 0) {
    toast.warning(
      i18next.t("kouetsu.fullCheck.completedWithFailures", {
        failed: failures.length,
      }),
      {
        description: failures
          .map((f) => i18next.t(FULL_CHECK_STEP_LABEL_KEY[f.step]))
          .join(", "),
        duration: Infinity,
        closeButton: true,
      },
    );
    return;
  }
  // ユーザー中止時は完了成功を主張しない。
  if (cancelled) return;
  toast.success(i18next.t("kouetsu.fullCheck.completed", { count: findings }));
}

/**
 * 選択観点を固定順で直列実行する。二重起動はガード。scope は
 * useResolvedKouetsuScope() の値を渡す（scene は activeSceneId 必須）。
 */
export async function runFullCheck(
  scope: KouetsuScope,
  enabled: Record<FullCheckStepId, boolean>,
): Promise<void> {
  if (useFullCheckStore.getState().running) {
    toast.info(i18next.t("kouetsu.fullCheck.alreadyRunning"));
    return;
  }
  // ガードは冒頭で 1 回（各 runner も内部で guard するが、lint 全章スキャンを
  // 無駄に走らせないため AI ステップ前にここで弾く）。
  if (blockIfPolicyOff("analysis") || blockIfUnlicensed()) return;

  const runScope = toRunScope(scope);
  if (!runScope) return; // scene スコープで activeSceneId 無し（UI で disable 済み）。

  // scene スコープは live lint 済みなので lint を除外（total にも数えない）。
  const steps = FULL_CHECK_STEP_ORDER.filter(
    (id) => enabled[id] && !(id === "lint" && scope.type === "scene"),
  );
  if (steps.length === 0) return;

  // per-step 進捗の初期化: 対象=pending / 非対象=skipped（OFF は unchecked、
  // enabled なのに除外される lint は sceneLint = scene スコープの live lint 済み）。
  const stepStates = {} as Record<FullCheckStepId, FullCheckStepState>;
  for (const id of FULL_CHECK_STEP_ORDER) {
    stepStates[id] = steps.includes(id)
      ? { state: "pending" }
      : { state: "skipped", reason: enabled[id] ? "sceneLint" : "unchecked" };
  }

  useFullCheckStore.setState({
    running: true,
    currentStep: null,
    done: 0,
    total: steps.length,
    failures: [],
    cancelRequested: false,
    runState: "running",
    steps: stepStates,
    pipelineVisible: true,
    findingsTotal: 0,
  });

  let findings = 0;
  let blocked = false;
  // 全体チェック自身が起動した run だけを中止対象へ絞るためのフック。onRunStarted
  // で run_id を追跡集合へ記録し、requestCancel はその集合のみを abort する。
  const hooks = { onRunStarted: (runId: string) => trackFullCheckRun(runId) };
  // ループ全体を try/finally で包み、runner の payload build / flush / IPC が
  // reject しても running を恒久ロックしない（finally で必ず false へ復帰）。
  // throw した観点は failures に積んで続行する（continue-on-error）。
  try {
    for (const step of steps) {
      if (useFullCheckStore.getState().cancelRequested) break;
      // 現ステップの run のみを中止対象にする（ステップは直列 await なので、前
      // ステップの run は全て終端済み。集合をリセットしても取りこぼしはない）。
      resetFullCheckRuns();
      useFullCheckStore.setState((s) => ({
        currentStep: step,
        steps: { ...s.steps, [step]: { state: "running" } },
      }));
      let res: StepResult;
      try {
        res = await executeStep(step, runScope, hooks);
      } catch (e) {
        res = {
          error: d2aFailureText(e, e instanceof Error ? e.message : String(e)),
        };
      }
      if (res.blocked) {
        blocked = true;
        break;
      }
      // 中止要求後に生じた error/throw は「中止起因」とみなし failures に積まない
      // （backend abort が error 終端になるため）。cancel 前の真の失敗は残す。
      // steps 上は cancel 起因でも error として記録する（表示のみ・集計には不算入）。
      if (res.error != null) {
        findings += res.count ?? 0;
        const error = res.error;
        useFullCheckStore.setState((s) => ({
          steps: { ...s.steps, [step]: { state: "error", error } },
          failures: s.cancelRequested
            ? s.failures
            : [...s.failures, { step, error }],
        }));
      } else {
        const count = res.count ?? 0;
        findings += count;
        useFullCheckStore.setState((s) => ({
          steps: { ...s.steps, [step]: { state: "done", count } },
        }));
      }
      useFullCheckStore.setState((s) => ({ done: s.done + 1 }));
    }
  } finally {
    // runState は中止・完走とも "done"（パイプラインを閉じるまで維持）。
    // blocked（ガード拒否）のみ即 "idle" へ戻す。lastFinishedAt / findingsTotal
    // は完走時（cancel でも blocked でもない）だけ確定する。
    const completed = !blocked && !useFullCheckStore.getState().cancelRequested;
    useFullCheckStore.setState({
      running: false,
      currentStep: null,
      runState: blocked ? "idle" : "done",
      ...(blocked ? { pipelineVisible: false } : {}),
      ...(completed
        ? { lastFinishedAt: new Date().toISOString(), findingsTotal: findings }
        : {}),
    });
    // 追跡集合を掃除（run 終了後に stale な runId を残さない）。
    resetFullCheckRuns();
  }

  const { cancelRequested, failures } = useFullCheckStore.getState();

  // blocked（ガード拒否）はガードが既に toast 済み。完了トーストは出さない。
  if (!blocked) finishToast(cancelRequested, failures, findings);
}
