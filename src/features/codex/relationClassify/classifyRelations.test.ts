import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyRelations,
  ConfirmationError,
  previewRelations,
} from "./classifyRelations";
import { editRelationCategory } from "./editRelationCategory";
import { beginEntryExclusion } from "../entryExclusion";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";

const m = vi.hoisted(() => {
  const entries = [
    {
      id: "private-left",
      name: "private-name",
      aliases: "[]",
      contextMode: "mentioned",
      content: "private-body",
    },
    {
      id: "private-right",
      name: "private-other",
      aliases: "[]",
      contextMode: "always",
      content: "",
    },
    {
      id: "private-hidden",
      name: "private-hidden",
      aliases: '["private-alias"]',
      contextMode: "hidden",
      content: "",
    },
  ];
  function row(id: string, label = "師弟", category: string | null = null) {
    return {
      id,
      label,
      fromCodexId: entries[0].id,
      toCodexId: entries[1].id,
      category,
      version: 1,
      relationType: "custom",
      directionality: "directed",
      categorySource: category ? "human" : null,
    };
  }
  function state() {
    return {
      entries: structuredClone(entries),
      rows: [row("private-id")],
      phases: [] as { entryId: string; contextModeOverride: string }[],
      project: "p",
      workspace: "first",
      open: true,
      blocked: false,
      restricted: false,
      text: JSON.stringify({
        assignments: [{ name: "師弟", category: "教育" }],
      }),
      settings: {} as Record<string, unknown>,
      override: {} as Record<string, unknown>,
    };
  }
  const unsubscribe = vi.fn();
  return {
    state,
    s: state(),
    row,
    unsubscribe,
    relations: vi.fn(),
    phases: vi.fn(),
    entries: vi.fn(),
    read: vi.fn(),
    snapshot: vi.fn(),
    write: vi.fn(),
    audit: vi.fn(),
    cancel: vi.fn(),
    usage: vi.fn(),
    dispatch: vi.fn(),
    policy: vi.fn(),
    license: vi.fn(),
    project: vi.fn(),
  };
});
vi.mock("@/features/project/api", () => ({ getProject: m.project }));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => m.s.project,
  getProjectRevision: () => 1,
}));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    getState: () => ({
      activeWorkspacePath: m.s.workspace,
      workspaceOpenRevision: 1,
    }),
  },
}));
vi.mock("../api", () => ({ listCodexContextSnapshot: m.snapshot }));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: m.read,
  setCodexRelationCategories: m.write,
}));
vi.mock("../codexRelationEvents", () => ({
  subscribeCodexRelationsChanged: m.relations,
}));
vi.mock("../codexStore", () => ({
  useCodexStore: {
    subscribe: m.entries,
    getState: () => ({
      completionTargets: m.s.entries,
      completionTargetsProjectId: "p",
    }),
  },
}));
vi.mock("../phaseStore", () => ({
  usePhaseStore: {
    subscribe: m.phases,
    getState: () => ({ phasesByEntry: {} }),
  },
  hasUnverifiedPhaseList: () => false,
}));
vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => m.s.override,
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: m.s.settings }) },
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: m.usage,
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  isAiFeatureBlockedByPolicy: () => m.s.blocked,
  blockIfPolicyOff: m.policy,
}));
vi.mock("@/features/license/gate", () => ({
  isWriteRestrictedByLicense: () => m.s.restricted,
  blockIfUnlicensed: m.license,
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: m.audit,
  cancelAiAuditExecution: m.cancel,
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  skipAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({
  isIpcLifecycleCancellation: () => false,
  invoke: (
    cmd: string,
    args: unknown,
    guard?: { allow: () => boolean; cancelledValue: unknown },
  ) => (guard && !guard.allow() ? guard.cancelledValue : m.dispatch(cmd, args)),
}));

function response() {
  return {
    blocks: [{ type: "text", content: m.s.text }],
    inputTokens: 15,
    outputTokens: 7,
    stopReason: "end_turn",
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  m.s = m.state();
  m.s.settings = {
    ...DEFAULT_AI_SETTINGS,
    provider: "openrouter",
    model: "default",
  };
  m.project.mockResolvedValue({ language: "ja" });
  m.read.mockImplementation(() => structuredClone(m.s.rows));
  m.snapshot.mockImplementation(() =>
    structuredClone({ entries: m.s.entries, phases: m.s.phases }),
  );
  m.policy.mockImplementation(() => m.s.blocked);
  m.license.mockImplementation(() => m.s.restricted);
  m.entries.mockReturnValue(m.unsubscribe);
  m.phases.mockReturnValue(m.unsubscribe);
  m.relations.mockReturnValue(m.unsubscribe);
  m.audit.mockImplementation(async (input) => ({
    ...input,
    executionId: "exec",
  }));
  m.dispatch.mockImplementation(response);
  m.write.mockImplementation(async (_p, _source, items: { id: string }[]) => ({
    appliedIds: items.map((r) => r.id),
    skippedIds: [],
  }));
});

async function request(triedNames = new Set<string>()) {
  return {
    preview: await previewRelations("p", triedNames),
    projectId: "p",
    isOpen: () => m.s.open,
    omitNames: new Set<string>(),
    omitCategories: new Set<string>(),
  };
}
async function send() {
  return classifyRelations(await request());
}

it("確認した関係名と分類名だけを指定の送り先に送る", async () => {
  m.s.rows.push(
    m.row("secret", "外す"),
    m.row("cat", "別", "師友"),
    m.row("cat2", "別", "非送信"),
    m.row("alias", "private-alias"),
    { ...m.row("private-edge", "private-label"), toCodexId: "private-hidden" },
  );
  const input = await request();
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.dispatch).not.toHaveBeenCalled();
  expect(input.preview).toMatchObject({
    relationNames: ["外す", "師弟"],
    existingCategories: ["師友", "非送信"],
    excluded: 2,
  });
  expect(input.preview).not.toHaveProperty("closedNameKeys");
  input.omitNames.add("外す");
  input.omitCategories.add("非送信");
  const pending = classifyRelations(input);
  input.omitNames.clear();
  input.omitCategories.clear();
  const outcome = await pending;
  expect(outcome).toMatchObject({
    kind: "result",
    done: 1,
    groups: [
      {
        name: "師弟",
        category: "教育",
        relations: [
          {
            id: "private-id",
            fromCodexId: "private-left",
            toCodexId: "private-right",
            directionality: "directed",
          },
        ],
      },
    ],
  });
  expect(m.dispatch).toHaveBeenCalledTimes(1);
  expect(m.dispatch).toHaveBeenCalledWith(
    "send_chat_message",
    expect.objectContaining({
      provider: "openrouter",
      model: "default",
      endpointId: null,
      auditContext: expect.objectContaining({
        projectId: "p",
        pathId: "codex_relation_classify",
      }),
    }),
  );
  expect(m.audit.mock.calls[0][0].metadata.operationScopeId).toBe(
    "codex_relation_classify",
  );
  const { messages } = m.dispatch.mock.calls[0][1];
  expect(messages).toHaveLength(1);
  expect(messages[0].content).not.toMatch(/private-|外す|非送信/);
  expect(messages[0].content.split("[relationNames]\n")[1]).toEqual(
    '"師弟"\n[existingCategories]\n"師友"',
  );
  expect(m.usage).toHaveBeenCalledWith({
    surface: "codex_relation_classify",
    projectId: "p",
    provider: "openrouter",
    model: "default",
    tokensIn: 15,
    tokensOut: 7,
  });
  expect(m.unsubscribe).toHaveBeenCalledTimes(3);
});

it.each([
  ["モデル", { model: "" }],
  ["提供元", { provider: "unknown" }],
] as const)("送り先の確認：%s", async (_, settings) => {
  const input = await request();
  Object.assign(m.s.settings, settings);
  expect((await classifyRelations(input)).kind).toBe("failed");
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.dispatch).not.toHaveBeenCalled();
});

