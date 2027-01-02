import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewChronicleForeshadows } from "@/application/narrative-extraction/chronicleForeshadowReview";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import * as modelLimits from "@/features/chat/agent/modelLimits";
import { toChatMessageResult } from "@/features/chat/chatMessageResult";
import { FORESHADOW_REVIEW_RESPONSE_VERSION } from "@/prompts/reviewPromptVersions";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  mention,
  sceneBody,
} from "@/application/narrative-extraction/mentionExtraction.testSupport";
import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import {
  requestChronicleForeshadowReview,
  startChronicleExtraction,
} from "./chronicleExtractionApi";
import {
  resetChronicleExtractionStoreForTests,
  useChronicleExtractionStore,
} from "./chronicleExtractionStore";

const {
  extract,
  wire,
  nodes,
  rows,
  names,
  visible,
  send,
  chat,
  getRun,
  blocked,
  currentProject,
} = vi.hoisted(() => ({
  getRun: vi.fn(),
  blocked: vi.fn(),
  currentProject: vi.fn(),
  extract: vi.fn(),
  wire: vi.fn(),
  nodes: vi.fn(),
  rows: vi.fn(),
  names: vi.fn(),
  visible: vi.fn(),
  send: vi.fn(),
  chat: vi.fn(),
}));
vi.mock("@/application/narrative-extraction/chronicleForeshadowReview", {
  spy: true,
});
vi.mock("@/application/narrative-extraction/extractionCoordinator", () => ({
  runChronicleExtractionCoordinator: extract,
}));
vi.mock("@/application/narrative-extraction/artifactRepository", () => ({
  loadInlineJsonArtifact: async () => null,
}));
vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionGetRunReviewBundle: async () => ({
    runId: "run",
    projectId: "project",
    proposals: [],
  }),
}));
vi.mock("@/application/narrative-extraction/runRepository", () => ({
  getRun,
}));
vi.mock("@/features/foreshadow/api", () => ({
  readForeshadowListWithLabelsWire: wire,
}));
vi.mock("@/features/tree/api", () => ({
  listAllNodes: nodes,
  loadProjectNarrativeSourceRows: rows,
}));
vi.mock("@/application/narrative-extraction/mentionNames", () => ({
  readMentionNames: names,
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  visibleCodexForAi: visible,
}));
vi.mock("@/features/chat/chatStore", () => ({
  useChatStore: { getState: chat },
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: null }) },
}));
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: send,
}));
vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => ({}),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock(
  "@/application/narrative-extraction/aiTasks/narrativeAiTaskGuard",
  () => ({
    blockNarrativeAiTask: blocked,
  }),
);

const projectId = "project";
const request = {
  projectId,
  folderId: "folder",
  sceneIds: ["scene"],
  workspacePath: "workspace",
  openRevision: 1,
  authority: {
    projectId,
    currentProjectId: currentProject,
    workspacePath: "workspace",
    workspaceOpenRevision: 1,
  },
};
const document = {
  origin: {
    kind: "project-node",
    projectId,
    nodeId: "scene",
    sourceVersion: 1,
  },
  sourceKey: "project:scene:scene",
  title: "場面の題",
  orderIndex: 0,
  canonical: { text: "場面の本文", projection: { segments: [] } },
};
const result = {
  runId: "run",
  snapshot: {
    origin: { kind: "grimodex-project", projectId },
    documents: [document],
    language: "ja",
    digest: "sha256:snapshot",
  },
  proposals: [],
  savedProposals: [],
  savedProposalSetId: "set",
};
const bundle = {
  foreshadows: ["mixed", "private", "chat-only", "visible-note"].map((id) => ({
    project_id: projectId,
    id,
    title: `${id}の題`,
    intent: `${id}の意図`,
    notes: "伏線メモ",
  })),
  setups: [
    ["mixed", "hidden-note"],
    ["mixed", "scene"],
    ["private", "hidden-note"],
    ["chat-only", "excluded-note"],
    ["visible-note", "public-note"],
  ].map(([foreshadow_id, scene_id]) => ({
    foreshadow_id,
    scene_id,
    is_orphan: 0,
    ai_reasoning: "仕掛けの説明",
  })),
};
const tree = [
  { id: "scene", nodeType: "scene", projectId },
  ...["hidden-note", "excluded-note", "public-note"].map((id) => ({
    id,
    projectId,
    nodeType: "note",
    contextMode: id === "hidden-note" ? "hidden" : null,
    content: "ノート本文",
  })),
].map((node) => ({ ...node, archivedAt: null }));

