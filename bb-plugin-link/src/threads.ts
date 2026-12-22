/**
 * The mirroring data plane as one object: what the control plane (accounts,
 * invites, shares) and the RPC handlers call.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createGuest, type GuestSide } from "./guest/index.ts";
import { createHost, type HostSide } from "./host/index.ts";
import type { Person } from "./protocol/channel.ts";
import { LINK_CHANGED_CHANNEL, type LinkChangedEvent } from "./rpc-contract.ts";
import { createThreadStore } from "./state/thread-store.ts";
import type { LinkTransport } from "./transport.ts";
import type BetterSqlite3 from "better-sqlite3";

export interface ThreadLinks {
  host: HostSide;
  guest: GuestSide;
  /** Backs the `threads.authors` RPC for hosted threads and mirrors alike. */
  authors(threadId: string): Record<string, Person>;
  /** True for every thread that is not a mirror. */
  isHostOnline(threadId: string): boolean;
  start(): void;
  dispose(): void;
}

/** `db` must have had `MIGRATIONS` applied. Call inside the plugin factory: it registers the provider. */
export function createThreadLinks(args: {
  bb: BbPluginApi;
  db: BetterSqlite3.Database;
  transport: LinkTransport;
  onMirrorDeleted(channelId: string): void;
}): ThreadLinks {
  const { bb, transport } = args;
  const store = createThreadStore(args.db);
  const publish = (event: LinkChangedEvent) => bb.realtime.publish(LINK_CHANGED_CHANNEL, { ...event });
  const onAuthorsChanged = (threadId: string) => publish({ scope: "authors", threadId });
  const host = createHost({ bb, store, transport, onAuthorsChanged });
  const guest = createGuest({
    bb,
    store,
    transport,
    onAuthorsChanged,
    onMirrorDeleted: args.onMirrorDeleted,
    onHostOnlineChanged: (threadId) => publish({ scope: "threads", threadId }),
  });
  return {
    host,
    guest,
    authors: (threadId) => (store.mirror(threadId) === null ? host.authors(threadId) : guest.authors(threadId)),
    isHostOnline: (threadId) => store.mirror(threadId) === null || guest.isHostOnline(threadId),
    start() {
      host.start();
      guest.start();
    },
    dispose() {
      host.dispose();
      guest.dispose();
    },
  };
}
