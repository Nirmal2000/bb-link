/**
 * Thread sharing: keeps what this bb streams and mirrors in line with what the
 * relay says is shared.
 *
 * The relay's word is held in three maps. Its answers and pushes change them the
 * moment they arrive, in the order the relay sent them. `converge` then compares
 * the maps with the running links and does what is missing, so a push that was
 * lost, a restart and an account switch all come down to the same comparison.
 */
import type { RelayChannel, RelayInvite, RelayNode, RelayShare, RelayUser } from "../protocol/messages.ts";
import type { LinkChangedEvent, LinkInvite, LinkPerson, ThreadLinkState } from "../rpc-contract.ts";
import { createPoked, createSerial, errorText } from "../serial.ts";
import type { ThreadLinks } from "../threads.ts";
import { asLinkError, LinkError, relayCode } from "./errors.ts";
import type { RelayConnection } from "./relay-transport.ts";
import type { ShareStore } from "./share-store.ts";

const RETRY_MS = 3_000;
const MAX_TITLE = 2_000;
/** A share without a channel this old was left behind by a sharing that broke off. */
const ORPHAN_MS = 5 * 60_000;

export interface LocalThread {
  title: string;
  projectId: string;
  /** False for a thread of this plugin's own provider. */
  ordinary: boolean;
}

/** What thread sharing asks the project side (`projects.ts`). */
export interface ProjectSide {
  /** The share's threads that run in this bb. Null: this bb does not have the project (yet). */
  threads(shareId: string): Promise<{ threadId: string; title: string }[] | null>;
  /** The local project a project share's mirrors go into; null while there is none. */
  projectOf(shareId: string): string | null;
  /** The shared project's name, when this local project is shared. */
  sharedName(projectId: string): string | null;
  /** The relay said something new; `resynced`: after a connect, when everything was read again. */
  relayChanged(resynced: boolean): void;
}

export interface SharesDeps {
  links: { host: ThreadLinks["host"]; guest: ThreadLinks["guest"] };
  store: ShareStore;
  /** Null when the thread does not exist (any more). */
  localThread(threadId: string): Promise<LocalThread | null>;
  projectName(projectId: string): Promise<string>;
  sectionFor(owner: LinkPerson, projectName: string): Promise<string>;
  projects: ProjectSide;
  /** Removes sections that no longer hold a thread. */
  tidySections(): Promise<void>;
  /** The sidebar sections that hold other people's threads. */
  sections(): string[];
  setNodes(nodes: readonly RelayNode[]): void;
  me(): LinkPerson | null;
  publish(event: LinkChangedEvent): void;
  warn(message: string): void;
}

export type Shares = ReturnType<typeof createShares>;

interface ShareOpening {
  open(relay: RelayConnection): Promise<string>;
  undo(): void;
}

const person = ({ id, login, name, avatarUrl }: RelayUser): LinkPerson => ({ id, login, name, avatarUrl });
const nameOf = (user: { name: string; login: string }) => user.name || user.login;

