import assert from "node:assert/strict";
import { test } from "node:test";
import { createSections } from "../src/control/sections.ts";
import { createShareStore } from "../src/control/share-store.ts";
import { channelOf, control, failure, shareOf } from "./control-fakes.ts";
import { ana, ben, cat, tick, until } from "./fakes.ts";

const names = (people: { login: string }[] | undefined) => people?.map((entry) => entry.login);

async function owner() {
  const bb = control(ana);
  bb.online();
  await until(() => bb.relay.called("contacts.list").length > 0 && bb.published.includes("account"), "ana is in sync");
  return bb;
}

test("first share creates the share and its channel, streams, then invites", async () => {
  const bb = await owner();
  const state = await bb.shares.share("t1", "@Ben");
  const order = bb.relay.calls.map((call) => call.type).filter((type) => /^(user|share|channel)\.(lookup|create|open|invite)$/.test(type));
  assert.deepEqual(order, ["user.lookup", "share.create", "channel.open", "share.invite"]);
  assert.deepEqual(bb.relay.called("share.create")[0], { kind: "thread", title: "Fix checkout", projectName: "storefront", gitRemoteUrl: null });
  assert.deepEqual([...bb.plane.hosting], [["t1", "node-ana:t1"]]);
  assert.deepEqual([state.role, names(state.people), names(state.pending), state.canManage], ["host", ["ana"], ["ben"], true]);

  await bb.shares.share("t1", "cat");
  assert.equal(bb.relay.called("share.create").length, 1, "the second person joins the same share");
});

test("two shares of one thread at the same moment make one share", async () => {
  const bb = await owner();
  await Promise.all([bb.shares.share("t1", "ben"), bb.shares.share("t1", "cat")]);
  assert.equal(bb.relay.called("share.create").length, 1);
  assert.deepEqual(names(bb.shares.linked()[0]?.pending), ["ben", "cat"]);
});

