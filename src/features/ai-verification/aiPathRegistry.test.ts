/**
 * AI 経路レジストリの **完全性メタテスト**（非ライブ・キー不要・通常スイートで実行）。
 *
 * 「全ての経路を検証できる」ことの機械チェック可能な保証:
 *   - 生成経路の各層（agent / single-shot / streaming / post-effect / cli）が
 *     レジストリに最低 1 つ存在し、検証手段が割り当たっている（無検証の穴が無い）。
 *   - js-live / rust-live / covered-by-agent-loop の testRef は **実在ファイル**。
 *   - 自動検証不可（cli 等）は stub として **note で gap を明示**（暗黙の取りこぼし禁止）。
 *   - n/a は LLM 生成でない層（embedding）にのみ許す。
 */
import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import ts from "typescript";
import {
  AI_AUDIT_MAIN_CALLSITES,
  AI_AUDIT_RENDERER_CALLSITES,
  AI_PATHS,
  AI_RUNTIME_ROUTES,
  GENERATION_LAYERS,
  type AiPathLayer,
  type AiPathVerifier,
} from "./aiPathRegistry";

const HERE = dirname(fileURLToPath(import.meta.url));
// src/features/ai-verification → リポジトリルートまで 3 階層上がる。
const REPO_ROOT = resolve(HERE, "../../..");
const SRC_ROOT = resolve(HERE, "../..");

const REAL_VERIFIERS: AiPathVerifier[] = [
  "js-live",
  "rust-live",
  "covered-by-agent-loop",
  "contract",
];

/**
 * Same-transport surfaces are deliberately listed separately.  Scanning only
 * the raw IPC command cannot distinguish (for example) a synopsis from a
 * Chronicle extraction, so this list is the regression boundary for the
 * production inventory that must remain auditable.
 */
const REQUIRED_AUDITED_PATH_IDS = [
  "chat_agent_main",
  "agent_research_subagent",
  "context_creator",
  "synopsis",
  "session_title",
  "memory_observer",
  "memory_reflector",
  "memory_title",
  "summarization",
  "foreshadow_audit_chapter",
  "foreshadow_propose_past_setups",
  "foreshadow_evaluate_setup_strength",
  "plot_thread_propose",
  "chronicle_extract",
  "narrative_observation_extract",
  "narrative_event_synthesize",
  "narrative_entity_resolve",
  "narrative_relation_synthesize",
  "narrative_structured_repair",
  "beat_role",
  "codex_judgment",
  "codex_yomi",
  "codex_relation_classify",
  "map_branch",
  "tree_scaffold",
  "ai_connection_test",
  "ab_chat",
  "ab_inline",
  "chat_stream_non_agent",
  "inline_ai_stream",
  "beat_generation",
  "beat_alternative",
  "beats_from_synopsis",
  "synopsis_from_beats",
  "codex_app_server",
  "codex_app_cli_fallback",
  "cli_chat_stream",
  "post_effect_intent_drift",
  "post_effect_review",
  "post_effect_consistency",
  "post_effect_intra_scene_consistency",
  "post_effect_typo_detection",
  "post_effect_meta_structure",
  "post_effect_timeline_consistency",
  "post_effect_pseudo_comment",
  "post_effect_live_pseudo_comment",
  "post_effect_impact_review",
  "semantic_search",
  "semantic_embedding_index",
  "memory_embedding",
  "semantic_reranker",
  "semantic_reranker_shadow",
] as const;

/**
 * JS から observable な「AI トランスポート」Tauri command と、それを網羅すべき
 * レジストリ側 transport のマッピング。
 *
 * なぜ command→registry のマップが要るか: レジストリの transport フィールドは
 * 常に JS の invoke command 名と一致しない。post-effect は JS からは
 * start_post_effect_run(_multi) で起動し Rust 内部で call_post_effect_api を叩く。
 * CLI は registry 上 "subprocess (cli:stream-*)" だが実 invoke は send_cli_chat_stream。
 * そこでここで「本番 src/ に現れたら、この registry transport が最低 1 つ必要」を宣言する。
 */
