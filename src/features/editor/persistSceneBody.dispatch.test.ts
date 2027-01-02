// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { invoke, IpcInvokeError } from "@/lib/tauri";
import { markEnd, markStart, recordCounter } from "@/lib/perfLog";
import {
  publishTreeNodeMutation,
  nextTreeNodeMutationTimestamp,
} from "@/lib/treeNodeMutationRegistry";
import { publishSceneBodyCommit } from "@/lib/sceneBodyCommitRegistry";
import * as sceneWrites from "@/features/tree/pendingSceneWrites";
import * as genesis from "@/features/timelapse/genesisBarrier";
import { runTimelapseEditorBodyWrite } from "@/features/timelapse/bodyWriteMode";
import { _inspectOwnSaveCapturesForTests } from "@/features/timelapse/recorder";
import {
  acquireTimelapseReplacementFence,
  isTimelapseReplacementFenceActiveForDocument,
  openOwnSaveCapture,
  type TimelapseDocumentRef,
} from "@/features/timelapse/documentCoverage";
import { recordUnplacedBeatBasis } from "./beat/unplacedBeatBasis";
import {
  _resetBodyMentionScanSchedulerForTests,
  persistSceneBody,
} from "./persistSceneBody";
import { SCENE_BODY_NOT_DISPATCHED } from "./sceneBodyDispatch";

const h = vi.hoisted(() => ({
  tree: {
    projectId: "",
    nodes: [] as { id: string; sourceUri?: string }[],
    setNodePreview: vi.fn(),
    setCharCount: vi.fn(),
  },
  read: vi.fn(),
  flush: vi.fn(),
  saveContent: vi.fn(),
  effects: {
    recordChangeEvent: vi.fn(),
    saveAuthorshipSpans: vi.fn(),
    saveForeshadowAnchors: vi.fn(async () => []),
    saveAnnotationAnchors: vi.fn(),
    publishAuthoritativeForeshadowRows: vi.fn(),
    bumpMatrixDataVersion: vi.fn(),
    scheduleWriteBack: vi.fn(),
    scheduleSceneIndex: vi.fn(),
    scheduleEditorAnalysisTask: vi.fn(),
    listCodexMatchTargets: vi.fn(async () => []),
    upsertSceneBeatMentions: vi.fn(),
    upsertSceneBeatPovOverrides: vi.fn(),
    upsertSceneBodyMentions: vi.fn(),
    readBodyMentionFingerprint: vi.fn(async () => "fingerprint"),
    recordBodyMentionScans: vi.fn(),
  },
}));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: h.read }) }) }),
  },
}));
vi.mock("@/lib/perfLog", () => ({
  markStart: vi.fn(),
  markEnd: vi.fn(),
  recordCounter: vi.fn(),
  recordSerializedByteCounter: vi.fn(),
}));
vi.mock("@/lib/treeNodeMutationRegistry", { spy: true });
vi.mock("@/lib/sceneBodyCommitRegistry", { spy: true });
vi.mock("./beat/unplacedBeatBasis", { spy: true });
vi.mock("./beat/unplacedBeatsStore", () => ({
  useUnplacedBeatsStore: { getState: () => ({ getBeats: () => [] }) },
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: { getState: () => h.tree },
}));
vi.mock("@/features/tree/api", () => ({
  saveSceneContentInner: h.saveContent,
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: { getState: () => ({ activeSceneId: null }) },
}));
vi.mock("@/features/external-mount/externalRootStore", () => ({
  isFileBackedNode: (uri?: string) => uri?.startsWith("file:"),
}));
vi.mock("./charCountForBody", () => ({ countSceneBodyChars: () => 0 }));
vi.mock("./sceneBodySnapshot", () => ({
  deriveSceneAiRatio: () => 0,
  deriveSceneBodySnapshot: () => ({
    contentJson: "{}",
    charCount: 0,
    unplacedBeatIds: [],
    foreshadowBaseVersions: {},
    placedBeatPreview: null,
    authorshipSpans: [],
    foreshadowSetups: [],
    foreshadowPayoffs: [],
    annotationAnchors: [],
    beatMentions: [],
    beatPovOverrides: [],
    docContentSize: 0,
  }),
}));
vi.mock("./beat/extractBeatMentions", () => ({
  extractBeatMentions: () => [],
}));
vi.mock("./beat/extractBeatPovOverrides", () => ({
  extractBeatPovOverrides: () => [],
}));
vi.mock("./beat/mentionApi", () => h.effects);
vi.mock("./beat/beatPovCacheApi", () => h.effects);
vi.mock("./beat/bodyMentionApi", () => h.effects);
vi.mock("@/features/codex/api", () => h.effects);
vi.mock("@/features/codex/bodyMentionIndexState", () => h.effects);
vi.mock("@/features/attribution/api", () => h.effects);
vi.mock("@/features/foreshadow/saveAnchors", () => ({
  ...h.effects,
  getSceneForeshadowBaseVersions: () => ({}),
}));
vi.mock("@/features/foreshadow/authoritativeRows", () => ({
  ...h.effects,
  setForeshadowBodyWriter: vi.fn(),
}));
vi.mock("@/features/post-effect/syncAnnotations", () => h.effects);
vi.mock("@/features/matrix/matrixDataVersion", () => h.effects);
vi.mock("@/features/external-mount/writeBack", () => h.effects);
vi.mock("@/features/semantic-search/scheduler", () => h.effects);
vi.mock("@/lib/editorAnalysisScheduler", () => h.effects);
vi.mock(import("@/features/timelapse/recorder"), async (original) => ({
  ...(await original()),
  flushStrict: h.flush,
  getRecorderSessionId: () => "session",
  recordChangeEvent: h.effects.recordChangeEvent,
}));
vi.mock(import("@/features/timelapse/documentCoverage"), async (original) => {
  const actual = await original();
  function track(owner: ReturnType<typeof actual.openOwnSaveCapture>) {
    return { commit: vi.fn(owner.commit), release: vi.fn(owner.release) };
  }
  return {
    ...actual,
    openOwnSaveCapture: vi.fn((input) =>
      track(actual.openOwnSaveCapture(input)),
    ),
    acquireTimelapseReplacementFence: vi.fn((input) =>
      track(actual.acquireTimelapseReplacementFence(input)),
    ),
  };
});

