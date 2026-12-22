/**
 * Project sharing between control planes over the real relay. bb and the setup
 * plugin are faked: a project's folder is a map of files. Run by `npm test` in relay/.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { startTestRelay, until as untilIn, type TestRelay } from "../../../relay/test/helpers.ts";
import { fakeLinks } from "../../test/control-fakes.ts";
import { generateKeyPair, type NodeKeyPair } from "../protocol/crypto.ts";
import type { LinkPerson } from "../rpc-contract.ts";
import { MIGRATIONS } from "../state/migrations.ts";
import { bundlePaths, isNewer, PART_BYTES } from "./project-bundle.ts";
import { CloneFailed, cloneCommand, type LocalProject, type ProjectHost } from "./project-host.ts";
import { createProjects, type Projects } from "./projects.ts";
import { gitError, publicRemote, remoteKey } from "./project-remote.ts";
import { SetupMissing, type SetupPlugin, type SetupStatus } from "./setup-plugin.ts";
import { createShareStore } from "./share-store.ts";
import { createShares, type Shares } from "./shares.ts";

const REMOTE = "git@github.com:acme/shop.git";
const until = (check: () => boolean, what: string) => untilIn(check, what, 8_000);
/** Longer than several rounds of everything that polls. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 250));

type Files = Record<string, string>;
function bundleOf(files: Files): { bundle: Uint8Array; hash: string } {
  const paths = Object.keys(files).sort();
  const contents = paths.map((path) => Buffer.from(files[path]!));
  const header = Buffer.from(JSON.stringify({ version: 1, files: paths.map((path, n) => ({ path, size: contents[n]!.length, mode: 0o600 })) }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const bundle = Buffer.concat([Buffer.from("BBSECRETS1\n"), length, header, ...contents]);
  return { bundle, hash: createHash("sha256").update(bundle).digest("hex") };
}
function unbundle(bundle: Uint8Array): Files {
  const bytes = Buffer.from(bundle);
  const end = 15 + bytes.readUInt32BE(11);
  const { files } = JSON.parse(bytes.subarray(15, end).toString()) as { files: { path: string; size: number }[] };
  let offset = end;
  return Object.fromEntries(files.map(({ path, size }) => [path, bytes.subarray(offset, (offset += size)).toString()]));
}

/** What survives a restart of a bb: its database, projects, files and setup plugin. */
function disk(keys: NodeKeyPair = generateKeyPair()) {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return {
    db,
    keys,
    plane: fakeLinks(),
    projects: new Map<string, LocalProject>(),
    threads: new Map<string, { projectId: string; title: string; archived?: boolean; mirror?: boolean }>(),
    files: {} as Files,
    listed: new Set<string>(),
    setup: { status: "not set up" as SetupStatus["status"], missing: [] as string[], steps: [] as SetupStatus["steps"], started: 0, installed: true },
    clone: async (_remote: string): Promise<void> => {},
    unpacks: 0,
  };
}
type Disk = ReturnType<typeof disk>;

function plugins(on: Disk): { host: ProjectHost; setup: SetupPlugin } {
  const listed = () => Object.fromEntries(Object.entries(on.files).filter(([path]) => on.listed.has(path)));
  const need = () => {
    if (!on.setup.installed) throw new SetupMissing();
  };
  return {
    host: {
      list: async () => [...on.projects.values()],
      get: async (id) => on.projects.get(id) ?? null,
      threads: async (id) =>
        [...on.threads].filter(([, t]) => t.projectId === id && !t.archived && !t.mirror).map(([threadId, { title }]) => ({ threadId, title })),
      async createEmpty(name) {
        const project = { id: `p${on.projects.size + 1}`, name, gitRemoteUrl: null, place: { hostId: "h", path: `/x/${name}` } };
        on.projects.set(project.id, project);
        return project;
      },
      async clone(project, remote) {
        await on.clone(remote);
        on.projects.set(project.id, { ...project, gitRemoteUrl: remote });
      },
    },
    setup: {
      async setUp() {
        need();
        on.setup.started += 1;
        on.setup.status = "setting up";
      },
      async status() {
        need();
        const { status, steps } = on.setup;
        return { hostId: "h", status, prepared: true, note: null, failure: status === "failed" ? "verify.sh exited with 1" : null, steps };
      },
      async hash() {
        need();
        return bundleOf(listed()).hash;
      },
      async pack(_target, paths) {
        need();
        return bundleOf(paths === undefined ? listed() : Object.fromEntries(paths.flatMap((path) => (path in on.files ? [[path, on.files[path]!]] : []))));
      },
      async unpack(_target, bundle) {
        need();
        const files = unbundle(bundle);
        on.unpacks += 1;
        Object.assign(on.files, files);
        on.setup.missing = on.setup.missing.filter((path) => !(path in files));
      },
      missing: async () => on.setup.missing,
    },
  };
}

