/**
 * The invited side: threads that run in someone else's bb, shown as threads of
 * this one. Registers the `link` provider, whose server bridge is fed by
 * mirrors (`mirror.ts`).
 */
import { randomUUID } from "node:crypto";
import type {
  BbPluginApi,
  experimental_PluginServerBridge,
  experimental_PluginServerBridgeHost,
} from "@get-bb/plugin-sdk";
import type { Person } from "../protocol/channel.ts";
import { errorText } from "../serial.ts";
import type { ThreadStore } from "../state/thread-store.ts";
import type { LinkTransport } from "../transport.ts";
import { INIT_MARKER, readMarker } from "./marker.ts";
import { createMirror, type Mirror, type MirrorDeps } from "./mirror.ts";

export const LINK_PROVIDER_ID = "link";
const PERSONAL_PROJECT_ID = "proj_personal";

export interface GuestDeps {
  bb: BbPluginApi;
  store: ThreadStore;
  transport: LinkTransport;
  onAuthorsChanged(threadId: string): void;
  onHostOnlineChanged(threadId: string): void;
  /** The local person deleted a mirror that was still being shared with them. */
  onMirrorDeleted(channelId: string): void;
}

export interface MirrorOptions {
  title: string;
  projectName: string;
  hostUser: Person;
  /** Where the mirror's thread is created. Defaults to the Personal project. */
  projectId?: string;
  sectionId?: string | null;
}

export interface GuestSide {
  /**
   * Creates the local thread for a channel and starts filling it. Returns the thread's id; the same one when
   * called again. An ended mirror of the channel is taken up again where it is.
   */
  createMirror(channel: string, options: MirrorOptions): Promise<string>;
  /** The thread is not shared with this bb any more: keeps it as a readable copy whose sends are refused. */
  endMirror(threadId: string): void;
  /** Forgets the mirror. The local thread stays, readable, unless `deleteThread`. */
  removeMirror(threadId: string, options?: { deleteThread?: boolean }): Promise<void>;
  mirrors(): { threadId: string; channelId: string; hostUser: Person; title: string; projectName: string; hostOnline: boolean; ended: boolean }[];
  isHostOnline(threadId: string): boolean;
  /** Authors of the messages in a mirror that the local person did not write, by local message sequence. */
  authors(threadId: string): Record<string, Person>;
  /** Resumes the mirrors of an earlier run. */
  start(): void;
  dispose(): void;
}

