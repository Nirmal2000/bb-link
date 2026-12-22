/**
 * Stand-in for the real server half, used only with LINK_FIXTURES=1.
 * Maps its states onto threads and projects that exist in this bb, by title
 * and by name. `bb link fixture <command>` changes the state while the app runs.
 */
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  LINK_CHANGED_CHANNEL,
  type LinkAccountStatus,
  type LinkChangedEvent,
  type LinkInvite,
  type LinkPerson,
  type ProjectLinkState,
  type ThreadLinkState,
} from "./rpc-contract";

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
});

const contract = defineRpcContract({
  "account.status": { input: none, output: accountSchema },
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
    output: z.object({ threads: z.array(threadStateSchema) }),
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

const person = (
  id: string,
  login: string,
  name: string,
  avatarUrl: string | null = null,
): LinkPerson => ({ id, login, name, avatarUrl });

const ME = person("u_me", "nira", "Nira Patel");
const ADA = person(
  "u_ada",
  "ada",
  "Ada Moreno",
  "https://avatars.githubusercontent.com/u/583231?v=4",
);
const TOM = person("u_tom", "tom", "Tom Becker");
const PRIYA = person("u_priya", "priya", "Priya Shah");
const LENA = person(
  "u_lena",
  "lena",
  "Lena Fischer",
  "https://avatars.githubusercontent.com/u/9919?v=4",
);
const SAM = person("u_sam", "sam-okafor", "Sam Okafor");
const EVERYONE = [ADA, TOM, PRIYA, LENA];
/** ADA hosts, ME sits in the middle, every third person has a picture. */
const CROWD = [
  ADA,
  ...[
    "Tom Becker",
    "Priya Shah",
    "Lena Fischer",
    "Sam Okafor",
    "Mei Tanaka",
    "Jonas Lindqvist",
    "Maximiliana Featherstonehaugh-Villanueva",
    "Omar Haddad",
    "Chloe Dubois",
    "Rafael Souza",
    "Ingrid Solberg",
    "Kofi Mensah",
    "Yuki Mori",
    "Elena Petrova",
    "Liam Walsh",
    "Aisha Khan",
    "Mateo Garcia",
    "Hannah Schulz",
    "Noah Cohen",
    "Zuri Achieng",
    "Ivan Horvat",
    "Grace Kim",
    "Arjun Rao",
  ].map((name, index) =>
    person(
      `u_crowd${index}`,
      name.toLowerCase().replace(/[^a-z]+/g, "-"),
      name,
      index % 3 === 1
        ? `https://avatars.githubusercontent.com/u/${index + 1}?v=4`
        : null,
    ),
  ),
];
CROWD.splice(5, 0, ME);

export function registerFixtureRpc(bb: BbPluginApi): void {
  const publish = (event: LinkChangedEvent) =>
    bb.realtime.publish(LINK_CHANGED_CHANNEL, { ...event });

  let account: LinkAccountStatus = {
    relayUrl: "https://relay.example.com",
    signedIn: true,
    connected: true,
    me: ME,
    pendingSignIn: null,
    devSignInAvailable: true,
  };
  let threads: Map<string, ThreadLinkState> | null = null;
  let projects: Map<string, ProjectLinkState> | null = null;
  let invites: LinkInvite[] = [
    {
      shareId: "s_inv1",
      kind: "thread",
      title: "Rewrite the onboarding email",
      projectName: "website",
      from: LENA,
      createdAt: Date.now() - 5 * 60_000,
    },
    {
      shareId: "s_inv2",
      kind: "project",
      title: "design-tokens",
      projectName: "design-tokens",
      from: PRIYA,
      createdAt: Date.now() - 60 * 60_000,
    },
  ];

  async function loadThreads() {
    if (threads) return threads;
    const next = new Map<string, ThreadLinkState>();
    for (const thread of await bb.sdk.threads.list({ limit: 200 })) {
      const base = { threadId: thread.id, pending: [] };
      if (thread.title === "Fix checkout totals") {
        next.set(thread.id, {
          ...base,
          role: "host",
          shareId: "s_host",
          shareKind: "thread",
          host: ME,
          people: [ME, ADA, TOM],
          pending: [LENA],
          hostOnline: true,
          canManage: true,
        });
      } else if (thread.title === "Plan the launch") {
        next.set(thread.id, {
          ...base,
          role: "mirror",
          shareId: "s_on",
          shareKind: "thread",
          host: ADA,
          people: [ADA, ME, TOM, PRIYA, LENA, SAM],
          hostOnline: true,
          canManage: false,
        });
      } else if (thread.title === "Migrate the data warehouse") {
        next.set(thread.id, {
          ...base,
          role: "mirror",
          shareId: "s_crowd",
          shareKind: "thread",
          host: ADA,
          people: CROWD,
          hostOnline: true,
          canManage: false,
        });
      } else if (thread.title === "Import old invoices") {
        next.set(thread.id, {
          ...base,
          role: "mirror",
          shareId: "s_off",
          shareKind: "thread",
          host: TOM,
          people: [TOM, ME],
          hostOnline: false,
          canManage: false,
        });
      }
    }
    threads = next;
    return next;
  }

  async function loadProjects() {
    if (projects) return projects;
    const next = new Map<string, ProjectLinkState>();
    const joins: Record<string, ProjectLinkState["join"]> = {
      storefront: "none",
      "docs-site": "cloning",
      "payments-api": "secrets",
      "mobile-app": "setup",
      website: "ready",
      "ml-models": "failed",
    };
    for (const project of await bb.sdk.projects.list()) {
      const join = joins[project.name];
      if (join === undefined) continue;
      const mine = join === "none";
      next.set(project.id, {
        projectId: project.id,
        shareId: `s_${project.name}`,
        owner: mine ? ME : ADA,
        people: mine ? [ME, ADA] : [ADA, ME],
        pending: mine ? [TOM] : [],
        canManage: mine,
        join,
        joinError:
          join === "failed"
            ? "git clone failed: you don't have access to github.com/acme/ml-models"
            : null,
      });
    }
    projects = next;
    return next;
  }

  function requireSignedIn() {
    if (!account.signedIn) throw new Error("Sign in first.");
  }
  function findPerson(login: string): LinkPerson {
    requireSignedIn();
    const wanted = login.trim().replace(/^@/, "").toLowerCase();
    if (wanted === ME.login) throw new Error("That's you.");
    const found = EVERYONE.find((entry) => entry.login === wanted);
    if (!found) throw new Error(`No one with the username "${wanted}".`);
    return found;
  }
  const has = (list: LinkPerson[], id: string) =>
    list.some((entry) => entry.id === id);

  let signInTimer: ReturnType<typeof setTimeout> | undefined;
  bb.onDispose(() => clearTimeout(signInTimer));
  const setAccount = (next: LinkAccountStatus) => {
    account = next;
    publish({ scope: "account" });
    publish({ scope: "threads" });
    publish({ scope: "invites" });
    publish({ scope: "projects" });
    return account;
  };

  bb.rpc.register(contract, {
    "account.status": () => account,
    "account.signInDev": ({ relayUrl, login, name }) =>
      setAccount({
        ...account,
        relayUrl,
        signedIn: true,
        connected: true,
        pendingSignIn: null,
        me: { ...ME, login, name: name ?? login },
      }),
    "account.signInStart": ({ relayUrl }) => {
      clearTimeout(signInTimer);
      signInTimer = setTimeout(() => {
        setAccount({
          ...account,
          signedIn: true,
          connected: true,
          me: ME,
          pendingSignIn: null,
        });
      }, 15_000);
      return setAccount({
        ...account,
        relayUrl,
        pendingSignIn: {
          userCode: "WDJB-MJHT",
          verificationUri: "https://github.com/login/device",
        },
      });
    },
    "account.signOut": () => {
      clearTimeout(signInTimer);
      return setAccount({
        ...account,
        signedIn: false,
        connected: false,
        me: null,
        pendingSignIn: null,
      });
    },
    "contacts.list": () => ({
      people: account.signedIn ? [ADA, TOM, PRIYA] : [],
    }),
    "threads.linked": async () => ({
      threads: account.signedIn ? [...(await loadThreads()).values()] : [],
    }),
    "threads.state": async ({ threadId }) => {
      const state = (await loadThreads()).get(threadId) ?? null;
      const reason = !account.signedIn
        ? "Sign in to share threads."
        : state?.role === "mirror"
          ? `Only ${state.host.name} can share this thread.`
          : null;
      return { state, canShare: reason === null, cannotShareReason: reason };
    },
    "threads.share": async ({ threadId, login }) => {
      const found = findPerson(login);
      const all = await loadThreads();
      const state: ThreadLinkState = all.get(threadId) ?? {
        threadId,
        role: "host",
        shareId: `s_${threadId}`,
        shareKind: "thread",
        host: ME,
        people: [ME],
        pending: [],
        hostOnline: true,
        canManage: true,
      };
      if (!has(state.people, found.id) && !has(state.pending, found.id)) {
        // Known people accept by themselves; a new one stays pending.
        if (found === LENA) state.pending = [...state.pending, found];
        else state.people = [...state.people, found];
      }
      all.set(threadId, state);
      publish({ scope: "threads", threadId });
      return { state };
    },
    "threads.removePerson": async ({ threadId, userId }) => {
      const all = await loadThreads();
      const state = all.get(threadId);
      if (!state) return { state: null };
      state.people = state.people.filter((entry) => entry.id !== userId);
      state.pending = state.pending.filter((entry) => entry.id !== userId);
      const gone = state.people.length === 1 && state.pending.length === 0;
      if (gone) all.delete(threadId);
      publish({ scope: "threads", threadId });
      return { state: gone ? null : state };
    },
    "threads.authors": async ({ threadId }) => {
      const state = (await loadThreads()).get(threadId);
      const authors: Record<string, LinkPerson> = {};
      if (!state) return { authors };
      const { rows } = await bb.sdk.threads.timeline({ threadId });
      const others = state.people.filter((entry) => entry.id !== ME.id);
      const asked = rows.filter(
        (row) => row.kind === "conversation" && row.role === "user",
      );
      asked.forEach((row, index) => {
        // First message is the local person's, then the others in turn.
        const author = others[(index - 1) % others.length];
        if (index > 0 && author && "messageSeq" in row)
          authors[String(row.messageSeq)] = author;
      });
      return { authors };
    },
    "invites.list": () => ({ invites: account.signedIn ? invites : [] }),
    "invites.accept": ({ shareId }) => {
      invites = invites.filter((entry) => entry.shareId !== shareId);
      publish({ scope: "invites" });
      return {};
    },
    "invites.decline": ({ shareId }) => {
      invites = invites.filter((entry) => entry.shareId !== shareId);
      publish({ scope: "invites" });
      return {};
    },
    "projects.linked": async () => ({
      projects: account.signedIn ? [...(await loadProjects()).values()] : [],
    }),
    "projects.share": async ({ projectId, login }) => {
      const found = findPerson(login);
      const all = await loadProjects();
      const state: ProjectLinkState = all.get(projectId) ?? {
        projectId,
        shareId: `s_${projectId}`,
        owner: ME,
        people: [ME],
        pending: [],
        canManage: true,
        join: "none",
        joinError: null,
      };
      if (!has(state.people, found.id) && !has(state.pending, found.id))
        state.pending = [...state.pending, found];
      all.set(projectId, state);
      publish({ scope: "projects" });
      return { state };
    },
    "projects.removePerson": async ({ projectId, userId }) => {
      const all = await loadProjects();
      const state = all.get(projectId);
      if (!state) return { state: null };
      state.people = state.people.filter((entry) => entry.id !== userId);
      state.pending = state.pending.filter((entry) => entry.id !== userId);
      const gone = state.people.length === 1 && state.pending.length === 0;
      if (gone) all.delete(projectId);
      publish({ scope: "projects" });
      return { state: gone ? null : state };
    },
  });

  const commands: Record<string, () => void | Promise<void>> = {
    /** Flips the host of "Import old invoices" between offline and online. */
    "toggle-host": async () => {
      for (const state of (await loadThreads()).values())
        if (state.shareId === "s_off") state.hostOnline = !state.hostOnline;
      publish({ scope: "threads" });
    },
    "toggle-relay": () => {
      setAccount({ ...account, connected: !account.connected });
    },
    invite: () => {
      invites = [
        {
          shareId: `s_inv${Date.now()}`,
          kind: "thread",
          title: "Speed up the test suite",
          projectName: "payments-api",
          from: TOM,
          createdAt: Date.now(),
        },
        ...invites,
      ];
      publish({ scope: "invites" });
    },
  };
  bb.cli.register({
    name: "link",
    summary: "Change the Link plugin's fixture state",
    commands: Object.keys(commands).map((name) => ({
      name,
      summary: name,
      usage: `bb link ${name}`,
    })),
    async run(argv) {
      const command = commands[argv[0] ?? ""];
      if (!command)
        return { exitCode: 1, stderr: Object.keys(commands).join("\n") };
      await command();
      return { exitCode: 0, stdout: "ok" };
    },
  });
}
