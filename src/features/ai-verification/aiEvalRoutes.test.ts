import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { AI_EVAL_ROUTES, type AiEvalRoute } from "./aiEvalRoutes.testSupport";
import { AI_PATHS } from "./aiPathRegistry";
import { MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN as rendererOpen } from "@/application/chat/mastraAgentTurnProductGate";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (ref: string) => readFileSync(join(root, ref), "utf8");
const live = /\.live\.test\.tsx?$/u;
const baseline = "scripts/quality/nir1-graph-eval/frozen-setup-driver.mjs";
const providerWire = "src-tauri/crates/grimodex-ai/src/lib.rs";
const measure = "scripts/quality/identity-review-load/run-measure-b.mjs";

const gateRef = "electron/main/mastraAgentTurnGate.ts";
const gate = ts.createSourceFile(
  gateRef,
  read(gateRef),
  ts.ScriptTarget.Latest,
);

function gateConstant(name: string) {
  for (const statement of gate.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.name.getText(gate) !== name || !declaration.initializer)
        continue;
      const value = declaration.initializer;
      if (ts.isStringLiteral(value)) return value.text;
      const literal = ts.isAsExpression(value) ? value.expression : value;
      if (literal.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (literal.kind === ts.SyntaxKind.FalseKeyword) return false;
    }
  }
  throw new Error(`${gateRef}: ${name}`);
}

function envName(name: string) {
  const value = gateConstant(name);
  if (typeof value !== "string" || !value) throw new Error(name);
  return value;
}

const owner = envName("MASTRA_AGENT_TURN_CI_OWNER_TOKEN_ENV");
const nonce = envName("MASTRA_AGENT_TURN_CI_NONCE_ENV");
const mainOpen = gateConstant("MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN");
if (typeof mainOpen !== "boolean" || owner === nonce) throw new Error(gateRef);

function files(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(
    (item) => {
      if (item.name.startsWith(".") || item.name === "node_modules") return [];
      const ref = `${dir}/${item.name}`;
      return item.isDirectory() ? files(ref) : item.isFile() ? [ref] : [];
    },
  );
}

function checkLiveFiles(refs: string[], rows: readonly AiEvalRoute[]) {
  expect(
    rows
      .map((row) => row.sourceRef)
      .filter((ref) => live.test(ref))
      .sort(),
  ).toEqual(refs.filter((ref) => live.test(ref)).sort());
}

it("src と scripts の live 試験を過不足なく一度ずつ登録する", () => {
  checkLiveFiles([...files("src"), ...files("scripts")], AI_EVAL_ROUTES);
});

it("未登録の live 試験を見逃さない", () => {
  expect(() => checkLiveFiles(["src/new.live.test.tsx"], [])).toThrow();
});

it("検証先と経路 ID を AI_PATHS と照合する", () => {
  const ids = new Set(AI_PATHS.map((path) => path.id));
  const rows = new Map(AI_EVAL_ROUTES.map((row) => [row.sourceRef, row]));
  expect(rows.size).toBe(AI_EVAL_ROUTES.length);
  for (const row of AI_EVAL_ROUTES) {
    expect(row.note.trim(), row.sourceRef).toBeTruthy();
    if (!row.pathIds.length)
      expect(row.noPathReason?.trim(), row.sourceRef).toBeTruthy();
    for (const id of row.pathIds) expect(ids, row.sourceRef).toContain(id);
  }
  for (const { id, verifier, testRef } of AI_PATHS) {
    if (["js-live", "rust-live", "covered-by-agent-loop"].includes(verifier)) {
      expect(rows.get(testRef ?? "")?.pathIds, `${id}: ${testRef}`).toContain(
        id,
      );
    }
  }
});

it("直接送信の各面に照合結果か対象外の理由がある", () => {
  for (const row of AI_EVAL_ROUTES) {
    if (row.route !== "direct-http" && row.route !== "rust-direct-http") {
      expect(row.requestMatch).toBeUndefined();
      continue;
    }
    const surfaces = Object.entries(row.requestMatch ?? {});
    expect(surfaces.length, row.sourceRef).toBeGreaterThan(0);
    if (row.pathIds.length) {
      expect(new Set(surfaces.map(([name]) => name.split(":")[0]))).toEqual(
        new Set(row.pathIds),
      );
    }
    if (row.sourceRef.endsWith("/singleShot.live.test.ts")) {
      expect(row.requestMatch?.["map_branch:vs-judge"]).toMatchObject({
        status: "照合の対象外",
      });
      expect(row.requestMatch?.chat_stream_non_agent).toMatchObject({
        status: "照合の対象外",
      });
    }
    if (row.sourceRef.endsWith("/impactReview.live.test.ts"))
      expect(row.requestMatch?.post_effect_impact_review).toMatchObject({
        status: "照合の対象外（未）",
      });
    for (const [name, match] of surfaces) {
      if (typeof match === "string") {
        expect(row.route).toBe("direct-http");
        expect(match).toBe("直接（製品の依頼と同じ事を照合済み）");
      } else {
        expect(["照合の対象外", "照合の対象外（未）"]).toContain(match.status);
        expect(match.note.trim(), `${row.sourceRef}: ${name}`).toBeTruthy();
      }
    }
  }
});