it("送信前の確認：関係の版", async () => {
  const input = await request();
  m.s.rows[0].version++;
  expect(await classifyRelations(input)).toMatchObject({
    kind: "result",
    done: 1,
  });
  expect(m.dispatch).toHaveBeenCalledTimes(1);
});

it("送信前の確認：作品の照合", async () => {
  const input = await request();
  m.project.mockImplementationOnce(async () => {
    m.s.project = "other";
    return { language: "ja" };
  });
  expect(await classifyRelations(input)).toEqual({ kind: "stopped" });
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.dispatch).not.toHaveBeenCalled();
  expect(m.unsubscribe).toHaveBeenCalledTimes(3);
});

it("監査時の確認：一覧の項目名", async () => {
  m.audit.mockImplementationOnce(async (input) => {
    const before = structuredClone(m.s.entries);
    m.s.entries[0].name = "別の名前";
    m.entries.mock.calls[0][0]({ entries: m.s.entries }, { entries: before });
    return input;
  });
  expect(await send()).toMatchObject({
    kind: "changed",
    namesChanged: false,
    routeChanged: false,
  });
  expect(m.dispatch).not.toHaveBeenCalled();
  expect(m.cancel).toHaveBeenCalledTimes(1);
});

it("英語作品の割り当てと互換エンドポイントを使う", async () => {
  m.s.override = {
    provider: "openai-compatible",
    model: "assigned",
    endpointId: "e",
  };
  m.s.settings.openaiCompatibleEndpoints = [
    { id: "e", baseUrl: "https://example.test/api", apiVariant: "chat" },
  ];
  m.project.mockResolvedValue({ language: "en" });
  const input = await request();
  await classifyRelations(input);
  const args = m.dispatch.mock.calls[0][1];
  expect(args).toMatchObject({ ...m.s.override, apiVariant: "chat" });
  expect(input.preview.route).toMatchObject(m.s.override);
  expect(args.messages[0].content).toContain("You are an editor");
});

