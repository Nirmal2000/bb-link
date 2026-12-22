/**
 * Relay wire protocol. Single source of truth for the relay service and the
 * link plugin. JSON over one WebSocket per node, plus a few HTTP calls for
 * sign-in. The relay knows nothing about bb: frame payloads are opaque to it.
 */

export const PROTOCOL_VERSION = 1;

/** Largest WebSocket message either side may send. Beyond it the relay drops the connection (close 1009). */
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
/** Largest sealed blob, measured on the decoded ciphertext. Beyond it blob.put fails with `too_large`. */
export const MAX_BLOB_BYTES = 10 * 1024 * 1024;
/** WebSocket close code: another connection said hello with the same node id. */
export const CLOSE_REPLACED = 4000;

export interface RelayUser {
  id: string;
  /** Unique handle people type to invite someone (GitHub login in production). */
  login: string;
  name: string;
  avatarUrl: string | null;
}

export interface RelayNode {
  id: string;
  userId: string;
  /** Human name of the bb install, e.g. the computer's name. */
  name: string;
  /** Base64 X25519 public key used to seal blobs for this node. */
  publicKey: string;
  online: boolean;
}

export type ShareKind = "thread" | "project";

export interface RelayShare {
  id: string;
  kind: ShareKind;
  owner: RelayUser;
  /** Accepted members, excluding the owner. */
  members: RelayUser[];
  /** Invited and not yet accepted. Only the owner sees these. */
  pending: RelayUser[];
  /** Thread share: the thread's title. Project share: the project's name. */
  title: string;
  /** Name of the project the thread belongs to (thread shares) or the project. */
  projectName: string;
  /** Project shares: the git remote all members clone. */
  gitRemoteUrl: string | null;
  createdAt: number;
}

/** One thread's stream. `id` is `<hostNodeId>:<hostThreadId>`. */
export interface RelayChannel {
  id: string;
  shareId: string;
  hostNodeId: string;
  hostUserId: string;
  hostThreadId: string;
  title: string;
  createdAt: number;
}

export interface RelayInvite {
  share: RelayShare;
  from: RelayUser;
  createdAt: number;
}

/* ───────────── HTTP (sign-in) ─────────────
 * POST /auth/dev            { login, name? }              -> { token, user }   only when the relay runs with RELAY_AUTH=dev
 * POST /auth/github/start   {}                            -> { handle, userCode, verificationUri, intervalSeconds, expiresAt }
 * POST /auth/github/poll    { handle }                    -> { status: "pending" } | { status: "done", token, user } | { status: "expired" | "denied" }
 * POST /auth/signout        {} with the Bearer token      -> {}   revokes the token and closes its connections
 * GET  /healthz                                           -> { ok: true, protocolVersion, auth: { dev, github } }
 * Failures answer 4xx/5xx with { error: string }. 403: the login is not on the relay's allow-list.
 * WebSocket: GET /ws with header  Authorization: Bearer <token>
 */

/* ───────────── WebSocket: node -> relay ─────────────
 * Every request carries `rid`; the relay answers with { t: "ok", rid, ... } or
 * { t: "error", rid, code, message }. `frame` is fire-and-forget (no rid).
 */
export type NodeToRelay =
  | { t: "hello"; rid: string; protocolVersion: number; nodeId: string; nodeName: string; publicKey: string }
  | { t: "user.lookup"; rid: string; login: string }
  | { t: "contacts.list"; rid: string }
  | { t: "share.create"; rid: string; kind: ShareKind; title: string; projectName: string; gitRemoteUrl: string | null }
  | { t: "share.update"; rid: string; shareId: string; title?: string; projectName?: string }
  | { t: "share.invite"; rid: string; shareId: string; login: string }
  | { t: "share.removeMember"; rid: string; shareId: string; userId: string }
  | { t: "share.delete"; rid: string; shareId: string }
  | { t: "share.leave"; rid: string; shareId: string }
  | { t: "share.list"; rid: string }
  | { t: "invite.list"; rid: string }
  | { t: "invite.accept"; rid: string; shareId: string }
  | { t: "invite.decline"; rid: string; shareId: string }
  /** The calling node declares a thread of its own as a channel of a share it owns or is a member of.
   *  Thread shares: only the owner, and only one channel. Project shares: any member. */
  | { t: "channel.open"; rid: string; shareId: string; hostThreadId: string; title: string }
  | { t: "channel.update"; rid: string; channelId: string; title: string }
  | { t: "channel.close"; rid: string; channelId: string }
  | { t: "channel.list"; rid: string; shareId?: string }
  /** Nodes of everyone on a share (to seal blobs for them). */
  | { t: "share.nodes"; rid: string; shareId: string }
  /** Store a sealed blob for one node. Replaces any blob with the same (shareId, toNodeId, name). */
  | { t: "blob.put"; rid: string; shareId: string; toNodeId: string; name: string; ciphertext: string }
  | { t: "blob.list"; rid: string; shareId: string }
  | { t: "blob.get"; rid: string; shareId: string; name: string }
  /** Channel traffic. From the host node it goes to every other online node of the share's people
   *  (or only `toNodeId` when given). From any other node it goes to the host node. */
  | { t: "frame"; channelId: string; toNodeId?: string; payload: unknown };

