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