it("作品の読みが失敗した場合は日本語、Ollama は確認時の接続先を使う", async () => {
  m.project.mockRejectedValue(new Error());
  Object.assign(m.s.settings, {
    provider: "ollama",
    ollamaEndpoint: "http://localhost:11434",
  });
  await send();
  expect(m.dispatch.mock.calls[0][1].expectedOllamaEndpoint).toBe(
    "http://localhost:11434",
  );
  expect(m.dispatch.mock.calls[0][1].messages[0].content).toContain("あなたは");
});

it("すべて外すと監査も送信もしない", async () => {
  const input = await request();
  input.omitNames.add("師弟");
  await classifyRelations(input);
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.dispatch).not.toHaveBeenCalled();
});

it.each(["増加", "減少", "分類", "送り先", "両方"])(
  "%s の変化で一覧を更新する",
  async (change) => {
    const input = await request();
    if (change === "増加" || change === "両方")
      m.s.rows.push(m.row("r", "親子"));
    if (change === "減少") m.s.entries[0].contextMode = "hidden";
    if (change === "分類") m.s.rows.push(m.row("r", "親子", "家族"));
    if (change === "送り先" || change === "両方") m.s.settings.model = "new";
    const output = await classifyRelations(input);
    expect(output).toMatchObject({
      kind: "changed",
      namesChanged: change !== "送り先",
      routeChanged: change === "送り先" || change === "両方",
    });
    if (output.kind === "changed" && change === "減少")
      expect(output.preview.relationNames).toEqual([]);
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.dispatch).not.toHaveBeenCalled();
    expect(m.unsubscribe).toHaveBeenCalledTimes(3);
  },
);

it("確認時に別名や DB が読めない場合は送らない", async () => {
  const input = await request();
  m.s.entries[2].aliases = "broken";
  await expect(request()).rejects.toBeInstanceOf(ConfirmationError);
  expect(await classifyRelations(input)).toEqual({
    kind: "confirmationFailed",
  });
  m.read.mockRejectedValue(new Error());
  expect(await classifyRelations(input)).toEqual({
    kind: "confirmationFailed",
  });
  expect(m.dispatch).not.toHaveBeenCalled();
});

