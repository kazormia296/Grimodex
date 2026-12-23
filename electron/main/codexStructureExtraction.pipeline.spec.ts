// Codex 構造抽出（`startCodexStructureExtraction`）を、実 router と実 Native addon の
// 上で 保存 → 再読込（restore）→ 承認 → 取り込み まで通す（DR-CSX-1）。
//
// 以前は TS が codex-catalog の revisionToken を version vector の digest で作り、
// Native（`source_revision.rs` の `resolve_codex_catalog`）が DB の内容の digest で
// 照合していたため、保存が必ず `NEX_READ_SET_STALE` で失敗していた。単体の試験は
// Native を mock していたので、この食い違いは実 Native の上でしか見えない。
//
// renderer の API 関数は `window.grimodex.invoke` を Main の `grim:invoke` handler に
// つないだ shim の上で動く（`d2bRendererWriters.pipeline.spec.ts` と同じ形）。
// 実 addon が要るので `vitest.electron-native.config.ts` だけが拾う。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type {
  CodexEntityIdentityReviewFlags,
  Envelope,
  NapiBackendLike,
} from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));
// 主 window の 1 枚だけ（分離した panel window は無い）として snapshot の flush を通す。
vi.mock(
  "@/features/layout/multiwindow/panelWindow",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    isPanelWindow: () => false,
    getPanelWindowHandle: async () => null,
  }),
);
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: vi.fn(() => "t-session"),
  recordChangeEvent: vi.fn(),
  acquireTimelapseReplacementFence: vi.fn(() => ({
    commit: vi.fn(),
    release: vi.fn(),
  })),
  flushStrict: vi.fn(async () => {}),
}));
// この spec は意味検索の索引化を検証しない。予約を残すと、
// 埋め込みモデルのない環境で警告が試験の出力に混ざる。
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<object>()),
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
  scheduleEventIndex: vi.fn(),
  scheduleChatIndex: vi.fn(),
}));

const ROOT = path.resolve(__dirname, "..", "..");
const ADDON = path.join(
  ROOT,
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend: NativeBackend } = require(ADDON) as {
  Backend: new (appData: string) => NapiBackendLike;
};
const backends: NapiBackendLike[] = [];
const roots: string[] = [];

