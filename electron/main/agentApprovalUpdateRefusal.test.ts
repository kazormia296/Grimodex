import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAgentApprovalBeginResult } from "../shared/agentApprovalChannel.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { createAgentApprovalExchange } from "./agentApprovalExchange.js";
import { createAgentApprovalTargetReader } from "./agentApprovalTargetReader.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";

const eventVersion = 734913;
const modelInput = {
  eventId: "event",
  title: "private-title",
  note: "private-value",
};
const cases = [
  ["event_no_change", { status: "no-change" }],
  [
    "event_field_locked",
    {
      status: "preview",
      classification: "locked",
      eventVersion,
      eventTitle: modelInput.title,
      plannedState: {
        fields: [{ path: "/private-field", after: modelInput.note }],
      },
    },
  ],
] as const;

async function setup(preview: unknown, saved = false) {
  const port = new FakeAgentRunApprovalPort();
  const { runId, version } = port.createRunningRun("run");
  const call = { executionId: "execution", toolCallId: "call" };
  const target = { projectId: "project", toolName: "update_event", modelInput };
  const readDb = async () => ({ rows: [[modelInput.eventId, eventVersion]] });
  const observed = (await createAgentApprovalTargetReader({ readDb })(target))!;
  const argsDigest = agentToolInputDigest(target.toolName, modelInput)!;
  const ledgerEntry = {
    ...call,
    name: target.toolName,
    canonicalArgs: modelInput,
    argsDigest,
    chatMessageId: "message",
    mainOwnedProvenanceId: "",
    model: "model",
    capabilityState: saved ? "awaiting_approval" : "not_issued",
    executionState: "pending",
  } as const;
  await port.appendToolCalls(runId, [ledgerEntry]);
  if (saved) {
    await port.openApproval({
      ...call,
      runId,
      expectedVersion: version,
      interactionId: "saved",
      toolName: target.toolName,
      argsDigest,
      request: observed.summary,
      targetBasis: observed.basis,
    });
  }
  const buildCard = vi.fn(buildAgentApprovalCard);
  const effects = {
    newId: vi.fn(() => "new"),
    setTimer: vi.fn(() => vi.fn()),
    onPending: vi.fn(),
    prepareCapability: vi.fn(() => null),
  };
  const writes = [
    vi.spyOn(port, "openApproval"),
    vi.spyOn(port, "updateToolCall"),
    vi.spyOn(port, "decideApproval"),
    vi.spyOn(port, "invalidateApproval"),
    ...Object.values(effects),
  ];
  const exchange = createAgentApprovalExchange({
    port,
    isPolicyAllowed: () => true,
    inputDigest: agentToolInputDigest,
    readTarget: createAgentApprovalTargetReader({
      readDb,
      eventPreviews: {
        backend: {
          agentEventUpdatePreview: async () => JSON.stringify(preview),
        },
      },
    }),
    buildCard,
    ...effects,
  });
  const request = {
    ...target,
    ...call,
    senderId: 11,
    chatMessageId: ledgerEntry.chatMessageId,
    model: ledgerEntry.model,
    observed,
    run: { runId, transact: vi.fn() },
    signal: new AbortController().signal,
  };
  return { port, runId, ledgerEntry, exchange, request, buildCard, writes };
}

describe("update_event refusals", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(cases)(
    "returns only %s without opening an approval",
    async (reason, preview) => {
      const logs = (["log", "info", "warn", "error", "debug"] as const).map(
        (level) => vi.spyOn(console, level).mockImplementation(() => {}),
      );
      const { exchange, request, writes } = await setup(preview);
      const result = await exchange.request(request);
      const expected = { kind: "refused", reason };
      expect(result).toStrictEqual(expected);
      expect(parseAgentApprovalBeginResult(result)).toStrictEqual(expected);
      for (const effect of writes) expect(effect).not.toHaveBeenCalled();
      expect(
        JSON.stringify([result, ...logs.map((log) => log.mock.calls)]),
      ).not.toMatch(/private-title|private-value|private-field|734913/);
    },
  );

  it.each(cases)(
    "keeps the saved approval pending for %s",
    async (reason, preview) => {
      const { port, runId, ledgerEntry, exchange, request, buildCard, writes } =
        await setup(preview, true);
      const interaction = (await port.getPendingApproval(runId))!;
      const before = port.readRun(runId);
      expect(
        await exchange.reopen({ ...request, interaction, ledgerEntry }),
      ).toStrictEqual({
        kind: "unavailable",
      });
      expect(buildCard).toHaveReturnedWith({ kind: "refused", reason });
      expect(await port.getPendingApproval(runId)).toStrictEqual(interaction);
      expect(port.readRun(runId)).toStrictEqual(before);
      expect(port.readToolCall(runId, request)).toStrictEqual(ledgerEntry);
      for (const effect of writes) expect(effect).not.toHaveBeenCalled();
    },
  );
});
