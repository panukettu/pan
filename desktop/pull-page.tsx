import { useLayoutEffect, useRef, useContext, useMemo, useState, type ReactNode } from "react";

import { isLogin } from "../src/shared/pull-request-news.ts";
import type { PullRequest, PullRequestEvent, BranchCommit } from "../src/types.ts";
import {
  pullKey,
  type Workspace,
  type ReviewTarget,
  type PullTab,
  type PullPlace,
} from "./desk.ts";
import { AccountSwitch } from "./github-accounts.tsx";
import { commentTime, pullName, statusText } from "./github.ts";
import { IconButton, Icon } from "./icons.tsx";
import { Checks } from "./pull-checks.tsx";
import { PullStatus } from "./pull-dots.tsx";
import { DraftsMenu, DraftBar, Feedback, NewConversation } from "./pull-editor.tsx";
import { Manage } from "./pull-manage.tsx";
import { Merge } from "./pull-merge.tsx";
import { useSeenPage } from "./pull-news.ts";
import { Post } from "./pull-post.tsx";
import { ReviewButton } from "./pull-review.tsx";
import { PullContext, usePR } from "./pull-session.ts";
import { SincePicker } from "./pull-since-picker.tsx";
import { SinceContext, useComparison, useSince } from "./pull-since.ts";
import { Work } from "./pull-work.tsx";
import { chosenFiles, useFiles } from "./review-data.ts";
import { PullTree } from "./review-tree.tsx";
import { ReviewView } from "./review.tsx";
import { GitHubText, useLink } from "./thread-links.ts";

interface Props {
  desk: Workspace;
  pull: PullRequest;
  append: (text: string, clear: () => void) => void;
  refresh: () => void;
}
interface ExternalProps {
  url: string | null;
  children: ReactNode;
}
function External({ url, children }: ExternalProps) {
  const { click, title } = useLink(url ?? "");
  if (!click) {
    return <span>{children}</span>;
  }
  return (
    <button type="button" className="link" title={title} onClick={click}>
      {children}
    </button>
  );
}

