import type { DriverPrompt, PromptOption, Question } from "../types.ts";

/** Prompt `<requestId>#<index>`: one question of a request whose questions are asked in turn. */
export function questionPrompt(
  requestId: string,
  questions: Question[],
  index: number,
): DriverPrompt {
  const question = questions[index] ?? { question: "question", header: "", options: [] };
  const step = questions.length > 1 ? `${index + 1}/${questions.length}` : "";
  const options = question.options.map((label, i): PromptOption => ({
    id: String(i),
    label,
    kind: "answer",
  }));
  return {
    id: `${requestId}#${index}`,
    kind: "question",
    title: question.question,
    detail: [step, question.header].filter(Boolean).join(" · "),
    options,
    at: Date.now(),
  };
}

const TEXT_OPTION = "text";

/** Throws unless `optionId` is one of the prompt's own options. */
export function requireOption(options: PromptOption[], optionId: string) {
  if (!options.some((o) => o.id === optionId)) {
    throw new Error(`unknown option ${optionId}`);
  }
}

/** The free text for option id "text" (which needs some), otherwise the chosen option's label. */
export function answerText(question: Question | undefined, optionId: string, text?: string) {
  if (optionId === TEXT_OPTION) {
    if (!text) {
      throw new Error("a free-text answer needs text");
    }
    return text;
  }
  const label = question?.options.find((_, i) => String(i) === optionId);
  if (label === undefined) {
    throw new Error(`unknown option ${optionId}`);
  }
  return label;
}

/** Removes the entry waiting on the provider's request `requestId`; returns its prompt id. */
export function dropRequest<T extends { requestId: string }>(
  waiting: Map<string, T>,
  requestId: string,
) {
  const entry = [...waiting].find(([, w]) => w.requestId === requestId);
  if (entry) {
    waiting.delete(entry[0]);
  }
  return entry?.[0];
}
