import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { open, seal } from "../../bb-plugin-link/src/protocol/crypto.ts";
import { settle, startTestRelay, until } from "./helpers.ts";

test("two people share a project, a third stays outside, and the relay restarts midway", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob, eve] = [await relay.node("alice"), await relay.node("bob"), await relay.node("eve")];

  const { share } = await alice.client.request("share.create", {
    kind: "project", title: "shop", projectName: "shop", gitRemoteUrl: "git@example.com:shop.git",
  });
  await alice.client.request("share.invite", { shareId: share.id, login: "bob" });
  await until(() => bob.got("invite.received").length === 1, "the invite");
  await bob.client.request("invite.accept", { shareId: share.id });

  // Alice sends a secret file sealed for Bob's node.
  const secret = randomBytes(3 * 1024 * 1024);
  const { nodes } = await alice.client.request("share.nodes", { shareId: share.id });
  const target = nodes.find((node) => node.userId === bob.user.id)!;
  await alice.client.request("blob.put", {
    shareId: share.id, toNodeId: target.id, name: "certs/key.pem", ciphertext: seal(secret, target.publicKey),
  });
  await until(() => bob.got("blob.available").length === 1, "the blob");
  const blob = await bob.client.request("blob.get", { shareId: share.id, name: "certs/key.pem" });
  assert.ok(secret.equals(open(blob!.ciphertext, bob.keys.privateKey)));

  // Bob hosts a thread; both sides talk.
  const { channel } = await bob.client.request("channel.open", { shareId: share.id, hostThreadId: "thr_1", title: "Cart bug" });
  await until(() => alice.got("channel.opened").length === 1, "the channel");
  bob.client.sendFrame(channel.id, { rows: ["hello"] });
  alice.client.sendFrame(channel.id, { say: "hi" });
  await until(() => alice.got("frame").length === 1 && bob.got("frame").length === 1, "frames both ways");
  assert.deepEqual(alice.got("frame")[0]?.from, { user: bob.user, nodeId: bob.nodeId });

  // While the relay is down nothing can be sent; afterwards everyone is back without help.
  const states: string[] = [];
  alice.client.onStateChange((state) => states.push(state));
  await relay.restart(async () => {
    await until(() => [alice, bob, eve].every((node) => node.client.state !== "online"), "clients to notice");
    assert.equal(alice.client.sendFrame(channel.id, "lost"), false);
    await assert.rejects(alice.client.request("share.list"), { code: "offline" });
  });
  await Promise.all([alice, bob, eve].map((node) => node.client.whenOnline()));
  assert.equal(states[0], "offline");
  assert.equal(states.at(-1), "online");
  assert.deepEqual((await alice.client.request("channel.list", {})).channels, [channel]);
  bob.client.sendFrame(channel.id, "after restart");
  await until(() => alice.got("frame").length === 2, "a frame after the restart");

  await settle(alice, bob, eve);
  assert.deepEqual(eve.pushes, []);
  assert.deepEqual(await eve.client.request("share.list"), { shares: [] });
  assert.deepEqual(await eve.client.request("contacts.list"), { contacts: [] });
});