const AI_TRANSPORT_COMMANDS: Record<string, string[]> = {
  send_agent_message: ["send_agent_message"],
  send_chat_message: ["send_chat_message"],
  send_chat_message_stream: ["send_chat_message_stream"],
  send_inline_ai_stream: ["send_inline_ai_stream"],
  // CLI: JS invoke は send_cli_chat_stream、registry は subprocess 表記。
  send_cli_chat_stream: ["subprocess (cli:stream-*)"],
  codex_app_start_turn: ["codex_app_start_turn"],
  test_ai_connection: ["test_ai_connection"],
  // post-effect: JS は start_post_effect_run(_multi) で起動 → Rust 内 call_post_effect_api。
  start_post_effect_run: ["call_post_effect_api"],
  start_post_effect_run_multi: ["call_post_effect_api"],
  // 埋め込み / 全文検索（LLM 生成ではないが AI サーフェスとして網羅対象）。
  semantic_search: ["semantic_search (Rust ONNX)"],
  codex_semantic_search: ["semantic_search (Rust ONNX)"],
  events_semantic_search: ["semantic_search (Rust ONNX)"],
  chat_message_search: ["semantic_search (Rust ONNX)"],
  semantic_index_scene: ["semantic_index_* (Rust ONNX)"],
  semantic_reindex_all: ["semantic_index_* (Rust ONNX)"],
  codex_index_entry: ["semantic_index_* (Rust ONNX)"],
  codex_reindex_all: ["semantic_index_* (Rust ONNX)"],
  events_index_entry: ["semantic_index_* (Rust ONNX)"],
  events_reindex_all: ["semantic_index_* (Rust ONNX)"],
  chat_index_message: ["semantic_index_* (Rust ONNX)"],
  chat_reindex_all: ["semantic_index_* (Rust ONNX)"],
  fts_search: ["fts_search (Rust SQLite)"],
  semantic_reranker_shadow_score: ["semantic_reranker_score (Rust ONNX)"],
  // Electron の local 生成 route（DT-4 が登録。command の実体は DT-5／DD-1 が足し、
  // src/ に invoke が現れるまでは走査の対象にならない）。
  nir1_local_generation_start: ["nir1_local_generation_start"],
  // Mastra agent turn（MP-3b、DR-MP3-23）：Native の呼出しは send_agent_message のままなので、
  // registry の transport も send_agent_message（chat_agent_main）。owner は追加欄 `main-agent`。
  // wrapper（src/lib/mastraAgentTurn.ts）は literal で invoke し、この走査に載る。
  mastra_agent_turn_start: ["send_agent_message"],
};

/**
 * src/ を再帰走査し、本番コードで実際に invoke されている AI transport command を集める。
 * - test ファイル（*.test.ts(x), *.live.test.ts）と本レジストリ自身は除外。
 * - 行コメント（//）は雑に除去してコメント内の文字列マッチを減らす（ブロック
 *   コメント等は完璧でないが、誤検出は「過剰に網羅扱い」側＝安全側に倒れる）。
 */
function scanInvokedAiCommands(
  root: string = SRC_ROOT,
  commandNames: readonly string[] = Object.keys(AI_TRANSPORT_COMMANDS),
): Set<string> {
  const found = new Set<string>();
  // 行ごとに作ると遅いので、走査の前に 1 度だけ作る。
  // invoke("cmd" / invoke<T>("cmd" の形のみを AI 呼び出しとみなす。
  // [^(]* は <T> ジェネリクス（括弧を含まない）も飲み込むため両形を網羅。
  const patterns = commandNames.map(
    (cmd) => [cmd, new RegExp(`invoke[^(]*\\(\\s*"${cmd}"`)] as const,
  );
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.tsx?$/.test(ent.name)) continue;
      if (/\.test\.tsx?$/.test(ent.name)) continue;
      if (full === resolve(HERE, "aiPathRegistry.ts")) continue;
      const text = readFileSync(full, "utf8");
      // どの pattern も "invoke" を必須にするので、含まないファイルは結果に効かない。
      if (!text.includes("invoke")) continue;
      for (const rawLine of text.split("\n")) {
        // 行コメントを除去（文字列内の // は雑だが安全側）。
        const line = rawLine.replace(/\/\/.*$/, "");
        for (const [cmd, pattern] of patterns) {
          if (pattern.test(line)) found.add(cmd);
        }
      }
    }
  };
  walk(root);
  return found;
}

