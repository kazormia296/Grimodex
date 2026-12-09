import {
  AGENT_RUN_WORKSPACE_PATH_MAX_LENGTH,
  isBoundedId,
  isPlainRecord,
  readRequiredFields,
  type AgentRunNotifyRequest,
} from "./agentRunLifecycleWire.js";
import {
  AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES,
  MAX_APPLIED_PHASES,
  MAX_EXPOSURE_ITEMS,
} from "./agentRunLimits.js";
import type { ResumeExposureItem } from "./agentRunResumeJudge.js";
import type { AnalysisReadBasisEntryV1 } from "./agentRunTypes.js";

export const AGENT_RUN_CHECKPOINT_COMMAND = "agent_run_checkpoint";

export interface AgentRunCheckpointCounters {
  totalCalls: number;
  userQuestionCalls: number;
  totalTokens: number;
  limitMessageInserted: boolean;
  limitReason: "limit_calls" | "limit_tokens" | "limit_questions" | null;
  research: { callCount: number };
  uiOperations: { attempts: number };
  ir: { calls: number; chars: number };
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
}

interface CheckpointQuestion {
  question: string;
  header?: string;
  kind: "single" | "multi" | "text";
  options: string[];
  allowFreeText: boolean;
}

const BASIS_SOURCE_KINDS = [
  "tree_node",
  "codex_entry",
  "codex_detail_definition",
  "codex_detail_value",
] as const;
type BasisSourceKind = (typeof BASIS_SOURCE_KINDS)[number];
type CheckpointBasisEntry = Extract<
  AnalysisReadBasisEntryV1,
  { version: string }
> & {
  sourceKind: BasisSourceKind;
};
export type CheckpointExposureItem = Omit<
  ResumeExposureItem,
  "source" | "toolCallId"
>;

export type AgentRunCheckpointCut =
  | {
      kind: "tool_result";
      toolUseId: string;
      content: string;
      isError: boolean;
      summary: string;
      tokensUsed: number;
      basis?: readonly CheckpointBasisEntry[];
      exposure?: readonly CheckpointExposureItem[];
    }
  | {
      kind: "injection";
      items: readonly CheckpointExposureItem[];
      unrecorded: boolean;
      generation?: number;
    }
  | { kind: "counters"; counters: AgentRunCheckpointCounters }
  | {
      kind: "question";
      toolUseId: string;
      spec: { questions: CheckpointQuestion[] };
    };

export type AgentRunCheckpointRequest = Pick<
  AgentRunNotifyRequest,
  "operationId" | "projectId" | "expectedWorkspacePath"
> & { cut: AgentRunCheckpointCut };

export type AgentRunCheckpointResponse = {
  status: "recorded" | "unrecorded" | "not_recording" | "invalid" | "refused";
};

const COUNTER_KEYS = [
  "totalCalls",
  "userQuestionCalls",
  "totalTokens",
  "limitMessageInserted",
  "limitReason",
  "research",
  "uiOperations",
  "ir",
  "tokensIn",
  "tokensOut",
  "cost",
] as const;
const QUESTION_KEYS = ["question", "kind", "options", "allowFreeText"];
// 章の一覧や型ごとの一覧は件数の上限が無いので、実質の制限は要求の byte 上限に任せる。
const MAX_BASIS_ENTRIES = 8192;
const utf8 = new TextEncoder();

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readCounters(
  value: unknown,
): AgentRunCheckpointCounters | undefined {
  const fields = readRequiredFields(value, COUNTER_KEYS);
  if (!fields) return;
  const {
    totalCalls,
    userQuestionCalls,
    totalTokens,
    limitMessageInserted,
    limitReason,
    tokensIn,
    tokensOut,
    cost,
  } = fields;
  const callCount = readRequiredFields(fields.research, [
    "callCount",
  ])?.callCount;
  const attempts = readRequiredFields(fields.uiOperations, [
    "attempts",
  ])?.attempts;
  const ir = readRequiredFields(fields.ir, ["calls", "chars"]);
  if (
    !isCount(totalCalls) ||
    !isCount(userQuestionCalls) ||
    !isCount(totalTokens) ||
    typeof limitMessageInserted !== "boolean" ||
    (limitReason !== null &&
      limitReason !== "limit_calls" &&
      limitReason !== "limit_tokens" &&
      limitReason !== "limit_questions") ||
    !isCount(callCount) ||
    !isCount(attempts) ||
    !isCount(ir?.calls) ||
    !isCount(ir.chars) ||
    (tokensIn !== null && !isCount(tokensIn)) ||
    (tokensOut !== null && !isCount(tokensOut)) ||
    (cost !== null &&
      (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0))
  )
    return;

  return {
    totalCalls,
    userQuestionCalls,
    totalTokens,
    limitMessageInserted,
    limitReason,
    research: { callCount },
    uiOperations: { attempts },
    ir: { calls: ir.calls, chars: ir.chars },
    tokensIn,
    tokensOut,
    cost,
  };
}

