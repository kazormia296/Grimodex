import type { SceneResult } from "../../mastraPostEffectResults.js";

type Row = Record<string, unknown>;

export function isObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// grimodex-post-effect の extract_json と同じく、冒頭の思考より後のフェンスを優先する。
function extractJson(raw: string): string {
  const text = raw
    .trim()
    .replace(/^<think>[\s\S]*?<\/think>/, "")
    .trim();
  const fence = text.indexOf("```");
  if (fence >= 0) {
    const body = text.slice(fence + 3).replace(/^json/, "");
    const end = body.indexOf("```");
    return (end < 0 ? body : body.slice(0, end)).trim();
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && start < end ? text.slice(start, end + 1) : text;
}

function parseJson(raw: string): unknown {
  const json = extractJson(raw);
  try {
    return JSON.parse(json);
  } catch {
    // 外側の波括弧の省略だけを救済する。空応答を {} に変えない。
    for (const candidate of [json, raw.trim()]) {
      if (!candidate) continue;
      try {
        return JSON.parse(`{${candidate}}`);
      } catch {
        continue;
      }
    }
    // JSON.parse の例外には応答の断片が含まれる。
    throw new Error("LLM 出力のパース失敗");
  }
}

function valueType(value: unknown) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value === "boolean" ? "bool" : typeof value;
}

export function optionalStrings(row: Row, keys: string[]) {
  return keys.every((key) => row[key] == null || typeof row[key] === "string");
}

// send/candidates.rs の valid_row と同じ形に絞り、重複排除・位置計算は Rust に残す。
export function parseRows(
  raw: string,
  key: "findings" | "lenses" | "judgments",
  valid: (row: Row) => boolean,
): Row[] {
  const parsed = parseJson(raw);
  if (!isObject(parsed)) {
    throw new Error(
      `LLM 出力の構造が不正: LLM 出力のルートが Object ではありません (root=${valueType(parsed)})`,
    );
  }
  if (!Object.keys(parsed).length) return [];
  const rows = parsed[key];
  if (rows == null) {
    throw new Error(
      `LLM 出力の構造が不正: LLM 出力に期待キー '${key}' がありません`,
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      `LLM 出力の構造が不正: LLM 出力の '${key}' が Array ではありません (type=${valueType(rows)})`,
    );
  }
  for (const row of rows) {
    if (
      !isObject(row) ||
      !optionalStrings(row, [
        "found_text",
        "found_context",
        "reason",
        "confidence",
        "severity",
      ]) ||
      !valid(row)
    ) {
      throw new Error("invalid_result");
    }
  }
  return rows;
}

export function parseFindings(raw: string) {
  const findings = parseRows(
    raw,
    "findings",
    (row) =>
      (typeof row.title === "string" || typeof row.found_text === "string") &&
      optionalStrings(row, ["title", "note", "relation", "cause_scene_id"]),
  );
  return { findings } satisfies SceneResult;
}

type Outcome = { savedCount: number } | { error: unknown };
export type Single = { mode: "single"; outcome: Outcome };
export type Multi = {
  mode: "multi";
  scenes: readonly { id: string; text: string }[];
  outcomes: ReadonlyMap<string, Outcome | { cancelled: true }>;
};

type Result = {
  kind: "done" | "failed" | "cancelled";
  dbStatus: "completed" | "failed" | "cancelled";
  savedCount: number;
  summary?: string;
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 終端の見込みだけを返す。DB の確定・通知は Rust が行う。
export function summarizeRun(
  input: Single | Multi,
  partial: "done" | "failed",
): Result {
  if (input.mode === "single") {
    const { outcome } = input;
    if ("error" in outcome)
      return {
        kind: "failed",
        dbStatus: "failed",
        savedCount: 0,
        summary: errorText(outcome.error),
      };
    return {
      kind: "done",
      dbStatus: "completed",
      savedCount: outcome.savedCount,
    };
  }

  let savedCount = 0;
  let attempted = 0;
  let failures = 0;
  let firstError: string | undefined;
  let cancelled = false;
  // Map の挿入順は完了順になり得るため、元の場面列をたどる。
  for (const { id, text } of input.scenes) {
    const outcome = input.outcomes.get(id);
    if (outcome && "cancelled" in outcome) {
      cancelled = true;
      continue;
    }
    if (!text.trim()) continue;
    if (!outcome) throw new Error("invalid_result");
    attempted++;
    if ("error" in outcome) {
      failures++;
      firstError ??= errorText(outcome.error);
    } else {
      savedCount += outcome.savedCount;
    }
  }
  if (cancelled)
    return { kind: "cancelled", dbStatus: "cancelled", savedCount };
  if (!failures) return { kind: "done", dbStatus: "completed", savedCount };
  const all = failures === attempted;
  return {
    kind: all ? "failed" : partial,
    dbStatus: "failed",
    savedCount,
    summary: all
      ? `全 ${attempted} シーンの解析に失敗しました。最初のエラー: ${firstError}`
      : `${failures}/${attempted} シーンの解析に失敗しました（他 ${attempted - failures} シーンは完了）。最初のエラー: ${firstError}`,
  };
}