it.each(["購読直後", "再取得直後"])("再確認の購読解除：%s", async (when) => {
  const input = await request();
  const stops = [vi.fn(), vi.fn(), vi.fn()];
  m.entries.mockReturnValueOnce(stops[0]);
  m.phases.mockReturnValueOnce(stops[1]);
  m.relations.mockReturnValueOnce(stops[2]);
  let finish: (() => void) | undefined;
  try {
    if (when === "購読直後") finish = beginEntryExclusion("private-left");
    else
      m.project.mockImplementationOnce(async () => {
        finish = beginEntryExclusion("private-left");
        return { language: "ja" };
      });
    expect(await classifyRelations(input)).toEqual({
      kind: "confirmationFailed",
    });
    expect(m.snapshot).toHaveBeenCalledTimes(when === "購読直後" ? 1 : 2);
    for (const stop of stops) expect(stop).toHaveBeenCalledTimes(1);
    expect(m.dispatch).not.toHaveBeenCalled();
  } finally {
    finish?.();
  }
});

it("監査開始より前の変更で処理を止める", async () => {
  const input = await request();
  m.snapshot.mockImplementationOnce(() => {
    m.relations.mock.calls[0][1]();
    return { entries: m.s.entries, phases: [] };
  });
  expect(await classifyRelations(input)).toMatchObject({
    kind: "changed",
    namesChanged: false,
    routeChanged: false,
  });
  expect(m.audit).not.toHaveBeenCalled();
  expect(m.dispatch).not.toHaveBeenCalled();
});

it.each(["blocked", "restricted"] as const)(
  "開始前に %s なら送らない",
  async (key) => {
    m.s[key] = true;
    expect(await send()).toEqual({ kind: "stopped" });
    expect(m.dispatch).not.toHaveBeenCalled();
    if (key === "blocked") expect(m.license).not.toHaveBeenCalled();
  },
);

it("監査を開始できなければ送らない", async () => {
  m.audit.mockRejectedValue(new Error());
  expect(await send()).toEqual({ kind: "failed", tried: [] });
  expect(m.dispatch).not.toHaveBeenCalled();
  expect(m.write).not.toHaveBeenCalled();
});

it("制限モードなどで送信が拒まれた場合は書かない", async () => {
  m.dispatch.mockRejectedValue(new Error("restricted"));
  expect(await send()).toEqual({ kind: "failed", tried: [] });
  expect(m.write).not.toHaveBeenCalled();
});

describe("監査の開始を待つ間", () => {
  it.each([
    [
      "除外",
      () => {
        const before = structuredClone(m.s.entries);
        m.s.entries[0].contextMode = "hidden";
        m.entries.mock.calls[0][0](
          { entries: m.s.entries },
          { entries: before },
        );
      },
    ],
    [
      "時期",
      () => {
        m.s.phases.push({
          entryId: "private-left",
          contextModeOverride: "hidden",
        });
        m.phases.mock.calls[0][0](
          { phasesByEntry: { x: 1 } },
          { phasesByEntry: {} },
        );
      },
    ],
    ["関係", () => m.relations.mock.calls[0][1]()],
    [
      "送り先",
      () => {
        m.s.settings.model = "other";
      },
    ],
    [
      "画面",
      () => {
        m.s.open = false;
      },
    ],
    [
      "使用設定",
      () => {
        m.s.blocked = true;
      },
    ],
    [
      "ライセンス",
      () => {
        m.s.restricted = true;
      },
    ],
    [
      "作品",
      () => {
        m.s.project = "other";
      },
    ],
  ] as const)("%s が変われば送信しない", async (_, change) => {
    m.audit.mockImplementationOnce(async (input) => {
      change();
      return input;
    });
    const output = await send();
    expect(output.kind).toBe(
      ["除外", "時期", "関係", "送り先"].includes(_) ? "changed" : "stopped",
    );
    expect(m.dispatch).not.toHaveBeenCalled();
    expect(m.write).not.toHaveBeenCalled();
    expect(m.cancel).toHaveBeenCalledTimes(1);
    expect(m.unsubscribe).toHaveBeenCalledTimes(3);
  });
  it("項目が同じ内容で再取得されたときは送る", async () => {
    m.audit.mockImplementationOnce(async (input) => {
      m.entries.mock.calls[0][0](
        { entries: [...m.s.entries].reverse() },
        { entries: structuredClone(m.s.entries) },
      );
      return input;
    });
    expect(await send()).toMatchObject({ kind: "result", done: 1 });
  });
});

