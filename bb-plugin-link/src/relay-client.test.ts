import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { CLOSE_REPLACED, MAX_MESSAGE_BYTES } from "./protocol/messages.js";
import { RelayClient, type RelayClientOptions } from "./relay-client.js";

type Message = Record<string, unknown> & { t: string; rid: string };

/** A scripted relay: says yes to hello unless told otherwise. The full relay is tested in relay/test. */
async function setup(t: TestContext, script: {
  options?: Partial<RelayClientOptions>;
  token?: string;
  answer?: (message: Message, socket: WebSocket) => object | undefined;
  autoPong?: boolean;
} = {}) {
  const connections: { socket: WebSocket; url: string; authorization: string | undefined }[] = [];
  const server = new WebSocketServer({
    port: 0, host: "127.0.0.1", autoPong: script.autoPong ?? true,
    verifyClient: ({ req }: { req: { headers: { authorization?: string } } }) => req.headers.authorization === "Bearer good",
  });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket, request) => {
    connections.push({ socket, url: request.url!, authorization: request.headers.authorization });
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Message;
      const answer = script.answer?.(message, socket) ?? (message.t === "hello" ? { t: "ok", rid: message.rid, result: {} } : undefined);
      if (answer) socket.send(JSON.stringify(answer));
    });
  });
  const client = new RelayClient({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/base/`,
    token: script.token ?? "good", nodeId: "node-1234", nodeName: "n", publicKey: "k",
    minBackoffMs: 10, maxBackoffMs: 50, ...script.options,
  });
  t.after(async () => {
    await client.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise((resolve) => server.close(resolve));
  });
  return { client, connections, server };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("connects under the address's path with the token, and reports states", async (t) => {
  const { client, connections } = await setup(t);
  const states: string[] = [];
  client.onStateChange((state) => states.push(state));
  assert.equal(client.state, "offline");
  await assert.rejects(client.whenOnline(), { code: "offline" });
  client.connect();
  client.connect();
  await client.whenOnline();
  await client.close();
  assert.deepEqual(states, ["connecting", "online", "offline"]);
  assert.deepEqual(connections.map(({ url, authorization }) => [url, authorization]), [["/base/ws", "Bearer good"]]);
});

test("requests resolve, reject with the relay's code, and time out", async (t) => {
  const { client } = await setup(t, {
    options: { requestTimeoutMs: 60 },
    answer: ({ t: type, rid }) =>
      type === "share.list" ? { t: "ok", rid, result: { shares: [] } }
      : type === "share.delete" ? { t: "error", rid, code: "forbidden", message: "no" }
      : undefined,
  });
  await assert.rejects(client.request("share.list"), { code: "offline" });
  client.connect();
  await client.whenOnline();
  assert.deepEqual(await client.request("share.list"), { shares: [] });
  await assert.rejects(client.request("share.delete", { shareId: "s" }), { code: "forbidden", message: "no" });
  await assert.rejects(client.request("invite.list"), { code: "timeout" });
  assert.equal(client.state, "online");
});

test("reconnects after a drop, failing requests in flight", async (t) => {
  const { client, connections } = await setup(t);
  client.connect();
  await client.whenOnline();
  const inFlight = assert.rejects(client.request("share.list"), { code: "offline" });
  connections[0]!.socket.terminate();
  await inFlight;
  assert.equal(client.state, "offline");
  assert.equal(client.lastError?.code, "offline");
  assert.equal(client.sendFrame("c", 1), false);
  await client.whenOnline();
  assert.equal(client.lastError, null);
  assert.equal(connections.length, 2);
});

test("a refused token stops retrying until connect() is called again", async (t) => {
  const { client } = await setup(t, { token: "bad" });
  client.connect();
  await assert.rejects(client.whenOnline(), { code: "unauthorized" });
  await sleep(80);
  assert.equal(client.state, "offline");
  assert.equal(client.stopped, true);
  assert.equal(client.lastError?.code, "unauthorized");
  client.connect();
  await assert.rejects(client.whenOnline(), { code: "unauthorized" });
});

test("a refused hello stops retrying", async (t) => {
  const { client, connections } = await setup(t, {
    answer: ({ rid }) => ({ t: "error", rid, code: "unsupported_version", message: "old" }),
  });
  client.connect();
  await assert.rejects(client.whenOnline(), { code: "unsupported_version" });
  await sleep(80);
  assert.equal(connections.length, 1);
});

test("keeps retrying while nothing answers, and close() ends that and any wait", async (t) => {
  const { client, server } = await setup(t);
  await new Promise((resolve) => server.close(resolve));
  let attempts = 0;
  client.onStateChange((state) => (attempts += state === "connecting" ? 1 : 0));
  client.connect();
  await sleep(200);
  assert.ok(attempts >= 3, `only ${attempts} attempts`);
  const waiting = assert.rejects(client.whenOnline(), { code: "offline" });
  await client.close();
  await waiting;
  const before = attempts;
  await sleep(120);
  assert.equal(attempts, before);
});

test("being replaced by a twin waits the maximum delay", async (t) => {
  const { client, connections } = await setup(t, { options: { minBackoffMs: 1, maxBackoffMs: 400 } });
  client.connect();
  await client.whenOnline();
  connections[0]!.socket.close(CLOSE_REPLACED);
  await sleep(120);
  assert.equal(connections.length, 1);
  await client.whenOnline();
  assert.equal(connections.length, 2);
});

test("notices a relay that went silent", async (t) => {
  const { client, connections } = await setup(t, { autoPong: false, options: { pingIntervalMs: 20 } });
  client.connect();
  await client.whenOnline();
  await new Promise<void>((resolve) => client.onStateChange((state) => state === "offline" && resolve()));
  await client.whenOnline();
  assert.ok(connections.length >= 2);
});

test("typed listeners get pushes; one that throws does not stop the others", async (t) => {
  const errors: unknown[] = [];
  const { client, connections } = await setup(t, { options: { onListenerError: (error) => errors.push(error) } });
  const seen: string[] = [];
  client.on("share.removed", () => {
    throw new Error("boom");
  });
  const off = client.on("share.removed", (push) => seen.push(push.shareId));
  client.connect();
  await client.whenOnline();
  const push = (message: object) => connections[0]!.socket.send(JSON.stringify(message));
  push({ t: "share.removed", shareId: "one" });
  push({ t: "from.the.future" });
  while (seen.length < 1) await sleep(2);
  off();
  push({ t: "share.removed", shareId: "two" });
  while (errors.length < 2) await sleep(2);
  assert.deepEqual(seen, ["one"]);
});

test("a request's result is seen before pushes that follow it", async (t) => {
  const order: string[] = [];
  const { client } = await setup(t, {
    answer: ({ t: type, rid }, socket) => {
      if (type !== "share.list") return undefined;
      socket.send(JSON.stringify({ t: "ok", rid, result: { shares: [] } }));
      return { t: "share.removed", shareId: "s" };
    },
  });
  client.connect();
  await client.whenOnline();
  const pushed = new Promise<void>((resolve) => client.on("share.removed", () => (order.push("push"), resolve())));
  await client.request("share.list");
  order.push("result");
  await pushed;
  assert.deepEqual(order, ["result", "push"]);
});

test("too-large messages fail here instead of costing the connection", async (t) => {
  const { client } = await setup(t);
  client.connect();
  await client.whenOnline();
  const huge = "x".repeat(MAX_MESSAGE_BYTES);
  assert.throws(() => client.sendFrame("c", huge), { code: "too_large" });
  await assert.rejects(client.request("share.update", { shareId: "s", title: huge }), { code: "too_large" });
  assert.equal(client.state, "online");
});

test("an unusable address fails at once", async (t) => {
  const { client } = await setup(t, { options: { url: "not a url" } });
  client.connect();
  await assert.rejects(client.whenOnline(), { code: "bad_request" });
});
