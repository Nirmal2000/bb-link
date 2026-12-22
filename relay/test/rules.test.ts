import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_BLOB_BYTES } from "../../bb-plugin-link/src/protocol/messages.ts";
import { failsWith, settle, shareWith, startTestRelay, until } from "./helpers.ts";

test("first invite needs accepting; later invites from the same person do not", async (t) => {
  const relay = await startTestRelay(t);
  const alice = await relay.node("alice");
  const bob = await relay.node("bob");

  const { share } = await alice.client.request("share.create", { kind: "thread", title: "Fix login", projectName: "web", gitRemoteUrl: null });
  const invited = await alice.client.request("share.invite", { shareId: share.id, login: "BOB" });
  assert.equal(invited.autoAccepted, false);
  assert.deepEqual(invited.share.pending, [bob.user]);
  assert.deepEqual(invited.share.members, []);
  await settle(alice, bob);
  assert.equal(bob.got("invite.received")[0]?.invite.share.title, "Fix login");
  assert.deepEqual(bob.got("invite.received")[0]?.invite.from, alice.user);
  assert.equal((await bob.client.request("invite.list")).invites.length, 1);
  assert.deepEqual((await bob.client.request("share.list")).shares, []);

  const accepted = await bob.client.request("invite.accept", { shareId: share.id });
  assert.deepEqual(accepted.share.members, [bob.user]);
  await bob.client.request("invite.accept", { shareId: share.id }); // a retry is harmless
  await settle(alice, bob);
  assert.deepEqual(alice.got("share.changed").at(-1)?.share.members, [bob.user]);
  assert.deepEqual((await bob.client.request("invite.list")).invites, []);

  // Survives the first share being deleted.
  await alice.client.request("share.delete", { shareId: share.id });
  const second = await alice.client.request("share.create", { kind: "thread", title: "Two", projectName: "web", gitRemoteUrl: null });
  const { channel } = await alice.client.request("channel.open", { shareId: second.share.id, hostThreadId: "t2", title: "Two" });
  bob.pushes.length = 0;
  const auto = await alice.client.request("share.invite", { shareId: second.share.id, login: "bob" });
  assert.equal(auto.autoAccepted, true);
  assert.deepEqual(auto.share.members, [bob.user]);
  await settle(alice, bob);
  assert.deepEqual(bob.pushes.map((push) => push.t), ["share.changed", "channel.opened"]);
  assert.deepEqual(bob.got("channel.opened")[0]?.channel, channel);

  // It works one way only: Bob inviting Alice is a first invite.
  const back = await bob.client.request("share.create", { kind: "thread", title: "B", projectName: "x", gitRemoteUrl: null });
  assert.equal((await bob.client.request("share.invite", { shareId: back.share.id, login: "alice" })).autoAccepted, false);
});

test("contacts are people shared with and people whose share was accepted", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob, carol] = [await relay.node("alice"), await relay.node("bob"), await relay.node("carol")];
  const { share } = await alice.client.request("share.create", { kind: "project", title: "P", projectName: "P", gitRemoteUrl: "git@x:y.git" });
  for (const login of ["bob", "carol"]) await alice.client.request("share.invite", { shareId: share.id, login });
  await bob.client.request("invite.accept", { shareId: share.id });
  const contacts = async (node: typeof alice) => (await node.client.request("contacts.list")).contacts.map((user) => user.login);
  assert.deepEqual(await contacts(alice), ["bob", "carol"]);
  assert.deepEqual(await contacts(bob), ["alice"]);
  assert.deepEqual(await contacts(carol), []);
});

test("invites can be declined or withdrawn, and bad invites are refused", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const { share } = await alice.client.request("share.create", { kind: "thread", title: "T", projectName: "P", gitRemoteUrl: null });
  const shareId = share.id;
  await assert.rejects(alice.client.request("share.invite", { shareId, login: "nobody" }), failsWith("not_found"));
  await assert.rejects(alice.client.request("share.invite", { shareId, login: "alice" }), failsWith("bad_request"));

  await alice.client.request("share.invite", { shareId, login: "bob" });
  await bob.client.request("invite.decline", { shareId });
  await settle(alice, bob);
  assert.deepEqual(alice.got("share.changed").at(-1)?.share.pending, []);
  await assert.rejects(bob.client.request("invite.accept", { shareId }), failsWith("not_found"));

  assert.equal((await alice.client.request("share.invite", { shareId, login: "bob" })).autoAccepted, false);
  await alice.client.request("share.removeMember", { shareId, userId: bob.user.id });
  await settle(alice, bob);
  assert.deepEqual(bob.got("share.removed"), [{ t: "share.removed", shareId }]);
  await assert.rejects(bob.client.request("invite.accept", { shareId }), failsWith("not_found"));

  await alice.client.request("share.invite", { shareId, login: "bob" });
  await bob.client.request("invite.accept", { shareId });
  await assert.rejects(alice.client.request("share.invite", { shareId, login: "bob" }), failsWith("conflict"));
});

