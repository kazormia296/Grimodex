export const literal = '{"type":"doc"}';

export function marked(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [{ type: "authorship", attrs: { source: "ai" } }],
          },
        ],
      },
    ],
  });
}

export const summaryCases = [
  { kind: "P", raw: "甲\r\n乙\r丙", plain: "甲\n乙\n丙" },
  { kind: "M", raw: marked(` ${literal} `), plain: ` ${literal} ` },
  { kind: "N", raw: null, plain: "A" },
  { kind: "E", raw: "", plain: "" },
].flatMap((row) => [
  { ...row, result: "=" },
  { ...row, result: "≠" },
]);
