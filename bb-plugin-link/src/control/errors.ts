/** An expected failure whose message is written for the person who asked. */
export class LinkError extends Error {
  override readonly name = "LinkError";
  readonly code: "conflict" | "forbidden" | "invalid" | "not_found";
  constructor(message: string, code: LinkError["code"] = "conflict") {
    super(message);
    this.code = code;
  }
}

/** The relay client's error code, without importing the client. */
export function relayCode(error: unknown): string | null {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : null;
}

/** Turns a failed relay request into something to show; anything unexpected is passed through. */
export function asLinkError(error: unknown): unknown {
  switch (relayCode(error)) {
    case "offline":
      return new LinkError("The connection to the relay was lost. Try again in a moment.");
    case "timeout":
      return new LinkError("The relay did not answer. Check who is on the thread, then try again.");
    default:
      return error;
  }
}
