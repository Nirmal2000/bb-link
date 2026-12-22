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
import { MAX_FILES_BYTES, type Person } from "../protocol/channel.ts";
import { errorText } from "../serial.ts";
import type { ThreadStore } from "../state/thread-store.ts";
import type { LinkTransport } from "../transport.ts";
import { INIT_MARKER, readMarker } from "./marker.ts";
import { createMirror, type Mirror, type MirrorDeps, type TypedFile } from "./mirror.ts";

export const LINK_PROVIDER_ID = "link";
const PERSONAL_PROJECT_ID = "proj_personal";

export interface GuestDeps {
  bb: BbPluginApi;
  store: ThreadStore;
  transport: LinkTransport;
  onAuthorsChanged(threadId: string): void;
  /** The host went on- or offline, or the earlier messages were copied. */
  onStateChanged(threadId: string): void;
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
  mirrors(): { threadId: string; channelId: string; hostUser: Person; title: string; projectName: string; hostOnline: boolean; ended: boolean; copying: boolean }[];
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
      const files = fileRefusal(context.input.blocks);
      if (files !== null) return { action: "reject", message: files };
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
      const files = await readFiles(host, threadId, input);
      if (text.trim() === "" && files.length === 0) throw new Error("The message is empty.");
      await mirror.sendTyped(text, clientRequestId, files);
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
        copying: mirrors.get(threadId)?.isCopying() ?? false,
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

interface InputBlock {
  type: string;
  hostId?: string | undefined;
  sizeBytes?: number | undefined;
}

const TOO_LARGE = `Files in one message to a shared thread can be ${MAX_FILES_BYTES / 1024 / 1024} MB together at most.`;

/** Why a message's files cannot go to the thread's owner. */
export function fileRefusal(blocks: readonly InputBlock[]): string | null {
  const files = blocks.filter((block) => block.type !== "text");
  if (files.some((file) => file.type !== "localImage" && file.type !== "localFile")) {
    return "Images by link cannot be sent to a shared thread. Attach the image as a file.";
  }
  if (files.some((file) => file.hostId !== undefined)) {
    return "This file is on one of your machines, where a shared thread cannot read it. Attach it from your computer.";
  }
  return files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0) > MAX_FILES_BYTES ? TOO_LARGE : null;
}

async function readFiles(
  host: experimental_PluginServerBridgeHost,
  threadId: string,
  input: Parameters<experimental_PluginServerBridge["turnStart"]>[0]["input"],
): Promise<TypedFile[]> {
  const files: TypedFile[] = [];
  let size = 0;
  for (const part of input) {
    if (part.type !== "localImage" && part.type !== "localFile") continue;
    const { name, mimeType, bytes } = await host.readAttachment({ threadId, path: part.path });
    size += bytes.length;
    if (size > MAX_FILES_BYTES) throw new Error(TOO_LARGE);
    files.push({ name, mimeType, bytes });
  }
  return files;
}

function registerProvider(
  bb: BbPluginApi,
  createBridge: (host: experimental_PluginServerBridgeHost) => experimental_PluginServerBridge,
): void {
  bb.providers.register({
    id: LINK_PROVIDER_ID,
    displayName: "Shared thread",
    // bb lists an "installed" provider only where its host bridge says it is there. This one has no
    // host bridge, so it is never offered for a new thread; threads that have it still work.
    experimental_visibility: "installed",
    icon: "Users",
    strings: {
      signInHint: "Shared threads run in the other person's bb.",
      expiredHint: "Shared threads run in the other person's bb.",
      installUrl: "https://github.com/get-bb/bb",
    },
    maintenance: { health: true, usage: false, installation: false },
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
