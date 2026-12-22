import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import { generateKeyPair } from "../../bb-plugin-link/src/protocol/crypto.ts";
import { MAX_MESSAGE_BYTES, PROTOCOL_VERSION } from "../../bb-plugin-link/src/protocol/messages.ts";
import type { Fetch } from "../src/github.ts";
import { startRelay } from "../src/server.ts";
import { failsWith, post, settle, shareWith, startTestRelay } from "./helpers.ts";

/** A bare socket, for talking to the relay in ways the client would not. */
async function rawSocket(t: TestContext, url: string, token: string, autoPong = true) {
  const socket = new WebSocket(`${url.replace("http", "ws")}/ws`, { headers: { authorization: `Bearer ${token}` }, autoPong });
  t.after(() => socket.terminate());
  const inbox: Record<string, unknown>[] = [];
  const waiting: ((message: Record<string, unknown>) => void)[] = [];
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString()) as Record<string, unknown>;
    const next = waiting.shift();
    if (next) next(message);
    else inbox.push(message);
  });
  const closed = new Promise<number>((resolve) => socket.once("close", resolve));
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  const next = () => new Promise<Record<string, unknown>>((resolve) => {
    const message = inbox.shift();
    if (message) resolve(message);
    else waiting.push(resolve);
  });
  return {
    socket, closed, next,
    ask(message: unknown) {
      socket.send(typeof message === "string" ? message : JSON.stringify(message));
      return next();
    },
  };
}
const hello = (extra: object = {}) => ({
  t: "hello", rid: "1", protocolVersion: PROTOCOL_VERSION, nodeId: "node-raw-1", nodeName: "raw", publicKey: generateKeyPair().publicKey, ...extra,
});

test("healthz, unknown paths and malformed bodies", async (t) => {
  const { relay } = await startTestRelay(t);
  assert.deepEqual(await (await fetch(`${relay.url}/healthz`)).json(), {
    ok: true, protocolVersion: PROTOCOL_VERSION, auth: { dev: true, github: false },
  });
  assert.equal((await fetch(`${relay.url}/nope`)).status, 404);
  assert.equal((await post(relay.url, "/auth/dev", "{")).status, 400);
  assert.equal((await post(relay.url, "/auth/dev", { login: "no spaces" })).status, 400);
  assert.equal((await post(relay.url, "/auth/dev", { login: "x".repeat(20_000) })).status, 413);
  assert.equal((await post(relay.url, "/auth/github/start", {})).status, 404);
});

test("the socket needs a valid token", async (t) => {
  const { relay } = await startTestRelay(t);
  await assert.rejects(rawSocket(t, relay.url, "rly_wrong"), /401/);
  await assert.rejects(rawSocket(t, relay.url, ""), /401/);
});

test("tokens are stored hashed", async (t) => {
  const relay = await startTestRelay(t);
  const { token } = await relay.signIn("alice");
  const db = new DatabaseSync(relay.options.dbPath, { readOnly: true });
  const rows = db.prepare("SELECT * FROM tokens").all();
  db.close();
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(token));
});

test("hello comes first and is checked", async (t) => {
  const relay = await startTestRelay(t);
  const { token } = await relay.signIn("alice");
  const raw = await rawSocket(t, relay.relay.url, token);
  assert.equal((await raw.ask({ t: "share.list", rid: "0" })).code, "bad_request");
  assert.equal((await raw.ask(hello({ nodeId: "has:colon" }))).code, "bad_request");
  assert.equal((await raw.ask(hello({ publicKey: "AAAA" }))).code, "bad_request");
  assert.equal((await raw.ask(hello())).t, "ok");
  assert.equal((await raw.ask(hello({ nodeId: "node-raw-2" }))).code, "bad_request");

  const old = await rawSocket(t, relay.relay.url, token);
  assert.equal((await old.ask(hello({ protocolVersion: 999 }))).code, "unsupported_version");
  assert.equal(await old.closed, 1008);
});

