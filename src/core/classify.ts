import { wire } from "../shared/wire.ts";
import type { ClassifyAnswer, ClassifyRequest, ClassifyResult } from "../types.ts";

/** TypeSafe's System One endpoint: Jev answers typed questions about a state with probabilities. */
const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";

/** Answers typed questions about a state; null when no classifier is set up. */
export interface Classifier {
  classify: (req: ClassifyRequest) => Promise<ClassifyResult>;
}

interface SystemOneReply {
  model: string;
  answers: Record<string, ClassifyAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

/** TypeSafe's `detail`: a message, or validation errors with where they are. */
function detailText(body: unknown) {
  const detail: unknown =
    typeof body === "object" && body !== null ? Reflect.get(body, "detail") : body;
  return typeof detail === "string" ? detail : JSON.stringify(detail);
}

async function failure(response: Response) {
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON: the text is the message
  }
  return new Error(`classify failed (${response.status}): ${detailText(body)}`);
}

/** Jev through TypeSafe's API, on `model` unless a request names its own. */
export function typesafeClassifier(key: string, model: string): Classifier {
  return {
    classify: async (req) => {
      const response = await fetch(SYSTEM_ONE_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: req.model ?? model,
          state: req.state,
          questions: req.questions,
        }),
      });
      if (!response.ok) {
        throw await failure(response);
      }
      const reply = wire<SystemOneReply>(await response.json());
      const { input_tokens: inputTokens, output_tokens: outputTokens } = reply.usage;
      return { model: reply.model, answers: reply.answers, usage: { inputTokens, outputTokens } };
    },
  };
}

/** TypeSafe's classifier when `TYPESAFE_API_KEY` is set. */
export function envClassifier(model: string): Classifier | null {
  const key = process.env["TYPESAFE_API_KEY"];
  return key ? typesafeClassifier(key, model) : null;
}