it.each(["project", "workspace", "open", "blocked", "restricted"] as const)(
  "応答待ちで %s が変われば書かない",
  async (key) => {
    m.dispatch.mockImplementationOnce(() => {
      if (key === "project" || key === "workspace") m.s[key] = "other";
      else if (key === "open") m.s.open = false;
      else m.s[key] = true;
      return response();
    });
    expect(await send()).toEqual({ kind: "stopped" });
    expect(m.write).not.toHaveBeenCalled();
    if (key === "project" || key === "workspace")
      expect(m.usage).not.toHaveBeenCalled();
  },
);

it("塊を読む途中で閉じた画面では書かない", async () => {
  m.dispatch.mockImplementationOnce(() => {
    m.snapshot
      .mockResolvedValueOnce({ entries: m.s.entries, phases: [] })
      .mockImplementationOnce(() => {
        m.s.open = false;
        return { entries: m.s.entries, phases: [] };
      });
    return response();
  });
  expect(await send()).toEqual({ kind: "stopped" });
  expect(m.write).not.toHaveBeenCalled();
});

it.each(["削除", "作者の分類", "改名", "端の除外", "分類名の除外"])(
  "送信後の%sで対象が空なら書かない",
  async (change) => {
    m.dispatch.mockImplementationOnce(() => {
      if (change === "削除") m.s.rows = [];
      if (change === "作者の分類")
        m.s.rows = [m.row("private-id", "師弟", "指導")];
      if (change === "改名") m.s.rows[0].label = "先生";
      if (change === "端の除外") m.s.entries[0].contextMode = "hidden";
      if (change === "分類名の除外") {
        m.snapshot.mockResolvedValueOnce({
          entries: structuredClone(m.s.entries),
          phases: [],
        });
        m.s.entries[2].name = "教育";
      }
      return response();
    });
    expect(await send()).toMatchObject({
      kind: "result",
      done: 0,
      skipped: 1,
      pending: 0,
      groups: [],
    });
    expect(m.write).not.toHaveBeenCalled();
  },
);

it("送る直前の版を使い、新しい関係名の数にかかわらず変更を照合する", async () => {
  const input = await request();
  m.s.rows[0].version = 5;
  m.dispatch.mockImplementationOnce(() => {
    m.s.rows[0].version = 6;
    for (let i = 0; i < 110; i++) m.s.rows.push(m.row("id" + i, "a" + i));
    return response();
  });
  m.write.mockResolvedValue({ appliedIds: [], skippedIds: ["private-id"] });
  expect(await classifyRelations(input)).toMatchObject({
    done: 0,
    skipped: 1,
    pending: 0,
  });
  expect(m.write).toHaveBeenCalledWith("p", "ai", [
    { id: "private-id", baseVersion: 5, category: "教育" },
  ]);
});

it.each(["応答直後", "書込み直前"])(
  "%s に非公開の別名が読めない場合は失敗する",
  async (when) => {
    m.dispatch.mockImplementationOnce(() => {
      if (when === "書込み直前")
        m.snapshot.mockResolvedValueOnce({
          entries: structuredClone(m.s.entries),
          phases: [],
        });
      m.s.entries[2].aliases = "broken";
      return response();
    });
    expect(await send()).toEqual({ kind: "failed", tried: [] });
    expect(m.write).not.toHaveBeenCalled();
  },
);

it("応答後に非公開になった分類名は採用しない", async () => {
  m.dispatch.mockImplementationOnce(() => {
    m.s.entries[2].name = "教育";
    return response();
  });
  expect(await send()).toEqual({ kind: "failed", tried: ["師弟"] });
  expect(m.write).not.toHaveBeenCalled();
});

