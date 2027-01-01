import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import path from "node:path";

import { tempHome } from "./fake-driver.ts";
import type { FakeCall, FakeState } from "./fake-gh/state.ts";

export { pull } from "./fake-gh/state.ts";

const BACKEND = path.join(
  Bun.spawnSync(["git", "--exec-path"]).stdout.toString().trim(),
  "git-http-backend",
);

export function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(
    ["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { stderr: "pipe" },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function script(folder: string, body: string) {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "gh");
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

function certificate(home: string) {
  const [key, cert] = [path.join(home, "key.pem"), path.join(home, "cert.pem")];
  const names = ["-subj", "/CN=github.com", "-addext", "subjectAltName=DNS:github.com"];
  const args = ["-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert];
  const run = Bun.spawnSync(["openssl", "req", "-x509", ...args, ...names], { stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return { key: Bun.file(key), cert: Bun.file(cert) };
}

/** An HTTP proxy that knows one host: github.com, which it takes to `port`. */
async function proxyTo(port: number) {
  const proxy = createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", (head) => {
      if (!head.toString().startsWith("CONNECT github.com:443 ")) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 OK\r\n\r\n");
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
    });
  });
  await new Promise<void>((resolve) => {
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address();
  return { proxy, port: typeof address === "object" ? address?.port : 0 };
}

/** Serves the bare repositories in `root` as github.com does: over HTTPS, to accounts that may see them. */
function gitServer(
  root: string,
  tls: Bun.TLSOptions,
  allows: (token: string, repo: string, push: boolean) => boolean,
  onPush: (token: string) => FakeState["push"],
) {
  return Bun.serve({
    port: 0,
    tls,
    fetch: async (request) => {
      const url = new URL(request.url);
      const basic = request.headers.get("authorization")?.replace("Basic ", "") ?? "";
      const token = atob(basic).split(":")[1] ?? "";
      const repo = /^\/(.+?)\.git\//u.exec(url.pathname)?.[1] ?? "";
      const push = url.href.includes("git-receive-pack");
      if (!allows(token, repo, push)) {
        return new Response("", { status: 401, headers: { "www-authenticate": "Basic" } });
      }
      const fault = push && request.method === "POST" ? onPush(token) : undefined;
      if (fault === "lost") {
        return new Response("", { status: 502 });
      }
      const packed = request.headers.get("content-encoding") === "gzip";
      const body = Buffer.from(await request.arrayBuffer());
      const run = Bun.spawnSync([BACKEND], {
        stdin: packed ? Bun.gunzipSync(body) : body,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
        },
      });
      if (fault) {
        return new Response("", { status: 502 });
      }
      const end = run.stdout.indexOf("\r\n\r\n");
      const head = run.stdout.subarray(0, end).toString().split("\r\n");
      const headers = head.map((line) => line.split(": ") as [string, string]);
      return new Response(new Uint8Array(run.stdout.subarray(end + 4)), { headers });
    },
  });
}

function environment(home: string, proxy: string) {
  const [bin, tripwire] = [path.join(home, "bin"), path.join(home, "tripwire")];
  const stateFile = path.join(home, "state.json");
  const real = path.join(home, "real-gh-called");
  script(bin, `exec "${process.execPath}" "${path.join(import.meta.dir, "fake-gh/gh.ts")}" "$@"`);
  script(tripwire, `echo "$@" >> "${real}"; exit 99`);
  const config = path.join(home, "gitconfig");
  const trust = path.join(home, "cert.pem");
  writeFileSync(config, `[http]\n\tproxy = ${proxy}\n\tsslCAInfo = ${trust}\n`);
  return {
    PATH: [bin, tripwire, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter),
    FAKE_GH_STATE: stateFile,
    GH_CONFIG_DIR: path.join(home, "gh-config"),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
    /** nothing listens here, so the real `gh` could not reach GitHub either */
    HTTPS_PROXY: "http://127.0.0.1:9",
    /** the user's own .netrc stays out */
    HOME: home,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
  };
}

function setEnv(values: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/** Puts a fake `gh` and git server in this process's environment until `close`, which checks that nothing got past them. */
export async function fakeGitHub(initial: FakeState) {
  const home = tempHome("pan-gh-");
  const file = path.join(home, "state.json");
  const root = path.join(home, "repos");
  mkdirSync(root);
  const state = async (): Promise<FakeState> => Bun.file(file).json();
  await Bun.write(file, JSON.stringify(initial));
  const gitLogins: string[] = [];
  const pushes: string[] = [];
  const now = (): FakeState => JSON.parse(readFileSync(file, "utf8"));
  const server = gitServer(
    root,
    certificate(home),
    (token, repo, push) => {
      const { accounts, pulls, repos = [] } = now();
      const login = accounts.find((account) => account.token === token)?.login ?? "";
      gitLogins.push(login);
      const own = repos.find(({ name }) => name === repo)?.permissions[login];
      const byPull = pulls.filter((p) => login in p.permissions);
      return push
        ? own === "WRITE" ||
            byPull.some((p) => p.maintainersPush && `${p.headOwner}/${p.repo}` === repo)
        : own !== undefined || byPull.some((p) => `${p.owner}/${p.repo}` === repo);
    },
    (token) => {
      const { accounts, push } = now();
      pushes.push(accounts.find((account) => account.token === token)?.login ?? "");
      return push;
    },
  );
  const { proxy, port } = await proxyTo(server.port ?? 0);
  const env = environment(home, `http://127.0.0.1:${port}`);
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  setEnv(env);
  const calls = (): FakeCall[] =>
    existsSync(`${file}.log`)
      ? readFileSync(`${file}.log`, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  return {
    home,
    root,
    server,
    state,
    calls,
    change: async (edit: (state: FakeState) => void) => {
      const next = await state();
      edit(next);
      await Bun.write(file, JSON.stringify(next));
    },
    /** `gh` as the user runs it in a terminal */
    terminal: (...args: string[]) => {
      const run = Bun.spawnSync(["gh", ...args], { env: { ...process.env } });
      return run.stdout.toString();
    },
    /** what the fake answers `ada` to a query of this name */
    answer: (name: string, variables: object) => {
      const input = JSON.stringify({ query: `query ${name}`, variables });
      const token = JSON.parse(readFileSync(file, "utf8")).accounts[0].token;
      const env = { ...process.env, GH_TOKEN: token };
      const args = ["api", "--include", "--input", "-", "graphql"];
      const run = Bun.spawnSync(["gh", ...args], { env, stdin: Buffer.from(input) });
      return run.stdout.toString().split("\r\n\r\n")[1] ?? "";
    },
    /** the `gh auth` commands that ran to their end while `authMs` was set */
    finished: () =>
      existsSync(`${file}.finished`)
        ? readFileSync(`${file}.finished`, "utf8").trim().split("\n")
        : [],
    /** whose token came with commits, once for every push that sent any */
    pushes: () => pushes,
    gitRequests: () => gitLogins.length,
    /** whose token each git request carried, "" without one */
    gitLogins: () => gitLogins,
    /** Runs `work` with more in the user's git config, and more in the host's environment. */
    configured: async <T>(
      config: string,
      env: Record<string, string>,
      work: () => Promise<T>,
    ): Promise<T> => {
      const gitconfig = path.join(home, "gitconfig");
      const kept = readFileSync(gitconfig, "utf8");
      const had = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
      writeFileSync(gitconfig, `${kept}\n${config}`);
      setEnv(env);
      try {
        return await work();
      } finally {
        writeFileSync(gitconfig, kept);
        setEnv(had);
      }
    },
    /** names of the writes sent since `from`, a length of `calls()` */
    writes: (from = 0) =>
      calls()
        .slice(from)
        .flatMap(({ args, stdin }) => {
          const mutation = /mutation (\w+)/u.exec(stdin)?.[1];
          const method = args[args.indexOf("--method") + 1];
          const sent = args.includes("--method") && method !== "GET";
          return mutation ?? (sent ? `${method} ${args.at(-1)?.replace(/^repos\//u, "")}` : []);
        }),
    close: async () => {
      proxy.close();
      await server.stop(true);
      setEnv(before);
      for (const trace of [`${file}.escaped`, path.join(home, "real-gh-called")]) {
        if (existsSync(trace))
          throw new Error(`gh ran outside the fake: ${readFileSync(trace, "utf8")}`);
      }
    },
  };
}

export type FakeGitHub = Awaited<ReturnType<typeof fakeGitHub>>;

export function account(login: string) {
  return { login, token: `gho_${login}_${crypto.randomUUID().replaceAll("-", "")}` };
}