interface CommitProps {
  commit: BranchCommit;
  open: (id: string) => void;
}
function Commit({ commit, open }: CommitProps) {
  return (
    <button className="pull-commit" type="button" onClick={() => open(commit.id)}>
      <Icon name="commit" size={16} />
      <bdi>{commit.subject}</bdi>
      <code>{commit.id.slice(0, 8)}</code>
    </button>
  );
}
interface EventProps extends Pick<CommitProps, "open"> {
  event: PullRequestEvent;
}
function EventText({ text }: Pick<Extract<PullRequestEvent, { kind: "other" }>, "text">) {
  const prefix = "changed the base from ";
  if (text.startsWith(prefix)) {
    const [before, after] = text.slice(prefix.length).split(" to ");
    return (
      <>
        {prefix}
        <bdi>{before}</bdi> to <bdi>{after}</bdi>
      </>
    );
  }
  return <bdi>{text}</bdi>;
}
function Activity({ event, open }: EventProps) {
  switch (event.kind) {
    case "comment": {
      return <Post comment={event.comment} />;
    }
    case "review": {
      return (
        <Post
          comment={event.comment}
          label={[statusText(event.state), event.head?.slice(0, 8)].filter(Boolean).join(" · ")}
        />
      );
    }
    case "commit": {
      return <Commit commit={event.commit} open={open} />;
    }
    case "other": {
      return (
        <div className="pull-event">
          <span>
            <strong>
              <bdi>{event.by}</bdi>
            </strong>{" "}
            <EventText text={event.text} />
          </span>
          <time dateTime={event.at}>{commentTime(event.at)}</time>
        </div>
      );
    }
    default: {
      throw new Error("unknown event");
    }
  }
}
interface ContentProps extends Pick<Props, "pull">, Pick<CommitProps, "open"> {}
function Conversation({ pull, open }: ContentProps) {
  return (
    <div className="pull-reading">
      <Post comment={pull.description} />
      {pull.issues.map((issue) => (
        <div className="pull-event" key={issue.url}>
          <External url={issue.url}>
            <bdi>
              {issue.repo}#{issue.number}
            </bdi>{" "}
            · <bdi>{issue.title}</bdi> · {issue.open ? "open" : "closed"}
          </External>
        </div>
      ))}
      {pull.timeline.map((event, index) => (
        <Activity key={index} event={event} open={open} />
      ))}
      <NewConversation />
    </div>
  );
}
function agentRequest(event: ReviewTarget | undefined, login: string) {
  const source = event?.source;
  if (!event || source?.kind !== "pr" || !isLogin(source.pr.login, login)) {
    return undefined;
  }
  return {
    since: "since" in source ? source.since : undefined,
    commit: "commit" in source ? source.commit : undefined,
    files: event.files,
    notes: event.notes,
  };
}
function initialRange(request: ReturnType<typeof agentRequest>) {
  return {
    commit: request?.commit,
    filtered: Boolean(request?.files.length || request?.since),
    start: request?.since,
  };
}
function usePlace(desk: Workspace, pull: PullRequest) {
  const { place } = usePR().session;
  const opened = useRef(false);
  useLayoutEffect(() => {
    desk.places.set(pullKey(pull.pr), place);
    desk.rememberPull(pull, !opened.current);
    opened.current = true;
  }, [place, desk, pull]);
  return place;
}
function useRange(
  place: PullPlace,
  request: ReturnType<typeof agentRequest>,
  { commits }: PullRequest,
) {
  const [range, setRange] = useState(() =>
    request
      ? initialRange(request)
      : { commit: place.commit, filtered: Boolean(place.filtered), start: place.start },
  );
  if (range.commit && !commits.some((c) => c.id === range.commit)) {
    setRange(initialRange(undefined));
  }
  return [range, setRange] as const;
}
function rememberRange(place: PullPlace, next: PullPlace, path: string) {
  if (
    path ||
    place.commit !== next.commit ||
    place.since !== next.since ||
    place.start !== next.start ||
    place.request !== next.request ||
    place.filtered !== next.filtered
  ) {
    place.diff = 0;
  }
  Object.assign(place, next);
}
function initialTab(place: PullPlace, request: ReturnType<typeof agentRequest>): PullTab {
  return request ? "files changed" : (place.tab ?? "conversation");
}
interface NavigationProps {
  since: ReturnType<typeof useSince>;
  setRange: ReturnType<typeof useRange>[1];
  setTab: (tab: PullTab) => void;
}
function navigation({ since, setRange, setTab }: NavigationProps) {
  return {
    open: (id?: string, path?: string) => {
      since.select("", path);
      setRange({ commit: id, filtered: false, start: undefined });
      setTab("files changed");
    },
    visit: (path: string) => {
      since.select(since.id, path);
      setTab("files changed");
    },
  };
}
function usePage({ desk, pull }: Props) {
  const place = usePlace(desk, pull);
  const event = desk.snapshot().pulls?.request;
  const request = agentRequest(event, pull.pr.login);
  const [tab, setTab] = useState(() => initialTab(place, request));
  const [range, setRange] = useRange(place, request, pull);
  const { commit, filtered, start } = range;
  const since = useSince(pull, request ? "" : place.since);
  useLayoutEffect(() => {
    rememberRange(
      place,
      { ...range, tab, since: since.id, request: event ?? place.request },
      since.path,
    );
  }, [place, tab, range, since.id, since.path, event]);
  const moves = navigation({ since, setRange, setTab });
  const from = start ?? since.selected?.head;
  const target = useTarget(desk, commit, filtered, from);
  return {
    place,
    tab,
    setTab,
    ...moves,
    commit,
    filtered,
    since,
    from,
    target,
    reviewing: !(tab === "files changed" && commit),
  };
}
type Page = ReturnType<typeof usePage>;
interface PageProps extends Page, Props {
  tools: HTMLDivElement | null;
  setTools: React.Ref<HTMLDivElement>;
}
function Footer({ pull, reviewing }: Pick<PageProps, "pull" | "reviewing">) {
  const { headBranch, baseBranch, head } = pull;
  return (
    <footer className="pull-footer">
      <small className="pull-branches" title={`${headBranch} → ${baseBranch} · ${head}`}>
        <Icon name="branch" size={14} />
        <bdi className="trim">{headBranch}</bdi>
        <Icon name="forward" size={14} />
        <bdi className="trim">{baseBranch}</bdi>
        <code>{head.slice(0, 8)}</code>
      </small>
      <div className="pull-options">
        <AccountSwitch />
        {reviewing && <ReviewButton />}
      </div>
    </footer>
  );
}
function Refresh({ refresh }: Pick<Props, "refresh">) {
  const { moved, writing } = usePR();
  const reload = moved ? `${moved} changed · reload` : "refresh";
  return (
    <IconButton
      icon="refresh"
      label={reload}
      disabled={writing}
      className={moved ? "review-stale" : undefined}
      onClick={refresh}
    >
      {moved && reload}
    </IconButton>
  );
}
function Options({ pull, refresh, tab, setTab, reviewing }: PageProps) {
  return (
    <div className="pull-options">
      <PullStatus value={pull.decision} />
      {reviewing && <DraftsMenu />}
      <Refresh refresh={refresh} />
      <IconButton
        icon="edit"
        label="manage"
        aria-pressed={tab === "manage"}
        onClick={() => setTab("manage")}
      />
      <IconButton
        icon="work"
        label="work"
        title="work on this pull request"
        aria-pressed={tab === "work"}
        onClick={() => setTab("work")}
      />
      <IconButton
        icon="merged"
        label="merge"
        title={`merge · ${pull.merge}`}
        aria-pressed={tab === "merge"}
        onClick={() => setTab("merge")}
      />
    </div>
  );
}
function sections(pull: PullRequest) {
  return [
    [
      "conversation",
      "conversation",
      pull.timeline.filter((e) => e.kind === "comment" || e.kind === "review").length,
    ],
    ["commits", "commit", pull.commits.length],
    ["checks", pull.checks ?? "shield", pull.checkList.length],
    [
      "files changed",
      "review",
      <span className="pull-lines" key="lines">
        <span>+{pull.additions}</span> <span>−{pull.deletions}</span>
      </span>,
    ],
  ] as const;
}
function Header(props: PageProps) {
  const { pull, tab } = props;
  return (
    <>
      <div className="pull-summary">
        <div className="pull-info">
          <bdi className="pull-repo trim" title={pullName(pull.pr)}>
            {pullName(pull.pr)}
          </bdi>
          <span className="pull-by trim" title={pull.author}>
            by <bdi>{pull.author}</bdi>
          </span>
        </div>
        <Options {...props} />
      </div>
      <Sections {...props} />
      {tab === "files changed" && (
        <div className="pull-comparison">
          <Comparison {...props} />
          <div className="pull-tools" ref={props.setTools} />
        </div>
      )}
    </>
  );
}
function Sections({ pull, tab, setTab }: PageProps) {
  return (
    <div className="pull-tabs pull-sections">
      {sections(pull).map(([name, icon, count]) => (
        <IconButton
          icon={icon}
          className={name === "checks" ? (pull.checks ?? undefined) : undefined}
          title={name === "checks" && pull.checks ? `checks · ${pull.checks}` : name}
          label={name}
          key={name}
          aria-pressed={tab === name}
          onClick={() => setTab(name)}
        >
          <span className="tab-label trim">{name === "files changed" ? "files" : name}</span>
          {typeof count === "number" ? <span className="pull-count">{count}</span> : count}
        </IconButton>
      ))}
    </div>
  );
}
function useTarget(
  desk: Workspace,
  commit: string | undefined,
  filtered: boolean,
  since?: string | null,
) {
  const { session, revision } = usePR();
  const { pr } = session;
  const event = desk.snapshot().pulls?.request ?? session.place.request;
  return useMemo<ReviewTarget>(() => {
    const request = agentRequest(event, pr.login);
    const notes =
      request && request.commit === commit && request.since === since ? request.notes : [];
    const files = filtered && request ? request.files : [];
    if (since) {
      return { id: `since-${since}@${revision}`, source: { kind: "pr", pr, since }, notes, files };
    }
    return {
      id: `${commit ?? "all"}@${revision}`,
      source: { kind: "pr", pr, commit },
      notes,
      files,
    };
  }, [pr, commit, filtered, event, since, revision]);
}
function Comparison({ commit, filtered, open, pull, since, from }: PageProps) {
  if (!commit && !filtered) {
    return <SincePicker {...since} />;
  }
  const label = from ? `since ${from.slice(0, 10)}` : commit?.slice(0, 8);
  const title = pull.commits.find((c) => c.id === commit)?.subject ?? label;
  return (
    <div className="pull-range">
      <bdi className="trim" title={title}>
        {label}
      </bdi>
      <IconButton icon="close" label="all changes" onClick={() => open()} />
    </div>
  );
}
function Diff(page: PageProps) {
  const { desk, append, commit, filtered, from, target } = page;
  const context = useContext(PullContext);
  return (
    <>
      {from === null ? (
        <p role="alert">This review’s commit is no longer available.</p>
      ) : (
        <PullContext value={commit ? null : context}>
          <ReviewView
            key={JSON.stringify([target.id, filtered])}
            target={target}
            tools={page.tools}
            initialPath={page.since.path}
            place={page.place}
            desk={desk}
            append={append}
          />
        </PullContext>
      )}
    </>
  );
}