const save = "save_scene_body_bundle";
const revert = "agent_revert_prose_stage";
const busy = "busy_mutation";
const notAccepted = "staging entry is not in accepted status";
const success = {
  ok: true,
  value: {
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    contentVersion: 5,
    contentUpdatedAt: "2026-01-01T00:00:00.000Z",
    dbTransactionCount: 1,
    foreshadowRows: [],
  },
};
const rejection = (error: string, outcome = "failed") => ({
  ok: false,
  error,
  errorInfo: { code: "UNKNOWN", message: error, outcome, retryable: false },
});
const baseline = { version: 3, contentJson: "old", unplacedBeatsDoc: "[]" };
const rows = [
  {
    version: 4,
    content: "old",
    unplacedBeatsDoc: "[]",
    sourceUri: null,
    updatedAt: "2099-01-01T00:00:00.000Z",
  },
];
const doc = { toJSON: () => ({}) } as ProseMirrorNode;
const host = window as unknown as Record<string, unknown>;
const bridge = vi.fn();
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}
const commands = () =>
  bridge.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd !== busy);
const count = (key: string) =>
  vi.mocked(recordCounter).mock.calls.filter(([name]) => name === key).length;
const domainIpc = "editor.coreSave.domainIpc";
const invokeSave = "editor.coreSave.invokeSave";
let sceneId: string;
let open: boolean;
const canDispatch = vi.fn(() => open);
const identity = () =>
  ({
    projectId: h.tree.projectId,
    domain: "editor",
    entityType: "scene",
    entityId: sceneId,
    storage: "database",
  }) as const;
