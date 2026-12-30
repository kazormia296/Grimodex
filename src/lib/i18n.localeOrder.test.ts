import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 英語の辞書は起動時に読まず、`ensureLocale("en")` で後から足す。feature ごとの追加翻訳
 * （`addResourceBundle`）は辞書より先にも後にも入りうるので、どちらの順でも英語の
 * 文言が同じになることを固定する。
 */
const FEATURE_TRANSLATIONS: ReadonlyArray<{
  file: string;
  install: () => Promise<void>;
}> = [
  {
    file: "features/chronicle/chronicleAuthorOrderTranslations.ts",
    install: async () =>
      (
        await import("@/features/chronicle/chronicleAuthorOrderTranslations")
      ).ensureChronicleAuthorOrderTranslations(),
  },
  {
    file: "features/chronicle/chronicleChangeTranslations.ts",
    install: async () =>
      (
        await import("@/features/chronicle/chronicleChangeTranslations")
      ).ensureChronicleChangeTranslations(),
  },
  {
    file: "features/codex/stateHistoryI18n.ts",
    install: async () =>
      (
        await import("@/features/codex/stateHistoryI18n")
      ).ensureStateHistoryTranslations(),
  },
  {
    file: "features/codex/connections/connectionsTranslations.ts",
    install: async () =>
      (
        await import("@/features/codex/connections/connectionsTranslations")
      ).ensureConnectionsTranslations(),
  },
  {
    file: "features/editor/beat/gridBeatWriteNoticeI18n.ts",
    install: async () =>
      (
        await import("@/features/editor/beat/gridBeatWriteNoticeI18n")
      ).ensureGridBeatWriteNoticeTranslations(),
  },
  {
    file: "application/chat/agentRunInterruptTranslations.ts",
    install: async () =>
      (
        await import("@/application/chat/agentRunInterruptTranslations")
      ).ensureAgentRunInterruptTranslations(),
  },
  {
    file: "features/export/zipExport/sessionTasksNoticeText.ts",
    install: async () =>
      (
        await import("@/features/export/zipExport/sessionTasksNoticeText")
      ).ensureSessionTasksNoticeTranslations(),
  },
  {
    file: "features/import/chatImportNotice.ts",
    install: async () =>
      (
        await import("@/features/import/chatImportNotice")
      ).ensureChatImportNotice(),
  },
  {
    file: "features/scene-scope-default/sceneScopeDefaultTranslations.ts",
    install: async () =>
      (
        await import("@/features/scene-scope-default/sceneScopeDefaultTranslations")
      ).ensureSceneScopeDefaultTranslations(),
  },
  {
    file: "features/related-scenes/nir1GraphTranslations.ts",
    install: async () =>
      (
        await import("@/features/related-scenes/nir1GraphTranslations")
      ).ensureNir1GraphTranslations(),
  },
  {
    file: "features/profile-egress/profileEgressAiStopText.ts",
    install: async () =>
      (
        await import("@/features/profile-egress/profileEgressAiStopText")
      ).ensureProfileEgressAiStopTranslations(),
  },
  {
    file: "features/profile-egress/profileEgressTranslations.ts",
    install: async () =>
      (
        await import("@/features/profile-egress/profileEgressTranslations")
      ).ensureProfileEgressTranslations(),
  },
  {
    file: "locales/liveReader.ts",
    install: async () =>
      (await import("@/locales/liveReader")).ensureLiveReaderTranslations(),
  },
  {
    file: "features/chat/nir1/nir1LocalGenerationTranslations.ts",
    install: async () =>
      (
        await import("@/features/chat/nir1/nir1LocalGenerationTranslations")
      ).ensureNir1LocalGenerationTranslations(),
  },
  {
    file: "features/editor/sceneMeta/bodyDeclaration/bodyDeclarationTranslations.ts",
    install: async () =>
      (
        await import("@/features/editor/sceneMeta/bodyDeclaration/bodyDeclarationTranslations")
      ).ensureBodyDeclarationTranslations(),
  },
  {
    file: "features/chronicle/chronicleActionResultText.ts",
    install: async () =>
      (
        await import("@/features/chronicle/chronicleActionResultText")
      ).ensureChronicleActionResultTranslations(),
  },
  {
    file: "features/editor/sceneMeta/sceneInterpretationTranslations.ts",
    install: async () =>
      (
        await import("@/features/editor/sceneMeta/sceneInterpretationTranslations")
      ).ensureSceneInterpretationTranslations(),
  },
  {
    file: "features/chat/outputTruncationTranslations.ts",
    install: async () =>
      (
        await import("@/features/chat/outputTruncationTranslations")
      ).ensureOutputTruncationTranslations(),
  },
  {
    file: "features/codex/identityCorrection/learnedRulesTranslations.ts",
    install: async () =>
      (
        await import("@/features/codex/identityCorrection/learnedRulesTranslations")
      ).ensureLearnedRulesTranslations(),
  },
  {
    file: "application/chat/mastraAgentAiPolicyDamaged.ts",
    install: async () => {
      await import("@/application/chat/mastraAgentAiPolicyDamaged");
    },
  },
  {
    file: "application/lifecycle/chatStopConfirmTranslations.ts",
    install: async () =>
      (
        await import("@/application/lifecycle/chatStopConfirmTranslations")
      ).ensureChatStopConfirmTranslations(),
  },
  {
    file: "features/chat/cliFailureTranslations.ts",
    install: async () => {
      await import("@/features/chat/cliFailureTranslations");
    },
  },
  {
    file: "features/chat/figure/chatFigureTranslations.ts",
    install: async () => {
      await import("@/features/chat/figure/chatFigureTranslations");
    },
  },
  {
    file: "features/chat/page/chatPageTranslations.ts",
    install: async () => {
      await import("@/features/chat/page/chatPageTranslations");
    },
  },
  {
    file: "features/chat/components/agentApproval/agentApprovalTranslations.ts",
    install: async () =>
      (
        await import("@/features/chat/components/agentApproval/agentApprovalTranslations")
      ).ensureAgentApprovalTranslations(),
  },
  {
    file: "features/chat/components/messageStopReasonTranslations.ts",
    install: async () =>
      (
        await import("@/features/chat/components/messageStopReasonTranslations")
      ).ensureMessageStopReasonTranslations(),
  },
  {
    file: "features/narrative-extraction/maintenance-ui/structureHealthRecountTranslations.ts",
    install: async () =>
      (
        await import("@/features/narrative-extraction/maintenance-ui/structureHealthRecountTranslations")
      ).ensureStructureHealthRecountTranslations(),
  },
];

