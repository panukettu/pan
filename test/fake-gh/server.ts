import { writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";

import { tempHome } from "../fake-driver.ts";

export function git(cwd: string, ...args: string[]) {
  const cmd = ["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args];
  const run = Bun.spawnSync(cmd, { stderr: "pipe" });
  if (run.exitCode) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function certificate(home: string) {
  const key = home + "/key";
  const cert = home + "/cert";
  const names = ["-subj", "/CN=github.com", "-addext", "subjectAltName=DNS:github.com"];
  const args = ["-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert];
  const run = Bun.spawnSync(["openssl", "req", "-x509", ...args, ...names], { stderr: "pipe" });
  if (run.exitCode) throw new Error(run.stderr.toString());
  return { key: Bun.file(key), cert: Bun.file(cert) };
}

async function serveGit(home: string, request: Request) {
  const auth = request.headers.get("authorization");
  if (auth !== "Basic " + btoa("x-access-token:gho_ada")) {
    return new Response("", { status: 401, headers: { "www-authenticate": "Basic" } });
  }
  const url = new URL(request.url);
  const { stdout } = Bun.spawnSync(["git", "http-backend"], {
    stdin: Buffer.from(await request.arrayBuffer()),
    env: {
      PATH: "/usr/bin:/bin",
      GIT_PROJECT_ROOT: home,
      GIT_HTTP_EXPORT_ALL: "1",
      GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
    },
  });
  const end = stdout.indexOf("\r\n\r\n");
  const head = stdout.subarray(0, end).toString().split("\r\n");
  const headers = head.map((line) => line.split(": ") as [string, string]);
  return new Response(new Uint8Array(stdout.subarray(end + 4)), { headers });
}

async function proxyTo(port: number) {
  const proxy = createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", (head) => {
      if (!head.toString().startsWith("CONNECT github.com:443 ")) return client.destroy();
      const upstream = connect(port, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 OK\r\n\r\n");
        client.pipe(upstream).pipe(client);
      });
      upstream.on("error", () => client.destroy());
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { proxy, port: address.port };
}

async function seed(home: string) {
  const repo = home + "/acme/app.git";
  const fork = home + "/bob/app.git";
  git(home, "init", "-qb", "main", repo);
  await Bun.write(repo + "/entry.ts", "export const title = 'Draft'\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "start");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-qb", "fix");
  await Bun.write(repo + "/entry.ts", "export const title = 'Published'\n");
  git(repo, "commit", "-qam", "publish");
  const head = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/pull/7/head", head);
  git(repo, "config", "uploadpack.allowFilter", "true");
  git(home, "clone", "-q", "--bare", repo, fork);
  git(fork, "config", "http.receivepack", "true");
  await Bun.write(home + "/refs.json", JSON.stringify({ head, base }));
  return { head, base };
}

function environment(home: string) {
  const env = {
    HOME: home,
    PATH: home + ":/usr/bin:/bin:/usr/sbin:/sbin",
    GIT_CONFIG_GLOBAL: home + "/gitconfig",
    GIT_CONFIG_NOSYSTEM: "1",
    GH_TOKEN: "gho_inherited",
    GITHUB_TOKEN: "gho_other",
    HTTPS_PROXY: "http://127.0.0.1:9",
  };
  const before = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  return () => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function fakeGitHub() {
  const home = tempHome();
  const gh = `exec "${process.execPath}" "${import.meta.dir}/cli.ts" "$@"`;
  writeFileSync(home + "/gh", `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: certificate(home),
    fetch: (request) => serveGit(home, request),
  });
  const { proxy, port } = await proxyTo(server.port!);
  const config = `[http]\n proxy = http://127.0.0.1:${port}\n sslCAInfo = ${home}/cert\n`;
  await Bun.write(home + "/gitconfig", config);
  const restore = environment(home);
  const refs = await seed(home);
  const log = Bun.file(home + "/writes");
  await Bun.write(log, "");
  return {
    ...refs,
    home,
    writes: async () =>
      (await log.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    close: async () => {
      restore();
      proxy.close();
      await server.stop(true);
    },
  };
}

export type FakeGitHub = Awaited<ReturnType<typeof fakeGitHub>>;