async function start(t: TestContext, relay: TestRelay, login: string, on: Disk, nodeId = `node-${login}-1`, pace = 0.002) {
  // The relay ties a key to a node; a restarted bb says hello with the same one.
  const { token, user } = await relay.signIn(login);
  const { RelayClient } = await import("../relay-client.ts");
  const client = new RelayClient({
    url: relay.relay.url, token, nodeId, nodeName: login, publicKey: on.keys.publicKey, minBackoffMs: 20, maxBackoffMs: 50,
  });
  const puts: string[] = [];
  const request = client.request.bind(client) as (type: string, params?: any) => Promise<unknown>;
  client.request = ((type: string, params?: any) => {
    if (type === "blob.put") puts.push(params.name);
    return request(type, params);
  }) as never;
  const store = createShareStore(on.db as never);
  const warnings: string[] = [];
  const joins: string[] = [];
  const me = user as LinkPerson;
  const projects: Projects = createProjects({
    shares: () => shares,
    store,
    ...plugins(on),
    me: () => me,
    privateKey: () => on.keys.privateKey,
    publish() {
      const join = projects.linked()[0]?.join;
      if (join !== undefined && join !== joins.at(-1)) joins.push(join);
    },
    info() {},
    warn: (message) => void warnings.push(message),
    pace,
  });
  const shares: Shares = createShares({
    links: on.plane.links,
    store,
    tidySections: async () => {},
    sections: () => [],
    async localThread(threadId) {
      const thread = on.threads.get(threadId);
      if (thread !== undefined) return { title: thread.title, projectId: thread.projectId, ordinary: thread.mirror !== true };
      const mirror = on.plane.mirrors.get(threadId) as { projectId?: string } | undefined;
      return mirror === undefined ? null : { title: "", projectId: mirror.projectId ?? "proj_personal", ordinary: false };
    },
    projectName: async (id) => on.projects.get(id)?.name ?? "?",
    sectionFor: async () => "section",
    projects: projects.side,
    setNodes() {},
    me: () => me,
    publish() {},
    warn: (message) => void warnings.push(message),
  });
  shares.attach(client, { nodeId });
  projects.attach(client);
  client.connect();
  await client.whenOnline();
  await until(() => shares.online() !== null, `${login} is in sync`);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    projects.dispose();
    shares.dispose();
    await client.close();
  };
  t.after(stop);
  return {
    ...{ on, shares, projects, client, puts, warnings, joins, stop, nodeId },
    state: () => projects.linked()[0],
    mirrors: () => [...on.plane.mirrors.values()] as { channelId: string; title: string; ended: boolean; projectId?: string }[],
    changed: () => projects.localProjectChanged("p1"),
  };
}

function shop(): Disk {
  const on = disk();
  on.projects.set("p1", { id: "p1", name: "shop", gitRemoteUrl: REMOTE, place: { hostId: "h", path: "/shop" } });
  on.threads.set("t1", { projectId: "p1", title: "One" });
  on.threads.set("t2", { projectId: "p1", title: "Two" });
  on.threads.set("old", { projectId: "p1", title: "Old", archived: true });
  on.threads.set("elsewhere", { projectId: "p2", title: "No" });
  on.files = { ".env": "KEY=fake-1", "extra.pem": "fake-pem" };
  on.listed = new Set([".env"]);
  return on;
}

async function joined(t: TestContext, benDisk = disk()) {
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", shop());
  const ben = await start(t, relay, "ben", benDisk);
  await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => benDisk.setup.status === "setting up", "setup runs");
  return { relay, ana, ben };
}

