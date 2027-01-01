import { decodeHTMLStrict } from "entities/decode";
import { marked, type MarkedToken, type Token, type Tokens } from "marked";
import { createContext, Fragment, memo, useContext, type ReactNode } from "react";

import { sessionRefFromUrl, splitSessionRefs } from "../src/shared/format.ts";
import { highlight } from "../src/shared/highlight.ts";
import { Clipboard } from "./thread-clipboard.ts";
import { GitHubText, useLink, useSessionLink } from "./thread-links.ts";

const InLink = createContext(false);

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

function Code({ text, lang }: Tokens.Code) {
  const tokens = highlight(text, lang);
  return (
    <div className="thread-code">
      <div>
        <small>{lang}</small>
        <Copy text={text} label="copy code" />
      </div>
      <pre data-find>
        <code>
          {tokens?.map(({ kind, text: part }, index) => (
            <span className={`tok-${kind}`} key={index}>
              {part}
            </span>
          )) ?? text}
        </code>
      </pre>
    </div>
  );
}

function TableRow({ cells }: { cells: Tokens.TableCell[] }) {
  return (
    <tr>
      {cells.map(({ header, tokens, align }, index) => {
        const Cell = header ? "th" : "td";
        return (
          <Cell key={index} data-find style={{ textAlign: align ?? "left" }}>
            {parts(tokens)}
          </Cell>
        );
      })}
    </tr>
  );
}