function readArray<T>(
  value: unknown,
  readItem: (item: unknown) => T | undefined,
  maxItems = AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES,
): T[] | undefined {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maxItems ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return;

  const items: T[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return;
    const item = readItem(descriptor.value);
    if (item === undefined) return;
    items.push(item);
  }
  return items;
}

type CheckText = (value: unknown) => value is string;

function isBasisSourceKind(value: unknown): value is BasisSourceKind {
  return BASIS_SOURCE_KINDS.some((kind) => kind === value);
}

function readBasisEntry(
  value: unknown,
  checkText: CheckText,
): CheckpointBasisEntry | undefined {
  const fields = readRequiredFields(value, [
    "sourceKind",
    "sourceId",
    "version",
  ]);
  if (!fields) return;
  const { sourceKind, sourceId, version } = fields;
  if (
    isBasisSourceKind(sourceKind) &&
    isBoundedId(sourceId) &&
    checkText(sourceId) &&
    checkText(version) &&
    /^[0-9]+$/u.test(version) &&
    isCount(Number(version))
  )
    return { sourceKind, sourceId, version };
}

function readExposureItems(
  value: unknown,
  checkText: CheckText,
): CheckpointExposureItem[] | undefined {
  return readArray(
    value,
    (item) => {
      const fields = readRequiredFields(item, [
        "entryId",
        "entryVersion",
        "appliedPhases",
        "released",
      ]);
      if (!fields) return;
      const { entryId, entryVersion, released } = fields;
      if (
        !isBoundedId(entryId) ||
        !checkText(entryId) ||
        !isCount(entryVersion) ||
        typeof released !== "boolean"
      )
        return;
      const appliedPhases = readArray(
        fields.appliedPhases,
        (phase) => {
          const fields = readRequiredFields(phase, ["phaseId", "phaseVersion"]);
          if (!fields) return;
          const { phaseId, phaseVersion } = fields;
          if (
            isBoundedId(phaseId) &&
            checkText(phaseId) &&
            isCount(phaseVersion)
          )
            return { phaseId, phaseVersion };
        },
        MAX_APPLIED_PHASES,
      );
      if (appliedPhases)
        return { entryId, entryVersion, appliedPhases, released };
    },
    MAX_EXPOSURE_ITEMS,
  );
}

function readQuestion(
  value: unknown,
  checkText: CheckText,
): CheckpointQuestion | undefined {
  if (!isPlainRecord(value)) return;
  const hasHeader = Object.hasOwn(value, "header");
  const fields = readRequiredFields(
    value,
    hasHeader ? [...QUESTION_KEYS, "header"] : QUESTION_KEYS,
  );
  if (!fields) return;
  const { question, header, kind, allowFreeText } = fields;
  if (
    !checkText(question) ||
    question === "" ||
    question.trim() !== question ||
    (header !== undefined &&
      (!checkText(header) || header === "" || header.trim() !== header)) ||
    (kind !== "single" && kind !== "multi" && kind !== "text") ||
    typeof allowFreeText !== "boolean"
  )
    return;

  const options = readArray(fields.options, (option) =>
    checkText(option) && option.trim() !== "" ? option : undefined,
  );
  if (!options || (kind !== "text" && options.length === 0)) return;

  return {
    question,
    ...(hasHeader ? { header } : {}),
    kind,
    options,
    allowFreeText,
  };
}

