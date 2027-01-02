// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import i18next from "@/lib/i18n";
import type { ChatMessage } from "../chatTypes";
import { AccessibleChatTranscriptDialog } from "./AccessibleChatTranscriptDialog";
import { star } from "../figure/chatFigure.fixture";

afterEach(async () => {
  cleanup();
  await i18next.changeLanguage("ja");
});

it("ページだけの返答は題と説明を読み上げる", async () => {
  await i18next.changeLanguage("ja");
  const page = {
    version: 1,
    kind: "html",
    title: "航路",
    summary: "島への道",
    html: "<p>海図</p>",
    refs: [],
  };
  render(
    <AccessibleChatTranscriptDialog
      messages={[
        {
          id: "reply",
          sessionId: "s",
          role: "assistant",
          content: "",
          createdAt: "",
          metadata: JSON.stringify({
            tool_calls: [null, { name: "show_page", page }],
          }),
        },
      ]}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "会話全文を読む" }));
  expect(screen.getByText("航路 島への道")).toBeInTheDocument();
  expect(screen.queryByText(/海図/)).toBeNull();
});

it("図を含む保存済み返事に、題・項目・線を遅延表示する", async () => {
  const base = star(3);
  const figure = {
    ...base,
    edges: base.edges.map((edge) => ({ ...edge, label: "connects" })),
  };
  const message: ChatMessage = {
    id: "figure",
    role: "assistant",
    sessionId: "session",
    createdAt: "2026-12-06T00:00:00Z",
    content: "図を作りました",
    metadata: JSON.stringify({
      tool_calls: [{ name: "show_figure", figure }],
    }),
  };
  render(<AccessibleChatTranscriptDialog messages={[message]} />);
  fireEvent.click(screen.getByRole("button", { name: "会話全文を読む" }));
  const dialog = screen.getByRole("dialog");
  expect(await within(dialog).findByText(figure.title)).toBeInTheDocument();
  for (const node of figure.nodes) {
    expect(within(dialog).getByText(node.name)).toBeInTheDocument();
  }
});

it.each([
  {
    language: "ja",
    open: "会話全文を読む",
    reason: "承認の返事が 30 分無かったため中断しました",
  },
  {
    language: "en",
    open: "Read full transcript",
    reason:
      "Stopped because there was no reply to the approval for 30 minutes.",
  },
])(
  "$language の会話全文では本文の後ろか本文の代わりに承認満了の理由を表示する",
  async ({ language, open, reason }) => {
    await i18next.changeLanguage(language);
    const empty: ChatMessage = {
      id: "empty",
      role: "assistant",
      sessionId: "session",
      createdAt: "2026-12-06T00:00:00Z",
      content: "",
      metadata: JSON.stringify({
        stopped: true,
        stop_reason: "approval_timeout",
      }),
    };
    render(
      <AccessibleChatTranscriptDialog
        messages={[
          empty,
          { ...empty, id: "body", content: "途中までの返答" },
          {
            ...empty,
            id: "stopped",
            content: "作者が止めた返答",
            metadata: JSON.stringify({ stopped: true, stop_reason: "stopped" }),
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: open }));
    const items = within(screen.getByRole("dialog")).getAllByRole("listitem");
    expect(within(items[0]!).getByText(reason)).toBeInTheDocument();
    expect(
      within(items[1]!).getByText(`途中までの返答 ${reason}`),
    ).toBeInTheDocument();
    expect(within(items[2]!).getByText("作者が止めた返答")).toBeInTheDocument();
  },
);
