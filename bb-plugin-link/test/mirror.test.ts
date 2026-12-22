import assert from "node:assert/strict";
import test from "node:test";
import { readMarker } from "../src/guest/marker.ts";
import { createMirror } from "../src/guest/mirror.ts";
import { freshProgress, rowStep, type OutputRow } from "../src/guest/row-deltas.ts";
import { createChannelLog } from "../src/host/channel-log.ts";
import type { ChannelState, WireRow } from "../src/protocol/channel.ts";
import type { ThreadStore } from "../src/state/thread-store.ts";
import { ana, ben, cat, commandRow, fakeLocalThread, fakeTransport, memoryStore, state, textRow, tick, until, userRow } from "./fakes.ts";

const CHANNEL = "A:thr";

/** A mirror over a fake bb, fed by a real channel log standing in for the host. */
function setup(options: { store?: ThreadStore; local?: ReturnType<typeof fakeLocalThread> } = {}) {
  const store = options.store ?? memoryStore();
  const local = options.local ?? fakeLocalThread("m");
  const link = fakeTransport("B", ben);
  if (store.mirror("m") === null) {
    store.addMirror({ threadId: "m", channelId: CHANNEL, hostUser: ana, title: "T", projectName: "P" });
  }
  link.setOnline("A", true);
  const mirror = createMirror(
    { bb: local.bb, store, transport: link.transport, bridgeHost: () => local.host, onAuthorsChanged() {}, onStateChanged() {} },
    store.mirror("m")!,
  );
  local.onRequest((input, requestId) => {
    const marker = readMarker(input);
    if (marker?.kind === "row") return mirror.received(marker.rowId, requestId);
    return mirror.sendTyped(input[0].text, requestId);
  });
  const log = createChannelLog("e1");
  let rows: WireRow[] = [];
  let started = false;
  const host = (nextRows: WireRow[], over: Partial<ChannelState> = {}) => {
    rows = nextRows;
    const batch = log.update(rows, state(over));
    if (!started) for (const part of log.snapshot()) mirror.receive(part);
    else if (batch !== null) mirror.receive(batch);
    started = true;
  };
  const lastSent = (t: string) => link.ofType(t).at(-1);
  return { store, local, link, mirror, host, lastSent, authors: () => store.mirrorAuthors("m") };
}
const kinds = (local: ReturnType<typeof fakeLocalThread>) => local.shown.map((entry) => entry.kind);

test("history is replayed as turns, other people's messages with their author", async () => {
  const { local, host, authors, mirror } = setup();
  host([
    userRow("u1", "first"),
    commandRow("c1", "t1"),
    textRow("a1", "one", "t1"),
    userRow("u2", "second", { author: cat }),
    textRow("a2", "two", "t2"),
  ]);
  await until(() => kinds(local).filter((kind) => kind === "turn-end").length === 2, "both turns ended");
  assert.deepEqual(local.texts(), ["user: first", "command: echo hi: completed", "assistant: one", "user: second", "assistant: two"]);
  assert.deepEqual(authors().map(({ person }) => person.login), ["ana", "cat"]);
  mirror.dispose();
});

test("a message typed here appears once, and has no author entry", async () => {
  const { local, host, lastSent, mirror, authors } = setup();
  host([]);
  const typed = local.type("hello");
  await until(() => lastSent("message") !== undefined, "forwarded");
  const { messageId, text } = lastSent("message");
  assert.equal(text, "hello");
  mirror.receive({ t: "message.result", messageId, outcome: "sent", error: null });
  await typed;
  host([userRow("u1", "hello", { messageId, author: ben })], { status: "running" });
  host([userRow("u1", "hello", { messageId, author: ben }), textRow("a1", "hi", "t1")]);
  await until(() => kinds(local).includes("turn-end"), "the turn ended");
  assert.deepEqual(local.texts(), ["user: hello", "assistant: hi"]);
  assert.deepEqual(authors(), []);
  mirror.dispose();
});

test("both write at once: every message once, answers in host order, nothing queued for good", async () => {
  const { local, host, lastSent, mirror, authors } = setup();
  host([]);
  const typed = local.type("mine");
  await until(() => lastSent("message") !== undefined, "forwarded");
  const { messageId } = lastSent("message");
  mirror.receive({ t: "message.result", messageId, outcome: "sent", error: null });
  await typed;
  // The owner's message reached the host first; mine joined its run.
  host([
    userRow("u1", "theirs"),
    userRow("u2", "mine", { messageId, author: ben, steer: true }),
    textRow("a1", "both done", "t1"),
  ]);
  await until(() => kinds(local).includes("turn-end"), "the turn ended");
  assert.deepEqual(local.texts(), ["user: theirs", "user: mine", "assistant: both done"]);
  assert.equal(authors().length, 1);
  mirror.dispose();
});

