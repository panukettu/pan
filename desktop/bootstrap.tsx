import { useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";

import type { BootstrapProject } from "../src/client/client.ts";
import { errorText } from "../src/shared/errors.ts";
import type { Workspace } from "./desk.ts";
import { pullName } from "./github.ts";

interface Props {
  desk: Workspace;
}

interface Review {
  id: string;
  project: BootstrapProject;
}

interface SetupLocation {
  project: BootstrapProject;
  remote: string;
}

function Location({ project, remote }: SetupLocation) {
  return (
    <div className="setup-location">
      <strong>{remote || "Local host"}</strong>
      <bdi dir="ltr">{project.repo}</bdi>
      <bdi dir="ltr">{project.path}</bdi>
    </div>
  );
}

function useReviewDialog(desk: Workspace, id: string) {
  const ref = useRef<HTMLDialogElement>(null);
  const sent = useRef(false);
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  const answer = async (action: "approve" | "cancel") => {
    if (sent.current) {
      return;
    }
    sent.current = true;
    setBusy(true);
    try {
      await desk.api.bootstrap({ action, id });
    } catch (error) {
      sent.current = false;
      setBusy(false);
      desk.report(error);
    }
  };
  return { ref, busy, answer };
}

function Fork({ fork }: Pick<BootstrapProject, "fork">) {
  if (!fork) {
    return null;
  }
  const { pr, head, from } = fork;
  return (
    <p>
      Setup runs a stranger’s code, including agent instructions and settings.{" "}
      <bdi>{pullName(pr)}</bdi> ·{" "}
      {from ? (
        <>
          <bdi>
            {from.owner}/{from.repo}
          </bdi>{" "}
          · <bdi>{from.branch}</bdi>
        </>
      ) : (
        "deleted fork"
      )}{" "}
      · <code title={head}>{head.slice(0, 10)}</code>
    </p>
  );
}

function ReviewDialog({ desk, id, project }: Props & Review) {
  const { ref, busy, answer } = useReviewDialog(desk, id);
  return (
    <dialog
      ref={ref}
      aria-label="Worktree setup"
      className="setup-review"
      closedby={busy ? "none" : "closerequest"}
      onCancel={(event) => {
        event.preventDefault();
        void answer("cancel");
      }}
    >
      <header>Worktree setup</header>
      <Fork fork={project.fork} />
      <Location project={project} remote={desk.snapshot().remote} />
      <pre>{JSON.stringify(project.setup, null, 2)}</pre>
      <p>
        Agents can read copied files. Commands run as your user.{" "}
        {project.fork
          ? "Every new commit needs approval in every permission mode."
          : "Approval covers future checkouts, including when project scripts change."}
      </p>
      <footer>
        <button type="button" disabled={busy} onClick={() => void answer("cancel")}>
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={() => void answer("approve")}>
          Approve
        </button>
      </footer>
    </dialog>
  );
}

export function BootstrapReviews({ desk }: Props) {
  const [queue, setQueue] = useState<Review[]>([]);
  useEffect(
    () =>
      desk.api.subscribe((event) => {
        if (event.type === "connection" && event.state !== "open") {
          setQueue([]);
        }
        if (event.type === "bootstrap") {
          const { id, project } = event;
          setQueue((all) => {
            const rest = all.filter((item) => item.id !== id);
            return project ? [...rest, { id, project }] : rest;
          });
        }
      }),
    [desk],
  );
  const [first] = queue;
  return first ? <ReviewDialog key={first.id} desk={desk} {...first} /> : null;
}

interface EditorProps extends Props {
  project: BootstrapProject;
}

function useSetupEditor({ desk, project }: EditorProps) {
  const [json, setJson] = useState(() => JSON.stringify(project.setup, null, 2));
  const [status, setStatus] = useState("");
  const [busy, start] = useTransition();
  const save = () =>
    start(async () => {
      try {
        await desk.api.bootstrap({ action: "edit", cwd: project.repo, json });
        setStatus("Setup saved");
      } catch (error) {
        setStatus(errorText(error));
      }
    });
  return { busy, json, setJson, status, setStatus, save };
}

function SetupEditor({ desk, project }: EditorProps) {
  const { busy, json, setJson, status, setStatus, save } = useSetupEditor({ desk, project });
  return (
    <div className="editor setup-editor">
      <Location project={project} remote={desk.snapshot().remote} />
      <p>
        List files relative to the project root and commands as argument arrays. Saving requires
        separate approval before setup runs.
      </p>
      <code>{'{"copy":[".env.local"],"commands":[["bun","install"]]}'}</code>
      <textarea
        aria-label="Project setup JSON"
        spellCheck={false}
        value={json}
        disabled={busy}
        onChange={(event) => {
          setJson(event.target.value);
          setStatus("");
        }}
      />
      <footer>
        <span role="status">{status}</span>
        <button type="button" disabled={busy} onClick={save}>
          Save setup
        </button>
      </footer>
    </div>
  );
}

export function BootstrapSettings({ desk }: Props) {
  const [project, setProject] = useState<BootstrapProject | null>(null);
  const [busy, start] = useTransition();
  const [problem, setProblem] = useState("");
  const { cwd, connection, host } = desk.snapshot();
  const open = () =>
    start(async () => {
      try {
        setProblem("");
        setProject(project ? null : await desk.api.bootstrap({ action: "edit", cwd }));
      } catch (error) {
        setProblem(errorText(error));
      }
    });
  if (!host?.capabilities.includes("bootstrap")) {
    return null;
  }
  return (
    <>
      <button
        className="setup-toggle"
        type="button"
        aria-expanded={Boolean(project)}
        disabled={busy || connection !== "connected"}
        onClick={open}
      >
        Worktree setup
      </button>
      {problem && <p role="alert">{problem}</p>}
      {project && <SetupEditor desk={desk} project={project} />}
    </>
  );
}
