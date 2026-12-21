import { describe, expect, test } from "bun:test";

import { paintSegments, painter } from "../src/shared/ansi.ts";
import { markdownLines, parseMarkdown } from "../src/shared/markdown.ts";
import { markdownRows, wrappedMarkdownRows } from "../src/tui/md.ts";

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
        { text: "docs", style: "link", url: "https://d.io/x" },
        { text: " or ", style: "plain" },
        { text: "https://e.io", style: "link", url: "https://e.io" },
        { text: ".", style: "plain" },
      ],
    });
  });

  test("links accept vscode/file bare urls and custom autolink schemes, keep non-scheme targets visible, and strip control chars", () => {
    const [block] = parseMarkdown(
      "Open vscode://file/a/b.ts:12, file:///tmp/x.md, <cursor://file/a.ts>, [schema](../schemas/config.schema.json), [top](#top), [bad](https://x.io/\u001B]52;c).",
    );
    expect(block).toEqual({
      kind: "paragraph",
      spans: [
        { text: "Open ", style: "plain" },
        { text: "vscode://file/a/b.ts:12", style: "link", url: "vscode://file/a/b.ts:12" },
        { text: ", ", style: "plain" },
        { text: "file:///tmp/x.md", style: "link", url: "file:///tmp/x.md" },
        { text: ", ", style: "plain" },
        { text: "cursor://file/a.ts", style: "link", url: "cursor://file/a.ts" },
        { text: ", ", style: "plain" },
        { text: "schema", style: "link" },
        { text: " (../schemas/config.schema.json)", style: "plain" },
        { text: ", ", style: "plain" },
        { text: "top", style: "link" },
        { text: " (#top)", style: "plain" },
        { text: ", ", style: "plain" },
        { text: "bad", style: "link" },
        { text: ".", style: "plain" },
      ],
    });
  });

  test("file:line references are not treated as URI schemes, while mailto: stays a link", () => {
    const [block] = parseMarkdown("See [pan.ts](pan.ts:42) and [mail](mailto:a@b.com).");
    expect(block).toEqual({
      kind: "paragraph",
      spans: [
        { text: "See ", style: "plain" },
        { text: "pan.ts", style: "link" },
        { text: " (pan.ts:42)", style: "plain" },
        { text: " and ", style: "plain" },
        { text: "mail", style: "link", url: "mailto:a@b.com" },
        { text: ".", style: "plain" },
      ],
    });
  });

  test("links and inline code inside bold or italic stay parsed as links and code", () => {
    const [block] = parseMarkdown(
      "**[store.ts](file:///a/store.ts)**: *see [docs](https://d.io)* and **run `pan` now**",
    );
    expect(block).toEqual({
      kind: "paragraph",
      spans: [
        { text: "store.ts", style: "link", url: "file:///a/store.ts" },
        { text: ": ", style: "plain" },
        { text: "see ", style: "italic" },
        { text: "docs", style: "link", url: "https://d.io" },
        { text: " and ", style: "plain" },
        { text: "run ", style: "bold" },
        { text: "pan", style: "code" },
        { text: " now", style: "bold" },
      ],
    });
  });
});

describe("markdownLines", () => {
  test("a rule in a negative width is empty, not a RangeError", () => {
    expect(markdownLines([{ kind: "rule" }], -1)).toEqual([[{ text: "", styles: ["dim"] }]]);
  });

  test("paintSegments appends targets for painter('none') and emits OSC-8 for color modes", () => {
    const [line] = markdownLines(parseMarkdown("See [docs](https://d.io/x) and https://e.io"));
    expect(paintSegments(line!, painter("none"))).toBe(
      "See docs (https://d.io/x) and https://e.io",
    );
    expect(paintSegments(line!, painter("truecolor"))).toBe(
      "See \u001B]8;;https://d.io/x\u001B\\\u001B[38;2;122;162;247;4mdocs\u001B[0m\u001B]8;;\u001B\\ and \u001B]8;;https://e.io\u001B\\\u001B[38;2;122;162;247;4mhttps://e.io\u001B[0m\u001B]8;;\u001B\\",
    );
  });
});

function fenced(lang: string, code: string) {
  return parseMarkdown(`~~~${lang}\n${code}\n~~~`);
}

