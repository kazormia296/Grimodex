import { beforeEach, expect, it, vi } from "vitest";
import type { AgentRunCheckpointCut } from "@/../electron/shared/agentRunCheckpointWire";
import { AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES } from "@/../electron/shared/agentRunLimits";
import { checkpointAgentRun } from "@/lib/agentRunCheckpointApi";
import { sendAgentRunCheckpoint } from "./agentRunCheckpointSend";

vi.mock("@/lib/agentRunCheckpointApi", () => ({ checkpointAgentRun: vi.fn() }));

type ToolResultCut = Extract<AgentRunCheckpointCut, { kind: "tool_result" }>;
type Basis = NonNullable<ToolResultCut["basis"]>;

const scope = {
  operationId: "op",
  projectId: "p",
  expectedWorkspacePath: "/w",
};
const cut = {
  kind: "tool_result",
  toolUseId: "t",
  content: '{"content":"本文"}',
  isError: false,
  summary: "場面",
  tokensUsed: 4,
} as const;
const entry = {
  sourceKind: "tree_node",
  sourceId: "scene",
  version: "4",
} as const;
const exposed = {
  entryId: "項目",
  entryVersion: 4,
  released: false,
  appliedPhases: [],
};

beforeEach(() => vi.clearAllMocks());

it.each<[string, Basis]>([
  ["件数が上限を超える", Array<Basis[number]>(8193).fill(entry)],
  [
    "byte 数が上限を超える",
    Array<Basis[number]>(1024).fill({ ...entry, sourceId: "場".repeat(512) }),
  ],
  [
    "種類が不正な",
    [{ ...entry, sourceKind: "不正な種類" }] as unknown as Basis,
  ],
])("版の%sときは版だけを省いて本文を送る", async (_name, basis) => {
  await sendAgentRunCheckpoint(scope, { ...cut, basis });
  expect(checkpointAgentRun).toHaveBeenCalledExactlyOnceWith({ ...scope, cut });
});

it("受理できる版は本文と一緒に送る", async () => {
  const withBasis = { ...cut, basis: [entry] };
  await sendAgentRunCheckpoint(scope, withBasis);
  expect(checkpointAgentRun).toHaveBeenCalledExactlyOnceWith({
    ...scope,
    cut: withBasis,
  });
});

it.each([{ exposure: [] }, { exposure: [exposed] }])(
  "版を先に落とし、収まる露出を本文と送る（%j）",
  async ({ exposure }) => {
    const body = {
      ...cut,
      content: "x".repeat(AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES - 2048),
    };
    const basis = ["場", "面"].map((char) => ({
      ...entry,
      sourceId: char.repeat(512),
    }));
    await sendAgentRunCheckpoint(scope, { ...body, basis, exposure });
    expect(checkpointAgentRun).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      cut: { ...body, exposure },
    });
  },
);

it("版を落としても byte 上限を超える露出は欄ごと省く", async () => {
  const body = {
    ...cut,
    content: "x".repeat(AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES - 2048),
  };
  const exposure = ["場", "面"].map((char) => ({
    ...exposed,
    entryId: char.repeat(512),
  }));
  await sendAgentRunCheckpoint(scope, { ...body, basis: [entry], exposure });
  expect(checkpointAgentRun).toHaveBeenCalledExactlyOnceWith({
    ...scope,
    cut: body,
  });
});

it.each([
  [
    Array.from({ length: 4097 }, (_, i) => ({
      ...exposed,
      entryId: String(i),
    })),
  ],
  [
    [
      {
        ...exposed,
        released: true,
        appliedPhases: Array.from({ length: 513 }, (_, i) => ({
          phaseId: String(i),
          phaseVersion: 1,
        })),
      },
    ],
  ],
])(
  "項目か Phase の件数が上限を超える露出は欄ごと省く（%#）",
  async (exposure) => {
    await sendAgentRunCheckpoint(scope, { ...cut, exposure });
    expect(checkpointAgentRun).toHaveBeenCalledExactlyOnceWith({
      ...scope,
      cut,
    });
  },
);
