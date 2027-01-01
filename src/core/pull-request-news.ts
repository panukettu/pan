import { NEWS_LIMIT } from "../shared/pull-request-news.ts";
import type {
  GitHubResult,
  PullRequestNews,
  PullRequestSummary,
  SeenPullRequest,
} from "../types.ts";
import { OBJECT_ID } from "./branch-review.ts";
import { checkLogin, graphql, type Operation, resultOf } from "./github.ts";
import { type Page, type RawSummary, SUMMARY } from "./pull-request-queries.ts";
import { checkRef, isPullRequest, summary } from "./pull-requests.ts";
import type { Store } from "./store.ts";

const FRESH_MS = 60_000;
const QUERY =
  "is:pr is:open archived:false sort:updated-desc (involves:@me OR review-requested:@me OR reviewed-by:@me)";

interface RawNews extends RawSummary {
  headRefOid: string;
  isReadByViewer: boolean | null;
  /** the account's last review that isn't a draft; null for its commit once GitHub no longer has that */
  lastSubmitted: { nodes: ({ commit: { oid: string } | null } | null)[] | null } | null;
}

type RawPage = Page<RawNews | Record<string, never>>;

const NEWS: Operation<{ search?: RawPage | null }, RawPage> = {
  document: `query News($query:String!,$login:String!){
    search(query:$query,type:ISSUE_ADVANCED,first:${NEWS_LIMIT}){
    nodes{... on PullRequest{${SUMMARY} headRefOid isReadByViewer
      lastSubmitted:reviews(last:1,author:$login,
        states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]){nodes{commit{oid}}}}}}}`,
  find: (data) => data.search,
};

/** Apart from what was seen in Pan, which can change before GitHub is asked again. */
interface Item extends PullRequestSummary {
  head: string;
  unreadThere: boolean;
  review: { commit: string | null } | null;
}

function itemOf(login: string, raw: RawNews): Item {
  const { headRefOid: head, isReadByViewer, lastSubmitted } = raw;
  const [review] = lastSubmitted?.nodes ?? [];
  return {
    ...summary(login, raw),
    head,
    unreadThere: isReadByViewer === false,
    review: review ? { commit: review.commit?.oid ?? null } : null,
  };
}

async function load(login: string) {
  const { nodes } = await graphql(login, NEWS, { query: QUERY, login });
  return nodes.filter(isPullRequest).map((raw) => itemOf(login, raw));
}

interface Answer {
  /** when GitHub was asked, in milliseconds: later than now once the clock was set back */
  asked: number;
  /** when GitHub may be asked again, in milliseconds */
  until: number;
  result: Promise<GitHubResult<Item[]>>;
}

/** A failure other than the rate limit is worth another try at once. */
function freshUntil(result: GitHubResult<Item[]>) {
  if (result.kind === "ok") {
    return Date.now() + FRESH_MS;
  }
  return result.kind === "rateLimited" ? Date.parse(result.until) : 0;
}

/** What changed on GitHub since it was last seen in Pan. It asks GitHub only when a client asks. */
export class NewsBoard {
  private readonly store: () => Store;
  private readonly answers = new Map<string, Answer>();

  constructor(store: () => Store) {
    this.store = store;
  }

  async news(login: string): Promise<GitHubResult<PullRequestNews[]>> {
    const result = await this.answer(login);
    return result.kind === "ok"
      ? { kind: "ok", value: result.value.map((item) => this.sinceSeen(item)) }
      : result;
  }

  see({ pr, head, updatedAt }: SeenPullRequest) {
    checkRef(pr);
    checkLogin(pr.login);
    const updated = Date.parse(updatedAt);
    if (!OBJECT_ID.test(head) || Number.isNaN(updated)) {
      throw new Error("a seen pull request takes a full commit id and a time");
    }
    this.store().seePull(pr, { head, updated });
  }

  private async answer(login: string) {
    const kept = this.answers.get(login);
    const now = Date.now();
    if (kept && kept.asked <= now && now < kept.until) {
      return kept.result;
    }
    const result = resultOf(async () => load(login));
    const answer: Answer = { asked: now, until: Infinity, result };
    this.answers.set(login, answer);
    try {
      answer.until = freshUntil(await result);
      return await result;
    } catch (error) {
      answer.until = 0;
      throw error;
    }
  }

  private sinceSeen({ unreadThere, review, ...item }: Item): PullRequestNews {
    const seen = this.store().seenPull(item.pr);
    const updated = Date.parse(item.updatedAt);
    const known = [...(seen?.heads ?? []), review?.commit];
    const comparable = seen ? updated >= seen.updated : review !== null;
    return {
      ...item,
      reviewed: review !== null,
      unread: unreadThere && (!seen || updated > seen.updated),
      pushed: comparable && !known.includes(item.head),
    };
  }
}
