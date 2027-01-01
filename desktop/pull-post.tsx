import { useState, type MouseEvent } from "react";

import type { PullRequestComment, Reaction, PullRequestThread } from "../src/types.ts";
import { actionTitle, commentTime } from "./github.ts";
import { Icon, IconButton } from "./icons.tsx";
import { usePR } from "./pull-session.ts";
import { Markdown } from "./thread-markdown.tsx";
interface PostProps {
  comment: PullRequestComment;
  label?: string;
}
export function Post({ comment, label }: PostProps) {
  return (
    <article className="pull-post" data-pending={comment.pending}>
      <div className="pull-author">
        <strong>
          <bdi>{comment.author}</bdi>
        </strong>
        {label && <span>{label}</span>}
        {comment.pending && <b>pending review</b>}
        <time dateTime={comment.at}>{commentTime(comment.at)}</time>
        {comment.edited && " · edited"}
      </div>
      <Markdown text={comment.body} />
      <PostTools comment={comment} />
    </article>
  );
}

const icons = {
  THUMBS_UP: "thumb",
  THUMBS_DOWN: "thumb",
  LAUGH: "laugh",
  HOORAY: "party",
  CONFUSED: "confused",
  HEART: "heart",
  ROCKET: "rocket",
  EYES: "eyes",
} as const;
const reactions = Object.keys(icons).filter((key): key is Reaction => Object.hasOwn(icons, key));
function Counts({ comment }: PostProps) {
  const { session } = usePR();
  const { ref, canReact } = comment;
  const react = (reaction: Reaction, on: boolean) =>
    void session.write({ kind: "react", comment: ref, reaction, on });
  return (
    <>
      {" "}
      {comment.reactions.map(({ reaction, mine, count }) => (
        <button
          type="button"
          title={actionTitle(session.pr, `${mine ? "remove" : "add"} ${reaction}`)}
          aria-label={`${mine ? "remove" : "add"} ${reaction}`}
          aria-pressed={mine}
          key={reaction}
          disabled={!canReact || session.locked}
          onClick={() => react(reaction, !mine)}
        >
          <span className={reaction === "THUMBS_DOWN" ? "down-thumb" : undefined}>
            <Icon name={icons[reaction]} size={14} />
          </span>
          {count}
        </button>
      ))}
    </>
  );
}
function Reactions({ comment }: PostProps) {
  const { session } = usePR();
  const { ref, canReact } = comment;
  const react = (reaction: Reaction, on: boolean) =>
    void session.write({ kind: "react", comment: ref, reaction, on });
  return (
    <>
      <Counts comment={comment} />
      {canReact && (
        <label className="pull-react" title={actionTitle(session.pr, "react")}>
          <Icon name="smile" size={16} />
          <select
            value=""
            disabled={session.locked}
            aria-label="react"
            onChange={(event) => {
              const choice = reactions.find((key) => key === event.target.value);
              if (choice) {
                react(choice, true);
              }
            }}
          >
            <option value="" disabled>
              react
            </option>
            <Choices comment={comment} />
          </select>
        </label>
      )}
    </>
  );
}

function PostTools({ comment }: PostProps) {
  const { session } = usePR();

  const { ref, body } = comment;
  const edit = (event: MouseEvent<HTMLButtonElement>) =>
    session.open(event.currentTarget, { kind: "edit", comment: ref, body }, `edit · ${ref.type}`);
  return (
    <div className="pull-actions">
      <Reactions comment={comment} />
      {comment.canEdit && <IconButton label="edit" icon="edit" onClick={edit} />}
      {comment.canDelete && <Delete comment={comment} />}
    </div>
  );
}

interface ThreadProps {
  thread: PullRequestThread;
}
function ThreadTools({ thread }: ThreadProps) {
  const { session } = usePR();
  const { id, resolved } = thread;
  return (
    <div className="pull-actions">
      {thread.canReply && (
        <IconButton
          icon="reply"
          label="reply"
          onClick={(event) =>
            session.open(
              event.currentTarget,
              { kind: "comment", on: { thread: id }, body: "", pending: false },
              thread.path,
            )
          }
        />
      )}
      {thread.canResolve && (
        <IconButton
          label={resolved ? "reopen" : "resolve"}
          title={actionTitle(session.pr, resolved ? "reopen thread" : "resolve thread")}
          icon={resolved ? "refresh" : "passing"}
          disabled={session.locked}
          onClick={() => void session.write({ kind: "resolve", thread: id, resolved: !resolved })}
        />
      )}
    </div>
  );
}

function ThreadTitle({ thread }: ThreadProps) {
  const { path, anchor, outdated } = thread;
  const name = <bdi>{path}</bdi>;
  if (outdated) {
    return <>outdated · {name}</>;
  }
  if (!anchor) {
    return <>file · {name}</>;
  }
  const { side, startLine, line } = anchor;
  const range = startLine === line ? line : `${startLine}-${line}`;
  return (
    <>
      {name} · {side} {range}
    </>
  );
}
export function Thread({ thread }: ThreadProps) {
  const [expanded, setExpanded] = useState(!thread.resolved);
  return (
    <section className="pull-thread">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {thread.resolved && "resolved · "}
        <ThreadTitle thread={thread} />
      </button>
      {expanded && (
        <>
          {thread.outdated && thread.diffHunk && <pre>{thread.diffHunk}</pre>}
          {thread.comments.map((comment) => (
            <Post key={comment.ref.id} comment={comment} />
          ))}
          <ThreadTools thread={thread} />
        </>
      )}
    </section>
  );
}

function Choices({ comment }: PostProps) {
  return reactions
    .filter((key) => !comment.reactions.some((r) => r.mine && r.reaction === key))
    .map((key) => (
      <option key={key} value={key}>
        {key.toLowerCase().replaceAll("_", " ")}
      </option>
    ));
}
function Delete({ comment }: PostProps) {
  const { session } = usePR();
  const [confirm, setConfirm] = useState(false);
  const { ref } = comment;
  return (
    <>
      <button
        type="button"
        disabled={session.locked}
        aria-label={confirm ? undefined : "delete"}
        title={actionTitle(session.pr, confirm ? "confirm delete" : "delete")}
        onClick={() => {
          if (confirm) {
            void session.write({ kind: "delete", comment: ref });
          }
          setConfirm(!confirm);
        }}
      >
        {confirm ? (
          <span data-confirming>
            confirm delete as <bdi>{session.pr.login}</bdi>
          </span>
        ) : (
          <Icon name="trash" size={16} />
        )}
      </button>
      {confirm && (
        <button type="button" onClick={() => setConfirm(false)}>
          cancel
        </button>
      )}
    </>
  );
}
