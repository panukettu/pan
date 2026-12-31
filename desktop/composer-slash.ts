import { useEffect, useMemo, useState } from "react";

import type { Followups } from "../src/client/client.ts";
import { queueChange } from "../src/shared/followups.ts";
import { applyMention, fileMatches, mentionAt, MentionFiles } from "../src/shared/mentions.ts";
import { isPermissionMode } from "../src/shared/modes.ts";
import {
  ARGUMENT,
  argumentChoices,
  commonPrefix,
  outputCommand,
  SLASH_COMMANDS,
  TYPING,
} from "../src/shared/slash.ts";
import { runSlash } from "./actions.ts";
import { openArena } from "./arena-command.ts";
import type { Offer, Outcome, Route, Suggestion } from "./composer-types.ts";
import type { Workspace } from "./desk.ts";
import { runWorkflow } from "./workflows.tsx";

export const SUGGESTIONS_ID = "composer-suggestions";

/** pan's composer commands as the desktop offers them: what each takes and does. */
export const COMMANDS = {
  ...SLASH_COMMANDS,
  settings: { usage: "", about: "appearance, keys and host settings" },
  archive: { usage: "", about: "archive or restore sessions and descendants" },
  usage: { usage: "", about: "show provider usage" },
  help: { usage: "", about: "search commands and shortcuts" },
  release: { usage: "", about: "release the selected session" },
} as const;

type Name = keyof typeof COMMANDS;
const NAMES = Object.keys(COMMANDS).filter((name): name is Name => Object.hasOwn(COMMANDS, name));
const WORKFLOWS = new Set(["ask", "consult", "handoff", "img", "chestrator"]);

const PROFILE =
  /^\/(?<name>new|ask|consult|handoff|allow) +(?<list>(?:[\w.@/-]+,)*)(?<arg>[\w.-]*)$/u;

function commandRows(draft: string, offer: Offer): Suggestion[] {
  const typing = TYPING.exec(draft)?.groups;
  if (!typing) {
    return [];
  }
  const head = typing["head"] ?? "";
  const sessionOnly = typing["own"] === "/";
  const prefix = sessionOnly ? "//" : "/";
  const own = sessionOnly ? [] : NAMES.filter((name) => name.startsWith(head));
  const theirs = offer.commands.filter(
    (c) => c.name.startsWith(head) && (sessionOnly || !Object.hasOwn(COMMANDS, c.name)),
  );
  return [
    ...own.map((name) => ({
      key: `pan:${name}`,
      label: `/${name}`,
      hint: COMMANDS[name].usage,
      about: COMMANDS[name].about,
      value: `/${name} `,
      session: false,
    })),
    ...theirs.map((c) => ({
      key: `session:${c.name}`,
      label: `${prefix}${c.name}`,
      hint: c.hint,
      about: c.description,
      value: `${prefix}${c.name} `,
      session: true,
    })),
  ];
}

function argumentRows(draft: string, offer: Offer) {
  const argument = ARGUMENT.exec(draft)?.groups;
  if (!argument) {
    return null;
  }
  const name = argument["name"] ?? "";
  const typed = argument["arg"] ?? "";
  const choices = argumentChoices(name, offer);
  if (choices.some((c) => c.value === typed)) {
    return [];
  }
  return choices
    .filter((c) => c.value.startsWith(typed))
    .map((c) => ({
      key: `${name}:${c.value}`,
      label: c.value,
      hint: "",
      about: c.about,
      value: `/${name} ${c.value} `,
      session: false,
    }));
}

function profileRows(draft: string, offer: Offer) {
  const profile = PROFILE.exec(draft)?.groups;
  if (!profile) {
    return null;
  }
  const typed = profile["arg"] ?? "";
  const head = `/${profile["name"] ?? ""} ${profile["list"] ?? ""}`;
  if (offer.profiles.includes(typed)) {
    return [];
  }
  return offer.profiles
    .filter((id) => id.startsWith(typed))
    .map((id) => ({
      key: `profile:${id}`,
      label: id,
      hint: "",
      about: "profile",
      value: `${head}${id}`,
      session: false,
    }));
}

interface FileList {
  cwd: string;
  paths: string[];
}

