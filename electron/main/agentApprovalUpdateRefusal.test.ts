import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAgentApprovalBeginResult } from "../shared/agentApprovalChannel.js";
import { deferred } from "../test-fixtures/deferred.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import {
  createAgentApprovalExchange,
  type AgentApprovalRunHandle,
} from "./agentApprovalExchange.js";
import { createAgentApprovalTargetReader } from "./agentApprovalTargetReader.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";

const eventVersion = 734913;
const modelInput = {
  eventId: "event",
  title: "private-title",
  note: "private-value",
};
const allow = {
  status: "preview",
  classification: "allow",
  eventVersion,
  eventTitle: "元の題",
  eventFingerprint: "fingerprint",
  approvalFields: [],
  touchedFields: ["/title", "/note"].map((path) => ({
    eventId: modelInput.eventId,
    path,
  })),
  plannedState: {
    fields: [
      { path: "/title", before: "元の題", after: modelInput.title },
      { path: "/note", before: null, after: modelInput.note },
    ],
  },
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
  const readPreview = vi.fn(async () => JSON.stringify(preview));
  const pending = deferred<void>();
  const effects = {
    newId: vi.fn(() => "new"),
    setTimer: vi.fn(() => vi.fn()),
    onPending: vi.fn(() => pending.resolve()),
    prepareCapability: vi.fn(() => ({
      grant: { mainOwnedProvenanceId: "provenance" },
      activate: vi.fn(),
      revoke: vi.fn(),
    })),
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
    acquireWait: () => () => undefined,
    isPolicyAllowed: () => true,
    inputDigest: agentToolInputDigest,
    readTarget: createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend: { agentEventUpdatePreview: readPreview } },
    }),
    buildCard,
    ...effects,
  });
  const run: AgentApprovalRunHandle = {
    runId,
    transact: (op) => op(port.readRun(runId).version),
  };
  const request = {
    ...target,
    ...call,
    senderId: 11,
    chatMessageId: ledgerEntry.chatMessageId,
    model: ledgerEntry.model,
    observed,
    run,
    signal: new AbortController().signal,
  };
  return {
    port,
    runId,
    ledgerEntry,
    exchange,
    request,
    buildCard,
    writes,
    readPreview,
    pending: pending.promise,
    prepare: effects.prepareCapability,
  };
}

async function openCard(saved: boolean, preview: unknown = allow) {
  const f = await setup(preview, saved);
  const { exchange, request, port, runId, ledgerEntry } = f;
  let completion;
  if (saved) {
    const interaction = (await port.getPendingApproval(runId))!;
    const opened = await exchange.reopen({
      ...request,
      interaction,
      ledgerEntry,
    });
    if (opened.kind !== "opened") throw new Error(opened.kind);
    completion = opened.completion;
  } else {
    completion = exchange.request(request);
    await Promise.race([f.pending, completion]);
  }
  const answer = {
    senderId: request.senderId,
    projectId: request.projectId,
    interactionId: saved ? "saved" : "new",
    decision: "approved",
  } as const;
  expect(exchange.getAwaiting(answer)?.card).toMatchObject({
    layout: "fields",
    toolName: "update_event",
    fields: [
      { field: "title", after: { text: modelInput.title } },
      { field: "note", after: { text: modelInput.note } },
    ],
  });
  return { ...f, answer, completion };
}

describe("update_event", () => {
  afterEach(() => vi.restoreAllMocks());

  it("更新の旗が開いていると、作者の各欄の今の文と新しい文をカードに出す", async () => {
    const f = await openCard(false, {
      ...allow,
      classification: "needs-approval",
      updateApprovalEnabled: true,
      approvalFields: allow.touchedFields,
      plannedState: {
        fields: [
          allow.plannedState.fields[0],
          { path: "/note", before: "元のメモ", after: modelInput.note },
        ],
      },
    });
    expect(f.exchange.getAwaiting(f.answer)?.card).toMatchObject({
      fields: [
        {
          field: "title",
          before: { kind: "text", text: allow.eventTitle },
          after: { kind: "text", text: modelInput.title },
        },
        {
          field: "note",
          before: { kind: "text", text: "元のメモ" },
          after: { kind: "text", text: modelInput.note },
        },
      ],
    });
    expect(f.exchange.resolve({ ...f.answer, decision: "rejected" })).toBe(
      "accepted",
    );
    await expect(f.completion).resolves.toEqual({ kind: "rejected" });
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it("項目が true の承認の要る下見は、承認の値を準備に渡す", async () => {
    const approvalFields = [{ eventId: modelInput.eventId, path: "/title" }];
    const { exchange, request, pending, prepare } = await setup({
      ...allow,
      classification: "needs-approval",
      approvalFields,
      updateApprovalEnabled: true,
    });
    const completion = exchange.request(request);
    await Promise.race([pending, completion]);
    const answer = {
      senderId: request.senderId,
      projectId: request.projectId,
      interactionId: "new",
      decision: "approved",
    } as const;
    expect(exchange.getAwaiting(answer)?.card).toMatchObject({
      layout: "fields",
      toolName: "update_event",
      fields: [
        { field: "title", after: { text: modelInput.title } },
        { field: "note", after: { text: modelInput.note } },
      ],
    });
    expect(exchange.resolve(answer)).toBe("accepted");
    await expect(completion).resolves.toMatchObject({ kind: "approved" });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ approvedPaths: approvalFields }),
    );
  });

  it.each(["request", "reopen"])(
    "%s で下見が allow のままなら印なしで承認する",
    async (entry) => {
      const f = await openCard(entry === "reopen");
      expect(f.exchange.resolve(f.answer)).toBe("accepted");
      await expect(f.completion).resolves.toMatchObject({ kind: "approved" });
      expect(f.readPreview).toHaveBeenCalledTimes(2);
      expect(f.port.decideApproval).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ decision: "approved" }),
      );
      expect(f.prepare).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.anything(),
        null,
      );
    },
  );

  it.each(cases)(
    "回答時の下見が %s なら承認を記録せず無効にする",
    async (_, preview) => {
      const f = await openCard(false);
      f.readPreview.mockResolvedValueOnce(JSON.stringify(preview));
      expect(f.exchange.resolve(f.answer)).toBe("accepted");
      await expect(f.completion).resolves.toEqual({ kind: "superseded" });
      expect(f.readPreview).toHaveBeenCalledTimes(2);
      expect(f.port.readInteraction(f.answer.interactionId)?.status).toBe(
        "superseded",
      );
      expect(f.port.decideApproval).not.toHaveBeenCalled();
      expect(f.prepare).not.toHaveBeenCalled();
    },
  );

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