it.each([
  "壊れた JSON",
  '{"assignments":[{"name":"別","category":"教育"}]}',
  '{"assignments":[]}',
])("分類が付かなかった100種類の次に新しい名前を優先する (%#)", async (text) => {
  m.s.rows = Array.from({ length: 101 }, (_, i) =>
    m.row("r" + i, String(i).padStart(3, "0")),
  );
  m.s.text = text;
  const output = await send();
  expect(output.kind).toBe(text.includes("[]") ? "result" : "failed");
  if (output.kind !== "failed" && output.kind !== "result") throw new Error();
  expect(output.tried).toHaveLength(100);
  expect((await request(new Set(output.tried))).preview.relationNames[0]).toBe(
    "100",
  );
  expect(m.write).not.toHaveBeenCalled();
});

it.each(["成功", "最初に失敗", "途中で失敗", "読み取り失敗"])(
  "同名の501件を分けて書く (%s)",
  async (mode) => {
    m.s.rows = Array.from({ length: 501 }, (_, i) => m.row(String(i)));
    if (mode === "最初に失敗") m.write.mockRejectedValueOnce(new Error());
    if (mode === "途中で失敗" || mode === "読み取り失敗") {
      m.write.mockImplementationOnce(
        async (_project, _source, items: { id: string }[]) => {
          if (mode === "読み取り失敗")
            m.read.mockRejectedValueOnce(new Error());
          else m.write.mockRejectedValueOnce(new Error());
          return {
            appliedIds: items.slice(1).map((row) => row.id),
            skippedIds: [items[0].id],
          };
        },
      );
    }
    const output = await send();
    expect(m.write.mock.calls[0][2]).toHaveLength(500);
    if (mode === "最初に失敗") {
      expect(output.kind).toBe("failed");
      expect(m.write).toHaveBeenCalledTimes(1);
    } else if (mode === "成功") {
      expect(m.write.mock.calls[1][2]).toHaveLength(1);
      expect(output).toMatchObject({
        kind: "result",
        done: 501,
        skipped: 0,
        pending: 0,
      });
    } else
      expect(output).toMatchObject({
        kind: "result",
        done: 499,
        skipped: 1,
        pending: 1,
      });
  },
);

function notices() {
  return [...m.policy.mock.results, ...m.license.mock.results].filter(
    ({ value }) => value === true,
  ).length;
}

it.each(["使用設定", "ライセンス", "画面", "作品"])(
  "分類の書込みと件数：%s",
  async (mode) => {
    m.s.rows = Array.from({ length: 501 }, (_, i) => m.row(String(i)));
    m.write.mockImplementationOnce(
      async (_project, _source, items: { id: string }[]) => {
        if (mode === "使用設定") m.s.blocked = true;
        if (mode === "ライセンス") m.s.restricted = true;
        if (mode === "画面") m.s.open = false;
        if (mode === "作品") m.s.project = "other";
        return { appliedIds: items.map((row) => row.id), skippedIds: [] };
      },
    );
    const output = await send();
    if (mode === "画面" || mode === "作品")
      expect(output).toEqual({ kind: "stopped" });
    else
      expect(output).toMatchObject({ kind: "result", done: 500, pending: 1 });
    expect(m.write).toHaveBeenCalledTimes(1);
    expect(notices()).toBe(0);
  },
);

it.each([0, 500])("分類の書込みと通知：適用 %i 件", async (done) => {
  m.s.rows = Array.from({ length: 501 }, (_, i) => m.row(String(i)));
  m.write.mockImplementationOnce(
    async (_project, _source, items: { id: string }[]) => {
      m.read.mockImplementationOnce(() => {
        m.s.blocked = true;
        throw new Error();
      });
      const ids = items.map((row) => row.id);
      return { appliedIds: ids.slice(0, done), skippedIds: ids.slice(done) };
    },
  );
  const output = await send();
  if (done) expect(output).toMatchObject({ kind: "result", done, pending: 1 });
  else expect(output).toEqual({ kind: "stopped" });
  expect(m.write).toHaveBeenCalledTimes(1);
  expect(notices()).toBe(done ? 0 : 1);
});

