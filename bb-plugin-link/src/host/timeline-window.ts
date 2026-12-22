/**
 * Keeps a copy of the thread's timeline from bb's `timeline` reads.
 *
 * bb answers a read with `afterTag` either with the whole window or with the
 * difference since that tag. Applying the difference is not part of the plugin
 * SDK, so this follows bb's `applyThreadTimelineDelta`
 * (packages/server-contract/src/thread-timeline-delta.ts).
 */
import type { TimelineRow } from "../bb-types.ts";

type Path = readonly (string | number)[];
export type RowPatchOp =
  | readonly ["append", Path, string]
  | readonly ["set", Path, unknown]
  | readonly ["delete", Path];

export interface TimelineRowsDelta {
  afterTag: string;
  upsertRows: readonly TimelineRow[];
  patchRows?: readonly { id: string; ops: readonly RowPatchOp[] }[] | undefined;
  rowOrder?: readonly (string | readonly [number, number])[] | undefined;
}

/** The new rows, or null when the difference does not fit and a full read is needed. */
export function applyRowsDelta(previous: readonly TimelineRow[], delta: TimelineRowsDelta): TimelineRow[] | null {
  const upserts = new Map(delta.upsertRows.map((row) => [row.id, row]));
  const patches = new Map((delta.patchRows ?? []).map((patch) => [patch.id, patch.ops]));
  const used = new Set<string>();
  let broken = false;
  const resolve = (row: TimelineRow): TimelineRow => {
    const next = upserts.get(row.id);
    const ops = patches.get(row.id);
    if (next === undefined && ops === undefined) return row;
    used.add(row.id);
    if (next !== undefined) return next;
    try {
      const copy = structuredClone(row);
      for (const op of ops ?? []) applyOp(copy, op);
      return copy;
    } catch {
      broken = true;
      return row;
    }
  };

  const rows: TimelineRow[] = [];
  if (delta.rowOrder === undefined) rows.push(...previous.map(resolve));
  else {
    for (const part of delta.rowOrder) {
      if (typeof part === "string") {
        const row = upserts.get(part);
        if (row === undefined) return null;
        used.add(part);
        rows.push(row);
        continue;
      }
      const run = previous.slice(part[0], part[0] + part[1]);
      if (run.length !== part[1]) return null;
      rows.push(...run.map(resolve));
    }
  }
  return broken || used.size !== new Set([...upserts.keys(), ...patches.keys()]).size ? null : rows;
}

function applyOp(row: TimelineRow, op: RowPatchOp): void {
  const path = op[1];
  let node = row as unknown as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) {
    const next = node[key];
    if (typeof next !== "object" || next === null) throw new Error("patch does not fit");
    node = next as Record<string | number, unknown>;
  }
  const leaf = path[path.length - 1];
  if (leaf === undefined) throw new Error("patch does not fit");
  if (op[0] === "delete") delete node[leaf];
  else if (op[0] === "set") node[leaf] = op[2];
  else {
    const current = node[leaf];
    if (typeof current !== "string") throw new Error("patch does not fit");
    node[leaf] = current + op[2];
  }
}
