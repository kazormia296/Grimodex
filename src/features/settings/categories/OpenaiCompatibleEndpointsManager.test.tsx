// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState } from "react";
import { toast } from "sonner";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { OpenaiCompatibleEndpointsManager } from "./OpenaiCompatibleEndpointsManager";
import type { OpenaiCompatibleEndpoint } from "@/features/chat/types";
import { rootCause } from "@/lib/debugLog";
import { RuntimeCapabilitiesProvider } from "@/runtime/runtimeCapabilitiesContext";

// i18n は key をそのまま返すモック（メッセージ文言ではなく挙動を検証する）。
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

const { hasApiKey, deleteApiKey, saveApiKey, testAiConnection } = vi.hoisted(
  () => ({
    hasApiKey: vi.fn(),
    deleteApiKey: vi.fn(),
    saveApiKey: vi.fn(),
    testAiConnection: vi.fn(),
  }),
);

vi.mock("@/features/chat/api", () => ({
  hasApiKey: (...a: unknown[]) => hasApiKey(...a),
  deleteApiKey: (...a: unknown[]) => deleteApiKey(...a),
  saveApiKey: (...a: unknown[]) => saveApiKey(...a),
  testAiConnection: (...a: unknown[]) => testAiConnection(...a),
  listAiModels: vi.fn().mockResolvedValue([]),
}));

const EP: OpenaiCompatibleEndpoint = {
  id: "default",
  label: "",
  baseUrl: "http://localhost:1234/v1",
  apiVariant: null,
};

const EP2: OpenaiCompatibleEndpoint = {
  id: "second",
  label: "second",
  baseUrl: "http://localhost:5678/v1",
  apiVariant: null,
};

it.each([false, true])(
  "deletes the stored key only after endpoint settings succeed (%s)",
  async (saved) => {
    deleteApiKey.mockReset().mockResolvedValue(undefined);
    hasApiKey.mockResolvedValue(false);
    let finish!: (result: boolean) => void;
    const saveSettings = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={saveSettings}
      />,
    );
    fireEvent.click(screen.getByLabelText("settings.ai.endpoints.delete"));
    expect(saveSettings).toHaveBeenCalledWith([], null);
    expect(deleteApiKey).not.toHaveBeenCalled();
    await act(async () => finish(saved));
    expect(deleteApiKey).toHaveBeenCalledTimes(saved ? 1 : 0);
  },
);

describe("OpenaiCompatibleEndpointsManager — key delete error feedback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports a key deletion failure after the endpoint row has disappeared", async () => {
    const notify = vi.spyOn(toast, "error");
    deleteApiKey.mockRejectedValueOnce(new Error("Key removal failed"));
    function Manager() {
      const [endpoints, setEndpoints] = useState([EP]);
      return (
        <OpenaiCompatibleEndpointsManager
          endpoints={endpoints}
          activeId={endpoints[0]?.id ?? null}
          onChange={async (next) => {
            setEndpoints(next);
            return true;
          }}
        />
      );
    }
    try {
      render(<Manager />);
      fireEvent.click(screen.getByLabelText("settings.ai.endpoints.delete"));
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith("Key removal failed"),
      );
      expect(
        screen.queryByLabelText("settings.ai.endpoints.delete"),
      ).toBeNull();
    } finally {
      notify.mockRestore();
    }
  });

  it("shows an error message (and does not crash silently) when deleteApiKey rejects", async () => {
    // キー設定済み表示にする。
    hasApiKey.mockResolvedValue(true);
    deleteApiKey.mockRejectedValue(new Error("Keyring error: boom"));

    render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={async () => true}
      />,
    );

    // 「キー削除」ボタンが現れるまで待つ（hasApiKey=true）。
    const delBtn = await screen.findByText("settings.ai.deleteKey");
    fireEvent.click(delBtn);

    // 失敗時にエラーメッセージが画面へ出ること（握りつぶさない）。
    await waitFor(() => {
      expect(screen.getByText(/Keyring error: boom/)).toBeInTheDocument();
    });
  });
});