const receive = vi.fn();
async function flushReviewStart() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await vi.dynamicImportSettled();
}
async function startWithReview() {
  const run = await startChronicleExtraction(request, receive);
  // 抽出が終わっても、見直しは作者が押すまで送らない。
  expect(reviewChronicleForeshadows).not.toHaveBeenCalled();
  expect(requestChronicleForeshadowReview(run.runId)).toBe(true);
  await flushReviewStart();
  expect(reviewChronicleForeshadows).toHaveBeenCalledOnce();
  await vi.mocked(reviewChronicleForeshadows).mock.results[0].value;
  return run;
}

beforeEach(() => {
  vi.resetAllMocks();
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  getRun.mockResolvedValue({ run: { status: "completed", coverageJson: {} } });
  blocked.mockReturnValue(false);
  currentProject.mockReturnValue(projectId);
  extract.mockResolvedValue(result);
  wire.mockResolvedValue(bundle);
  nodes.mockResolvedValue(tree);
  rows.mockResolvedValue([{ nodeId: "scene", version: 1, content: "{}" }]);
  names.mockResolvedValue([]);
  visible.mockResolvedValue({ ids: [] });
  chat.mockReturnValue({
    activeProjectId: projectId,
    activeSessionId: "session",
    excludedAutoEntryIds: ["excluded-note"],
  });
  send.mockResolvedValue({
    text: JSON.stringify({
      version: FORESHADOW_REVIEW_RESPONSE_VERSION,
      candidates: [],
    }),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetChronicleExtractionStoreForTests();
  setCurrentWorkspaceIdentity(null);
});

it("年表の抽出完了後に一度だけ、場面と除外されない伏線を送る", async () => {
  const completed = vi.fn();
  extract.mockImplementationOnce(async () => {
    await Promise.resolve();
    completed();
    return result;
  });
  const run = await startWithReview();
  expect(send).toHaveBeenCalledOnce();
  expect(completed).toHaveBeenCalledBefore(send);
  const [[message], audit] = send.mock.calls[0];
  expect(audit).toEqual({
    projectId,
    pathId: "foreshadow_audit_chapter",
    ipcDispatchGuard: {
      allow: expect.any(Function),
      cancellationReason: "send-authority-lost",
    },
  });
  expect(audit.ipcDispatchGuard.allow()).toBe(true);
  expect(receive).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ ok: true }),
  );
  expect(message.content).toContain("場面の本文");
  expect(message.content).toContain("mixedの題");
  expect(message.content).toContain("visible-noteの意図");
  expect(message.content).not.toMatch(
    /private|chat-only|hidden-note|excluded-note|伏線メモ|仕掛けの説明|ノート本文/,
  );
  expect(run).toEqual({ runId: "run" });
  expect(reviewChronicleForeshadows).toHaveResolvedWith(
    expect.objectContaining({
      ok: true,
      sentForeshadowIds: ["mixed", "visible-note"],
    }),
  );
});