test("text streams as it grows and is closed with the final text", async () => {
  const { local, host, mirror } = setup();
  host([userRow("u1", "q"), textRow("a1", "one", "t1", true)], { status: "running" });
  await until(() => local.turnOpen(), "running");
  await tick(20);
  host([userRow("u1", "q"), textRow("a1", "one two", "t1", true)], { status: "running" });
  await tick(20);
  assert.deepEqual(local.texts(), ["user: q"]);
  assert.equal(local.turnOpen(), true);
  host([userRow("u1", "q"), textRow("a1", "one two three", "t1")]);
  await until(() => !local.turnOpen(), "ended");
  assert.deepEqual(local.texts(), ["user: q", "assistant: one two three"]);
  mirror.dispose();
});

test("offline: typing fails at once with the reason; a run in progress is ended after a while", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = memoryStore();
  const { local, link, mirror, host } = setup({ store });
  const spin = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 10) {
      t.mock.timers.tick(10);
      for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    }
  };
  host([userRow("u1", "q"), commandRow("c1", "t1", { status: "pending", output: "" })], { status: "running" });
  await spin(200);
  assert.equal(local.turnOpen(), true);
  link.setOnline("A", false);
  mirror.presenceChanged();
  await assert.rejects(mirror.sendTyped("anyone?", "creq_x"), /Ana's bb is offline\. Your message was not sent\./u);
  assert.equal(link.ofType("message").length, 0);
  await spin(16_000);
  assert.equal(local.turnOpen(), false);
  assert.deepEqual(local.shown.at(-1), { kind: "turn-end", text: "interrupted" });
  assert.ok(local.texts().includes("warning: Ana's bb went offline."));
  await spin(1000);
  assert.equal(local.turnOpen(), false, "stays ended while the host is away");
  link.setOnline("A", true);
  mirror.presenceChanged();
  assert.equal(link.ofType("subscribe").length, 2);
  host([userRow("u1", "q"), commandRow("c1", "t1"), textRow("a1", "back", "t1")]);
  await spin(300);
  assert.equal(local.texts().at(-1), "assistant: back");
  assert.equal(local.texts().filter((text) => text === "user: q").length, 1);
  mirror.dispose();
});

test("a refused message fails; one the owner removed from the queue is settled", async () => {
  const { local, host, link, mirror } = setup();
  host([]);
  const refused = local.type("a");
  await until(() => link.ofType("message").length === 1, "forwarded");
  mirror.receive({ t: "message.result", messageId: link.ofType("message")[0].messageId, outcome: "failed", error: "archived" });
  await assert.rejects(refused, /refused the message: archived/u);
  mirror.dispose();

  const second = setup();
  second.host([]);
  const queued = second.local.type("b");
  await until(() => second.lastSent("message") !== undefined, "forwarded");
  const { messageId } = second.lastSent("message");
  second.mirror.receive({ t: "message.result", messageId, outcome: "queued", error: null });
  await queued;
  second.mirror.receive({ t: "message.dropped", messageId });
  await until(() => kinds(second.local).includes("turn-end"), "settled");
  assert.deepEqual(second.local.texts(), ["user: b", "warning: Ana removed this message before it was sent."]);
  second.mirror.dispose();
});

test("after a restart nothing finished is repeated and an unfinished insert is found again", async () => {
  const store = memoryStore();
  const local = fakeLocalThread("m");
  const first = setup({ store, local });
  first.host([userRow("u1", "q"), textRow("a1", "one", "t1")]);
  await until(() => kinds(local).includes("turn-end"), "first turn");
  first.mirror.dispose();
  // The plugin died after bb took the message and before it was confirmed.
  store.setMirrorRow("m", "u2", { phase: "inserting", generation: 0, base: 0 });
  local.onRequest(() => {});
  await local.request([
    { type: "text", text: "[bb-link mirror row u2]", visibility: "agent-only" },
    { type: "text", text: "next" },
  ]);
  const again = setup({ store, local });
  again.host([userRow("u1", "q"), textRow("a1", "one", "t1"), userRow("u2", "next"), textRow("a2", "two", "t2")]);
  await until(() => local.texts().includes("assistant: two"), "second turn");
  assert.deepEqual(local.texts(), ["user: q", "assistant: one", "user: next", "assistant: two"]);
  again.mirror.dispose();
});

test("stop is forwarded and ends with the host's last rows", async () => {
  const { local, host, mirror, lastSent } = setup();
  host([userRow("u1", "q"), commandRow("c1", "t1", { status: "pending", output: "" })], { status: "running" });
  await until(() => local.turnOpen(), "running");
  await tick(20);
  const stopped = mirror.stop();
  mirror.receive({ t: "stop.result", requestId: lastSent("stop").requestId, ok: true, error: null });
  const marker: WireRow = { kind: "notice", id: "x1", turnId: null, at: 1, level: "stopped", title: "Stopped manually", detail: null };
  host([userRow("u1", "q"), commandRow("c1", "t1", { status: "interrupted", exitCode: null }), marker], { endings: { t1: "interrupted" } });
  await stopped;
  assert.deepEqual(local.shown.slice(-2), [
    { kind: "command", text: "echo hi: interrupted" },
    { kind: "turn-end", text: "interrupted" },
  ]);
  mirror.dispose();
});

