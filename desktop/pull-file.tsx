import { useContext, type MouseEvent } from "react";

import type { LineAnchor } from "../src/types.ts";
import { actionTitle } from "./github.ts";
import { IconButton } from "./icons.tsx";
import { PullContext } from "./pull-session.ts";
import { SinceContext, useCommentable } from "./pull-since.ts";
import { position } from "./review-notes.ts";

interface FileProps {
  path: string;
}
function viewedLabel(viewed?: string) {
  return `${viewed === "changed" ? "changed · " : ""}mark ${viewed === "viewed" ? "unviewed" : "viewed"}`;
}
export function FileActions({ path }: FileProps) {
  const context = useContext(PullContext);
  const check = useContext(SinceContext);
  if (!context || check) {
    return null;
  }
  const { pull, discussion, session } = context;
  const viewed = discussion?.viewed[path];
  const action = { kind: "comment", on: { path }, body: "", pending: false } as const;
  const done = viewed === "viewed";
  return (
    <div className="pull-file">
      {pull?.canComment && (
        <IconButton
          label="comment on file"
          icon="comment"
          onClick={(event) => session.open(event.currentTarget, action, path)}
        />
      )}
      <IconButton
        title={actionTitle(session.pr, viewedLabel(viewed))}
        label={viewedLabel(viewed)}
        icon={done ? "passing" : "eye"}
        aria-pressed={done}
        disabled={session.locked}
        onClick={() => void session.write({ kind: "viewed", path, viewed: !done })}
      >
        {viewed === "changed" && "changed"}
      </IconButton>
    </div>
  );
}
interface RangeProps {
  range: LineAnchor;
  quote?: string;
}
export function LineAction({ range, quote }: RangeProps) {
  const state = useContext(PullContext);
  const allowed = useCommentable(range);
  if (!state?.pull?.canComment) {
    return null;
  }
  const add = (event: MouseEvent<HTMLButtonElement>) => {
    state.session.open(
      event.currentTarget,
      { kind: "comment", on: range, body: "", pending: false },
      position(range),
      range.side === "new" ? quote : undefined,
    );
  };
  return (
    <IconButton
      label="GitHub comment"
      className="review-add"
      icon="comment"
      title={allowed ? undefined : "select new lines in the pull request diff"}
      disabled={!allowed || quote === undefined}
      onClick={add}
    />
  );
}