it.each([
  [
    "仕掛け一覧の欠損",
    () => wire.mockResolvedValue({ foreshadows: bundle.foreshadows }),
  ],
  ["仕掛けの読取失敗", () => wire.mockRejectedValue(new Error())],
  [
    "孤立状態の欠損",
    () =>
      wire.mockResolvedValue({
        ...bundle,
        setups: bundle.setups.map((setup) => ({
          ...setup,
          is_orphan: undefined,
        })),
      }),
  ],
  [
    "アーカイブ状態の欠損",
    () =>
      nodes.mockResolvedValue(
        tree.map((node) =>
          node.id === "public-note" ? { ...node, archivedAt: undefined } : node,
        ),
      ),
  ],
  [
    "抽出場面がアーカイブ済み",
    () =>
      nodes.mockResolvedValue(
        tree.map((node) =>
          node.id === "scene" ? { ...node, archivedAt: "2026-12-01" } : node,
        ),
      ),
  ],
  [
    "不明な仕掛け先の種別",
    () =>
      nodes.mockResolvedValue(
        tree.map((node) =>
          node.id === "hidden-note" ? { ...node, nodeType: "folder" } : node,
        ),
      ),
  ],
  ["仕掛け先の欠損", () => nodes.mockResolvedValue(tree.slice(0, -1))],
  ["ノートの読取失敗", () => nodes.mockRejectedValue(new Error())],
  [
    "ノート状態の欠損",
    () =>
      nodes.mockResolvedValue(
        tree.map((node) => ({ ...node, contextMode: undefined })),
      ),
  ],
  [
    "会話の除外の欠損",
    () => chat.mockReturnValue({ activeProjectId: projectId }),
  ],
  [
    "再確認時の読取失敗",
    () => wire.mockResolvedValueOnce(bundle).mockRejectedValue(new Error()),
  ],
] as const)("%s では invalid-input で見直しの送信は 0 回", async (_, fail) => {
  fail();
  const run = await startWithReview();
  expect(send).not.toHaveBeenCalled();
  expect(run).toEqual({ runId: "run" });
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "invalid-input",
  });
});

it.each(["over-estimate", "undecided-band"])(
  "伏線の見直し：%s では AI への送信口を呼ばない",
  async (reason) => {
    if (reason === "over-estimate") {
      extract.mockResolvedValueOnce({
        ...result,
        snapshot: {
          ...result.snapshot,
          documents: [
            {
              ...document,
              canonical: {
                text: "あ".repeat(100_001),
                projection: { segments: [] },
              },
            },
          ],
        },
      });
    } else {
      const caps = modelLimits.resolveModelCapabilities("");
      vi.spyOn(modelLimits, "resolveModelCapabilities").mockReturnValueOnce({
        ...caps,
        maxOutputTokens: 32_000,
      });
    }
    await startWithReview();
    expect(send).not.toHaveBeenCalled();
    expect(
      useChronicleExtractionStore.getState().foreshadowReview,
    ).toMatchObject({ ok: false, reason });
  },
);

it("伏線の見直し：出力上限で途切れた返答は truncated として表示に届く", async () => {
  send.mockResolvedValueOnce(
    toChatMessageResult({
      stopReason: "max_tokens",
      blocks: [{ type: "text", content: '{"candidates":[' }],
    }),
  );
  await startWithReview();
  expect(send).toHaveBeenCalledOnce();
  expect(useChronicleExtractionStore.getState().foreshadowReview).toEqual({
    ok: false,
    reason: "truncated",
  });
});

it("送信直前に除外が変われば送らない", async () => {
  nodes
    .mockResolvedValueOnce(tree)
    .mockResolvedValue(
      tree.map((node) => ({ ...node, contextMode: "hidden" })),
    );
  await startWithReview();
  expect(send).not.toHaveBeenCalled();
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "changed",
  });
});

it("見直しの応答待ちに開き直した作業場には利用量を記録しない", async () => {
  send.mockImplementationOnce(async () => {
    setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
    return { text: "{}" };
  });
  await startWithReview();
  expect(send).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
  expect(recordAiUsage).not.toHaveBeenCalled();
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "changed",
  });
});

