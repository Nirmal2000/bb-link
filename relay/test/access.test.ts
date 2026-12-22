import assert from "node:assert/strict";
import { test } from "node:test";
import { RelayClient } from "../../bb-plugin-link/src/relay-client.ts";
import { generateKeyPair } from "../../bb-plugin-link/src/protocol/crypto.ts";
import type { Fetch } from "../src/github.ts";
import { post, startTestRelay, until } from "./helpers.ts";

const signOut = (url: string, token: string) =>
  fetch(`${url}/auth/signout`, { method: "POST", headers: { authorization: `Bearer ${token}` } });

/** A GitHub on which everyone approves at once. */
const githubAs = (login: string): Fetch => async (url) =>
  Response.json(
    url.endsWith("/device/code")
      ? { device_code: "d", user_code: "AB-CD", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 0 }
      : url.endsWith("/access_token")
        ? { access_token: "gho_x" }
        : { id: 7, login, name: login, avatar_url: null },
  );

test("the allow-list applies to dev sign-in, whatever the case", async (t) => {
  const { relay } = await startTestRelay(t, { allowedLogins: ["Alice"] });
  assert.equal((await post(relay.url, "/auth/dev", { login: "alice" })).status, 200);
  const refused = await post(relay.url, "/auth/dev", { login: "mallory" });
  assert.equal(refused.status, 403);
  assert.match(String(refused.body.error), /mallory is not on this relay's list/);
  assert.equal(refused.body.token, undefined);
});

test("the allow-list applies to GitHub sign-in", async (t) => {
  for (const [login, status] of [["alice", 200], ["mallory", 403]] as const) {
    const { relay } = await startTestRelay(t, { devAuth: false, githubClientId: "id", githubFetch: githubAs(login), allowedLogins: ["alice"] });
    const { handle } = (await post(relay.url, "/auth/github/start", {})).body;
    const outcome = await post(relay.url, "/auth/github/poll", { handle });
    assert.equal(outcome.status, status);
    assert.equal(typeof outcome.body.token, status === 200 ? "string" : "undefined");
  }
});

test("someone taken off the list cannot connect with an old token", async (t) => {
  const relay = await startTestRelay(t);
  const bob = await relay.node("bob");
  relay.options.allowedLogins = ["alice"];
  await relay.restart();
  await until(() => bob.client.lastError?.code === "unauthorized", "bob to be refused");
});

test("sign-out revokes the token and closes its connection, and only that one", async (t) => {
  const relay = await startTestRelay(t);
  const laptop = await relay.node("alice", "node-alice-1");
  const desktop = await relay.node("alice", "node-alice-2");
  assert.equal((await signOut(relay.relay.url, laptop.token)).status, 200);
  await until(() => laptop.client.lastError?.code === "unauthorized", "the signed-out client to be refused");
  assert.equal(desktop.client.state, "online");
  assert.equal((await signOut(relay.relay.url, laptop.token)).status, 401);
  assert.equal((await signOut(relay.relay.url, "")).status, 401);

  const again = new RelayClient({
    url: relay.relay.url, token: laptop.token, nodeId: "node-alice-1", nodeName: "x", publicKey: generateKeyPair().publicKey,
  });
  again.connect();
  await assert.rejects(again.whenOnline(), (error: { code?: string }) => error.code === "unauthorized");
});
