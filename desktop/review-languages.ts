import { getFiletypeFromFileName, registerCustomLanguage } from "@pierre/diffs";

const languages = {
  javascript: async () => import("@shikijs/langs/javascript"),
  typescript: async () => import("@shikijs/langs/typescript"),
  jsx: async () => import("@shikijs/langs/jsx"),
  tsx: async () => import("@shikijs/langs/tsx"),
  rust: async () => import("@shikijs/langs/rust"),
  go: async () => import("@shikijs/langs/go"),
  c: async () => import("@shikijs/langs/c"),
  cpp: async () => import("@shikijs/langs/cpp"),
  csharp: async () => import("@shikijs/langs/csharp"),
  java: async () => import("@shikijs/langs/java"),
  kotlin: async () => import("@shikijs/langs/kotlin"),
  swift: async () => import("@shikijs/langs/swift"),
  scala: async () => import("@shikijs/langs/scala"),
  dart: async () => import("@shikijs/langs/dart"),
  "objective-c": async () => import("@shikijs/langs/objective-c"),
  php: async () => import("@shikijs/langs/php"),
  python: async () => import("@shikijs/langs/python"),
  ruby: async () => import("@shikijs/langs/ruby"),
  lua: async () => import("@shikijs/langs/lua"),
  shellscript: async () => import("@shikijs/langs/shellscript"),
  fish: async () => import("@shikijs/langs/fish"),
  shellsession: async () => import("@shikijs/langs/shellsession"),
  json: async () => import("@shikijs/langs/json"),
  jsonc: async () => import("@shikijs/langs/jsonc"),
  json5: async () => import("@shikijs/langs/json5"),
  yaml: async () => import("@shikijs/langs/yaml"),
  toml: async () => import("@shikijs/langs/toml"),
  ini: async () => import("@shikijs/langs/ini"),
  dotenv: async () => import("@shikijs/langs/dotenv"),
  css: async () => import("@shikijs/langs/css"),
  scss: async () => import("@shikijs/langs/scss"),
  sass: async () => import("@shikijs/langs/sass"),
  less: async () => import("@shikijs/langs/less"),
  html: async () => import("@shikijs/langs/html"),
  xml: async () => import("@shikijs/langs/xml"),
  vue: async () => import("@shikijs/langs/vue"),
  svelte: async () => import("@shikijs/langs/svelte"),
  diff: async () => import("@shikijs/langs/diff"),
  sql: async () => import("@shikijs/langs/sql"),
};

for (const [name, load] of Object.entries(languages)) {
  registerCustomLanguage(name, load);
}

const aliases = new Map([
  ["zsh", "shellscript"],
  ["yml", "yaml"],
  ["objective-cpp", "cpp"],
  ["jsonl", "json"],
  ["kts", "kotlin"],
  ["svg", "xml"],
]);

export function language(path: string) {
  const name = getFiletypeFromFileName(path);
  return aliases.get(name) ?? (Object.hasOwn(languages, name) ? name : "text");
}