test("one click: threads, clone, secret files and setup, in that order", async (t) => {
  const on = disk();
  let cloned = () => {};
  on.clone = (remote) => {
    assert.equal(remote, REMOTE);
    return new Promise((resolve) => (cloned = resolve));
  };
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", shop());
  const ben = await start(t, relay, "ben", on);
  const shared = await ana.projects.share("p1", "@Ben");
  assert.deepEqual([shared.join, shared.canManage, shared.pending.map((user) => user.login)], ["none", true, ["ben"]]);
  await until(() => ben.shares.invites().length === 1, "the invite");
  assert.equal(ben.shares.invites()[0]!.kind, "project");
  await ben.shares.accept(shared.shareId);

  // The clone hangs, and the threads are there all the same.
  await until(() => ben.mirrors().length === 2, "both threads are mirrored");
  assert.equal(ben.state()?.join, "cloning");
  assert.deepEqual(ben.mirrors().map((mirror) => [mirror.title, mirror.projectId]), [["One", "p1"], ["Two", "p1"]]);
  await quiet();
  cloned();
  await until(() => on.setup.status === "setting up", "setup runs");
  assert.deepEqual(on.files, { ".env": "KEY=fake-1" });
  on.setup.steps = [{ kind: "person", title: "Sign in to npm", state: "open" }];
  on.setup.status = "needs you";
  await until(() => /Sign in to npm/.test(ben.state()?.joinNote ?? ""), "needs you is a note");
  assert.equal(ben.state()?.join, "setup");
  on.setup.status = "ready";
  await until(() => ben.state()?.join === "ready", "ben is ready");
  assert.deepEqual(ben.joins, ["cloning", "secrets", "setup", "ready"]);
  assert.equal(ben.state()?.joinNote, null);
  assert.equal(on.setup.started, 1);
  assert.deepEqual([...ana.warnings, ...ben.warnings], []);
});

test("new, archived, restored, renamed and deleted threads follow, in both directions", async (t) => {
  const { ana, ben } = await joined(t);
  ana.on.threads.set("t3", { projectId: "p1", title: "Three" });
  ana.changed();
  await until(() => ben.mirrors().some((mirror) => mirror.title === "Three"), "ana's new thread");
  ben.on.threads.set("b1", { projectId: "p1", title: "Ben's" });
  ben.on.threads.set("copy", { projectId: "p1", title: "a copy", mirror: true });
  ben.changed();
  await until(() => ana.mirrors().length === 1, "ben's thread at ana's");
  assert.deepEqual([ana.mirrors()[0]!.title, ana.mirrors()[0]!.projectId], ["Ben's", "p1"]);

  ana.on.threads.get("t1")!.archived = true;
  ana.on.threads.delete("t2");
  ana.changed();
  const ended = (title: string) => ben.mirrors().find((mirror) => mirror.title === title)!.ended;
  await until(() => ended("One") && ended("Two"), "their channels close");
  assert.equal(ana.on.plane.hosting.has("t1"), false);
  ana.on.threads.get("t1")!.archived = false;
  ana.on.threads.get("t3")!.title = "Third";
  ana.changed();
  await until(() => !ended("One"), "the restored thread goes on in the same copy");
  assert.equal(ben.mirrors().length, 3);
  const { channels } = await ben.client.request("channel.list");
  assert.deepEqual(channels.map((channel) => channel.title).sort(), ["Ben's", "One", "Third"]);
});