test("a run stopped on the host says so here", async () => {
  const { local, host, mirror } = setup();
  const stopped: WireRow = { kind: "notice", id: "x1", turnId: null, at: 1, level: "stopped", title: "Stopped manually", detail: null };
  host([userRow("u1", "q"), textRow("a1", "one", "t1"), stopped]);
  await until(() => local.shown.at(-1)?.kind === "turn-end", "the turn ends");
  assert.deepEqual(local.shown.slice(-2), [
    { kind: "warning", text: "Stopped manually" },
    { kind: "turn-end", text: "interrupted" },
  ]);
  mirror.dispose();
});

const approval = { id: "i1", payload: { kind: "approval", subject: { kind: "command", itemId: "call-c1" } } };

test("an approval is raised once, linked to its row, and the answer goes back", async () => {
  const { local, host, mirror, link } = setup();
  const rows = [userRow("u1", "q"), commandRow("c1", "t1", { status: "pending", output: "" })];
  host(rows, { status: "running", interactions: [approval] });
  await until(() => local.interactions.length === 1, "raised");
  assert.equal(local.interactions[0]!.payload.subject.itemId, "c1");
  await tick(80);
  local.interactions[0]!.status = "resolved";
  local.interactions[0]!.resolve({ decision: "allow_once", grantedPermissions: null });
  await tick();
  assert.deepEqual(link.ofType("answer"), [{ t: "answer", interactionId: "i1", resolution: { decision: "allow_once", grantedPermissions: null } }]);
  host(rows, { status: "running", resolved: [{ id: "i1", resolution: { decision: "allow_once" }, by: ben }] });
  await tick(20);
  assert.equal(local.interactions.length, 1);
  mirror.dispose();
});

test("an approval answered elsewhere closes here without a second answer", async () => {
  const { local, host, mirror, link } = setup();
  const rows = [userRow("u1", "q"), commandRow("c1", "t1", { status: "pending", output: "" })];
  host(rows, { status: "running", interactions: [approval] });
  await until(() => local.interactions.length === 1, "raised");
  await tick(80);
  host(rows, { status: "running", resolved: [{ id: "i1", resolution: { decision: "deny" }, by: null }] });
  await until(() => local.interactions[0]!.status === "resolved", "closed");
  await tick();
  assert.deepEqual(link.ofType("answer"), []);
  mirror.dispose();
});

test("an approval asked before a restart is not asked again, and its answer still goes back", async () => {
  const store = memoryStore();
  const local = fakeLocalThread("m");
  const rows = [userRow("u1", "q"), commandRow("c1", "t1", { status: "pending", output: "" })];
  const first = setup({ store, local });
  first.host(rows, { status: "running", interactions: [approval] });
  await until(() => store.localRequest("m", "i1") !== null, "asked");
  first.mirror.dispose();
  const again = setup({ store, local });
  again.host(rows, { status: "running", interactions: [approval] });
  await tick(50);
  assert.equal(local.interactions.length, 1);
  Object.assign(local.interactions[0]!, { status: "resolved", resolution: { decision: "deny" } });
  await until(() => again.link.ofType("answer").length === 1, "answered");
  assert.deepEqual(again.lastSent("answer").resolution, { decision: "deny" });
  again.mirror.dispose();
});

test("a rewritten live text waits for its final version; a cut one continues under a new item", () => {
  const row = (text: string, live: boolean) => textRow("a", text, "t", live) as OutputRow;
  const first = rowStep(row("abc", true), { generation: 0, base: 0 }, freshProgress(), null);
  const rewritten = rowStep(row("xyz", true), { generation: 0, base: 0 }, first.progress, null);
  assert.deepEqual(rewritten.deltas, []);
  const final = rowStep(row("xyz", false), { generation: 0, base: 0 }, rewritten.progress, null);
  assert.deepEqual(final.deltas.map((delta) => delta.kind), ["item.textClose"]);
  const rest = rowStep(row("abcdef", false), { generation: 1, base: 3 }, freshProgress(), null);
  assert.deepEqual(rest.deltas.at(-1), { kind: "item.textClose", key: { providerItemId: "a~1" }, channel: "agentMessage", text: "def" });
});

test("an ended mirror refuses messages and takes nothing in, until it is taken up again", async () => {
  const { local, host, mirror, link } = setup();
  host([userRow("u1", "one")]);
  await until(() => local.texts().length === 1, "the first row is shown");
  mirror.setEnded(true);
  assert.match(mirror.refusal() ?? "", /^Ana is not sharing this thread with you any more/);
  host([userRow("u1", "one"), userRow("u2", "two")]);
  await tick(30);
  assert.deepEqual(local.texts(), ["user: one"]);

  const asked = link.ofType("subscribe").length;
  mirror.setEnded(false);
  assert.equal(mirror.refusal(), null);
  assert.equal(link.ofType("subscribe").length, asked + 1);
  mirror.dispose();
});