test("mistakes get a short message and leave nothing behind", async () => {
  const bb = await owner();
  await assert.rejects(bb.shares.share("t1", "nobody"), /No one with the username "nobody"/);
  await assert.rejects(bb.shares.share("t1", "ANA"), /That's you/);
  await assert.rejects(bb.shares.share("t9", "ben"), /does not exist/);
  assert.equal(bb.relay.called("share.create").length, 0);
  await bb.shares.share("t1", "ben");
  await assert.rejects(bb.shares.share("t1", "ben"), /Ben is already invited/);

  bb.relay.setState("offline");
  await assert.rejects(bb.shares.share("t1", "cat"), /Not connected to the relay/);
  assert.equal((await bb.shares.threadState("t1")).cannotShareReason, "Not connected to the relay. Try again in a moment.");
  bb.signedIn.user = null;
  assert.deepEqual(await bb.shares.threadState("t1"), { state: null, canShare: false, cannotShareReason: "Sign in to share threads." });
});

test("an invite that fails takes the new share back", async () => {
  const bb = await owner();
  bb.relay.answers["share.invite"] = () => {
    throw failure("internal", "The relay hit an internal error");
  };
  await assert.rejects(bb.shares.share("t1", "ben"), /internal error/);
  assert.equal(bb.relay.world.shares.length, 0);
  assert.equal(bb.plane.hosting.size, 0);
  assert.deepEqual(bb.shares.linked(), []);
});

test("removing the last person deletes the share; removing one of two does not", async () => {
  const bb = await owner();
  await bb.shares.share("t1", "ben");
  await bb.shares.share("t1", "cat");
  const state = await bb.shares.removePerson("t1", ben.id);
  assert.deepEqual(names(state?.pending), ["cat"]);
  assert.equal(await bb.shares.removePerson("t1", cat.id), null);
  assert.equal(bb.relay.world.shares.length, 0);
  assert.equal(bb.plane.hosting.size, 0);
});

test("when the last person leaves or declines, the share is closed", async () => {
  const bb = await owner();
  await bb.shares.share("t1", "ben");
  bb.relay.world.shares[0]!.pending = [];
  bb.relay.push("share.changed", { share: bb.relay.world.shares[0]! });
  await until(() => bb.relay.called("share.delete").length === 1, "the share is deleted");
  assert.equal(bb.plane.hosting.size, 0);
});

test("a rename reaches the relay, a deleted thread closes its share", async () => {
  const bb = await owner();
  await bb.shares.share("t1", "ben");
  bb.threads.get("t1")!.title = "Fix checkout totals";
  bb.shares.localThreadChanged("t1");
  await until(() => bb.relay.called("share.update").length === 1, "the share is renamed");
  assert.equal(bb.relay.world.channels[0]!.title, "Fix checkout totals");
  bb.threads.delete("t1");
  bb.shares.localThreadChanged("t1");
  await until(() => bb.relay.world.shares.length === 0, "the share is deleted");
  assert.equal(bb.plane.hosting.size, 0);
});

test("accepting an invite mirrors its thread in the section of project and owner", async () => {
  const bb = control(ben);
  const share = shareOf("s1", ana, []);
  bb.relay.world.channels = [channelOf("s1", "node-ana", ana.id, "t7", "Hello")];
  bb.relay.world.invites = [{ share, from: ana, createdAt: 5 }];
  bb.relay.answers["channel.list"] = () => ({ channels: [] });
  bb.online();
  await until(() => bb.shares.invites().length === 1, "the invite is listed");
  assert.deepEqual(bb.shares.invites()[0], { shareId: "s1", kind: "thread", title: "T", projectName: "storefront", from: ana, createdAt: 5 });

  await bb.shares.accept("s1");
  const [mirror] = bb.plane.mirrors.values();
  assert.deepEqual([mirror?.channelId, mirror?.title, mirror?.sectionId], ["node-ana:t7", "Hello", "storefront/ana"]);
  assert.equal(bb.shares.invites().length, 0);
  const [state] = bb.shares.linked();
  assert.deepEqual([state?.role, names(state?.people), state?.canManage], ["mirror", ["ana", "ben"], false]);
  assert.match((await bb.shares.threadState("mirror-1")).cannotShareReason ?? "", /Only Ana can share/);
  await assert.rejects(bb.shares.accept("gone"), /withdrawn/);
});

async function guest() {
  const bb = control(ben);
  bb.online();
  await until(() => bb.published.includes("account"), "ben is in sync");
  const share = shareOf("s1", ana, [ben]);
  const channel = channelOf("s1", "node-ana", ana.id, "t7");
  bb.relay.world.shares = [share];
  bb.relay.world.channels = [channel];
  bb.relay.world.nodes = [{ id: "node-ana", userId: ana.id, name: "a", publicKey: "", online: true }];
  bb.relay.push("share.changed", { share });
  bb.relay.push("channel.opened", { channel });
  await until(() => bb.plane.mirrors.size === 1, "the mirror exists");
  return { ...bb, share, channel };
}

test("a share from someone accepted before appears without an invite", async () => {
  const bb = await guest();
  assert.equal(bb.shares.invites().length, 0);
  assert.equal(bb.shares.linked().length, 1);
  await until(() => bb.nodes.some((node) => node.id === "node-ana" && node.online), "ana's presence is read");
});

test("being removed ends the mirror; being added again takes the same thread up", async () => {
  const bb = await guest();
  bb.relay.push("share.removed", { shareId: "s1" });
  await until(() => bb.plane.mirrors.get("mirror-1")!.ended, "the mirror ends");
  const [copy, ...others] = bb.shares.linked();
  assert.deepEqual([copy?.ended, copy?.host.login, copy?.canManage, others.length], [true, "ana", false, 0], "the UI is told it ended");
  assert.match((await bb.shares.threadState("mirror-1")).cannotShareReason ?? "", /copy of a thread Ana no longer shares/);

  bb.relay.push("share.changed", { share: bb.share });
  bb.relay.push("channel.opened", { channel: bb.channel });
  await until(() => !bb.plane.mirrors.get("mirror-1")!.ended, "the mirror goes on");
  assert.equal(bb.shares.linked()[0]?.ended, undefined);
  assert.equal(bb.plane.mirrors.size, 1);
});

test("changes missed while away are made up for after the reconnect", async () => {
  const bb = await guest();
  bb.relay.setState("offline");
  const second = shareOf("s2", cat, [ben]);
  bb.relay.world.shares = [second];
  bb.relay.world.channels = [channelOf("s2", "node-cat", cat.id, "t8")];
  bb.relay.world.invites = [{ share: shareOf("s3", cat, []), from: cat, createdAt: 1 }];
  await tick(20);
  assert.equal(bb.shares.linked().length, 1, "nothing is taken away while the relay cannot be asked");
  bb.relay.setState("online");
  await until(() => bb.plane.mirrors.size === 2, "the new share is mirrored");
  assert.equal(bb.plane.mirrors.get("mirror-1")!.ended, true);
  assert.deepEqual(names(bb.shares.linked().filter((state) => !state.ended).map((state) => state.host)), ["cat"]);
  assert.equal(bb.shares.invites().length, 1);
});

test("a push that arrives while the lists are read is not overwritten by an older answer", async () => {
  const bb = await guest();
  bb.relay.setState("offline");
  const answered = bb.relay.answers["channel.list"]!;
  bb.relay.answers["channel.list"] = (params) => {
    const answer = structuredClone(answered(params));
    setTimeout(() => bb.relay.push("share.removed", { shareId: "s1" }), 1);
    return answer;
  };
  bb.relay.setState("online");
  await until(() => bb.plane.mirrors.get("mirror-1")!.ended, "the mirror ends");
});

test("a mirror that cannot be created is tried again", async () => {
  const bb = control(ben);
  bb.online();
  await until(() => bb.published.includes("account"), "ben is in sync");
  bb.plane.failCreate(1);
  bb.relay.push("share.changed", { share: shareOf("s1", ana, [ben]) });
  bb.relay.push("channel.opened", { channel: channelOf("s1", "node-ana", ana.id, "t7") });
  await until(() => bb.plane.mirrors.size === 1, "the second try works", 6000);
});

test("deleting a mirror leaves the share, also when the relay was away", async () => {
  const bb = await guest();
  bb.relay.setState("offline");
  bb.plane.mirrors.delete("mirror-1");
  bb.shares.mirrorDeleted("node-ana:t7");
  assert.deepEqual(bb.shares.linked(), []);
  bb.relay.setState("online");
  await until(() => bb.relay.called("share.leave").length === 1, "the relay is told");
  await tick(20);
  assert.equal(bb.plane.mirrors.size, 0, "it does not come back");
});

test("after a restart shares are known before the relay answers, but not to another account", async () => {
  const bb = await guest();
  const again = control(ben, { db: bb.db, plane: bb.plane });
  assert.equal(again.shares.linked().length, 1);
  again.signedIn.user = cat;
  const [copy] = again.shares.linked();
  assert.deepEqual([copy?.host.login, copy?.shareId, copy?.hostOnline, names(copy!.people)], ["ana", "", false, ["ana"]], "only whose copy it is");
});

test("a thread one hosts on another computer is not mirrored here", async () => {
  const bb = control(ana);
  bb.relay.world.shares = [shareOf("s1", ana, [ben])];
  bb.relay.world.channels = [channelOf("s1", "node-ana-laptop", ana.id, "t7")];
  bb.online();
  await until(() => bb.published.includes("account"), "ana is in sync");
  await tick(20);
  assert.equal(bb.plane.mirrors.size + bb.plane.hosting.size, 0);
  assert.equal(bb.relay.called("share.delete").length, 0);
});

test("sections: one per owner and project, remade when removed, apart for namesakes", async () => {
  const bb = control(ben);
  const list: { id: string; name: string }[] = [];
  const api = {
    list: async () => [...list],
    create: async ({ name }: { name: string }) => {
      list.push({ id: `sec${list.length + 1}-${name}`, name });
      return list.at(-1)!;
    },
    remove: async (id: string) => void list.splice(list.findIndex((section) => section.id === id), 1),
    isEmpty: async (id: string) => !full.has(id),
  };
  const full = new Set<string>();
  const sections = createSections(api, createShareStore(bb.db as never));
  const anaLopez = { ...ana, name: "Ana Lopez" };
  const first = await sections.sectionFor(anaLopez, "storefront");
  assert.equal(await sections.sectionFor(anaLopez, "storefront"), first);
  await sections.sectionFor({ ...ana, id: "u-ana2", login: "ana2", name: "Ana Ruiz" }, "storefront");
  assert.deepEqual(list.map((section) => section.name), ["storefront · Ana", "storefront · Ana Ruiz (@ana2)"]);
  list.shift();
  await sections.sectionFor(anaLopez, "storefront");
  assert.equal(list.at(-1)?.name, "storefront · Ana");

  // A section the person already had is used, and is theirs to remove.
  list.push({ id: "theirs", name: "docs · Ana" });
  assert.equal(await sections.sectionFor(anaLopez, "docs"), "theirs");
  full.add(list.find((section) => section.name === "storefront · Ana")!.id);
  await sections.removeEmpty();
  assert.deepEqual(list.map((section) => section.name), ["storefront · Ana", "docs · Ana"]);
  full.clear();
  await sections.removeEmpty();
  assert.deepEqual(list.map((section) => section.name), ["docs · Ana"]);
});
