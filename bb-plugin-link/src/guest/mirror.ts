/**
 * One mirror: writes the host's rows into the local thread, in the host's
 * order, and carries what the local person does back to the host.
 *
 * The local thread only ever gets content from `reconcile`, which walks the
 * host's rows from the top and does what is missing for each. A message typed
 * here is the exception that makes it feel immediate: bb shows it at once, and
 * `reconcile` later ties it to its host row instead of adding that row.
 */
import { randomUUID } from "node:crypto";
import type { BbPluginApi, experimental_PluginServerBridgeHost } from "@get-bb/plugin-sdk";
import type { InteractionPayload, InteractionResolution, ThreadDelta } from "../bb-types.ts";
import {
  CHANNEL_PROTOCOL,
  FILE_PART_BYTES,
  hostMessageSchema,
  parseChannelId,
  type HistoryMessage,
  type HostMessage,
  type MirrorMessage,
  type Person,
  type WireInteraction,
  type WireRow,
  type WireUserRow,
} from "../protocol/channel.ts";
import { createPoked, errorText } from "../serial.ts";
import type { MirrorRecord, MirrorRowRecord, ThreadStore } from "../state/thread-store.ts";
import type { LinkTransport } from "../transport.ts";
import { rowMarker } from "./marker.ts";
import { createMirrorModel } from "./model.ts";
import { freshProgress, itemIdOf, outlivesTurn, rowStep, type OutputRow, type RowProgress } from "./row-deltas.ts";

const ACK_MS = 15_000;
const FILES_ACK_MS = 180_000;
/** Without a piece of the history for this long, it is asked for again. */
const HISTORY_MS = 30_000;
/** The longest a plugin may wait for an answer. */
const QUESTION_MS = 7 * 24 * 60 * 60_000;
export const QUESTION_RENDERER_ID = "question";
const INSERT_MS = 30_000;
const STOP_MS = 8_000;
const OFFLINE_GRACE_MS = 15_000;
const RETRY_MS = 3_000;
const INSERT_TRIES = 5;
const WATCH_MS = 700;

export interface MirrorDeps {
  bb: BbPluginApi;
  store: ThreadStore;
  transport: LinkTransport;
  /** The running provider bridge's way into the local thread; null until bb created it. */
  bridgeHost(): experimental_PluginServerBridgeHost | null;
  onAuthorsChanged(threadId: string): void;
  onStateChanged(threadId: string): void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}
function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rows from before the snapshot, on their way into the local thread. */
interface Backfill {
  /** The last row that has arrived. */
  tail: string | null;
  rows: WireRow[];
  then: HistoryMessage["then"];
}

export interface TypedFile {
  name: string;
  mimeType: string | null;
  bytes: Uint8Array;
}

interface RaisedRequest {
  localId: string | null;
  answeredHere: boolean;
  /** The host settled it; the local copy is being closed, which is not an answer. */
  closing: boolean;
  /** What closes the local copy when the host's outcome is unknown. */
  fallback: unknown;
  /** Closes a detached question. */
  close: (() => void) | null;
}

export type Mirror = ReturnType<typeof createMirror>;

