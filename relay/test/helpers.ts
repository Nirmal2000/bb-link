import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { generateKeyPair, type NodeKeyPair } from "../../bb-plugin-link/src/protocol/crypto.ts";
import type { RelayToNode, RelayUser } from "../../bb-plugin-link/src/protocol/messages.ts";
import { RelayClient, type RelayClientOptions, type RelayPush, type RelayPushType } from "../../bb-plugin-link/src/relay-client.ts";
import { startRelay, type Relay, type RelayOptions } from "../src/server.ts";

const PUSHES: RelayPushType[] = [
  "frame", "invite.received", "share.changed", "share.removed", "channel.opened",
  "channel.updated", "channel.closed", "presence", "blob.available",
];

export interface TestNode {
  client: RelayClient;
  user: RelayUser;
  token: string;
  nodeId: string;
  keys: NodeKeyPair;
  /** Every push received so far, in order. */
  pushes: RelayToNode[];
  got<T extends RelayPushType>(type: T): RelayPush<T>[];
}

export interface TestRelay {
  relay: Relay;
  options: RelayOptions;
  /** Stops the relay and starts it again on the same port and database. */
  restart(whileDown?: () => Promise<void>): Promise<void>;
  signIn(login: string): Promise<{ token: string; user: RelayUser }>;
  node(login: string, nodeId?: string, options?: Partial<RelayClientOptions>): Promise<TestNode>;
}

export async function startTestRelay(t: TestContext, extra: Partial<RelayOptions> = {}): Promise<TestRelay> {
  const dir = mkdtempSync(join(tmpdir(), "bb-link-relay-"));
  const options: RelayOptions = { dbPath: join(dir, "relay.db"), port: 0, devAuth: true, ...extra };
  const clients: RelayClient[] = [];
  let relay = await startRelay(options);
  options.port = relay.port;
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const signIn = async (login: string) => {
    const { status, body } = await post(relay.url, "/auth/dev", { login, name: `${login} name` });
    if (status !== 200) throw new Error(`sign-in failed: ${status}`);
    return body as unknown as { token: string; user: RelayUser };
  };
  return {
    get relay() {
      return relay;
    },
    options,
    signIn,
    async restart(whileDown) {
      await relay.close();
      await whileDown?.();
      relay = await startRelay(options);
    },
    async node(login, nodeId = `node-${login}-1`, clientOptions = {}) {
      const { token, user } = await signIn(login);
      const keys = generateKeyPair();
      const client = new RelayClient({
        url: relay.url, token, nodeId, nodeName: `${login}'s computer`, publicKey: keys.publicKey,
        minBackoffMs: 20, maxBackoffMs: 200, ...clientOptions,
      });
      clients.push(client);
      const pushes: RelayToNode[] = [];
      for (const type of PUSHES) client.on(type, (push) => pushes.push(push));
      client.connect();
      await client.whenOnline();
      return {
        client, user, token, nodeId, keys, pushes,
        got: (type) => pushes.filter((push) => push.t === type) as never,
      };
    },
  };
}

export async function post(url: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/**
 * Waits until everything these nodes sent has been handled and everything sent to them has arrived.
 * The relay handles each connection's messages in order, so one round trip per node flushes what it sent
 * and a second flushes what others caused. This makes "nothing arrived" checks exact, with no sleeping.
 */
export async function settle(...nodes: TestNode[]): Promise<void> {
  for (let round = 0; round < 2; round++) {
    for (const { client } of nodes) await client.request("contacts.list");
  }
}

export async function until(condition: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function shareWith(owner: TestNode, kind: "thread" | "project", ...members: TestNode[]): Promise<string> {
  const { share } = await owner.client.request("share.create", { kind, title: "T", projectName: "P", gitRemoteUrl: null });
  for (const member of members) {
    const { autoAccepted } = await owner.client.request("share.invite", { shareId: share.id, login: member.user.login });
    if (!autoAccepted) await member.client.request("invite.accept", { shareId: share.id });
  }
  return share.id;
}

export const failsWith = (code: string) => (error: unknown) => (error as { code?: string }).code === code;
