import assert from "node:assert/strict";
import test from "node:test";
import { fileRefusal } from "../src/guest/index.ts";
import { readMarker } from "../src/guest/marker.ts";
import { createMirror } from "../src/guest/mirror.ts";
import { createChannelLog } from "../src/host/channel-log.ts";
import { createHistory, type Cursor } from "../src/host/history.ts";
import { createIncomingFiles } from "../src/host/incoming-files.ts";
import { matchRemoteMessage } from "../src/host/labels.ts";
import { answerOpening, wireInteraction } from "../src/host/questions.ts";
import { HISTORY_REPLY_CHARS, MAX_FILES_BYTES, type HistoryMessage, type WireRow } from "../src/protocol/channel.ts";
import type { ThreadStore } from "../src/state/thread-store.ts";
import { ana, ben, fakeLocalThread, fakeTransport, memoryStore, state, textRow, until, userRow } from "./fakes.ts";

/** A thread of `turns` turns: all but the last `held` are read in pages of `size` turns. */
function longThread(turns: number, held: number, size: number, textOf = (turn: number) => `answer ${turn}`) {
  const rows = (from: number, to: number): WireRow[] =>
    Array.from({ length: to - from }, (_, index) => from + index).flatMap((turn) => [
      userRow(`u${turn}`, `question ${turn}`),
      textRow(`a${turn}`, textOf(turn), `t${turn}`),
    ]);
  const cursor = (end: number): Cursor | null => (end <= 0 ? null : { anchorSeq: end, anchorId: `c${end}` });
  let reads = 0;
  const history = createHistory({
    end: cursor(turns - held),
    read: async ({ anchorSeq: end }) => {
      reads += 1;
      return { rows: rows(Math.max(0, end - size), end), endings: {}, older: cursor(end - size) };
    },
  });
  const texts = rows(0, turns).map((row) => (row.kind === "user" ? `user: ${row.text}` : `assistant: ${(row as { text: string }).text}`));
  return { history, recent: rows(turns - held, turns), texts, reads: () => reads };
}

test("history is read oldest first, in pieces, and goes on from any row", async () => {
  const text = "x".repeat(300_000);
  const { history } = longThread(60, 10, 7, (turn) => `${turn} ${text}`);
  const ids: string[] = [];
  let after: string | null = null;
  let requests = 0;
  for (let then = "ask"; then === "ask"; ) {
    requests += 1;
    const messages: HistoryMessage[] = await history.following(after);
    assert.ok(messages.reduce((sum, message) => sum + JSON.stringify(message.rows).length, 0) < HISTORY_REPLY_CHARS * 1.2);
    for (const message of messages) {
      assert.equal(message.after, after, "each part says what it follows");
      ids.push(...message.rows.map((row) => row.id));
      after = message.rows.at(-1)?.id ?? after;
      then = message.then;
    }
  }
  assert.ok(requests > 2);
  assert.deepEqual(ids, Array.from({ length: 50 }, (_, turn) => [`u${turn}`, `a${turn}`]).flat());
  assert.deepEqual((await history.following("a49")).map((message) => [message.rows.length, message.then]), [[0, "done"]]);
  assert.deepEqual((await history.following("gone")).map((message) => [message.rows.length, message.then]), [[0, "done"]]);
});

function guest(store: ThreadStore = memoryStore(), local = fakeLocalThread("m")) {
  const link = fakeTransport("B", ben);
  if (store.mirror("m") === null) store.addMirror({ threadId: "m", channelId: "A:thr", hostUser: ana, title: "T", projectName: "P" });
  link.setOnline("A", true);
  const mirror = createMirror(
    { bb: local.bb, store, transport: link.transport, bridgeHost: () => local.host, onAuthorsChanged() {}, onStateChanged() {} },
    store.mirror("m")!,
  );
  local.onRequest((input, requestId) => {
    const marker = readMarker(input);
    if (marker?.kind === "row") return mirror.received(marker.rowId, requestId);
  });
  return { store, local, link, mirror };
}

test("a long thread is copied whole and in order, also when the copy is interrupted", async () => {
  const thread = longThread(40, 6, 5);
  const snapshot = (mirror: ReturnType<typeof guest>["mirror"]) => {
    const log = createChannelLog("e1");
    log.update(thread.recent, state());
    for (const part of log.snapshot(true)) mirror.receive(part);
  };
  const first = guest();
  snapshot(first.mirror);
  assert.equal(first.mirror.isCopying(), true);
  assert.match(first.mirror.refusal() ?? "", /cop/iu);
  const [message] = await thread.history.following(first.link.ofType("history").at(-1).after);
  // Only some of it arrives before this bb is restarted.
  first.mirror.receive({ ...message!, rows: message!.rows.slice(0, 21), then: "more" });
  await until(() => first.local.texts().length === 21, "the first part is shown");
  first.mirror.dispose();

  const second = guest(first.store, first.local);
  snapshot(second.mirror);
  const { after } = second.link.ofType("history").at(-1);
  assert.equal(after, message!.rows[20]!.id, "it asks from where the copy broke off");
  for (const part of await thread.history.following(after)) second.mirror.receive(part);
  await until(() => !second.mirror.isCopying(), "the copy is complete");
  assert.deepEqual(second.local.texts(), thread.texts);
  assert.equal(second.mirror.refusal(), null);
  second.mirror.dispose();
});