it("分類の書込み直前の使用設定：二つ目の塊", async () => {
  m.s.rows = Array.from({ length: 501 }, (_, i) => m.row(String(i)));
  m.write.mockImplementationOnce(
    async (_project, _source, items: { id: string }[]) => {
      m.snapshot.mockImplementationOnce(() => {
        m.s.blocked = true;
        return { entries: m.s.entries, phases: [] };
      });
      return { appliedIds: items.map((row) => row.id), skippedIds: [] };
    },
  );
  expect(await send()).toMatchObject({
    kind: "result",
    done: 500,
    skipped: 0,
    pending: 1,
  });
  expect(m.s.blocked).toBe(true);
  expect(m.write).toHaveBeenCalledTimes(1);
  expect(notices()).toBe(0);
});

it("分類の書込み直前の使用設定", async () => {
  m.dispatch.mockImplementationOnce(() => {
    m.snapshot
      .mockResolvedValueOnce({ entries: m.s.entries, phases: [] })
      .mockImplementationOnce(() => {
        m.s.blocked = true;
        return { entries: m.s.entries, phases: [] };
      });
    return response();
  });
  expect(await send()).toEqual({ kind: "stopped" });
  expect(m.write).not.toHaveBeenCalled();
  expect(notices()).toBe(1);
});

it("人が直した分類は次回の候補に使い、その関係には書かない", async () => {
  m.s.rows[0].category = "教育";
  m.s.rows[0].categorySource = "ai";
  m.s.rows[0].version = 9;
  m.s.rows.push(m.row("second", "師弟", "親類"));
  m.s.rows.push({ ...m.row("renamed", "先輩", "教育"), categorySource: "ai" });
  await editRelationCategory("p", "private-id", " 指導 ", {
    name: "師弟",
    category: "教育",
    source: "ai",
  });
  expect(m.write).toHaveBeenCalledWith("p", "human", [
    { id: "private-id", baseVersion: 9, category: "指導" },
  ]);
  m.s.rows[0] = m.row("private-id", "師弟", "指導");
  m.s.rows.push(m.row("third"));
  const input = await request();
  expect(input.preview.existingCategories).toContain("指導");
  await classifyRelations(input);
  expect(m.write).toHaveBeenLastCalledWith("p", "ai", [
    { id: "third", baseVersion: 1, category: "教育" },
  ]);
});

it("作者の編集には AI の設定を使わない", async () => {
  m.s.blocked = true;
  m.s.rows = [{ ...m.row("edge", "師弟", "教育"), categorySource: "ai" }];
  await editRelationCategory("p", "edge", null, {
    name: "師弟",
    category: "教育",
    source: "ai",
  });
  expect(m.write).toHaveBeenCalledExactlyOnceWith("p", "human", [
    { id: "edge", baseVersion: 1, category: null },
  ]);
});

it("分類の結果に書込み用の行の両端と向きを使う", async () => {
  m.dispatch.mockImplementationOnce(() => {
    m.read.mockReturnValueOnce(structuredClone(m.s.rows));
    Object.assign(m.s.rows[0], {
      fromCodexId: "private-right",
      toCodexId: "private-left",
      directionality: "symmetric",
    });
    return response();
  });
  expect(await send()).toMatchObject({
    kind: "result",
    groups: [
      {
        relations: [
          {
            id: "private-id",
            fromCodexId: "private-right",
            toCodexId: "private-left",
            directionality: "symmetric",
          },
        ],
      },
    ],
  });
  expect(m.read).toHaveBeenCalledTimes(4);
});

it("応答待ちに候補が100種類以上増えても確認した関係に分類が付く", async () => {
  m.dispatch.mockImplementationOnce(() => {
    for (let i = 0; i < 110; i++) m.s.rows.push(m.row("new" + i, "a" + i));
    return response();
  });
  expect(await send()).toMatchObject({
    kind: "result",
    done: 1,
    groups: [
      { name: "師弟", category: "教育", relations: [{ id: "private-id" }] },
    ],
  });
});
