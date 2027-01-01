import { useState } from "react";

import type { MergeBlocker, PullRequestMerging, PullRequestAction } from "../src/types.ts";
import { actionTitle, restoreLimit } from "./github.ts";
import { PullConfirm } from "./pull-confirm.tsx";
import { usePullField } from "./pull-fields.ts";
import { usePR } from "./pull-session.ts";

const reasons = {
  draft: "This pull request is a draft.",
  conflicts: "There are merge conflicts.",
  behind: "This branch is behind its base.",
  changesRequested: "A reviewer requested changes.",
  conversations: "Review conversations must be resolved.",
  other: "A branch rule blocks merging.",
};
function Stack() {
  const { session } = usePR();
  const { owner, repo, number } = session.pr;
  const url = `https://github.com/${owner}/${repo}/pull/${number}`;
  const open = async () => {
    try {
      await session.desk.api.openLink(url);
    } catch (error) {
      session.desk.report(error);
    }
  };
  return (
    <>
      Pan cannot merge stacked pull requests.{" "}
      <button type="button" className="link" title={url} onClick={() => void open()}>
        view stack on GitHub
      </button>
    </>
  );
}
interface ReasonProps {
  blocker: MergeBlocker;
}
function Reason({ blocker }: ReasonProps) {
  switch (blocker.kind) {
    case "reviews": {
      return (
        <>
          {blocker.required} {blocker.required === 1 ? "approval" : "approvals"} required
        </>
      );
    }
    case "checks": {
      return (
        <>
          Required checks have not passed
          <ul>
            {blocker.names.map((name) => (
              <li key={name}>
                <bdi>{name}</bdi>
              </li>
            ))}
          </ul>
        </>
      );
    }
    case "stack": {
      return <Stack />;
    }
    default: {
      return reasons[blocker.kind];
    }
  }
}
function Queue({ entry, canJoin }: NonNullable<PullRequestMerging["queue"]>) {
  const { session, pull } = usePR();
  if (entry) {
    return (
      <div className="pull-actions">
        <span>
          queue position {entry.position} · <bdi>{entry.state}</bdi>
        </span>
        <button
          type="button"
          disabled={session.locked}
          title={actionTitle(session.pr, "leave merge queue")}
          onClick={() => void session.write({ kind: "queue", on: false })}
        >
          leave merge queue as <bdi>{session.pr.login}</bdi>
        </button>
      </div>
    );
  }
  return (
    <PullConfirm
      label="join merge queue"
      identity="queue"
      disabled={!canJoin}
      confirm={() => void session.write({ kind: "queue", on: true, base: pull.baseBranch })}
    />
  );
}
function Auto({ by, method, canCancel }: NonNullable<PullRequestMerging["auto"]>) {
  const { session } = usePR();
  return (
    <div className="pull-actions">
      <span>
        auto-merge · {method} by <bdi>{by}</bdi>
      </span>
      {canCancel && (
        <button
          type="button"
          disabled={session.locked}
          title={actionTitle(session.pr, "disable auto-merge")}
          onClick={() => void session.write({ kind: "autoMerge", on: false })}
        >
          disable auto-merge as <bdi>{session.pr.login}</bdi>
        </button>
      )}
    </div>
  );
}
type Method = PullRequestMerging["methods"][number];
interface ActionProps extends Method {
  remove: boolean;
  auto: boolean;
  clear: () => void;
}
function mergeDisabled(
  action: Extract<PullRequestAction, { kind: "merge" } | { kind: "autoMerge"; on: true }>,
  blocked: boolean,
) {
  return (
    (action.kind === "merge" && blocked) || (action.method !== "rebase" && !action.title.trim())
  );
}
function Message({ title, body }: Pick<Method, "title" | "body">) {
  return (
    <>
      <p>commit title</p>
      <pre>{title}</pre>
      <p>commit body</p>
      <pre>{body || "—"}</pre>
    </>
  );
}
function MergeAction({ method, title, body, remove, auto, clear }: ActionProps) {
  const { pull, session } = usePR();
  const base = pull.baseBranch;
  const action: PullRequestAction = auto
    ? { kind: "autoMerge", on: true, base, method, title, body }
    : { kind: "merge", base, method, title, body };
  const send = async () => {
    const result = await session.write(action, undefined, remove);
    if (result === "done") {
      clear();
    }
  };
  const blocked = pull.merging.blockers.length > 0 || pull.merge === "unknown";
  return (
    <PullConfirm
      label={auto ? "enable auto-merge" : "merge now"}
      identity={[action, remove, pull.deletesHead]}
      disabled={mergeDisabled(action, blocked)}
      confirm={() => void send()}
    >
      <strong>{method}</strong>
      {auto && <p>GitHub will merge later without asking again.</p>}
      {method !== "rebase" && <Message title={title} body={body} />}
      {(remove || pull.deletesHead) && (
        <p>
          delete branch after merge · <bdi>{pull.headBranch}</bdi>. {restoreLimit}
        </p>
      )}
    </PullConfirm>
  );
}
interface TextProps {
  title: ReturnType<typeof usePullField>;
  body: ReturnType<typeof usePullField>;
}
function CommitText({ title, body }: TextProps) {
  const { writing } = usePR();
  return (
    <>
      <label>
        commit title
        <input disabled={writing} value={title.value} onChange={(e) => title.set(e.target.value)} />
      </label>
      <label>
        commit body
        <textarea
          disabled={writing}
          rows={4}
          value={body.value}
          onChange={(e) => body.set(e.target.value)}
        />
      </label>
    </>
  );
}
function MergeFields(props: Method) {
  const { pull } = usePR();
  const { method } = props;
  const [remove, setRemove] = useState(false);
  const title = usePullField(`${method}.title`, props.title);
  const body = usePullField(`${method}.body`, props.body);
  const clear = () => {
    title.reset();
    body.reset();
  };
  const fields = { method, title: title.value, body: body.value, clear };
  const canDelete = pull.can.push && !pull.headBranch.includes(":") && !pull.deletesHead;
  return (
    <>
      {method !== "rebase" && <CommitText title={title} body={body} />}
      {pull.deletesHead && <p>GitHub deletes the head branch after merge.</p>}
      {canDelete && (
        <label>
          <input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} />{" "}
          delete branch after merge
        </label>
      )}
      <div className="pull-actions">
        <MergeAction {...fields} remove={remove} auto={false} />
        {pull.merging.canAuto && !remove && <MergeAction {...fields} remove={false} auto />}
      </div>
    </>
  );
}
function Methods() {
  const { pull, writing } = usePR();
  const { preferred, methods } = pull.merging;
  const [choice, setChoice] = useState(preferred);
  const current = methods.find((m) => m.method === choice) ?? methods[0];
  if (!current) {
    return <p>No merge method available for this account.</p>;
  }
  return (
    <>
      <label>
        merge method
        <select
          value={current.method}
          disabled={writing}
          onChange={(e) =>
            setChoice(methods.find((m) => m.method === e.target.value)?.method ?? preferred)
          }
        >
          {methods.map(({ method }) => (
            <option key={method}>{method}</option>
          ))}
        </select>
      </label>
      <MergeFields key={current.method} {...current} />
    </>
  );
}
function Actions() {
  const { pull } = usePR();
  const { queue, auto, blockers } = pull.merging;
  if (pull.state === "closed" || pull.state === "merged") {
    return <p>pull request {pull.state}</p>;
  }
  if (blockers.some((b) => b.kind === "stack")) {
    return null;
  }
  if (queue) {
    return <Queue {...queue} />;
  }
  if (auto) {
    return <Auto {...auto} />;
  }
  return <Methods />;
}
export function Merge() {
  const { pull } = usePR();
  return (
    <section className="pull-reading pull-form">
      <strong>
        Merge into <bdi>{pull.baseBranch}</bdi>
      </strong>
      {pull.merging.blockers.map((b) => (
        <div className="pull-blocker" key={b.kind}>
          <Reason blocker={b} />
        </div>
      ))}
      <Actions key={JSON.stringify([pull.head, pull.baseBranch])} />
    </section>
  );
}
