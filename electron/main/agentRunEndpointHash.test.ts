import { describe, expect, it } from "vitest";
import {
  computeEndpointHash,
  normalizeEndpointUrl,
} from "./agentRunEndpointHash.js";

describe("AgentRun の接続先 URL", () => {
  it.each([
    [
      "HTTPS://EXAMPLE.TEST:443/API///",
      "https://example.test/API",
      false,
      false,
    ],
    ["http://EXAMPLE.TEST:80/", "http://example.test", false, false],
    ["http://[::1]:11434/api/", "http://[::1]:11434/api", false, false],
    [
      "https://example.test/v1//%2e/",
      "https://example.test/v1//%2e",
      false,
      false,
    ],
    ["https://example.test/v1/?", "https://example.test/v1/", true, false],
    ["https://example.test/v1/#", "https://example.test/v1/", false, true],
    ["https://example.test/v1#f?x", "https://example.test/v1", false, true],
    [
      "https://user:password@example.test/api?key=secret#private",
      "https://example.test/api",
      true,
      true,
    ],
  ])(
    "URL の origin を正規化し、パスと区切りの有無を取り出す（%#）",
    (raw, endpoint, hasQuery, hasFragment) => {
      expect(normalizeEndpointUrl(raw)).toEqual({
        endpoint,
        hasQuery,
        hasFragment,
      });
    },
  );

  it("長い連続スラッシュがあっても末尾だけを短時間で除く", () => {
    const endpoint = `https://h${"/".repeat(100_000)}/a`;
    const start = performance.now();
    const result = normalizeEndpointUrl(`${endpoint}///`);
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(300);
    expect(result).toEqual({ endpoint, hasQuery: false, hasFragment: false });
  });
});

describe("AgentRun の接続先ハッシュ", () => {
  const binding = {
    providerId: "openai-compatible",
    endpointUrl: "https://example.test/api",
  };

  it("固定順の JSON から同じ SHA-256 を返す", () => {
    expect(computeEndpointHash(binding)).toBe(
      "46f229c22cd487f336bafd874c6d6ae72adf18049277864db93a0dba529407f2",
    );
    expect(computeEndpointHash({ ...binding })).toBe(
      computeEndpointHash(binding),
    );
  });

  it("固定 URL のハッシュにも区切りの有無を含める", () => {
    expect(
      computeEndpointHash({ providerId: "openai", endpointUrl: null }),
    ).toBe("86ade63ad05f8583aba27f69ef5dfb06d9ebca9d988934d6999f78393fe96ea8");
  });

  it("資格情報・query・fragment の値だけが違うと同じハッシュになる", () => {
    const result = computeEndpointHash({
      ...binding,
      endpointUrl:
        "https://private-user:private-password@EXAMPLE.TEST:443/api?key=a#private-fragment",
    });
    expect(result).toMatch(/^[a-f0-9]{64}$/);
    expect(result).toBe(
      computeEndpointHash({
        ...binding,
        endpointUrl: "https://example.test/api?key=b#another-fragment",
      }),
    );
    expect(JSON.stringify(result)).not.toMatch(/example\.test|https:|private-/);
  });

  it.each([
    ["/v1", "/v1//%2e"],
    ["/v1", "/v1?key=x"],
    ["/v1", "/v1#f"],
    ["/v1", "/v1?"],
    ["/v1", "/v1#"],
    ["/v1?key=x", "/v1/?key=x"],
    ["/v1#f", "/v1/#f"],
  ])(
    "パスまたは区切りの有無が違うとハッシュが変わる（%#）",
    (before, after) => {
      const hash = computeEndpointHash({
        ...binding,
        endpointUrl: `https://example.test${after}`,
      });
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
      expect(hash).not.toBe(
        computeEndpointHash({
          ...binding,
          endpointUrl: `https://example.test${before}`,
        }),
      );
    },
  );

  it("URL 全体の末尾のスラッシュだけなら同じハッシュになる", () => {
    expect(
      computeEndpointHash({
        ...binding,
        endpointUrl: "https://example.test/api///",
      }),
    ).toBe(computeEndpointHash(binding));
  });

  it.each([
    { endpointUrl: "http://example.test/api" },
    { endpointUrl: "https://other.test/api" },
    { endpointUrl: "https://example.test:8443/api" },
    { endpointUrl: "https://example.test/API" },
    { endpointUrl: null },
    { providerId: "ollama" },
  ])("束縛の一部が異なると別のハッシュになる %j", (override) => {
    const result = computeEndpointHash({ ...binding, ...override });
    expect(result).toMatch(/^[a-f0-9]{64}$/);
    expect(result).not.toBe(computeEndpointHash(binding));
  });

  it.each([
    "file:///private",
    "ftp://example.test",
    "https://user:private-password@",
    "example.test/api?key=private-key",
    "",
  ])("無効な URL を例外や返り値に露出しない %s", (endpointUrl) => {
    expect(normalizeEndpointUrl(endpointUrl)).toBeUndefined();
    const result = computeEndpointHash({ ...binding, endpointUrl });
    expect(result).toBeUndefined();
    expect(JSON.stringify({ result })).toBe("{}");
  });
});