function restoreConversation(place: PullPlace, el: HTMLDivElement) {
  el.scrollTop = place.conversation ?? 0;
  return () => {
    place.conversation = el.scrollTop;
  };
}
function conversationRef({ tab, place }: PageProps) {
  if (tab !== "conversation") {
    return undefined;
  }
  return (el: HTMLDivElement | null) => (el ? restoreConversation(place, el) : undefined);
}
type FilesProps = Pick<PageProps, "desk" | "target" | "visit">;
function AllFiles({ target, visit }: FilesProps) {
  const { discussion } = usePR();
  const files = useMemo(
    () => chosenFiles(discussion?.files ?? [], target.files),
    [discussion, target],
  );
  return <PullTree files={files} active="" jump={visit} />;
}
function RangeFiles({ desk, target, visit }: FilesProps) {
  return <PullTree files={useFiles(desk, target)} active="" jump={visit} />;
}
function ChangedFiles({ commit, from, ...props }: FilesProps & Pick<Page, "commit" | "from">) {
  const context = useContext(PullContext);
  if (from === null) {
    return null;
  }
  if (!commit && !from) {
    return <AllFiles {...props} />;
  }
  return (
    <PullContext value={commit ? null : context}>
      <RangeFiles key={commit ?? from} {...props} />
    </PullContext>
  );
}

