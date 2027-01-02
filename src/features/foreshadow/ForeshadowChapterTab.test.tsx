// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import { ForeshadowChapterTab } from "./ForeshadowChapterTab";

const state = vi.hoisted(() => ({
  auditingChapterIds: new Set<string>(),
  auditResults: {} as Record<string, unknown[]>,
  auditUnreadableScenes: {} as Record<string, string[]>,
  auditChapter: vi.fn(),
}));
vi.mock("./foreshadowStore", () => ({ useForeshadowStore: () => state }));
vi.mock("./api", () => ({ getChapterForeshadowStats: vi.fn() }));
vi.mock("./CreateForeshadowDialog", () => ({
  CreateForeshadowDialog: () => null,
}));
vi.mock("@/features/tree/store", () => ({
  useSceneStore: () => ({
    nodes: [{ id: "ch", nodeType: "folder", parentId: null, title: "第一章" }],
  }),
}));

beforeEach(() => {
  state.auditResults = { ch: [] };
  state.auditUnreadableScenes = {};
});

it.each([
  ["ja", "本文を読み取れないため、次の場面は確認していません：雨の夜、(無題)"],
  [
    "en",
    "These scenes weren't checked because their text couldn't be read: 雨の夜, (Untitled)",
  ],
])(
  "章を畳んでいて候補が 0 件でも、確認していない場面の名前を出す (%s)",
  async (language, text) => {
    await i18next.changeLanguage(language);
    state.auditUnreadableScenes = { ch: ["雨の夜", ""] };
    render(<ForeshadowChapterTab />);
    expect(screen.getByRole("status")).toHaveTextContent(text);
  },
);

it("読み取れない場面が無ければ、何も出さない", () => {
  state.auditUnreadableScenes = { ch: [] };
  render(<ForeshadowChapterTab />);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});
