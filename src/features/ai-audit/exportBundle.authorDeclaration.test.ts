import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import {
  COUNTS,
  exerciseSummary,
  summaryTraces,
} from "@/../electron/shared/authorDeclarationOutputs.testSupport";
import {
  buildAiAuditBundle,
  type AiAuditBundleDependencies,
} from "./exportBundle";
import { createEmptyLegacyEvidenceCollection } from "./legacyEvidence";
import type { AiAuditStoredEvent } from "./types";

it("keeps the summary out of the extracted audit archive", async () => {
  const projectId = "project-1";
  await exerciseSummary(projectId);
  const generatedAt = "2026-08-03T03:00:00.000Z";
  const zero = "0".repeat(64);
  const event: AiAuditStoredEvent = {
    sequence: 1,
    eventId: "event-1",
    scopeId: `project:${projectId}`,
    projectId,
    executionId: "execution-1",
    operationId: "operation-1",
    parentExecutionId: null,
    pathId: "synopsis.generate",
    eventType: "execution.started",
    timestamp: 1_700_000_000_001,
    recordedAt: 1_700_000_000_101,
    payload: {
      captureState: "complete",
      auditSchemaVersion: 1,
      captureContractVersion: 1,
      recorder: "grimodex-ai-audit",
      appVersion: "2.0.10",
      exactPrompt: "ARCHIVE-SAMPLE",
    },
    payloadSha256: "1".repeat(64),
    prevHash: zero,
    hash: "2".repeat(64),
  };
  const report = {
    projectId,
    projectTitle: "Output project",
    generatedAt,
    scope: "body-text-only" as const,
    totals: {
      human: 1,
      ai: 0,
      unknown: 0,
      unmarked: 0,
      total: 1,
      humanRatio: 1,
    },
  };
  const dependencies: AiAuditBundleDependencies = {
    readSnapshot: async (id, options) => ({
      scopeId: id === null ? "workspace" : `project:${id}`,
      projectId: id,
      afterSequence: options.afterSequence ?? 0,
      nextAfterSequence: null,
      highWaterSequence: id === null ? 0 : 1,
      highWaterHash: id === null ? zero : event.hash,
      events: id === null || options.afterSequence ? [] : [event],
    }),
    verifyChain: async (id) => ({
      ok: true,
      verifiedThroughSequence: id === null ? 0 : 1,
      brokenAtSequence: null,
      reason: null,
      tailHash: id === null ? zero : event.hash,
    }),
    buildAuthorship: async () => ({
      ...report,
      chapters: [],
      unparentedScenes: [],
    }),
    buildProvenance: async () => ({
      ...report,
      orphanChatCount: 0,
      breakdown: { chat: 0, inlineAi: 0, beat: 0, orphanChat: 0, unknownAi: 0 },
    }),
    buildLegacyEvidence: async (id) => createEmptyLegacyEvidenceCollection(id),
    readChronicleAiEvents: async () => [],
  };
  const result = await buildAiAuditBundle(projectId, {
    generatedAt,
    dependencies,
  });
  const archive = unzipSync(result.bytes);
  expect(archive["manifest.json"]).toBeDefined();
  expect(strFromU8(archive["ledger/project-events.jsonl"])).toContain(
    "ARCHIVE-SAMPLE",
  );
  const text = Object.entries(archive)
    .flatMap(([name, bytes]) => [name, strFromU8(bytes)])
    .join("\n");
  expect(summaryTraces(text, COUNTS)).toEqual([]);
});
