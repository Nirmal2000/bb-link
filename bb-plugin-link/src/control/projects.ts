/**
 * Project sharing: what this bb does for each shared project beyond its
 * threads. A member's bb joins (folder, secret files, setup); every bb on the
 * project keeps the secret files the same; the owner's bb also hands out files
 * a member's setup found missing. Which threads are channels and where mirrors
 * go is asked by `shares.ts` through `side`.
 *
 * Each share has one `Link` record and one worker. A worker's turn (`turn`)
 * looks at the record, the relay and the setup plugin and does what comes next;
 * nothing is remembered elsewhere, so a restart, a reconnect and a failed step
 * all continue by taking another turn.
 */
import { randomUUID } from "node:crypto";
import type { RelayNode, RelayShare, RelayUser } from "../protocol/messages.ts";
import type { LinkChangedEvent, LinkPerson, ProjectLinkState } from "../rpc-contract.ts";
import { createPoked, errorText } from "../serial.ts";
import { LinkError, relayCode } from "./errors.ts";
import {
  bundlePaths,
  getBundle,
  getManifest,
  getRequest,
  isNewer,
  manifestName,
  putBundle,
  putRequest,
  requestName,
  type Manifest,
  type Version,
} from "./project-bundle.ts";
import { CloneFailed, type LocalProject, type ProjectHost } from "./project-host.ts";
import { publicRemote, remoteKey } from "./project-remote.ts";
import type { RelayConnection } from "./relay-transport.ts";
import { SetupMissing, type SetupPlugin, type SetupTarget } from "./setup-plugin.ts";
import type { ShareStore } from "./share-store.ts";
import type { ProjectSide, Shares } from "./shares.ts";

/** How often secret files are looked at for edits. bb has no event for a changed file. */
const WATCH_MS = 10_000;
/** How often a step of a join is looked at. */
const JOIN_MS = 3_000;
const RETRY_MS = 5_000;
/** How long the setup plugin may take to load before it counts as missing. */
const PLUGIN_GRACE_MS = 30_000;
/** How long to wait for the secret files before asking for them. */
const ASK_BUNDLE_MS = 15_000;
const ASK_AGAIN_MS = 2 * 60_000;
/** A setup that failed this shortly before a start was cut off by the shutdown. */
const CUT_OFF_MS = 60_000;
/** How long a bundle that could not be written is left alone. */
const REFUSED_MS = 60_000;

export interface Link {
  shareId: string;
  projectId: string;
  remote: string;
  role: "owner" | "member";
  /** How far a member has got. What stopped it is in `error`; the step is tried again from here. */
  stage: "none" | "cloning" | "secrets" | "setup" | "ready";
  error: string | null;
  note: string | null;
  /** Why the owner sent no secret files. */
  noSecrets: string | null;
  setupStarted: boolean;
  /** The run of this plugin that started or resumed setup, and when setup was seen to fail. */
  setupRun: string | null;
  setupFailedAt: number;
  /** The state of the secret files this bb has. Null: none yet, or the owner has none to share. */
  version: Version | null;
  /** The setup plugin's hash of the files at that version; another hash means an edit made here. */
  localHash: string | null;
  /** What each other node was sent last. */
  sent: Record<string, string>;
  /** The question to the owner's bb that is open. */
  request: { id: string; paths: string[]; at: number; done: boolean } | null;
  /** The last question of each node that was answered. */
  answered: Record<string, string>;
  /** Not shared (with this person) any more. Kept so that the same project is used if it is shared again. */
  ended: boolean;
}

export interface ProjectsDeps {
  shares(): Shares;
  store: ShareStore;
  host: ProjectHost;
  setup: SetupPlugin;
  me(): LinkPerson | null;
  privateKey(): string;
  publish(event: LinkChangedEvent): void;
  info(message: string): void;
  warn(message: string): void;
  /** Tests shorten the waits. */
  pace?: number;
}

