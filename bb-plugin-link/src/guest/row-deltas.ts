/** Turns a host row into the provider deltas that show it in the mirror's thread. Pure. */
import type { ItemPresentation, ItemShape, ThreadDelta } from "../bb-types.ts";
import type { WireItemRow, WireRow, WireTextRow } from "../protocol/channel.ts";
import type { MirrorRowRecord } from "../state/thread-store.ts";

/** What this run of the plugin has emitted of a row that is still open. */
export interface RowProgress {
  opened: boolean;
  sent: string;
}
export const freshProgress = (): RowProgress => ({ opened: false, sent: "" });

export interface RowStep {
  deltas: ThreadDelta[];
  progress: RowProgress;
  /** Nothing more can follow. */
  done: boolean;
}

/** Stable across restarts, so bb drops what it already stored. */
export function itemIdOf(rowId: string, generation: number): string {
  return generation === 0 ? rowId : `${rowId}~${generation}`;
}

export type OutputRow = Exclude<WireRow, { kind: "user" }>;

export function rowStep(
  row: OutputRow,
  record: Pick<MirrorRowRecord, "generation" | "base">,
  progress: RowProgress,
  parentItemId: string | null,
): RowStep {
  if (row.kind === "notice") return { deltas: [noticeDelta(row)], progress, done: true };
  const key = {
    providerItemId: itemIdOf(row.id, record.generation),
    ...(parentItemId === null ? {} : { parentRef: parentItemId }),
  };
  return row.kind === "text" ? textStep(row, key, record.base, progress) : itemStep(row, key, progress);
}

function noticeDelta(row: Extract<WireRow, { kind: "notice" }>): ThreadDelta {
  if (row.level === "compaction") return { kind: "context.compacted" };
  if (row.level === "error") {
    // bb draws one text of a provider error: its detail when it has one.
    return row.detail === null || row.detail === row.title
      ? { kind: "provider.error", message: row.title }
      : { kind: "provider.error", message: row.title, detail: `${row.title}\n${row.detail}` };
  }
  return {
    kind: "provider.warning",
    summary: row.title,
    vouchedTurn: row.turnId !== null,
    ...(row.detail === null ? {} : { details: row.detail }),
  };
}

type Key = { providerItemId: string; parentRef?: string };

function textStep(row: WireTextRow, key: Key, base: number, progress: RowProgress): RowStep {
  const channel = row.channel === "assistant" ? "agentMessage" : "reasoningText";
  const text = row.text.slice(base);
  const deltas: ThreadDelta[] = [];
  let { sent } = progress;
  if (!progress.opened) {
    deltas.push({
      kind: "item.open",
      key,
      item: row.channel === "assistant" ? { type: "agentMessage", text: "" } : { type: "reasoning", summary: [], content: [] },
    });
  }
  // Text that was rewritten rather than extended waits for the close, which carries all of it.
  if (text.length > sent.length && text.startsWith(sent)) {
    deltas.push({ kind: "item.textDelta", key, channel, text: text.slice(sent.length) });
    sent = text;
  }
  if (!row.live) deltas.push({ kind: "item.textClose", key, channel, text });
  return { deltas, progress: { opened: true, sent }, done: !row.live };
}

function itemStep(row: WireItemRow, key: Key, progress: RowProgress): RowStep {
  const item = row.shape as unknown as ItemShape;
  const presentation = row.presentation === undefined ? {} : { presentation: row.presentation as ItemPresentation };
  const deltas: ThreadDelta[] = [];
  let { sent } = progress;
  if (!progress.opened) deltas.push({ kind: "item.open", key, item, ...presentation });
  if (row.status === "pending") {
    if (item.type === "command" && row.output !== sent) {
      if (row.output.startsWith(sent)) {
        deltas.push({ kind: "item.outputDelta", key, channel: "command", text: row.output.slice(sent.length) });
      } else deltas.push({ kind: "command.outputSnapshot", key, text: row.output });
      sent = row.output;
    }
    if (item.type === "backgroundTask") {
      const snapshot = JSON.stringify(item);
      if (progress.opened && snapshot !== sent) deltas.push({ kind: "item.progress", key, snapshot: item });
      sent = snapshot;
    }
    return { deltas, progress: { opened: true, sent }, done: false };
  }
  deltas.push({
    kind: "item.close",
    key,
    status: row.status,
    item,
    ...(row.exitCode === null ? {} : { exitCode: row.exitCode }),
    ...(row.output === "" ? {} : item.type === "command" ? { aggregatedOutput: row.output } : { resultText: row.output }),
    ...(row.denied ? { approvalStatus: "denied" as const } : {}),
    ...presentation,
  });
  return { deltas, progress: { opened: true, sent }, done: true };
}

/** Background tasks may outlive the turn that started them; every other item ends with it. */
export function outlivesTurn(row: WireRow | undefined): boolean {
  return row?.kind === "item" && row.shape.type === "backgroundTask";
}