/* ───────────── WebSocket: relay -> node ───────────── */
export type RelayToNode =
  | { t: "ok"; rid: string; result?: unknown }
  | { t: "error"; rid: string; code: RelayErrorCode; message: string }
  /** The relay stamps who sent a frame; receivers trust `from`, never the payload, for identity. */
  | { t: "frame"; channelId: string; from: { user: RelayUser; nodeId: string }; payload: unknown }
  | { t: "invite.received"; invite: RelayInvite }
  | { t: "share.changed"; share: RelayShare }
  | { t: "share.removed"; shareId: string }
  | { t: "channel.opened"; channel: RelayChannel }
  | { t: "channel.updated"; channel: RelayChannel }
  | { t: "channel.closed"; channelId: string; shareId: string }
  | { t: "presence"; nodeId: string; userId: string; online: boolean }
  | { t: "blob.available"; shareId: string; name: string; fromNodeId: string };

export type RelayErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "too_large"
  | "unsupported_version"
  | "internal";

/* Results by request type (the `result` of the matching `ok`). */
export interface RelayResults {
  hello: { user: RelayUser; node: RelayNode };
  "user.lookup": { user: RelayUser | null };
  "contacts.list": { contacts: RelayUser[] };
  "share.create": { share: RelayShare };
  "share.update": { share: RelayShare };
  "share.invite": { share: RelayShare; autoAccepted: boolean };
  "share.removeMember": { share: RelayShare };
  "share.delete": Record<string, never>;
  "share.leave": Record<string, never>;
  "share.list": { shares: RelayShare[] };
  "invite.list": { invites: RelayInvite[] };
  "invite.accept": { share: RelayShare; channels: RelayChannel[] };
  "invite.decline": Record<string, never>;
  "channel.open": { channel: RelayChannel };
  "channel.update": { channel: RelayChannel };
  "channel.close": Record<string, never>;
  "channel.list": { channels: RelayChannel[] };
  "share.nodes": { nodes: RelayNode[] };
  "blob.put": Record<string, never>;
  "blob.list": { blobs: { name: string; fromNodeId: string; updatedAt: number }[] };
  "blob.get": { ciphertext: string; fromNodeId: string; updatedAt: number } | null;
}

/* Rules the relay enforces
 * - A node may only act for the user its token belongs to.
 * - share.invite / removeMember / delete: owner only. Inviting someone who has
 *   accepted a share from this owner before is accepted at once (autoAccepted).
 * - contacts.list: everyone the caller has shared with or accepted a share from.
 * - channel.open: thread share -> owner only, one channel; project share -> any person on it.
 * - frame: sender must be on the channel's share. Never delivered to people who are not.
 * - presence: sent to nodes that share at least one share with the node that changed.
 * - blob.*: only people on the share; blob.get and blob.list cover blobs addressed to the calling node.
 * - Anything the caller may not see answers `not_found`, the same as if it did not exist.
 *   `forbidden` means the caller can see it but may not do that.
 * - hello comes first on every connection. Node ids match [A-Za-z0-9_-]{8,128} and belong to one user forever.
 * - channel.open again for the same thread and share succeeds and updates the title. A thread can be in
 *   one share at a time (the channel id has no share in it), otherwise `conflict`.
 *   channel.update / close: any node of the host user.
 * - A frame that may not be delivered, or whose target is offline, is dropped without an answer.
 *
 * Pushes
 * - Pushes are not stored. After every (re)connect, call share.list, invite.list, channel.list,
 *   share.nodes and blob.list.
 * - The node that made a request gets the result, not the push. All other nodes concerned, including
 *   the same user's other nodes, get the push.
 * - Joining a share (accept or auto-accept): the new member's nodes get share.changed, then one
 *   channel.opened per existing channel. There is no invite.received for an auto-accept.
 * - share.removed also means "this invite is gone" (withdrawn, declined on another node, share deleted).
 *   It covers all the share's channels; no channel.closed follows for them.
 * - When a member leaves or is removed, channels they host are closed (channel.closed to the others)
 *   and blobs addressed to their nodes are deleted.
 * - presence reports changes only; share.nodes gives the current state. Presence for an unknown node id
 *   means a new node: call share.nodes. Fetch share.nodes right before sealing, since a node that says
 *   hello with a new public key loses the blobs sealed to its old one.
 */