it("見直しの送信失敗で年表の完了結果を変えない", async () => {
  send.mockRejectedValueOnce(new Error());
  await expect(startWithReview()).resolves.toEqual({
    runId: "run",
  });
  expect(reviewChronicleForeshadows).toHaveResolvedWith({
    ok: false,
    reason: "send-failed",
  });
});

it.each(["製品の呼び出し", "非 AI", "getRun 失敗", "未完了"])(
  "%s では見直しを始めない",
  async (kind) => {
    if (kind === "getRun 失敗") getRun.mockRejectedValueOnce(new Error());
    if (kind === "未完了")
      getRun.mockResolvedValueOnce({
        run: { status: "running", coverageJson: {} },
      });
    if (kind === "製品の呼び出し") await startChronicleExtraction(request);
    else
      await startChronicleExtraction(
        { ...request, useAi: kind !== "非 AI" },
        receive,
      );
    await flushReviewStart();
    expect(reviewChronicleForeshadows).not.toHaveBeenCalled();
    expect(wire).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  },
);

it("予約後に作業場が替わったら見直しを始めない", async () => {
  await startChronicleExtraction(request, receive);
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
  await flushReviewStart();
  expect(reviewChronicleForeshadows).not.toHaveBeenCalled();
  expect(receive).not.toHaveBeenCalled();
});

it("公開の仕掛けがあっても放棄した伏線は指示文にも送信 ID にも含めない", async () => {
  wire.mockResolvedValue({
    ...bundle,
    foreshadows: bundle.foreshadows.map((row) => ({
      ...row,
      abandoned: row.id === "mixed" ? 1 : 0,
    })),
  });
  await startWithReview();
  const instruction = send.mock.calls[0][0][0].content;
  expect(instruction).not.toContain("mixed");
  expect(instruction).toContain("visible-noteの題");
  expect(receive).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ sentForeshadowIds: ["visible-note"] }),
  );
});

it("仕掛けが 0 件の伏線だけを外す", async () => {
  wire.mockResolvedValue({
    ...bundle,
    setups: bundle.setups.filter((s) => s.foreshadow_id !== "mixed"),
  });
  await startWithReview();
  expect(send.mock.calls[0][0][0].content).not.toContain("mixedの題");
  expect(receive).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ sentForeshadowIds: ["visible-note"] }),
  );
});

it("孤立した場面の仕掛けは公開の根拠にしない", async () => {
  wire.mockResolvedValue({
    ...bundle,
    setups: bundle.setups.map((s) =>
      s.scene_id === "scene" ? { ...s, is_orphan: 1 } : s,
    ),
  });
  await startWithReview();
  expect(send.mock.calls[0][0][0].content).not.toContain("mixedの題");
  expect(receive).toHaveBeenCalledWith(
    "run",
    expect.objectContaining({ sentForeshadowIds: ["visible-note"] }),
  );
});

it.each(["scene", "note"])(
  "アーカイブ済みの %s にも仕掛けがある伏線だけを外す",
  async (nodeType) => {
    nodes.mockResolvedValue([
      ...tree,
      {
        id: "archive",
        nodeType,
        projectId,
        contextMode: null,
        archivedAt: "2026-12-01",
      },
    ]);
    wire.mockResolvedValue({
      ...bundle,
      setups: [
        ...bundle.setups,
        { foreshadowId: "mixed", sceneId: "archive", isOrphan: false },
      ],
    });
    await startWithReview();
    expect(send.mock.calls[0][0][0].content).not.toContain("mixedの題");
    expect(receive).toHaveBeenCalledWith(
      "run",
      expect.objectContaining({ sentForeshadowIds: ["visible-note"] }),
    );
  },
);

it("再読時に会話の除外が変われば送らない", async () => {
  chat.mockReturnValueOnce({
    activeProjectId: projectId,
    activeSessionId: "session",
    excludedAutoEntryIds: [],
  });
  await startWithReview();
  expect(send).not.toHaveBeenCalled();
  expect(receive).toHaveBeenCalledWith("run", { ok: false, reason: "changed" });
});

