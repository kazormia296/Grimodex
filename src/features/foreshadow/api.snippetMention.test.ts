import { beforeEach, expect, it, vi } from "vitest";
import { auditChapter, evaluateSetupStrength, proposePastSetups } from "./api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { db } from "@/db/client";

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
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: h.visible,
}));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));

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
  await proposePastSetups(req);
  expect(h.spansLoaded).toBe(true);
  check(["pay"]);
  expect(req.intent).toBe(intent);
});

it.each(["setup", null, "failure"])(
  "評価は設置の場面で intent を読む: %s",
  async (sceneId) => {
    const where = vi.fn(async () => {
      if (sceneId === "failure") throw new Error("DB");
      return [{ sceneId }];
    });
    vi.spyOn(db, "select").mockReturnValueOnce({
      from: () => ({ where }),
    } as never);
    await evaluateSetupStrength({
      setupId: "s",
      setupExcerpt: "文",
      foreshadowIntent: intent,
    });
    expect(where).toHaveBeenCalledOnce();
    if (sceneId === "failure") check([], "");
    else check([sceneId]);
  },
);

it("章の監査では本文が空の場面を含む全場面で許された名前だけを使う", async () => {
  const item = { id: "f", title: "題", intent };
  await auditChapter({
    chapterId: "c",
    relatedCodex: [],
    existingForeshadows: [item],
    scenes: [
      { sceneId: "first", title: "一", orderIndex: 0, bodyText: "本文" },
      { sceneId: "last", title: "二", orderIndex: 1, bodyText: "" },
    ],
  });
  check(["first", "last"]);
  expect(item.intent).toBe(intent);
});
