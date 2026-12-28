import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { pollArena } from "../src/shared/arena.ts";
import { errorText } from "../src/shared/errors.ts";
import type {
  ArenaEntry,
  ArenaIdentity,
  ArenaRequest,
  ArenaRun,
  ArenaStart,
  Profile,
} from "../src/types.ts";
import { type ArenaView, openArena, registerArena } from "./arena-command.ts";
import type { Workspace } from "./desk.ts";
import { Patch } from "./files.tsx";
import { Icon } from "./icons.tsx";

interface Props {
  desk: Workspace;
}

interface DialogProps extends Props {
  initial: ArenaView;
  onClose: (id: string | undefined) => void;
}

type Submit = (req: ArenaRequest) => void;

interface FormProps extends Props {
  submit: Submit;
}

interface AgentProps {
  profiles: Profile[];
  index: number;
}

function Agent({ profiles, index }: AgentProps) {
  const number = index + 1;
  return (
    <div className="arena-agent">
      <select
        aria-label={`profile ${number}`}
        name="profile"
        defaultValue={profiles[index % profiles.length]?.id}
      >
        {profiles.map(({ id }) => (
          <option key={id}>{id}</option>
        ))}
      </select>
      <input name="model" placeholder="model" aria-label={`model ${number}`} />
      <input name="effort" placeholder="effort" aria-label={`effort ${number}`} />
    </div>
  );
}

function field(value: FormDataEntryValue | null | undefined) {
  return typeof value === "string" ? value : "";
}

function request(form: HTMLFormElement): ArenaStart {
  const data = new FormData(form);
  const models = data.getAll("model");
  const efforts = data.getAll("effort");
  const agents = data.getAll("profile").map((profile, i) => {
    const model = field(models[i]).trim();
    const effort = field(efforts[i]).trim();
    return { profile: field(profile), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  });
  return {
    action: "start",
    cwd: field(data.get("cwd")),
    prompt: field(data.get("prompt")),
    agents,
  };
}

function Launch({ desk, submit }: FormProps) {
  const [count, setCount] = useState(2);
  const { profiles, cwd } = desk.snapshot();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit(request(event.currentTarget));
      }}
    >
      <input required defaultValue={cwd} aria-label="folder" name="cwd" />
      <textarea required rows={4} aria-label="prompt" placeholder="prompt" name="prompt" />
      {Array.from({ length: count }, (_, index) => (
        <Agent key={index} profiles={profiles} index={index} />
      ))}
      <footer>
        <button type="button" onClick={() => setCount(count + 1)}>
          + agent
        </button>
        {count > 2 && (
          <button type="button" onClick={() => setCount(count - 1)}>
            − agent
          </button>
        )}
        <button type="submit">start arena</button>
      </footer>
    </form>
  );
}

interface CompareProps extends Props {
  close: () => void;
  run: ArenaRun;
  submit: Submit;
}

interface ColumnProps {
  entry: ArenaEntry;
  run: ArenaRun;
  running: boolean;
  submit: Submit;
}

function identityText({ profile, model, effort, sessionId, branch, cwd }: ArenaIdentity) {
  const agent = [profile, model, effort].filter(Boolean).join(" · ");
  return [agent, sessionId, branch, cwd].join("\n");
}

function Column({ entry, run, running, submit }: ColumnProps) {
  const { label, state, identity, reply, diff } = entry;
  const { id, winner, revealed } = run;
  return (
    <section data-letter={label}>
      <div className="arena-heading">
        <strong>
          {label} · {state}
        </strong>
        {!revealed && (
          <button
            type="button"
            disabled={running || state === "failed"}
            onClick={() => submit({ action: "pick", id, winner: label })}
          >
            pick {label}
          </button>
        )}
        {label === winner && <strong>winner</strong>}
      </div>
      {identity && <pre>{identityText(identity)}</pre>}
      {entry.cleanupError && <p role="alert">{entry.cleanupError}</p>}
      <pre>{reply}</pre>
      <div className="file-preview">
        <pre>
          <Patch text={diff || "no changes"} headers />
        </pre>
      </div>
    </section>
  );
}