export function createShares(deps: SharesDeps) {
  const { links, store, publish } = deps;
  const lock = createSerial();
  const shares = new Map<string, RelayShare>();
  const channels = new Map<string, RelayChannel>();
  const invites = new Map<string, RelayInvite>();
  let contacts: LinkPerson[] = [];
  let client: RelayConnection | null = null;
  let nodeId: string | null = null;
  /** The maps hold this connection's answers, not what was remembered from an earlier one. */
  let synced = false;
  let offs: (() => void)[] = [];

  const remembered = store.load();
  for (const share of remembered.shares) shares.set(share.id, share);
  for (const channel of remembered.channels) channels.set(channel.id, channel);

  const work = createPoked({
    gapMs: 0,
    task: converge,
    onError(error) {
      if (relayCode(error) === "offline") return; // The next connection starts over.
      deps.warn(`could not bring shared threads up to date: ${errorText(error)}`);
      setTimeout(work.poke, RETRY_MS).unref();
    },
  });

  /* ── the relay's word ── */

  function changed(...scopes: LinkChangedEvent["scope"][]): void {
    store.save(shares.values(), channels.values());
    for (const scope of scopes) publish({ scope });
    work.poke();
    deps.projects.relayChanged(false);
  }
  function dropShare(shareId: string): void {
    shares.delete(shareId);
    invites.delete(shareId);
    for (const channel of [...channels.values()]) if (channel.shareId === shareId) channels.delete(channel.id);
  }
  function replace<T>(map: Map<string, T>, entries: [string, T][]): void {
    map.clear();
    for (const [id, value] of entries) map.set(id, value);
  }

  function attach(next: RelayConnection | null, self: { nodeId: string } | null): void {
    for (const off of offs) off();
    client = next;
    nodeId = self?.nodeId ?? null;
    synced = false;
    invites.clear();
    contacts = [];
    if (next === null) {
      offs = [];
      return;
    }
    offs = [
      next.on("share.changed", ({ share }) => {
        shares.set(share.id, share);
        invites.delete(share.id);
        changed("threads", "invites");
      }),
      next.on("share.removed", ({ shareId }) => {
        dropShare(shareId);
        changed("threads", "invites");
      }),
      next.on("channel.opened", ({ channel }) => {
        channels.set(channel.id, channel);
        changed("threads");
        void loadNodes(next, channel.shareId).catch((error: unknown) => deps.warn(`could not read who is online: ${errorText(error)}`));
      }),
      next.on("channel.updated", ({ channel }) => {
        channels.set(channel.id, channel);
        changed("threads");
      }),
      next.on("channel.closed", ({ channelId }) => {
        channels.delete(channelId);
        changed("threads");
      }),
      next.on("invite.received", ({ invite }) => {
        invites.set(invite.share.id, invite);
        publish({ scope: "invites" });
      }),
      next.onStateChange((state) => {
        synced = false;
        if (state === "online") void resync(next);
      }),
    ];
    if (next.state === "online") void resync(next);
  }

  /** Pushes are not stored by the relay, so everything is read again after each connect. */
  async function resync(from: RelayConnection): Promise<void> {
    try {
      // Each answer is applied as it comes: a push that follows it is newer.
      await Promise.all([
        from.request("share.list").then((answer) => replace(shares, answer.shares.map((share) => [share.id, share]))),
        from.request("invite.list").then((answer) => replace(invites, answer.invites.map((invite) => [invite.share.id, invite]))),
        from.request("channel.list").then((answer) => replace(channels, answer.channels.map((channel) => [channel.id, channel]))),
        from.request("contacts.list").then((answer) => void (contacts = answer.contacts.map(person))),
      ]);
      await Promise.all([...shares.keys()].map((shareId) => loadNodes(from, shareId)));
      if (client !== from || from.state !== "online") return;
      await lock(forgetDeletedMirrors);
      if (client !== from || from.state !== "online") return;
      synced = true;
      changed("threads", "invites", "account");
      deps.projects.relayChanged(true);
    } catch (error) {
      if (client !== from || from.state !== "online") return;
      deps.warn(`could not read the shares from the relay: ${errorText(error)}`);
      setTimeout(() => {
        if (client === from && from.state === "online" && !synced) void resync(from);
      }, RETRY_MS).unref();
    }
  }

  async function loadNodes(from: RelayConnection, shareId: string): Promise<void> {
    try {
      const { nodes } = await from.request("share.nodes", { shareId });
      if (client === from) deps.setNodes(nodes);
    } catch (error) {
      if (relayCode(error) !== "not_found") throw error;
    }
  }

  /* ── making it so ── */

  async function converge(): Promise<void> {
    await lock(async () => {
      if (client === null || !synced) return;
      for (const { threadId, channelId } of links.host.sharing()) if (!channels.has(channelId)) links.host.stopSharing(threadId);
      for (const mirror of links.guest.mirrors()) {
        if (!mirror.ended && !channels.has(mirror.channelId)) links.guest.endMirror(mirror.threadId);
      }
      await leaveDeleted(client);

      const failures: unknown[] = [];
      const me = deps.me();
      for (const share of [...shares.values()]) {
        if (share.kind === "project") {
          try {
            if (!(await hostProject(client, share, failures))) continue;
          } catch (error) {
            failures.push(error);
          }
        }
        const own = [...channels.values()].filter((channel) => channel.shareId === share.id);
        for (const channel of own) {
          try {
            if (channel.hostNodeId === nodeId) {
              if (share.kind === "thread") await hostChannel(client, share, channel);
            }
            // A thread this person runs on another computer of theirs is not repeated here.
            else if (channel.hostUserId !== me?.id) await mirrorChannel(share, channel);
          } catch (error) {
            failures.push(error);
          }
        }
        const orphan = own.length === 0 && share.kind === "thread" && Date.now() - share.createdAt > ORPHAN_MS;
        if (orphan && share.owner.id === me?.id && isDeserted(share)) await deleteShare(client, share.id);
      }
      store.save(shares.values(), channels.values());
      await deps.tidySections().catch((error: unknown) => failures.push(error));
      if (failures.length > 0) throw failures[0];
    });
    publish({ scope: "threads" });
  }

  const isDeserted = (share: RelayShare) => share.members.length === 0 && share.pending.length === 0;

  async function hostChannel(relay: RelayConnection, share: RelayShare, channel: RelayChannel): Promise<void> {
    const thread = await deps.localThread(channel.hostThreadId);
    if (thread === null || isDeserted(share)) {
      links.host.stopSharing(channel.hostThreadId);
      await deleteShare(relay, share.id);
      return;
    }
    links.host.startSharing(channel.hostThreadId, channel.id);
    const title = thread.title.slice(0, MAX_TITLE);
    await renameChannel(relay, channel, title);
    if (share.title !== title) {
      const answer = await relay.request("share.update", { shareId: share.id, title });
      shares.set(share.id, answer.share);
    }
  }

  async function renameChannel(relay: RelayConnection, channel: RelayChannel, title: string): Promise<void> {
    if (channel.title === title) return;
    const answer = await relay.request("channel.update", { channelId: channel.id, title });
    channels.set(channel.id, answer.channel);
  }

  /** Makes the project's threads that run here channels of its share. False when the share is gone. */
  async function hostProject(relay: RelayConnection, share: RelayShare, failures: unknown[]): Promise<boolean> {
    const threads = await deps.projects.threads(share.id);
    const abandoned = threads !== null || Date.now() - share.createdAt > ORPHAN_MS;
    if (share.owner.id === deps.me()?.id && isDeserted(share) && abandoned) {
      for (const { hostThreadId } of ownChannels(share.id)) links.host.stopSharing(hostThreadId);
      await deleteShare(relay, share.id);
      deps.projects.relayChanged(false);
      return false;
    }
    if (threads === null) return true;
    const wanted = new Set(threads.map((thread) => thread.threadId));
    for (const channel of ownChannels(share.id)) {
      if (wanted.has(channel.hostThreadId)) continue;
      links.host.stopSharing(channel.hostThreadId);
      await relay.request("channel.close", { channelId: channel.id }).catch(unlessGone);
      channels.delete(channel.id);
    }
    for (const { threadId, title: fullTitle } of threads) {
      try {
        const title = fullTitle.slice(0, MAX_TITLE);
        let channel = channels.get(`${nodeId}:${threadId}`);
        if (channel !== undefined && channel.shareId !== share.id) {
          if (!(await giveUpOwnShare(relay, share, channel))) continue;
          channel = undefined;
        }
        if (channel === undefined) {
          const answer = await relay.request("channel.open", { shareId: share.id, hostThreadId: threadId, title });
          channel = answer.channel;
          channels.set(channel.id, channel);
        }
        links.host.startSharing(threadId, channel.id);
        await renameChannel(relay, channel, title);
      } catch (error) {
        failures.push(error);
      }
    }
    return true;
  }
  const ownChannels = (shareId: string) =>
    [...channels.values()].filter((channel) => channel.shareId === shareId && channel.hostNodeId === nodeId);

  /**
   * A thread can be in one share. One that was shared on its own moves to its project's share once
   * everybody on it is on the project too; until then it stays where it is, so nobody loses it.
   */
  async function giveUpOwnShare(relay: RelayConnection, project: RelayShare, channel: RelayChannel): Promise<boolean> {
    const own = shares.get(channel.shareId);
    if (own?.kind === "project") return false;
    const members = new Set(project.members.map((user) => user.id));
    if (own !== undefined && ![...own.members, ...own.pending].every((user) => members.has(user.id))) return false;
    links.host.stopSharing(channel.hostThreadId);
    await deleteShare(relay, channel.shareId);
    return true;
  }

  /** Mirrors seen to be in the right project, so that bb is asked once. */
  const placed = new Set<string>();

  async function mirrorChannel(share: RelayShare, channel: RelayChannel): Promise<void> {
    const projectId = share.kind === "project" ? deps.projects.projectOf(share.id) : undefined;
    if (projectId === null || store.isDismissed(channel.id)) return;
    let mirror = links.guest.mirrors().find((entry) => entry.channelId === channel.id);
    if (projectId !== undefined && mirror !== undefined && !placed.has(`${projectId} ${mirror.threadId}`)) {
      const thread = await deps.localThread(mirror.threadId);
      if (thread !== null && thread.projectId !== projectId) {
        // It was shared on its own before. bb cannot move a thread to another project, so it is made anew there.
        await links.guest.removeMirror(mirror.threadId, { deleteThread: true });
        mirror = undefined;
      } else placed.add(`${projectId} ${mirror.threadId}`);
    }
    if (mirror !== undefined && !mirror.ended) return;
    const host = person(peopleOf(share).find((user) => user.id === channel.hostUserId) ?? share.owner);
    // Taken up again where the person has it now; only a new one needs a place.
    const sectionId = mirror === undefined && projectId === undefined ? await deps.sectionFor(host, share.projectName) : undefined;
    await links.guest.createMirror(channel.id, {
      title: channel.title || "Shared thread",
      projectName: share.projectName,
      hostUser: host,
      ...(sectionId === undefined ? {} : { sectionId }),
      ...(projectId === undefined ? {} : { projectId }),
    });
  }

  async function deleteShare(relay: RelayConnection, shareId: string): Promise<void> {
    await relay.request("share.delete", { shareId }).catch(unlessGone);
    dropShare(shareId);
    store.save(shares.values(), channels.values());
  }
  const unlessGone = (error: unknown) => {
    if (relayCode(error) !== "not_found") throw error;
  };

  /** Tells the relay about local copies the person deleted, or it would hand them back. */
  async function leaveDeleted(relay: RelayConnection): Promise<void> {
    for (const shareId of store.left()) {
      if (shares.has(shareId)) await relay.request("share.leave", { shareId }).catch(unlessGone);
      dropShare(shareId);
      store.removeLeft(shareId);
    }
  }

  /** Mirrors whose thread was deleted while the plugin was not running. */
  async function forgetDeletedMirrors(): Promise<void> {
    for (const mirror of links.guest.mirrors()) {
      if ((await deps.localThread(mirror.threadId)) !== null) continue;
      await links.guest.removeMirror(mirror.threadId);
      if (!mirror.ended) mirrorDeleted(mirror.channelId);
    }
  }

  function mirrorDeleted(channelId: string): void {
    const channel = channels.get(channelId);
    if (channel === undefined) return;
    // One deleted copy of a project's thread stays away without leaving the project.
    if (shares.get(channel.shareId)?.kind === "thread") store.addLeft(channel.shareId);
    else store.dismiss(channel.id, channel.shareId);
    channels.delete(channelId);
    publish({ scope: "threads" });
    work.poke();
  }

  /* ── what the UI sees ── */

  const peopleOf = (share: RelayShare) => [share.owner, ...share.members];

  function stateOf(threadId: string, channelId: string, role: ThreadLinkState["role"], hostOnline: boolean): ThreadLinkState | null {
    const channel = channels.get(channelId);
    const share = channel === undefined ? undefined : shares.get(channel.shareId);
    const me = deps.me();
    if (channel === undefined || share === undefined || me === null) return null;
    const people = peopleOf(share).map(person);
    // Remembered from another account, until the relay has answered for this one.
    if (!people.some((entry) => entry.id === me.id)) return null;
    const host = people.find((entry) => entry.id === channel.hostUserId) ?? people[0]!;
    // Who is on a project is changed on the project, not on one of its threads.
    const canManage = share.kind === "thread" && share.owner.id === me.id;
    return {
      threadId,
      role,
      shareId: share.id,
      shareKind: share.kind,
      host,
      people: [host, ...people.filter((entry) => entry.id !== host.id)],
      pending: canManage ? share.pending.map(person) : [],
      hostOnline,
      canManage,
    };
  }

  function mirrorState(mirror: ReturnType<ThreadLinks["guest"]["mirrors"]>[number]): ThreadLinkState {
    const { threadId, channelId, hostUser, hostOnline, ended, copying } = mirror;
    const known = ended ? null : stateOf(threadId, channelId, "mirror", hostOnline);
    // Not shared any more, or signed out: all that is left is whose thread it was.
    const state = known ?? {
      threadId,
      role: "mirror" as const,
      shareId: "",
      shareKind: "thread" as const,
      host: hostUser,
      people: [hostUser],
      pending: [],
      hostOnline: false,
      canManage: false,
    };
    return { ...state, ...(ended ? { ended } : {}), ...(copying ? { copying } : {}) };
  }

  function linked(): ThreadLinkState[] {
    return [
      ...links.host.sharing().map(({ threadId, channelId }) => stateOf(threadId, channelId, "host", true)),
      ...links.guest.mirrors().map((mirror) =>
        mirrorState(mirror),
      ),
    ].filter((state) => state !== null);
  }
  const stateOfThread = (threadId: string) => linked().find((state) => state.threadId === threadId) ?? null;

  /** Null when the local person may share the thread. */
  async function refusal(threadId: string): Promise<string | null> {
    if (deps.me() === null) return "Sign in to share threads.";
    const state = stateOfThread(threadId);
    if (state?.shareKind === "project") return withEveryone(shares.get(state.shareId)?.projectName ?? "this project");
    const mirror = links.guest.mirrors().find((entry) => entry.threadId === threadId);
    if (mirror !== undefined) {
      return mirror.ended
        ? `This is a copy of a thread ${nameOf(mirror.hostUser)} no longer shares with you.`
        : `Only ${nameOf(mirror.hostUser)} can share this thread.`;
    }
    const thread = await deps.localThread(threadId);
    if (thread === null) return "This thread does not exist any more.";
    if (!thread.ordinary) return "This is a copy of someone else's thread.";
    // Its channel is about to open.
    const project = state === null ? deps.projects.sharedName(thread.projectId) : null;
    if (project !== null) return withEveryone(project);
    if (client === null || !synced) return "Not connected to the relay. Try again in a moment.";
    return null;
  }

  const withEveryone = (project: string) => `Already shared with everyone on ${project}.`;

  /** Runs what a person asked for, one at a time, with errors they can read. */
  const act = <T>(task: () => Promise<T>) =>
    lock(task).catch((error: unknown) => {
      throw asLinkError(error);
    });
  function connection(): RelayConnection {
    if (deps.me() === null) throw new LinkError("Sign in first.", "forbidden");
    if (client === null || !synced) throw new LinkError("Not connected to the relay. Try again in a moment.");
    return client;
  }

  return {
    attach,
    mirrorDeleted,
    linked,
    sections: deps.sections,
    /** A thread left one of the sections. */
    tidy: work.poke,

    async threadState(threadId: string) {
      const reason = await refusal(threadId);
      return { state: stateOfThread(threadId), canShare: reason === null, cannotShareReason: reason };
    },

    share: (threadId: string, loginInput: string) =>
      act(async (): Promise<ThreadLinkState> => {
        const login = checkLogin(loginInput);
        const reason = await refusal(threadId);
        if (reason !== null) throw new LinkError(reason, "forbidden");
        await invite(login, "thread", stateOfThread(threadId)?.shareId ?? null, {
          open: (relay) => openShare(relay, threadId),
          undo: () => links.host.stopSharing(threadId),
        });
        changed("threads");
        const state = stateOfThread(threadId);
        if (state === null) throw new LinkError("The connection to the relay was lost. Try again in a moment.");
        return state;
      }),

    removePerson: (threadId: string, userId: string) =>
      act(async (): Promise<ThreadLinkState | null> => {
        const relay = connection();
        const state = stateOfThread(threadId);
        if (state === null) return null;
        if (state.shareKind === "project") {
          throw new LinkError("This thread is shared through its project. Remove people from the project instead.", "forbidden");
        }
        if (!state.canManage) throw new LinkError(`Only ${nameOf(state.host)} can remove people.`, "forbidden");
        if (userId === deps.me()?.id) throw new LinkError("You run this thread, so you cannot be removed.", "invalid");
        if (!(await takeOff(relay, state.shareId, userId))) links.host.stopSharing(threadId);
        changed("threads");
        return stateOfThread(threadId);
      }),

    invites: (): LinkInvite[] =>
      deps.me() === null
        ? []
        : [...invites.values()].map(({ share, from, createdAt }) => ({
            shareId: share.id,
            kind: share.kind,
            title: share.title,
            projectName: share.projectName,
            from: person(from),
            createdAt,
          })),

    /** Resolves once the shared thread is in this bb. */
    async accept(shareId: string): Promise<void> {
      await act(async () => {
        const relay = connection();
        const answer = await relay.request("invite.accept", { shareId }).catch(inviteGone(shareId));
        shares.set(shareId, answer.share);
        for (const channel of answer.channels) channels.set(channel.id, channel);
        invites.delete(shareId);
        store.useContact(answer.share.owner.id);
        await loadNodes(relay, shareId).catch((error: unknown) => deps.warn(`could not read who is online: ${errorText(error)}`));
      });
      changed("threads", "invites", "account");
      await converge().catch((error: unknown) => {
        deps.warn(`could not add an accepted thread yet: ${errorText(error)}`);
        work.poke();
      });
    },

    decline: (shareId: string) =>
      act(async () => {
        await connection().request("invite.decline", { shareId }).catch(inviteGone(shareId));
        invites.delete(shareId);
        publish({ scope: "invites" });
      }),

    /** People shared with before, most recent first. */
    async contacts(): Promise<LinkPerson[]> {
      if (deps.me() === null) return [];
      if (client !== null && synced) {
        contacts = await client.request("contacts.list").then(
          (answer) => answer.contacts.map(person),
          () => contacts,
        );
      }
      const uses = store.contactUses();
      return [...contacts].sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0));
    },

    /** A hosted thread was renamed or deleted here. */
    localThreadChanged(threadId: string): void {
      if (links.host.sharing().some((entry) => entry.threadId === threadId)) work.poke();
    },
    /** Compares everything again, e.g. because a shared project's threads changed. */
    poke: work.poke,

    /* ── project shares (`projects.ts`) ── */

    project: (shareId: string) => shares.get(shareId),
    projectShares: () => [...shares.values()].filter((share) => share.kind === "project"),
    /** The connection, once the relay's lists have been read on it. */
    online: () => (client === null || nodeId === null || !synced || client.state !== "online" ? null : { client, nodeId }),
    /** Invites a person to a project. `open` makes the share on first use, `undo` takes back what it did. */
    inviteToProject: (loginInput: string, prepare: () => Promise<{ shareId: string | null } & ShareOpening>) =>
      act(async () => {
        const login = checkLogin(loginInput);
        connection();
        const { shareId, ...opening } = await prepare();
        await invite(login, "project", shareId, opening);
        changed("threads", "projects");
      }),
    /** Records a new project share before anyone is on it. */
    async createProjectShare(relay: RelayConnection, project: { name: string; gitRemoteUrl: string }): Promise<string> {
      const title = project.name.slice(0, MAX_TITLE);
      const { share } = await relay.request("share.create", {
        kind: "project",
        title,
        projectName: title,
        gitRemoteUrl: project.gitRemoteUrl,
      });
      shares.set(share.id, share);
      return share.id;
    },
    /** With nobody left the share is deleted. */
    removeFromProject: (shareId: string, userId: string) =>
      act(async () => {
        await takeOff(connection(), shareId, userId);
        changed("threads", "projects");
      }),
    /** A member leaves; the owner's leaving ends the share for everyone. */
    leaveProject: (shareId: string) =>
      act(async () => {
        const relay = connection();
        const share = shares.get(shareId);
        if (share === undefined) return;
        if (share.owner.id === deps.me()?.id) await deleteShare(relay, shareId);
        else await relay.request("share.leave", { shareId }).catch(unlessGone);
        dropShare(shareId);
        changed("threads", "projects");
      }),
    renameProject: (shareId: string, name: string) =>
      act(async () => {
        const title = name.slice(0, MAX_TITLE);
        const share = shares.get(shareId);
        if (share === undefined || (share.title === title && share.projectName === title)) return;
        const answer = await connection().request("share.update", { shareId, title, projectName: title });
        shares.set(shareId, answer.share);
        changed("threads", "projects");
      }),
    /** Deleted copies come back when the person joins again. */
    forgetDismissed: store.forgetDismissed,

    dispose(): void {
      attach(null, null);
      work.stop();
    },
    /** Resolves when nothing is under way, so that a thread being created is also recorded. */
    idle: () => lock(async () => {}),
  };

  function checkLogin(input: string): string {
    const login = input.trim().replace(/^@/u, "");
    if (login === "") throw new LinkError("Enter a username.", "invalid");
    return login;
  }

  async function invite(login: string, what: "thread" | "project", known: string | null, opening: ShareOpening): Promise<void> {
    const relay = connection();
    if (login.toLowerCase() === deps.me()?.login.toLowerCase()) throw new LinkError("That's you.", "invalid");
    // Looked up first, so that a mistyped name leaves nothing behind.
    const { user } = await relay.request("user.lookup", { login });
    if (user === null) throw new LinkError(`No one with the username "${login}" has signed in to this relay yet.`, "not_found");
    const existing = known === null ? undefined : shares.get(known);
    if (existing !== undefined && peopleOf(existing).some((entry) => entry.id === user.id)) {
      throw new LinkError(`${nameOf(user)} is already on this ${what}.`);
    }
    if (existing?.pending.some((entry) => entry.id === user.id)) throw new LinkError(`${nameOf(user)} is already invited.`);

    const shareId = existing?.id ?? (await opening.open(relay));
    try {
      const { share } = await relay.request("share.invite", { shareId, login });
      shares.set(share.id, share);
    } catch (error) {
      if (existing === undefined) {
        opening.undo();
        // If this fails too, `converge` deletes the share: it has nobody on it.
        await deleteShare(relay, shareId).catch(() => {});
      }
      throw error;
    }
    store.useContact(user.id);
    if (!contacts.some((entry) => entry.id === user.id)) contacts = [...contacts, person(user)];
  }

  /** Takes a person off a share. False when nobody was left and the share is deleted. */
  async function takeOff(relay: RelayConnection, shareId: string, userId: string): Promise<boolean> {
    const before = shares.get(shareId);
    if (before !== undefined && [...before.members, ...before.pending].some((user) => user.id === userId)) {
      const answer = await relay.request("share.removeMember", { shareId, userId }).catch(unlessGone);
      const share = answer?.share ?? before;
      shares.set(share.id, {
        ...share,
        members: share.members.filter((user) => user.id !== userId),
        pending: share.pending.filter((user) => user.id !== userId),
      });
    }
    const share = shares.get(shareId);
    if (share !== undefined && !isDeserted(share)) return true;
    await deleteShare(relay, shareId);
    return false;
  }

  async function openShare(relay: RelayConnection, threadId: string): Promise<string> {
    const thread = await deps.localThread(threadId);
    if (thread === null) throw new LinkError("This thread does not exist any more.", "not_found");
    const title = thread.title.slice(0, MAX_TITLE);
    const { share } = await relay.request("share.create", {
      kind: "thread",
      title,
      projectName: await deps.projectName(thread.projectId),
      gitRemoteUrl: null,
    });
    try {
      const { channel } = await relay.request("channel.open", { shareId: share.id, hostThreadId: threadId, title });
      shares.set(share.id, share);
      channels.set(channel.id, channel);
      links.host.startSharing(threadId, channel.id);
    } catch (error) {
      await deleteShare(relay, share.id).catch(() => {});
      throw error;
    }
    return share.id;
  }

  function inviteGone(shareId: string) {
    return (error: unknown): never => {
      if (relayCode(error) !== "not_found") throw error;
      invites.delete(shareId);
      publish({ scope: "invites" });
      throw new LinkError("This invite was withdrawn.", "not_found");
    };
  }
}
