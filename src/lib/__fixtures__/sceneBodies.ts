export const sceneDoc = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "前" },
        { type: "mention", attrs: { id: "pilot", label: "旧名" } },
        { type: "ruby", attrs: { base: "港", annotation: "みなと" } },
        { type: "hardBreak" },
        { type: "mention", attrs: { kind: "scene", id: "s1", label: "旧題" } },
        { type: "text", text: "後" },
      ],
    },
    { type: "paragraph" },
    { type: "sceneBeat", content: [{ type: "text", text: "拍" }] },
  ],
});

export const htmlMention = (id: string) =>
  `<span data-id='${id}' data-type="mention" data-label="保存した旧名">@保存した旧名</span>`;

export const excludedHtml = ["closed", "deleted", "foreign"]
  .map(htmlMention)
  .join("");
export const sceneHtml = `<p>前${excludedHtml}後</p>`;
