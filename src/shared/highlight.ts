export type TokenKind =
  | "plain"
  | "comment"
  | "keyword"
  | "string"
  | "number"
  | "function"
  | "type"
  | "property"
  | "operator"
  | "added"
  | "removed"
  | "hunk";

export interface Token {
  text: string;
  kind: TokenKind;
}

type Classify = (word: string, rest: string) => TokenKind;
type Rule = [RegExp, TokenKind | Classify];
type Lexer = (code: string) => Token[];

const MAX_CHARS = 60_000;
const languages = new Map<string, Lexer>();

function register(names: string, lexer: Lexer) {
  for (const name of names.split(" ")) {
    languages.set(name, lexer);
  }
}

function nextToken(code: string, at: number, rules: Rule[]): Token {
  for (const [pattern, classify] of rules) {
    pattern.lastIndex = at;
    const text = pattern.exec(code)?.[0];
    if (text) {
      const kind =
        typeof classify === "string" ? classify : classify(text, code.slice(at + text.length));
      return { text, kind };
    }
  }
  return { text: code.charAt(at), kind: "plain" };
}

function scan(code: string, rules: Rule[]): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < code.length) {
    const token = nextToken(code, at, rules);
    const last = tokens.at(-1);
    if (last?.kind === token.kind) {
      last.text += token.text;
    } else {
      tokens.push(token);
    }
    at += token.text.length;
  }
  return tokens;
}

function lexer(rules: Rule[]): Lexer {
  return (code) => scan(code, rules);
}