const codexForm = {
  id: "pint_1",
  turnId: null,
  origin: { pluginId: "provider-codex", rendererId: "async-question" },
  payload: { kind: "plugin", title: "Which pier?", data: { questions: [{ title: "Which pier?\nPick", options: ["North", "South"] }] } },
} as unknown as Parameters<typeof wireInteraction>[0];

test("an agent's question asked with a plugin form travels as a question; other forms stay", () => {
  const wire = wireInteraction(codexForm)!;
  assert.equal(wire.detached, true);
  const [question] = (wire.payload as unknown as { questions: any[] }).questions;
  assert.deepEqual([question.id, question.prompt, question.options[1]], ["question-1", "Which pier?\nPick", { value: "option-2", label: "South" }]);
  assert.equal(answerOpening(codexForm), "> Which pier?\n> Pick");
  assert.equal(wireInteraction({ ...codexForm, origin: { pluginId: "secrets", rendererId: "form" } } as typeof codexForm), null);
  const waiting = [{ id: 1, label: "", text: "> Which pier?\n> Pick" }];
  assert.equal(matchRemoteMessage(waiting, [{ type: "text", text: "> Which pier?\n> Pick\n\nSouth" }])?.id, 1);
  assert.equal(matchRemoteMessage(waiting, [{ type: "text", text: "South" }]), null);
});

test("a question that outlives the turn: asked once, answered back, asked again when the answer could not go out", async () => {
  const side = guest();
  const log = createChannelLog("e1");
  const show = (over: Parameters<typeof state>[0]) => {
    const batch = log.update([], state(over));
    if (batch === null) return;
    if (side.link.ofType("subscribe").length > 0 && batch.v === 1) for (const part of log.snapshot()) side.mirror.receive(part);
    else side.mirror.receive(batch);
  };
  const question = wireInteraction(codexForm)!;
  show({ interactions: [question] });
  await until(() => side.local.forms.length === 1, "the form is shown");
  show({ interactions: [question], title: "Renamed" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(side.local.forms.length, 1);

  side.link.setOnline("A", false);
  side.local.forms[0]!.settle({ outcome: "submitted", value: { answers: { "question-1": { selected: ["option-1"] } } } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(side.link.ofType("answer").length, 0);
  side.link.setOnline("A", true);
  await until(() => side.local.forms.length === 2, "it is asked again", 8_000);
  side.local.forms[1]!.settle({ outcome: "submitted", value: { answers: { "question-1": { selected: ["option-2"] } } } });
  await until(() => side.link.ofType("answer").length === 1, "the answer goes out");
  assert.deepEqual(side.link.ofType("answer")[0].resolution.answers, { "question-1": { selected: ["option-2"] } });
  side.mirror.dispose();
});

test("a question answered on the host closes here", async () => {
  const side = guest();
  const log = createChannelLog("e1");
  log.update([], state({ interactions: [wireInteraction(codexForm)!] }));
  for (const part of log.snapshot()) side.mirror.receive(part);
  await until(() => side.local.forms.length === 1, "the form is shown");
  side.mirror.receive(log.update([], state({ interactions: [] }))!);
  await until(() => side.local.forms[0]!.signal.aborted, "the form closes");
  assert.equal(side.link.ofType("answer").length, 0);
  side.mirror.dispose();
});

test("files a guest sends: whole, per sender, limited", () => {
  let now = 0;
  const files = createIncomingFiles(() => now);
  const part = (fileId: string, text: string, sizeBytes = text.length) => ({
    fileId, name: `${fileId}.txt`, mimeType: "text/plain", sizeBytes, base64: Buffer.from(text).toString("base64"),
  });
  files.add("n1", part("f", "abc", 6));
  files.add("n1", part("f", "def", 6));
  assert.throws(() => files.take("n2", ["f"]), /did not arrive in full/, "another sender's file is not handed over");
  assert.deepEqual(files.take("n1", ["f"]).map((file) => [file.name, Buffer.from(file.bytes).toString()]), [["f.txt", "abcdef"]]);
  files.add("n1", part("half", "abc", 6));
  assert.throws(() => files.take("n1", ["half"]), /did not arrive in full/);
  files.add("n1", part("old", "abc"));
  now = 10 * 60_000;
  files.add("n1", part("new", "abc"));
  assert.throws(() => files.take("n1", ["old"]), /did not arrive in full/);
  const big = Buffer.alloc(MAX_FILES_BYTES + 1).toString("base64");
  files.add("n1", { ...part("big", ""), sizeBytes: MAX_FILES_BYTES + 1, base64: big });
  assert.throws(() => files.take("n1", ["big"]), /did not arrive in full/);
});

test("what cannot be attached is refused before it is sent, with the reason", () => {
  type Blocks = Parameters<typeof fileRefusal>[0];
  assert.equal(fileRefusal([{ type: "text", text: "x" }, { type: "localFile", path: "a", sizeBytes: 5 }] as unknown as Blocks), null);
  assert.match(fileRefusal([{ type: "localFile", path: "a", sizeBytes: MAX_FILES_BYTES + 1 }] as unknown as Blocks) ?? "", /20 MB/);
  assert.match(fileRefusal([{ type: "image", url: "https://x" }] as unknown as Blocks) ?? "", /Attach the image as a file/);
});