const routes = ["基点なし", "基点あり", "取り消し"] as const;
type Route = (typeof routes)[number];
function write(route: Route, guard?: () => boolean, mode = "editor") {
  const options = {
    unplacedBeatsDoc: "[]",
    ...(route === "基点なし"
      ? {}
      : { baseVersion: 3, sceneBodyBaseline: baseline }),
    ...(route === "取り消し" && { proseRevertStagingId: "stage" }),
    ...(mode === "editor" && {
      writer: "editor-autosave" as const,
      timelapseDocumentIdentity: identity(),
    }),
    ...(mode === "receipt" && {
      timelapseDocument: {} as TimelapseDocumentRef,
    }),
    ...(mode === "置換" && { timelapseSteps: [] }),
  };
  return guard
    ? persistSceneBody(sceneId, doc, { ...options, canDispatch: guard })
    : persistSceneBody(sceneId, doc, options);
}

beforeEach(() => {
  vi.clearAllMocks();
  open = true;
  sceneId = crypto.randomUUID();
  h.tree.nodes = [{ id: sceneId }];
  h.tree.projectId = crypto.randomUUID();
  setCurrentWorkspaceIdentity({ path: "/workspace/dispatch", openRevision: 1 });
  publishCurrentProjectId(h.tree.projectId);
  host.grimodex = {
    shell: "electron",
    invoke: bridge,
    listen: vi.fn(),
    emit: vi.fn(),
  };
  bridge.mockReset().mockResolvedValue(success);
  h.saveContent.mockResolvedValue(success.value);
  h.read.mockReset().mockResolvedValue(rows);
  h.flush.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  delete host.grimodex;
  _resetBodyMentionScanSchedulerForTests();
  genesis._resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
});

it.each(
  ["作品の列", "genesis", "flush", "場面の列"].flatMap((point) =>
    routes.map((route) => [`${point}・${route}`, point, route] as const),
  ),
)(
  "作品の列・genesis・flush・場面の列の待ちの間に判定が閉じたら発行しない（%s）",
  async (_, point, route) => {
    const block = gate();
    const projectId = h.tree.projectId;
    const lease =
      point === "genesis"
        ? genesis.beginTimelapseGenesisBarrier(projectId)
        : null;
    const prior = vi.fn(() => block.wait);
    const previous =
      point === "作品の列"
        ? runTimelapseEditorBodyWrite(
            {
              projectId,
              documentIdentity: { ...identity(), entityId: "other" },
            },
            { commit: prior, project: async () => undefined },
          )
        : point === "場面の列"
          ? sceneWrites.serializeSceneWrite(sceneId, prior)
          : undefined;
    await tick();
    if (previous) expect.soft(prior).toHaveBeenCalledOnce();
    h.flush.mockClear();
    if (point === "flush") h.flush.mockReturnValueOnce(block.wait);
    const afterGenesis = vi.spyOn(genesis, "runAfterTimelapseGenesis");
    const serialize = vi.spyOn(sceneWrites, "serializeSceneWrite");
    const pending = write(route, canDispatch);
    expect
      .soft(openOwnSaveCapture)
      .toHaveBeenCalledWith({ projectId, document: identity() });
    await tick();
    expect
      .soft(afterGenesis)
      .toHaveBeenCalledTimes(point === "作品の列" ? 0 : 1);
    const flushed = point === "flush" || point === "場面の列";
    expect.soft(h.flush).toHaveBeenCalledTimes(flushed ? 1 : 0);
    expect.soft(serialize).toHaveBeenCalledTimes(point === "場面の列" ? 1 : 0);
    expect.soft(commands()).toEqual([]);
    open = false;
    lease?.complete();
    block.release();
    await previous;
    const result = await pending;
    if (!flushed) expect.soft(h.flush).not.toHaveBeenCalled();
    expect.soft(count(domainIpc)).toBe(0);
    expect.soft(commands()).toEqual([]);
    expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
  },
);

