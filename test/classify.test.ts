import { afterAll, expect, test } from "bun:test";

import { typesafeClassifier } from "../src/core/classify.ts";

interface Seen {
  auth: string | null;
  body: unknown;
}

const seen: Seen[] = [];
const replies: Response[] = [];
const service = Bun.serve({
  port: 0,
  fetch: async (request) => {
    seen.push({ auth: request.headers.get("authorization"), body: await request.json() });
    return replies.shift() ?? new Response("no reply queued", { status: 500 });
  },
});
afterAll(async () => service.stop(true));

const jev = typesafeClassifier({ key: "k1", model: "jev-test", url: service.url.href });
const question = { approved: { type: "noul" as const, instructions: "Does the user approve?" } };

test("classify posts to TypeSafe with the key and default model, retries an overloaded service, and maps usage", async () => {
  const answers = { approved: { type: "noul" as const, noul: 0.9 } };
  const usage = { input_tokens: 12, output_tokens: 3 };
  replies.push(
    new Response("busy", { status: 529, headers: { "retry-after": "0.01" } }),
    Response.json({ model: "jev-1.14.0", answers, usage }),
  );
  const result = await jev.classify({ state: { message: "ship it" }, questions: question });
  expect(result).toEqual({
    model: "jev-1.14.0",
    answers,
    usage: { inputTokens: 12, outputTokens: 3 },
  });
  expect(seen.slice(-2)).toEqual([
    {
      auth: "Bearer k1",
      body: { model: "jev-test", state: { message: "ship it" }, questions: question },
    },
    {
      auth: "Bearer k1",
      body: { model: "jev-test", state: { message: "ship it" }, questions: question },
    },
  ]);
});

test("a rejected request fails with TypeSafe's detail, or the body when it has none", async () => {
  const detail = [{ loc: ["body", "state"], msg: "Field required", type: "missing" }];
  replies.push(
    Response.json({ detail }, { status: 422 }),
    new Response("bad gateway", { status: 502 }),
    Response.json({ detail: "Invalid API key" }, { status: 401 }),
  );
  const asked = { state: "x", questions: question, model: "jev-1.13.0" };
  await expect(jev.classify(asked)).rejects.toThrow(
    `classify failed (422): ${JSON.stringify(detail)}`,
  );
  await expect(jev.classify(asked)).rejects.toThrow("classify failed (502): bad gateway");
  await expect(jev.classify(asked)).rejects.toThrow(/^classify failed \(401\): Invalid API key$/u);
});
