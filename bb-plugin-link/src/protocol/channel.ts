/**
 * What the host's plugin and a mirror's plugin say to each other inside relay
 * frames (`payload`). The relay never looks inside.
 *
 * The host sends the conversation as its app draws it, already reduced to the
 * rows below: no raw bb events, no agent-only text, no local file paths of
 * attachments. A row keeps its id for life, so a mirror applies rows by id.
 *
 * Versions: every change of a channel's state is one `batch` numbered `v`
 * within an `epoch` (one run of the host's plugin). A mirror that misses a
 * number asks again with `subscribe`.
 *
 * A snapshot holds the recent turns only. A mirror that lacks what came before
 * them reads it with `history`, oldest first and one piece at a time: a bb
 * thread can only grow at its end, so nothing newer is shown until then.
 */
import { z } from "zod";

export const CHANNEL_PROTOCOL = 2;

/** Longest tool output, diff or argument list of a row. The host cuts a longer one in the middle, visibly. */
export const MAX_TEXT = 64_000;
/** The same for what people and agents wrote. */
export const MAX_PROSE = 400_000;
/** A snapshot is split so that one frame's JSON stays near this size. */
export const SNAPSHOT_PART_CHARS = 200_000;
/** Files of one message, together. Below what the relay lets pile up for a slow receiver. */
export const MAX_FILES_BYTES = 20 * 1024 * 1024;
export const FILE_PART_BYTES = 1024 * 1024;
/** About how much of the history the host sends for one request. */
export const HISTORY_REPLY_CHARS = 4_000_000;

export const personSchema = z.object({
  id: z.string(),
  login: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
});
export type Person = z.infer<typeof personSchema>;

const rowBase = {
  id: z.string().min(1),
  /** The host turn the row belongs to; null when it belongs to none. */
  turnId: z.string().nullable(),
  at: z.number(),
};

export const itemStatusSchema = z.enum(["pending", "completed", "failed", "interrupted"]);
export type ItemStatus = z.infer<typeof itemStatusSchema>;

export const wireRowSchema = z.discriminatedUnion("kind", [
  z.object({
    ...rowBase,
    kind: z.literal("user"),
    text: z.string(),
    /** `person`: someone typed it. Others are bb's own or another agent's messages. */
    origin: z.enum(["person", "agent", "system"]),
    /** Who typed it. Null for `person` means the thread's owner. */
    author: personSchema.nullable(),
    /** The id the sending mirror gave the message; null when typed on the host. */
    messageId: z.string().nullable(),
    /** True when it joined a run that was already going. */
    steer: z.boolean(),
    /** Names of attached files. The files themselves are not shared. */
    attachments: z.array(z.string()),
  }),
  z.object({
    ...rowBase,
    kind: z.literal("text"),
    channel: z.enum(["assistant", "reasoning"]),
    text: z.string(),
    /** True while more text may follow. */
    live: z.boolean(),
    parentCallId: z.string().nullable(),
  }),
  z.object({
    ...rowBase,
    kind: z.literal("item"),
    /** The host's id of the call; approvals refer to it. */
    callId: z.string().nullable(),
    /** The call (a delegation) this row happened inside. */
    parentCallId: z.string().nullable(),
    status: itemStatusSchema,
    /** An item shape of bb's provider delta grammar (`thread-delta.ts`). */
    shape: z.looseObject({ type: z.string() }),
    output: z.string(),
    exitCode: z.number().nullable(),
    denied: z.boolean(),
    presentation: z.unknown().optional(),
    /** Set on the record of an answered question. */
    interactionId: z.string().nullable(),
  }),
  z.object({
    ...rowBase,
    kind: z.literal("notice"),
    /** `stopped`: someone or something ended the run before the agent did. */
    level: z.enum(["warning", "error", "compaction", "stopped"]),
    title: z.string(),
    detail: z.string().nullable(),
  }),
]);
export type WireRow = z.infer<typeof wireRowSchema>;
export type WireUserRow = Extract<WireRow, { kind: "user" }>;
export type WireTextRow = Extract<WireRow, { kind: "text" }>;
export type WireItemRow = Extract<WireRow, { kind: "item" }>;

export const wireInteractionSchema = z.object({
  id: z.string(),
  /** bb's `PendingInteractionPayload`: approval, user_question or an extension kind. */
  payload: z.looseObject({ kind: z.string() }),
  /** Asked beside the agent's turn, which may be over: the question outlives it. */
  detached: z.boolean().optional(),
});
export type WireInteraction = z.infer<typeof wireInteractionSchema>;

