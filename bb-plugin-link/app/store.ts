/**
 * One copy of the shared state for the whole app window. The app-wide overlay
 * (LinkSync) fills it; slots, dialogs and the content script read it.
 */
import { useSyncExternalStore } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type {
  LinkAccountStatus,
  LinkChangedEvent,
  LinkInvite,
  LinkPerson,
  LinkRpc,
  LinkRpcMethod,
  ProjectLinkState,
  ThreadLinkState,
} from "../src/rpc-contract";
import { AuthorBook } from "./author-book";

export type LinkCall = <M extends LinkRpcMethod>(
  method: M,
  input: LinkRpc[M]["input"],
) => Promise<LinkRpc[M]["output"]>;

/** `useRpc` typed by the shared contract, which has types but no schemas. */
export function useLinkCall(): LinkCall {
  return (useRpc() as unknown as { call: LinkCall }).call;
}

export type ShareTarget = { kind: "thread" | "project"; id: string };
export type PeoplePlacement = "right" | "line";

export interface LinkState {
  account: LinkAccountStatus | null;
  threads: ReadonlyMap<string, ThreadLinkState>;
  /** Sidebar sections made for other people's threads. */
  sections: readonly string[];
  projects: ReadonlyMap<string, ProjectLinkState>;
  invites: readonly LinkInvite[];
  contacts: readonly LinkPerson[];
  placement: PeoplePlacement;
  dialog: ShareTarget | null;
}

let state: LinkState = {
  account: null,
  threads: new Map(),
  sections: [],
  projects: new Map(),
  invites: [],
  contacts: [],
  placement: "right",
  dialog: null,
};
const listeners = new Set<() => void>();

export const getLinkState = () => state;
export function subscribeLink(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function setLinkState(patch: Partial<LinkState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}
export function useLinkState(): LinkState {
  return useSyncExternalStore(subscribeLink, getLinkState);
}

export function putThread(
  threadId: string,
  thread: ThreadLinkState | null,
): void {
  const threads = new Map(state.threads);
  if (thread) threads.set(threadId, thread);
  else threads.delete(threadId);
  setLinkState({ threads });
}
export function putProject(
  projectId: string,
  project: ProjectLinkState | null,
): void {
  const projects = new Map(state.projects);
  if (project) projects.set(projectId, project);
  else projects.delete(projectId);
  setLinkState({ projects });
}

let call: LinkCall | null = null;
let markReady: () => void;
const ready = new Promise<void>((resolve) => (markReady = resolve));
export const authorBook = new AuthorBook(async (threadId) => {
  await ready;
  return (await call!("threads.authors", { threadId })).authors;
});

/** Only the newest answer per method counts when two reads overlap. */
const newest = new Map<string, number>();
function read<M extends LinkRpcMethod>(
  method: M,
  apply: (output: LinkRpc[M]["output"]) => void,
): void {
  const turn = (newest.get(method) ?? 0) + 1;
  newest.set(method, turn);
  call?.(method, {} as LinkRpc[M]["input"]).then(
    (output) => {
      if (newest.get(method) === turn) apply(output);
    },
    (error: unknown) => console.warn(`[link] ${method} failed`, error),
  );
}

export const refetch = {
  account: () =>
    read("account.status", (account) => setLinkState({ account })),
  contacts: () =>
    read("contacts.list", ({ people }) => setLinkState({ contacts: people })),
  threads: () =>
    read("threads.linked", ({ threads, sections = [] }) =>
      setLinkState({
        threads: new Map(threads.map((entry) => [entry.threadId, entry])),
        sections,
      }),
    ),
  projects: () =>
    read("projects.linked", ({ projects }) =>
      setLinkState({
        projects: new Map(projects.map((entry) => [entry.projectId, entry])),
      }),
    ),
  invites: () => read("invites.list", ({ invites }) => setLinkState({ invites })),
};

export function refetchAll(): void {
  for (const run of Object.values(refetch)) run();
  authorBook.refreshAll();
}

export function connectStore(next: LinkCall): void {
  call = next;
  markReady();
  refetchAll();
}

export function applyChange(event: LinkChangedEvent): void {
  switch (event.scope) {
    case "account":
      refetch.account();
      refetch.contacts();
      break;
    case "threads":
      refetch.threads();
      refetch.contacts();
      break;
    case "projects":
      refetch.projects();
      refetch.contacts();
      break;
    case "invites":
      refetch.invites();
      break;
    case "authors":
      if (event.threadId) authorBook.refresh(event.threadId);
      else authorBook.refreshAll();
      break;
  }
}