test("an edit goes to everyone once and comes back to nobody", async (t) => {
  const { relay, ana, ben } = await joined(t);
  const cat = await start(t, relay, "cat", disk());
  await ana.projects.share("p1", "cat");
  await until(() => cat.shares.invites().length === 1, "cat's invite");
  await cat.shares.accept(cat.shares.invites()[0]!.shareId);
  await until(() => cat.on.files[".env"] === "KEY=fake-1", "cat has the file");
  await quiet();
  for (const person of [ana, ben, cat]) {
    person.on.listed.add(".env");
    person.puts.length = 0;
  }
  await quiet();
  const count = () => [ana, ben, cat].flatMap((person) => person.puts).filter((name) => name.endsWith("manifest"));
  // The list arriving with setup/ is not an edit of a file, but the hash cannot tell; it settles all the same.
  const settled = count().length;
  await quiet();
  assert.equal(count().length, settled);

  for (const person of [ana, ben, cat]) Object.assign(person, { before: person.on.unpacks });
  for (const person of [ana, ben, cat]) person.puts.length = 0;
  ben.on.files[".env"] = "KEY=fake-2";
  await until(() => ana.on.files[".env"] === "KEY=fake-2" && cat.on.files[".env"] === "KEY=fake-2", "both have ben's edit");
  await quiet();
  assert.deepEqual(count(), [`secrets/${ben.nodeId}/manifest`, `secrets/${ben.nodeId}/manifest`]);
  ana.on.files[".env"] = "KEY=fake-3";
  await until(() => ben.on.files[".env"] === "KEY=fake-3" && cat.on.files[".env"] === "KEY=fake-3", "both have ana's edit");
  await quiet();
  assert.equal(count().length, 4);
});

test("edits made at the same time: the later one wins everywhere", async (t) => {
  const { relay, ana, ben } = await joined(t);
  await quiet();
  ben.on.listed.add(".env");
  await quiet();
  await relay.restart(async () => {
    ana.on.files[".env"] = "KEY=from-ana";
    await quiet();
    ben.on.files[".env"] = "KEY=from-ben";
    await quiet();
  });
  await until(() => ana.on.files[".env"] === "KEY=from-ben", "ana takes the later edit");
  await quiet();
  assert.equal(ben.on.files[".env"], "KEY=from-ben");
});

test("the relay's database holds no plaintext, and a large bundle travels in parts", async (t) => {
  const on = shop();
  const secret = "fake-secret-".repeat(Math.ceil((2.5 * PART_BYTES) / 12));
  on.files[".env"] = secret;
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", on);
  const ben = await start(t, relay, "ben", disk(), "node-ben-1", 0.05);
  await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => ben.on.files[".env"] === secret, "the file arrives whole");
  assert.deepEqual(ana.puts, [0, 1, 2, "manifest"].map((part) => `secrets/${ana.nodeId}/${part}`));
  const { readFileSync, existsSync } = await import("node:fs");
  for (const file of ["", "-wal"].map((end) => relay.options.dbPath + end).filter(existsSync)) {
    const bytes = readFileSync(file);
    for (const text of ["fake-secret-", Buffer.from("fake-secret-").toString("base64"), ".env"]) assert.equal(bytes.includes(text), false, text);
  }
});

test("the owner has no setup plugin: the member goes on, and gets the files once she has it", async (t) => {
  const relay = await startTestRelay(t);
  const on = shop();
  on.setup.installed = false;
  const ana = await start(t, relay, "ana", on);
  const ben = await start(t, relay, "ben", disk());
  await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => ben.on.setup.status === "setting up", "setup runs without files");
  assert.match(ben.state()?.joinNote ?? "", /needs the Project Setup plugin/);
  on.setup.installed = true;
  await until(() => ben.on.files[".env"] === "KEY=fake-1", "the files follow");
});

test("nothing listed: the member goes on and is told", async (t) => {
  const relay = await startTestRelay(t);
  const on = shop();
  on.listed.clear();
  const ana = await start(t, relay, "ana", on);
  const ben = await start(t, relay, "ben", disk());
  await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => ben.on.setup.status === "setting up", "setup runs without files");
  assert.match(ben.state()?.joinNote ?? "", /No secret files are listed/);
  assert.equal(ben.state()?.joinError, null);
  // Ben's agent lists a file: his own stand-in must not replace ana's.
  Object.assign(ben.on.files, { ".env": "KEY=stand-in" });
  ben.on.listed.add(".env");
  await quiet();
  assert.equal(ana.on.files[".env"], "KEY=fake-1");
  ana.on.listed.add(".env");
  await until(() => ben.on.files[".env"] === "KEY=fake-1", "ana's arrives once she has the list");
  assert.equal(ben.state()?.joinNote, null);
});

