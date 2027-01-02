// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { exportStoredSnippetText } from "@/features/export/exportPlainText";
import { buildMapJSON } from "@/features/map/mapExport";
import { copyWithAttribution } from "@/lib/clipboardAttribution";
import { SnippetExtractionDialog } from "./SnippetExtractionDialog";
import { SnippetContextMenu } from "./SnippetContextMenu";

vi.mock("@/lib/clipboardAttribution", async (original) => ({
  ...(await original<typeof import("@/lib/clipboardAttribution")>()),
  copyWithAttribution: vi.fn(async () => {}),
}));
vi.mock("@/features/map/hooks/useAddToMapBoards", () => ({
  useAddToMapBoards: () => ({ boards: [] }),
}));
vi.mock("@/components/ui/animated-overlay", () => ({
  AnimatedOverlay: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock("@/lib/gsap", async (original) => ({
  ...(await original<typeof import("@/lib/gsap")>()),
  celebrationBurst: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("区切り線で始まり区切り線で終わる保存 HTML は本文だけを出す", () => {
  expect(exportStoredSnippetText("<hr><p>一<br>二</p><hr>")).toBe("一\n二");
});

it("末尾が文字の強調の閉じタグでも、平文のタグ例は残す", () => {
  const memo = "<p> の閉じは </p>、強調は <em>x</em>";
  expect(exportStoredSnippetText(memo)).toBe(memo);
});

it.each([
  "<h2>題</h2>",
  "<blockquote><p>引用</p></blockquote>",
  "<ul><li><p>一</p></li></ul>",
  "<ol><li><p>一</p></li></ol>",
  "<pre><code>x</code></pre>",
  "<p>本文</p><hr>",
])(
  "ブロックの閉じタグで終わる保存 HTML は、タグを落として本文にする: %s",
  (html) => {
    expect(exportStoredSnippetText(html)).not.toContain("<");
  },
);

it.each([
  "段落には <p> を使う",
  "<p> は段落、<br> は改行",
  "<p>",
  "<blockquote> の中に <p>引用</p>",
  "<p> と </p> で囲む\n",
  "<hr> は区切り",
])(
  "断片に平文で保存したメモをそのままコピー・地図に書き出せる: %s",
  async (memo) => {
    let saved: string | undefined;
    const form = render(
      <SnippetExtractionDialog
        open
        initialContent=""
        messageId="m"
        messageRole="user"
        onSave={async (data) => {
          saved = data.content;
        }}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(form.getByTestId("snippet-title-input"), {
      target: { value: "タグのメモ" },
    });
    fireEvent.change(form.getByTestId("snippet-content-input"), {
      target: { value: memo },
    });
    await act(async () => {
      fireEvent.click(form.getByTestId("snippet-save-button"));
    });
    if (typeof saved !== "string") throw new Error("断片の本文が未保存です");
    expect(saved).toBe(memo);
    form.unmount();

    const snippet = {
      id: "s",
      projectId: "p",
      title: "タグのメモ",
      content: saved,
      tagsCache: null,
      sceneId: null,
      contentSource: "human",
      sourceChatMessageId: "m",
      usageCount: 0,
      version: 0,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    };
    const menu = render(
      <SnippetContextMenu
        snippet={snippet}
        x={0}
        y={0}
        onClose={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(menu.getByTestId("snippet-context-copy"));
    });
    const map = buildMapJSON(
      [
        {
          id: "s",
          type: "snippet",
          position: { x: 0, y: 0 },
          data: { title: snippet.title, content: saved },
        },
      ],
      [],
    );
    expect({
      copy: vi.mocked(copyWithAttribution).mock.calls[0][0],
      map: JSON.parse(map).nodes[0].data.content,
    }).toEqual({ copy: memo, map: memo });
  },
);