async function readFiles(
  cache: MentionFiles,
  desk: Workspace,
  cwd: string,
  show: (list: FileList) => void,
) {
  const paths = await cache.load(desk.api, cwd);
  show({ cwd, paths });
}

function useFileList(desk: Workspace, query: string, text: string) {
  const cache = useMemo(() => new MentionFiles(), []);
  const [list, setList] = useState<FileList>({ cwd: "", paths: [] });
  useEffect(() => {
    let current = true;
    if (query) {
      void readFiles(cache, desk, query, (next) => {
        if (current) {
          setList(next);
        }
      });
    }
    return () => {
      current = false;
    };
  }, [cache, desk, query, text]);
  return query === list.cwd ? list.paths : [];
}

function mentionFolder(desk: Workspace, fallback: string) {
  const { host, detail, connection } = desk.snapshot();
  if (!host?.capabilities.includes("files") || connection !== "connected") {
    return "";
  }
  return detail?.session.cwd ?? fallback;
}

export function useSuggestions(
  desk: Workspace,
  text: string,
  cursor: number,
  folder: string,
  offer: Offer,
) {
  const mention = mentionAt(text, cursor);
  const files = useFileList(desk, mention ? mentionFolder(desk, folder) : "", text);
  if (!mention) {
    const flags = desk.snapshot().host?.experimental;
    return suggest(text, offer).filter(
      (row) =>
        (row.key !== "pan:swarm" || flags?.swarmMap) && (row.key !== "pan:arena" || flags?.arena),
    );
  }
  const matches = fileMatches(files, mention.prefix);
  return matches.map((path): Suggestion => {
    const next = applyMention(text, mention, path);
    return {
      key: `file:${path}`,
      label: `@${path}`,
      hint: "",
      about: "",
      value: next.text,
      cursor: next.cursor,
      session: false,
    };
  });
}

/** Suggestions for the draft: argument values, profile names, else command names. */
export function suggest(draft: string, offer: Offer): Suggestion[] {
  return argumentRows(draft, offer) ?? profileRows(draft, offer) ?? commandRows(draft, offer);
}

/** The draft after tab: the unique suggestion, else the suggestions' common prefix. */
export function complete(draft: string, rows: Suggestion[]) {
  if (rows.length === 1) {
    return rows[0]?.value ?? draft;
  }
  const prefix = commonPrefix(rows.map((row) => row.value));
  return prefix.length > draft.length ? prefix : draft;
}

/** A highlighted suggestion that would change the draft. */
export function partial(draft: string, row: Suggestion | undefined) {
  return row !== undefined && row.value.trimEnd() !== draft.trimEnd();
}

function split(text: string) {
  const match = /^\/(?<head>\/?[^\s/]*)\s*(?<rest>[\s\S]*)$/u.exec(text.trim());
  return { head: match?.groups?.["head"] ?? "", rest: (match?.groups?.["rest"] ?? "").trim() };
}

function target(desk: Workspace) {
  const { detail } = desk.snapshot();
  if (!detail) {
    throw new Error("select a session first");
  }
  return detail;
}

async function setting(desk: Workspace, name: "model" | "effort", value: string) {
  const { session } = target(desk);
  await desk.api.configure({ id: session.id, [name]: value });
  return { done: true, notice: `${name} ${value}` };
}

async function perm(route: Route, arg: string) {
  if (!isPermissionMode(arg)) {
    throw new Error(`usage · /perm ${COMMANDS.perm.usage}`);
  }
  route.desk.setPermissions(arg);
  const { detail } = route.desk.snapshot();
  if (detail) {
    await route.desk.api.configure({ id: detail.session.id, permissions: arg });
  }
  return { done: true, notice: `permissions ${arg}` };
}

async function allow(desk: Workspace, arg: string) {
  const { session } = target(desk);
  const profiles = arg
    .split(/[,\s]+/u)
    .map((p) => p.trim())
    .filter(Boolean);
  if (profiles.length === 0) {
    if (!session.orchestrator) {
      throw new Error(`usage · /allow ${COMMANDS.allow.usage}`);
    }
    const shown = session.allowedProfiles?.join(", ") || "all";
    return { done: true, notice: `allowed profiles · ${shown}` };
  }
  await desk.api.configure({ id: session.id, allowedProfiles: profiles });
  return { done: true, notice: `allowed profiles · ${profiles.join(", ")}` };
}