const SRC_ROOT = path.resolve(__dirname, "..");

function sourceFiles(
  matches: (file: string) => boolean = () => true,
): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (
        /\.tsx?$/u.test(entry.name) &&
        !/\.(test|stories)\./u.test(entry.name) &&
        matches(absolute)
      ) {
        found.push(path.relative(SRC_ROOT, absolute).split(path.sep).join("/"));
      }
    }
  };
  walk(SRC_ROOT);
  return found.sort();
}

function sourceFilesCallingAddResourceBundle(): string[] {
  return sourceFiles((file) =>
    readFileSync(file, "utf8").includes("addResourceBundle("),
  );
}

async function englishResourcesAfter(
  order: "locale-first" | "features-first",
): Promise<unknown> {
  vi.resetModules();
  const { default: i18next, ensureLocale } = await import("@/lib/i18n");
  i18next.removeResourceBundle("en", "translation");
  if (order === "locale-first") await ensureLocale("en");
  for (const feature of FEATURE_TRANSLATIONS) await feature.install();
  if (order === "features-first") await ensureLocale("en");
  return structuredClone(i18next.getResourceBundle("en", "translation"));
}

describe("英語の辞書と feature の追加翻訳の登録順", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("追加翻訳を登録する module をすべて把握している", () => {
    expect(sourceFilesCallingAddResourceBundle()).toEqual(
      [
        ...FEATURE_TRANSLATIONS.map((feature) => feature.file),
        "lib/i18n.ts",
      ].sort(),
    );
  });

  it("辞書が先でも後でも、英語の文言は同じになる", async () => {
    const localeFirst = await englishResourcesAfter("locale-first");
    const featuresFirst = await englishResourcesAfter("features-first");
    expect(localeFirst).toMatchObject({
      agentRunInterrupt: { title: "This response was interrupted." },
    });
    expect(featuresFirst).toEqual(localeFirst);
  });

  it("日本語では辞書を読みにいかない", async () => {
    const { default: i18next, ensureLocale } = await import("@/lib/i18n");
    i18next.removeResourceBundle("en", "translation");
    await ensureLocale("ja");
    expect(i18next.hasResourceBundle("en", "translation")).toBe(false);
  });

  it("AI policy stop reasons keep matching order and confirmed wording", () => {
    const ja = JSON.parse(
      readFileSync(path.join(SRC_ROOT, "locales/ja.json"), "utf8"),
    );
    const en = JSON.parse(
      readFileSync(path.join(SRC_ROOT, "locales/en.json"), "utf8"),
    );
    expect(Object.keys(ja.aiPolicy.disabledReason)).toEqual(
      Object.keys(en.aiPolicy.disabledReason),
    );
    expect(ja.aiPolicy.disabledReason).toMatchObject({
      invalidPolicy: "AI ポリシーが壊れているため、書き込みを停止しました",
      projectUnavailable:
        "作品を読み込めていないため、AI の書き込みを止めました",
    });
    expect(en.aiPolicy.disabledReason).toMatchObject({
      invalidPolicy: "Writing was stopped because the AI policy is damaged.",
      projectUnavailable:
        "AI writing was stopped because the project is not loaded.",
    });
  });

  it("t に直接指定したキーには英訳または英語の単数形と複数形がある", async () => {
    const keys = new Set<string>();
    function collect(value: unknown, prefix = "") {
      if (value && typeof value === "object") {
        for (const [name, child] of Object.entries(value)) {
          collect(child, prefix ? `${prefix}.${name}` : name);
        }
      } else {
        keys.add(prefix);
      }
    }
    collect(await englishResourcesAfter("locale-first"));

    const missing = new Map<string, string[]>();
    const call = /(?<![\w$])t\(\s*"([A-Za-z][\w]*(?:\.[\w]+)+)"/gu;
    for (const file of sourceFiles()) {
      // コメントを除いても呼び出し元の行番号は変えない。
      const source = readFileSync(path.join(SRC_ROOT, file), "utf8").replace(
        /\/\*[\s\S]*?\*\/|^[ \t]*\/\/.*$/gmu,
        (comment) => comment.replace(/[^\n]/gu, " "),
      );
      for (const match of source.matchAll(call)) {
        const key = match[1];
        if (
          keys.has(key) ||
          (keys.has(`${key}_one`) && keys.has(`${key}_other`))
        )
          continue;
        const sites = missing.get(key) ?? [];
        if (sites.length < 3) {
          const line = source.slice(0, match.index).split("\n").length;
          sites.push(`${file}:${line}`);
          missing.set(key, sites);
        }
      }
    }
    const details = [...missing].map(
      ([key, sites]) => `${key}: ${sites.join(", ")}`,
    );
    expect(missing.size, details.join("\n")).toBe(0);
  });
});

