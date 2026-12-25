/**
 * AiTreePlan のアトミック適用 executor。
 *
 *   validate → stable request/domain IDs → typed Native apply (one tx)
 *   → best-effort projection reload → single composite HistoryCommand
 *
 * Forward/undo/redo all cross the typed Native writer boundary. The renderer
 * never materializes tree_nodes DML, and unresolved Native outcomes retain the
 * exact request identity so retries are idempotent.
 */
import i18next from "i18next";
import { toast } from "sonner";
import { invoke } from "@/lib/tauri";
import { rootCause } from "@/lib/debugLog";
import { hasPendingOrFailedAutoSaveForEntity } from "@/hooks/useAutoSave";
import { createPendingCreateRequestRegistry } from "@/lib/pendingCreateRequestRegistry";
import {
  acquireHistoryReplayHold,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import { useTabStore } from "@/features/editor/tabStore";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { useTreeStore } from "../treeStore";
import {
  collectDescendants,
  collectOutlineDescendants,
  validateAiTreePlan,
  type ValidationError,
} from "./validate";
import { assignNodePlacements } from "./placement";
import type { AiTreePlan, ApplyContext, ApplyResult } from "./types";
import { runTreeTopologyMutation } from "@/application/tree/treeTopologyMutationRegistry";
import {
  capturePlacementScope,
  pendingPlacementRefresh,
  runTreePlacement,
  setPlacementRefresh,
  TreePlacementRefused,
} from "@/application/tree/treePlacement";
import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import { runOrdinaryTimelapseMutation } from "@/features/timelapse/bodyWriteMode";
import {
  createOwnerStickyMemory,
  treeStickyKeys,
} from "@/features/editor/stickies/ownerStickyMemory";

export class AiTreePlanError extends Error {
  constructor(public readonly errors: ValidationError[]) {
    super(
      `AiTreePlan validation failed: ${errors.map((e) => e.code).join(", ")}`,
    );
    this.name = "AiTreePlanError";
  }
}

interface BeforeState {
  id: string;
  parentId: string | null;
  sortOrder: string;
  title: string;
  version: number;
}

interface InitialTreePlanAttempt {
  requestId: string;
  updatedAt: string;
  createdIds: Array<[string, string]>;
}

const pendingInitialTreePlanAttempts =
  createPendingCreateRequestRegistry<InitialTreePlanAttempt>();

function initialTreePlanSignature(plan: AiTreePlan, ctx: ApplyContext): string {
  return JSON.stringify({
    projectId: ctx.projectId,
    plan,
    model: ctx.model,
    traceId: ctx.traceId,
    requestId: ctx.requestId,
    scope: {
      allowedOps: [...ctx.scope.allowedOps].sort(),
      rootRef: ctx.scope.rootRef,
      editableIds: [...ctx.scope.editableIds].sort(),
    },
  });
}

function isDefiniteIpcFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "outcome" in error &&
    error.outcome === "failed"
  );
}

interface NativeTreePlanReceipt {
  versions: Array<{ id: string; version: number }>;
  changeEventUid: string;
  maintenanceTransactionId: string;
  undoJournalId: string;
}

function readNativeTreePlanReceipt(value: unknown): NativeTreePlanReceipt {
  if (value === null || typeof value !== "object") {
    throw new Error("AI tree plan Native receipt is missing");
  }
  const receipt = value as Partial<NativeTreePlanReceipt>;
  if (
    !Array.isArray(receipt.versions) ||
    !receipt.versions.every(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.id === "string" &&
        entry.id.length > 0 &&
        typeof entry.version === "number" &&
        Number.isSafeInteger(entry.version) &&
        entry.version >= 0,
    ) ||
    typeof receipt.changeEventUid !== "string" ||
    receipt.changeEventUid.length === 0 ||
    typeof receipt.maintenanceTransactionId !== "string" ||
    receipt.maintenanceTransactionId.length === 0 ||
    typeof receipt.undoJournalId !== "string" ||
    receipt.undoJournalId.length === 0
  ) {
    throw new Error("AI tree plan Native receipt is incomplete");
  }
  return receipt as NativeTreePlanReceipt;
}

const UNDO_CONTENT_ADDED = "AI_TREE_PLAN_UNDO_CONTENT_ADDED:";

/** 理由を 1 回知らせる。投げた error は、この段だけを履歴から外す版の衝突になる。 */
function refuseUndoForAddedContent(message: string): Error {
  toast.error(i18next.t("aiTree.undoContentAdded"));
  return Object.assign(new Error(message), { historyNoticeHandled: true });
}

