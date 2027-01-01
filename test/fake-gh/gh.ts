/** A stand-in for `gh`, run as its own process: it answers from a JSON state file and logs every call. */
import { appendFileSync, renameSync } from "node:fs";

import { graphql } from "./graphql.ts";
import { type Answer, json } from "./reply.ts";
import { rest } from "./rest.ts";
import type { FakeAccount, FakeCall, FakeState } from "./state.ts";

const file = process.env["FAKE_GH_STATE"] ?? "";
const args = process.argv.slice(2);
const stdin =
  args.includes("--input") || args[1] === "git-credential" ? await Bun.stdin.text() : "";
const saved = await Bun.file(file).text();
const state: FakeState = JSON.parse(saved);
const token = process.env["GH_TOKEN"] ?? "";

function flag(name: string) {
  const index = args.findIndex((arg) => arg === `--${name}` || arg.startsWith(`--${name}=`));
  if (index === -1) {
    return undefined;
  }
  const value = args[index] ?? "";
  return value.includes("=") ? value.slice(value.indexOf("=") + 1) : args[index + 1];
}

/** Calls that run side by side read the file whole, and one that only reads leaves it alone. */
async function save() {
  const text = JSON.stringify(state);
  if (text !== saved) {
    await Bun.write(`${file}.${process.pid}`, text);
    renameSync(`${file}.${process.pid}`, file);
  }
}

function fail(text: string, code = 1): never {
  process.stderr.write(`${text}\n`);
  process.exit(code);
}

function log() {
  const account = state.accounts.find((a) => a.token === token)?.login ?? null;
  const call: FakeCall = { args, stdin, account, sawToken: token !== "" };
  appendFileSync(`${file}.log`, `${JSON.stringify(call)}\n`);
}

function entry({ login, error, state: problem }: FakeAccount) {
  const active = login === state.active;
  return {
    state: problem ?? "success",
    active,
    host: "github.com",
    login,
    ...(error && { error }),
  };
}

async function auth() {
  if (state.authMs) {
    process.stderr.write("still waiting for github.com\n");
    await Bun.sleep(state.authMs);
    appendFileSync(`${file}.finished`, `${args[1]}\n`);
  }
  const user = flag("user") || state.active;
  const account = state.accounts.find((a) => a.login === user);
  switch (args[1]) {
    case "status": {
      if (state.status === "old") {
        fail("unknown flag: --json\n\nUsage:  gh auth status [flags]");
      }
      const enterprise = { state: "success", active: true, host: "ghe.test", login: "elsewhere" };
      const hosts = { "github.com": state.accounts.map(entry), "ghe.test": [enterprise] };
      return JSON.stringify({ hosts });
    }
    case "token": {
      const refused = state.noTokenForGit && process.env["PAN_GITHUB_LOGIN"];
      if (!account || refused || account.state === "refresh_expired") {
        fail(`the token for github.com has expired: ${account?.token ?? ""}`);
      }
      return account.token;
    }
    case "switch": {
      if (token || process.env["GITHUB_TOKEN"]) {
        fail("The value of the GH_TOKEN environment variable is being used for authentication.");
      }
      if (!account) {
        fail(`not logged in to github.com account ${user}`);
      }
      state.active = account.login;
      await save();
      return "";
    }
    case "git-credential": {
      return args[2] === "get" ? `username=x-access-token\npassword=${token}` : "";
    }
    default: {
      return fail(`unknown command ${args.join(" ")}`);
    }
  }
}

function die(): never {
  process.kill(process.pid, "SIGTERM");
  throw new Error("killed");
}

function print({ status, headers, body, raw }: Answer) {
  const text = raw ?? JSON.stringify(body);
  if (text.includes("\u001B") && !args.includes("--allow-escape-sequences")) {
    fail("the response contains terminal escape sequences; pass --allow-escape-sequences");
  }
  const lines = Object.entries({ "Content-Type": "application/json", ...headers });
  const head = lines.map(([name, value]) => `${name}: ${value}\r\n`).join("");
  const top = args.includes("--include") ? `HTTP/2.0 ${status} Fake\r\n${head}\r\n` : "";
  process.stdout.write(`${top}${text}`);
  if (status >= 400) {
    fail(`gh: fake (HTTP ${status})`);
  }
}

/** Applies `state.next`, what the test wants to go wrong with the next call that matches, or with every call. */
async function api() {
  if (state.plainGh && args.includes("--allow-escape-sequences")) {
    fail("unknown flag: --allow-escape-sequences\n\nUsage:  gh api <endpoint> [flags]");
  }
  const account = state.accounts.find((a) => a.token === token);
  const request = args.at(-1) === "graphql" ? JSON.parse(stdin) : {};
  const name = /(?:query|mutation) (\w+)/u.exec(request.query ?? "")?.[1] ?? "rest";
  const write = `${flag("method")} ${args.at(-1)?.replace(/^repos\//u, "")}`;
  const names = [name, "every", ...(name === "rest" ? [write] : [])];
  const planned = names.includes(state.next?.on ?? "") ? state.next : undefined;
  if (planned && planned.on !== "every") {
    delete state.next;
    await save();
  }
  if (planned?.fault === "lost") {
    die();
  }
  if (planned?.answer) {
    return print(planned.answer);
  }
  if (!account || account.state) {
    return print(json(401, { message: `Bad credentials for ${token}` }));
  }
  const input = stdin ? JSON.parse(stdin) : {};
  const world = { state, account };
  const answer =
    args.at(-1) === "graphql"
      ? graphql(world, name, { ...input.variables, document: input.query })
      : rest(world, { method: flag("method") ?? "GET", path: args.at(-1) ?? "", input });
  await save();
  if (planned?.fault === "saved, then lost") {
    die();
  }
  return print(answer);
}

if (!process.env["GH_CONFIG_DIR"]?.includes("pan-gh-")) {
  appendFileSync(`${file}.escaped`, `${args.join(" ")}\n`);
  fail("the test left GH_CONFIG_DIR to the user's own", 97);
}
log();
if (args[0] === "auth") {
  console.log(await auth());
} else if (args[0] === "config") {
  console.log(state.active);
} else if (args[0] === "api") {
  await api();
} else {
  fail(`unknown command ${args.join(" ")}`);
}
