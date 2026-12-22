/** A mirror's copy of the host's channel state, built from snapshots and numbered batches. Pure. */
import type { BatchMessage, ChannelState, SnapshotMessage, WireRow } from "../protocol/channel.ts";

export function createMirrorModel() {
  let epoch: string | null = null;
  let v = 0;
  let rows = new Map<string, WireRow>();
  let state: ChannelState | null = null;
  let more = false;
  let parts: SnapshotMessage[] = [];

  return {
    position: () => ({ epoch, v }),
    /** In the host's order. */
    rows: () => rows,
    /** Null until the first snapshot is complete. */
    state: () => state,
    /** The host's thread has rows before `rows()`. */
    more: () => more,

    /** `resync`: something was missed, ask the host again. */
    apply(message: SnapshotMessage | BatchMessage): "applied" | "waiting" | "resync" | "known" {
      if (message.t === "snapshot") {
        if (message.part === 0) parts = [];
        if (message.part !== parts.length || (parts[0] !== undefined && (parts[0].epoch !== message.epoch || parts[0].v !== message.v))) {
          parts = [];
          return "resync";
        }
        parts.push(message);
        if (parts.length < message.parts) return "waiting";
        rows = new Map(parts.flatMap((part) => part.rows).map((row) => [row.id, row]));
        state = message.state;
        more = message.more;
        epoch = message.epoch;
        v = message.v;
        parts = [];
        return "applied";
      }
      if (state === null || message.epoch !== epoch) return parts.length > 0 ? "waiting" : "resync";
      if (message.v <= v) return "known";
      if (message.v !== v + 1) return "resync";
      const changed = new Map<string, WireRow>();
      for (const append of message.appends) {
        const row = rows.get(append.id);
        const text = row?.kind === "text" ? row.text : row?.kind === "item" ? row.output : null;
        if (row === undefined || text === null || text.length !== append.from) return "resync";
        changed.set(row.id, { ...row, [append.field]: text + append.add } as WireRow);
      }
      for (const row of [...message.rows, ...changed.values()]) rows.set(row.id, row);
      state = message.state ?? state;
      v = message.v;
      return "applied";
    },

    /** Whether the host is ahead of this copy. */
    isBehind: (hostEpoch: string, hostV: number) => state === null || hostEpoch !== epoch || hostV > v,
  };
}
export type MirrorModel = ReturnType<typeof createMirrorModel>;