export async function applyAiTreePlan(
  plan: AiTreePlan,
  ctx: ApplyContext,
): Promise<ApplyResult> {
  return applyAndRecord(plan, ctx, "ai_tree_plan_apply");
}

export async function applyAiTreeDialogPlan(
  plan: AiTreePlan,
  ctx: ApplyContext,
): Promise<ApplyResult> {
  return applyAndRecord(plan, ctx, "ai_tree_dialog_apply");
}

type InitialCommand = "ai_tree_plan_apply" | "ai_tree_dialog_apply";

async function applyAndRecord(
  plan: AiTreePlan,
  ctx: ApplyContext,
  initialCommand: InitialCommand,
): Promise<ApplyResult> {
  // 先行する再生も木の変更枠を使う。枠の外で待ち、履歴登録まで次の再生を止める。
  const current = capturePlacementScope();
  return runTreePlacement("plan", async () => {
    const release = await acquireHistoryReplayHold();
    try {
      if (!current()) throw new TreePlacementRefused();
      return await runTreeTopologyMutation(async () => {
        const refresh = pendingPlacementRefresh();
        if (refresh) await refresh();
        if (!current()) throw new TreePlacementRefused();
        return applyAiTreePlanWithAuthority(plan, ctx, initialCommand);
      });
    } finally {
      release();
    }
  });
}

function validateCurrentTree(
  plan: AiTreePlan,
  ctx: ApplyContext,
  initialCommand: InitialCommand,
) {
  const nodes = useTreeStore.getState().nodes;
  // 生成時と現在の両方で編集できる対象に限る。要求の署名には元の scope を使う。
  let scope = ctx.scope;
  if (scope.editableIds.size) {
    const current =
      initialCommand === "ai_tree_dialog_apply"
        ? collectOutlineDescendants(nodes, scope.rootRef)
        : collectDescendants(nodes, scope.rootRef);
    scope = {
      ...scope,
      editableIds: new Set(
        [...scope.editableIds].filter((id) => current.has(id)),
      ),
    };
  }
  const v = validateAiTreePlan(plan, nodes, ctx.projectId, scope);
  if (!v.ok) throw new AiTreePlanError(v.errors);
  return { nodes, v };
}

const TURN_STOPPED = Symbol("turn-stopped");

function dispatchGuard(turn: ApplyContext["turnGuard"]) {
  if (!turn) return;
  let stopped: { error: unknown } | undefined;
  return {
    allow() {
      try {
        if (!turn.shouldAbort()) return true;
        turn.assertCurrent();
      } catch (error) {
        stopped = { error };
      }
      return false;
    },
    cancelledValue: TURN_STOPPED,
    failure: () =>
      stopped
        ? stopped.error
        : new Error("agent tool mutation authority changed"),
  } as const;
}

