/** A relay client and data-plane links that only record what the control plane does with them. */
import Database from "better-sqlite3";
import type { Person } from "../src/protocol/channel.ts";
import type { RelayChannel, RelayInvite, RelayNode, RelayShare } from "../src/protocol/messages.ts";
import type { RelayConnection } from "../src/control/relay-transport.ts";
import { createShareStore } from "../src/control/share-store.ts";
import { createShares, type LocalThread } from "../src/control/shares.ts";
import { MIGRATIONS } from "../src/state/migrations.ts";
import type { ThreadLinks } from "../src/threads.ts";
import { ana, ben, cat, tick } from "./fakes.ts";

export function failure(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** The relay as one client sees it. Tests change the lists, then push or reconnect. */
export function fakeRelay(self: Person, nodeId: string) {
  const users = [ana, ben, cat];
  const world = {
    shares: [] as RelayShare[],
    invites: [] as RelayInvite[],
    channels: [] as RelayChannel[],
    nodes: [] as RelayNode[],
    /** People who accept at once because they did before. */
    known: new Set<string>(),
  };
  const calls: { type: string; params: any }[] = [];
  const listeners = new Map<string, Set<(push: any) => void>>();
  const states = new Set<(state: any, error: any) => void>();
  let state: RelayConnection["state"] = "offline";
  const share = (id: string) => {
    const found = world.shares.find((entry) => entry.id === id);
    if (found === undefined) throw failure("not_found");
    return found;
  };
  const answers: Record<string, (params: any) => unknown> = {
    "share.list": () => ({ shares: world.shares }),
    "invite.list": () => ({ invites: world.invites }),
    "channel.list": () => ({ channels: world.channels }),
    "contacts.list": () => ({ contacts: users.filter((user) => world.known.has(user.id)) }),
    "share.nodes": () => ({ nodes: world.nodes }),
    "user.lookup": ({ login }) => ({ user: users.find((user) => user.login === login.toLowerCase()) ?? null }),
    "share.create": (params) => {
      const made = { ...params, id: `s${calls.length}`, owner: self, members: [], pending: [], createdAt: Date.now() };
      world.shares.push(made);
      return { share: made };
    },
    "share.update": ({ shareId, ...changes }) => ({ share: Object.assign(share(shareId), changes) }),
    "share.invite": ({ shareId, login }) => {
      const user = users.find((entry) => entry.login === login.toLowerCase())!;
      share(shareId)[world.known.has(user.id) ? "members" : "pending"].push(user);
      return { share: share(shareId), autoAccepted: world.known.has(user.id) };
    },
    "share.removeMember": ({ shareId, userId }) => {
      const target = share(shareId);
      target.members = target.members.filter((user) => user.id !== userId);
      target.pending = target.pending.filter((user) => user.id !== userId);
      return { share: target };
    },
    "share.delete": ({ shareId }) => {
      share(shareId);
      forget(shareId);
      return {};
    },
    "share.leave": ({ shareId }) => {
      share(shareId);
      forget(shareId);
      return {};
    },
    "channel.open": ({ shareId, hostThreadId, title }) => {
      const channel = channelOf(shareId, nodeId, self.id, hostThreadId, title);
      world.channels.push(channel);
      return { channel };
    },
    "channel.update": ({ channelId, title }) => {
      const channel = Object.assign(world.channels.find((entry) => entry.id === channelId)!, { title });
      return { channel };
    },
    "invite.accept": ({ shareId }) => {
      const invite = world.invites.find((entry) => entry.share.id === shareId);
      if (invite === undefined) throw failure("not_found");
      const accepted = { ...invite.share, members: [...invite.share.members, self] };
      world.shares.push(accepted);
      return { share: accepted, channels: world.channels.filter((channel) => channel.shareId === shareId) };
    },
    "invite.decline": () => ({}),
  };
  function forget(shareId: string) {
    world.shares = world.shares.filter((entry) => entry.id !== shareId);
    world.channels = world.channels.filter((entry) => entry.shareId !== shareId);
  }
  const client = {
    get state() {
      return state;
    },
    lastError: null,
    get stopped() {
      return false;
    },
    async request(type: string, params: any = {}) {
      calls.push({ type, params });
      await tick(1);
      if (state !== "online") throw failure("offline");
      // The relay's answers are copies, never the plugin's own objects.
      return structuredClone(answers[type]!(params));
    },
    sendFrame: () => true,
    on(type: string, listener: (push: any) => void) {
      const set = listeners.get(type) ?? new Set();
      listeners.set(type, set);
      set.add(listener);
      return () => set.delete(listener);
    },
    onStateChange(listener: (next: any, error: any) => void) {
      states.add(listener);
      return () => states.delete(listener);
    },
    connect() {},
    close: async () => {},
  } as unknown as RelayConnection;
  return {
    client,
    world,
    answers,
    calls,
    called: (type: string) => calls.filter((call) => call.type === type).map((call) => call.params),
    setState(next: RelayConnection["state"]) {
      state = next;
      for (const listener of states) listener(next, null);
    },
    push(type: string, body: object) {
      for (const listener of listeners.get(type) ?? []) listener(structuredClone({ t: type, ...body }));
    },
  };
}

export const channelOf = (shareId: string, hostNodeId: string, hostUserId: string, hostThreadId: string, title = "T"): RelayChannel => ({
  id: `${hostNodeId}:${hostThreadId}`,
  shareId,
  hostNodeId,
  hostUserId,
  hostThreadId,
  title,
  createdAt: 1,
});
export const shareOf = (id: string, owner: Person, members: Person[], over: Partial<RelayShare> = {}): RelayShare => ({
  id,
  kind: "thread",
  owner,
  members,
  pending: [],
  title: "T",
  projectName: "storefront",
  gitRemoteUrl: null,
  createdAt: Date.now(),
  ...over,
});

export function fakeLinks() {
  const hosting = new Map<string, string>();
  const mirrors = new Map<string, { channelId: string; hostUser: Person; title: string; projectName: string; ended: boolean; sectionId: unknown }>();
  let failNext = 0;
  const links = {
    host: {
      startSharing: (threadId: string, channelId: string) => void hosting.set(threadId, channelId),
      stopSharing: (threadId: string) => void hosting.delete(threadId),
      sharing: () => [...hosting].map(([threadId, channelId]) => ({ threadId, channelId })),
    },
    guest: {
      async createMirror(channelId: string, options: any) {
        await tick(1);
        if (failNext > 0) {
          failNext -= 1;
          throw new Error("bb is busy");
        }
        const known = [...mirrors].find(([, mirror]) => mirror.channelId === channelId);
        if (known !== undefined) {
          known[1].ended = false;
          return known[0];
        }
        const threadId = `mirror-${mirrors.size + 1}`;
        mirrors.set(threadId, { channelId, ended: false, ...options });
        return threadId;
      },
      endMirror: (threadId: string) => void (mirrors.get(threadId)!.ended = true),
      removeMirror: async (threadId: string) => void mirrors.delete(threadId),
      mirrors: () => [...mirrors].map(([threadId, mirror]) => ({ threadId, hostOnline: true, ...mirror })),
    },
  } as unknown as { host: ThreadLinks["host"]; guest: ThreadLinks["guest"] };
  return { links, hosting, mirrors, failCreate: (times: number) => void (failNext = times) };
}

/** One bb's control plane, connected as `me`. `db` carries over from an earlier run. */
export function control(me: Person, options: { db?: Database.Database; plane?: ReturnType<typeof fakeLinks> } = {}) {
  const db = options.db ?? new Database(":memory:");
  if (options.db === undefined) for (const statement of MIGRATIONS) db.exec(statement);
  const nodeId = `node-${me.login}`;
  const relay = fakeRelay(me, nodeId);
  const plane = options.plane ?? fakeLinks();
  const threads = new Map<string, LocalThread>([["t1", { title: "Fix checkout", projectId: "p1", ordinary: true }]]);
  const published: string[] = [];
  const warnings: string[] = [];
  const nodes: RelayNode[] = [];
  const signedIn = { user: me as Person | null };
  const shares = createShares({
    links: plane.links,
    store: createShareStore(db as never),
    localThread: async (threadId) =>
      threads.get(threadId) ?? (plane.mirrors.has(threadId) ? { title: "", projectId: "proj_personal", ordinary: false } : null),
    projectName: async () => "storefront",
    sectionFor: async (owner, projectName) => `${projectName}/${owner.login}`,
    projects: { threads: async () => null, projectOf: () => null, sharedName: () => null, relayChanged() {} },
    tidySections: async () => {},
    sections: () => [],
    setNodes: (list) => void nodes.push(...list),
    me: () => signedIn.user,
    publish: (event) => void published.push(event.scope),
    warn: (message) => void warnings.push(message),
  });
  shares.attach(relay.client, { nodeId });
  return { db, relay, plane, threads, published, warnings, nodes, shares, signedIn, online: () => relay.setState("online") };
}