it.each(["作業場", "作品", "方針", "会話の除外"])(
  "監査待ちに%sが変われば IPC 送信を止める",
  async (kind) => {
    const dispatch = vi.fn();
    const cancel = vi.fn();
    send.mockImplementationOnce(async (_, audit) => {
      await Promise.resolve();
      if (kind === "作業場")
        setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
      if (kind === "作品") currentProject.mockReturnValue("other");
      if (kind === "方針") blocked.mockReturnValue(true);
      if (kind === "会話の除外")
        chat.mockReturnValue({
          activeProjectId: projectId,
          activeSessionId: "session",
          excludedAutoEntryIds: ["public-note"],
        });
      if (audit.ipcDispatchGuard && !audit.ipcDispatchGuard.allow()) {
        const reason = audit.ipcDispatchGuard.cancellationReason;
        cancel(reason);
        blocked.mockReturnValue(false);
        throw new Error(reason);
      }
      return dispatch();
    });
    await startWithReview();
    expect(send).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(recordAiUsage).not.toHaveBeenCalled();
    const reason = kind === "方針" ? "blocked" : "changed";
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(reviewChronicleForeshadows).toHaveResolvedWith({
      ok: false,
      reason,
    });
  },
);

it("応答待ちに作品だけが変われば元の作品に利用量を記録する", async () => {
  send.mockImplementationOnce(async () => {
    currentProject.mockReturnValue("other");
    return { text: "{}", inputTokens: 9, outputTokens: 2 };
  });
  await startWithReview();
  expect(recordAiUsage).toHaveBeenCalledWith(
    expect.objectContaining({ projectId, tokensIn: 9, tokensOut: 2 }),
  );
  expect(receive).not.toHaveBeenCalled();
});

it("画面の購読を閉じた間の結果を、同じ年表を開き直したときに読める", async () => {
  const close = useChronicleExtractionStore.subscribe(vi.fn());
  const run = await startChronicleExtraction(request, receive);
  expect(requestChronicleForeshadowReview(run.runId)).toBe(true);
  close();
  await flushReviewStart();
  await vi.mocked(reviewChronicleForeshadows).mock.results[0].value;
  const store = useChronicleExtractionStore.getState();
  store.clearIfScopeMismatch(request);
  store.setProjection({ ...store.projection! });
  expect(useChronicleExtractionStore.getState().foreshadowReview).toEqual(
    expect.objectContaining({ ok: true, outcome: "no-candidates" }),
  );
  store.setProjection({ ...store.projection!, runId: "another" });
  expect(useChronicleExtractionStore.getState().foreshadowReview).toBeNull();
});

it("抽出は見直し開始前に戻り、見直し中の同じ Run は二重送信しない", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const returned = vi.fn();
  send.mockImplementationOnce(async () => {
    await pending;
    return { text: "{}" };
  });
  const second = vi.fn();
  receive.mockRejectedValueOnce(new Error());
  const first = startChronicleExtraction(request, receive).then(returned);
  try {
    await vi.waitFor(() =>
      expect(returned).toHaveBeenCalledWith({ runId: "run" }),
    );
    expect(requestChronicleForeshadowReview("run")).toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(returned).toHaveBeenCalledBefore(reviewChronicleForeshadows);
    await startChronicleExtraction(request, receive);
    await startChronicleExtraction(request, second);
    // 見直し中の同じ Run は、作者が押しても二重に送らず、受取口だけ合わせる。
    expect(requestChronicleForeshadowReview("run")).toBe(true);
    await flushReviewStart();
    expect(reviewChronicleForeshadows).toHaveBeenCalledOnce();
    expect(receive).not.toHaveBeenCalled();
  } finally {
    finish();
    await first;
    await vi.mocked(reviewChronicleForeshadows).mock.results[0]?.value;
  }
  expect(receive).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(second.mock.calls[0]).toEqual(receive.mock.calls[0]);
});

