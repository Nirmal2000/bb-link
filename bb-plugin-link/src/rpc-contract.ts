/**
 * Contract between the link plugin's app part (browser) and its server part.
 * Pure types plus method names. Both halves import this file; neither invents
 * a method that is not listed here.
 */

export interface LinkPerson {
  id: string;
  login: string;
  name: string;
  avatarUrl: string | null;
}

export interface LinkAccountStatus {
  relayUrl: string | null;
  signedIn: boolean;
  /** True while the connection to the relay is up. */
  connected: boolean;
  me: LinkPerson | null;
  /** Set while a GitHub sign-in is waiting for the person to enter the code. */
  pendingSignIn: { userCode: string; verificationUri: string } | null;
  /** Whether the relay accepts the name-only developer sign-in. */
  devSignInAvailable: boolean;
  /** Whether the relay offers GitHub sign-in. Both are false while the relay has not answered. */
  githubSignInAvailable: boolean;
  /** Why the last GitHub sign-in ended without signing in, e.g. the code expired. */
  signInError?: string | null;
}

export type ThreadLinkRole = "host" | "mirror";

/** State of one thread that is shared. Threads that are not shared have no entry. */
export interface ThreadLinkState {
  threadId: string;
  /** host: runs in this bb. mirror: runs in someone else's bb. */
  role: ThreadLinkRole;
  shareId: string;
  shareKind: "thread" | "project";
  /** The person whose bb runs the thread. */
  host: LinkPerson;
  /** Everyone on the thread, host first. */
  people: LinkPerson[];
  /** Invited, not yet accepted. Only filled for the share's owner. */
  pending: LinkPerson[];
  /** False when this is a mirror and the host's bb is offline. Always true for role "host". */
  hostOnline: boolean;
  /** Whether the local person may add or remove people. */
  canManage: boolean;
  /** A mirror whose owner no longer shares it: a copy that can only be read. */
  ended?: boolean;
  /** The first copy of a mirror's earlier messages is still under way. */
  copying?: boolean;
}

export interface LinkInvite {
  shareId: string;
  kind: "thread" | "project";
  title: string;
  projectName: string;
  from: LinkPerson;
  createdAt: number;
}

export interface ProjectLinkState {
  projectId: string;
  shareId: string;
  owner: LinkPerson;
  people: LinkPerson[];
  pending: LinkPerson[];
  canManage: boolean;
  /** Progress of the one-click join on this bb. */
  join: "none" | "cloning" | "secrets" | "setup" | "ready" | "failed";
  joinError: string | null;
  /** Something to know that is not a failure, e.g. that setup needs a person, or that no secret files are listed. */
  joinNote?: string | null;
}

export interface LinkRpc {
  "account.status": { input: Record<string, never>; output: LinkAccountStatus };
  /** Checks that a relay answers at the address, remembers it, and says how one signs in there. */
  "account.setRelay": { input: { relayUrl: string }; output: LinkAccountStatus };
  "account.signInDev": { input: { relayUrl: string; login: string; name?: string }; output: LinkAccountStatus };
  "account.signInStart": { input: { relayUrl: string }; output: LinkAccountStatus };
  "account.signOut": { input: Record<string, never>; output: LinkAccountStatus };

  /** People shared with before, most recent first. */
  "contacts.list": { input: Record<string, never>; output: { people: LinkPerson[] } };

  /** Every shared thread in this bb (hosted and mirrored). Drives sidebar styling. */
  "threads.linked": { input: Record<string, never>; output: { threads: ThreadLinkState[]; /** Sidebar sections made for other people's threads. */ sections?: string[] } };
  "threads.state": { input: { threadId: string }; output: { state: ThreadLinkState | null; canShare: boolean; cannotShareReason: string | null } };
  /** Share an existing local thread with a person (by login). Creates the share on first use. */
  "threads.share": { input: { threadId: string; login: string }; output: { state: ThreadLinkState } };
  "threads.removePerson": { input: { threadId: string; userId: string }; output: { state: ThreadLinkState | null } };
  /** Author of each user message in a thread, keyed by bb message sequence. Messages by the local person are omitted. */
  "threads.authors": { input: { threadId: string }; output: { authors: Record<string, LinkPerson> } };

  "invites.list": { input: Record<string, never>; output: { invites: LinkInvite[] } };
  "invites.accept": { input: { shareId: string }; output: Record<string, never> };
  "invites.decline": { input: { shareId: string }; output: Record<string, never> };

  "projects.linked": { input: Record<string, never>; output: { projects: ProjectLinkState[] } };
  "projects.share": { input: { projectId: string; login: string }; output: { state: ProjectLinkState } };
  "projects.removePerson": { input: { projectId: string; userId: string }; output: { state: ProjectLinkState | null } };
}

export type LinkRpcMethod = keyof LinkRpc;

/** One realtime channel. The app refetches what the scope names. */
export const LINK_CHANGED_CHANNEL = "link.changed";
export interface LinkChangedEvent {
  scope: "account" | "threads" | "authors" | "invites" | "projects";
  threadId?: string;
}
