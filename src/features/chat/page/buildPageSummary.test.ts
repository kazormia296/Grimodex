// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { ChatPage } from "@/../electron/shared/chatPage";
import { buildPageSummary } from "./buildPageSummary";

const page: ChatPage = {
  version: 1,
  kind: "html",
  title: "Page",
  summary: "Summary",
  html: "<p>Visible</p>",
  refs: [{ kind: "scene", id: "scene" }],
};

function summarize(html: string, names: readonly string[] = ["Hidden"]) {
  return buildPageSummary(
    { ...page, html },
    true,
    [
      {
        nodeType: "scene",
        id: "scene",
        title: "Visible",
        archivedAt: null,
        contextMode: null,
      },
    ],
    [],
    new Set(),
    names,
    "en",
  );
}

describe("buildPageSummary data URI exclusions", () => {
  it.each([
    '<p aria-label="Progress: 50%">Visible</p>',
    '<p title="Data: 2026">Visible</p><style>p::before { content: "Data: "; }</style>',
  ])("does not treat ordinary colon text as a URI: %s", (html) => {
    expect(summarize(html, ["Never hidden"])).toContain("Last page shown");
  });

  it.each([
    '<iframe srcdoc="<img src=data:text/html,%48idden>"></iframe>',
    '<meta http-equiv="refresh" content="0;url=data:text/html,%48idden">',
    '<div data-image="url(data:text/html,%48idden)"></div>',
    "<div style=\"background:url(data:text/html,<p title='%48idden'>)\"></div>",
    '<div data-image="data:text/html,%48idden"></div>',
    '<div data-image="data:text/html,<p>%48idden</p>"></div>',
    '<div data-image="data: text/html,<p>%48idden</p>"></div>',
    `<iframe srcdoc="<img src='data:text/html,<p>%48idden</p>'>"></iframe>`,
    '<style>p { background: image-set("data:image/svg+xml,<svg>(%48idden)</svg>" 1x) }</style>',
    `<style>p { background: image-set(url(icon) 1x, 'data: text/html,<p>%48idden</p>' 2x) }</style>`,
    `<style>p { background: url(icon 'data:text/html;base64, SGlkZGVu') }</style>`,
    `<style>p { background: url(icon 'mailto:user@example.org?subject=)%48idden') }</style>`,
    '<div data-image="data:image/png;base64,AAAA url(data:text/html,%48idden)"></div>',
    '<p data-link="mailto:%48idden@example.org"></p>',
    '<p data-x="mailto: %48idden">Visible</p>',
    '<style>p::before { content:"Note: %48idden" }</style>',
    '<meta http-equiv="refresh" content="0;url=data:text/html,a\'%48idden">',
    `<iframe srcdoc="<a href='mailto:%48idden@example.org'>Link</a>"></iframe>`,
    '<meta http-equiv="refresh" content="0;url=data:text/html;base64, SGlkZGVu">',
  ])("checks embedded URLs from %s", (html) => {
    expect(summarize(html)).toBeUndefined();
  });

  it.each([
    '<a href="/progress/100%">Visible</a>',
    "<p>100%</p><p>Feedback</p>",
    '<a href="/100%25FF">Visible</a>',
    '<img src="data:text/plain,100%25FF">',
    '<p data-link="https://example.org/100%done?q=%E6%B5%B7">Visible</p>',
    '<img srcset="/small% 1x, /large%25 2x">',
    '<p style="background:url(/100%ok)">Visible</p>',
    '<img src="data:text/plain,100%完了">',
  ])("preserves literal percent signs in %s", (html) => {
    expect(summarize(html)).toContain(html);
  });

  it.each([
    '<a href="/100%/%48idden">Visible</a>',
    '<p data-url="mailto:%48idden@example.org?body=50%"></p>',
    '<img src="data:text/plain,100%%48idden">',
  ])(
    "still checks encoded text alongside literal percent signs in %s",
    (html) => {
      expect(summarize(html, [])).toContain(html);
      expect(summarize(html)).toBeUndefined();
    },
  );

  it("checks a percent-encoded name immediately after a literal percent sign", () => {
    const html = '<a href="/100%%E7%A7%98%E5%AF%86">Visible</a>';
    expect(summarize(html, [])).toContain(html);
    expect(summarize(html, ["秘密"])).toBeUndefined();
  });

  it("rejects invalid UTF-8 next to a literal percent sign in page text", () => {
    expect(summarize("<p>100%%E7%A7</p>", [])).toBeUndefined();
  });

  it.each(["/100%/%FF", "/%E6%B5%", "data:text/plain;base64,YQ==%"])(
    "still rejects undecodable bytes or base64 in %s",
    (url) => {
      expect(summarize(`<a href="${url}">Visible</a>`, [])).toBeUndefined();
    },
  );

  it("keeps the full page with literal percent signs in raw SVG data", () => {
    const html =
      '<img src="data:image/svg+xml,<svg><text>%48idden%foo</text></svg>">';
    expect(summarize(html, [])).toContain(html);
    expect(summarize(html)).toBeUndefined();
  });

  it("keeps the full page with a base64 meta refresh URL", () => {
    const html =
      '<meta http-equiv="refresh" content="0;url=data:text/html;base64,VmlzaWJsZQ==">';
    expect(summarize(html)).toContain(html);
  });

  it("scans a long run of data prefixes without a comma", () => {
    const html = `<p title="note ${"data:".repeat(10000)}">Visible</p>`;
    expect(summarize(html)).toContain(html);
  });

  it("fails closed on invalid UTF-8 in an SVG data URI", () => {
    expect(
      summarize('<img src="data:image/svg+xml,<svg><text>%FF</text></svg>">'),
    ).toBeUndefined();
  });
});
