import { stripTerminalEscapes } from "../shared/ansi.ts";
import { parseJson, wire } from "../shared/wire.ts";
import type {
  GitHubAccount,
  GitHubAccounts,
  GitHubFailure,
  GitHubResult,
  PanEvent,
} from "../types.ts";
import type { GitOptions } from "./files.ts";
import { raceTimeout, run, type RunOptions, type RunResult, TimeoutError } from "./proc.ts";

const HOST = "github.com";
const CALL_MS = 30_000;
/** Without a reset time from GitHub. */
const RATE_LIMIT_MS = 60_000;
/** An inherited token would stand in for the account asked for, and debug output can hold request details. */
const CLEARED = { GH_TOKEN: "", GITHUB_TOKEN: "", GH_DEBUG: "", DEBUG: "" };

/** `unsure`: GitHub may have done what it was asked. */
export class GitHubError extends Error {
  readonly failure: GitHubFailure;
  readonly unsure: boolean;

  constructor(failure: GitHubFailure, unsure = false) {
    super(failureText(failure));
    this.name = "GitHubError";
    this.failure = failure;
    this.unsure = unsure;
  }
}

function failureText(failure: GitHubFailure) {
  switch (failure.kind) {
    case "signedOut": {
      return `${failure.login} is signed out of GitHub: run gh auth login`;
    }
    case "notFound": {
      return "not found on GitHub, or not visible to this account";
    }
    case "rateLimited": {
      return `GitHub's rate limit is reached until ${failure.until}`;
    }
    default: {
      return failure.text;
    }
  }
}

export function failed(text: string) {
  return new GitHubError({ kind: "failed", text });
}

function unreachable(text: string) {
  return new GitHubError({ kind: "unreachable", text }, true);
}

/** A failure the caller can show; anything else is a bug and stays an exception. */
export async function resultOf<T>(work: () => Promise<T>): Promise<GitHubResult<T>> {
  try {
    return { kind: "ok", value: await work() };
  } catch (error) {
    if (error instanceof GitHubError) {
      return error.failure;
    }
    throw error;
  }
}

type GhOptions = Pick<RunOptions, "env" | "input" | "keepLast" | "timeoutMs">;

async function gh(args: string[], options: GhOptions = {}) {
  const env = { ...CLEARED, ...options.env };
  try {
    return await run(["gh", ...args], { timeoutMs: CALL_MS, ...options, env });
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
      throw failed("gh is not installed on this host");
    }
    throw error;
  }
}

const authRuns = new Map<string, Promise<RunResult>>();

/** The same command that is running already, if there is one. */
async function sharedAuth(args: string[]) {
  const key = args.join(" ");
  const current = authRuns.get(key) ?? gh(["auth", ...args], { timeoutMs: Infinity });
  authRuns.set(key, current);
  try {
    return await current;
  } finally {
    if (authRuns.get(key) === current) {
      authRuns.delete(key);
    }
  }
}

/** null when it takes too long. It still runs to its end: it may be saving a sign-in that it just renewed. */
async function ghAuth(...args: string[]) {
  try {
    return await raceTimeout(sharedAuth(args), CALL_MS);
  } catch (error) {
    if (error instanceof TimeoutError) {
      return null;
    }
    throw error;
  }
}

interface StatusEntry {
  login: string;
  active: boolean;
  state: string;
  error?: string;
}

/** `gh` says `error` for a rejected sign-in and for a network that is down. */
function accountState({ state, error = "" }: StatusEntry): GitHubAccount["state"] {
  if (state === "success") {
    return "ready";
  }
  const rejected = state === "refresh_expired" || /\b401\b|bad credentials/iu.test(error);
  return rejected ? "signedOut" : "unreachable";
}

interface Reply {
  status: number;
  headers: Map<string, string>;
  body: unknown;
}

function isCutOff(status: number, text: string, body: unknown) {
  return status < 300 && text !== "" && body === null;
}

/** `gh api --include` output; null when no whole answer arrived. A refusal counts without readable text. */
function parseReply(output: string): Reply | null {
  const [head = "", ...rest] = output.split(/\r?\n\r?\n/u);
  const [first = "", ...lines] = head.split(/\r?\n/u);
  const status = Number(/^HTTP\/\S+ (?<status>\d{3})/u.exec(first)?.groups?.["status"]);
  const text = rest.join("\n\n");
  const body = parseJson(text);
  if (!status || isCutOff(status, text, body)) {
    return null;
  }
  const headers = lines.map((line): [string, string] => {
    const colon = line.indexOf(":");
    return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
  });
  return { status, headers: new Map(headers), body };
}

