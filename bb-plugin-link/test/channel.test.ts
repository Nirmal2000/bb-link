import assert from "node:assert/strict";
import test from "node:test";
import { createMirrorModel } from "../src/guest/model.ts";
import { createChannelLog } from "../src/host/channel-log.ts";
import { SNAPSHOT_PART_CHARS, hostMessageSchema, parseChannelId } from "../src/protocol/channel.ts";
import { state, textRow, userRow } from "./fakes.ts";

function synced(rows = [userRow("u1", "hi")]) {
  const log = createChannelLog("e1");
  log.update(rows, state());
  const model = createMirrorModel();
  for (const part of log.snapshot()) model.apply(hostMessageSchema.parse(part) as never);
  return { log, model };
}

test("a snapshot in several parts arrives whole and in order", () => {
  const rows = Array.from({ length: 9 }, (_, index) => textRow(`r${index}`, "x".repeat(SNAPSHOT_PART_CHARS / 3), "t"));
  const log = createChannelLog("e1");
  log.update(rows, state({ title: "Long" }));
  const parts = log.snapshot();
  assert.ok(parts.length > 1);
  const model = createMirrorModel();
  assert.deepEqual(parts.map((part) => model.apply(part)), [...parts.slice(1).map(() => "waiting"), "applied"]);
  assert.deepEqual([...model.rows().keys()], rows.map((row) => row.id));
  assert.equal(model.state()?.title, "Long");
});

test("growing text travels as the added part only", () => {
  const { log, model } = synced([textRow("a", "one", "t", true)]);
  const batch = log.update([textRow("a", "one two", "t", true)], state());
  assert.deepEqual(batch?.rows, []);
  assert.deepEqual(batch?.appends, [{ id: "a", field: "text", from: 3, add: " two" }]);
  assert.equal(batch?.state, null);
  assert.equal(model.apply(batch!), "applied");
  assert.deepEqual(model.rows().get("a"), textRow("a", "one two", "t", true));
});

test("nothing changed, nothing sent", () => {
  const { log } = synced();
  assert.equal(log.update([userRow("u1", "hi")], state()), null);
});

test("a mirror that was away gets exactly the batches it missed", () => {
  const { log, model } = synced();
  for (const id of ["a", "b", "c"]) log.update([userRow("u1", "hi"), textRow(id, id, "t")], state());
  const missed = log.since(model.position().v);
  assert.equal(missed?.length, 3);
  for (const batch of missed ?? []) assert.equal(model.apply(batch), "applied");
  assert.equal(model.isBehind("e1", log.version()), false);
  assert.deepEqual(log.since(log.version()), []);
});

test("a gap, another epoch or a mismatched append asks for a resync; a repeat is ignored", () => {
  const { log, model } = synced();
  const first = log.update([userRow("u1", "hi"), textRow("a", "a", "t", true)], state())!;
  const second = log.update([userRow("u1", "hi"), textRow("a", "ab", "t", true)], state())!;
  assert.equal(model.apply(second), "resync");
  assert.equal(model.apply(first), "applied");
  assert.equal(model.apply({ ...second, appends: [{ id: "a", field: "text", from: 9, add: "b" }] }), "resync");
  assert.equal(model.apply(second), "applied");
  assert.equal(model.apply(second), "known");
  assert.equal(model.apply({ ...second, epoch: "e2", v: 4 }), "resync");
});

test("versions too old for the kept batches need a snapshot", () => {
  const { log } = synced();
  for (let index = 0; index < 500; index += 1) log.update([textRow("a", `${index}`, "t")], state());
  assert.equal(log.since(1), null);
  assert.equal(log.since(9999), null);
  assert.equal(log.since(log.version() - 1)?.length, 1);
});

test("rows that slide out of bb's window stay in the snapshot, in place; vanished live rows do not", () => {
  const { log } = synced([userRow("u1", "1"), userRow("u2", "2"), textRow("thought", "hm", null, true)]);
  log.update([userRow("u2", "2"), textRow("a", "x", "t")], state());
  assert.deepEqual(log.snapshot().flatMap((part) => part.rows.map((row) => row.id)), ["u1", "u2", "a"]);
});

test("channel ids", () => {
  assert.deepEqual(parseChannelId("node:thr_1"), { hostNodeId: "node", hostThreadId: "thr_1" });
  assert.equal(parseChannelId("thr_1"), null);
});