const SLASH: Rule = [/\/\/[^\n]*/uy, "comment"];
const BLOCK: Rule = [/\/\*[\s\S]*?(?:\*\/|$)/uy, "comment"];
const HASH: Rule = [/#[^\n]*/uy, "comment"];
const DASH: Rule = [/--[^\n]*/uy, "comment"];
const QUOTED = /"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?/uy;
const STRING: Rule = [QUOTED, "string"];
const TRIPLE: Rule = [/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/uy, "string"];
const TEMPLATE: Rule = [/`(?:\\[\s\S]|[^`\\])*`?/uy, "string"];
const NUMBER: Rule = [
  /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)n?/uy,
  "number",
];
const OPERATOR: Rule = [/[-+*/%=<>!&|^~?:]/uy, "operator"];
const IDENTIFIER = /[a-zA-Z_$][\w$]*/uy;

function words(text: string) {
  return new Set(text.trim().split(/\s+/u));
}

function identifiers(keywords: string, types: string): Rule {
  const reserved = words(keywords);
  const builtins = words(types);
  return [
    IDENTIFIER,
    (word, rest) => {
      if (reserved.has(word)) {
        return "keyword";
      }
      if (builtins.has(word)) {
        return "type";
      }
      if (/^!?\s*\(/u.test(rest)) {
        return "function";
      }
      return /^[A-Z]/u.test(word) ? "type" : "plain";
    },
  ];
}

function programming(names: string, keywords: string, types: string, prefix: Rule[]) {
  register(
    names,
    lexer([
      ...prefix,
      STRING,
      [/@[\w.]+/uy, "property"],
      NUMBER,
      identifiers(keywords, types),
      OPERATOR,
    ]),
  );
}

const BRACES = [SLASH, BLOCK, TEMPLATE];
programming(
  "js javascript jsx mjs cjs ts typescript tsx mts cts",
  `const let var function return if else for while do switch case break continue new delete typeof
  instanceof in of class extends super this async await yield try catch finally throw default
  type interface enum namespace declare abstract implements private protected public readonly static
  keyof infer satisfies as is get set true false null undefined import export from require module`,
  "string number boolean bigint symbol object unknown never any void",
  [...BRACES, [/(?<=<\/?)[a-zA-Z][\w.-]*/uy, "type"]],
);

programming(
  "rust rs",
  `fn let mut const static struct enum trait impl for in while loop if else match return break continue
  pub crate mod super self Self where as ref move async await dyn unsafe extern type true false use`,
  "i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str",
  [...BRACES, [/'[a-zA-Z_]\w*(?!['\w])/uy, "property"]],
);

programming(
  "go golang",
  `func var const type struct interface map chan go defer select switch case default if else for range
  return break continue fallthrough goto true false nil iota package import`,
  "int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 string bool byte rune error any",
  BRACES,
);

const C_KEYWORDS = `auto break case catch class const constexpr continue default delete do else enum explicit extern
  final finally for friend goto if inline namespace new noexcept operator override private protected
  public return sizeof static struct switch template this throw throws try typedef typename union
  using virtual volatile while abstract extends implements interface instanceof package super
  synchronized val var fun object when is in out let func guard defer where self true false null nil
  NULL nullptr import function use require include echo`;
const C_TYPES =
  "void int long short char float double bool boolean byte unsigned signed size_t string";
programming(
  "c h cpp c++ cc hpp cxx cs csharp java kotlin kt swift scala dart objc objective-c",
  C_KEYWORDS,
  C_TYPES,
  [...BRACES, [/#[ \t]*\w+/uy, "keyword"]],
);
programming("php", C_KEYWORDS, C_TYPES, [...BRACES, HASH, [/\$\w+/uy, "property"]]);

programming(
  "py python python3 py3",
  `def class return if elif else for while in not and or is with as try except finally raise pass
  break continue lambda yield async await global nonlocal assert del match case True False None self import from`,
  "int float str bool bytes list dict set tuple object type",
  [HASH, TRIPLE],
);

programming(
  "rb ruby",
  `def end do if elsif else unless while until for in class module return yield begin
  rescue ensure raise then case when and or not nil true false self super lambda proc
  break next redo retry alias undef require require_relative`,
  "",
  [HASH, TEMPLATE],
);
programming(
  "lua",
  "and break do else elseif end false for function goto if in local nil not or repeat return then true until while",
  "",
  [[/--\[\[[\s\S]*?(?:\]\]|$)/uy, "comment"], DASH, [/\[\[[\s\S]*?(?:\]\]|$)/uy, "string"]],
);

const SHELL_KEYWORDS = words(
  "if then else elif fi for in do done while until case esac function select return time",
);
function shell(code: string) {
  let command = true;
  return scan(code, [
    [/(?<!\S)#[^\n]*/uy, "comment"],
    [
      /[\n|;&(]/uy,
      (text) => {
        command = true;
        return text === "\n" ? "plain" : "operator";
      },
    ],
    STRING,
    [/\$\{[^}\n]*\}?|\$[\w@#?$!*-]+/uy, "property"],
    [/[a-zA-Z_]\w*=/uy, "property"],
    [/--?[\w-]+/uy, "property"],
    [
      /[^\s"'`$|;&<>()\\]+/uy,
      (text) => {
        const keyword = SHELL_KEYWORDS.has(text);
        const kind = command ? "function" : "plain";
        command = keyword || text === "sudo";
        return keyword ? "keyword" : kind;
      },
    ],
    OPERATOR,
  ]);
}

