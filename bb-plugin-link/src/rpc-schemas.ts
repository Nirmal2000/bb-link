/** Runtime schemas of `LinkRpc`, used by the real server half and by the fixture. */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const none = z.object({});
const personSchema = z.object({
  id: z.string(),
  login: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable(),
});
const accountSchema = z.object({
  relayUrl: z.string().nullable(),
  signedIn: z.boolean(),
  connected: z.boolean(),
  me: personSchema.nullable(),
  pendingSignIn: z
    .object({ userCode: z.string(), verificationUri: z.string() })
    .nullable(),
  devSignInAvailable: z.boolean(),
  githubSignInAvailable: z.boolean(),
  signInError: z.string().nullable().optional(),
});
const threadStateSchema = z.object({
  threadId: z.string(),
  role: z.enum(["host", "mirror"]),
  shareId: z.string(),
  shareKind: z.enum(["thread", "project"]),
  host: personSchema,
  people: z.array(personSchema),
  pending: z.array(personSchema),
  hostOnline: z.boolean(),
  canManage: z.boolean(),
  ended: z.boolean().optional(),
  copying: z.boolean().optional(),
});
const inviteSchema = z.object({
  shareId: z.string(),
  kind: z.enum(["thread", "project"]),
  title: z.string(),
  projectName: z.string(),
  from: personSchema,
  createdAt: z.number(),
});
const projectStateSchema = z.object({
  projectId: z.string(),
  shareId: z.string(),
  owner: personSchema,
  people: z.array(personSchema),
  pending: z.array(personSchema),
  canManage: z.boolean(),
  join: z.enum(["none", "cloning", "secrets", "setup", "ready", "failed"]),
  joinError: z.string().nullable(),
  joinNote: z.string().nullable().optional(),
});

export const linkRpcContract = defineRpcContract({
  "account.status": { input: none, output: accountSchema },
  "account.setRelay": {
    input: z.object({ relayUrl: z.string() }),
    output: accountSchema,
  },
  "account.signInDev": {
    input: z.object({
      relayUrl: z.string(),
      login: z.string(),
      name: z.string().optional(),
    }),
    output: accountSchema,
  },
  "account.signInStart": {
    input: z.object({ relayUrl: z.string() }),
    output: accountSchema,
  },
  "account.signOut": { input: none, output: accountSchema },
  "contacts.list": {
    input: none,
    output: z.object({ people: z.array(personSchema) }),
  },
  "threads.linked": {
    input: none,
    output: z.object({ threads: z.array(threadStateSchema), sections: z.array(z.string()).optional() }),
  },
  "threads.state": {
    input: z.object({ threadId: z.string() }),
    output: z.object({
      state: threadStateSchema.nullable(),
      canShare: z.boolean(),
      cannotShareReason: z.string().nullable(),
    }),
  },
  "threads.share": {
    input: z.object({ threadId: z.string(), login: z.string() }),
    output: z.object({ state: threadStateSchema }),
  },
  "threads.removePerson": {
    input: z.object({ threadId: z.string(), userId: z.string() }),
    output: z.object({ state: threadStateSchema.nullable() }),
  },
  "threads.authors": {
    input: z.object({ threadId: z.string() }),
    output: z.object({ authors: z.record(z.string(), personSchema) }),
  },
  "invites.list": {
    input: none,
    output: z.object({ invites: z.array(inviteSchema) }),
  },
  "invites.accept": { input: z.object({ shareId: z.string() }), output: none },
  "invites.decline": { input: z.object({ shareId: z.string() }), output: none },
  "projects.linked": {
    input: none,
    output: z.object({ projects: z.array(projectStateSchema) }),
  },
  "projects.share": {
    input: z.object({ projectId: z.string(), login: z.string() }),
    output: z.object({ state: projectStateSchema }),
  },
  "projects.removePerson": {
    input: z.object({ projectId: z.string(), userId: z.string() }),
    output: z.object({ state: projectStateSchema.nullable() }),
  },
});
