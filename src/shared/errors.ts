export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class PermanentConnectError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PermanentConnectError";
  }
}

export class NotSentError extends Error {
  constructor(message = "pan connection closed (not sent)", options?: ErrorOptions) {
    super(message, options);
    this.name = "NotSentError";
  }
}

export class DeliveryUnknownError extends Error {
  constructor(
    message = "delivery unknown: pan connection closed before reply",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DeliveryUnknownError";
  }
}
