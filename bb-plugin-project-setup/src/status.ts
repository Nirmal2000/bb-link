// What a machine's setup status is, as pure functions over stored facts.
import { z } from "zod";

export const setupStatusSchema = z.enum([
  "not set up",
  "setting up",
  "needs you",
  "ready",
  "failed",
  "setup changed",
]);
export type SetupStatus = z.infer<typeof setupStatusSchema>;

export const runKindSchema = z.enum(["prepare", "setup"]);
export type RunKind = z.infer<typeof runKindSchema>;

/** The stored part. "Needs you" and "setup changed" are derived. */
export type StoredState = "none" | "running" | "ready" | "failed";

/** open: waits for the person. claimed: they said it is done. */
export type StepState = "open" | "claimed" | "cleared";

export interface StatusFacts {
  state: StoredState;
  verifiedVersion: string | null;
  /** Null when unknown, for example while the machine is offline. */
  currentVersion: string | null;
  steps: readonly { state: StepState }[];
}

export function deriveStatus(facts: StatusFacts): SetupStatus {
  switch (facts.state) {
    case "none":
      return "not set up";
    case "running":
      return facts.steps.some((step) => step.state === "open")
        ? "needs you"
        : "setting up";
    case "failed":
      return "failed";
    case "ready":
      return matchesVerified(facts.verifiedVersion, facts.currentVersion)
        ? "ready"
        : "setup changed";
  }
}

export function matchesVerified(
  verified: string | null,
  current: string | null,
): boolean {
  return current === null || current === verified;
}