/** Errors about a part that the account may not see. */
const HIDDEN = new Set(["FORBIDDEN", "NOT_FOUND"]);

interface GraphQLError {
  type?: string;
  message: string;
}

interface GraphQLAnswer<T> {
  data?: T | null;
  errors?: GraphQLError[];
}

interface RestError {
  message?: string;
  errors?: (string | { message?: string })[];
}

function restMessage(body: unknown) {
  const { message = "", errors = [] } = wire<RestError | null>(body) ?? {};
  const details = errors.map((e) => (typeof e === "string" ? e : (e.message ?? "")));
  return [message, ...details].filter(Boolean).join(": ") || "GitHub refused the request";
}

function rateLimit({ headers }: Reply, text: string): GitHubFailure | null {
  const wait = Number(headers.get("retry-after"));
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (wait) {
    return { kind: "rateLimited", until: new Date(Date.now() + wait * 1000).toISOString() };
  }
  if (headers.get("x-ratelimit-remaining") === "0" && reset) {
    return { kind: "rateLimited", until: new Date(reset * 1000).toISOString() };
  }
  return /rate limit/iu.test(text)
    ? { kind: "rateLimited", until: new Date(Date.now() + RATE_LIMIT_MS).toISOString() }
    : null;
}

/** What an answer other than 2xx means; only a server error leaves open whether anything was done. */
function httpError(reply: Reply, login: string) {
  const { status, body } = reply;
  if (status >= 500 || status === 408) {
    return unreachable(`GitHub answered with an error (${status})`);
  }
  if (status === 401) {
    return new GitHubError({ kind: "signedOut", login });
  }
  if (status === 404) {
    return new GitHubError({ kind: "notFound" });
  }
  const text = restMessage(body);
  const limit = status === 403 || status === 429 ? rateLimit(reply, text) : null;
  return new GitHubError(limit ?? { kind: "failed", text });
}

/** Anything else, such as a query that took too long, leaves open whether something was done. */
const REFUSALS = new Set([
  "FORBIDDEN",
  "INSUFFICIENT_SCOPES",
  "NOT_FOUND",
  "RATE_LIMITED",
  "UNPROCESSABLE",
]);

function graphqlError(reply: Reply, errors: GraphQLError[]) {
  const [first] = errors;
  if (!first) {
    return unreachable("GitHub sent no answer");
  }
  const unsure = errors.some(({ type = "" }) => !REFUSALS.has(type));
  if (first.type === "NOT_FOUND") {
    return new GitHubError({ kind: "notFound" }, unsure);
  }
  const text = errors.map(({ message }) => message).join("; ");
  const limit = first.type === "RATE_LIMITED" || !first.type ? rateLimit(reply, text) : null;
  return new GitHubError(limit ?? { kind: "failed", text }, unsure);
}

/** One GraphQL document and the part of its answer that has to be there. */
export interface Operation<Data, Found> {
  document: string;
  find: (data: Data) => Found | null | undefined;
}

interface RestCall {
  path: string;
  /** GET without one */
  method?: "POST" | "PUT" | "DELETE";
  body?: object;
}

/** The active login as `gh` has it on disk, without asking GitHub. */
export async function activeLogin() {
  const result = await gh(["config", "get", "--host", HOST, "user"]);
  return result.stdout.trim();
}

const NO_ANSWER = "no answer from gh";

/** `gh` takes no login to mean the active account. */
export function checkLogin(login: string) {
  if (!login) {
    throw failed("no GitHub account given");
  }
}

async function tokenOf(login: string) {
  checkLogin(login);
  const result = await ghAuth("token", "--hostname", HOST, `--user=${login}`);
  if (!result) {
    throw new GitHubError({ kind: "unreachable", text: NO_ANSWER });
  }
  const token = result.stdout.trim();
  if (result.code !== 0 || !token) {
    throw new GitHubError({ kind: "signedOut", login });
  }
  return token;
}

async function call(login: string, args: string[], body?: object): Promise<Reply> {
  const token = await tokenOf(login);
  const result = await gh(["api", "--hostname", HOST, "--include", ...args], {
    env: { GH_TOKEN: token },
    ...(body && { input: JSON.stringify(body) }),
  });
  const reply = parseReply(result.stdout.replaceAll(token, "***"));
  if (!reply) {
    const [reason = ""] = result.stderr.replaceAll(token, "***").trim().split("\n");
    throw unreachable(`GitHub could not be reached: ${reason || "no answer"}`);
  }
  if (reply.status >= 300) {
    throw httpError(reply, login);
  }
  return reply;
}

