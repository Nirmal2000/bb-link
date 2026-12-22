/**
 * The owner's side: streams threads of this bb to the people they are shared
 * with, and puts what those people write, stop and answer into the thread.
 */
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { InteractionResolution, PendingInteraction, TimelineRow } from "../bb-types.ts";
import {
  CHANNEL_PROTOCOL,
  mirrorMessageSchema,
  type ChannelState,
  type HostMessage,
  type MirrorMessage,
  type Person,
  type WireInteraction,
} from "../protocol/channel.ts";
import { createPoked, createSerial, errorText } from "../serial.ts";
import type { HostMessageRecord, ThreadStore } from "../state/thread-store.ts";
import type { FrameSender, IncomingFrame, LinkTransport } from "../transport.ts";
import { createChannelLog } from "./channel-log.ts";
import { createHistory, type History } from "./history.ts";
import { createIncomingFiles, type IncomingFile } from "./incoming-files.ts";
import { matchRemoteMessage, messageLabel, safeVisibleText } from "./labels.ts";
import { answerOpening, wireInteraction } from "./questions.ts";
import { applyRowsDelta, type TimelineRowsDelta } from "./timeline-window.ts";
import { flattenRows, toWireRows, turnEndings, type Attribution } from "./wire-rows.ts";

const REFRESH_GAP_MS = 120;
const RETRY_MS = 3000;
/** Turns read again on every change; what slides out of this window is kept as it was. */
const WINDOW_SEGMENTS = 20;
const PAGE_SEGMENTS = 50;
const KEPT_RESOLVED = 20;

export interface HostDeps {
  bb: BbPluginApi;
  store: ThreadStore;
  transport: LinkTransport;
  /** A message's author became known in a hosted thread. */
  onAuthorsChanged(threadId: string): void;
}

export interface HostSide {
  startSharing(threadId: string, channel: string): void;
  stopSharing(threadId: string): void;
  /** Shared threads and their channels. */
  sharing(): { threadId: string; channelId: string }[];
  authors(threadId: string): Record<string, Person>;
  /** Resumes what was shared before a restart. */
  start(): void;
  dispose(): void;
}

export function createHost(deps: HostDeps): HostSide {
  const channels = new Map<string, Channel>();
  const byThread = (threadId: string) => [...channels.values()].find((channel) => channel.threadId === threadId);
  const cleanups = [
    deps.transport.onFrame((frame) => {
      const channel = channels.get(frame.channelId);
      if (channel !== undefined) channel.receive(frame);
      else if (frame.channelId.startsWith(`${deps.transport.self()?.nodeId}:`)) {
        deps.transport.sendFrame(frame.channelId, { t: "closed" } satisfies HostMessage, frame.from.nodeId);
      }
    }),
    deps.transport.onConnection((connected) => {
      if (connected) for (const channel of channels.values()) channel.announce();
    }),
    deps.bb.events.on("message.cancelled", ({ entry }) => byThread(entry.threadId)?.queuedMessageRemoved(entry.id)),
    deps.bb.events.on("interaction.pending", ({ thread }) => byThread(thread.id)?.poke()),
  ];

  function open(threadId: string, channelId: string): void {
    if (channels.has(channelId)) return;
    channels.set(channelId, createChannel(deps, threadId, channelId));
  }

  return {
    startSharing(threadId, channel) {
      deps.store.addHosted(threadId, channel);
      open(threadId, channel);
    },
    stopSharing(threadId) {
      const channel = byThread(threadId);
      deps.store.removeHosted(threadId);
      if (channel === undefined) return;
      channels.delete(channel.channelId);
      channel.close();
    },
    sharing: () => deps.store.hosted().map(({ threadId, channelId }) => ({ threadId, channelId })),
    authors: (threadId) =>
      Object.fromEntries(deps.store.hostAuthors(threadId).map(({ seq, person }) => [String(seq), person])),
    start() {
      for (const { threadId, channelId } of deps.store.hosted()) open(threadId, channelId);
    },
    dispose() {
      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
      for (const channel of channels.values()) channel.dispose();
      channels.clear();
    },
  };
}

const isRunning = (status: string) => ["starting", "active", "stopping"].includes(status);

type Channel = ReturnType<typeof createChannel>;