/** What a worker knows only while it runs. */
interface Worker {
  poke(): void;
  stop(): void;
  timer: ReturnType<typeof setTimeout> | null;
  /** Null: ask the relay again. */
  nodes: RelayNode[] | null;
  /** Counts the pushes that made `nodes` stale, so that an answer already under way is not kept. */
  nodesChanged: number;
  /** Blobs may have arrived. */
  inbox: boolean;
  manifests: Map<string, Manifest>;
  /** The clone failed in this run; tried again after a reconnect or when asked. */
  cloneTried: boolean;
  secretsSince: number | null;
  packFailedSince: number | null;
  refused: { version: string; until: number; why: string } | null;
  lastWarning: string;
}

const person = ({ id, login, name, avatarUrl }: RelayUser): LinkPerson => ({ id, login, name, avatarUrl });
const nameOf = (user: { name: string; login: string }) => user.name || user.login;
const versionKey = (version: Version) => `${version.at} ${version.node} ${version.files}`;
const stepOf = (link: Link) => (link.ended ? "ended" : link.error === null ? link.stage : `failed while in ${link.stage}: ${link.error}`);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((entry, n) => entry === b[n]);

export type Projects = ReturnType<typeof createProjects>;

export function createProjects(deps: ProjectsDeps) {
  const { store, host, setup } = deps;
  const pace = deps.pace ?? 1;
  const links = new Map<string, Link>();
  const workers = new Map<string, Worker>();
  const bornAt = Date.now();
  const run = randomUUID();
  let disposed = false;
  let published = "[]";
  for (const link of store.projectLinks() as Link[]) links.set(link.shareId, link);

  const active = (shareId: string) => {
    const link = links.get(shareId);
    return link === undefined || link.ended ? null : link;
  };
  const byProject = (projectId: string) => [...links.values()].find((link) => !link.ended && link.projectId === projectId) ?? null;

  function save(link: Link, changes: Partial<Link> = {}): void {
    if (disposed) return;
    const before = stepOf(link);
    Object.assign(link, changes);
    if (stepOf(link) !== before || !links.has(link.shareId)) deps.info(`project ${link.projectId}, share ${link.shareId}: ${stepOf(link)}`);
    links.set(link.shareId, link);
    store.saveProjectLink(link.shareId, link);
    announce();
  }
  /** Tells the app when, and only when, `linked()` answers something new. */
  function announce(): void {
    const now = JSON.stringify(linked());
    if (now === published) return;
    published = now;
    deps.publish({ scope: "projects" });
  }

  /* ── workers ── */

  function worker(shareId: string): Worker {
    const known = workers.get(shareId);
    if (known !== undefined) return known;
    const poked = createPoked({
      gapMs: 0,
      task: async () => {
        if (made.timer !== null) clearTimeout(made.timer);
        made.timer = null;
        const next = await turn(shareId, made);
        made.lastWarning = "";
        if (next !== null) again(next);
      },
      onError(error) {
        // While the relay is away nothing is wrong; edits are still looked for.
        const message = `shared project: ${errorText(error)}`;
        if (relayCode(error) !== "offline" && message !== made.lastWarning) deps.warn(message);
        made.lastWarning = message;
        again(RETRY_MS);
      },
    });
    const again = (ms: number) => {
      if (disposed || made.timer !== null) return;
      made.timer = setTimeout(poked.poke, ms * pace);
      made.timer.unref();
    };
    const made: Worker = {
      ...{ poke: poked.poke, stop: poked.stop, timer: null, nodes: null, nodesChanged: 0, inbox: true, manifests: new Map() },
      ...{ cloneTried: false, secretsSince: null, packFailedSince: null, refused: null, lastWarning: "" },
    };
    workers.set(shareId, made);
    return made;
  }

  /** Wakes the worker of every project share the relay or this bb knows. */
  function pokeAll(): void {
    if (disposed) return;
    const ids = new Set([...deps.shares().projectShares().map((share) => share.id), ...links.keys()]);
    for (const id of ids) if (deps.shares().project(id) !== undefined || active(id) !== null) worker(id).poke();
  }

  /** One look at a share. Returns when to look again; null: when something happens. */
  async function turn(shareId: string, state: Worker): Promise<number | null> {
    const me = deps.me();
    if (disposed || me === null) return null;
    const share = deps.shares().project(shareId);
    const online = deps.shares().online();
    let link = active(shareId);
    if (share === undefined) {
      // Only a relay that has just been asked can say that a share is over.
      if (link !== null && online !== null) end(link);
      return null;
    }
    // Remembered from another account.
    if (![share.owner, ...share.members].some((user) => user.id === me.id)) return null;
    if (link === null) {
      if (online === null) return null;
      link = await begin(share, me);
      // The owner's other computers do not take part.
      if (link === null) return null;
    }
    const project = await host.get(link.projectId);
    if (project === null) return gone(link, online !== null);

    if (link.role === "owner") {
      if (online !== null && project.name !== share.projectName) await deps.shares().renameProject(shareId, project.name);
    } else if (link.stage === "cloning") {
      if (state.cloneTried && link.error !== null) return null;
      await clone(link, project, share, state);
      return link.error === null ? 0 : null;
    }
    if (project.place === null) return WATCH_MS;
    const target: SetupTarget = { projectId: project.id, hostId: project.place.hostId };
    try {
      await noticeEdit(link, target, me);
      if (online !== null) {
        const peer = { link, share, state, target, relay: online.client, nodeId: online.nodeId, nodes: await nodesOf(state, online.client, shareId) };
        if (state.inbox) {
          state.inbox = false;
          try {
            await readInbox(peer);
          } catch (error) {
            state.inbox = true;
            throw error;
          }
        }
        await receive(peer);
        await send(peer);
        if (link.stage === "secrets") await askForBundle(peer);
        if (link.stage === "setup") await askForFiles(peer);
      }
      if (link.stage === "setup") await followSetup(link, target);
    } catch (error) {
      if (!(error instanceof SetupMissing)) throw error;
      if (Date.now() - bornAt < PLUGIN_GRACE_MS * pace) return RETRY_MS;
      if (link.role === "owner") {
        if (online !== null) await sendNothing({ link, share, state, relay: online.client, nodeId: online.nodeId, nodes: await nodesOf(state, online.client, shareId) }, `${nameOf(me)}'s bb needs the Project Setup plugin to send the secret files.`);
      } else if (link.stage !== "ready") save(link, { error: error.message, note: null });
      return WATCH_MS;
    }
    return link.stage === "secrets" || (link.stage === "setup" && link.error === null) ? JOIN_MS : WATCH_MS;
  }

  /* ── joining ── */

  /** This bb's record for a share it has just seen: the owner made theirs when sharing. */
  async function begin(share: RelayShare, me: LinkPerson): Promise<Link | null> {
    const before = links.get(share.id);
    const role = share.owner.id === me.id ? "owner" : "member";
    if (role === "owner" && before === undefined) return null;
    const remote = share.gitRemoteUrl ?? "";
    deps.shares().forgetDismissed(share.id);
    if (role === "owner") {
      const link = fresh(share.id, before!.projectId, remote, "owner");
      save(link);
      return link;
    }
    const project = await findProject(share, remote);
    const link = fresh(share.id, project?.id ?? (await host.createEmpty(share.projectName)).id, remote, "member");
    link.stage = project !== null && project.gitRemoteUrl !== null ? "secrets" : "cloning";
    save(link);
    // Its threads need only the project, not the clone.
    deps.shares().poke();
    return link;
  }

  /** The project this bb already has for a repository, unless another share uses it. */
  async function findProject(share: RelayShare, remote: string): Promise<LocalProject | null> {
    const key = remoteKey(remote);
    const free = (await host.list()).filter((project) => project.place !== null && byProject(project.id) === null);
    // One left by an earlier share of the same repository, also when its clone never succeeded.
    const earlier = [...links.values()].filter((link) => link.shareId === share.id || remoteKey(link.remote) === key);
    return (
      free.find((project) => project.gitRemoteUrl !== null && remoteKey(project.gitRemoteUrl) === key) ??
      free.find((project) => project.gitRemoteUrl === null && earlier.some((link) => link.role === "member" && link.projectId === project.id)) ??
      null
    );
  }

  async function clone(link: Link, project: LocalProject, share: RelayShare, state: Worker): Promise<void> {
    if (link.error !== null) save(link, { error: null });
    state.cloneTried = true;
    try {
      await host.clone(project, share.gitRemoteUrl ?? "");
    } catch (error) {
      if (!(error instanceof CloneFailed)) throw error;
      save(link, { error: `Could not clone the repository: ${error.message}` });
      return;
    }
    save(link, { stage: "secrets" });
  }

  async function followSetup(link: Link, target: SetupTarget): Promise<void> {
    const now = await setup.status(target);
    // A restart of bb takes the setup agent down with it. That is not setup's failure, so it starts over, once per restart.
    const cutOff = link.setupStarted && link.setupRun !== run && (link.error === null || bornAt - link.setupFailedAt < CUT_OFF_MS);
    if (now.status === "failed" && cutOff) {
      await setup.setUp(target);
      return save(link, { setupRun: run, error: null });
    }
    if (now.status === "ready" || (link.setupStarted && now.status === "setup changed")) {
      return save(link, { stage: "ready", error: null, note: null, request: null });
    }
    const running = now.status === "setting up" || now.status === "needs you";
    if (!link.setupStarted && !running) {
      await setup.setUp(target);
      return save(link, { setupStarted: true, setupRun: run, error: null });
    }
    if (now.status === "failed") {
      const error = `Setup failed: ${now.failure ?? "see Project Setup"}`;
      return save(link, { setupStarted: true, error, setupFailedAt: link.error === error ? link.setupFailedAt : Date.now() });
    }
    if (now.status === "not set up") return save(link, { setupStarted: false });
    const open = now.steps.filter((step) => step.state === "open");
    const mine = open.filter((step) => step.kind === "person");
    // A missing file is asked for by `askForFiles`, which also says when it cannot be had.
    const note =
      mine.length > 0 ? `Needs you: ${mine.map((step) => step.title).join(", ")}. Open Project Setup.` : open.length > 0 ? link.note : null;
    save(link, { setupStarted: true, error: null, note });
  }

  /* ── keeping secret files the same ──
   *
   * Every bb that has the files polls their hash. A hash other than the one it
   * last wrote or sent is an edit made there: a new version, later than the one
   * it replaces, that goes to every other node. A bb takes a version that is
   * newer than its own, writes it, and remembers the hash its files then have,
   * so writing them does not look like an edit. The whole set travels, never a
   * single file; nothing is ever deleted.
   */

  interface Peer {
    link: Link;
    share: RelayShare;
    state: Worker;
    relay: RelayConnection;
    nodeId: string;
    /** The nodes as they were when the turn began: `state.nodes` is dropped by a push at any time. */
    nodes: RelayNode[];
  }
  type Placed = Peer & { target: SetupTarget };

  function forgetNodes(state: Worker): void {
    state.nodes = null;
    state.nodesChanged += 1;
  }

  async function nodesOf(state: Worker, relay: RelayConnection, shareId: string): Promise<RelayNode[]> {
    if (state.nodes !== null) return state.nodes;
    const asked = state.nodesChanged;
    const { nodes } = await relay.request("share.nodes", { shareId });
    if (state.nodesChanged === asked) state.nodes = nodes;
    return nodes;
  }

  const others = ({ nodes, nodeId }: Peer) => nodes.filter((node) => node.id !== nodeId);
  const tag = (node: RelayNode, what: string) => `${node.publicKey} ${what}`;

  async function noticeEdit(link: Link, target: SetupTarget, me: LinkPerson): Promise<void> {
    if (link.version === null) return;
    if ((await setup.hash(target)) === link.localHash) return;
    const { bundle, hash } = await setup.pack(target);
    const files = bundlePaths(bundle).length;
    // The list or the files are gone, e.g. on an old branch. That is no news for the others.
    if (files === 0) return save(link, { localHash: hash });
    const node = deps.shares().online()?.nodeId ?? me.id;
    save(link, { version: { at: Math.max(Date.now(), link.version.at + 1), node, files }, localHash: hash });
  }

  const sourceOf = ({ relay, share }: Peer, from: string) => ({ relay, shareId: share.id, from, privateKey: deps.privateKey() });

  /** Reads what other nodes have put for this one: versions of the files, answers, and questions. */
  async function readInbox(peer: Placed): Promise<void> {
    const { link, share, state, relay, target, nodeId } = peer;
    const { blobs } = await relay.request("blob.list", { shareId: share.id });
    const names = new Set(blobs.map((blob) => blob.name));
    const nodes = others(peer);
    const ask = async <T>(read: Promise<T | null>, what: string) => {
      try {
        return await read;
      } catch (error) {
        if (relayCode(error) !== null) throw error;
        // Sealed for a key this bb no longer has, or damaged. Waiting for it to be sent again is all one can do.
        deps.warn(`ignored ${what}: ${errorText(error)}`);
        return null;
      }
    };
    state.manifests.clear();
    for (const { id: from, userId } of nodes) {
      const source = sourceOf(peer, from);
      if (names.has(manifestName("secrets", from))) {
        const manifest = await ask(getManifest(source, "secrets"), "unreadable secret files");
        // Only the owner's word counts for there being nothing to send.
        if (manifest !== null && (manifest.version !== null || userId === share.owner.id)) state.manifests.set(from, manifest);
      }
      if (link.request !== null && userId === share.owner.id && names.has(manifestName("files", from))) {
        const manifest = await ask(getManifest(source, "files"), "an unreadable answer");
        if (manifest !== null && manifest.request === link.request.id && !link.request.done) await takeFiles(peer, from, manifest);
      }
      if (names.has(requestName(from))) {
        const request = await ask(getRequest(source), "an unreadable request");
        if (request === null || link.answered[from] === request.id) continue;
        const node = nodes.find((entry) => entry.id === from)!;
        if (request.bundle) delete link.sent[from];
        if (request.paths.length > 0 && link.role === "owner") {
          // The setup plugin packs only untracked files inside the project folder.
          let bundle: Uint8Array | null = null;
          try {
            ({ bundle } = await setup.pack(target, request.paths));
          } catch (error) {
            if (error instanceof SetupMissing) throw error;
            deps.warn(`could not pack files a member asked for: ${errorText(error)}`);
          }
          const found = new Set(bundle === null ? [] : bundlePaths(bundle));
          const refused = request.paths.filter((path) => !found.has(path));
          await putBundle({ relay, shareId: share.id, to: node, from: nodeId }, "files", bundle, { request: request.id, refused });
        }
        save(link, { answered: { ...link.answered, [from]: request.id } });
      }
    }
  }

  /** Writes the newest version if this bb does not have it. */
  async function receive(peer: Placed): Promise<void> {
    const { link, state, target } = peer;
    const offers = [...state.manifests].flatMap(([from, manifest]) =>
      manifest.version !== null && manifest.files > 0 && isNewer(manifest.version, link.version) ? [{ from, manifest, version: manifest.version }] : [],
    );
    offers.sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1));
    const newest = offers[0];
    if (newest === undefined) {
      const nothing = [...state.manifests.values()].find((manifest) => manifest.version === null);
      if (link.stage === "secrets" && nothing !== undefined) {
        save(link, { stage: "setup", error: null, note: null, noSecrets: nothing.reason });
      }
      return;
    }
    const key = versionKey(newest.version);
    if (state.refused?.version === key && Date.now() < state.refused.until) return;
    const bundle = await getBundle(sourceOf(peer, newest.from), "secrets", newest.manifest);
    if (bundle === null) {
      // Being replaced by its sender; the next manifest announces itself.
      state.manifests.delete(newest.from);
      return;
    }
    try {
      await setup.unpack(target, bundle);
    } catch (error) {
      if (error instanceof SetupMissing) throw error;
      const why = `Could not write the secret files: ${errorText(error)}`;
      state.refused = { version: key, until: Date.now() + REFUSED_MS * pace, why };
      save(link, link.stage === "secrets" ? { error: why } : { note: why });
      return;
    }
    if (state.refused !== null && link.note === state.refused.why) link.note = null;
    state.refused = null;
    const localHash = await setup.hash(target);
    // Whoever made this version sends it to the others too.
    const sent = Object.fromEntries(others(peer).map((node) => [node.id, tag(node, key)]));
    save(link, {
      ...{ version: newest.version, localHash, sent, noSecrets: null },
      ...(link.stage === "secrets" ? { error: null, note: null } : {}),
      stage: link.stage === "secrets" ? "setup" : link.stage,
    });
  }

  /** Sends this bb's version to every node that has not been sent it. */
  async function send(peer: Placed): Promise<void> {
    const { link, share, state, relay, target, nodeId } = peer;
    const nodes = others(peer);
    for (const id of Object.keys(link.sent)) if (!nodes.some((node) => node.id === id)) delete link.sent[id];
    if (link.version === null) {
      // The first version is the owner's. A member's own files never replace the owner's by accident.
      if (link.role !== "owner" || nodes.length === 0) return;
      let packed;
      try {
        packed = await setup.pack(target);
      } catch (error) {
        if (error instanceof SetupMissing) throw error;
        // The machine may only be starting. Members do not wait for files that cannot be packed.
        state.packFailedSince ??= Date.now();
        if (Date.now() - state.packFailedSince < REFUSED_MS * pace) throw error;
        return sendNothing(peer, `The secret files could not be packed: ${errorText(error)}`);
      }
      state.packFailedSince = null;
      const { bundle, hash } = packed;
      const files = bundlePaths(bundle).length;
      if (files === 0) return sendNothing(peer, "No secret files are listed in setup/secrets.txt, so none were sent.");
      save(link, { version: { at: Date.now(), node: nodeId, files }, localHash: hash, note: null });
    }
    const version = link.version!;
    const key = versionKey(version);
    const missing = nodes.filter((node) => link.sent[node.id] !== tag(node, key));
    if (missing.length === 0) return;
    const { bundle, hash } = await setup.pack(target);
    // Edited since `noticeEdit`: the next turn makes it a version of its own.
    if (hash !== link.localHash || bundlePaths(bundle).length === 0) return;
    for (const node of missing) {
      await putBundle({ relay, shareId: share.id, to: node, from: nodeId }, "secrets", bundle, { version });
      save(link, { sent: { ...link.sent, [node.id]: tag(node, key) }, note: link.role === "owner" ? null : link.note });
    }
  }

  /** Tells members not to wait for files. Any version replaces this. */
  async function sendNothing(peer: Peer, reason: string): Promise<void> {
    const { link, share, relay, nodeId } = peer;
    if (link.version !== null) return;
    save(link, { note: reason });
    for (const node of others(peer)) {
      if (link.sent[node.id] === tag(node, reason)) continue;
      await putBundle({ relay, shareId: share.id, to: node, from: nodeId }, "secrets", null, { reason });
      save(link, { sent: { ...link.sent, [node.id]: tag(node, reason) } });
    }
  }

  /* ── asking for files ── */

  /** The files normally come unasked. They are asked for when they do not, e.g. because the relay dropped them. */
  async function askForBundle(peer: Placed): Promise<void> {
    const { link, share, state, relay, nodeId } = peer;
    if (link.error === null) save(link, { note: `Waiting for ${nameOf(share.owner)}'s bb to send the secret files.` });
    state.secretsSince ??= Date.now();
    if (Date.now() - state.secretsSince < ASK_BUNDLE_MS * pace) return;
    state.secretsSince = Date.now() + ASK_AGAIN_MS * pace;
    const id = randomUUID();
    for (const node of others(peer)) await putRequest({ relay, shareId: share.id, to: node, from: nodeId }, { id, bundle: true, paths: [] });
  }

  /** Asks the owner's bb for the files the setup agent reported missing. */
  async function askForFiles(peer: Placed): Promise<void> {
    const { link, share, relay, nodeId, target } = peer;
    const paths = (await setup.missing(target)).sort();
    if (paths.length === 0) {
      if (link.request !== null) save(link, { request: null, note: null });
      return;
    }
    const open = link.request;
    if (open !== null && same(open.paths, paths) && Date.now() - open.at < ASK_AGAIN_MS * pace) return;
    const request = { id: randomUUID(), paths, at: Date.now(), done: false };
    // Saved first: an answer to a question this bb has forgotten is not taken.
    save(link, { request, note: `Asked ${nameOf(share.owner)}'s bb for ${paths.join(", ")}.` });
    for (const node of others(peer)) {
      if (node.userId === share.owner.id) await putRequest({ relay, shareId: share.id, to: node, from: nodeId }, { id: request.id, bundle: false, paths });
    }
  }

  async function takeFiles(peer: Placed, from: string, manifest: Manifest): Promise<void> {
    const { link, share, target } = peer;
    const refused =
      manifest.refused.length > 0
        ? `${nameOf(share.owner)}'s bb has no untracked file ${manifest.refused.join(", ")} to send. Put it in the project folder yourself.`
        : null;
    if (manifest.files > 0) {
      const bundle = await getBundle(sourceOf(peer, from), "files", manifest);
      if (bundle === null) return;
      const asked = new Set(link.request?.paths);
      if (!bundlePaths(bundle).every((path) => asked.has(path))) return deps.warn("ignored files that were not asked for");
      // This also closes the agent's steps for these files and tells it to go on.
      await setup.unpack(target, bundle);
      // They may be among the listed files; that does not make them an edit.
      if (link.version !== null) link.localHash = await setup.hash(target);
    }
    if (link.request === null) return;
    save(link, { request: { ...link.request, done: true }, note: refused, noSecrets: manifest.files > 0 ? null : link.noSecrets });
  }

  /* ── endings ── */

  function end(link: Link): void {
    save(link, { ended: true, error: null, note: null, request: null, sent: {}, answered: {} });
    drop(link.shareId);
  }
  function drop(shareId: string): void {
    const state = workers.get(shareId);
    workers.delete(shareId);
    state?.stop();
    if (state?.timer != null) clearTimeout(state.timer);
  }

  /** The person deleted the project from this bb. A member leaves by that; the owner ends the share. */
  async function gone(link: Link, online: boolean): Promise<number | null> {
    if (!online) return null;
    await deps.shares().leaveProject(link.shareId);
    links.delete(link.shareId);
    store.removeProjectLink(link.shareId);
    drop(link.shareId);
    announce();
    return null;
  }

  /* ── what the UI sees ── */

  function stateOf(link: Link): ProjectLinkState | null {
    const share = deps.shares().project(link.shareId);
    const me = deps.me();
    if (link.ended || share === undefined || me === null) return null;
    const people = [share.owner, ...share.members].map(person);
    if (!people.some((entry) => entry.id === me.id)) return null;
    const canManage = share.owner.id === me.id;
    return {
      projectId: link.projectId,
      shareId: link.shareId,
      owner: person(share.owner),
      people,
      pending: canManage ? share.pending.map(person) : [],
      canManage,
      join: link.error === null ? link.stage : "failed",
      joinError: link.error,
      joinNote: link.note ?? link.noSecrets,
    };
  }
  const linked = () => [...links.values()].map(stateOf).filter((state) => state !== null);
  const stateOfProject = (projectId: string) => {
    const link = byProject(projectId);
    return link === null ? null : stateOf(link);
  };

  const side: ProjectSide = {
    async threads(shareId) {
      const link = active(shareId);
      if (link === null || (await host.get(link.projectId)) === null) return null;
      return host.threads(link.projectId);
    },
    projectOf: (shareId) => active(shareId)?.projectId ?? null,
    sharedName(projectId) {
      const link = byProject(projectId);
      return link === null ? null : (deps.shares().project(link.shareId)?.projectName ?? null);
    },
    relayChanged(resynced) {
      for (const state of workers.values()) {
        forgetNodes(state);
        if (!resynced) continue;
        state.inbox = true;
        state.cloneTried = false;
      }
      announce();
      pokeAll();
    },
  };

  let offs: (() => void)[] = [];
  return {
    side,
    linked,

    /** Follows a new connection's pushes. `Shares` reports the ones about shares and channels. */
    attach(client: RelayConnection | null): void {
      for (const off of offs) off();
      offs = [];
      if (client === null) return;
      offs = [
        client.on("blob.available", ({ shareId, name }) => {
          const state = worker(shareId);
          state.inbox = true;
          // Parts of a large bundle are arriving: no reason to ask for it.
          if (name.startsWith("secrets/")) state.secretsSince = Date.now();
          state.poke();
        }),
        // A node that was not known, or that came back with another key.
        client.on("presence", ({ online }) => {
          if (!online) return;
          for (const state of workers.values()) {
            forgetNodes(state);
            state.poke();
          }
        }),
      ];
    },

    /** A project was changed or deleted here, or got or lost a thread. */
    localProjectChanged(projectId: string): void {
      const link = byProject(projectId);
      if (link === null) return;
      deps.shares().poke();
      worker(link.shareId).poke();
    },

    async share(projectId: string, login: string): Promise<ProjectLinkState> {
      await deps.shares().inviteToProject(login, async () => {
        const project = await host.get(projectId);
        if (project === null) throw new LinkError("This project does not exist any more.", "not_found");
        const state = stateOfProject(projectId);
        if (state !== null && !state.canManage) throw new LinkError(`Only ${nameOf(state.owner)} can add people to this project.`, "forbidden");
        const remote = project.gitRemoteUrl;
        if (remote === null) throw new LinkError("This project has no git remote. Push it to one first, so other people can clone it.", "invalid");
        let made: Link | null = null;
        return {
          shareId: state?.shareId ?? null,
          async open(relay) {
            const gitRemoteUrl = publicRemote(remote);
            const shareId = await deps.shares().createProjectShare(relay, { name: project.name, gitRemoteUrl });
            made = fresh(shareId, projectId, gitRemoteUrl, "owner");
            save(made);
            return shareId;
          },
          undo: () => made !== null && end(made),
        };
      });
      const state = stateOfProject(projectId);
      if (state === null) throw new LinkError("The connection to the relay was lost. Try again in a moment.");
      return state;
    },

    /** The owner removes anyone; a member can only remove themselves, which is leaving. */
    async removePerson(projectId: string, userId: string): Promise<ProjectLinkState | null> {
      const state = stateOfProject(projectId);
      if (state === null) return null;
      const me = deps.me();
      if (state.canManage) {
        if (userId === me?.id) throw new LinkError("This is your project, so you cannot be removed.", "invalid");
        await deps.shares().removeFromProject(state.shareId, userId);
      } else {
        if (userId !== me?.id) throw new LinkError(`Only ${nameOf(state.owner)} can remove people.`, "forbidden");
        await deps.shares().leaveProject(state.shareId);
      }
      const link = active(state.shareId);
      if (link !== null && deps.shares().project(state.shareId) === undefined) end(link);
      return stateOfProject(projectId);
    },

    /** Tries a failed join again now. */
    retry(projectId: string): ProjectLinkState {
      const link = byProject(projectId);
      const state = link === null ? null : stateOf(link);
      if (link === null || state === null) throw new LinkError("This project is not shared.", "not_found");
      const known = worker(link.shareId);
      Object.assign(known, { cloneTried: false, refused: null, inbox: true });
      if (link.stage === "setup") save(link, { setupStarted: false, error: null });
      known.poke();
      return state;
    },

    dispose(): void {
      disposed = true;
      for (const off of offs) off();
      for (const id of [...workers.keys()]) drop(id);
    },
  };
}

function fresh(shareId: string, projectId: string, remote: string, role: Link["role"]): Link {
  return {
    ...{ shareId, projectId, remote, role, stage: role === "owner" ? "none" : "cloning" },
    ...{ error: null, note: null, noSecrets: null, setupStarted: false, setupRun: null, setupFailedAt: 0, version: null, localHash: null, sent: {}, request: null, answered: {}, ended: false },
  };
}
