import { expect, test } from "bun:test";

import { nextNews } from "../src/shared/pull-request-news.ts";
import type { NewsState, PullRequestNews } from "../src/types.ts";

const MINUTE = 60_000;
const [H1, H2] = ["1".repeat(40), "2".repeat(40)];
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString();

function item(number: number, extra: Partial<PullRequestNews> = {}): PullRequestNews {
  return {
    pr: { login: "ada", owner: "acme", repo: "app", number },
    title: `secret title ${number}`,
    url: "",
    author: "bob",
    updatedAt: at(0),
    state: "open",
    additions: 0,
    deletions: 0,
    decision: null,
    checks: null,
    head: H1,
    reviewed: false,
    unread: false,
    pushed: false,
    ...extra,
  };
}

/** A client that gets an answer every five minutes; gives what it shows after each. */
function client(login = "ada") {
  let state: NewsState | null = null;
  let minute = 0;
  return (items: PullRequestNews[], { wait = 5, as = login } = {}) => {
    minute += wait;
    const next = nextNews(state, { login: as, at: minute * MINUTE, items });
    ({ state } = next);
    return next.alerts.map(({ pr, text }) => [pr?.number ?? null, text]);
  };
}

test("activity is told once, and again only when there is more", () => {
  const answer = client();
  const unread = (minute: number) => item(7, { unread: true, updatedAt: at(minute) });
  expect(answer([item(7)])).toEqual([]);
  expect(answer([unread(1)])).toEqual([[7, "acme/app#7: new activity"]]);
  expect(answer([unread(1)])).toEqual([]);
  expect(answer([unread(2)])).toEqual([[7, "acme/app#7: new activity"]]);
  expect(answer([item(7, { updatedAt: at(3) })])).toEqual([]);
});

test("new commits are told to those who reviewed, instead of activity", () => {
  const answer = client();
  const pushed = { head: H2, pushed: true, unread: true, updatedAt: at(1) };
  const mine = { author: "Ada", reviewed: true };
  answer([item(1, { reviewed: true }), item(2), item(3, mine)]);
  const items = [item(1, { reviewed: true, ...pushed }), item(2, pushed)];
  expect(answer([...items, item(3, { ...mine, ...pushed, unread: false })])).toEqual([
    [1, "acme/app#1: new commits"],
    [2, "acme/app#2: new activity"],
  ]);
  expect(answer(items)).toEqual([]);
});

test("the checks of the account's own pull requests are told once for a commit and result", () => {
  const answer = client();
  const checks = (is: PullRequestNews["checks"], head = H1) =>
    answer([item(7, { author: "Ada", checks: is, head }), item(8, { checks: is, head })]);
  const [passed, failed] = [[[7, "acme/app#7: checks passed"]], [[7, "acme/app#7: checks failed"]]];
  expect(checks("failing")).toEqual([]);
  expect(checks("pending")).toEqual([]);
  expect(checks("failing")).toEqual([]);
  expect(checks("passing")).toEqual(passed);
  expect(checks("pending", H2)).toEqual([]);
  expect(checks("passing", H2)).toEqual(passed);
  expect(checks("failing", H2)).toEqual(failed);
});

test("one pull request is one notification, and more than three are one for all", () => {
  const answer = client();
  const numbers = [1, 2, 3, 4, 5];
  const mine = { author: "ada" };
  answer(numbers.map((n) => item(n, mine)));
  const news = { ...mine, unread: true, updatedAt: at(1), checks: "failing" } as const;
  expect(answer(numbers.map((n) => item(n, n < 4 ? news : mine)))).toEqual(
    [1, 2, 3].map((n) => [n, `acme/app#${n}: new activity, checks failed`]),
  );
  const more = { ...news, updatedAt: at(2) };
  expect(answer(numbers.map((n) => item(n, more)))).toEqual([[null, "5 pull requests have news"]]);
});

test("a pull request that only moved up into a full list is no news, any other new one is", () => {
  const list = (length: number) =>
    Array.from({ length }, (_, i) => item(100 + i, { updatedAt: at(length + 8 - i) }));
  const unread = (number: number, minute: number) =>
    item(number, { unread: true, updatedAt: at(minute) });
  const own = item(3, { author: "ada", checks: "passing", updatedAt: at(8) });
  const answer = client();
  answer(list(50));
  const moved = [unread(2, 9), own];
  expect(answer([...list(48), ...moved])).toEqual([]);
  expect(answer([unread(4, 20), ...list(47), ...moved])).toEqual([[4, "acme/app#4: new activity"]]);

  const short = client();
  short(list(49));
  expect(short([...list(49), unread(5, 8)])).toEqual([[5, "acme/app#5: new activity"]]);
  const last = client();
  expect(last([])).toEqual([]);
  expect(last([unread(6, 0)])).toEqual([[6, "acme/app#6: new activity"]]);
});

test("a pull request that one answer misses is not told again", () => {
  const answer = client();
  const own = item(1, { author: "ada", checks: "passing", unread: true });
  const other = item(2, { reviewed: true, pushed: true, head: H2 });
  answer([own, other]);
  expect(answer([])).toEqual([]);
  expect(answer([own, other])).toEqual([]);
  const news = { ...own, checks: "failing", updatedAt: at(1) } as const;
  expect(answer([news, other])).toEqual([[1, "acme/app#1: new activity, checks failed"]]);
});

test("a first answer, another account, a long break and a changed clock tell nothing, and what follows does", () => {
  const news = (minute: number) => [item(7, { unread: true, updatedAt: at(minute) })];
  const answer = client();
  expect(answer(news(1))).toEqual([]);
  expect(answer(news(2), { as: "bob" })).toEqual([]);
  expect(answer(news(3), { as: "bob" })).toHaveLength(1);
  expect(answer(news(4), { as: "bob", wait: 11 })).toEqual([]);
  expect(answer(news(5), { as: "BOB" })).toHaveLength(1);
  expect(answer(news(6), { as: "bob", wait: -11 })).toEqual([]);
  expect(answer(news(7), { as: "bob" })).toHaveLength(1);
});