export const channelStateSchema = z.object({
  title: z.string(),
  status: z.enum(["idle", "running", "error"]),
  /** How host turns ended, when not simply "completed". */
  endings: z.record(z.string(), z.enum(["failed", "interrupted"])),
  /** Waiting for an answer from anyone. */
  interactions: z.array(wireInteractionSchema),
  /** Answered lately: with what, and by whom (null: the owner, or unknown). */
  resolved: z.array(
    z.object({ id: z.string(), resolution: z.unknown(), by: personSchema.nullable() }),
  ),
});
export type ChannelState = z.infer<typeof channelStateSchema>;

const batchBody = {
  rows: z.array(wireRowSchema),
  /** Text added to the end of a row the mirror already has. */
  appends: z.array(
    z.object({ id: z.string(), field: z.enum(["text", "output"]), from: z.number(), add: z.string() }),
  ),
  state: channelStateSchema.nullable(),
};

export const hostMessageSchema = z.discriminatedUnion("t", [
  /** Sent when the host's plugin starts or its relay connection comes back. */
  z.object({ t: z.literal("hello"), protocol: z.number(), epoch: z.string(), v: z.number() }),
  /** The host does not share this channel (any more). */
  z.object({ t: z.literal("closed") }),
  z.object({
    t: z.literal("snapshot"),
    protocol: z.number(),
    epoch: z.string(),
    v: z.number(),
    part: z.number(),
    parts: z.number(),
    rows: z.array(wireRowSchema),
    state: channelStateSchema.nullable(),
    /** The thread has rows before the first one here; `history` gives them. */
    more: z.boolean(),
  }),
  z.object({
    t: z.literal("history"),
    /** The row before the first one here; null at the start of the thread. */
    after: z.string().nullable(),
    rows: z.array(wireRowSchema),
    /** How the turns of these rows ended, as in the channel's state. */
    endings: z.record(z.string(), z.enum(["failed", "interrupted"])),
    /** more: the answer goes on. ask: ask for what follows. done: the snapshot's rows follow. */
    then: z.enum(["more", "ask", "done"]),
  }),
  z.object({ t: z.literal("batch"), epoch: z.string(), v: z.number(), ...batchBody }),
  z.object({
    t: z.literal("message.result"),
    messageId: z.string(),
    outcome: z.enum(["sent", "queued", "failed"]),
    error: z.string().nullable(),
  }),
  /** A queued message was removed on the host before it was sent. */
  z.object({ t: z.literal("message.dropped"), messageId: z.string() }),
  z.object({
    t: z.literal("answer.result"),
    interactionId: z.string(),
    ok: z.boolean(),
    error: z.string().nullable(),
  }),
  z.object({
    t: z.literal("stop.result"),
    requestId: z.string(),
    ok: z.boolean(),
    error: z.string().nullable(),
  }),
]);
export type HostMessage = z.infer<typeof hostMessageSchema>;
export type BatchMessage = Extract<HostMessage, { t: "batch" }>;
export type SnapshotMessage = Extract<HostMessage, { t: "snapshot" }>;
export type HistoryMessage = Extract<HostMessage, { t: "history" }>;

export const mirrorMessageSchema = z.discriminatedUnion("t", [
  /** Start or resume. Without a known (epoch, v) the host answers with a snapshot. */
  z.object({
    t: z.literal("subscribe"),
    protocol: z.number(),
    epoch: z.string().nullable(),
    v: z.number(),
  }),
  /** Asks for the rows that follow `after` (null: the first ones) up to where the snapshot starts. */
  z.object({ t: z.literal("history"), after: z.string().nullable() }),
  z.object({
    t: z.literal("message"),
    messageId: z.string().min(1).max(100),
    text: z.string().max(500_000),
    /** Attached files, sent before in `file` parts. */
    files: z.array(z.string().min(1).max(100)).max(20).optional(),
  }),
  /** One part of a file that a following `message` attaches. Parts come in order. */
  z.object({
    t: z.literal("file"),
    fileId: z.string().min(1).max(100),
    name: z.string().min(1).max(500),
    mimeType: z.string().max(200).nullable(),
    sizeBytes: z.number().int().nonnegative(),
    base64: z.string(),
  }),
  z.object({ t: z.literal("stop"), requestId: z.string() }),
  z.object({
    t: z.literal("answer"),
    interactionId: z.string(),
    /** bb's `PendingInteractionResolution`; the host's bb validates it. */
    resolution: z.record(z.string(), z.unknown()),
  }),
]);
export type MirrorMessage = z.infer<typeof mirrorMessageSchema>;

/** `<hostNodeId>:<hostThreadId>` */
export function channelId(hostNodeId: string, hostThreadId: string): string {
  return `${hostNodeId}:${hostThreadId}`;
}
export function parseChannelId(id: string): { hostNodeId: string; hostThreadId: string } | null {
  const at = id.lastIndexOf(":");
  if (at <= 0 || at === id.length - 1) return null;
  return { hostNodeId: id.slice(0, at), hostThreadId: id.slice(at + 1) };
}