function readCut(
  value: unknown,
  checkText: CheckText,
): AgentRunCheckpointCut | undefined {
  if (!isPlainRecord(value)) return;
  const kind: unknown = Object.getOwnPropertyDescriptor(value, "kind")?.value;
  switch (kind) {
    case "tool_result": {
      const hasBasis = Object.hasOwn(value, "basis");
      const hasExposure = Object.hasOwn(value, "exposure");
      const fields = readRequiredFields(value, [
        "kind",
        "toolUseId",
        "content",
        "isError",
        "summary",
        "tokensUsed",
        ...(hasBasis ? ["basis"] : []),
        ...(hasExposure ? ["exposure"] : []),
      ]);
      if (!fields) return;
      const { toolUseId, content, isError, summary, tokensUsed } = fields;
      if (
        !isBoundedId(toolUseId) ||
        !checkText(content) ||
        typeof isError !== "boolean" ||
        !checkText(summary) ||
        !isCount(tokensUsed)
      )
        return;
      const basis = hasBasis
        ? readArray(
            fields.basis,
            (item) => readBasisEntry(item, checkText),
            MAX_BASIS_ENTRIES,
          )
        : undefined;
      const exposure = hasExposure
        ? readExposureItems(fields.exposure, checkText)
        : undefined;
      if ((hasBasis && !basis) || (hasExposure && !exposure)) return;
      return {
        kind,
        toolUseId,
        content,
        isError,
        summary,
        tokensUsed,
        ...(basis ? { basis } : {}),
        ...(exposure ? { exposure } : {}),
      };
    }
    case "injection": {
      const hasGeneration = Object.hasOwn(value, "generation");
      const fields = readRequiredFields(
        value,
        hasGeneration
          ? ["kind", "items", "unrecorded", "generation"]
          : ["kind", "items", "unrecorded"],
      );
      if (!fields || typeof fields.unrecorded !== "boolean") return;
      const { generation } = fields;
      if (hasGeneration && !isCount(generation)) return;
      const items = readExposureItems(fields.items, checkText);
      if (items)
        return {
          kind,
          items,
          unrecorded: fields.unrecorded,
          ...(typeof generation === "number" ? { generation } : {}),
        };
      return;
    }
    case "counters": {
      const fields = readRequiredFields(value, ["kind", "counters"]);
      const counters = readCounters(fields?.counters);
      if (counters) return { kind, counters };
      return;
    }
    case "question": {
      const fields = readRequiredFields(value, ["kind", "toolUseId", "spec"]);
      if (!fields || !isBoundedId(fields.toolUseId)) return;
      const spec = readRequiredFields(fields.spec, ["questions"]);
      const questions = readArray(spec?.questions, (item) =>
        readQuestion(item, checkText),
      );
      if (questions?.length)
        return { kind, toolUseId: fields.toolUseId, spec: { questions } };
      return;
    }
  }
}

export function parseAgentRunCheckpointRequest(
  value: unknown,
): AgentRunCheckpointRequest | undefined {
  const fields = readRequiredFields(value, [
    "operationId",
    "projectId",
    "expectedWorkspacePath",
    "cut",
  ]);
  if (!fields) return;
  const { operationId, projectId, expectedWorkspacePath } = fields;
  if (
    !isBoundedId(operationId) ||
    !isBoundedId(projectId) ||
    typeof expectedWorkspacePath !== "string" ||
    expectedWorkspacePath.length === 0 ||
    expectedWorkspacePath.length > AGENT_RUN_WORKSPACE_PATH_MAX_LENGTH ||
    expectedWorkspacePath.trim() !== expectedWorkspacePath
  )
    return;

  const maxBytes = AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES;
  let remaining = maxBytes;
  // JSON の byte 数の下限で先に弾き、長い文字列を連結・符号化しない。
  const cut = readCut(fields.cut, (text): text is string => {
    if (typeof text !== "string") return false;
    remaining -= text.length + 2;
    return remaining >= 0;
  });
  if (!cut) return;

  const request = { operationId, projectId, expectedWorkspacePath, cut };
  const json = JSON.stringify(request);
  if (json.length <= maxBytes && utf8.encode(json).byteLength <= maxBytes)
    return request;
}