describe("OpenaiCompatibleEndpointsManager — key presence fetching", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("mount で全 endpoint 分を 1 回だけ取得し、同一 id の再レンダーでは再取得しない", async () => {
    hasApiKey.mockResolvedValue(false);
    const { rerender } = render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP, EP2]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    await waitFor(() => expect(hasApiKey).toHaveBeenCalledTimes(2));

    // label 編集相当: endpoints の参照は変わるが id 集合は同じ。
    rerender(
      <OpenaiCompatibleEndpointsManager
        endpoints={[{ ...EP, label: "renamed" }, EP2]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    await waitFor(() =>
      expect(screen.getAllByPlaceholderText("sk-...")).toHaveLength(2),
    );
    expect(hasApiKey).toHaveBeenCalledTimes(2);
  });

  it("新しい id が増えたらその endpoint の分だけ追加取得する", async () => {
    hasApiKey.mockResolvedValue(false);
    const { rerender } = render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    await waitFor(() => expect(hasApiKey).toHaveBeenCalledTimes(1));

    rerender(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP, EP2]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    await waitFor(() => expect(hasApiKey).toHaveBeenCalledTimes(2));
    expect(hasApiKey).toHaveBeenLastCalledWith("openai-compatible", "second");
  });

  it("キー保存の成功時は hasApiKey を撃ち直さずキー有り表示へ切り替える", async () => {
    hasApiKey.mockResolvedValue(false);
    saveApiKey.mockResolvedValue(undefined);
    render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    const input = await screen.findByPlaceholderText("sk-...");
    fireEvent.change(input, { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText("settings.ai.saveKey"));

    await screen.findByText("settings.ai.keySet");
    expect(saveApiKey.mock.lastCall?.slice(2)).toEqual(["default", EP.baseUrl]);
    expect(hasApiKey).toHaveBeenCalledTimes(1);
  });

  it("キー保存の通知には固定文を使い、入力欄から再試行できる", async () => {
    const notify = vi.spyOn(toast, "error").mockReturnValue(1);
    try {
      hasApiKey.mockResolvedValue(false);
      saveApiKey
        .mockRejectedValueOnce(new Error("synthetic-input"))
        .mockResolvedValueOnce(undefined);
      render(
        <OpenaiCompatibleEndpointsManager
          endpoints={[EP]}
          activeId={EP.id}
          onChange={async () => true}
        />,
      );
      const input = await screen.findByPlaceholderText("sk-...");
      fireEvent.change(input, { target: { value: "synthetic-input" } });
      const button = screen.getByText("settings.ai.saveKey");
      await act(async () => fireEvent.click(button));
      expect(notify).toHaveBeenCalledExactlyOnceWith("common.saveFailed");
      expect(document.body.textContent?.includes("synthetic-input")).toBe(
        false,
      );
      expect(input).toHaveValue("synthetic-input");
      fireEvent.click(button);
      await screen.findByText("settings.ai.keySet");
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      notify.mockRestore();
    }
  });

  it.each([EP.baseUrl, EP2.label])(
    "接続先の欄 %s の保存失敗では URL を変更した欄のキー入力だけ消す",
    async (field) => {
      hasApiKey.mockResolvedValue(false);
      render(
        <OpenaiCompatibleEndpointsManager
          endpoints={[EP, EP2]}
          activeId={EP.id}
          onChange={async () => false}
        />,
      );
      const [input, other] = await screen.findAllByPlaceholderText("sk-...");
      fireEvent.change(input, { target: { value: "fake-draft" } });
      fireEvent.change(other, { target: { value: "other-draft" } });
      await act(async () =>
        fireEvent.change(screen.getByDisplayValue(field), {
          target: { value: "http://localhost:4321/v1" },
        }),
      );
      expect(input).toHaveValue(field === EP.baseUrl ? "" : "fake-draft");
      expect(other).toHaveValue("other-draft");
    },
  );

  it.each([false, true])(
    "キーの接続先が変わった時は入力を消して読み直す（読込失敗: %s）",
    async (reloadFails) => {
      hasApiKey.mockResolvedValue(false);
      saveApiKey.mockRejectedValueOnce(
        Object.assign(new Error(), { code: "AI_KEY_DESTINATION_CHANGED" }),
      );
      const reloadSettings = vi.fn(async () => {});
      if (reloadFails) reloadSettings.mockRejectedValueOnce(new Error());
      render(
        <OpenaiCompatibleEndpointsManager
          endpoints={[EP, EP2]}
          activeId={EP.id}
          onChange={async () => true}
          reloadSettings={reloadSettings}
        />,
      );
      const [input, other] = await screen.findAllByPlaceholderText("sk-...");
      fireEvent.change(input, { target: { value: "fake-draft" } });
      fireEvent.change(other, { target: { value: "other-draft" } });
      const [button] = screen.getAllByText("settings.ai.saveKey");
      await act(async () => fireEvent.click(button));
      expect(reloadSettings).toHaveBeenCalledOnce();
      expect(input).toHaveValue("");
      expect(other).toHaveValue("other-draft");
      await act(async () => fireEvent.click(button));
      expect(saveApiKey).toHaveBeenCalledOnce();
    },
  );

  it("URL の接続先が変わったら、設定の保存を待ってからその endpoint のキー有無を取り直す", async () => {
    hasApiKey.mockResolvedValue(true);
    const { rerender } = render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP, EP2]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    await waitFor(() => expect(hasApiKey).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText("settings.ai.deleteKey")).toHaveLength(2);

    // path だけの変更は接続先が同じなので取り直さない。
    rerender(
      <OpenaiCompatibleEndpointsManager
        endpoints={[{ ...EP, baseUrl: `${EP.baseUrl}/extra` }, EP2]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    expect(hasApiKey).toHaveBeenCalledTimes(2);

    // host の変更: main は新しい接続先のキーを持たない。保存が済むまで問い合わせない。
    let settle: () => void = () => {};
    const saved = new Promise<void>((resolve) => {
      settle = resolve;
    });
    hasApiKey.mockResolvedValue(false);
    rerender(
      <OpenaiCompatibleEndpointsManager
        endpoints={[{ ...EP, baseUrl: "http://other.example:1234/v1" }, EP2]}
        activeId="default"
        onChange={async () => true}
        whenSettingsSaved={() => saved}
      />,
    );
    await Promise.resolve();
    expect(hasApiKey).toHaveBeenCalledTimes(2);
    settle();
    await waitFor(() => expect(hasApiKey).toHaveBeenCalledTimes(3));
    expect(hasApiKey).toHaveBeenLastCalledWith("openai-compatible", "default");
    await waitFor(() =>
      expect(screen.getAllByText("settings.ai.deleteKey")).toHaveLength(1),
    );
  });

  it("キーの保存は、設定の保存が main に届いてから行う", async () => {
    hasApiKey.mockResolvedValue(false);
    saveApiKey.mockResolvedValue(undefined);
    let settle: () => void = () => {};
    let pending = false;
    const whenSettingsSaved = (): Promise<void> =>
      pending
        ? new Promise<void>((resolve) => {
            settle = resolve;
          })
        : Promise.resolve();
    render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={async () => true}
        whenSettingsSaved={whenSettingsSaved}
      />,
    );
    const input = await screen.findByPlaceholderText("sk-...");
    pending = true;
    fireEvent.change(input, { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText("settings.ai.saveKey"));
    await Promise.resolve();
    expect(saveApiKey).not.toHaveBeenCalled();
    settle();
    await screen.findByText("settings.ai.keySet");
    expect(saveApiKey).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["electron", `${EP.baseUrl}/extra`, true],
    ["electron", EP2.baseUrl, false],
    ["electron", "http://", false],
    ["web", `${EP.baseUrl}/extra`, false],
  ] as const)(
    "設定の保存待ちに URL が変わった時のキー保存（%s、%s）",
    async (target, next, saves) => {
      hasApiKey.mockResolvedValue(false);
      saveApiKey.mockResolvedValue(undefined);
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const manager = (baseUrl: string) => (
        <RuntimeCapabilitiesProvider target={target}>
          <OpenaiCompatibleEndpointsManager
            endpoints={[{ ...EP, baseUrl }]}
            savedEndpoints={[EP]}
            activeId={EP.id}
            onChange={async () => true}
            whenSettingsSaved={() => pending}
          />
        </RuntimeCapabilitiesProvider>
      );
      const { rerender } = render(manager(EP.baseUrl));
      const input = screen.getByPlaceholderText("sk-...");
      fireEvent.change(input, { target: { value: "fake-draft" } });
      fireEvent.click(screen.getByText("settings.ai.saveKey"));
      rerender(manager(next));
      expect(input).toHaveValue(saves ? "fake-draft" : "");
      await act(async () => settle());
      expect(saveApiKey).toHaveBeenCalledTimes(saves ? 1 : 0);
      if (saves) expect(screen.getByText("settings.ai.keySet")).toBeVisible();
    },
  );

  it("保存済みと表示中の URL が違う間はキーを削除しない", async () => {
    hasApiKey.mockResolvedValue(true);
    const props = {
      savedEndpoints: [EP],
      activeId: EP.id,
      onChange: async () => true,
    };
    const { rerender } = render(
      <OpenaiCompatibleEndpointsManager {...props} endpoints={[EP]} />,
    );
    await screen.findByText("settings.ai.deleteKey");
    rerender(
      <OpenaiCompatibleEndpointsManager
        {...props}
        endpoints={[{ ...EP, baseUrl: `${EP.baseUrl}/extra` }]}
      />,
    );
    await act(async () =>
      fireEvent.click(screen.getByText("settings.ai.deleteKey")),
    );
    expect(deleteApiKey).not.toHaveBeenCalled();
  });

  it("読めない URL 同士で入力を持ち越さず、キーを保存せずに理由を出す", async () => {
    hasApiKey.mockResolvedValue(false);
    const manager = (baseUrl: string) => (
      <RuntimeCapabilitiesProvider target="electron">
        <OpenaiCompatibleEndpointsManager
          endpoints={[{ ...EP, baseUrl }]}
          activeId="default"
          onChange={async () => true}
        />
      </RuntimeCapabilitiesProvider>
    );
    const { rerender } = render(manager("http://"));
    const input = screen.getByPlaceholderText("sk-...");
    fireEvent.change(input, { target: { value: "sk-test" } });
    rerender(manager(""));
    expect(input).toHaveValue("");
    fireEvent.change(input, { target: { value: "sk-test" } });
    fireEvent.click(screen.getByText("settings.ai.saveKey"));
    expect(
      await screen.findByText("settings.ai.apiKeyNeedsEndpointUrl"),
    ).toBeInTheDocument();
    expect(saveApiKey).not.toHaveBeenCalled();
  });

  it("キー削除の成功時は hasApiKey を撃ち直さずキー未設定表示へ戻す", async () => {
    hasApiKey.mockResolvedValue(true);
    deleteApiKey.mockResolvedValue(undefined);
    render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    const delBtn = await screen.findByText("settings.ai.deleteKey");
    fireEvent.click(delBtn);

    await screen.findByPlaceholderText("sk-...");
    expect(hasApiKey).toHaveBeenCalledTimes(1);
  });
});

// DA-2b (Negative (11); DR-DA2B-R5): a D2a refusal of the connection test is
// not a connection failure: the result is the generic text, never the raw
// marker and route.
describe("OpenaiCompatibleEndpointsManager — a D2a refusal of the test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the generic text instead of the marker", async () => {
    const denial = new Error(
      "D2A_EGRESS_DENIED: external-url: route test_ai_connection is unavailable in profile local-only mode",
    );
    hasApiKey.mockResolvedValue(true);
    testAiConnection.mockRejectedValue(denial);

    render(
      <OpenaiCompatibleEndpointsManager
        endpoints={[EP]}
        activeId="default"
        onChange={async () => true}
      />,
    );
    fireEvent.click(await screen.findByText("settings.ai.testConnection"));

    expect(await screen.findByText(rootCause(denial))).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("D2A_EGRESS_DENIED");
    expect(document.body.textContent).not.toContain("external-url");
  });
});
