import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EULA_VERSION } from "./constants";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("EULA_VERSION", () => {
  it("matches both bundled Terms versions so a material policy update re-prompts", () => {
    for (const locale of ["ja", "en"]) {
      const terms = readFileSync(
        resolve(REPO_ROOT, `public/TERMS_${locale}.md`),
        "utf8",
      );
      expect(terms).toContain(`v${EULA_VERSION}`);
    }
  });

  it("ships the proprietary source and official-binary license split", () => {
    const expected = {
      ja: [
        "第一者ソースコードはプロプライエタリ",
        "公式 Grimodex バイナリ",
        "試用期限がなく、ライセンスの購入や認証をせずに使用できます",
        "閲覧およびエクスポートは制限されません",
        "LICENSING.md",
      ],
      en: [
        "first-party source code of the Software is proprietary",
        "official Grimodex binaries",
        "no trial time limit and require no license purchase or activation",
        "viewing and exporting the data created by the User is not restricted",
        "LICENSING.md",
      ],
    } as const;

    for (const locale of ["ja", "en"] as const) {
      const terms = readFileSync(
        resolve(REPO_ROOT, `public/TERMS_${locale}.md`),
        "utf8",
      );
      for (const phrase of expected[locale]) {
        expect(terms).toContain(phrase);
      }
    }
  });

  it("ships localized editor-only privacy notices with BYOK safeguards", () => {
    const expectedEditorOnlyCopy = {
      ja: [
        `バージョン: v${EULA_VERSION}`,
        "Web Editor 試用版",
        "現在のブラウザプロファイルの IndexedDB",
        "現在のブラウザプロファイルの Local Storage",
        "現在のページの実行メモリ",
        "実際の接続先",
        "Ollama",
        "OpenAI／Anthropic BYOK",
        "OpenRouter BYOK",
        "Sakana BYOK",
        "AI のべりすと BYOK",
        "OpenAI 互換エンドポイント",
        "handoff ファイル",
      ],
      en: [
        `Version: v${EULA_VERSION}`,
        "Web Editor trial",
        "IndexedDB in the current browser profile",
        "Local Storage in the current browser profile",
        "current page's runtime memory",
        "actual destination",
        "Ollama",
        "OpenAI / Anthropic BYOK",
        "OpenRouter BYOK",
        "Sakana BYOK",
        "AI Novelist BYOK",
        "OpenAI-compatible endpoints",
        "handoff file",
      ],
    } as const;
    const retiredHostedTerms = [
      "Grimodex Scan",
      "Hosted AI",
      "Cloudflare R2",
      "Cloudflare D1",
      "Cloudflare Access",
      "public report",
      "公開レポート",
    ];
    for (const locale of ["ja", "en"] as const) {
      const privacy = readFileSync(
        resolve(REPO_ROOT, `public/PRIVACY_${locale}.md`),
        "utf8",
      );
      expect(privacy).toContain("GDX-AI-CONSENT-001");
      expect(privacy).not.toMatch(/WebGPU|WebLLM/);
      for (const expected of expectedEditorOnlyCopy[locale]) {
        expect(privacy).toContain(expected);
      }
      for (const retired of retiredHostedTerms) {
        expect(privacy).not.toContain(retired);
      }
    }
  });

  it("removes hosted manuscript processing from both Terms versions", () => {
    for (const locale of ["ja", "en"] as const) {
      const terms = readFileSync(
        resolve(REPO_ROOT, `public/TERMS_${locale}.md`),
        "utf8",
      );
      expect(terms).toContain("IndexedDB");
      expect(terms).toContain("Ollama");
      expect(terms).not.toMatch(/WebGPU|WebLLM/);
      expect(terms).toMatch(/handoff/i);
      for (const retired of [
        "Grimodex Scan",
        "Hosted AI",
        "Cloudflare R2",
        "Cloudflare D1",
        "Cloudflare Access",
        "public report",
        "公開レポート",
      ]) {
        expect(terms).not.toContain(retired);
      }
    }
  });
});
