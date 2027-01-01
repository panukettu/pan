import type { GitHubAccount, GitHubFailure } from "../src/types.ts";
import { closeMenu, menuKeys, positionMenu } from "./focus.ts";
import { failureText, type useAccounts } from "./github.ts";
import { Icon } from "./icons.tsx";
import { usePullActivity } from "./pull-news.ts";

type Accounts = ReturnType<typeof useAccounts>;

function accountLabel({ state, login, active }: GitHubAccount) {
  const name = <bdi>{login}</bdi>;
  if (state === "signedOut") {
    return <>{name} · signed out</>;
  }
  if (state === "unreachable") {
    return <>{name} · unreachable</>;
  }
  return active ? <>{name} · active</> : <>switch to {name}</>;
}

export function AccountSwitch() {
  const { accounts, active, change, busy } = usePullActivity().accounts;
  if (!accounts?.installed) {
    return null;
  }
  const name = active?.login ?? "signed out";
  return (
    <>
      <Login name={name} />
      <div popover="auto" id="pull-accounts" className="tool-panel" onToggle={positionMenu}>
        <p>Switches gh for terminals and agents on this host.</p>
        {accounts.envToken && <p>Processes inheriting GH_TOKEN or GITHUB_TOKEN keep using it.</p>}
        {accounts.accounts.map((a) => (
          <button
            type="button"
            key={a.login}
            onKeyDown={menuKeys}
            disabled={busy || a.active || a.state !== "ready"}
            onClick={(event) => {
              closeMenu(event.currentTarget.parentElement);
              void change(a.login);
            }}
          >
            {accountLabel(a)}
          </button>
        ))}
        {accounts.accounts.some((a) => a.state === "signedOut") && <code>gh auth login</code>}
      </div>
    </>
  );
}

export function AccountStatus({ accounts, problem, active, refresh }: Accounts) {
  if (problem) {
    return (
      <p role="alert">
        {problem}{" "}
        <button type="button" onClick={() => void refresh()}>
          try again
        </button>
      </p>
    );
  }
  if (!accounts) {
    return <p>loading GitHub accounts…</p>;
  }
  if (!accounts.installed) {
    return <p>gh is not installed on this host</p>;
  }
  if (active?.state === "unreachable") {
    return (
      <p role="alert">
        GitHub unreachable · <bdi>{active.login}</bdi>{" "}
        <button type="button" onClick={() => void refresh()}>
          try again
        </button>
      </p>
    );
  }
  return (
    <p role="alert">
      signed out · <code>gh auth login</code>{" "}
      <button type="button" onClick={() => void refresh()}>
        try again
      </button>
    </p>
  );
}

interface FailureProps {
  error: GitHubFailure;
  login: string;
  refresh: () => void;
}

export function ReadFailure({ error, login, refresh }: FailureProps) {
  return (
    <p role="alert">
      {failureText(error, login)}
      {error.kind === "notFound" && (
        <button type="button" popoverTarget="pull-accounts">
          switch account
        </button>
      )}
      {error.kind !== "notFound" && (
        <button type="button" onClick={refresh}>
          try again
        </button>
      )}
    </p>
  );
}

function Login({ name }: { name: string }) {
  return (
    <button
      type="button"
      className="pull-login"
      title={`GitHub account · ${name}`}
      aria-label={`GitHub account · ${name}`}
      popoverTarget="pull-accounts"
    >
      <bdi className="trim">{name}</bdi>
      <Icon name="down" size={14} />
    </button>
  );
}
