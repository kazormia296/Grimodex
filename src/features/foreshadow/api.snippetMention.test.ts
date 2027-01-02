import { beforeEach, expect, it, vi } from "vitest";
import { auditChapter, evaluateSetupStrength, proposePastSetups } from "./api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";

const h = vi.hoisted(() => ({
  send: vi.fn(),
  visible: vi.fn(),
  spansLoaded: false,
}));
vi.mock("@/../electron/shared/readDomain/lib/codexMentionSpans", (load) => {
  h.spansLoaded = true;
  return load();
});
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: h.send,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: h.visible,
}));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));

const operation = (resourceId: string) => ({
  projectId: "p",
  expectedWorkspacePath: "/workspace",
  operationId: "operation",
  resourceId,
});

const spansLoadedWithApi = h.spansLoaded;
it("伏線 API の読込みだけでは HTML の言及を解析するモジュールを読まない", () => {
  expect(spansLoadedWithApi).toBe(false);
});

const intent =
  "@手書き" +
  ["v", "hidden-id", "missing"]
    .map(
      (id) =>
        `<span data-label="旧名" data-type="mention" data-id="${id}">@旧名</span>`,
    )
    .join("") +
  '<span data-codex-semantic-link="" data-codex-entry-label="秘名">文章</span>';

beforeEach(() => {
  useTreeStore.setState({ projectId: "p" });
  useCodexStore.setState({
    entries: [
      { id: "v", name: "今の名" },
      { id: "hidden-id", name: "秘名" },
    ],
  } as never);
  h.send.mockReset().mockResolvedValue({ text: "{}" });
  h.visible.mockReset().mockImplementation(async (ids, { sceneId }) => ({
    ids: sceneId === "first" ? ids : ["v", "missing"],
  }));
});

function check(sceneIds: (string | null)[], name = "@今の名") {
  const prompt = h.send.mock.calls[0]![0][0].content;
  expect(prompt).toContain(`@手書き${name}文章`);
  expect(prompt).not.toMatch(/秘名|旧名|hidden-id|missing|data-label/);
  expect(h.visible.mock.calls.map(([, options]) => options)).toEqual(
    sceneIds.map((sceneId) => ({ projectId: "p", sceneId })),
  );
}

it("提案は回収の場面で intent を読む", async () => {
  const req = {
    intent,
    payoffSceneId: "pay",
    payoffExcerpt: "文",
    pastScenes: [],
    relatedCodex: [],
  };
  await proposePastSetups(req, operation("foreshadow_propose_past_setups"));
  expect(h.spansLoaded).toBe(true);
  check(["pay"]);
  expect(req.intent).toBe(intent);
});

it.each([false, true])(
  "評価は設置の場面で intent と本文の名前を一緒に判定する（失敗=%s）",
  async (failed) => {
    if (failed) h.visible.mockRejectedValueOnce(new Error("DB"));
    const marks = [{ type: "foreshadowSetup", attrs: { setupId: "s" } }];
    const req = {
      setupId: "s",
      sceneId: "setup",
      content: JSON.stringify({
        type: "doc",
        content: [
          { type: "text", text: "文", marks },
          { type: "mention", attrs: { id: "v", label: "旧名" }, marks },
        ],
      }),
      foreshadowIntent: intent,
    };
    await evaluateSetupStrength(
      req,
      operation("foreshadow_evaluate_setup_strength"),
    );
    const name = failed ? "" : "@今の名";
    check(["setup"], name);
    expect(
      h.send.mock.calls[0][0][0].content.split("<<<Setup の文>>>\n")[1],
    ).toBe(`文${name}`);
  },
);

it("章の監査では本文が空の場面を含む全場面で許された名前だけを使う", async () => {
  const item = { id: "f", title: "題", intent };
  const req = {
    chapterId: "c",
    relatedCodex: [],
    existingForeshadows: [item],
    scenes: [
      { sceneId: "first", title: "一", orderIndex: 0, bodyText: "本文" },
      { sceneId: "last", title: "二", orderIndex: 1, bodyText: "" },
    ],
  };
  await auditChapter(req, operation("foreshadow_audit_chapter"));
  check(["first", "last"]);
  expect(item.intent).toBe(intent);
});
