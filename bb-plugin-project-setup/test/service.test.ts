import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host.ts";
import plugin from "../server.ts";
import type { ProjectStatus } from "../src/rpc-contract.ts";
import { read, sh, withRemote, write } from "./repo.ts";

const FILES = {
  "setup/setup.sh": "true\n",
  "setup/verify.sh": "test -f .env\n",
  "setup/secrets.txt": ".env\n",
  ".gitignore": ".env\n",
};

/**
 * One project on machine "one", with a second machine "two" that has nothing.
 * The host part is the real one, working on real repositories.
 */
async function start(options: { files?: Record<string, string> } = {}) {
  const { remote, clone } = withRemote(options.files ?? FILES);
  const first = clone();
  write(first, ".env", "TOKEN=fake-value-123\n", 0o600);
  const sources = [
    { id: "s1", projectId: "p", hostId: "one", path: first, isDefault: true, type: "local_path" },
  ];
  const project = { id: "p", name: "Demo", kind: "standard", gitRemoteUrl: remote, sources };
  const machines = ["one", "two"].map((id) => ({ id, name: `Mac ${id}`, status: "connected" }));
  const threads = new Map<string, { archivedAt: number | null; status: string }>();
  const hostPart = experimental_createHostEntryHarness(hostEntry);
  let lastTurn = "completed";
  let verify = { exitCode: 0, output: "all good" };

  const { bb, harness } = createFakePluginHost({
    pluginId: "project-setup",
    sdk: {
      projects: {
        get: async () => structuredClone(project),
        list: async () => [structuredClone(project)],
        sources: {
          add: async (args: { type: string; hostId: string; path?: string }) => {
            const path = args.type === "clone" ? clone() : args.path!;
            const source = {
              id: `s${sources.length + 1}-${args.type}`,
              projectId: "p",
              hostId: args.hostId,
              path,
              isDefault: false,
              type: "local_path",
            };
            sources.push(source);
            return source;
          },
          delete: async ({ sourceId }: { sourceId: string }) => {
            sources.splice(sources.findIndex((source) => source.id === sourceId), 1);
            return { ok: true, progress: "complete" };
          },
        },
      },
      hosts: {
        list: async () => machines,
        get: async ({ hostId }: { hostId: string }) =>
          machines.find((machine) => machine.id === hostId),
      },
      environments: { list: async () => [] },
      threads: {
        spawn: async () => {
          const id = `t${threads.size + 1}`;
          threads.set(id, { archivedAt: null, status: "active" });
          return { id };
        },
        get: async ({ threadId }: { threadId: string }) => threads.get(threadId),
        send: async () => ({ ok: true }),
        events: {
          list: async () => [{ type: "turn/completed", data: { status: lastTurn } }],
        },
      },
      terminals: {
        create: async () => ({ id: "term" }),
        output: async () => ({
          status: "exited",
          exitCode: verify.exitCode,
          chunks: [{ seq: 1, dataBase64: Buffer.from(verify.output).toString("base64") }],
        }),
        close: async () => ({}),
      },
    } as never,
    experimental_callHostRpc: ({ method, input }) =>
      hostPart.experimental_call(method as never, input as never),
  });
  plugin(bb);

  const target = (hostId: string) => ({ projectId: "p", hostId });
  const machine = async (hostId: string) => {
    const project = (await harness.behavior.callRpc("v1.getStatus", {
      projectId: "p",
    })) as ProjectStatus;
    return project.machines.find((candidate) => candidate.hostId === hostId)!;
  };
  const until = async (hostId: string, ok: (m: Awaited<ReturnType<typeof machine>>) => boolean) => {
    for (let i = 0; i < 200; i += 1) {
      const now = await machine(hostId);
      if (ok(now)) return now;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`gave up: ${JSON.stringify(await machine(hostId), null, 1)}`);
  };
  return {
    harness,
    database: () => bb.storage.database().serialize().toString("latin1"),
    first,
    remote,
    sources,
    threads,
    machine,
    until,
    rpc: (method: string, input: unknown, caller?: string) =>
      harness.behavior.callRpc(
        method,
        input,
        caller === undefined
          ? undefined
          : { experimental_caller: { kind: "plugin", pluginId: caller } },
      ),
    cli: (threadId: string, ...argv: string[]) =>
      harness.behavior.runCli(argv, { threadId }),
    target,
    setVerify: (next: typeof verify) => {
      verify = next;
    },
    idle: (id: string, turn = "completed") => {
      lastTurn = turn;
      return harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id }),
        lastAssistantText: null,
      });
    },
    sent: () =>
      harness.inspection.sdk
        .callsTo("threads.send")
        .map((call) => (call[0] as { input: { text: string }[] }).input[0]!.text),
    pathOn: (hostId: string) => sources.find((source) => source.hostId === hostId)!.path,
  };
}

