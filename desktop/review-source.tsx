import { useState, useEffect, useLayoutEffect, useRef } from "react";

import type { ReviewSource } from "../src/types.ts";
import type { Workspace } from "./desk.ts";
import { IconButton } from "./icons.tsx";
import { useCommits } from "./review-data.ts";
import { source } from "./workflow-runs.ts";

interface SourceProps {
  desk: Workspace;
  current: ReviewSource;
}

function short(ref: string) {
  return /^[a-f0-9]{40,64}$/u.test(ref) ? ref.slice(0, 8) : ref;
}

interface RefProps {
  value: string;
  label: string;
  submit: (text: string) => void;
}

function RefField({ value, label, submit }: RefProps) {
  const [edit, setEdit] = useState<string>();
  const text = edit ?? short(value);
  return (
    <form
      className="review-ref"
      onSubmit={(event) => {
        event.preventDefault();
        submit(text === short(value) ? value : text.trim());
      }}
    >
      <input
        aria-label={label}
        title={value || label}
        value={text}
        placeholder={label}
        spellCheck={false}
        onChange={(event) => setEdit(event.target.value)}
      />
      <IconButton
        type="submit"
        label="go"
        icon="forward"
        disabled={!text.trim() && label === "commit id"}
      />
    </form>
  );
}

function usePicker({ desk, current }: SourceProps) {
  const { selected } = desk.snapshot();
  const cwd = source(desk)?.cwd ?? desk.snapshot().cwd;
  const { commits, problem } = useCommits(desk, selected);
  const [manual, setManual] = useState(false);
  const chosen = manual ? "commit" : current.kind;
  const commit = current.kind === "commit" ? current.commit : "";
  const base = (current.kind === "branch" && current.base) || "";
  const openCommit = (id: string) =>
    desk.openReview(
      { kind: "commit", cwd, commit: id },
      commits.length ? "branch commit" : "commit id",
    );
  useEffect(() => {
    if (manual && commits[0]) {
      desk.openReview({ kind: "commit", cwd, commit: commits[0].id }, "review source");
    }
  }, [manual, commits, desk, cwd]);
  const pick = (kind: string) => {
    setManual(false);
    if (kind === "turn") {
      desk.openReview({ kind, sessionId: selected }, "review source");
    }
    if (kind === "branch" || kind === "uncommitted") {
      desk.openReview({ kind, cwd }, "review source");
    }
    if (kind === "commit") {
      setManual(true);
    }
  };
  return { commits, problem, chosen, commit, base, pick, openCommit, cwd, selected };
}

function usePickerFocus(desk: Workspace, commits: ReturnType<typeof useCommits>["commits"]) {
  const focus = useRef(desk.snapshot().review?.focus);
  useLayoutEffect(() => {
    if (!focus.current) {
      return;
    }
    const field = document.querySelector<HTMLElement>(
      `.review-top [aria-label="${focus.current}"]`,
    );
    if (field && document.activeElement === document.body) {
      field.focus();
    }
    if (field || document.activeElement !== document.body) {
      focus.current = undefined;
    }
  }, [commits]);
}

export function SourcePicker({ desk, current }: SourceProps) {
  const picker = usePicker({ desk, current });
  const { chosen, base, pick, cwd, selected } = picker;
  usePickerFocus(desk, picker.commits);
  return (
    <>
      <select
        aria-label="review source"
        value={chosen}
        onChange={(event) => pick(event.target.value)}
      >
        <option value="uncommitted">uncommitted</option>
        <option value="branch">branch</option>
        <option value="commit">commit</option>
        {selected && <option value="turn">last turn</option>}
      </select>
      {chosen === "branch" && (
        <RefField
          value={base}
          label="base"
          submit={(name) =>
            desk.openReview({ kind: "branch", cwd, base: name || undefined }, "base")
          }
        />
      )}
      {chosen === "commit" && <Commit {...picker} />}
    </>
  );
}

function Commit({ commits, problem, commit, openCommit }: ReturnType<typeof usePicker>) {
  return (
    <>
      {problem && <span role="alert">{problem}</span>}
      {commits.length > 0 && (
        <select
          aria-label="branch commit"
          value={commit}
          onChange={(event) => openCommit(event.target.value)}
        >
          {!commits.some((c) => c.id === commit) && <option value={commit}>{short(commit)}</option>}
          {commits.map((c) => (
            <option key={c.id} value={c.id}>
              {short(c.id)} · {c.subject}
            </option>
          ))}
        </select>
      )}
      {!commits.length && <RefField value={commit} label="commit id" submit={openCommit} />}
    </>
  );
}