async function cd({ desk, cwd }: Route, arg: string) {
  const next = await desk.api.resolveDir({ path: arg || "~", base: cwd });
  desk.setCwd(next);
  return { done: true, notice: `folder ${next}` };
}

async function sessionCommand(desk: Workspace, name: string, args: string, forced: boolean) {
  const { session, commands } = target(desk);
  if (!name || (!forced && commands.length && !commands.some((c) => c.name === name))) {
    throw new Error(`unknown command /${name} · //${name} sends it to the session`);
  }
  await desk.api.runCommand({ id: session.id, name, args });
  return { done: true, notice: `/${name}` };
}

async function followup(route: Route, head: string, rest: string): Promise<Outcome> {
  const { desk } = route;
  if (head === "steer") {
    if (!rest && !route.request.images?.length) {
      throw new Error("usage: /steer TEXT");
    }
    target(desk);
    return { done: await desk.submit({ ...route.request, text: rest }, "steer") };
  }
  return manageQueue(route, rest);
}

function queueCount(queue: Followups | undefined): Outcome {
  return { done: true, notice: `${queue?.messages.length ?? 0} queued` };
}

async function manageQueue({ desk, request }: Route, rest: string): Promise<Outcome> {
  if (!desk.snapshot().host?.capabilities.includes("followups")) {
    throw new Error("host does not support follow-ups");
  }
  const { session, followups } = target(desk);
  const change = queueChange(session.id, followups, rest);
  if (change) {
    await desk.api.updateQueue(change);
    return { done: true };
  }
  if (!rest && !request.images?.length) {
    return queueCount(followups);
  }
  return { done: await desk.submit({ ...request, text: rest }, "queue") };
}

async function tuneSetting(route: Route, head: "model" | "effort", rest: string): Promise<Outcome> {
  if (rest) {
    return setting(route.desk, head, rest);
  }
  route.pickModel();
  return { done: true };
}

async function own(route: Route, head: string, rest: string): Promise<Outcome | null> {
  if (head === "steer" || head === "queue") {
    return followup(route, head, rest);
  }
  if (head === "model" || head === "effort") {
    return tuneSetting(route, head, rest);
  }
  if (head === "perm") {
    return perm(route, rest);
  }
  if (head === "allow") {
    return allow(route.desk, rest);
  }
  return head === "cd" ? cd(route, rest) : null;
}

function toggleSwarm(desk: Workspace, rest: string) {
  const map = document.getElementById("swarm");
  if (!map) {
    throw new Error("Swarm map is off in settings · Experimental");
  }
  if (!desk.snapshot().selected) {
    throw new Error("Select a session first");
  }
  if (rest) {
    throw new Error("usage · /swarm");
  }
  map.togglePopover();
}

async function experimental(desk: Workspace, head: string, rest: string) {
  if (head === "arena") {
    await openArena(desk, rest);
    return true;
  }
  if (head === "swarm") {
    toggleSwarm(desk, rest);
    return true;
  }
  return false;
}

async function fallback(state: Route, head: string, rest: string): Promise<Outcome> {
  if (await experimental(state.desk, head, rest)) {
    return { done: true };
  }
  if (head === "agent-output") {
    const { agentOutput, notice } = outputCommand(state.desk.snapshot().agentOutput, rest);
    state.desk.setAgentOutput(agentOutput);
    return { done: true, notice };
  }
  const handled = await runSlash(state.desk, state.request);
  if (handled !== null) {
    return { done: handled };
  }
  return sessionCommand(state.desk, head, rest, false);
}

/** Runs a `!shell` line or a slash command: pan's own, a workflow, the app's, else the session's. */
export async function route(state: Route): Promise<Outcome> {
  const { head, rest } = split(state.request.text);
  if (state.request.text.trimStart().startsWith("!") || WORKFLOWS.has(head)) {
    return { done: await runWorkflow(state.desk, state.request, state.restore) };
  }
  if (head.startsWith("/")) {
    return sessionCommand(state.desk, head.slice(1), rest, true);
  }
  return (await own(state, head, rest)) ?? fallback(state, head, rest);
}