it("製品から試験専用の経路表を読み込まない", () => {
  const product = [
    "src",
    "electron/main",
    "electron/preload",
    "electron/shared",
  ]
    .flatMap(files)
    .filter(
      (ref) => /\.tsx?$/u.test(ref) && !/\.(test|spec)\.tsx?$/u.test(ref),
    );
  expect(
    product.filter((ref) => read(ref).includes("aiEvalRoutes.testSupport")),
  ).toEqual([]);
});

function checkFollows(rows: readonly AiEvalRoute[]) {
  for (const row of rows) {
    if (row.followsProduct === "stays-direct") {
      expect(["direct-http", "rust-direct-http"], row.sourceRef).toContain(
        row.route,
      );
    }
    if (row.followsProduct === "switch-with-baseline")
      expect(row.sourceRef).toBe(baseline);
    // Rust で直接のままにできるのは提供元の通信の試験だけ。校閲は製品に追随する。
    if (row.route === "rust-direct-http") {
      const review = row.pathIds.some((id) => id.startsWith("post_effect_"));
      expect(row.followsProduct, row.sourceRef).toBe(
        row.sourceRef === providerWire && !review
          ? "stays-direct"
          : "must-switch",
      );
    }
    expect(row.followsProduct === "retired", row.sourceRef).toBe(
      row.route === "browser-mock",
    );
  }
}

it("直接送信のままにできるのは HTTP の試験だけで、基準待ちは固定評価だけ", () => {
  checkFollows(AI_EVAL_ROUTES);
});

it("校閲の Rust の試験は、対象の面を書き換えても追随の対象から外せない", () => {
  const review = AI_EVAL_ROUTES.filter(
    (row) => row.route === "rust-direct-http" && row.sourceRef !== providerWire,
  );
  expect(review).not.toEqual([]);
  for (const row of review)
    for (const pathIds of [[], ["ab_chat"]])
      expect(() =>
        checkFollows([
          {
            ...row,
            pathIds,
            noPathReason: "理由",
            followsProduct: "stays-direct",
          },
        ]),
      ).toThrow();
});

it("提供元の通信の試験でも、校閲の面を持てば直接のままにできない", () => {
  const wire = AI_EVAL_ROUTES.find((row) => row.sourceRef === providerWire);
  if (!wire) throw new Error("提供元の通信の試験が表に無い");
  checkFollows([wire]);
  expect(() =>
    checkFollows([{ ...wire, pathIds: [...wire.pathIds, "post_effect_run"] }]),
  ).toThrow();
});

