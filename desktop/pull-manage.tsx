import { useEffect, useState } from "react";

import type { ChoicesQuery, GitHubResult, PullRequestAction } from "../src/types.ts";
import { actionTitle, failureText, readGitHub, restoreLimit } from "./github.ts";
import { IconButton } from "./icons.tsx";
import { PullConfirm } from "./pull-confirm.tsx";
import { useEdit, usePullField } from "./pull-fields.ts";
import { usePR } from "./pull-session.ts";

type Field = ChoicesQuery["field"];
interface PickProps {
  field: Field;
  value: string;
  set: (value: string) => void;
}
function useChoices(field: Field, value: string) {
  const { session, login, writing } = usePR();
  const [result, setResult] = useState<GitHubResult<string[]>>();
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!active) {
      return undefined;
    }
    let live = true;
    const read = async () => {
      const query = { field, search: value, repo: session.pr };
      const next = await readGitHub(async () => session.desk.api.pullRequestChoices(query));
      if (live) {
        setResult(next);
      }
    };
    const timer = setTimeout(() => void read(), 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, value, field, session]);
  return { login, writing, result, setActive };
}
function Choices({ field, value, set }: PickProps) {
  const { login, writing, result, setActive } = useChoices(field, value);
  return (
    <>
      <label>
        {field === "base" ? "base branch" : field}
        <input
          disabled={writing}
          list={`pick-${field}`}
          value={value}
          onFocus={() => setActive(true)}
          onChange={(event) => set(event.target.value)}
        />
      </label>
      {result?.kind === "ok" && (
        <datalist id={`pick-${field}`}>
          {result.value.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </datalist>
      )}
      {result && result.kind !== "ok" && <p role="alert">{failureText(result, login)}</p>}
    </>
  );
}
interface EditProps {
  field: "title" | "body" | "base";
  from: string;
}
interface InputProps extends Omit<PickProps, "field"> {
  field: EditProps["field"];
}
function FieldInput({ field, value, set }: InputProps) {
  const { writing } = usePR();
  const props = { value, disabled: writing };
  return (
    <>
      {" "}
      {field === "base" && <Choices field={field} value={value} set={set} />}
      {field === "title" && (
        <label>
          title
          <input {...props} onChange={(e) => set(e.target.value)} />
        </label>
      )}
      {field === "body" && (
        <label>
          description
          <textarea {...props} rows={4} onChange={(e) => set(e.target.value)} />
        </label>
      )}
    </>
  );
}
interface SaveProps {
  field: EditProps["field"];
  value: string;
  invalid: boolean;
  change: () => Promise<void>;
  label: string;
}
function Save({ field, value, invalid, change, label }: SaveProps) {
  const { session } = usePR();
  return (
    <>
      {" "}
      {field === "base" ? (
        <PullConfirm
          label="change base"
          identity={value}
          disabled={invalid}
          confirm={() => void change()}
        >
          <p>
            new base · <bdi>{value}</bdi>. Changing the base may dismiss approvals.
          </p>
        </PullConfirm>
      ) : (
        <button
          type="button"
          className="pull-primary"
          title={actionTitle(session.pr, `save ${label}`)}
          disabled={invalid || session.locked}
          onClick={() => void change()}
        >
          save {label} as <bdi>{session.pr.login}</bdi>
        </button>
      )}
    </>
  );
}
interface CurrentProps {
  current: string;
  label: string;
  conflict: boolean;
}
function Current({ current, label, conflict }: CurrentProps) {
  return (
    <details key={current} open={conflict}>
      <summary>
        current {label}
        {conflict && " · changed on GitHub"}
      </summary>
      <pre>{current || "empty description"}</pre>
    </details>
  );
}
function Edit({ field, from: current }: EditProps) {
  const { session, writing } = usePR();
  const { from, value, set, reset, accept, conflict, dirty } = useEdit(field, current);
  const label = field === "body" ? "description" : field;
  const invalid = conflict || value === current || (field !== "body" && !value.trim());
  const change = async () => {
    if (
      from === current &&
      (await session.write({ kind: "change", field, from, to: value })) === "done"
    ) {
      reset();
    }
  };
  return (
    <div>
      <FieldInput field={field} value={value} set={set} />
      {dirty && <Current {...{ current, label, conflict }} />}
      <div className="pull-actions">
        <Save {...{ field, value, invalid, change, label }} />
        {conflict && (
          <button type="button" disabled={writing} onClick={accept}>
            keep editing over current {label}
          </button>
        )}
        {dirty && (
          <button type="button" disabled={writing} onClick={reset}>
            reset {label}
          </button>
        )}
      </div>
    </div>
  );
}
interface NamesProps {
  field: "label" | "reviewer";
  names: string[];
  allowed: boolean;
}
function useNames(field: NamesProps["field"]) {
  const { session } = usePR();
  const { value, set, reset } = usePullField(field, "");
  const change = async (name: string, on: boolean) => {
    const result = await session.write({ kind: field, name, on });
    if (result === "done" && on) {
      reset();
    }
  };
  return { session, value, set, change };
}
function Names({ field, names, allowed }: NamesProps) {
  const { session, value, set, change } = useNames(field);
  const label = field === "label" ? "add label" : "request review";
  return (
    <div>
      {allowed && <Choices field={field} value={value} set={set} />}
      <div className="pull-actions">
        {allowed && (
          <button
            type="button"
            className="pull-primary"
            title={actionTitle(session.pr, label)}
            disabled={session.locked || !value.trim() || names.includes(value)}
            onClick={() => void change(value, true)}
          >
            {label} as <bdi>{session.pr.login}</bdi>
          </button>
        )}
        {!allowed && <span>{field}s</span>}
        <NameList {...{ names, allowed, session, change }} />
      </div>
    </div>
  );
}
interface ActionProps {
  label: string;
  action: PullRequestAction;
  confirm?: string;
}
function Action({ label, action, confirm }: ActionProps) {
  const { session } = usePR();
  const send = () => void session.write(action);
  if (confirm) {
    return (
      <PullConfirm
        plain={action.kind === "headBranch"}
        label={label}
        identity={action}
        confirm={send}
      >
        {confirm}
      </PullConfirm>
    );
  }
  return (
    <button
      type="button"
      title={actionTitle(session.pr, label)}
      disabled={session.locked}
      onClick={send}
    >
      {label} as <bdi>{session.pr.login}</bdi>
    </button>
  );
}
function Branch() {
  const { pull } = usePR();
  if (pull.can.updateBranch) {
    return (
      <>
        <Action
          label="update by merge"
          action={{ kind: "updateBranch", base: pull.baseBranch, method: "merge" }}
        />
        <Action
          label="update by rebase"
          confirm="A rebase rewrites the head branch."
          action={{ kind: "updateBranch", base: pull.baseBranch, method: "rebase" }}
        />
      </>
    );
  }
  if (!pull.can.deleteHead) {
    return null;
  }
  if (pull.headRef === "deleted") {
    return <Action label="restore branch" action={{ kind: "headBranch", exists: true }} />;
  }
  return (
    <Action
      label="delete branch"
      confirm={restoreLimit}
      action={{ kind: "headBranch", exists: false }}
    />
  );
}
function Lifecycle() {
  const { pull, session } = usePR();
  const { can, state } = pull;
  const draft = state === "draft";
  return (
    <section className="pull-actions">
      {can.draft && (
        <Action
          label={draft ? "mark ready" : "convert to draft"}
          action={{ kind: "draft", draft: !draft }}
        />
      )}
      {can.close && (
        <PullConfirm
          plain
          label="close pull request"
          identity="close"
          confirm={() => void session.write({ kind: "open", open: false })}
        />
      )}
      {can.reopen && <Action label="reopen pull request" action={{ kind: "open", open: true }} />}
      <Branch />
    </section>
  );
}
export function Manage() {
  const { pull } = usePR();
  const { can } = pull;
  return (
    <section className="pull-reading pull-form">
      <Lifecycle />
      {can.edit && (
        <>
          <Edit field="title" from={pull.title} />
          <Edit field="body" from={pull.description.body} />
          <Edit field="base" from={pull.baseBranch} />
        </>
      )}
      <Names field="label" names={pull.labels} allowed={can.label} />
      <Names field="reviewer" names={pull.reviewers} allowed={can.reviewers} />
    </section>
  );
}

function NameList({
  names,
  allowed,
  session,
  change,
}: Pick<NamesProps, "names" | "allowed"> &
  Pick<ReturnType<typeof useNames>, "session" | "change">) {
  return names.map((name) =>
    allowed ? (
      <IconButton
        key={name}
        disabled={session.locked}
        icon="close"
        label={`remove ${name}`}
        title={actionTitle(session.pr, `remove ${name}`)}
        onClick={() => void change(name, false)}
      >
        <bdi>{name}</bdi>
      </IconButton>
    ) : (
      <bdi key={name}>{name}</bdi>
    ),
  );
}