test("no setup plugin at the member's: failed with what to do, and it goes on once installed", async (t) => {
  const on = disk();
  on.setup.installed = false;
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", shop());
  const ben = await start(t, relay, "ben", on);
  await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => ben.state()?.join === "failed", "it fails");
  assert.equal(ben.state()?.joinError, "Install the Project Setup plugin");
  assert.equal(ben.mirrors().length, 2);
  on.setup.installed = true;
  await until(() => on.setup.status === "setting up", "it goes on");
  assert.equal(ben.state()?.join, "setup");
});

test("a file setup misses is asked for and delivered; one the owner lacks is named", async (t) => {
  const { ana, ben } = await joined(t);
  ben.on.setup.status = "needs you";
  ben.on.setup.missing = ["extra.pem", "nowhere.key"];
  await until(() => ben.on.files["extra.pem"] === "fake-pem", "the file arrives");
  await until(() => /Ana name|ana name/.test(ben.state()?.joinNote ?? "") && /nowhere\.key/.test(ben.state()?.joinNote ?? ""), "the other is named");
  assert.deepEqual(ben.on.setup.missing, ["nowhere.key"]);
  assert.equal(ben.state()?.join, "setup");
  assert.equal(ana.on.unpacks, 0);
  await until(() => ana.puts.some((name) => name.startsWith("files/")), "sent as files");
});

test("a clone that fails says why, keeps the threads, and is tried again after a restart", async (t) => {
  const on = disk();
  on.clone = async () => {
    throw new CloneFailed("fatal: repository '/nope' does not exist");
  };
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", shop());
  const ben = await start(t, relay, "ben", on);
  await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => ben.state()?.join === "failed", "it fails");
  assert.equal(ben.state()?.joinError, "Could not clone the repository: fatal: repository '/nope' does not exist");
  await until(() => ben.mirrors().length === 2, "the threads are there");
  assert.equal(on.setup.started, 0);
  on.clone = async () => {};
  ben.projects.retry("p1");
  await until(() => on.setup.status === "setting up", "the retry works");
  assert.equal(on.projects.size, 1);
});

test("a restart at any step goes on from there", async (t) => {
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", shop());
  const on = disk();
  on.clone = () => new Promise(() => {});
  let ben = await start(t, relay, "ben", on);
  const { shareId } = await ana.projects.share("p1", "ben");
  await until(() => ben.shares.invites().length === 1, "the invite");
  await ben.shares.accept(shareId);
  await until(() => ben.mirrors().length === 2, "cloning");
  await ben.stop();
  on.clone = async () => {};
  ben = await start(t, relay, "ben", on);
  await until(() => on.setup.status === "setting up", "setup runs");
  await ben.stop();
  // The agent died with bb.
  on.setup.status = "failed";
  ben = await start(t, relay, "ben", on);
  await until(() => on.setup.started === 2 && ben.state()?.join === "setup", "setup starts over");
  on.setup.status = "failed";
  await until(() => ben.state()?.join === "failed", "a failure of its own stays");
  assert.match(ben.state()?.joinError ?? "", /^Setup failed: verify.sh exited with 1/);
  await quiet();
  assert.equal(on.setup.started, 2);
  on.setup.status = "setting up";
  await until(() => ben.state()?.join === "setup", "repaired in the setup plugin");
  await ben.stop();
  on.setup.status = "ready";
  ben = await start(t, relay, "ben", on);
  await until(() => ben.state()?.join === "ready", "ready");
  assert.deepEqual([on.projects.size, on.setup.started, on.unpacks, ben.mirrors().length], [1, 2, 1, 2]);
  ana.puts.length = 0;
  await relay.restart();
  await until(() => ana.shares.online() !== null && ben.shares.online() !== null, "both are back");
  await quiet();
  assert.deepEqual([ana.puts.length, on.unpacks, on.setup.started, ben.state()?.join], [0, 1, 2, "ready"]);
});

