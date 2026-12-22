/**
 * The state of one shared channel as numbered changes: what a mirror has to be
 * told now, what one that was away has missed, or the whole thing. Pure.
 */
import {
  CHANNEL_PROTOCOL,
  SNAPSHOT_PART_CHARS,
  type BatchMessage,
  type ChannelState,
  type SnapshotMessage,
  type WireRow,
} from "../protocol/channel.ts";

const KEPT_BATCHES = 400;

export function createChannelLog(epoch: string) {
  let v = 0;
  let rows = new Map<string, { row: WireRow; json: string }>();
  let state: ChannelState | null = null;
  let stateJson = "null";
  const batches: BatchMessage[] = [];

  return {
    epoch,
    version: () => v,
    state: () => state,
    has: (rowId: string) => rows.has(rowId),
    firstRow: (): string | null => rows.keys().next().value ?? null,

    /** Takes the thread's current rows and state; returns what changed, or null. */
    update(nextRows: readonly WireRow[], nextState: ChannelState): BatchMessage | null {
      const changed: WireRow[] = [];
      const appends: BatchMessage["appends"] = [];
      const next: typeof rows = new Map();
      for (const row of nextRows) {
        const before = rows.get(row.id);
        const json = JSON.stringify(row);
        next.set(row.id, { row, json });
        if (before?.json === json) continue;
        const append = before === undefined ? null : appendOf(before.row, row);
        if (append === null) changed.push(row);
        else appends.push(append);
      }
      // bb reads a window of recent turns. Rows that slid out of its top stay;
      // a row missing further down (a dropped live thought) is gone.
      const slid: typeof rows = new Map();
      for (const [id, entry] of rows) {
        if (next.has(id)) break;
        slid.set(id, entry);
      }
      rows = new Map([...slid, ...next]);
      // The state names the endings of the window's turns; those of turns that slid out stay known.
      nextState = { ...nextState, endings: { ...state?.endings, ...nextState.endings } };
      const json = JSON.stringify(nextState);
      const stateChanged = json !== stateJson;
      state = nextState;
      stateJson = json;
      if (changed.length === 0 && appends.length === 0 && !stateChanged) return null;
      v += 1;
      const batch: BatchMessage = { t: "batch", epoch, v, rows: changed, appends, state: stateChanged ? nextState : null };
      batches.push(batch);
      if (batches.length > KEPT_BATCHES) batches.shift();
      return batch;
    },

    /** Everything after version `from` of this epoch, or null when only a snapshot helps. */
    since(from: number): BatchMessage[] | null {
      if (from === v) return [];
      if (from > v) return null;
      const first = batches[0];
      if (first === undefined || first.v > from + 1) return null;
      return batches.slice(from + 1 - first.v);
    },

    /** `more`: the thread has rows before these. */
    snapshot(more = false): SnapshotMessage[] {
      const parts = splitRows([...rows.values()]);
      return parts.map((part, index) => ({
        t: "snapshot",
        protocol: CHANNEL_PROTOCOL,
        epoch,
        v,
        part: index,
        parts: parts.length,
        rows: part,
        state: index === parts.length - 1 ? state : null,
        more,
      }));
    },
  };
}
export type ChannelLog = ReturnType<typeof createChannelLog>;

/** Splits rows so that each part's JSON stays near `SNAPSHOT_PART_CHARS`. At least one part. */
export function splitRows(rows: readonly { row: WireRow; json: string }[]): WireRow[][] {
  const parts: WireRow[][] = [[]];
  let size = 0;
  for (const { row, json } of rows) {
    if (size + json.length > SNAPSHOT_PART_CHARS && size > 0) {
      parts.push([]);
      size = 0;
    }
    parts[parts.length - 1]?.push(row);
    size += json.length;
  }
  return parts;
}

/** The added text when that is all that changed in the row. */
function appendOf(before: WireRow, after: WireRow): BatchMessage["appends"][number] | null {
  const grow = (field: "text" | "output", from: string, to: string, rest: boolean) =>
    rest && to.length > from.length && to.startsWith(from)
      ? { id: after.id, field, from: from.length, add: to.slice(from.length) }
      : null;
  if (before.kind === "text" && after.kind === "text") {
    return grow("text", before.text, after.text, JSON.stringify({ ...before, text: "" }) === JSON.stringify({ ...after, text: "" }));
  }
  if (before.kind === "item" && after.kind === "item") {
    return grow("output", before.output, after.output, JSON.stringify({ ...before, output: "" }) === JSON.stringify({ ...after, output: "" }));
  }
  return null;
}