test("set up: clone, blocked step, secrets delivered, ready, setup changed", async () => {
  const t = await start();
  assert.equal((await t.machine("two")).status, "not set up");
  await t.rpc("v1.setUpMachine", t.target("two"));
  await t.rpc("v1.setUpMachine", t.target("two")); // a second click changes nothing
  let now = await t.until("two", (m) => m.threadId !== null);
  assert.equal(now.status, "setting up");
  const spawns = t.harness.inspection.sdk.callsTo("threads.spawn");
  assert.equal(spawns.length, 1);
  const spawn = spawns[0]![0] as Record<string, unknown>;
  assert.equal(spawn.permissionMode, "full");
  assert.deepEqual(spawn.environment, {
    type: "host",
    hostId: "two",
    workspace: { type: "unmanaged", path: null },
  });

  await t.cli("t1", "block", "--title", "Sign in", "--do", "Run gh auth login", "--check", "gh auth status");
  now = await t.machine("two");
  assert.equal(now.status, "needs you");
  const step = now.steps[0]!;
  await t.idle("t1");
  assert.deepEqual(t.sent(), [], "waiting for a person is not a stop without a result");
  await t.rpc("v1.stepDone", { stepId: step.id });
  assert.match(t.sent()[0]!, /Done: Sign in.*gh auth status.*clear step_/su);
  now = await t.machine("two");
  assert.equal(now.status, "setting up");
  assert.equal(now.steps[0]!.state, "claimed");
  await t.cli("t1", "clear", step.id);
  assert.deepEqual((await t.machine("two")).steps, []);

  await t.cli("t1", "missing-secret", "./.env");
  assert.equal((await t.machine("two")).status, "needs you");
  assert.deepEqual(await t.rpc("v1.secrets.requests", { projectId: "p" }, "link"), {
    requests: [{ hostId: "two", path: ".env" }],
  });
  const packed = (await t.rpc("v1.secrets.pack", t.target("one"), "link")) as {
    bundleBase64: string;
    hash: string;
  };
  assert.deepEqual(await t.rpc("v1.secrets.hash", t.target("one"), "link"), {
    hash: packed.hash,
  });
  await t.rpc(
    "v1.secrets.unpack",
    { ...t.target("two"), bundleBase64: packed.bundleBase64 },
    "link",
  );
  assert.equal(read(t.pathOn("two"), ".env"), "TOKEN=fake-value-123\n");
  assert.equal((await t.machine("two")).status, "setting up");
  assert.match(t.sent()[1]!, /`\.env`.*Continue/su);
  assert.doesNotMatch(t.sent().join(), /fake-value/u);

  const ready = await t.cli("t1", "ready");
  assert.equal(ready.exitCode, 0, ready.stderr);
  now = await t.machine("two");
  assert.equal(now.status, "ready");
  assert.equal(now.verifiedVersion, sh(t.pathOn("two"), "rev-parse", "HEAD:setup"));

  write(t.pathOn("two"), "setup/setup.sh", "echo changed\n");
  assert.equal((await t.machine("two")).status, "setup changed");
  sh(t.pathOn("two"), "checkout", "-q", "--", ".");
  assert.equal((await t.machine("two")).status, "ready");
  await t.harness.lifecycle.dispose();
});

