// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLicenseStore } from "@/features/license/store";
import i18n from "@/lib/i18n";
import { CategoryNav } from "../CategoryNav";
import { LicenseCategory } from "./LicenseCategory";

vi.mock("@/features/updater/UpdateDot", () => ({ UpdateDot: () => null }));

const initial = useLicenseStore.getInitialState();

afterEach(async () => {
  useLicenseStore.setState(initial, true);
  await i18n.changeLanguage("ja");
});

describe("License settings", () => {
  it("認証記録がない場合はタブも直接開いた内容も表示しない", () => {
    useLicenseStore.setState({ initialized: true, hasPriorActivation: false });
    render(<CategoryNav active="project" onChange={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "License" })).toBeNull();
    const { container } = render(<LicenseCategory />);
    expect(container).toBeEmptyDOMElement();
  });

  it.each([
    ["ja", "Grimodex のベータテストにご協力いただき、ありがとうございました。"],
    ["en", "Thank you for helping us beta test Grimodex."],
  ])("認証記録があればお礼だけを表示する (%s)", async (lang, thanks) => {
    await i18n.changeLanguage(lang);
    useLicenseStore.setState({ initialized: true, hasPriorActivation: true });
    render(<CategoryNav active="license" onChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: "License" })).toBeInTheDocument();
    const { container } = render(<LicenseCategory />);
    expect(container.textContent).toBe(thanks);
    expect(container.querySelector("input, button, a")).toBeNull();
  });

  it("認証が有効なビルドでは従来のキー入力を維持する", () => {
    useLicenseStore.setState({ licensingEnabled: true, status: "trial" });
    render(<CategoryNav active="license" onChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: "License" })).toBeInTheDocument();
    render(<LicenseCategory />);
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });
});
