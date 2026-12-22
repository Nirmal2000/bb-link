/** Files a guest sends ahead of the message that attaches them, held until it comes. */
import { MAX_FILES_BYTES } from "../protocol/channel.ts";

const KEPT_MS = 5 * 60_000;

export interface IncomingFile {
  name: string;
  mimeType: string | null;
  bytes: Uint8Array;
}
interface Part {
  fileId: string;
  name: string;
  mimeType: string | null;
  sizeBytes: number;
  base64: string;
}

export function createIncomingFiles(now: () => number = Date.now) {
  const files = new Map<string, { nodeId: string; head: Part; parts: Uint8Array[]; size: number; at: number }>();
  const heldBy = (nodeId: string) => [...files.values()].reduce((sum, file) => sum + (file.nodeId === nodeId ? file.size : 0), 0);

  return {
    add(nodeId: string, part: Part): void {
      for (const [id, file] of files) if (now() - file.at > KEPT_MS) files.delete(id);
      const key = `${nodeId} ${part.fileId}`;
      const bytes = Buffer.from(part.base64, "base64");
      const file = files.get(key) ?? { nodeId, head: part, parts: [], size: 0, at: now() };
      // Over the limit nothing is kept, so the message that names the file is refused.
      if (heldBy(nodeId) + bytes.length > MAX_FILES_BYTES) return void files.delete(key);
      file.parts.push(bytes);
      file.size += bytes.length;
      file.at = now();
      files.set(key, file);
    },
    /** Hands over the files of a message. Throws when one is not here in full. */
    take(nodeId: string, fileIds: readonly string[]): IncomingFile[] {
      const taken = fileIds.map((fileId) => {
        const file = files.get(`${nodeId} ${fileId}`);
        files.delete(`${nodeId} ${fileId}`);
        return file;
      });
      return taken.map((file) => {
        if (file === undefined || file.size !== file.head.sizeBytes) throw new Error("an attached file did not arrive in full");
        return { name: file.head.name, mimeType: file.head.mimeType, bytes: Buffer.concat(file.parts) };
      });
    },
  };
}