function createChannel(deps: HostDeps, threadId: string, channelId: string) {
  const { bb, store, transport } = deps;
  const log = createChannelLog(randomUUID());
  const inbox = createSerial();
  let timeline: { rows: TimelineRow[]; tag: string } | null = null;
  /** What came before the first read of the thread. */
  let history: History | null = null;
  const historyJobs = new Set<string>();
  const historyTurn = createSerial();
  const files = createIncomingFiles();
  let ready = false;
  /** Nodes that asked before the first read of the thread finished. */
  const waiting = new Set<string>();
  const notOurs = new Set<string>();
  let pendingIds: string[] = [];
  const answeredBy = new Map<string, Person>();
  let resolved: ChannelState["resolved"] = [];
  let disposed = false;

  const send = (message: HostMessage, toNodeId?: string) => transport.sendFrame(channelId, message, toNodeId);

  const refresh = createPoked({
    gapMs: REFRESH_GAP_MS,
    task: readThread,
    onError(error) {
      bb.log.warn(`could not read shared thread ${threadId}: ${errorText(error)}`);
      timeline = null;
      setTimeout(refresh.poke, RETRY_MS).unref();
    },
  });
  const unsubscribe = bb.sdk.subscribe({ event: "thread:changed", threadId, callback: () => refresh.poke() });
  refresh.poke();
  announce();

  function announce(): void {
    send({ t: "hello", protocol: CHANNEL_PROTOCOL, epoch: log.epoch, v: log.version() });
  }

  async function readRows(): Promise<{ rows: TimelineRow[]; thinking: { id: string; text: string } | null | undefined }> {
    if (timeline !== null) {
      const read = await bb.sdk.threads.timeline({
        threadId,
        includeNestedRows: true,
        segmentLimit: WINDOW_SEGMENTS,
        afterTag: timeline.tag,
      });
      if (!("delta" in read)) {
        timeline = { rows: read.rows, tag: read.tag };
        return { rows: read.rows, thinking: read.activeThinking };
      }
      const rows = applyRowsDelta(timeline.rows, read.delta as unknown as TimelineRowsDelta);
      if (rows !== null && read.delta.afterTag === timeline.tag) {
        timeline = { rows, tag: read.tag };
        return { rows, thinking: read.delta.fields.activeThinking };
      }
    }
    const read = await bb.sdk.threads.timeline({ threadId, includeNestedRows: true, segmentLimit: WINDOW_SEGMENTS });
    history ??= createHistory({ end: read.timelinePage.olderCursor, read: readPage });
    timeline = { rows: read.rows, tag: read.tag };
    return { rows: read.rows, thinking: read.activeThinking };
  }

  async function readPage(cursor: { anchorSeq: number; anchorId: string }) {
    const page = await bb.sdk.threads.timeline({
      threadId,
      includeNestedRows: true,
      segmentLimit: PAGE_SEGMENTS,
      beforeAnchorSeq: cursor.anchorSeq,
      beforeAnchorId: cursor.anchorId,
    });
    const attributions = await attribute(page.rows);
    return {
      rows: toWireRows(page.rows, { running: false, thinking: null, attribution: (rowId) => attributions.get(rowId) ?? null }),
      endings: turnEndings(page.rows),
      older: page.timelinePage.olderCursor,
    };
  }

  async function sendHistory(after: string | null, nodeId: string): Promise<void> {
    // A mirror that waited long asks again; the answer under way is enough.
    if (history === null || historyJobs.has(nodeId)) return;
    historyJobs.add(nodeId);
    try {
      for (const part of await historyTurn(() => history!.following(after))) send(part, nodeId);
    } catch (error) {
      bb.log.warn(`could not read the history of shared thread ${threadId}: ${errorText(error)}`);
    } finally {
      historyJobs.delete(nodeId);
    }
  }

  let thinking: { id: string; text: string } | null = null;

  async function readThread(): Promise<void> {
    // Idle is only believed when it held both before and after the rows were
    // read; otherwise the rows may miss the run's last lines or its first.
    const before = await bb.sdk.threads.get({ threadId });
    const read = await readRows();
    const thread = await bb.sdk.threads.get({ threadId });
    const running = isRunning(before.status) || isRunning(thread.status);
    if (isRunning(before.status) !== isRunning(thread.status)) refresh.poke();
    if (read.thinking !== undefined) thinking = read.thinking;
    const { rows } = read;
    const interactions = await readInteractions();
    const attributions = await attribute(rows);
    if (disposed) return;
    const wire = toWireRows(rows, { running, thinking, attribution: (rowId) => attributions.get(rowId) ?? null });
    const batch = log.update(wire, {
      title: thread.title ?? thread.titleFallback ?? "Shared thread",
      status: running ? "running" : thread.status === "error" ? "error" : "idle",
      endings: turnEndings(read.rows),
      interactions,
      resolved,
    });
    if (!ready) {
      ready = true;
      announce();
      for (const nodeId of waiting) sendSnapshot(nodeId);
      waiting.clear();
    } else if (batch !== null) send(batch);
  }

  async function readInteractions(): Promise<WireInteraction[]> {
    const list: PendingInteraction[] = await bb.sdk.threads.interactions.list({ threadId });
    const pending = list.filter((entry) => entry.status === "pending").flatMap((entry) => wireInteraction(entry) ?? []);
    const ids = pending.map((entry) => entry.id);
    for (const id of pendingIds) {
      if (ids.includes(id)) continue;
      const settled = await bb.sdk.threads.interactions.get({ threadId, interactionId: id }).catch(() => null);
      resolved = [
        ...resolved,
        { id, resolution: settled?.resolution ?? null, by: answeredBy.get(id) ?? null },
      ].slice(-KEPT_RESOLVED);
      answeredBy.delete(id);
    }
    pendingIds = ids;
    return pending;
  }

  /** Finds out, for user messages not looked at before, which remote person wrote them. */
  async function attribute(rows: readonly TimelineRow[]): Promise<Map<string, Attribution>> {
    const found = new Map<string, Attribution>();
    let changed = false;
    for (const { row } of flattenRows(rows)) {
      if (row.kind !== "conversation" || row.role !== "user" || row.initiator !== "user" || notOurs.has(row.id)) continue;
      let message = store.hostMessageByRow(threadId, row.id);
      if (message === null) {
        const waitingMessages = store.unplacedHostMessages(threadId);
        message = waitingMessages.length === 0 ? null : await findMessage(waitingMessages, row);
        if (message !== null) {
          store.placeHostMessage(message.messageId, row.id, row.messageSeq);
          changed = true;
        }
      }
      if (message === null) notOurs.add(row.id);
      else found.set(row.id, { author: message.person, messageId: message.messageId });
    }
    if (changed) deps.onAuthorsChanged(threadId);
    return found;
  }

  async function findMessage(
    waitingMessages: HostMessageRecord[],
    row: Extract<TimelineRow, { kind: "conversation"; role: "user" }>,
  ): Promise<HostMessageRecord | null> {
    // The timeline hides the agent-only label, so the stored event is read. It never leaves this bb.
    const [event] = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested"],
      afterSeq: row.messageSeq - 1,
      limit: 1,
    });
    if (event === undefined || event.seq !== row.messageSeq || event.type !== "client/turn/requested") return null;
    const { input, inputGroups } = event.data;
    const index = row.turnRequest.isGrouped ? Number(/-(\d+)$/u.exec(row.id)?.[1] ?? 0) : 0;
    return matchRemoteMessage(waitingMessages, inputGroups?.[index] ?? input);
  }

  function sendSnapshot(nodeId: string): void {
    for (const part of log.snapshot(history?.exists)) send(part, nodeId);
  }

  function subscribe(message: Extract<MirrorMessage, { t: "subscribe" }>, nodeId: string): void {
    if (!ready) {
      waiting.add(nodeId);
      return;
    }
    const missed = message.epoch === log.epoch ? log.since(message.v) : null;
    if (missed === null) sendSnapshot(nodeId);
    else {
      for (const batch of missed) send(batch, nodeId);
      send({ t: "hello", protocol: CHANNEL_PROTOCOL, epoch: log.epoch, v: log.version() }, nodeId);
    }
  }

  function reportMessage(record: HostMessageRecord, nodeId: string): void {
    if (record.state === "dropped") return send({ t: "message.dropped", messageId: record.messageId }, nodeId);
    if (record.state === "sending") return;
    send(
      { t: "message.result", messageId: record.messageId, outcome: record.state, error: record.error },
      nodeId,
    );
  }

  async function takeMessage(message: Extract<MirrorMessage, { t: "message" }>, from: FrameSender): Promise<void> {
    const { messageId } = message;
    const known = store.hostMessage(messageId);
    if (known !== null) return reportMessage(known, from.nodeId);
    const intro = !(store.hosted().find((entry) => entry.threadId === threadId)?.introSent ?? true);
    const text = safeVisibleText(message.text);
    const label = messageLabel(from.user, transport.self()?.user ?? null, intro);
    store.addHostMessage({ messageId, threadId, person: from.user, nodeId: from.nodeId, label, text });
    try {
      const attached = await upload(files.take(from.nodeId, message.files ?? []));
      if (text.trim() === "" && attached.length === 0) throw new Error("the message is empty");
      const result = await bb.sdk.threads.send({
        threadId,
        // What the app's own Enter key does: join a run that is going, else start one.
        mode: "steer-if-active",
        input: [
          { type: "text", text: label, mentions: [], visibility: "agent-only" },
          ...(text === "" ? [] : [{ type: "text" as const, text, mentions: [] }]),
          ...attached,
        ],
      });
      if (intro) store.markIntroSent(threadId);
      store.settleHostMessage(
        messageId,
        result.delivery === "queued"
          ? { state: "queued", queuedId: result.queuedMessage.id }
          : { state: "sent", seq: result.messageSequence },
      );
    } catch (error) {
      store.settleHostMessage(messageId, { state: "failed", error: errorText(error) });
    }
    const settled = store.hostMessage(messageId);
    if (settled !== null) reportMessage(settled, from.nodeId);
    deps.onAuthorsChanged(threadId);
    refresh.poke();
  }

  /** Puts a guest's files where bb keeps the files attached to this project's messages. */
  async function upload(incoming: IncomingFile[]) {
    if (incoming.length === 0) return [];
    const { projectId } = await bb.sdk.threads.get({ threadId });
    return Promise.all(
      incoming.map(async ({ name, mimeType, bytes }) => {
        const stored = await bb.sdk.projects.attachments.upload({
          projectId,
          clientFile: bytes,
          filename: name,
          ...(mimeType === null ? {} : { mimeType }),
        });
        return stored.type === "localImage"
          ? { type: stored.type, path: stored.path }
          : { type: stored.type, path: stored.path, name: stored.name, sizeBytes: stored.sizeBytes, mimeType: stored.mimeType };
      }),
    );
  }

  async function takeAnswer(message: Extract<MirrorMessage, { t: "answer" }>, from: FrameSender): Promise<void> {
    const { interactionId } = message;
    answeredBy.set(interactionId, from.user);
    const messageId = `answer:${interactionId}`;
    try {
      const entry = await bb.sdk.threads.interactions.get({ threadId, interactionId });
      if (entry.payload.kind === "plugin") {
        if (wireInteraction(entry) === null) throw new Error("this form can only be answered by the owner");
        const opening = answerOpening(entry);
        if (opening !== null && store.hostMessage(messageId) === null) {
          store.addHostMessage({ messageId, threadId, person: from.user, nodeId: from.nodeId, label: "", text: opening });
        }
        const { answers } = message.resolution;
        await bb.sdk.threads.interactions.respond({ threadId, interactionId, value: { answers } as never });
      } else {
        await bb.sdk.threads.interactions.resolve({
          threadId,
          interactionId,
          resolution: message.resolution as InteractionResolution,
        });
      }
      send({ t: "answer.result", interactionId, ok: true, error: null }, from.nodeId);
    } catch (error) {
      answeredBy.delete(interactionId);
      if (store.hostMessage(messageId)?.rowId === null) store.settleHostMessage(messageId, { state: "failed" });
      send({ t: "answer.result", interactionId, ok: false, error: errorText(error) }, from.nodeId);
    }
    refresh.poke();
  }

  async function takeStop(requestId: string, nodeId: string): Promise<void> {
    try {
      await bb.sdk.threads.stop({ threadId });
      send({ t: "stop.result", requestId, ok: true, error: null }, nodeId);
    } catch (error) {
      send({ t: "stop.result", requestId, ok: false, error: errorText(error) }, nodeId);
    }
    refresh.poke();
  }

  return {
    threadId,
    channelId,
    announce,
    poke: refresh.poke,
    receive(frame: IncomingFrame): void {
      const parsed = mirrorMessageSchema.safeParse(frame.payload);
      if (!parsed.success) {
        bb.log.warn(`ignored a malformed message from ${frame.from.nodeId} on ${channelId}`);
        return;
      }
      const message = parsed.data;
      switch (message.t) {
        case "subscribe":
          return subscribe(message, frame.from.nodeId);
        case "history":
          return void sendHistory(message.after, frame.from.nodeId);
        case "file":
          return files.add(frame.from.nodeId, message);
        case "message":
          return void inbox(() => takeMessage(message, frame.from));
        case "answer":
          return void takeAnswer(message, frame.from);
        case "stop":
          return void takeStop(message.requestId, frame.from.nodeId);
      }
    },
    queuedMessageRemoved(queuedId: string): void {
      const message = store.hostMessageByQueuedId(queuedId);
      if (message === null || message.state !== "queued") return;
      store.settleHostMessage(message.messageId, { state: "dropped" });
      send({ t: "message.dropped", messageId: message.messageId }, message.nodeId);
    },
    close(): void {
      send({ t: "closed" });
      this.dispose();
    },
    dispose(): void {
      disposed = true;
      refresh.stop();
      unsubscribe();
    },
  };
}
