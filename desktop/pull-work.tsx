import { useState } from "react";

import type { StartRequest } from "../src/types.ts";
import { PullConfirm } from "./pull-confirm.tsx";
import { usePullField } from "./pull-fields.ts";
import { usePR } from "./pull-session.ts";

function canLaunch(profile: string, folder: string, task: string) {
  return Boolean(profile && folder.trim() && task.trim());
}
function useAgent() {
  const { session } = usePR();
  const { profiles, detail } = session.desk.snapshot();
  const current = profiles.find((p) => p.id === detail?.session.profile) ?? profiles[0];
  const [profile, setProfile] = useState(current?.id ?? "");
  return { profiles, profile, setProfile };
}
function useWork() {
  const { session, pull } = usePR();
  const { desk, pr } = session;
  const { detail, cwd, launchPermissions } = desk.snapshot();
  const { profiles, profile, setProfile } = useAgent();
  const folder = usePullField("folder", detail?.session.cwd ?? cwd);
  const task = usePullField("task", "");
  const request: StartRequest = {
    cwd: folder.value,
    agents: [{ profile }],
    text: task.value,
    permissions: launchPermissions,
    worktree: "worktree",
    pr: { pr, head: pull.head },
  };
  const disabled =
    !canLaunch(profile, folder.value, task.value) || desk.sending() || session.locked;
  const start = async () => {
    if (await desk.launch(request)) {
      folder.reset();
      task.reset();
    }
  };
  return { profiles, profile, setProfile, folder, task, request, start, disabled };
}
function Start({ request, start, disabled, profile }: ReturnType<typeof useWork>) {
  const { pull } = usePR();
  if (pull.headRef === "gone") {
    return <p>Head repository unavailable.</p>;
  }
  if (!pull.headBranch.includes(":")) {
    return (
      <button
        type="button"
        className="pull-primary"
        disabled={disabled}
        onClick={() => void start()}
      >
        start session
      </button>
    );
  }
  return (
    <PullConfirm
      label="start session on fork"
      identity={request}
      disabled={disabled}
      confirm={() => void start()}
    >
      <p>
        This session can run a stranger’s code and use the fork’s agent instructions and settings.
      </p>
      <p>
        <bdi>{request.cwd}</bdi> · <bdi>{profile}</bdi> · {request.permissions}
      </p>
      <pre>{request.text}</pre>
    </PullConfirm>
  );
}
export function Work() {
  const work = useWork();
  const { profiles, profile, setProfile, folder, task, request } = work;
  const { pull } = usePR();
  return (
    <section className="pull-reading pull-form">
      <strong>
        New worktree · <bdi>{pull.headBranch}</bdi> · {pull.head.slice(0, 10)}
      </strong>
      <label>
        clone folder
        <input value={folder.value} onChange={(e) => folder.set(e.target.value)} />
      </label>
      <label>
        agent
        <select value={profile} onChange={(e) => setProfile(e.target.value)}>
          {profiles.map((p) => (
            <option key={p.id}>{p.id}</option>
          ))}
        </select>
      </label>
      <p>permissions · {request.permissions}</p>
      <label>
        task
        <textarea rows={5} value={task.value} onChange={(e) => task.set(e.target.value)} />
      </label>
      <Start {...work} />
    </section>
  );
}
