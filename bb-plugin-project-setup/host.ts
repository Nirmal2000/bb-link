// Runs on every machine, next to the project's files.
import {
  experimental_defineHostEntry,
  type ExperimentalHostRpcContext,
} from "@get-bb/plugin-sdk/host";
import { hostContract } from "./src/host-contract.ts";
import { publishSetup } from "./src/host/publish.ts";
import {
  listSecretFiles,
  packSecretFiles,
  readSecretValues,
  redact,
  unpackSecretFiles,
} from "./src/host/secret-files.ts";
import { inspectSetup, readNotes } from "./src/host/setup-tree.ts";
import {
  closeAllTransfers,
  closeTransfer,
  openIncoming,
  openTransfer,
  readChunk,
  receivedBundle,
  writeChunk,
} from "./src/host/transfers.ts";

function retain(context: ExperimentalHostRpcContext): () => void {
  const lease = context.experimental_retainWorker();
  return () => void lease.dispose();
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    inspect: ({ path }) => inspectSetup(path),
    notes: ({ path }) => readNotes(path),
    publish: ({ path, message }) => publishSetup(path, message),
    redact: async ({ path, text }) => ({
      text: redact(text, await readSecretValues(path)),
    }),
    secretsList: ({ path }) => listSecretFiles(path),
    secretsHash: async ({ path }) => {
      const { hash, files } = await packSecretFiles(path);
      return { hash, files };
    },
    packOpen: async ({ path, paths }, context) => {
      const { bytes, hash, files } = await packSecretFiles(path, paths);
      const id = openTransfer(bytes, retain(context));
      return { id, size: bytes.length, hash, files };
    },
    packRead: ({ id, offset }) => ({
      dataBase64: readChunk(id, offset).toString("base64"),
    }),
    unpackOpen: ({ size }, context) => ({
      id: openIncoming(size, retain(context)),
    }),
    unpackWrite: ({ id, offset, dataBase64 }) => ({
      received: writeChunk(id, offset, Buffer.from(dataBase64, "base64")),
    }),
    unpackCommit: async ({ path, id }) => ({
      files: await unpackSecretFiles(path, receivedBundle(id)),
    }),
    transferClose: ({ id }) => ({ closed: closeTransfer(id) }),
  },
  dispose: closeAllTransfers,
});