test("removal ends the copies and channels, keeps the project and files; being added again uses them", async (t) => {
  const { ana, ben } = await joined(t);
  ben.on.setup.status = "ready";
  ben.on.threads.set("b1", { projectId: "p1", title: "Ben's" });
  ben.changed();
  await until(() => ana.mirrors().length === 1 && ben.state()?.join === "ready", "ben's thread is shared");
  const benId = ana.state()!.people.find((user) => user.login === "ben")!.id;
  assert.equal(await ana.projects.removePerson("p1", benId), null);
  await until(() => ben.mirrors().every((mirror) => mirror.ended), "ben's copies end");
  await until(() => ana.mirrors()[0]!.ended && ben.on.plane.hosting.size === 0 && ana.on.plane.hosting.size === 0, "nothing streams");
  await until(() => ben.projects.linked().length === 0, "ben's project is not linked");
  assert.deepEqual([ana.projects.linked().length, ben.on.projects.size, ben.on.files[".env"]], [0, 1, "KEY=fake-1"]);
  assert.equal((await ana.client.request("share.list")).shares.length, 0);

  ana.on.files[".env"] = "KEY=fake-9";
  await ana.projects.share("p1", "ben");
  await until(() => ben.on.files[".env"] === "KEY=fake-9" && ben.state()?.join === "ready", "ben is back without an invite");
  await until(() => ben.mirrors().every((mirror) => !mirror.ended), "the same copies go on");
  assert.deepEqual([ben.on.projects.size, ben.mirrors().length], [1, 2]);
});

test("a project ben already has is used, and a second share joins by itself", async (t) => {
  const on = disk();
  on.projects.set("mine", { id: "mine", name: "my shop", gitRemoteUrl: "https://github.com/Acme/shop", place: { hostId: "h", path: "/mine" } });
  on.clone = async () => assert.fail("nothing to clone");
  const { ana, ben } = await joined(t, on);
  assert.equal(ben.state()?.projectId, "mine");
  assert.deepEqual(ben.joins, ["secrets", "setup"]);
  ana.on.projects.set("p2", { id: "p2", name: "blog", gitRemoteUrl: "/srv/blog.git", place: { hostId: "h", path: "/blog" } });
  on.clone = async () => {};
  await ana.projects.share("p2", "ben");
  await until(() => ben.projects.linked().length === 2, "the second project joined without an invite");
  assert.equal(ben.shares.invites().length, 0);
});

test("a thread of a shared project cannot be shared on its own; one that was moves over", async (t) => {
  const relay = await startTestRelay(t);
  const ana = await start(t, relay, "ana", shop());
  const ben = await start(t, relay, "ben", disk());
  await start(t, relay, "cat", disk());
  await ana.shares.share("t1", "ben");
  await ana.shares.share("t2", "cat");
  await until(() => ben.shares.invites().length === 1, "the thread's invite");
  await ben.shares.accept(ben.shares.invites()[0]!.shareId);
  await until(() => ben.mirrors().length === 1, "ben has the thread");
  await ana.projects.share("p1", "ben");
  await until(() => ben.mirrors().some((mirror) => mirror.projectId === "p1"), "the thread is in the project now");
  await quiet();
  assert.equal(ben.mirrors().length, 1);
  const states = await Promise.all(["t1", "t2"].map((id) => ana.shares.threadState(id)));
  assert.deepEqual([states[0]!.canShare, states[0]!.cannotShareReason], [false, "Already shared with everyone on shop."]);
  assert.equal(states[0]!.state?.canManage, false);
  await assert.rejects(ana.shares.share("t1", "cat"), /Already shared with everyone on shop/);
  assert.equal(states[1]!.state?.shareKind, "thread", "cat is not on the project, so her thread stays hers");
});

test("refusals: no remote, not the owner, unknown person; nothing is left behind", async (t) => {
  const { ana, ben } = await joined(t);
  ana.on.projects.set("p3", { id: "p3", name: "local", gitRemoteUrl: null, place: { hostId: "h", path: "/local" } });
  await assert.rejects(ana.projects.share("p3", "ben"), /no git remote/);
  await assert.rejects(ana.projects.share("p1", "nobody"), /No one with the username/);
  await assert.rejects(ana.projects.share("p1", "ben"), /already on this project/);
  await assert.rejects(ben.projects.share("p1", "cat"), /Only ana name can add people/);
  await assert.rejects(ben.projects.removePerson("p1", ana.state()!.owner.id), /Only ana name can remove/);
  assert.equal((await ana.client.request("share.list")).shares.length, 1);
});

