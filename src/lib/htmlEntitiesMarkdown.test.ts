import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { expect, it } from "vitest";
import {
  agentToolInputDigest,
  canonicalAgentToolInputDigest,
} from "../../electron/main/agentToolInputDigest";
import { agentMarkdownToProseMirrorJson } from "../../electron/shared/agentMarkdownToProseMirror";

const cases = [
  "本文 &amp; 続き",
  "&lt;img&gt;",
  "&quot;引用&apos;",
  "&semi;",
  "&copy; &COPY;",
  "&NotEqualTilde;",
  "&Afr;",
  "&ampx;",
  "&notit;",
  "&unknown;",
  "&amp",
  "&#13;",
  "&#128;",
  "&#xD800;",
  "&#1114112;",
  "&#x1F600;",
  "**強調 &amp;**",
  "`&amp;`",
  "# 見出し &gt;\n\n次 &lt;",
  '[リンク &amp;](/a?x=1&amp;y=2 "&ampx;")',
  '[参照](/a "&#13a; &#xDz;")',
];

it("desktop の Markdown 本文が main の変換結果と入力ダイジェストに一致する", async () => {
  // main と依存を共有しないように、renderer の変換だけを DOM 版で束ねる。
  const { outputFiles } = await build({
    entryPoints: ["src/features/agent-writes/richTextInput.ts"],
    alias: { entities: "./src/lib/htmlEntitiesDom.ts", "@": "./src" },
    bundle: true,
    format: "iife",
    globalName: "renderer",
    write: false,
  });
  const { JSDOM } = createRequire(import.meta.url)("jsdom");
  const renderer: typeof import("../features/agent-writes/richTextInput") =
    runInNewContext(`${outputFiles[0].text}\nrenderer`, {
      document: new JSDOM().window.document,
      TextEncoder,
    });
  for (const markdown of cases) {
    const content = renderer.agentMarkdownToProseMirrorJson(markdown);
    expect(content, markdown).toBe(agentMarkdownToProseMirrorJson(markdown));
    const title = "本文";
    const digest = agentToolInputDigest("create_snippet", {
      title,
      content: markdown,
    });
    expect(digest).not.toBeNull();
    expect(
      canonicalAgentToolInputDigest("create_snippet", { title, content }),
      markdown,
    ).toBe(digest);
  }
});
