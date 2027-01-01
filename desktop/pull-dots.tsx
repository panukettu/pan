import type { PullRequestSummary, PullRequestRef } from "../src/types.ts";
import { pullKey } from "./desk.ts";
import { statusText } from "./github.ts";
import { Icon } from "./icons.tsx";
import { usePullActivity } from "./pull-news.ts";
interface Props {
  pr?: PullRequestRef;
}
export function PullDots({ pr }: Props) {
  const { dots } = usePullActivity();
  const items = pr ? [dots.get(pullKey(pr))] : [...dots.values()];
  const unread = items.some((i) => i?.unread);
  const pushed = items.some((i) => i?.pushed);
  if (!unread && !pushed) {
    return null;
  }
  return (
    <span className="pull-dots">
      {unread && <span title="unread" />}
      {pushed && <span title="new commits" />}
    </span>
  );
}
type Status = PullRequestSummary["state" | "checks" | "decision"] | "skipped";
const statusIcons = {
  open: "pulls",
  draft: "draft",
  closed: "closed",
  merged: "merged",
  passing: "passing",
  failing: "failing",
  pending: "pending",
  skipped: "skipped",
  approved: "shield",
  changesRequested: "edit",
  reviewRequired: "ask",
} as const;
export function PullStatus({ value }: { value: Status }) {
  if (!value) {
    return null;
  }
  const label = statusText(value);
  return (
    <span role="img" aria-label={label} title={label} className={`pull-status ${value}`}>
      <Icon name={statusIcons[value]} size={15} />
    </span>
  );
}