export function createGuest(deps: GuestDeps): GuestSide {
  const { bb, store, transport } = deps;
  const mirrors = new Map<string, Mirror>();
  const creating = new Map<string, Promise<string>>();
  let bridgeHost: experimental_PluginServerBridgeHost | null = null;
  /** The bridge exists and bb has put back the turns that were open before a restart. */
  let recovered = false;
  const byChannel = (channelId: string) => [...mirrors.values()].find((mirror) => mirror.channelId === channelId);
  const mirrorDeps: MirrorDeps = { ...deps, bridgeHost: () => (recovered ? bridgeHost : null) };

  registerProvider(bb, (host) => {
    bridgeHost = host;
    recovered = false;
    // bb always asks for recovery first; this only covers a bb that does not.
    resumeSoon(host, 10_000);
    return createBridge(host);
  });

  function resumeSoon(host: experimental_PluginServerBridgeHost, ms: number): void {
    setTimeout(() => {
      if (bridgeHost !== host || recovered) return;
      recovered = true;
      for (const mirror of mirrors.values()) mirror.wake();
    }, ms).unref();
  }

  const cleanups = [
    transport.onFrame((frame) => {
      const mirror = byChannel(frame.channelId);
      // Only the bb that runs the thread may say what is in it.
      if (mirror !== undefined && frame.from.nodeId === mirror.hostNodeId) mirror.receive(frame.payload);
    }),
    transport.onPresence(() => {
      for (const mirror of mirrors.values()) mirror.presenceChanged();
    }),
    transport.onConnection(() => {
      for (const mirror of mirrors.values()) mirror.presenceChanged();
    }),
    bb.events.on("thread.deleted", ({ thread }) => {
      const record = store.mirror(thread.id);
      forget(thread.id);
      if (record !== null && !record.ended) deps.onMirrorDeleted(record.channelId);
    }),
    // Refusing here keeps the text in the message box; refusing in the provider would lose it.
    bb.experimental_hooks.on("message.dispatch", (context) => {
      const mirror = mirrors.get(context.thread.id);
      if (mirror === undefined || readMarker(context.input.blocks) !== null) return { action: "proceed" };
      if (context.input.blocks.some((block) => block.type !== "text")) {
        return { action: "reject", message: "Files cannot be sent to a thread that runs on another computer yet." };
      }
      const refusal = mirror.refusal();
      return refusal === null ? { action: "proceed" } : { action: "reject", message: refusal };
    }),
  ];

  function open(threadId: string): Mirror | undefined {
    const record = store.mirror(threadId);
    if (record === null) return undefined;
    const mirror = mirrors.get(threadId) ?? createMirror(mirrorDeps, record);
    mirrors.set(threadId, mirror);
    return mirror;
  }

  function forget(threadId: string): void {
    mirrors.get(threadId)?.dispose();
    mirrors.delete(threadId);
    store.removeMirror(threadId);
  }

  function createBridge(host: experimental_PluginServerBridgeHost): experimental_PluginServerBridge {
    const take = async (params: Parameters<experimental_PluginServerBridge["turnStart"]>[0]): Promise<void> => {
      const { threadId, clientRequestId, input } = params;
      const marker = readMarker(input);
      if (marker?.kind === "init") {
        host.emit(threadId, [
          { kind: "input.accepted", clientRequestId },
          { kind: "turn.open" },
          { kind: "turn.boundary", status: "completed" },
        ]);
        return;
      }
      const mirror = mirrors.get(threadId);
      if (mirror === undefined) {
        throw new Error("This provider only shows threads other people share with you. Start a new thread with another agent.");
      }
      if (marker !== null) return mirror.received(marker.rowId, clientRequestId);
      const text = input.map((part) => (part.type === "text" && part.visibility !== "agent-only" ? part.text : "")).join("");
      if (text.trim() === "") throw new Error("Only text can be sent to a shared thread.");
      await mirror.sendTyped(text, clientRequestId);
    };
    return {
      threadStart: () => Promise.resolve({ providerThreadId: `link-${randomUUID()}` }),
      threadResume: ({ providerThreadId }) => Promise.resolve({ providerThreadId }),
      turnStart: take,
      turnSteer: take,
      async threadStop({ threadId }) {
        const mirror = mirrors.get(threadId);
        if (mirror === undefined) return {};
        // Putting the mirror away here must not stop the other person's run.
        const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
        if (thread !== null && thread.archivedAt === null) await mirror.stop();
        return {};
      },
      recoverThreads({ threads }) {
        const running = new Set(threads.map((thread) => thread.threadId));
        const known = store.mirrors().map((mirror) => mirror.threadId);
        for (const threadId of known) if (!running.has(threadId)) open(threadId)?.turnLost();
        resumeSoon(host, 50);
        return Promise.resolve({ inFlight: known.filter((threadId) => running.has(threadId)) });
      },
      dispose() {
        if (bridgeHost === host) bridgeHost = null;
      },
    };
  }

  async function create(channel: string, options: MirrorOptions): Promise<string> {
    const thread = await bb.sdk.threads.spawn({
      projectId: options.projectId ?? PERSONAL_PROJECT_ID,
      providerId: LINK_PROVIDER_ID,
      title: options.title,
      environment: { type: "project-default" },
      input: [{ type: "text", text: INIT_MARKER, mentions: [], visibility: "agent-only" }],
      ...(options.sectionId === undefined ? {} : { sectionId: options.sectionId }),
    });
    store.addMirror({
      threadId: thread.id,
      channelId: channel,
      hostUser: options.hostUser,
      title: options.title,
      projectName: options.projectName,
    });
    open(thread.id);
    return thread.id;
  }

  async function resumeOrCreate(channel: string, options: MirrorOptions): Promise<string> {
    const existing = store.mirrors().find((mirror) => mirror.channelId === channel);
    if (existing === undefined) return create(channel, options);
    const { threadId } = existing;
    if (existing.ended) {
      store.setMirrorEnded(threadId, false);
      open(threadId)?.setEnded(false);
    }
    return threadId;
  }

  return {
    createMirror(channel, options) {
      const pending = creating.get(channel) ?? resumeOrCreate(channel, options).finally(() => creating.delete(channel));
      creating.set(channel, pending);
      return pending;
    },
    endMirror(threadId) {
      store.setMirrorEnded(threadId, true);
      mirrors.get(threadId)?.setEnded(true);
    },
    async removeMirror(threadId, options = {}) {
      forget(threadId);
      if (options.deleteThread === true) {
        await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: true }).catch((error: unknown) => bb.log.warn(errorText(error)));
      }
    },
    mirrors: () =>
      store.mirrors().map(({ threadId, channelId, hostUser, title, projectName, ended }) => ({
        threadId,
        channelId,
        hostUser,
        title,
        projectName,
        ended,
        hostOnline: mirrors.get(threadId)?.isHostOnline() ?? false,
      })),
    isHostOnline: (threadId) => mirrors.get(threadId)?.isHostOnline() ?? false,
    authors: (threadId) =>
      Object.fromEntries(store.mirrorAuthors(threadId).map(({ seq, person }) => [String(seq), person])),
    start() {
      for (const { threadId } of store.mirrors()) open(threadId);
    },
    dispose() {
      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
      for (const mirror of mirrors.values()) mirror.dispose();
      mirrors.clear();
    },
  };
}

function registerProvider(
  bb: BbPluginApi,
  createBridge: (host: experimental_PluginServerBridgeHost) => experimental_PluginServerBridge,
): void {
  bb.providers.register({
    id: LINK_PROVIDER_ID,
    displayName: "Shared thread",
    icon: "Users",
    strings: {
      signInHint: "Shared threads run in the other person's bb.",
      expiredHint: "Shared threads run in the other person's bb.",
      installUrl: "https://github.com/get-bb/bb",
    },
    maintenance: { health: false, usage: false, installation: false },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full"],
      reasoningLevels: ["medium"],
    },
    reasoningLevels: [{ id: "medium", label: "Set by the owner" }],
    composerActions: [],
    models: {
      fallback: [
        {
          id: "shared",
          displayName: "Owner's agent",
          description: "The agent, model and permissions are the owner's.",
          supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Set by the owner" }],
          defaultReasoningEffort: "medium",
          isDefault: true,
        },
      ],
    },
    experimental_placement: "server",
    experimental_serverBridge: createBridge,
  });
}
