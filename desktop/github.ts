import { useCallback, useEffect, useRef, useState } from "react";

import { errorText } from "../src/shared/errors.ts";
import type { GitHubAccounts, GitHubFailure, GitHubResult, PullRequestRef } from "../src/types.ts";
import type { PullAddress, Workspace } from "./desk.ts";

export const restoreLimit = "A deleted branch can be restored only while its repository exists.";

export function pullAddress(text: string): PullAddress | undefined {
  const match =
    /^https:\/\/github\.com\/(?<owner>[\w.-]+)\/(?<repo>[\w.-]+)\/pull\/(?<id>\d+)(?:[/?#].*)?$/iu.exec(
      text,
    );
  const { owner, repo, id } = match?.groups ?? {};
  if (!owner || !repo || !id) {
    return undefined;
  }
  return { owner, repo, number: Number(id) };
}

export function pullName(pr: PullAddress) {
  return `${pr.owner}/${pr.repo}#${pr.number}`;
}

export function actionTitle(pr: PullRequestRef, label: string) {
  return `${label} · ${pullName(pr)} as ${pr.login}`;
}
export function failureText(error: GitHubFailure, login: string) {
  switch (error.kind) {
    case "notFound": {
      return `not found or unavailable to ${login}`;
    }
    case "rateLimited": {
      return `rate limited until ${commentTime(error.until)}`;
    }
    case "signedOut": {
      return `${error.login} signed out · gh auth login`;
    }
    case "unreachable": {
      return `GitHub unreachable · ${error.text}`;
    }
    case "failed": {
      return error.text;
    }
    default: {
      throw new Error("unexpected GitHub response");
    }
  }
}

export async function readGitHub<T>(
  read: () => Promise<GitHubResult<T>>,
): Promise<GitHubResult<T>> {
  try {
    return await read();
  } catch (error) {
    return { kind: "unreachable", text: errorText(error) };
  }
}

function useAccountRead(desk: Workspace) {
  const [accounts, setAccounts] = useState<GitHubAccounts>();
  const [problem, setProblem] = useState("");
  const generation = useRef(0);
  const accept = useCallback((value: GitHubAccounts) => {
    generation.current += 1;
    setAccounts(value);
    setProblem("");
  }, []);
  const refresh = useCallback(async () => {
    generation.current += 1;
    const ticket = generation.current;
    try {
      const next = await desk.api.githubAccounts();
      if (ticket === generation.current) {
        accept(next);
      }
    } catch (error) {
      if (ticket === generation.current) {
        setProblem(errorText(error));
      }
    }
  }, [desk, accept]);
  return { accounts, problem, refresh, accept };
}

export function useAccounts(desk: Workspace, open: boolean) {
  const read = useAccountRead(desk);
  const { accept, refresh } = read;
  useEffect(() => {
    if (open) {
      queueMicrotask(() => void refresh());
      globalThis.addEventListener("focus", refresh);
    }
    const stop = desk.api.subscribe((event) => {
      if (event.type === "github") {
        accept(event.accounts);
      }
    });
    return () => {
      stop();
      globalThis.removeEventListener("focus", refresh);
    };
  }, [desk, refresh, accept, open]);
  const [busy, setBusy] = useState(false);
  const active = read.accounts?.accounts.find((a) => a.active);
  const change = async (login: string) => {
    setBusy(true);
    try {
      read.accept(await desk.api.switchGitHub(login));
    } catch (error) {
      await read.refresh();
      desk.report(error);
    }
    setBusy(false);
  };
  return { ...read, active, busy, change };
}

export function statusText(status: string) {
  return status.replace(/[A-Z]/gu, " $&").toLowerCase();
}

export function commentTime(at: string) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}