test("garbage gets an error and leaves the connection usable", async (t) => {
  const relay = await startTestRelay(t);
  const raw = await rawSocket(t, relay.relay.url, (await relay.signIn("alice")).token);
  await raw.ask(hello());
  for (const garbage of [
    "{", "[]", "null", "7", { t: "share.list" }, { t: "nope", rid: "a" }, { t: "constructor", rid: "a" }, { rid: "a" },
    { t: "share.create", rid: "a", kind: "other", title: "", projectName: "", gitRemoteUrl: null },
    { t: "share.create", rid: "a", kind: "thread", title: 5, projectName: "", gitRemoteUrl: null },
    { t: "user.lookup", rid: "a", login: { $ne: null } },
  ]) {
    assert.equal((await raw.ask(garbage)).code, "bad_request", JSON.stringify(garbage));
  }
  for (const frame of [{ t: "frame" }, { t: "frame", channelId: 5 }, { t: "frame", channelId: "x:y", payload: 1 }]) raw.socket.send(JSON.stringify(frame));
  assert.equal((await raw.ask({ t: "share.list", rid: "z" })).rid, "z");
});

test("oversized messages, silence before hello, and dead connections are cut", async (t) => {
  const relay = await startTestRelay(t, { pingIntervalMs: 40, helloTimeoutMs: 150 });
  const { token } = await relay.signIn("alice");
  const big = await rawSocket(t, relay.relay.url, token);
  await big.ask(hello({ nodeId: "node-raw-big" }));
  big.socket.on("error", () => {});
  big.socket.send(Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x20), { binary: false });
  assert.ok([1006, 1009].includes(await big.closed));

  assert.equal(await (await rawSocket(t, relay.relay.url, token)).closed, 1008);

  const live = await rawSocket(t, relay.relay.url, token);
  await live.ask(hello({ nodeId: "node-raw-live" }));
  const dead = await rawSocket(t, relay.relay.url, token, false); // never answers pings
  await dead.ask(hello({ nodeId: "node-raw-dead" }));
  assert.equal(await dead.closed, 1006);
  assert.equal(live.socket.readyState, WebSocket.OPEN);
});

test("a second connection with the same node id replaces the first, with no offline blip", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  await shareWith(alice, "thread", bob);
  await settle(alice, bob);
  bob.pushes.length = 0;
  const raw = await rawSocket(t, relay.relay.url, alice.token);
  let state = "";
  alice.client.onStateChange((next) => (state = next));
  await raw.ask(hello({ nodeId: alice.nodeId, publicKey: alice.keys.publicKey }));
  while (state !== "offline") await new Promise((resolve) => setTimeout(resolve, 5));
  await alice.client.close();
  await settle(bob);
  assert.ok(bob.got("presence").every((push) => push.online));
});

test("logs are one line of JSON per event and never hold content", async (t) => {
  const lines: string[] = [];
  const relay = await startTestRelay(t, { log: (event, fields) => lines.push(JSON.stringify({ event, ...fields })) });
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  const shareId = await shareWith(alice, "project", bob);
  const { channel } = await alice.client.request("channel.open", { shareId, hostThreadId: "a", title: "TITLE-MARK" });
  alice.client.sendFrame(channel.id, "FRAME-MARK");
  await alice.client.request("blob.put", { shareId, toNodeId: bob.nodeId, name: "NAME-MARK", ciphertext: "QkxPQi1NQVJL" });
  await assert.rejects(alice.client.request("blob.put", { shareId, toNodeId: "nope", name: "NAME-MARK", ciphertext: "QkxPQi1NQVJL" }));
  await settle(alice, bob);
  const all = lines.join("\n");
  assert.match(all, /blob\.put/);
  assert.doesNotMatch(all, /MARK|QkxPQi/);
  assert.ok(!all.includes(alice.token));
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Plays GitHub: answers the token endpoint from a script, then serves the profile. */
function fakeGitHub(tokenReplies: object[], profile: () => Response): { fetch: Fetch; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push(url);
      if (url.endsWith("/login/device/code")) {
        assert.equal(JSON.parse(init.body!).client_id, "client-1");
        return json({ device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 0 });
      }
      if (url.endsWith("/login/oauth/access_token")) {
        assert.equal(JSON.parse(init.body!).device_code, "dc");
        return json(tokenReplies.shift());
      }
      assert.equal(url, "https://api.github.com/user");
      assert.equal(init.headers.authorization, "Bearer gho_x");
      return profile();
    },
  };
}
const octocat = { id: 42, login: "octocat", name: "Octo Cat", avatar_url: "https://a/o.png" };

