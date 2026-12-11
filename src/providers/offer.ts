/** A model or effort a session was asked for that its agent doesn't offer. */
export interface Unoffered {
  /** the provider for a model, the model for an effort */
  owner: string;
  kind: "model" | "effort";
  value: string;
  offered: string[];
}

export function unoffered({ owner, kind, value, offered }: Unoffered) {
  return new Error(`${owner} has no ${kind} ${value} (has: ${offered.join(", ")})`);
}