test("a clone with .bb-env-setup.sh becomes an ordinary folder", async () => {
  const t = await start({ files: { ...FILES, ".bb-env-setup.sh": "exit 1\n" } });
  await t.rpc("v1.setUpMachine", t.target("two"));
  await t.until("two", (m) => m.threadId !== null);
  assert.deepEqual(
    t.sources.map((source) => source.id),
    ["s1", "s2-local_path"],
  );
  await t.harness.lifecycle.dispose();
});

test("ready needs a passing verify.sh and a committed setup/", async () => {
  const t = await start();
  await t.rpc("v1.prepareProject", t.target("one"));
  await t.until("one", (m) => m.threadId !== null);
  t.setVerify({ exitCode: 3, output: "broken with fake-value-123" });
  const failed = await t.cli("t1", "ready");
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /broken with \[secret\]/u);
  assert.equal((await t.machine("one")).status, "setting up", "the agent goes on");
  t.setVerify({ exitCode: 0, output: "" });
  write(t.first, "setup/setup.sh", "edited\n");
  const dirty = await t.cli("t1", "ready");
  assert.equal(dirty.exitCode, 1);
  assert.match(dirty.stderr, /uncommitted/u);
  const published = await t.cli("t1", "publish", "--message", "Fix");
  assert.match(published.stdout, /^Pushed/u);
  assert.equal((await t.cli("t1", "ready")).exitCode, 0);
  assert.equal((await t.machine("one")).status, "ready");
  await t.harness.lifecycle.dispose();
});

test("re-check runs without an agent and stores redacted output", async () => {
  const t = await start();
  t.setVerify({ exitCode: 7, output: "\u001b[31mno\u001b[0m fake-value-123" });
  await t.rpc("v1.recheck", t.target("one"));
  let now = await t.until("one", (m) => m.lastCheck !== null && !m.checking);
  assert.equal(now.status, "failed");
  assert.equal(now.failure, "setup/verify.sh exited with code 7");
  assert.equal(now.lastCheck!.output, "no [secret]");
  t.setVerify({ exitCode: 0, output: "ok" });
  await t.rpc("v1.recheck", t.target("one"));
  now = await t.until("one", (m) => m.status === "ready");
  assert.equal(now.failure, null);
  assert.equal(t.harness.inspection.sdk.callsTo("threads.spawn").length, 0);
  await t.harness.lifecycle.dispose();
});

test("an agent that stops without a result is reminded once, then failed", async () => {
  const t = await start();
  await t.rpc("v1.prepareProject", t.target("one"));
  await t.until("one", (m) => m.threadId !== null);
  await t.idle("t1");
  assert.match(t.sent()[0]!, /without reporting/u);
  assert.equal((await t.machine("one")).status, "setting up");
  await t.idle("t1");
  assert.equal((await t.machine("one")).status, "failed");
  await t.harness.lifecycle.dispose();
});

