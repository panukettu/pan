import { useLayoutEffect, useRef, useState } from "react";

import type { AskResult, ImgResult } from "../src/client/client.ts";
import { useAction } from "./actions.ts";
import { title, type Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import { Markdown } from "./thread.tsx";
import type { Run, WorkflowRuns } from "./workflow-runs.ts";

interface ResultsProps {
  desk: Workspace;
  runs: Run[];
  log: WorkflowRuns;
}
interface RowProps extends Omit<ResultsProps, "runs"> {
  run: Run;
}
interface ImageProps {
  desk: Workspace;
  image: ImgResult;
  remote: string;
}

async function reveal(desk: Workspace, path: string) {
  try {
    await desk.api.reveal(path);
  } catch (error) {
    desk.report(error);
  }
}

function ImageFile({ desk, image, remote }: ImageProps) {
  const { model, path, error } = image;
  return (
    <div className="wf-file">
      <b>{model}</b>
      {path && <bdi>{path}</bdi>}
      {error && <span className="failed">{error}</span>}
      {path && !remote && (
        <button type="button" onClick={() => void reveal(desk, path)}>
          <Icon name="folder" size={15} />
          reveal
        </button>
      )}
    </div>
  );
}

function Reply({ ok, text }: AskResult) {
  return ok ? <Markdown text={text} /> : <pre className="failed">{text}</pre>;
}

function ShellOutput({ output }: Pick<Run, "output">) {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const pane = ref.current;
    if (pane && pinned.current) {
      pane.scrollTop = pane.scrollHeight;
    }
  }, [output]);
  return (
    <pre
      ref={ref}
      onScroll={({ currentTarget: pane }) => {
        pinned.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 24;
      }}
    >
      {output}
    </pre>
  );
}

function Body({ desk, run }: RowProps) {
  const { result, remote } = run;
  switch (result?.kind) {
    case "ask": {
      return <Reply {...result.answer} />;
    }
    case "consult": {
      return result.answers.map((answer) => (
        <div key={answer.profile}>
          <b>{answer.profile}</b>
          <Reply {...answer} />
        </div>
      ));
    }
    case "img": {
      return result.images.map((image, index) => (
        <ImageFile key={index} desk={desk} image={image} remote={remote} />
      ));
    }
    case "session": {
      return title(result.session);
    }
    case "error": {
      return (
        <pre className="failed" role="alert">
          {result.message}
        </pre>
      );
    }
    default: {
      return null;
    }
  }
}

function Actions(props: RowProps) {
  const { desk, log, run } = props;
  const { result } = run;
  const disabled = run.busy || desk.snapshot().connection !== "connected";
  if (!result && run.flow === "shell") {
    return (
      <button type="button" disabled={disabled} onClick={() => void log.act(run, "cancel")}>
        <Icon name="stop" size={16} /> cancel
      </button>
    );
  }
  if (result?.kind === "ask" && result.answer.id) {
    return (["discard", "keep", "open"] as const).map((action) => (
      <button
        key={action}
        type="button"
        disabled={disabled}
        onClick={() => void log.act(run, action)}
      >
        {action}
      </button>
    ));
  }
  return result && <Dismiss {...props} />;
}

function Dismiss({ desk, log, run }: RowProps) {
  const disabled = run.busy || desk.snapshot().connection !== "connected";
  return (
    <>
      {run.output && <ExpandOutput run={run} />}
      {run.result?.kind === "session" && (
        <button type="button" disabled={disabled} onClick={() => void log.act(run, "open")}>
          open
        </button>
      )}
      <button type="button" aria-label="dismiss" onClick={() => log.remove(run.id)}>
        <Icon name="close" size={16} />
      </button>
    </>
  );
}

function ExpandOutput({ run }: Pick<RowProps, "run">) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label="expand output"
        title="expand output"
        onClick={() => setOpened(true)}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 16 16"
          stroke="currentColor"
          fill="none"
          aria-hidden="true"
        >
          <path d="M2 7V2h5m2 12h5V9M2 2l12 12" />
        </svg>
      </button>
      {opened && <OutputDialog run={run} onClose={() => setOpened(false)} />}
    </>
  );
}

interface OutputProps {
  run: Run;
  onClose: () => void;
}

function OutputDialog({ run, onClose }: OutputProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useAction((id) => {
    if (id === "session.waiting") {
      ref.current?.close();
    }
  });
  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="wf-output"
      aria-label="shell output"
      closedby="any"
      onClose={onClose}
    >
      <header>
        <b className="trim">
          {label(run)} · {run.cwd}
        </b>
        <span>{status(run)}</span>
        <button type="button" aria-label="close" onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <pre>$ {run.text}</pre>
      <pre>{run.output}</pre>
    </dialog>
  );
}

function status({ result }: Run) {
  if (!result) {
    return "running…";
  }
  switch (result.kind) {
    case "error": {
      return "failed";
    }
    case "shell": {
      return result.status;
    }
    case "consult": {
      const { answers } = result;
      const count = answers.filter((a) => a.ok).length;
      return `${count}/${answers.length} peers answered · sent`;
    }
    case "ask": {
      return result.answer.ok ? "" : "failed";
    }
    default: {
      return "";
    }
  }
}

function label(run: Run) {
  const profile = run.result?.kind === "ask" ? run.result.answer.profile : run.profile;
  const host = run.remote ? `[${run.remote}] ` : "";
  return host + [run.flow, profile].filter(Boolean).join(" · ");
}

function ResultRow(props: RowProps) {
  const { run } = props;
  const { result, text, cwd, output } = run;
  const [expanded, setExpanded] = useState(run.flow !== "consult");
  const name = label(run);
  const state = status(run);
  const failed = state === "failed" || (result?.kind === "shell" && result.failed);
  return (
    <div className="wf-row" role="group" aria-label={name}>
      <div className="wf-head">
        <button
          type="button"
          className="wf-toggle"
          aria-expanded={expanded}
          title={`${cwd}\n${text}`}
          onClick={() => setExpanded(!expanded)}
        >
          <Icon name="down" size={16} />
          <b className="trim">{name}</b>
          <span className="trim">{text}</span>
        </button>
        <span className={failed ? "failed" : "wf-status"} role="status">
          {state}
        </span>
        <Actions {...props} />
      </div>
      {expanded && (
        <div className="wf-body">
          {output && <ShellOutput output={output} />}
          <Body {...props} />
        </div>
      )}
    </div>
  );
}

export function WorkflowResults({ desk, runs, log }: ResultsProps) {
  const ref = useRef<HTMLElement>(null);
  const first = runs[0]?.id;
  useLayoutEffect(() => {
    if (ref.current) {
      ref.current.scrollTop = 0;
    }
  }, [first]);
  return (
    <section className="wf-results" aria-label="workflow results" ref={ref}>
      {runs.map((run) => (
        <ResultRow key={run.id} run={run} desk={desk} log={log} />
      ))}
    </section>
  );
}
