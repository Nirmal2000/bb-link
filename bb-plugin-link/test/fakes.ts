/** A small stand-in for a bb and for the relay, faithful where the mirroring code depends on it. */
import Database from "better-sqlite3";
import { threadDeltaSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { experimental_createDeltaAssembler as createDeltaAssembler } from "@get-bb/plugin-sdk/provider-bridge/testing";
import type { BbPluginApi, experimental_PluginServerBridgeHost } from "@get-bb/plugin-sdk";
import type { ThreadDelta } from "../src/bb-types.ts";
import type { ChannelState, Person, WireRow } from "../src/protocol/channel.ts";
import { MIGRATIONS } from "../src/state/migrations.ts";
import { createThreadStore, type ThreadStore } from "../src/state/thread-store.ts";
import type { IncomingFrame, LinkTransport, PresenceEvent } from "../src/transport.ts";

export const ana: Person = { id: "u-ana", login: "ana", name: "Ana", avatarUrl: null };
export const ben: Person = { id: "u-ben", login: "ben", name: "Ben", avatarUrl: null };
export const cat: Person = { id: "u-cat", login: "cat", name: "Cat", avatarUrl: null };

export function memoryStore(): ThreadStore {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return createThreadStore(db as never);
}

export const tick = (ms = 5) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export async function until(check: () => boolean, what: string, ms = 4000): Promise<void> {
  for (let waited = 0; waited < ms; waited += 5) {
    if (check()) return;
    await tick();
  }
  throw new Error(`timed out waiting until ${what}`);
}

export function fakeTransport(nodeId: string, user: Person) {
  const frames = new Set<(frame: IncomingFrame) => void>();
  const presence = new Set<(event: PresenceEvent) => void>();
  const connection = new Set<(connected: boolean) => void>();
  const online = new Set<string>();
  const sent: { channelId: string; payload: any; toNodeId: string | undefined }[] = [];
  const add = <T>(set: Set<T>, value: T) => {
    set.add(value);
    return () => void set.delete(value);
  };
  const transport: LinkTransport = {
    self: () => ({ nodeId, user }),
    connected: () => true,
    isNodeOnline: (id) => online.has(id),
    sendFrame: (channelId, payload, toNodeId) => void sent.push({ channelId, payload: structuredClone(payload), toNodeId }),
    onFrame: (callback) => add(frames, callback),
    onPresence: (callback) => add(presence, callback),
    onConnection: (callback) => add(connection, callback),
  };
  return {
    transport,
    sent,
    ofType: (t: string) => sent.map((entry) => entry.payload).filter((payload) => payload.t === t),
    deliver: (frame: IncomingFrame) => frames.forEach((callback) => callback(frame)),
    setOnline(id: string, value: boolean) {
      if (value) online.add(id);
      else online.delete(id);
      presence.forEach((callback) => callback({ nodeId: id, userId: "", online: value }));
    },
  };
}

export interface Shown {
  kind: "user" | "assistant" | "reasoning" | "command" | "provider-message" | "warning" | "error" | "turn-end" | "other";
  text: string;
}

/**
 * The local thread of a mirror: validates every delta against bb's grammar,
 * assembles it with bb's assembler, and lists what a reader would see. A
 * message is listed where bb accepted it.
 */
export function fakeLocalThread(threadId: string) {
  const assembler = createDeltaAssembler({ providerId: "link" });
  const shown: Shown[] = [];
  const requests = new Map<string, { seq: number; text: string; input: any[]; accepted: boolean }>();
  const queued: string[] = [];
  let turnOpen = false;
  let seq = 0;
  let onRequest: (input: any[], requestId: string) => Promise<void> | void = () => {};
  const forms: { args: any; signal: AbortSignal; settle(result: unknown): void }[] = [];
  const interactions: { id: string; payload: any; status: string; resolution: unknown; resolve(value: unknown): void }[] = [];

  function emit(id: string, deltas: readonly ThreadDelta[]): void {
    if (id !== threadId) throw new Error(`unexpected thread ${id}`);
    for (const delta of deltas) threadDeltaSchema.parse(delta);
    for (const event of assembler.assemble({ threadId, deltas: [...deltas] }) as any[]) {
      if (event.type === "turn/started") turnOpen = true;
      if (event.type === "turn/completed") {
        turnOpen = false;
        shown.push({ kind: "turn-end", text: event.status });
      }
      if (event.type === "turn/input/accepted") {
        const request = requests.get(event.clientRequestId);
        if (request === undefined || request.accepted) throw new Error(`bad accept ${event.clientRequestId}`);
        request.accepted = true;
        shown.push({ kind: "user", text: request.text });
      }
      if (event.type === "provider/warning") shown.push({ kind: "warning", text: event.summary ?? "" });
      if (event.type === "provider/error") shown.push({ kind: "error", text: event.detail ?? event.message });
      if (event.type === "item/completed") {
        const { item } = event;
        if (item.type === "agentMessage") shown.push({ kind: "assistant", text: item.text });
        else if (item.type === "reasoning") shown.push({ kind: "reasoning", text: item.content.join("") });
        else if (item.type === "commandExecution") shown.push({ kind: "command", text: `${item.command}: ${item.status}` });
        else if (item.type === "userMessage") shown.push({ kind: "provider-message", text: item.content[0]?.text ?? "" });
        else shown.push({ kind: "other", text: item.type });
      }
    }
  }

  const busy = () => turnOpen || [...requests.values()].some((request) => !request.accepted);
  async function request(input: any[]): Promise<{ requestId: string; seq: number }> {
    seq += 1;
    const mine = seq;
    const requestId = `creq_${String(mine).padStart(10, "a").replace(/[01]/gu, "z")}`;
    const text = input.filter((part) => part.visibility !== "agent-only").map((part) => part.text).join("");
    requests.set(requestId, { seq: mine, text, input, accepted: false });
    await tick(1);
    await onRequest(input, requestId);
    return { requestId, seq: mine };
  }

  const host = {
    emit,
    requestInteraction: ({ payload }: { payload: unknown }) =>
      new Promise((resolve) => {
        if (!turnOpen) throw new Error("no turn is open");
        interactions.push({ id: `local-${interactions.length + 1}`, payload, status: "pending", resolution: null, resolve });
      }),
  } as unknown as experimental_PluginServerBridgeHost;

  const sdk = {
    threads: {
      get: async () => ({ status: busy() ? "active" : "idle", archivedAt: null }),
      update: async () => ({}),
      send: async ({ input }: { input: any[] }) => {
        if (busy() && !turnOpen) {
          queued.push("queued");
          return { delivery: "queued", queuedMessage: { id: `q-${queued.length}` } };
        }
        const result = await request(input);
        return { delivery: "sent", messageSequence: result.seq };
      },
      queuedMessages: { delete: async () => ({}) },
      events: {
        list: async () =>
          [...requests].reverse().map(([requestId, entry]) => ({
            type: "client/turn/requested",
            seq: entry.seq,
            data: { requestId, input: entry.input },
          })),
      },
      interactions: {
        list: async () => interactions.filter((entry) => entry.status === "pending"),
        resolve: async ({ interactionId, resolution }: { interactionId: string; resolution: unknown }) => {
          const entry = interactions.find((candidate) => candidate.id === interactionId);
          if (entry === undefined) throw new Error("unknown interaction");
          entry.status = "resolved";
          entry.resolution = resolution;
          entry.resolve(resolution);
        },
        get: async ({ interactionId }: { interactionId: string }) => interactions.find((entry) => entry.id === interactionId) ?? null,
      },
    },
  };
  return {
    shown,
    host,
    interactions,
    forms,
    queued,
    onRequest(handler: typeof onRequest) {
      onRequest = handler;
    },
    /** What the local person does: bb records the message, then asks the provider. */
    type: (text: string) => request([{ type: "text", text }]),
    request,
    turnOpen: () => turnOpen,
    bb: {
      ui: {
        requestInput: (args: any, { signal }: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            forms.push({ args, signal, settle: resolve });
            signal.addEventListener("abort", () => resolve({ outcome: "cancelled", reason: "aborted" }));
          }),
      },
      sdk, log: { info() {}, warn: (message: string) => console.log("WARN", message), error() {}, debug() {} } } as unknown as BbPluginApi,
    texts: () => shown.filter((entry) => entry.kind !== "turn-end").map((entry) => `${entry.kind}: ${entry.text}`),
  };
}

export const state = (over: Partial<ChannelState> = {}): ChannelState => ({
  title: "T",
  status: "idle",
  endings: {},
  interactions: [],
  resolved: [],
  ...over,
});
export const userRow = (id: string, text: string, over: Partial<Extract<WireRow, { kind: "user" }>> = {}): WireRow => ({
  kind: "user",
  id,
  turnId: null,
  at: 1,
  text,
  origin: "person",
  author: null,
  messageId: null,
  steer: false,
  attachments: [],
  ...over,
});
export const textRow = (id: string, text: string, turnId: string | null, live = false): WireRow => ({
  kind: "text",
  id,
  turnId,
  at: 1,
  channel: "assistant",
  text,
  live,
  parentCallId: null,
});
export const commandRow = (id: string, turnId: string, over: Partial<Extract<WireRow, { kind: "item" }>> = {}): WireRow => ({
  kind: "item",
  id,
  turnId,
  at: 1,
  callId: `call-${id}`,
  parentCallId: null,
  status: "completed",
  shape: { type: "command", command: "echo hi", cwd: "/" } as { type: string },
  output: "hi\n",
  exitCode: 0,
  denied: false,
  interactionId: null,
  ...over,
});