test("a run whose thread went idle while the plugin was off is picked up", async () => {
  const t = await start();
  await t.rpc("v1.prepareProject", t.target("one"));
  await t.until("one", (m) => m.threadId !== null);
  t.threads.set("t1", { archivedAt: null, status: "idle" });
  const service = t.harness.behavior.runService("reconcile");
  for (let i = 0; i < 100 && t.sent().length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.match(t.sent()[0]!, /without reporting/u);
  service.controller.abort();
  await t.harness.lifecycle.dispose();
});

test("a worktree is compared with what was verified on its machine", async () => {
  const t = await start();
  await t.rpc("v1.recheck", t.target("one"));
  await t.until("one", (m) => m.status === "ready");
  const worktree = `${t.first}-feature`;
  sh(t.first, "worktree", "add", "-q", "-b", "feature", worktree);
  const status = () =>
    t.rpc("v1.checkoutStatus", { ...t.target("one"), path: worktree }) as Promise<{
      status: string;
    }>;
  assert.equal((await status()).status, "ready");
  write(worktree, "setup/setup.sh", "needs redis\n");
  sh(worktree, "commit", "-qam", "feature setup");
  assert.equal((await status()).status, "setup changed");
  assert.equal((await t.machine("one")).status, "ready", "the main checkout did not change");
  await t.harness.lifecycle.dispose();
});

test("other threads cannot report, and other callers cannot read secrets", async () => {
  const t = await start();
  const stranger = await t.cli("elsewhere", "ready");
  assert.equal(stranger.exitCode, 1);
  assert.match(stranger.stderr, /not a project setup thread/u);
  for (const caller of [undefined, "other-plugin"]) {
    for (const method of ["list", "hash", "pack"]) {
      await assert.rejects(
        t.rpc(`v1.secrets.${method}`, t.target("one"), caller),
        /Only the sharing plugin/u,
      );
    }
    await assert.rejects(
      t.rpc("v1.secrets.unpack", { ...t.target("one"), bundleBase64: "" }, caller),
      /Only the sharing plugin/u,
    );
  }
  await t.harness.lifecycle.dispose();
});

test("no secret value reaches the log, storage or a message", async () => {
  const t = await start();
  await t.rpc("v1.setUpMachine", t.target("two"));
  await t.until("two", (m) => m.threadId !== null);
  await t.cli("t1", "missing-secret", ".env");
  const copy = await t.cli("t1", "secrets", "copy", "--from-machine", "Mac one");
  assert.equal(copy.stdout, "created  .env");
  const seen = JSON.stringify([
    t.harness.logEntries,
    t.harness.realtimeSignals,
    t.harness.inspection.sdk.calls,
    copy,
    t.database(),
  ]);
  assert.doesNotMatch(seen, /fake-value-123/u);
  assert.doesNotMatch(seen, new RegExp(Buffer.from("fake-value-123").toString("base64").slice(0, 12), "u"));
  await t.harness.lifecycle.dispose();
});

test("delivered secrets wake the agent even when it also asked for them as a step", async () => {
  const t = await start();
  await t.rpc("v1.setUpMachine", t.target("two"));
  await t.until("two", (m) => m.threadId !== null);
  await t.cli("t1", "missing-secret", ".env");
  await t.cli("t1", "block", "--title", "Copy the secrets", "--do", "Copy .env here");
  await t.cli("t1", "secrets", "copy", "--from-machine", "Mac one");
  assert.match(t.sent().at(-1)!, /`\.env`.*Still open: step_\w+ \(Copy the secrets\)/su);
  await t.harness.lifecycle.dispose();
});

test("an agent that a person stopped is not started again", async () => {
  const t = await start();
  await t.rpc("v1.prepareProject", t.target("one"));
  await t.until("one", (m) => m.threadId !== null);
  await t.idle("t1", "interrupted");
  assert.deepEqual(t.sent(), []);
  assert.equal((await t.machine("one")).failure, "The setup thread was stopped");
  await t.harness.lifecycle.dispose();
});

test("a project's rules reach the agents and every later machine", async () => {
  const notes = "# Setup\n\n## Rules\n\n- Build only.\n- Start no containers.\n\n## Order\n\nnpm ci\n";
  const t = await start({ files: { ...FILES, "setup/SETUP.md": notes } });
  const prompt = (at: number) =>
    (t.harness.inspection.sdk.callsTo("threads.spawn")[at]![0] as { prompt: string }).prompt;

  // The way a shared project is joined: nobody passes rules, they are in the repo.
  await t.rpc("v1.setUpMachine", t.target("two"));
  await t.until("two", (m) => m.threadId !== null);
  assert.match(prompt(0), /before everything in the skill[^]*- Build only\.\n- Start no containers\./u);
  assert.doesNotMatch(prompt(0), /npm ci/u);

  await t.rpc("v1.prepareProject", { ...t.target("one"), rules: "Touch no database." });
  await t.until("one", (m) => m.threadId !== null);
  assert.match(prompt(1), /Touch no database\.[^]*word for word[^]*## Rules[^]*SETUP\.md/u);
  await t.harness.lifecycle.dispose();

  const plain = await start();
  await plain.rpc("v1.setUpMachine", plain.target("two"));
  await plain.until("two", (m) => m.threadId !== null);
  const { prompt: without } = plain.harness.inspection.sdk.callsTo("threads.spawn")[0]![0] as { prompt: string };
  assert.doesNotMatch(without, /Rules for this project/u);
  await plain.rpc("v1.prepareProject", plain.target("one"));
  await plain.harness.lifecycle.dispose();
});