it("見直しの例外で確定を取り消さず同じ Run の予約を解放する", async () => {
  vi.mocked(reviewChronicleForeshadows).mockRejectedValueOnce(new Error());
  await expect(startChronicleExtraction(request, receive)).resolves.toEqual({
    runId: "run",
  });
  expect(requestChronicleForeshadowReview("run")).toBe(true);
  await flushReviewStart();
  expect(useChronicleExtractionStore.getState().foreshadowReview).toEqual({
    ok: false,
    reason: "send-failed",
  });
  expect(receive).not.toHaveBeenCalled();
  await startChronicleExtraction(request, receive);
  // 失敗した見直しは、作者が次の申し出を押したときに消える。
  expect(requestChronicleForeshadowReview("run")).toBe(true);
  expect(useChronicleExtractionStore.getState().foreshadowReview).toBeNull();
  await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
  expect(reviewChronicleForeshadows).toHaveBeenCalledTimes(2);
});

it("別の抽出の申し出は押しても送らず、同じ申し出は二度送らない", async () => {
  const run = await startChronicleExtraction(request, receive);
  expect(requestChronicleForeshadowReview("other-run")).toBe(false);
  expect(requestChronicleForeshadowReview(run.runId)).toBe(true);
  expect(requestChronicleForeshadowReview(run.runId)).toBe(false);
  await flushReviewStart();
  expect(reviewChronicleForeshadows).toHaveBeenCalledOnce();
});

it("本文の言及は、AI に見せない名前を空にし、見せる名前だけを残して送る", async () => {
  const body = sceneBody([
    mention("秘密の人物", undefined, "item-secret"),
    "と",
    mention("葉", undefined, "item-leaf"),
    "が鐘を鳴らす。",
  ]);
  const built = await buildNarrativeCorpusSnapshot({
    snapshotId: "snapshot-scene",
    language: "ja",
    origin: { kind: "grimodex-project", projectId },
    documents: [
      {
        sourceKey: "project:scene:scene",
        parentSourceKey: null,
        title: "場面の題",
        orderIndex: 0,
        proseMirrorJson: body,
        origin: {
          kind: "project-node",
          projectId,
          nodeId: "scene",
          sourceVersion: 1,
          sourceUpdatedAt: "2026-09-05T00:00:00.000Z",
          sourceUri: null,
        },
      },
    ],
    omissions: [],
    createdAt: "2026-09-05T00:00:00.000Z",
  });
  if (!built.ok) throw new Error("test snapshot must build");
  // 前の試験の保留中の見直しと混ざらないよう、別の Run にする。
  extract.mockResolvedValueOnce({
    ...result,
    runId: "run-mention",
    snapshot: built.snapshot,
  });
  rows.mockResolvedValue([{ nodeId: "scene", version: 1, content: body }]);
  names.mockResolvedValue([
    { id: "item-secret", name: "秘密の人物" },
    { id: "item-leaf", name: "葉" },
  ]);
  visible.mockResolvedValue({ ids: ["item-leaf"] });
  await startWithReview();
  // 前の試験から遅れて届いた送信を除き、この Run の送信で本文を確かめる。
  const sent = send.mock.calls.map(
    ([messages]) => messages[0].content as string,
  );
  expect(sent.some((text) => text.includes("と@葉が鐘を鳴らす。"))).toBe(true);
  expect(sent.every((text) => !text.includes("秘密の人物"))).toBe(true);
});

it("読んだ後に場面の版が変わったら、古い本文を送らない", async () => {
  rows.mockResolvedValue([{ nodeId: "scene", version: 2, content: "{}" }]);
  const run = await startChronicleExtraction(request, receive);
  expect(requestChronicleForeshadowReview(run.runId)).toBe(true);
  await vi.waitFor(() =>
    expect(receive).toHaveBeenCalledWith(run.runId, {
      ok: false,
      reason: "changed",
    }),
  );
  expect(send).not.toHaveBeenCalled();
});
