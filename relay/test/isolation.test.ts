import assert from "node:assert/strict";
import { test } from "node:test";
import type { RelayChannel } from "../../bb-plugin-link/src/protocol/messages.ts";
import { failsWith, settle, shareWith, startTestRelay, type TestNode, type TestRelay } from "./helpers.ts";

/** Alice and Bob share a project with a channel each and a blob each way. */
async function sharedProject(relay: TestRelay) {
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "project", bob);
  const a = (await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "A" })).channel;
  const b = (await bob.client.request("channel.open", { shareId, hostThreadId: "b", title: "B" })).channel;
  await alice.client.request("blob.put", { shareId, toNodeId: bob.nodeId, name: ".env", ciphertext: "b25l" });
  await bob.client.request("blob.put", { shareId, toNodeId: alice.nodeId, name: ".env", ciphertext: "dHdv" });
  return { alice, bob, shareId, a, b };
}

/** Every request that names something of the share must answer exactly as if it did not exist. */
async function assertShutOut(node: TestNode, shareId: string, channels: RelayChannel[], insider: TestNode): Promise<void> {
  const { client } = node;
  const missing = "00000000-0000-0000-0000-000000000000";
  const sameAsMissing = async (attempt: (id: string) => Promise<unknown>, real: string, what: string) => {
    const outcome = (id: string) => attempt(id).then(
      () => assert.fail(`${what} succeeded`),
      (error: { code: string; message: string }) => ({ code: error.code, message: error.message }),
    );
    const [onReal, onMissing] = [await outcome(real), await outcome(missing)];
    assert.equal(onReal.code, "not_found", what);
    assert.deepEqual(onReal, onMissing, what);
  };
  await sameAsMissing((id) => client.request("share.update", { shareId: id, title: "x" }), shareId, "share.update");
  await sameAsMissing((id) => client.request("share.invite", { shareId: id, login: node.user.login }), shareId, "share.invite");
  await sameAsMissing((id) => client.request("share.removeMember", { shareId: id, userId: insider.user.id }), shareId, "share.removeMember");
  await sameAsMissing((id) => client.request("share.delete", { shareId: id }), shareId, "share.delete");
  await sameAsMissing((id) => client.request("share.leave", { shareId: id }), shareId, "share.leave");
  await sameAsMissing((id) => client.request("share.nodes", { shareId: id }), shareId, "share.nodes");
  await sameAsMissing((id) => client.request("invite.accept", { shareId: id }), shareId, "invite.accept");
  await sameAsMissing((id) => client.request("invite.decline", { shareId: id }), shareId, "invite.decline");
  await sameAsMissing((id) => client.request("channel.open", { shareId: id, hostThreadId: "x", title: "" }), shareId, "channel.open");
  await sameAsMissing((id) => client.request("channel.list", { shareId: id }), shareId, "channel.list");
  await sameAsMissing((id) => client.request("blob.list", { shareId: id }), shareId, "blob.list");
  await sameAsMissing((id) => client.request("blob.get", { shareId: id, name: ".env" }), shareId, "blob.get");
  await sameAsMissing(
    (id) => client.request("blob.put", { shareId: id, toNodeId: insider.nodeId, name: ".env", ciphertext: "ZXZpbA==" }),
    shareId, "blob.put",
  );
  for (const { id: channelId } of channels) {
    await sameAsMissing((id) => client.request("channel.update", { channelId: id, title: "x" }), channelId, "channel.update");
    await sameAsMissing((id) => client.request("channel.close", { channelId: id }), channelId, "channel.close");
  }
  assert.ok(!(await client.request("share.list")).shares.some((share) => share.id === shareId));
  assert.ok(!(await client.request("invite.list")).invites.some((invite) => invite.share.id === shareId));
  assert.ok(!(await client.request("channel.list", {})).channels.some((channel) => channel.shareId === shareId));
}

test("a stranger who knows every id gets nothing and changes nothing", async (t) => {
  const relay = await startTestRelay(t);
  const mallory = await relay.node("mallory");
  const { alice, bob, shareId, a, b } = await sharedProject(relay);
  await settle(alice, bob);
  const before = [alice.pushes.length, bob.pushes.length];

  await assertShutOut(mallory, shareId, [a, b], alice);
  for (const channel of [a, b]) {
    mallory.client.sendFrame(channel.id, "evil");
    mallory.client.sendFrame(channel.id, "evil", bob.nodeId);
  }
  await settle(mallory, alice, bob);
  assert.deepEqual([alice.pushes.length, bob.pushes.length], before);
  assert.deepEqual((await alice.client.request("share.list")).shares[0]?.members, [bob.user]);
  assert.equal((await bob.client.request("blob.get", { shareId, name: ".env" }))?.ciphertext, "b25l");

  // Everything that can happen on the share, while she is connected.
  alice.client.sendFrame(a.id, "secret");
  bob.client.sendFrame(a.id, "secret");
  alice.client.sendFrame(a.id, "secret", mallory.nodeId);
  await alice.client.request("share.update", { shareId, title: "secret" });
  await alice.client.request("channel.update", { channelId: a.id, title: "secret" });
  await assert.rejects(
    alice.client.request("blob.put", { shareId, toNodeId: mallory.nodeId, name: "x", ciphertext: "b25l" }),
    failsWith("not_found"),
  );
  await bob.client.close();
  await (await relay.node("bob")).client.close();
  await alice.client.request("share.delete", { shareId });
  await settle(alice, mallory);
  assert.deepEqual(mallory.pushes, []);
});

