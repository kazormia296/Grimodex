import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { cdp, userEvent } from "vitest/browser";
import { createNewBindCodexEntityProposal } from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { CodexEntityProposalReview } from "./CodexEntityProposalReview";
import {
  buildCodexEntityProposalSafetyFlags,
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
} from "./codexStructureExtractionStore";

const save = vi.hoisted(() => vi.fn());
const decide = vi.hoisted(() => vi.fn());
vi.mock(
  import("@/application/narrative-extraction/proposalRepository"),
  async (original) => ({
    ...(await original()),
    appendRevision: save,
    appendHumanDecision: decide,
  }),
);

afterEach(() => {
  cleanup();
  resetCodexStructureExtractionStoreForTests();
  setCurrentWorkspaceIdentity(null);
  vi.clearAllMocks();
});

function openReview() {
  setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
  save.mockResolvedValue({ revisionId: "edited" });
  useCodexStructureExtractionStore.getState().setProjection({
    runId: "run",
    projectId: "project",
    workspacePath: "/w",
    openRevision: 1,
    proposalSetId: "set",
    status: "completed",
    coverage: {},
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: [
      {
        proposalId: "c1",
        proposalKey: "key",
        revisionId: "initial",
        status: "unreviewed",
        applicability: "applicable",
        displayTitle: "ミナ",
        proposal: createNewBindCodexEntityProposal(
          {
            narrativeEntityId: "ne-1",
            canonicalName: "ミナ",
            aliases: [],
            coarseClass: "person",
            typeResolution: { status: "resolved", typeRef: "T0001" },
            binding: {
              kind: "create-new",
              entry: { name: "ミナ", aliases: [], summary: null },
            },
          },
          { proposalId: "c1" },
        ),
        evidence: [],
        safety: buildCodexEntityProposalSafetyFlags({
          bindingKind: "create-new",
          typeStatus: "resolved",
          evidenceMethods: [],
          hasExistingCandidates: false,
          hasProperNameMention: true,
          aliasesAllExplicit: true,
        }),
      },
    ],
    relationProposals: [],
    baseDetailProposals: [],
    phaseProposals: [],
    entityCount: 1,
    relationCount: 0,
    baseDetailCount: 0,
    phaseCount: 0,
    unresolvedCount: 0,
    approvedCount: 0,
    catalog: null,
  });
  render(<CodexEntityProposalReview />);
}

it.each([
  ["拒否", "rejected", "確定 → blur → クリック"],
  ["保留", "deferred", "確定 → blur → クリック"],
  ["拒否", "rejected", "blur → 確定 → クリック"],
  ["保留", "deferred", "blur → 確定 → クリック"],
])(
  "変換中の%sで確定した概要を残す（%s、%s）",
  async (name, decision, order) => {
    openReview();
    const input = screen.getByTestId("codex-entity-summary-input");
    const button = screen.getByRole("button", { name });
    const events: string[] = [];
    input.addEventListener("compositionend", () => events.push("確定"));
    input.addEventListener("blur", () => events.push("blur"));
    button.addEventListener("click", () => events.push("クリック"));
    await userEvent.click(input);
    if (order.startsWith("確定")) {
      const ime = cdp() as unknown as {
        send: (method: string, params: object) => Promise<unknown>;
      };
      for (const text of ["きし", "騎士"]) {
        await act(async () => {
          await ime.send("Input.imeSetComposition", {
            text,
            selectionStart: text.length,
            selectionEnd: text.length,
          });
        });
      }
    } else {
      // 遅れて届く IME の最終入力と確定だけを、実クリックの blur と click の間に挟む。
      fireEvent.compositionStart(input);
      fireEvent.input(input, { target: { value: "きし" }, isComposing: true });
      button.addEventListener("focus", () => {
        fireEvent.input(input, {
          target: { value: "騎士" },
          isComposing: true,
        });
        fireEvent.compositionEnd(input, { data: "騎士" });
      });
    }
    expect(save).not.toHaveBeenCalled();
    await act(async () => userEvent.click(button));
    expect(events.join(" → ")).toBe(order);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].payloadJson).toMatchObject({
      reviewPayload: { binding: { entry: { summary: "騎士" } } },
    });
    expect(decide).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        proposalId: "c1",
        revisionId: "edited",
        decision,
      }),
    );
    expect(screen.getByTestId("codex-entity-summary-input")).toHaveValue(
      "騎士",
    );
  },
);
