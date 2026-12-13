import { memo, useContext } from "react";

import type { CodeBlock, MdBlock, MdSpan } from "../src/client/client.ts";
import { parseMarkdown } from "../src/shared/markdown.ts";
import { webLink } from "./bridge.ts";
import { Clipboard } from "./thread-clipboard.ts";

interface CopyProps {
  text: string;
  label: string;
}
export function Copy({ text, label }: CopyProps) {
  const copy = useContext(Clipboard);
  if (!copy || !text) {
    return null;
  }
  return (
    <button
      className="thread-copy"
      type="button"
      aria-label={label}
      title={label}
      onClick={() => copy(text)}
    >
      <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        aria-hidden="true"
      >
        <rect x="5.5" y="5.5" width="8" height="9" rx="1.5" />
        <path d="M10.5 4V3a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v6A1.5 1.5 0 0 0 4 10.5" />
      </svg>
    </button>
  );
}

function Span({ text, style, url }: MdSpan) {
  if (url && webLink(url)) {
    return (
      <button type="button" className="link" data-url={url} title={url}>
        {text}
      </button>
    );
  }
  if (style === "code") {
    return <code>{text}</code>;
  }
  return (
    <span className={style}>
      {text}
      {url && url !== text && ` (${url})`}
    </span>
  );
}

interface BlockProps {
  block: MdBlock;
}

interface CodeProps {
  block: CodeBlock;
}
function Code({ block }: CodeProps) {
  const text = block.lines.join("\n");
  return (
    <div className="thread-code">
      <div>
        <small>{block.lang}</small>
        <Copy text={text} label="copy code" />
      </div>
      <pre data-find>
        <code>{text}</code>
      </pre>
    </div>
  );
}
function Block({ block }: BlockProps) {
  if (block.kind === "code") {
    return <Code block={block} />;
  }
  if (block.kind === "rule") {
    return <hr />;
  }
  if (block.kind === "blank") {
    return <div className="md-gap" />;
  }
  const spans = block.spans.map((span, index) => <Span key={index} {...span} />);
  if (block.kind === "heading") {
    return (
      <div className="heading" role="heading" aria-level={block.level} data-find>
        {spans}
      </div>
    );
  }
  if (block.kind === "item") {
    return (
      <p className="item" data-find style={{ marginLeft: `${block.depth * 1.5}em` }}>
        <span>{block.marker} </span>
        {spans}
      </p>
    );
  }
  return (
    <p className={block.kind} data-find>
      {spans}
    </p>
  );
}

interface MarkdownProps {
  text: string;
}
function DocumentBody({ text }: MarkdownProps) {
  return (
    <div className="thread-md">
      {parseMarkdown(text).map((block, index) => (
        <Block key={index} block={block} />
      ))}
    </div>
  );
}

export const Markdown = memo(DocumentBody);