let srcScan: ReadonlySet<string> | undefined;
/** 本番 src/ の走査は重いので、このファイルの中では 1 回だけ行って使い回す。 */
function scanSrcAiCommands(): ReadonlySet<string> {
  return (srcScan ??= scanInvokedAiCommands());
}

/** 走査で見つかった command のうち、レジストリの transport に網羅されないもの。 */
function uncoveredAiCommands(
  used: ReadonlySet<string>,
  table: Readonly<Record<string, string[]>>,
  registeredTransports: ReadonlySet<string>,
): string[] {
  return [...used].filter(
    (cmd) => !(table[cmd] ?? []).some((t) => registeredTransports.has(t)),
  );
}

function callCarriesLiteralAuditPath(input: {
  sourceRef: string;
  dispatchCall: string;
  auditProperty: "pathId" | "auditPathId";
  pathId: string;
}): boolean {
  const absolute = join(REPO_ROOT, input.sourceRef);
  const sourceText = readFileSync(absolute, "utf8");
  const sourceFile = ts.createSourceFile(
    absolute,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    absolute.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  let matched = false;

  const callHasLiteral = (call: ts.CallExpression): boolean => {
    const callee = call.expression.getText(sourceFile);
    if (callee !== input.dispatchCall) return false;
    let hasLiteral = false;
    const inspect = (node: ts.Node): void => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(sourceFile) === input.auditProperty &&
        ts.isStringLiteral(node.initializer) &&
        node.initializer.text === input.pathId
      ) {
        hasLiteral = true;
        return;
      }
      ts.forEachChild(node, inspect);
    };
    for (const argument of call.arguments) inspect(argument);
    return hasLiteral;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && callHasLiteral(node)) {
      matched = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return matched;
}