afterAll(async () => {
  delete (globalThis as Record<string, unknown>).window;
  for (const backend of backends) {
    const wire = await backend.shutdownWorkspaceLifecycle!();
    expect(JSON.parse(wire).status).toBe("closed");
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type Route = (cmd: string, args?: Record<string, unknown>) => Promise<Envelope>;

async function startMain(appData: string): Promise<Route> {
  mocks.handlers.clear();
  const backend = new NativeBackend(appData);
  backends.push(backend);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const { IPC } = await import("../shared/ipcContract.js");
  const gate = await createProfileEgressGate(backend as NapiBackendLike);
  registerEventBus(backend as NapiBackendLike, undefined, gate);
  registerIpcRouter(
    backend as NapiBackendLike,
    {} as never,
    undefined,
    undefined,
    { active: false } as never,
    gate,
  );
  const handler = mocks.handlers.get(IPC.invoke) as (
    event: unknown,
    cmd: unknown,
    args: unknown,
  ) => Promise<Envelope>;
  const event = {
    sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  };
  return (cmd, args) => handler(event, cmd, args ?? {});
}

function ok<T>(envelope: Envelope): T {
  if (!envelope.ok) throw new Error(`expected ok, got: ${envelope.error}`);
  return envelope.value as T;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RendererModule = Record<string, any>;
/** 非 literal の specifier：`tsc -p electron/tsconfig.json` に renderer の木を型検査させない。 */
function renderer(specifier: string): Promise<RendererModule> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModule>;
}

type CarryoverSource = {
  latestRunId: string | null;
  truncated: boolean;
  judgments: {
    key: { surface: string; binding: unknown };
    decision: string | null;
    edits: Record<string, unknown>;
    source: { runId: string; proposalId: string; carried: boolean };
  }[];
};

/** 前の解析の判断の読み取り（引き継ぎ）を、実 IPC で呼ぶ。 */
async function readCarryoverSource(
  route: Route,
  workspacePath: string,
  projectId: string,
  folderId: string,
): Promise<CarryoverSource> {
  const { captureNarrativeExtractionWorkspaceBinding } = await renderer(
    "@/application/narrative-extraction/nativeApi",
  );
  return ok<CarryoverSource>(
    await route("narrative_extraction_codex_carryover_source", {
      payload: { projectId, folderId },
      workspaceBinding:
        await captureNarrativeExtractionWorkspaceBinding(workspacePath),
    }),
  );
}

/** 解析し直す時に渡す、登録済みの関係の一覧（画面の呼び手と同じ形）。 */
async function readExistingRelationCatalog(projectId: string) {
  const { listCodexRelations } = await renderer(
    "@/features/codex/codexRelationApi",
  );
  const { buildExistingRelationCatalog } = await renderer(
    "@/features/codex/extraction/existingRelationMatcher",
  );
  return buildExistingRelationCatalog(
    (await listCodexRelations(projectId)).map(
      (row: { directionality: string }) => ({
        ...row,
        directionality:
          row.directionality === "symmetric" ? "symmetric" : "directed",
      }),
    ),
  );
}

function installRendererBridge(route: Route): void {
  (globalThis as Record<string, unknown>).window = {
    grimodex: {
      invoke: (cmd: string, args?: Record<string, unknown>) => route(cmd, args),
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
}

describe("Codex 構造抽出：実 Native で 保存 → 再読込 → 承認 → 取り込み", () => {
  it("AI なしの抽出の提案の組を保存し、restore・承認・取り込みまで通る", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-structure-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);

    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy:
          '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const { listCodexRelations } = await renderer(
      "@/features/codex/codexRelationApi",
    );
    const { buildExistingRelationCatalog } = await renderer(
      "@/features/codex/extraction/existingRelationMatcher",
    );
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const {
      useCodexStructureExtractionStore,
      isSafeForCodexEntityBulkApprove: isBulkSafe,
    } = await renderer("@/features/codex/codexStructureExtractionStore");

    // 場面を直下に持つ folder を 1 つ選ぶ（sample の構成に依存しない）。
    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
      sortOrder: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType, sort_order AS sortOrder
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of [...nodes].sort((a, b) =>
      a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : 0,
    )) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      const list = scenesByFolder.get(node.parentId) ?? [];
      list.push(node.id);
      scenesByFolder.set(node.parentId, list);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;
    expect(sceneIds.length).toBeGreaterThan(0);

    const readCatalogRequest = async () => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries: entries.map(
          (entry: {
            id: string;
            name: string;
            aliases: string | null;
            type: string;
            version: number;
          }) => ({
            id: entry.id,
            name: entry.name,
            aliases: entry.aliases,
            type: entry.type,
            version: entry.version,
          }),
        ),
        projectTypes: await listCodexTypes(projectId),
      });
      const existingRelations = buildExistingRelationCatalog(
        (await listCodexRelations(projectId)).map(
          (row: Record<string, unknown>) => ({
            id: row.id,
            fromCodexId: row.fromCodexId,
            toCodexId: row.toCodexId,
            relationType: row.relationType,
            directionality:
              row.directionality === "symmetric" ? "symmetric" : "directed",
            label: row.label,
            inverseLabel: row.inverseLabel,
            semanticKey: row.semanticKey,
            version: row.version,
          }),
        ),
      );
      return {
        entries,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations,
      };
    };

    const startExtraction = (
      catalog: Awaited<ReturnType<typeof readCatalogRequest>>,
    ) =>
      api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalog.existingEntries,
        typeCatalog: catalog.typeCatalog,
        existingRelations: catalog.existingRelations,
      });

    // --- 材料の catalog を読んだ後に Codex が変わったら、保存の前に止まる ---
    const staleCatalog = await readCatalogRequest();
    await createCodexEntry({
      id: "csx-added-after-material",
      projectId,
      type: "character",
      name: "材料の後に足した項目",
    });
    await expect(startExtraction(staleCatalog)).rejects.toThrow(
      /NEX_READ_SET_STALE: Codex catalog changed after the extraction material was read \(entry\+csx-added-after-material\)/,
    );

    // --- 保存（実 Native へ Run・ProposalSet を書く）---
    const catalog = await readCatalogRequest();
    const live = await startExtraction(catalog);
    expect(live.proposalSetId).toBeTruthy();
    expect(live.proposals.length).toBeGreaterThan(0);
    const savedSets = await rows<{ id: string; proposals: number }>(
      `SELECT ps.id AS id, COUNT(p.id) AS proposals
         FROM narrative_proposal_sets ps
         LEFT JOIN narrative_proposals p ON p.proposal_set_id = ps.id
        WHERE ps.id = ?
        GROUP BY ps.id`,
      [live.proposalSetId],
    );
    expect(savedSets).toHaveLength(1);
    expect(savedSets[0]!.proposals).toBeGreaterThan(0);
    type Safety = Record<string, boolean>;
    const liveSafety = new Map<string, Safety>(
      live.proposals.map((proposal: { proposalId: string; safety: Safety }) => [
        proposal.proposalId,
        proposal.safety,
      ]),
    );

    // --- 再読込（store を空にして DB から restore する）---
    useCodexStructureExtractionStore.getState().clearProjection();
    const restored = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    expect(restored).not.toBeNull();
    expect(restored.runId).toBe(live.runId);
    expect(restored.proposalSetId).toBe(live.proposalSetId);
    expect(
      restored.proposals
        .map((p: { proposalId: string }) => p.proposalId)
        .sort(),
    ).toEqual(
      live.proposals.map((p: { proposalId: string }) => p.proposalId).sort(),
    );
    useCodexStructureExtractionStore.getState().setProjection(restored);

    // 一括承認の可否：live と restore で比べる。restore（`rebuildEntityFromNative`）は
    // explicitProperName を常に true にし、hasRelationDeps を渡さない（noRelationDeps
    // も常に true）。旗ごとの差と、一括承認の判定の差を数える。
    const flagDiffs: { flag: string; live: boolean; restored: boolean }[] = [];
    let bulkSafeLive = 0;
    let bulkSafeRestored = 0;
    const bulkSafeDiff: string[] = [];
    for (const proposal of restored.proposals as {
      proposalId: string;
      safety: Safety;
    }[]) {
      const before = liveSafety.get(proposal.proposalId)!;
      for (const flag of Object.keys(before)) {
        if (before[flag] !== proposal.safety[flag]) {
          flagDiffs.push({
            flag,
            live: before[flag]!,
            restored: proposal.safety[flag]!,
          });
        }
      }
      const safeLive = isBulkSafe(before) as boolean;
      const safeRestored = isBulkSafe(proposal.safety) as boolean;
      if (safeLive) bulkSafeLive += 1;
      if (safeRestored) bulkSafeRestored += 1;
      if (safeLive !== safeRestored) bulkSafeDiff.push(proposal.proposalId);
    }
    // AI なしの prepass の seed はすべて固有名で、Entity の提案に依存は無いので揃う。
    expect(flagDiffs).toEqual([]);
    expect(bulkSafeDiff).toEqual([]);
    expect(bulkSafeLive).toBeGreaterThan(0);
    expect(bulkSafeRestored).toBe(bulkSafeLive);

    // --- 承認（applicable な Entity を 1 件）---
    const target = restored.proposals.find(
      (proposal: { applicability: string; status: string }) =>
        proposal.applicability === "applicable" &&
        proposal.status === "unreviewed",
    );
    expect(target).toBeTruthy();
    await api.decideCodexStructureProposal({
      proposalId: target.proposalId,
      status: "approved",
      kind: "entity",
    });
    const decisions = await rows<{ decision: string }>(
      `SELECT decision FROM narrative_proposal_decisions WHERE proposal_id = ?`,
      [target.proposalId],
    );
    expect(decisions.map((row) => row.decision)).toContain("approved");

    // --- 取り込み（作者が manual-apply を選んだ状態）---
    const policy = ok<Record<string, unknown> & { version: number }>(
      await route("narrative_runtime_policy_get", {}),
    );
    ok(
      await route("narrative_runtime_policy_set", {
        payload: {
          expectedVersion: policy.version,
          runtimeMode: "manual-apply",
          maintenanceEnabled: policy.maintenanceEnabled,
          genericImportEnabled: policy.genericImportEnabled,
          backgroundAiEnabled: policy.backgroundAiEnabled,
        },
      }),
    );
    const entriesBefore = (await listCodexEntries(projectId)).length;
    const applied = await api.applyCodexStructureExtractionReview({
      projectId,
      entries: (await listCodexEntries(projectId)).map(
        (entry: {
          id: string;
          version: number;
          aliases: string | null;
          type: string;
        }) => ({
          id: entry.id,
          version: entry.version,
          aliases: entry.aliases,
          type: entry.type,
        }),
      ),
    });
    const after = await listCodexEntries(projectId);
    const binding = target.proposal.payload.binding as { kind: string };
    if (binding.kind === "create-new") {
      expect(after.length).toBe(entriesBefore + 1);
      expect(
        after.some(
          (entry: { name: string }) => entry.name === target.displayTitle,
        ),
      ).toBe(true);
    }
    const commits = await rows<{ status: string }>(
      `SELECT c.status AS status
         FROM narrative_apply_commits c
        WHERE c.proposal_set_id = ?`,
      [live.proposalSetId],
    );
    expect(applied).toBe(1);
    expect(commits.map((row) => row.status)).toEqual(["applied"]);

    // --- 記録：固有名でない seed では、live と restore で一括承認の判定が分かれる ---
    // live は seed.form（proper-name か）で explicitProperName を決めるが、restore は
    // 常に true にする。直すかは別に判断する（DR-CSX-1 の「残すこと」）。直したら
    // この期待を「揃う」に反転する。
    const source = (
      live.proposals as {
        proposalId: string;
        displayTitle: string;
        safety: Safety;
        evidence: { method: string; blocked: boolean }[];
        proposal: {
          payload: { typeResolution: { status: string; typeRef?: string } };
        };
      }[]
    ).find(
      (proposal) =>
        proposal.proposalId !== target.proposalId &&
        isBulkSafe(proposal.safety) &&
        proposal.evidence.some((row) => row.method === "exact" && !row.blocked),
    )!;
    expect(source).toBeTruthy();
    const aliasCatalog = await readCatalogRequest();
    const aliasLive = await api.startCodexStructureExtraction({
      projectId,
      folderId,
      sceneIds,
      authority: captureMutationAuthority(projectId, getCurrentProjectId),
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      useAi: false,
      existingEntries: aliasCatalog.existingEntries,
      typeCatalog: aliasCatalog.typeCatalog,
      existingRelations: aliasCatalog.existingRelations,
      heuristicSeeds: [
        {
          surface: source.displayTitle,
          form: "alias",
          coarseClass: "unknown",
          typeRef: source.proposal.payload.typeResolution.typeRef,
          evidence: source.evidence,
        },
      ],
    });
    const aliasLiveProposal = aliasLive.proposals[0];
    expect(aliasLiveProposal.safety.explicitProperName).toBe(false);
    expect(isBulkSafe(aliasLiveProposal.safety)).toBe(false);
    useCodexStructureExtractionStore.getState().clearProjection();
    const aliasRestored = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    expect(aliasRestored.runId).toBe(aliasLive.runId);
    const aliasRestoredProposal = aliasRestored.proposals.find(
      (proposal: { proposalId: string }) =>
        proposal.proposalId === aliasLiveProposal.proposalId,
    );
    expect(aliasRestoredProposal.safety.explicitProperName).toBe(true);
    expect(isBulkSafe(aliasRestoredProposal.safety)).toBe(true);

    // --- 解析の後に本文が変わると承認は拒まれ、画面はその拒否を見分ける ---
    // 画面の判定（codexStructureSaveFailure）は Native の文面に依るので、実機の文で固定する。
    const { isCodexStructureSourceStale } = await renderer(
      "@/features/codex/codexStructureSaveFailure",
    );
    // 画面と同じに、読み直した review を store に置く。
    useCodexStructureExtractionStore.getState().setProjection(aliasRestored);
    const approvalRefusal = async () => {
      try {
        await api.decideCodexStructureProposal({
          proposalId: aliasRestoredProposal.proposalId,
          status: "approved",
          kind: "entity",
        });
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error("expected the approval to be refused");
    };
    // Codex の項目を足す（無関係な項目でも、作品全体の Codex の印が変わる）。
    await createCodexEntry({
      id: "csx-added-before-approval",
      projectId,
      type: "character",
      name: "承認の前に足した項目",
    });
    const changed = await approvalRefusal();
    expect(changed).toContain("NEX_READ_SET_STALE:");
    expect(isCodexStructureSourceStale(changed)).toBe(true);
    // 解析した場面を消す。
    const { deleteNode } = await renderer("@/features/tree/api");
    await deleteNode(sceneIds[0]);
    const removed = await approvalRefusal();
    expect(removed).toContain("NEX_SOURCE_MISSING:");
    expect(isCodexStructureSourceStale(removed)).toBe(true);
  });

  // 訂正の規則（ERM PR 3、DR-M3-41）：Native は申告を解き直し、版の根拠の場面・
  // 保存名簿・payload の形を照合する。Native を mock した単体の試験では形の食い違いが
  // 見えないので、実 Native で適用まで通す。
  it.each([
    {
      name: "訂正の規則で結んだ版を実 Native が受け付け、復元と一致する",
      exclude: false,
    },
    {
      name: "別人の規則で完全一致を除外し、実 Native に適用履歴を残す",
      exclude: true,
    },
  ])("$name", async ({ exclude }) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-rule-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const {
      createIdentityCorrectionRule,
      supersedeIdentityCorrectionRule,
      retireIdentityCorrectionRule,
    } = await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;

    const extract = async () => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };

    type Proposal = {
      proposalId: string;
      revisionId: string;
      displayTitle: string;
      applicability: string;
      evidence: { method: string; blocked: boolean }[];
      proposal: {
        payload: { binding: { kind: string; entityRef?: string } };
      };
    };
    const first = await extract();
    const target = (first.proposals as Proposal[]).find(
      (proposal) =>
        proposal.proposal.payload.binding.kind === "create-new" &&
        proposal.evidence.some((row) => row.method === "exact" && !row.blocked),
    )!;
    expect(target).toBeTruthy();

    await createCodexEntry({
      id: "csx-rule-target",
      projectId,
      type: "character",
      name: exclude ? target.displayTitle : "規則の結び先（架空）",
    });
    if (exclude) {
      const beforeRule = await extract();
      const beforeBinding = (beforeRule.proposals as Proposal[]).find(
        (proposal) => proposal.displayTitle === target.displayTitle,
      )!.proposal.payload.binding;
      expect(beforeBinding.kind).toBe("bind-existing");
      expect(
        api.resolveCodexEntitySourceKey(
          beforeBinding.entityRef,
          beforeRule.catalog,
        ),
      ).toBe("csx-rule-target");

      const exclusion = await createIdentityCorrectionRule(projectId, {
        kind: "cannot-link-surface",
        scopeKind: "any",
        surfaceText: target.displayTitle,
        entryId: "csx-rule-target",
      });
      const afterRule = await extract();
      const proposal = (afterRule.proposals as Proposal[]).find(
        (row) => row.displayTitle === target.displayTitle,
      )!;
      expect(proposal.proposal.payload.binding.kind).toBe("create-new");
      expect(proposal).toMatchObject({ identityRuleExclusionApplied: true });
      const history = await rows(
        `SELECT outcome, reason_code AS reasonCode, output_proposal_revision_id AS outputRevisionId
           FROM identity_correction_applications
          WHERE input_proposal_revision_id = ? AND rule_revision_id = ?`,
        [proposal.revisionId, exclusion.id],
      );
      expect(history).toEqual([
        {
          outcome: "unchanged",
          reasonCode: "surface-entry-excluded",
          outputRevisionId: null,
        },
      ]);
      useCodexStructureExtractionStore.getState().clearProjection();
      const reopened = await api.getCodexStructureExtractionReview(
        afterRule.runId,
        {
          projectId,
          workspacePath: workspace.path,
          openRevision: workspace.openRevision,
          folderId,
        },
        { forceNative: true },
      );
      expect(
        (reopened.proposals as Proposal[]).find(
          (row) => row.proposalId === proposal.proposalId,
        ),
      ).toMatchObject({
        identityRuleExcluded: false,
        identityRuleExclusionApplied: true,
      });
      return;
    }
    const ruleFields = {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: target.displayTitle,
      entryId: "csx-rule-target",
    };
    const rule = await createIdentityCorrectionRule(projectId, ruleFields);

    const live = await extract();
    const corrected = (live.proposals as Proposal[]).find(
      (proposal) => proposal.displayTitle === target.displayTitle,
    )!;
    const binding = corrected.proposal.payload.binding;
    expect(binding.kind).toBe("bind-existing");
    expect(
      api.resolveCodexEntitySourceKey(binding.entityRef, live.catalog),
    ).toBe("csx-rule-target");

    const tasks = await rows<{ output: string | null }>(
      `SELECT output_json AS output FROM narrative_extraction_tasks WHERE run_id = ?`,
      [live.runId],
    );
    const counts = tasks
      .map((task) => JSON.parse(task.output ?? "null")?.correctionRules)
      .find(Boolean);
    expect(counts).toMatchObject({ applied: 1, stale: 0, failed: 0 });

    useCodexStructureExtractionStore.getState().clearProjection();
    const restored = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    expect(restored.runId).toBe(live.runId);
    const restoredCorrected = (restored.proposals as Proposal[]).find(
      (proposal) => proposal.proposalId === corrected.proposalId,
    )!;
    expect(restoredCorrected.revisionId).toBe(corrected.revisionId);
    expect(restoredCorrected.proposal.payload).toEqual(
      corrected.proposal.payload,
    );
    expect(restoredCorrected.applicability).toBe(corrected.applicability);

    // 抽出の時に規則が当たった提案も引き継ぎの読み取りに出る。鍵の結び先は、作者の直しの前に
    // 規則の版があればその版のもの（判断は同じ中身にだけ写す）。規則の版の差は直しに数えない。
    useCodexStructureExtractionStore.getState().setProjection(restored);
    await api.reviseCodexStructureProposal({
      proposalId: corrected.proposalId,
      patch: { summary: "規則の後に作者が足した要約（架空）" },
    });
    await api.decideCodexStructureProposal({
      proposalId: corrected.proposalId,
      status: "rejected",
    });
    const afterRule = await readCarryoverSource(
      route,
      workspace.path,
      projectId,
      folderId,
    );
    expect(
      afterRule.judgments.find(
        (j) => j.source.proposalId === corrected.proposalId,
      ),
    ).toMatchObject({
      key: {
        surface: target.displayTitle,
        binding: { kind: "bind-existing", entryId: "csx-rule-target" },
      },
      decision: "rejected",
      edits: { summary: "規則の後に作者が足した要約（架空）" },
    });
    expect(
      Object.keys(
        afterRule.judgments.find(
          (j) => j.source.proposalId === corrected.proposalId,
        )!.edits,
      ),
    ).toEqual(["summary"]);

    // 置き換えと撤回も同じ書き込み契約で、実 IPC（main の束縛）を通る。
    const next = await supersedeIdentityCorrectionRule(
      projectId,
      rule.id,
      ruleFields,
    );
    await retireIdentityCorrectionRule(projectId, next.id);
    const afterRetire = await extract();
    const afterRetireProposal = (
      afterRetire.proposals as (Proposal & { status: string })[]
    ).find((proposal) => proposal.displayTitle === target.displayTitle)!;
    expect(afterRetireProposal.proposal.payload.binding.kind).toBe(
      "create-new",
    );
    // 規則の結び先に下した却下は、結び先の違う「新規作成」の提案には写らない。
    expect(afterRetireProposal.status).toBe("unreviewed");
  });

  // 確認画面の「次からも覚える」（M3、DR-M3-48）：規則を作る（置き換える）→当て直す→開いたままの
  // 確認画面を Native から読み直す、の往復を実 Native で通す。画面の試験は API を mock するので、
  // 当て直しの後の版が確認画面の store に差し替わることはここで確かめる。
  it("覚える（作る・置き換える）→当て直し→開いたままの確認画面の読み直しを、実 Native で往復する", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-remember-rule-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const {
      createIdentityCorrectionRule,
      supersedeIdentityCorrectionRule,
      reapplyIdentityCorrectionRule,
    } = await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;

    const extract = async () => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };

    type Proposal = {
      proposalId: string;
      revisionId: string;
      displayTitle: string;
      applicability: string;
      evidence: { method: string; blocked: boolean }[];
      proposal: {
        payload: { binding: { kind: string; entityRef?: string } };
      };
    };
    // 結び先の項目は、解析の前に作る（当て直しは解析時の名簿にある項目にしか結べない）。
    for (const [id, name] of [
      ["csx-remember-a", "覚える観測先 A（架空）"],
      ["csx-remember-b", "覚える観測先 B（架空）"],
    ] as const) {
      await createCodexEntry({ id, projectId, type: "character", name });
    }
    const first = await extract();
    // 確認画面が開いている状態（解析の結果を画面の store に載せる）。
    useCodexStructureExtractionStore.getState().setProjection(first);
    const target = (first.proposals as Proposal[]).find(
      (proposal) =>
        proposal.proposal.payload.binding.kind === "create-new" &&
        proposal.evidence.some((row) => row.method === "exact" && !row.blocked),
    )!;
    expect(target).toBeTruthy();
    const surface = target.displayTitle;
    const boundTo = () => {
      const projection =
        useCodexStructureExtractionStore.getState().projection!;
      const row = (projection.proposals as Proposal[]).find(
        (proposal) => proposal.proposalId === target.proposalId,
      )!;
      return {
        revisionId: row.revisionId,
        entry: api.resolveCodexEntitySourceKey(
          row.proposal.payload.binding.entityRef,
          projection.catalog,
        ),
        kind: row.proposal.payload.binding.kind,
      };
    };
    const beforeRevision = boundTo();
    expect(beforeRevision.kind).toBe("create-new");

    // ① 覚える：規則を作る→その版の ID で当て直す→確認画面を読み直す。
    const learned = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: "csx-remember-a",
    });
    const learnedReapply = await reapplyIdentityCorrectionRule(
      projectId,
      learned.id,
    );
    expect(learnedReapply.counts.bound).toBeGreaterThan(0);
    // 当て直しの直後は、開いたままの確認画面は古い版のまま。
    expect(boundTo().revisionId).toBe(beforeRevision.revisionId);
    await api.refreshCodexStructureReviewAfterRuleReapply();
    const afterLearn = boundTo();
    expect(afterLearn.kind).toBe("bind-existing");
    expect(afterLearn.entry).toBe("csx-remember-a");
    expect(afterLearn.revisionId).not.toBe(beforeRevision.revisionId);
    // 画面は閉じられていない（同じ run のまま）。
    expect(useCodexStructureExtractionStore.getState().projection?.runId).toBe(
      first.runId,
    );

    // ② 置き換えて覚える：別の項目へ置き換え→当て直し→読み直し。
    const replaced = await supersedeIdentityCorrectionRule(
      projectId,
      learned.id,
      {
        kind: "must-link-surface",
        scopeKind: "any",
        surfaceText: surface,
        entryId: "csx-remember-b",
      },
    );
    const replacedReapply = await reapplyIdentityCorrectionRule(
      projectId,
      replaced.id,
    );
    expect(replacedReapply.counts.bound).toBeGreaterThan(0);
    await api.refreshCodexStructureReviewAfterRuleReapply();
    const afterReplace = boundTo();
    expect(afterReplace.entry).toBe("csx-remember-b");
    expect(afterReplace.revisionId).not.toBe(afterLearn.revisionId);

    // ③ 同じ版をもう一度当て直しても結果は変わらない（「もう一度反映する」の再実行）。
    const again = await reapplyIdentityCorrectionRule(projectId, replaced.id);
    expect(again.counts.bound).toBe(0);
    await api.refreshCodexStructureReviewAfterRuleReapply();
    expect(boundTo().revisionId).toBe(afterReplace.revisionId);

    // 確認画面が開いていなければ、読み直しは何もしない。
    useCodexStructureExtractionStore.getState().clearProjection();
    await api.refreshCodexStructureReviewAfterRuleReapply();
    expect(useCodexStructureExtractionStore.getState().projection).toBeNull();
  });

  it("規則で結んだ提案の結び先を選び直す（この提案だけ・覚えた規則も直す）を、実 Native で往復する", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-rebind-rule-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const {
      createIdentityCorrectionRule,
      supersedeIdentityCorrectionRule,
      reapplyIdentityCorrectionRule,
    } = await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;

    const extract = async () => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };

    type Proposal = {
      proposalId: string;
      revisionId: string;
      displayTitle: string;
      applicability: string;
      evidence: { method: string; blocked: boolean }[];
      proposal: {
        payload: { binding: { kind: string; entityRef?: string } };
      };
    };
    // 結び先の項目は、解析の前に作る（当て直しは解析時の名簿にある項目にしか結べない）。
    for (const [id, name] of [
      ["csx-remember-a", "覚える観測先 A（架空）"],
      ["csx-remember-b", "覚える観測先 B（架空）"],
    ] as const) {
      await createCodexEntry({ id, projectId, type: "character", name });
    }
    // 結び先の項目は、解析の前に作る（当て直しは解析時の名簿にある項目にしか結べない）。
    for (const [id, name] of [
      ["csx-rebind-a", "選び直し観測先 A（架空）"],
      ["csx-rebind-b", "選び直し観測先 B（架空）"],
    ] as const) {
      await createCodexEntry({ id, projectId, type: "character", name });
    }
    const first = await extract();
    const target = (first.proposals as Proposal[]).find(
      (proposal) =>
        proposal.proposal.payload.binding.kind === "create-new" &&
        proposal.evidence.some((row) => row.method === "exact" && !row.blocked),
    )!;
    expect(target).toBeTruthy();
    const surface = target.displayTitle;
    const rule = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: "csx-rebind-a",
    });

    type Row = Proposal & {
      status: string;
      learnedRuleBound?: boolean;
      learnedRuleChanged?: boolean;
    };
    const find = (
      result: { proposals: unknown; catalog: unknown },
      title = surface,
    ) => {
      const row = (result.proposals as Row[]).find(
        (proposal) => proposal.displayTitle === title,
      )!;
      return {
        row,
        entry: api.resolveCodexEntitySourceKey(
          row.proposal.payload.binding.entityRef,
          result.catalog,
        ),
        bound: row.learnedRuleBound === true,
        status: row.status,
        changed: row.learnedRuleChanged === true,
      };
    };

    // ① 規則で結んだ提案には、解析した直後から「規則で結んだ」の印が付く。
    const live = await extract();
    const ruled = find(live);
    expect(ruled.entry).toBe("csx-rebind-a");
    expect(ruled.bound).toBe(true);
    const proposalId = ruled.row.proposalId;
    const entityRefOf = (entryId: string) =>
      live.catalog.entities.find(
        (entity: { sourceKey: string }) => entity.sourceKey === entryId,
      )!.ref as string;

    // ② この提案だけ：作者の版を足す。規則の印は外れ、承認前に戻り、Native も同じ結び先で復元する。
    useCodexStructureExtractionStore.getState().setProjection(live);
    await api.rebindCodexStructureProposal({
      proposalId,
      entityRef: entityRefOf("csx-rebind-b"),
    });
    const inSession = find(
      useCodexStructureExtractionStore.getState().projection!,
    );
    expect(inSession.entry).toBe("csx-rebind-b");
    expect(inSession.bound).toBe(false);
    expect(inSession.status).toBe("unreviewed");
    useCodexStructureExtractionStore.getState().clearProjection();
    const restored = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    const afterRebind = find(restored);
    expect(afterRebind.entry).toBe("csx-rebind-b");
    expect(afterRebind.bound).toBe(false);
    expect(afterRebind.changed).toBe(false);
    // store に反映した版の ID は、Native に記録された新しい版の ID と同じ（元の版のままでない）。
    expect(inSession.row.revisionId).not.toBe(ruled.row.revisionId);
    expect(afterRebind.row.revisionId).toBe(inSession.row.revisionId);

    // ③ 承認して解析し直すと、規則の結び先（A）に戻り、承認は写らない（選んでいない結び先が
    //    承認済みにならない）。
    useCodexStructureExtractionStore.getState().setProjection(restored);
    await api.decideCodexStructureProposal({
      proposalId,
      status: "approved",
    });
    const again = await extract();
    const reanalyzed = find(again);
    expect(reanalyzed.entry).toBe("csx-rebind-a");
    expect(reanalyzed.status).toBe("unreviewed");
    expect(reanalyzed.bound).toBe(true);

    // ④ 覚えた規則も直す：人の版は足さず、規則を B へ置き換えて当て直す。同じ提案が B に結び直り、
    //    規則で結んだ印は残る。
    const replaced = await supersedeIdentityCorrectionRule(projectId, rule.id, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: "csx-rebind-b",
    });
    const result = await reapplyIdentityCorrectionRule(projectId, replaced.id);
    expect(result.counts.bound).toBeGreaterThan(0);
    useCodexStructureExtractionStore.getState().setProjection(again);
    await api.refreshCodexStructureReviewAfterRuleReapply();
    const afterRule = find(
      useCodexStructureExtractionStore.getState().projection!,
    );
    expect(afterRule.entry).toBe("csx-rebind-b");
    expect(afterRule.bound).toBe(true);
    expect(afterRule.changed).toBe(false);

    // ⑤ この場面だけ例外（根拠の場面が 1 つの提案）：その場面の例外の規則を作って当て直すと、
    //    すぐ例外の結び先（A）に結び直る（規則で結んだ印は残る）。
    const sceneId = (afterRule.row.evidence as { sceneId?: string }[]).find(
      (row) => row.sceneId,
    )!.sceneId!;
    const exception = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "exact",
      scopeSceneId: sceneId,
      surfaceText: surface,
      entryId: "csx-rebind-a",
    });
    const exceptionResult = await reapplyIdentityCorrectionRule(
      projectId,
      exception.id,
    );
    expect(exceptionResult.counts.bound).toBeGreaterThan(0);
    await api.refreshCodexStructureReviewAfterRuleReapply();
    const afterException = find(
      useCodexStructureExtractionStore.getState().projection!,
    );
    expect(afterException.entry).toBe("csx-rebind-a");
    expect(afterException.bound).toBe(true);
  });

  async function extractAndApplyFatherRelation() {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-father-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const { path: workspacePath, projectId } = ok<{
      path: string;
      projectId: string;
    }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: workspacePath }));
    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const openRevision = 1;
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision });
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { createNode } = await renderer("@/features/tree/api");
    const { createCodexEntry, listCodexEntries } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore: store } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );
    const folderId = "csx-father-folder";
    const sceneId = "csx-father-scene";
    await createNode({
      id: folderId,
      projectId,
      nodeType: "folder",
      title: "試験用",
      sortOrder: "zz-father",
    });
    await createNode({
      id: sceneId,
      projectId,
      parentId: folderId,
      nodeType: "scene",
      title: "二人",
      sortOrder: "zz-father",
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            // UniDic が「ベルカ」を固有名詞として拾うよう、同じ文に敬称付きの用例も置く。
            content: [
              {
                type: "text",
                text: "ベルカはライカの父だとベルカさんが言った。",
              },
            ],
          },
        ],
      }),
    });
    const codexEntries = [
      { id: "csx-laika", type: "character", name: "ライカ", summary: "" },
      { id: "csx-belka", type: "character", name: "ベルカ", summary: "" },
    ];
    for (const entry of codexEntries) {
      await createCodexEntry({ projectId, ...entry });
    }
    const extract = async () => {
      const catalogs = api.buildCodexStructureCatalogs({
        entries: await listCodexEntries(projectId),
        projectTypes: await listCodexTypes(projectId),
      });
      store.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        workspacePath,
        openRevision,
        folderId,
        sceneIds: [sceneId],
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: await readExistingRelationCatalog(projectId),
      });
    };
    const review = await extract();
    expect(review.relationProposals).toMatchObject([
      { evidence: [{ quote: "ベルカはライカの父", sceneId }] },
    ]);
    store.getState().setProjection(review);
    const entries = await listCodexEntries(projectId);
    for (const { proposalId } of review.proposals) {
      await api.decideCodexStructureProposal({
        proposalId,
        status: "approved",
        kind: "entity",
        entries,
      });
    }
    await api.decideCodexStructureProposal({
      proposalId: review.relationProposals[0].proposalId,
      status: "approved",
      kind: "relation",
    });
    const policy = ok<Record<string, unknown> & { version: number }>(
      await route("narrative_runtime_policy_get", {}),
    );
    ok(
      await route("narrative_runtime_policy_set", {
        payload: {
          expectedVersion: policy.version,
          runtimeMode: "manual-apply",
          maintenanceEnabled: policy.maintenanceEnabled,
          genericImportEnabled: policy.genericImportEnabled,
          backgroundAiEnabled: policy.backgroundAiEnabled,
        },
      }),
    );
    await api.applyCodexStructureExtractionReview({ projectId, entries });
    return { projectId, sceneId, codexEntries, extract };
  }

  it("抽出して取り込んだ父の関係を AI への文でもベルカはライカの父と読む", async () => {
    const { projectId, sceneId, codexEntries } =
      await extractAndApplyFatherRelation();
    const { listCodexRelations } = await renderer(
      "@/features/codex/codexRelationApi",
    );
    const { collectIntraContextRelations } = await renderer(
      "@/features/codex/relationExpansion",
    );
    const { buildSystemPrompt } = await renderer(
      "@/features/chat/contextBuilder",
    );
    const { prompt } = buildSystemPrompt({
      scene: { id: sceneId, title: "二人", content: "" },
      codexEntries,
      intraContextRelations: collectIntraContextRelations(
        codexEntries.map(({ id }) => id),
        await listCodexRelations(projectId),
        codexEntries,
      ),
    });
    expect(prompt).toMatch(/^ *関係: ベルカはライカの父$/m);
    expect(prompt).not.toContain("ライカはベルカの父");
  });

  it("父の関係を取り込んで同じ本文を解析し直すと登録済みになる", async () => {
    const { extract } = await extractAndApplyFatherRelation();
    const review = await extract();
    expect(review.relationProposals).toMatchObject([
      { applicability: "already-satisfied" },
    ]);
  });

  it("この提案だけ結び直すと適用不要の関係が実 Native で改版され未確認に戻る", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-reopen-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const { path: workspacePath, projectId } = ok<{
      path: string;
      projectId: string;
    }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: workspacePath }));
    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const openRevision = 1;
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision });
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { createCodexEntry, listCodexEntries } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const { createCodexRelation } = await renderer(
      "@/features/codex/codexRelationApi",
    );
    const { createIdentityCorrectionRule } = await renderer(
      "@/features/codex/identityCorrectionApi",
    );
    const { createNode } = await renderer("@/features/tree/api");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore: store } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );
    const {
      narrativeExtractionGetRunReviewBundle,
      narrativeExtractionAppendHumanDecision,
    } = await renderer("@/application/narrative-extraction/nativeApi");

    const folderId = "csx-reopen-folder";
    const sceneId = "csx-reopen-scene";
    const fromId = "csx-reopen-from";
    const toId = "csx-reopen-to";
    const alternateId = "csx-reopen-alternate";
    const fromSurface = "小鳥遊";
    const toSurface = "月岡";
    await createNode({
      id: folderId,
      projectId,
      nodeType: "folder",
      title: "試験用",
      sortOrder: "zz-reopen",
    });
    await createNode({
      id: sceneId,
      projectId,
      parentId: folderId,
      nodeType: "scene",
      title: "渡し船の二人",
      sortOrder: "zz-reopen",
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: `${fromSurface}と${toSurface}は友人だ。` },
            ],
          },
        ],
      }),
    });
    for (const [id, name, surface] of [
      [fromId, `${fromSurface} 星箔`, fromSurface],
      [toId, `${toSurface} 霧環`, toSurface],
      [alternateId, "架月 夜汐", null],
    ] as const) {
      await createCodexEntry({
        id,
        projectId,
        type: "character",
        name,
        aliases: surface ? JSON.stringify([surface]) : null,
      });
    }
    await createCodexRelation({
      projectId,
      fromCodexId: fromId,
      toCodexId: toId,
      relationType: "friend",
      directionality: "symmetric",
      label: "友人",
    });
    await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: fromSurface,
      entryId: fromId,
    });

    const catalogs = api.buildCodexStructureCatalogs({
      entries: await listCodexEntries(projectId),
      projectTypes: await listCodexTypes(projectId),
    });
    store.getState().clearProjection();
    const live = await api.startCodexStructureExtraction({
      projectId,
      workspacePath,
      openRevision,
      folderId,
      sceneIds: [sceneId],
      authority: captureMutationAuthority(projectId, getCurrentProjectId),
      useAi: false,
      existingEntries: catalogs.existingCatalog,
      typeCatalog: catalogs.typeCatalog,
      existingRelations: await readExistingRelationCatalog(projectId),
    });
    expect(live.relationProposals).toHaveLength(1);
    const [relation] = live.relationProposals;
    const run = { projectId, runId: live.runId };
    const readRelation = async () => {
      const { proposals } = await narrativeExtractionGetRunReviewBundle(run);
      return proposals.find(
        (row: { proposalId: string }) => row.proposalId === relation.proposalId,
      );
    };
    const before = await readRelation();
    expect(before).toMatchObject({
      currentRevisionId: expect.any(String),
      status: "deferred",
      latestDecision: {
        revisionId: relation.revisionId,
        decision: "deferred",
        decisionJson: { reason: "already-satisfied" },
      },
    });
    const oldRevisionId = before.currentRevisionId;
    expect(oldRevisionId).toBe(relation.revisionId);

    const endpoint = live.proposals.find(
      (row: { displayTitle: string }) => row.displayTitle === fromSurface,
    );
    expect(endpoint).toMatchObject({ learnedRuleBound: true });
    const alternate = live.catalog.entities.find(
      (entry: { sourceKey: string }) => entry.sourceKey === alternateId,
    );
    store.getState().setProjection(live);
    await api.rebindCodexStructureProposal({
      proposalId: endpoint.proposalId,
      entityRef: alternate.ref,
    });

    const after = await readRelation();
    expect(after).toMatchObject({
      currentRevisionId: expect.any(String),
      status: "unreviewed",
    });
    expect(after.currentRevisionId).not.toBe(oldRevisionId);
    // latestDecision は提案全体での最新なので、旧版の自動判断が残る。
    expect(after.latestDecision).toEqual(before.latestDecision);
    expect(store.getState().projection?.relationProposals).toContainEqual(
      expect.objectContaining({
        proposalId: relation.proposalId,
        revisionId: after.currentRevisionId,
        status: "unreviewed",
      }),
    );

    await expect(
      narrativeExtractionAppendHumanDecision({
        ...run,
        proposalId: relation.proposalId,
        revisionId: oldRevisionId,
        decision: "rejected",
      }),
    ).rejects.toThrow(/NEX_PROPOSAL_REVISION_MISMATCH/);
  });

  it.each([
    {
      label: "複数場面の例外：全体規則を維持",
      retire: false,
      alreadyBound: false,
    },
    {
      label: "複数場面の例外：全体規則を撤回",
      retire: true,
      alreadyBound: false,
    },
    {
      label: "複数場面の例外：同じ結び先だった全体規則を撤回",
      retire: true,
      alreadyBound: true,
    },
  ])("$label", async ({ retire, alreadyBound }) => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-rebind-scene-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const {
      createIdentityCorrectionRule,
      retireIdentityCorrectionRule,
      reapplyIdentityCorrectionRule,
    } = await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;

    const extract = async () => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };

    type Proposal = {
      proposalId: string;
      revisionId: string;
      displayTitle: string;
      applicability: string;
      evidence: { method: string; blocked: boolean }[];
      proposal: {
        payload: { binding: { kind: string; entityRef?: string } };
      };
    };
    for (const [id, name] of [
      ["csx-rebind-a", "選び直し観測先 A（架空）"],
      ["csx-rebind-b", "選び直し観測先 B（架空）"],
    ] as const) {
      await createCodexEntry({ id, projectId, type: "character", name });
    }
    type Row = Omit<Proposal, "evidence"> & {
      status: string;
      learnedRuleBound?: boolean;
      learnedRuleChanged?: boolean;
      carriedOver?: boolean;
      applicability: string;
      safety: Record<string, boolean>;
      evidence: { sceneId?: string }[];
    };
    const scenesOf = (row: Row) =>
      [
        ...new Set(row.evidence.map((e) => e.sceneId).filter(Boolean)),
      ] as string[];
    const first = await extract();
    // サンプル作品で、2 場面以上に根拠がある提案。
    const target = (first.proposals as Row[]).find(
      (proposal) =>
        scenesOf(proposal).length >= 2 &&
        (!alreadyBound ||
          proposal.proposal.payload.binding.kind === "bind-existing"),
    )!;
    expect(target).toBeTruthy();
    const surface = target.displayTitle;
    const entryOf = (row: Row, catalog: unknown) =>
      api.resolveCodexEntitySourceKey(
        row.proposal.payload.binding.entityRef,
        catalog,
      );
    const view = (result: { proposals: unknown; catalog: unknown }) =>
      (result.proposals as Row[])
        .filter((proposal) => proposal.displayTitle === surface)
        .map((proposal) => ({
          entry: entryOf(proposal, result.catalog),
          binding: proposal.proposal.payload.binding.kind,
          scenes: scenesOf(proposal),
          bound: proposal.learnedRuleBound === true,
        }));
    const entryA = alreadyBound
      ? entryOf(target, first.catalog)
      : "csx-rebind-a";
    const globalRule = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: entryA,
    });
    const live = await extract();
    const [ruled] = view(live);
    expect(view(live)).toHaveLength(1);
    expect(ruled!.entry).toBe(entryA);
    expect(ruled!.bound).toBe(true);

    // 例外の規則だけを作り、当て直しは呼ばない。確認待ちの提案は、Native から読み直しても同じ結び先のまま。
    const sceneId = scenesOf(target)[1]!;
    await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "exact",
      scopeSceneId: sceneId,
      surfaceText: surface,
      entryId: "csx-rebind-b",
    });
    const store = () => useCodexStructureExtractionStore.getState();
    const reopen = async () => {
      store().clearProjection();
      return api.restoreCodexStructureExtractionReview({
        projectId,
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        folderId,
      });
    };
    const restored = await reopen();
    expect(view(restored)).toEqual(view(live));

    if (retire) {
      const before = (restored.proposals as Row[]).find(
        (row) => row.displayTitle === surface,
      )!;
      const retired = await retireIdentityCorrectionRule(
        projectId,
        globalRule.id,
      );
      const { counts } = await reapplyIdentityCorrectionRule(
        projectId,
        retired.id,
      );
      expect(counts).toMatchObject({ bound: 0, restored: 0 });
      expect(counts.sceneSplit).toBeGreaterThan(0);
      const reopened = await reopen();
      expect(reopened.runId).toBe(live.runId);
      const blocked = (reopened.proposals as Row[]).find(
        (row) => row.proposalId === before.proposalId,
      )!;
      expect(blocked).toMatchObject({
        revisionId: before.revisionId,
        status: "unreviewed",
        applicability: "applicable",
        learnedRuleChanged: true,
        proposal: { payload: { binding: before.proposal.payload.binding } },
      });
      store().setProjection({ ...reopened, proposals: [blocked] });
      await expect(
        api.decideCodexStructureProposal({
          proposalId: blocked.proposalId,
          status: "approved",
          kind: "entity",
        }),
      ).rejects.toThrow("覚えた規則が変わっています。もう一度解析してください");
      // 一括承認の安全の条件はすべて満たした形にして、対象から外す理由を止めだけにする。
      const safety = Object.fromEntries(
        Object.keys(blocked.safety).map((key) => [
          key,
          key !== "identityRuleExclusionApplied",
        ]),
      );
      store().setProjection({
        ...reopened,
        proposals: [{ ...blocked, safety }],
      });
      await expect(
        api.bulkApproveSafeCodexStructureProposals(),
      ).resolves.toMatchObject({
        approvedCreateNew: 0,
        approvedBindExisting: 0,
        failed: [],
        excluded: [],
      });

      store().setProjection(reopened);
      for (const status of ["rejected", "held"] as const) {
        await api.decideCodexStructureProposal({
          proposalId: blocked.proposalId,
          status,
          kind: "entity",
        });
        const decided = await reopen();
        expect(
          (decided.proposals as Row[]).find(
            (row) => row.proposalId === blocked.proposalId,
          ),
        ).toMatchObject({
          revisionId: before.revisionId,
          status,
          learnedRuleChanged: true,
        });
        store().setProjection(decided);
      }
      await expect(
        api.decideCodexStructureProposal({
          proposalId: blocked.proposalId,
          status: "approved",
          kind: "entity",
        }),
      ).rejects.toThrow("覚えた規則が変わっています。もう一度解析してください");
    }

    // 次の解析では、その場面だけ例外の結び先に分かれる。
    const analyzed = await extract();
    const next = view(analyzed);
    expect(next).toHaveLength(2);
    expect(next.find((row) => row.scenes.includes(sceneId))).toMatchObject({
      entry: "csx-rebind-b",
      scenes: [sceneId],
      bound: true,
    });
    expect(next.find((row) => !row.scenes.includes(sceneId))).toMatchObject({
      entry: retire ? entryOf(target, first.catalog) : entryA,
      binding: retire ? target.proposal.payload.binding.kind : "bind-existing",
      bound: !retire,
    });
    if (retire) {
      expect(
        next.find((row) => !row.scenes.includes(sceneId))?.scenes.sort(),
      ).toEqual(
        scenesOf(target)
          .filter((id) => id !== sceneId)
          .sort(),
      );
      for (const review of [analyzed, await reopen()]) {
        expect(review.runId).toBe(analyzed.runId);
        const proposals = (review.proposals as Row[]).filter(
          (row) => row.displayTitle === surface,
        );
        expect(proposals).toHaveLength(2);
        // 解析し直した提案は止まらない（前の判断は今の引き継ぎの決まりのとおりに写る）。
        for (const row of proposals) {
          expect(row.learnedRuleChanged).not.toBe(true);
        }
      }
    }
  });

  it("場面ごとに結び先が分かれる提案を実 Native で保存・復元・承認・取り込む", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-scene-rules-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const { createIdentityCorrectionRule } = await renderer(
      "@/features/codex/identityCorrectionApi",
    );
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;
    expect(sceneIds.length).toBeGreaterThanOrEqual(2);
    const entryA = await createCodexEntry({
      id: "csx-scene-rule-a",
      projectId,
      type: "character",
      name: "規則の結び先A（架空）",
    });
    const entryB = await createCodexEntry({
      id: "csx-scene-rule-b",
      projectId,
      type: "character",
      name: "規則の結び先B（架空）",
    });
    const extract = async () => {
      const current = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries: current,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };
    // 規則が無い解析で、2 場面以上に根拠がある表記を選ぶ。
    const first = await extract();
    const target = (
      first.proposals as {
        displayTitle: string;
        evidence: { sceneId?: string }[];
      }[]
    ).find(
      (proposal) =>
        proposal.evidence.every((row) => row.sceneId) &&
        new Set(proposal.evidence.map((row) => row.sceneId)).size >= 2,
    )!;
    expect(
      target,
      JSON.stringify(
        (first.proposals as { evidence: { sceneId?: string }[] }[]).map(
          (proposal) => proposal.evidence.map((row) => row.sceneId ?? null),
        ),
      ),
    ).toBeTruthy();
    const surface = target.displayTitle;
    const sceneB = target.evidence[0]!.sceneId!;
    const ruleA = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: entryA.id,
    });
    const ruleB = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "exact",
      scopeSceneId: sceneB,
      surfaceText: surface,
      entryId: entryB.id,
    });

    const live = await extract();
    type Proposal = {
      proposalId: string;
      revisionId: string;
      displayTitle: string;
      applicability: string;
      evidence: { sceneId?: string }[];
      proposal: { payload: { binding: { kind: string; entityRef?: string } } };
    };
    const proposals = (live.proposals as Proposal[]).filter(
      (proposal) => proposal.displayTitle === surface,
    );
    expect(proposals).toHaveLength(2);
    const onlySceneB = (proposal: Proposal) =>
      proposal.evidence.every(({ sceneId }) => sceneId === sceneB);
    const proposalB = proposals.find(onlySceneB)!;
    const proposalA = proposals.find((proposal) => !onlySceneB(proposal))!;
    expect(proposalA.evidence.length).toBeGreaterThan(0);
    expect(proposalA.evidence.some(({ sceneId }) => sceneId === sceneB)).toBe(
      false,
    );
    expect(proposalA.proposal.payload.binding.kind).toBe("bind-existing");
    expect(proposalB.proposal.payload.binding.kind).toBe("bind-existing");
    expect(
      api.resolveCodexEntitySourceKey(
        proposalA.proposal.payload.binding.entityRef,
        live.catalog,
      ),
    ).toBe(entryA.id);
    expect(
      api.resolveCodexEntitySourceKey(
        proposalB.proposal.payload.binding.entityRef,
        live.catalog,
      ),
    ).toBe(entryB.id);

    const tasks = await rows<{ output: string | null }>(
      `SELECT output_json AS output FROM narrative_extraction_tasks WHERE run_id = ?`,
      [live.runId],
    );
    const correctionRules = tasks
      .map((task) => JSON.parse(task.output ?? "null")?.correctionRules)
      .find(Boolean);
    expect(correctionRules).toMatchObject({ applied: 2, stale: 0, failed: 0 });
    const applications = await rows<{
      ruleRevisionId: string;
      outputRevisionId: string | null;
    }>(
      `SELECT rule_revision_id AS ruleRevisionId,
              output_proposal_revision_id AS outputRevisionId
         FROM identity_correction_applications
        WHERE output_proposal_revision_id IN (?, ?)`,
      [proposalA.revisionId, proposalB.revisionId],
    );
    expect(applications).toEqual(
      expect.arrayContaining([
        { ruleRevisionId: ruleA.id, outputRevisionId: proposalA.revisionId },
        { ruleRevisionId: ruleB.id, outputRevisionId: proposalB.revisionId },
      ]),
    );

    useCodexStructureExtractionStore.getState().clearProjection();
    const restored = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    expect(restored.runId).toBe(live.runId);
    for (const proposal of proposals) {
      const restoredProposal = (restored.proposals as Proposal[]).find(
        ({ proposalId }) => proposalId === proposal.proposalId,
      )!;
      expect(restoredProposal).toMatchObject({
        revisionId: proposal.revisionId,
        displayTitle: proposal.displayTitle,
        applicability: proposal.applicability,
        proposal: proposal.proposal,
      });
      // 復元した根拠は欄の形が少し違うので、根拠の ID と場面で比べる。
      const located = (row: Proposal) =>
        (row.evidence as { anchorId?: string; sceneId?: string }[]).map(
          ({ anchorId, sceneId }) => [anchorId, sceneId],
        );
      expect(located(restoredProposal)).toEqual(located(proposal));
    }

    useCodexStructureExtractionStore.getState().setProjection(restored);
    await api.decideCodexStructureProposal({
      proposalId: proposalA.proposalId,
      status: "approved",
      kind: "entity",
    });
    await api.decideCodexStructureProposal({
      proposalId: proposalB.proposalId,
      status: "approved",
      kind: "entity",
    });
    const policy = ok<Record<string, unknown> & { version: number }>(
      await route("narrative_runtime_policy_get", {}),
    );
    ok(
      await route("narrative_runtime_policy_set", {
        payload: {
          expectedVersion: policy.version,
          runtimeMode: "manual-apply",
          maintenanceEnabled: policy.maintenanceEnabled,
          genericImportEnabled: policy.genericImportEnabled,
          backgroundAiEnabled: policy.backgroundAiEnabled,
        },
      }),
    );
    const applied = await api.applyCodexStructureExtractionReview({
      projectId,
      entries: (await listCodexEntries(projectId)).map(
        (entry: {
          id: string;
          version: number;
          aliases: string | null;
          type: string;
        }) => ({
          id: entry.id,
          version: entry.version,
          aliases: entry.aliases,
          type: entry.type,
        }),
      ),
    });
    expect(applied).toBe(2);
    expect(
      (await listCodexEntries(projectId)).map(
        (entry: { id: string }) => entry.id,
      ),
    ).toEqual(expect.arrayContaining([entryA.id, entryB.id]));
  });

  it("覚えた規則が食い違う表記の提案は、解析した直後も開き直しても印が付き、規則を撤回すると消える", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-rule-conflict-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const { createIdentityCorrectionRule, retireIdentityCorrectionRule } =
      await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;
    const entryA = await createCodexEntry({
      id: "csx-rule-conflict-a",
      projectId,
      type: "character",
      name: "規則の結び先C（架空）",
    });
    const entryB = await createCodexEntry({
      id: "csx-rule-conflict-b",
      projectId,
      type: "character",
      name: "規則の結び先D（架空）",
    });
    type Proposal = {
      proposalId: string;
      displayTitle: string;
      learnedRuleConflict?: boolean;
      evidence: { sceneId?: string }[];
    };
    const extract = async () => {
      const current = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries: current,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };
    const reopen = async () => {
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.restoreCodexStructureExtractionReview({
        projectId,
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        folderId,
      });
    };
    const flagged = (review: { proposals: unknown }, surface: string) =>
      (review.proposals as Proposal[])
        .filter((proposal) => proposal.displayTitle === surface)
        .map((proposal) => proposal.learnedRuleConflict === true);

    // 規則が無い解析で、根拠の場面がそろっている表記を選ぶ。
    const first = await extract();
    const target = (first.proposals as Proposal[]).find(
      (proposal) =>
        proposal.evidence.length > 0 &&
        proposal.evidence.every((row) => row.sceneId),
    )!;
    expect(target).toBeTruthy();
    const surface = target.displayTitle;
    expect(flagged(first, surface)).toEqual([false]);

    // 同じ表記に、違う項目を指す規則が 2 つ当たる。
    await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: entryA.id,
    });
    const ruleB = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: entryB.id,
    });
    const live = await extract();
    expect(flagged(live, surface)).toEqual([true]);
    // ほかの表記には付かない。
    expect(
      (live.proposals as Proposal[]).filter(
        (proposal) =>
          proposal.displayTitle !== surface &&
          proposal.learnedRuleConflict === true,
      ),
    ).toEqual([]);
    expect(flagged(await reopen(), surface)).toEqual([true]);

    // 規則を 1 つ撤回すると、開き直しの読み直しでは食い違いが無くなり、印が消える。
    await retireIdentityCorrectionRule(projectId, ruleB.id);
    expect(flagged(await reopen(), surface)).toEqual([false]);

    // 決めた後の提案は読み直さず、印も付けない。
    await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId: entryB.id,
    });
    const again = await reopen();
    expect(flagged(again, surface)).toEqual([true]);
    useCodexStructureExtractionStore.getState().setProjection(again);
    const decided = (again.proposals as Proposal[]).find(
      (proposal) => proposal.displayTitle === surface,
    )!;
    await api.decideCodexStructureProposal({
      proposalId: decided.proposalId,
      status: "rejected",
      kind: "entity",
    });
    expect(flagged(await reopen(), surface)).toEqual([false]);
  });

  async function collectRuleRetirementOutcome(
    includeProjectRule: boolean,
    createNewSurface: boolean,
    withRelation = false,
    aliasRelation?: "existing" | "create-new",
  ): Promise<Record<string, unknown>> {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-rule-reapply-scenes-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const {
      createIdentityCorrectionRule,
      retireIdentityCorrectionRule,
      reapplyIdentityCorrectionRule,
    } = await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );
    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL
        ORDER BY sort_order, id`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;
    const sceneLabels = new Map(
      sceneIds.map((sceneId, index) => [sceneId, `scene-${index + 1}`]),
    );
    const extract = async (includeExistingRelations = false) => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: includeExistingRelations
          ? await readExistingRelationCatalog(projectId)
          : [],
      });
    };

    type Candidate = {
      proposalId: string;
      displayTitle: string;
      evidence: { sceneId?: string }[];
      proposal: {
        payload: {
          narrativeEntityId: string;
          binding: { kind: string; entityRef?: string };
        };
      };
    };
    // 規則が無い解析で、2 場面以上に根拠がある表記を選ぶ。サンプル作品の
    // 「新規作成」は 1 場面だけなので、その場面の本文を別の場面へ写して作る。
    let first = await extract();
    if (aliasRelation) {
      const entries = await listCodexEntries(projectId);
      const subjectEntry = entries.find(
        ({ id }: { id: string }) => id === "sample-codex-toma",
      )!;
      const subjectAliases = (
        typeof subjectEntry.aliases === "string"
          ? JSON.parse(subjectEntry.aliases)
          : subjectEntry.aliases
      ) as string[];
      const subjectSurfaces = [
        subjectAliases.find((surface) => subjectEntry.name.startsWith(surface)),
        subjectAliases.find(
          (surface) =>
            surface !== subjectEntry.name &&
            subjectEntry.name.endsWith(surface),
        ),
      ];
      expect(subjectSurfaces.every(Boolean)).toBe(true);
      const counterpart =
        aliasRelation === "existing"
          ? (first.proposals as Candidate[]).find(
              (proposal) =>
                proposal.proposal.payload.binding.kind === "bind-existing" &&
                api.resolveCodexEntitySourceKey(
                  proposal.proposal.payload.binding.entityRef,
                  first.catalog,
                ) !== subjectEntry.id,
            )!
          : (first.proposals as Candidate[]).find(
              (proposal) =>
                proposal.proposal.payload.binding.kind === "unresolved",
            )!;
      const counterpartSurface = (counterpart as Candidate).displayTitle;
      const { BUILTIN_CODEX_RELATION_VOCABULARY } = await renderer(
        "@/features/codex/extraction/relationVocabulary",
      );
      const friend = BUILTIN_CODEX_RELATION_VOCABULARY.find(
        ({ ref }: { ref: string }) => ref === "builtin:friend",
      )!;
      const relationSceneIds = [
        `csx-alias-relation-${aliasRelation}-1`,
        `csx-alias-relation-${aliasRelation}-2`,
      ];
      const { createNode } = await renderer("@/features/tree/api");
      for (const [index, sceneId] of relationSceneIds.entries()) {
        await createNode({
          id: sceneId,
          projectId,
          parentId: folderId,
          nodeType: "scene",
          title: sceneId,
          sortOrder: `zz-alias-${index}`,
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [
                  {
                    type: "text",
                    text: `${subjectSurfaces[index]}と${counterpartSurface}は${friend.forwardLabel}だ。`,
                  },
                ],
              },
            ],
          }),
        });
        sceneIds.push(sceneId);
      }
      const extracted = await extract();
      useCodexStructureExtractionStore.getState().setProjection(extracted);
      const candidates = extracted.proposals as Candidate[];
      const aliasProposals = candidates.filter((proposal) =>
        subjectSurfaces.includes(proposal.displayTitle),
      );
      expect(aliasProposals).toHaveLength(2);
      const subjectTargets = aliasProposals.map((proposal) =>
        proposal.proposal.payload.binding.kind === "bind-existing"
          ? api.resolveCodexEntitySourceKey(
              proposal.proposal.payload.binding.entityRef,
              extracted.catalog,
            )
          : null,
      );
      expect(subjectTargets).toEqual([subjectEntry.id, subjectEntry.id]);
      const counterpartProposal = candidates.find(
        (proposal) => proposal.displayTitle === counterpartSurface,
      );
      if (aliasRelation === "create-new") {
        await api.resolveCodexStructureBinding({
          proposalId: counterpartProposal!.proposalId,
          resolution: { kind: "create-new" },
        });
      }
      const counterpartRow = useCodexStructureExtractionStore
        .getState()
        .projection!.proposals.find(
          ({ proposalId }: { proposalId: string }) =>
            proposalId === counterpartProposal!.proposalId,
        )!;
      expect([
        counterpartRow.proposal.payload.binding.kind,
        counterpartRow.applicability,
      ]).toEqual([
        aliasRelation === "create-new" ? "create-new" : "bind-existing",
        "applicable",
      ]);
      const relationCandidates = (
        extracted.relationProposals as {
          proposalId: string;
          status: string;
          displayTitle: string;
          evidence: { sceneId?: string }[];
          proposal: {
            payload: { subjectEntityId: string; objectEntityId: string };
          };
        }[]
      )
        .filter((proposal) =>
          proposal.evidence.some(({ sceneId }) =>
            relationSceneIds.includes(sceneId ?? ""),
          ),
        )
        .sort((a, b) => a.proposalId.localeCompare(b.proposalId));
      expect(relationCandidates).toHaveLength(2);
      const relationEndpointIds = new Set(
        relationCandidates.flatMap(({ proposal }) => [
          proposal.payload.subjectEntityId,
          proposal.payload.objectEntityId,
        ]),
      );
      const endpointProposals = candidates.filter((proposal) =>
        relationEndpointIds.has(proposal.proposal.payload.narrativeEntityId),
      );
      expect(endpointProposals).toHaveLength(3);
      // 2 本の関係は、どちらも同じ相手の提案を端点に持つ。
      for (const { proposal } of relationCandidates) {
        expect([
          proposal.payload.subjectEntityId,
          proposal.payload.objectEntityId,
        ]).toContain(counterpartRow.proposal.payload.narrativeEntityId);
      }
      const entryInputs = entries.map(
        (entry: {
          id: string;
          version: number;
          aliases: string | null;
          type: string;
        }) => ({
          id: entry.id,
          version: entry.version,
          aliases: entry.aliases,
          type: entry.type,
        }),
      );
      const approvalResults: Record<string, unknown>[] = [];
      const recordDecision = async (
        proposal: { proposalId: string; displayTitle: string },
        kind: "entity" | "relation",
      ) => {
        try {
          await api.decideCodexStructureProposal({
            proposalId: proposal.proposalId,
            status: "approved",
            kind,
            ...(kind === "entity" ? { entries: entryInputs } : {}),
          });
          const projection =
            useCodexStructureExtractionStore.getState().projection;
          const updated =
            kind === "entity"
              ? projection?.proposals.find(
                  ({ proposalId }: { proposalId: string }) =>
                    proposalId === proposal.proposalId,
                )
              : projection?.relationProposals.find(
                  ({ proposalId }: { proposalId: string }) =>
                    proposalId === proposal.proposalId,
                );
          approvalResults.push({ kind, result: updated?.status ?? "accepted" });
        } catch (error) {
          approvalResults.push({
            kind,
            result: error instanceof Error ? error.message : String(error),
          });
        }
      };
      for (const proposal of endpointProposals) {
        await recordDecision(proposal, "entity");
      }
      for (const proposal of relationCandidates) {
        await recordDecision(proposal, "relation");
      }
      const policy = ok<Record<string, unknown> & { version: number }>(
        await route("narrative_runtime_policy_get", {}),
      );
      ok(
        await route("narrative_runtime_policy_set", {
          payload: {
            expectedVersion: policy.version,
            runtimeMode: "manual-apply",
            maintenanceEnabled: policy.maintenanceEnabled,
            genericImportEnabled: policy.genericImportEnabled,
            backgroundAiEnabled: policy.backgroundAiEnabled,
          },
        }),
      );
      const before = {
        relations: (
          await rows<{ n: number }>(
            "SELECT COUNT(*) AS n FROM codex_relations WHERE project_id = ?",
            [projectId],
          )
        )[0]!.n,
        entries: entries.length,
      };
      const count = await api.applyCodexStructureExtractionReview({
        projectId,
        entries: entryInputs,
      });
      const after = {
        relations: (
          await rows<{ n: number }>(
            "SELECT COUNT(*) AS n FROM codex_relations WHERE project_id = ?",
            [projectId],
          )
        )[0]!.n,
        entries: (await listCodexEntries(projectId)).length,
      };
      return {
        aliasRelation,
        subjectTargets,
        counterpartBinding: counterpartRow.proposal.payload.binding.kind,
        approvals: approvalResults,
        relatedProposalCount: relationCandidates.length,
        apply: { ok: true, count },
        entriesAdded: after.entries - before.entries,
        relationsAdded: after.relations - before.relations,
      };
    }
    const multiScene = (proposal: Candidate) =>
      new Set(proposal.evidence.map(({ sceneId }) => sceneId)).size >= 2;
    let target: Candidate;
    if (createNewSurface) {
      const source = (first.proposals as Candidate[]).find(
        (proposal) => proposal.proposal.payload.binding.kind === "create-new",
      )!;
      const sourceScene = source.evidence[0]!.sceneId!;
      const [row] = await rows<{ content: string }>(
        "SELECT content FROM tree_nodes WHERE id = ?",
        [sourceScene],
      );
      const { createNode } = await renderer("@/features/tree/api");
      await createNode({
        id: "csx-reapply-copy-scene",
        projectId,
        parentId: folderId,
        nodeType: "scene",
        title: "写しの場面",
        sortOrder: "zz",
        content: row!.content,
      });
      sceneIds.push("csx-reapply-copy-scene");
      sceneLabels.set("csx-reapply-copy-scene", "scene-copy");
      first = await extract();
      target = (first.proposals as Candidate[]).find(
        (proposal) => proposal.displayTitle === source.displayTitle,
      )!;
      expect(target.proposal.payload.binding.kind).toBe("create-new");
      expect(multiScene(target)).toBe(true);
    } else {
      target = (first.proposals as Candidate[]).find(
        (proposal) =>
          proposal.proposal.payload.binding.kind === "bind-existing" &&
          multiScene(proposal),
      )!;
    }
    expect(target).toBeTruthy();
    const surface = target.displayTitle;
    if (withRelation) {
      const other = (first.proposals as Candidate[]).find(
        (proposal) =>
          proposal.displayTitle !== surface &&
          proposal.proposal.payload.binding.kind === "bind-existing",
      )!;
      const { createNode } = await renderer("@/features/tree/api");
      for (const [index, id] of ["csx-rel-1", "csx-rel-2"].entries()) {
        await createNode({
          id,
          projectId,
          parentId: folderId,
          nodeType: "scene",
          title: `関係の場面 ${index + 1}`,
          sortOrder: `zz${index}`,
          content: JSON.stringify({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [
                  {
                    type: "text",
                    text: `${surface}と${other.displayTitle}は友人だ。`,
                  },
                ],
              },
            ],
          }),
        });
        sceneIds.push(id);
        sceneLabels.set(id, `rel-${index + 1}`);
      }
      first = await extract();
      target = (first.proposals as Candidate[]).find(
        (proposal) => proposal.displayTitle === surface,
      )!;
    }
    const bindingWithoutRules = target?.proposal.payload.binding.kind ?? null;
    const sceneB = withRelation
      ? "csx-rel-2"
      : target.evidence.find(({ sceneId }) => sceneId)!.sceneId!;
    const entryA = await createCodexEntry({
      id: "csx-reapply-target-a",
      projectId,
      type: "character",
      name: "撤回観測先 A",
    });
    const entryB = await createCodexEntry({
      id: "csx-reapply-target-b",
      projectId,
      type: "character",
      name: "撤回観測先 B",
    });
    const projectRule = includeProjectRule
      ? await createIdentityCorrectionRule(projectId, {
          kind: "must-link-surface",
          scopeKind: "any",
          surfaceText: surface,
          entryId: entryA.id,
        })
      : null;
    const sceneRule = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "exact",
      scopeSceneId: sceneB,
      surfaceText: surface,
      entryId: entryB.id,
    });
    const split = await extract();
    const splitProposals = (
      split.proposals as {
        displayTitle: string;
        evidence: { sceneId?: string }[];
        proposal: {
          payload: { binding: { kind: string; entityRef?: string } };
        };
      }[]
    ).filter((proposal) => proposal.displayTitle === surface);
    expect(splitProposals).toHaveLength(2);
    const splitAtSceneB = splitProposals.find(
      (proposal) =>
        proposal.evidence.length > 0 &&
        proposal.evidence.every(({ sceneId }) => sceneId === sceneB),
    )!;
    expect(
      api.resolveCodexEntitySourceKey(
        splitAtSceneB.proposal.payload.binding.entityRef,
        split.catalog,
      ),
    ).toBe(entryB.id);
    for (const proposal of splitProposals.filter(
      (item) => item !== splitAtSceneB,
    )) {
      expect(proposal.evidence.some(({ sceneId }) => sceneId === sceneB)).toBe(
        false,
      );
      if (projectRule) {
        expect(
          api.resolveCodexEntitySourceKey(
            proposal.proposal.payload.binding.entityRef,
            split.catalog,
          ),
        ).toBe(entryA.id);
      } else {
        expect(proposal.proposal.payload.binding.kind).toBe(
          bindingWithoutRules,
        );
      }
    }

    const retiredRule = await retireIdentityCorrectionRule(
      projectId,
      sceneRule.id,
    );
    const reapply = await reapplyIdentityCorrectionRule(
      projectId,
      retiredRule.id,
    );
    // 撤回が確認待ちに届いたこと（戻したか、残る規則へ結び直した）。
    expect(reapply.counts.restored + reapply.counts.bound).toBeGreaterThan(0);
    useCodexStructureExtractionStore.getState().clearProjection();
    const restored = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    const targetProposals = (
      restored.proposals as {
        proposalId: string;
        revisionId: string | null;
        displayTitle: string;
        status: string;
        learnedRuleChanged?: boolean;
        proposal: {
          payload: {
            narrativeEntityId: string;
            binding: { kind: string; entityRef?: string };
          };
        };
        evidence: { sceneId?: string }[];
      }[]
    ).filter((proposal) => proposal.displayTitle === surface);
    const labelForTarget = (entityId: string | undefined) => {
      if (!entityId) return null;
      if (entityId === entryA.id) return "A";
      if (entityId === entryB.id) return "B";
      return "existing";
    };
    const targetDetails = targetProposals.map((proposal) => {
      const binding = proposal.proposal.payload.binding;
      const sourceKey =
        binding.kind === "bind-existing"
          ? api.resolveCodexEntitySourceKey(binding.entityRef, restored.catalog)
          : undefined;
      return {
        proposalId: proposal.proposalId,
        binding: binding.kind,
        target: labelForTarget(sourceKey),
        status: proposal.status,
        learnedRuleChanged: proposal.learnedRuleChanged === true,
        evidenceScenes: [
          ...new Set(
            proposal.evidence.map(
              ({ sceneId }) => sceneLabels.get(sceneId ?? "") ?? "other-scene",
            ),
          ),
        ],
      };
    });

    useCodexStructureExtractionStore.getState().setProjection(restored);
    const entryInputs = (await listCodexEntries(projectId)).map(
      (entry: {
        id: string;
        version: number;
        aliases: string | null;
        type: string;
      }) => ({
        id: entry.id,
        version: entry.version,
        aliases: entry.aliases,
        type: entry.type,
      }),
    );
    const approvalResults: Record<string, unknown>[] = [];
    const recordDecision = async (
      proposal: { proposalId: string; displayTitle: string; status: string },
      kind: "entity" | "relation",
    ) => {
      try {
        await api.decideCodexStructureProposal({
          proposalId: proposal.proposalId,
          status: "approved",
          kind,
          ...(kind === "entity" ? { entries: entryInputs } : {}),
        });
        const projection =
          useCodexStructureExtractionStore.getState().projection;
        const updated =
          kind === "entity"
            ? projection?.proposals.find(
                ({ proposalId }: { proposalId: string }) =>
                  proposalId === proposal.proposalId,
              )
            : projection?.relationProposals.find(
                ({ proposalId }: { proposalId: string }) =>
                  proposalId === proposal.proposalId,
              );
        approvalResults.push({
          kind,
          proposalId: proposal.proposalId,
          result: updated?.status ?? "accepted",
        });
      } catch (error) {
        approvalResults.push({
          kind,
          proposalId: proposal.proposalId,
          result: error instanceof Error ? error.message : String(error),
        });
      }
    };
    for (const proposal of targetProposals) {
      await recordDecision(proposal, "entity");
    }
    const targetEntityIds = new Set(
      targetProposals.map(({ proposal }) => proposal.payload.narrativeEntityId),
    );
    const related = (
      restored.relationProposals as {
        proposalId: string;
        displayTitle: string;
        status: string;
        proposal: {
          payload: { subjectEntityId: string; objectEntityId: string };
        };
      }[]
    ).filter(({ proposal }) =>
      [proposal.payload.subjectEntityId, proposal.payload.objectEntityId].some(
        (entityId) => targetEntityIds.has(entityId),
      ),
    );
    const relatedEntityIds = new Set(
      related.flatMap(({ proposal }) => [
        proposal.payload.subjectEntityId,
        proposal.payload.objectEntityId,
      ]),
    );
    const entityById = new Map(
      (
        restored.proposals as {
          proposalId: string;
          displayTitle: string;
          status: string;
          proposal: { payload: { narrativeEntityId: string } };
        }[]
      ).map((proposal) => [
        proposal.proposal.payload.narrativeEntityId,
        proposal,
      ]),
    );
    for (const entityId of relatedEntityIds) {
      if (targetEntityIds.has(entityId)) continue;
      const counterpart = entityById.get(entityId);
      if (counterpart) await recordDecision(counterpart, "entity");
    }
    for (const proposal of related) await recordDecision(proposal, "relation");

    const policy = ok<Record<string, unknown> & { version: number }>(
      await route("narrative_runtime_policy_get", {}),
    );
    ok(
      await route("narrative_runtime_policy_set", {
        payload: {
          expectedVersion: policy.version,
          runtimeMode: "manual-apply",
          maintenanceEnabled: policy.maintenanceEnabled,
          genericImportEnabled: policy.genericImportEnabled,
          backgroundAiEnabled: policy.backgroundAiEnabled,
        },
      }),
    );
    const writtenCounts = async () => ({
      relations: (
        await rows<{ n: number }>(
          "SELECT COUNT(*) AS n FROM codex_relations WHERE project_id = ?",
          [projectId],
        )
      )[0]!.n,
      entries: (await listCodexEntries(projectId)).length,
    });
    const beforeApply = await writtenCounts();
    let applyResult: Record<string, unknown>;
    try {
      const count = await api.applyCodexStructureExtractionReview({
        projectId,
        entries: entryInputs,
      });
      applyResult = { ok: true, count };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      applyResult = { ok: false, code: message.match(/^NEX_[A-Z0-9_]+/)?.[0] };
    }
    const afterApply = await writtenCounts();
    const sameNameCount = (await listCodexEntries(projectId)).filter(
      (entry: { name: string }) => entry.name === surface,
    ).length;
    // 同じ本文をもう一度解析すると、その表記の提案は何件になるか。
    const again = await extract(withRelation);
    const proposalsAfterReextract = (again.proposals as Candidate[]).filter(
      (proposal) => proposal.displayTitle === surface,
    ).length;
    return {
      bindingWithoutRules,
      proposalsAfterReextract,
      proposals: [...targetDetails].sort((a, b) =>
        a.evidenceScenes.join().localeCompare(b.evidenceScenes.join()),
      ),
      approvals: approvalResults,
      relatedProposalCount: related.length,
      apply: applyResult,
      entriesAdded: afterApply.entries - beforeApply.entries,
      relationsAdded: afterApply.relations - beforeApply.relations,
      sameNameEntryCount: sameNameCount,
    };
  }

  it("場面の規則を撤回して当て直すと、同じ項目への提案が 2 件並び両方取り込める", async () => {
    const outcome = await collectRuleRetirementOutcome(false, false);
    expect(outcome).toMatchObject({
      bindingWithoutRules: "bind-existing",
      proposals: [
        {
          binding: "bind-existing",
          target: "existing",
          status: "unreviewed",
          evidenceScenes: ["scene-1"],
          learnedRuleChanged: false,
        },
        {
          binding: "bind-existing",
          target: "existing",
          status: "unreviewed",
          evidenceScenes: ["scene-2", "scene-3"],
          learnedRuleChanged: false,
        },
      ],
      approvals: [
        { kind: "entity", result: "approved" },
        { kind: "entity", result: "approved" },
      ],
      relatedProposalCount: 0,
      apply: { ok: true, count: 2 },
      entriesAdded: 0,
      relationsAdded: 0,
      sameNameEntryCount: 0,
      proposalsAfterReextract: 1,
    });
  });

  it("場面の規則を撤回して当て直すと新規作成が 2 件並び、戻した方だけ承認できず、同じ名前の項目は 1 つになる", async () => {
    const outcome = await collectRuleRetirementOutcome(false, true);
    expect(outcome).toMatchObject({
      bindingWithoutRules: "create-new",
      proposals: [
        {
          binding: "create-new",
          target: null,
          status: "unreviewed",
          evidenceScenes: ["scene-2"],
          learnedRuleChanged: true,
        },
        {
          binding: "create-new",
          target: null,
          status: "unreviewed",
          evidenceScenes: ["scene-copy"],
          learnedRuleChanged: false,
        },
      ],
      relatedProposalCount: 0,
      apply: { ok: true, count: 1 },
      entriesAdded: 1,
      relationsAdded: 0,
      sameNameEntryCount: 1,
      proposalsAfterReextract: 1,
    });
    // 印が付いた提案だけ承認が拒まれ、もう片方は承認できる。
    const proposals = outcome.proposals as {
      proposalId: string;
      learnedRuleChanged: boolean;
    }[];
    const approvals = new Map(
      (outcome.approvals as { proposalId: string; result: string }[]).map(
        (approval) => [approval.proposalId, approval.result],
      ),
    );
    expect(
      proposals.map((proposal) => [
        proposal.learnedRuleChanged,
        approvals.get(proposal.proposalId),
      ]),
    ).toEqual([
      [
        true,
        expect.stringContaining(
          "覚えた規則が変わっています。もう一度解析してください",
        ),
      ],
      [false, "approved"],
    ]);
  });

  it("全体の規則を残して場面の規則を撤回すると、規則の項目への提案が 2 件並ぶ", async () => {
    const outcome = await collectRuleRetirementOutcome(true, false);
    expect(outcome).toMatchObject({
      bindingWithoutRules: "bind-existing",
      proposals: [
        {
          binding: "bind-existing",
          target: "A",
          status: "unreviewed",
          evidenceScenes: ["scene-1"],
          learnedRuleChanged: false,
        },
        {
          binding: "bind-existing",
          target: "A",
          status: "unreviewed",
          evidenceScenes: ["scene-2", "scene-3"],
          learnedRuleChanged: false,
        },
      ],
      approvals: [
        { kind: "entity", result: "approved" },
        { kind: "entity", result: "approved" },
      ],
      relatedProposalCount: 0,
      apply: { ok: true, count: 2 },
      entriesAdded: 0,
      relationsAdded: 0,
      sameNameEntryCount: 0,
      proposalsAfterReextract: 1,
    });
  });

  it("撤回で同じ項目に 2 件並んだ提案の同じ関係は 1 件だけ承認でき、取り込みが成功する", async () => {
    const outcome = await collectRuleRetirementOutcome(true, false, true);
    expect(outcome).toMatchObject({
      bindingWithoutRules: "bind-existing",
      proposals: [
        {
          binding: "bind-existing",
          target: "A",
          status: "unreviewed",
          evidenceScenes: ["rel-2"],
          learnedRuleChanged: false,
        },
        {
          binding: "bind-existing",
          target: "A",
          status: "unreviewed",
          evidenceScenes: ["scene-1", "scene-2", "scene-3", "rel-1"],
          learnedRuleChanged: false,
        },
      ],
      approvals: [
        { kind: "entity", result: "approved" },
        { kind: "entity", result: "approved" },
        { kind: "entity", result: "approved" },
        { kind: "relation", result: "approved" },
        {
          kind: "relation",
          result: expect.stringContaining("同じ内容の関係を承認済みです"),
        },
      ],
      relatedProposalCount: 2,
      apply: { ok: true },
      entriesAdded: 0,
      relationsAdded: 1,
      sameNameEntryCount: 0,
      proposalsAfterReextract: 1,
    });
  });

  it("規則や分割がなくても同じ項目の名字と名前から同じ関係を重複承認できない", async () => {
    const outcome = await collectRuleRetirementOutcome(
      false,
      false,
      false,
      "existing",
    );
    expect(outcome).toMatchObject({
      aliasRelation: "existing",
      subjectTargets: ["sample-codex-toma", "sample-codex-toma"],
      counterpartBinding: "bind-existing",
      relatedProposalCount: 2,
      apply: { ok: true },
      entriesAdded: 0,
      relationsAdded: 1,
    });
    expect(outcome.approvals).toEqual([
      { kind: "entity", result: "approved" },
      { kind: "entity", result: "approved" },
      { kind: "entity", result: "approved" },
      { kind: "relation", result: "approved" },
      {
        kind: "relation",
        result: expect.stringContaining("同じ内容の関係を承認済みです"),
      },
    ]);
  });

  it("同じ create-new endpoint を共有する別名の関係も 1 件だけ取り込む", async () => {
    const outcome = await collectRuleRetirementOutcome(
      false,
      false,
      false,
      "create-new",
    );
    expect(outcome).toMatchObject({
      aliasRelation: "create-new",
      subjectTargets: ["sample-codex-toma", "sample-codex-toma"],
      counterpartBinding: "create-new",
      relatedProposalCount: 2,
      apply: { ok: true },
      entriesAdded: 1,
      relationsAdded: 1,
    });
    expect(outcome.approvals).toEqual([
      { kind: "entity", result: "approved" },
      { kind: "entity", result: "approved" },
      { kind: "entity", result: "approved" },
      { kind: "relation", result: "approved" },
      {
        kind: "relation",
        result: expect.stringContaining("同じ内容の関係を承認済みです"),
      },
    ]);
  });

  it("確認待ちの提案に、後から保存した規則を当て直し、撤回で戻る", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-reapply-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries } = await renderer("@/features/codex/api");
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const {
      createIdentityCorrectionRule,
      retireIdentityCorrectionRule,
      reapplyIdentityCorrectionRule,
    } = await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );
    const nodes = ok<{
      rows: { id: string; parentId: string | null; nodeType: string }[];
    }>(
      await route("db_execute", {
        sql: `SELECT id, parent_id AS parentId, node_type AS nodeType
                FROM tree_nodes
               WHERE project_id = ? AND archived_at IS NULL`,
        params: [projectId],
        method: "all",
      }),
    ).rows;
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;
    const entries = await listCodexEntries(projectId);
    const catalogs = api.buildCodexStructureCatalogs({
      entries,
      projectTypes: await listCodexTypes(projectId),
    });
    useCodexStructureExtractionStore.getState().clearProjection();
    const live = await api.startCodexStructureExtraction({
      projectId,
      folderId,
      sceneIds,
      authority: captureMutationAuthority(projectId, getCurrentProjectId),
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      useAi: false,
      existingEntries: catalogs.existingCatalog,
      typeCatalog: catalogs.typeCatalog,
      existingRelations: [],
    });
    type Proposal = {
      proposalId: string;
      status: string;
      displayTitle: string;
      applicability: string;
      evidence: { method: string; blocked: boolean }[];
      proposal: { payload: { binding: { kind: string; entityRef?: string } } };
      learnedRuleChanged?: boolean;
    };
    const target = (live.proposals as Proposal[]).find(
      (proposal) =>
        proposal.status === "unreviewed" &&
        proposal.applicability === "applicable" &&
        proposal.proposal.payload.binding.kind === "create-new" &&
        proposal.evidence.some((row) => row.method === "exact" && !row.blocked),
    )!;
    const existingEntry = (
      live.catalog.entities as { name: string; sourceKey: string }[]
    ).find((entry) => entry.name.trim().length > 0)!;
    expect(target).toBeTruthy();
    expect(existingEntry).toBeTruthy();
    const originalBinding = target.proposal.payload.binding;
    const rule = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: target.displayTitle,
      entryId: existingEntry.sourceKey,
    });

    const bound = await reapplyIdentityCorrectionRule(projectId, rule.id);
    expect(bound.counts).toEqual({
      bound: 1,
      unbound: 0,
      restored: 0,
      unchanged: 0,
      conflict: 0,
      sceneSplit: 0,
      stale: 0,
      authorEdited: 0,
      heldByAuthor: 0,
      approved: 0,
      relatedDecided: 0,
      entryUnavailable: 0,
      unsupported: 0,
    });
    const targetName = existingEntry.name;
    const { narrativeExtractionGetRunReviewBundle } = await renderer(
      "@/application/narrative-extraction/nativeApi",
    );
    const identityFlags = async (runId: string) => {
      const bundle = await narrativeExtractionGetRunReviewBundle({
        runId,
        projectId,
      });
      const rows = bundle.proposals as (CodexEntityIdentityReviewFlags & {
        proposalId: string;
      })[];
      const row = rows.find(
        (proposal) => proposal.proposalId === target.proposalId,
      );
      return {
        bound: row?.identityRuleBound,
        changed: row?.identityRuleChanged,
        excluded: row?.identityRuleExcluded,
      };
    };
    expect(JSON.stringify(bound.counts)).not.toContain(target.displayTitle);
    expect(JSON.stringify(bound.counts)).not.toContain(targetName);

    useCodexStructureExtractionStore.getState().clearProjection();
    const boundReview = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    const boundProposal = (boundReview.proposals as Proposal[]).find(
      (proposal) => proposal.proposalId === target.proposalId,
    )!;
    expect(boundProposal.status).toBe("unreviewed");
    expect(boundProposal.proposal.payload.binding.kind).toBe("bind-existing");
    expect(
      api.resolveCodexEntitySourceKey(
        boundProposal.proposal.payload.binding.entityRef,
        boundReview.catalog,
      ),
    ).toBe(existingEntry.sourceKey);
    expect(await identityFlags(boundReview.runId)).toEqual({
      bound: true,
      changed: false,
      excluded: false,
    });
    expect(boundProposal.learnedRuleChanged).toBeUndefined();

    const retired = await retireIdentityCorrectionRule(projectId, rule.id);
    // 撤回して当て直す前：覚えた規則が変わった印が付き、承認できない。
    useCodexStructureExtractionStore.getState().clearProjection();
    const staleReview = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    expect(await identityFlags(staleReview.runId)).toEqual({
      bound: true,
      changed: true,
      excluded: false,
    });
    expect(
      (staleReview.proposals as Proposal[]).find(
        (proposal) => proposal.proposalId === target.proposalId,
      )!.learnedRuleChanged,
    ).toBe(true);
    useCodexStructureExtractionStore.getState().setProjection(staleReview);
    await expect(
      api.decideCodexStructureProposal({
        proposalId: target.proposalId,
        status: "approved",
        kind: "entity",
        entries: entries.map(
          (entry: {
            id: string;
            version: number;
            aliases: string | null;
            type: string;
          }) => ({
            id: entry.id,
            version: entry.version,
            aliases: entry.aliases,
            type: entry.type,
          }),
        ),
      }),
    ).rejects.toThrow("覚えた規則が変わっています。もう一度解析してください");
    const restored = await reapplyIdentityCorrectionRule(projectId, retired.id);
    expect(restored.counts).toEqual({
      bound: 0,
      unbound: 0,
      restored: 1,
      unchanged: 0,
      conflict: 0,
      sceneSplit: 0,
      stale: 0,
      authorEdited: 0,
      heldByAuthor: 0,
      approved: 0,
      relatedDecided: 0,
      entryUnavailable: 0,
      unsupported: 0,
    });
    expect(JSON.stringify(restored.counts)).not.toContain(target.displayTitle);
    expect(JSON.stringify(restored.counts)).not.toContain(targetName);

    useCodexStructureExtractionStore.getState().clearProjection();
    const restoredReview = await api.restoreCodexStructureExtractionReview({
      projectId,
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      folderId,
    });
    const restoredProposal = (restoredReview.proposals as Proposal[]).find(
      (proposal) => proposal.proposalId === target.proposalId,
    )!;
    expect(restoredProposal.status).toBe("unreviewed");
    expect(restoredProposal.proposal.payload.binding).toEqual(originalBinding);
    expect(await identityFlags(restoredReview.runId)).toEqual({
      bound: false,
      changed: false,
      excluded: false,
    });
    expect(restoredProposal.learnedRuleChanged).toBeUndefined();

    // 当て直しの版が 2 つ積まれた提案も読める。規則の版の差は直しに数えない。
    useCodexStructureExtractionStore.getState().setProjection(restoredReview);
    await api.decideCodexStructureProposal({
      proposalId: target.proposalId,
      status: "rejected",
    });
    const afterReapply = await readCarryoverSource(
      route,
      workspace.path,
      projectId,
      folderId,
    );
    expect(
      afterReapply.judgments.find(
        (j) => j.source.proposalId === target.proposalId,
      ),
    ).toMatchObject({
      key: { surface: target.displayTitle, binding: { kind: "create-new" } },
      decision: "rejected",
      edits: {},
    });
  });

  it("作品全体の除外規則で確認待ちの結び先を外し、再読込みできる", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-unbind-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const { path: workspacePath, projectId } = ok<{
      path: string;
      projectId: string;
    }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: workspacePath }));
    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const openRevision = 1;
    setCurrentWorkspaceIdentity({ path: workspacePath, openRevision });
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { buildProjectNarrativeSnapshot } = await renderer(
      "@/application/narrative-extraction/projectSnapshotAdapter",
    );
    const { createCodexEntry, listCodexEntries } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const { createNode } = await renderer("@/features/tree/api");
    const { createIdentityCorrectionRule, reapplyIdentityCorrectionRule } =
      await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const folderId = "csx-unbind-folder";
    const scope = { projectId, workspacePath, openRevision, folderId };
    const sceneId = "csx-unbind-scene";
    const entryId = "csx-unbind-entry";
    const surface = "ノルカ";
    await createNode({
      id: folderId,
      projectId,
      nodeType: "folder",
      title: "試験用",
      sortOrder: "zz-unbind",
    });
    await createNode({
      id: sceneId,
      projectId,
      parentId: folderId,
      nodeType: "scene",
      title: surface,
      sortOrder: "zz-unbind",
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: `${surface}は歩いた。` }],
          },
        ],
      }),
    });
    await createCodexEntry({
      id: entryId,
      projectId,
      type: "character",
      name: surface,
    });
    const catalogs = api.buildCodexStructureCatalogs({
      entries: await listCodexEntries(projectId),
      projectTypes: await listCodexTypes(projectId),
    });
    const entry = (
      catalogs.existingCatalog as {
        sourceKey: string;
        ref: string;
        typeRef: string;
      }[]
    ).find((row) => row.sourceKey === entryId)!;
    const sceneScope = {
      projectId,
      folderId,
      sceneIds: [sceneId],
      language: "ja",
      authority: captureMutationAuthority(projectId, getCurrentProjectId),
    };
    const snapshot = await buildProjectNarrativeSnapshot(sceneScope);
    expect(snapshot.ok).toBe(true);
    const [document] = snapshot.snapshot.documents;
    expect(document.canonical.text).toContain(surface);
    const store = useCodexStructureExtractionStore;
    store.getState().clearProjection();
    const live = await api.startCodexStructureExtraction({
      ...scope,
      ...sceneScope,
      useAi: false,
      existingEntries: catalogs.existingCatalog,
      typeCatalog: catalogs.typeCatalog,
      existingRelations: [],
      heuristicSeeds: [
        {
          surface,
          existingRef: entry.ref,
          typeRef: entry.typeRef,
          evidence: [
            {
              anchorId: "csx-unbind-anchor",
              documentRef: document.ref,
              sceneId,
              quote: surface,
              method: "exact",
            },
          ],
        },
      ],
    });
    store.getState().setProjection(live);

    type Proposal = {
      proposalId: string;
      revisionId: string;
      displayTitle: string;
      status: string;
      proposal: { payload: { binding: { kind: string; entityRef?: string } } };
    };
    const target = (live.proposals as Proposal[]).find(
      (proposal) => proposal.displayTitle === surface,
    )!;
    const binding = target.proposal.payload.binding;
    expect(target.status).toBe("unreviewed");
    expect(binding.kind).toBe("bind-existing");
    expect(
      api.resolveCodexEntitySourceKey(binding.entityRef, live.catalog),
    ).toBe(entryId);

    const exclusion = await createIdentityCorrectionRule(projectId, {
      kind: "cannot-link-surface",
      scopeKind: "any",
      surfaceText: surface,
      entryId,
    });
    const { narrativeExtractionGetRunReviewBundle } = await renderer(
      "@/application/narrative-extraction/nativeApi",
    );
    const blocked = await narrativeExtractionGetRunReviewBundle({
      projectId,
      runId: live.runId,
    });
    expect(
      blocked.proposals.find(
        (row: Proposal) => row.proposalId === target.proposalId,
      ),
    ).toMatchObject({
      currentRevisionId: target.revisionId,
      status: "unreviewed",
      identityRuleBound: false,
      identityRuleChanged: false,
      identityRuleExcluded: true,
    });
    await expect(
      api.decideCodexStructureProposal({
        proposalId: target.proposalId,
        status: "approved",
      }),
    ).rejects.toThrow("Cannot approve Entity");
    expect(
      store
        .getState()
        .projection.proposals.find(
          (row: Proposal) => row.proposalId === target.proposalId,
        ),
    ).toMatchObject({
      revisionId: target.revisionId,
      status: "unreviewed",
      identityRuleExcluded: true,
    });
    const reapplied = await reapplyIdentityCorrectionRule(
      projectId,
      exclusion.id,
    );
    expect(reapplied.counts.unbound).toBe(1);

    const findTarget = (proposals: Proposal[]) =>
      proposals.find((proposal) => proposal.proposalId === target.proposalId)!;
    await api.refreshCodexStructureReviewAfterRuleReapply();
    const unbound = findTarget(store.getState().projection.proposals);
    expect(unbound.revisionId).not.toBe(target.revisionId);
    expect(unbound.status).toBe("unreviewed");
    expect(unbound).toMatchObject({ identityRuleExcluded: false });
    expect(unbound.proposal.payload.binding).toEqual({
      kind: "unresolved",
      candidates: [],
      allowCreateNew: false,
    });

    store.getState().clearProjection();
    const restored = await api.restoreCodexStructureExtractionReview(scope);
    expect(restored.runId).toBe(live.runId);
    const persisted = findTarget(restored.proposals);
    expect(persisted.revisionId).toBe(unbound.revisionId);
    expect(persisted.proposal.payload.binding).toEqual(
      unbound.proposal.payload.binding,
    );
  });

  it("前の解析で作者がした判断を、引き継ぎの読み取りが返す", async () => {
    const root = mkdtempSync(
      path.join(os.tmpdir(), "grimodex-codex-carryover-"),
    );
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });

    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries, createCodexEntry } = await renderer(
      "@/features/codex/api",
    );
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;

    const extract = async () => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      useCodexStructureExtractionStore.getState().clearProjection();
      return api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
    };

    const readSource = () =>
      readCarryoverSource(route, workspace.path, projectId, folderId);

    type Proposal = {
      proposalId: string;
      applicability: string;
      proposal: {
        payload: {
          canonicalName: string;
          typeResolution: { status: string; typeRef?: string };
          binding: {
            kind: string;
            entityRef?: string;
            candidates?: { ref: string }[];
          };
        };
      };
    };
    const kindOf = (proposal: Proposal) =>
      proposal.proposal.payload.binding.kind;
    const applicable = (proposal: Proposal) =>
      proposal.applicability === "applicable";

    // 同じ名前の項目を 2 件作り、次の解析でその表記の結び先を未解決にする。
    const first = await extract();
    const ambiguousSurface = (first.proposals as Proposal[]).find(
      (proposal) => kindOf(proposal) === "create-new",
    )!.proposal.payload.canonicalName;
    for (const id of ["csx-carry-a", "csx-carry-b"]) {
      await createCodexEntry({
        id,
        projectId,
        type: "character",
        name: ambiguousSurface,
      });
    }
    expect(await readSource()).toEqual({
      latestRunId: first.runId,
      judgments: [],
      truncated: false,
    });

    const second = await extract();
    const proposals = second.proposals as Proposal[];
    const unresolved = proposals.find(
      (proposal) =>
        proposal.proposal.payload.canonicalName === ambiguousSurface,
    )!;
    expect(unresolved.proposal.payload.binding.kind).toBe("unresolved");
    const [rejected, held, edited, approved, aliased, untouched] = proposals
      .filter(applicable)
      .filter((proposal) => kindOf(proposal) === "bind-existing");
    expect(untouched).toBeTruthy();
    useCodexStructureExtractionStore.getState().setProjection(second);
    const catalog = second.catalog as {
      types: { ref: string; slug: string }[];
    };
    const otherType = catalog.types.find(
      (type) => type.ref !== edited!.proposal.payload.typeResolution.typeRef,
    )!;

    await api.decideCodexStructureProposal({
      proposalId: rejected!.proposalId,
      status: "rejected",
    });
    await api.decideCodexStructureProposal({
      proposalId: held!.proposalId,
      // 画面の「保留」ボタンが渡す値。
      status: "deferred",
    });
    const renamed = `${edited!.proposal.payload.canonicalName}（直し・架空）`;
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { canonicalName: renamed },
    });
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { summary: "作者が足した要約（架空）" },
    });
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { aliases: ["作者が足した別名（架空）"] },
    });
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { typeRef: otherType.ref },
    });
    // 別名に足せるのは結び先の名前の敬称の形だけ。
    const surfaceAlias = `${aliased!.proposal.payload.canonicalName}さん`;
    await api.reviseCodexStructureProposal({
      proposalId: aliased!.proposalId,
      patch: { canonicalName: surfaceAlias },
    });
    await api.reviseCodexStructureProposal({
      proposalId: aliased!.proposalId,
      patch: { addSurfaceAlias: true },
    });
    await api.decideCodexStructureProposal({
      proposalId: approved!.proposalId,
      status: "approved",
    });
    await api.resolveCodexStructureBinding({
      proposalId: unresolved.proposalId,
      resolution: {
        kind: "bind-existing",
        entityRef: unresolved.proposal.payload.binding.candidates![0]!.ref,
      },
    });

    const source = await readSource();
    expect(source.latestRunId).toBe(second.runId);
    expect(source.truncated).toBe(false);
    const byProposal = new Map(
      source.judgments.map((j) => [j.source.proposalId, j] as const),
    );
    const own = (proposalId: string) => ({
      runId: second.runId,
      proposalId,
      carried: false,
    });
    // 解析時点の目録の参照番号は返さず、項目の ID と種類の slug に解決して返す。
    expect(byProposal.get(rejected!.proposalId)).toEqual({
      key: {
        surface: rejected!.proposal.payload.canonicalName,
        binding: {
          kind: "bind-existing",
          entryId: api.resolveCodexEntitySourceKey(
            rejected!.proposal.payload.binding.entityRef,
            second.catalog,
          ),
        },
        type: {
          status: "resolved",
          slug: api.resolveCodexTypeSlug(
            rejected!.proposal.payload.typeResolution.typeRef,
            second.catalog,
          ),
        },
      },
      decision: "rejected",
      edits: {},
      source: own(rejected!.proposalId),
    });
    expect(byProposal.get(held!.proposalId)).toMatchObject({
      decision: "deferred",
      edits: {},
    });
    expect(byProposal.get(edited!.proposalId)).toMatchObject({
      key: { surface: edited!.proposal.payload.canonicalName },
      decision: null,
      source: own(edited!.proposalId),
    });
    expect(byProposal.get(edited!.proposalId)!.edits).toEqual({
      canonicalName: renamed,
      summary: "作者が足した要約（架空）",
      aliases: ["作者が足した別名（架空）"],
      type: { status: "resolved", slug: otherType.slug },
    });
    expect(byProposal.get(aliased!.proposalId)!.edits).toEqual({
      canonicalName: surfaceAlias,
      addSurfaceAlias: true,
    });
    // 承認の版は中身を変えないので、直しは出ない。
    expect(byProposal.get(approved!.proposalId)).toMatchObject({
      decision: "approved",
      edits: {},
    });
    const resolved = byProposal.get(unresolved.proposalId)!;
    expect(resolved.decision).toBeNull();
    expect(resolved.edits).toEqual({
      binding: {
        kind: "bind-existing",
        entryId: expect.stringMatching(/^csx-carry-[ab]$/),
      },
    });
    expect(byProposal.has(untouched!.proposalId)).toBe(false);
    expect(source.judgments).toHaveLength(6);

    // 解析し直すと判断が写り、直近の解析の写しとして返る。承認は写さないので前のまま。
    const third = await extract();
    const later = await readSource();
    expect(later.latestRunId).toBe(third.runId);
    const content = (judgments: typeof source.judgments) =>
      judgments
        .map((j) => [j.key.surface, j.decision, j.edits] as const)
        .sort((a, b) => a[0].localeCompare(b[0]));
    expect(content(later.judgments)).toEqual(content(source.judgments));
    for (const judgment of later.judgments) {
      expect(judgment.source).toMatchObject(
        judgment.decision === "approved"
          ? { runId: second.runId, carried: false }
          : { runId: third.runId, carried: true },
      );
    }
  });

  it("解析し直すと前の解析の判断を写し、開き直しても同じになる", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grimodex-codex-carried-"));
    roots.push(root);
    const appData = path.join(realpathSync(root), "app-data");
    mkdirSync(appData, { recursive: true });
    const route = await startMain(appData);
    const seeded = ok<{ path: string; projectId: string }>(
      await route("seed_sample_workspace", {
        language: "ja",
        aiPolicy: '{"preset":"full"}',
      }),
    );
    ok(await route("open_workspace", { path: seeded.path }));
    const projectId = seeded.projectId;
    const rows = async <T = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      ok<{ rows: T[] }>(
        await route("db_execute", { sql, params, method: "all" }),
      ).rows;

    installRendererBridge(route);
    const { setCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { setCurrentRuntimeProjectId } = await renderer(
      "@/runtime/projectIdentity",
    );
    const { publishCurrentProjectId } = await renderer(
      "@/application/project/currentProjectAuthority",
    );
    const { getCurrentProjectId, useProjectStore } = await renderer(
      "@/features/project/projectStore",
    );
    const workspace = { path: seeded.path, openRevision: 1 };
    setCurrentWorkspaceIdentity(workspace);
    publishCurrentProjectId(projectId);
    setCurrentRuntimeProjectId(projectId);
    useProjectStore.setState({ currentProjectId: projectId });
    const { captureMutationAuthority } = await renderer(
      "@/features/concurrency/mutationAuthority",
    );
    const { listCodexEntries } = await renderer("@/features/codex/api");
    const { listCodexTypes } = await renderer("@/features/codex/typeApi");
    const { createIdentityCorrectionRule, reapplyIdentityCorrectionRule } =
      await renderer("@/features/codex/identityCorrectionApi");
    const api = await renderer("@/features/codex/codexStructureExtractionApi");
    const { useCodexStructureExtractionStore } = await renderer(
      "@/features/codex/codexStructureExtractionStore",
    );
    const store = () => useCodexStructureExtractionStore.getState();

    const nodes = await rows<{
      id: string;
      parentId: string | null;
      nodeType: string;
    }>(
      `SELECT id, parent_id AS parentId, node_type AS nodeType
         FROM tree_nodes
        WHERE project_id = ? AND archived_at IS NULL`,
      [projectId],
    );
    const scenesByFolder = new Map<string, string[]>();
    for (const node of nodes) {
      if (node.nodeType !== "scene" || !node.parentId) continue;
      scenesByFolder.set(node.parentId, [
        ...(scenesByFolder.get(node.parentId) ?? []),
        node.id,
      ]);
    }
    const [folderId, sceneIds] = [...scenesByFolder.entries()].sort(
      (a, b) => b[1].length - a[1].length,
    )[0]!;

    type Proposal = {
      proposalId: string;
      status: string;
      applicability: string;
      carriedOver?: boolean;
      proposal: {
        payload: {
          canonicalName: string;
          aliases: { surface: string; status: string }[];
          typeResolution: { status: string; typeRef?: string };
          binding: {
            kind: string;
            entityRef?: string;
            candidates?: { ref: string }[];
            enrichment?: { aliasesToAdd: string[]; summary: unknown };
          };
        };
      };
    };
    type Review = {
      runId: string;
      proposals: Proposal[];
      relationProposals?: {
        proposalId: string;
        status: string;
        applicability: string;
      }[];
      catalog: {
        types: { ref: string; slug: string }[];
        entities: { ref: string; sourceKey: string; name: string }[];
      };
      carryover?: unknown;
    };
    const extract = async (): Promise<Review> => {
      const entries = await listCodexEntries(projectId);
      const catalogs = api.buildCodexStructureCatalogs({
        entries,
        projectTypes: await listCodexTypes(projectId),
      });
      store().clearProjection();
      const next = await api.startCodexStructureExtraction({
        projectId,
        folderId,
        sceneIds,
        authority: captureMutationAuthority(projectId, getCurrentProjectId),
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        useAi: false,
        existingEntries: catalogs.existingCatalog,
        typeCatalog: catalogs.typeCatalog,
        existingRelations: [],
      });
      // 画面（Dialog）と同じく、結果を画面の状態に載せる。
      store().setProjection(next);
      return next;
    };
    const reopen = async (): Promise<Review> => {
      store().clearProjection();
      const restored = await api.restoreCodexStructureExtractionReview({
        projectId,
        workspacePath: workspace.path,
        openRevision: workspace.openRevision,
        folderId,
      });
      store().setProjection(restored);
      return restored;
    };
    const readSource = () =>
      readCarryoverSource(route, workspace.path, projectId, folderId);
    const named = (review: Review, name: string) =>
      review.proposals.find(
        (proposal) => proposal.proposal.payload.canonicalName === name,
      )!;
    const shape = (proposal: Proposal) => ({
      status: proposal.status,
      carriedOver: proposal.carriedOver === true,
      payload: proposal.proposal.payload,
    });

    const first = await extract();
    expect(first.carryover).toBeUndefined();
    const bound = first.proposals.filter(
      (proposal) =>
        proposal.applicability === "applicable" &&
        proposal.proposal.payload.binding.kind === "bind-existing",
    );
    // 敬称の形の別名が作れる人物は 5 番目。
    const [rejected, deferred, edited, approved, aliased, both] = bound;
    expect(both).toBeTruthy();
    const unresolved = first.proposals.find(
      (proposal) => proposal.proposal.payload.binding.kind === "unresolved",
    )!;
    const names = {
      rejected: rejected!.proposal.payload.canonicalName,
      deferred: deferred!.proposal.payload.canonicalName,
      edited: edited!.proposal.payload.canonicalName,
      aliased: aliased!.proposal.payload.canonicalName,
      approved: approved!.proposal.payload.canonicalName,
      unresolved: unresolved.proposal.payload.canonicalName,
      both: both!.proposal.payload.canonicalName,
    };
    const otherType = first.catalog.types.find(
      (type) => type.ref !== edited!.proposal.payload.typeResolution.typeRef,
    )!;
    const chosenRef = unresolved.proposal.payload.binding.candidates![0]!.ref;
    const chosenEntry = first.catalog.entities.find(
      (entity) => entity.ref === chosenRef,
    )!.sourceKey;
    const honorific = `${names.aliased}さん`;

    await api.decideCodexStructureProposal({
      proposalId: rejected!.proposalId,
      status: "rejected",
    });
    await api.decideCodexStructureProposal({
      proposalId: deferred!.proposalId,
      status: "deferred",
    });
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { aliases: ["作者が足した別名（架空）"] },
    });
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { typeRef: otherType.ref },
    });
    await api.reviseCodexStructureProposal({
      proposalId: edited!.proposalId,
      patch: { summary: "作者が足した要約（架空）" },
    });
    await api.reviseCodexStructureProposal({
      proposalId: aliased!.proposalId,
      patch: { canonicalName: honorific },
    });
    await api.reviseCodexStructureProposal({
      proposalId: aliased!.proposalId,
      patch: { addSurfaceAlias: true },
    });
    await api.decideCodexStructureProposal({
      proposalId: approved!.proposalId,
      status: "approved",
    });
    // 直しと保留の両方（版と決定を 1 回で写す経路）。
    await api.reviseCodexStructureProposal({
      proposalId: both!.proposalId,
      patch: { aliases: ["直して保留した別名（架空）"] },
    });
    await api.decideCodexStructureProposal({
      proposalId: both!.proposalId,
      status: "deferred",
    });
    await api.resolveCodexStructureBinding({
      proposalId: unresolved.proposalId,
      resolution: { kind: "bind-existing", entityRef: chosenRef },
    });

    // --- 解析し直す：拒否・保留・直し・結び先を写し、承認は写さない ---
    const second = await extract();
    expect(second.runId).not.toBe(first.runId);
    const carriedCounts = {
      applied: 6,
      skipped: 0,
      failed: 0,
      truncated: false,
    };
    expect(second.carryover).toEqual(carriedCounts);
    expect(named(second, names.rejected)).toMatchObject({
      status: "rejected",
      carriedOver: true,
    });
    expect(named(second, names.deferred)).toMatchObject({
      status: "deferred",
      carriedOver: true,
    });
    const secondEdited = named(second, names.edited);
    expect(secondEdited).toMatchObject({
      status: "unreviewed",
      carriedOver: true,
    });
    expect(secondEdited.proposal.payload.binding.enrichment!.summary).toEqual({
      kind: "fill-if-empty",
      value: "作者が足した要約（架空）",
    });
    expect(secondEdited.proposal.payload.aliases).toEqual([
      { surface: "作者が足した別名（架空）", status: "explicit" },
    ]);
    expect(
      api.resolveCodexTypeSlug(
        secondEdited.proposal.payload.typeResolution.typeRef,
        second.catalog,
      ),
    ).toBe(otherType.slug);
    const secondAliased = named(second, honorific);
    expect(secondAliased).toMatchObject({ carriedOver: true });
    expect(
      secondAliased.proposal.payload.binding.enrichment!.aliasesToAdd,
    ).toContain(honorific);
    expect(named(second, names.approved)).toMatchObject({
      status: "unreviewed",
    });
    expect(named(second, names.approved).carriedOver).toBeFalsy();
    const secondResolved = named(second, names.unresolved);
    expect(secondResolved).toMatchObject({ carriedOver: true });
    expect(
      api.resolveCodexEntitySourceKey(
        secondResolved.proposal.payload.binding.entityRef,
        second.catalog,
      ),
    ).toBe(chosenEntry);

    // 保存の形：写しの版は由来の名前を持ち、写しの決定は自動の名義で印を持つ。
    const stored = await rows<{ createdBy: string }>(
      `SELECT r.created_by AS createdBy
         FROM narrative_proposals p
         JOIN narrative_proposal_revisions r ON r.id = p.current_revision_id
        WHERE p.id = ?`,
      [secondEdited.proposalId],
    );
    expect(stored).toEqual([{ createdBy: "codex-structure-carryover" }]);
    const decisions = await rows<{ actorKind: string; json: string }>(
      `SELECT actor_kind AS actorKind, decision_json AS json
         FROM narrative_proposal_decisions WHERE proposal_id = ?`,
      [named(second, names.rejected).proposalId],
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.actorKind).toBe("ai");
    expect(JSON.parse(decisions[0]!.json)).toEqual({
      source: "carryover",
      fromRunId: first.runId,
      fromProposalId: rejected!.proposalId,
    });

    const secondBoth = named(second, names.both);
    expect(secondBoth).toMatchObject({
      status: "deferred",
      carriedOver: true,
    });
    expect(
      await rows(
        `SELECT r.created_by AS revisionBy, d.actor_kind AS actorKind,
                json_extract(d.decision_json, '$.source') AS source
           FROM narrative_proposals p
           JOIN narrative_proposal_revisions r ON r.id = p.current_revision_id
           JOIN narrative_proposal_decisions d ON d.revision_id = r.id
          WHERE p.id = ?`,
        [secondBoth.proposalId],
      ),
    ).toEqual([
      {
        revisionBy: "codex-structure-carryover",
        actorKind: "ai",
        source: "carryover",
      },
    ]);

    // --- 開き直し：直近の解析が出て、中身も印も解析の直後と同じ ---
    const live = new Map(
      second.proposals.map((p) => [p.proposalId, shape(p)] as const),
    );
    const reopened = await reopen();
    expect(reopened.runId).toBe(second.runId);
    // 件数の知らせは解析の記録に残り、開き直しても同じものが出る。
    expect(reopened.carryover).toEqual(carriedCounts);
    for (const proposal of reopened.proposals) {
      expect(shape(proposal)).toEqual(live.get(proposal.proposalId));
    }
    const relations = (review: Review) =>
      (review.relationProposals ?? []).map((relation) => [
        relation.proposalId,
        relation.status,
        relation.applicability,
      ]);
    expect(relations(reopened)).toEqual(relations(second));

    // 作者が手を加えた提案は印が外れる（開き直しても）。
    await api.decideCodexStructureProposal({
      proposalId: named(reopened, names.rejected).proposalId,
      status: "deferred",
    });
    expect(
      named(store().projection as Review, names.rejected).carriedOver,
    ).toBeFalsy();
    const touched = await reopen();
    expect(named(touched, names.rejected).carriedOver).toBeFalsy();
    expect(named(touched, names.deferred).carriedOver).toBe(true);

    // --- もう一度解析：作者の最新の判断と、写しの判断が続けて写る ---
    const third = await extract();
    expect(named(third, names.rejected)).toMatchObject({
      status: "deferred",
      carriedOver: true,
    });
    expect(named(third, names.deferred)).toMatchObject({
      status: "deferred",
      carriedOver: true,
    });
    expect(named(third, honorific)).toMatchObject({ carriedOver: true });
    expect(named(third, names.both)).toMatchObject({
      status: "deferred",
      carriedOver: true,
    });
    expect(
      (await readSource()).judgments.find(
        (judgment) =>
          judgment.source.proposalId === named(third, names.both).proposalId,
      ),
    ).toMatchObject({ decision: "deferred", source: { carried: true } });

    // --- 直しを写した提案は、規則の当て直しで結び先が変わらない ---
    const otherEntry = third.catalog.entities.find(
      (entity) => entity.sourceKey !== chosenEntry,
    )!.sourceKey;
    const rule = await createIdentityCorrectionRule(projectId, {
      kind: "must-link-surface",
      scopeKind: "any",
      surfaceText: names.unresolved,
      entryId: otherEntry,
    });
    await reapplyIdentityCorrectionRule(projectId, rule.id);
    const afterReapply = await reopen();
    expect(
      api.resolveCodexEntitySourceKey(
        named(afterReapply, names.unresolved).proposal.payload.binding
          .entityRef,
        afterReapply.catalog,
      ),
    ).toBe(chosenEntry);

    // --- 規則が当たった新しい提案には何も写さず、件数に数える ---
    const fourth = await extract();
    const ruled = named(fourth, names.unresolved);
    expect(ruled.carriedOver).toBeFalsy();
    expect(
      api.resolveCodexEntitySourceKey(
        ruled.proposal.payload.binding.entityRef,
        fourth.catalog,
      ),
    ).toBe(otherEntry);
    // 直前の解析の判断のうち、規則が当たって写せない 1 件を数える。
    expect(fourth.carryover).toMatchObject({ skipped: 1, failed: 0 });
  });
});
