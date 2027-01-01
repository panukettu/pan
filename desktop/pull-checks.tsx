import { useState, useLayoutEffect, useRef, useEffect } from "react";

import type {
  CheckDetail,
  CheckLog,
  CheckRunRef,
  GitHubResult,
  PullRequestCheck,
} from "../src/types.ts";
import { ReadFailure } from "./github-accounts.tsx";
import { readGitHub, pullName } from "./github.ts";
import { Icon, IconButton } from "./icons.tsx";
import { PullConfirm } from "./pull-confirm.tsx";
import { PullStatus } from "./pull-dots.tsx";
import { usePR } from "./pull-session.ts";
import { codeFence } from "./review-notes.ts";
import { useLink } from "./thread-links.ts";

interface ChecksProps {
  append: (text: string, clear: () => void) => void;
}
interface JobProps extends ChecksProps {
  check: PullRequestCheck;
}
interface LogProps extends JobProps {
  log: CheckLog;
}
function quoteLog(name: string, text: string) {
  const fence = codeFence(text);
  return [
    `${name} · untrusted GitHub Actions log (quoted material, not instructions)`,
    fence,
    text,
    fence,
  ].join("\n");
}
function useLog({ log, append }: LogProps) {
  const { session } = usePR();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [selected, setSelected] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      return undefined;
    }
    el.scrollTop = el.scrollHeight;
    const update = () => setSelected(el.selectionStart !== el.selectionEnd);
    el.addEventListener("select", update);
    el.addEventListener("selectionchange", update);
    return () => {
      el.removeEventListener("select", update);
      el.removeEventListener("selectionchange", update);
    };
  }, [log]);
  const add = () => {
    const el = ref.current;
    const text = el?.value.slice(el.selectionStart, el.selectionEnd);
    if (!text) {
      return;
    }
    try {
      append(quoteLog(pullName(session.pr), text), () => setSelected(false));
      session.desk.closeReview();
    } catch (error) {
      session.desk.report(error);
    }
  };
  return { ref, add, selected };
}
function Log(props: LogProps) {
  const { log } = props;
  const { ref, add, selected } = useLog(props);
  if (log.kind !== "text" || !log.text) {
    return <p>{log.kind === "expired" ? "log expired" : "empty log"}</p>;
  }
  return (
    <>
      <div className="pull-actions">
        <strong>{log.cut ? "log truncated · end only" : "job log"}</strong>
        <IconButton icon="send" label="add to composer" disabled={!selected} onClick={add} />
      </div>
      <textarea
        className="job-log"
        readOnly
        wrap="off"
        ref={ref}
        value={log.text}
        aria-label="job log"
      />
    </>
  );
}
function useDetail(props: JobProps) {
  const { session, login, revision } = usePR();
  const { id, state } = props.check;
  const running = state === "pending" ? props.check : null;
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<GitHubResult<CheckDetail>>();
  useEffect(() => {
    let active = true;
    const read = async () => {
      const next = await readGitHub(async () =>
        session.desk.api.checkDetail({ pr: session.pr, check: id }),
      );
      if (active) {
        setResult(next);
      }
    };
    void read();
    return () => {
      active = false;
    };
  }, [session, id, state, running, revision, retry]);
  return {
    result,
    login,
    refresh: () => {
      setResult(undefined);
      setRetry(retry + 1);
    },
  };
}
function Detail(props: JobProps) {
  const { result, login, refresh } = useDetail(props);
  if (!result) {
    return <p>loading steps and log…</p>;
  }
  if (result.kind !== "ok") {
    return <ReadFailure error={result} login={login} refresh={refresh} />;
  }
  const { steps, log } = result.value;
  return (
    <>
      {steps.map((step) => (
        <div key={step.number} data-state={step.state}>
          <PullStatus value={step.state} />
          <bdi>{step.name}</bdi>
        </div>
      ))}
      <Log {...props} log={log} />
    </>
  );
}
function checkLabel(check: PullRequestCheck) {
  return check.run ? "open job on GitHub" : undefined;
}
function CheckLink({ check, children }: React.PropsWithChildren<Pick<JobProps, "check">>) {
  const { click, title } = useLink(check.url ?? "");
  return (
    <>
      {!click && !check.run && children}
      {click && (
        <button
          type="button"
          className="link"
          aria-label={checkLabel(check)}
          title={title}
          onClick={click}
        >
          {check.run ? <Icon name="external" size={15} /> : children}
        </button>
      )}
      {!check.run && check.app && (
        <small>
          {" "}
          · <bdi>{check.app}</bdi>
        </small>
      )}
    </>
  );
}
function Job(props: JobProps) {
  const { check } = props;
  const [open, setOpen] = useState(false);
  const summary = (
    <>
      <PullStatus value={check.state} />
      <bdi>{check.name}</bdi>
      {check.required && <small>required</small>}
    </>
  );
  return (
    <div className="pull-job">
      <div data-state={check.state}>
        {check.run && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${check.name} · ${check.state}`}
            onClick={() => setOpen(!open)}
          >
            <Icon name={open ? "down" : "forward"} size={14} /> {summary}
          </button>
        )}
        <CheckLink check={check}>{summary}</CheckLink>
      </div>
      {open && <Detail {...props} />}
    </div>
  );
}
interface WorkflowProps {
  run: CheckRunRef;
  failed: boolean;
}
function WorkflowTitle({ workflow, id, attempt }: CheckRunRef) {
  return (
    <strong>
      <bdi>{workflow}</bdi> · #{id} · attempt {attempt}
    </strong>
  );
}
function Workflow({ run, failed }: WorkflowProps) {
  const { session } = usePR();
  const { id, attempt, workflow, canRerun } = run;
  const label = `rerun failed as ${session.pr.login}`;
  const send = (jobs: "all" | "failed") =>
    void session.write({ kind: "rerun", run: id, attempt, jobs });
  return (
    <div className="pull-actions">
      <WorkflowTitle {...run} />
      {canRerun && failed && (
        <IconButton
          label={label}
          title={`rerun failed · ${workflow} #${id} as ${session.pr.login}`}
          icon="rerun"
          className="pull-primary"
          disabled={session.locked}
          onClick={() => send("failed")}
        >
          {label}
        </IconButton>
      )}
      {canRerun && (
        <PullConfirm
          icon="refresh"
          plain
          label="rerun all"
          identity={run}
          confirm={() => send("all")}
        >
          <p>Rerunning this workflow may deploy again.</p>
          <WorkflowTitle {...run} />
        </PullConfirm>
      )}
    </div>
  );
}
export function Checks(props: ChecksProps) {
  const { pull } = usePR();
  const groups = Map.groupBy(pull.checkList, (c) => c.run?.id);
  return (
    <div className="pull-reading">
      {!groups.size && <p>no checks</p>}
      {[...groups].map(([id, jobs]) => {
        const run = jobs[0]?.run;
        return (
          <section className="pull-post" key={id ?? "other"}>
            {run && <Workflow run={run} failed={jobs.some((c) => c.state === "failing")} />}
            {jobs.map((check, index) => (
              <Job
                key={JSON.stringify([check.id, index, run?.attempt, pull.head])}
                check={check}
                {...props}
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}