function Content(props: PageProps) {
  const { pull, open, tab } = props;
  if (tab === "files changed") {
    return <Diff {...props} />;
  }
  return (
    <div key={tab} className="pull-scroll" ref={conversationRef(props)}>
      {tab === "conversation" && <Conversation pull={pull} open={open} />}
      {tab === "manage" && <Manage />}
      {tab === "work" && <Work />}
      {tab === "merge" && <Merge />}
      {tab === "checks" && <Checks append={props.append} />}
      {tab === "commits" && (
        <div className="pull-reading pull-commits">
          {pull.commits.map((commit) => (
            <Commit key={commit.id} commit={commit} open={open} />
          ))}
        </div>
      )}
    </div>
  );
}
export function PullPage(props: Props) {
  useSeenPage();
  const [tools, setTools] = useState<HTMLDivElement | null>(null);
  const page = { ...usePage(props), tools, setTools };
  const comparison = useComparison(page.tab === "files changed" && page.from !== undefined);
  return (
    <GitHubText value>
      <SinceContext
        value={comparison && { ...comparison, openFile: (path) => page.open(undefined, path) }}
      >
        <Header {...props} {...page} />
        <Feedback />
        {page.reviewing && <DraftBar />}
        {page.tab !== "files changed" && <ChangedFiles {...page} desk={props.desk} />}
        <Content {...props} {...page} />
        <Footer pull={props.pull} reviewing={page.reviewing} />
      </SinceContext>
    </GitHubText>
  );
}
