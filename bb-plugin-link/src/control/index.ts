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
import { createRelayHttp, normalizeRelayUrl } from "./relay-http.ts";
import { createRelayTransport } from "./relay-transport.ts";
import { createSections } from "./sections.ts";
import { createShareStore } from "./share-store.ts";
import { createShares, type LocalThread, type Shares } from "./shares.ts";
import { createVault } from "./vault.ts";

/** How long a reload waits for work under way, e.g. a shared thread being created. */
const FINISH_MS = 2_000;

/** The setting can be typed by hand. What is not an address is kept, and fails to connect. */
function tidy(url: string): string {
  try {
    return normalizeRelayUrl(url);
  } catch {
    return url;
  }
}

export interface Control {
  account: Account;
  shares: Shares;
  links: ThreadLinks;
  /** The relay address setting was changed, by anyone. */
  relayUrlChanged(url: string): void;
  /** Resolves soon after the signal aborts. */
  run(signal: AbortSignal): Promise<void>;
  dispose(): void;
}

export function createControl(
  bb: BbPluginApi,
  relayUrlSetting: { initial: string; save(url: string): Promise<unknown> },
): Control {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const store = createShareStore(db);
  const warn = (message: string) => bb.log.warn(message);
  const publish = (event: LinkChangedEvent) => bb.realtime.publish(LINK_CHANGED_CHANNEL, { ...event });
  const transport = createRelayTransport(warn);
  let relayUrl = tidy(relayUrlSetting.initial);
  let unsubscribe = () => {};

  const links = createThreadLinks({ bb, db, transport, onMirrorDeleted: (channelId) => shares.mirrorDeleted(channelId) });
  const sections = createSections(
    { list: () => bb.sdk.threadSections.list(), create: (args) => bb.sdk.threadSections.create(args) },
    store,
  );
  const shares = createShares({
    links,
    store,
    localThread,
    projectName: async (projectId) => (await bb.sdk.projects.get({ projectId })).name,
    sectionFor: sections.sectionFor,
    setNodes: transport.setNodes,
    me: () => account.me(),
    publish,
    warn,
  });
  const account = createAccount({
    vault: createVault(() => bb.storage.experimental_directory()),
    http: createRelayHttp(),
    relayUrl: {
      get: () => relayUrl,
      async set(url) {
        relayUrl = url;
        await relayUrlSetting.save(url);
      },
    },
    nodeId: store.nodeId,
    nodeName: hostname().replace(/\.local$/u, "").slice(0, 200) || "bb",
    openClient: (options) => new RelayClient({ ...options, requestTimeoutMs: 10_000, onListenerError: (error) => warn(errorText(error)) }),
    onClient(client, self) {
      if (client === null || self === null) transport.detach();
      else transport.attach(client, self);
      shares.attach(client, self);
    },
    onChanged() {
      publish({ scope: "account" });
      publish({ scope: "threads" });
      publish({ scope: "invites" });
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

  bb.events.on("thread.deleted", ({ thread }) => shares.localThreadChanged(thread.id));
  // bb offers "New thread" on every section heading. A thread of one's own does not belong
  // under someone else's name, so it goes to the ordinary list.
  bb.events.on("thread.created", ({ thread }) => {
    if (thread.sectionId === null || thread.providerId === LINK_PROVIDER_ID || store.sectionOwner(thread.sectionId) === null) return;
    void bb.sdk.threads.update({ threadId: thread.id, sectionId: null }).catch((error: unknown) => warn(errorText(error)));
  });

  return {
    account,
    shares,
    links,
    relayUrlChanged(typed) {
      const url = tidy(typed);
      if (url === relayUrl) return;
      relayUrl = url;
      void account.relayUrlChanged();
    },
    async run(signal) {
      unsubscribe();
      unsubscribe = bb.sdk.subscribe({
        event: "thread:changed",
        callback: (event) => {
          if (event.id !== undefined && event.changes.includes("title-changed")) shares.localThreadChanged(event.id);
        },
      });
      links.start();
      await account.run(signal);
      unsubscribe();
      await Promise.race([shares.idle(), new Promise((resolve) => setTimeout(resolve, FINISH_MS).unref())]);
    },
    dispose() {
      unsubscribe();
      shares.dispose();
      transport.detach();
      links.dispose();
    },
  };
}
