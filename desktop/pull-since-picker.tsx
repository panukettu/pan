import { useContext, useEffect, useState } from "react";

import type { Review } from "../src/types.ts";
import { commentTime, statusText } from "./github.ts";
import { SinceContext, type useSince } from "./pull-since.ts";

export function SincePicker({ reviews, selected, select, start }: ReturnType<typeof useSince>) {
  if (!reviews.length) {
    return null;
  }
  return (
    <select
      className="pull-since"
      aria-label="start from review"
      title="changes since my last review"
      value={selected?.comment.ref.id ?? ""}
      onChange={(event) => {
        const id = event.target.value;
        if (id === "latest") {
          start();
        } else {
          select(id);
        }
      }}
    >
      <option value="">all changes</option>
      <option value="latest">changes since my last review</option>
      <optgroup label="my reviews">
        {reviews.map(({ comment, state, head }) => (
          <option key={comment.ref.id} value={comment.ref.id}>
            since {head?.slice(0, 10) ?? "missing commit"} · {commentTime(comment.at)} ·{" "}
            {statusText(state)}
          </option>
        ))}
      </optgroup>
    </select>
  );
}

function useFullPaths(needed: boolean) {
  const full = useContext(SinceContext)?.full;
  const [snapshot, setSnapshot] = useState<Review>();
  useEffect(() => {
    if (!needed || !full) {
      return undefined;
    }
    let live = true;
    const load = async () => {
      const review = await full();
      if (live) {
        setSnapshot(review);
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [full, needed]);
  return new Set(snapshot?.files.map((file) => file.path));
}
export function MixedFiles({ mixed = [], files }: Pick<Review, "files" | "mixed">) {
  const since = useContext(SinceContext);
  const patches = new Set(files.map((f) => f.path));
  const full = useFullPaths(mixed.some((path) => !patches.has(path)));
  return (
    <div className="review-unreadable review-mixed">
      {mixed.map((path) => (
        <p key={path}>
          <bdi>{path}</bdi> ·{" "}
          {patches.has(path)
            ? "may include changes from the base branch"
            : "both sides changed this file. This comparison can’t show the resolution."}{" "}
          {!patches.has(path) && full.has(path) && since && (
            <button
              type="button"
              aria-label={`open ${path} in all changes`}
              onClick={() => since.openFile(path)}
            >
              open in all changes
            </button>
          )}
        </p>
      ))}
    </div>
  );
}
