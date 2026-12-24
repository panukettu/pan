import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { errorText } from "../src/shared/errors.ts";
import {
  IMG_ASPECT_RATIOS,
  isHandoffWorkers,
  isImgProvider,
  isPermissionMode,
} from "../src/shared/modes.ts";
import { useAction } from "./actions.ts";
import { title, type Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";
import { labels } from "./keys.ts";
import { WorkflowResults } from "./workflow-results.tsx";
import {
  flows,
  folder,
  install,
  needsSource,
  source,
  WorkflowRuns,
  type Flow,
  type Launch,
  type Run,
} from "./workflow-runs.ts";

// oxlint-disable-next-line react/only-export-components -- shared entry point for the composer and workspace
export { runWorkflow } from "./workflow-runs.ts";

interface Props {
  desk: Workspace;
}

interface FormProps extends Props {
  flow: Flow;
}

type Panel = "open" | Flow;
interface DialogProps extends Props {
  panel: Panel;
  choose: (panel: Panel | null) => void;
  log: WorkflowRuns;
}

const fields: Record<Flow, string> = {
  ask: "question",
  consult: "question",
  handoff: "instruction",
  chestrator: "task",
  img: "prompt",
  shell: "command",
};
const legends: Partial<Record<Flow, string>> = {
  ask: "profiles (optional)",
  chestrator: "panchestrator",
};
const verbs: Record<Flow, string> = {
  ask: "ask",
  consult: "consult & send",
  handoff: "handoff",
  chestrator: "launch",
  img: "generate",
  shell: "run",
};

function profilesFor(flow: Flow, values: FormData) {
  const profiles = values.getAll("profile").map(String);
  if (flow === "consult" && !profiles.length) {
    throw new Error("select a peer");
  }
  return profiles;
}

function allowedFor(flow: Flow, values: FormData) {
  if (flow !== "chestrator") {
    return undefined;
  }
  const allowed = values.getAll("allowedProfile").map(String);
  if (!allowed.length) {
    throw new Error("select an allowed profile");
  }
  return allowed;
}

function field(data: FormData, key: string) {
  const value = data.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function readForm({ desk, flow }: FormProps, form: HTMLFormElement): Launch {
  const data = new FormData(form);
  const permissions = field(data, "permissions");
  const workers = field(data, "workers");
  const provider = field(data, "provider");
  return {
    flow,
    cwd: folder(desk, flow),
    profiles: profilesFor(flow, data),
    text: field(data, "text"),
    permissions: isPermissionMode(permissions) ? permissions : undefined,
    workers: isHandoffWorkers(workers) ? workers : undefined,
    maxAgents: Number(data.get("maxAgents")) || undefined,
    allowedProfiles: allowedFor(flow, data),
    provider: isImgProvider(provider) ? provider : undefined,
    aspectRatio: field(data, "ratio") || undefined,
  };
}

const flowIcons = {
  ask: "ask",
  consult: "consult",
  handoff: "handoff",
  chestrator: "flows",
  img: "image",
  shell: "commands",
} as const;

function Chooser({ desk, choose }: DialogProps) {
  return (
    <div className="wf-menu">
      {flows.map((flow) => (
        <button
          type="button"
          key={flow}
          disabled={needsSource(flow) && !source(desk)}
          onClick={() => choose(flow)}
        >
          <Icon name={flowIcons[flow]} size={17} />
          <span>{labels[`flow.${flow}`]}</span>
          <kbd aria-hidden="true">{flow === "shell" ? "!" : `/${flow}`}</kbd>
        </button>
      ))}
    </div>
  );
}

function initialProfile({ desk, flow }: FormProps) {
  const { profiles, host } = desk.snapshot();
  const first = profiles.find((p) => p.id !== source(desk)?.profile) ?? profiles[0];
  return (flow === "chestrator" && host?.panchestrator.profile) || first?.id;
}

function Agents({ desk, flow }: FormProps) {
  const { profiles } = desk.snapshot();
  const single = flow === "handoff" || flow === "chestrator";
  const initial = initialProfile({ desk, flow });
  return (
    <fieldset className="wf-agents">
      <legend>{legends[flow] ?? "profiles"}</legend>
      {profiles.map(({ id, provider }) => (
        <label key={id}>
          <input
            type={single ? "radio" : "checkbox"}
            value={id}
            name="profile"
            required={single}
            defaultChecked={single && id === initial}
          />
          <Mark provider={provider} />
          {id}
        </label>
      ))}
    </fieldset>
  );
}

function AllowedProfiles({ desk }: Props) {
  const { profiles, host } = desk.snapshot();
  const allowed = host?.panchestrator.allowedProfiles ?? ["all"];
  const all = allowed.includes("all");
  return (
    <fieldset className="wf-agents">
      <legend>allowed profiles</legend>
      {profiles.map(({ id, provider }) => (
        <label key={id}>
          <input
            type="checkbox"
            value={id}
            name="allowedProfile"
            defaultChecked={all || allowed.includes(id)}
          />
          <Mark provider={provider} />
          {id}
        </label>
      ))}
    </fieldset>
  );
}

function step(input: HTMLInputElement | null, delta: number) {
  if (!input) {
    return;
  }
  if (delta > 0) {
    input.stepUp();
  } else {
    input.stepDown();
  }
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

interface MaxAgentsProps {
  value?: number;
}

function MaxAgents({ value }: MaxAgentsProps) {
  const id = useId();
  const ref = useRef<HTMLInputElement>(null);
  return (
    <label htmlFor={id}>
      max agents
      <span className="stepper">
        <button type="button" onClick={() => step(ref.current, -1)}>
          -
        </button>
        <input
          id={id}
          ref={ref}
          type="number"
          name="maxAgents"
          aria-label="max agents"
          min={1}
          step={1}
          required
          defaultValue={value}
        />
        <button type="button" onClick={() => step(ref.current, 1)}>
          +
        </button>
      </span>
    </label>
  );
}

function WorkerTransfer() {
  return (
    <label>
      workers
      <select name="workers" defaultValue="same-profile">
        <option value="same-profile">same profile</option>
        <option value="all">all</option>
        <option value="none">none</option>
      </select>
    </label>
  );
}

function defaultPermissions(desk: Workspace, flow: Flow) {
  const { host } = desk.snapshot();
  const specific =
    flow === "chestrator" ? host?.panchestrator.permissions : source(desk)?.permissions;
  return specific ?? host?.permissions;
}

function LaunchOptions({ desk, flow }: FormProps) {
  const { host } = desk.snapshot();
  const coordinator = flow === "chestrator";
  const showWorkers = flow === "handoff" && Boolean(source(desk)?.orchestrator);
  return (
    <div className="wf-options">
      <label>
        permissions
        <select name="permissions" defaultValue={defaultPermissions(desk, flow)}>
          <option>ask</option>
          <option>auto</option>
          <option>full</option>
        </select>
      </label>
      {showWorkers && <WorkerTransfer />}
      {coordinator && <MaxAgents value={host?.panchestrator.maxAgents} />}
    </div>
  );
}

function ImageOptions() {
  return (
    <div className="wf-options">
      <label>
        provider
        <select name="provider">
          <option value="">host default</option>
          <option>openrouter</option>
          <option>agy</option>
        </select>
      </label>
      <label>
        ratio
        <select name="ratio">
          <option value="">host default</option>
          {IMG_ASPECT_RATIOS.map((ratio) => (
            <option key={ratio}>{ratio}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

function Location({ desk, flow }: FormProps) {
  const { remote } = desk.snapshot();
  const session = source(desk);
  const context = session && needsSource(flow) ? title(session) : "";
  const cwd = flow === "img" ? "" : folder(desk, flow);
  const path = [remote, cwd, context].filter(Boolean).join(" · ");
  if (!path) {
    return null;
  }
  return (
    <div className="wf-location">
      <Icon name="folder" size={16} />
      <bdi className="trim" title={path}>
        {path}
      </bdi>
    </div>
  );
}

function Editor({ desk, flow }: FormProps) {
  return (
    <>
      <Location desk={desk} flow={flow} />
      {flow !== "shell" && flow !== "img" && <Agents desk={desk} flow={flow} />}
      {flow === "chestrator" && <AllowedProfiles desk={desk} />}
      <textarea
        name="text"
        rows={3}
        aria-label={fields[flow]}
        placeholder={needsSource(flow) ? `${fields[flow]} (optional)` : fields[flow]}
        required={!needsSource(flow)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {(flow === "handoff" || flow === "chestrator") && <LaunchOptions desk={desk} flow={flow} />}
      {flow === "img" && <ImageOptions />}
    </>
  );
}

function LaunchForm({ desk, flow, choose, log }: FormProps & DialogProps) {
  const [error, setError] = useState("");
  const { connection } = desk.snapshot();
  const ready = connection === "connected";
  return (
    <form
      className="wf-form"
      onChange={(event) => {
        event.currentTarget.dataset["draft"] = "true";
      }}
      onSubmit={(event) => {
        event.preventDefault();
        try {
          log.start(readForm({ desk, flow }, event.currentTarget));
          choose(null);
        } catch (error_) {
          setError(errorText(error_));
        }
      }}
    >
      <Editor desk={desk} flow={flow} />
      <div className="wf-actions">
        <span className="failed" role="alert">
          {ready ? error : connection}
        </span>
        <button type="submit" disabled={!ready}>
          {verbs[flow]} <Icon name="send" size={16} />
        </button>
      </div>
    </form>
  );
}

function Dialog(props: DialogProps) {
  const { panel, choose } = props;
  const name = labels[`flow.${panel}`];
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>("textarea, .wf-menu button")?.focus();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      className="wf-dialog"
      ref={ref}
      aria-label={name}
      onCancel={() => choose(null)}
      closedby="any"
    >
      <header>
        {panel !== "open" && (
          <button type="button" aria-label="back to workflows" onClick={() => choose("open")}>
            <Icon name="down" />
          </button>
        )}
        <strong>{name}</strong>
        <button type="button" aria-label="close" onClick={() => choose(null)}>
          <Icon name="close" />
        </button>
      </header>
      {panel === "open" ? <Chooser {...props} /> : <LaunchForm {...props} flow={panel} />}
    </dialog>
  );
}

export function Workflows({ desk }: Props) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const log = useMemo(() => new WorkflowRuns(desk, setRuns), [desk]);
  useLayoutEffect(() => install(desk, log), [desk, log]);
  useAction((id) => {
    if (id === "session.waiting") {
      setPanel(null);
    } else if (id === "flow.open") {
      setPanel("open");
    } else {
      const flow = flows.find((name) => id === `flow.${name}`);
      if (!flow) {
        return;
      }
      if (needsSource(flow) && !source(desk)) {
        desk.report("select a session first");
        return;
      }
      setPanel(flow);
    }
  });
  return (
    <>
      {panel && <Dialog key={panel} desk={desk} log={log} panel={panel} choose={setPanel} />}
      {runs.length > 0 && <WorkflowResults desk={desk} runs={runs} log={log} />}
    </>
  );
}
