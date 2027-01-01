import type { KnownPullRequest, NewsState, PullRequestAlert, PullRequestNews } from "../types.ts";

export type NewsAnswer = Omit<NewsState, "known">;

/** How many pull requests an answer has at most. */
export const NEWS_LIMIT = 50;

/** After a longer break, such as sleep, everything that happened would be told at once. */
const BREAK_MS = 10 * 60 * 1000;
const MOST_ALERTS = 3;

function nameOf({ pr: { owner, repo, number } }: PullRequestNews) {
  return `${owner}/${repo}#${number}`;
}

export function isLogin(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase();
}

function follows(before: NewsState | null, answer: NewsAnswer): before is NewsState {
  return (
    before !== null &&
    isLogin(before.login, answer.login) &&
    Math.abs(answer.at - before.at) <= BREAK_MS
  );
}

/** What was known before stays while checks run, and for a pull request that this answer misses. */
function knownAfter(items: PullRequestNews[], before: NewsState["known"]): NewsState["known"] {
  const now = items.map((item): [string, KnownPullRequest] => {
    const { checks, head } = item;
    const name = nameOf(item);
    const isDone = checks === "passing" || checks === "failing";
    const settled = isDone ? `${head} ${checks}` : (before[name]?.settled ?? null);
    return [name, { item, settled }];
  });
  return { ...before, ...Object.fromEntries(now) };
}

function hasNewCommits(item: PullRequestNews, was: PullRequestNews | undefined, isOwn: boolean) {
  return !isOwn && item.reviewed && item.pushed && item.head !== was?.head;
}

function hasActivity(item: PullRequestNews, was: PullRequestNews | undefined) {
  return item.unread && !(was?.unread && was.updatedAt === item.updatedAt);
}

function activity(item: PullRequestNews, was: PullRequestNews | undefined, isOwn: boolean) {
  if (hasNewCommits(item, was, isOwn)) {
    return "new commits";
  }
  return hasActivity(item, was) ? "new activity" : null;
}

function checksDone({ item, settled }: KnownPullRequest, was: KnownPullRequest | undefined) {
  if (!settled || settled === was?.settled) {
    return null;
  }
  return item.checks === "passing" ? "checks passed" : "checks failed";
}

/** What the new list says about each pull request that the ones before didn't. */
function changes(before: NewsState, { items, login }: NewsAnswer, known: NewsState["known"]) {
  // A full list is cut at its end: one that wasn't in it can be old.
  const last = before.items[NEWS_LIMIT - 1]?.updatedAt ?? "";
  return items.flatMap((item): PullRequestAlert[] => {
    const name = nameOf(item);
    const [was, now] = [before.known[name], known[name]];
    if (!now || (!was && item.updatedAt <= last)) {
      return [];
    }
    const isOwn = isLogin(item.author, login);
    const news = [activity(item, was?.item, isOwn), isOwn && checksDone(now, was)].filter(Boolean);
    return news.length > 0 ? [{ login, pr: item.pr, text: `${name}: ${news.join(", ")}` }] : [];
  });
}

/** Keeps `answer` for the next call, and tells what a client that notifies has to show now. */
export function nextNews(before: NewsState | null, answer: NewsAnswer) {
  const isNext = follows(before, answer);
  const known = knownAfter(answer.items, isNext ? before.known : {});
  const found = isNext ? changes(before, answer, known) : [];
  const alerts: PullRequestAlert[] =
    found.length > MOST_ALERTS
      ? [{ login: answer.login, pr: null, text: `${found.length} pull requests have news` }]
      : found;
  const state: NewsState = { ...answer, known };
  return { state, alerts };
}