test("deleting the project locally leaves the share; the owner's deletion ends it", async (t) => {
  const { ana, ben } = await joined(t);
  ben.on.projects.clear();
  ben.on.plane.mirrors.clear();
  ben.changed();
  await until(() => ana.projects.linked().length === 0, "ben left, and with nobody on it the share is over");
  await ana.projects.share("p1", "ben");
  await until(() => ben.state() !== undefined, "ben joins anew");
  ana.on.projects.clear();
  ana.changed();
  await until(() => ben.projects.linked().length === 0, "the share is over for ben");
});

test("remote addresses and git's messages", () => {
  assert.equal(publicRemote("https://ana:tok3n@github.com/acme/shop.git"), "https://github.com/acme/shop.git");
  assert.equal(publicRemote("https://tok3n@github.com/acme/shop.git"), "https://github.com/acme/shop.git");
  assert.equal(publicRemote("ssh://git:pw@host/x.git"), "ssh://git@host/x.git");
  assert.equal(publicRemote("git@github.com:acme/shop.git"), "git@github.com:acme/shop.git");
  const same = ["git@github.com:acme/shop.git", "https://github.com/Acme/Shop", "ssh://git@github.com/acme/shop.git/", "https://x@github.com/acme/shop.git"];
  assert.equal(new Set(same.map(remoteKey)).size, 1);
  assert.notEqual(remoteKey("git@github.com:acme/shop.git"), remoteKey("git@github.com:acme/shop2.git"));
  assert.notEqual(remoteKey("git@example.com:a/Shop"), remoteKey("git@example.com:a/shop"));
  assert.equal(remoteKey("/srv/shop.git"), "/srv/shop");
  assert.equal(gitError("Cloning into 'x'...\nfatal: repository '/nope' does not exist\n"), "fatal: repository '/nope' does not exist");
  assert.equal(
    gitError("ERROR: Repository not found.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n"),
    "ERROR: Repository not found.",
  );
});

test("versions: later wins, then node id, then the fuller copy", () => {
  const version = { at: 5, node: "b", files: 2 };
  assert.equal(isNewer(version, null), true);
  assert.equal(isNewer(version, version), false);
  assert.equal(isNewer({ at: 6, node: "a", files: 1 }, version), true);
  assert.equal(isNewer({ at: 5, node: "a", files: 9 }, version), false);
  assert.equal(isNewer({ at: 5, node: "b", files: 3 }, version), true);
  assert.deepEqual(bundlePaths(bundleOf({ b: "1", a: "2" }).bundle), ["a", "b"]);
});

test("the clone command: complete or absent, and nothing in an address is run", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  // bb runs it in the person's own shell: zsh on macOS, bash on most Linux machines.
  const shells = ["/bin/sh", "/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell));
  for (const shell of shells) {
    const dir = mkdtempSync(join(tmpdir(), "bb-link-clone-"));
    try {
      execFileSync("git", ["init", "-q", "--bare", join(dir, "it's.git")]);
      const target = join(dir, "check outs", "it's here");
      mkdirSync(`${target}.cloning-old`, { recursive: true });
      const run = (url: string, path: string) => spawnSync(shell, ["-c", cloneCommand(url, path)], { encoding: "utf8" });
      assert.equal(run(join(dir, "it's.git"), target).status, 0);
      assert.deepEqual(readdirSync(join(dir, "check outs")), ["it's here"]);
      writeFileSync(join(target, "kept"), "");
      assert.equal(run("/nope", target).status, 0, "a finished clone is left alone");
      assert.equal(existsSync(join(target, "kept")), true);
      const failed = run(`/nope'; touch ${dir}/pwned; '`, join(dir, "other"));
      assert.notEqual(failed.status, 0);
      assert.match(gitError(failed.stdout), /^fatal: repository .* does not exist$/);
      assert.notEqual(run(`--upload-pack=touch ${dir}/pwned`, join(dir, "other")).status, 0);
      assert.notEqual(run(`ext::sh -c touch% ${dir}/pwned`, join(dir, "other")).status, 0);
      assert.deepEqual(readdirSync(dir).sort(), ["check outs", "it's.git"], shell);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