async function applyAiTreePlanWithAuthority(
  plan: AiTreePlan,
  { turnGuard, ...ctx }: ApplyContext,
  initialCommand: InitialCommand,
): Promise<ApplyResult> {
  const { nodes, v } = validateCurrentTree(plan, ctx, initialCommand);

  // A deterministic placeholder pass proves that every placement is resolvable
  // before reserving a durable request identity. No Native call can have run at
  // this point, so validation failures must not leave a pending retry lease.
  const preflightIdMap = new Map(
    [...v.tempIds].map((tempId) => [tempId, `preflight:${tempId}`]),
  );
  const preflightPlacements = assignNodePlacements(plan, nodes, preflightIdMap);

  // before-state capture(apply 前のスナップショットから)。move/rename 対象の
  // parentId/sortOrder/title をまとめて保持し、undo で一括復元する。
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const affected = new Set<string>();
  for (const op of plan.ops) {
    if (op.op === "move" || op.op === "rename") affected.add(op.nodeId);
  }
  const beforeStates: BeforeState[] = [...affected].flatMap((id) => {
    const n = byId.get(id);
    if (!n) return [];
    if (
      typeof n.version !== "number" ||
      !Number.isSafeInteger(n.version) ||
      n.version < 0
    ) {
      throw new AiTreePlanError([
        {
          code: "stale",
          message: `versionを取得できないnodeがあります: ${id}`,
        },
      ]);
    }
    return [
      {
        id,
        parentId: n.parentId,
        sortOrder: n.sortOrder,
        title: n.title,
        version: n.version,
      },
    ];
  });

  const preflightCreatedIds = v.orderedCreates.flatMap((c) => {
    const id = preflightIdMap.get(c.tempId);
    return id ? [id] : [];
  });
  const movedIds = plan.ops.flatMap((o) => (o.op === "move" ? [o.nodeId] : []));
  const renamedIds = plan.ops.flatMap((o) =>
    o.op === "rename" ? [o.nodeId] : [],
  );

  // placement 取りこぼし防御 (M2): validate を通っても afterRef 循環等で配置不能な
  // op が残れば、DB に触る前に弾く。validate.after_cycle が一次防壁だが、ここは
  // 「validate 通過 ⟺ 全 create/move が配置済み」を保証する belt-and-suspenders
  // (silent drop / dangling-parent による FK rollback を未然に防ぐ)。
  const unplaceable = [...preflightCreatedIds, ...movedIds].filter(
    (id) => !preflightPlacements.has(id),
  );
  if (unplaceable.length > 0) {
    throw new AiTreePlanError([
      {
        code: "unplaceable",
        message: `配置を解決できない op があります: ${unplaceable.join(", ")}`,
      },
    ]);
  }

  // Initial retries can outlive this function invocation. Preserve both the
  // request/event identity and every created domain ID until Native confirms
  // success or explicitly reports a definite failure.
  const initialSignature = `${initialCommand}:${initialTreePlanSignature(plan, ctx)}`;
  const initialRequest = pendingInitialTreePlanAttempts.acquire(
    initialSignature,
    initialSignature,
    (requestId) => ({
      requestId: ctx.requestId ?? requestId,
      updatedAt: new Date().toISOString(),
      createdIds: [...v.tempIds].map((tempId) => [tempId, crypto.randomUUID()]),
    }),
  );
  const idMap = new Map(initialRequest.payload.createdIds);
  const placements = assignNodePlacements(plan, nodes, idMap);
  const createdIds = v.orderedCreates.flatMap((create) => {
    const id = idMap.get(create.tempId);
    return id ? [id] : [];
  });

  // store 再同期は cosmetic。commit 後の reload 失敗で確定変更や undo entry を失わない
  // よう best-effort で握りつぶす。isLoading は reloadTreeOrThrow の catch で解除される。
  const resyncTree = async () => {
    try {
      await useTreeStore.getState().reloadTreeOrThrow(ctx.projectId);
      setPlacementRefresh();
    } catch (e) {
      const { projectId } = ctx;
      setPlacementRefresh(() =>
        useTreeStore.getState().reloadTreeOrThrow(projectId),
      );
      console.error(
        "[aiTree] reload after apply failed; change is committed and undoable",
        e,
      );
    }
  };

  const creates = v.orderedCreates.map((create) => {
    const id = idMap.get(create.tempId);
    const placement = id ? placements.get(id) : undefined;
    if (!id || !placement) {
      throw new Error("AI tree plan placement disappeared after validation");
    }
    return {
      tempId: create.tempId,
      id,
      parentId: placement.parentId,
      nodeType: create.nodeType,
      title: create.title,
      sortOrder: placement.sortOrder,
      synopsis: create.synopsis ?? null,
    };
  });
  const updateTemplates = [...affected].map((id) => {
    const move = plan.ops.find((op) => op.op === "move" && op.nodeId === id);
    const rename = plan.ops.find(
      (op) => op.op === "rename" && op.nodeId === id,
    );
    const placement = move ? placements.get(id) : undefined;
    if (move && !placement) {
      throw new Error(
        "AI tree plan move placement disappeared after validation",
      );
    }
    return {
      id,
      placement: placement
        ? { parentId: placement.parentId, sortOrder: placement.sortOrder }
        : null,
      title: rename?.op === "rename" ? rename.title : null,
    };
  });
  let currentVersions = new Map(
    beforeStates.map((state) => [state.id, state.version]),
  );
  let originalMaintenanceTransactionId: string | null = null;
  let originalUndoJournalId: string | null = null;
  const redoRequests =
    createPendingCreateRequestRegistry<Record<string, unknown>>();
  const undoRequests =
    createPendingCreateRequestRegistry<Record<string, unknown>>();

  const runForwardBatch = async (guard?: ReturnType<typeof dispatchGuard>) => {
    const write = async (): Promise<typeof TURN_STOPPED | void> => {
      const redo = originalMaintenanceTransactionId !== null;
      const updates = updateTemplates.map((update) => {
        const baseVersion = currentVersions.get(update.id);
        if (baseVersion === undefined) {
          throw new Error(`AI tree plan OCC token is missing for ${update.id}`);
        }
        return { ...update, baseVersion };
      });
      const redoRequest = redo
        ? redoRequests.acquire("redo", "redo", (requestId) => ({
            requestId,
            projectId: ctx.projectId,
            sessionId: getRecorderSessionId(),
            surface: "in-app-agent",
            kind: plan.kind,
            updatedAt: new Date().toISOString(),
            model: ctx.model,
            traceId: ctx.traceId,
            creates,
            updates,
            redo: true,
            originalTransactionId: originalMaintenanceTransactionId,
            undoJournalId: originalUndoJournalId,
          }))
        : null;
      const payload = redoRequest?.payload ?? {
        requestId: initialRequest.payload.requestId,
        projectId: ctx.projectId,
        sessionId: getRecorderSessionId(),
        surface: "in-app-agent",
        kind: plan.kind,
        updatedAt: initialRequest.payload.updatedAt,
        model: ctx.model,
        traceId: ctx.traceId,
        creates,
        updates,
        ops: plan.ops,
        redo: false,
        originalTransactionId: null,
        undoJournalId: null,
      };
      const requestId =
        typeof payload.requestId === "string"
          ? payload.requestId
          : initialRequest.payload.requestId;
      const authorityContext = redo
        ? createCanonicalWriteContext(
            "redo",
            {
              originalTransactionId: originalMaintenanceTransactionId!,
              undoJournalId: originalUndoJournalId!,
            },
            requestId,
          )
        : createCanonicalWriteContext("ai-apply", undefined, requestId, {
            authorityRoute: "interactive-agent-command",
            provenance: {
              requestId,
              traceId: ctx.traceId ?? requestId,
            },
            ...(ctx.agentAuthorityCapability
              ? { agentAuthorityCapability: ctx.agentAuthorityCapability }
              : {}),
            ...(ctx.chatMessageId ? { chatMessageId: ctx.chatMessageId } : {}),
            ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
            ...(ctx.executionId ? { executionId: ctx.executionId } : {}),
            ...(ctx.mainOwnedProvenanceId
              ? { mainOwnedProvenanceId: ctx.mainOwnedProvenanceId }
              : {}),
          });
      Object.assign(payload, {
        eventUid: authorityContext.eventUid,
        authorityRoute: authorityContext.authorityRoute,
        caller: authorityContext.caller,
        controls: authorityContext.controls,
        provenance: authorityContext.provenance,
        ...(authorityContext.agentAuthorityCapability
          ? {
              agentAuthorityCapability:
                authorityContext.agentAuthorityCapability,
            }
          : {}),
        ...(authorityContext.chatMessageId
          ? { chatMessageId: authorityContext.chatMessageId }
          : {}),
        ...(authorityContext.toolCallId
          ? { toolCallId: authorityContext.toolCallId }
          : {}),
        ...(authorityContext.executionId
          ? { executionId: authorityContext.executionId }
          : {}),
        ...(authorityContext.mainOwnedProvenanceId
          ? { mainOwnedProvenanceId: authorityContext.mainOwnedProvenanceId }
          : {}),
        writesAuthorityProtectedField:
          authorityContext.writesAuthorityProtectedField,
      });
      if (!redo) {
        try {
          validateCurrentTree(plan, ctx, initialCommand);
        } catch (error) {
          pendingInitialTreePlanAttempts.release(initialRequest);
          throw error;
        }
      }
      let nativeResponseReceived = false;
      try {
        const rawReceipt = await invoke(
          redo ? "ai_tree_plan_apply" : initialCommand,
          { payload },
          ...(guard ? [guard] : []),
        );
        if (guard && rawReceipt === TURN_STOPPED) {
          pendingInitialTreePlanAttempts.release(initialRequest);
          return TURN_STOPPED;
        }
        nativeResponseReceived = true;
        const receipt = readNativeTreePlanReceipt(rawReceipt);
        if (!redo) {
          originalMaintenanceTransactionId = receipt.maintenanceTransactionId;
          originalUndoJournalId = receipt.undoJournalId;
          pendingInitialTreePlanAttempts.release(initialRequest);
        } else if (redoRequest) {
          redoRequests.release(redoRequest);
        }
        currentVersions = new Map(
          receipt.versions.map((entry) => [entry.id, entry.version]),
        );
      } catch (error) {
        if (!nativeResponseReceived && isDefiniteIpcFailure(error)) {
          if (redoRequest) {
            redoRequests.release(redoRequest);
          } else {
            pendingInitialTreePlanAttempts.release(initialRequest);
          }
        }
        if (
          redo &&
          rootCause(error).includes("AI_TREE_PLAN_PLACEMENT_CONFLICT:")
        ) {
          throw new TreePlacementRefused();
        }
        throw error;
      }
      await resyncTree();
    };
    return guard
      ? runOrdinaryTimelapseMutation(ctx.projectId, write, {
          didCommit: (value) => value !== TURN_STOPPED,
        })
      : runOrdinaryTimelapseMutation(ctx.projectId, write);
  };

  const runUndoBatch = async () => {
    return runOrdinaryTimelapseMutation(ctx.projectId, async () => {
      if (!originalMaintenanceTransactionId || !originalUndoJournalId) {
        throw new Error("AI tree plan Native lineage is unavailable");
      }
      const expectedVersions = [...createdIds, ...affected].map((id) => {
        const version = currentVersions.get(id);
        if (version === undefined) {
          throw new Error(`AI tree plan OCC token is missing for ${id}`);
        }
        return { id, version };
      });
      // 打った直後の本文はまだ DB に無く、Native の判定には見えない。作った node を消すと
      // 失われるので、未保存・保存中・保存失敗の仕事があれば呼ばずに断る。
      if (
        createdIds.some((id) => hasPendingOrFailedAutoSaveForEntity("tree", id))
      ) {
        throw refuseUndoForAddedContent(
          `${UNDO_CONTENT_ADDED} version conflict: unsaved edit`,
        );
      }
      const undoRequest = undoRequests.acquire("undo", "undo", (requestId) => {
        const authorityContext = createCanonicalWriteContext(
          "undo",
          {
            originalTransactionId: originalMaintenanceTransactionId!,
            undoJournalId: originalUndoJournalId!,
          },
          requestId,
        );
        return {
          requestId,
          eventUid: authorityContext.eventUid,
          projectId: ctx.projectId,
          sessionId: getRecorderSessionId(),
          updatedAt: new Date().toISOString(),
          originalTransactionId: originalMaintenanceTransactionId,
          undoJournalId: originalUndoJournalId,
          authorityRoute: authorityContext.authorityRoute,
          caller: authorityContext.caller,
          controls: authorityContext.controls,
          provenance: authorityContext.provenance,
          writesAuthorityProtectedField:
            authorityContext.writesAuthorityProtectedField,
          expectedVersions,
        };
      });
      let nativeResponseReceived = false;
      try {
        const rawReceipt = await invoke("ai_tree_plan_undo", {
          payload: undoRequest.payload,
        });
        nativeResponseReceived = true;
        const receipt = readNativeTreePlanReceipt(rawReceipt);
        undoRequests.release(undoRequest);
        currentVersions = new Map(
          receipt.versions.map((entry) => [entry.id, entry.version]),
        );
      } catch (error) {
        if (!nativeResponseReceived && isDefiniteIpcFailure(error)) {
          undoRequests.release(undoRequest);
        }
        const message = rootCause(error);
        if (message.includes("AI_TREE_PLAN_PLACEMENT_CONFLICT:")) {
          throw new TreePlacementRefused();
        }
        if (message.includes(UNDO_CONTENT_ADDED)) {
          throw refuseUndoForAddedContent(message);
        }
        throw error;
      }
      await resyncTree();
      const tab = useTabStore.getState();
      for (const id of createdIds) {
        tab.closeTab(id);
        tab.closeSecondaryTab(id);
      }
    });
  };

  // ── forward 適用 ─────────────────────────────────────────────────
  const guard = dispatchGuard(turnGuard);
  const outcome = await runForwardBatch(guard);
  if (outcome === TURN_STOPPED) throw guard!.failure();

  if (!useGlobalHistoryStore.getState().isReplaying) {
    // 作った node の付箋は削除の cascade で消えるため控える（付箋があれば Native が断る）。
    const stickies = createOwnerStickyMemory(ctx.projectId);
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label:
        plan.kind === "scaffold"
          ? i18next.t("aiTree.historyScaffold")
          : i18next.t("aiTree.historyReorganize"),
      undo: async () => {
        for (const id of createdIds) {
          await stickies.capture(id, treeStickyKeys(id));
        }
        await runTreeTopologyMutation(runUndoBatch);
      },
      redo: async () => {
        await runTreeTopologyMutation(runForwardBatch);
        for (const id of createdIds) await stickies.restore(id);
      },
    });
  }

  if (!originalUndoJournalId) {
    throw new Error("AI tree plan Native undo receipt is unavailable");
  }
  return { createdIds, movedIds, renamedIds, undoId: originalUndoJournalId };
}