describe("fenced code highlighting", () => {
  test.each([
    ["TS", 'const name = "Ada"; // greet', "const"],
    ["javascript", "return 42", "return"],
    ["tsx", 'return <Button size="sm" />', "Button"],
    ["rust", "pub fn add() {}", "fn"],
    ["go", "func main() {}", "func"],
    ["cpp", "int main() {}", "int"],
    ["java", "public class App {}", "public"],
    ["swift", "let x = 1", "let"],
    ["php", "function greet() {}", "function"],
    ["python", "def greet(name):", "def"],
    ["ruby", "def greet(name)", "def"],
    ["lua", "local value = 2", "local"],
    ["bash", "echo $HOME", "echo"],
    ["console", "$ bun test", "bun"],
    ["json", '{"name": "Ada"}', '"name"'],
    ["yaml", "name: Ada", "name"],
    ["toml", "name = 'Ada'", "name"],
    ["css", ".box { color: #fff }", "color"],
    ["html", '<div id="x">hello</div>', "div"],
    ["xml", "<item />", "item"],
    ["svg", "<path />", "path"],
    ["sql", "SELECT id FROM users", "SELECT"],
  ])("%s highlights syntax while preserving the source", (lang, source, token) => {
    const [label, line] = markdownLines(fenced(lang, source));
    expect(label).toEqual([{ text: `╭ ${lang}`, styles: ["dim"] }]);
    expect(paintSegments(line!, painter("none"))).toBe(`│ ${source}`);
    const color = line!.find((part) => part.text === token)?.styles[0];
    expect(color).toMatch(/^#[\da-f]{6}$/u);
    expect(color).not.toBe("#e0af68");
    expect(new Set(line!.slice(1).map((part) => part.styles[0])).size).toBeGreaterThan(1);
  });

  test("multiline comments stay colored across blank lines and end before real code", () => {
    const [, first, blank, last] = markdownLines(fenced("js", "/* start\n\nend */ const x = 42;"));
    expect(blank?.map((s) => s.text).join("")).toBe("│ ");
    expect(last?.[1]?.text).toBe("end */");
    expect(last?.[1]?.styles).toEqual(first?.[1]?.styles);
    expect(last?.find((s) => s.text === "const")?.styles).not.toEqual(first?.[1]?.styles);
  });

  test("diff hunks, removals and additions have distinct colors across the whole line", () => {
    const lines = ["@@ -1 +1 @@", "-old value", "+new value"];
    const rows = markdownLines(fenced("diff", lines.join("\n"))).slice(1);
    expect(rows.map((row) => row[1]?.text)).toEqual(lines);
    expect(new Set(rows.map((row) => row[1]?.styles[0])).size).toBe(3);
  });

  test.each(["", "unknown", "constructor"])("%s falls back to plain code", (lang) => {
    const code = 'const a = "hi";';
    expect(markdownLines(fenced(lang, code)).at(-1)).toEqual([
      { text: "│ ", styles: ["dim"] },
      { text: code, styles: ["#e0af68"] },
    ]);
  });

  test("the character cap applies to the whole block, including line breaks", () => {
    const line = "const x = 1;".padEnd(30_000);
    const rows = markdownLines(fenced("ts", `${line}\n${line}`)).slice(1);
    expect(rows.map((row) => row.slice(1))).toEqual([
      [{ text: line, styles: ["#e0af68"] }],
      [{ text: line, styles: ["#e0af68"] }],
    ]);
  });

  test("both TUI views wrap a string with tabs and wide characters without losing its color", () => {
    const blocks = fenced("ts", 'const x = "ab\t界cd";');
    for (const rows of [markdownRows(blocks, 8, []), wrappedMarkdownRows(blocks, 8)]) {
      expect(rows.map((row) => row.map((part) => part.text).join(""))).toEqual([
        "╭ ts",
        "│ const ",
        '│ x = "a',
        "│ b    ",
        '│ 界cd";',
      ]);
      const stringColor = rows[2]?.find((part) => part.text === '"a')?.fg;
      expect(stringColor).toBeDefined();
      expect(stringColor).not.toEqual(rows[1]?.[1]?.fg);
      expect(rows[3]?.[1]?.fg).toEqual(stringColor);
      expect(rows[4]?.[1]?.fg).toEqual(stringColor);
      expect(rows[4]?.at(-1)?.fg).not.toEqual(stringColor);
    }
  });
});
