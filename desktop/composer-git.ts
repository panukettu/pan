import { useEffect, useState } from "react";

import type { GitInfo } from "../src/client/client.ts";
import type { Composer } from "./composer-types.ts";

interface Head {
  cwd: string;
  info: GitInfo | null;
}

async function status(read: (cwd: string) => Promise<GitInfo | null>, cwd: string) {
  try {
    return await read(cwd);
  } catch {
    return null;
  }
}

/** Git status of `path`: read again on focus, after a turn, and whenever the host (re)connects. */
export function useGit(c: Composer, path: string, busy: boolean) {
  const { desk, project } = c;
  const { branch } = project;
  const { remote, connection } = desk.snapshot();
  const connected = connection === "connected";
  const [head, setHead] = useState<Head>({ cwd: "", info: null });
  useEffect(() => {
    let revision = 0;
    const update = async () => {
      if (!path || !connected) {
        return;
      }
      revision += 1;
      const request = revision;
      const read = remote ? async (cwd: string) => desk.api.gitStatus(cwd) : branch;
      const info = await status(read, path);
      if (request === revision) {
        setHead({ cwd: path, info });
      }
    };
    void update();
    globalThis.addEventListener("focus", update);
    globalThis.addEventListener("pan-shell-ended", update);
    return () => {
      revision += 1;
      globalThis.removeEventListener("focus", update);
      globalThis.removeEventListener("pan-shell-ended", update);
    };
  }, [desk, branch, remote, path, busy, connected]);
  return head.cwd === path ? head.info : null;
}
