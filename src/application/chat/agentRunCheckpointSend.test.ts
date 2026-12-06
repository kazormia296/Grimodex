import { beforeEach, expect, it, vi } from "vitest";
import type { AgentRunCheckpointCut } from "@/../electron/shared/agentRunCheckpointWire";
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
