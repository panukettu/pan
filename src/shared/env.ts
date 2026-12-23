import type { McpRelayConfig, Profile, TerminalCommand } from "../types.ts";

export function editorArgv(path: string, env: Record<string, string | undefined>) {
  const editor = env["VISUAL"]?.trim() || env["EDITOR"]?.trim() || "vi";
  return ["/bin/sh", "-c", `${editor} "$1"`, "sh", path];
}

/** The env to spawn a terminal command with: `inherited` minus the cleared names, then the command's own vars. */
export function terminalEnv(
  command: TerminalCommand,
  inherited: Record<string, string | undefined>,
) {
  const kept = Object.entries(inherited).filter(
    ([key]) => !command.clearPrefixes.some((prefix) => key.startsWith(prefix)),
  );
  return { ...Object.fromEntries(kept), ...command.env };
}

/** The env for processes pan runs without a terminal: `inherited` without Rex's `REX_*` vars, then `overrides`. */
export function headlessEnv(
  inherited: Record<string, string | undefined>,
  overrides?: Record<string, string>,
) {
  const kept = Object.entries(inherited).filter(([key]) => !key.startsWith("REX_"));
  return { ...Object.fromEntries(kept), ...overrides };
}

const MASK = "***";
const ENV_REF = /^\$[A-Za-z_]\w*$/u;

/** True for `$NAME` env references (expanded at spawn and kept unmasked in output). */
export function isEnvRef(value: string) {
  return ENV_REF.test(value);
}

/** A profile as shown to users and agents: literal env values masked, `$NAME` references and empty strings kept. */
export function maskedProfile(profile: Profile): Profile {
  if (!profile.env) {
    return profile;
  }
  const env = Object.entries(profile.env).map(([key, value]) => [key, maskedValue(value)]);
  return { ...profile, env: Object.fromEntries(env) };
}

function maskedValue(value: string) {
  return value === "" || isEnvRef(value) ? value : MASK;
}

const TEMPLATE_REF = /\$(?:\{(?<braced>[A-Za-z_]\w*)\}|(?<bare>[A-Za-z_]\w*))/gu;

export function expandEnvTemplate(value: string, env: Record<string, string | undefined>) {
  return value.replaceAll(TEMPLATE_REF, (ref) => {
    const name = ref.startsWith("${") ? ref.slice(2, -1) : ref.slice(1);
    return env[name] ?? "";
  });
}

export function envRefsOf(value: string) {
  const names: string[] = [];
  for (const match of value.matchAll(TEMPLATE_REF)) {
    const name = match.groups?.["braced"] ?? match.groups?.["bare"];
    if (name) {
      names.push(name);
    }
  }
  return names;
}

const MCP_REF = /^(?:\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})$/u;
const HEADER_REF = /^(?:Bearer\s+)?(?:\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})$/iu;

export function isMcpEnvRef(value: string) {
  return MCP_REF.test(value);
}

function maskedEntries(values: Record<string, string>, ref: RegExp) {
  const entries = Object.entries(values).map(([key, value]) => [
    key,
    value === "" || ref.test(value) ? value : MASK,
  ]);
  return Object.fromEntries(entries);
}

function maskUserinfo(url: string) {
  return url.replace(
    /^(?<scheme>[a-z][a-z0-9+.-]*:\/\/)(?<creds>[^/@?#]+)@/iu,
    (_, scheme: string, creds: string) => {
      const colon = creds.indexOf(":");
      if (colon === -1) {
        return `${scheme}${MCP_REF.test(creds) ? creds : MASK}@`;
      }
      const user = creds.slice(0, colon);
      const pass = creds.slice(colon + 1);
      const safeUser = user === "" || MCP_REF.test(user) ? user : MASK;
      const safePass = pass === "" || MCP_REF.test(pass) ? pass : MASK;
      return `${scheme}${safeUser}:${safePass}@`;
    },
  );
}

const PUBLIC_AUTH_PARAMS = new Set(["access_type=offline", "prompt=consent"]);

function maskedUrl(raw: string, publicParams?: ReadonlySet<string>) {
  const url = maskUserinfo(raw);
  const start = url.indexOf("?");
  const hash = url.indexOf("#");
  if (start === -1 || (hash !== -1 && hash < start)) {
    return url;
  }
  const query = url.slice(start + 1, hash === -1 ? undefined : hash);
  const masked = query
    .split("&")
    .map((pair) => {
      const equal = pair.indexOf("=");
      if (equal === -1 || publicParams?.has(pair) || MCP_REF.test(pair.slice(equal + 1))) {
        return pair;
      }
      return pair.slice(0, equal + 1) + MASK;
    })
    .join("&");
  return `${url.slice(0, start + 1)}${masked}${hash === -1 ? "" : url.slice(hash)}`;
}

function maskedRelay(server: McpRelayConfig): McpRelayConfig {
  if (server.type === "stdio") {
    return server.env ? { ...server, env: maskedEntries(server.env, MCP_REF) } : { ...server };
  }
  const { oauth } = server;
  return {
    ...server,
    url: maskedUrl(server.url),
    ...(oauth && {
      oauth: {
        ...oauth,
        authorizationUrl: maskedUrl(oauth.authorizationUrl, PUBLIC_AUTH_PARAMS),
        tokenUrl: maskedUrl(oauth.tokenUrl),
      },
    }),
    ...(server.headers && { headers: maskedEntries(server.headers, HEADER_REF) }),
  };
}

function unmaskEntries(
  next: Record<string, string>,
  prev: Record<string, string> | undefined,
): Record<string, string> {
  if (!prev) {
    return next;
  }
  return Object.fromEntries(
    Object.entries(next).map(([key, value]) => [
      key,
      value === MASK ? (prev[key] ?? value) : value,
    ]),
  );
}

function unmaskUrl(value: string, previous: string, publicParams?: ReadonlySet<string>) {
  return value === maskedUrl(previous, publicParams) ? previous : value;
}

function unmaskHttp(
  next: Extract<McpRelayConfig, { type: "http" }>,
  prev: Extract<McpRelayConfig, { type: "http" }>,
): McpRelayConfig {
  const { oauth } = next;
  return {
    ...next,
    url: unmaskUrl(next.url, prev.url),
    ...(oauth &&
      prev.oauth && {
        oauth: {
          ...oauth,
          authorizationUrl: unmaskUrl(
            oauth.authorizationUrl,
            prev.oauth.authorizationUrl,
            PUBLIC_AUTH_PARAMS,
          ),
          tokenUrl: unmaskUrl(oauth.tokenUrl, prev.oauth.tokenUrl),
        },
      }),
    ...(next.headers ? { headers: unmaskEntries(next.headers, prev.headers) } : {}),
  };
}

/** Keeps prior literal secrets where an edited relay still holds the `"***"` mask sentinel. */
export function unmaskRelay(
  next: McpRelayConfig,
  prev: McpRelayConfig | undefined,
): McpRelayConfig {
  if (!prev || prev.type !== next.type) {
    return next;
  }
  if (next.type === "stdio" && prev.type === "stdio") {
    return next.env ? { ...next, env: unmaskEntries(next.env, prev.env) } : next;
  }
  if (next.type === "http" && prev.type === "http") {
    return unmaskHttp(next, prev);
  }
  return next;
}

export function maskedMcpServers(
  servers: Record<string, McpRelayConfig>,
): Record<string, McpRelayConfig> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, maskedRelay(server)]),
  );
}
