// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";
import { AiProjectSettings } from "./AiProjectSettings";

const settings = vi.hoisted(() => ({
  values: {
    "ai.autoAcceptBodyProposals": false,
    "ai.semanticRecall": true,
    "ai.hybridRecall": true,
    "ai.chatRecall": true,
    "ai.semanticReranker": false,
  } as Record<string, boolean>,
  setters: new Map<string, ReturnType<typeof vi.fn>>(),
}));
const projectState = vi.hoisted(() => ({
  isLoading: false,
  language: "ja",
  aiPolicy: null as string | null,
  updateField: vi.fn(),
  updateAiPolicy: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("../hooks/useProjectSettings", () => ({
  useProjectSettings: () => ({
    project: {
      language: projectState.language,
      aiPolicy: projectState.aiPolicy,
      outline: null,
      targetReaders: null,
      styleGuide: null,
      aiInstructions: null,
    },
    isLoading: projectState.isLoading,
    updateField: projectState.updateField,
    updateAiPolicy: projectState.updateAiPolicy,
  }),
}));

vi.mock("../useSettingControl", () => ({
  useSettingBoolean: (key: string, fallback: boolean) => {
    const [value, setValue] = useState(settings.values[key] ?? fallback);
    let setter = settings.setters.get(key);
    if (!setter) {
      setter = vi.fn(setValue);
      settings.setters.set(key, setter);
    }
    return {
      value,
      setValue: setter,
    };
  },
}));

beforeEach(() => {
  projectState.isLoading = false;
  settings.values["ai.autoAcceptBodyProposals"] = false;
  settings.values["ai.semanticRecall"] = true;
  settings.values["ai.hybridRecall"] = true;
  settings.values["ai.semanticReranker"] = false;
  settings.setters.clear();
  projectState.language = "ja";
  projectState.aiPolicy = null;
  projectState.updateField.mockReset();
  projectState.updateAiPolicy.mockReset();
});

function renderSettings(target: "electron" | "web" = "electron") {
  return render(
    <RuntimeCapabilitiesProvider target={target}>
      <AiProjectSettings />
    </RuntimeCapabilitiesProvider>,
  );
}

function rerankerCheckbox(container: HTMLElement): HTMLInputElement {
  const label = screen.getByText("Semantic reranking（実験的）");
  const row = label.closest("[data-setting-row]");
  const checkbox = row?.querySelector('input[type="checkbox"]');
  if (!(checkbox instanceof HTMLInputElement)) {
    throw new Error("semantic reranker checkbox not found");
  }
  expect(container.contains(checkbox)).toBe(true);
  return checkbox;
}

describe("AiProjectSettings 本文提案の自動適用", () => {
  const key = "ai.autoAcceptBodyProposals";
  const label = "本文提案の自動適用（ヘッドレス）";

  function renderEnabledCheckbox() {
    settings.values[key] = true;
    projectState.aiPolicy =
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true}}';
    renderSettings();
    const row = screen.getByText(label).closest("[data-setting-row]");
    const checkbox = row?.querySelector('input[type="checkbox"]');
    if (!(checkbox instanceof HTMLInputElement)) {
      throw new Error("本文提案の自動適用のチェックボックスが見つかりません");
    }
    return checkbox;
  }

  it("オフの作品には行を表示しない", () => {
    renderSettings();
    expect(screen.queryByText(label)).toBeNull();
  });

  it("オンの作品で本文書き込みが許可されていれば操作できる", () => {
    const checkbox = renderEnabledCheckbox();
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
  });

  it("オフにすると設定値が false になり行が消える", () => {
    fireEvent.click(renderEnabledCheckbox());
    expect(settings.setters.get(key)).toHaveBeenCalledWith(false);
    expect(screen.queryByText(label)).toBeNull();
  });

  it("読み込み中はオンの作品でも行を表示しない", () => {
    settings.values[key] = true;
    projectState.isLoading = true;
    renderSettings();
    expect(screen.queryByText(label)).toBeNull();
  });
});

describe("AiProjectSettings semantic reranker", () => {
  it("renders an opt-in toggle and persists explicit enablement", () => {
    const { container } = renderSettings();
    const checkbox = rerankerCheckbox(container);

    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(false);
    expect(
      screen.getByText(
        "関連シーン候補をローカルモデルで再順位付けします。処理に時間がかかる場合は従来の検索結果を使用します。",
      ),
    ).toBeTruthy();

    fireEvent.click(checkbox);
    expect(settings.setters.get("ai.semanticReranker")).toHaveBeenCalledWith(
      true,
    );
  });

  it("is inert unless semantic and hybrid recall are both enabled", () => {
    settings.values["ai.hybridRecall"] = false;
    const { container } = renderSettings();

    expect(rerankerCheckbox(container).disabled).toBe(true);
  });

  it.each(["zh", "ko"])(
    "is disabled for unsupported project language %s",
    (language) => {
      projectState.language = language;
      const { container } = renderSettings();

      expect(rerankerCheckbox(container).disabled).toBe(true);
      expect(
        screen.getByText(
          "現在は日本語・英語のデスクトップ版でのみ利用できます。",
        ),
      ).toBeTruthy();
    },
  );

  it("is disabled in the Web Editor even for a supported language", () => {
    const { container } = renderSettings("web");

    expect(rerankerCheckbox(container).disabled).toBe(true);
    expect(
      screen.getByText(
        "現在は日本語・英語のデスクトップ版でのみ利用できます。",
      ),
    ).toBeTruthy();
  });
});

describe("AiProjectSettings damaged AI policy", () => {
  const warning = "aiPolicy.disabledReason.invalidPolicy";

  it.each([
    null,
    '{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}',
  ])("shows no warning for a readable policy %s", (aiPolicy) => {
    projectState.aiPolicy = aiPolicy;
    renderSettings();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("warns, shows the custom preset, and saves a chosen preset", () => {
    projectState.aiPolicy = "not-json";
    renderSettings();

    expect(screen.getByRole("alert").textContent).toContain(warning);
    const select = screen.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("custom");

    fireEvent.change(select, { target: { value: "full" } });
    // プリセットの選び直しは、5 つ全部を指定する。
    expect(projectState.updateAiPolicy).toHaveBeenCalledWith({
      chat: true,
      bodyWrite: true,
      analysis: true,
      structureWrite: true,
      knowledgeWrite: true,
    });
  });
});
