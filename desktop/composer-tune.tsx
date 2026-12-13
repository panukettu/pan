import { useEffect, useId, useRef, useState, type FocusEvent, type RefObject } from "react";

import type {
  PermissionMode,
  Profile,
  SessionDetail,
  SessionInfo,
  StartAgent,
} from "../src/client/client.ts";
import { contextPercent, modelName } from "../src/shared/format.ts";
import { agentLabel, MODES } from "./composer-draft.ts";
import { effortsOf } from "./composer-slash.ts";
import { title, type Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

interface ModeProps {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
}

export function Mode({ value, onChange }: ModeProps) {
  return (
    <label className={`mode mode-${value}`} title={`permissions · ${value}`}>
      <Icon name="shield" size={15} />
      {value}
      <select
        aria-label="permissions"
        value={value}
        onChange={(event) => {
          const mode = MODES.find((entry) => entry === event.target.value);
          if (mode) {
            onChange(mode);
          }
        }}
      >
        {MODES.map((mode) => (
          <option key={mode}>{mode}</option>
        ))}
      </select>
    </label>
  );
}

function withSetting(agent: StartAgent, name: "model" | "effort", value: string): StartAgent {
  const model = name === "model" ? value : agent.model;
  const effort = name === "effort" ? value : agent.effort;
  return { profile: agent.profile, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

interface FieldProps {
  name: "model" | "effort";
  agent: StartAgent;
  options: string[];
  onChange: (agent: StartAgent) => void;
  onClose: (event?: FocusEvent) => void;
}

function Field({ name, agent, options, onChange, onClose }: FieldProps) {
  const id = useId();
  return (
    <label className="tune-field">
      <span>{name}</span>
      <input
        aria-label={name}
        list={id}
        placeholder="default"
        spellCheck={false}
        value={agent[name] ?? ""}
        onChange={(event) => onChange(withSetting(agent, name, event.target.value.trim()))}
        onBlur={onClose}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      />
      <datalist id={id}>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </datalist>
    </label>
  );
}

interface TuneProps {
  agent: StartAgent;
  models: string[];
  onChange: (agent: StartAgent) => void;
  onClose: () => void;
}

function Tune({ agent, models, onChange, onClose }: TuneProps) {
  const box = useRef<HTMLFieldSetElement>(null);
  useEffect(() => box.current?.querySelector("input")?.focus(), []);
  const close = (event?: FocusEvent) => {
    if (!event || !box.current?.contains(event.relatedTarget)) {
      onClose();
    }
  };
  const shared = { agent, onChange, onClose: close };
  return (
    <fieldset className="tune" ref={box} aria-label={`${agent.profile} launch`}>
      <Field name="model" options={models} {...shared} />
      <Field name="effort" options={EFFORTS} {...shared} />
    </fieldset>
  );
}

/** Models seen on this profile's sessions, and the one its config names. */
function knownModels(profile: Profile, sessions: SessionInfo[]) {
  const seen = sessions.filter((s) => s.profile === profile.id).map((s) => s.model);
  return [...new Set([profile.model, ...seen].filter((model): model is string => Boolean(model)))];
}

interface ChipProps {
  profile: Profile;
  sessions: SessionInfo[];
  agents: StartAgent[];
  onChange: (agents: StartAgent[]) => void;
  tuning: boolean;
  onTuning: (open: boolean) => void;
}

function Chip({ profile, sessions, agents, onChange, tuning, onTuning }: ChipProps) {
  const agent = agents.find((entry) => entry.profile === profile.id);
  const label = agent ? agentLabel(agent) : "";
  const toggle = () =>
    onChange(
      agent ? agents.filter((entry) => entry !== agent) : [...agents, { profile: profile.id }],
    );
  return (
    <span className={agent ? "agent on" : "agent"}>
      <button type="button" aria-pressed={Boolean(agent)} onClick={toggle}>
        <Mark provider={profile.provider} />
        {profile.id}
      </button>
      {agent && (
        <button
          type="button"
          className="tune-toggle"
          aria-label={`tune ${profile.id}`}
          aria-expanded={tuning}
          title="model and effort for this launch"
          onClick={() => onTuning(!tuning)}
        >
          {label ? <span>{label}</span> : <Icon name="down" size={13} />}
        </button>
      )}
      {agent && tuning && (
        <Tune
          agent={agent}
          models={knownModels(profile, sessions)}
          onChange={(next) => onChange(agents.map((entry) => (entry === agent ? next : entry)))}
          onClose={() => onTuning(false)}
        />
      )}
    </span>
  );
}

interface AgentsProps {
  desk: Workspace;
  agents: StartAgent[];
  onChange: (agents: StartAgent[]) => void;
  tuning: string;
  onTuning: (profile: string) => void;
}

export function Agents({ desk, agents, onChange, tuning, onTuning }: AgentsProps) {
  const { profiles, sessions } = desk.snapshot();
  return (
    <div className="agents" role="group" aria-label="profiles">
      {profiles.map((profile) => (
        <Chip
          key={profile.id}
          profile={profile}
          sessions={sessions}
          agents={agents}
          onChange={onChange}
          tuning={tuning === profile.id}
          onTuning={(open) => onTuning(open ? profile.id : "")}
        />
      ))}
    </div>
  );
}

function level(percent: number) {
  if (percent >= 80) {
    return "high";
  }
  return percent >= 50 ? "mid" : "low";
}

function tokens(count: number) {
  return count >= 1000 ? `${Math.round(count / 100) / 10}k` : String(count);
}

/** Context fill as a meter; just the tokens used while the model's window is unknown. */
function Context({ session }: { session: SessionInfo }) {
  const { context } = session;
  const percent = contextPercent(context);
  if (!context) {
    return null;
  }
  if (percent === null) {
    return (
      <span className="context" title={`context ${tokens(context.usedTokens)} tokens`}>
        {tokens(context.usedTokens)}
      </span>
    );
  }
  return (
    <span
      className={`context ${level(percent)}`}
      role="meter"
      aria-label="context"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
      title={`context ${tokens(context.usedTokens)} of ${tokens(context.windowTokens ?? 0)} tokens`}
    >
      <span className="fill" style={{ inlineSize: `${Math.max(percent, 2)}%` }} />
      <span className="value">{Math.round(percent)}%</span>
    </span>
  );
}

interface PickProps {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  selectRef?: RefObject<HTMLSelectElement | null>;
}

function Pick({ label, value, options, onChange, selectRef }: PickProps) {
  const shown = options.find((option) => option.value === value)?.label ?? value;
  const known = options.some((option) => option.value === value);
  return (
    <label className="pick" title={label}>
      <span className="trim">{shown || label}</span>
      <select
        ref={selectRef}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {!known && <option value={value}>{shown || label}</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

async function configure(desk: Workspace, id: string, change: Record<string, string>) {
  try {
    await desk.api.configure({ id, ...change });
  } catch (error) {
    desk.report(error);
  }
}

interface SessionTuneProps {
  desk: Workspace;
  detail: SessionDetail;
  modelRef: RefObject<HTMLSelectElement | null>;
}

function ModelPick({ desk, detail, modelRef }: SessionTuneProps) {
  const { session, models } = detail;
  const current = models.find((m) => m.name === session.model || m.id === session.model);
  if (!models.length) {
    return session.model ? <span className="trim">{modelName(session.model)}</span> : null;
  }
  return (
    <Pick
      label="model"
      value={current?.name ?? session.model ?? ""}
      selectRef={modelRef}
      options={models.map((m) => ({ value: m.name, label: m.label || m.name }))}
      onChange={(value) => void configure(desk, session.id, { model: value })}
    />
  );
}

function EffortPick({ desk, detail }: Omit<SessionTuneProps, "modelRef">) {
  const { session, models } = detail;
  const current = models.find((m) => m.name === session.model || m.id === session.model);
  const efforts = effortsOf(models, current?.name ?? session.model);
  if (!efforts.length) {
    return session.effort ? <span>{session.effort}</span> : null;
  }
  return (
    <Pick
      label="effort"
      value={session.effort ?? ""}
      options={efforts.map((value) => ({ value, label: value }))}
      onChange={(value) => void configure(desk, session.id, { effort: value })}
    />
  );
}

/** The target's profile, live model and effort pickers, and context fill. */
export function SessionTune(props: SessionTuneProps) {
  const { session } = props.detail;
  const locked = session.transcriptOnly || session.busyElsewhere;
  return (
    <div className="identity">
      <Mark provider={session.provider} />
      <span className="profile">{session.profile}</span>
      {locked ? (
        <span className="trim">{[session.model, session.effort].filter(Boolean).join(" · ")}</span>
      ) : (
        <>
          <ModelPick {...props} />
          <EffortPick desk={props.desk} detail={props.detail} />
        </>
      )}
      <Context session={session} />
    </div>
  );
}

function recipientNames(desk: Workspace) {
  const { marked, sessions } = desk.snapshot();
  return marked.map((id) => {
    const session = sessions.find((s) => s.id === id);
    return { id, name: session ? `${session.profile} · ${title(session)}` : id };
  });
}

/** The marked sessions a message goes to, and a way to clear them. */
export function Recipients({ desk }: { desk: Workspace }) {
  const [open, setOpen] = useState(false);
  const names = recipientNames(desk);
  return (
    <div className="recipients">
      <button
        type="button"
        className="marked"
        aria-expanded={open}
        title={names.map((entry) => entry.name).join("\n")}
        onClick={() => setOpen(!open)}
      >
        → {names.length} marked
      </button>
      <button
        type="button"
        className="clear"
        aria-label="clear marks"
        onClick={() => desk.mark([])}
      >
        <Icon name="close" size={13} />
      </button>
      {open && (
        <ul aria-label="recipients">
          {names.map((entry) => (
            <li key={entry.id} className="trim">
              {entry.name}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