test("GitHub device flow: pending, a hiccup, done", async (t) => {
  let hiccup = true;
  const github = fakeGitHub([{ error: "authorization_pending" }, { access_token: "gho_x" }], () => {
    if (!hiccup) return json(octocat);
    hiccup = false;
    return json({}, 500);
  });
  const { relay } = await startTestRelay(t, { devAuth: false, githubClientId: "client-1", githubFetch: github.fetch });
  const started = await post(relay.url, "/auth/github/start", {});
  assert.equal(started.body.userCode, "ABCD-1234");
  assert.ok(!JSON.stringify(started.body).includes("dc\""), "the device code stays on the relay");
  const poll = () => post(relay.url, "/auth/github/poll", { handle: started.body.handle });
  assert.deepEqual((await poll()).body, { status: "pending" });
  assert.equal((await poll()).status, 502);
  const done = await poll();
  assert.equal(done.body.status, "done");
  assert.deepEqual(done.body.user, { id: "gh_42", login: "octocat", name: "Octo Cat", avatarUrl: "https://a/o.png" });
  const raw = await rawSocket(t, relay.url, done.body.token as string);
  assert.equal((await raw.ask(hello())).t, "ok");
  assert.deepEqual((await poll()).body, { status: "expired" }, "a handle works once");
  assert.equal((await post(relay.url, "/auth/dev", { login: "octocat" })).status, 404);
});

test("GitHub device flow: denied, expired, slow down", async (t) => {
  const github = fakeGitHub([{ error: "access_denied" }, { error: "expired_token" }, { error: "slow_down", interval: 10 }], () => json(octocat));
  const { relay } = await startTestRelay(t, { devAuth: false, githubClientId: "client-1", githubFetch: github.fetch });
  const outcome = async () => {
    const { handle } = (await post(relay.url, "/auth/github/start", {})).body;
    return { handle, status: (await post(relay.url, "/auth/github/poll", { handle })).body.status };
  };
  assert.equal((await outcome()).status, "denied");
  assert.equal((await outcome()).status, "expired");
  const { handle, status } = await outcome();
  assert.equal(status, "pending");
  const calls = github.calls.length;
  assert.deepEqual((await post(relay.url, "/auth/github/poll", { handle })).body, { status: "pending" });
  assert.equal(github.calls.length, calls, "a too-early poll is not passed on to GitHub");
});

test("dev sign-ins stop working once the relay runs with GitHub", async (t) => {
  const relay = await startTestRelay(t);
  const { token } = await relay.signIn("octocat");
  relay.options.devAuth = false;
  relay.options.githubClientId = "client-1";
  relay.options.githubFetch = fakeGitHub([{ access_token: "gho_x" }], () => json(octocat)).fetch;
  await relay.restart();
  await assert.rejects(rawSocket(t, relay.relay.url, token), /401/);
  // The real octocat gets the login even though a dev user held it.
  const { handle } = (await post(relay.relay.url, "/auth/github/start", {})).body;
  const done = (await post(relay.relay.url, "/auth/github/poll", { handle })).body;
  const raw = await rawSocket(t, relay.relay.url, done.token as string);
  await raw.ask(hello());
  assert.equal(((await raw.ask({ t: "user.lookup", rid: "2", login: "octocat" })).result as { user: { id: string } }).user.id, "gh_42");
});

test("dev sign-in and GitHub cannot be combined", async () => {
  await assert.rejects(startRelay({ dbPath: ":memory:", port: 0, devAuth: true, githubClientId: "x" }), /cannot be combined/);
});

test("unknown users are not found by lookup, known ones are, ignoring case", async (t) => {
  const relay = await startTestRelay(t);
  const [alice, bob] = [await relay.node("alice"), await relay.node("bob")];
  assert.deepEqual(await alice.client.request("user.lookup", { login: "Bob" }), { user: bob.user });
  assert.deepEqual(await alice.client.request("user.lookup", { login: "ghost" }), { user: null });
  await assert.rejects(alice.client.request("user.lookup", { login: "" }), failsWith("bad_request"));
});
