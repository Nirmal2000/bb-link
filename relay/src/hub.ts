import type { WebSocket } from "ws";
import {
  CLOSE_REPLACED,
  MAX_BLOB_BYTES,
  PROTOCOL_VERSION,
  type NodeToRelay,
  type RelayChannel,
  type RelayErrorCode,
  type RelayNode,
  type RelayResults,
  type RelayShare,
  type RelayToNode,
  type RelayUser,
} from "../../bb-plugin-link/src/protocol/messages.ts";
import type { Log } from "./log.ts";
import type { NodeRow, ShareRow, Store } from "./store.ts";

/** A connection this far behind is cut; it resyncs when it reconnects. */
const MAX_BACKLOG_BYTES = 64 * 1024 * 1024;
const MAX_TITLE = 2_000;
const NODE_ID = /^[A-Za-z0-9_-]{8,128}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export interface Connection {
  readonly socket: WebSocket;
  readonly user: RelayUser;
  /** Set by hello. */
  nodeId: string | null;
}
/** A connection that has said hello. */
type Ready = Connection & { nodeId: string };

class RequestError extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** A parsed message whose fields have not been checked yet. */
type Input = Record<string, unknown>;

function text(input: Input, key: string, max: number, min = 1): string {
  const value = input[key];
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new RequestError("bad_request", `"${key}" must be a string of ${min} to ${max} characters`);
  }
  return value;
}
const id = (input: Input, key: string) => text(input, key, 512);
const title = (input: Input, key: string) => text(input, key, MAX_TITLE, 0);

const notFound = (what: string) => new RequestError("not_found", `No such ${what}`);

type RequestType = Exclude<NodeToRelay["t"], "frame" | "hello">;
type Handlers = { [T in RequestType]: (from: Ready, input: Input) => RelayResults[T] };

/** Live connections plus every rule about who may do and see what. */
export class Hub {
  readonly #store: Store;
  readonly #log: Log;
  readonly #byNode = new Map<string, Ready>();
  readonly #byUser = new Map<string, Set<Ready>>();
  #stopped = false;

  constructor(store: Store, log: Log) {
    this.#store = store;
    this.#log = log;
  }

  /** After this, closing connections no longer touches the store. */
  stop(): void {
    this.#stopped = true;
  }

