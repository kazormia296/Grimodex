import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, writeContextMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  writeContextMock: vi.fn(),
}));

vi.mock("@/lib/tauri", () => ({ invoke: invokeMock }));
vi.mock("@/features/native-writes/writeContext", () => ({
  createCanonicalWriteContext: writeContextMock,
}));

import {
  applyIdentityCorrectionExtraction,
  createIdentityCorrectionRule,
  listIdentityCorrectionRules,
  reapplyIdentityCorrectionRule,
  resolveIdentityCorrectionSurfaces,
  retireIdentityCorrectionRule,
  supersedeIdentityCorrectionRule,
} from "./identityCorrectionApi";

const writeContext = {
  requestId: "request-1",
  sessionId: "session-1",
  writerSessionId: "session-1",
  eventUid: "event-1",
  origin: "human" as const,
  authorityRoute: "human-direct" as const,
  caller: "human-ui",
  controls: [],
  provenance: null,
  writesAuthorityProtectedField: false,
  originalTransactionId: null,
  undoJournalId: null,
};

describe("identityCorrectionApi", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    writeContextMock.mockReset().mockReturnValue(writeContext);
  });

  it("maps list and revision writes to their typed IPC commands", async () => {
    const row = { id: "revision-1", project_id: "project-1" };
    const fields = {
      kind: "must-link-surface" as const,
      scopeKind: "any" as const,
      surfaceText: "Mika",
      entryId: "entry-1",
    };
    invokeMock
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce(row);

    await expect(listIdentityCorrectionRules("project-1")).resolves.toEqual([
      row,
    ]);
    await createIdentityCorrectionRule("project-1", fields);
    await supersedeIdentityCorrectionRule("project-1", "revision-1", fields);
    await retireIdentityCorrectionRule("project-1", "revision-2");

    expect(invokeMock).toHaveBeenNthCalledWith(
      1,
      "identity_correction_rules_list",
      { projectId: "project-1" },
    );
    const createPayload = {
      ...writeContext,
      projectId: "project-1",
      fields,
      context: { sessionId: "session-1" },
    };
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      "identity_correction_rule_create",
      { payload: createPayload },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      "identity_correction_rule_supersede",
      {
        previousRevisionId: "revision-1",
        payload: createPayload,
      },
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      4,
      "identity_correction_rule_retire",
      {
        payload: {
          ...writeContext,
          projectId: "project-1",
          previousRevisionId: "revision-2",
          context: { sessionId: "session-1" },
        },
      },
    );
  });

  it("maps surface resolution to the typed read command", async () => {
    const result = {
      resolutions: [
        {
          byScene: [{ sceneId: "scene-1", outcome: { kind: "none" } }],
          excludedEntries: [
            { entryId: "entry-1", ruleRevisionId: "exclusion-1" },
          ],
        },
      ],
      unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
    } as const;
    const inputs = [{ surface: "Mika", sceneIds: ["scene-1"] }];
    invokeMock.mockResolvedValueOnce(result);

    await expect(
      resolveIdentityCorrectionSurfaces("project-1", inputs),
    ).resolves.toEqual(result);
    expect(invokeMock).toHaveBeenCalledWith(
      "identity_correction_resolve_surfaces",
      { projectId: "project-1", inputs },
    );
  });

  it("maps extraction application to the Native writer without renderer authority", async () => {
    const items = [
      {
        proposalId: "proposal-1",
        expectedRevisionId: "revision-1",
        surface: "Mira",
        sceneIds: ["scene-1"],
        ruleRevisionIds: ["rule-revision-1"],
        outcome: "applied" as const,
        reasonCode: "rule-bound" as const,
        payloadJson: { value: "reconciled" },
        inheritReconciliationEnvelope: {
          parentRevisionId: "revision-1",
          expectedEnvelopeDigest: "expected-digest",
        },
      },
    ];
    const result = {
      items: [
        {
          proposalId: "proposal-1",
          outcome: "applied" as const,
          revisionId: "revision-2",
          reconciliationEnvelopeDigest: "digest-2",
        },
      ],
      outcomeCounts: {
        applied: 1,
        unchanged: 0,
        conflict: 0,
        "scene-split": 0,
        stale: 0,
      },
    };
    invokeMock.mockResolvedValueOnce(result);

    await expect(
      applyIdentityCorrectionExtraction("project-1", "run-1", items),
    ).resolves.toEqual(result);
    expect(invokeMock).toHaveBeenCalledWith(
      "identity_correction_extraction_apply",
      { projectId: "project-1", runId: "run-1", items },
    );
  });

  it("maps rule reapplication to the Native writer", async () => {
    const result = { counts: { bound: 1 } };
    invokeMock.mockResolvedValueOnce(result);
    await expect(
      reapplyIdentityCorrectionRule("project-1", "rule-revision-2"),
    ).resolves.toEqual(result);
    expect(invokeMock).toHaveBeenCalledWith(
      "identity_correction_rule_reapply",
      { projectId: "project-1", ruleRevisionId: "rule-revision-2" },
    );
  });
});