function Table({ header, rows }: Tokens.Table) {
  return (
    <div className="thread-table">
      <table>
        <thead>
          <TableRow cells={header} />
        </thead>
        <tbody>
          {rows.map((cells, index) => (
            <TableRow key={index} cells={cells} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function List({ ordered, start, items }: Tokens.List) {
  const Tag = ordered ? "ol" : "ul";
  return (
    <Tag start={start === "" ? undefined : start}>
      {items.map((item, index) => (
        <li className={item.task ? "task" : undefined} key={index}>
          {parts(item.tokens)}
        </li>
      ))}
    </Tag>
  );
}

function Link({ href: destination, tokens, text, autolink }: Tokens.Link) {
  const href = autolink ? destination : decodeHTMLStrict(destination);
  const { source, title, click } = useLink(href);
  const content = autolink ? text : <InLink.Provider value>{parts(tokens)}</InLink.Provider>;
  const label = source && text === destination ? source.split("/").at(-1) : content;
  if (!click) {
    return <span title={title}>{label}</span>;
  }
  return (
    <button type="button" className={source ? "link source" : "link"} title={title} onClick={click}>
      {label}
    </button>
  );
}

interface SessionLinkProps {
  target: string;
  children: string;
}
function SessionLink({ target, children }: SessionLinkProps) {
  const link = useSessionLink(target);
  const inLink = useContext(InLink);
  if (!link || inLink) {
    return children;
  }
  const { session, title, click } = link;
  return (
    <button
      type="button"
      className="link session"
      data-provider={session.provider}
      title={title}
      onClick={click}
    >
      {children}
    </button>
  );
}

function linkify(text: string): ReactNode {
  return splitSessionRefs(text).map(({ text: piece, ref }, index) =>
    ref ? (
      <SessionLink key={index} target={ref}>
        {piece}
      </SessionLink>
    ) : (
      piece
    ),
  );
}

function ImageLink({ href, text }: Pick<Tokens.Image, "href" | "text">) {
  const label = decodeHTMLStrict(text || href);
  const external = useContext(GitHubText);
  const nested = useContext(InLink);
  const { title, click } = useLink(decodeHTMLStrict(href));
  if (!external || nested || !click) {
    return label;
  }
  return (
    <button type="button" className="link" title={title} onClick={click}>
      image · {label}
    </button>
  );
}

function linkToken(token: Tokens.Link): ReactNode {
  const target = sessionRefFromUrl(token.autolink ? token.href : decodeHTMLStrict(token.href));
  return target ? <SessionLink target={target}>{token.text}</SessionLink> : <Link {...token} />;
}

function inline(token: MarkedToken): ReactNode {
  switch (token.type) {
    case "strong": {
      return <strong>{parts(token.tokens)}</strong>;
    }
    case "em": {
      return <em>{parts(token.tokens)}</em>;
    }
    case "del": {
      return <del>{parts(token.tokens)}</del>;
    }
    case "checkbox": {
      return <input type="checkbox" disabled checked={token.checked} />;
    }
    case "codespan": {
      return <code>{linkify(token.text)}</code>;
    }
    case "link": {
      return linkToken(token);
    }
    case "br": {
      return <br />;
    }
    default: {
      return literal(token);
    }
  }
}

function imageAttributes(raw: string) {
  const src = /\ssrc\s*=\s*["'](?<value>[^"']+)["']/iu.exec(raw)?.groups?.["value"];
  const alt = /\salt\s*=\s*["'](?<value>[^"']*)["']/iu.exec(raw)?.groups?.["value"];
  return { src, alt };
}
function RawTag({ raw, block: standalone }: Pick<Tokens.HTML, "raw" | "block">) {
  const github = useContext(GitHubText);
  if (github && /^<img\s[^<>]*>\s*$/iu.test(raw)) {
    const { src, alt } = imageAttributes(raw);
    if (src) {
      return <ImageLink href={src} text={alt ?? ""} />;
    }
  }
  return standalone ? <p data-find>{raw.trimEnd()}</p> : raw;
}

function renderText(token: Tokens.Text | Tokens.HTML | Tokens.Tag): ReactNode {
  if (token.type === "html") {
    return <RawTag raw={token.raw} block={token.block} />;
  }
  if (token.tokens) {
    return <span data-find>{parts(token.tokens)}</span>;
  }
  return linkify(token.escaped ? token.text : decodeHTMLStrict(token.text));
}

function literal(token: MarkedToken): ReactNode {
  switch (token.type) {
    case "html":
    case "text": {
      return renderText(token);
    }
    case "image": {
      return <ImageLink {...token} />;
    }
    case "escape": {
      return token.text;
    }
    case "space":
    case "def": {
      return null;
    }
    default: {
      return token.raw;
    }
  }
}

function block(token: MarkedToken): ReactNode {
  switch (token.type) {
    case "code": {
      return <Code {...token} />;
    }
    case "table": {
      return <Table {...token} />;
    }
    case "hr": {
      return <hr />;
    }
    case "heading": {
      return (
        <div className="heading" role="heading" aria-level={token.depth} data-find>
          {parts(token.tokens)}
        </div>
      );
    }
    case "paragraph": {
      return <p data-find>{parts(token.tokens)}</p>;
    }
    case "list": {
      return <List {...token} />;
    }
    case "blockquote": {
      return <blockquote>{parts(token.tokens)}</blockquote>;
    }
    default: {
      return inline(token);
    }
  }
}

function parts(tokens: Token[]): ReactNode {
  return tokens.map((token, index) => (
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the lexer has no extension tokens
    <Fragment key={index}>{block(token as MarkedToken)}</Fragment>
  ));
}

interface MarkdownProps {
  text: string;
  streaming?: boolean;
}

const LEXED_ENTRIES = 256;
const LEXED_CHARS = 2_000_000;
const LEXED_OUTLIER = 200_000;
const lexed = new Map<string, Token[]>();
let lexedChars = 0;

function evictLexed() {
  for (const oldest of lexed.keys()) {
    if (lexed.size <= LEXED_ENTRIES && lexedChars <= LEXED_CHARS) {
      return;
    }
    lexed.delete(oldest);
    lexedChars -= oldest.length;
  }
}

/** marked.lexer through a bounded LRU: remounted transcripts reuse parsed messages. Streamed prefixes stay out. */
function lex(text: string, streaming: boolean) {
  const cached = lexed.get(text);
  if (cached) {
    lexed.delete(text);
    lexed.set(text, cached);
    return cached;
  }
  const tokens = marked.lexer(text);
  if (!streaming && text.length <= LEXED_OUTLIER) {
    lexed.set(text, tokens);
    lexedChars += text.length;
    evictLexed();
  }
  return tokens;
}

function DocumentBody({ text, streaming = false }: MarkdownProps) {
  const tokens = lex(text, streaming);
  const definitionsOnly = tokens.every((token) => token.type === "def" || token.type === "space");
  return (
    <div className="thread-md">{definitionsOnly ? <p data-find>{text}</p> : parts(tokens)}</div>
  );
}

export const Markdown = memo(DocumentBody);
