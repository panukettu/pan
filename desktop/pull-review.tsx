import { useState, type MouseEvent } from "react";

import type { PendingReview, PullRequestVerdict } from "../src/types.ts";
import type { PullDraft, PullText } from "./composer-types.ts";
import { actionTitle } from "./github.ts";
import { IconButton } from "./icons.tsx";
import { usePR } from "./pull-session.ts";

const verdictLabels: Record<PullRequestVerdict, string> = {
  approve: "approve",
  requestChanges: "request changes",
  comment: "comment",
};

export function ReviewButton() {
  const { session, pull, discussion, writing } = usePR();
  if (!discussion || !pull.verdicts.length) {
    return null;
  }
  const { pending } = discussion;
  const open = (event: MouseEvent<HTMLButtonElement>) =>
    session.open(
      event.currentTarget,
      { kind: "submit", verdict: "comment", body: pending?.body ?? "" },
      "review",
    );
  return (
    <IconButton
      icon="pencilLine"
      label={pending ? `pending review · ${pending.comments}` : "submit review"}
      className="pull-primary"
      disabled={writing}
      onClick={open}
    >
      {pending ? `review · ${pending.comments}` : "review"}
    </IconButton>
  );
}

interface SendProps {
  draft: PullDraft;
}
export function LineButtons({ draft }: SendProps) {
  const { session, login, discussion } = usePR();
  const { action } = draft;
  if (action.kind !== "comment" || !discussion) {
    return null;
  }
  const { pending } = discussion;
  const send = (keep: boolean) => void session.write({ ...action, pending: keep }, draft);
  const disabled = session.locked || !action.body.trim();
  return (
    <>
      {!pending && (
        <button
          type="button"
          title={actionTitle(session.pr, "post single comment")}
          disabled={disabled}
          onClick={() => send(false)}
        >
          post single comment as <bdi>{login}</bdi>
        </button>
      )}
      <button
        type="button"
        className="pull-primary"
        title={actionTitle(session.pr, pending ? "add to pending review" : "start pending review")}
        disabled={disabled}
        onClick={() => send(true)}
      >
        {pending ? "add to" : "start"} pending review as <bdi>{login}</bdi>
      </button>
    </>
  );
}

function Discard({ id, comments, head, body }: PendingReview) {
  const { login, session } = usePR();
  const [confirm, setConfirm] = useState(false);
  const discard = () => void session.write({ kind: "discard", review: id });
  return (
    <>
      <span>
        pending · {comments} comments · {head?.slice(0, 8)}
      </span>
      {body && (
        <span className="trim" title={body}>
          {body}
        </span>
      )}
      {confirm ? (
        <>
          <button
            type="button"
            title={actionTitle(session.pr, "discard pending review")}
            disabled={session.locked}
            onClick={discard}
          >
            confirm discard as <bdi>{login}</bdi>
          </button>
          <button type="button" onClick={() => setConfirm(false)}>
            cancel
          </button>
        </>
      ) : (
        <button type="button" disabled={session.locked} onClick={() => setConfirm(true)}>
          discard pending review as <bdi>{login}</bdi>
        </button>
      )}
    </>
  );
}

function needsBody(verdict: PullRequestVerdict, pending: PendingReview | null) {
  if (verdict === "comment") {
    return !pending?.comments;
  }
  return verdict === "requestChanges";
}
interface ChoiceProps {
  verdict: PullRequestVerdict;
  setVerdict: (choice: PullRequestVerdict) => void;
}
function Verdict({ verdict, setVerdict }: ChoiceProps) {
  const { pull } = usePR();
  return (
    <select
      aria-label="verdict"
      value={verdict}
      onChange={(event) => {
        const choice = pull.verdicts.find((v) => v === event.target.value);
        if (choice) {
          setVerdict(choice);
        }
      }}
    >
      {pull.verdicts.map((v) => (
        <option key={v} value={v}>
          {verdictLabels[v]}
        </option>
      ))}
    </select>
  );
}
function readyToSubmit(verdict: PullRequestVerdict, body: string, pending: PendingReview | null) {
  return Boolean(body.trim()) || !needsBody(verdict, pending);
}
interface SubmitProps extends SendProps {
  action: Extract<PullText, { kind: "submit" }>;
  edit: (action: PullText) => void;
}
function useSubmission({ draft, action, edit }: SubmitProps) {
  const { pull, discussion, session, login } = usePR();
  const { verdict, body } = action;
  const pending = discussion?.pending ?? null;
  const review = pending?.id ?? null;
  const [expected, setExpected] = useState(review);
  const disabled =
    expected !== review ||
    session.locked ||
    !pull.verdicts.includes(verdict) ||
    !readyToSubmit(verdict, body, pending);
  const send = () => void session.write({ ...action, review }, draft);
  return {
    pr: session.pr,
    login,
    pending,
    review,
    verdict,
    setVerdict: (choice: PullRequestVerdict) => edit({ ...action, verdict: choice }),
    send,
    disabled,
    expected,
    setExpected,
  };
}
export function Submit(props: SubmitProps) {
  const { pr, login, pending, review, verdict, setVerdict, send, disabled, expected, setExpected } =
    useSubmission(props);
  return (
    <>
      {pending && <Discard key={pending.id} {...pending} />}
      {expected !== review && (
        <button type="button" onClick={() => setExpected(review)}>
          use updated review
        </button>
      )}
      <Verdict verdict={verdict} setVerdict={setVerdict} />
      <button
        type="button"
        title={actionTitle(pr, verdictLabels[verdict])}
        className="pull-primary"
        disabled={disabled}
        onClick={send}
      >
        {verdict === "comment" && "submit "}
        {verdictLabels[verdict]} as <bdi>{login}</bdi>
      </button>
    </>
  );
}
