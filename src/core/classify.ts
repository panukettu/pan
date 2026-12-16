import { wire } from "../shared/wire.ts";
import type { ClassifyAnswer, ClassifyRequest, ClassifyResult } from "../types.ts";

/** TypeSafe's System One endpoint: Jev answers typed questions about a state with probabilities. */
export const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";

/** Rate-limited (429) or overloaded (529): worth another try. */
const RETRIED = new Set([429, 529]);
const ATTEMPTS = 3;
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 10_000;
const TIMEOUT_MS = 60_000;

export interface Classifier {
  classify: (req: ClassifyRequest) => Promise<ClassifyResult>;
}

export interface TypesafeSpec {
  key: string;
  /** the model a request without its own runs on */
  model: string;
  url: string;
}

interface SystemOneReply {
  model: string;
  answers: Record<string, ClassifyAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

/** TypeSafe's `detail` (a message, or validation errors with where they are), else the body as it came. */
function detailText(text: string) {
  try {
    const detail: unknown = Reflect.get(Object(JSON.parse(text)), "detail");
    if (detail === undefined) {
      return text;
    }
    return typeof detail === "string" ? detail : JSON.stringify(detail);
  } catch {
    return text;
  }
}

async function failure(response: Response) {
  return new Error(`classify failed (${response.status}): ${detailText(await response.text())}`);
}

/** How long to wait before attempt `attempt + 1`: the service's `retry-after` when it gives one. */
function retryDelay(response: Response, attempt: number) {
  const after = Number(response.headers.get("retry-after"));
  const ms = Number.isFinite(after) && after > 0 ? after * 1000 : FIRST_RETRY_MS * 2 ** attempt;
  return Math.min(ms, MAX_RETRY_MS);
}

async function post({ key, url }: TypesafeSpec, body: string) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok || !RETRIED.has(response.status) || attempt + 1 >= ATTEMPTS) {
      return response;
    }
    await response.body?.cancel();
    await Bun.sleep(retryDelay(response, attempt));
  }
}

/** Jev through TypeSafe's API. */
export function typesafeClassifier(spec: TypesafeSpec): Classifier {
  return {
    classify: async (req) => {
      const { state, questions } = req;
      const body = JSON.stringify({ model: req.model || spec.model, state, questions });
      const response = await post(spec, body);
      if (!response.ok) {
        throw await failure(response);
      }
      const reply = wire<SystemOneReply>(await response.json());
      const { input_tokens: inputTokens, output_tokens: outputTokens } = reply.usage;
      return { model: reply.model, answers: reply.answers, usage: { inputTokens, outputTokens } };
    },
  };
}

export function envClassifier(model: string): Classifier | null {
  const key = process.env["TYPESAFE_API_KEY"];
  return key ? typesafeClassifier({ key, model, url: SYSTEM_ONE_URL }) : null;
}
