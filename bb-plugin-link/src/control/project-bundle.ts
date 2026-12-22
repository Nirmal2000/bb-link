/**
 * How a project's secret files travel over the relay: sealed blobs for one
 * receiving node.
 *
 *   secrets/<from>/manifest   version, hash, size and number of parts of the files `setup/secrets.txt` lists
 *   secrets/<from>/<n>        the setup plugin's bundle, cut into parts of PART_BYTES
 *   files/<from>/…            the same, for files a node asked for by path
 *   request/<from>            what node <from> asks for
 *
 * <from> is the sending node, so two senders never overwrite each other's
 * parts. The relay replaces a blob of the same name and stamps who sent it.
 * It sees names, sizes and times; paths and contents are only in the sealed part.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { open, seal } from "../protocol/crypto.ts";
import type { RelayNode } from "../protocol/messages.ts";
import type { RelayConnection } from "./relay-transport.ts";

/** Small enough that a slow connection sends one within the relay client's 10 seconds. */
export const PART_BYTES = 1024 * 1024;
/** The setup plugin packs at most 64 MB of files; the rest is room for the bundle's header. */
export const MAX_BUNDLE_BYTES = 65 * 1024 * 1024;

const count = z.number().int().min(0);
const versionSchema = z.object({
  /** When the edit was noticed, in the editing machine's clock, and always later than the version it replaced. */
  at: z.number(),
  /** The node the edit was made on. */
  node: z.string(),
  files: count,
});
/** Which state of the secret files a bb has. */
export type Version = z.infer<typeof versionSchema>;

const manifestSchema = z.object({
  v: z.literal(1),
  /** Null in `files/…`, and when the owner has nothing to send. */
  version: versionSchema.nullable(),
  files: count,
  size: count.max(MAX_BUNDLE_BYTES),
  hash: z.string(),
  parts: count,
  /** Why there are no files. */
  reason: z.string().nullable(),
  /** `files/…`: the request answered, and the paths that were not sent. */
  request: z.string().nullable(),
  refused: z.array(z.string()),
});
export type Manifest = z.infer<typeof manifestSchema>;

const requestSchema = z.object({
  v: z.literal(1),
  id: z.string(),
  /** Send the listed files again. */
  bundle: z.boolean(),
  /** Untracked files to send from the project folder. */
  paths: z.array(z.string()).max(500),
});
export type FileRequest = z.infer<typeof requestSchema>;

export type BundleKind = "secrets" | "files";
export const manifestName = (kind: BundleKind, from: string) => `${kind}/${from}/manifest`;
export const requestName = (from: string) => `request/${from}`;

/** Later edits win; the node id only settles a tie. Of two copies of one version, the fuller one wins. */
export function isNewer(a: Version, b: Version | null): boolean {
  if (b === null || a.at !== b.at) return b === null || a.at > b.at;
  return a.node === b.node ? a.files > b.files : a.node > b.node;
}

/** The paths in one of the setup plugin's bundles (format: its README). */
export function bundlePaths(bundle: Uint8Array): string[] {
  const bytes = Buffer.from(bundle.buffer, bundle.byteOffset, bundle.byteLength);
  const start = "BBSECRETS1\n".length + 4;
  if (bytes.subarray(0, start - 4).toString("latin1") !== "BBSECRETS1\n") throw new Error("not a bundle of secret files");
  const header = JSON.parse(bytes.subarray(start, start + bytes.readUInt32BE(start - 4)).toString("utf8")) as { files: { path: string }[] };
  return header.files.map((file) => file.path);
}

interface Target {
  relay: RelayConnection;
  shareId: string;
  /** The node to seal for. */
  to: Pick<RelayNode, "id" | "publicKey">;
  /** This node. */
  from: string;
}

const putSealed = ({ relay, shareId, to }: Target, name: string, plain: Uint8Array) =>
  relay.request("blob.put", { shareId, toNodeId: to.id, name, ciphertext: seal(plain, to.publicKey) });
const json = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");

/** Parts first: a manifest is only ever there after everything it names. */
export async function putBundle(
  target: Target,
  kind: BundleKind,
  bundle: Uint8Array | null,
  about: { version?: Version | null; reason?: string | null; request?: string | null; refused?: string[] },
): Promise<void> {
  const files = bundle === null ? 0 : bundlePaths(bundle).length;
  const bytes = bundle === null || files === 0 ? new Uint8Array() : bundle;
  if (bytes.length > MAX_BUNDLE_BYTES) throw new Error("The project's secret files are too large to send");
  const parts = Math.ceil(bytes.length / PART_BYTES);
  for (let n = 0; n < parts; n += 1) {
    await putSealed(target, `${kind}/${target.from}/${n}`, bytes.subarray(n * PART_BYTES, (n + 1) * PART_BYTES));
  }
  const manifest: Manifest = {
    v: 1,
    version: about.version ?? null,
    files,
    size: bytes.length,
    hash: createHash("sha256").update(bytes).digest("hex"),
    parts,
    reason: about.reason ?? null,
    request: about.request ?? null,
    refused: about.refused ?? [],
  };
  await putSealed(target, manifestName(kind, target.from), json(manifest));
}

export const putRequest = (target: Target, request: Omit<FileRequest, "v">) =>
  putSealed(target, requestName(target.from), json({ v: 1, ...request }));

/** A blob addressed to this node. */
interface Source {
  relay: RelayConnection;
  shareId: string;
  from: string;
  privateKey: string;
}

/** Null when it is not there, or was put there by another node than its name says. */
async function getSealed({ relay, shareId, from, privateKey }: Source, name: string): Promise<Uint8Array | null> {
  const blob = await relay.request("blob.get", { shareId, name });
  return blob === null || blob.fromNodeId !== from ? null : open(blob.ciphertext, privateKey);
}

async function getJson<T>(source: Source, name: string, schema: z.ZodType<T>): Promise<T | null> {
  const plain = await getSealed(source, name);
  return plain === null ? null : schema.parse(JSON.parse(Buffer.from(plain).toString("utf8")));
}
export const getManifest = (source: Source, kind: BundleKind) => getJson(source, manifestName(kind, source.from), manifestSchema);
export const getRequest = (source: Source) => getJson(source, requestName(source.from), requestSchema);

/** Null when the parts do not belong to the manifest: the sender is replacing them, and a new manifest follows. */
export async function getBundle(source: Source, kind: BundleKind, manifest: Manifest): Promise<Uint8Array | null> {
  if (manifest.parts !== Math.ceil(manifest.size / PART_BYTES)) return null;
  const parts: Uint8Array[] = [];
  for (let n = 0; n < manifest.parts; n += 1) {
    const part = await getSealed(source, `${kind}/${source.from}/${n}`);
    if (part === null) return null;
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  const whole = bytes.length === manifest.size && createHash("sha256").update(bytes).digest("hex") === manifest.hash;
  return whole ? bytes : null;
}