async function fillIpc(active = 0) {
  const block = gate();
  bridge.mockImplementation(async (cmd) => {
    if (cmd === busy) await block.wait;
    return success;
  });
  const tasks = Promise.all(Array.from({ length: 4 }, () => invoke(busy)));
  await tick();
  expect
    .soft(bridge.mock.calls.filter(([cmd]) => cmd === busy))
    .toHaveLength(4 - active);
  return () => {
    block.release();
    return tasks;
  };
}

it.each(routes)(
  "IPC の列の待ちの間に判定が閉じたら発行しない（%s）",
  async (route) => {
    const release = await fillIpc();
    const pending = write(route, canDispatch);
    await tick();
    expect.soft(canDispatch).toHaveBeenCalledTimes(2);
    expect.soft(count(domainIpc)).toBe(1);
    expect.soft(commands()).toEqual([]);
    open = false;
    await release();
    const result = await pending;
    expect.soft(commands()).toEqual([]);
    expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
  },
);

function pauseRetryRead() {
  const block = gate();
  bridge.mockResolvedValueOnce(rejection("rejected"));
  h.read.mockReturnValueOnce(block.wait.then(() => rows));
  return block;
}

it("確定の拒否の後、読み直しの間に判定が閉じたら再発行しない", async () => {
  const block = pauseRetryRead();
  const pending = write("基点あり", canDispatch);
  await tick();
  expect.soft(h.read).toHaveBeenCalledOnce();
  open = false;
  block.release();
  const result = await pending;
  expect.soft(commands()).toEqual([save]);
  expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
});

it.each(["取り消し", "基点あり"] as const)(
  "再発行が IPC の列で待つ間に判定が閉じたら発行しない（%s）",
  async (route) => {
    const undo = route === "取り消し";
    const block = undo ? gate() : pauseRetryRead();
    if (undo)
      bridge.mockReturnValueOnce(block.wait.then(() => rejection(notAccepted)));
    const pending = write(route, canDispatch);
    await tick();
    if (!undo) expect.soft(h.read).toHaveBeenCalledOnce();
    const first = [undo ? revert : save];
    expect.soft(commands()).toEqual(first);
    const release = await fillIpc(undo ? 1 : 0);
    block.release();
    await tick();
    expect
      .soft(bridge.mock.calls.filter(([cmd]) => cmd === busy))
      .toHaveLength(4);
    expect.soft(commands()).toEqual(first);
    open = false;
    await release();
    const result = await pending;
    expect.soft(commands()).toEqual(first);
    expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
  },
);

const points = [
  ["flush の前", "基点なし", 1],
  ["場面の列の先頭", "基点なし", 2],
  ["保存の allow", "基点あり", 3],
  ["取り消しの allow", "取り消し", 3],
] as const;
it.each([
  ...points,
  ["再読の前", "基点あり", 4],
  ["再発行の allow", "基点あり", 6],
] as const)(
  "判定が一度だけ偽を返しても、その保存の以後の発行は行わない（%s）",
  async (_, route, n) => {
    if (n > 3) bridge.mockResolvedValueOnce(rejection("rejected"));
    let calls = 0;
    const result = await write(route, () => ++calls !== n);
    expect.soft(commands()).toEqual(n > 3 ? [save] : []);
    expect.soft(calls).toBe(n);
    expect(h.read).toHaveBeenCalledTimes(n === 6 ? 1 : 0);
    expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
  },
);