test("members see a share but only its owner manages it; only the owner sees pending invites", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob, carol] = [await relay.node("alice"), await relay.node("bob"), await relay.node("carol")];
  const shareId = await shareWith(alice, "project", bob);
  bob.pushes.length = 0;
  await alice.client.request("share.invite", { shareId, login: "carol" });
  await settle(alice, bob, carol);
  assert.deepEqual(bob.pushes, []);
  assert.deepEqual((await bob.client.request("share.list")).shares[0]?.pending, []);
  assert.deepEqual((await carol.client.request("invite.list")).invites[0]?.share.pending, []);

  const { client } = bob;
  await assert.rejects(client.request("share.invite", { shareId, login: "carol" }), failsWith("forbidden"));
  await assert.rejects(client.request("share.update", { shareId, title: "x" }), failsWith("forbidden"));
  await assert.rejects(client.request("share.removeMember", { shareId, userId: carol.user.id }), failsWith("forbidden"));
  await assert.rejects(client.request("share.delete", { shareId }), failsWith("forbidden"));
  await assert.rejects(alice.client.request("share.leave", { shareId }), failsWith("bad_request"));

  await alice.client.request("share.update", { shareId, title: "New" });
  await settle(alice, bob);
  assert.equal(bob.got("share.changed").at(-1)?.share.title, "New");
  assert.equal(bob.got("share.changed").at(-1)?.share.projectName, "P");
  assert.deepEqual(bob.got("share.changed").at(-1)?.share.pending, []);
});

test("a thread share has one channel, opened by its owner", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "thread", bob);
  await assert.rejects(bob.client.request("channel.open", { shareId, hostThreadId: "b", title: "" }), failsWith("forbidden"));
  const { channel } = await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "One" });
  assert.equal(channel.id, `${alice.nodeId}:a`);
  await assert.rejects(alice.client.request("channel.open", { shareId, hostThreadId: "a2", title: "" }), failsWith("conflict"));

  // Opening it again, as after a restart, is fine and refreshes the title.
  assert.equal((await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "Two" })).channel.title, "Two");
  await assert.rejects(bob.client.request("channel.update", { channelId: channel.id, title: "x" }), failsWith("forbidden"));
  await assert.rejects(bob.client.request("channel.close", { channelId: channel.id }), failsWith("forbidden"));
  await alice.client.request("channel.close", { channelId: channel.id });
  await settle(alice, bob);
  assert.deepEqual(bob.pushes.map((push) => push.t).slice(-3), ["channel.opened", "channel.updated", "channel.closed"]);

  const other = await shareWith(alice, "thread");
  await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "" });
  await assert.rejects(alice.client.request("channel.open", { shareId: other, hostThreadId: "a", title: "" }), failsWith("conflict"));
});

test("on a project share every person hosts their own channels", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "project", bob);
  await alice.client.request("channel.open", { shareId, hostThreadId: "a1", title: "" });
  await bob.client.request("channel.open", { shareId, hostThreadId: "b1", title: "" });
  await bob.client.request("channel.open", { shareId, hostThreadId: "b2", title: "" });
  const { channels } = await alice.client.request("channel.list", {});
  assert.deepEqual(channels.map((channel) => channel.id).sort(), ["node-alice-1:a1", "node-bob-1:b1", "node-bob-1:b2"]);
});

test("frames go from the host to everyone else, and from everyone else to the host only", async (t) => {
  const relay = await startTestRelay(t);
  const alice = await relay.node("alice");
  const alice2 = await relay.node("alice", "node-alice-2");
  const [bob, carol] = [await relay.node("bob"), await relay.node("carol")];
  const all = [alice, alice2, bob, carol];
  const shareId = await shareWith(alice, "thread", bob, carol);
  const { channel } = await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "" });
  const payloads = () => all.map((node) => node.got("frame").map((frame) => frame.payload));

  alice.client.sendFrame(channel.id, "to all");
  await settle(...all);
  assert.deepEqual(payloads(), [[], ["to all"], ["to all"], ["to all"]]);
  alice.client.sendFrame(channel.id, "to bob", bob.nodeId);
  bob.client.sendFrame(channel.id, "from bob");
  carol.client.sendFrame(channel.id, "from carol", bob.nodeId); // toNodeId is the host's privilege
  alice2.client.sendFrame(channel.id, { from: { user: carol.user } }); // cannot pretend to be someone else
  await settle(...all);
  assert.deepEqual(payloads().slice(1), [["to all"], ["to all", "to bob"], ["to all"]]);
  assert.deepEqual(
    alice.got("frame").map((frame) => [frame.from.user.login, frame.from.nodeId, frame.payload]).sort(),
    [["alice", "node-alice-2", { from: { user: carol.user } }], ["bob", "node-bob-1", "from bob"], ["carol", "node-carol-1", "from carol"]],
  );
});

