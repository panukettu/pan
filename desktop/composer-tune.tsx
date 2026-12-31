import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";

import type {
  ConfigureRequest,
  PermissionMode,
  Profile,
  SessionDetail,
  SessionInfo,
  SessionModel,
  StartAgent,
} from "../src/client/client.ts";
import { modelName } from "../src/shared/format.ts";
import { effortsOf } from "../src/shared/slash.ts";
import { agentLabel, MODES } from "./composer-draft.ts";
import { title, type Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";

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

interface Choice {
  value: string;
  label: string;
}

function optionRows(options: Choice[]) {
  return options.map((option) => (
    <option key={option.value} value={option.value}>
      {option.label}
    </option>
  ));
}

interface FieldProps {
  name: "model" | "effort";
  value?: string;
  options: Choice[];
  manual: boolean;
  onChange: (value: string) => void;
  onBlur: (event: FocusEvent) => void;
  onKeyDown: (event: KeyboardEvent) => void;
}

function Field({ name, value = "", options, manual, onChange, onBlur, onKeyDown }: FieldProps) {
  const id = useId();
  const control = { "aria-label": name, value, onBlur, onKeyDown };
  return (
    <label className="tune-field">
      <span>{name}</span>
      {manual ? (
        <>
          <input
            {...control}
            list={id}
            placeholder="default"
            spellCheck={false}
            onChange={(event) => onChange(event.target.value.trim())}
          />
          <datalist id={id}>{optionRows(options)}</datalist>
        </>
      ) : (
        <select
          {...control}
          disabled={!options.length}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">default</option>
          {value && !options.some((option) => option.value === value) && (
            <option value={value}>{value}</option>
          )}
          {optionRows(options)}
        </select>
      )}
    </label>
  );
}

interface TuneProps {
  desk: Workspace;
  profile: Profile;
  agent: StartAgent;
  trigger: RefObject<HTMLButtonElement | null>;
  onChange: (agent: StartAgent) => void;
  onClose: () => void;
}

function positionTune(panel: HTMLFieldSetElement, chip: HTMLElement) {
  const { left, bottom } = chip.getBoundingClientRect();
  panel.style.left = `${Math.max(8, Math.min(left, innerWidth - panel.offsetWidth - 8))}px`;
  panel.style.top = `${bottom + 6}px`;
}

function followChip(panel: HTMLFieldSetElement, chip: HTMLElement, strip: HTMLElement) {
  const place = () => positionTune(panel, chip);
  chip.scrollIntoView({ block: "nearest", inline: "nearest" });
  panel.showPopover();
  place();
  const observer = new ResizeObserver(place);
  observer.observe(chip);
  observer.observe(strip);
  strip.addEventListener("scroll", place);
  return () => {
    observer.disconnect();
    strip.removeEventListener("scroll", place);
    panel.hidePopover();
  };
}

function dismissAway(panel: HTMLFieldSetElement, trigger: HTMLElement, onClose: () => void) {
  const away = (event: Event) => {
    const target = event.target instanceof Node ? event.target : null;
    if (!panel.contains(target) && !trigger.contains(target)) {
      onClose();
    }
  };
  document.addEventListener("pointerdown", away, true);
  return () => document.removeEventListener("pointerdown", away, true);
}

function useTunePanel({ trigger, onClose }: TuneProps, manual: boolean) {
  const box = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    const panel = box.current;
    const chip = trigger.current?.closest<HTMLElement>(".agent");
    const strip = chip?.closest<HTMLElement>(".agents");
    return panel && chip && strip ? followChip(panel, chip, strip) : undefined;
  }, [trigger]);
  useLayoutEffect(() => {
    box.current?.querySelector<HTMLElement>("input, select")?.focus({ preventScroll: true });
  }, [manual]);
  useEffect(() => {
    const panel = box.current;
    const button = trigger.current;
    return panel && button ? dismissAway(panel, button, onClose) : undefined;
  }, [trigger, onClose]);
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget && !box.current?.contains(event.relatedTarget)) {
      onClose();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" || (manual && event.key === "Enter")) {
      event.preventDefault();
      onClose();
      trigger.current?.focus();
    }
  };
  return { box, shared: { manual, onBlur, onKeyDown } };
}

