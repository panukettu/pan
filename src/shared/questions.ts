import type { ClassifyQuestion } from "../types.ts";

const QUESTION_TYPES = new Set(["choice", "score", "noul"]);

function isQuestion(value: unknown): value is ClassifyQuestion {
  return (
    typeof value === "object" && value !== null && QUESTION_TYPES.has(Reflect.get(value, "type"))
  );
}

/** `value` as questions: an object of at least one, each a choice, score or noul. */
export function questionsOf(value: unknown): Record<string, ClassifyQuestion> {
  const isMap = typeof value === "object" && value !== null && !Array.isArray(value);
  const entries = isMap ? Object.entries(value) : [];
  const bad = entries.find(([, question]) => !isQuestion(question));
  if (entries.length === 0 || bad) {
    const which = bad ? ` (${bad[0]})` : "";
    throw new Error(`questions must name at least one choice, score or noul question${which}`);
  }
  return Object.fromEntries(entries.filter(([, q]) => isQuestion(q)));
}