function inspect(ref: string, source: string) {
  const file = ts.createSourceFile(ref, source, ts.ScriptTarget.Latest, true);
  const imports = new Map<string, { name: string; from: string }>();
  const strings = new Map<string, string>();
  const fetchNames = new Set(["fetch"]);
  const calls = new Set<string>();
  const routes = new Set<AiEvalRoute["route"]>();
  const proofCalls = new Map<string, string>();
  const env = new Set<string>();
  const launches: ts.CallExpression[] = [];
  const replaced = new Set<string>();
  let gateOwner: string | undefined;
  let helper: string | undefined;
  const text = (node: ts.Node) =>
    ts.isStringLiteralLike(node) ? node.text : node.getText(file);
  const value = (node: ts.Node) =>
    ts.isIdentifier(node)
      ? strings.get(node.text)
      : ts.isStringLiteralLike(node)
        ? node.text
        : undefined;

  // 直書き・直前の const・既知の起動関数だけを追う。別名や任意の分岐、
  // 後続の spread などで値が不明なら Mastra の証拠にしない。
  function property(object: ts.Expression | undefined, key: string) {
    if (!object || !ts.isObjectLiteralExpression(object)) return;
    for (const item of [...object.properties].reverse()) {
      if (ts.isSpreadAssignment(item)) return;
      const name = ts.isComputedPropertyName(item.name)
        ? value(item.name.expression)
        : text(item.name);
      if (name === undefined) return;
      if (name !== key) continue;
      if (ts.isPropertyAssignment(item)) return item.initializer;
      if (ts.isShorthandPropertyAssignment(item)) return item.name;
      return;
    }
  }

  function pair(object: ts.Expression | undefined) {
    return [owner, nonce].every((key) => {
      const field = property(object, key);
      if (!field) return false;
      if (ts.isStringLiteralLike(field)) return !!field.text.trim();
      return key === owner
        ? gateOwner === text(field)
        : text(field) === "randomUUID()" &&
            imports.get("randomUUID")?.from === "node:crypto";
    });
  }

  function body(name: string) {
    return file.statements
      .filter(ts.isFunctionDeclaration)
      .find((fn) => fn.name?.text === name)?.body?.statements;
  }

  function initializer(statement: ts.Statement | undefined, name: string) {
    if (!statement || !ts.isVariableStatement(statement)) return;
    const list = statement.declarationList;
    if (!(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1)
      return;
    const declaration = list.declarations[0];
    if (text(declaration.name) === name) return declaration.initializer;
  }

  function builtEnv(expr: ts.Expression | undefined) {
    if (!expr || !ts.isCallExpression(expr)) return pair(expr);
    if (text(expr.expression) === "electronEnv") return pair(expr.arguments[0]);
    if (text(expr.expression) !== "buildElectronLaunchEnv") return false;
    const statements = body("buildElectronLaunchEnv");
    return (
      statements?.length === 1 &&
      ts.isReturnStatement(statements[0]) &&
      pair(statements[0].expression)
    );
  }

  function directLaunch(call: ts.CallExpression) {
    const statement = call.parent;
    if (
      !ts.isExpressionStatement(statement) ||
      statement.parent !== file ||
      call.questionDotToken
    )
      return false;
    const field = property(call.arguments[0], "env");
    return builtEnv(
      field && ts.isIdentifier(field)
        ? initializer(
            file.statements[file.statements.indexOf(statement) - 1],
            field.text,
          )
        : field,
    );
  }

  // 測定は runCell が試験用の注入を受ける。既定値から Playwright への転送も照合する。
  function measureLaunch(call: ts.CallExpression) {
    const defaults = body("defaultLaunchElectron");
    const forwarded = defaults?.at(-1);
    if (
      defaults?.length !== 2 ||
      !forwarded ||
      !ts.isReturnStatement(forwarded) ||
      forwarded.expression !== call ||
      ts
        .findAncestor(call, ts.isFunctionDeclaration)
        ?.parameters[0]?.name.getText(file) !== "options" ||
      text(call) !==
        '_electron.launch({ executablePath: require("electron"), ...options })'
    )
      return false;
    const run = body("runCell");
    const deps = run
      ?.map((s) => initializer(s, "d"))
      .find((d) => d !== undefined);
    if (
      !deps ||
      !ts.isObjectLiteralExpression(deps) ||
      deps.properties.at(-1)?.getText(file) !== "...deps"
    )
      return false;
    const binding = deps.properties.filter(
      (p) => !ts.isSpreadAssignment(p) && text(p.name) === "launchElectron",
    );
    if (
      binding.length !== 1 ||
      text(binding[0]) !== "launchElectron: defaultLaunchElectron"
    )
      return false;
    const steps = run?.find(ts.isTryStatement)?.tryBlock.statements;
    if (!steps) return false;
    const start = steps.findIndex((s) => initializer(s, "env") !== undefined);
    const build = initializer(steps[start], "env");
    const launch = steps
      .slice(start + 1)
      .find(
        (step) =>
          !initializer(step, "expected") &&
          text(step) !== "assertNoFakeAiEnv(env, expected);" &&
          text(step) !== 'phase = "launch";',
      );
    if (
      !build ||
      !ts.isCallExpression(build) ||
      text(build.expression) !== "buildMeasureElectronEnv" ||
      !launch ||
      !ts.isExpressionStatement(launch) ||
      !ts.isBinaryExpression(launch.expression)
    )
      return false;
    const apply = launch.expression.right;
    if (
      !ts.isAwaitExpression(apply) ||
      !ts.isCallExpression(apply.expression) ||
      text(apply.expression.expression) !== "d.launchElectron" ||
      property(apply.expression.arguments[0], "env")?.getText(file) !== "env"
    )
      return false;
    const builder = body("buildMeasureElectronEnv");
    const result = builder?.at(-1);
    return (
      builder?.length === 4 &&
      text(builder[2]) ===
        "if (!plainTextRunRoot && !blockDispatch) return electronEnv(base);" &&
      !!result &&
      ts.isReturnStatement(result) &&
      builtEnv(result.expression)
    );
  }

  // 名前を追えない取り込みは、送信経路を見落とすので拒む。
  function rejectIndirect(from: ts.Node) {
    if (/\/(?:aiLiveHarness|agentLoop)(?:\.[jt]s)?$/u.test(text(from)))
      throw new Error(`${ref}: 送信の helper は名前を指定して import する`);
  }

  function gateBinding(name: string, local: string) {
    if (name === "MASTRA_AGENT_TURN_CI_OWNER_TOKEN") gateOwner = local;
    if (name === "MASTRA_AGENT_TURN_CI_OWNER_TOKEN_ENV")
      strings.set(local, owner);
    if (name === "MASTRA_AGENT_TURN_CI_NONCE_ENV") strings.set(local, nonce);
  }

  function skips(node: ts.Node): boolean {
    return (
      (ts.isIdentifier(node) && ["skip", "todo"].includes(node.text)) ||
      (ts.isElementAccessExpression(node) &&
        ["skip", "todo"].includes(value(node.argumentExpression) ?? "")) ||
      !!ts.forEachChild(node, skips)
    );
  }

  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && ["it", "test"].includes(node.text)) {
      const parent = node.parent;
      if (
        !(ts.isCallExpression(parent) && parent.expression === node) &&
        !(ts.isPropertyAccessExpression(parent) && parent.name === node) &&
        !ts.isImportSpecifier(parent)
      )
        replaced.add(node.text);
    }
    if (
      ts.isImportDeclaration(node) &&
      node.importClause &&
      !node.importClause.isTypeOnly &&
      (node.importClause.name ||
        (node.importClause.namedBindings &&
          ts.isNamespaceImport(node.importClause.namedBindings)))
    )
      rejectIndirect(node.moduleSpecifier);
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0]
    )
      rejectIndirect(node.arguments[0]);
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        const from = text(node.moduleSpecifier);
        for (const item of bindings.elements) {
          if (item.isTypeOnly) continue;
          const name = (item.propertyName ?? item.name).text;
          imports.set(item.name.text, { name, from });
          if (/\/mastraAgentTurnGate(?:\.[jt]s)?$/u.test(from))
            gateBinding(name, item.name.text);
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      if (ts.isStringLiteralLike(init)) strings.set(text(node.name), init.text);
      // Node の測定 script は製品の TypeScript を tsImport で直接読む。
      if (
        ts.isObjectBindingPattern(node.name) &&
        ts.isAwaitExpression(init) &&
        ts.isCallExpression(init.expression) &&
        imports.get(text(init.expression.expression))?.from === "tsx/esm/api" &&
        init.expression.arguments[0] &&
        posix.join(posix.dirname(ref), text(init.expression.arguments[0])) ===
          gateRef
      ) {
        for (const item of node.name.elements)
          gateBinding(text(item.propertyName ?? item.name), text(item.name));
      }
      // Anthropic の送信関数は試験用の差し替えがなければ fetch を使う。
      if (
        ts.isBinaryExpression(init) &&
        init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
        ts.isIdentifier(init.right) &&
        init.right.text === "fetch"
      )
        fetchNames.add(text(node.name));
    }
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node)
    ) {
      const key = ts.isComputedPropertyName(node.name)
        ? value(node.name.expression)
        : text(node.name);
      if (key === owner || key === nonce) env.add(key);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const left = node.left;
      const key = ts.isElementAccessExpression(left)
        ? value(left.argumentExpression)
        : ts.isPropertyAccessExpression(left)
          ? left.name.text
          : undefined;
      if (key === owner || key === nonce) env.add(key);
      if (key === "it" || key === "test") replaced.add(key);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(file);
      const binding = imports.get(callee);
      const [first, second] = node.arguments;
      calls.add(callee);
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "launch"
      )
        launches.push(node);
      if (binding) {
        const { name, from } = binding;
        if (/\/aiLiveHarness(?:\.[jt]s)?$/u.test(from)) {
          if (name === "runLiveAgent") routes.add("legacy-agent-loop");
          if (name === "runLiveSingleShot") routes.add("direct-http");
        }
        if (name === "runAgentLoop" && /\/agentLoop(?:\.[jt]s)?$/u.test(from))
          routes.add("legacy-agent-loop");
        if (name === "sendAnthropicMessages")
          helper = posix.join(posix.dirname(ref), `${from}.ts`);
        if (name === "createBrowserMock" && from === "@/lib/browser-mock")
          calls.add("createBrowserMock:imported");
      }
      if (
        first &&
        fetchNames.has(callee) &&
        /^https:\/\/(openrouter\.ai|api\.anthropic\.com)\//u.test(
          value(first) ?? "",
        )
      )
        routes.add("direct-http");
      if (
        callee === "mock.invoke" &&
        first &&
        value(first) === "send_chat_message" &&
        calls.has("createBrowserMock:imported")
      )
        routes.add("browser-mock");
      if (
        callee === "pageCall" &&
        second &&
        value(second) === "chronicle.extract"
      )
        calls.add("chronicle.extract");
      if (
        (callee === "it" || callee === "test") &&
        first &&
        second &&
        ts.isStringLiteralLike(first) &&
        node.arguments.length === 2 &&
        (ts.isArrowFunction(second) || ts.isFunctionExpression(second)) &&
        ts.isExpressionStatement(node.parent) &&
        node.parent.parent === file &&
        (!binding ||
          (binding.name === callee &&
            ["vitest", "node:test"].includes(binding.from))) &&
        !(
          ts.isBlock(second.body) &&
          second.body.statements.length &&
          ts.isReturnStatement(second.body.statements[0])
        ) &&
        !skips(second)
      )
        proofCalls.set(first.text, callee);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  const launchEnv =
    launches.length === 1 &&
    (directLaunch(launches[0]) ||
      (ref === posix.join(posix.dirname(measure), "launcher-common.mjs") &&
        measureLaunch(launches[0])));
  const proofs = new Set(
    [...proofCalls]
      .filter(([, name]) => !replaced.has(name))
      .map(([name]) => name),
  );
  return { calls, routes, env, launchEnv, proofs, helper };
}