/** The profile's catalog; null while it loads, empty when the host has none. */
function useLaunchModels(desk: Workspace, profile: string) {
  const [models, setModels] = useState<SessionModel[] | null>(null);
  const { connection } = desk.snapshot();
  useEffect(() => {
    let active = true;
    const load = async () => {
      let catalog: Record<string, SessionModel[]> = {};
      try {
        catalog = await desk.api.catalog();
      } catch {
        // Manual entry stays available when the host has no catalog.
      }
      if (active) {
        setModels(catalog[profile] ?? []);
      }
    };
    if (connection === "connected") {
      void load();
    }
    return () => {
      active = false;
    };
  }, [desk, profile, connection]);
  return connection === "connected" ? models : [];
}

function modelChoices(models: SessionModel[], profile: Profile, sessions: SessionInfo[]) {
  const choices = models.map((m) => ({ value: m.name, label: m.label || m.name }));
  const known = new Set(models.flatMap((m) => [m.name, m.id]));
  const seen = sessions.filter((s) => s.profile === profile.id).map((s) => s.model);
  for (const value of new Set([profile.model, ...seen])) {
    if (value && !known.has(value)) {
      choices.push({ value, label: value });
    }
  }
  return choices;
}

function launchAgent(
  profile: Profile,
  models: SessionModel[],
  model?: string,
  effort?: string,
): StartAgent {
  const agent: StartAgent = { profile: profile.id };
  if (model) {
    agent.model = model;
  }
  const efforts = effortsOf(models, agent.model ?? profile.model ?? null);
  if (effort && (!models.length || efforts.includes(effort))) {
    agent.effort = effort;
  }
  return agent;
}

function catalogName(models: SessionModel[], model?: string) {
  return models.find((m) => m.name === model || m.id === model)?.name ?? model;
}

function useReconcile(models: SessionModel[] | null, { profile, agent, onChange }: TuneProps) {
  useEffect(() => {
    if (!models?.length) {
      return;
    }
    const next = launchAgent(profile, models, catalogName(models, agent.model), agent.effort);
    if (next.model !== agent.model || next.effort !== agent.effort) {
      onChange(next);
    }
  }, [models, profile, agent, onChange]);
}

function Tune(props: TuneProps) {
  const { desk, profile, agent, onChange } = props;
  const loaded = useLaunchModels(desk, profile.id);
  const models = loaded ?? [];
  const { box, shared } = useTunePanel(props, loaded?.length === 0);
  useReconcile(loaded, props);
  const efforts = effortsOf(models, agent.model ?? profile.model ?? null);
  return (
    <fieldset className="tune" popover="manual" ref={box} aria-label={`${agent.profile} launch`}>
      <Field
        {...shared}
        name="model"
        value={agent.model}
        options={modelChoices(models, profile, desk.snapshot().sessions)}
        onChange={(model) => onChange(launchAgent(profile, models, model, agent.effort))}
      />
      <Field
        {...shared}
        name="effort"
        value={agent.effort}
        options={efforts.map((value) => ({ value, label: value }))}
        onChange={(effort) => onChange(launchAgent(profile, models, agent.model, effort))}
      />
    </fieldset>
  );
}

interface ChipProps {
  profile: Profile;
  desk: Workspace;
  agents: StartAgent[];
  onChange: (agents: StartAgent[]) => void;
  tuning: boolean;
  onTuning: (open: boolean) => void;
}

interface TuningProps extends Pick<ChipProps, "desk" | "profile" | "tuning" | "onTuning"> {
  agent: StartAgent;
  update: (next: StartAgent) => void;
}

