import type { BaseBranch, PullRequestDraft, PushTarget, PushPlan } from "../src/types.ts";
import { AccountSwitch, ReadFailure } from "./github-accounts.tsx";
import { pullName } from "./github.ts";
import { IconButton } from "./icons.tsx";
import { Confirm } from "./pull-confirm.tsx";
import { useField } from "./pull-fields.ts";
import { usePlan, type PlanProps } from "./push-plan.ts";

function destination({ owner, repo, branch }: BaseBranch) {
  return `${owner}/${repo} · ${branch}`;
}
function Facts({ target, commits, authors, uncommitted, pr, refused }: PushPlan) {
  return (
    <>
      <strong>
        Push to <bdi>{destination(target)}</bdi> as <bdi>{target.login}</bdi>
      </strong>
      {pr && (
        <p>
          updates <bdi>{pullName(pr)}</bdi>
        </p>
      )}
      {refused && (
        <p role="alert" className="pull-blocker">
          {refused}
        </p>
      )}
      <p>
        {target.remote?.slice(0, 10) ?? "new branch"} → {target.commit.slice(0, 10)}
      </p>
      <p>
        {uncommitted} uncommitted {uncommitted === 1 ? "file stays" : "files stay"} behind
      </p>
      <History authors={authors} commits={commits} />
    </>
  );
}
function History({ authors, commits }: Pick<PushPlan, "authors" | "commits">) {
  return (
    <>
      {authors.length > 0 && (
        <div>
          authors and committers
          {authors.map((author) => (
            <div key={author}>
              <bdi>{author}</bdi>
            </div>
          ))}
        </div>
      )}
      {commits.length > 0 && (
        <div>
          {commits.map((c) => (
            <div key={c.id}>
              <code>{c.id.slice(0, 8)}</code> · <bdi>{c.subject}</bdi>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
interface ActionProps extends PlanProps {
  disabled: boolean;
  write: ReturnType<typeof usePlan>["write"];
}
interface CreateProps extends ActionProps {
  target: PushTarget;
  create: PullRequestDraft;
}
function useBase(desk: PlanProps["desk"], scope: string[], create: PullRequestDraft) {
  const choice = useField(desk, [...scope, "destination"], "");
  const index = Math.max(
    0,
    create.bases.findIndex((b) => destination(b) === choice.value),
  );
  const setIndex = (i: number) => {
    const selected = create.bases[i];
    if (selected) {
      choice.set(destination(selected));
    }
  };
  const repo = create.bases[index];
  const base = useField(desk, [...scope, "base"], repo?.branch ?? "");

  return { repo, index, setIndex, base, choice };
}
function useCreate({ target, create, desk, login, sessionId }: CreateProps) {
  const scope = [login, sessionId, destination(target)];
  const title = useField(desk, [...scope, "title"], create.title);
  const body = useField(desk, [...scope, "body"], create.body);
  const mode = useField(desk, [...scope, "draft"], "no");
  const draft = mode.value === "yes";
  const { repo, index, setIndex, base, choice } = useBase(desk, scope, create);
  const request = repo && {
    target,
    sessionId,
    draft,
    title: title.value,
    body: body.value,
    base: { ...repo, branch: base.value },
  };
  return {
    request,
    title,
    body,
    base,
    index,
    setIndex,
    draft,
    clear: () => {
      for (const field of [choice, base, title, body, mode]) {
        field.reset();
      }
    },
    setDraft: (value: boolean) => mode.set(value ? "yes" : "no"),
  };
}
type Form = ReturnType<typeof useCreate>;
interface BaseProps extends Form {
  create: PullRequestDraft;
}
function Base({ create, index, base, setIndex, body }: BaseProps) {
  return (
    <>
      <label>
        base
        <select
          value={index}
          onChange={(e) => {
            base.reset();
            setIndex(Number(e.target.value));
          }}
        >
          {create.bases.map((b, i) => (
            <option value={i} key={destination(b)}>
              {destination(b)}
            </option>
          ))}
        </select>
      </label>
      <label>
        base branch
        <input value={base.value} onChange={(e) => base.set(e.target.value)} />
      </label>
      <Template create={create} body={body} />
    </>
  );
}
function Template({ create, body }: Pick<BaseProps, "create" | "body">) {
  return (
    <>
      {create.templates.length > 0 && (
        <label>
          template
          <select
            value=""
            onChange={(e) => {
              const t = create.templates[Number(e.target.value)];
              if (t) {
                body.set([body.value, t.body].filter(Boolean).join("\n\n"));
              }
            }}
          >
            <option value="" disabled>
              insert template
            </option>
            {create.templates.map((t, i) => (
              <option key={t.name} value={i}>
                {t.name || "default"}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
function Create(props: CreateProps) {
  const { create } = props;
  const form = useCreate(props);
  const { title, body, draft, setDraft, request } = form;
  if (!request) {
    return <p>No base branch available.</p>;
  }
  return (
    <>
      <fieldset disabled={props.disabled}>
        <Base {...form} create={create} />
        <label>
          title
          <input value={title.value} onChange={(e) => title.set(e.target.value)} />
        </label>
        <label>
          description
          <textarea value={body.value} rows={5} onChange={(e) => body.set(e.target.value)} />
        </label>
        <label>
          <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />{" "}
          draft
        </label>
      </fieldset>
      <CreateButton {...props} request={request} clear={form.clear} />
    </>
  );
}
interface ButtonProps extends CreateProps {
  clear: () => void;
  request: NonNullable<Form["request"]>;
}
function CreateButton({ target, login, disabled, write, request, clear }: ButtonProps) {
  const { title, body, draft } = request;
  return (
    <>
      <Confirm
        label="create pull request"
        target={destination(request.base)}
        identity={request}
        login={login}
        disabled={disabled || !title.trim() || !request.base.branch.trim()}
        confirm={() => write(request, clear)}
      >
        <p>
          from <bdi>{destination(target)}</bdi> · {target.commit.slice(0, 10)}
        </p>
        <strong>{draft ? "draft" : "ready for review"}</strong>
        <pre>
          {title}
          {"\n\n"}
          {body}
        </pre>
      </Confirm>
    </>
  );
}
interface PlanActions extends ActionProps {
  plan: PushPlan;
}
type HookProps = Pick<PlanActions, "desk" | "sessionId" | "plan">;

function hookPath({ desk, sessionId }: HookProps, path: string) {
  const { sessions, host } = desk.snapshot();
  const cwd = sessions.find((session) => session.id === sessionId)?.cwd;
  if (cwd && path.startsWith(`${cwd}/`)) {
    return `.${path.slice(cwd.length)}`;
  }
  if (host && path.startsWith(`${host.homeDir}/`)) {
    return `~${path.slice(host.homeDir.length)}`;
  }
  return path;
}
function ForkHook(props: HookProps) {
  const {
    target: { forkHook },
    pr,
  } = props.plan;
  if (!forkHook) {
    return null;
  }
  const label = hookPath(props, forkHook).replace(
    /[\p{Bidi_Control}\p{Cc}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return (
    <p className="pull-blocker">
      This runs{" "}
      <bdi dir="ltr" className="pull-hook" title={forkHook}>
        {label}
      </bdi>{" "}
      in this folder, which has code from {pr ? <bdi>{pullName(pr)}</bdi> : "a fork"}. The hook can
      run code from uncommitted files.
    </p>
  );
}
function Push({ desk, plan, login, sessionId, write, disabled }: PlanActions) {
  const { target } = plan;
  return (
    <Confirm
      label="push branch"
      target={destination(target)}
      identity={plan}
      login={login}
      disabled={disabled}
      confirm={() => write({ target, sessionId })}
    >
      <p>
        {target.remote?.slice(0, 10) ?? "new branch"} → {target.commit.slice(0, 10)}
      </p>
      <p>
        commits · {plan.commits.length} · uncommitted files · {plan.uncommitted}
      </p>
      <p>
        authors and committers · <bdi>{plan.authors.join(", ") || "—"}</bdi>
      </p>
      <ForkHook desk={desk} plan={plan} sessionId={sessionId} />
    </Confirm>
  );
}
function Actions({ plan, ...props }: PlanActions) {
  const { target, refused, create, pr } = plan;
  const { open } = props;
  const existing = pr ?? create?.existing;
  if (target.remote !== target.commit) {
    return refused ? null : (
      <>
        <ForkHook {...props} plan={plan} />
        <Push plan={plan} {...props} />
      </>
    );
  }
  if (existing) {
    return (
      <button type="button" onClick={() => open(existing)}>
        open <bdi>{pullName(existing)}</bdi>
      </button>
    );
  }
  if (!create || refused) {
    return null;
  }
  return <Create {...props} key={destination(target)} target={target} create={create} />;
}
function Status({ busy, status, result, message, compare, compared }: ReturnType<typeof usePlan>) {
  return (
    <>
      {busy && <p role="status">{status}</p>}
      {!compare && message && <p role="status">{message}</p>}
      {compare && !busy && (
        <div role="alert">
          outcome unknown · compare with GitHub<pre>{compare}</pre>
          <button type="button" disabled={result?.kind !== "ok"} onClick={compared}>
            compared
          </button>
        </div>
      )}
    </>
  );
}
interface PublishProps extends PlanProps {
  back: () => void;
}
export function Plan({ back, ...props }: PublishProps) {
  const state = usePlan(props);
  const { busy, compare, result, write, read } = state;
  const refresh = () => void read(false);
  return (
    <>
      <div className="pull-tabs pull-plan-nav">
        <AccountSwitch />
        <IconButton icon="back" label="back to list" onClick={back} />
        <IconButton icon="refresh" label="refresh plan" disabled={busy} onClick={refresh} />
      </div>
      <div className="pull-scroll">
        <section className="pull-reading pull-form pull-plan">
          <Status {...state} />
          {result && result.kind !== "ok" && (
            <ReadFailure error={result} login={props.login} refresh={refresh} />
          )}
          {result?.kind === "ok" && (
            <>
              <Facts {...result.value} />
              <Actions
                {...props}
                disabled={busy || Boolean(compare)}
                plan={result.value}
                write={write}
              />
            </>
          )}
        </section>
      </div>
    </>
  );
}