function consoleLine(line: string): Token[] {
  const prompt = /^[ \t]*[$%#>][ \t]+/u.exec(line)?.[0];
  return prompt
    ? [{ text: prompt, kind: "operator" }, ...shell(line.slice(prompt.length))]
    : [{ text: line, kind: "plain" }];
}

register("sh bash zsh shell fish ksh", shell);
register("console shellsession shell-session terminal", (code) =>
  code.split(/(?<=\n)/u).flatMap(consoleLine),
);

const KEY: Rule = [QUOTED, (_text, rest) => (/^\s*[:=]/u.test(rest) ? "property" : "string")];
const LITERAL: Rule = [/\b(?:true|false|null)\b/uy, "keyword"];
register(
  "json jsonc json5 jsonl ndjson",
  lexer([
    SLASH,
    BLOCK,
    KEY,
    LITERAL,
    NUMBER,
    [IDENTIFIER, (_word, rest) => (/^\s*:/u.test(rest) ? "property" : "plain")],
  ]),
);
register(
  "yaml yml",
  lexer([
    HASH,
    KEY,
    [/^[ \t]*---/muy, "operator"],
    [/[&*][\w-]+/uy, "type"],
    [/\b(?:true|false|yes|no|on|off|null)\b/iuy, "keyword"],
    NUMBER,
    [/[\w.-]+/uy, (_word, rest) => (/^[ \t]*:/u.test(rest) ? "property" : "plain")],
  ]),
);
register(
  "toml ini cfg conf env dotenv",
  lexer([
    HASH,
    [/\[\[?[\w.'" -]+\]\]?/uy, "type"],
    TRIPLE,
    KEY,
    LITERAL,
    NUMBER,
    [/[\w.-]+/uy, (_word, rest) => (/^[ \t]*=/u.test(rest) ? "property" : "plain")],
    OPERATOR,
  ]),
);

function cssWord(word: string, rest: string): TokenKind {
  if (rest.startsWith("(")) {
    return "function";
  }
  if (/^\s*:/u.test(rest)) {
    return "property";
  }
  return /^[.#]/u.test(word) ? "type" : "plain";
}

register(
  "css scss sass less",
  lexer([
    BLOCK,
    STRING,
    [/@[\w-]+|!important\b/uy, "keyword"],
    [/#[\da-fA-F]{3,8}\b/uy, "number"],
    [/-?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/uy, "number"],
    [/[.#]?[\w-]+/uy, cssWord],
  ]),
);
register(
  "html htm xml svg xhtml vue svelte",
  lexer([
    [/<!--[\s\S]*?(?:-->|$)/uy, "comment"],
    [/<![^>]*>?|<\?[^>]*>?/uy, "keyword"],
    [/(?<=<\/?)[\w:.-]+/uy, "type"],
    [/(?<==)\s*(?:"[^"]*"?|'[^']*'?)/uy, "string"],
    [/[\w:.-]+/uy, (_word, rest) => (/^\s*=/u.test(rest) ? "property" : "plain")],
    [/&[#\w]+;/uy, "number"],
  ]),
);
register(
  "diff patch",
  lexer([
    [/^(?:diff |index |--- |\+\+\+ |new file |deleted file |rename )[^\n]*/muy, "comment"],
    [/^@@[^\n]*/muy, "hunk"],
    [/^\+[^\n]*/muy, "added"],
    [/^-[^\n]*/muy, "removed"],
  ]),
);

const SQL =
  words(`select from where insert into update delete join left right inner outer full cross on group by
  order having limit offset as and or not null is in values create table alter drop index primary key
  foreign references default union all distinct case when then else end returning with set like
  between exists asc desc view trigger begin commit rollback if replace unique check constraint true false`);

function sqlWord(word: string, rest: string): TokenKind {
  if (SQL.has(word.toLowerCase())) {
    return "keyword";
  }
  return /^\s*\(/u.test(rest) ? "function" : "plain";
}

register(
  "sql psql postgres postgresql mysql sqlite plsql",
  lexer([
    DASH,
    BLOCK,
    [/'(?:''|[^'])*'?/uy, "string"],
    [/"(?:""|[^"])*"?|`[^`]*`?/uy, "property"],
    NUMBER,
    [IDENTIFIER, sqlWord],
    OPERATOR,
  ]),
);

export function highlight(code: string, lang?: string): Token[] | undefined {
  if (!lang || code.length > MAX_CHARS) {
    return undefined;
  }
  const name = /^[^\s{,]+/u.exec(lang.trim())?.[0] ?? "";
  return languages.get(name.toLowerCase())?.(code);
}