function Tuning({ profile, desk, agent, update, tuning, onTuning }: TuningProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const label = agentLabel(agent);
  return (
    <>
      <button
        type="button"
        className="tune-toggle"
        ref={trigger}
        aria-label={`tune ${profile.id}`}
        aria-expanded={tuning}
        title="model and effort for this launch"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onTuning(!tuning)}
      >
        {label ? (
          <span className="trim" title={label}>
            {label}
          </span>
        ) : (
          <Icon name="down" size={13} />
        )}
      </button>
      {tuning && (
        <Tune
          trigger={trigger}
          agent={agent}
          desk={desk}
          profile={profile}
          onChange={update}
          onClose={() => onTuning(false)}
        />
      )}
    </>
  );
}

function Chip({ agents, onChange, ...props }: ChipProps) {
  const { profile } = props;
  const agent = agents.find((entry) => entry.profile === profile.id);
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
        <Tuning
          {...props}
          agent={agent}
          update={(next) => onChange(agents.map((entry) => (entry === agent ? next : entry)))}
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
  const { profiles } = desk.snapshot();
  return (
    <div className="agents" role="group" aria-label="profiles">
      {profiles.map((profile) => (
        <Chip
          key={profile.id}
          profile={profile}
          desk={desk}
          agents={agents}
          onChange={onChange}
          tuning={tuning === profile.id}
          onTuning={(open) => onTuning(open ? profile.id : "")}
        />
      ))}
    </div>
  );
}

interface PickProps {
  label: string;
  value: string;
  options: Choice[];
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
        {optionRows(options)}
      </select>
    </label>
  );
}

async function configure(desk: Workspace, id: string, change: Omit<ConfigureRequest, "id">) {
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

function useAllowedPopover(
  open: boolean,
  trigger: RefObject<HTMLButtonElement | null>,
  onClose: () => void,
) {
  const box = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    const panel = box.current;
    const button = trigger.current;
    if (!open || !panel || !button) {
      return undefined;
    }
    panel.showPopover();
    positionTune(panel, button);
    return () => panel.hidePopover();
  }, [open, trigger]);
  useEffect(() => {
    const panel = box.current;
    const button = trigger.current;
    return open && panel && button ? dismissAway(panel, button, onClose) : undefined;
  }, [open, trigger, onClose]);
  return box;
}

function toggleAllowed(current: string[], all: Profile[], id: string) {
  const next = current.includes(id)
    ? current.filter((item) => item !== id)
    : all.map((p) => p.id).filter((pid) => pid === id || current.includes(pid));
  return next.length > 0 ? next : null;
}

interface AllowedPanelProps {
  desk: Workspace;
  session: SessionInfo;
  profiles: Profile[];
  active: string[];
  box: RefObject<HTMLFieldSetElement | null>;
}

function AllowedPanel({ desk, session, profiles, active, box }: AllowedPanelProps) {
  return (
    <fieldset
      className="tune allow-panel"
      popover="manual"
      ref={box}
      aria-label="allowed worker profiles"
    >
      {profiles.map((profile) => {
        const checked = active.includes(profile.id);
        return (
          <label key={profile.id} className="allow-option">
            <input
              type="checkbox"
              checked={checked}
              disabled={checked && active.length === 1}
              onChange={() => {
                const next = toggleAllowed(active, profiles, profile.id);
                if (next) {
                  void configure(desk, session.id, { allowedProfiles: next });
                }
              }}
            />
            <Mark provider={profile.provider} />
            <span>{profile.id}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

function AllowedPick({ desk, session }: { desk: Workspace; session: SessionInfo }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const box = useAllowedPopover(open, trigger, () => setOpen(false));
  const { profiles } = desk.snapshot();
  if (!session.orchestrator || profiles.length === 0) {
    return null;
  }
  const active = session.allowedProfiles ?? profiles.map((p) => p.id);
  const label = active.length === profiles.length ? "all" : active.join(", ");
  return (
    <>
      <button
        type="button"
        className="pick"
        ref={trigger}
        aria-label="allowed worker profiles"
        aria-expanded={open}
        title={`allowed worker profiles · ${label}`}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="trim">workers · {label}</span>
      </button>
      {open && (
        <AllowedPanel desk={desk} session={session} profiles={profiles} active={active} box={box} />
      )}
    </>
  );
}

/** The target's profile and live model and effort pickers. */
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
          <AllowedPick desk={props.desk} session={session} />
        </>
      )}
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