type ScriptRow = Pick<
  AiEvalRoute,
  "sourceRef" | "route" | "via" | "proof" | "proofRef"
>;

function checkScript(
  row: ScriptRow,
  source: string,
  viaSource?: string,
  proofSource?: string,
) {
  const { sourceRef, via, route, proof, proofRef } = row;
  const entry = inspect(sourceRef, source);
  const through =
    via && viaSource !== undefined ? inspect(via, viaSource) : undefined;
  const { routes } = entry;
  if (entry.helper || (via && route === "direct-http")) {
    expect(entry.helper).toBe(via);
    expect(through?.routes).toEqual(new Set(["direct-http"]));
  }
  for (const detected of through?.routes ?? []) routes.add(detected);
  if (sourceRef === measure || sourceRef === baseline) {
    const identity = sourceRef === measure;
    expect(entry.calls).toContain(
      identity ? "window.identityLoad.bJudge" : "chronicle.extract",
    );
    expect(through?.calls).toContain("_electron.launch");
    expect(via).toBe(
      posix.join(
        posix.dirname(sourceRef),
        identity ? "launcher-common.mjs" : "launcher.mjs",
      ),
    );
  }
  if (route === "mastra") {
    expect(
      through ? through.launchEnv : entry.launchEnv,
      `${sourceRef}: Mastra の起動用環境変数が不足`,
    ).toBe(true);
    expect(proof?.trim()).toBeTruthy();
    if (proofRef) {
      expect(proofRef).toMatch(/\.test\.(mjs|tsx?)$/u);
      expect(inspect(proofRef, proofSource ?? "").proofs).toContain(proof);
    } else {
      expect([...entry.proofs, ...(through?.proofs ?? [])]).toContain(proof);
    }
    routes.add("mastra");
  } else {
    expect(entry.env.size + (through?.env.size ?? 0)).toBe(0);
    if (sourceRef === measure || sourceRef === baseline)
      routes.add("product-direct");
  }
  expect(routes, sourceRef).toEqual(new Set([route]));
}