function Decision({ desk, close, run, submit }: CompareProps) {
  const { entries, revealed, id, winner } = run;
  const selected = entries.find((e) => e.label === winner)?.identity?.sessionId;
  if (revealed) {
    return selected ? (
      <button
        type="button"
        onClick={() => {
          close();
          void desk.select(selected);
        }}
      >
        open winner
      </button>
    ) : (
      <strong>no winner</strong>
    );
  }
  return (
    <>
      <button type="button" onClick={() => submit({ action: "stop", id })}>
        stop and reveal
      </button>
      <button
        type="button"
        disabled={entries.some((e) => e.state === "running")}
        onClick={() => submit({ action: "pick", id, winner: null })}
      >
        no winner
      </button>
    </>
  );
}

function Compare(props: CompareProps) {
  const { run, submit } = props;
  const running = run.entries.some((e) => e.state === "running");
  return (
    <>
      <p>{run.prompt}</p>
      <div className="arena-columns">
        {run.entries.map((entry) => (
          <Column key={entry.label} entry={entry} run={run} running={running} submit={submit} />
        ))}
      </div>
      <footer>
        <Decision {...props} />
      </footer>
    </>
  );
}

async function openLatest(desk: Workspace) {
  try {
    await openArena(desk, "");
  } catch (error) {
    desk.report(error);
  }
}

function useRun(desk: Workspace, initial: ArenaView) {
  const [run, setRun] = useState(initial.run);
  const [runs, setRuns] = useState(initial.runs);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (req: ArenaRequest) => {
    setBusy(true);
    setError("");
    try {
      const result = await desk.api.arena(req);
      setRun(result);
      if (req.action === "start") {
        setRuns((previous) => [result, ...previous]);
      }
    } catch (error_) {
      setError(errorText(error_));
    }
    setBusy(false);
  };
  useEffect(() => {
    let active = true;
    if (run && !busy) {
      void pollArena(desk.api, run, () => active, setRun);
    }
    return () => {
      active = false;
    };
  }, [busy, desk, run]);
  return { run, runs, error, busy, submit, reset: () => setRun(null) };
}

function Switcher({ run, runs, reset, submit }: ReturnType<typeof useRun>) {
  return (
    <div className="arena-runs">
      {run && (
        <button type="button" onClick={reset}>
          new
        </button>
      )}
      {runs.map((r) => (
        <button
          type="button"
          key={r.id}
          title={r.prompt}
          aria-pressed={run?.id === r.id}
          onClick={() => void submit({ action: "read", id: r.id })}
        >
          {r.id} · {r.prompt.slice(0, 30)}
        </button>
      ))}
    </div>
  );
}

function Dialog({ desk, initial, onClose }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const state = useRun(desk, initial);
  const { run, error, busy, submit } = state;
  const close = () => onClose(run?.id);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog
      ?.querySelector(`[data-letter="${initial.selected}"]`)
      ?.scrollIntoView({ inline: "nearest" });
    return () => dialog?.close();
  }, [initial]);
  return (
    <dialog className="arena" aria-label="blind agent arena" ref={ref} onCancel={close}>
      <header>
        <strong>blind agent arena</strong>
        <button type="button" aria-label="close" onClick={close}>
          <Icon name="close" />
        </button>
      </header>
      <fieldset disabled={busy}>
        <Switcher {...state} />
        {error && <p role="alert">{error}</p>}
        {run && <Compare desk={desk} close={close} submit={submit} run={run} />}
        {run === null && <Launch desk={desk} submit={submit} />}
      </fieldset>
    </dialog>
  );
}

export function Arena({ desk }: Props) {
  const [initial, setInitial] = useState<ArenaView | null>(null);
  const [current, setCurrent] = useState<string>();
  useEffect(() => registerArena(desk, { current, show: setInitial }), [desk, current]);
  const close = (id: string | undefined) => {
    setCurrent(id);
    setInitial(null);
  };
  return (
    <>
      <button
        type="button"
        title="blind agent arena"
        aria-label="arena"
        onClick={() => void openLatest(desk)}
      >
        A/B
      </button>
      {initial &&
        createPortal(<Dialog desk={desk} initial={initial} onClose={close} />, document.body)}
    </>
  );
}