test("frames keep their order", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "thread", bob);
  const { channel } = await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "" });
  for (let i = 0; i < 500; i++) alice.client.sendFrame(channel.id, i);
  await settle(alice, bob);
  assert.deepEqual(bob.got("frame").map((frame) => frame.payload), Array.from({ length: 500 }, (_, i) => i));
});

test("presence reaches nodes that share something, and share.nodes shows who is online", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob, stranger] = [await relay.node("alice"), await relay.node("bob"), await relay.node("stranger")];
  const shareId = await shareWith(alice, "project", bob);
  const online = async () => (await alice.client.request("share.nodes", { shareId })).nodes.map((node) => [node.id, node.online]);
  assert.deepEqual(await online(), [[alice.nodeId, true], [bob.nodeId, true]]);

  const bob2 = await relay.node("bob", "node-bob-2");
  await settle(alice, bob, stranger);
  assert.deepEqual(alice.got("presence"), [{ t: "presence", nodeId: "node-bob-2", userId: bob.user.id, online: true }]);
  await bob2.client.close();
  await settle(alice, bob, stranger);
  assert.equal(alice.got("presence").at(-1)?.online, false);
  assert.equal(bob.got("presence").length, 2);
  assert.deepEqual(stranger.pushes, []);
  assert.deepEqual(await online(), [[alice.nodeId, true], [bob.nodeId, true], ["node-bob-2", false]]);
});

test("blobs are stored per target node, replaced by name, and survive a relay restart", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "project", bob);
  const put = (name: string, ciphertext: string) => alice.client.request("blob.put", { shareId, toNodeId: bob.nodeId, name, ciphertext });
  await put(".env", "b25l");
  await put(".env", "dHdv");
  await settle(alice, bob);
  assert.deepEqual(bob.got("blob.available")[0], { t: "blob.available", shareId, name: ".env", fromNodeId: alice.nodeId });
  assert.deepEqual(await alice.client.request("blob.list", { shareId }), { blobs: [] });
  assert.equal(await alice.client.request("blob.get", { shareId, name: ".env" }), null);

  await relay.restart(() => until(() => bob.client.state !== "online", "Bob to notice"));
  await bob.client.whenOnline();
  assert.equal((await bob.client.request("blob.list", { shareId })).blobs.length, 1);
  const blob = await bob.client.request("blob.get", { shareId, name: ".env" });
  assert.equal(blob?.ciphertext, "dHdv");
  assert.equal(blob?.fromNodeId, alice.nodeId);
});

test("a blob at the limit is stored; one byte more is refused with too_large", async (t) => {
  const relay = await startTestRelay(t);
  const alice = await relay.node("alice");
  const shareId = await shareWith(alice, "project");
  const put = (bytes: number) =>
    alice.client.request("blob.put", { shareId, toNodeId: alice.nodeId, name: "big", ciphertext: Buffer.alloc(bytes).toString("base64") });
  await put(MAX_BLOB_BYTES);
  await assert.rejects(put(MAX_BLOB_BYTES + 1), failsWith("too_large"));
  await assert.rejects(
    alice.client.request("blob.put", { shareId, toNodeId: alice.nodeId, name: "x", ciphertext: "not base64!" }),
    failsWith("bad_request"),
  );
  assert.equal((await alice.client.request("blob.get", { shareId, name: "big" }))?.ciphertext.length, Math.ceil(MAX_BLOB_BYTES / 3) * 4);
});

test("a node that changes its key loses blobs sealed to the old one", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "project", bob);
  await alice.client.request("blob.put", { shareId, toNodeId: bob.nodeId, name: ".env", ciphertext: "b25l" });
  await bob.client.close();
  const again = await relay.node("bob", bob.nodeId); // the helper makes new keys
  assert.deepEqual((await again.client.request("blob.list", { shareId })).blobs, []);
  const nodes = (await alice.client.request("share.nodes", { shareId })).nodes;
  assert.equal(nodes.find((node) => node.id === bob.nodeId)?.publicKey, again.keys.publicKey);
});