/** What was found, and what GitHub said went wrong with the rest of it. */
async function ask<Data, Found>(
  login: string,
  { document, find }: Operation<Data, Found>,
  variables: object,
) {
  const reply = await call(login, ["--input", "-", "graphql"], { query: document, variables });
  const { data, errors = [] } = wire<GraphQLAnswer<Data> | null>(reply.body) ?? {};
  const found = data ? find(data) : null;
  if (found === null || found === undefined) {
    throw graphqlError(reply, errors);
  }
  return { reply, found, errors };
}

/** Leaves out what the account may not see; any other error fails the whole, so nothing looks complete that isn't. */
export async function graphql<Data, Found>(
  login: string,
  operation: Operation<Data, Found>,
  variables: object,
): Promise<Found> {
  const { reply, found, errors } = await ask(login, operation, variables);
  const broken = errors.filter(({ type = "" }) => !HIDDEN.has(type));
  if (broken.length > 0) {
    throw graphqlError(reply, broken);
  }
  return found;
}

/** A mutation that both did something and failed has an outcome nobody knows. */
export async function mutation<Data, Found>(
  login: string,
  operation: Operation<Data, Found>,
  input: object,
): Promise<Found> {
  const { reply, found, errors } = await ask(login, operation, { input });
  if (errors.length > 0) {
    throw new GitHubError(graphqlError(reply, errors).failure, true);
  }
  return found;
}

export async function rest<T>(login: string, { path, method, body }: RestCall): Promise<T> {
  const args = [...(method ? ["--method", method] : []), ...(body ? ["--input", "-"] : []), path];
  const reply = await call(login, args, body);
  if (reply.status === 200 && !reply.body) {
    throw unreachable("GitHub sent no answer");
  }
  return wire<T>(reply.body);
}

interface TextReply {
  status: number;
  text: string;
  /** there was more before it */
  cut: boolean;
}

/** `gh` refuses terminal codes since the version that has this flag. */
const WITH_ESCAPES = "--allow-escape-sequences";

async function rawText(path: string, options: GhOptions) {
  const args = ["api", "--hostname", HOST];
  const result = await gh([...args, WITH_ESCAPES, path], options);
  return result.code !== 0 && /unknown flag/iu.test(result.stderr)
    ? gh([...args, path], options)
    : result;
}

/** Without `--include`, `gh` tells the status of a refusal in its error text. */
function statusOf({ code, stderr }: RunResult) {
  return code === 0 ? 200 : Number(/\(HTTP (?<status>\d{3})\)/u.exec(stderr)?.groups?.["status"]);
}

/** The last `keepLast` bytes of an answer that isn't JSON; 404 and 410 are answers too. */
export async function restTail(login: string, path: string, keepLast: number): Promise<TextReply> {
  const token = await tokenOf(login);
  const result = await rawText(path, { env: { GH_TOKEN: token }, keepLast });
  const text = result.stdout.replaceAll(token, "***");
  const status = statusOf(result);
  if (!status) {
    throw unreachable("GitHub could not be reached: no answer");
  }
  if (![200, 404, 410].includes(status)) {
    throw httpError({ status, headers: new Map(), body: parseJson(text) }, login);
  }
  return { status, text, cut: result.cut };
}

/** The user name keeps the address out of reach of most `insteadOf` rules for github.com. */
export function gitUrl(repo: string) {
  return `https://x-access-token@${HOST}/${repo}.git`;
}

/** Asks `gh` for the token when git needs it, so that no git process has it in its environment. */
const SIGN_IN = `!f() { test "$1" = get && token=$(gh auth token --hostname ${HOST} --user "$PAN_GITHUB_LOGIN" 2>/dev/null) && printf 'username=x-access-token\\npassword=%s\\n' "$token"; }; f`;
/** Variables that would trace requests, or put other credentials in place of the account's. */
const MEDDLING = /^GIT_(?:TRACE|CURL_VERBOSE|CONFIG_(?:PARAMETERS|COUNT|KEY_|VALUE_))/u;

/** With these, `git` signs in to `repo` on GitHub as `login`. The user's proxy and certificates still hold. */
function gitSignIn(login: string, repo: string): GitOptions {
  const url = gitUrl(repo);
  const kept = Object.entries(process.env).filter(([key]) => !MEDDLING.test(key));
  return {
    // As arguments: before git 2.31 there is no way to give settings in the environment.
    config: [
      "credential.helper=",
      `credential.https://${HOST}.helper=${SIGN_IN}`,
      `http.${url}.extraHeader=`,
      // The longest rule wins, so none of the user's own takes the address elsewhere.
      `url.${url}.insteadOf=${url}`,
      `url.${url}.pushInsteadOf=${url}`,
    ],
    env: {
      ...Object.fromEntries(kept),
      ...CLEARED,
      PAN_GITHUB_LOGIN: login,
      GIT_TERMINAL_PROMPT: "0",
      // Its messages are read, so they have to be the untranslated ones.
      LC_ALL: "C.UTF-8",
      // Set but empty, it also stands in front of core.askPass and SSH_ASKPASS.
      GIT_ASKPASS: "",
    },
  };
}

