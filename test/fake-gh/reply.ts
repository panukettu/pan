export interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** in place of `body`, for what isn't JSON */
  raw?: string;
}

export function json(status: number, body: unknown): Answer {
  return { status, body };
}

/** A GraphQL error arrives with status 200. */
export function refused(type: string, message: string): Answer {
  return json(200, { data: null, errors: [{ type, message }] });
}