const rust = {
  "src-tauri/src/commands/post_effect.rs": {
    tests: [
      "intent_drift_live",
      "review_live",
      "consistency_with_codex_live",
      "impact_review_with_diff_live",
    ],
    sends: ["call_post_effect_api"],
  },
  "src-tauri/crates/grimodex-ai/src/ai_responses.rs": {
    tests: ["single_shot_live", "tool_call_multiturn_live", "post_effect_live"]
      .flatMap((name) => [name, `${name}_openrouter`, `${name}_sakana`])
      .concat("tool_call_live", "web_search_live_openrouter"),
    sends: ["send", "send_with_tools", "post_effect"],
  },
  "src-tauri/crates/grimodex-ai/src/lib.rs": {
    tests: [
      "ab_live_openrouter",
      "ab_live_openai",
      "ab_live_anthropic",
      "ab_live_sakana",
      "fusion_live_openrouter",
    ],
    sends: ["send_chat"],
  },
};

// Rust の文字列とコメント（入れ子を含む）を除く。
function rustCode(source: string) {
  const literal =
    /r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^\n']+|\\'|[^'\\\n])'|\/\/[^\n]*/uy;
  let code = "";
  let depth = 0;
  for (let i = 0; i < source.length; ) {
    const pair = source.slice(i, i + 2);
    if (pair === "/*" || (depth && pair === "*/")) {
      depth += pair === "/*" ? 1 : -1;
      i += 2;
      continue;
    }
    literal.lastIndex = i;
    const skipped = depth ? null : literal.exec(source);
    if (skipped) i += skipped[0].length;
    else {
      if (!depth) code += source[i];
      i++;
    }
  }
  return code;
}

function checkRust(
  source: string,
  { tests, sends }: { tests: string[]; sends: string[] },
) {
  const code = rustCode(source);
  for (const name of tests)
    expect(code).toMatch(new RegExp(`#\\[test\\]\\s+fn ${name}\\(`, "u"));
  for (const send of sends) expect(code).toContain(`.block_on(${send}(`);
}

it("Rust の送信はコメントや文字列では通らない", () => {
  const spec = { tests: ["sample_live"], sends: ["send"] };
  const test = "#[test]\nfn sample_live() {\n";
  checkRust(`${test}  rt.block_on(send(x));\n}`, spec);
  checkRust(
    `${test}  let (a, b) = ("/*", '"'); rt.block_on(send(x)); // */\n}`,
    spec,
  );
  // 文字リテラルの引用符を文字列の始まりと読むと、後の送信が消える。
  checkRust(
    `${test}  let q = '"'; rt.block_on(send(x)); let s = "y";\n}`,
    spec,
  );
  for (const body of [
    "  // rt.block_on(send(x));",
    "  /* rt.block_on(send(x)); */",
    "  rt.block_on(other(x));",
    "  rt.block_on(other(x)); // rt.block_on(send(x));",
    '  eprintln!("rt.block_on(send(x))");',
    '  eprintln!(r#"" rt.block_on(send(x))"#);',
    "  /* /* a */ rt.block_on(send(x)); */",
  ])
    expect(() => checkRust(`${test}${body}\n}`, spec)).toThrow();
});

it("表にある Rust の試験と製品を起動する評価は、固定した一覧と一致する", () => {
  expect(
    AI_EVAL_ROUTES.map((row) => row.sourceRef)
      .filter((ref) => !live.test(ref))
      .sort(),
  ).toEqual([...Object.keys(rust), measure, baseline].sort());
});

it.each(AI_EVAL_ROUTES)("$sourceRef の送信経路は $route", (row) => {
  const source = read(row.sourceRef);
  const via = row.via && read(row.via);
  if (row.sourceRef.endsWith(".rs")) {
    expect(row.route).toBe("rust-direct-http");
    checkRust(source, rust[row.sourceRef as keyof typeof rust]);
  } else {
    checkScript(row, source, via, row.proofRef && read(row.proofRef));
  }
});

function staleRoutes(
  rows: readonly AiEvalRoute[],
  main: boolean,
  renderer: boolean,
) {
  if (!main && !renderer) return [];
  return rows
    .filter(
      ({ route, followsProduct }) =>
        followsProduct === "must-switch" &&
        ["product-direct", "legacy-agent-loop", "rust-direct-http"].includes(
          route,
        ),
    )
    .map((row) => row.sourceRef);
}

const pending = AI_EVAL_ROUTES.filter(
  (row) =>
    row.followsProduct === "switch-with-baseline" && row.route !== "mastra",
).map((row) => row.sourceRef);
it(`製品の門が開いたら旧経路を残さない（基準の取り直し待ち: ${pending.join(", ") || "なし"}）`, () => {
  expect(staleRoutes(AI_EVAL_ROUTES, mainOpen, rendererOpen)).toEqual([]);
});

it("経路が不明・混在・表と不一致なら拒む（コメントや文字列は呼び出しではない）", () => {
  const agent = 'import { runLiveAgent as run } from "./aiLiveHarness"; run();';
  const row = {
    sourceRef: "sample.live.test.ts",
    route: "direct-http",
  } as const;
  for (const source of [
    agent,
    '// fetch(url)\n"runLiveSingleShot()";',
    'fetch("/local")',
    'import { runLiveSingleShot } from "./aiLiveHarness";',
    `${agent} fetch("https://openrouter.ai/api/v1/chat/completions");`,
  ]) {
    expect(() => checkScript(row, source)).toThrow();
  }
  checkScript({ ...row, route: "legacy-agent-loop" }, agent);
});

it("送信の helper を名前空間や動的な import で隠せない", () => {
  const row = {
    sourceRef: "sample.live.test.ts",
    route: "direct-http",
  } as const;
  const direct = 'fetch("https://openrouter.ai/api/v1/chat/completions");';
  checkScript(row, direct);
  for (const hidden of [
    'import * as h from "./aiLiveHarness"; h.runLiveAgent();',
    'const h = await import("./aiLiveHarness"); h.runLiveAgent();',
    'import * as h from "./aiLiveHarness.js"; h.runLiveAgent();',
    'const h = await import("./agentLoop.ts"); h.runAgentLoop();',
    'import { runLiveAgent } from "./aiLiveHarness.ts"; runLiveAgent();',
    'import { runAgentLoop } from "./agentLoop.ts"; runAgentLoop();',
  ])
    expect(() => checkScript(row, hidden + direct)).toThrow();
});

it("診断の送信 helper は import して呼び、実際に提供元へ送る", () => {
  const row = {
    sourceRef: "sample.live.test.ts",
    via: "sender.ts",
    route: "direct-http",
  } as const;
  const entry =
    'import {sendAnthropicMessages} from "./sender"; sendAnthropicMessages();';
  const helper =
    'export function sendAnthropicMessages() { fetch("https://api.anthropic.com/v1/messages"); }';
  checkScript(row, entry, helper);
  expect(() => checkScript(row, entry, `// ${helper}`)).toThrow();
  expect(() =>
    checkScript(row, entry.replace("./sender", "./other"), helper),
  ).toThrow();
});

it("起動 helper が門を開いたら product-direct のままにできない", () => {
  const row = {
    sourceRef: measure,
    via: "scripts/quality/identity-review-load/launcher-common.mjs",
    route: "product-direct",
  } as const;
  const entry = "window.identityLoad.bJudge();";
  checkScript(row, entry, "_electron.launch({ env: {} });");
  const via = `_electron.launch({ env: { ${owner}: "owner", ${nonce}: "uuid" } });`;
  expect(() => checkScript(row, entry, via)).toThrow();
  const proof = "Mastra を通る";
  checkScript(
    { ...row, route: "mastra", proof },
    `${entry} it("${proof}", () => {});`,
    via,
  );
});

it("Mastra の起動には両方の環境変数と通過を確認する試験名が要る", () => {
  const row = {
    sourceRef: "sample.live.test.ts",
    route: "mastra",
    proof: "Mastra を通る",
  } as const;
  const test = `it("${row.proof}", () => {});`;
  const launch = `app.launch({ env: { ${owner}: "owner", ${nonce}: "uuid" } });`;
  checkScript(row, launch + test);
  expect(() => checkScript(row, `// ${launch}\n${test}`)).toThrow();
  expect(() =>
    checkScript(row, launch.replace(nonce, "missing") + test),
  ).toThrow();
  expect(() =>
    checkScript({ ...row, proof: undefined }, launch + test),
  ).toThrow();
  expect(() => checkScript(row, launch)).toThrow();
  expect(() =>
    checkScript(
      row,
      `const labels = { ${owner}: value, ${nonce}: uuid }; ${test}`,
    ),
  ).toThrow();
});

it("起動に渡さない環境変数や空の値では Mastra と書けない", () => {
  const row = {
    sourceRef: "sample.live.test.ts",
    route: "mastra",
    proof: "Mastra を通る",
  } as const;
  const test = `it("${row.proof}", () => {});`;
  const pair = `${owner}: "owner", ${nonce}: "uuid"`;
  const launch = `app.launch({ env: { ${pair} } });`;
  const build = `function buildElectronLaunchEnv() { return { ${pair} }; }`;
  const setup = `const env = electronEnv({ ${pair} });`;
  checkScript(row, launch + test);
  checkScript(row, `${setup} app.launch({ env }); ${test}`);
  checkScript(
    row,
    `${build} app.launch({ env: buildElectronLaunchEnv() }); ${test}`,
  );
  for (const source of [
    setup,
    `${setup} app.launch({ env: {} });`,
    `${build} buildElectronLaunchEnv(); app.launch({});`,
    `if (false) { ${launch} }`,
    `if (false) { ${launch} } app.launch({});`,
    `app.launch({ env: { ${owner}: undefined, ${nonce}: "uuid" } });`,
    `app.launch({ env: { ${owner}: "owner", ${nonce}: " " } });`,
    `const empty = ""; app.launch({ env: { ${owner}: empty, ${nonce}: "uuid" } });`,
    `app.launch({ env: { ${pair}, ...{ ${owner}: "" } } });`,
    `app.launch({ env: { ${pair}, ${nonce}: "" } });`,
    `app.launch({ env: { ${pair} }, ...options });`,
    `${setup} env["${owner}"] = ""; app.launch({ env });`,
    `${setup} env.${nonce} = ""; app.launch({ env });`,
    `app.launch({ env: { /* ${pair} */ } });`,
    `app.launch({ env: { ${owner}: "owner" } }); app.launch({ env: { ${nonce}: "uuid" } });`,
    `const unusedEnv = { ${pair} };`,
    `const options = { env: { ${pair} } };`,
    `process.env["${owner}"] = value; process.env["${nonce}"] = uuid;`,
    `app.launch({}); const launchEnv = { ${pair} };`,
    `app.launch({ env: { ${owner}: "", ${nonce}: "" } });`,
  ])
    expect(() => checkScript(row, source + test), source).toThrow();
});

it("測定の起動用 env を既定の Electron 起動まで渡さなければ拒む", () => {
  const row = AI_EVAL_ROUTES.find((item) => item.sourceRef === measure)!;
  const launcher = read(row.via!);
  const entry = read(measure);
  const proof = read(row.proofRef!);
  for (const [from, to] of [
    ["...options", "env: {}"],
    ["return _electron.launch", "options.env = {}; return _electron.launch"],
    ["launchElectron: defaultLaunchElectron", "launchElectron: other"],
    ["env,\n      timeout:", "env: {},\n      timeout:"],
    ['phase = "launch";', `env[${JSON.stringify(nonce)}] = "";`],
    ["return electronEnv({", "return electronEnv(base); electronEnv({"],
    ["return electronEnv({", "return electronEnv(base); return electronEnv({"],
  ] as const) {
    expect(launcher).toContain(from);
    expect(
      () => checkScript(row, entry, launcher.replace(from, to), proof),
      from,
    ).toThrow();
  }
});

it("別ファイルの通過証拠は実行する試験の宣言だけを認める", () => {
  const row = {
    sourceRef: "sample.mjs",
    route: "mastra",
    proof: "Mastra を通る",
    proofRef: "sample.test.mjs",
  } as const;
  const launch = `app.launch({ env: { ${owner}: "owner", ${nonce}: "uuid" } });`;
  const test = `test("${row.proof}", () => {});`;
  checkScript(row, launch, undefined, test);
  for (const source of [
    `// ${test}`,
    test.replace("test(", "test.skip("),
    `describe.skip("suite", () => { ${test} });`,
    `test("${row.proof}", { skip: true }, () => {});`,
    `it("${row.proof}", (t) => { t.skip(); });`,
    `it("${row.proof}", ({ skip }) => skip());`,
    `it("${row.proof}", (t) => { t["skip"](); });`,
    `it("${row.proof}", () => { return; expect(1).toBe(1); });`,
    `const it = () => {}; it("${row.proof}", () => {});`,
    `test = () => {}; ${test}`,
    `globalThis.it = () => {}; it("${row.proof}", () => {});`,
    `if (false) ${test}`,
  ]) {
    expect(() => checkScript(row, launch + test, undefined, source)).toThrow();
  }
});

it("製品のどちらかの門が開けば旧経路を拒み、固定評価は基準の取り直しまで許す", () => {
  const rows: AiEvalRoute[] = [
    {
      sourceRef: measure,
      route: "product-direct",
      followsProduct: "must-switch",
      pathIds: [],
      note: "測定",
    },
    {
      sourceRef: "agent.live.test.ts",
      route: "legacy-agent-loop",
      followsProduct: "must-switch",
      pathIds: [],
      note: "道具",
    },
    {
      sourceRef: "review.rs",
      route: "rust-direct-http",
      followsProduct: "must-switch",
      pathIds: [],
      note: "校閲",
    },
    {
      sourceRef: "provider.rs",
      route: "rust-direct-http",
      followsProduct: "stays-direct",
      pathIds: [],
      note: "提供元の通信",
    },
    {
      sourceRef: baseline,
      route: "product-direct",
      followsProduct: "switch-with-baseline",
      pathIds: [],
      note: "固定評価",
    },
  ];
  expect(staleRoutes(rows, false, false)).toEqual([]);
  for (const [main, renderer] of [
    [true, false],
    [false, true],
    [true, true],
  ]) {
    expect(staleRoutes(rows, main, renderer)).toEqual([
      measure,
      "agent.live.test.ts",
      "review.rs",
    ]);
  }
});