describe("AI path registry — completeness", () => {
  it("経路 ID は一意", () => {
    const ids = AI_PATHS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("全エントリが label / surface / note を持つ", () => {
    for (const p of AI_PATHS) {
      expect(p.label.length, p.id).toBeGreaterThan(0);
      expect(p.surface.length, p.id).toBeGreaterThan(0);
      expect(p.note.length, p.id).toBeGreaterThan(0);
    }
  });

  it("全production AI経路が監査ownerとcapture levelを持つ", () => {
    for (const path of AI_PATHS) {
      expect(path, `${path.id} auditOwner`).toHaveProperty("auditOwner");
      expect(path, `${path.id} captureLevel`).toHaveProperty("captureLevel");
      expect(
        (path as unknown as { auditOwner?: string }).auditOwner?.length,
        `${path.id} auditOwner`,
      ).toBeGreaterThan(0);
      expect(
        (path as unknown as { captureLevel?: string }).captureLevel,
        `${path.id} captureLevel`,
      ).not.toBe("unassigned");
    }
  });

  it("full/partial-observable 経路は実在する監査contract testへ対応する", () => {
    const observablePaths = AI_PATHS.filter((path) =>
      ["full-observable", "partial-observable"].includes(path.captureLevel),
    );
    expect(observablePaths.length).toBeGreaterThan(0);
    for (const path of observablePaths) {
      const contract = path as unknown as {
        auditTestRef?: string | null;
        auditTestName?: string;
      };
      expect(contract.auditTestRef, `${path.id} auditTestRef`).toBeTruthy();
      expect(contract.auditTestName, `${path.id} auditTestName`).toBeTruthy();
      const absolute = join(REPO_ROOT, contract.auditTestRef as string);
      expect(
        existsSync(absolute),
        `${path.id} の auditTestRef が存在しない: ${contract.auditTestRef}`,
      ).toBe(true);
      expect(
        readFileSync(absolute, "utf8").includes(
          contract.auditTestName as string,
        ),
        `${path.id} の監査contract ${contract.auditTestName} が ${contract.auditTestRef} に無い`,
      ).toBe(true);
    }
  });

  it("classifies the instrumented native connection probe as full-observable", () => {
    const connectionProbe = AI_PATHS.find(
      (path) => path.id === "ai_connection_test",
    );
    expect(connectionProbe).toMatchObject({
      captureLevel: "full-observable",
      auditTestName: "AI audit path: ai_connection_test",
    });
    expect(connectionProbe?.note).toContain("完全なJSON値");
    expect(connectionProbe?.note).toContain("object key orderは非保持");
    expect(connectionProbe?.note).toContain(
      "共通observerを通らないnative HTTP経路",
    );
  });

  it("同一transport上のproduction surfaceも個別の監査経路として登録する", () => {
    const registered = new Set(AI_PATHS.map((path) => path.id));
    for (const id of REQUIRED_AUDITED_PATH_IDS) {
      expect(registered.has(id), `${id} が AI_PATHS に未登録`).toBe(true);
    }
  });

  it("send_chat_message の登録に Mastra 経路を記す", () => {
    const singleShotPath = AI_PATHS.find(
      (path) => path.transport === "send_chat_message",
    );
    expect(singleShotPath?.note).toContain(
      "門を開けた起動では Electron main の Mastra Agent 経由で同じ Native transport を呼ぶ。監査の書き手は renderer のまま。",
    );
  });

  it("full/partial-observable renderer経路は実production callsiteに結線される", () => {
    const callsitePathIds = new Set(
      AI_AUDIT_RENDERER_CALLSITES.map((callsite) => callsite.pathId),
    );
    const rendererOwners = new Set([
      "renderer-agent",
      "renderer-single-shot",
      "renderer-stream",
      "electron-runtime",
    ]);
    const required = AI_PATHS.filter(
      (path) =>
        ["full-observable", "partial-observable"].includes(path.captureLevel) &&
        rendererOwners.has(path.auditOwner),
    );
    for (const path of required) {
      expect(
        callsitePathIds.has(path.id),
        `${path.id} は実production callsite契約が必要`,
      ).toBe(true);
    }
  });

  it.each(AI_AUDIT_RENDERER_CALLSITES)(
    "renderer audit callsite: $pathId ($sourceRef)",
    (callsite) => {
      const absolute = join(REPO_ROOT, callsite.sourceRef);
      expect(
        existsSync(absolute),
        `${callsite.pathId} sourceRef が存在しない: ${callsite.sourceRef}`,
      ).toBe(true);
      expect(
        callCarriesLiteralAuditPath(callsite),
        `${callsite.sourceRef} の ${callsite.dispatchCall}(...) に ` +
          `${callsite.auditProperty}: "${callsite.pathId}" が無い`,
      ).toBe(true);
    },
  );

  it("実検証エントリ(js-live/rust-live/agent-loop/contract)は実在テストを指す", () => {
    const real = AI_PATHS.filter((p) => REAL_VERIFIERS.includes(p.verifier));
    expect(real.length).toBeGreaterThan(0);
    for (const p of real) {
      expect(p.testRef, `${p.id} は testRef 必須`).not.toBeNull();
      const abs = join(REPO_ROOT, p.testRef as string);
      expect(
        existsSync(abs),
        `${p.id} の testRef が存在しない: ${p.testRef}`,
      ).toBe(true);
    }
  });

  it("stub は testRef=null かつ gap を note で明示", () => {
    for (const p of AI_PATHS.filter((p) => p.verifier === "stub")) {
      expect(p.testRef, `${p.id} stub は testRef=null`).toBeNull();
      expect(p.note.length, `${p.id} stub は gap を説明`).toBeGreaterThan(10);
    }
  });

  it("n/a は埋め込み層(LLM 生成でない)にのみ許す", () => {
    for (const p of AI_PATHS.filter((p) => p.verifier === "n/a")) {
      expect(p.layer, `${p.id} は生成経路なのに n/a`).toBe("embedding");
    }
  });

  it("生成経路には無検証(n/a)の穴が無い", () => {
    for (const p of AI_PATHS) {
      if (GENERATION_LAYERS.includes(p.layer)) {
        expect(p.verifier, `生成経路 ${p.id} が n/a`).not.toBe("n/a");
      }
    }
  });

  it("relation injection evalは製品project ledgerから静的に分離される", () => {
    const relationEval = AI_PATHS.find(
      (path) => path.id === "relation_injection",
    );
    expect(relationEval).toEqual(
      expect.objectContaining({
        auditOwner: "evaluation-harness",
        captureLevel: "control-event",
        transport: "direct-fetch (OpenRouter)",
      }),
    );
    expect(relationEval?.testRef).toMatch(/\.live\.test\.ts$/u);
    expect(relationEval?.surface).not.toMatch(/^src\//u);
    expect(relationEval?.note).toContain("製品bundle");
    expect(relationEval?.note).toContain("到達不可");
  });

  it("全ての生成経路の層が最低 1 つレジストリに存在する", () => {
    const present = new Set<AiPathLayer>(AI_PATHS.map((p) => p.layer));
    for (const layer of GENERATION_LAYERS) {
      expect(present.has(layer), `生成経路の層 "${layer}" が未登録`).toBe(true);
    }
  });

  // ── FINDING A: 本番ツリー走査でレジストリ追加漏れを落とす ──────────────────
  //
  // これまでのメタテストは AI_PATHS の自己整合性しか見ておらず、新しい AI サーフェスを
  // 足してレジストリ登録を忘れても全部 green のままだった（ハーネスが「追加漏れを
  // 捕まえる」と謳う当の case）。ここで本番 src/ を実走査し、実際に invoke されている
  // AI transport が必ずレジストリのどれかにマップされることを assert する。
  it("本番 src/ で invoke される AI transport は全てレジストリに登録済み", () => {
    const used = scanSrcAiCommands();
    // 自明な健全性: 少なくとも主要 transport が拾えていること（走査自体が壊れて
    // 空集合になり常に green になる退行を防ぐ）。
    expect(
      used.size,
      "AI transport を 1 つも検出できなかった（走査が壊れている可能性）",
    ).toBeGreaterThan(0);

    const registeredTransports = new Set(AI_PATHS.map((p) => p.transport));
    expect(
      uncoveredAiCommands(used, AI_TRANSPORT_COMMANDS, registeredTransports),
      "本番で invoke される AI transport を網羅するレジストリ エントリが無い（AI_PATHS に登録すること）",
    ).toEqual([]);
  }, 120_000); // src/ 全走査は混んだ機械だと数十秒かかる

  // ── FINDING B: testName 指定エントリは参照先テストに当該テストが実在する ──────
  //
  // existsSync だけだと「ファイルはあるが、その経路のテストは無い」を見逃す。
  // testName を持つエントリは testRef を読み込み、テスト名（it/describe 文字列、
  // または Rust の fn 名）が含まれることまで照合する。testName は任意（後方互換）。
  it("testName 指定エントリは参照先ファイルに当該テスト名が実在する", () => {
    const withName = AI_PATHS.filter((p) => p.testName);
    expect(
      withName.length,
      "testName を持つエントリが 1 つも無い（FINDING B の照合が無効）",
    ).toBeGreaterThan(0);
    for (const p of withName) {
      expect(
        p.testRef,
        `${p.id} testName 指定なら testRef 必須`,
      ).not.toBeNull();
      const abs = join(REPO_ROOT, p.testRef as string);
      expect(existsSync(abs), `${p.id} の testRef が存在しない`).toBe(true);
      const content = readFileSync(abs, "utf8");
      expect(
        content.includes(p.testName as string),
        `${p.id} の testRef (${p.testRef}) に testName "${p.testName}" が見つからない`,
      ).toBe(true);
    }
  }, 30_000); // testRef ファイル読み込みのため既定 5s を引き上げる
});

/**
 * Electron main の書き手の callsite を実ファイルの AST で確かめる（MP-3b）：
 * `pathConstant` が `pathId` の文字列 literal で宣言され、`auditProperty` の property が
 * その定数を直接使うか、役割を指定しない場合の既定に使う。
 */
function mainSourceCarriesAuditPath(input: {
  sourceText: string;
  pathId: string;
  pathConstant: string;
  auditProperty: string;
}): boolean {
  const sourceFile = ts.createSourceFile(
    "main-callsite.ts",
    input.sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let declared = false;
  let used = false;
  const usesPathConstant = (initializer: ts.Expression): boolean => {
    if (
      ts.isBinaryExpression(initializer) &&
      initializer.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      ts.isPropertyAccessExpression(initializer.left) &&
      ts.isIdentifier(initializer.left.expression) &&
      initializer.left.expression.text === "options" &&
      initializer.left.name.text === input.auditProperty
    ) {
      initializer = initializer.right;
    }
    return (
      ts.isIdentifier(initializer) && initializer.text === input.pathConstant
    );
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(sourceFile) === input.pathConstant &&
      node.initializer !== undefined &&
      ts.isStringLiteral(node.initializer) &&
      node.initializer.text === input.pathId
    ) {
      declared = true;
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(sourceFile) === input.auditProperty &&
      usesPathConstant(node.initializer)
    ) {
      used = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return declared && used;
}

describe("AI path registry — the main-agent audit owner (MP-3b, DR-MP3-23)", () => {
  it("chat_agent_main keeps its path ID, transport and primary owner; main-agent is an additional owner", () => {
    const entry = AI_PATHS.find((path) => path.id === "chat_agent_main");
    expect(entry).toMatchObject({
      transport: "send_agent_message",
      auditOwner: "renderer-agent",
      additionalAuditOwners: ["main-agent"],
    });
    // A new path ID is not made for the new writer.
    expect(AI_PATHS.some((path) => /main[-_]?agent/u.test(path.id))).toBe(
      false,
    );
  });

  it("main-agent is only ever an additional owner, and only of paths with a main callsite", () => {
    for (const path of AI_PATHS) {
      expect(path.auditOwner, `${path.id} primary owner`).not.toBe(
        "main-agent",
      );
      const additional = path.additionalAuditOwners ?? [];
      if (additional.includes("main-agent")) {
        expect(
          AI_AUDIT_MAIN_CALLSITES.some(
            (callsite) =>
              callsite.pathId === path.id && callsite.owner === "main-agent",
          ),
          `${path.id} は main の callsite が必要`,
        ).toBe(true);
      }
    }
    for (const callsite of AI_AUDIT_MAIN_CALLSITES) {
      const entry = AI_PATHS.find((path) => path.id === callsite.pathId);
      expect(entry?.additionalAuditOwners, callsite.pathId).toContain(
        callsite.owner,
      );
    }
  });

  it.each(AI_AUDIT_MAIN_CALLSITES)(
    "main audit callsite: $pathId ($sourceRef)",
    (callsite) => {
      const absolute = join(REPO_ROOT, callsite.sourceRef);
      expect(existsSync(absolute), callsite.sourceRef).toBe(true);
      expect(
        mainSourceCarriesAuditPath({
          sourceText: readFileSync(absolute, "utf8"),
          pathId: callsite.pathId,
          pathConstant: callsite.pathConstant,
          auditProperty: callsite.auditProperty,
        }),
        `${callsite.sourceRef} に ${callsite.pathConstant} = "${callsite.pathId}" と ` +
          `${callsite.auditProperty} への定数の適用が無い`,
      ).toBe(true);
    },
  );

  it("the callsite check requires the declared path as the direct value or the default for the role option", () => {
    const input = {
      pathId: "chat_agent_main",
      pathConstant: "MAIN_AGENT_AUDIT_PATH_ID",
      auditProperty: "pathId",
    };
    const declared =
      'export const MAIN_AGENT_AUDIT_PATH_ID = "chat_agent_main";\n';
    for (const initializer of [
      "MAIN_AGENT_AUDIT_PATH_ID",
      "options.pathId ?? MAIN_AGENT_AUDIT_PATH_ID",
    ]) {
      expect(
        mainSourceCarriesAuditPath({
          ...input,
          sourceText: `${declared}const c = { pathId: ${initializer} };`,
        }),
        initializer,
      ).toBe(true);
    }
    for (const sourceText of [
      // the constant names another path
      'export const MAIN_AGENT_AUDIT_PATH_ID = "other";\nconst c = { pathId: MAIN_AGENT_AUDIT_PATH_ID };',
      // declared but never used as the audit property
      declared,
      // the dynamic branch no longer uses the declared default
      `${declared}const c = { pathId: options.pathId ?? "chat_agent_main" };`,
      // an unrelated option must not select an audit path
      `${declared}const c = { pathId: options.projectId ?? MAIN_AGENT_AUDIT_PATH_ID };`,
      // the role can never be selected with the fallback first
      `${declared}const c = { pathId: MAIN_AGENT_AUDIT_PATH_ID ?? options.pathId };`,
      // a literal in place of the direct use of the constant
      `${declared}const c = { pathId: "chat_agent_main" };`,
      // a mention in a comment only
      '// MAIN_AGENT_AUDIT_PATH_ID = "chat_agent_main"; pathId: MAIN_AGENT_AUDIT_PATH_ID',
    ]) {
      expect(
        mainSourceCarriesAuditPath({ ...input, sourceText }),
        sourceText,
      ).toBe(false);
    }
  });

  it("the new start command is in the transport scan, and the scan sees the wrapper's invoke", () => {
    expect(AI_TRANSPORT_COMMANDS.mastra_agent_turn_start).toEqual([
      "send_agent_message",
    ]);
    // The wrapper invokes with a literal, which is the only form the scan reads.
    expect(scanSrcAiCommands().has("mastra_agent_turn_start")).toBe(true);
  }, 120_000); // src/ 全走査は混んだ機械だと数十秒かかる

  // The scan looks only for the keys of AI_TRANSPORT_COMMANDS: an AI transport
  // that nobody wrote into that table is not seen at all, so what protects a
  // new command is the hand-written table (and the equality above), not the
  // scan. These cases run the real scan over fixture trees to show exactly what
  // it does and does not catch.
  it("the real scan, on fixtures: a tabled literal invoke is found, an unregistered table entry fails the coverage check, an untabled command and a constant are not seen", () => {
    const root = mkdtempSync(join(tmpdir(), "ai-path-scan-"));
    try {
      writeFileSync(
        join(root, "literal.ts"),
        'export const a = () => invoke<R>("mastra_agent_turn_start", x);\n' +
          'export const b = () => invoke("untabled_ai_command", x);\n',
      );
      writeFileSync(
        join(root, "constant.ts"),
        "export const c = () => invoke<R>(MASTRA_AGENT_TURN_START_COMMAND, x);\n",
      );
      writeFileSync(
        join(root, "ignored.test.ts"),
        'invoke("mastra_agent_turn_start", x);\n',
      );
      const table = { mastra_agent_turn_start: ["send_agent_message"] };
      const names = Object.keys(table);
      // The tabled literal is seen; the untabled command and the constant are not.
      expect([...scanInvokedAiCommands(root, names)]).toEqual([
        "mastra_agent_turn_start",
      ]);
      expect(
        [
          ...scanInvokedAiCommands(root, [...names, "untabled_ai_command"]),
        ].sort(),
      ).toEqual(["mastra_agent_turn_start", "untabled_ai_command"]);
      // With no registry entry for the table's transport, the coverage check fails.
      const found = scanInvokedAiCommands(root, names);
      expect(uncoveredAiCommands(found, table, new Set(["other"]))).toEqual([
        "mastra_agent_turn_start",
      ]);
      expect(
        uncoveredAiCommands(found, table, new Set(["send_agent_message"])),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("AI path registry — MP-10 memory routes", () => {
  it("keeps memory_title dormant while M is closed and preserves session_title", () => {
    const memoryTitle = AI_PATHS.find((path) => path.id === "memory_title");
    expect(memoryTitle?.note).toContain("旗 M が閉じている間は dispatch せず");
    expect(AI_PATHS.some((path) => path.id === "session_title")).toBe(true);
    expect(
      AI_AUDIT_RENDERER_CALLSITES.some(
        (callsite) => callsite.pathId === "session_title",
      ),
    ).toBe(true);

    const agentRuntime = readFileSync(
      join(REPO_ROOT, "electron/main/mastra/agentRuntime.ts"),
      "utf8",
    );
    expect(agentRuntime).not.toMatch(/memory_title/u);
  });
});

describe("AI runtime route registry — Web Editor direct transports", () => {
  it("registers every browser consent route exactly once", () => {
    expect(AI_RUNTIME_ROUTES.map((route) => route.consentRoute)).toEqual([
      "byok",
    ]);
    const ids = AI_RUNTIME_ROUTES.map((route) => route.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("classifies the final-body BrowserMock runtime route as full-observable", () => {
    expect(
      AI_RUNTIME_ROUTES.find((route) => route.id === "browser_byok_web"),
    ).toMatchObject({
      auditOwner: "browser-runtime",
      captureLevel: "full-observable",
    });
  });

  it("assigns every runtime route a capability decision and executable contract verifier", () => {
    for (const route of AI_RUNTIME_ROUTES) {
      expect(route, `${route.id} auditOwner`).toHaveProperty("auditOwner");
      expect(route, `${route.id} captureLevel`).toHaveProperty("captureLevel");
      expect(route, `${route.id} auditTestRef`).toHaveProperty("auditTestRef");
      expect(route, `${route.id} auditTestName`).toHaveProperty(
        "auditTestName",
      );
      expect(route.providers.length, `${route.id} providers`).toBeGreaterThan(
        0,
      );
      expect(route.providers).not.toContain("cli");
      expect(route.surface.length, `${route.id} surface`).toBeGreaterThan(0);
      expect(route.transport.length, `${route.id} transport`).toBeGreaterThan(
        0,
      );
      expect(
        route.capabilityGate.length,
        `${route.id} capabilityGate`,
      ).toBeGreaterThan(0);
      expect(route.verifier, `${route.id} verifier`).toBe("contract");
      const abs = join(REPO_ROOT, route.testRef);
      expect(existsSync(abs), `${route.id} testRef が存在しない`).toBe(true);
      expect(
        readFileSync(abs, "utf8").includes(route.testName),
        `${route.id} の testRef に testName "${route.testName}" が無い`,
      ).toBe(true);
    }
  });

  it("proves every runtime route fails closed at its consent boundary", () => {
    for (const route of AI_RUNTIME_ROUTES) {
      const abs = join(REPO_ROOT, route.consentTestRef);
      expect(existsSync(abs), `${route.id} consentTestRef が存在しない`).toBe(
        true,
      );
      expect(
        readFileSync(abs, "utf8").includes(route.consentTestName),
        `${route.id} の consentTestRef に consentTestName "${route.consentTestName}" が無い`,
      ).toBe(true);
      expect(route.note.length, `${route.id} note`).toBeGreaterThan(20);
    }
  });

  it("keeps provider authority under user selection", () => {
    for (const route of AI_RUNTIME_ROUTES) {
      expect(route.providerAuthority).toBe("user-selection");
    }
  });
});
