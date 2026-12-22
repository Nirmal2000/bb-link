// Server side of the secret files module: moves plaintext bundles between the
// server process and the machine that has the project. The work on the files is
// in src/host/secret-files.ts. Nothing here logs or stores a bundle.
import type { SecretFile, SecretList, UnpackedFile } from "./host-contract.ts";
import type { HostClient } from "./service.ts";

const CHUNK_BYTES = 4 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 120_000;

export interface PackedSecrets {
  bundle: Uint8Array;
  /** sha256 of the bundle; changes when a path, mode or byte changes. */
  hash: string;
  files: SecretFile[];
}

export function createSecretFiles(
  host: HostClient,
  checkoutPath: (projectId: string, hostId: string) => Promise<string>,
) {
  return {
    async list(projectId: string, hostId: string): Promise<SecretList> {
      const path = await checkoutPath(projectId, hostId);
      return host.call("secretsList", { path }, { hostId });
    },

    /** The same hash pack() returns, without moving any bytes. */
    async hash(projectId: string, hostId: string): Promise<string> {
      const path = await checkoutPath(projectId, hostId);
      const options = { hostId, timeoutMs: TRANSFER_TIMEOUT_MS };
      return (await host.call("secretsHash", { path }, options)).hash;
    },

    /** With `paths`: those untracked files instead of the ones setup/secrets.txt lists. */
    async pack(
      projectId: string,
      hostId: string,
      paths?: string[],
    ): Promise<PackedSecrets> {
      const path = await checkoutPath(projectId, hostId);
      const options = { hostId, timeoutMs: TRANSFER_TIMEOUT_MS };
      const { id, size, hash, files } = await host.call(
        "packOpen",
        { path, ...(paths === undefined ? {} : { paths }) },
        options,
      );
      try {
        const bundle = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          const { dataBase64 } = await host.call("packRead", { id, offset }, options);
          const chunk = Buffer.from(dataBase64, "base64");
          if (chunk.length === 0) throw new Error("The secret bundle is incomplete");
          offset += chunk.copy(bundle, offset);
        }
        return { bundle, hash, files };
      } finally {
        await host.call("transferClose", { id }, options).catch(() => undefined);
      }
    },

    async unpack(
      projectId: string,
      hostId: string,
      bundle: Uint8Array,
    ): Promise<UnpackedFile[]> {
      const path = await checkoutPath(projectId, hostId);
      const options = { hostId, timeoutMs: TRANSFER_TIMEOUT_MS };
      const bytes = Buffer.from(bundle.buffer, bundle.byteOffset, bundle.byteLength);
      const { id } = await host.call("unpackOpen", { size: bytes.length }, options);
      try {
        for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
          const dataBase64 = chunk.toString("base64");
          await host.call("unpackWrite", { id, offset, dataBase64 }, options);
        }
        return (await host.call("unpackCommit", { path, id }, options)).files;
      } finally {
        await host.call("transferClose", { id }, options).catch(() => undefined);
      }
    },
  };
}
