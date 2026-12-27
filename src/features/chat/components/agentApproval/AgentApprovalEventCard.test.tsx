// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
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
      classification: "allow",
      approvalFields: [],
      touchedFields: [{ eventId, path: "/title" }],
      eventTitle: beforeTitle,
      plannedState: {
        fields: [{ path: "/title", before: beforeTitle, after: afterTitle }],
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
    expect(screen.getByTestId("approval-after-title")).toHaveTextContent(
      afterTitle,
    );
  });
});
