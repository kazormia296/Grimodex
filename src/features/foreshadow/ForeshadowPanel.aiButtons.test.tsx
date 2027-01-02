// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { normalizeSetupRow } from "@/../electron/shared/readDomain/features/foreshadow/readRows";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useCodexStore } from "@/features/codex/codexStore";
import { beginNoteExclusion } from "@/features/tree/noteAiVisibility";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import * as api from "./api";
import { ForeshadowPanel } from "./ForeshadowPanel";
import { useForeshadowStore } from "./foreshadowStore";

const h = vi.hoisted(() => ({
  placements: vi.fn(),
  project: vi.fn(),
  node: vi.fn(),
  save: vi.fn(),
  body: vi.fn(),
  bodies: vi.fn(),
  codex: vi.fn(),
  send: vi.fn(),
}));
vi.mock("@/db/client", async () => {
  const { createCoreReadDb } =
    await import("@/../electron/shared/readDomain/core/readDb");
  return { db: createCoreReadDb(h.placements) };
});
vi.mock("@/features/tree/api", () => ({
  getNode: h.node,
  loadSceneFull: h.body,
  loadSceneContents: h.bodies,
}));
vi.mock("@/features/editor/editorSaveRegistry", () => ({ saveScene: h.save }));
vi.mock("@/features/project/api", () => ({ getProject: h.project }));
vi.mock("@/features/codex/rustMatcher", () => ({
  findMentionedEntriesAsync: async () => [],
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexForAi: h.codex,
}));
vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: h.send,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

const item = {
  ...api.normalizeForeshadowRow({
    id: "f",
    projectId: "p",
    title: "題",
    intent: "伏線の意図です",
    payoffSceneId: "pay",
  }),
  label: "seeded" as const,
  setupCount: 1,
};
const setup = normalizeSetupRow({
  id: "s",
  foreshadowId: "f",
  sceneId: "source",
  fromPos: 9000,
  toPos: 9010,
});
const scene = ["f", 0, "p", null, "scene", null, "source"];
const hidden = ["f", 0, "p", null, "note", "hidden", "note"];
const text = (text: string) => ({ type: "text", text });
const marks = [{ type: "foreshadowSetup", attrs: { setupId: "s" } }];
const marked = (value: string) => ({ ...text(value), marks });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
function saved(...content: unknown[]) {
  return { projectId: "p", content: JSON.stringify({ type: "doc", content }) };
}
const evaluate = "foreshadow-setup-evaluate-s";
const propose = "foreshadow-propose-setups-f";