  receive(connection: Connection, raw: string): void {
    // A replaced or closing connection can still have messages in flight.
    if (this.#stopped || (connection.nodeId !== null && this.#byNode.get(connection.nodeId) !== connection)) return;

    let input: Input;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      input = parsed as Input;
    } catch {
      this.#send(connection, { t: "error", rid: "", code: "bad_request", message: "Messages must be JSON objects" });
      return;
    }

    if (input.t === "frame") {
      if (connection.nodeId !== null) this.#frame(connection as Ready, input);
      return;
    }

    const rid = typeof input.rid === "string" && input.rid.length <= 200 ? input.rid : "";
    const type = typeof input.t === "string" ? input.t.slice(0, 40) : "";
    try {
      if (rid === "") throw new RequestError("bad_request", `"rid" must be a non-empty string`);
      const result = this.#request(connection, type, input);
      this.#send(connection, { t: "ok", rid, result });
      this.#log("request", { type, user: connection.user.id, node: connection.nodeId });
      if (type === "hello") this.#announce(connection as Ready, true);
    } catch (error) {
      const known = error instanceof RequestError;
      const code = known ? error.code : "internal";
      this.#send(connection, { t: "error", rid, code, message: known ? error.message : "The relay hit an internal error" });
      this.#log("request_failed", {
        type, code, user: connection.user.id, node: connection.nodeId,
        ...(known ? {} : { error: error instanceof Error ? error.name : "unknown" }),
      });
      if (code === "unsupported_version") connection.socket.close(1008, "unsupported protocol version");
    }
  }

  disconnected(connection: Connection): void {
    if (connection.nodeId === null || this.#byNode.get(connection.nodeId) !== connection) return;
    const ready = connection as Ready;
    this.#byNode.delete(ready.nodeId);
    const own = this.#byUser.get(ready.user.id);
    own?.delete(ready);
    if (own?.size === 0) this.#byUser.delete(ready.user.id);
    if (!this.#stopped) this.#announce(ready, false);
  }

  #request(connection: Connection, type: string, input: Input): unknown {
    if (type === "hello") return this.#hello(connection, input);
    if (connection.nodeId === null) throw new RequestError("bad_request", "Say hello first");
    if (!Object.hasOwn(this.#handlers, type)) throw new RequestError("bad_request", "Unknown request type");
    return this.#handlers[type as RequestType](connection as Ready, input);
  }

  #hello(connection: Connection, input: Input): RelayResults["hello"] {
    if (input.protocolVersion !== PROTOCOL_VERSION) {
      throw new RequestError("unsupported_version", `This relay speaks protocol version ${PROTOCOL_VERSION}`);
    }
    if (connection.nodeId !== null) throw new RequestError("bad_request", "This connection already said hello");
    const nodeId = id(input, "nodeId");
    if (!NODE_ID.test(nodeId)) throw new RequestError("bad_request", `"nodeId" must match ${NODE_ID.source}`);
    const publicKey = text(input, "publicKey", 100);
    if (!BASE64.test(publicKey) || Buffer.from(publicKey, "base64").length !== 32) {
      throw new RequestError("bad_request", `"publicKey" must be a base64 X25519 public key`);
    }
    const node: NodeRow = { id: nodeId, userId: connection.user.id, name: text(input, "nodeName", 200), publicKey };
    const known = this.#store.node(nodeId);
    if (known && known.userId !== node.userId) throw new RequestError("forbidden", "This node id belongs to someone else");
    this.#store.saveNode(node);

    const previous = this.#byNode.get(nodeId);
    connection.nodeId = nodeId;
    const ready = connection as Ready;
    this.#byNode.set(nodeId, ready);
    const own = this.#byUser.get(node.userId) ?? new Set();
    if (previous) {
      own.delete(previous);
      previous.socket.close(CLOSE_REPLACED, "replaced by a newer connection");
    }
    own.add(ready);
    this.#byUser.set(node.userId, own);
    return { user: connection.user, node: this.#nodeView(node) };
  }

  readonly #handlers: Handlers = {
    "user.lookup": (_from, input) => ({ user: this.#store.userByLogin(id(input, "login")) ?? null }),
    "contacts.list": (from) => ({ contacts: this.#store.contacts(from.user.id) }),

    "share.create": (from, input) => {
      if (input.kind !== "thread" && input.kind !== "project") {
        throw new RequestError("bad_request", `"kind" must be "thread" or "project"`);
      }
      const share = this.#store.createShare({
        kind: input.kind,
        ownerId: from.user.id,
        title: title(input, "title"),
        projectName: title(input, "projectName"),
        gitRemoteUrl: input.gitRemoteUrl == null ? null : text(input, "gitRemoteUrl", 2_000),
      });
      this.#shareChanged(share, from);
      return { share: this.#shareView(share, from.user.id) };
    },
    "share.update": (from, input) => {
      const share = this.#ownShare(from, input);
      share.title = input.title === undefined ? share.title : title(input, "title");
      share.projectName = input.projectName === undefined ? share.projectName : title(input, "projectName");
      this.#store.updateShare(share.id, share.title, share.projectName);
      this.#shareChanged(share, from);
      return { share: this.#shareView(share, from.user.id) };
    },
    "share.invite": (from, input) => this.#invite(from, input),
    "share.removeMember": (from, input) => {
      const share = this.#ownShare(from, input);
      const userId = id(input, "userId");
      if (this.#store.inviteStatus(share.id, userId) === "none") throw notFound("member");
      this.#removePerson(share, userId, from);
      return { share: this.#shareView(share, from.user.id) };
    },
    "share.delete": (from, input) => {
      const share = this.#ownShare(from, input);
      const audience = [...this.#store.people(share.id), ...this.#store.invitees(share.id, false).map((user) => user.id)];
      this.#store.deleteShare(share.id);
      this.#push(audience, { t: "share.removed", shareId: share.id }, from);
      return {};
    },
    "share.leave": (from, input) => {
      const share = this.#visibleShare(from, input);
      if (share.ownerId === from.user.id) throw new RequestError("bad_request", "The owner cannot leave a share, only delete it");
      this.#removePerson(share, from.user.id, from);
      return {};
    },
    "share.list": (from) => ({
      shares: this.#store.sharesFor(from.user.id).map((share) => this.#shareView(share, from.user.id)),
    }),
    "share.nodes": (from, input) => ({
      nodes: this.#store.shareNodes(this.#visibleShare(from, input).id).map((node) => this.#nodeView(node)),
    }),

    "invite.list": (from) => ({
      invites: this.#store.pendingInvites(from.user.id).map(({ shareId, createdAt }) => {
        const share = this.#shareView(this.#store.share(shareId)!, from.user.id);
        return { share, from: share.owner, createdAt };
      }),
    }),
    "invite.accept": (from, input) => {
      const share = this.#invitedShare(from, input);
      // Accepting twice is fine: the first answer may have been lost with the connection.
      if (this.#store.inviteStatus(share.id, from.user.id) === "pending") {
        this.#store.acceptInvite(share, from.user.id);
        this.#joined(share, from.user.id, from);
      }
      return { share: this.#shareView(share, from.user.id), channels: this.#store.channels(share.id) };
    },
    "invite.decline": (from, input) => {
      const share = this.#invitedShare(from, input);
      if (this.#store.inviteStatus(share.id, from.user.id) !== "pending") {
        throw new RequestError("conflict", "This invite was already accepted");
      }
      this.#removePerson(share, from.user.id, from);
      return {};
    },

    "channel.open": (from, input) => this.#openChannel(from, input),
    "channel.update": (from, input) => {
      const channel = this.#ownChannel(from, input);
      channel.title = title(input, "title");
      this.#store.setChannelTitle(channel.id, channel.title);
      this.#push(this.#store.people(channel.shareId), { t: "channel.updated", channel }, from);
      return { channel };
    },
    "channel.close": (from, input) => {
      const channel = this.#ownChannel(from, input);
      this.#store.deleteChannel(channel.id);
      this.#push(this.#store.people(channel.shareId), { t: "channel.closed", channelId: channel.id, shareId: channel.shareId }, from);
      return {};
    },
    "channel.list": (from, input) => {
      const shares = input.shareId === undefined ? this.#store.sharesFor(from.user.id) : [this.#visibleShare(from, input)];
      return { channels: shares.flatMap((share) => this.#store.channels(share.id)) };
    },

    "blob.put": (from, input) => {
      const share = this.#visibleShare(from, input);
      const toNodeId = id(input, "toNodeId");
      const name = text(input, "name", 1_024);
      const target = this.#store.node(toNodeId);
      if (!target || !this.#isOn(share.id, target.userId)) throw notFound("node on this share");
      const ciphertext = input.ciphertext;
      if (typeof ciphertext !== "string" || ciphertext === "" || !BASE64.test(ciphertext)) {
        throw new RequestError("bad_request", `"ciphertext" must be base64`);
      }
      const bytes = Buffer.byteLength(ciphertext, "base64");
      if (bytes > MAX_BLOB_BYTES) {
        throw new RequestError("too_large", `Blob is ${bytes} bytes; the limit is ${MAX_BLOB_BYTES}`);
      }
      this.#store.putBlob(share.id, toNodeId, name, from.nodeId, ciphertext);
      const online = this.#byNode.get(toNodeId);
      if (online && online !== from) this.#send(online, { t: "blob.available", shareId: share.id, name, fromNodeId: from.nodeId });
      return {};
    },
    "blob.list": (from, input) => ({ blobs: this.#store.blobs(this.#visibleShare(from, input).id, from.nodeId) }),
    "blob.get": (from, input) =>
      this.#store.blob(this.#visibleShare(from, input).id, from.nodeId, text(input, "name", 1_024)) ?? null,
  };

  // Access checks

  #isOn(shareId: string, userId: string): boolean {
    return this.#store.shareFor(shareId, userId) !== undefined;
  }
  /** The share named in the request, if the caller is its owner or an accepted member. */
  #visibleShare(from: Ready, input: Input): ShareRow {
    const share = this.#store.shareFor(id(input, "shareId"), from.user.id);
    if (!share) throw notFound("share");
    return share;
  }
  #ownShare(from: Ready, input: Input): ShareRow {
    const share = this.#visibleShare(from, input);
    if (share.ownerId !== from.user.id) throw new RequestError("forbidden", "Only the share's owner can do this");
    return share;
  }
  #invitedShare(from: Ready, input: Input): ShareRow {
    const shareId = id(input, "shareId");
    if (this.#store.inviteStatus(shareId, from.user.id) === "none") throw notFound("invite");
    return this.#store.share(shareId)!;
  }
  #ownChannel(from: Ready, input: Input): RelayChannel {
    const channel = this.#store.channel(id(input, "channelId"));
    if (!channel || !this.#isOn(channel.shareId, from.user.id)) throw notFound("channel");
    if (channel.hostUserId !== from.user.id) throw new RequestError("forbidden", "Only the thread's host can do this");
    return channel;
  }

  // Multi-step operations

  #invite(from: Ready, input: Input): RelayResults["share.invite"] {
    const share = this.#ownShare(from, input);
    const invited = this.#store.userByLogin(id(input, "login"));
    if (!invited) throw notFound("user; they need to sign in to the relay once first");
    if (invited.id === from.user.id) throw new RequestError("bad_request", "You cannot invite yourself");
    const status = this.#store.inviteStatus(share.id, invited.id);
    if (status === "accepted") throw new RequestError("conflict", `${invited.login} is already on this share`);

    const autoAccepted = this.#store.hasAcceptedFrom(from.user.id, invited.id);
    const createdAt = status === "none" ? this.#store.invite(share, invited.id, autoAccepted) : null;
    if (autoAccepted) {
      if (status === "pending") this.#store.acceptInvite(share, invited.id);
      this.#joined(share, invited.id, from);
    } else if (createdAt !== null) {
      const view = this.#shareView(share, invited.id);
      this.#push([invited.id], { t: "invite.received", invite: { share: view, from: view.owner, createdAt } });
      this.#push([from.user.id], { t: "share.changed", share: this.#shareView(share, from.user.id) }, from);
    }
    return { share: this.#shareView(share, from.user.id), autoAccepted };
  }

  #joined(share: ShareRow, userId: string, from: Ready): void {
    this.#shareChanged(share, from);
    for (const channel of this.#store.channels(share.id)) this.#push([userId], { t: "channel.opened", channel }, from);
  }

  #removePerson(share: ShareRow, userId: string, from: Ready): void {
    const wasMember = this.#isOn(share.id, userId);
    const closed = this.#store.removePerson(share.id, userId);
    this.#push([userId], { t: "share.removed", shareId: share.id }, from);
    const people = this.#store.people(share.id);
    for (const channel of closed) this.#push(people, { t: "channel.closed", channelId: channel.id, shareId: share.id }, from);
    // Only the owner can see pending invites, so only the owner learns that one went away.
    if (wasMember) this.#shareChanged(share, from);
    else this.#push([share.ownerId], { t: "share.changed", share: this.#shareView(share, share.ownerId) }, from);
  }

  #openChannel(from: Ready, input: Input): RelayResults["channel.open"] {
    const share = this.#visibleShare(from, input);
    if (share.kind === "thread" && share.ownerId !== from.user.id) {
      throw new RequestError("forbidden", "Only the owner can open a thread share's channel");
    }
    const hostThreadId = text(input, "hostThreadId", 300);
    const channel: RelayChannel = {
      id: `${from.nodeId}:${hostThreadId}`,
      shareId: share.id,
      hostNodeId: from.nodeId,
      hostUserId: from.user.id,
      hostThreadId,
      title: title(input, "title"),
      createdAt: Date.now(),
    };
    const existing = this.#store.channel(channel.id);
    if (existing) {
      if (existing.shareId !== share.id) throw new RequestError("conflict", "This thread is already open on another share");
      if (existing.title !== channel.title) {
        existing.title = channel.title;
        this.#store.setChannelTitle(existing.id, existing.title);
        this.#push(this.#store.people(share.id), { t: "channel.updated", channel: existing }, from);
      }
      return { channel: existing };
    }
    if (share.kind === "thread" && this.#store.channels(share.id).length > 0) {
      throw new RequestError("conflict", "A thread share has one channel, and it is already open");
    }
    this.#store.addChannel(channel);
    this.#push(this.#store.people(share.id), { t: "channel.opened", channel }, from);
    return { channel };
  }

  #frame(from: Ready, input: Input): void {
    const channel = typeof input.channelId === "string" ? this.#store.channel(input.channelId) : undefined;
    if (!channel || !this.#isOn(channel.shareId, from.user.id)) {
      this.#log("frame_dropped", { reason: "no_access", user: from.user.id, node: from.nodeId });
      return;
    }
    let targets: Ready[];
    if (from.nodeId !== channel.hostNodeId) {
      const host = this.#byNode.get(channel.hostNodeId);
      targets = host ? [host] : [];
    } else {
      const everyone = this.#connections(this.#store.people(channel.shareId)).filter((node) => node !== from);
      targets = input.toNodeId === undefined ? everyone : everyone.filter((node) => node.nodeId === input.toNodeId);
    }
    if (targets.length === 0) return;
    const message = JSON.stringify({
      t: "frame",
      channelId: channel.id,
      from: { user: from.user, nodeId: from.nodeId },
      payload: input.payload ?? null,
    } satisfies RelayToNode);
    for (const target of targets) this.#sendRaw(target, message);
  }

  // Views

  #shareView(share: ShareRow, viewerId: string): RelayShare {
    return {
      id: share.id,
      kind: share.kind,
      owner: this.#store.user(share.ownerId)!,
      members: this.#store.invitees(share.id, true),
      pending: viewerId === share.ownerId ? this.#store.invitees(share.id, false) : [],
      title: share.title,
      projectName: share.projectName,
      gitRemoteUrl: share.gitRemoteUrl,
      createdAt: share.createdAt,
    };
  }
  #nodeView(node: NodeRow): RelayNode {
    return { id: node.id, userId: node.userId, name: node.name, publicKey: node.publicKey, online: this.#byNode.has(node.id) };
  }

  // Delivery

  #shareChanged(share: ShareRow, except: Ready): void {
    for (const userId of this.#store.people(share.id)) {
      this.#push([userId], { t: "share.changed", share: this.#shareView(share, userId) }, except);
    }
  }
  #announce(node: Ready, online: boolean): void {
    this.#push(this.#store.peers(node.user.id), { t: "presence", nodeId: node.nodeId, userId: node.user.id, online }, node);
  }
  #connections(userIds: string[]): Ready[] {
    return userIds.flatMap((userId) => [...(this.#byUser.get(userId) ?? [])]);
  }
  #push(userIds: string[], message: RelayToNode, except?: Ready): void {
    const targets = this.#connections(userIds).filter((node) => node !== except);
    if (targets.length === 0) return;
    const data = JSON.stringify(message);
    for (const target of targets) this.#sendRaw(target, data);
  }
  #send(connection: Connection, message: RelayToNode): void {
    this.#sendRaw(connection, JSON.stringify(message));
  }
  #sendRaw(connection: Connection, data: string): void {
    const { socket } = connection;
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > MAX_BACKLOG_BYTES) {
      this.#log("slow_connection_cut", { user: connection.user.id, node: connection.nodeId, backlog: socket.bufferedAmount });
      socket.terminate();
      return;
    }
    socket.send(data);
  }
}