/** Long enough for what a hook says about a failed check. */
const SAID = 4000;
/** Git's own line, and not what a hook says about a sign-in of its own. */
const NOT_SIGNED_IN =
  /^fatal: (?:could not read (?:Username|Password)|Authentication failed) for 'https:\/\/(?:x-access-token@)?github\.com\b/mu;

const NOTHING_SAID = { kind: "unreachable", text: "no answer from git" } as const;

/** What git said, without the command line that Node puts in front of it. */
function gitError(login: string, error: unknown) {
  const said: unknown = error instanceof Error ? Reflect.get(error, "stderr") : undefined;
  if (typeof said !== "string") {
    return error;
  }
  if (NOT_SIGNED_IN.test(said)) {
    return new GitHubError({ kind: "signedOut", login });
  }
  const text = stripTerminalEscapes(said).trim().slice(-SAID);
  return text ? failed(`git failed: ${text}`) : new GitHubError(NOTHING_SAID);
}

/** Runs git commands that sign in to `repo` on GitHub as `login`. */
export async function signedIn<T>(
  { login, repo }: { login: string; repo: string },
  work: (options: GitOptions) => Promise<T>,
) {
  checkLogin(login);
  try {
    return await work(gitSignIn(login, repo));
  } catch (error) {
    throw gitError(login, error);
  }
}

/** null when GitHub didn't answer `gh` in time. */
async function accountStates(): Promise<GitHubAccount[] | null> {
  const result = await ghAuth("status", "--json", "hosts");
  return result && statesIn(result);
}

function statesIn({ stdout, stderr }: RunResult): GitHubAccount[] | null {
  const status = wire<{ hosts?: Record<string, StatusEntry[]> } | null>(parseJson(stdout));
  if (status) {
    return (status.hosts?.[HOST] ?? [])
      .filter(({ login }) => login)
      .map((entry) => ({ login: entry.login, active: entry.active, state: accountState(entry) }));
  }
  if (/unknown flag/iu.test(stderr)) {
    throw failed("gh on this host is too old: Pan needs gh 2.81.0 or later");
  }
  if (stderr.trim()) {
    throw failed(`gh auth status failed: ${stderr.trim()}`);
  }
  return null;
}

/** Knows which active account clients were last told about, so a switch made in a terminal reaches them. */
export class AccountBoard {
  /** undefined before the first time */
  private told: string | undefined;
  private known: string[] = [];
  private switches = 0;

  private readonly emit: (event: PanEvent) => void;

  constructor(emit: (event: PanEvent) => void) {
    this.emit = emit;
  }

  async accounts(): Promise<GitHubAccounts> {
    const envToken = Boolean(process.env["GH_TOKEN"] || process.env["GITHUB_TOKEN"]);
    if (!Bun.which("gh", { PATH: process.env["PATH"] ?? "" })) {
      return { installed: false, accounts: [], envToken };
    }
    const { switches } = this;
    const accounts = (await accountStates()) ?? (await this.unanswered());
    if (switches !== this.switches) {
      // It can be from before the switch.
      return this.accounts();
    }
    this.known = accounts.map(({ login }) => login);
    const found = { installed: true, accounts, envToken };
    this.tell(found);
    return found;
  }

  /** The accounts as last seen; `gh` tells only the active one without asking GitHub. */
  private async unanswered(): Promise<GitHubAccount[]> {
    const active = await activeLogin();
    const logins = this.known.includes(active) ? this.known : [...this.known, active];
    return logins
      .filter(Boolean)
      .map((login) => ({ login, active: login === active, state: "unreachable" }));
  }

  private tell(accounts: GitHubAccounts) {
    const active = accounts.accounts.find((account) => account.active)?.login ?? "";
    const changed = this.told !== undefined && this.told !== active;
    this.told = active;
    if (changed) {
      this.emit({ type: "github", accounts });
    }
  }

  async switchTo(login: string) {
    checkLogin(login);
    const result = await ghAuth("switch", "--hostname", HOST, `--user=${login}`);
    if (result?.code !== 0) {
      throw new Error(result?.stderr.trim() ?? NO_ANSWER);
    }
    // One that started before the switch may still tell the old account.
    authRuns.clear();
    this.switches += 1;
    return this.accounts();
  }
}