export function createMirror(deps: MirrorDeps, record: MirrorRecord) {
  const { bb, store, transport } = deps;
  const { threadId, channelId, hostUser } = record;
  const hostNodeId = parseChannelId(channelId)?.hostNodeId ?? "";
  const model = createMirrorModel();
  const records = store.mirrorRows(threadId);
  const progress = new Map<string, RowProgress>();
  /** Requests bb handed to the provider for messages this plugin inserted, by host row. */
  const inserts = new Map<string, Deferred<string>>();
  const acks = new Map<string, Deferred<void>>();
  const stops = new Map<string, Deferred<void>>();
  /** The host's run was stopped on its side; the local turn that shows it ends like that. */
  let stoppedThere = false;
  const raised = new Map<string, RaisedRequest>();
  let settledWaiters: Deferred<void>[] = [];
  let title = record.title;
  let turnOpen = record.turnOpen;
  let hostTurnId = record.hostTurnId;
  /** The host said it does not share this; a later word from it takes that back. */
  let closed = false;
  /** This bb has no access any more, until `setEnded(false)`. */
  let ended = record.ended;
  let disposed = false;
  let online = false;
  let offlineTimer: ReturnType<typeof setTimeout> | null = null;
  let endForced: string | null = null;
  /** The copy ended early here; what is known of the host's run says nothing until the host speaks again. */
  let frozen = false;
  let copiedTo = record.copiedTo;
  let backfill: Backfill | null = null;
  let historyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Earlier turns are still being copied; anything written now would land in the middle of them. */
  let copying = records.size === 0;
  /** Rows of the history that are not finished, and what the calls and turns of all of them were. */
  const pastOpen = new Map<string, WireRow>();
  const pastCalls = new Map<string, string>();
  const pastEndings: HistoryMessage["endings"] = {};

  const ask = (message: MirrorMessage) => transport.sendFrame(channelId, message);
  const hostName = () => hostUser.name || hostUser.login;
  function offlineText(): string {
    if (closed || ended) return `${hostName()} is not sharing this thread with you any more. You can still read this copy.`;
    if (!transport.connected()) return "This bb is not connected to the relay. Your message was not sent.";
    return `${hostName()}'s bb is offline. Your message was not sent.`;
  }

  const work = createPoked({
    gapMs: 0,
    task: reconcile,
    onError(error) {
      bb.log.warn(`mirror ${threadId}: ${errorText(error)}`);
      setTimeout(work.poke, RETRY_MS).unref();
    },
  });

  const rowOf = (rowId: string) => pastOpen.get(rowId) ?? model.rows().get(rowId);

  /* ── what came before the snapshot ── */

  function setCopying(next: boolean): void {
    if (copying === next) return;
    copying = next;
    deps.onStateChanged(threadId);
  }

  /** A snapshot came: are there rows between the end of the copy and its start? */
  function startBackfill(): void {
    const old = copiedTo === null && [...records.values()].some((row) => row.phase === "done");
    const missing = model.more() && !old && (copiedTo === null || !model.rows().has(copiedTo));
    backfill = missing ? { tail: copiedTo, rows: [], then: "more" } : null;
    if (!missing) return stopHistoryTimer();
    setCopying(true);
    askHistory();
  }
  function askHistory(): void {
    if (backfill === null) return;
    ask({ t: "history", after: backfill.tail });
    waitForHistory();
  }
  function stopHistoryTimer(): void {
    if (historyTimer !== null) clearTimeout(historyTimer);
    historyTimer = null;
  }
  function waitForHistory(): void {
    stopHistoryTimer();
    historyTimer = setTimeout(() => {
      if (isHostOnline()) askHistory();
    }, HISTORY_MS);
    historyTimer.unref();
  }
  function takeHistory(message: HistoryMessage): void {
    if (backfill === null || message.after !== backfill.tail) return;
    backfill.rows.push(...message.rows);
    backfill.tail = message.rows.at(-1)?.id ?? backfill.tail;
    backfill.then = message.then;
    Object.assign(pastEndings, message.endings);
    if (message.then === "more") waitForHistory();
    else stopHistoryTimer();
    thaw();
  }

  function setCopiedTo(rowId: string): void {
    if (rowId === copiedTo) return;
    copiedTo = rowId;
    store.setMirrorCopiedTo(threadId, rowId);
  }

  /** Shows the history that has arrived. False while there is more to come. */
  async function showHistory(): Promise<boolean> {
    const mine = backfill;
    if (mine === null) return true;
    for (let row = mine.rows.shift(); row !== undefined; row = mine.rows.shift()) {
      if (row.kind === "item" && row.callId !== null) pastCalls.set(row.callId, row.id);
      if (records.get(row.id)?.phase !== "done") {
        pastOpen.set(row.id, row);
        if (row.kind === "user") await showMessage(row);
        else showOutput(row);
        if (records.get(row.id)?.phase === "done") pastOpen.delete(row.id);
      }
      setCopiedTo(row.id);
      if (disposed || frozen || backfill !== mine) return false;
    }
    if (mine.then === "more") return false;
    if (mine.then === "ask") {
      mine.then = "more";
      askHistory();
      return false;
    }
    backfill = null;
    return true;
  }

  function subscribe(): void {
    ask({ t: "subscribe", protocol: CHANNEL_PROTOCOL, ...model.position() });
  }

  /* ── presence ── */

  function isHostOnline(): boolean {
    return !closed && !ended && transport.connected() && transport.isNodeOnline(hostNodeId);
  }

  function presenceChanged(): void {
    const next = isHostOnline();
    if (next === online) return;
    online = next;
    deps.onStateChanged(threadId);
    if (offlineTimer !== null) clearTimeout(offlineTimer);
    offlineTimer = null;
    if (next) {
      endForced = null;
      return subscribe();
    }
    for (const ack of acks.values()) ack.reject(new Error(offlineText()));
    hostMissing();
  }

  function hostMissing(): void {
    offlineTimer = setTimeout(() => {
      endForced = closed || ended ? `${hostName()} stopped sharing this thread.` : `${hostName()}'s bb went offline.`;
      work.poke();
    }, OFFLINE_GRACE_MS);
    offlineTimer.unref();
  }

  /* ── the local thread ── */

  function emit(...deltas: ThreadDelta[]): void {
    const host = deps.bridgeHost();
    if (host === null) throw new Error("the provider is not running yet");
    if (deltas.length > 0) host.emit(threadId, deltas);
  }

  function setTurn(open: boolean, hostTurn: string | null): void {
    turnOpen = open;
    hostTurnId = hostTurn;
    store.setMirrorTurn(threadId, open, hostTurn);
  }

  function setRow(rowId: string, next: MirrorRowRecord): void {
    records.set(rowId, next);
    store.setMirrorRow(threadId, rowId, next);
    if (next.phase === "done") progress.delete(rowId);
  }
  const markDone = (rowId: string) =>
    setRow(rowId, { generation: 0, base: 0, ...records.get(rowId), phase: "done" });

  /** Opens a local turn for a row of the given host turn, ending another host turn's first. */
  function ensureTurn(hostTurn: string | null): void {
    if (turnOpen && hostTurn !== null && hostTurnId !== null && hostTurn !== hostTurnId) endTurn();
    if (!turnOpen) emit({ kind: "turn.open" });
    setTurn(true, hostTurn ?? hostTurnId);
  }

  /** `cutShort`: the host's turn goes on, only its local copy ends here. */
  function endTurn(options: { cutShort?: boolean; failed?: boolean } = {}): void {
    if (!turnOpen) return;
    const ending = hostTurnId === null ? undefined : (pastEndings[hostTurnId] ?? model.state()?.endings[hostTurnId]);
    const status =
      options.cutShort === true || stoppedThere ? "interrupted" : (ending ?? (options.failed === true ? "failed" : "completed"));
    leaveTurn(options.cutShort === true);
    emit({ kind: "turn.boundary", status });
    stoppedThere = false;
    setTurn(false, null);
  }

  /** Settles what is recorded of the rows that were still open in the local turn. */
  function leaveTurn(cutShort: boolean): void {
    for (const [rowId, row] of records) {
      if (row.phase !== "open" || outlivesTurn(rowOf(rowId))) continue;
      if (!cutShort) {
        markDone(rowId);
        continue;
      }
      const shown = rowOf(rowId)?.kind === "text" ? (progress.get(rowId)?.sent.length ?? 0) : 0;
      progress.delete(rowId);
      setRow(rowId, { phase: "open", generation: row.generation + 1, base: row.base + shown });
    }
  }

  async function reconcile(): Promise<void> {
    if (deps.bridgeHost() === null || disposed) return;
    if (endForced !== null) {
      const reason = endForced;
      endForced = null;
      giveUpWaiting(reason);
      frozen = true;
    }
    const state = model.state();
    if (state === null || frozen) return;
    const { epoch, v } = model.position();
    if (state.title !== title) {
      title = state.title;
      store.setMirrorTitle(threadId, title);
      await bb.sdk.threads.update({ threadId, title }).catch(() => {});
    }
    if (!(await showHistory())) return;
    let unbroken = true;
    let last: string | null = null;
    for (const row of [...model.rows().values()]) {
      if (disposed || frozen || backfill !== null) return;
      if (records.get(row.id)?.phase !== "done") {
        if (row.kind === "user") await showMessage(row);
        else showOutput(row);
      }
      unbroken &&= records.get(row.id)?.phase === "done";
      if (unbroken) last = row.id;
    }
    if (last !== null) setCopiedTo(last);
    setCopying(false);
    await syncInteractions();
    // Newer state may have come in meanwhile; then another run follows and decides.
    const now = model.position();
    if (now.epoch !== epoch || now.v !== v) return;
    if (state.status !== "running") {
      endTurn({ failed: state.status === "error" });
      for (const waiter of settledWaiters) waiter.resolve();
      settledWaiters = [];
    }
  }

  function showOutput(row: OutputRow): void {
    // bb keeps its own record of a question it asked here.
    if (row.kind === "item" && row.interactionId !== null && store.localRequest(threadId, row.interactionId) !== null) {
      return markDone(row.id);
    }
    if (row.kind === "notice" && row.level === "stopped") {
      // bb says so itself about a run that was stopped here.
      if (turnOpen && stops.size === 0) {
        emit({ kind: "provider.warning", summary: row.title, vouchedTurn: true });
        stoppedThere = true;
      }
      return markDone(row.id);
    }
    const known = records.get(row.id) ?? { phase: "open" as const, generation: 0, base: 0 };
    const before = progress.get(row.id) ?? freshProgress();
    const outsideTurns = row.kind === "notice" && row.level === "warning" && row.turnId === null;
    if (!outsideTurns && (!before.opened || !outlivesTurn(row))) ensureTurn(row.turnId);
    const step = rowStep(row, known, before, parentItemId("parentCallId" in row ? row.parentCallId : null));
    emit(...step.deltas);
    progress.set(row.id, step.progress);
    if (step.done) markDone(row.id);
    else if (!records.has(row.id)) setRow(row.id, known);
  }

  function rowOfCall(callId: string): string | null {
    for (const row of model.rows().values()) if (row.kind === "item" && row.callId === callId) return row.id;
    return pastCalls.get(callId) ?? null;
  }
  function parentItemId(callId: string | null): string | null {
    const rowId = callId === null ? null : rowOfCall(callId);
    return rowId === null ? null : itemIdOf(rowId, records.get(rowId)?.generation ?? 0);
  }

  async function showMessage(row: WireUserRow): Promise<void> {
    const typedHere = row.messageId === null ? null : store.localMessage(row.messageId);
    if (typedHere !== null && typedHere.threadId === threadId && typedHere.state !== "failed") {
      if (!row.steer) endTurn();
      if (typedHere.state !== "shown") {
        emit({ kind: "input.accepted", clientRequestId: typedHere.requestId as `creq_${string}` });
        store.setLocalMessage(typedHere.messageId, "shown");
      }
      ensureTurn(row.turnId);
      return markDone(row.id);
    }
    if (!row.steer) endTurn();
    if (row.origin !== "person") {
      ensureTurn(row.turnId);
      if (row.text !== "") emit({ kind: "input.provider", text: row.text });
      return markDone(row.id);
    }
    const inserted = await insertMessage(row);
    ensureTurn(row.turnId);
    if (inserted === null) {
      emit({ kind: "input.provider", text: `${(row.author ?? hostUser).name}: ${messageText(row)}` });
    } else {
      emit({ kind: "input.accepted", clientRequestId: inserted.requestId as `creq_${string}` });
      // A message of the local person that comes back this way needs no name.
      if (typedHere === null && inserted.seq !== null) {
        store.setMirrorAuthor(threadId, inserted.seq, row.author ?? hostUser);
        deps.onAuthorsChanged(threadId);
      }
    }
    markDone(row.id);
  }

  function messageText(row: WireUserRow): string {
    const files = row.attachments.length === 0 ? "" : `[Attached on the other computer: ${row.attachments.join(", ")}]`;
    return [row.text, files].filter((part) => part !== "").join("\n\n") || "(empty message)";
  }

  /**
   * Puts someone else's message into the local thread as an ordinary user
   * message. bb hands it to the provider like any message; `received` below
   * recognises the marker and keeps it here.
   */
  async function insertMessage(row: WireUserRow): Promise<{ requestId: string; seq: number | null } | null> {
    if (records.get(row.id)?.phase === "inserting") {
      const earlier = await findInserted(row.id);
      if (earlier !== null) return earlier;
    }
    setRow(row.id, { phase: "inserting", generation: 0, base: 0 });
    for (let attempt = 0; attempt < INSERT_TRIES; attempt += 1) {
      // bb queues a message for a thread that is busy without a turn, which is
      // the case while a message typed here is under way. A turn lets it join.
      if (row.steer || store.waitingLocalMessages(threadId).length > 0) ensureTurn(row.turnId);
      if (!turnOpen) await localIdle();
      const received = deferred<string>();
      inserts.set(row.id, received);
      try {
        const result = await bb.sdk.threads.send({
          threadId,
          mode: "steer-if-active",
          input: [
            { type: "text", text: rowMarker(row.id), mentions: [], visibility: "agent-only" },
            { type: "text", text: messageText(row), mentions: [] },
          ],
        });
        if (result.delivery === "sent") {
          const requestId = await within(received.promise, INSERT_MS, "bb did not hand over an inserted message");
          return { requestId, seq: result.messageSequence };
        }
        await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: result.queuedMessage.id });
      } finally {
        inserts.delete(row.id);
      }
      await pause(100 * (attempt + 1));
    }
    return null;
  }

  async function findInserted(rowId: string): Promise<{ requestId: string; seq: number } | null> {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: 50 });
    for (const event of events) {
      if (event.type !== "client/turn/requested") continue;
      const marker = rowMarker(rowId);
      if (event.data.input.some((part) => part.type === "text" && part.text === marker)) {
        return { requestId: event.data.requestId, seq: event.seq };
      }
    }
    return null;
  }

  async function localIdle(): Promise<void> {
    for (let waited = 0; waited < 5000; waited += 50) {
      const { status } = await bb.sdk.threads.get({ threadId });
      if (status === "idle" || status === "error") return;
      await pause(50);
    }
  }

  /** The host cannot be reached: ends what would otherwise look busy for ever. */
  function giveUpWaiting(reason: string): void {
    const waiting = store.waitingLocalMessages(threadId);
    if (!turnOpen && waiting.length === 0) return;
    ensureTurn(null);
    for (const message of waiting) {
      emit({ kind: "input.accepted", clientRequestId: message.requestId as `creq_${string}` });
      store.setLocalMessage(message.messageId, "shown");
    }
    emit({ kind: "provider.warning", summary: reason, vouchedTurn: true });
    endTurn({ cutShort: true });
    dropRequests();
  }

  /* ── approvals and questions ── */

  async function syncInteractions(): Promise<void> {
    const state = model.state();
    if (state === null) return;
    for (const [id, local] of raised) {
      if (state.interactions.some((entry) => entry.id === id)) continue;
      raised.delete(id);
      if (local.answeredHere) continue;
      local.closing = true;
      if (local.close !== null) {
        local.close();
        continue;
      }
      if (local.localId === null) continue;
      const outcome = state.resolved.find((entry) => entry.id === id);
      // bb cannot withdraw a provider's request, only answer it.
      const resolution = (outcome?.resolution ?? local.fallback) as InteractionResolution;
      await bb.sdk.threads.interactions
        .resolve({ threadId, interactionId: local.localId, resolution })
        .catch((error: unknown) => bb.log.warn(`could not close a request in ${threadId}: ${errorText(error)}`));
    }
    for (const entry of state.interactions) {
      if (raised.has(entry.id)) continue;
      if (entry.detached === true) askDetached(entry);
      else await raise(entry);
    }
  }

  const sendAnswer = (interactionId: string, resolution: unknown) =>
    ask({ t: "answer", interactionId, resolution: resolution as Record<string, unknown> });

  /** A question that outlives the agent's turn: asked by this plugin, not by the provider, which may only ask in a turn. */
  function askDetached(entry: WireInteraction): void {
    const abort = new AbortController();
    const local: RaisedRequest = { localId: null, answeredHere: false, closing: false, fallback: null, close: () => abort.abort() };
    raised.set(entry.id, local);
    // bb leaves a row of its own for this form, so the host's is not needed.
    store.setLocalRequest(threadId, entry.id, "form");
    const questions = (entry.payload as { questions?: { prompt?: string }[] }).questions ?? [];
    void bb.ui
      .requestInput(
        {
          threadId,
          rendererId: QUESTION_RENDERER_ID,
          title: questions.length === 1 ? (questions[0]?.prompt ?? "Question").slice(0, 150) || "Question" : `${questions.length} questions`,
          payload: { questions } as never,
          timeoutMs: QUESTION_MS,
          presentation: { label: { pending: "Asking a question", completed: "Asked a question" }, icon: { glyph: "MessageQuestion" } },
          describeSubmission: () => ({ title: "Answered" }),
        },
        { signal: abort.signal },
      )
      .then(
        (result) => {
          if (local.closing || disposed) return;
          if (result.outcome === "submitted") {
            // The answer would be lost; it is asked for again.
            if (!isHostOnline()) return forgetRaised(entry.id, "answered while the host was away");
            local.answeredHere = true;
            return sendAnswer(entry.id, { kind: "user_answer", ...(result.value as object) });
          }
          // Dismissed here: it stays open for everyone else. Ended by bb: asked again.
          if (result.reason === "user") local.answeredHere = true;
          else forgetRaised(entry.id, result.reason);
        },
        (error: unknown) => {
          if (!local.closing && !disposed) forgetRaised(entry.id, errorText(error));
        },
      );
  }

  /** Requests in a turn end with it. A question that outlives turns stays, unless the thread is not shared any more. */
  function dropRequests(): void {
    for (const [id, local] of raised) {
      if (local.close !== null && !closed && !ended) continue;
      raised.delete(id);
      local.closing = true;
      local.close?.();
    }
  }

  function forgetRaised(interactionId: string, reason: string): void {
    bb.log.info(`request ${interactionId} in ${threadId} ended here: ${reason}`);
    raised.delete(interactionId);
    setTimeout(work.poke, RETRY_MS).unref();
  }

  async function raise(entry: WireInteraction): Promise<void> {
    const host = deps.bridgeHost();
    if (host === null) return;
    ensureTurn(null);
    const fallback = entry.payload.kind === "approval" ? { decision: "deny" } : { kind: "user_answer", answers: {} };
    const local: RaisedRequest = { localId: null, answeredHere: false, closing: false, fallback, close: null };
    raised.set(entry.id, local);
    const answered = (resolution: unknown) => {
      if (local.closing || disposed) return;
      local.answeredHere = true;
      sendAnswer(entry.id, resolution);
    };
    const ended = (reason: string) => {
      if (local.closing || disposed) return;
      forgetRaised(entry.id, reason);
    };

    const earlier = store.localRequest(threadId, entry.id);
    if (earlier !== null && (await localRequest(earlier))?.status !== "interrupted") {
      // Asked before a restart. bb still shows it but no longer tells the provider the answer.
      local.localId = earlier;
      void watch(local, earlier, answered, ended);
      return;
    }
    const known = new Set((await bb.sdk.threads.interactions.list({ threadId })).map((pending) => pending.id));
    host
      .requestInteraction({ threadId, providerTurnId: null, payload: localPayload(entry) })
      .then(answered, (error: unknown) => ended(errorText(error)));
    for (let waited = 0; waited < 3000 && local.localId === null && raised.get(entry.id) === local; waited += 50) {
      const pending = await bb.sdk.threads.interactions.list({ threadId });
      local.localId = pending.find((candidate) => !known.has(candidate.id))?.id ?? null;
      if (local.localId === null) await pause(50);
    }
    if (local.localId !== null) store.setLocalRequest(threadId, entry.id, local.localId);
  }

  const localRequest = (interactionId: string) =>
    bb.sdk.threads.interactions.get({ threadId, interactionId }).catch(() => null);

  async function watch(
    local: RaisedRequest,
    localId: string,
    answered: (resolution: unknown) => void,
    ended: (reason: string) => void,
  ): Promise<void> {
    while (!disposed && !local.closing) {
      const request = await localRequest(localId);
      if (request?.status === "interrupted") return ended("bb ended it");
      if (request !== null && request.status !== "pending" && request.resolution !== null) return answered(request.resolution);
      await pause(WATCH_MS);
    }
  }

  function localPayload(entry: WireInteraction): InteractionPayload {
    const payload = structuredClone(entry.payload) as { kind: string; subject?: { itemId?: string } };
    if (payload.kind === "approval" && payload.subject?.itemId !== undefined) {
      payload.subject.itemId = parentItemId(payload.subject.itemId) ?? payload.subject.itemId;
    }
    return payload as unknown as InteractionPayload;
  }

  /* ── from the host ── */

  function thaw(): void {
    frozen = false;
    work.poke();
  }

  function receive(payload: unknown): void {
    if (ended) return;
    const parsed = hostMessageSchema.safeParse(payload);
    if (!parsed.success) return bb.log.warn(`mirror ${threadId}: ignored a malformed message from the host`);
    const message: HostMessage = parsed.data;
    if (closed && message.t !== "closed") {
      closed = false;
      presenceChanged();
    }
    switch (message.t) {
      case "hello":
        if (message.protocol !== CHANNEL_PROTOCOL) {
          return bb.log.warn(`mirror ${threadId}: ${hostName()} runs another version of the link plugin`);
        }
        if (model.isBehind(message.epoch, message.v)) subscribe();
        else {
          askHistory();
          thaw();
        }
        return;
      case "history":
        return takeHistory(message);
      case "closed":
        closed = true;
        return presenceChanged();
      case "snapshot":
      case "batch": {
        const outcome = model.apply(message);
        if (outcome === "resync") subscribe();
        if (outcome === "applied") {
          if (message.t === "snapshot") startBackfill();
          thaw();
        }
        return;
      }
      case "message.result": {
        const ack = acks.get(message.messageId);
        if (message.outcome === "failed") ack?.reject(new Error(`${hostName()}'s bb refused the message: ${message.error ?? ""}`));
        else ack?.resolve();
        return;
      }
      case "message.dropped": {
        const dropped = store.localMessage(message.messageId);
        if (dropped === null || dropped.state === "shown" || dropped.state === "failed") return;
        ensureTurn(null);
        emit(
          { kind: "input.accepted", clientRequestId: dropped.requestId as `creq_${string}` },
          { kind: "provider.warning", summary: `${hostName()} removed this message before it was sent.`, vouchedTurn: true },
        );
        store.setLocalMessage(dropped.messageId, "shown");
        return work.poke();
      }
      case "answer.result":
        if (!message.ok && turnOpen) {
          emit({
            kind: "provider.warning",
            summary: "Your answer was not used: the request was already settled.",
            vouchedTurn: true,
          });
        }
        return;
      case "stop.result": {
        const stop = stops.get(message.requestId);
        if (message.ok) stop?.resolve();
        else stop?.reject(new Error(message.error ?? "stop failed"));
        return;
      }
    }
  }

  presenceChanged();
  // After a restart the local thread may still be running from before.
  if (!online) hostMissing();

  return {
    threadId,
    channelId,
    hostNodeId,
    isHostOnline,
    presenceChanged,
    receive,
    wake: work.poke,
    /** After a restart bb had no running turn for this thread: it was ended without us. */
    turnLost(): void {
      if (turnOpen) {
        leaveTurn(true);
        setTurn(false, null);
      }
      for (const message of store.waitingLocalMessages(threadId)) store.setLocalMessage(message.messageId, "shown");
    },
    setEnded(next: boolean): void {
      if (next === ended) return;
      ended = next;
      if (!next) closed = false;
      presenceChanged();
    },
    isCopying: () => copying && isHostOnline(),
    refusal: () =>
      !isHostOnline()
        ? offlineText()
        : copying
          ? "The earlier messages of this thread are still being copied. Try again in a moment."
          : null,

    /** bb handed the provider a message this plugin put into the thread. */
    received(rowId: string, requestId: string): void {
      inserts.get(rowId)?.resolve(requestId);
    },

    /** A message typed here. Settles once the host has it, or fails with the reason. */
    async sendTyped(text: string, requestId: string, files: readonly TypedFile[] = []): Promise<void> {
      if (!isHostOnline()) throw new Error(offlineText());
      const messageId = randomUUID();
      store.addLocalMessage({ messageId, threadId, requestId });
      const ack = deferred<void>();
      acks.set(messageId, ack);
      const fileIds = files.map((file) => sendFile(file));
      ask({ t: "message", messageId, text, ...(fileIds.length === 0 ? {} : { files: fileIds }) });
      try {
        await within(ack.promise, files.length === 0 ? ACK_MS : FILES_ACK_MS, `${hostName()}'s bb did not answer. Your message may not have been sent.`);
        // Its row may have arrived first.
        if (store.localMessage(messageId)?.state === "sending") store.setLocalMessage(messageId, "accepted");
      } catch (error) {
        if (store.localMessage(messageId)?.state === "shown") return;
        store.setLocalMessage(messageId, "failed");
        throw error;
      } finally {
        acks.delete(messageId);
        work.poke();
      }
    },

    /** The local person pressed Stop: stops the host's run and waits for its last rows. */
    async stop(): Promise<void> {
      // While history is copied the local thread looks busy, but the host's need not be.
      if (!isHostOnline() || (copying && model.state()?.status !== "running")) {
        cut();
        return work.poke();
      }
      const requestId = randomUUID();
      const answer = deferred<void>();
      stops.set(requestId, answer);
      const settled = deferred<void>();
      settledWaiters.push(settled);
      ask({ t: "stop", requestId });
      try {
        await within(answer.promise, STOP_MS, "the host did not answer the stop");
        await within(settled.promise, STOP_MS, "the host's run did not end");
      } catch (error) {
        bb.log.warn(`mirror ${threadId}: ${errorText(error)}`);
      } finally {
        stops.delete(requestId);
        cut();
      }
    },

    dispose(): void {
      disposed = true;
      work.stop();
      if (offlineTimer !== null) clearTimeout(offlineTimer);
      stopHistoryTimer();
      for (const ack of acks.values()) ack.reject(new Error("bb is closing"));
    },
  };

  function sendFile({ name, mimeType, bytes }: TypedFile): string {
    const fileId = randomUUID();
    let at = 0;
    do {
      const base64 = Buffer.from(bytes.subarray(at, at + FILE_PART_BYTES)).toString("base64");
      ask({ t: "file", fileId, name: name.slice(0, 500) || "file", mimeType, sizeBytes: bytes.length, base64 });
      at += FILE_PART_BYTES;
    } while (at < bytes.length);
    return fileId;
  }

  /** Whatever is still open here ends now, whether or not the host agreed. */
  function cut(): void {
    if (turnOpen) endTurn({ cutShort: true });
    frozen = !isHostOnline();
    dropRequests();
    for (const message of store.waitingLocalMessages(threadId)) store.setLocalMessage(message.messageId, "shown");
  }
}
