import { useEffect, useLayoutEffect, useRef, useEffectEvent, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import { isLogin } from "../src/shared/pull-request-news.ts";
import type {
  GitHubFailure,
  PullRequestQuery,
  PullRequestSummary,
  PullRequestList,
} from "../src/types.ts";
import { addressKey, type Workspace, type PullAddress } from "./desk.ts";
import { AccountSwitch, AccountStatus, ReadFailure } from "./github-accounts.tsx";
import { type useAccounts, pullAddress, pullName, readGitHub } from "./github.ts";
import { Icon, IconButton } from "./icons.tsx";
import { PullDots, PullStatus } from "./pull-dots.tsx";
import { usePullLayout } from "./pull-layout.ts";
import { usePullActivity } from "./pull-news.ts";
import { PullPage } from "./pull-page.tsx";
import { PullContext, TouchContext, useSession } from "./pull-session.ts";
import { Plan } from "./push-plan.tsx";
import { listKeys } from "./sidebar-ops.ts";
interface PullProps {
  append: (text: string, clear: () => void) => void;
  desk: Workspace;
  address?: PullAddress;
}
interface BrowserProps extends PullProps {
  blocked: boolean;
  accept: ReturnType<typeof useAccounts>["accept"];
  login: string;
}
interface ListProps {
  desk: Workspace;
  query: PullRequestQuery;
}
interface PageState {
  list?: PullRequestList;
  pages: number;
  busy: boolean;
  error?: GitHubFailure;
  append?: boolean;
}
function appendPage(next: PullRequestList, list?: PullRequestList) {
  return { ...next, items: [...(list?.items ?? []), ...next.items] };
}
async function load(
  { desk, query }: ListProps,
  previous: PageState,
  append: boolean,
): Promise<PageState> {
  let list = append ? previous.list : undefined;
  let pages = append ? previous.pages : 0;
  do {
    const after = list?.next ?? undefined;
    const result = await readGitHub(async () => desk.api.pullRequests({ ...query, after }));
    if (result.kind !== "ok") {
      return { ...previous, error: result, busy: false, append };
    }
    list = appendPage(result.value, list);
    pages += 1;
  } while (list.next && pages < previous.pages);
  return { list, pages, busy: false };
}

function useList({ desk, query }: ListProps) {
  const [state, setState] = useState<PageState>({ busy: true, pages: 0 });
  const latest = useRef(0);
  const request = async (append = false) => {
    latest.current += 1;
    const ticket = latest.current;
    setState((current) => ({ ...current, busy: true, error: undefined }));
    const next = await load({ desk, query }, state, append);
    if (ticket === latest.current) {
      setState(next);
    }
  };
  const focus = useEffectEvent(() => {
    if (!desk.snapshot().pulls?.address && !state.busy) {
      void request(state.append);
    }
  });
  const start = useEffectEvent(() => {
    void request();
  });
  useEffect(() => {
    queueMicrotask(start);
    globalThis.addEventListener("focus", focus);
    return () => {
      latest.current += 1;
      globalThis.removeEventListener("focus", focus);
    };
  }, [desk, query]);
  return { ...state, more: async () => request(state.append ?? true) };
}

interface RowProps {
  desk: Workspace;
  item: PullRequestSummary;
}
function Row({ desk, item }: RowProps) {
  const { pr, title, author, updatedAt, state, checks, decision, additions, deletions } = item;
  return (
    <button
      type="button"
      aria-label={item.title}
      className="pull-row"
      data-pull={addressKey(pr)}
      onKeyDown={listKeys}
      onClick={() => desk.openPulls(pr)}
    >
      <span>
        <strong>
          <PullStatus value={state} />
          <PullDots pr={pr} />
          <bdi>{title}</bdi>
        </strong>
        <small>
          <bdi>{pullName(pr)}</bdi> · <bdi>{author}</bdi> ·{" "}
          {new Date(updatedAt).toLocaleDateString()}
        </small>
      </span>
      <span>
        <span className="row-status">
          <PullStatus value={decision} />
          <PullStatus value={checks} />
        </span>
        <small>
          +{additions} −{deletions}
        </small>
      </span>
    </button>
  );
}

function canLoadMore(list: PullRequestList | undefined, busy: boolean, error?: GitHubFailure) {
  return Boolean(list?.next) && !busy && !error;
}
function Results({ desk, query }: ListProps) {
  const { list, busy, error, more } = useList({ desk, query });
  const canLoad = canLoadMore(list, busy, error);
  return (
    <div className="pull-scroll">
      {list?.items.map((item) => (
        <Row key={addressKey(item.pr)} desk={desk} item={item} />
      ))}
      {list?.total === 0 && <p>no pull requests</p>}
      {busy && <p role="status">{list ? "loading more…" : "loading pull requests…"}</p>}
      {error && <ReadFailure error={error} login={query.login} refresh={() => void more()} />}
      {canLoad && (
        <button type="button" className="pull-more" onClick={() => void more()}>
          load more
        </button>
      )}
    </div>
  );
}

const lists = [
  ["reviewRequested", "review requested", "ask", "requested"],
  ["assigned", "assigned", "person", "assigned"],
  ["created", "created by me", "edit", "created"],
] as const;
function useFilters({ desk, login }: Pick<BrowserProps, "desk" | "login">) {
  const [query, setQuery] = useState<PullRequestQuery>({ login, list: "reviewRequested" });
  const [text, setText] = useState("");
  const submit = () => {
    const address = pullAddress(text.trim());
    if (address) {
      desk.openPulls(address);
    } else if (text.trim()) {
      setQuery({ login, search: text.trim() });
    }
  };
  return {
    query,
    setQuery,
    text,
    setText,
    submit,
    login,
    visible: !desk.snapshot().pulls?.address,
  };
}
interface PushTool {
  publish?: () => void;
}
function List(props: Pick<BrowserProps, "desk" | "login"> & PushTool) {
  const filters = useFilters(props);
  return (
    <>
      <Filters {...filters} publish={props.publish} />
      <Results key={JSON.stringify(filters.query)} desk={props.desk} query={filters.query} />
    </>
  );
}
function Filters(props: ReturnType<typeof useFilters> & PushTool) {
  const { query, setQuery, text, setText, submit, login, publish } = props;
  return (
    <form
      className="pull-filters"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {props.visible && <AccountSwitch />}
      {lists.map(([id, label, icon, textLabel]) => (
        <IconButton
          icon={icon}
          label={label}
          key={id}
          aria-pressed={"list" in query && query.list === id}
          onClick={() => {
            setText("");
            setQuery({ login, list: id });
          }}
        >
          {textLabel}
        </IconButton>
      ))}
      <input
        aria-label="search or open pull request"
        placeholder="Search or open by URL"
        onKeyDown={listKeys}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      {publish && <IconButton icon="push" label="push session branch" onClick={publish} />}
    </form>
  );
}

function Detail({ desk, address, login, append, accept, blocked }: Required<BrowserProps>) {
  const { heading } = usePullLayout();
  const pr = useMemo(() => ({ ...address, login }), [address, login]);
  const state = useSession(desk, pr, accept, blocked);
  const { failure, pull, session } = state;
  if (!pull) {
    return (
      <>
        <AccountSwitch />
        {failure ? (
          <ReadFailure error={failure} login={login} refresh={session.reload} />
        ) : (
          <p>loading pull request…</p>
        )}
      </>
    );
  }
  return (
    <PullContext value={state}>
      {heading &&
        createPortal(
          <>
            <PullStatus value={pull.state} />
            <h1 title={pull.title}>
              <bdi>{pull.title}</bdi>
            </h1>
          </>,
          heading,
        )}
      <TouchContext value={session.touch}>
        <PullPage pull={pull} desk={desk} append={append} refresh={session.reload} />
      </TouchContext>
    </PullContext>
  );
}

function Publish({ desk, login, accept }: Pick<BrowserProps, "desk" | "login" | "accept">) {
  const { selected, pulls } = desk.snapshot();
  const [planned, setPlanned] = useState<typeof pulls>(null);
  if (!selected) {
    return <List desk={desk} login={login} />;
  }
  if (planned === pulls) {
    return (
      <Plan
        key={selected}
        {...{ desk, login, accept }}
        sessionId={selected}
        open={desk.openPulls}
        back={() => setPlanned(null)}
      />
    );
  }
  return <List desk={desk} login={login} publish={() => setPlanned(pulls)} />;
}
function AccountNotice({ address, login }: Pick<BrowserProps, "address" | "login">) {
  return (
    <p role="alert">
      {address ? "This pull request" : "This notification"} belongs to <bdi>{login}</bdi>.
    </p>
  );
}
function Browser({ desk, address, login, append, accept, blocked }: BrowserProps) {
  const recipient = desk.snapshot().pulls?.alertLogin;
  if (recipient && !isLogin(recipient, login)) {
    return (
      <>
        <AccountSwitch />
        <AccountNotice address={address} login={recipient} />
      </>
    );
  }
  return (
    <>
      <div className="pull-list" hidden={Boolean(address)}>
        <Publish desk={desk} login={login} accept={accept} />
      </div>
      {address && (
        <Detail
          blocked={blocked}
          accept={accept}
          append={append}
          key={desk.snapshot().pulls?.request?.id ?? addressKey(address)}
          desk={desk}
          address={address}
          login={login}
        />
      )}
    </>
  );
}

function usePullFocus(address?: PullAddress) {
  const back = useRef<HTMLButtonElement>(null);
  const previous = useRef<PullAddress | undefined>(undefined);
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = address;
    if (address) {
      if (!document.querySelector(".opened-pull:focus-within")) {
        back.current?.focus();
      }
    } else if (last) {
      const row = [...document.querySelectorAll<HTMLButtonElement>(".pull-row")].find(
        (el) => el.dataset["pull"] === addressKey(last),
      );
      const search = document.querySelector<HTMLInputElement>(".pull-filters input");
      const retry = document.querySelector<HTMLButtonElement>(".pull-view > p button");
      (row ?? search ?? retry)?.focus();
    }
  }, [address]);
  return back;
}
export function PullBar({ address, desk }: Pick<PullProps, "desk" | "address">) {
  const { setHeading } = usePullLayout();
  const back = usePullFocus(address);
  return (
    <div className="pull-bar">
      {address && (
        <IconButton
          icon="back"
          ref={back}
          label="back to pull requests"
          onClick={() => desk.openPulls()}
        />
      )}
      {address ? (
        <div ref={setHeading} className="pull-title" />
      ) : (
        <div className="pull-title">
          <Icon name="pulls" />
          <h1>pull requests</h1>
        </div>
      )}
      <IconButton icon="close" label="close pull requests" onClick={() => desk.closeReview()} />
    </div>
  );
}
function useRecoveredFocus(blocked: boolean) {
  const previous = useRef(false);
  useLayoutEffect(() => {
    const recovered = previous.current && !blocked;
    previous.current = blocked;
    if (recovered && document.activeElement === document.body) {
      const editor = document.querySelector<HTMLElement>(".pull-editor textarea");
      const control = document.querySelector<HTMLElement>(
        ".pull-bar [aria-label='back to pull requests'],.pull-filters input",
      );
      (editor ?? control)?.focus();
    }
  }, [blocked]);
}
export function PullRequests({ desk, address, append }: PullProps) {
  const { accounts } = usePullActivity();
  const { active, problem } = accounts;
  const blocked = Boolean(problem) || active?.state !== "ready";
  useRecoveredFocus(blocked);

  const browse = active && (address || !blocked);
  return (
    <section className="pull-view" aria-label="pull requests">
      {!browse && <AccountSwitch />}
      {blocked && <AccountStatus {...accounts} />}
      {browse && (
        <Browser
          blocked={blocked}
          accept={accounts.accept}
          append={append}
          key={active.login}
          desk={desk}
          address={address}
          login={active.login}
        />
      )}
    </section>
  );
}