beforeEach(() => {
  vi.resetAllMocks();
  publishCurrentProjectId("p");
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  useTreeStore.setState({
    projectId: "p",
    activeSceneId: "source",
    nodes: [
      { id: "source", nodeType: "scene", parentId: null, sortOrder: "a0" },
      { id: "pay", nodeType: "scene", parentId: null, sortOrder: "a1" },
      { id: "note", nodeType: "note", contextMode: "mentioned" },
    ] as TreeNodeData[],
  });
  useCodexStore.setState({
    entries: [
      { id: "v", name: "現名" },
      { id: "private-id", name: "秘名" },
    ],
  } as never);
  useForeshadowStore.getState().resetForProject();
  vi.spyOn(api, "listForeshadowsWithLabels").mockResolvedValue({
    items: [item],
    sceneInfoBySceneId: {},
    setupScenesByForeshadowId: {},
  });
  vi.spyOn(api, "listSetups").mockResolvedValue([setup]);
  vi.spyOn(api, "updateSetup").mockResolvedValue(item);
  h.project.mockResolvedValue({ language: "ja" });
  h.node.mockResolvedValue({ nodeType: "scene" });
  h.body.mockResolvedValue(
    saved(paragraph(text("前方"), marked("仕掛け"), text("後方"))),
  );
  h.bodies.mockResolvedValue(
    new Map([
      ["source", "場面"],
      ["pay", "隣の場面"],
    ]),
  );
  h.placements.mockResolvedValue({ rows: [scene] });
  h.codex.mockResolvedValue({
    ids: ["v"],
    suppressed: [],
    summaries: new Map(),
  });
  const score = { strength: "subtle", reasoning: "理由" };
  h.send.mockResolvedValue({
    text: JSON.stringify({
      careful: score,
      casual: score,
      skim: score,
      candidates: [],
    }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

async function expand() {
  render(<ForeshadowPanel />);
  fireEvent.click(await screen.findByTestId("foreshadow-expand-f"));
  await waitFor(() =>
    expect(useForeshadowStore.getState().setupsByForeshadowId.f).toBeDefined(),
  );
}

async function click(id = evaluate) {
  await expand();
  const button = screen.getByTestId(id);
  expect(button).toBeEnabled();
  // 遅延 import 中も、DOM の再描画でなく実際の処理の完了を待つ。
  await act(async () => {
    fireEvent.click(button);
    const busy = () => {
      const state = useForeshadowStore.getState();
      return (
        state.evaluatingSetupIds.size || state.proposingForForeshadowIds.size
      );
    };
    if (!busy()) return;
    await new Promise<void>((resolve) => {
      const unsubscribe = useForeshadowStore.subscribe(() => {
        if (busy()) return;
        unsubscribe();
        resolve();
      });
    });
  });
  expect(button).toBeEnabled();
}

function prompt(): string {
  expect(h.send).toHaveBeenCalledOnce();
  return h.send.mock.calls[0][0][0].content;
}

function excerpt() {
  return prompt().split("【伏線テキスト】\n")[1];
}

it("AI評価は位置がずれていても、保存後の印と同じ場面の前後だけを送る", async () => {
  await click();
  expect(excerpt()).toBe(
    "<<<前の文>>>\n前方\n<<<Setup の文>>>\n仕掛け\n<<<後の文>>>\n後方",
  );
  expect(prompt()).toContain("伏線の意図です");
  expect(prompt()).not.toContain("隣の場面");
  expect(h.save).toHaveBeenCalledWith("source");
  expect(h.save).toHaveBeenCalledBefore(h.body);
  expect(h.body).toHaveBeenCalledExactlyOnceWith("source");
  expect(api.updateSetup).toHaveBeenCalledOnce();
});

it("変換後の前後各500字は絵文字を分けず、長い印は切らない", async () => {
  const before = "🌙" + "前".repeat(499);
  const after = "後".repeat(499) + "🌟";
  const main = "印".repeat(600);
  h.body.mockResolvedValue(
    saved(paragraph(text("外" + before), marked(main), text(after + "外"))),
  );
  await click();
  expect(excerpt()).toBe(
    `<<<前の文>>>\n${before}\n<<<Setup の文>>>\n${main}\n<<<後の文>>>\n${after}`,
  );
});

it("離れた印の間は省き、隣り合う印や段落を保つ。前後がなければ英語の中央見出しだけ", async () => {
  h.project.mockResolvedValue({ language: "en" });
  h.body.mockResolvedValue(
    saved(
      paragraph(marked("one"), marked("!"), text("skip"), marked("two")),
      paragraph(marked("three")),
    ),
  );
  await click();
  expect(prompt().split("[Foreshadowing text]\n")[1]).toBe(
    "<<<Setup text>>>\none!\n…\ntwo\nthree",
  );
});

it("見出しと同じ記号があれば全見出しの記号を揃えて増やし、本文は変えない", async () => {
  h.project.mockResolvedValue({ language: "en" });
  h.body.mockResolvedValue(
    saved(
      paragraph(
        text("<<<Setup text>>>"),
        marked("<<<<Text after>>>>"),
        text("end"),
      ),
    ),
  );
  await click();
  expect(prompt().split("[Foreshadowing text]\n")[1]).toBe(
    "<<<<<Text before>>>>>\n<<<Setup text>>>\n<<<<<Setup text>>>>>\n<<<<Text after>>>>\n<<<<<Text after>>>>>\nend",
  );
});

it.each([false, true])(
  "ノートの前・印・後の言及は許可された現名だけにする（判定失敗=%s）",
  async (failed) => {
    const mention = (id: string) => ({
      type: "mention",
      attrs: { id, label: "旧名" },
    });
    const pair = [mention("v"), mention("private-id")];
    h.placements.mockResolvedValue({
      rows: [["f", 0, "p", null, "note", "suppress", "source"]],
    });
    h.node.mockResolvedValue({ nodeType: "note", contextMode: "suppress" });
    h.body.mockResolvedValue(
      saved(
        paragraph(
          text("前"),
          ...pair,
          marked("印"),
          ...pair.map((node) => ({ ...node, marks })),
          { type: "ruby", attrs: { base: "月", annotation: "つき" }, marks },
          text("後"),
          ...pair,
        ),
      ),
    );
    if (failed) h.codex.mockRejectedValue(new Error("names"));
    await click();
    const name = failed ? "" : "@現名";
    expect(excerpt()).toBe(
      `<<<前の文>>>\n前${name}\n<<<Setup の文>>>\n印${name}月\n<<<後の文>>>\n後${name}`,
    );
    expect(prompt()).not.toMatch(/秘名|旧名|private-id|つき/);
    expect(h.codex).toHaveBeenCalledWith(["v", "private-id"], {
      projectId: "p",
      sceneId: "source",
    });
  },
);

it("孤立した Setup は AI評価を押せない", async () => {
  vi.mocked(api.listSetups).mockResolvedValue([{ ...setup, isOrphan: true }]);
  await expand();
  expect(screen.getByTestId(evaluate)).toBeDisabled();
});

it("対象の印が保存済みの本文になければ送らず評価失敗を通知する", async () => {
  h.body.mockResolvedValue(
    saved(
      paragraph({
        ...text("別の印"),
        marks: [{ type: "foreshadowSetup", attrs: { setupId: "other" } }],
      }),
    ),
  );
  await click();
  expect(h.send).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    "AI評価の取得に失敗しました",
  );
});

it("見える場面もあるが評価対象が除外ノートならその旨だけを知らせる", async () => {
  h.placements.mockResolvedValue({ rows: [scene, hidden] });
  vi.mocked(api.listSetups).mockResolvedValue([{ ...setup, sceneId: "note" }]);
  h.node.mockResolvedValue({ nodeType: "note", contextMode: "hidden" });
  await click();
  expect(h.send).not.toHaveBeenCalled();
  expect(h.body).not.toHaveBeenCalled();
  expect(toast.info).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
    id: "inlineAi.noteHidden",
  });
  expect(toast.error).not.toHaveBeenCalled();
});

it("手動のみのノートは評価できる", async () => {
  h.placements.mockResolvedValue({
    rows: [["f", 0, "p", null, "note", "suppress", "source"]],
  });
  h.node.mockResolvedValue({ nodeType: "note", contextMode: "suppress" });
  await click();
  expect(prompt()).toContain("伏線の意図です");
});

it("別作品の本文を評価しない", async () => {
  h.body.mockResolvedValue({
    ...saved(paragraph(marked("別作品"))),
    projectId: "other",
  });
  await click();
  expect(h.send).not.toHaveBeenCalled();
});

it("回収先の本文の行が無ければ提案しない", async () => {
  h.bodies.mockResolvedValue(new Map([["source", "場面"]]));
  await click(propose);
  expect(h.send).not.toHaveBeenCalled();
});

it("Setup がまだ無くても提案できる", async () => {
  h.placements.mockResolvedValue({
    rows: [["f", null, null, null, null, null, null]],
  });
  vi.mocked(api.listSetups).mockResolvedValue([]);
  await click(propose);
  expect(prompt()).toContain("伏線の意図です");
});

describe.each([evaluate, propose])("%s", (button) => {
  it("除外ノートだけなら送らず、理由を一度だけ知らせる", async () => {
    h.placements.mockResolvedValue({ rows: [hidden, hidden] });
    vi.mocked(api.listSetups).mockResolvedValue([
      { ...setup, sceneId: "note" },
    ]);
    h.node.mockImplementation(async (id) =>
      id === "note"
        ? { nodeType: "note", contextMode: "hidden" }
        : { nodeType: "scene" },
    );
    await click(button);
    expect(h.send).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      "この伏線の Setup は「AI から除外」のノートだけにあるため、AI に送りません。AI を使う時は、そのノートの「AI コンテキスト設定」を変えてください。",
      { id: "foreshadow.store.setupsHidden" },
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("見える場面もあれば送れる", async () => {
    h.placements.mockResolvedValue({ rows: [scene, hidden] });
    await click(button);
    expect(prompt()).toContain("伏線の意図です");
  });

  it("IPC直前の除外で止まる", async () => {
    await click(button);
    const guard = h.send.mock.calls[0][1].ipcDispatchGuard;
    expect(guard.allow()).toBe(true);
    const finish = beginNoteExclusion("note");
    try {
      expect(guard.allow()).toBe(false);
    } finally {
      finish();
    }
    useTreeStore.setState(({ nodes }) => ({
      nodes: nodes.map((n) =>
        n.id === "note" ? { ...n, contextMode: "hidden" } : n,
      ),
    }));
    expect(guard.allow()).toBe(false);
  });

  it.each(["可視性", "本文", "保存"])("%sの失敗で送らない", async (source) => {
    const read =
      source === "可視性"
        ? h.placements
        : source === "保存"
          ? h.save
          : button === evaluate
            ? h.body
            : h.bodies;
    read.mockRejectedValueOnce(new Error("failed"));
    await click(button);
    expect(h.send).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it.each(["作品の往復", "作業場の開き直し"])(
    "依頼文の準備中の%sで送らない",
    async (change) => {
      h.project.mockImplementationOnce(async () => {
        if (change === "作品の往復") {
          publishCurrentProjectId("other");
          publishCurrentProjectId("p");
        } else {
          setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
        }
        return { language: "ja" };
      });
      await click(button);
      expect(h.send).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it.each(["開始時", "依頼文の準備中"])(
    "%sに除外を保存中なら送らない",
    async (when) => {
      let finish: (() => void) | undefined;
      if (when === "開始時") finish = beginNoteExclusion("note");
      else
        h.project.mockImplementationOnce(async () => {
          finish = beginNoteExclusion("note");
          return { language: "ja" };
        });
      try {
        await click(button);
        expect(h.send).not.toHaveBeenCalled();
      } finally {
        finish?.();
      }
    },
  );
});
