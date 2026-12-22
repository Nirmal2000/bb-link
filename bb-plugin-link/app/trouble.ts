import type { LinkAccountStatus, ThreadLinkState } from "../src/rpc-contract";
import { firstName } from "./people";

/** Why a thread from someone else's bb can only be read at the moment. */
export type Trouble =
  | "ended"
  | "signed-out"
  | "disconnected"
  | "host-offline"
  | "copying";

/** The reason nearest to this person comes first: nothing else is known without a connection. */
export function troubleOf(
  state: ThreadLinkState | undefined,
  account: LinkAccountStatus | null,
): Trouble | null {
  if (state?.role !== "mirror") return null;
  if (state.ended) return "ended";
  if (account !== null && !account.signedIn) return "signed-out";
  if (account !== null && !account.connected) return "disconnected";
  if (!state.hostOnline) return "host-offline";
  return state.copying ? "copying" : null;
}

export function bannerText(trouble: Trouble, host: string): string {
  switch (trouble) {
    case "ended":
      return `${host} is no longer sharing this thread. You can still read it.`;
    case "signed-out":
      return "You're signed out of Link. You can read this thread; sign in from Link's settings to send.";
    case "disconnected":
      return "This bb isn't connected to the relay. You can read this thread; sending resumes when it reconnects.";
    case "host-offline":
      return `${host}'s bb is offline. You can read this thread; sending resumes when they're back.`;
    case "copying":
      return "Copying the earlier messages. You can send when they're all here.";
  }
}

/** The label of the sidebar's status icon. */
export function statusLabel(
  trouble: Trouble,
  state: ThreadLinkState,
): string | null {
  switch (trouble) {
    case "ended":
      return `${firstName(state.host)} no longer shares this`;
    case "signed-out":
      return "Signed out of Link";
    case "disconnected":
      return "Not connected to the relay";
    case "host-offline":
      return `Offline: ${firstName(state.host)}'s bb`;
    case "copying":
      return null;
  }
}
