// What the app part and other plugins call. Method names start with "v1." so a
// later incompatible change can add new ones beside them.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { secretListSchema, unpackedFileSchema } from "./host-contract.ts";
import { runKindSchema, setupStatusSchema } from "./status.ts";

export const stepSchema = z.object({
  id: z.string(),
  kind: z.enum(["person", "secret"]),
  title: z.string(),
  instructions: z.string(),
  check: z.string().nullable(),
  secretPath: z.string().nullable(),
  state: z.enum(["open", "claimed"]),
});

export const machineStatusSchema = z.object({
  hostId: z.string(),
  hostName: z.string(),
  online: z.boolean(),
  /** The project's folder there; null when the project is not on it yet. */
  path: z.string().nullable(),
  /** The checkout has setup/. Null when the machine cannot be asked. */
  prepared: z.boolean().nullable(),
  status: setupStatusSchema,
  kind: runKindSchema,
  note: z.string().nullable(),
  failure: z.string().nullable(),
  threadId: z.string().nullable(),
  steps: z.array(stepSchema),
  verifiedVersion: z.string().nullable(),
  verifiedAt: z.number().nullable(),
  currentVersion: z.string().nullable(),
  checking: z.boolean(),
  lastCheck: z
    .object({
      at: z.number(),
      passed: z.boolean(),
      exitCode: z.number().nullable(),
      output: z.string(),
    })
    .nullable(),
});
export type MachineStatus = z.infer<typeof machineStatusSchema>;

export const projectStatusSchema = z.object({
  projectId: z.string(),
  name: z.string(),
  gitRemoteUrl: z.string().nullable(),
  machines: z.array(machineStatusSchema),
});
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

const target = z.object({ projectId: z.string(), hostId: z.string() }).strict();
/** What the agent must keep to on this project; it comes before the skill. */
const rules = z.string().trim().min(1).max(8000).optional();
const started = z.object({ started: z.literal(true) });

export const rpcContract = defineRpcContract({
  "v1.listStatuses": {
    input: z.null(),
    output: z.object({ projects: z.array(projectStatusSchema) }),
  },
  "v1.getStatus": {
    input: z.object({ projectId: z.string() }).strict(),
    output: projectStatusSchema,
  },
  "v1.checkoutStatus": {
    input: target.extend({ path: z.string() }),
    output: z.object({
      status: setupStatusSchema,
      version: z.string().nullable(),
      verifiedVersion: z.string().nullable(),
    }),
  },
  // These three start work and return; read the result from v1.getStatus.
  "v1.prepareProject": { input: target.extend({ rules }), output: started },
  "v1.setUpMachine": {
    input: target.extend({
      clone: z.object({ gitRemoteUrl: z.string().min(1) }).strict().optional(),
      rules,
    }),
    output: started,
  },
  "v1.recheck": { input: target, output: started },
  "v1.stepDone": {
    input: z.object({ stepId: z.string() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },

  // Secret files. Only the plugins in SECRET_CALLERS may call these.
  "v1.secrets.list": { input: target, output: secretListSchema },
  "v1.secrets.hash": { input: target, output: z.object({ hash: z.string() }) },
  "v1.secrets.requests": {
    input: z.object({ projectId: z.string() }).strict(),
    output: z.object({
      requests: z.array(z.object({ hostId: z.string(), path: z.string() })),
    }),
  },
  "v1.secrets.pack": {
    // With `paths`: those untracked files, listed in setup/secrets.txt or not.
    input: target.extend({ paths: z.array(z.string()).max(500).optional() }),
    output: z.object({ bundleBase64: z.string(), hash: z.string() }),
  },
  "v1.secrets.unpack": {
    input: target.extend({ bundleBase64: z.string() }),
    output: z.object({ files: z.array(unpackedFileSchema) }),
  },
});
