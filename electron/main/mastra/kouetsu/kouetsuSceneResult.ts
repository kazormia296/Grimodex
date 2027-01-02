type Row = Record<string, unknown>;
type Rows = Row[];
export type SceneResult =
  | { findings: Rows }
  | { issues: Rows }
  | { violations: Rows }
  | { pairs: Rows }
  | { judgments: Rows }
  | { comments: Rows }
  | { lenses: Rows };

function isObject(value: unknown): value is Row {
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

const commonStrings = [
  "found_text",
  "found_context",
  "reason",
  "confidence",
  "severity",
];
const findings = {
  key: "findings",
  strings: ["title", "note", "relation", "cause_scene_id"],
  required: "title",
} as const;
const replies = {
  consistency: {
    key: "violations",
    strings: [
      "source_field",
      "source_excerpt",
      "detail_name",
      "expected_value",
    ],
    required: "entry_id",
  },
  intra_scene_consistency: { key: "pairs", strings: [], required: null },
  typo_detection: {
    key: "issues",
    strings: ["suggestion", "category"],
    required: "found_text",
  },
  review: findings,
  intent_drift: findings,
  timeline_consistency: findings,
  impact_review: { key: "judgments", strings: [], required: "found_text" },
  pseudo_comment: { key: "comments", strings: [], required: "content" },
  meta_structure: {
    key: "lenses",
    strings: ["finding"],
    required: "lens_type",
  },
} as const;

function copyRow(value: unknown, strings: readonly string[]): Row {
  const row = isObject(value) ? { ...value } : {};
  for (const field of strings) {
    if (row[field] != null && typeof row[field] !== "string") delete row[field];
  }
  return row;
}

// valid_row が受け取れる形にだけ整える。行の採否、重複排除、位置計算は Rust に残す。
export function parseKouetsuReply(
  effect: keyof typeof replies,
  raw: string,
): SceneResult {
  const { key, strings, required } = replies[effect];
  const parsed = parseJson(raw);
  if (!isObject(parsed)) {
    throw new Error(
      `LLM 出力の構造が不正: LLM 出力のルートが Object ではありません (root=${valueType(parsed)})`,
    );
  }
  const keys = Object.keys(parsed);
  const rows = keys.length ? parsed[key] : [];
  if (rows == null) {
    const actual = keys.map((name) => JSON.stringify(name)).join(", ");
    throw new Error(
      `LLM 出力の構造が不正: LLM 出力に期待キー '${key}' がありません (実在キー: [${actual}])`,
    );
  }
  if (!Array.isArray(rows)) {
    throw new Error(
      `LLM 出力の構造が不正: LLM 出力の '${key}' が Array ではありません (type=${valueType(rows)})`,
    );
  }
  const fields = [...commonStrings, ...strings];
  const normalized = rows.map((value: unknown) => {
    const row = copyRow(value, fields);
    if (key === "pairs") {
      for (const side of ["a", "b"]) {
        const anchor = copyRow(row[side], ["found_context"]);
        if (typeof anchor.found_text !== "string") anchor.found_text = "";
        row[side] = anchor;
      }
    } else if (
      typeof row[required] !== "string" &&
      !(key === "findings" && typeof row.found_text === "string")
    ) {
      row[required] = "";
    }
    if (
      key === "judgments" &&
      row.contradiction_score != null &&
      !Number.isFinite(row.contradiction_score)
    ) {
      delete row.contradiction_score;
    }
    if (key === "lenses" && row.metrics != null && !isObject(row.metrics)) {
      delete row.metrics;
    }
    return row;
  });
  return { [key]: normalized } as SceneResult;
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