describe("changeUiLanguage", () => {
  it("辞書を入れてから切り替え、読み込み中の古い要求は適用しない", async () => {
    vi.resetModules();
    const { default: i18next, changeUiLanguage } = await import("@/lib/i18n");
    i18next.removeResourceBundle("en", "translation");
    const toEnglish = changeUiLanguage("en");
    const backToJapanese = changeUiLanguage("ja");
    await Promise.all([toEnglish, backToJapanese]);
    expect(i18next.language).toBe("ja");

    await changeUiLanguage("en");
    expect(i18next.language).toBe("en");
    expect(i18next.hasResourceBundle("en", "translation")).toBe(true);
    expect(i18next.t("common.error")).toBe(
      i18next.getResource("en", "translation", "common.error"),
    );
    await changeUiLanguage("ja");
  });

  it("辞書を読めなかったときも切り替え、裏で読み直して、読めたら描き直す", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const {
        default: i18next,
        changeUiLanguage,
        uiLanguageSettled,
      } = await import("@/lib/i18n");
      i18next.removeResourceBundle("en", "translation");
      await i18next.changeLanguage("ja");
      const add = vi
        .spyOn(i18next, "addResourceBundle")
        .mockImplementationOnce(() => {
          throw new Error("chunk load failed");
        });
      const languageChanged = vi.fn();
      i18next.on("languageChanged", languageChanged);

      await changeUiLanguage("en");
      await uiLanguageSettled();
      expect(i18next.language).toBe("en");
      expect(i18next.hasResourceBundle("en", "translation")).toBe(false);
      expect(languageChanged).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() =>
        expect(i18next.hasResourceBundle("en", "translation")).toBe(true),
      );
      await vi.waitFor(() => expect(languageChanged).toHaveBeenCalledTimes(2));
      expect(i18next.language).toBe("en");

      i18next.off("languageChanged", languageChanged);
      add.mockRestore();
      await changeUiLanguage("ja");
    } finally {
      vi.useRealTimers();
    }
  });
});