test("one user on two shares does not connect the people on them", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob, carol] = [await relay.node("alice"), await relay.node("bob"), await relay.node("carol")];
  const withBob = await shareWith(alice, "project", bob);
  const withCarol = await shareWith(alice, "project", carol);
  const { channel } = await alice.client.request("channel.open", { shareId: withBob, hostThreadId: "a", title: "" });
  await settle(alice, bob, carol);
  carol.pushes.length = 0;

  alice.client.sendFrame(channel.id, "for bob");
  alice.client.sendFrame(channel.id, "for bob", carol.nodeId);
  carol.client.sendFrame(channel.id, "evil");
  await bob.client.close();
  await settle(alice, carol);
  assert.deepEqual(carol.pushes, []);
  assert.deepEqual(alice.got("frame"), []);
  await assertShutOut(carol, withBob, [channel], alice);
  assert.deepEqual((await carol.client.request("share.nodes", { shareId: withCarol })).nodes.map((node) => node.id), [alice.nodeId, carol.nodeId]);
});

test("someone invited but not accepted has no access yet", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const { share } = await alice.client.request("share.create", { kind: "project", title: "", projectName: "", gitRemoteUrl: null });
  const { channel } = await alice.client.request("channel.open", { shareId: share.id, hostThreadId: "a", title: "" });
  await alice.client.request("share.invite", { shareId: share.id, login: "bob" });
  await settle(alice, bob);
  bob.pushes.length = 0;

  alice.client.sendFrame(channel.id, "secret");
  bob.client.sendFrame(channel.id, "evil");
  await alice.client.request("channel.update", { channelId: channel.id, title: "secret" });
  await (await relay.node("alice", "node-alice-2")).client.close();
  await settle(alice, bob);
  assert.deepEqual(bob.pushes, []);
  assert.deepEqual(alice.got("frame"), []);
  for (const type of ["share.nodes", "channel.list", "blob.list", "share.leave"] as const) {
    await assert.rejects(bob.client.request(type, { shareId: share.id }), failsWith("not_found"), type);
  }
});

for (const how of ["was removed", "left"] as const) {
  test(`a member who ${how} loses access at once`, async (t) => {
    const relay = await startTestRelay(t);
    const { alice, bob, shareId, a, b } = await sharedProject(relay);
    const bob2 = await relay.node("bob", "node-bob-2");
    const carol = await relay.node("carol");
    await alice.client.request("share.invite", { shareId, login: "carol" });
    await carol.client.request("invite.accept", { shareId });
    await settle(alice, bob, bob2, carol);
    for (const node of [alice, bob, bob2, carol]) node.pushes.length = 0;

    if (how === "was removed") await alice.client.request("share.removeMember", { shareId, userId: bob.user.id });
    else await bob.client.request("share.leave", { shareId });
    // Sent straight after, without waiting for Bob to notice.
    alice.client.sendFrame(a.id, "after");
    bob.client.sendFrame(a.id, "evil");
    bob.client.sendFrame(b.id, "evil");
    await settle(alice, bob, bob2, carol);

    const removed = [{ t: "share.removed", shareId }];
    assert.deepEqual(bob.pushes, how === "was removed" ? removed : []);
    assert.deepEqual(bob2.pushes, removed);
    assert.deepEqual(alice.got("frame"), []);
    assert.deepEqual(carol.got("frame").map((frame) => frame.payload), ["after"]);
    assert.deepEqual(carol.got("channel.closed"), [{ t: "channel.closed", channelId: b.id, shareId }]);
    assert.deepEqual(carol.got("share.changed").at(-1)?.share.members, [carol.user]);
    await assertShutOut(bob, shareId, [a, b], alice);
    await assert.rejects(
      alice.client.request("blob.put", { shareId, toNodeId: bob.nodeId, name: "x", ciphertext: "b25l" }),
      failsWith("not_found"),
    );

    // Blobs addressed to him are gone even if he comes back.
    await alice.client.request("share.invite", { shareId, login: "bob" });
    assert.deepEqual((await bob.client.request("blob.list", { shareId })).blobs, []);
  });
}

test("a node id cannot be taken over by another user", async (t) => {
  const relay = await startTestRelay(t);
  const alice = await relay.node("alice");
  await assert.rejects(relay.node("mallory", alice.nodeId), failsWith("forbidden"));
  await settle(alice);
  assert.equal(alice.client.state, "online");
  await alice.client.close();
  await assert.rejects(relay.node("mallory", alice.nodeId), failsWith("forbidden"), "also while she is offline");
});

test("a node reads only blobs addressed to it, not those for the same user's other node", async (t) => {
  const relay = await startTestRelay(t);
  const { bob, shareId } = await sharedProject(relay);
  const bob2 = await relay.node("bob", "node-bob-2");
  assert.equal(await bob2.client.request("blob.get", { shareId, name: ".env" }), null);
  assert.equal((await bob.client.request("blob.get", { shareId, name: ".env" }))?.ciphertext, "b25l");
});
