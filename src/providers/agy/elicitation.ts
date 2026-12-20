import type {
  CreateElicitationRequest,
  ElicitationContentValue,
  EnumOption,
} from "@agentclientprotocol/sdk";

import { isJson, type Json } from "../../shared/config.ts";
import type { Question } from "../../types.ts";
import { answerText } from "../questions.ts";

type FieldType = "string" | "array" | "boolean" | "integer" | "number";
const OTHER = "_other";

interface Field extends Question {
  key: string;
  otherKey: string | null;
  type: FieldType;
  choices: EnumOption[];
}

export type Content = Record<string, ElicitationContentValue>;

// The SDK's default parser rejects Agy's items.oneOf before dispatch (it expects anyOf).
export function elicitationParams(raw: unknown) {
  if (!isJson(raw)) {
    return null;
  }
  const { sessionId, mode, message } = raw;
  if (typeof sessionId !== "string" || typeof mode !== "string" || typeof message !== "string") {
    return null;
  }
  return { ...raw, sessionId, mode, message };
}

function isChoice(value: unknown): value is EnumOption {
  return isJson(value) && typeof value["const"] === "string" && typeof value["title"] === "string";
}

function choicesOf(schema: unknown): EnumOption[] {
  if (!isJson(schema)) {
    return [];
  }
  const titled = schema["oneOf"] ?? schema["anyOf"];
  if (Array.isArray(titled)) {
    return titled.filter(isChoice);
  }
  const values = schema["enum"];
  if (!Array.isArray(values)) {
    return [];
  }
  return values.flatMap((v: unknown) => (typeof v === "string" ? [{ const: v, title: v }] : []));
}

function fieldChoices(type: FieldType, property: Json): EnumOption[] {
  if (type === "boolean") {
    return [
      { const: "true", title: "Yes" },
      { const: "false", title: "No" },
    ];
  }
  return choicesOf(type === "array" ? property["items"] : property);
}

function isFieldType(type: unknown): type is FieldType {
  return (
    type === "string" ||
    type === "array" ||
    type === "boolean" ||
    type === "integer" ||
    type === "number"
  );
}

function otherKey(key: string, properties: Json) {
  const sibling = key + OTHER;
  const other = properties[sibling];
  return isJson(other) && other["type"] === "string" ? sibling : null;
}

function fieldOf(key: string, property: Json, properties: Json): Field | null {
  const { type, title, description } = property;
  if (!isFieldType(type)) {
    return null;
  }
  if (
    type === "string" &&
    key.endsWith(OTHER) &&
    Object.hasOwn(properties, key.slice(0, -OTHER.length))
  ) {
    return null;
  }
  const choices = fieldChoices(type, property);
  return {
    key,
    type,
    choices,
    otherKey: otherKey(key, properties),
    question: typeof title === "string" ? title : key,
    header: typeof description === "string" ? description : "",
    options: choices.map((choice) => choice.title),
  };
}

export function formFields(request: CreateElicitationRequest): Field[] {
  if (request.mode !== "form" || !isJson(request.requestedSchema)) {
    return [];
  }
  const { properties } = request.requestedSchema;
  if (!isJson(properties)) {
    return [];
  }
  return Object.entries(properties).flatMap(([key, property]) => {
    const field = isJson(property) ? fieldOf(key, property, properties) : null;
    return field ? [field] : [];
  });
}

function booleanValue(answer: string) {
  switch (answer.trim().toLowerCase()) {
    case "yes":
    case "true": {
      return true;
    }
    case "no":
    case "false": {
      return false;
    }
    default: {
      throw new Error("expected yes or no");
    }
  }
}

function numberValue(answer: string, type: "integer" | "number") {
  const value = Number(answer);
  if (
    !answer.trim() ||
    !Number.isFinite(value) ||
    (type === "integer" && !Number.isInteger(value))
  ) {
    throw new Error(`expected a finite ${type}`);
  }
  return value;
}

function multiAnswer(field: Field, answer: string): Content {
  const values = answer.split(",").map((part) => {
    const value = part.trim();
    return field.choices.find((c) => c.const === value || c.title === value)?.const;
  });
  if (values.every((value) => value !== undefined)) {
    return { [field.key]: values };
  }
  return field.otherKey ? { [field.otherKey]: answer } : { [field.key]: [answer] };
}

export function fieldAnswer(field: Field, optionId: string, text?: string): Content {
  const answer = answerText(field, optionId, text);
  const { key, type } = field;
  if (type === "boolean") {
    return { [key]: booleanValue(answer) };
  }
  if (type === "integer" || type === "number") {
    return { [key]: numberValue(answer, type) };
  }
  return choiceAnswer(field, optionId, answer);
}

function choiceAnswer(field: Field, optionId: string, answer: string): Content {
  const { key, type } = field;
  const choice = field.choices[Number(optionId)];
  if (choice) {
    return { [key]: type === "array" ? [choice.const] : choice.const };
  }
  if (type === "array") {
    return multiAnswer(field, answer);
  }
  const target = field.choices.length ? (field.otherKey ?? key) : key;
  return { [target]: answer };
}
