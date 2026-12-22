/** The control plane as one object: account, connection, shares and invites, wired to bb and to the data plane. */
import { hostname } from "node:os";
import { experimental_BbHttpError as BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { LINK_PROVIDER_ID } from "../guest/index.ts";
import { RelayClient } from "../relay-client.ts";
import { LINK_CHANGED_CHANNEL, type LinkChangedEvent } from "../rpc-contract.ts";
import { errorText } from "../serial.ts";
import { MIGRATIONS } from "../state/migrations.ts";
import { createThreadLinks, type ThreadLinks } from "../threads.ts";
import { createAccount, type Account } from "./account.ts";
import { createProjectHost } from "./project-host.ts";
import { createProjects, type Projects } from "./projects.ts";
import { createRelayHttp } from "./relay-http.ts";
import { createRelayTransport } from "./relay-transport.ts";
import { createSections } from "./sections.ts";
import { createSetupPlugin } from "./setup-plugin.ts";
import { createShareStore } from "./share-store.ts";
import { createShares, type LocalThread, type Shares } from "./shares.ts";
import { createVault } from "./vault.ts";

/** How long a reload waits for work under way, e.g. a shared thread being created. */
const FINISH_MS = 2_000;
/** Makes up for a thread event that was missed. */
const RECONCILE_MS = 60_000;

export interface Control {
  account: Account;
  shares: Shares;
  projects: Projects;
  links: ThreadLinks;
  /** Resolves soon after the signal aborts. */
  run(signal: AbortSignal): Promise<void>;
  dispose(): void;
}

const RELAY_URL_KEY = "relay-url";

export async function createControl(bb: BbPluginApi): Promise<Control> {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = createShareStore(db);
  const warn = (message: string) => bb.log.warn(message);
  const publish = (event: LinkChangedEvent) => bb.realtime.publish(LINK_CHANGED_CHANNEL, { ...event });
  const transport = createRelayTransport(warn);
  const vault = createVault(() => bb.storage.experimental_directory());
  // Versions before this one kept the address in a setting; the sign-in names it too.
  let relayUrl = (await bb.storage.kv.get<string>(RELAY_URL_KEY)) ?? vault.session()?.relayUrl ?? "";
  let unsubscribe = () => {};
  let disposed = false;

  const links = createThreadLinks({ bb, db, transport, onMirrorDeleted: (channelId) => shares.mirrorDeleted(channelId) });
  const sections = createSections(
    {
      list: () => bb.sdk.threadSections.list(),
      create: (args) => bb.sdk.threadSections.create(args),
      remove: (sectionId) => bb.sdk.threadSections.delete({ id: sectionId }),
      async isEmpty(sectionId) {
        for (const archived of [false, true]) {
          if ((await bb.sdk.threads.list({ sectionId, archived, includeHidden: true, limit: 1 })).length > 0) return false;
        }
        return true;
      },
    },
    store,
  );
  const projects: Projects = createProjects({
    shares: () => shares,
    store,
    host: createProjectHost(bb.sdk, () => disposed),
    setup: createSetupPlugin(bb.sdk),
    me: () => account.me(),
    privateKey: () => vault.keys().privateKey,
    publish,
    info: (message) => bb.log.info(message),
    warn,
  });
  const shares: Shares = createShares({
    links,
    store,
    localThread,
    projectName: async (projectId) => (await bb.sdk.projects.get({ projectId })).name,
    sectionFor: sections.sectionFor,
    projects: projects.side,
    tidySections: sections.removeEmpty,
    sections: store.sectionIds,
    setNodes: transport.setNodes,
    me: () => account.me(),
    publish,
    warn,
  });
  const account = createAccount({
    vault,
    http: createRelayHttp(),
    relayUrl: {
      get: () => relayUrl,
      async set(url) {
        relayUrl = url;
        await bb.storage.kv.set(RELAY_URL_KEY, url);
      },
    },
    nodeId: store.nodeId,
    nodeName: hostname().replace(/\.local$/u, "").slice(0, 200) || "bb",
    openClient: (options) => new RelayClient({ ...options, requestTimeoutMs: 10_000, onListenerError: (error) => warn(errorText(error)) }),
    onClient(client, self) {
      if (client === null || self === null) transport.detach();
      else transport.attach(client, self);
      shares.attach(client, self);
      projects.attach(client);
    },
    onChanged() {
      publish({ scope: "account" });
      publish({ scope: "threads" });
      publish({ scope: "invites" });
      publish({ scope: "projects" });
    },
    warn,
  });

  async function localThread(threadId: string): Promise<LocalThread | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.deletedAt !== null) return null;
      return {
        title: thread.title ?? thread.titleFallback ?? "Untitled thread",
        projectId: thread.projectId,
        ordinary: thread.providerId !== LINK_PROVIDER_ID,
      };
    } catch (error) {
      if (error instanceof BbHttpError && error.status === 404) return null;
      throw error;
    }
  }

  bb.events.on("thread.deleted", ({ thread }) => {
    shares.localThreadChanged(thread.id);
    if (thread.sectionId !== null && store.sectionOwner(thread.sectionId) !== null) shares.tidy();
  });
  for (const event of ["thread.created", "thread.archived", "thread.unarchived", "thread.deleted"] as const) {
    bb.events.on(event, ({ thread }) => {
      if (thread.providerId !== LINK_PROVIDER_ID) projects.localProjectChanged(thread.projectId);
    });
  }
  // bb offers "New thread" on every section heading. A thread of one's own does not belong
  // under someone else's name, so it goes to the ordinary list.
  bb.events.on("thread.created", ({ thread }) => {
    if (thread.sectionId === null || thread.providerId === LINK_PROVIDER_ID || store.sectionOwner(thread.sectionId) === null) return;
    void bb.sdk.threads.update({ threadId: thread.id, sectionId: null }).catch((error: unknown) => warn(errorText(error)));
  });

  return {
    account,
    shares,
    projects,
    links,
    async run(signal) {
      unsubscribe();
      const offs = [
        bb.sdk.subscribe({
          event: "thread:changed",
          callback: (event) => {
            if (event.id !== undefined && event.changes.includes("title-changed")) shares.localThreadChanged(event.id);
          },
        }),
        bb.sdk.subscribe({
          event: "project:changed",
          callback: (event) => {
            const mine = event.changes.some((change) => ["project-updated", "project-deleted", "project-sources-changed"].includes(change));
            if (event.id !== undefined && mine) projects.localProjectChanged(event.id);
          },
        }),
      ];
      const timer = setInterval(() => projects.linked().length > 0 && shares.poke(), RECONCILE_MS);
      unsubscribe = () => {
        clearInterval(timer);
        for (const off of offs) off();
      };
      links.start();
      await account.run(signal);
      unsubscribe();
      await Promise.race([shares.idle(), new Promise((resolve) => setTimeout(resolve, FINISH_MS).unref())]);
    },
    dispose() {
      disposed = true;
      unsubscribe();
      projects.dispose();
      shares.dispose();
      transport.detach();
      links.dispose();
    },
  };
}
