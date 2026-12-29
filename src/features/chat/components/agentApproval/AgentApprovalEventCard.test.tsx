// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentApprovalCard as Card,
  AgentApprovalGetResult,
} from "@/../electron/shared/agentApprovalWire";
import { buildAgentApprovalEventUpdateCard } from "@/../electron/main/agentApprovalEventCard";
import AgentApprovalCard from "./AgentApprovalCard";
import type { AgentApprovalCardApi } from "./useAgentApprovalCard";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ja" } }),
}));
vi.mock("@/features/chronicle/api", () => ({
  getProjectCalendar: vi.fn(),
  calendarFromRow: vi.fn(),
}));

const eventId = "event-1";
const beforeTitle = "出発";
const afterTitle = "到着";

function eventUpdateCard(): Card {
  const result = buildAgentApprovalEventUpdateCard({
    eventId,
    refLabels: new Map(),
    preview: {
      status: "preview",
      classification: "needs-approval",
      approvalFields: [{ eventId, path: "/title" }],
      touchedFields: [
        { eventId, path: "/title" },
        { eventId, path: "/note" },
      ],
      eventTitle: beforeTitle,
      plannedState: {
        fields: [
          { path: "/title", before: beforeTitle, after: afterTitle },
          { path: "/note", before: null, after: "A note" },
        ],
      },
    },
  });
  if (result.kind !== "card") throw new Error("Expected an event update card");
  return result.card;
}

function api(card: Card): AgentApprovalCardApi {
  const result: AgentApprovalGetResult = {
    kind: "awaiting",
    interactionId: "interaction-1",
    executionId: "execution-1",
    chatMessageId: "message-1",
    toolCallId: "tool-1",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    card,
  };
  return {
    get: vi.fn(async () => result),
    answer: vi.fn<AgentApprovalCardApi["answer"]>(async () => "accepted"),
    onChanged: vi.fn(() => () => undefined),
  };
}

afterEach(cleanup);

describe("AgentApprovalCard event update", () => {
  it("groups updates in planned order and protects fields without an owner", async () => {
    const card: Card = {
      layout: "fields",
      toolName: "update_event",
      target: { id: eventId, label: beforeTitle },
      fields: [
        { field: "note", owner: "ai", before: null, after: null },
        { field: "title", owner: "protected", before: null, after: null },
        { field: "kind", owner: "ai", before: null, after: null },
        { field: "precision", before: null, after: null },
      ],
    };
    render(
      <AgentApprovalCard
        projectId="project-1"
        interactionId="interaction-1"
        api={api(card)}
      />,
    );
    const headings = await screen.findAllByRole("heading");
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "chat.agentApproval.owner.protected",
      "chat.agentApproval.owner.ai",
    ]);
    const fields = (heading: HTMLElement) =>
      within(heading.parentElement!)
        .getAllByTestId(/^approval-after-/)
        .map((element) => element.dataset.testid);
    expect(fields(headings[0])).toEqual([
      "approval-after-title",
      "approval-after-precision",
    ]);
    expect(fields(headings[1])).toEqual([
      "approval-after-note",
      "approval-after-kind",
    ]);
  });

  it("shows the current and new author-written title", async () => {
    render(
      <AgentApprovalCard
        projectId="project-1"
        interactionId="interaction-1"
        api={api(eventUpdateCard())}
      />,
    );
    await act(async () => {});

    expect(screen.getByTestId("approval-before-title")).toHaveTextContent(
      beforeTitle,
    );
    const protectedGroup = screen.getByRole("heading", {
      name: "chat.agentApproval.owner.protected",
    }).parentElement!;
    const aiGroup = screen.getByRole("heading", {
      name: "chat.agentApproval.owner.ai",
    }).parentElement!;
    expect(
      within(protectedGroup).getByTestId("approval-after-title"),
    ).toHaveTextContent(afterTitle);
    expect(
      within(aiGroup).getByTestId("approval-after-note"),
    ).toHaveTextContent("A note");
  });
});
