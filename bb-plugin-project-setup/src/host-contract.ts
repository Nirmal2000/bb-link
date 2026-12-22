// RPC between the plugin's server part and its host part (host.ts), which runs
// on the machine that has the project's files.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const at = z.object({ path: z.string().min(1) }).strict();

export const inspectionSchema = z.object({
  /** Repository root; the project folder may be a subfolder of it. */
  root: z.string(),
  branch: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  hasRemote: z.boolean(),
  /** setup/setup.sh and setup/verify.sh both exist in the checkout. */
  prepared: z.boolean(),
  /** Hash of setup/ in this checkout; null when there is no setup/. */
  version: z.string().nullable(),
  /** setup/ has uncommitted changes; `version` then starts with "dirty-". */
  dirty: z.boolean(),
  /** Listed in setup/secrets.txt with no file on this machine. */
  missingSecrets: z.array(z.string()),
  /** The repo has .bb-env-setup.sh, which bb runs in checkouts it cloned. */
  hasBbEnvSetup: z.boolean(),
});
export type Inspection = z.infer<typeof inspectionSchema>;

export const publishResultSchema = z.object({
  outcome: z.enum(["pushed", "local", "nothing", "failed"]),
  commit: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  files: z.array(z.string()),
  /** What happened to this checkout, and why a push did not happen. */
  detail: z.string(),
});
export type PublishResult = z.infer<typeof publishResultSchema>;

const secretFileSchema = z.object({
  path: z.string(),
  size: z.number(),
  mode: z.number(),
});
export type SecretFile = z.infer<typeof secretFileSchema>;

export const secretListSchema = z.object({
  files: z.array(secretFileSchema),
  /** Matched but never packed, with the reason. */
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
  /** Patterns that match no untracked file here. */
  missing: z.array(z.string()),
  /** Patterns that match a file git tracks: that file is not a secret. */
  tracked: z.array(z.string()),
});
export type SecretList = z.infer<typeof secretListSchema>;

export const unpackedFileSchema = z.object({
  path: z.string(),
  action: z.enum(["created", "updated", "unchanged"]),
});
export type UnpackedFile = z.infer<typeof unpackedFileSchema>;

export const hostContract = defineRpcContract({
  inspect: { input: at, output: inspectionSchema, experimental_retryable: true },
  /** SETUP.md as the default branch has it, after a fetch. */
  notes: {
    input: at,
    output: z.object({
      source: z.string(),
      fetched: z.boolean(),
      text: z.string().nullable(),
    }),
  },
  publish: {
    input: at.extend({ message: z.string().min(1).max(5000) }),
    output: publishResultSchema,
  },
  /** Replaces values found in the project's secret files with "[secret]". */
  redact: {
    input: at.extend({ text: z.string() }),
    output: z.object({ text: z.string() }),
  },
  secretsList: { input: at, output: secretListSchema },
  secretsHash: {
    input: at,
    output: z.object({ hash: z.string(), files: z.array(secretFileSchema) }),
  },
  // A bundle can exceed one host call's size limit, so it moves in chunks. It
  // stays in the worker's memory and is never written to disk.
  packOpen: {
    input: at.extend({ paths: z.array(z.string()).max(500).optional() }),
    output: z.object({
      id: z.string(),
      size: z.number(),
      hash: z.string(),
      files: z.array(secretFileSchema),
    }),
  },
  packRead: {
    input: z.object({ id: z.string(), offset: z.number().int().min(0) }),
    output: z.object({ dataBase64: z.string() }),
  },
  unpackOpen: {
    input: z.object({ size: z.number().int().min(0) }),
    output: z.object({ id: z.string() }),
  },
  unpackWrite: {
    input: z.object({
      id: z.string(),
      offset: z.number().int().min(0),
      dataBase64: z.string(),
    }),
    output: z.object({ received: z.number() }),
  },
  unpackCommit: {
    input: at.extend({ id: z.string() }),
    output: z.object({ files: z.array(unpackedFileSchema) }),
  },
  transferClose: {
    input: z.object({ id: z.string() }),
    output: z.object({ closed: z.boolean() }),
  },
});
