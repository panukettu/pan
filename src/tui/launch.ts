import { argumentChoices, takesEffort } from "../shared/slash.ts";
import type { StartAgent } from "../types.ts";
import { isLaunch } from "./composer.ts";
import type { Offer, Tuning } from "./slash.ts";
import { agentSpec, sessionOffer, type TuiState } from "./state.ts";

export function launchCoordinator(state: TuiState): StartAgent {
  return state.orchestrateAgent ?? state.panchestrator;
}

/** The agent the model and effort keys change: the coordinator; of new sessions the one picked, else the first. */
function tunedAgent(state: TuiState) {
  const { focus, newAgents, profilePick, profiles } = state;
  if (focus !== "new") {
    return launchCoordinator(state);
  }
  return profilePick === null
    ? newAgents[0]
    : newAgents.find((agent) => agent.profile === profiles[profilePick]);
}

function agentOffer({ catalog }: TuiState, agent: StartAgent | undefined): Offer {
  const models = catalog[agent?.profile ?? ""] ?? [];
  return { launch: true, commands: [], models, model: agent?.model ?? null };
}

/** What the composer's slash commands can take: a launch its agent's models, else what the selected session offers. */
export function composerOffer(state: TuiState) {
  return isLaunch(state.focus) ? agentOffer(state, tunedAgent(state)) : sessionOffer(state);
}

function replaceAgent(state: TuiState, agent: StartAgent, next: StartAgent) {
  if (state.focus === "new") {
    state.newAgents = state.newAgents.map((a) => (a === agent ? next : a));
  } else {
    state.orchestrateAgent = next;
  }
}

function agentWith(profile: string, model = "", effort = ""): StartAgent {
  return { profile, ...(model && { model }), ...(effort && { effort }) };
}

/** Sets the launch's model or effort ("" clears it); an effort the new model doesn't take goes. */
export function tuneLaunch(state: TuiState, name: Tuning, value: string) {
  const agent = tunedAgent(state);
  if (!agent) {
    return;
  }
  const { profile, model, effort = "" } = agent;
  if (name === "effort") {
    replaceAgent(state, agent, agentWith(profile, model, value));
    return;
  }
  const keeps = takesEffort(state.catalog[profile] ?? [], value || null, effort);
  replaceAgent(state, agent, agentWith(profile, value, keeps ? effort : ""));
}

/** The value `delta` after `current`, around; an unknown `current` counts as the first. */
function stepIn(values: string[], current: string, delta: number) {
  const at = Math.max(0, values.indexOf(current));
  return values[(at + delta + values.length) % values.length] ?? "";
}

function currentTuning(name: Tuning, { model, effort = "" }: StartAgent, { models }: Offer) {
  const running = models.find((m) => m.name === model || m.id === model);
  return name === "model" ? (running?.name ?? "") : effort;
}

/** Steps through what the profile offers, its own default ("") first. */
export function stepTuning(state: TuiState, name: Tuning, delta: number) {
  const agent = tunedAgent(state);
  if (!agent) {
    state.notice = "space selects the profile first";
    return;
  }
  const offer = agentOffer(state, agent);
  const values = argumentChoices(name, offer).map((choice) => choice.value);
  state.notice = values.length > 0 ? "" : `no ${name} known for ${agentSpec(agent)}`;
  if (values.length > 0) {
    tuneLaunch(state, name, stepIn(["", ...values], currentTuning(name, agent, offer), delta));
  }
}

export function stepLaunchProfile(state: TuiState, delta: number) {
  const current = state.focus === "new" ? state.newAgents[0] : launchCoordinator(state);
  const profile = stepIn(state.profiles, current?.profile ?? "", delta);
  if (!profile) {
    return;
  }
  if (state.focus === "new") {
    state.newAgents = [state.newAgents.find((a) => a.profile === profile) ?? { profile }];
  } else {
    state.orchestrateAgent = profile === state.panchestrator.profile ? null : { profile };
  }
}
