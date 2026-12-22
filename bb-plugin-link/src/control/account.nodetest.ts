/** The account against the real relay; GitHub is faked. Run by `npm test` in relay/. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startTestRelay, until } from "../../../relay/test/helpers.ts";
import type { Fetch } from "../../../relay/src/github.ts";
import { RelayClient } from "../relay-client.ts";
import { createAccount } from "./account.ts";
import { createRelayHttp } from "./relay-http.ts";
import type { RelayConnection } from "./relay-transport.ts";
import { createVault } from "./vault.ts";

function bbAccount(t: TestContext, dir = mkdtempSync(join(tmpdir(), "bb-link-account-"))) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let relayUrl = "";
  let client: RelayConnection | null = null;
  let selfNode: string | null = null;
  const vault = createVault(() => dir);
  const account = createAccount({
    vault,
    http: createRelayHttp(),
    relayUrl: { get: () => relayUrl, set: async (url) => void (relayUrl = url) },
    nodeId: (url, user) => `node-${Buffer.from(url + user).toString("base64url")}`,
    nodeName: "test",
    openClient: (options) => new RelayClient({ ...options, minBackoffMs: 20, maxBackoffMs: 100 }),
    onClient: (next, self) => {
      client = next;
      selfNode = self?.nodeId ?? null;
    },
    onChanged() {},
    warn() {},
  });
  const abort = new AbortController();
  const ran = account.run(abort.signal);
  t.after(() => abort.abort());
  return {
    account, vault, dir, abort, ran,
    client: () => client,
    nodeId: () => selfNode,
  };
}

function gitHub(...tokenReplies: object[]): Fetch {
  return async (url) =>
    Response.json(
      url.endsWith("/device/code")
        ? { device_code: "d", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 0.02 }
        : url.endsWith("/access_token")
          ? (tokenReplies.shift() ?? { error: "authorization_pending" })
          : { id: 7, login: "octocat", name: "Mona", avatar_url: null },
    );
}

test("developer sign-in, sign-out, and sign-in again as the same node", async (t) => {
  const { relay } = await startTestRelay(t);
  const bb = bbAccount(t);
  const status = await bb.account.signInDev(`${relay.url}/`, "@ana");
  assert.deepEqual([status.signedIn, status.connected, status.me?.login, status.relayUrl], [true, true, "ana", relay.url]);
  assert.equal(statSync(join(bb.dir, "session.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(bb.dir, "node-key.json")).mode & 0o777, 0o600);
  const { token } = bb.vault.session()!;
  const node = bb.nodeId();

  const out = await bb.account.signOut();
  assert.deepEqual([out.signedIn, out.connected, bb.client(), bb.vault.session()], [false, false, null, null]);
  const reuse = await fetch(`${relay.url}/auth/signout`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal(reuse.status, 401, "the relay has forgotten the token");

  assert.equal((await bb.account.signInDev(relay.url, "ana")).connected, true);
  assert.equal(bb.nodeId(), node);
  assert.equal((await bb.account.signInDev(relay.url, "ben")).connected, true, "another account on the same bb connects too");
});

test("what a relay offers, and errors a person can read", async (t) => {
  const { relay } = await startTestRelay(t, { allowedLogins: ["ana"] });
  const bb = bbAccount(t);
  await assert.rejects(bb.account.setRelay("http://127.0.0.1:1"), /no relay answering/);
  assert.equal(bb.account.status().relayUrl, null, "an address that does not answer is not kept");
  const known = await bb.account.setRelay(`${relay.url}/`);
  assert.deepEqual([known.relayUrl, known.devSignInAvailable, known.githubSignInAvailable, known.signedIn], [relay.url, true, false, false]);
  await assert.rejects(bb.account.signInStart(relay.url), /does not offer GitHub sign-in/);
  assert.equal(bb.account.status().devSignInAvailable, true);
  await assert.rejects(bb.account.signInDev(relay.url, "mallory"), /not on this relay's list/);
  await assert.rejects(bb.account.signInDev("", "ana"), /Enter the relay's address/);
  await assert.rejects(bb.account.signInDev("http://127.0.0.1:1", "ana"), /no relay answering/);
});

test("GitHub sign-in: the code is shown until GitHub approves", async (t) => {
  const { relay } = await startTestRelay(t, {
    devAuth: false, githubClientId: "id", githubFetch: gitHub({ error: "authorization_pending" }, { access_token: "gho" }),
  });
  const bb = bbAccount(t);
  const started = await bb.account.signInStart(relay.url);
  assert.deepEqual(started.pendingSignIn, { userCode: "WDJB-MJHT", verificationUri: "https://github.com/login/device" });
  assert.equal(started.devSignInAvailable, false);
  await until(() => bb.account.status().connected, "the sign-in to finish");
  assert.deepEqual([bb.account.status().me?.login, bb.account.status().pendingSignIn], ["octocat", null]);
});

test("GitHub sign-in: refused, not on the list, cancelled", async (t) => {
  for (const [replies, allowedLogins, reason] of [
    [[{ error: "access_denied" }], undefined, /refused on GitHub/],
    [[{ access_token: "gho" }], ["ana"], /not on this relay's list/],
  ] as const) {
    const { relay } = await startTestRelay(t, { devAuth: false, githubClientId: "id", githubFetch: gitHub(...replies), allowedLogins });
    const bb = bbAccount(t);
    await bb.account.signInStart(relay.url);
    await until(() => bb.account.status().pendingSignIn === null, "the sign-in to end");
    assert.match(bb.account.status().signInError ?? "", reason);
    assert.equal(bb.account.status().signedIn, false);
  }
  const { relay } = await startTestRelay(t, { devAuth: false, githubClientId: "id", githubFetch: gitHub({ access_token: "gho" }) });
  const bb = bbAccount(t);
  await bb.account.signInStart(relay.url);
  await bb.account.signOut();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([bb.account.status().pendingSignIn, bb.account.status().signedIn], [null, false]);
});

test("a token the relay no longer accepts signs the person out", async (t) => {
  const { relay } = await startTestRelay(t);
  const bb = bbAccount(t);
  await bb.account.signInDev(relay.url, "ana");
  const { token } = bb.vault.session()!;
  await fetch(`${relay.url}/auth/signout`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  await until(() => !bb.account.status().signedIn, "the sign-out to be noticed");
  assert.match(bb.account.status().signInError ?? "", /signed out by the relay/);
});

test("the token stays with its relay when the address changes", async (t) => {
  const { relay } = await startTestRelay(t);
  const other = (await startTestRelay(t)).relay;
  const bb = bbAccount(t);
  await bb.account.signInDev(relay.url, "ana");
  await bb.account.setRelay(other.url);
  assert.deepEqual([bb.account.status().signedIn, bb.client()], [false, null]);
  await bb.account.setRelay(relay.url);
  assert.equal(bb.account.status().signedIn, true);
  await until(() => bb.account.status().connected, "the connection to come back");
});

test("the service stops at once, connected or not", async (t) => {
  const { relay } = await startTestRelay(t);
  const bb = bbAccount(t);
  await bb.account.signInDev(relay.url, "ana");
  const from = Date.now();
  bb.abort.abort();
  await bb.ran;
  assert.ok(Date.now() - from < 1_500);

  const second = bbAccount(t);
  second.abort.abort();
  await second.ran;
});
