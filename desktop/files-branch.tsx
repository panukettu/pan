import type { BranchReview } from "../src/client/client.ts";
import { shortCommit } from "../src/shared/git.ts";

/** A row of the branch review: a commit by its id (`name` is its subject), or a file its commits changed. */
export type BranchTarget =
  | { kind: "commit"; path: string; name: string }
  | { kind: "branch"; path: string };

interface Kinded {
  kind: string;
  path: string;
}

interface Props {
  review: BranchReview;
  selected: Kinded | null;
  select: (target: BranchTarget) => void;
}

function Commits({ review, selected, select }: Props) {
  return (
    <section>
      <h2>commits · {review.commits.length}</h2>
      {review.commits.map(({ id, subject }) => (
        <button
          type="button"
          key={id}
          title={subject}
          aria-label={`commit ${subject}`}
          aria-pressed={selected?.kind === "commit" && selected.path === id}
          onClick={() => select({ kind: "commit", path: id, name: subject })}
        >
          <small>{shortCommit(id)}</small>
          <span className="trim subject">{subject}</span>
        </button>
      ))}
    </section>
  );
}

function Changed({ review, selected, select }: Props) {
  return (
    <section>
      <h2>files · {review.files.length}</h2>
      {review.files.map(({ path, status }) => (
        <button
          type="button"
          key={path}
          title={path}
          aria-label={`branch ${path}`}
          aria-pressed={selected?.kind === "branch" && selected.path === path}
          onClick={() => select({ kind: "branch", path })}
        >
          <b data-status={status}>{status}</b>
          <span className="trim">{path}</span>
        </button>
      ))}
    </section>
  );
}

export function Branch(props: Props) {
  const { commits, files } = props.review;
  if (!commits.length) {
    return <p>no commits</p>;
  }
  return (
    <>
      <Commits {...props} />
      {files.length > 0 && <Changed {...props} />}
    </>
  );
}

type HeadingProps = Pick<Props, "review">;

export function BranchHeading({ review }: HeadingProps) {
  const { branch, base, baseCommit } = review;
  return (
    <div className="file-heading">
      <span className="trim" title={branch}>
        {branch}
      </span>
      <small>
        {base}@{shortCommit(baseCommit)}
      </small>
    </div>
  );
}
