// Secret bundles on their way in or out of this machine, held in memory.
import { randomUUID } from "node:crypto";
import { MAX_BUNDLE_BYTES } from "./secret-files.ts";

/** One host call carries at most 8 MiB of JSON back. */
export const CHUNK_BYTES = 4 * 1024 * 1024;
const ABANDONED_AFTER_MS = 5 * 60_000;

interface Transfer {
  bytes: Buffer;
  received: number;
  release: () => void;
  timer: NodeJS.Timeout;
}

const transfers = new Map<string, Transfer>();

export function openTransfer(bytes: Buffer, release: () => void): string {
  const id = randomUUID();
  const timer = setTimeout(() => closeTransfer(id), ABANDONED_AFTER_MS);
  timer.unref();
  transfers.set(id, { bytes, received: 0, release, timer });
  return id;
}

export function openIncoming(size: number, release: () => void): string {
  if (size > MAX_BUNDLE_BYTES + 1024 * 1024) {
    release();
    throw new Error("The secret bundle is too large");
  }
  return openTransfer(Buffer.alloc(size), release);
}

function find(id: string): Transfer {
  const transfer = transfers.get(id);
  if (transfer === undefined) throw new Error("This secret transfer has expired");
  transfer.timer.refresh();
  return transfer;
}

export function readChunk(id: string, offset: number): Buffer {
  return find(id).bytes.subarray(offset, offset + CHUNK_BYTES);
}

/** Chunks arrive in order; anything else means a lost or repeated call. */
export function writeChunk(id: string, offset: number, chunk: Buffer): number {
  const transfer = find(id);
  if (offset !== transfer.received || offset + chunk.length > transfer.bytes.length) {
    throw new Error("The secret bundle arrived out of order");
  }
  chunk.copy(transfer.bytes, offset);
  transfer.received += chunk.length;
  return transfer.received;
}

export function receivedBundle(id: string): Buffer {
  const transfer = find(id);
  if (transfer.received !== transfer.bytes.length) {
    throw new Error("The secret bundle is incomplete");
  }
  return transfer.bytes;
}

export function closeTransfer(id: string): boolean {
  const transfer = transfers.get(id);
  if (transfer === undefined) return false;
  transfers.delete(id);
  clearTimeout(transfer.timer);
  transfer.bytes.fill(0);
  transfer.release();
  return true;
}

export function closeAllTransfers(): void {
  for (const id of [...transfers.keys()]) closeTransfer(id);
}