it.each(
  ["editor", "置換"].flatMap((mode) => [
    [`${mode}・場面の列の先頭`, mode, 2] as const,
    [`${mode}・IPC の列`, mode, 3] as const,
  ]),
)(
  "未発行の保存は、公開・計数・派生の予約と記録の確定を行わない（%s）",
  async (_, mode, n) => {
    let calls = 0;
    const pending = write("基点なし", () => ++calls < n, mode);
    const acquire =
      mode === "editor" ? openOwnSaveCapture : acquireTimelapseReplacementFence;
    expect(acquire).toHaveBeenCalledOnce();
    const owner = vi.mocked(acquire).mock.results[0]!.value;
    const result = await pending;
    expect.soft(owner.commit).not.toHaveBeenCalled();
    expect(owner.release).toHaveBeenCalled();
    expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
    expect(commands()).toEqual([]);
    for (const effect of [
      recordUnplacedBeatBasis,
      publishTreeNodeMutation,
      publishSceneBodyCommit,
      h.tree.setNodePreview,
      h.tree.setCharCount,
      h.saveContent,
      ...Object.values(h.effects),
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
    for (const name of [
      "editor.coreSave.dbTransaction",
      "editor.postSave.bodyMention.scheduled",
      "editor.postSave.derived.scheduled",
    ])
      expect(count(name)).toBe(0);
    const started = n === 3 ? 1 : 0;
    expect(count(domainIpc)).toBe(started);
    expect(nextTreeNodeMutationTimestamp).toHaveBeenCalledTimes(started);
    for (const mark of [markStart, markEnd])
      expect(
        vi.mocked(mark).mock.calls.filter(([key]) => key === invokeSave),
      ).toHaveLength(started);
  },
);

it("未発行の後、作品・場面・IPC の各列が次の保存を通す", async () => {
  for (const mode of ["editor", "置換"]) {
    let calls = 0;
    const result = await write("基点なし", () => ++calls < 3, mode);
    expect.soft(result).toBe(SCENE_BODY_NOT_DISPATCHED);
    expect(_inspectOwnSaveCapturesForTests().activeCaptures).toBe(0);
    expect(
      isTimelapseReplacementFenceActiveForDocument(h.tree.projectId, {
        kind: "tree",
        id: sceneId,
        storage: "database",
      }),
    ).toBe(false);
  }
  await expect(write("基点なし")).resolves.toMatchObject({ contentVersion: 5 });
  expect(commands()).toEqual([save]);
});

it.each([
  ["基点なし", "成功"],
  ["基点あり", "成功"],
  ["取り消し", "成功"],
  ["基点なし", "拒否"],
  ["基点あり", "拒否"],
  ["取り消し", "拒否"],
  ["基点あり", "成否不明"],
  ["取り消し", "成否不明"],
] as const)(
  "発行した後に判定が閉じたら、その応答は取り消さず次の発行だけ止める（%s・%s）",
  async (route, status) => {
    const block = gate();
    const undo = route === "取り消し";
    const command = undo ? revert : save;
    const error = new IpcInvokeError(command, {
      code: "UNKNOWN",
      message: undo ? notAccepted : "rejected",
      retryable: false,
      outcome: status === "成否不明" ? "unknown" : "failed",
    });
    bridge.mockImplementationOnce(async () => {
      await block.wait;
      if (status !== "成功") throw error;
      return success;
    });
    const pending = write(route, canDispatch);
    await tick();
    expect.soft(commands()).toEqual([command]);
    open = false;
    block.release();
    if (status === "成功")
      await expect(pending).resolves.toMatchObject({
        contentVersion: 5,
        ...(undo && { proseReverted: true }),
      });
    else if (status === "成否不明" || route === "基点なし")
      await expect(pending).rejects.toBe(error);
    else await expect(pending).resolves.toBe(SCENE_BODY_NOT_DISPATCHED);
    expect(commands()).toEqual([command]);
  },
);

it.each([
  ["基点なし", false, [save]],
  ["基点あり", false, [save]],
  ["取り消し", false, [revert]],
  ["取り消し", true, [revert, save]],
  ["基点あり", true, [save, save]],
] as const)(
  "判定が開いたままなら①〜⑤は判定なしと同じ結果になる（%s・再発行 %s）",
  async (route, retry, expected) => {
    async function run(guard?: () => boolean) {
      bridge.mockClear();
      if (retry) bridge.mockResolvedValueOnce(rejection(notAccepted));
      const result = await write(route, guard);
      expect(commands()).toEqual(expected);
      const bodies = bridge.mock.calls.map(([cmd, { payload }]) =>
        cmd === revert ? payload.body : payload,
      );
      if (retry && route === "取り消し") expect(bodies[1]).toEqual(bodies[0]);
      if (retry && route === "基点あり") {
        expect(result).toMatchObject({ rebasedBaseVersion: 4 });
        for (const key of ["requestId", "eventUid", "updatedAt"])
          expect(bodies[1][key]).not.toBe(bodies[0][key]);
      }
      return {
        result,
        bodies: bodies.map(({ requestId, eventUid, updatedAt, ...rest }) => {
          expect(requestId).toBe(eventUid);
          expect(updatedAt).toEqual(expect.any(String));
          return rest;
        }),
      };
    }
    const control = await run();
    expect(await run(canDispatch)).toEqual(control);
  },
);

it.each(points)(
  "判定が例外を投げたら発行せず、次の発行にも進まない（%s）",
  async (_, route, n) => {
    const error = new Error(notAccepted);
    let calls = 0;
    const outcome = await write(route, () => {
      if (++calls === n) throw error;
      return true;
    }).catch((reason: unknown) => reason);
    expect.soft(commands()).toEqual([]);
    expect(_inspectOwnSaveCapturesForTests().activeCaptures).toBe(0);
    if (n < 3) expect(outcome).toBe(error);
    else {
      expect(outcome).toBeInstanceOf(IpcInvokeError);
      expect((outcome as IpcInvokeError).cause).toBe(error);
    }
    expect(h.read).not.toHaveBeenCalled();
  },
);

it.each(["editor", "receipt", "identity なし", "Electron でない"])(
  "記録の経路が違っても同じに止まる（%s）",
  async (mode) => {
    if (mode === "Electron でない") delete host.grimodex;
    open = false;
    const result = await write("基点なし", canDispatch, mode);
    expect.soft(commands()).toEqual([]);
    expect.soft(h.saveContent).not.toHaveBeenCalled();
    expect(result).toBe(SCENE_BODY_NOT_DISPATCHED);
  },
);

it("発行する payload に判定も印も含めない", async () => {
  for (const route of routes) {
    bridge.mockClear();
    await write(route);
    await write(route, canDispatch);
    expect(bridge).toHaveBeenCalledTimes(2);
    const guarded = bridge.mock.calls[1];
    expect(guarded).toHaveLength(2);
    expect(structuredClone(guarded)).toEqual(guarded);
    const [plainKeys, guardedKeys] = bridge.mock.calls.map(([, args]) => [
      Object.keys(args),
      Object.keys(args.payload),
      Object.keys(args.payload.body ?? args.payload),
    ]);
    expect(guardedKeys).toEqual(plainKeys);
  }
});

it.each(
  ["判定なし", "判定あり"].flatMap((mode) =>
    [
      ["成否不明", notAccepted],
      ["通信断", notAccepted],
      ["版", "version conflict deferred"],
      ["本文", "scene content conflict deferred"],
      ["伏線", "FORESHADOW_VERSION_MISMATCH deferred"],
      ["別の拒否", "rejected"],
    ].map(([kind, message]) => [`${mode}・${kind}`, mode, kind, message]),
  ),
)(
  "取り消しの対象外と確定しない拒否からは、通常の保存へ進まない（%s）",
  async (_, mode, kind, message) => {
    const error = new IpcInvokeError(
      revert,
      {
        code: "UNKNOWN",
        message,
        outcome: kind === "成否不明" ? "unknown" : "failed",
        retryable: false,
      },
      kind === "通信断" ? new Error(message) : undefined,
    );
    bridge.mockRejectedValueOnce(error);
    await expect(
      write("取り消し", mode === "判定あり" ? canDispatch : undefined),
    ).rejects.toBe(error);
    expect(commands()).toEqual([revert]);
  },
);
