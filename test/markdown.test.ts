import { describe, expect, test } from "bun:test";

import { markdownLines, parseMarkdown } from "../src/shared/markdown.ts";

describe("parseMarkdown", () => {
  test("fenced code keeps its lines and language, drops the fences", () => {
    const blocks = parseMarkdown("before\n```ts\nconst a = 1;\n\n  indented\n```\nafter");
    expect(blocks).toEqual([
      { kind: "paragraph", spans: [{ text: "before", style: "plain" }] },
      { kind: "code", lang: "ts", lines: ["const a = 1;", "", "  indented"] },
      { kind: "paragraph", spans: [{ text: "after", style: "plain" }] },
    ]);
  });

  test("an unterminated fence is code to the end, markdown inside stays raw", () => {
    expect(parseMarkdown("```\n# not a heading\n- not an item")).toEqual([
      { kind: "code", lang: "", lines: ["# not a heading", "- not an item"] },
    ]);
  });

  test("a fence indented under a list item loses that indentation", () => {
    expect(parseMarkdown("1. run:\n   ```sh\n   bun test\n   ```").at(-1)).toEqual({
      kind: "code",
      lang: "sh",
      lines: ["bun test"],
    });
  });

  test("headings, items, quotes, rules; blank lines collapse", () => {
    const blocks = parseMarkdown(
      "## Next steps ##\n\n\n- one\n  more\n  * two\n3) three\n> note\n---",
    );
    expect(blocks).toEqual([
      { kind: "heading", level: 2, spans: [{ text: "Next steps", style: "plain" }] },
      { kind: "blank" },
      {
        kind: "item",
        depth: 0,
        marker: "•",
        spans: [
          { text: "one", style: "plain" },
          { text: " ", style: "plain" },
          { text: "more", style: "plain" },
        ],
      },
      { kind: "item", depth: 1, marker: "•", spans: [{ text: "two", style: "plain" }] },
      { kind: "item", depth: 0, marker: "3)", spans: [{ text: "three", style: "plain" }] },
      { kind: "quote", spans: [{ text: "note", style: "plain" }] },
      { kind: "rule" },
    ]);
  });

  test("inline styles; snake_case and * bullets-in-text stay plain", () => {
    const [block] = parseMarkdown(
      "Use `parse()` on **all** *new* _files_, not my_var_name * 2; see [docs](https://d.io/x) or https://e.io.",
    );
    expect(block).toEqual({
      kind: "paragraph",
      spans: [
        { text: "Use ", style: "plain" },
        { text: "parse()", style: "code" },
        { text: " on ", style: "plain" },
        { text: "all", style: "bold" },
        { text: " ", style: "plain" },
        { text: "new", style: "italic" },
        { text: " ", style: "plain" },
        { text: "files", style: "italic" },
        { text: ", not my_var_name * 2; see ", style: "plain" },
        { text: "docs", style: "link" },
        { text: " (https://d.io/x)", style: "plain" },
        { text: " or ", style: "plain" },
        { text: "https://e.io", style: "link" },
        { text: ".", style: "plain" },
      ],
    });
  });
});

describe("markdownLines", () => {
  test("a rule in a negative width is empty, not a RangeError", () => {
    expect(markdownLines([{ kind: "rule" }], -1)).toEqual([[{ text: "", styles: ["dim"] }]]);
  });
});
